// 多帧抽帧实现（纯 ffmpeg 调用，不碰网络/配置）。
//
// ── 为什么 `-ss` 要放在 `-i` 前面 ──────────────────────────────────────
// `ffmpeg -i in.mp4 -ss 30 ...` 是**输出定位**：必须从第 0 秒解码到第 30 秒，
// 再把前面全部丢掉 —— 30 秒的高清视频要白解 30 秒。
// `ffmpeg -ss 30 -i in.mp4 ...` 是**输入定位**：直接跳到关键帧再解码，
// 快几倍到几十倍。对 10 分钟的视频取 4 帧，这个差别是「秒级」和「卡住」的区别。
//
// ── 为什么不做"直接把 URL 丢给 ffmpeg" ────────────────────────────────
// 社区版让 ffmpeg 直接读 HTTP URL，好处是只拉真正需要的那几段字节
// （10 分钟视频取 4 帧只传几百 KB，而不是几十 MB）。
// 但这里有 SSRF 缺口：URL 来自 OneBot 消息段（发送方可影响），
// ffmpeg 会自己去连、自己解析 DNS，我们没有任何机会做内网校验 ——
// 让群友发一条"视频链接"就能让宿主去探内网端口。
// 所以本项目坚持先经 safe-fetch 校验并落地成文件，再对本地文件抽帧。
// 代价是下载整个视频；换来的是不能被当跳板。

import fs from 'node:fs';
import path from 'node:path';
import { withinWindow } from '../../src/elapsed.js';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

/** 调外部命令，收集 stdout；失败/超时返回 null（不抛）。 */
function run(cmd, args, timeoutMs = 20000) {
  return new Promise((resolve) => {
    let out = '';
    let done = false;
    // 2026-12-11 修（D3B-2）：超时后 kill 触发的 close 会被常驻 close 先收到，
    // finish 幂等但先到者胜 —— 旧写法常驻回调无条件 finish(out||null)，于是超时
    // 反而返回了被杀进程的截断 stdout。findFfmpeg 的 if(r) 会把坏 ffmpeg 缓存为可用。
    // 用 timedOut 标志让常驻 close 在超时路径下只返回 null。
    let timedOut = false;
    const finish = (v) => { if (!done) { done = true; resolve(v); } };
    let child;
    try {
      child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    } catch { return finish(null); }
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill(); } catch { /* ignore */ }
      // 2026-11-24 修（P3）：kill 后等 close 再收尾（最多再等 2s 兜底）—— 原先立即
      //   resolve，抽帧循环接着 existsSync+readFile，把被杀进程没写完的截断 JPEG
      //   当有效帧发给识图模型；Windows 下句柄未释放还会让 finally 的 unlink 失败，
      //   frame_*.jpg 残留随超时次数累积。
      const grace = setTimeout(() => { clearTimeout(timer); finish(null); }, 2000);
      child.once('close', () => { clearTimeout(grace); clearTimeout(timer); finish(null); });
    }, timeoutMs);
    child.stdout.on('data', (d) => { out += d; });
    child.on('error', () => { clearTimeout(timer); finish(null); });
    child.on('close', () => { clearTimeout(timer); finish(timedOut ? null : (out || null)); });
  });
}

/** 随包自带的 ffmpeg（resources/app/runtime/）。
 *  2026-10-21 修：原先只查 PATH，导致"包里明明有 ffmpeg、插件却报未找到"。
 *  与 src/image-compress.js 的解析口径保持一致：先随包，再退回 PATH。 */
const BUNDLED_FFMPEG = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'runtime',
  process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg');
// 随包只有 ffmpeg、没有 ffprobe（见下），所以时长探测要能退回 `ffmpeg -i` 的 stderr。
const BUNDLED_FFPROBE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'runtime',
  process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe');

/** 同 run()，但同时收集 stderr（ffmpeg -i 的时长只打在 stderr 里）。 */
function runCapture(cmd, args, timeoutMs = 20000) {
  return new Promise((resolve) => {
    let out = '', err = '';
    let done = false;
    // 2026-12-11 修（D3B-2）：同 run() —— 超时后常驻 close 先于超时 once('close') 执行，
    // 旧写法无条件 finish({out, err}) 会把截断的 stderr 交给 probeDuration 解析出错误时长。
    let timedOut = false;
    const finish = (v) => { if (!done) { done = true; resolve(v); } };
    let child;
    try {
      child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    } catch { return finish(null); }
    // 2026-11-24 修（P3）：同 run() —— kill 后等 close 再收尾，不再立即 resolve。
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill(); } catch { /* ignore */ }
      const grace = setTimeout(() => { clearTimeout(timer); finish(null); }, 2000);
      child.once('close', () => { clearTimeout(grace); clearTimeout(timer); finish(null); });
    }, timeoutMs);
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', () => { clearTimeout(timer); finish(null); });
    child.on('close', () => { clearTimeout(timer); finish(timedOut ? null : { out, err }); });
  });
}

/** 找一个可用的 ffmpeg（带缓存；失败结果只缓存 60 秒，之后允许重探）。 */
let ffmpegCache = null;
let ffmpegChecked = false;
let ffmpegCheckedAt = 0;
const FFMPEG_RETRY_MS = 60000;
export async function findFfmpeg() {
  // 成功结果长期缓存；失败（没找到）60 秒后允许重探——
  // 否则"首次探测时没装、后来装好了"就永远不可用，只能重启
  if (ffmpegChecked && ffmpegCache) return ffmpegCache;
  if (ffmpegChecked && withinWindow(ffmpegCheckedAt, FFMPEG_RETRY_MS)) return ffmpegCache;
  ffmpegChecked = true;
  ffmpegCheckedAt = Date.now();
  ffmpegCache = null;
  for (const name of [BUNDLED_FFMPEG, 'ffmpeg', 'ffmpeg.exe']) {   // 随包优先，再 PATH
    const r = await run(name, ['-version'], 5000);
    if (r) { ffmpegCache = name; break; }
  }
  return ffmpegCache;
}

/** 测试/运维用：强制清空探测缓存。 */
export function resetFfmpegCache() {
  ffmpegCache = null;
  ffmpegChecked = false;
  ffmpegCheckedAt = 0;
}

/** 用 ffprobe 读时长；没有 ffprobe 时退回 `ffmpeg -i` 的 stderr；都失败返回 0。 */
export async function probeDuration(filePath, ffprobePath = '') {
  // ⚠️ 2026-11-18 修（P2）：随包 runtime 只有 ffmpeg.exe、没有 ffprobe.exe，
  //   而原实现默认只查 PATH 里的 `ffprobe` —— 绝大多数机器上是 0，于是抽帧时间点
  //   退回固定的 1/3/5/7 秒（10 分钟的视频全取在开场动画上），且日志无提示。
  const candidates = ffprobePath ? [ffprobePath] : [BUNDLED_FFPROBE, 'ffprobe', 'ffprobe.exe'];
  for (const c of candidates) {
    const txt = await run(c, [
      '-v', 'quiet', '-print_format', 'json', '-show_format', filePath
    ], 15000);
    if (!txt) continue;
    try {
      const j = JSON.parse(txt);
      const d = Number(j?.format?.duration) || 0;
      if (d > 0) return d;
    } catch { /* 试下一个候选 */ }
  }
  // 兜底：用随包 ffmpeg 的 stderr 里那行 "Duration: HH:MM:SS.ms"
  const exe = await findFfmpeg();
  if (exe) {
    const r = await runCapture(exe, ['-hide_banner', '-i', filePath], 15000);
    const m = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(String(r?.err || ''));
    if (m) return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
  }
  return 0;
}

/**
 * 从视频里抽 N 帧，返回 data URL 数组。
 *
 * @param {object} o
 *   filePath    本地视频文件（必须是本地路径 —— 见文件头 SSRF 说明）
 *   count       要几帧（1~12，默认 4）
 *   ffmpegPath  可执行文件路径（不传则自动探测）
 *   maxWidth    缩放宽度上限（默认 768；越小 token 越省）
 *   quality     JPEG 质量 2~31，越小越好（默认 4）
 *   durationSec 已知时长（省一次 ffprobe）
 *   tmpDir      临时目录
 * @returns {Promise<{ frames: string[], times: number[], error?: string }>}
 */
export async function extractFrames({
  filePath,
  count = 4,
  ffmpegPath = null,
  maxWidth = 768,
  quality = 4,
  durationSec = 0,
  tmpDir = null
} = {}) {
  const src = String(filePath || '');
  if (!src || !fs.existsSync(src)) return { frames: [], times: [], error: '视频文件不存在' };

  const ffmpeg = ffmpegPath || await findFfmpeg();
  if (!ffmpeg) return { frames: [], times: [], error: '未找到 ffmpeg' };

  const n = Math.max(1, Math.min(12, Math.round(Number(count) || 4)));
  const dir = tmpDir || path.dirname(src);

  // 时间点：均匀分布在 (5%, 95%) 区间。
  // 不用首尾两端：开头常是黑场/logo，结尾常是黑场/字幕，两头都取等于浪费 2 帧。
  const dur = Number(durationSec) > 0 ? Number(durationSec) : (await probeDuration(src));
  const times = [];
  if (dur > 0) {
    for (let i = 0; i < n; i++) {
      times.push(Number((dur * (0.05 + 0.9 * (i / Math.max(1, n - 1)))).toFixed(3)));
    }
  } else {
    // 时长未知：取前几秒的几个点（短视频居多，猜错的代价只是画面重复）
    for (let i = 0; i < n; i++) times.push(Number((1 + i * 2).toFixed(3)));
  }

  const frames = [];
  const okTimes = [];
  for (const t of times) {
    // 2026-11-27 修（P3）：帧名只带毫秒时，两个并发抽帧（同一视频、同一时间点）
    // 在同一毫秒内会写到同一个 frame_*.jpg，互相覆盖/截断。加随机段后互不干扰。
    const dest = path.join(dir, `frame_${Date.now().toString(36)}_${Math.round(t * 1000)}_${Math.random().toString(36).slice(2, 8)}.jpg`);
    // -ss 在 -i 之前 = 输入定位（快）；-frames:v 1 = 只要一帧
    await run(ffmpeg, [
      '-y', '-ss', String(t), '-i', src,
      '-frames:v', '1',
      '-vf', `scale='min(${maxWidth},iw)':-2`,
      '-q:v', String(quality),
      dest
    ], 20000);
    try {
      if (!fs.existsSync(dest)) continue;
      const buf = fs.readFileSync(dest);
      if (buf.length < 4) continue;
      // 2026-11-24 修（P3）：JPEG SOI/EOI 完整性 —— 兜住"超时杀进程后的半截文件"
      //   与其它写盘中断路径，残帧不再发给识图模型。
      if (buf[0] !== 0xff || buf[1] !== 0xd8
        || buf[buf.length - 2] !== 0xff || buf[buf.length - 1] !== 0xd9) continue;
      frames.push(`data:image/jpeg;base64,${buf.toString('base64')}`);
      okTimes.push(t);
    } catch { /* 单帧失败不影响其它帧 */ } finally {
      try { if (fs.existsSync(dest)) fs.unlinkSync(dest); } catch (e) { console.warn(`[video-frames] 临时帧清理失败（不影响结果）: ${e?.message ?? e}`); }
    }
  }

  if (!frames.length) return { frames: [], times: [], error: '抽帧失败（ffmpeg 没有产出可用画面）' };
  return { frames, times: okTimes };
}
