// 图片压缩：把过大的图片缩到模型可接受的尺寸/体积，降低 token 成本与传输开销。
//
// 背景：QQ 图床的原图可能几 MB 甚至十几 MB，直接 base64 给模型既贵又慢，
// 很多视觉模型对超大图还会拒收或报错。这里在下载后、给模型前做一道压缩。
//
// 实现：项目没有图像处理库（无 sharp/jimp），用 ffmpeg（video-reader 已探测）做缩放。
//   - 有 ffmpeg：按最长边缩到 maxDim，并重编码为 JPEG（质量可调）
//   - 无 ffmpeg：原样返回（不压缩，保持旧行为）
// 判断"是否过大"：优先按像素（需 ffprobe/ffmpeg 读尺寸），读不到尺寸时按字节数兜底。
import fs from 'node:fs';
import { expiredSince } from './elapsed.js';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { detectImageType, mimeToExt } from './image-type.js';
import { logger } from './logger.js';
import { spawn } from 'node:child_process';

function run(cmd, args, timeoutMs = 20000) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (val) => { if (!done) { done = true; resolve(val); } };
    let child;
    try {
      child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    } catch {
      return finish(null);
    }
    const timer = setTimeout(() => { try { child.kill(); } catch { /* ignore */ } finish(null); }, timeoutMs);
    child.on('error', () => { clearTimeout(timer); finish(null); });
    child.on('close', (code) => { clearTimeout(timer); finish(code === 0 ? true : null); });
  });
}

/**
 * 自带 ffmpeg 的候选路径（2026-10-16）。
 *
 * 背景：这台机器上 PATH 里**没有** ffmpeg，导致 compressImage 恒定走
 * "无 ffmpeg → 原样返回"的分支：群友发一张 4.7MB 的原图，base64 后
 * 就是 6,536,979 字符的请求体（实测 22:38:20），三道防线全部失效 ——
 * capRequestBodyMedia 只处理"多个媒体"（这里只有一个，且是最新的），
 * 而 compressImage 的 maxBytes=4MB 门槛根本没被触发。
 *
 * 所以把 ffmpeg 随应用一起放在 resources/app/runtime/ 下，探测时优先
 * 试它，找不到再回退 PATH。这样图片压缩在任何机器上都能生效，
 * 不依赖用户是否装过 ffmpeg、也不依赖 PATH。
 */
export function bundledFf(name) {
  const exe = process.platform === 'win32' ? `${name}.exe` : name;
  // ⚠️ 不能用 URL 的 pathname：安装路径含空格时它会变成 %20，
  // fs.existsSync 会找不到随包二进制，压缩在 Program Files 场景下静默失效。
  const here = path.dirname(fileURLToPath(import.meta.url));
  const roots = [
    // 源码运行：src/ 的上一级就是 app/
    path.join(here, '..', 'runtime', exe),
    // 打包后：app.asar 里的 src/ → 再上一层
    path.join(here, '..', '..', 'runtime', exe),
  ];
  for (const p of roots) {
    try { if (fs.existsSync(p)) return p; } catch { /* ignore */ }
  }
  return null;
}

let _ffmpeg = null;
let _ffprobe = null;
let _checkedAt = 0;   // 上次探测完成的时间戳
let _probePromise = null;   // 正在进行的探测：并发调用共用同一次结果
const REPROBE_MS = 60_000;
async function ensureFf() {
  // 缓存策略：探测到的东西终身缓存（二进制不会中途消失）；但探测不到的不缓存
  // 终身 —— 首次探测时 ffmpeg 可能还没装（先启动 App、后装工具链是正常顺序），
  // 旧实现一旦探空就永远探空。缺失项最多每 60s 重探一次（探测本身要 spawn 子进程）。
  if (_ffmpeg && _ffprobe) return { ffmpeg: _ffmpeg, ffprobe: _ffprobe };
  if (_probePromise) return _probePromise;
  const needReprobe = (_ffmpeg == null || _ffprobe == null) && expiredSince(_checkedAt, REPROBE_MS);
  if (_checkedAt && !needReprobe) return { ffmpeg: _ffmpeg, ffprobe: _ffprobe };
  _probePromise = (async () => {
  _checkedAt = Date.now();
  // ① 先用自带的（保证任何机器都能压缩，不依赖用户环境）
  // 2026-11-28 修（审查 P2）：原来 existsSync 即信并终身缓存 —— 随包二进制
  // 被杀软剥壳/损坏时 _ffmpeg 恒非空，下面"未找到 ffmpeg"的告警永远不触发，
  // 每次压缩静默失败且无任何日志线索。现在自带路径也跑一次 -version 实测，
  // 跑不通就按"没找到"处理（回落 PATH + 60s 重探 + 明确告警）。
  const bundledFfmpeg = bundledFf('ffmpeg');
  _ffmpeg = (bundledFfmpeg && await run(bundledFfmpeg, ['-version'], 5000)) ? bundledFfmpeg : null;
  const bundledFfprobe = bundledFf('ffprobe');
  _ffprobe = (bundledFfprobe && await run(bundledFfprobe, ['-version'], 5000)) ? bundledFfprobe : null;
  // ② 自带没有再找 PATH
  if (!_ffmpeg) {
    for (const name of ['ffmpeg', 'ffmpeg.exe']) {
      if (await run(name, ['-version'], 5000)) { _ffmpeg = name; break; }
    }
  }
  if (!_ffprobe) {
    for (const name of ['ffprobe', 'ffprobe.exe']) {
      if (await run(name, ['-version'], 5000)) { _ffprobe = name; break; }
    }
  }
  // ⚠️ 探不到 ffmpeg 时**必须告警**：静默原样返回会让"图片没被压缩"这件事
  // 完全不可见 —— 2026-10-16 那次 6.5MB 的请求体就是这么查了半天才找到。
  if (!_ffmpeg) {
    logger.warn('image-compress', '⚠️ 未找到 ffmpeg（大图将不压缩，请求体可能涨到数 MB）。把 ffmpeg 放到 resources/app/runtime/ 即可修复。');
  }
  return { ffmpeg: _ffmpeg, ffprobe: _ffprobe };
  })();
  try { return await _probePromise; } finally { _probePromise = null; }
}

/** 用 ffprobe 读图片尺寸。 */
async function imageSize(ffprobe, filePath) {
  const out = await new Promise((resolve) => {
    let txt = '';
    let child;
    try {
      child = spawn(ffprobe, ['-v', 'quiet', '-print_format', 'json', '-show_streams', filePath], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    } catch {
      return resolve(null);
    }
    const timer = setTimeout(() => { try { child.kill(); } catch { /* ignore */ } resolve(null); }, 10000);
    child.stdout.on('data', (d) => { txt += d; });
    child.on('error', () => { clearTimeout(timer); resolve(null); });
    child.on('close', () => {
      clearTimeout(timer);
      try {
        const j = JSON.parse(txt);
        const s = (j.streams || []).find((x) => x.codec_type === 'video' || x.width);
        resolve(s && s.width ? { width: Number(s.width), height: Number(s.height) } : null);
      } catch {
        resolve(null);
      }
    });
  });
  return out;
}

/**
 * ffprobe 缺席时的尺寸兜底（2026-10-28）。
 *
 * 背景：runtime/ 下**只随包发了 ffmpeg.exe，没有 ffprobe.exe**。而 compressImage
 * 判断"要不要缩放"的唯一依据是 `imageSize(ffprobe, …)` —— 那个分支因此**从未
 * 执行过**：所有图都退化成"字节 > 4MB 才压"。
 *
 * 实测后果（本机 data/image-cache 的真实图片）：
 *   · 2400×1080 / 1304KB  → 尺寸超 1568，本该缩放，却没压
 *   · 1920×1200 / 2444KB  → 同上
 *   · 这些图 base64 后是 177 万 ~ 333 万字符，直接进请求体
 *   · 日志实锤：09:09:56 一次请求 body 达 2,440,794 字符，耗时 9 秒
 *
 * 修法：ffprobe 不可用时，用 ffmpeg 自己打印的流信息读尺寸。
 * `ffmpeg -i <file>` 不产出文件时会以非 0 退出，但 stderr 里带
 * `Stream #0:0: Video: …, 1920x1200` 这样的尺寸串 —— 够用了。
 * 拿不到就返回 null，调用方继续按字节数判断（保持旧行为）。
 */
async function imageSizeViaFfmpeg(ffmpeg, filePath) {
  return new Promise((resolve) => {
    let txt = '';
    let child;
    try {
      child = spawn(ffmpeg, ['-hide_banner', '-i', filePath], {
        stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true
      });
    } catch {
      return resolve(null);
    }
    const timer = setTimeout(() => { try { child.kill(); } catch { /* ignore */ } resolve(null); }, 10000);
    child.stderr.on('data', (d) => { txt += d; });
    child.on('error', () => { clearTimeout(timer); resolve(null); });
    child.on('close', () => {
      clearTimeout(timer);
      // 只认 "Video:" 那一行里的尺寸，避免误取到帧率（如 30x 之类）或比特率
      const line = (txt.split(/\r?\n/).find((l) => /Stream #.*Video:/.test(l)) || '');
      const m = line.match(/(\d{2,5})x(\d{2,5})(?![0-9])/);
      resolve(m ? { width: Number(m[1]), height: Number(m[2]) } : null);
    });
  });
}

/**
 * 压缩一张图片（如需要）。
 * @param {Buffer} buffer 原始图片字节
 * @param {object} [opts]
 * @param {number} [opts.maxDim=1568] 最长边上限（像素），超过则等比缩小
 * @param {number} [opts.maxBytes=512*1024] 字节上限，超过则尝试压缩
 *
 *   为什么从 4MB 降到 512KB（2026-10-28）：请求体里图片是 base64，**字节 × 1.37
 *   才是真正发出去的字符数**。4MB 这个阈值让 1~4MB 的图整段跳过压缩 —— 实测
 *   image-cache 里 1304KB / 1456KB / 1579KB / 1944KB / 2444KB 五张图全部
 *   `compressed=false`，base64 后分别是 177万 / 198万 / 215万 / 265万 / 333万字符。
 *   日志里 09:09:56 那次 body 2,440,794 字符（9 秒）就是这么来的。
 *   512KB 与下面"小图直接过"的边界对齐：>512KB 必然走压缩，压缩后通常 200~300KB
 *   （base64 约 27~41 万字符），落回 512K 字符预算内。压缩失败/没变小仍保留原图。
 * @param {number} [opts.quality=4] JPEG 质量（ffmpeg -q:v，2 最好 31 最差，4 是不错的平衡）
 * @returns {Promise<{buffer: Buffer, mime: string, compressed: boolean}>}
 */
/**
 * 从图片文件头读尺寸（不 spawn ffprobe）。
 * 2026-12-04：给"字节很小但像素很大"的图（纯色 PNG / 截图）做快速判断，
 * 避免 compressImage 的小字节快路径直接跳过 maxDim 缩放。
 * 解析不了返回 null，由调用方决定是否再用 ffprobe。
 */
export function imageDimensionsFromHeader(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 20) return null;
  // PNG：8 字节签名 + IHDR（宽高各 4 字节大端，偏移 16/20）。
  // 2026-12-06（P3）：读 height 需要至少 24 字节；截断到 20-23 字节的伪 PNG
  // 此前会抛 ERR_OUT_OF_RANGE，整张图的压缩链路变成 rejected promise。
  if (buf.length >= 24 && buf[0] === 0x89 && buf.toString('ascii', 1, 4) === 'PNG'
      && buf.toString('ascii', 12, 16) === 'IHDR') {
    const width = buf.readUInt32BE(16);
    const height = buf.readUInt32BE(20);
    return width > 0 && height > 0 ? { width, height } : null;
  }
  // GIF：GIF87a/GIF89a，宽高各 2 字节小端（偏移 6/8）
  if (buf.toString('ascii', 0, 3) === 'GIF') {
    const width = buf.readUInt16LE(6);
    const height = buf.readUInt16LE(8);
    return width > 0 && height > 0 ? { width, height } : null;
  }
  // WebP：RIFF....WEBP，再按 VP8X / VP8 / VP8L 子类型读
  if (buf.length >= 30 && buf.toString('ascii', 0, 4) === 'RIFF'
      && buf.toString('ascii', 8, 12) === 'WEBP') {
    const type = buf.toString('ascii', 12, 16);
    if (type === 'VP8X') {
      return { width: 1 + buf.readUIntLE(24, 3), height: 1 + buf.readUIntLE(27, 3) };
    }
    if (type === 'VP8 ' && buf[23] === 0x9d && buf[24] === 0x01 && buf[25] === 0x2a) {
      return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
    }
    if (type === 'VP8L' && buf[20] === 0x2f) {
      const bits = buf.readUInt32LE(21);
      return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
    }
  }
  // JPEG：扫 SOF0/1/2/3/5/6/7/9/10/11/13/14/15 段
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) { i += 1; continue; }
      const marker = buf[i + 1];
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        const height = buf.readUInt16BE(i + 5);
        const width = buf.readUInt16BE(i + 7);
        return width > 0 && height > 0 ? { width, height } : null;
      }
      const len = buf.readUInt16BE(i + 2);
      if (!Number.isFinite(len) || len < 2) break;
      i += 2 + len;
    }
  }
  return null;
}

export async function compressImage(buffer, { maxDim = 1568, maxBytes = 512 * 1024, quality = 4 } = {}) {
  const mime = detectMime(buffer) || 'image/jpeg';
  // 小图直接过 —— 但"字节小"不等于"像素小"：纯色 2000×2000 PNG 可能只有 15KB。
  // 先用文件头读尺寸，确认两边都不超过 maxDim 才走零成本快路径。
  if (buffer.length <= Math.min(maxBytes, 512 * 1024)) {
    const dim = imageDimensionsFromHeader(buffer);
    if (dim && dim.width <= maxDim && dim.height <= maxDim) {
      return { buffer, mime, compressed: false };
    }
  }
  const { ffmpeg, ffprobe } = await ensureFf();
  if (!ffmpeg) {
    // 无 ffmpeg：无法压缩，原样返回（保持旧行为）
    return { buffer, mime, compressed: false };
  }
  // 写到临时文件 → ffmpeg 缩放 → 读回
  const tmpIn = path.join(os.tmpdir(), `qqa_img_in_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}${extOf(mime)}`);
  const tmpOut = path.join(os.tmpdir(), `qqa_img_out_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}.jpg`);
  try {
    fs.writeFileSync(tmpIn, buffer);
    // 判断是否超过最长边（ffprobe 优先；缺席时用 ffmpeg 兜底，见 imageSizeViaFfmpeg）
    let needResize = buffer.length > maxBytes;
    let needDimResize = false;
    let size = null;
    if (ffprobe) size = await imageSize(ffprobe, tmpIn);
    if (!size) size = await imageSizeViaFfmpeg(ffmpeg, tmpIn);
    if (size && (size.width > maxDim || size.height > maxDim)) {
      needResize = true;
      needDimResize = true;
    }
    if (!needResize) return { buffer, mime, compressed: false };
    // ffmpeg：等比缩放到最长边 maxDim，重编码 JPEG
    const okRun = await run(ffmpeg, [
      '-y', '-i', tmpIn,
      '-vf', `scale='min(${maxDim},iw)':'min(${maxDim},ih)':force_original_aspect_ratio=decrease`,
      '-q:v', String(quality),
      // 2026-11-28 修（审查 P1）：输出是单文件 .jpg（image2 muxer），多帧输入
      // （动图 GIF / 动态 WebP）必然报 "Error submitting a packet to the muxer"
      // 非零退出 → 静默返回原图直发（实测 20.6MB GIF 原样 20MB 进请求体）。
      // 限取首帧后动图也能压成一张合法 JPEG；静态输入本来就只有一帧，不受影响。
      '-frames:v', '1',
      tmpOut
    ], 25000);
    if (okRun && fs.existsSync(tmpOut)) {
      const compressed = fs.readFileSync(tmpOut);
      // 2026-12-13（V1）：纯色/低熵大图（3200×2400 白底 PNG 仅 10KB）缩小后
      // JPEG 反而可能更大。旧实现只看字节收益，退回原图 → 尺寸仍超 maxDim。
      // 只要这次是因为最长边超限而缩图，就采用缩放结果；字节驱动的压缩仍要求变小。
      const useCompressed = compressed.length
        && (compressed.length < buffer.length || needDimResize);
      if (useCompressed) {
        return { buffer: compressed, mime: 'image/jpeg', compressed: true };
      }
    }
    return { buffer, mime, compressed: false };
  } catch {
    return { buffer, mime, compressed: false };
  } finally {
    try { fs.unlinkSync(tmpIn); } catch { /* ignore */ }
    try { fs.unlinkSync(tmpOut); } catch { /* ignore */ }
  }
}

// 类型嗅探与 MIME→扩展名统一放在 image-type.js（曾经这里/tools.js/sticker-manager.js
// 各有一份实现，容易各自演化出不一致的行为）。
function detectMime(buf) {
  return detectImageType(buf)?.mime ?? null;
}

function extOf(mime) {
  return mimeToExt(mime);
}
