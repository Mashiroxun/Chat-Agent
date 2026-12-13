// 安全抓取层（完整移植自原版 safe-fetch + mcp-web-search-safe 的 SSRF 防护）。
//
// - 仅 http/https；禁止 URL 内嵌凭据；
// - 禁止 localhost / .local / 私有 IP / 环回 / 链路本地 / CGNAT 等内网地址；
// - 域名先做 DNS 解析并检查全部解析结果；解析后固定到已校验的 IP 发请求（防 DNS rebinding）；
// - 手动跟随重定向，每一跳重新校验；
// - 响应体限量读取，避免超大响应拖垮进程；
// - 大文件（视频）走 safeFetchBinaryToFile：边收边写盘，内存占用与文件大小无关。
//
// 例外开关（默认全部关闭）：
//   · security.allowPrivateImageHosts = true → 跳过内网检查（本地测试/自建图床）；
//     注意它放开的是**整段内网**，LAN 与云元数据也一并放行，范围偏大。
//   · security.allowLoopback = true → 只放行 127.0.0.0/8 与 ::1 / localhost，
//     LAN、链路本地、CGNAT、IPv6 ULA 等仍照拦。给插件调本机 Ollama/OneBot/
//     宿主 HTTP 用，不必为了一个本地服务把整张内网打开。
import dns from 'node:dns';
import net from 'node:net';
import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import { getConfig } from './config.js';

const dnsLookup = dns.promises.lookup;

// ── IP 判定 ─────────────────────────────────────────────────────────────

/**
 * IPv6 写法归一（2026-11-26 白板审查 P2）：DNS/外部输入可能给展开式，
 * 例如 `0:0:0:0:0:ffff:7f00:1` 等价于 `::ffff:127.0.0.1`。原判据只认
 * `::` / `::ffff:` / `64:ff9b` 前缀，展开式会被当公网放行，SSRF 防线被绕过。
 * WHATWG URL 会把合法 IPv6 压成规范写法，后续前缀判据就能正常工作。
 * 解析失败时原样返回，保持 fail-closed 的其它分支不变。
 */
function canonicalizeIp(ip) {
  const h = String(ip || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (net.isIP(h) !== 6) return h;
  try {
    return new URL(`http://[${h}]/`).hostname.replace(/^\[|\]$/g, '');
  } catch {
    return h;
  }
}

// 解析 IPv6 中内嵌的 IPv4（::ffff:a.b.c.d、::ffff:7f00:1 等）。
function ipv4FromLast32(lower) {
  const parts = String(lower || '').split(':');
  if (parts.length < 2) return null;
  const last = parts[parts.length - 1];
  const secondLast = parts[parts.length - 2];
  if (/^\d+\.\d+\.\d+\.\d+$/.test(last)) return last;
  if (/^[0-9a-f]{1,4}$/.test(secondLast) && /^[0-9a-f]{1,4}$/.test(last)) {
    const num = (parseInt(secondLast, 16) << 16) + parseInt(last, 16);
    return `${(num >>> 24) & 255}.${(num >>> 16) & 255}.${(num >>> 8) & 255}.${num & 255}`;
  }
  return null;
}

function parseEmbeddedIpv4(h) {
  const lower = String(h || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!lower.includes(':')) return null;
  const dotted = lower.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (dotted) return dotted[1];
  const m = lower.match(/^::(?:ffff:)?([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i);
  if (m) {
    const num = (parseInt(m[1], 16) << 16) + parseInt(m[2], 16);
    return `${(num >>> 24) & 255}.${(num >>> 16) & 255}.${(num >>> 8) & 255}.${num & 255}`;
  }
  if (lower.startsWith('::ffff:') || lower.startsWith('::')) {
    const embedded = ipv4FromLast32(lower);
    if (embedded) return embedded;
  }
  if (lower.startsWith('64:ff9b')) {
    const embedded = ipv4FromLast32(lower);
    if (embedded) return embedded;
  }
  const nat64 = lower.match(/^64:ff9b:(?:::)?(?:([0-9a-f]{1,4}):([0-9a-f]{1,4})|(\d+\.\d+\.\d+\.\d+))$/i);
  if (nat64) {
    if (nat64[3]) return nat64[3];
    const num = (parseInt(nat64[1], 16) << 16) + parseInt(nat64[2], 16);
    return `${(num >>> 24) & 255}.${(num >>> 16) & 255}.${(num >>> 8) & 255}.${num & 255}`;
  }
  return null;
}

/**
 * 是否环回地址。用于 allowLoopback 的窄例外 —— 与 isPrivateIp 不同：
 * 192.168.x / 10.x / 169.254.169.254 / fc00::/7 一律不算环回。
 * IPv4-mapped / 6to4 里内嵌的 127.x 也按环回处理（否则换个写法就绕过了）。
 */
export function isLoopbackIp(ip) {
  const h = canonicalizeIp(ip);
  if (net.isIP(h) === 4) return h.startsWith('127.');
  if (net.isIP(h) === 6) {
    if (h === '::1') return true;
    const embedded = parseEmbeddedIpv4(h);
    return !!embedded && String(embedded).startsWith('127.');
  }
  return false;
}

export function isPrivateIp(ip) {
  const h = canonicalizeIp(ip);
  if (!h) return true;
  // ⚠️ 2026-11-18 修（P2）：内嵌 IPv4 只对 **IPv4 映射** 形态提前判定。
  //   原来只要含冒号且以点分四段结尾就 return isPrivateIp(embedded)，于是
  //   `fe80::8.8.8.8` / `ff02::1.1.1.1` 会跳过下面的 IPv6 前缀规则，把链路本地 /
  //   组播地址当成公网放行。
  // 2026-11-27 修（BUGHUNT-D1 BUG-1）：NAT64 本地用途前缀 64:ff9b:1::/48 必须
  // 在下面的 embedded 前置判定**之前**拦住。否则 `64:ff9b:1::808:808` 会被
  // parseEmbeddedIpv4 取出公网 8.8.8.8，前置 return isPrivateIp(embedded) 直接
  // 放行，这条 /48 规则永远走不到（原先放在 IPv6 分支里是死代码）。
  if (/^64:ff9b:1:/i.test(h)) return true;
  const embedded = h.includes(':') ? parseEmbeddedIpv4(h) : null;
  // 2026-11-19 修（第四轮 P3）：前置判定补上 NAT64 前缀（64:ff9b）——
  // parseEmbeddedIpv4 里专门写了 64:ff9b 分支，但这里只在 ::/::ffff: 形态时
  // 采用内嵌 IPv4 的判定结果，那条分支在安全路径上是死代码（实测
  // `64:ff9b::a00:1` / `64:ff9b::7f00:1` 被判为公网放行；真正生效的前提是
  // 宿主机存在 NAT64 路由，IPv6-only / DNS64 网络 —— 部署在那种网络应视为 P2）。
  if (embedded && /^(::(ffff:)?|64:ff9b)/i.test(h)) return isPrivateIp(embedded);

  if (net.isIP(h) === 4) {
    const parts = h.split('.').map(Number);
    if (parts[0] === 10 || parts[0] === 127 || parts[0] === 0) return true;
    if (parts[0] === 169 && parts[1] === 254) return true;
    if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
    if (parts[0] === 192 && parts[1] === 168) return true;
    if (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127) return true;
    if (parts[0] === 198 && parts[1] >= 18 && parts[1] <= 19) return true;
    if (parts[0] === 192 && parts[1] === 0 && parts[2] === 0) return true;
    if (parts[0] >= 224) return true;
    return false;
  }

  if (net.isIP(h) === 6) {
    if (h === '::' || h === '::1') return true;
    if (h.startsWith('fc') || h.startsWith('fd')) return true;
    if (/^fe[89ab]/.test(h)) return true;
    if (h.startsWith('fec') || h.startsWith('fed') || h.startsWith('fee') || h.startsWith('fef')) return true;
    if (h.startsWith('2001:db8')) return true;
    if (h.startsWith('2001:2:') || h.startsWith('2001:10:') || h.startsWith('2001:20:')) return true;
    // 2026-12-11 修（DB-4）：Teredo 2001::/32 的末 32 位是"按位取反的客户端 IPv4"，
    // 攻击者可借此把内网 IPv4 伪装成公网 IPv6 绕过 SSRF 判定（样本
    // 2001:0:4136:e378:8000:fffe:3fff:fdd2 此前 isPrivateIp 返回 false）。
    // 与安全模块 fail-closed 口径一致：整段 2001:0: 一律按私网处理（同时覆盖
    // WHATWG 归一后 `2001::…` 的压缩写法）。6to4(2002:)/NAT64(64:ff9b)/内嵌 IPv4
    // 的既有判定保持在前面，不受影响。
    if (/^2001:(?:0:|:)/i.test(h)) return true;
    const sixth4 = h.match(/^2002:([0-9a-f]{1,4}):([0-9a-f]{1,4}):/i);
    if (sixth4) {
      const num = (parseInt(sixth4[1], 16) << 16) + parseInt(sixth4[2], 16);
      const ipv4 = `${(num >>> 24) & 255}.${(num >>> 16) & 255}.${(num >>> 8) & 255}.${num & 255}`;
      if (isPrivateIp(ipv4)) return true;
    }
    if (h.startsWith('ff')) return true;
    return false;
  }
  return false;
}

// ── 主机名校验（含 DNS） ────────────────────────────────────────────────

async function lookupWithTimeout(hostname) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('DNS 解析超时')), 5000);
  });
  return Promise.race([dnsLookup(hostname, { all: true, verbatim: true }), timeout]).finally(() => clearTimeout(timer));
}

async function resolveSafeHost(hostname, { allowPrivate = false, allowLoopback = false } = {}) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) throw new Error('主机名为空');
  const localName = h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local');
  // 环回例外只认字面量 localhost；*.localhost / *.local 仍一律拒绝
  if (!allowPrivate && localName && !(allowLoopback && h === 'localhost')) {
    throw new Error('禁止访问内网/本机地址');
  }
  const blocked = (ip) => isPrivateIp(ip) && !(allowLoopback && isLoopbackIp(ip));
  if (net.isIP(h)) {
    if (!allowPrivate && blocked(h)) throw new Error('禁止访问内网/本机地址');
    return h;
  }
  let addresses;
  try {
    addresses = await lookupWithTimeout(h);
  } catch (error) {
    throw new Error(`域名解析失败：${error?.message ?? error}`);
  }
  if (!addresses.length) throw new Error('域名没有解析结果');
  if (!allowPrivate) {
    for (const { address } of addresses) {
      if (blocked(address)) throw new Error('域名解析到内网/本机地址，已阻止');
    }
    // localhost 被 hosts 改到公网/内网时不能借环回例外蒙混过关：
    // 要求**每一条**解析结果都真的是环回。
    if (allowLoopback && h === 'localhost' && !addresses.every((a) => isLoopbackIp(a.address))) {
      throw new Error('localhost 解析到了非环回地址，已阻止');
    }
  }
  return addresses[0].address;
}

/** 校验 URL 的 scheme 与主机（DNS 级）。返回 { url, ip }。 */
export async function validateFetchUrl(raw, { allowPrivate = false, allowLoopback = false } = {}) {
  let url;
  try {
    url = new URL(String(raw ?? '').trim());
  } catch {
    throw new Error('URL 无效');
  }
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('仅允许 http/https');
  if (url.username || url.password) throw new Error('URL 不能包含凭据');
  const ip = await resolveSafeHost(url.hostname, { allowPrivate, allowLoopback });
  return { url, ip };
}

// ── 浏览锁定（browseLock）──────────────────────────────────────────────
//
// 作用：把"机器人能访问哪些域名"收成一个白名单，给用户一个硬边界
// （家长/老师/自用场景：只让它上这几个站）。
//
// ⚠️ 最关键的一点：白名单必须**逐跳校验**。
// 只看入口 URL 是不够的 —— 一个站内链接 302 到站外就绕过去了。
// 所以 safeFetch / safeFetchBinary 在**每一次重定向之后**都重新查一遍白名单，
// 而不是只在开始查一次。

/** 域名归一化：去协议/去路径/去端口/转小写，只留主机名。 */
export function normalizeDomain(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return '';
  try {
    // 带协议的写法直接解析
    const u = new URL(s.includes('://') ? s : `http://${s}`);
    return u.hostname.toLowerCase().replace(/^\.+|\.+$/g, '');
  } catch {
    return '';
  }
}

/** 读当前锁定配置（每次现读，保证改配置立即生效）。 */
export function browseLockState() {
  const lock = getConfig().security?.browseLock || {};
  const enabled = lock.enabled === true;
  const domains = (Array.isArray(lock.hosts) ? lock.hosts : [])
    .map(normalizeDomain)
    .filter(Boolean);
  return { enabled, domains, siteSearchUrl: String(lock.siteSearchUrl || '').trim() };
}

/**
 * 主机是否在白名单内。**支持子域**：白名单里有 `example.com` 时
 * `img.example.com` 也算通过 —— 否则一个图床的 CDN 域名就把正常使用挡死了。
 * 但反向不成立：白名单写 `img.example.com` 不会放行 `example.com`。
 */
export function hostAllowed(host, state = browseLockState()) {
  if (!state.enabled) return true;          // 没开锁定 = 不限制
  const h = String(host ?? '').toLowerCase().replace(/^\.+|\.+$/g, '');
  if (!h) return false;
  if (!state.domains.length) return false;  // 开了锁定但没填域名 = 全部拒绝（比"全部放行"安全）
  return state.domains.some((d) => h === d || h.endsWith(`.${d}`));
}

/** 锁定开启时校验一个 URL 的主机；未开启则直接通过。返回 { enabled, host, allowed }。 */
export function checkBrowseLock(rawUrl, state = browseLockState()) {
  if (!state.enabled) return { enabled: false, host: '', allowed: true };
  let host = '';
  try {
    host = new URL(String(rawUrl ?? '')).hostname.toLowerCase();
  } catch {
    return { enabled: true, host: '', allowed: false };
  }
  return { enabled: true, host, allowed: hostAllowed(host, state) };
}

// ── 受限请求 ────────────────────────────────────────────────────────────

function sliceByCodePoints(s, max) {
  if (s.length <= max) return s;
  return Array.from(s).slice(0, max).join('');
}

/** 从 Content-Type 提取 charset，只认常见中文编码（2026-11-27 BUGHUNT-R3 BUG-4）。 */
function charsetFromContentType(ct) {
  const m = String(ct || '').match(/charset\s*=\s*["']?\s*([\w-]+)/i);
  const c = String(m?.[1] || '').toLowerCase();
  if (/^(gbk|gb2312|gb18030)$/.test(c)) return 'gbk';
  if (c === 'big5') return 'big5';
  return 'utf-8';
}

function readBounded(res, maxBytes, asText, charset = 'utf-8') {
  return new Promise((resolve, reject) => {
    // TextDecoder 支持流式（stream:true）且 Node 22 full-icu 支持 gbk/big5；
    // StringDecoder 只认 utf8，硬编码会让 GBK 中文页整页变 U+FFFD。
    let decoder;
    try { decoder = new TextDecoder(charset, { stream: true, ignoreBOM: true }); }
    catch { decoder = new TextDecoder('utf-8', { stream: true, ignoreBOM: true }); }
    const chunks = [];
    let total = 0;
    let text = '';
    let settled = false;
    const finish = (fn, val) => {
      if (settled) return;
      settled = true;
      fn(val);
    };
    res.on('data', (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (asText) text += decoder.decode(chunk, { stream: true });
      else chunks.push(chunk);
      // 只用字节数判断是否超限。原实现还额外判断了 text.length >= maxBytes，
      // 但 text.length 是字符数而 maxBytes 是字节数（UTF-8 下中文 1 字符 = 3 字节），
      // 单位不一致，会让刚好读满的响应被误标成 truncated。
      if (total >= maxBytes) {
        try { res.destroy(); } catch { /* ignore */ }
        // ⚠️（2026-10-12 r92 修）超限时 resolve 必须带 truncated:true。
        //   原实现只返回截断后的数据、没有任何标记，调用方无法区分"响应本来
        //   就这么大"和"被截断了"——文本路径用长度反推在中文下恒为 false
        //   （见 safeFetch 的同款注释），二进制路径则把残缺文件当正常数据。
        finish(resolve, { data: asText ? sliceByCodePoints(text, maxBytes) : Buffer.concat(chunks).subarray(0, maxBytes), truncated: true });
      }
    });
    res.on('end', () => {
      if (!settled) {
        if (asText) {
          text += decoder.decode();
          finish(resolve, { data: sliceByCodePoints(text, maxBytes), truncated: false });
        } else {
          finish(resolve, { data: Buffer.concat(chunks), truncated: false });
        }
      }
    });
    res.on('error', (err) => finish(reject, err));
  });
}

// 使用已校验的 IP 发起请求（保留 Host/SNI），从根上消除 DNS rebinding。
/**
 * 合并调用方提供的请求头。
 *
 * ⚠️ 为什么需要它（2026-10-07 审查发现）：media-download 插件需要带
 *   `Referer`（B 站 CDN 防盗链）、`Cookie: SESSDATA=…`（登录态）、
 *   移动端 `User-Agent`、`ttwid`（抖音 detail 接口）—— 而本模块原先把 headers
 *   写死，插件的这些头**全部被静默丢弃**，于是依赖 Referer 的流 403、
 *   抖音接口返回空体。插件侧 media-common.js 的注释也承认"传入的 headers 尚未生效"。
 *
 * 安全约束（不能省，否则等于把 SSRF 防护打开一个口子）：
 *   ① `host` **必须**由本模块按已解析的固定 IP 语义写入，永远不让调用方覆盖 ——
 *      防 Host 头被用来做 DNS rebinding / 虚拟主机绕过；
 *   ② 头名/头值必须是字符串且不含 CR/LF（防 header injection）；
 *   ③ 只接受白名单头名（Referer / Cookie / User-Agent / Origin / Accept /
 *      Accept-Language / Range / X-Requested-With），其余一律忽略。
 *      不放开任意头，是因为调用方是扩展代码，放开等于让它改写请求语义。
 */
const FORWARDABLE_HEADERS = new Set([
  'referer', 'cookie', 'user-agent', 'origin', 'accept', 'accept-language',
  'range', 'x-requested-with', 'device-mobile', 'x-bogus'
]);

function mergeExtraHeaders(baseHeaders, extra) {
  if (!extra || typeof extra !== 'object') return baseHeaders;
  const out = { ...baseHeaders };
  for (const [k, v] of Object.entries(extra)) {
    const key = String(k).toLowerCase();
    if (!FORWARDABLE_HEADERS.has(key)) continue;       // 见上方 ③
    const val = String(v ?? '');
    if (/[\r\n]/.test(key) || /[\r\n]/.test(val)) continue;   // 见上方 ②
    if (!val) continue;
    out[key] = val;
  }
  // 见上方 ①：host 以本模块算出的为准，任何情况下都不被覆盖
  out.host = baseHeaders.host;
  return out;
}

function requestOnce(url, ip, { asBinary = false, maxBytes = 50000, headers = null, timeoutMs = 20000 } = {}) {  return new Promise((resolve, reject) => {
    const mod = url.protocol === 'https:' ? https : http;
    const port = url.port || (url.protocol === 'https:' ? 443 : 80);
    const req = mod.request({
      hostname: ip,
      port,
      path: url.pathname + url.search,
      method: 'GET',
      headers: mergeExtraHeaders({
        host: url.host,
        'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) qq-agent/1.0',
        accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8,image/avif,image/webp,image/*;q=0.8',
        'accept-language': 'zh-CN,zh;q=0.9'
      }, headers),
      servername: url.protocol === 'https:' ? url.hostname : undefined,
      rejectUnauthorized: url.protocol === 'https:',
      timeout: timeoutMs
    }, (res) => {
      const statusCode = res.statusCode || 0;
      if ([301, 302, 303, 307, 308].includes(statusCode)) {
        res.resume();
        resolve({ statusCode, redirect: String(res.headers.location || '') });
        return;
      }
      const responseCt = String(res.headers['content-type'] || '');
      readBounded(res, maxBytes, !asBinary, charsetFromContentType(responseCt))
        .then((r) => resolve({ statusCode, body: r.data, truncated: r.truncated, contentType: responseCt }))
        .catch(reject);
    });
    req.on('timeout', () => req.destroy(new Error(`请求超时：${url.hostname}`)));
    req.on('error', reject);
    req.end();
  });
}

const MAX_REDIRECTS = 5;
// 文本读取上限。默认值保持 50KB（原行为）；允许调用方提高，但必须有硬上界 ——
// 否则一次抓取就能把内存吃光（调用方可能传 Infinity / 巨大值）。
const TEXT_BODY_DEFAULT = 50000;
const TEXT_BODY_MAX = 8 * 1024 * 1024;

/**
 * 单请求超时的钳制（M4，2026-10-14 加）。导出仅为测试（同 resolveTextCap 约定）。
 * 背景：random-image 一直传 `timeoutMs`（booru/detail/download 三处配置），
 * 但本模块**没有这个参数** —— 调用方传了被静默忽略，实际恒为硬编码 20s，
 * 于是"外部图床响应慢"配置项不生效（表现为莫名其妙的 20 秒超时）。
 * 钳制范围 1s~120s：不许传 0/负数（那会立刻超时），也不许无限等。
 */
export function resolveTimeoutMs(v, fallback = 20000) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.max(1000, Math.min(120000, Math.trunc(n)));
}

/**
 * proxy 参数的处理（M4，2026-10-14）。
 * ⚠️ 现状：本模块的请求走 node:http/https 并**固定已校验的 IP**（防 DNS rebinding），
 *   要支持代理得自己实现 HTTP CONNECT 隧道 —— 属新的网络路径，没有代理环境就无法验证，
 *   贸然上线反而可能破坏"直连兜底"这条现在能用的链路。
 *   所以这里**不假装支持**：收到 proxy 时明确警告一次，请求按直连发出。
 */
let proxyUnsupportedWarned = false;
function noteProxyUnsupported(proxy) {
  if (!proxy || proxyUnsupportedWarned) return;
  proxyUnsupportedWarned = true;
  console.warn('[safe-fetch] 收到 proxy 参数但本模块暂不支持代理隧道，请求将按直连发出。'
    + '若该站点必须走代理，请改用系统级代理或其它下载通道。');
}

/**
 * 文本读取上限的钳制（导出仅为测试）。
 * 下界 1000（不让 0/负数变成"一个字都不读"），上界 8MB（不让一次抓取把内存吃光）。
 */
export function resolveTextCap(maxBytes) {
  return Math.max(1000, Math.min(TEXT_BODY_MAX, Number(maxBytes) || TEXT_BODY_DEFAULT));
}

/** 抓取网页文本（≤50000 字符），SSRF 全防护（不做内网例外）。 */
// 出站抓取注入（0.4.9.3）：默认 null，走原来的完整安全检查链。
// 由启动组合（runtime.fetch）设置。注意 provider 一旦设置就**完全接管**，
// 包括 SSRF 白名单、内网 IP 拦截、浏览锁、超时与体积上限 ——
// 替换方必须自己保证这些约束，否则等于把安全闸拆了。
let fetchProvider = null;

/**
 * 替换出站抓取的实现。传 null 恢复默认。
 * @param {null | ((url: string, opts: object) => Promise<any>)} fn
 */
export function setFetchProvider(fn) {
  fetchProvider = typeof fn === 'function' ? fn : null;
}

/** 当前是否注入了抓取实现（诊断用）。 */
export function hasFetchProvider() {
  return fetchProvider !== null;
}

export async function safeFetch(urlString, { browseLocked = false, headers = null, maxBytes = TEXT_BODY_DEFAULT, timeoutMs = null, proxy = '', allowPrivate = undefined, allowLoopback = undefined } = {}) {
  // 环回例外（2026-11-11）：只放行 127.x / ::1 / localhost，LAN 仍拦。
  // 默认两个开关都是关的，老行为逐字节不变。
  // 2026-11-23：允许调用方显式覆盖（web-search 的“自建搜索服务”开关）；
  // 不传时仍跟随 security.allowPrivateImageHosts / allowLoopback。
  const allowPriv = allowPrivate === undefined
    ? getConfig().security?.allowPrivateImageHosts === true
    : allowPrivate === true;
  const allowLoop = allowLoopback === undefined
    ? getConfig().security?.allowLoopback === true
    : allowLoopback === true;
  // 启动组合（0.4.9.3）：provider 只接管"怎么发请求"，**安全检查不外包**。
  // 入口 URL 的浏览锁与 SSRF 校验照做 —— 否则层里写个裸 fetch() 就能读 127.0.0.1
  // 的内部服务。重定向后的逐跳校验由 provider 自己负责（内核看不到它的跳转）。
  if (fetchProvider) {
    if (browseLocked) {
      const lock = checkBrowseLock(urlString);
      if (!lock.allowed) throw new Error(`浏览锁定：${lock.host || '该地址'} 不在允许的域名清单内`);
    }
    await validateFetchUrl(urlString, { allowPrivate: allowPriv, allowLoopback: allowLoop });
    return fetchProvider(urlString, { browseLocked, headers, maxBytes, timeoutMs, proxy });
  }
  // ⚠️ `maxBytes` 必须真的生效（2026-10-08 修，用户报障"联网搜图经常搜不了"）。
  //   此前签名里**没有这个参数**，调用方传进来的 maxBytes 被静默忽略，实际恒为 50KB。
  //   后果有两处：
  //     · 图片搜索抓搜索页 HTML（Bing 完整页/结果片段都 >50KB）→ 结果数据在后面，
  //       直接被截掉 → "没解析到结果"，功能整个不可用；
  //     · media-download 的 biliJson / 抖音 detail 早就传了 1MB 并检查 res.truncated，
  //       于是 >50KB 的响应一律被截断 → 它们自己抛"超过读取上限（1024KB）被截断"
  //       （阈值还是错的：实际 50KB）。
  //   上界仍然要有：调用方可能传 Infinity/巨大值，不能让一次抓取把内存吃光。
  const cap = resolveTextCap(maxBytes);
  // M4：timeoutMs 真的生效（钳制后），proxy 不支持则明确告知一次
  const timeout = resolveTimeoutMs(timeoutMs);
  noteProxyUnsupported(proxy);
  // 锁定校验放在**最前面**，连 DNS 都不做 —— 不在白名单就根本不该发起连接
  const lock = browseLocked ? checkBrowseLock(urlString) : { enabled: false, allowed: true, host: '' };
  if (!lock.allowed) throw new Error(`浏览锁定：${lock.host || '该地址'} 不在允许的域名清单内`);
  let { url, ip } = await validateFetchUrl(urlString, { allowPrivate: allowPriv, allowLoopback: allowLoop });
  // 2026-11-23 修（P2）：跨源重定向必须和 guardedFetch 一样丢掉 Cookie / Referer /
  //   Authorization 等凭据头。旧实现把同一份 headers 用在每一跳上，B 站 SESSDATA、
  //   抖音 ttwid 会跟着 302 跳到第三方域名。
  let hopHeaders = headers;
  for (let i = 0; i <= MAX_REDIRECTS; i++) {
    const result = await requestOnce(url, ip, { asBinary: false, maxBytes: cap, headers: hopHeaders, timeoutMs: timeout });
    if ([301, 302, 303, 307, 308].includes(result.statusCode)) {
      if (!result.redirect) throw new Error(`重定向缺少 Location: ${result.statusCode}`);
      const next = new URL(result.redirect, url).toString();
      // 跨源剥离凭据头（2026-11-24 抽成共用函数，三条重定向路径统一口径）
      hopHeaders = stripCredentialsOnCrossOrigin(url, next, hopHeaders);
      // ⚠️ 逐跳校验：重定向目标也要在白名单里。
      // 只在入口校验的话，一个站内链接 302 到站外就绕过了锁定。
      if (browseLocked) {
        const nl = checkBrowseLock(next);
        if (!nl.allowed) throw new Error(`浏览锁定：重定向目标 ${nl.host || '未知'} 不在允许的域名清单内`);
      }
      ({ url, ip } = await validateFetchUrl(next, { allowPrivate: allowPriv, allowLoopback: allowLoop }));
      continue;
    }
    const body = result.body || '';
    // truncated 必须按**本次实际的上限**判断（原来硬编码 50000 —— 调用方提高上限后
    // 这个标记就会误报，media-download 正是靠它决定"要不要报截断错误"）。
    // ⚠️（2026-10-12 r92 修）且必须来自 readBounded 的实测截断标记：原实现用
    //   `body.length >= cap` 反推，body.length 是**字符数**而 cap 是**字节数**，
    //   中文场景 50KB 字节 ≈ 1.6 万字符，该比较恒为 false → 超限响应被静默
    //   截断且 truncated=false，调用方的"超过读取上限"检查全部失效。
    return { url: url.toString(), statusCode: result.statusCode, truncated: !!result.truncated, body };
  }
  throw new Error('重定向次数过多，已停止');
}

// ── 扩展侧受保护 fetch（H3，2026-10-17）─────────────────────────────────
//
// 背景：扩展（Skill）的 `api.fetch` 原先**直接就是 `globalThis.fetch`** —— 只要
// 清单里声明了 `permissions: ["web_fetch"]`，就能 `fetch('http://127.0.0.1:3210/api/…')`
// 或打 `169.254.169.254`（云元数据），本模块这一整套 SSRF 防护**一条都不生效**。
// UI 上 `web_fetch` 呈现为"只读联网"语义，与实际能力面不符。
//
// 为什么不是"直接转发到 safeFetch"：safeFetch 只支持 GET 文本，而唯一在用 api.fetch
// 的 image-generate 需要 POST JSON（生成接口）+ 读二进制流（`res.body.getReader()` 下载图片）。
// 用 node:http 重造一份完整的 fetch 语义（流 / 解压 / 超时 / AbortSignal / keep-alive）
// 风险远大于收益 —— 任何一处不吻合都会把"图能生成但下载回来是坏档"这类问题引进来。
//
// 所以这里的做法是**校验后转发**：
//   · 入口与**每一跳重定向**都过 validateFetchUrl（scheme 白名单 + 禁止 URL 内嵌凭据 +
//     域名 DNS 全记录内网检查）与浏览锁定，与 safeFetch / safeFetchBinary 同源；
//   · 真正的传输交给平台 fetch，因此 Response 的全部能力（text / json / arrayBuffer /
//     body 流式读取 / headers / AbortSignal）原样保留，调用方代码一行都不用改；
//   · 重定向由本函数自己跟随（一律以 `redirect: 'manual'` 发出），这样**每一跳**都能重新
//     校验 —— 若交给平台跟随，一个公网站 302 到 `127.0.0.1` 就绕过整套防护了。
//     同时按 fetch 规范处理：303（及 301/302 上的 POST）改 GET 丢体、跨源丢凭据类头。
//
// ⚠️ 与 safeFetch 的**已知差异**：这里不做"解析后固定 IP"（防 DNS rebinding），
//    平台 fetch 会自行再解析一次域名，理论上存在 TOCTOU 窗口。取舍理由：该窗口需要
//    扩展主动访问一个"攻击者控制 DNS、且两次解析结果从公网翻转到内网"的域名，而扩展本身
//    已在主进程内运行（等同 RCE）—— 为堵这个窗口去重造 fetch 反而引入更大回归风险。
//    真正会被利用的**实际目标**（内网/环回/链路本地/CGNAT IPv4 与 IPv6 内嵌形态）
//    已由入口的 DNS 全记录检查挡住。
//
// ⚠️ 例外：security.allowPrivateImageHosts = true 时同样放行内网（与 safeFetchBinary /
//    validateImageUrl 一致），供"接口/图床就架在本机或内网"的场景使用，默认关闭。
const REDIRECT_CODES = new Set([301, 302, 303, 307, 308]);
// 跨源重定向时必须丢掉的凭据类请求头（同 fetch 规范）：否则 API Key / Cookie
// 会被顺手带到第三方站点去。
// 2026-11-17 修（H5）：原列表只有三种 OpenAI 风格头，但 api-protocols.js 里
// anthropic 用 x-api-key、google 用 x-goog-api-key 传密钥。这些请求一旦遇到 30x
// 跨源跳转，密钥会随重定向泄露到第三方域名（本地两端口服务器实测可复现）。
// 与同文件的注释"避免 API Key 被带去第三方站点"对齐，把这些也一并纳入剥离。
const CREDENTIAL_HEADERS = [
  'authorization', 'cookie', 'proxy-authorization',
  'x-api-key', 'x-goog-api-key', 'x-goog-api-client',
  'anthropic-api-key', 'openai-api-key', 'api-key'
];

/**
 * 跨源重定向时的 Referer 处理。
 *
 * 2026-11-23 更正：不能直接删除 Referer —— B 站视频 CDN 靠它防盗链，删了会 403。
 * 但也不能原样带过去：Referer 的 path/query 里可能含一次性签名。折中为
 * “只保留 origin + path，丢掉 query/hash/userinfo”。
 * @returns {string} 清理后的 referer；空串表示删除
 */
export function safeRefererForCrossOrigin(raw) {
  try {
    const u = new URL(String(raw ?? ''));
    return `${u.origin}${u.pathname}`;
  } catch { return ''; }
}

/** Headers 版：跨源时把 Referer 收敛到 origin+path。 */
function sanitizeCrossOriginReferer(headers) {
  if (!headers || typeof headers.has !== 'function' || !headers.has('referer')) return;
  const safeRef = safeRefererForCrossOrigin(headers.get('referer'));
  if (safeRef) headers.set('referer', safeRef);
  else headers.delete('referer');
}

/**
 * 2026-11-24 修（P2）：普通对象版跨源头剥离，供 safeFetch / safeFetchBinary /
 *   safeFetchBinaryToFile 三条重定向路径共用。原先只有文本路径 safeFetch
 *   内联做了这件事，两条二进制路径漏掉 —— 而 media-download 插件正是用
 *   二进制路径下载群友给的 URL 并带 Cookie（B 站 SESSDATA）/ Referer，
 *   跨源 302 会把登录态令牌泄露给第三方域名。
 * 返回新对象（不原地改调用方的 headers），同源时原样返回。
 */
function stripCredentialsOnCrossOrigin(fromUrl, toUrl, headers) {
  if (!headers || typeof headers !== 'object') return headers;
  let fromOrigin = ''; let toOrigin = '';
  try { fromOrigin = new URL(fromUrl).origin; toOrigin = new URL(toUrl).origin; } catch { return headers; }
  if (fromOrigin === toOrigin) return headers;
  const out = { ...headers };
  // 头名大小写敏感：biliHeaders 传首字母大写的 'Cookie'/'Referer'，按小写比对后删。
  for (const k of Object.keys(out)) {
    if (CREDENTIAL_HEADERS.includes(k.toLowerCase())) delete out[k];
  }
  const refKey = Object.keys(out).find((k) => k.toLowerCase() === 'referer');
  if (refKey) {
    const safeRef = safeRefererForCrossOrigin(out[refKey]);
    if (safeRef) out[refKey] = safeRef;
    else delete out[refKey];
  }
  return out;
}
// 请求体已丢弃时这些头也必须删（否则服务端按 content-length 等 body，直接挂住）。
const BODY_HEADERS = ['content-type', 'content-length', 'content-encoding', 'transfer-encoding'];

async function discardBody(res) {
  try { await res.body?.cancel(); } catch { /* 已结束 / 已被读走 */ }
}

/**
 * 供扩展 `api.fetch` 使用的受保护 fetch。用法与平台 fetch 一致：
 *   `await guardedFetch(url, { method, headers, body, signal })` → Response
 *
 * @param {string|URL|{url:string}} input
 * @param {object} [init]         标准 fetch init（method / headers / body / signal / redirect）
 * @param {object} [opts]
 *   browseLocked  = true    浏览锁定开启时逐跳校验（与 web_fetch 工具同口径）
 *   allowPrivate  = undefined  未指定时跟随 security.allowPrivateImageHosts
 *   allowLoopback = undefined  未指定时跟随 security.allowLoopback（只放环回，不放 LAN）
 *   maxRedirects  = 5
 */
export async function guardedFetch(input, init = {}, { browseLocked = true, allowPrivate, allowLoopback, maxRedirects = MAX_REDIRECTS } = {}) {
  const doAllowPrivate = allowPrivate === undefined
    ? getConfig().security?.allowPrivateImageHosts === true
    : allowPrivate === true;
  const doAllowLoopback = allowLoopback === undefined
    ? getConfig().security?.allowLoopback === true
    : allowLoopback === true;

  const rawUrl = typeof input === 'string'
    ? input
    : (input instanceof URL ? input.href : String(input?.url ?? ''));
  if (!rawUrl) throw new Error('缺少请求地址');

  const redirectMode = String(init?.redirect || 'follow');
  if (!['follow', 'error', 'manual'].includes(redirectMode)) throw new Error(`redirect 取值不合法：${redirectMode}`);

  let method = String(init?.method || 'GET').toUpperCase();
  let body = init?.body;
  // 归一化成 Headers：跨源重定向要能删掉凭据类头，POST→GET 要能删掉体相关头。
  let headers;
  try { headers = new Headers(init?.headers ?? undefined); }
  catch { throw new Error('请求头不合法'); }

  let target = rawUrl;
  for (let hop = 0; ; hop += 1) {
    const { url } = await validateFetchUrl(target, { allowPrivate: doAllowPrivate, allowLoopback: doAllowLoopback });
    // 与 safeFetch 一致：锁定校验放在**发起连接之前**（连 DNS 都算白做，先拦掉）
    if (browseLocked) {
      const lock = checkBrowseLock(url.toString());
      if (!lock.allowed) throw new Error(`浏览锁定：${lock.host || '该地址'} 不在允许的域名清单内`);
    }

    const res = await globalThis.fetch(url.toString(), { ...init, method, body, headers, redirect: 'manual' });

    if (!REDIRECT_CODES.has(res.status)) return res;
    if (redirectMode === 'manual') return res;

    const location = res.headers.get('location');
    if (!location) return res;                    // 没有 Location 就不算真重定向，原样交给调用方
    if (redirectMode === 'error') {
      await discardBody(res);
      throw new TypeError('重定向被拒绝（redirect: "error"）');
    }
    await discardBody(res);
    if (hop >= maxRedirects) throw new Error('重定向次数过多，已停止');

    // 303，以及 301/302 上的 POST/PUT → 改 GET 且丢弃请求体（同 fetch 规范）
    if (res.status === 303 || ((res.status === 301 || res.status === 302) && (method === 'POST' || method === 'PUT'))) {
      method = 'GET';
      body = undefined;
      for (const h of BODY_HEADERS) headers.delete(h);
    } else if (body && typeof body?.getReader === 'function') {
      // 307/308 要原样重放请求体，流式 body 无法重放：明确报错，别发出一个空体请求
      throw new Error('重定向需要重放流式请求体，无法继续');
    }

    let next;
    try { next = new URL(location, url).toString(); }
    catch { throw new Error(`重定向地址不合法：${String(location).slice(0, 200)}`); }
    // 跨源重定向丢掉凭据类请求头，避免 key / cookie 被带去第三方站点
    if (new URL(next).origin !== url.origin) {
      for (const h of CREDENTIAL_HEADERS) headers.delete(h);
      sanitizeCrossOriginReferer(headers);
    }
    target = next;
  }
}

/** 下载二进制（图片，≤maxBytes 字节），返回 { buffer, contentType }。 */
export async function safeFetchBinary(urlString, maxBytes = 12 * 1024 * 1024, { browseLocked = false, headers = null, timeoutMs = null, proxy = '' } = {}) {
  const lock = browseLocked ? checkBrowseLock(urlString) : { enabled: false, allowed: true, host: '' };
  if (!lock.allowed) throw new Error(`浏览锁定：${lock.host || '该地址'} 不在允许的域名清单内`);
  // M4：timeoutMs 真的生效；proxy 不支持则明确告知一次（不静默忽略）
  const timeout = resolveTimeoutMs(timeoutMs);
  noteProxyUnsupported(proxy);
  const allowPrivate = getConfig().security?.allowPrivateImageHosts === true;
  const allowLoopback = getConfig().security?.allowLoopback === true;
  let { url, ip } = await validateFetchUrl(urlString, { allowPrivate, allowLoopback });
  for (let i = 0; i <= MAX_REDIRECTS; i++) {
    const result = await requestOnce(url, ip, { asBinary: true, maxBytes, headers, timeoutMs: timeout });
    if ([301, 302, 303, 307, 308].includes(result.statusCode)) {
      if (!result.redirect) throw new Error(`重定向缺少 Location: ${result.statusCode}`);
      const next = new URL(result.redirect, url).toString();
      // 2026-11-24 修（P2）：跨源剥离凭据头（与 safeFetch / guardedFetch 同口径）。
      headers = stripCredentialsOnCrossOrigin(url, next, headers);
      // 逐跳校验（同 safeFetch）：重定向目标也必须在白名单内
      if (browseLocked) {
        const nl = checkBrowseLock(next);
        if (!nl.allowed) throw new Error(`浏览锁定：重定向目标 ${nl.host || '未知'} 不在允许的域名清单内`);
      }
      ({ url, ip } = await validateFetchUrl(next, { allowPrivate, allowLoopback }));
      continue;
    }
    if (result.statusCode !== 200) throw new Error(`HTTP ${result.statusCode}`);
    // ⚠️（2026-10-12 r92 修）超限响应必须显式抛错，与 safeFetchBinaryToFile
    //   语义对齐：原实现把截断后的残缺 Buffer 当正常数据返回，调用方
    //   （image-cache / sticker-manager）的 `buffer.length > MAX_BYTES` 检查
    //   永远不成立（截断后长度恰好等于上限，`>` 为 false）→ 半张 JPEG/PNG
    //   被写进缓存，表现为"图能读到但花屏/解码失败"且缓存留下永久坏档。
    if (result.truncated) throw new Error('响应超过读取上限，已截断（数据不完整，拒绝采用）');
    return { buffer: result.body, contentType: result.contentType };
  }
  throw new Error('重定向次数过多，已停止');
}

// ── 流式落盘下载 ────────────────────────────────────────────────────────
//
// 与 safeFetchBinary 的分工：小文件（图片/表情）整读进内存更简单，继续走
// safeFetchBinary；大文件（视频，几十到 200MB）必须边收边写盘 —— 整读会把
// 进程内存顶到文件大小，多个视频并发时直接 OOM。
//
// SSRF 防护与 safeFetchBinary 完全同源：入口与**每一跳重定向**都过
// validateFetchUrl（DNS 全记录内网检查 + IP 固定防 rebinding），上限语义也
// 一致 —— 累计字节到达 maxBytes 即判"读满上限"（服务端文件 ≥ 上限，收到的
// 必是残缺数据），删掉半截文件并抛错，绝不把截断文件留给调用方。

/** 把一次响应流式写入 dest（200 时）；重定向只取 Location，响应体直接排空丢弃。 */
function requestToFile(url, ip, dest, { limit = Infinity, timeoutMs = 30000, headers = null } = {}) {
  return new Promise((resolve, reject) => {
    const mod = url.protocol === 'https:' ? https : http;
    const port = url.port || (url.protocol === 'https:' ? 443 : 80);
    const req = mod.request({
      hostname: ip,
      port,
      path: url.pathname + url.search,
      method: 'GET',
      headers: mergeExtraHeaders({
        host: url.host,
        'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) qq-agent/1.0',
        accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8,image/avif,image/webp,image/*;q=0.8',
        'accept-language': 'zh-CN,zh;q=0.9'
      }, headers),
      servername: url.protocol === 'https:' ? url.hostname : undefined,
      rejectUnauthorized: url.protocol === 'https:',
      // 大文件下载：这是 socket 空闲超时而非总时长上限 —— 数据持续流动时不触发，
      // 卡死的连接才会被掐掉（与 requestOnce 的行为一致，只是上限放宽到 timeoutMs）
      timeout: timeoutMs
    }, (res) => {
      const statusCode = res.statusCode || 0;
      const contentType = String(res.headers['content-type'] || '');
      if ([301, 302, 303, 307, 308].includes(statusCode)) {
        res.resume();   // 丢弃重定向页响应体，不落盘
        resolve({ statusCode, redirect: String(res.headers.location || ''), bytes: 0, contentType });
        return;
      }
      if (statusCode !== 200) {
        res.resume();   // 排空连接便于复用；错误响应体不落盘
        resolve({ statusCode, bytes: 0, contentType });
        return;
      }
      let total = 0;
      let settled = false;
      let ending = false;
      let overLimit = false;
      const finish = (val) => { if (settled) return; settled = true; resolve(val); };
      const fail = (err) => { if (settled) return; settled = true; try { res.destroy(); } catch { /* ignore */ } reject(err); };
      const out = fs.createWriteStream(dest, { flags: 'w' });
      res.on('data', (chunk) => {
        if (settled) return;
        total += chunk.length;
        if (total >= limit) {
          // 到达上限立即停止接收；但必须等写流真正关闭后再 resolve ——
          // 2026-11-23 修（P2）：旧实现 out.end() 后立刻 resolve，调用方 finally
          // 的 rmSync 可能在文件建出来之前执行 → 留下 0 字节空文件。
          overLimit = true;
          if (ending) return;   // 与下面的 res.on('end') 竞争时只 end 一次
          ending = true;
          try { res.pause(); } catch { /* ignore */ }
          out.end(() => {
            // 先 settle 再 destroy：destroy 可能同步触发 res 的 error，不能让它
            // 抢在 finish 前面把结果变成 ECONNRESET。
            finish({ statusCode, bytes: total, contentType, overLimit });
            try { res.destroy(); } catch { /* ignore */ }
          });
          return;
        }
        if (!out.write(chunk)) {
          // 背压：写盘跟不上网络就读慢一点，别把 chunks 全堆在内存里
          res.pause();
          out.once('drain', () => res.resume());
        }
      });
      res.on('end', () => {
        if (settled || ending) return;
        ending = true;
        out.end(() => finish({ statusCode, bytes: total, contentType, overLimit }));
      });
      res.on('error', fail);
      out.on('error', fail);
    });
    req.on('timeout', () => req.destroy(new Error(`请求超时：${url.hostname}`)));
    req.on('error', reject);
    req.end();
  });
}

/**
 * 流式下载到文件。成功返回 { bytes, contentType }；任何失败（非 200、超限截断、
 * 空响应、网络/磁盘错误、重定向超次）都会**删掉半截文件**再抛错 —— 调用方往往
 * 按"文件存在"判定成功，残缺文件留在盘上会被当成已下载。
 *
 * @param {string} urlString  下载地址
 * @param {string} destPath   目标文件路径（父目录不存在会自动创建）
 * @param {number} maxBytes   硬上限；累计字节**到达**该值即判超限（保守语义：
 *                            与 safeFetchBinary 的 readBounded 一致，宁可误杀
 *                            "恰好等于上限"的文件，也不放过被截断的残缺文件）
 * @param {object} [opts]     { timeoutMs = 30000 }（socket 空闲超时）、
 *                            { browseLocked = false }（浏览锁定逐跳校验）
 */
export async function safeFetchBinaryToFile(urlString, destPath, maxBytes, { timeoutMs = 30000, browseLocked = false, headers = null } = {}) {
  const dest = String(destPath || '');
  if (!dest) throw new Error('缺少目标文件路径');
  const limit = Math.max(1, Number(maxBytes) || 1);

  const lock = browseLocked ? checkBrowseLock(urlString) : { enabled: false, allowed: true, host: '' };
  if (!lock.allowed) throw new Error(`浏览锁定：${lock.host || '该地址'} 不在允许的域名清单内`);
  const allowPrivate = getConfig().security?.allowPrivateImageHosts === true;
  const allowLoopback = getConfig().security?.allowLoopback === true;

  fs.mkdirSync(path.dirname(dest), { recursive: true });
  let ok = false;
  try {
    let { url, ip } = await validateFetchUrl(urlString, { allowPrivate, allowLoopback });
    for (let i = 0; i <= MAX_REDIRECTS; i++) {
      const r = await requestToFile(url, ip, dest, { limit, timeoutMs, headers });
      if (r.redirect !== undefined) {
        if (!r.redirect) throw new Error(`重定向缺少 Location: ${r.statusCode}`);
        const next = new URL(r.redirect, url).toString();
        // 2026-11-24 修（P2）：跨源剥离凭据头（与另两条路径同口径）。
        headers = stripCredentialsOnCrossOrigin(url, next, headers);
        // 逐跳校验（同 safeFetch/safeFetchBinary）：重定向目标也必须在白名单内
        if (browseLocked) {
          const nl = checkBrowseLock(next);
          if (!nl.allowed) throw new Error(`浏览锁定：重定向目标 ${nl.host || '未知'} 不在允许的域名清单内`);
        }
        ({ url, ip } = await validateFetchUrl(next, { allowPrivate, allowLoopback }));
        continue;
      }
      if (r.statusCode !== 200) throw new Error(`HTTP ${r.statusCode}`);
      if (r.bytes === 0) throw new Error('下载内容为空');
      if (r.overLimit || r.bytes >= limit) throw new Error(`文件达到大小上限（${limit} 字节），已中止`);
      ok = true;
      return { bytes: r.bytes, contentType: r.contentType };
    }
    throw new Error('重定向次数过多，已停止');
  } finally {
    if (!ok) { try { fs.rmSync(dest, { force: true }); } catch { /* ignore */ } }
  }
}

/**
 * 图片地址校验（供 send_sticker / 图片下载使用）。
 * 默认内网地址一律拒绝；security.allowPrivateImageHosts=true 时全放行，
 * security.allowLoopback=true 时只放行环回（本机服务场景，LAN 仍拦）。
 */
export async function validateImageUrl(raw) {
  let url;
  try {
    url = new URL(String(raw ?? '').trim());
  } catch {
    throw new Error('图片地址不合法');
  }
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('只允许 http(s) 图片地址');
  if (getConfig().security?.allowPrivateImageHosts === true) return url.toString();
  const allowLoopback = getConfig().security?.allowLoopback === true;
  const { url: safeUrl } = await validateFetchUrl(url.toString(), { allowLoopback });
  return safeUrl.toString();
}
