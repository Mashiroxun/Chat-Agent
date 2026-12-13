// OpenAI 兼容 Chat Completions 客户端（非流式）。
// 支持工具调用、usage 统计、可自选模型 —— 这是与 DSH 解耦后的"大脑"接口。
import { getConfig } from './config.js';
import { dispatcherFor } from './proxy-agent.js';
import { resolveModelPrice, priceAt } from './model-prices.js';
import { skillManager } from './skills/manager.js';
import { describeNetError, guardedProviderFetch } from './providers.js';
import { annotateApiError } from './error-l10n.js';
import { normalizeProtocol, buildProtocolRequest, parseProtocolResponse, protocolModelsRequest, parseProtocolModels } from './api-protocols.js';
import { logger } from './logger.js';
import crypto from 'node:crypto';

// （joinUrl 已随多协议改造移入 api-protocols.js —— llm.js 不再自己拼端点 URL）

/**
 * 判断一次 HTTP 错误是否是「上下文超长」。
 * 2026-11-23：原来只认 OpenAI 措辞且只认 400 —— Anthropic 的
 * `prompt is too long: ... tokens > ... maximum`、Google 的
 * `input token count exceeds...` 都不命中，于是不触发 orchestrator 的裁剪自愈。
 */
export function isContextLengthError(status, text) {
  if (status !== 400 && status !== 413) return false;
  return /context[_ ]length|maximum context|too many tokens|reduce the length|prompt is too long|input token count exceeds|maximum number of tokens|上下文超|超出.*上限/i
    .test(String(text ?? ''));
}

export function authHeaders(apiKey, baseUrl = '', model = '', protocol = 'openai', chatKey = '') {
  // 与 api-protocols.js 的 bearerHeader 同口径：前端回传的掩码不是 Key，
  // 不能因为 extraHeaders 后于 bearerHeader 展开就把它重新写回 authorization。
  // ⚠️ 2026-11-22 修（P1）：Google 原生协议只认 x-goog-api-key，多带一个
  //   `Authorization: Bearer` 会被当成 OAuth 凭据直接 401；Anthropic 同理
  //   只认 x-api-key。Bearer 只给 OpenAI 家族。
  const proto = String(protocol || 'openai').toLowerCase();
  const openaiFamily = proto === 'openai' || proto === 'openai-responses' || proto === 'mistral';
  const key = String(apiKey ?? '').trim();
  const h = (openaiFamily && key && key !== '******') ? { authorization: `Bearer ${key}` } : {};
  // OpenCode Go 强制要求会话头做路由（缺了直接 400）。注意不能只认域名：
  // 走中转站转发时 baseUrl 不是 opencode.ai，只能靠模型 id 的 opencode-go/ 前缀识别。
  const opencode = /opencode\.ai/i.test(String(baseUrl)) || /^opencode-go\//i.test(String(model || ''));
  if (opencode && (openaiFamily || proto === 'anthropic')) {
    h['x-opencode-session'] = getOpencodeSessionId(chatKey);
    h['user-agent'] = 'qq-agent/0.3';   // 官方文档要求客户端自报身份，别用通用库名
    // OpenCode Go 的 Anthropic Messages 端点用 Authorization: Bearer（官方示例），
    // 不是 x-api-key；buildProtocolRequest 见到 authorization 就不会再补 x-api-key。
    if (proto === 'anthropic' && key && key !== '******') h.authorization = `Bearer ${key}`;
  }
  return h;
}

// OpenCode Go 会话 ID：**每个聊天对象一个**，同一个私聊 / 群聊全程复用。
//
// 2026-12-08 修（缓存 0% 根因）：官方文档要求「Send a stable session ID in
// x-opencode-session **for each conversation** so we can optimize routing and
// prompt caching」。旧实现是进程级一个 ID，所有群 / 私聊共用一个会话；
// Go 网关按 session 粘一个缓存分片，多个群各 15k 的 prefix 在同一个分片里
// 互相驱逐 —— 日志里实测两个群交替出现「98% / 0% / 99% / 0%」，每次切群
// 都把另一个群的前缀挤掉。改成按 chatKey 派生稳定 ID 后，每个群各占一个
// 分片，切群不再互相覆盖。
//
// 用 sha256 派生而不是 randomUUID：进程重启后同一个群仍是同一个 ID，
// 不会因为重启把已缓存的前缀全部作废。没有 chatKey 的辅助请求（标题 /
// 记忆整理 / 模型列表）继续用进程级兜底 ID，避免污染某个群的缓存分片。
const opencodeSessionByChat = new Map();
const OPENCODE_SESSION_CACHE_MAX = 256;
let opencodeFallbackSessionId = '';
function getOpencodeSessionId(chatKey = '') {
  const key = String(chatKey || '').trim();
  if (!key) {
    if (!opencodeFallbackSessionId) opencodeFallbackSessionId = `qqagent-${crypto.randomUUID()}`;
    return opencodeFallbackSessionId;
  }
  let id = opencodeSessionByChat.get(key);
  if (!id) {
    const digest = crypto.createHash('sha256').update(key).digest('hex').slice(0, 32);
    id = `qqagent-${digest}`;
    if (opencodeSessionByChat.size >= OPENCODE_SESSION_CACHE_MAX) {
      opencodeSessionByChat.delete(opencodeSessionByChat.keys().next().value);
    }
    opencodeSessionByChat.set(key, id);
  }
  return id;
}

/**
 * 合并两次真实请求的 usage（升额重试 / 兜底重发时用）。
 * 口径：prompt/completion/total 相加；cached 取两侧 prompt_tokens_details 之和。
 * 任一侧缺失就直接返回另一侧 —— 绝不能让"有一次没记账"变成"两次都没记"。
 */
export function mergeUsage(a, b) {
  if (!a) return b || null;
  if (!b) return a;
  // 2026-11-24 修（第五轮 P3）：合并前按 addUsage 同口径归一 —— 缓存字段认
  //   prompt_tokens_details.cached_tokens / prompt_cache_hit_tokens / 顶层 cached_tokens
  //   三种形态（usageHasCacheField 明确承认三种都在野外存在）；total 缺失按
  //   prompt+completion 回填。原先只认第一种、total 缺失按 0 计，空正文升额重试合并后
  //   缓存命中少记、total 偏小 → 命中率偏低、estimateCost 把缓存输入按全价计。
  const cachedOf = (u) => Number(u?.prompt_tokens_details?.cached_tokens ?? u?.prompt_cache_hit_tokens ?? u?.cached_tokens) || 0;
  const totalOf = (u) => Number(u?.total_tokens) || ((Number(u?.prompt_tokens) || 0) + (Number(u?.completion_tokens) || 0));
  const cachedA = cachedOf(a);
  const cachedB = cachedOf(b);
  const merged = {
    ...b,
    prompt_tokens: (Number(a.prompt_tokens) || 0) + (Number(b.prompt_tokens) || 0),
    completion_tokens: (Number(a.completion_tokens) || 0) + (Number(b.completion_tokens) || 0),
    total_tokens: totalOf(a) + totalOf(b)
  };
  if (cachedA + cachedB > 0) {
    merged.prompt_tokens_details = { ...(b.prompt_tokens_details || {}), cached_tokens: cachedA + cachedB };
  }
  return merged;
}

// ── LLM 扩展点信任边界（2026-12-06）──────────────────────────────────────
// llm.* provider 能拿到请求体 / 响应 / 端点配置，等价于“半个模型客户端”。
// 只有 builtin / trustedPlugins / forge 安装的模块（fullHostAccess=true）可以
// 提供这些能力；普通第三方即使声明了 capability 也不执行。
// 同时给 provider 的 api 是**只读副本且不含 apiKey**，避免插件读取或改写主 Key。
const LLM_RESULT_TRANSFORM_KEYS = new Set(['reasoning', 'usage', 'extraUsage']);

function skillIsTrustedForLlm(skillId) {
  try {
    return skillManager.registry.get(String(skillId || ''))?.fullHostAccess === true;
  } catch {
    return false;
  }
}

function trustedLlmProviders(capability, context = {}) {
  return skillManager.getCapabilityProviders(capability, context)
    .filter((p) => skillIsTrustedForLlm(p.skillId));
}

function publicApiForProvider(api) {
  // 2026-12-06（复核）：原来是浅冻结 `Object.freeze({...api, apiKey:''})`，
  //   但 api.fallbackModels 是数组，展开后仍与主配置共享同一个引用 ——
  //   provider 一个 push 就污染了后续所有请求的备选模型链。深拷贝一份再冻结。
  const src = api && typeof api === 'object' ? api : {};
  let copy;
  try { copy = structuredClone(src); }
  catch { try { copy = JSON.parse(JSON.stringify(src)); } catch { copy = { ...src }; } }
  copy.apiKey = '';
  return Object.freeze(copy);
}

function redactUsedApi(api) {
  return { ...(api && typeof api === 'object' ? api : {}), apiKey: '' };
}

/** 响应 message / finishReason 锁定：third-party after-response 不能注入 tool_calls。 */
function lockResponseShape(result) {
  try {
    const message = result?.message;
    if (message && typeof message === 'object') {
      if (Array.isArray(message.tool_calls)) {
        for (const call of message.tool_calls) {
          if (call && typeof call === 'object') {
            if (call.function && typeof call.function === 'object') Object.freeze(call.function);
            Object.freeze(call);
          }
        }
        Object.freeze(message.tool_calls);
      }
      Object.freeze(message);
    }
    Object.defineProperty(result, 'message', {
      value: message, writable: false, configurable: false, enumerable: true
    });
    Object.defineProperty(result, 'finishReason', {
      value: result.finishReason, writable: false, configurable: false, enumerable: true
    });
  } catch { /* 锁定失败不阻断调用；正常路径仍已限制 provider 来源 */ }
}


// ── 工具集合看门狗（2026-10-16）────────────────────────────────────────
// 为什么需要它：tools 段占提示词的 40%+，且排在 messages **之前**。所以只要
// 工具集合发生任何增删，byte-LCP 直接从 tools 段第一字节就断掉 —— 后面
// 全部内容（系统提示、人格、全部历史）一次性全价重算。
//
// 实测代价（2026-10-16 全天）：tools 哈希在 27/32/35/39/42/43 之间跳了 7 次，
// 每次切换后的第一条请求 miss 15,837~18,083 tok（命中率掉到 2%~15%）。
// 这 6 次切换贡献了 20:00 后 **22.3% 的总 miss**。
//
// 头号成因是**人为的**，不是代码 bug：
//   改内置插件 JS → 文件与随包基线不一致 → 准入闸拦截 → 该插件的工具静默消失
//   → 用户点信任 → 工具又回来。每次「消失-回来」就是一次 15k+ 的坑。
// 参见 SKILL 记忆：改内置插件 JS 后必须立即点信任。
//
// 为什么放在 llm.js：这里是唯一同时握有 tools 数组与 logger 的位置，且
// 指纹 fp 本来就在算 tools 哈希，顺手扩展成本为零。
//
// 只记工具**名**不记 description：description 可能因参数微调而变，但那不影响
// 「工具在不在」这个判断维度，混进来会产生大量无意义告警。
// 2026-11-19 修（第八轮 P3，与 listModels 2026-11-16 的修法对齐口径）：
// HTTP 错误体 / 响应预览原来原样回显进 error/logs/UI —— 中转端错误页常带
// 内网地址 / 凭据（同文件 listModels 已经"不回显响应体"，主聊天路径却原样
// 带出，两处口径相反）。这里不能整段删 —— isRetryableError 靠 message 里的
// /HTTP 429|rate limit|quota/ 分类重试 —— 改为**脱敏后回显**：URL、IPv4:port、
// 括号 IPv6、Bearer/sk- 前缀与 key/token 赋值形态的凭据、邮箱一律替换为
// 占位符，再按调用方要的长度截断。
function redactErrorBody(text, limit = 500) {
  const s = String(text ?? '')
    .replace(/https?:\/\/[^\s"'<>`]+/gi, '[URL已隐去]')
    .replace(/\b\d{1,3}(?:\.\d{1,3}){3}(?::\d{2,5})?/g, '[IP已隐去]')
    .replace(/\[[0-9a-fA-F:]+\](:\d{2,5})?/g, '[IPv6已隐去]')
    .replace(/\b(?:bearer\s+|sk-)[^\s"',;]+/gi, '[凭据已隐去]')
    .replace(/\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|token|authorization)\s*[:=]\s*\S+/gi, '[凭据已隐去]')
    .replace(/\b[\w.+-]+@[\w-]+\.[\w.]+\b/g, '[邮箱已隐去]');
  return s.length > limit ? s.slice(0, limit) : s;
}

const toolsWatch = { sig: '', count: 0 };

/**
 * 观察工具集合签名，变化时打一行 WARN 并列出工具名的增删。
 * 只在 real / warm 之外的任何变化都会记录；首次见到只记基线不告警。
 * 任何异常都吞掉 —— 看门狗绝不允许影响请求本身。
 */
function watchToolset(tls) {
  try {
    if (!Array.isArray(tls)) return;
    const names = tls
      .map((t) => (t && t.function && t.function.name) || t?.name || '')
      .filter(Boolean)
      .sort();
    // 空集合直接跳过：既可能是预热/裁剪阶段的中间态，也可能是异常输入。
    // 若把它当成「工具全没了」记进基线，下一次正常请求就会误报一次巨量变化。
    if (!names.length) return;
    const sig = names.join(',');
    if (sig === toolsWatch.sig) return;
    const prev = toolsWatch.sig;
    toolsWatch.sig = sig;
    const first = !prev;
    toolsWatch.count++;
    if (first) {
      logger.info('tools-watch', `基线：${names.length} 个工具 [${names.join(' ')}]`);
      return;
    }
    const before = new Set(prev.split(','));
    const after = new Set(sig.split(','));
    const added = names.filter((n) => !before.has(n));
    const removed = prev.split(',').filter((n) => n && !after.has(n));
    logger.warn(
      'tools-watch',
      `⚠️ 工具集合变化（第 ${toolsWatch.count} 次，${before.size} → ${after.size} 个）：` +
      `+[${added.join(' ')}] -[${removed.join(' ')}]。` +
      'tools 段排在 messages 之前，本次变化会让后续请求全量重算。' +
      '若涉及内置插件，通常是准入闸拦截导致 —— 请到「插件」页确认该模块已信任。'
    );
    } catch { /* 看门狗永不抛错 */ }
}

// ── user 消息分段指纹（2026-10-16）──────────────────────────────────────
// 为什么需要它：`req-fp` 只有一个 msgs 整体哈希，只能告诉你"变了"，
// 告诉不了你"哪一段变了"。而 session 快照（systemPrompt/userPrompt）
// **看不到插件注入段** —— 钩子在快照生成之后才改 messages：
//   - mem-layered 的七段注入（冲突提醒/待办/跨轮/重演/旧事/语义卡/旁听）
//   - sticker 的【可用表情包】
//   - keyword-reply 的【关键词自动回复（当前配置）】
// 实测缺口：`promptChars`（= systemPrompt+userPrompt）≈ 25.5K，而日志里
// prompt ≈ 23,000 tok ≈ 57.5K 字符，**差 32K 字符**全在这类不可见段里。
// tools 段稳定（在最前面）不产生 miss，所以嫌疑就落在插件注入段上 ——
// 尤其是那些被搬进【过去状态】**之前**（进稳定区）的段：它们一变，
// 后面整段 4,249 tok 的历史要连累重算。
//
// 做法：对最后一条 user 消息按 `\n\n【` 切段（buildUserPrompt 的
// parts.join('\n\n') 天然产生这个形态），逐段记「段头 + 长度 + 哈希」，
// 与**上一次 real 请求**逐段对比，任何一段哈希变了就打一行 WARN。
//
// 只记段头名与长度，不落正文 —— 与 req-fp 同规格，不泄露聊天内容。
//
// 为什么不做成"每轮都打全量指纹"：那会让日志涨几十倍，而诊断只需要
// 「哪一段变了」这一个信息。稳态时本函数一次 WARN 都不打，完全静默。
//
// ⚠️ 2026-11-12 改为**按群分桶**：原来 prev 是全局单槽，跨群切换时拿上一个群
//    的 body 当基线，报「6/10 段变化、断点推到最前」的假告警 —— 两个群的段
//    本来就不同（首段=角色卡、记忆、场景、过去状态全都群内私有）。改后对比
//    只在**同群**的相邻调用之间进行，跨群切换不再触发 seg-fp / body-lcp。
const BUCKET_MAX = 12;

function makeBucketStore() {
  return { map: new Map() };
}

function bucketGet(store, key) {
  const v = store.map.get(key);
  if (v !== undefined) {
    // 重新插入 = touch 到最新（Map 迭代按插入序，FIFO 淘汰最旧的）
    store.map.delete(key);
  }
  // ⚠️ 必须归一成 null：调用方用 `prev === null` 判首基线（沿用旧单槽口径），
  //    若返回 undefined 会穿透该判断，首次比较拿 undefined 去算 LCP ——
  //    TypeError 被外层 try/catch 吞掉，表现为「每个桶的第一轮日志静默丢失」。
  //    实测：2026-11-12 12:02 重启后 body-lcp 零基线，即此因。
  return v ?? null;
}

function bucketSet(store, key, val) {
  if (store.map.has(key)) store.map.delete(key);
  store.map.set(key, val);
  while (store.map.size > BUCKET_MAX) {
    store.map.delete(store.map.keys().next().value);
  }
}

/** 从 user 文本的【场景】段提取会话桶标识（群名 / 私聊 / unknown）。 */
function chatBucketOf(text) {
  const t = String(text || '');
  const m = t.match(/【场景】当前在群聊「([^」]{1,80})」/);
  if (m) return `群「${m[1]}」`;
  if (t.includes('【场景】当前在私聊')) return '私聊';
  return '(unknown)';
}

const segWatch = makeBucketStore();

/** 取消息的纯文本（content 可能是 string，也可能是多模态 parts 数组）。 */
function msgText(c) {
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) {
    return c.map((p) => (p && typeof p === 'object' ? p.text ?? '' : String(p ?? ''))).join('');
  }
  return '';
}

/**
 * 记录并对比 user 消息的分段指纹。仅对 tag 以 'real' 开头的调用生效 ——
 * 预热（warm:shape）用的是另一个 body，对比它只会污染基线。
 */
function watchUserSegments(msgs, tag) {
  try {
    if (!String(tag || '').startsWith('real')) return;
    if (!Array.isArray(msgs) || !msgs.length) return;
    let target = null;
    for (const m of msgs) if (m && m.role === 'user') target = m;
    if (!target) return;
    const text = msgText(target.content);
    if (!text) return;

    const h = (v) => crypto.createHash('sha1').update(v).digest('hex').slice(0, 8);
    // 按 \n\n【 切段；段头取到第一个】为止，无【 的开头归为「(角色设定)」。
    const parts = text.split('\n\n【');
    const segs = parts.map((p, i) => {
      const head = i === 0 ? '(首段)' : p.slice(0, p.indexOf('】') + 1);
      return { head, len: p.length, hash: h(p) };
    });
    const total = text.length;

    // 启动预热阶段会发一个**只有首段**的探针 body（用来确认 tools 能不能通）。
    // 拿它当基线会让紧随其后的第一条正常请求报假「段结构变化」。
    // 判据：user 消息短到装不下完整提示词（真实段序至少 6 段、近万字符）。
    if (segs.length < 3 || total < 2000) return;

    const bucket = chatBucketOf(text);
    const prev = bucketGet(segWatch, bucket);
    // parts 一起留着：算"段内真正变了多少字节"要用原文（只看长度不够）。
    bucketSet(segWatch, bucket, { segs, total, parts });
    if (!prev) {
      // 首轮只记基线：打印每段体积，装机后第一次就能看清提示词结构。
      logger.info(
        'seg-fp',
        `基线（${bucket}）：user ${total} 字符 / ${segs.length} 段 → ` +
        segs.map((s) => `${s.head}:${s.len}B`).join(' ')
      );
      return;
    }
    // 段数或段头集合变了 —— 说明提示词结构被改动（插件段增删），最严重。
    const prevHeads = prev.segs.map((s) => s.head).join('|');
    const curHeads = segs.map((s) => s.head).join('|');
    if (prevHeads !== curHeads) {
      logger.warn(
        'seg-fp',
        `⚠️ 提示词**段结构**变化：\n  旧: ${prevHeads}\n  新: ${curHeads}\n` +
        '段增删会让其后全部内容重算。若是插件注入段（如表情包/记忆）在' +
        '【过去状态】之前，请确认该段内容是否真的恒定。'
      );
      return;
    }
    // 结构一致，逐段比对哈希。
    const changed = [];
    for (let i = 0; i < segs.length; i++) {
      if (segs[i].hash !== prev.segs[i].hash) {
        changed.push(`${segs[i].head} ${prev.segs[i].len}→${segs[i].len}B`);
      }
    }
    if (changed.length) {
      // 缓存断点 = **最早**发生变化的那一段的段首。
      //
      // 为什么必须从前往后找（这是个很容易写反的地方）：
      // 前缀缓存保留的是最长公共前缀，一旦某段变了，它**后面的一切**都算新内容。
      // 所以断点位置由「最早的变段」决定，与后面还有几段变无关。
      // 早期版本从后往前找未变段，算出「其后 0 段需重算」这种自相矛盾的输出。
      let fromIdx = segs.findIndex((s, i) => s.hash !== prev.segs[i].hash);
      if (fromIdx < 0) fromIdx = segs.length - 1;
      // ⚠️ 只计**真的变了**的字节（2026-10-19 修）：旧实现把变化段整段计入，
      // 但【过去状态】是尾部追加的滚动段 —— 段内只动了最后 ~300B，却把整段
      // 4,635B 报成"需重算 1854tok"，而同一时刻 cache-stat 实测只有 469tok，
      // 虚高 4 倍。这里对首个变化段求段内 LCP，只计 LCP 之后的部分。
      const prevParts = prev.parts || prev.segs.map(() => '');
      let tailBytes = 0;
      let inSeg = 0;          // 首个变化段的段内 LCP：断点其实落在段内第几字
      for (let i = fromIdx; i < segs.length; i++) {
        if (i === fromIdx) {
          const a = String(prevParts[i] ?? '');
          const b = String(parts[i] ?? '');
          let k = 0;
          while (k < a.length && k < b.length && a[k] === b[k]) k++;
          inSeg = k;
          tailBytes += Math.max(0, b.length - k);
        } else {
          tailBytes += segs[i].len;
        }
      }
      const anchor = fromIdx > 0 ? segs[fromIdx - 1].head : '(无稳定段)';
      // tok 口径：本项目实测 15,088 字符 ≈ 14,819 tok（中文密集，约 1.02 字/tok）。
      // 旧实现按 /2.5 折算，等于把 400 tok 的未命中报成 160 —— 修完虚高后又变成低估。
      logger.warn(
        'seg-fp',
        `⚠️（${bucket}）${changed.length}/${segs.length} 段内容变化：${changed.join(' | ')}\n` +
        `  ⇒ 断点在【${segs[fromIdx].head}】段内第 ${inSeg} 字（段长 ${segs[fromIdx].len}，前一稳定段为【${anchor}】），` +
        `其后 ${segs.length - fromIdx} 段需重算（${tailBytes}B ≈${Math.round(tailBytes)}tok）` +
        (fromIdx === 0 ? '\n  ⚠️ 断点已推到最前 —— 检查是否有段被搬进稳定区却仍在变化。' : '')
      );
    }
  } catch { /* 永不抛错 */ }
}

// ── body 级 byte-LCP 观测（2026-10-16）──────────────────────────────────
// 为什么还需要它：watchUserSegments 只能告诉你「哪一段变了」，但答不了
// 「断点前到底有多少字节真的命中了」。实测两者差着一个量级：
//   seg-fp 算出的 Σ段增量 p50 = 188B（≈75 tok）
//   同一时刻 cache-stat 的 miss p50 = 596 tok
//   ⇒ 有 ~500 tok 的全价字节，**不在任何一个 user 分段里**。
//
// 候选去处（都不在 user 消息分段内）：
//   ① systemPrompt（session 有快照，但 tools 之后的拼接方式未知）
//   ② tools 段的 description/parameters（watchToolset 只比对了**工具名**，
//      没比对描述正文 —— 描述若随配置微调，同样击穿前缀）
//   ③ media-cap 裁剪后 body 的整体重排
//
// 这里直接对**整个 body** 求与上一轮的字节 LCP，把差额一次性定位：
// LCP 落在 body 的哪个偏移、那里前后是什么。不猜。
const bodyLcp = makeBucketStore();

/**
 * 描述 body 里某个字符偏移所处的位置（粗粒度，够定位用）。
 *
 * ⚠️ 回看窗口必须覆盖整个前缀而不是固定 4000 字符：断点可能落在
 * messages 段很靠后的地方（实测能到 99%），固定窗口会看不到 `"messages":[`
 * 标记，从而把一个明显在 messages 里的断点误报成「body 头部」——
 * 这个错误在第一次自测里就出现了（场景2：LCP=99.9% 却报 body 头部）。
 * 从串首扫一遍比开窗更简单，也就没有这个坑。
 */
function offsetHint(s, off) {
  const before = s.slice(0, off);
  const last = (re) => {
    let m, r = null;
    while ((m = re.exec(before))) r = m;
    return r;
  };
  const msgIdx = last(/"messages":\[/g);
  const toolIdx = last(/"tools":\[/g);
  if (toolIdx && (!msgIdx || toolIdx.index > msgIdx.index)) {
    const seg = before.slice(toolIdx.index);
    const name = (seg.match(/"name":"([^"]+)"/g) || []).pop();
    return `tools 段${name ? `（最后一个工具定义 ${JSON.stringify(name).slice(0, 40)}）` : ''}`;
  }
  if (msgIdx) {
    const seg = before.slice(msgIdx.index);
    const role = (seg.match(/"role":"(system|user|assistant|tool)"/g) || []).pop();
    return `messages 段（断点前最后一个 role=${role || '?'}）`;
  }
  return 'body 头部（model/temperature 等标量字段）';
}

function watchBodyLcp(body, tag) {
  try {
    if (!String(tag || '').startsWith('real')) return;
    const s = JSON.stringify(body);
    // 桶标识：从**任意** user 消息的【场景】段提取（与 seg-fp 同口径）。
    // ⚠️ 不能只看最后一条 —— 带图请求的最后一条 user 可能是纯媒体部件
    //    （没有场景文本），会掉进 (unknown) 桶与其它无标识请求互比（实测
    //    958KB 的多图请求就这样丢了群名）。倒序扫，取最近一个能识别的。
    let bucket = '(unknown)';
    if (Array.isArray(body?.messages)) {
      for (let i = body.messages.length - 1; i >= 0 && bucket === '(unknown)'; i--) {
        const m = body.messages[i];
        if (m && m.role === 'user') {
          const t = msgText(m.content);
          if (t) bucket = chatBucketOf(t);
        }
      }
    }
    const prev = bucketGet(bodyLcp, bucket);
    bucketSet(bodyLcp, bucket, s);
    if (prev === null) {
      logger.info('body-lcp', `基线（${bucket}）：body ${s.length} 字符`);
      return;
    }
    if (s === prev) return;
    // 二分求最长公共前缀（两串都按字节切分，等价于 byte-LCP）。
    let lo = 0, hi = Math.min(prev.length, s.length);
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (prev.slice(0, mid) === s.slice(0, mid)) lo = mid; else hi = mid - 1;
    }
    // 断点之后若还有 tools 段，它通常完全命中（tools 指纹没变，watchToolset 会报变化）。
    // 把整段 tools 计进"断点后全价"会让估算虚高一个量级：实测报 5067tok，
    // 同一时刻 cache-stat 的真实 miss 只有 484tok。这里只算到 `"tools":[` 之前。
    const toolsAt = s.indexOf('"tools":[');
    const tailEnd = toolsAt > lo ? toolsAt : s.length;
    const tail = tailEnd - lo;
    const hint = offsetHint(s, lo);
    // 断点处取一小段上下文，便于肉眼确认「变的是什么」。只取 60 字符。
    // 2026-10-23：识图请求的断点常落在 data:image/...;base64, 数据段里，60 字符的
    // 窗口会带出图片字节碎片落进日志文件（logs 会随排查/分享扩散）。长 base64 串
    // 一律脱敏成占位符 —— 定位「变的是哪一段」不需要图片内容本身。
    // 阈值取 16：JSON 键名/工具名都含下划线或不足长，段指纹/工具指纹 ≤12 位，都不会误伤。
    const around = s.slice(Math.max(0, lo - 30), lo + 30).replace(/\s+/g, ' ')
      .replace(/[A-Za-z0-9+/]{16,}={0,2}/g, (m) => `<base64:${m.length}B>`);
    logger.info(
      'body-lcp',
      `（${bucket}）body ${prev.length}→${s.length} 字符  LCP=${lo} (${(lo / s.length * 100).toFixed(1)}%)  ` +
      `断点后全价=${tail}B ≈${Math.round(tail)}tok  位置=${hint}  附近="${around}"`
    );
  } catch { /* 永不抛错 */ }
}

/**
 * 解析某个提供商记录的 API 协议（「API 协议」下拉，2026-10-19）。
 * 旧数据没有 apiProtocol 字段 → 'openai'，行为与从前完全一致。
 */
function protocolForProvider(cfg, providerId) {
  const pid = String(providerId ?? '').trim();
  if (!pid) return '';
  const p = (cfg?.providers || []).find((x) => x.id === pid);
  return normalizeProtocol(p?.apiProtocol || p?.api) === 'openai' ? '' : normalizeProtocol(p?.apiProtocol || p?.api);
}

/**
 * 解析**本次请求端点**的协议：显式 protocol > provider id > 与 baseUrl 相同的提供商。
 *
 * 2026-11-23 修（P1）：记忆整理、doctor、forge、fix、harness 等"独立模型"调用只传
 * `{baseUrl, apiKey, model}`。旧逻辑在 overrides 缺 protocol 时一路回落到**全局主
 * 提供商**的协议 —— 主模型与独立模型跨协议（OpenAI ⇄ Anthropic/Gemini）时必然拿错
 * URL/body，表现为 404/400，看起来却像用户填错了配置。
 *
 * 返回 '' 表示"没查出来"，交给调用方继续回落（保持老数据兼容）。
 * 注意：provider 上**显式写了** openai 也算查出来（返回 'openai'），不能返回 ''
 * 否则又会被全局的 anthropic 覆盖。
 */
function protocolOfEndpoint(cfg, api) {
  const explicit = String(api?.protocol ?? '').trim();
  if (explicit) return normalizeProtocol(explicit);
  const list = Array.isArray(cfg?.providers) ? cfg.providers : [];
  const declared = (p) => String(p?.apiProtocol ?? p?.api ?? '').trim();
  const pid = String(api?.provider ?? '').trim();
  if (pid) {
    const p = list.find((x) => x.id === pid);
    const d = declared(p);
    if (d) return normalizeProtocol(d);
  }
  const norm = (v) => String(v ?? '').trim().replace(/\/+$/, '').toLowerCase();
  const base = norm(api?.baseUrl ?? api?.baseURL);
  if (base) {
    const hit = list.find((x) => norm(x.baseURL ?? x.baseUrl) === base);
    const d = declared(hit);
    if (d) return normalizeProtocol(d);
  }
  return '';
}

/**
 * OpenCode Go 的 Claude 模型必须走原生 Anthropic Messages 端点：
 * OpenAI 兼容层会写 `cache_write_5m` 但 `cache_read` 恒 0；原生端点配合
 * system 上的 `cache_control` 才能读到稳定前缀（2026-12-10 实测）。
 */
function isOpencodeGoClaude(api) {
  return /opencode\.ai/i.test(String(api?.baseUrl || '')) && /^claude/i.test(String(api?.model || ''));
}

function opencodeGoAnthropicBase(baseUrl) {
  return String(baseUrl || '')
    .replace(/\/+$/, '')
    .replace(/\/openai\/v1(?:\/chat\/completions)?$/i, '/anthropic/v1');
}

/**
 * 解析当前 api 配置里真正该用的 API Key。
 *
 * 优先级：**当前选中的目录提供商的 Key > 顶层 api.apiKey**。
 *
 * 注意顺序很重要：api.apiKey 是手动模式遗留字段，一旦用户在 UI 里选了某个
 * 目录提供商，就该用它对应的 Key。否则会出现「选了 openrouter，却拿着 a6api 的
 * Key 去请求 openrouter.ai」的情况 —— 表现为全部会话 401 Missing Authentication。
 *
 * 兼容历史数据：providers[].apiKey 也可能存有明文（老配置），也认。
 */
export function resolveApiKey(cfg) {
  const pid = String(cfg?.api?.provider ?? '').trim();
  if (pid) {
    const fromDsh = String(cfg?.dshProviderKeys?.[pid] ?? '').trim();
    if (fromDsh && fromDsh !== '******') return fromDsh;
    const p = (cfg?.providers || []).find((x) => x.id === pid);
    const legacy = String(p?.apiKey ?? '').trim();
    if (legacy && legacy !== '******') return legacy;
  }
  const direct = String(cfg?.api?.apiKey ?? '').trim();
  return direct === '******' ? '' : direct;
}

/** 返回一个 key 已解析好的 api 配置（不影响配置本体）。 */
// 目标渠道注入（0.4.9.3 / 2026-11-04）：llm.target。
// 用途：按群/按时段切渠道、故障转移、灰度。返回对象形状同 cfg.api 且**必须带
// 非空 baseUrl**，否则回落默认解析（缺 baseUrl 的配置发出去只会得到 400）。
let apiProvider = null;

/**
 * 替换「本次请求用哪个 api 目标」的解析。
 * @param {null | ((cfg: object) => object)} fn
 */
export function setApiProvider(fn) {
  apiProvider = typeof fn === 'function' ? fn : null;
}

/** 当前是否注入了目标解析（诊断用）。 */
export function hasApiProvider() {
  return apiProvider !== null;
}

/** 测试用：直接拿当前生效的 api 目标（不要在生产代码里用）。 */
export function __effectiveApiForTest() {
  return effectiveApi();
}

/** 测试用：验证协议解析的优先级（生产代码不要用）。 */
export function __protocolOfEndpointForTest(cfg, api) {
  return protocolOfEndpoint(cfg, api);
}

function effectiveApi() {
  if (apiProvider) {
    const injected = apiProvider(getConfig());
    if (injected && typeof injected === 'object' && String(injected.baseUrl ?? '').trim()) return injected;
  }
  const cfg = getConfig();
  // protocol：当前选中提供商的 API 协议；空串 = openai（默认直通，与旧版为同一行为）
  return { ...cfg.api, apiKey: resolveApiKey(cfg), protocol: protocolForProvider(cfg, cfg.api?.provider) };
}

// ── R70：请求体媒体预算（2026-09-22 那次事故的兜底）────────────────────
// 现象：群友发一张图之后，它的 base64 就常驻在会话历史里，**后面每一轮都原样重发**，
// 于是单请求体从常态 ~30KB 一路涨到 **1,819,852 字符**（60 倍）。主线程每次都要
// 拼一份 1.8MB 的字符串再 JSON.stringify，多群并发时内存曲线直接顶上去 ——
// 日志的最后两条请求就是它，之后进程再没写下任何东西。
//
// 策略：只在真的超预算时才动手，且**从最早的媒体开始丢**，保证"这次刚发的那张图"
// 一定还在，机器人的看图能力不受影响。被丢的那部分换成一句话占位符，
// 模型仍能知道"这里曾经有张图"，不会莫名失忆。
//
// 为什么控制在 post() 里而不是改会话历史：历史序列的前缀是前缀缓存的命脉，
// 一旦就地改动就会污染后续所有请求。这里深拷贝后再发，**绝不回写**。
const MEDIA_CHAR_BUDGET = Number(process.env.QQ_AGENT_MEDIA_BUDGET) || 512 * 1024;

export function capRequestBodyMedia(body) {
  const none = { body, dropped: 0, before: 0, after: 0 };
  if (!body || !Array.isArray(body.messages)) return none;
  const items = [];
  let total = 0;
  for (let mi = 0; mi < body.messages.length; mi++) {
    const content = body.messages[mi]?.content;
    if (!Array.isArray(content)) continue;
    for (let pi = 0; pi < content.length; pi++) {
      const part = content[pi];
      if (!part || (part.type !== 'image_url' && part.type !== 'video_url')) continue;
      const url = String(part?.image_url?.url ?? part?.video_url?.url ?? '');
      if (!url) continue;
      total += url.length;
      items.push({ mi, pi, len: url.length });
    }
  }
  if (total <= MEDIA_CHAR_BUDGET || items.length === 0) return { body, dropped: 0, before: total, after: total };
  // 深拷贝：原对象属于调用方的会话历史，改它会把裁剪结果带回后续所有请求。
  const messages = JSON.parse(JSON.stringify(body.messages));
  let remaining = total;
  let dropped = 0;
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    if (remaining <= MEDIA_CHAR_BUDGET) break;
    // ⚠️ 最新那个媒体**无论如何保留**：本次对话要看的就是它，丢了机器人就"瞎了"。
    //    实测过这个坑：单张图本身就有 700KB（大于预算）时，老逻辑会一路丢到只剩
    //    文本，连用户刚发的那张也看不见。宁可让它超预算，也不能当着图说没看见。
    if (i === items.length - 1) break;
    const content = messages[it.mi]?.content;
    if (!Array.isArray(content)) continue;
    const wasVideo = content[it.pi]?.type === 'video_url';
    content[it.pi] = { type: 'text', text: wasVideo ? '[此处是较早的一张视频输入，因请求体超出预算已省略]' : '[此处是较早的一张图片输入，因请求体超出预算已省略]' };
    remaining -= it.len;
    dropped += 1;
  }
  return { body: { ...body, messages }, dropped, before: total, after: remaining };
}

/**
 * 按请求里的模态挑选专用模型。
 *
 * 背景：设置页有「图片输入专用模型」和「视频输入专用模型」两个字段 ——
 * 允许用一个便宜的纯文本模型聊天、只在真的要看图/看视频时才切到贵的多模态模型。
 * 但此前这两个字段**只被存下来、从来没有任何代码读取**：
 * 用户在 UI 里填了模型，实际请求还是走主模型 —— 填了不起作用。
 *
 * 现在在这里生效：扫描本次 messages，出现 video 部分就优先用 videoModel，
 * 出现图片部分就用 visionModel（视频优先，因为视频能同时包含图片部分）。
 *
 * 位置放在 effectiveApi 之后、只在**主调用路径**生效：
 *   · 记忆整理等显式传 overrides 的调用不受影响（它有自己指定的模型）
 *   · 备选模型降级也不受影响（overrides 已由候选序列给出）
 * 这样"切专用模型"不会意外覆盖用户明确指定的模型。
 */
function specializedModelFor(messages, cfg) {
  if (!Array.isArray(messages)) return '';
  let hasImage = false;
  let hasVideo = false;
  for (const m of messages) {
    const content = m?.content;
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      if (part?.type === 'video_url') hasVideo = true;
      else if (part?.type === 'image_url') hasImage = true;
      if (hasVideo) break;
    }
    if (hasVideo) break;
  }
  if (hasVideo) {
    const v = String(cfg?.api?.videoModel ?? '').trim();
    if (v) return v;
  }
  if (hasImage || hasVideo) {
    const v = String(cfg?.api?.visionModel ?? '').trim();
    if (v) return v;
  }
  return '';
}

/**
 * 解析「图片/视频专用模型」的完整路由（0.4.9.2 外部反馈 bug 修复）。
 *
 * 旧行为只换 model 名：专用模型配在**别的服务商**上时，请求拿着专用模型的
 * 模型名发往主模型的 baseUrl —— 404/400，整轮会话失败。
 * 现在按模型名在 providers 注册表里找归属：
 *   ① 没媒体部件 / 没配专用模型 → 原样返回（forced=''）
 *   ② 专用模型就在主端点（baseURL 相同）→ 只换名（保留账号池挑好的 Key）
 *   ③ 注册表里有提供商托管此模型 → 连 baseUrl / apiKey / 协议 / provider 一起切
 *   ④ 找不到归属 → 只换名（保持旧行为；同端点自会报错，但不至于指向别家）
 * @returns {{api: object, forced: string}} forced 为空表示未切专用模型。
 */
export function resolveSpecializedRoute(messages, cfg, api) {
  const forced = specializedModelFor(messages, cfg);
  if (!forced || !api || forced === api.model) return { api: api ?? {}, forced: '' };
  const providers = Array.isArray(cfg?.providers) ? cfg.providers : [];
  const hit = providers.find(
    (p) => Array.isArray(p?.models) && p.models.some((x) => String(x) === forced)
  );
  if (!hit) return { api: { ...api, model: forced }, forced };
  // 主端点本来就托管这个模型 → 只换名，别把账号池挑好的 Key 冲掉
  if (String(hit.baseURL ?? '').trim() === String(api.baseUrl ?? '').trim()) {
    return { api: { ...api, model: forced }, forced };
  }
  const ep = resolveProviderEndpoint(hit.id, cfg);
  if (!ep) return { api: { ...api, model: forced }, forced };
  return {
    api: {
      ...api,
      baseUrl: ep.baseUrl,
      // 2026-11-27 BUGHUNT-Y2 BUG-1：这是跨 provider 分支（baseURL 不同），
      // ep.apiKey || api.apiKey 会在专用模型所属 provider 没配 Key 时，把主
      // provider 的 Key 发往第三方端点 —— 凭据泄露。跨 provider 绝不能 fallback，
      // 空就是没配（让请求按未鉴权失败，而不是带着别人的 Key 出门）。
      apiKey: ep.apiKey,
      protocol: ep.protocol,
      provider: hit.id,
      model: forced
    },
    forced
  };
}

/**
 * 解析某个提供商 id 对应的 { baseUrl, apiKey }。
 * 用于备选模型跨提供商切换：备选项指定了 provider 时，要用那个提供商的
 * baseUrl + Key 发请求，而不是主模型的。
 * 找不到该提供商时返回 null（调用方应跳过这个备选）。
 * @param {string} providerId 提供商 id
 * @param {object} [cfgNow] 可选传入配置（2026-11-12 加）：图片/视频专用模型路由
 *   用调用方持有的 cfg 做归属判定，必须用**同一份**数据解析端点，否则测试注入
 *   的提供商会被 getConfig() 的真实配置顶掉（表现为永远查不到）。
 */
function resolveProviderEndpoint(providerId, cfgNow) {
  const cfg = cfgNow || getConfig();
  const pid = String(providerId ?? '').trim();
  if (!pid) return null;
  const p = (cfg.providers || []).find((x) => x.id === pid);
  if (!p || !String(p.baseURL ?? '').trim()) return null;
  const key = String(cfg.dshProviderKeys?.[pid] ?? p.apiKey ?? '').trim();
  return {
    baseUrl: String(p.baseURL).trim(),
    apiKey: key === '******' ? '' : key,
    // 备选模型切提供商时协议跟着走：Anthropic 提供商的备选必须仍走 Messages API
    protocol: normalizeProtocol(p.apiProtocol || p.api)
  };
}

/**
 * 构建"主模型 + 备选模型"的候选请求序列。
 * 第一项永远是当前主模型；之后按 api.fallbackModels 顺序追加。
 * 每项是一个可直接传给 chatCompletion 的 overrides 对象。
 */
function buildCandidateApis() {
  const cfg = getConfig();
  const main = effectiveApi();
  const candidates = [{ overrides: null, label: main.model || '(未设置模型)' }];   // null = 用 effectiveApi()
  const fallbacks = Array.isArray(cfg.api?.fallbackModels) ? cfg.api.fallbackModels : [];
  for (const fb of fallbacks) {
    const model = String(fb?.model ?? '').trim();
    if (!model) continue;
    const pid = String(fb?.provider ?? '').trim();
    if (pid) {
      const ep = resolveProviderEndpoint(pid);
      if (!ep) continue;   // 提供商不存在/无 baseUrl，跳过这个备选
      candidates.push({
        overrides: { ...main, ...ep, model, provider: pid },
        label: `${model} @ ${pid}`
      });
    } else {
      // 未指定 provider：沿用主模型的 baseUrl + Key，只换模型 id
      candidates.push({ overrides: { ...main, model }, label: model });
    }
  }
  return candidates;
}

/**
 * 判断一个错误是否值得重试。
 *
 * 可重试（多半是暂时性的，再试一次可能就好）：
 *   - 网络层失败 / 超时 / 连接被重置
 *   - HTTP 5xx（服务端出问题）
 *   - HTTP 429（限流，等一会儿再来）
 *   - 响应解析失败（偶发的空响应/截断）
 *
 * 不重试（重试也不会变好，只会浪费额度）：
 *   - HTTP 4xx：401 密钥错、400 请求体错、403 无权限、404 模型不存在
 *   - 主动中止（abort）
 */
export function isRetryableError(error) {
  const msg = String(error?.message ?? error ?? '');

  // ⚠️ 请求已发出后的超时**一律不重试**（2026-10-07 修）。
  //   见 chatCompletion 里抛错处的说明：那种超时多半意味着"上游已计费、响应没回来"，
  //   重发= 重复计费。error.noRetry 由抛出方标记，这里优先于下面所有关键词规则。
  if (error?.noRetry === true) return false;

  // 主动中止（用户/系统取消）：重试没有意义
  if (/aborted|中止|已取消|cancel/i.test(msg)) return false;

  // 2026-12-04（P2）：结构化状态码优先 —— 200 + {"error":{code:503}} 这种
  // 网关回包不经过 HTTP 状态，只在 error.status 上带码；旧实现只看文案，
  // "The model is overloaded" 不匹配任何关键词 → 被当成永久失败。
  const st = Number(error?.status);
  if (Number.isFinite(st) && st > 0) {
    if (st === 408 || st === 429 || (st >= 500 && st < 600)) return true;
    if (st >= 400 && st < 500) return false;
  }

  // 明确的客户端错误：重试也不会变好，只会白烧额度
  // （2026-11-24 第五轮 P3：补 402 欠费 —— 原先报错体含 "quota" 被 :755 判可重试，
  //   确定性失败每条消息多退避重试 3 次）
  if (/HTTP\s*(401|400|402|403|404|405|409|413|422)/i.test(msg)) return false;
  if (/unauthorized|forbidden|invalid api.?key|incorrect api.?key/i.test(msg)) return false;
  // 2026-11-24 修（第五轮 P3）：baseUrl 非法（漏 https://）时 joinUrl 吞错、fetch 抛
  //   URL 解析异常被 :760 的「模型请求失败」兜底判可重试 —— 配置错误永远修不好，不该重试。
  if (/Invalid URL|Failed to parse URL/i.test(msg)) return false;

  // 明确的暂时性故障（408 请求超时同样值得退避重试一次 —— 2026-09-25 补）
  if (/HTTP\s*(5\d\d|408)/i.test(msg)) return true;                  // 5xx + 408
  if (/429|rate.?limit|限流|too many requests|quota/i.test(msg)) return true;
  if (/overloaded|service unavailable|try again later/i.test(msg)) return true;
  if (/超时|timeout|timed out/i.test(msg)) return true;

  // 网络层：错误码太多列不全（bad port、EHOSTUNREACH、证书、DNS…），
  // 凡是带 "模型请求失败" 前缀的都是 fetch 抛的，统一视为可重试
  if (/模型请求失败/.test(msg)) return true;
  if (/ETIMEDOUT|ECONNRESET|ECONNREFUSED|ECONNABORTED|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|EPIPE|socket hang up|fetch failed|network/i.test(msg)) return true;

  // 响应解析失败（偶发空响应/截断）
  if (/无法解析的 JSON|Unexpected end|unexpected token|JSON/i.test(msg)) return true;

  // 兜底：模型 API 类错误默认不重试（避免未知错误疯狂重试）
  return false;
}

/**
 * 带重试的单次对话请求。
 *
 * 两层容错：
 *   1. **同模型重试**：网络抖动/5xx/429 时，同一模型指数退避重试（1s→2s）。
 *   2. **备选模型降级**：主模型重试后仍失败，且错误可重试时，
 *      逐个用 api.fallbackModels 里的备选模型重试，直到某个成功。
 *
 * 注意：这里重试的是**同一轮**请求，messages 不变，所以是幂等的，
 * 不会造成重复发言。会话级的整体重试在 orchestrator 里做。
 *
 * @param {object} args 同 chatCompletion
 * @param {number} [retries=2] 每个模型最多额外重试几次（默认 2，即每模型最多 3 次尝试）
 * @returns {Promise<{message, usage, raw, model, _usedModel, _usedApi}>}
 *   额外带 _usedModel（实际成功的模型 id）与 _usedApi（实际使用的端点配置），
 *   调用方据此同步 session.model / session.vendor，保证成本看板的「渠道:模型」同源。
 */
/**
 * @param {object} args 与 chatCompletion 相同
 * @param {number} [retries=2] 候选模型内每个端点的重试次数
 * @param {{ onAttempt?: (() => void) | null }} [opts] onAttempt：**每次真实尝试前**回调
 *   （M3，2026-10-14 加）。orchestrator 用它做"单次唤醒请求预算"的实时扣减 ——
 *   轮级扣减会低估 (1+重试)×(备选数) 倍的计费请求量。
 */
// ── 短期降级记忆（2026-11-29 BUGHUNT-Z2 BUG-1，P1）────────────────────────
// 键 = label|model，值 = 该候选"暂时别用"的到期时间戳。某候选出现可重试失败
// （5xx/超时）后记 60 秒，期间后续工具循环轮次直接跳过它，避免每轮都重打主模型
// 把唤醒请求预算烧光；60 秒后自动重探。非可重试错误（4xx/上下文超长）不记。
const DEGRADE_MEMO_TTL_MS = 60 * 1000;
const degradeMemo = new Map();

function degradeKey(c) {
  return `${c?.label || ''}|${c?.overrides?.model || c?.overrides?.baseUrl || ''}`;
}

function degradeMemoActive(c, nowMs = Date.now()) {
  const until = degradeMemo.get(degradeKey(c));
  return Number.isFinite(until) && until > nowMs;
}

function degradeMemoMark(c) {
  if (degradeMemo.size > 64) degradeMemo.clear();
  degradeMemo.set(degradeKey(c), Date.now() + DEGRADE_MEMO_TTL_MS);
}

function degradeMemoClear(c) {
  degradeMemo.delete(degradeKey(c));
}

export async function chatCompletionWithRetry(args, retries = 2, { onAttempt = null } = {}) {
  // ── 调用方显式给了 overrides 时，候选序列就只有它一个（2026-10-27 修）──────
  // 曾无条件用 buildCandidateApis() 的候选覆盖 args.overrides —— 而候选第一项恒为
  // null（= 跟随全局主模型），下面 `chatCompletion({ ...args, overrides })` 里
  // 展开在后的 overrides 赢，调用方传的专用配置**被整个丢掉**。
  // 后果：自检页「模型设置」里填好并保存、界面也提示"已切换为独立配置"，但
  // /api/doctor/ask 实际仍走全局模型（成本也记到全局渠道名下）—— 用户填了不生效。
  // 受影响的还有锻造台的起草/适配/升级、开发工单（devApi）等 10 处调用。
  //
  // 修正后的语义：显式 overrides = "这个页面指定了什么就用什么"，不并回全局备选链。
  // 与 chatCompletion 里"传了 overrides 就绕开账号池与专用模型切换"是同一条隔离约定
  // （见该函数注释）—— 独立配置的价值就在于隔离，不该被主模型/备选链覆盖。
  // 代价：专用配置本身填错时会真的失败（不再偷偷退回全局）。这是**正确**的失败，
  // 且自检页有「连接检测」可以先验一遍。
  const candidates0 = args?.overrides
    ? [{ overrides: args.overrides, label: args.overrides.model || '(专用模型)' }]
    : buildCandidateApis();
  // 2026-11-29 BUGHUNT-Z2 BUG-1（P1）：每轮工具循环都会重新调本函数，而它总是
  // 从 candidates[0]（主模型）开始 —— 主模型挂了时，3 轮工具循环 × (3 重试+备选)
  // 会把 12 点唤醒预算烧光，第 4 轮直接"请求数超限"报错，群里零回复。
  // 加一层短期降级记忆：某候选可重试失败（5xx/超时）后 60 秒内直接跳过它，
  // 让后续轮次一步到位用备选；60 秒后自动重探，主模型恢复即回归。
  // 2026-11-29 修：这里必须是 let —— 2026-11-29 降级记忆那次改动误写成 const，
  //   多个候选且都不在降级期时 `candidates = alive` 抛 TypeError，所有正常多模型
  //   调用（主+备选）直接崩掉。
  let candidates = candidates0;
  if (candidates.length > 1) {
    const nowMs = Date.now();
    const alive = candidates.filter((c) => !degradeMemoActive(c, nowMs));
    if (alive.length) candidates = alive;
  } else if (degradeMemoActive(candidates[0], Date.now())) {
    // 只有一个候选（用户在页面指定了专用模型）就不跳过，避免完全无模型可用
  }
  let lastError = null;
  // A2（收包人报告 2026-10-27）：推理模型把 max_tokens 全花在 thinking 上，
  // 正文 0 字 + finishReason=length。旧实现对这种"成功响应"不做任何处理，
  // 直接把空正文交回上层 → "模型没有返回正文"。插件各自手写 3 档额度阶梯
  // 不可能覆盖核心调用，所以核心在这里统一兜：升额度重试一次（每次
  // chatCompletionWithRetry 最多一次，防止阶梯失控烧钱），可用
  // api.emptyLengthUpgrade === false 关掉。
  let emptyLengthUpgraded = false;

  for (let ci = 0; ci < candidates.length; ci++) {
    const { overrides, label } = candidates[ci];
    // 主模型失败且要切备选时，先提示一次（让用户在日志里看到降级发生）
    if (ci > 0) {
      console.warn(`[llm] 主模型重试仍失败，切换到备选模型 ${ci}/${candidates.length - 1}：${label}`);
      try { logger.warn('llm', `主模型重试仍失败，切换备选模型 ${ci}/${candidates.length - 1}：${label}`); } catch { /* ignore */ }
    }
    for (let attempt = 0; attempt <= retries; attempt++) {
      // 外部已中断（如调用方的 AbortSignal）就别再发起注定失败的请求 ——
      // 曾经退避 sleep 期间不看中断，最多再白打一次 API（白花一份钱）
      if (args?.signal?.aborted) throw args.signal.reason ?? new Error('aborted');
      try {
        // M3：记账回调绝不允许影响请求本身（它只是计数器），异常一律吞掉；
        // 但预算超限是控制信号（2026-12-13 A1），必须原样上抛终止后续尝试。
        try { onAttempt?.(); } catch (error) { if (error?.budgetExceeded) throw error; /* ignore */ }
        // 透传给内部降级重试：那也是一次真实计费请求，必须同样扣预算
        const r = await chatCompletion({ ...args, overrides, onDegradeAttempt: onAttempt });
        r._usedModel = r.model || (overrides?.model ?? getConfig().api?.model ?? '');
        // Z2 BUG-1：该候选成功了，清掉它的失败记忆（主模型恢复后立刻回归）
        degradeMemoClear(candidates[ci]);
        // 把"这次实际用的端点"一并带回去：备选模型可能来自**另一个 provider**，
        // 调用方要据此同步 vendor，否则成本看板的「渠道：模型」聚合会串味。
        // L1：优先用 chatCompletion 内部记下的 _usedApi（它包含账号池挑中的端点），
        // 没有才退回 overrides / 主配置。
        r._usedApi = redactUsedApi(r._usedApi ?? overrides ?? getConfig().api);
        // ── A2 空正文升额度重试（一次）──────────────────────────────
        const msg = r?.message;
        const emptyLength = r?.finishReason === 'length'
          && !String(msg?.content ?? '').trim()
          && !(Array.isArray(msg?.tool_calls) && msg.tool_calls.length);
        if (emptyLength && !emptyLengthUpgraded && getConfig().api?.emptyLengthUpgrade !== false) {
          emptyLengthUpgraded = true;
          const base = Number(args?.maxTokens) > 0 ? Number(args.maxTokens) : 4096;
          const bump = Math.min(32768, base * 4);
          console.warn(`[llm] ${label} 正文为空且 finishReason=length（推理把额度花完了），升 max_tokens ${base}→${bump} 重试一次`);
          try { logger.warn('llm', `${label} 空正文 + finishReason=length，升 max_tokens ${base}→${bump} 重试一次`); } catch { /* ignore */ }
          try {
            // 记账口径与正常尝试一致：升额重试也是一次真实请求
            try { onAttempt?.(); } catch (error) { if (error?.budgetExceeded) throw error; /* ignore */ }
            const r2 = await chatCompletion({ ...args, maxTokens: bump, overrides, onDegradeAttempt: onAttempt });
            // ⚠️ 2026-11-18 修（P2）：第一次请求是**真实计费**的（推理模型常把整整
            //   数千输出 token 花在 thinking 上，正文为空）。原实现 `return r2` 把
            //   r.usage 整份丢掉 → 用量页 / 账本 / 遥测 / 成本看板对这类会话系统性偏低，
            //   而 onAttempt 已经按两次扣过预算，数字自相矛盾。
            r2.usage = mergeUsage(r.usage, r2.usage);
            // 2026-11-25 修（历轮暂缓项复核）：reasoning tokens 等附加统计记在
            //   result.extraUsage（applyResultTransforms / llm.usage 写入），而
            //   mergeUsage 只合 usage 三件套。原实现直接 return r2，首个请求的
            //   extraUsage 整份丢失 —— 推理模型空正文升额路径 reasoning tokens
            //   系统性少记一次。按 key 累加两侧同口径合并。
            if (r.extraUsage && typeof r.extraUsage === 'object') {
              const mergedExtra = { ...r.extraUsage };
              if (r2.extraUsage && typeof r2.extraUsage === 'object') {
                for (const [k, v] of Object.entries(r2.extraUsage)) {
                  mergedExtra[k] = (Number(mergedExtra[k]) || 0) + (Number(v) || 0);
                }
              }
              r2.extraUsage = mergedExtra;
            }
            // 升额后也空（模型就是不吐正文）→ 仍返回这次结果，但给上层留痕
            r2._usedModel = r2.model || r._usedModel;
            r2._usedApi = redactUsedApi(r2._usedApi ?? r._usedApi);
            r2._emptyLengthUpgrade = { from: base, to: bump, stillEmpty: !String(r2?.message?.content ?? '').trim() };
            return r2;
          } catch (upgradeError) {
            // 2026-12-13（A3）：取消或预算超限不是"可恢复的升额失败"。
            // 旧实现把 signal.reason 吞掉并返回首轮空结果，上层误判成功。
            if (args?.signal?.aborted) throw args.signal.reason ?? upgradeError;
            if (upgradeError?.budgetExceeded) throw upgradeError;
            // 升额重试失败不吞掉原响应：空正文总比直接报错强（保持旧行为兜底）
            try { logger.warn('llm', `升额重试失败，退回原响应：${String(upgradeError?.message ?? upgradeError).slice(0, 200)}`); } catch { /* ignore */ }
            r._emptyLengthUpgrade = { from: base, to: bump, failed: true };
            return r;
          }
        }
        return r;
      } catch (error) {
        lastError = error;
        // 预算超限是终止信号：不再重试、不再换备选模型。
        if (error?.budgetExceeded) throw error;
        if (attempt >= retries || !isRetryableError(error)) break;   // 换下一个候选模型
        const wait = 1000 * Math.pow(2, attempt);   // 1s, 2s
        console.warn(`[llm] 请求失败（${label}，第 ${attempt + 1} 次尝试），${wait}ms 后重试：${error?.message ?? error}`);
        try { logger.warn('llm', `请求失败（${label}，第 ${attempt + 1} 次尝试），${wait}ms 后重试：${String(error?.message ?? error).slice(0, 300)}`); } catch { /* ignore */ }
        // 退避等待可被 signal 打断：中止时立刻抛出，不再等下一次注定失败的请求
        const signal = args?.signal ?? null;
        await new Promise((resolve, reject) => {
          const t = setTimeout(() => { signal?.removeEventListener?.('abort', onAbort); resolve(); }, wait);
          const onAbort = () => { clearTimeout(t); reject(signal.reason ?? new Error('aborted')); };
          if (signal?.aborted) { clearTimeout(t); reject(signal.reason ?? new Error('aborted')); return; }
          signal?.addEventListener?.('abort', onAbort, { once: true });
        });
      }
    }
    // 该候选的所有重试都失败了：只有错误可重试才值得试下一个备选；
    // 4xx（密钥错/参数错）换模型通常也没用，但备选可能用不同提供商，仍继续尝试。
    //
    // Z2 BUG-1：可重试失败（5xx/超时）写入短期记忆，后续轮次直接跳过该候选。
    if (lastError && !lastError.noFallback && (lastError.degradable === true || isRetryableError(lastError))) {
      degradeMemoMark(candidates[ci]);
    }
    // 组E P1 / Z2 BUG-2（P2）：上下文超长时**不该**一刀切放弃备选 —— 不同模型的
    // 上下文窗口不同，"主模型太小"恰恰是大窗口备选能救的场景。原实现直接 break
    // 让兜底形同虚设；改为继续试下一个候选（每个候选内不再重试），都不行再抛给
    // orchestrator 走激进裁剪自愈。
    if (lastError?.noFallback) continue;
  }
  throw lastError ?? new Error('模型请求失败（主模型与全部备选均不可用）');
}

/**
 * 单次对话请求。messages 为 OpenAI 格式；tools 为 OpenAI function 格式（可为空）。
 * 返回 { message, usage, raw }；usage 形如 { prompt_tokens, completion_tokens, total_tokens }。
 * overrides: { baseUrl, apiKey, model, timeoutMs } 可选，用于记忆整理专用模型等场景。
 *
 * ── Skill 扩展点（本函数只做"发送"，不实现任何厂商特有逻辑）──────────────
 *   llm.request-params   在发请求前改写 body（如各家的 thinking/reasoning 参数）
 *   llm.response         在解析响应后加工结果（如提取 reasoning_content）
 *   llm.usage            额外统计 usage（如 reasoning tokens）
 *   llm.retry-advisor    请求被网关拒绝时，判断"去掉某些参数重发一次"是否值得
 *
 * ⚠️ 关键边界：Skill **不能**自己发起请求或自己重试。
 *    超时、abort、重试次数、计费、日志、fallback 模型都必须留在这里，
 *    否则会出现"Skill 悄悄多打一次 API"这种既难发现又烧钱的问题。
 *    所以 Skill 只能给函数（改 body / 给建议），重试动作由本函数执行。
 */
export async function chatCompletion({ messages, tools = null, toolChoice = 'auto', temperature = null, signal = null, overrides = null, skillContext = null, maxTokens = 0, buildOnly = false, tag = 'call', sameBody = null, timeoutMs: timeoutMsOpt = 0, onDegradeAttempt = null }) {
  const baseApi = overrides || effectiveApi();
  // 主调用路径才切"图片/视频专用模型"（见 specializedModelFor 注释）
  let api = baseApi;
  let poolAccountId = '';
  if (!overrides) {
    // ── 账号池（account-pool Skill）：在主调用路径上挑一个端点 ──
    // 每次真实请求都重新挑，所以多轮对话里自然轮转，而不是"整轮锁死一个端点"。
    // 池子为空 / 全部冷却时返回 null，行为与没有这个 Skill 时完全一致。
    // 备选模型降级路径（overrides 非空）刻意**不**走池：那些候选是用户显式排队指定的。
    try {
      for (const p of trustedLlmProviders('llm.endpoint-pick', {})) {
        const picked = p.fn({ model: baseApi.model });
        const pickedBaseUrl = String(picked?.baseUrl ?? '').trim();
        if (pickedBaseUrl) {
          poolAccountId = picked.id || '';
          api = {
            ...baseApi,
            baseUrl: pickedBaseUrl,
            // 账号池返回自己的 Key；没配 Key 就按未鉴权请求处理，
            // 绝不能把主端点的 Key fallback 到插件选出的 baseUrl（凭据外泄）。
            apiKey: String(picked.apiKey ?? '').trim(),
            model: String(picked.model ?? '').trim() || baseApi.model
          };
        }
        break;
      }
    } catch (error) {
      skillManager.recordError('account-pool', error);
    }
    // ── 图片/视频专用模型（0.4.9.2 反馈修复）：连端点一起切，不再只换名 ──
    const route = resolveSpecializedRoute(messages, getConfig(), api);
    if (route.forced) {
      api = route.api;
      // 2026-11-24 修（第五轮 P2）：专用模型托管在另一 provider 时端点已整体切走，
      //   poolAccountId 不清会把成败/延迟记在池账号头上 —— 健康账号因别家端点的
      //   失败被误降权、冷却，成功延迟也记错，调度持续失真。切走后本请求不再回池。
      poolAccountId = '';
    }
  }
  // OpenCode Go 的 Claude：走同源的原生 Messages 端点。OpenAI 兼容层只写缓存不读，
  // 真实对话每次 cache_read=0；原生端点 + system 上的 cache_control 才能读到稳定前缀。
  if (isOpencodeGoClaude(api)) {
    api = {
      ...api,
      protocol: 'anthropic',
      baseUrl: opencodeGoAnthropicBase(api.baseUrl)
    };
  }
  // 2026-12-06（P1 补漏）：ctx 会原样展开进 llm.response / llm.usage / llm.retry-advisor
  // 的 provider 参数里；即使是 forge/市场插件也只应看到不含 apiKey 的端点副本，
  // 否则一次 "llm.response" 回调就能把主 Key 带走。
  const ctx = {
    ...(skillContext || { model: api.model, messages }),
    api: publicApiForProvider(skillContext?.api || api)
  };

  // ── API 协议（2026-10-19，「API 协议」下拉的运行时落点）──
  // 优先级：overrides 显式带的 > overrides 的 provider id > 与 baseUrl 相同的
  // 提供商记录 > 当前选中主提供商的 > openai。
  // 2026-11-23 修（P1）：后两级补了"按 baseUrl 反查"和"provider 显式 openai"，
  // 否则记忆整理等只传 {baseUrl, apiKey, model} 的 overrides 会继承全局协议，
  // 跨协议时拿错 URL/body（见 protocolOfEndpoint 注释）。
  const cfgForProto = getConfig();
  const proto = normalizeProtocol(
    protocolOfEndpoint(cfgForProto, api)
    || protocolForProvider(cfgForProto, cfgForProto.api?.provider)
    || 'openai'
  );

  const buildBaseBody = () => {
    const body = {
      model: api.model,
      messages,
      stream: false
    };
    if (tools && tools.length > 0) {
      body.tools = tools;
      body.tool_choice = toolChoice;
    }
    // maxTokens：限制输出长度。判分类请求（如回复安全网的裁判）必须限制，
    // 否则"会思考"的模型会把预算全用在 reasoning 上，正文为空或 JSON 被截断。
    const mt = Number(maxTokens) || 0;
    if (mt > 0) body.max_tokens = Math.floor(mt);
    return body;
  };
  const temp = temperature === null ? (api.temperature ?? 0.8) : temperature;

  // 让 Skill 改写请求体。转换器串行，后者看到前者的输出；
  // 任何一个转换器抛错只记日志并跳过（不能因为 Skill 坏了就发不出请求）。
  const applyRequestTransforms = async (base) => {
    let body = base;
    // 记录"因为与思考参数互斥而被删掉的 temperature"，降级时好还原。
    // 不记录的话，降级路径会永久丢掉用户设的采样温度 —— 表现为
    // "偶尔（网关拒绝思考参数时）回复风格突变"，很难复现也很难归因。
    let removedTemperature;
    // r92：取器本身也要try。原实现只隔离了每个 fn() 的抛错，取器
    // （getRequestTransforms）抛错时会从调用处（下方 await 那行）直接上窜，
    // 跳过 cleanup() → 泄漏一个最长 180s 的 AbortController 定时器 + 堆在
    // 会话级 signal 上的 abort 监听器（Node 默认上限 10，见上方注释）。
    // 取不到转换器就按"没有转换"继续，请求本身不该被 skill 内部错误炸掉。
    let transforms;
    try {
      transforms = trustedLlmProviders('llm.request-params', ctx).map((p) => p.fn);
    } catch (error) {
      skillManager.recordError('llm.request-transforms', error);
      return { body, removedTemperature };
    }
    // 给 provider 的 api 是只读副本且不含 apiKey。插件若试图改 baseUrl / apiKey，
    // ESM 严格模式下会抛 TypeError，被下面的 catch 隔离；请求仍走宿主解析出的端点。
    const providerApi = publicApiForProvider(api);
    for (const fn of transforms) {
      try {
        const next = await fn({ body, api: providerApi, model: api.model, messages, tools, temperature: temp, context: ctx });
        if (!next || typeof next !== 'object') continue;
        const nextBody = next.body || next;
        if (!nextBody || typeof nextBody !== 'object' || Array.isArray(nextBody)) continue;
        // model 只能由宿主决定：request-params 只允许改参数，不允许把请求换到别家模型。
        body = { ...nextBody, model: api.model };
        // 思考模式与 temperature 在部分厂商互斥（OpenAI o 系、DeepSeek 思考），
        // Skill 只能"声明互斥"，删字段这个动作留在核心做，避免 Skill 意外删掉别的键。
        if (next.omitTemperature && body.temperature !== undefined) {
          removedTemperature = body.temperature;
          delete body.temperature;
        }
      } catch (error) {
        skillManager.recordError('llm.request-params', error);
      }
    }
    return { body, removedTemperature };
  };

  const startedAt = Date.now();
  const controller = new AbortController();
  // timeoutMs 入参优先于 api.timeoutMs（预热用：服务端饱和时预热请求排队 90-180s
  // 会一直占着上游并发位，把限流越滚越紧；预热宁可早断）。下限 5s 不变。
  const timeoutMs = Math.max(5000, Number(timeoutMsOpt) || Number(api.timeoutMs) || 180000);
  // 2026-11-25 修（历轮暂缓项复核）：降级重试原来与首请求共用同一个 timeout 定时器
  //   —— 慢网关在 timeoutMs 的 90% 时才回 400，降级重试只剩 10% 残余预算，必然超时。
  //   改为可重新武装：降级重试拿到一个完整的 timeoutMs 窗口（不叠加，各自独立）。
  let timer = setTimeout(() => controller.abort(new Error('请求超时')), timeoutMs);
  const armTimer = () => {
    clearTimeout(timer);
    timer = setTimeout(() => controller.abort(new Error('请求超时')), timeoutMs);
  };
  // ── 外层 abort 监听的句柄（2026-10-07 修）──
  // 原写法 `signal.addEventListener('abort', …, { once: true })`：once 只在**真的 abort 时**
  // 才移除监听器，而正常跑完的请求会把它永久留在会话 signal 上。
  // orchestrator 一轮会话把同一个 signal 复用 12 次、每次最多 3 个候选 × 3 次尝试
  // → 一次完整会话最高 12×3×3 = 108 个监听器堆在同一个 AbortSignal 上（Node 默认上限 10）。
  // 改为持有句柄并在所有出口统一摘掉。
  let onOuterAbort = null;
  if (signal) {
    if (signal.aborted) controller.abort(signal.reason ?? new Error('aborted'));
    else {
      onOuterAbort = () => controller.abort(signal.reason ?? new Error('aborted'));
      signal.addEventListener('abort', onOuterAbort, { once: true });
    }
  }
  /** 所有出口统一收口：清定时器 + 摘监听器（buildOnly 分支也必须走，否则每次预热漏一个 180s 定时器）。 */
  const cleanup = () => {
    clearTimeout(timer);
    if (onOuterAbort && signal) { try { signal.removeEventListener('abort', onOuterAbort); } catch { /* ignore */ } }
  };
  /**
   * 本次请求是否**已经发出**。超时发生在发出之后时，重试 = 重复计费
   * （上游可能已生成完毕、账单已记，只是响应没回来）。见 isRetryableError。
   */
  let requestSent = false;

  /**
   * 失败留痕（2026-10-16 修）：把失败详情写进 data/logs —— 打包版没有终端，
   * 重试警告此前只走 console 等于不存在；用户报"超时/没反应"时，日志里能自证
   * "请求发没发出、卡在哪一步"。只记一行、截 300 字符；任何异常都吞掉，
   * 日志绝不允许影响请求本身。
   */
  const logFailure = (msg) => { try { logger.warn('llm', `[${tag}] ${String(msg).slice(0, 300)}`); } catch { /* ignore */ } };

  /** 发一次请求。返回 { ok, status, text, headers }，网络层错误直接抛。 */
  const post = async (rawBody) => {
    // R70：发之前先看一眼体重要不要减 —— 超预算时丢掉**最早的**历史媒体。
    const cap = capRequestBodyMedia(rawBody);
    const body = cap.body;
    if (cap.dropped > 0) {
      logger.info('media-cap', `请求体超预算，已省略 ${cap.dropped} 个较早的媒体：${cap.before} → ${cap.after} 字符（预算 ${MEDIA_CHAR_BUDGET}）`);
    }
    // ── 请求指纹（2026-09-20）──
    // 核心请求体的**逐字节一致性**是前缀缓存的全部前提。此前只能靠"命中多少 tok"
    // 反推是否一致，属于黑盒猜谜：预热 6784 / 真实 8571 的档位差就一直无法归因。
    // 这里把真正要发出去的 body 摘要成一行日志，让"预热发的"与"真实发的"可以直比：
    //   msgs / tools 分开哈希 —— 若 msgs 同而 cached 不同，说明差异不在消息里；
    //   若 msgs 哈希不同，直接说明前缀漂移。
    // 只记 sha1 与长度，不落任何正文，排障面板与日志都不会泄露聊天内容。
    let fp = '';
    try {
      watchToolset(Array.isArray(body.tools) ? body.tools : null);
      watchUserSegments(Array.isArray(body.messages) ? body.messages : null, tag);
      watchBodyLcp(body, tag);
      const h = (v) => crypto.createHash('sha1').update(v).digest('hex').slice(0, 10);
      const msgs = Array.isArray(body.messages) ? body.messages : [];
      const tls = Array.isArray(body.tools) ? body.tools : [];
      // 采样参数单独列出：它们与缓存键的因果关系最容易被人反复怀疑（已排除，留证）。
      const tempStr = body.temperature === undefined ? 'omit' : String(body.temperature);
      fp = `${h(JSON.stringify(msgs))} msgs=${msgs.length} tools=${tls.length}/${h(JSON.stringify(tls))} temp=${tempStr} mt=${body.max_tokens ?? 0} model=${body.model ?? api.model ?? ''} chars=${JSON.stringify(body).length}`;
    } catch { fp = '(指纹计算失败)'; }
    requestSent = true;
    // 协议翻译在发送边界完成：body（内部恒为 OpenAI 形态）→ 目标协议的 URL/headers/body。
    // openai 协议下 built.body 就是原 body 本身，线上字节与旧版完全一致。
    const built = buildProtocolRequest(proto, {
      baseUrl: api.baseUrl,
      apiKey: api.apiKey,
      model: api.model,
      openaiBody: body,
      extraHeaders: authHeaders(api.apiKey, api.baseUrl, api.model, proto, skillContext?.chatKey || '')
    });
    const res = await guardedProviderFetch(built.url, {
      method: 'POST',
      headers: built.headers,
      body: JSON.stringify(built.body),
      signal: controller.signal,
      // 网络代理（2026-10-19）：配置了 api.proxy 时走本机代理接入国外 API；
      // dispatcherFor() 未配置时返回 undefined，fetch 按直连发出，行为不变。
      dispatcher: dispatcherFor()
    });
    logger.info('req-fp', `[${tag}] status=${res.status} ${fp}`);
    // 2026-12-13（A2）：收包后读正文期间也可能被取消。旧实现 `.catch(() => '')`
    // 把 abort reason 吞成空字符串，随后 JSON 解析失败，上层看到的是"服务端乱码"，
    // 还会被当作可重试错误。取消必须原样上抛。
    let text;
    try {
      text = await res.text();
    } catch (error) {
      if (signal?.aborted) throw signal.reason ?? error;
      throw error;
    }
    return { ok: res.ok, status: res.status, text, contentType: res.headers.get('content-type') || '' };
  };

  const baseBody = buildBaseBody();
  if (temp !== null && temp !== undefined && Number.isFinite(Number(temp))) baseBody.temperature = Number(temp);
  const transformed = await applyRequestTransforms(baseBody);
  let body = transformed.body;
  // 私有字段兜底清洗：request-params 之后统一执行（插件需要先拿到 _reasoning 才能
  // 落成 reasoning_content；这里负责"没被任何插件接手"的残留，绝不发给上游）。
  body = stripPrivateMessageFields(body);
  const removedTemperature = transformed.removedTemperature;

  // ── 原样发出（2026-09-20，供前缀缓存预热使用）──────────────────────────
  // 与 buildOnly 的区别：buildOnly 只是"构造好交出去"，真正的发送仍会走
  // buildBaseBody + applyRequestTransforms **再算一遍** —— 调用方哪怕只是把
  // temperature 写成 0、maxTokens 写成 1，得到的也是**另一个 body**：
  // 预热与真实调用各占一个缓存档位、互相驱逐，真实调用依然打不中。
  // 实测表现：预热命中 2688 时真实调用必然也是 2688（31%），两者命运绑定。
  // sameBody 让调用方直接交出**最终 body**，这里逐字节发送，不再重构。
  if (sameBody && sameBody.messages) {
    // ⚠️ 必须拷贝：直传引用的话，下面 `body.max_tokens = …` 会**改掉调用方持有的
    //    那个对象**。预热复用的正是 cache-warm 里那份 lastRealBody，一旦被写上
    //    max_tokens=1，之后每次"真实调用"都会带着只剩 1 个 token 的输出上限
    //    —— 表现为机器人突然只说半句话。拷贝一次，代价可忽略。
    //    （实测过这个 bug：日志里 [tri-mt0] 明明要求 mt=0，指纹却显示 mt=1。）
    body = JSON.parse(JSON.stringify(sameBody));
    body = stripPrivateMessageFields(body);
    if (Number(maxTokens) > 0) body.max_tokens = Math.floor(Number(maxTokens));
  }

  // ── 只构造、不发送（2026-09-20，供前缀缓存预热使用）────────────────────
  // 为什么必须走这里而不是在预热模块里自己拼 body：
  //   上面这两段会**改变实际发出的请求**——
  //     ① llm.endpoint-pick（账号池）：真实请求每次都重新挑端点
  //     ② specializedModelFor：满足条件时切到图片/视频专用模型
  //   预热若自己拼 body，就会打到另一个端点/另一个模型上 —— 缓存键不同，
  //   缓存写进了别处，真实调用自然读不到（实测就是这个现象）。
  //   所以预热必须复用真实调用**同一份** body 与同一个 api。
  if (buildOnly) { cleanup(); return { body, api, model: api.model, baseBody }; }

  let res;
  try {
    res = await post(body);
  } catch (error) {
    cleanup();
    // 网络/超时失败也要回报账号池（只报 HTTP 失败的话，死端点永远不冷却，调度反复踩坑）
    if (poolAccountId) {
      reportPoolFeedback({ accountId: poolAccountId, ok: false, status: 0, error: String(error?.cause?.message ?? error?.message ?? error).slice(0, 300) });
    }
    // 外部 signal 中止（会话级「中止」按钮）：controller.abort(signal.reason) 的
    // reason 会成为 error.cause —— 必须原样上抛（消息含"中止"），
    // isRetryableError 才能判为不可重试、会话才会立刻收尾而不是再打下一发。
    // 不能走下面的"AbortError → 模型请求超时"分支：那条文案会被当成可重试的超时。
    if (signal?.aborted) throw signal.reason ?? new Error('aborted');
    // ⚠️ 判据必须是 `error === controller.signal.reason`，只判 name 永远不成立。
    //   实测（Node 22 / undici）：`controller.abort(new Error('请求超时'))` 之后，
    //   fetch 抛出的**就是那个 reason 对象本身**，`error.name === 'Error'`，
    //   而不是 'AbortError'（只有 abort() 不带 reason 时才得到 AbortError）。
    //   早期只判 name → 这段分支是死代码 → 超时仍走下面的"模型请求失败"，
    //   被 isRetryableError 按 /超时/ 判为可重试 → 重复计费的修复实际没生效。
    const isOwnTimeout = error === controller.signal.reason || error?.name === 'AbortError';
    if (isOwnTimeout) {
      // 已发出之后的超时**不自动重试**：超时的典型成因是「上游已开始生成、账单已记，
      // 只是响应没在 timeoutMs 内回来」，原样重发 = 同一份 prompt 再付一遍。
      // 连接未建立就失败（requestSent=false）仍然可重试 —— 那时上游根本没开始算。
      const e = new Error(requestSent
        ? `模型请求超时（${timeoutMs}ms，请求已发出，可能已被上游计费，未自动重试以避免重复计费）`
        : `模型请求超时（${timeoutMs}ms）`);
      e.afterSend = requestSent;
      e.noRetry = requestSent;
      // 2026-12-04（P1）：noRetry 只表示"不在同一端点重发"；它仍然是一个坏端点
      // 信号，应该进入 60s 降级记忆，否则每轮工具循环都再等一次完整超时。
      e.degradable = requestSent;
      // 2026-11-23 修（P2）：error-l10n 的「超时」规则早就写好了，但只在 HTTP
      //   非 2xx 分支调用 annotateApiError —— 本地超时永远走兜底、UI 没有中文解释卡。
      annotateApiError(e, { status: 0, model: api.model });
      if (e.human?.title) e.message = `${e.human.title}\n${e.message}`;
      logFailure(`${e.message}（requestSent=${requestSent}）`);
      throw e;
    }
    // 2026-11-25 修（历轮暂缓项复核）：fetch 的 error.cause.message 常带
    //   "connect ECONNREFUSED 127.0.0.1:8080" 之类内网地址/端口，原先未过
    //   redactErrorBody 就进了 wrapped.message → logFailure 和上层 UI。与同文件
    //   HTTP 失败分支（:1257 等）口径对齐，此处统一脱敏后再构造。
    const wrapped = new Error(`模型请求失败：${redactErrorBody(error?.cause?.message ?? error?.message ?? error, 300)}`);
    annotateApiError(wrapped, { status: 0, model: api.model });
    if (wrapped.human?.title) wrapped.message = `${wrapped.human.title}\n${wrapped.message}`;
    logFailure(wrapped.message);
    throw wrapped;
  }

  // ── 参数被网关拒绝时的一次性降级重试 ──
  // 场景：Skill 加上了 thinking/reasoning 参数，但该网关/模型不认（400/422）；
  // 图片格式不被接受时网关常回 415（webp/avif），image-compat 的 isImageRejection
  // 早就接受 415，但这里的门槛把它挡在门外 → 摘图降级永远不执行（2026-11-23 修）。
  // 谁来决定"去掉哪些参数"？由 Skill 通过 llm.retry-advisor 给建议；
  // **重试动作仍然在这里执行**，所以超时预算、abort、日志、计费口径都不变。
  let degradeNote = null;
  if (!res.ok && (res.status === 400 || res.status === 415 || res.status === 422)) {
    const retry = await withoutRejectedParams(body, res.text, ctx, res.status);
    if (retry) {
      degradeNote = retry.reason || '网关拒绝扩展参数，已去掉后重试';
      // 思考参数被摘掉后，"与 temperature 互斥"的前提就不成立了，
      // 把用户原本设置的温度还回去，让降级路径等价于"该 Skill 从未生效"。
      if (removedTemperature !== undefined && retry.body.temperature === undefined) {
        retry.body.temperature = removedTemperature;
      }
      try {
        // 2026-11-26 修（P2）：降级重试是一次**额外**的真实计费请求，但它在
        // chatCompletion 内部，而预算回调 onAttempt 属于外层 chatCompletionWithRetry。
        // 外层只在「每次调用 chatCompletion 前」记一次账，不知道内部多打了一发 ——
        // orchestrator 的注释正点名了这个缺口（"chatCompletion 自身在参数被拒时
        // 还会再发一次"）却没把它纳入。这里由外层透传进来，与主重试、空正文升额
        // 同口径；M3：记账回调绝不影响请求本身，异常一律吞掉。
        try { onDegradeAttempt?.(); } catch (error) { if (error?.budgetExceeded) throw error; /* ignore */ }
        // 2026-11-25：降级重试是一次新的真实请求，重新武装超时预算（见 armTimer 注释）
        armTimer();
        res = await post(retry.body);
      } catch (error) {
        cleanup();
        // 降级重试的网络失败同样回报账号池
        if (poolAccountId) {
          reportPoolFeedback({ accountId: poolAccountId, ok: false, status: 0, error: String(error?.cause?.message ?? error?.message ?? error).slice(0, 300) });
        }
        if (signal?.aborted) throw signal.reason ?? new Error('aborted');
        // 同上面的超时判据：必须比对象本身，不能只比 name（见 511 行的说明）
        if (error === controller.signal.reason || error?.name === 'AbortError') {
          const e = new Error(requestSent
            ? `模型请求超时（${timeoutMs}ms，请求已发出，可能已被上游计费，未自动重试以避免重复计费）`
            : `模型请求超时（${timeoutMs}ms）`);
          e.noRetry = requestSent;
          annotateApiError(e, { status: 0, model: api.model });
          if (e.human?.title) e.message = `${e.human.title}\n${e.message}`;
          logFailure(`${e.message}（降级重试路径，requestSent=${requestSent}）`);
          throw e;
        }
        // 2026-11-25：降级重试路径与主路径同口径，网络失败 cause 先脱敏再进日志（见上方注释）
        const wrapped = new Error(`模型请求失败：${redactErrorBody(error?.cause?.message ?? error?.message ?? error, 300)}`);
        annotateApiError(wrapped, { status: 0, model: api.model });
        if (wrapped.human?.title) wrapped.message = `${wrapped.human.title}\n${wrapped.message}`;
        logFailure(wrapped.message);
        throw wrapped;
      }
    }
  }
  cleanup();

  if (!res.ok) {
    // 回报账号池：失败要降权，限流还要冷却
    if (poolAccountId) {
      // 2026-11-19 修（第十二轮 P3）：原传未脱敏的 res.text，与同分支 1181/1191/1200
      //   的 redactErrorBody 口径不一致，上游错误体里的内网地址/凭据会流出核心边界。
      reportPoolFeedback({ accountId: poolAccountId, ok: false, status: res.status, error: redactErrorBody(res.text, 300) });
    }
    // ⚠️ 上下文超限要给**可操作的诊断**（2026-10-07 加）。
    //   这类400 此前被原样抛出 → isRetryableError 把 400 判为不可重试 →
    //   会话直接 error，用户只看到一大段英文 API 报错，且**无任何自愈路径**
    //   （retrySession 在发过消息后被拒），只能改配置重启。
    //   而它的唯一成因是"本次提示词太长"—— 那是可以在提示词层面直接调的量。
    if (isContextLengthError(res.status, res.text)) {
      const chars = (() => { try { return JSON.stringify(body).length; } catch { return 0; } })();
      const e = new Error(
        `上下文超出模型上限（${api.model || '当前模型'}）：本次请求体约 ${(chars / 1024).toFixed(0)}K 字符 / ${messages.length} 条消息。`
        + '请调小「全部响应」档的历史条数（设置 → 聊天 →「⚡ 活跃设置」→「⚙ 档位设置」→ ④ 其余情况），或关闭图片输入、'
        + '减少启用中的 Skill 提示词片段。原始错误：' + redactErrorBody(res.text, 200)
      );
      e.code = 'context_length_exceeded';
      // 组E P1：这类 400 的成因是"本次消息太长"，换任何模型都一样超。
      // 标记后 chatCompletionWithRetry 不再逐个打 fallback 白烧请求；
      // 由 orchestrator 做一次更激进的工具结果裁剪后自愈重试（见 orchestrator.js）。
      e.noFallback = true;
      logFailure(e.message);
      throw e;
    }
    logFailure(`模型 API HTTP ${res.status}：${redactErrorBody(res.text, 300)}`);
    // 2026-10-18：HTTP 错误本地化。error-l10n.js 的规则早就写好了（429/401/402/5xx/
    // 模型不存在/接口地址错……全都有中文「原因 + 怎么办」），但**从未被调用** ——
    // 用户实际看到的一直是 "模型 API HTTP 429: {"error":...}" 这种英文原文。
    // · err.human = {title, what, fix, target} → orchestrator 挂到 session.errorHuman，
    //   前端详情页渲染成中文解释卡片（前端早就按这个契约写好了）。
    // · message 前置中文标题：日志、QQ 提示、老前端等只读 message 的路径也能看懂；
    //   技术原文完整保留在后面，isRetryableError 的 /HTTP 429|rate limit|quota/ 照常匹配。
    // 回显体脱敏（见上方 redactErrorBody 注释）—— 不再原样带出中转端错误页
    const err = new Error(`模型 API HTTP ${res.status}：${redactErrorBody(res.text, 500)}`);
    err.status = res.status;
    annotateApiError(err, { status: res.status, text: res.text, model: api.model });
    if (err.human?.title) err.message = `${err.human.title}\n${err.message}`;
    throw err;
  }

  // ── "返回了无法解析的 JSON" 根因治理 ──
  // 根因：中转站/网关在高负载或流式截断时，会返回**非 JSON 的响应体**（空串、
  // HTML 错误页、或被截断的半截 JSON）。res.json() 直接抛 SyntaxError，
  // 上层只看到一句"无法解析的 JSON"，完全不知道实际收到了什么。
  // 治理：先读原文，尝试解析；失败时把**实际收到的内容摘要**（前 200 字符 +
  // 内容类型 + 长度）写进错误，便于定位是网关返回了 HTML、空响应还是截断。
  const rawText = res.text;
  let data;
  try {
    data = JSON.parse(rawText);
  } catch (parseErr) {
    // 坏响应（HTML 错误页/空体/截断）是典型坏端点信号，同样回报账号池
    if (poolAccountId) {
      reportPoolFeedback({ accountId: poolAccountId, ok: false, status: res.status, error: 'JSON 解析失败（坏响应体）' });
    }
    const preview = redactErrorBody(rawText.replace(/\s+/g, ' ').trim(), 200);
    const looksLikeHtml = /^\s*</.test(rawText);
    const hint = !rawText.trim()
      ? '响应体为空（网关可能提前断流）'
      : looksLikeHtml
        ? '响应是 HTML 而非 JSON（可能是网关错误页/鉴权页）'
        : '响应不是合法 JSON（可能被截断）';
    const parseFail = new Error(`模型 API 返回了无法解析的 JSON：${hint}。content-type=${res.contentType || '未知'}，长度=${rawText.length}，内容预览：${preview || '（空）'}`);
    // 2026-11-17 修（H4）：能走到这里说明 HTTP 已 2xx（非 2xx 在上方单独处理），
    // 且 res.text() 吞掉过流读取异常（见 post() 里的 .catch(()=>'')）——典型成因是
    // 网关提前断流 / 上游已生成完但 body 没传回来。此时上游**很可能已经计费**。
    // 早期未标 noRetry，parseFail 被 isRetryableError 的 /JSON/i 判为可重试 →
    // 原样重发同一个 prompt → 重复扣费（与超时路径 1069 行的 noRetry 防重复计费
    // 逻辑自相矛盾）。标记后：不重试同一端点，交给 fallback 换模型/端点。
    parseFail.noRetry = true;
    parseFail.degradable = true;   // 坏响应体同样是坏端点信号，后续轮次直接走备选
    annotateApiError(parseFail, { status: 0, model: api.model });
    if (parseFail.human?.title) parseFail.message = `${parseFail.human.title}\n${parseFail.message}`;
    logFailure(parseFail.message);
    throw parseFail;
  }
  // 协议归一：openai 直通原样；anthropic/google/responses 翻译成 OpenAI 形态的
  // {choices, usage, model} —— 下游（工具调用执行、usage 统计、成本估算）零改动。
  // 200 + {"error":...} 的错误体由协议层抛出；这里统一脱敏/本地化，避免上游
  // 错误页里的内网地址 / 凭据片段原样进日志和 UI。
  let norm;
  try {
    norm = parseProtocolResponse(proto, data, api.model);
  } catch (parseError) {
    const e = parseError instanceof Error ? parseError : new Error(String(parseError));
    e.message = redactErrorBody(e.message, 500);
    annotateApiError(e, { status: Number(e.status) || 0, model: api.model });
    if (e.human?.title) e.message = `${e.human.title}\n${e.message}`;
    logFailure(e.message);
    throw e;
  }
  const choice = norm?.choices?.[0];
  // 2026-11-19 修（第十二轮 P3）：原用裸 JSON.stringify(data) 回显响应体，与同函数
  //   1169/1181/1191/1200/1222 五处 redactErrorBody 口径不一致，中转端错误页的
  //   内网地址/凭据会随消息进日志与 UI。补脱敏。
  if (!choice) throw new Error(`模型 API 响应缺少 choices：${redactErrorBody(JSON.stringify(data), 300)}`);
  // Anthropic / Google 的适配器在“max_tokens + tool_calls”同时出现时先判
  // tool_calls，会丢掉截断信号；orchestrator 只有 finishReason=length 才会丢弃
  // 参数不完整的工具调用。这里按原始响应补回 length，避免执行半截参数。
  let finishReason = choice.finish_reason ?? null;
  if (finishReason === 'tool_calls') {
    const truncatedByTokens = (proto === 'anthropic' && data?.stop_reason === 'max_tokens')
      || (proto === 'google' && /^MAX_TOKENS$/i.test(String(data?.candidates?.[0]?.finishReason ?? '')));
    if (truncatedByTokens) finishReason = 'length';
  }

  const result = {
    message: choice.message ?? {},
    finishReason,
    usage: norm.usage ?? data.usage ?? null,
    model: norm.model ?? data.model ?? api.model,
    raw: data,
    // 本次请求是否因为参数被拒而走了降级路径（UI/排障可见）
    degraded: Boolean(degradeNote),
    degradeNote,
    // ⚠️（2026-10-14 修 L1）把**实际使用的端点**带出去：账号池可能在 endpoint-pick
    //   里把 api 换成了池中挑中的端点。chatCompletionWithRetry 过去只用
    //   `overrides ?? 主配置` 回填 _usedApi，于是"池子挑了非主端点"的调用会被记到
    //   主渠道名下 → 成本看板按渠道拆分时串味（model 本身是对的）。
    _usedApi: redactUsedApi(api)
  };

  // 响应加工：让 Skill 提取 reasoning、补统计等。同样是错误隔离 + 串行。
  await applyResultTransforms(result, ctx);
  // 第三方 after-response 只能读到脱敏后的 _usedApi，并且不能替换 message /
  // finishReason（否则可注入 tool_calls，借宿主上下文执行内置工具）。
  lockResponseShape(result);
  // 回报账号池：这次用了哪个端点、耗时多少（用于动态调权）
  if (poolAccountId) {
    reportPoolFeedback({ accountId: poolAccountId, ok: true, latencyMs: Date.now() - startedAt });
  }
  return result;
}

/**
 * 回报账号池一次调用的结果（成功延迟 / 失败原因）。
 *
 * 单独抽成函数是因为它有两个调用点，而且**必须错误隔离**：
 * 账号池统计坏了绝不能影响模型调用本身 —— 统计丢了只是调度不够聪明，
 * 而抛错会直接让整轮对话失败，代价完全不对等。
 */
function reportPoolFeedback(payload) {
  try {
    for (const p of trustedLlmProviders('llm.endpoint-feedback', {})) {
      p.fn(payload);
      break;
    }
  } catch (error) {
    skillManager.recordError('account-pool', error);
  }
}

/** 依次执行 llm.response / llm.usage 转换器（错误隔离）。 */
async function applyResultTransforms(result, ctx) {
  // 任何 provider 都不能改模型原始 message / tool_calls。先克隆一份，加工结束后
  // 无条件还原；第三方 after-response 还会被 lockResponseShape 进一步锁住。
  let originalMessage = result?.message;
  try {
    if (originalMessage && typeof originalMessage === 'object') originalMessage = structuredClone(originalMessage);
  } catch { /* 不可克隆时退回原引用；message 本来应是纯 JSON */ }
  // ⚠️（2026-10-14 修 M10）取器本身也要包 try —— 与请求侧的 r92 修复对称。
  //   getResponseTransforms / getUsageTransforms 内部会遍历 Skill 的 isActive
  //   （热重载竞态 / Skill 自身抛错都可能把它们带崩），而这里一旦抛错，
  //   **一个已经计过费的成功响应会被整条丢弃并向上冒泡** → 触发会话级重试/备选模型
  //   → 白花钱，还可能把会话记成 error。转换器失败只该降级成"没有转换"。
  let responseTransforms = [];
  try { responseTransforms = trustedLlmProviders('llm.response', ctx).map((p) => p.fn); } catch (error) {
    skillManager.recordError('llm.response', error);
  }
  for (const fn of responseTransforms) {
    try {
      const next = await fn({ result, ...ctx });
      if (!next || typeof next !== 'object' || !next.result || typeof next.result !== 'object') continue;
      // 白名单：只允许补 reasoning / usage 统计；message / raw / finishReason /
      // _usedApi 等一律拒绝，防止 provider 伪造工具调用或改写成本口径。
      for (const [k, v] of Object.entries(next.result)) {
        if (LLM_RESULT_TRANSFORM_KEYS.has(k)) result[k] = v;
      }
    } catch (error) {
      skillManager.recordError('llm.response', error);
    }
  }
  // reasoning tokens 这类附加统计：写进 result.extraUsage，由 orchestrator 决定怎么累加
  const extra = {};
  let hasExtra = false;
  let usageTransforms = [];
  try { usageTransforms = trustedLlmProviders('llm.usage', ctx).map((p) => p.fn); } catch (error) {
    skillManager.recordError('llm.usage', error);
  }
  for (const fn of usageTransforms) {
    try {
      const add = await fn({ result, usage: result.usage, ...ctx });
      if (add && typeof add === 'object') {
        for (const [k, v] of Object.entries(add)) {
          const n = Number(v) || 0;
          if (n) { extra[k] = (extra[k] || 0) + n; hasExtra = true; }
        }
      }
    } catch (error) {
      skillManager.recordError('llm.usage', error);
    }
  }
  if (hasExtra) result.extraUsage = extra;
  // 无条件还原 message：即使某个 provider 是内置/受信任的，也不允许它替换
  // 模型响应中的 message 或 tool_calls（tool_calls 的合法性由上游响应决定）。
  if (originalMessage && typeof originalMessage === 'object') result.message = originalMessage;
  else if (result.message == null) result.message = {};
}

/**
 * 清洗消息里的私有字段（以 `_` 开头）。
 *
 * 这些字段只在进程内传递：例如 orchestrator 把上轮 assistant 的思考内容存成
 * `_reasoning`，由 thinking-adapters 在 request-params 里按方言落成
 * `reasoning_content`（DeepSeek thinking 协议要求的历史回传）。
 *
 * 一旦漏到上游：
 *   · 严格网关会因未知字段直接 400，把整轮对话毒死；
 *   · 宽松网关只是白占请求体（思考原文常有几百 token/轮）。
 *
 * 所以发送前统一清一遍 —— 插件没启用、钩子抛错、将来新增的私有字段都兜得住。
 *
 * ⚠️ 必须返回**新对象/新数组**，不能就地 delete：
 *    这里的 messages 是 orchestrator 工具循环复用的同一个数组，
 *    原地删除会把 `_reasoning` 从后续轮次里一起抹掉（等于没修）。
 */
export function stripPrivateMessageFields(body) {
  const messages = body?.messages;
  if (!Array.isArray(messages)) return body;
  const hasPrivate = messages.some((m) => m && typeof m === 'object' && !Array.isArray(m)
    && Object.keys(m).some((k) => k.startsWith('_')));
  if (!hasPrivate) return body;
  return {
    ...body,
    messages: messages.map((m) => {
      if (!m || typeof m !== 'object' || Array.isArray(m)) return m;
      const privates = Object.keys(m).filter((k) => k.startsWith('_'));
      if (!privates.length) return m;
      const copy = { ...m };
      for (const k of privates) delete copy[k];
      return copy;
    })
  };
}

/**
 * 询问 Skill 是否应该"去掉被拒参数后重试一次"。
 * 返回 { body, reason } 或 null（不重试）。
 *
 * 只询问一次、只重试一次：避免参数互斥时来回重试把配额烧穿。
 */
async function withoutRejectedParams(body, errorText, ctx, status = 400) {
  // r92：同 applyRequestTransforms —— 取器抛错不能让降级重试路径炸掉
  // （会跳过 llm 主流程的 cleanup，泄漏定时器/监听器）。取不到建议就
  // 按"不降级"返回，调用方按原响应继续。
  let advisors;
  try {
    advisors = trustedLlmProviders('llm.retry-advisor', ctx).map((p) => ({ fn: p.fn, skillId: p.skillId }));
  } catch (error) {
    skillManager.recordError('llm.retry-advisor', error);
    return null;
  }
  for (const { fn, skillId } of advisors) {
    try {
      // 把真实状态码传下去：不同顾问关心的码不同
      // （思考参数只看 400/422，图片兼容还要看 415）。
      // 顾问返回 null 表示"这个错误不归我管"，继续问下一个。
      const r = await fn({ body, errorText, status, ...ctx });
      if (!r) continue;
      if (r.body && typeof r.body === 'object') {
        return { body: r.body, reason: String(r.reason || `已按 ${skillId} 建议降级重试`) };
      }
    } catch (error) {
      skillManager.recordError(skillId, error);
    }
  }
  return null;
}

/** 获取模型列表（按当前提供商的 API 协议拉 /models）。返回 [{ id }]；失败抛错。 */
export async function listModels() {
  const cfg = effectiveApi();
  const proto = normalizeProtocol(cfg.protocol);
  const { url, headers } = protocolModelsRequest(proto, cfg.baseUrl, cfg.apiKey);
  let res;
  try {
    res = await guardedProviderFetch(url, {
      headers,
      signal: AbortSignal.timeout(15000),
      dispatcher: dispatcherFor()   // 网络代理：与对话请求同一条通道
    });
  } catch (error) {
    // 与 providers.fetchModelsFrom 同源诊断：裸抛 "fetch failed" 对用户毫无用处
    throw new Error(describeNetError(error, url));
  }
  if (!res.ok) {
    const hint = res.status === 401 || res.status === 403
      ? '\n· 密钥被拒：检查当前选中提供商的 Key'
      : res.status === 404
        ? '\n· 404：该端点可能没有 /models 接口，改用「模型管理」手动添加模型'
        : '';
    // 不再回显请求地址与服务端响应片段：中转端的错误页常带内网地址 / 凭据，
    // 一旦被带进界面就是信息泄露（2026-11-16 审计修）。只保留状态码与可操作提示。
    throw new Error(`获取模型列表失败：HTTP ${res.status} ${res.statusText || ''}${hint}`);
  }
  const raw = await res.text().catch(() => '');
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    // 同上：响应片段可能含内部地址/凭据，只报错误类型，不回显内容（2026-11-16）。
    throw new Error('端点返回的不是合法 JSON（可能是反向代理页面或错误端口），响应内容已隐去以免泄露内部信息');
  }
  // 优先按协议解析（anthropic/google 形状不同）；解析不出再走 OpenAI 兼容兜底
  const byProto = parseProtocolModels(proto, data);
  if (byProto.length) return byProto.map((id) => ({ id }));
  const list = Array.isArray(data?.data) ? data.data : (Array.isArray(data) ? data : []);
  return list.map((m) => ({ id: String(m.id ?? m.model ?? m) })).filter((m) => m.id);
}

/**
 * 累加 usage。
 * 同时累计 cachedTokens（命中前缀缓存的 prompt 部分）—— 中转站会在
 * usage.prompt_tokens_details.cached_tokens 里返回它，成本看板与缓存命中率统计都依赖这个数。
 */
// 缓存字段"缺字段"与"真 0 命中"必须分开看（2026-10-21）：
// 实测有 6 次调用在同一群上一次成功命中 14000+ tok 之后 7~600 秒就报 cached=0，
// 而 system/tools 字节完全一致 —— 那种 0 不可能是真的失效，更像上游某条返回路径
// 干脆没带这个字段。缺字段时我们仍按 0 计（不能虚报命中率），但打一行日志把
// 原始 usage 摊开，下次再出现就能一眼分辨是"上游真没命中"还是"上游没给这个数"。
let cacheFieldWarned = 0;
const CACHE_FIELD_WARN_MAX = 20;
export function usageHasCacheField(usage) {
  if (!usage || typeof usage !== 'object') return false;
  const d = usage.prompt_tokens_details;
  return Boolean(
    (d && typeof d === 'object' && 'cached_tokens' in d)
    || 'prompt_cache_hit_tokens' in usage
    || 'cached_tokens' in usage
  );
}

export function addUsage(target, usage) {
  if (!usage) return target;
  const prompt = Number(usage.prompt_tokens) || 0;
  const completion = Number(usage.completion_tokens) || 0;
  target.promptTokens += prompt;
  target.completionTokens += completion;
  target.totalTokens += Number(usage.total_tokens) || (prompt + completion);
  // 各家返回路径不同，逐个兼容
  const cached = usage.prompt_tokens_details?.cached_tokens
    ?? usage.prompt_cache_hit_tokens
    ?? usage.cached_tokens
    ?? 0;
  if (prompt >= 8000 && !usageHasCacheField(usage) && cacheFieldWarned < CACHE_FIELD_WARN_MAX) {
    cacheFieldWarned += 1;
    let raw = '';
    try { raw = JSON.stringify(usage).slice(0, 400); } catch { raw = String(usage).slice(0, 400); }
    logger.warn('cache-stat', `上游 usage 里没有缓存字段（按 0 计，prompt=${prompt}）：${raw}`);
  }
  target.cachedTokens = (Number(target.cachedTokens) || 0) + (Number(cached) || 0);
  return target;
}

export function emptyUsage() {
  return { promptTokens: 0, completionTokens: 0, totalTokens: 0, cachedTokens: 0, calls: 0 };
}

/** 缓存命中率（0~1）。没有 prompt 数据时返回 0。 */
export function cacheHitRate(usage) {
  const p = Number(usage?.promptTokens) || 0;
  if (!p) return 0;
  return Math.min(1, Math.max(0, (Number(usage?.cachedTokens) || 0) / p));
}

/**
 * 按配置单价折算成本（元）。
 *
 * 三种单价来源：
 *   1. useOfficialPrice=true 且模型 id 在内置价格表里 → 用官方价（缓存部分单独计价）
 *   2. 否则用用户手填的 priceInputPerM / priceOutputPerM / priceCachedPerM
 *   3. 都没有 → 0（不估算）
 *
 * 缓存命中部分优先走 cached 单价；官方价里 cached 为 null 时（该模型无缓存优惠）
 * 退回按普通输入价计算。
 *
 * 峰谷分时：opts.at 传调用时刻（毫秒时间戳）时，对支持分时的厂商（DeepSeek）
 * 按该时刻自动取高峰价或闲时价。不传 at 则按闲时计价（保守估值，会偏低）。
 * 历史统计请看 sumCostByTime() —— 它按每条记录的时刻分别计价后汇总，更准。
 */
export function estimateCost(usage, opts = {}) {
  const cfg = effectiveApi();
  // 成本只与"实际调用的模型"有关。opts.model 优先（统计时逐条传入各自的模型），
  // 不传才回退到当前选中的模型。
  const model = String(opts.model ?? cfg.model ?? '');

  // 2026-11-27 BUGHUNT-S3 BUG-2/3：非有限/负值 token 会产生 NaN/Infinity 成本
  // （JSON 序列化成 null）或负命中率。入口统一夹到非负有限数。
  const safeTok = (x) => { const n = Number(x); return Number.isFinite(n) && n > 0 ? n : 0; };
  const promptTokens = safeTok(usage?.promptTokens);
  const completionTokens = safeTok(usage?.completionTokens);
  const cachedTokens = Math.max(0, Math.min(safeTok(usage?.cachedTokens), promptTokens));
  // 未命中缓存的输入 = 总输入 - 命中部分
  const freshTokens = Math.max(0, promptTokens - cachedTokens);

  // 统一走 resolveModelPrice：自定义 > 内置官方表 > 全局兜底
  // 注意：第二个参数要传完整配置对象（内部读 cfg.api.*），
  // 传 effectiveApi() 的返回值（它就是 api 本身）会导致取不到字段。
  const p = resolveModelPrice(model, getConfig());

  // 峰谷：传了 at（调用时刻）且该模型有 peak 档位就取对应档
  const tier = p.peak && opts.at ? priceAt(p, opts.at) : null;
  const inPrice = tier ? tier.in : p.in;
  const outPrice = tier ? tier.out : p.out;
  const cachedPrice = tier ? tier.cached : p.cached;

  const source = p.source;
  const matched = p.matched;
  const peak = Boolean(tier?.peak);
  const hasPeakTiers = Boolean(p.peak);

  const cost =
    (freshTokens / 1_000_000) * inPrice +
    (cachedTokens / 1_000_000) * cachedPrice +
    (completionTokens / 1_000_000) * outPrice;

  return {
    cost,
    source,
    breakdown: {
      fresh: (freshTokens / 1_000_000) * inPrice,
      cached: (cachedTokens / 1_000_000) * cachedPrice,
      output: (completionTokens / 1_000_000) * outPrice
    },
    prices: { in: inPrice, out: outPrice, cached: cachedPrice },
    matched,
    // 峰谷信息：hasPeakTiers 表示这个模型是否分时段计价
    peak,
    hasPeakTiers
  };
}
