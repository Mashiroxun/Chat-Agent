// B站 / 抖音视频下载（确定性型插件）
//
// ── 提供的能力 ────────────────────────────────────────────────────────────
//   media.download
//     入参 { url, onebot, sender, kind, chatId }
//     出参三种之一：
//       { ok: true,  platform, kind:'video'|'images', title, durationSec, count }
//       { ok: false, skip: true }                       ← 这条链接不归我管，交给下一个提供者
//       { ok: false, error, friendly }                  ← 归我管但下载/发送失败
//
// ── 为什么是"一个能力 + 自己认平台"而不是 B站/抖音 两个能力 ──────────────────
// 触发条件（消息里出现了本平台链接）只有本模块判断得准：它手里有 extractBvid /
// looksLikeDouyinShare / resolveB23 这些精确解析器。若把平台正则搬到核心里，
// 核心就要同时维护"哪些平台""每个平台的链接长什么样"，加一个平台就得改核心 ——
// 与"插件放进去就生效"直接冲突。
// 现在核心只做一件事：把消息里的候选链接喂给所有 media.download 提供者，
// 谁认领谁处理（skip 表示不认领）。新增平台 = 新插件再提供一次 media.download。
//
// ── 发送必须走 sender ─────────────────────────────────────────────────────
// provider 拿到的 sender 是核心的发送队列。直连 onebot.sendSegments 会跳过
// 限频与留档：媒体把配额吃光后文字突然发不出，且下一次运行不知道自己发过。
// 直发分支只保留给"本模块被独立复用"的场景。

import {
  resolveBvid, extractBvid, downloadAndSend as downloadBilibili, briefFailure as biliFailure
} from './bili.js';
import {
  resolveAwemeId, looksLikeDouyinShare, downloadAndSend as downloadDouyin, briefFailure as dyFailure
} from './douyin.js';
import { withinWindow } from '../../src/elapsed.js';

let config = () => ({});
let log = () => {};

// ── 同一链接的短期认领表 ────────────────────────────────────────────────
// 只靠 bili/douyin 内部的 inFlight 只能挡**同时**下载，挡不住下面两种顺序重复：
//   · 群友 A 发的链接被机器人转发后，群友 B 引用 A/机器人的消息再说一句；
//   · 同一条消息/同一链接在几分钟内被重复粘贴、或协议端重放（核心 5 分钟去重
//     之外，媒体转发是异步的，去重窗口过后仍可能再跑一次）。
// 第二个请求会重新下载一遍，随后被 sender.sendMedia 的去重拒绝，表现为
// 「媒体明明已经发过，群里却又出现一条下载失败提示」。这里在**解析出平台 id
// 之后、开始下载之前**按 会话+平台+id 认领；失败立即释放，成功保留 10 分钟。
// 注意：只跳过重复，不影响首次发送；跨群不共享键，A 群转发过的视频在 B 群
// 仍然可以正常转发。
const RECENT_TTL_MS = 10 * 60 * 1000;
const RECENT_MAX = 400;
const recentMedia = new Map();

function recentKey(chatKey, platform, id) {
  const chat = String(chatKey || '');
  const p = String(platform || '');
  const item = String(id || '');
  if (!chat || !p || !item) return '';
  return `${chat}|${p}|${item}`;
}

function pruneRecent(now = Date.now()) {
  for (const [key, rec] of recentMedia) {
    if (!withinWindow(rec?.at, RECENT_TTL_MS, now)) recentMedia.delete(key);
  }
  while (recentMedia.size > RECENT_MAX) {
    const oldest = recentMedia.keys().next().value;
    if (oldest === undefined) break;
    recentMedia.delete(oldest);
  }
}

/** 认领一条待处理的媒体。返回 { ok, key }：ok=false 表示 10 分钟内已认领/已成功。 */
function beginRecent(chatKey, platform, id, now = Date.now()) {
  const key = recentKey(chatKey, platform, id);
  if (!key) return { ok: true, key: '' };
  pruneRecent(now);
  if (recentMedia.has(key)) return { ok: false, key };
  recentMedia.set(key, { at: now, state: 'pending' });
  return { ok: true, key };
}

/** 下载/发送结束后结算：成功保留认领，失败释放让下一次还能重试。 */
function finishRecent(key, ok, now = Date.now()) {
  if (!key) return;
  if (ok) recentMedia.set(key, { at: now, state: 'done' });
  else recentMedia.delete(key);
}

export function setup(api) {
  config = api.config;
  log = api.log || (() => {});
}

function settings() {
  const c = config() || {};
  return {
    sessdata: String(c.bilibiliCookie || '').trim(),
    cookie: String(c.douyinCookie || '').trim(),
    maxDurationMin: Math.max(1, Number(c.maxDurationMin) || 10),
    maxBytes: Math.max(1, Number(c.maxSizeMB) || 100) * 1024 * 1024,
    preferQuality: String(c.quality || 'low').toLowerCase() === 'high' ? 'high' : 'low'
  };
}

/**
 * 判断一条链接归哪个平台。
 * 只做"是不是本平台"的粗判，精确解析（b23 重定向 / av→BV / 短链跟跳）交给
 * resolveBvid / resolveAwemeId —— 这里只负责决定"要不要接手"。
 */
export function detectPlatform(url) {
  const s = String(url || '');
  if (!s) return null;
  if (/bilibili\.com\//i.test(s) || /b23\.tv\//i.test(s) || extractBvid(s)) return 'bilibili';
  if (looksLikeDouyinShare(s)) return 'douyin';
  return null;
}

function briefFailure(platform, error) {
  const m = String(error?.message ?? error ?? '');
  if (m.includes('时长') && m.includes('上限')) return `这个视频太长了，超过设置里的时长上限，跳过`;
  if (m.includes('大小上限') || m.includes('超过上限')) return '这个视频太大了，超出下载大小上限，下不了';
  return platform === 'douyin' ? dyFailure(error) : biliFailure(error);
}

export const providers = {
  'media.download': async ({ url, onebot, sender = null, kind = '', chatId = '' } = {}) => {
    const link = String(url || '').trim();
    if (!link) return { ok: false, skip: true };

    const platform = detectPlatform(link);
    // 不认领：让同一个能力下的其它提供者（其它平台的插件）拿到这次机会
    if (!platform) return { ok: false, skip: true };

    // 缺上下文时不建键（recentKey 返回空串 = 不启用重复过滤），
    // 避免把不相干的调用都塞进同一个 ":" 桶里误伤。
    const chatKey = kind && chatId ? `${kind}:${chatId}` : '';
    let claim = { ok: true, key: '' };
    try {
      if (platform === 'bilibili') {
        const bvid = await resolveBvid({ url: link }, { onebot });
        claim = beginRecent(chatKey, platform, bvid);
        if (!claim.ok) {
          log(`${chatKey} 同一 B站视频 ${bvid} 10 分钟内已处理，跳过重复转发`);
          return { ok: false, skip: true };
        }
        const r = await downloadBilibili(bvid, { onebot, sender, kind, chatId, params: settings() });
        finishRecent(claim.key, true);
        return {
          ok: true, platform, kind: 'video', title: r.title, durationSec: r.dur, filePath: r.filePath
        };
      }
      const awemeId = await resolveAwemeId({ url: link }, { onebot });
      claim = beginRecent(chatKey, platform, awemeId);
      if (!claim.ok) {
        log(`${chatKey} 同一抖音内容 ${awemeId} 10 分钟内已处理，跳过重复转发`);
        return { ok: false, skip: true };
      }
      const r = await downloadDouyin(awemeId, { onebot, sender, kind, chatId, params: settings() });
      finishRecent(claim.key, true);
      return {
        ok: true,
        platform,
        kind: r.kind,
        title: r.title,
        durationSec: r.dur ?? null,
        count: r.count ?? null,
        filePath: r.filePath ?? null
      };
    } catch (error) {
      // 下载/发送失败必须释放认领：群友稍后重发同一链接时应该能重试，
      // 不能因为一次网络抖动把这条视频锁死 10 分钟。
      finishRecent(claim.key, false);
      const message = String(error?.message ?? error);
      log(`${platform} 下载失败: ${message}`);
      return { ok: false, platform, error: message, friendly: briefFailure(platform, error) };
    }
  }
};

export function available() { return { ok: true }; }

export const internals = {
  detectPlatform, settings, briefFailure,
  recentKey, beginRecent, finishRecent, RECENT_TTL_MS, RECENT_MAX,
  __resetRecent: () => recentMedia.clear()
};
