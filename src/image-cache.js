// 图片入库缓存（2026-10-09）
//
// 为什么需要：QQ(NTQQ) 的图片下载链接带 rkey 签名，**几分钟内就会失效** ——
// 实测 2026-10-09：13:27:00 入库的图，13:27:48 模型调 get_message_images 去下
// 就已经 HTTP 400（官方错误体：{"retcode":-5503007,"retmsg":"download url has expired"}），
// curl 直连同样 400。模型只好老实回"这张读不出来"（这正是用户报的
// "图片不再主动调用看图工具"的真实体验：调了、失败了、只能说看不到）。
//
// 所以：**入库时就地下载**（那时 url 是新鲜的 —— app.js 的注释里自己也写着
// "媒体里的 url 此时是新鲜的"），落到 data/image-cache/，看图工具优先读本地缓存，
// url 只作兜底。下载是**后台队列**（2026-11-23 起 3 路并发，不阻塞 ingest），失败就放弃（不重试，
// 免得拿过期 url 反复打 CDN）。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { withinWindow, expiredSince, expiredSinceFile } from './elapsed.js';
import { DATA_DIR, getConfig } from './config.js';
import { logger } from './logger.js';
import { validateImageUrl, safeFetchBinary } from './safe-fetch.js';
import { detectMime } from './image-type.js';
import { diskPressure } from './disk-space.js';

const MAX_BYTES = 12 * 1024 * 1024;                 // 单图上限（与 safeFetchBinary 默认一致）
const MAX_AGE_MS = 3 * 24 * 60 * 60 * 1000;         // 缓存留 3 天
const PRUNE_INTERVAL_MS = 10 * 60 * 1000;           // 顺手清理的节流
// r92：总量闸。TTL 之外的第二道防线 —— 活跃大群 3 天窗口内的入库量只受消息量
// 约束，无字节上限时极端场景可到 GB 级。超限按 ts 最旧优先淘汰。
const MAX_TOTAL_BYTES = 2 * 1024 * 1024 * 1024;
// 孤儿文件的最小年龄：文件先落盘、后写索引，中间有个窗口；
// 太新的无主文件可能正在写，不能一刀切删掉。
const ORPHAN_MIN_AGE_MS = 60 * 60 * 1000;
// 缓存文件名：sha1 前 16 位（旧版 djb2 是 8 位）+ 图片扩展名。
// 孤儿扫描只能碰这个形状的文件 —— 否则 index.json / *.tmp / 用户手放的文件
// 都会被当成“无索引归属”删掉。
const CACHE_FILE_RE = /^[0-9a-f]{8,32}\.(?:png|jpe?g|gif|webp|bmp)$/i;

const dir = () => path.join(DATA_DIR, 'image-cache');
const indexPath = () => path.join(dir(), 'index.json');

let index = null;            // { [`${chatKey}|${mid}|${i}`]: { file, contentType, bytes, ts } }
let dirty = false;
let lastPrune = 0;
const queue = [];            // 待下载任务（串行）
let pumping = false;

function extOf(contentType) {
  const c = String(contentType || '').toLowerCase();
  if (c.includes('png')) return '.png';
  if (c.includes('gif')) return '.gif';
  if (c.includes('webp')) return '.webp';
  if (c.includes('bmp')) return '.bmp';
  return '.jpg';
}

// 2026-11-18 修（P1）：索引读失败时不能拿空索引回写。
//   原实现 `catch { index = {} }` 不区分"首次（ENOENT）"与"读不出来/解析失败"，
//   下一次 saveIndex 就把空对象整份写回 index.json —— 此前登记的全部条目丢失，
//   磁盘上的图片全部变成孤儿（prune 按索引遍历，永远清不到它们）。
let indexDegraded = false;

function loadIndex() {
  // 2026-11-27 BUGHUNT-V2 BUG-C2：此前降级后 `if (index) return index` 让内存
  // 永久停在 {}，磁盘索引即使修好也不再重读；saveIndex/prune 也全被 indexDegraded
  // 锁死。现在允许重试：indexDegraded 只表示"上次读失败、暂不可写"，不阻止重读。
  if (index && !indexDegraded) return index;
  try {
    const parsed = JSON.parse(fs.readFileSync(indexPath(), 'utf8'));
    // 合法 JSON 但根本不是对象（[] / null / 数字 / 字符串）同样不可用：
    // 旧写法 `|| {}` 只兜住 null，数组会被当成索引继续用 —— JSON.stringify 会
    // 丢掉挂在数组上的键，等于每次保存都"成功"但什么都没留下，分配/查找全错。
    // 统一按"坏索引"处理，走下面的隔离重建。
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new SyntaxError('索引内容不是对象');
    }
    index = parsed;
    if (indexDegraded) {
      indexDegraded = false;
      dirty = true;                     // 恢复后让后续 save/prune 正常工作
      logger.info('image-cache', '索引读取已恢复');
    }
  } catch (error) {
    if (error?.code === 'ENOENT') {
      // 文件真的不存在：首次启动或已被清理，空索引正常；若此前降级过则保持降级
      index = indexDegraded ? (index || {}) : {};
    } else if (error instanceof SyntaxError) {
      // 2026-11-29 修（P2）：索引是空/NUL/坏 JSON 时旧实现永久降级、每次图片
      //   缓存都打一条 error，却永远不重建。图片索引是可再生缓存：隔离坏文件、
      //   从空索引重建即可，别让整个图片缓存永久停摆。
      const bad = indexPath();
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      let moved = '';
      try { moved = `${bad}.corrupt-${stamp}`; fs.renameSync(bad, moved); } catch { moved = ''; }
      if (moved) {
        index = {};
        indexDegraded = false;
        dirty = true;
        logger.warn('image-cache', `索引损坏（${error?.message || error}），已隔离为 ${path.basename(moved)}，将重建索引`);
      } else {
        indexDegraded = true;
        index = index || {};
        logger.error('image-cache', `索引损坏且无法隔离（${error?.message || error}），本次运行不写索引`);
      }
    } else {
      indexDegraded = true;
      index = index || {};
      logger.error('image-cache', `索引读取失败（${error?.code || error?.name || '解析失败'}：${error?.message || error}），本次运行不写索引，避免用空索引覆盖既有登记`);
    }
  }
  return index;
}

function saveIndex() {
  if (!dirty) return;
  if (indexDegraded) return;            // 读失败过 → 一律不覆盖
  try {
    fs.mkdirSync(dir(), { recursive: true });
    const tmp = `${indexPath()}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, `${JSON.stringify(index, null, 1)}\n`);
    fs.renameSync(tmp, indexPath());
    dirty = false;
  } catch (e) {
    logger.warn('image-cache', `索引写入失败：${e?.message || e}`);
  }
}

function keyOf(chatKey, mid, i) { return `${chatKey}|${mid}|${i}`; }

/** 文件名：key 的散列 + 扩展名（不拿原文当文件名，免得奇形怪状的 mid 造出怪路径）。 */
function fileNameOf(key, contentType) {
  // ⚠️ 2026-11-18 修（P2）：原来是 32 位 djb2。按 2GB / 单图 ~200KB 估算约 1 万条目，
  //   生日界下至少一次碰撞的概率约 1%（6.5 万条时 50%）。撞上就是后写的覆盖前一张，
  //   而且 prune 删其中一条会把另一条的文件一起删掉。改用 sha1 前 16 位（64 bit）。
  //   改名只影响新入库的文件；旧文件仍在索引里按原名引用，到期后被 TTL / 孤儿扫描清掉。
  return `${crypto.createHash('sha1').update(key).digest('hex').slice(0, 16)}${extOf(contentType)}`;
}

function enabled() {
  // ⚠️（2026-10-16 外部审查 #9）磁盘告急时停止写入：图片缓存是"锦上添花"（本地副本，
  //    没有它只是多看一次过期直链），而写一半的图片文件会污染缓存目录。真缺空间时
  //    应该把写入让给会话存档这类不可再生的数据。
  if (diskPressure() === 'critical') return false;
  return getConfig().imageCache?.enabled !== false;
}

/** 下载一张图并落盘（成功则登记进索引）。失败静默放弃 —— 过期 url 重试没有意义。 */
async function downloadOne(task) {
  const { key, url } = task;
  try {
    const safeUrl = await validateImageUrl(url);
    const { buffer, contentType } = await safeFetchBinary(safeUrl);
    if (!buffer || !buffer.length) throw new Error('图片内容为空');
    if (buffer.length > MAX_BYTES) throw new Error(`图片超过 ${Math.round(MAX_BYTES / 1024 / 1024)}MB，不入缓存`);
    // 2026-11-27 BUGHUNT-V1 BUG-3：CDN 错误页（HTTP 200 + text/html）此前被当图片
    // 落盘，取缓存时拼成 data:text/html;base64,... 发给视觉模型。url 兜底路径有
    // sniffImageType 校验，缓存路径漏了 —— 以**魔数探测**为准，不信响应头。
    const mime = detectMime(buffer);
    if (!mime) throw new Error(`响应不是图片（Content-Type=${String(contentType || '').slice(0, 40)}）`);
    const idx = loadIndex();
    const file = fileNameOf(key, mime);
    fs.mkdirSync(dir(), { recursive: true });
    fs.writeFileSync(path.join(dir(), file), buffer);
    idx[key] = { file, contentType: mime, bytes: buffer.length, ts: Date.now() };
    dirty = true;
    saveIndex();
    logger.info('image-cache', `已缓存 ${key}（${(buffer.length / 1024).toFixed(0)}KB）`);
  } catch (e) {
    // 静默：最常见的失败就是"链接已过期"，重试无意义；看图工具会走 url 兜底再失败一次，
    // 那时的错误信息（download url has expired）就足够诊断了。
    logger.warn('image-cache', `入库缓存失败 ${key}：${String(e?.message || e).slice(0, 100)}`);
  }
}

function pump() {
  if (pumping) return;
  pumping = true;
  // 2026-11-23 修（P2）：原来逐张串行，繁忙群 60+ 张图排队时后面的图可能等到
  // URL 过期（日志 8 天 62 次入库超时）。改成 3 路并发；saveIndex/writeFileSync
  // 都是同步的，事件循环天然把落盘串起来，不会互相写坏。
  const drain = async () => {
    while (queue.length) {
      const task = queue.shift();
      await downloadOne(task);
    }
  };
  (async () => {
    try {
      await Promise.all(Array.from({ length: 3 }, drain));
    } finally {
      pumping = false;
      // 收尾瞬间新入队的任务：enqueue 看到 pumping=true 会直接返回，这里补一脚。
      if (queue.length) pump();
    }
  })().catch(() => { pumping = false; });
}

function prune() {
  const now = Date.now();
  if (withinWindow(lastPrune, PRUNE_INTERVAL_MS, now)) return;
  lastPrune = now;
  const idx = loadIndex();
  // 索引读取失败时，内存里的 index 是空对象，磁盘上那份登记仍完整。
  // 这时任何按索引做的删除（TTL / 总量 / 孤儿）都会把图片全部误删。
  if (indexDegraded) return;
  let removed = 0;
  for (const [k, v] of Object.entries(idx)) {
    if (expiredSince(Number(v.ts || 0), MAX_AGE_MS, now)) {
      try { fs.unlinkSync(path.join(dir(), v.file)); } catch { /* 已经不在了 */ }
      delete idx[k];
      removed += 1;
    }
  }
  // r92：总量闸（见 MAX_TOTAL_BYTES 注释）。TTL 删完仍超限就按最旧淘汰。
  let total = Object.values(idx).reduce((n, v) => n + (Number(v.bytes) || 0), 0);
  if (total > MAX_TOTAL_BYTES) {
    const byAge = Object.entries(idx).sort((a, b) => Number(a[1].ts || 0) - Number(b[1].ts || 0));
    for (const [k, v] of byAge) {
      if (total <= MAX_TOTAL_BYTES) break;
      try { fs.unlinkSync(path.join(dir(), v.file)); } catch { /* 已经不在了 */ }
      delete idx[k];
      total -= Number(v.bytes) || 0;
      removed += 1;
    }
    if (removed) logger.info('image-cache', `缓存超过总量上限，已淘汰最旧的 ${removed} 张`);
  }
  // 2026-11-18 修（P2）：扫一遍孤儿文件。
  //   原 prune 只遍历索引条目，于是「文件已落盘、索引没写成 / 进程被杀」留下的
  //   文件既不计入 bytes，也不会被 TTL 或总量闸淘汰 —— 磁盘上会慢慢堆积看不见的
  //   垃圾（image-cache 曾是 data 目录最大的增长点）。这里按目录扫，删掉不在索引里
  //   且已存在超过 1 小时的文件。
  try {
    const known = new Set(Object.values(idx).map((v) => String(v?.file || '')));
    // 2026-11-27：文件 mtime 用 expiredSinceFile（带时钟偏差容差）
    const orphanExpired = (mtimeMs) => expiredSinceFile(mtimeMs, ORPHAN_MIN_AGE_MS);
    let orphans = 0;
    for (const f of fs.readdirSync(dir())) {
      if (known.has(f)) continue;
      // 只清理“看起来像缓存图片”的文件。index.json 自身、写入中的 *.tmp、
      // 以及用户/其它模块放在目录里的文件一律不动。
      if (f === 'index.json' || /\.tmp$/i.test(f) || !CACHE_FILE_RE.test(f)) continue;
      try {
        const st = fs.statSync(path.join(dir(), f));
        if (orphanExpired(st.mtimeMs)) { fs.unlinkSync(path.join(dir(), f)); orphans += 1; }
      } catch { /* 并发删掉了 / 读不了：跳过 */ }
    }
    if (orphans) logger.info('image-cache', `清理无索引归属的缓存文件 ${orphans} 个`);
  } catch { /* 目录不存在 */ }

  if (removed) { dirty = true; saveIndex(); logger.info('image-cache', `清理过期缓存 ${removed} 张`); }
}

/**
 * 入库时调用：把这条消息里的图片排队下载（**不阻塞** ingest，后台串行）。
 * @param {string} chatKey
 * @param {number|string} mid  消息 id（工具调用时用它来查缓存）
 * @param {Array<{kind:string,url:string}>} media
 */
export function cacheIncomingImages(chatKey, mid, media) {
  if (!enabled() || !Array.isArray(media)) return;
  const id = String(mid ?? '');
  if (!chatKey || !id) return;
  let queued = 0;
  (media || []).forEach((m, i) => {
    if (!m || m.kind !== 'image' || !m.url) return;
    const key = keyOf(chatKey, id, i);
    const idx = loadIndex();
    if (idx[key]) return;                        // 已缓存过（转发展开等重复入档）
    queue.push({ key, url: String(m.url) });
    queued += 1;
  });
  if (queued) {
    pump();
    prune();                                     // 内部有节流，不会每次都真清
  }
}

/**
 * 把**本地文件**登记进图片缓存（控制台侧"给模型发个图"用，桌宠对话窗的
 * 加号选择 / 拖拽传入都走这里）。
 *
 * 为什么必须绕这一道：看图工具（tools.js 的 collectImageResults）对 media.file 走
 * `resolveCachedMediaPath` 白名单 —— 只认 image-cache **自己写下**的文件
 * （防"消息里写什么路径就读什么文件"的任意文件读取）。所以这里复用 downloadOne 的
 * 同一套命名与索引：落盘即被白名单承认，`lookupCachedImage` 也立刻能读到。
 *
 * 同步执行（不排队）：本地拷贝是毫秒级，而调用方（injectOwnerMessage）需要**马上**
 * 知道成没成功，才能决定这条消息里写 `[图片]` 还是"图片没读进来"。
 *
 * @param {string} chatKey
 * @param {number|string} mid
 * @param {number} index_  该图在这条消息 media 数组里的下标（与入库侧一致）
 * @param {string} absPath 本地图片绝对路径
 * @param {string} [contentType] 调用方已知的 MIME（没有就自己探）
 * @returns {{ok:boolean, file?:string, contentType?:string, bytes?:number, error?:string}}
 */
export function cacheLocalImage(chatKey, mid, index_, absPath, contentType = '') {
  try {
    const src = path.resolve(String(absPath || ''));
    const st = fs.statSync(src);
    if (!st.isFile()) return { ok: false, error: '不是普通文件' };
    if (st.size <= 0) return { ok: false, error: '文件是空的' };
    if (st.size > MAX_BYTES) return { ok: false, error: `图片超过 ${Math.round(MAX_BYTES / 1048576)}MB` };
    const buffer = fs.readFileSync(src);
    // ⚠️ 探测不出类型就**拒收**，不要兜底成 image/jpeg：调用方（orchestrator 的
    //    buildOwnerAttachments）已经按扩展名分过类，走到这里还认不出来的
    //    （伪装扩展名、空文件、损坏文件）本就不是图 —— 兜底成 jpg 会让一个
    //    .txt 也被当成图片收进缓存，模型那边得到一张打不开的"图"。
    // 2026-11-28 修（审查 P3）：原来只信调用方的 contentType（`^image\/` 即过）——
    // 传 image/svg+xml 这类魔数识别不出的类型时照存，读回 detectMime=null 摘索引
    // 变孤儿（indexDegraded 期间孤儿清理也被跳过）。现在魔数优先：能探出来就
    // 用探测值；探不出来且 contentType 也不在常见位图白名单内 → 拒收。
    const sniffed = detectMime(buffer);
    const claimed = String(contentType || '').split(';')[0].trim();
    const mime = sniffed || claimed;
    if (!sniffed && !/^image\/(?:png|jpeg|gif|webp|bmp|avif)$/i.test(claimed)) {
      return { ok: false, error: '不是图片文件（魔数与类型声明均无法识别）' };
    }
    if (!/^image\//i.test(mime)) return { ok: false, error: '不是图片文件' };
    if (!enabled()) return { ok: false, error: '图片缓存已关闭（或磁盘紧张）' };
    const key = keyOf(chatKey, String(mid ?? ''), Number(index_) || 0);
    const file = fileNameOf(key, mime);
    fs.mkdirSync(dir(), { recursive: true });
    fs.writeFileSync(path.join(dir(), file), buffer);
    const idx = loadIndex();
    idx[key] = { file, contentType: mime, bytes: buffer.length, ts: Date.now() };
    dirty = true;
    saveIndex();
    logger.info('image-cache', `已收下本地图片 ${key}（${(buffer.length / 1024).toFixed(0)}KB）`);
    return { ok: true, file, contentType: mime, bytes: buffer.length };
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error) };
  }
}

/**
 * 看图工具用：取本地缓存的图片。没有（或文件已被清掉）返回 null，走 url 兜底。
 * @returns {{ buffer: Buffer, contentType: string } | null}
 */
export function lookupCachedImage(chatKey, mid, index_) {
  const key = keyOf(chatKey, String(mid ?? ''), Number(index_) || 0);
  const idx = loadIndex();
  const v = idx[key];
  if (!v) return null;
  try {
    const buffer = fs.readFileSync(path.join(dir(), v.file));
    // BUG-3 兜底：历史污染缓存（旧版本无魔数校验写入的 HTML）在读时再验一次，
    // 非图片直接当未命中，让调用方走 url 兜底；同时摘掉索引避免反复读到坏档。
    const mime = detectMime(buffer);
    if (!mime) {
      delete idx[key]; dirty = true; saveIndex();
      return null;
    }
    return { buffer, contentType: mime };
  } catch (error) {
    // 只有“文件真的不存在”才摘索引。EBUSY/EPERM 是杀软/索引器临时占用，
    // 当成没了会把一份还能用的缓存永久删掉。
    if (error?.code === 'ENOENT') {
      delete idx[key];
      dirty = true;
      saveIndex();
    }
    return null;
  }
}

/** 测试/运维用：当前缓存张数与占用的字节。 */
export function cacheStats() {
  const idx = loadIndex();
  let bytes = 0;
  for (const v of Object.values(idx)) bytes += Number(v.bytes || 0);
  return { count: Object.keys(idx).length, bytes };
}

/**
 * 清空图片缓存（只删 data/image-cache 下的缓存图片，不动聊天记录/记忆/表情库）。
 * 2026-12-05：缓存总量上限 2GB，但本机实测已到 1.07GB；给设置页一个显式清理入口。
 * 返回释放的张数与字节数；索引文件本身保留，清空后写回 {}。
 */
export function clearImageCache() {
  let removed = 0;
  let bytes = 0;
  const isCacheImage = /\.(?:jpe?g|png|gif|webp|bmp|avif)$/i;
  try {
    const idx = loadIndex();
    for (const [k, v] of Object.entries(idx)) {
      try {
        const p = path.join(dir(), String(v?.file || ''));
        const st = fs.statSync(p);
        bytes += st.size;
        fs.unlinkSync(p);
        removed += 1;
      } catch { /* 文件已经不在了：只清索引 */ }
      delete idx[k];
    }
    // 索引没登记到的孤儿图片也一起清掉（旧版本/写索引失败留下的）。
    try {
      for (const f of fs.readdirSync(dir())) {
        if (!isCacheImage.test(f)) continue;   // index.json / *.tmp / *.corrupt-* 都不碰
        try {
          const p = path.join(dir(), f);
          const st = fs.statSync(p);
          if (!st.isFile()) continue;
          fs.unlinkSync(p);
          bytes += st.size;
          removed += 1;
        } catch { /* 并发删掉/占用：跳过 */ }
      }
    } catch { /* 目录不存在：没有缓存 */ }
    dirty = true;
    saveIndex();
    logger.info('image-cache', `手动清空图片缓存：${removed} 张 / ${(bytes / 1048576).toFixed(1)}MB`);
  } catch (error) {
    logger.warn('image-cache', `清空图片缓存失败：${error?.message ?? error}`);
  }
  return { removed, bytes };
}

/** 测试用：清空索引与文件（不影响其它数据）。 */
export function __resetForTest() {
  try { fs.rmSync(dir(), { recursive: true, force: true }); } catch { /* ignore */ }
  index = null;
  dirty = false;
}
