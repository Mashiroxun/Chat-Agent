// 总装：OneBot 事件接入 → 存储 → 编排器；HTTP API + SSE 给 UI。
// Electron 主进程与 headless 服务器都从这里启动。
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { getConfig, updateConfig, getConsoleToken, rotateConsoleToken, getConfigWriteBlock, getLastConfigPersist, getConfigVersion, ROOT, DATA_DIR, isChatAllowed, setConfigProvider, asIdArray } from './config.js';
import { withinWindow, expiredSince } from './elapsed.js';
// 版本迁移：处理跨版本升级后残留的旧插件目录/配置引用（详见该文件头部注释）。
// 必须在 reloadSkills 之前跑 —— 插件扫描读的就是 config.trustedPlugins。
import { runUpgrades } from './upgrade.js';
// QQ 版本 vs 协议端声明的只读核对（r132）：面向大众分发后用户 QQ 版本各异，
// 版本错开时登录被拒/接口异常且排查方向极易跑偏 —— 状态接口和启动日志里必须能看见。
import { OneBotClient, segmentsToText, extractMediaFromSegments, expandForwardNodes, fetchForwardNodes, pickQuoteMid, cqStringToSegments } from './onebot.js';
// 协议端配置探测（2026-10-24）：令牌是 SnowLuma 按账号随机生成的，让新用户
// 从 WebUI 手抄两串 43 位字符串是首次配置最容易失败的一步 —— 这里直接读它的
// 配置文件把端点与令牌填好。只读，且令牌不出进程（对外的 publicView 会删掉）。
import { detectProtocol, publicView as protocolDetectView, isOwnProtocolEndpoint } from './protocol-detect.js';
import { createProtocolLauncher } from './protocol-launcher.js';
import { createWebuiClient } from './protocol-webui.js';
import { createProtocolOnboard } from './protocol-onboard.js';
// 多开（QQ_AGENT_PROFILE=N）：端点自动填充必须认得出"自己是不是多开实例"，
// 否则会把 #2 接到主实例的协议端上（见 autoFillProtocol 里的守卫）。
import { isSecondary, portOffset } from './profile.js';
// isAtMe 是「是否被艾特」的唯一权威实现（含 QQ 号判定，见 prompt.js 注释）。
// 这里曾经就地抄过一份只认名字的判定，结果群昵称改了就漏判 —— 统一走权威实现。
import { isAtMe, setPromptProviders } from './prompt.js';
import { ChatStore } from './store.js';
import { MemoryStore } from './memory.js';
import { cacheIncomingImages } from './image-cache.js';
import { SendQueue } from './sender.js';
import { SessionRegistry } from './sessions.js';
import { Orchestrator } from './orchestrator.js';
import { ReminderStore } from './reminders.js';
import { VideoReader } from './video-reader.js';
import { cacheHitRate, estimateCost, setApiProvider } from './llm.js';
import { initPriceFeed, stopPriceFeed } from './price-feed.js';
import { startTelemetryLoop, stopTelemetryLoop } from './telemetry.js';
import { startCacheWarm, loadPersistedPrefix, seedPrefixFromSessions, warmOnce, markCurrentShapeWarmed } from './cache-warm.js';
import { diskPressure, diskPressureText } from './disk-space.js';
import { dedupeCorruptBackups } from './data-janitor.js';
import { loadPlugins, watchPlugins, setOnebotClient, PLUGINS_DIR, SKILLS_DIR } from './plugin-loader.js';
// 启动组合（0.4.9.2）：组件装配改为查表，见 src/composition/factories.js。
// 不传 components 时全部回落到洛版原实现，行为与 0.4.9.1 一致。
import { createQqPortable } from './qq-portable.js';
import { setFetchProvider } from './safe-fetch.js';
import { createFactories, defaultFactories, listComponentKeys } from './composition/factories.js';
import { createCompositionLifecycle } from './composition/lifecycle.js';
// 工具集批量静默期：重扫期间 N 个插件会逐个注册工具，中间态一律不发给模型，
// 扫描结束一次性生效。详见 tool-registry.js「批量加载静默期」注释。
import { beginToolsetBatch, endToolsetBatch } from './tool-registry.js';
import { registerHarness } from './harness/index.js';
import { skillManager, setSkillManager } from './skills/manager.js';
// 插件界面契约：常量 / 路径规则 / URL 拼装 / CSP 全部来自这一份，
// 前端（06-settings-render.js）与插件侧（api.panel）也 import 同一份 ——
// 三处各写一遍的时候，任何一处改动漏掉另一处都表现为"按钮点了白屏"且不报错。
import { PANEL_ROUTE_PREFIX, PANEL_DATA_SEGMENT, PANEL_FILE_TYPES, panelCsp, panelIdFromUrl } from './skills/panel.js';
import { extractCandidateUrls, dispatchMediaLinks } from './media-links.js';
import { createRoutes } from './routes.js';
// 应用内自更新服务（2026-11-12，方案 A+B）：/api/update-apply 三条路由的后端。
// 纯 node 模块（不 import electron），headless 下同样可用（仅少「自动退出」一步）。
import { createSelfUpdateService } from './self-update.js';
// 桌宠 HTTP 适配器：只处理 /api/desktop-pet/*，且挂在控制台鉴权 + 同源检查之后。
import { handleDesktopPetRequest } from './desktop-pet-api.js';
import { createPetChat } from './pet-chat.js';
import * as instanceLockModule from './instance-lock.js';
import { logger, setLogger } from './logger.js';
import { startCommunitySync, isGloballyBlocked, FIXED_PRICE_FEED_URL } from './community.js';
import { noteMuted, noteUnmuted } from './ban-state-client.js';
import { buildUsageStats, buildUsageBreakdown, collectUsageRows, dayKeyOf, setUsageProvider } from './usage-stats.js';

// 全局 fetch（undici）默认连接建立超时只有 10 秒，openrouter.ai 这类海外端点
// 握手慢时会直接报 "Connect Timeout Error ... timeout: 10000ms"（注意这不是
// 请求超时——那是 llm.js 里 180 秒的 AbortSignal）。这里放宽到 30 秒。
// 动态导入 + 容错：undici 与 Electron 内置 Node 不兼容时只退回默认超时，绝不崩主进程。
try {
  const { Agent, setGlobalDispatcher } = await import('undici');
  setGlobalDispatcher(new Agent({ connect: { timeout: 30_000 } }));
} catch (error) {
  console.warn('[net] 全局连接超时设置失败（使用 undici 默认值 10s）:', error?.message ?? error);
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UI_DIR = path.resolve(__dirname, '..', 'ui');

// ── 静态资源缓存（2026-12-05）─────────────────────────────────────────────
// 控制台一次要拉 30+ 个 JS/CSS；原实现每个请求都 fs.readFileSync + 无 ETag，
// 刷新/切页会反复读盘。这里按 path 缓存 Buffer，每次请求只 stat 一次：
// mtime/size 没变就直接复用，变了才重读。ETag 用 size-mtime，浏览器带
// If-None-Match 时回 304，连 body 都不用发。
// 只缓存 UI 静态文件；插件面板里的 @data 是运行时数据，仍按原逻辑读盘。
const STATIC_CACHE_MAX = 300;
const staticFileCache = new Map();

function readStaticFileCached(file, { cache = true, maxBytes = 4 * 1024 * 1024 } = {}) {
  let st;
  try { st = fs.statSync(file); } catch { return null; }
  if (!st.isFile()) return null;
  const etag = `W/"${st.size.toString(16)}-${Math.trunc(st.mtimeMs).toString(16)}"`;
  const useCache = cache && st.size <= maxBytes;
  if (useCache) {
    const hit = staticFileCache.get(file);
    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit;
  }
  try {
    const data = fs.readFileSync(file);
    const entry = { data, etag: useCache ? etag : '', mtimeMs: st.mtimeMs, size: st.size };
    if (useCache) {
      if (staticFileCache.size >= STATIC_CACHE_MAX) staticFileCache.clear();
      staticFileCache.set(file, entry);
    }
    return entry;
  } catch {
    return null;
  }
}

function ifNoneMatch(req, etag) {
  const raw = String(req.headers['if-none-match'] || '');
  if (!raw) return false;
  return raw.split(',').some((part) => part.trim() === etag);
}

// ── 插件界面（`/plugin-panel/<id>/…`）──────────────────────────────────────
// 契约（常量、路径规则、URL 拼装、CSP）全在 src/skills/panel.js —— 这里只负责
// "把磁盘上的文件按那套规则吐出去"。以前这份扩展名表在这里另写了一份，与前端
// 各自演进，所以现在统一 import。

// ── 白名单判断：委托给 config.js 的 isChatAllowed（全库唯一实现） ──────────
// 之前 allowed() 与发送侧闸各写一套，移除白名单后"发言"侧没同步 —— 现在统一走一份。
// 保留本函数名/签名，调用方无需改动。
function allowed(kind, id, cfg) {
  return isChatAllowed(kind, id, cfg);
}

// ── 版本更新检查 ─────────────────────────────────────────────────────
// 由后端代取而不是前端直连：绕过 CORS，且失败信息能统一回给 UI。
// 更新源（2026-11-04 改；2026-11-05 仓库转公开后匿名可读）：
// 自己的 GitHub 仓库，发版时把 version.json 一起推上去即可。
// 可被 config.update.checkUrl 覆盖 —— 私有仓库的 raw 链接匿名读不到（404），
// 那种情况要么把仓库设公开，要么另建一个只放 version.json 的公开仓库再填到这里。
// 国内直连 raw.githubusercontent.com 不稳（2026-11-05 实测返回 500），
// 默认改用 jsDelivr 镜像，国内可达。私有仓库 / 想换源仍可用 config.update.checkUrl 覆盖。
// ⚠️ jsDelivr 的 @main 引用有 12 小时缓存（2026-11-05 实测：purge 接口报 finished
//    但各节点仍返回旧内容）。发版后若要立即生效，先调一次：
//      https://purge.jsdelivr.net/gh/Mashiroxun/Chat-Agent@main/version.json
//    或改用 tag 引用（@v0.4.9.3），缓存 key 随 tag 变化，天然绕过旧缓存。
const UPDATE_INFO_URL = 'https://fastly.jsdelivr.net/gh/Mashiroxun/Chat-Agent@main/version.json';

function localVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    return String(pkg.version || '0.0.0');
  } catch { return '0.0.0'; }
}

/**
 * 版本比较的历史注记（实现见下方 compareSemver）：
 * 早期只是「逐段数字比较、非数字段按 0」，段数取两侧最大值以兼容三段/四段并存；
 * 2026-11-27 起升级为完整 SemVer —— 预发布版低于正式版、预发布按点分标识比较。
 * 发版脚本 scripts/lib/release-version.mjs 与本实现保持同构。
 */
/**
 * 版本号比较（2026-11-27 BUGHUNT-U2 BUG-2）。
 * 旧实现直接 split('.') 后 parseInt，会把预发布后缀 `-beta.1` 里的 `1`
 * 当成第 5 个版本段 —— `0.4.9.6` 被判成比 `0.4.9.6-beta.1` 更旧，
 * beta 用户永远升不到 stable，stable 反被提示装 RC。
 * 现在按 SemVer 语义：先比主版本号（忽略 +build 元信息），预发布版**低于**
 * 对应正式版；两个预发布版按点分标识逐段比较（数字段按数值，字母段按字典序）。
 */
/**
 * 拍一拍是否该唤醒模型（纯函数，便于回归）。
 *
 * 2026-12-04 群友反馈「一直检测到自己的戳戳，无限回复」：旧实现对**所有**拍一拍
 * 都调用 onIncoming，包括机器人自己回拍产生的 notice（target=群友、pokeSelf=false）。
 * 一旦 self_id 缺失/错号，这条回拍就会被当成"群友在拍我"，再回复、再回拍 → 死循环。
 *
 * 口径：
 *   · 只有**拍机器人**（pokeSelf）才是召唤；群友之间互拍只存档、不唤醒；
 *   · self_id / operator 缺失、或 operator 就是自己 → 不唤醒；
 *   · 同一会话 60 秒内最多唤醒 8 次，防刷屏/防循环。
 */
export function pokeWakeDecision({
  pokeSelf = false, evSelfId = '', operatorId = '', chatKey = '',
  now = Date.now(), wakeTimes = new Map(), limit = 8,
  userWakeTimes = new Map(), userCooldownMs = 0
} = {}) {
  if (pokeSelf !== true) return { wake: false, reason: 'not-self' };
  const selfId = String(evSelfId || '');
  const op = String(operatorId || '');
  if (!selfId || !op) return { wake: false, reason: 'unknown-identity' };
  if (op === selfId) return { wake: false, reason: 'self-echo' };
  const key = String(chatKey || '');
  // 2026-12-10：同一用户重复拍 —— 仍由调用方入库（聊天记录能看到），但不再唤醒。
  // 旧实现只有“全群 60 秒 8 次”的粗粒度限制；同一个人连拍 4 次仍会唤醒 4 次，
  // 每次回一句 + 自动回拍，群里看起来像按摩店。时钟回拨（now < last）按过期处理。
  const ukey = `${key}|${op}`;
  const cooldown = Math.max(0, Number(userCooldownMs) || 0);
  const lastUserWake = Number(userWakeTimes.get(ukey) || 0);
  if (cooldown > 0 && lastUserWake > 0 && now >= lastUserWake && now - lastUserWake < cooldown) {
    return { wake: false, reason: 'user-cooldown' };
  }
  const max = Math.max(1, Number(limit) || 8);
  const times = (wakeTimes.get(key) || []).filter((t) => withinWindow(t, 60000, now));
  if (times.length >= max) {
    wakeTimes.set(key, times);
    return { wake: false, reason: 'burst' };
  }
  times.push(now);
  wakeTimes.set(key, times);
  if (cooldown > 0) {
    userWakeTimes.set(ukey, now);
    // 与 wakeTimes 同一套上限：长跑分身不为每个来过的用户永久留表。
    if (userWakeTimes.size > 4000) {
      for (const [k, t] of userWakeTimes) {
        if (!(Number(t) > 0) || now - Number(t) >= cooldown) userWakeTimes.delete(k);
      }
      while (userWakeTimes.size > 4000) {
        const oldest = userWakeTimes.keys().next().value;
        if (oldest === undefined) break;
        userWakeTimes.delete(oldest);
      }
    }
  }
  // 2026-12-06（自激/泄漏专项）：wakeTimes 原来只按 chatKey 增，从不删 ——
  // 长期运行的分身会为每个来过的群永久留一个数组，且空闲群也占额度表。
  // 超过上限时清掉 60 秒内没有唤醒记录的群；仍满再按插入序丢最旧。
  if (wakeTimes.size > 2000) {
    for (const [k, list] of wakeTimes) {
      if (!(Array.isArray(list) ? list : []).some((t) => withinWindow(t, 60000, now))) wakeTimes.delete(k);
    }
    while (wakeTimes.size > 2000) {
      const oldest = wakeTimes.keys().next().value;
      if (oldest === undefined) break;
      wakeTimes.delete(oldest);
    }
  }
  return { wake: true, reason: '' };
}

// ── 入站事件的身份 / 去重纯函数（2026-12-06 自激触发专项）────────────────
//
// 这一组函数刻意保持无副作用，便于把「机器人自己的动作又被当成输入」这类
// 回归钉在单测里。app.js 主流程只负责取 onebot.selfId、查存档和调用它们。

/** 规范化 self_id：空串、0、'0'、null 都视为「身份未知」。 */
export function normalizeSelfId(value) {
  const s = String(value ?? '').trim();
  return s && s !== '0' ? s : '';
}

/**
 * 事件自带 self_id 优先，不可用时回落到连接期 get_login_info 的 selfId。
 * 0 / '0' 必须视为「不可用」而不是一个真 QQ 号 —— 否则 message_sent 的
 * fail-closed 分支会被 '0' 这个 truthy 字符串绕过（拍一拍曾踩过同一坑）。
 */
export function resolveSelfId(eventSelfId, fallbackSelfId = '') {
  return normalizeSelfId(eventSelfId) || normalizeSelfId(fallbackSelfId);
}

/** 取第一个非空 id（协议端常把 user_id 发成空串，不能用 ?? 然后拿空串继续）。 */
function firstNonEmptyId(...values) {
  for (const raw of values) {
    const s = String(raw ?? '').trim();
    if (s) return s;
  }
  return '';
}

/** 一条 message 事件里所有可能代表「发送者」的字段（去重后）。 */
export function selfEventSenderIds(event) {
  if (!event || typeof event !== 'object') return [];
  const out = [];
  for (const raw of [event.user_id, event.sender?.user_id, event.sender_id]) {
    const id = String(raw ?? '').trim();
    if (id && !out.includes(id)) out.push(id);
  }
  return out;
}

/**
 * 入库用的唯一发送者 id。字段优先级与 store 的 senderId 一致，但必须
 * **跳过空串**：协议端会把 sender.user_id 发成 '' 而把真发送者放在 event.user_id
 * （或反过来）。旧写法 `sender?.user_id ?? event.user_id` 遇到空串不会回落，
 * 自消息过滤拿到空 senderId 就漏判 → 入库 → 唤醒 → 再发送。
 */
export function eventSenderId(event) {
  if (!event || typeof event !== 'object') return '';
  return firstNonEmptyId(event.sender?.user_id, event.user_id, event.sender_id);
}

/** 这条消息的发送者是不是机器人自己（入库侧最后一道 self 闸）。 */
export function isSelfInboundMessage(event, selfId = '') {
  const self = normalizeSelfId(selfId);
  if (!self) return false;
  return eventSenderId(event) === self;
}

/**
 * 入站消息对应的会话键（必须与 app.js 入库 / store / sender 的口径一致）。
 *
 * ⚠️ 群临时会话（message_type=private, group_id 也存在）必须按 private:<user_id>
 * 归档；旧去重键优先用 group_id，会把临时会话和同群普通消息混成一个命名空间，
 * 同 mid 时误判重复。message_sent 的私聊目标是 target_id（user_id 是自己）。
 */
export function inboundChatKey(event) {
  if (!event || typeof event !== 'object') return '';
  const type = String(event.message_type || '');
  const gid = event.group_id;
  if (type !== 'private' && gid != null && String(gid) !== '') return `group:${gid}`;
  if (type === 'group' && gid != null && String(gid) !== '') return `group:${gid}`;
  const uid = event.post_type === 'message_sent'
    ? firstNonEmptyId(event.target_id, event.user_id, event.sender?.user_id)
    : firstNonEmptyId(event.user_id, event.sender?.user_id);
  return uid ? `private:${uid}` : '';
}

/** 消息事件里可比较的纯文本（数组段取 text；CQ 字符串原样；空则回落 raw_message）。 */
export function eventPlainText(event) {
  if (!event || typeof event !== 'object') return '';
  if (Array.isArray(event.message)) {
    return event.message
      .filter((s) => String(s?.type ?? '') === 'text')
      .map((s) => String(s?.data?.text ?? ''))
      .join('');
  }
  const raw = event.message ?? event.raw_message;
  return typeof raw === 'string' ? raw : '';
}

/**
 * 这条消息事件是否应作为「机器人自己的回显」丢弃。
 *
 * 触发条件（任一）：
 *   · message_sent：OneBot v11 语义就是本账号发出的消息，一律不当作入站输入
 *     （发送时 SendQueue 已 appendSelf 留档）。身份缺失时旧实现只丢弃，
 *     这里同样 fail-closed，避免协议端把回显塞进 message 路径时自触发。
 *   · 发送者字段里出现 self_id（兼容 user_id / sender.user_id 两种口径）。
 *   · 私聊目标就是机器人自己（private:<selfId>）：这个会话只可能是自己发给自己的回显。
 *   · 存档里同会话同 mid 已有一条 self 记录（发送成功但 self_id 暂时缺失时兜底）。
 *
 * @returns {string} 丢弃原因；空串 = 正常入站
 */
export function selfEchoDropReason({ event = null, selfId = '', storedSelfMid = false, recentOutbound = false } = {}) {
  if (!event || typeof event !== 'object') return '';
  const postType = String(event.post_type || '');
  if (postType !== 'message' && postType !== 'message_sent') return '';
  const self = normalizeSelfId(selfId);
  if (postType === 'message_sent') return self ? 'message_sent-self' : 'message_sent-without-self';
  if (self) {
    if (inboundChatKey(event) === `private:${self}`) return 'self-private-chat';
    if (selfEventSenderIds(event).includes(self)) return 'sender-is-self';
  }
  if (storedSelfMid === true) return 'stored-self-mid';
  // 只在调用方确认 selfId 不可用时才会传 true（见 handleOneBotEvent）：
  // `/api/chats/:key/test-send` 这类直连 OneBot 的发送没有 mid 留档，
  // 靠 onebot.recentOutboundMatch 的「会话 + 同文本 + 30 秒」兜底。
  if (recentOutbound === true) return 'recent-outbound';
  return '';
}

/**
 * 这次撤回是不是机器人自己发起的（撤回自己的消息）。
 * 自己撤自己的消息是「撤回」工具/纠错动作；反撤回插件若在 onRecall 里把原文
 * 再发回群，等于机器人刚撤回又自己贴回去。注意 `user_id` 在 OneBot v11 的
 * group_recall 里是**操作者**，不是原消息发送者；管理员撤回bot的消息时不会命中。
 */
export function isSelfRecallEvent(event, selfId = '') {
  const self = normalizeSelfId(selfId);
  if (!self || !event || typeof event !== 'object') return false;
  const operator = firstNonEmptyId(event.operator_id, event.user_id);
  return operator === self;
}

/** 撤回通知的去重键：同一个会话的同一条消息只可能被撤回一次。 */
export function recallNoticeKey(event, chatKey = '') {
  if (!event || typeof event !== 'object') return '';
  const ck = String(chatKey || '') || (event.notice_type === 'group_recall'
    ? (event.group_id != null ? `group:${event.group_id}` : '')
    : (event.user_id != null ? `private:${event.user_id}` : ''));
  const mid = String(event.message_id ?? '').trim();
  return ck && mid ? `${ck}|${mid}` : '';
}

/** 禁言通知的去重键：群 + 被禁言者（只处理自己）+ 动作 + 事件时间。 */
export function banNoticeKey(event) {
  if (!event || typeof event !== 'object' || event.group_id == null) return '';
  const at = event.time != null ? String(event.time) : '';
  return `group:${event.group_id}|${String(event.user_id ?? '')}|${String(event.sub_type ?? '')}|${at}`;
}

/**
 * 有界「最近见过」表。返回 true = 窗口内已见过（本次应跳过）。
 *
 * 每个条目记自己的窗口（事件带 time 的通知可以用 5 分钟覆盖断线重连，
 * 不带 time 的只能短窗口，避免把正常的连续动作误判成重放）。超过上限时
 * 先删过期项，仍满才按插入序丢最旧——与 seenMessageIds 的取舍一致，
 * 只是这里的条数上限更高（通知量远小于消息量）。
 */
export function markNoticeSeen(map, key, windowMs = 5 * 60 * 1000, max = 2048, now = Date.now()) {
  if (!key) return false;
  const entry = map.get(key);
  const at = typeof entry === 'number' ? entry : Number(entry?.at);
  const ownWindow = typeof entry === 'object' && entry
    ? (Number(entry.windowMs) || windowMs)
    : windowMs;
  if (Number.isFinite(at) && withinWindow(at, ownWindow, now)) return true;
  map.set(key, { at: now, windowMs: Math.max(1, Number(windowMs) || 1) });
  if (map.size >= max) {
    for (const [k, v] of map) {
      const t = typeof v === 'number' ? v : Number(v?.at);
      const w = typeof v === 'number' ? windowMs : (Number(v?.windowMs) || windowMs);
      if (!Number.isFinite(t) || !withinWindow(t, w, now)) map.delete(k);
    }
    while (map.size >= max) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  }
  return false;
}

export function compareSemver(a, b) {
  const parse = (v) => {
    const s = String(v ?? '').trim().replace(/^v/i, '');
    const [coreWithPre, build] = s.split('+');
    const [core, pre] = coreWithPre.split('-');
    const nums = String(core || '').split('.').map((x) => parseInt(x, 10) || 0);
    const preParts = pre == null || pre === ''
      ? null
      : String(pre).split('.').map((x) => (/^\d+$/.test(x) ? { n: Number(x), s: x } : { n: null, s: x }));
    return { nums, preParts, build };
  };
  const pa = parse(a), pb = parse(b);
  const len = Math.max(pa.nums.length, pb.nums.length);
  for (let i = 0; i < len; i++) {
    const x = pa.nums[i] || 0, y = pb.nums[i] || 0;
    if (x > y) return 1;
    if (x < y) return -1;
  }
  // 主版本号相同：无预发布 > 有预发布；都有则逐段比
  if (!pa.preParts && !pb.preParts) return 0;
  if (!pa.preParts) return 1;
  if (!pb.preParts) return -1;
  const plen = Math.max(pa.preParts.length, pb.preParts.length);
  for (let i = 0; i < plen; i++) {
    const x = pa.preParts[i], y = pb.preParts[i];
    // SemVer：预发布段更短的那个**更低**（1.0.0-beta < 1.0.0-beta.2）。
    // 2026-11-28 修（P2）：旧实现反了，导致 beta 被判断成比 beta.2 新，
    // 自更新会把更旧的预发布版当“有更新”装上去（降级）。
    if (!x) return -1;
    if (!y) return 1;
    if (x.n !== null && y.n !== null) {
      if (x.n > y.n) return 1;
      if (x.n < y.n) return -1;
    } else {
      const c = String(x.s).localeCompare(String(y.s));
      if (c > 0) return 1;
      if (c < 0) return -1;
    }
  }
  return 0;
}

/* createApp 产生的所有 appLog 函数（模块级 WeakSet）。
   用于识别"调用方传入的 log 是不是上一次 createApp 留下的 appLog"，
   防止监听器链式递归（见 createApp 内的递归护栏注释）。 */
const appLogFns = new WeakSet();

/**
 * 合并转发展开后与**外层正文**合并。
 *
 * ⚠️ 2026-11-23 修（P2）：旧实现是 `text = ex.text` —— 一条"看这个 + 合并转发"
 *   或"@机器人 + 合并转发"的消息，外层那句"看这个/@机器人"会被展开内容整体覆盖，
 *   模型只看到转发里别人的聊天记录，不知道用户想让它干什么。
 * 只有"整条消息就是一条转发"（正文恰好是占位符）时才直接替换。
 */
export function mergeForwardText(outer, expanded) {
  const text = String(outer ?? '').trim();
  if (!text) return expanded;
  if (/^\[合并转发聊天记录\]$/.test(text)) return expanded;
  // 2026-11-25 静态全量扫描修复：替换值 expanded 来自用户转发的聊天内容，
  // 若含 $& / $' / $` / $$ 会被 String.replace 当成替换模式展开，污染送入 LLM
  // 的正文（实测"借款 $& 已还"变成"借款 [合并转发聊天记录] 已还"）。
  // 同类 bug 已在 skills/schedule/index.js 修过，这里漏修。改函数式替换。
  if (text.includes('[合并转发聊天记录]')) return text.replace('[合并转发聊天记录]', () => expanded);
  return `${text}\n${expanded}`;
}

/**
 * 被引用的消息是否明显不属于当前会话。
 * 2026-11-28 修（P2）：message_id 跨群会撞号，resolveReply 之前直接 getMsg 就
 * 把正文/发言人拼进当前会话的引用块 —— 群 A 里可能引用到群 B 的内容。
 * 只在协议端给出了归属字段、且明确对不上时才拒绝（字段缺失时保持旧行为，
 * 避免把某些协议端的正常引用误杀）。
 *
 * 2026-12-04：私聊里机器人自己发的消息也算本会话（selfId）；旧实现只认对方 QQ，
 * 引用机器人自己的话会被当成别的会话丢掉。
 */
export function quoteOwnershipMismatch(msg, kind, id, selfId = '') {
  if (!msg || typeof msg !== 'object') return false;
  const gid = msg.group_id ?? msg.groupId;
  // 0 视为“没有群”：部分协议端给私聊消息也带 group_id: 0。
  const gidNum = Number(gid);
  const hasGroup = gid !== undefined && gid !== null && gid !== ''
    && (Number.isFinite(gidNum) ? gidNum > 0 : true);
  if (kind === 'group') {
    if (!hasGroup) return false;
    return String(gid) !== String(id);
  }
  if (kind === 'private') {
    if (hasGroup) return true;
    const uid = msg.user_id ?? msg.sender?.user_id ?? msg.sender?.uin;
    if (uid === undefined || uid === null || uid === '') return false;
    const self = String(selfId || '').trim();
    const u = String(uid);
    return u !== String(id) && (!self || u !== self);
  }
  return false;
}

export function createApp({ log = console.log, desktopPetHost = null, components = {}, composition = null, lifecycle: injectedLifecycle = null } = {}) {
  // 启动组合生命周期（0.4.9.3）：覆盖层组件可以登记清理函数，stop() 时逆序执行。
  // 允许外部注入（测试用 / 多实例共管）；不传则每个 createApp 独享一份。
  const lifecycle = injectedLifecycle ?? createCompositionLifecycle();
  // 启动组合注入（0.4.9.3）：这两项必须在读配置之前生效，所以放在最前面。
  // 不传时是 no-op，行为与之前完全一致。
  if (typeof components['runtime.config'] === 'function') {
    setConfigProvider(components['runtime.config']);
  }
  if (components['runtime.plugins']) {
    setSkillManager(components['runtime.plugins']);
  }
  if (typeof components['runtime.fetch'] === 'function') {
    setFetchProvider(components['runtime.fetch']);
  }
  // 日志出口（0.4.9.3）：可换成外部日志系统；接口不对时忽略并警告。
  if (components['runtime.logger']) {
    setLogger(components['runtime.logger']);
  }
  // 目标渠道（0.4.9.3）：llm.target —— 本次请求用哪个 baseUrl/key/协议。
  if (typeof components['llm.target'] === 'function') {
    setApiProvider(components['llm.target']);
  }
  // 提示词片段（0.4.9.3）：用户消息里【过去状态】段的构造逻辑。
  // 两个都必须是同步函数 —— 返回 Promise 会让提示词里出现 "[object Promise]"。
  if (components['core.prompt.pastState'] || components['core.prompt.anchor']) {
    setPromptProviders({
      pastState: components['core.prompt.pastState'],
      anchor: components['core.prompt.anchor'],
    });
  }
  const cfg = getConfig();

  // 桌面伙伴：能力按"已激活的插件"取用 —— 插件没装/被禁用时返回 null，
  // 整个桌宠链路（API、事件转发、窗口）降级为无操作，不影响群聊。
  function getDesktopPetService() {
    try {
      return skillManager.getCapabilityProviders('desktop.pet.service', {})[0]?.fn?.() || null;
    } catch { return null; }
  }

  // 桌宠「今日用量」卡片：**与主界面顶栏完全同一数据口**（2026-10-24 修）。
  // 曾经走 buildUsageStats({ range: 'today' })，实测两个数字并排一比对不上
  // （用户截图：顶栏 375 次运行 vs 桌宠卡 350 次运行），根因有两个：
  //   ① 口径不同 —— 统计模块的 totals.runs 是「LLM 调用次数」（一轮一次，
  //      一个会话 N 轮算 N）；而顶栏 /api/status 的 usage.runs 是「会话运行
  //      次数」（一个非零消耗会话 +1）。卡片文案抄了顶栏的「今日：N 次运行」，
  //      数字却是另一套口径。
  //   ② 3 小时结果缓存 —— buildUsageStats 的结果缓存（USAGE_STATS_CACHE_TTL_MS）
  //      对 'today' 同样生效，卡片每 5 秒的“刷新”没传 force，永远在读同一份
  //      最多 3 小时前的快照 —— 数字停在几小时前不动，比口径差异更迷惑。
  // 改为直接读 sessions.todayUsage()（usage-today.json + 运行中会话，实时、O(1)）
  // + estimateCost + cacheHitRate，与 /api/status 顶栏逐字段同源 —— 卡片与顶栏
  // 从此一字不差。旧版多行卡片时代的 chats/models 字段已随其卡片一并移除
  // （现行一行式卡片从不读，pushUsage 的判型兜底也已同步删除）。
  async function getUsageToday() {
    try {
      const usage = sessions.todayUsage(dayKeyOf(Date.now()));
      const cost = estimateCost(usage, { model: getConfig().api?.model });
      return {
        ok: true,
        range: 'today',
        totals: {
          runs: Number(usage.runs) || 0,
          promptTokens: Number(usage.promptTokens) || 0,
          completionTokens: Number(usage.completionTokens) || 0,
          totalTokens: Number(usage.totalTokens) || 0,
          cachedTokens: Number(usage.cachedTokens) || 0,
          cacheHitRate: cacheHitRate(usage),
          cost: Number(cost?.cost) || 0,
        },
        searchCount: Number(usage.webSearchCount) || 0,
      };
    } catch (error) { return { ok: false, error: String(error?.message || error) }; }
  }

  // 桌宠「开发工单」对话框：包装 dev-orders 的只读/发送能力。
  // ⚠️ 只在插件激活时拿得到提供者；未启用时返回 available:false，由界面提示去插件页开启。
  function devApi() {
    const call = (cap, args) => {
      let fn = null;
      try { fn = skillManager.getCapabilityProviders(cap, {})[0]?.fn || null; } catch { fn = null; }
      if (!fn) return { ok: false, available: false, error: '「开发工单」插件未启用（顶部「插件」页 → dev-orders）' };
      try {
        const out = fn(args);
        // BUGHUNT-V3 BUG-5：{...Promise} 得不到任何自有属性，会静默返回
        // {available:true} 丢掉全部业务字段。dev.* 能力是同步契约，拒绝 thenable。
        if (out && typeof out.then === 'function') {
          return { ok: false, available: true, error: '开发工单能力必须同步返回，不能用 async' };
        }
        return { available: true, ...out };
      }
      catch (error) { return { ok: false, available: true, error: String(error?.message || error) }; }
    };
    return {
      snapshot: (selected = '') => call('dev.snapshot', { selected }),
      detail: (id, from = 0) => call('dev.order-detail', { id, from }),
      send: (id, text) => call('dev.send', { id, text }),
      newSession: (text = '') => call('dev.new-session', { text }),
      closeSession: (id) => call('dev.close', { id })
    };
  }
  // 桌宠「直接对话」：把用户在桌面小窗里打的一句话，以「主人」身份送进真实的
  // QQ 会话流水线（orchestrator.injectOwnerMessage），回复被 capture 接住、不真的发去 QQ。
  // 懒创建 —— 只在用户真的打开对话窗时才建，控制台/群聊链路上零额外开销。
  let petChat = null;
  function chatApi() {
    try {
      if (!petChat) petChat = createPetChat({
        log: (text) => log(`[pet-chat] ${text}`),
        deps: { orchestrator, store }
      });
      return petChat;
    } catch (error) {
      log(`[pet-chat] 初始化失败：${String(error?.message || error)}`);
      return null;
    }
  }
  // Electron 主进程独占此随机凭据，并通过 webRequest 只注入当前控制台窗口的 API 请求。
  // 不写入 HTML / preload / 配置文件，避免把 server.token 暴露给页面或其他本机进程。
  const rendererAuthToken = randomBytes(32).toString('hex');

  // 详尽日志：把 createApp 的 log 接到分级日志系统（落盘 + 内存缓冲 + SSE）。
  // 关键：logger 的 mirrorConsole 已经会走 console，所以这里**只写 logger、不再调原 log**，
  // 否则 appLog → logger.info → console(log) → 若 log 又被指回 appLog 就会无限递归（selftest 就是这么挂的）。
  // logger.mirrorConsole = true 时 console 输出不丢；调用方传入的自定义 log（如测试的静默 log）
  // 通过 logger 的 onLog 监听器另行转发，不经过 console。
  const appLog = (...args) => {
    logger.info('app', ...args);
  };
  // 把调用方传入的 log（如 Electron 的 console.log 或测试的静默 log）挂到 logger 的监听器上，
  // 与 mirrorConsole 解耦：mirrorConsole 管 console，监听器管调用方的 log。
  //
  // ⚠️ 递归护栏（15GB 日志事故根因）：
  //   若调用方传入的 log 本身就是上一次 createApp 留下的 appLog
  //   （同进程内二次 createApp：Electron 重启核心 / 测试串行多轮），
  //   监听器链会形成 appLog→logger→监听器→appLog 的无限递归，
  //   每轮递归给文本再包一层 [app] 前缀 —— 一条日志膨胀成几千条、
  //   每条带几千个 [app] 前缀，几个小时内日志文件就能写到 15GB。
  //   这里用 WeakSet 识别"这个 log 是不是 appLog"，是则跳过挂载。
  // r92：持有退订函数。原实现把 logger.onLog 的返回值直接丢掉 —— 同进程二次
  // createApp（Electron 重启核心 / 测试串行多轮）时旧监听器仍在：每条日志
  // 广播 N 份、持有上一个 app 的 log 闭包（可能指向已销毁的窗口）。
  let unsubscribeAppLog = null;
  if (!appLogFns.has(log)) {
    unsubscribeAppLog = logger.onLog((entry) => {
      try { log(`[${entry.module}] ${entry.text}`); } catch { /* ignore */ }
    });
  }
  appLogFns.add(appLog);
  // 关掉 logger 的 console 镜像，避免与上面的监听器重复打印（调用方 log 通常就是 console.log）。
  logger.mirrorConsole = false;
  // 后续内部调用统一指向 appLog（关键事件落盘 + 走调用方 log）
  log = appLog;
  // 启动时清理过期日志文件；此后每小时自动清一次 —— 只启动清一次对连跑数周的
  // 实例无效（256MB 截断保护和 KEEP_DAYS 都会失效）。
  logger.prune();
  logger.startAutoPrune();

  // ── 进程单实例锁（防止桌面端 + headless 双开导致重复回复群消息）──
  // 与 Electron 的 requestSingleInstanceLock 互补：那只管 Electron 进程之间，
  // 这里管"同一数据目录下任何形态的 QQ Agent 核心"（含 node src/server.js）。
  const { acquireInstanceLock, releaseInstanceLock } = instanceLockModule;
  const lockResult = acquireInstanceLock();
  if (!lockResult.ok) {
    // 不抛异常上抛让进程退出 —— 创建期的失败应当让整个启动失败。
    throw new Error(`[单实例] ${lockResult.reason}。如需多开测试，请用不同的 QQ_AGENT_DATA_DIR。`);
  }
  /* 抢到锁后立刻注册退出清理：正常 exit / SIGINT / SIGTERM 都会释放锁文件。
     曾经只在 stop() 里释放 —— 进程被直接杀掉（任务管理器结束、控制台叉掉）
     时锁文件残留，下次启动要靠"PID 已死"探测才能清掉，多一层失败面。 */
  instanceLockModule.registerLockCleanup();
  const sseClients = new Set();

  /**
   * 端口探测（**永不 reject**，失败一律 resolve(false)）。
   *
   * 为什么强调这一点（2026-10-17 加固）：这是 OneBot WS 端口就绪轮询的公共前置探测。
   * 端口值来自 `config.protocol.wsUrl`（用户/协议端自己可能写坏）。实测
   * `net.Socket.connect(99999 / -1 / NaN)` 会**同步抛** RangeError → Promise executor
   * 抛 = 这个 Promise **reject** → 顺着 await 往外冒，轮询回调的 try/catch 会表现为
   * 每 2 秒一行异常日志（快速恢复等于没了）。
   * "端口写坏了"只应该等于"没开"，绝不该等于"功能全废"。
   */
  let pluginWatcher = null;        // 开发模式热重载 watcher（stop() 时要 close，否则句柄泄漏）
  // 2026-11-24 修（P3）：boot 期 reloadSkills 可超过 start() 的 5s 宽限在后台
  //   继续，若 stop() 恰好此时发生，reloadSkills 走到建 watcher 那步会新建
  //   一个没人 close 的 fs.watch（退出后仍触发重载）。用代次号拦住。
  let skillsGen = 0;
  let obPortPollTimer = null;      // OneBot WS 端口就绪轮询（stop() 时要 clear，start() 里赋值）
  let obStopping = false;          // 2026-11-19（第十二轮 P3）：stop() 期间阻止在途轮询复活 WS 连接
  let unsubscribeAuthError = null; // 2026-11-19（第十二轮 P3）：onAuthError 订阅，stop() 时退订
  let diskPatrolTimer = null;      // 数据盘空间巡检（stop() 时要 clear，start() 里赋值）
  let dataJanitorTimer = null;     // 重复损坏备份清理（stop() 时要 clear）
  // 事件出口（0.4.9.3）：core.events 可以接管，但**第三个参数是原实现 next**。
  //   · 想旁路观察（记日志/镜像/统计）：调 next(type, payload) 再返回
  //   · 想完全接管（过滤/改写）：不调 next
  // 这样「忘了转发导致桌宠和界面收不到事件」是一个显式选择，而不是静默事故。
  const emitBase = (type, payload) => {
    // 桌宠只关心"连接状态 / 会话状态"这几类事件（用于状态气泡与成就统计）。
    // 这是直接调用，不是插件 hook —— 桌宠抛错绝不能影响群聊主链路。
    if (type === 'onebot-status' || type === 'status' || String(type).startsWith('session-')) {
      try { getDesktopPetService()?.onCoreEvent?.(type, payload); } catch { /* 桌宠异常不影响群聊 */ }
    }
    // 说明：这里曾经先走一个进程内事件总线（createEventBus），但全项目**没有任何订阅者**，
    // 属于纯空转；更糟的是它给人"存在进程内订阅者"的错觉。真正的消费者只有 SSE。
    let line = null;
    // 生产者（orchestrator）历史上一直传字符串 session.id；旧实现只认
    // payload.sessionId，于是每个 session-update 都退化成 `data: "sess_x"`，
    // 前端读 data.sessionId 得到 undefined 直接丢弃 —— 运行中详情全部不刷新。
    const sid = typeof payload === 'string' ? payload : payload?.sessionId;
    if (type === 'session-update' && sid) {
      try {
        // peek：只序列化、不修改，不需要 get() 那份全量 structuredClone
        // （运行中的会话每次更新都广播，克隆大会话会拖慢事件投递）
        const s = sessions?.peek(sid);
        if (s) {
          line = `event: ${type}\ndata: ${JSON.stringify({
            sessionId: s.id,
            chatKey: s.chatKey,
            startedAt: s.startedAt,
            status: s.status,
            waitUntil: s.waitUntil ?? null,
            activity: s.activity ?? '',
            webSearchCount: s.webSearchCount ?? 0,
            rounds: s.rounds ?? 0,
            usage: s.usage ?? null,
            trigger: s.triggerSummary ?? '',
            triggerSummary: s.triggerSummary ?? '',
            messages: s.messages ?? [],
            // sent/finishReason/error/endedAt 必须随 SSE 推下去：
            // 曾经载荷里没有它们，"已发送到 QQ"徽标只能等 HTTP 轮询带回来；
            // 而会话一结束轮询就不再拉详情（只刷 running/waiting），
            // 用户只能手动刷新才看得到最终发言 —— 这就是"详情更新不及时"。
            sent: s.sent ?? [],
            finishReason: s.finishReason ?? null,
            error: s.error ?? null,
            endedAt: s.endedAt ?? null
          })}\n\n`;
        }
      } catch { /* 失败就退回原 payload */ }
    }
    if (!line) line = `event: ${type}\ndata: ${JSON.stringify(payload ?? {})}\n\n`;
    for (const res of sseClients) {
      // 同步异常 + 已经不可写的连接都要清理，否则集合只增不减、每次都白写
      if (res.writableEnded || res.destroyed) { sseClients.delete(res); continue; }
      try {
        // 2026-11-26 终审（P3）：慢消费者防护。`res.write()` 返回 false 表示缓冲已满，
        //   旧实现完全忽略返回值 —— 32 条连接的上限只限**连接数**，不限单连接积压。
        //   一个卡住不读的客户端（渲染进程停在断点、标签页被挂起、调试器暂停）会让
        //   Node 在用户态无界缓存事件，进程内存随事件量线性增长，且不会自愈。
        //   这里对积压超过 8MB 的连接直接断开：前端 SSE 重连后会重新拉一次全量状态，
        //   丢中间事件不会造成状态错乱（断线重连本来就是这个协议的设计前提）。
        if (res.writableLength > 8 * 1024 * 1024) {
          sseClients.delete(res);
          try { res.destroy(); } catch { /* ignore */ }
          continue;
        }
        res.write(line);
      } catch {
        sseClients.delete(res);
      }
    }
  };

  // 层接管时把原实现作为 next 传进去，避免"忘了转发 = 事件断流"。
  const emit = typeof components['core.events'] === 'function'
    ? (type, payload) => components['core.events'](type, payload, emitBase)
    : emitBase;

  // ── 便携 QQ 进程管理（0.4.9.3：已外提到 src/qq-portable.js）──────────
  // 状态（qqPortableLogs / qqPortableProc / 各种缓存）都在模块闭包里，
  // 这里只是拿到门面方法。emit 必须已经定义，所以放在它之后。
  const {
    isPortOpen, qqPortableStatus, qqPortableLogs,
    launchPortableQQ, stopPortableQQ, showPortableQQ, setupPortableQQFromLocal,
  } = createQqPortable({ log, emit });


  // ── 组件（0.4.9.2：改为启动组合查表）────────────────────────────────
  // 原来这里是 8 个 `new Xxx()`。现在统一走 factories 表：
  //   · 不传 components 时，表里每一项都指向洛版原实现 —— 行为与 0.4.9.1 完全一致
  //   · 传了 components 时，同键名的工厂会覆盖默认实现，不必改本文件
  // 键名对齐 0.5 的组件表（data.* / core.* / transport），两边覆盖层可互相搬。
  const visionScan = { running: false };   // 模型图片输入能力扫描的运行状态
  const factories = createFactories(components);
  const componentKeys = listComponentKeys(factories);

  const store = factories['data.messages']({ cfg, log, lifecycle });
  const memory = factories['data.memory']({ cfg, log, lifecycle });
  const sessions = factories['data.sessions']({ cfg, log, lifecycle });
  // OneBot WS 端口（从 protocol.wsUrl 推导，供端口就绪轮询使用）。
  function protocolWsPort() {
    try {
      const u = new URL(String(getConfig().protocol?.wsUrl || 'ws://127.0.0.1:3001'));
      if (u.port) return Number(u.port);
    } catch { /* ignore */ }
    return 3001;
  }
  // 同一会话的入站事件串行化（2026-11-18 修，P2）：
  //   segmentsToText 会 await OneBot 拉引用 / 语音 / 合并转发（最长 4~15 秒），
  //   期间后到的普通文本可能先 appendIncoming → 历史顺序颠倒（recent() 与
  //   slice(-300) 都按插入序，不按 ts 排序）。
  const ingestQueues = new Map();

  // 2026-11-27 BUGHUNT-T2 BUG-1：入站事件按 message_id 去重。
  // OneBot 协议端断线重连后补发未确认事件（at-least-once 投递），同一 mid 会
  // 被送两次 —— 此前会重复入库、重复触发 onMessage 插件钩子、撤回只命中第一条。
  // 有容量上限 + 时间窗，避免长驻进程无界增长（资源方向刚审过这一项）。
  const SEEN_MID_WINDOW_MS = 5 * 60 * 1000;   // 5 分钟覆盖重连补发窗口
  const SEEN_MID_MAX = 4096;
  const seenMessageIds = new Map();            // mid -> 首次见到时刻
  function inboundKeyOf(event) {
    if (!event || event.post_type !== 'message' || event.message_id == null) return '';
    // 2026-11-28 修（P1）：message_id 只在一个会话内唯一，跨群/跨私聊会撞号。
    //   旧实现只用 mid 做键，群 A 的 #1234 会让群 B 同号消息在 5 分钟内被当成重复丢弃。
    //   与 store/image-cache 的键口径一致：chatKey + mid。
    // 2026-12-06：chatKey 统一走 inboundChatKey —— 群临时会话（message_type=private
    //   且带 group_id）必须按 private:<user> 归档，不能与同群普通消息撞命名空间。
    const chat = inboundChatKey(event);
    return chat ? `${chat}:${event.message_id}` : '';
  }
  function isDuplicateInbound(event) {
    const key = inboundKeyOf(event);
    if (!key) return false;
    const now = Date.now();
    const at = seenMessageIds.get(key);
    // 淘汰过期项（只在需要时扫描，避免每次都遍历）
    // 2026-12-05 修（NEW-P3-004）：窗口判定必须走 elapsed.js。裸减法在时钟回拨后
    //   （at 落到未来）差值为负：① 命中恒判重复；② 清理永不发生 → Map 涨到上限
    //   后按插入序强淘汰，被淘汰的 mid 在窗口内重放会被当新消息重复入库。
    if (seenMessageIds.size >= SEEN_MID_MAX) {
      for (const [k, t] of seenMessageIds) {
        if (expiredSince(t, SEEN_MID_WINDOW_MS, now)) seenMessageIds.delete(k);
      }
      // 仍满（极端流量）→ 丢最老的一条，保证有界
      while (seenMessageIds.size >= SEEN_MID_MAX) {
        const oldest = seenMessageIds.keys().next().value;
        if (oldest === undefined) break;
        seenMessageIds.delete(oldest);
      }
    }
    if (at !== undefined && withinWindow(at, SEEN_MID_WINDOW_MS, now)) return true;
    seenMessageIds.set(key, now);
    return false;
  }
  // 入库失败时撤销"已见过"标记：否则协议端重发这条消息会被 5 分钟窗口直接吞掉。
  function forgetInbound(event) {
    const key = inboundKeyOf(event);
    if (key) seenMessageIds.delete(key);
  }

  function ingestQueueKey(event) {
    if (!event || typeof event !== 'object') return 'misc';
    // 与 inboundChatKey 同口径：群临时会话（message_type=private 且带 group_id）
    // 按 private:<user> 入队，别和同群普通消息共用一个串行队列。
    if (event.message_type === 'private') {
      const uid = firstNonEmptyId(event.user_id, event.sender?.user_id);
      if (uid) return `private:${uid}`;
    }
    if (event.group_id != null) return `group:${event.group_id}`;
    const uid = firstNonEmptyId(event.user_id, event.sender?.user_id, event.target_id);
    if (uid) return `private:${uid}`;
    return 'misc';
  }
  const onebot = factories['transport']({
    cfg,
    log,
    lifecycle,
    onEvent: (event) => {
      const qk = ingestQueueKey(event);
      const prev = ingestQueues.get(qk) || Promise.resolve();
      const next = prev
        .then(() => handleOneBotEvent(event))
        .catch((error) => log('[ingest] 处理事件出错:', error?.message ?? error));
      ingestQueues.set(qk, next);
      next.finally(() => { if (ingestQueues.get(qk) === next) ingestQueues.delete(qk); });
      return next;
    },
  });
  setOnebotClient(onebot);
  const sender = factories['core.send']({ cfg, log, onebot, store, components, lifecycle });
  const reminders = factories['data.reminders']({ cfg, log, lifecycle });
  // 用量统计（0.4.9.3）：默认工厂返回 null（不接管）；层覆盖后返回服务对象才设置。
  // 这里必须判空 —— 把默认实现注册成 provider 会让它自己调自己（无限递归）。
  const usageService = factories['data.usage']({ cfg, log, lifecycle });
  if (usageService) setUsageProvider(usageService);
  const videoReader = factories['core.media']({ cfg, log, onebot, lifecycle });
  const orchestrator = factories['core.orchestrator']({
    cfg, log, store, memory, sender, sessions, onebot, emit, reminders, videoReader, components, lifecycle,
  });

  // ── 协议端进程托管（2026-10-27，R125）────────────────────────────────────
  // 用户自己装的 SnowLuma 双击启动会常驻一个 cmd 窗口；这里改成由本软件
  // `windowsHide` 拉起，把它的 stdout/stderr 经 SSE 送进连接页（见 src/protocol-launcher.js）。
  // 边界：不随包分发、不改它的文件、不代签 EULA；用户不点「启动」就什么都不发生。
  const protocolLauncher = createProtocolLauncher({
    getConfig,
    updateConfig,
    emit,
    log,
    // 「自动查找」用现成的探测：它先看正在跑的进程，再扫盘，找到的目录最可信
    detectDir: async () => {
      const hit = await detectProtocol({ isPortOpen });
      return hit?.found ? hit.dir : '';
    }
  });

  // ── 协议端「一键接入」（2026-10-27，R126）────────────────────────────────
  // 注入 = 把 SnowLuma 的组件挂进 QQ 进程。原本要用户自己去 5099 控制台登录、
  // 翻进程表、挑号、点注入；这里把它收成一次点击。
  // 合规边界见 src/protocol-webui.js 顶部：只调它自己的 WebUI API，不写它的文件，
  // 不代签协议、不代改密码 —— 需要用户本人表态的步骤一律停下来引导。
  const protocolWebui = createWebuiClient();
  const protocolOnboard = createProtocolOnboard({
    getConfig,
    updateConfig,
    launcher: protocolLauncher,
    client: protocolWebui,
    isPortOpen,
    emit,
    log
  });

  /**
   * 把协议端（SnowLuma）配置文件里的端点/令牌填进 config，并立即重连。
   *
   * 什么时候用（2026-10-24）：
   *   · 首次启动、两个令牌都为空 → 启动后自动跑一次（见 start() 里的首次探测）；
   *   · 连接页「自动读取协议端配置」/「装好并登录了，重新检测」→ 手动触发。
   *
   * 三条硬约束：
   *   ① **只补空字段**（force 除外）：用户手填过令牌就以用户为准，绝不被探测结果覆盖；
   *   ② 地址只在"当前端口没开、探测到的端口在开"时才改 —— 避免把特意指向
   *      另一个实例（NapCat / 双开 / 改过端口）的地址改回默认；
   *   ③ 返回值不含令牌（它要经 /api 回到渲染层），失败只给原因不抛。
   *
   * @param {{force?: boolean, dir?: string}} opts
   */
  async function autoFillProtocol({ force = false, dir = '' } = {}) {
    const cur = getConfig().protocol || {};
    const hit = await detectProtocol({ dir: dir || undefined, isPortOpen });
    if (!hit.found) return { ok: false, found: false, reason: hit.reason };

    // ── 多开守卫（2026-12-10）─────────────────────────────────────────────
    // 探测按「端口在监听」排序，而多开时主实例的 3001 几乎总是开着、profile 实例
    // 自己的端口反而没开 → 不设防就会把 #2 的 wsUrl 改写成主实例的端点，
    // 两个实例连同一个 OneBot，同一条消息被处理两遍（群里重复回复）。
    // 规则：profile 实例只接受**自己偏移后端口**上的探测结果；探测到别处
    // （多半就是主实例）就整体跳过 —— 地址与令牌都不动，让用户显式填。
    // 主实例（offset=0）走原逻辑，行为零变化。判定实现见 isOwnProtocolEndpoint。
    //
    // ⚠️ dir 非空时**不走**守卫：那是用户在连接页亲手点选的目录（"我知道装在哪"），
    //    属于显式表态。守卫要防的是"启动时自动扫描按端口排序选错"，不是防用户手选 ——
    //    否则 #2 的用户选了自己那份协议端目录、却因为端口不是 3201 被拒，
    //    会变成"选了却不让配"。他若真选了主实例的目录，后果由他明确的选择承担。
    if (!dir && !isOwnProtocolEndpoint(hit, { secondary: isSecondary(), offset: portOffset() })) {
      return {
        ok: true,
        ...protocolDetectView(hit),
        applied: false,
        // skipped 是给调用方（runAutoFill / 401 轮换）看的标记：这次不是"已是最新"，
        // 而是"探测到的不是自己的协议端，主动放弃"。没有它，日志会误报
        // "探测到协议端配置，与当前设置一致"，用户就不知道为什么 #2 一直连不上。
        skipped: 'not-own-endpoint',
        reason: `多开实例只使用自己偏移后的端口 ${3001 + portOffset()}，本次探测到的是 ${Number(hit.wsPort) || '未知'}（可能是主实例的协议端），已跳过自动填充；请在「设置 → 连接 QQ」手动填写端点`
      };
    }

    const next = {};
    // 当前 WS 端口没开、而探测到的那份在开 → 说明地址也填错了，一并纠正
    const curPortOpen = await isPortOpen('127.0.0.1', protocolWsPort());
    if (!curPortOpen && hit.wsPortOpen) {
      if (hit.wsUrl) next.wsUrl = hit.wsUrl;
      if (hit.httpUrl) next.httpUrl = hit.httpUrl;
    }
    const curWs = String(cur.accessToken || '').trim();
    const curHttp = String(cur.httpAccessToken || '').trim();
    if (hit.accessToken && (force || !curWs)) next.accessToken = hit.accessToken;
    // ⚠️ HTTP 令牌必须单独填：OneBotClient 的兜底是 `httpAccessToken || accessToken`，
    //    只在那两枚恰好相同时才成立。SnowLuma 默认两枚**不同**，拿 WS 那枚顶上照样 401
    //    （本次排障就是这么来的）。
    if (hit.httpAccessToken && (force || !curHttp)) next.httpAccessToken = hit.httpAccessToken;

    const view = protocolDetectView(hit);
    if (!Object.keys(next).length) {
      return { ok: true, ...view, applied: false, reason: '端点与令牌已是最新，无需改动' };
    }
    const saved = updateConfig({ protocol: next });
    // 只记路径与账号，不记令牌
    log(`[onebot] 已从协议端配置自动填充端点（账号 ${hit.uin || '未知'}，来源 ${hit.dir}）`);
    try {
      await onebot.setEndpoint({
        wsUrl: saved.protocol?.wsUrl,
        httpUrl: saved.protocol?.httpUrl,
        accessToken: saved.protocol?.accessToken,
        httpToken: saved.protocol?.httpAccessToken
      });
    } catch (error) {
      // 配置已落盘，只是本次重连没跑起来 —— 如实说，别假装成功
      return { ok: true, ...view, applied: false, reason: `已保存，但重连没跑起来：${error?.message ?? error}` };
    }
    return { ok: true, ...view, applied: true, changed: Object.keys(next) };
  }

  // 远程价格表固定为官网公开地址；不从用户配置读取，避免被页面/配置篡改。
  // 远端表可能在用量预热之后才回来，价格指纹变化会让第一次点用量页重算；
  // 回调里按新价格再预热一次 7 天统计，把这次重算提前到后台。
  initPriceFeed(FIXED_PRICE_FEED_URL, {
    onUpdated: () => {
      buildUsageStats({ range: '7' })
        .then((s) => log(`[usage] 价格表就绪后统计已刷新（${Number(s?.totals?.runs) || 0} 次运行）`))
        .catch((error) => log(`[usage] 价格表更新后统计刷新失败（首次打开时会重算）：${error?.message ?? error}`));
    }
  });

  // 云端统一屏蔽名单：启动先用 data 缓存，后台同步；网络失败不影响本地拦截。
  const communitySyncTimer = startCommunitySync(log);
  communitySyncTimer.unref?.();

  // 前缀缓存保活：默认开启（2026-10-15 用户要求；会主动联网，开关改动无需重启）。
  // 放在这里是为了让它在 orchestrator / 插件加载之前就位 —— 保活构造前缀要用到
  // skillManager 的当前状态，而它晚于本行加载；所以首次 tick 延迟 20 秒兜住。
  const cacheWarm = startCacheWarm(log);

  // 启动即预热（2026-09-20）：保活原先只能等"本次运行"构造出前缀才知道要预热什么，
  // 于是**每个会话的第一次调用永远赶不上预热**（实测 11:12:17 首次调用命中 32%，
  // 而预热 11:12:34 才发出）。这里在启动时载入上次运行落盘的前缀，直接暖一次 ——
  // 第一条群消息的调用就能命中。插件还没加载完，所以延迟 15 秒等 skillManager 就位。
  //
  // ⚠️ R1（2026-10-12）：重启后第一条**仍然会掉**（实测 cached=3200 = 20%）。
  //    原因不是"没预热"，而是**预热的前缀形状与真实调用不同**：
  //    loadPersistedPrefix 载入的是「上次运行」的 system+tools，而本次运行的
  //    代码/工具集可能已经变了（如刚改过 prompt.js / 装了新扩展）→ 预热写的是
  //    旧形状的缓存，真实调用用的是新形状 → 必然错位一次。
  //    修法：预热完成后把**预热用的形状**登记为「已预热形状」，并让真实运行的
  //    noteRealPrompt 在形状变化时自动补一次预热（见 cache-warm.js 的
  //    noteShapeChange）。这样重启后的第一枪落在「上一次真实形状」上，
  //    第二枪时形状已对齐。
  {
    const bootWarm = setTimeout(async () => {
      try {
        // 优先用落盘的前缀；没有（首次安装/刚清过数据）就从会话存档里借一份。
        // 少了这条兜底，"启动预热"在第一次重启后永远没有样本 —— 而第一次调用
        // 恰恰是最需要它的那一次。
        const ok = loadPersistedPrefix() || seedPrefixFromSessions();
        if (!ok) return;
        const r = await warmOnce({ log });
        if (r.ok) {
          markCurrentShapeWarmed();   // R1：登记"这份形状已预热"，避免重复预热
          if (r.dedup) log(`[cache-warm] 启动预热跳过（${r.reason}）`);
          else log(`[cache-warm] 启动预热完成（${r.prompt} tok，命中 ${r.cached}）`);
        }
      } catch { /* 启动预热失败不影响任何功能 */ }
    }, 15000);
    bootWarm.unref?.();
  }

  // OneBot 连接状态推送
  onebot.onStatus((status) => emit('onebot-status', status));

  // ── 入站事件处理 ──
  let atNameCache = new Map(); // groupId:userId -> name
  async function resolveAtName(groupId, userId) {
    const key = `${groupId}:${userId}`;
    if (atNameCache.has(key)) return atNameCache.get(key);
    try {
      const info = await onebot.getGroupMemberInfo(groupId, userId);
      const name = info?.card || info?.nickname || null;
      if (name) {
        atNameCache.set(key, String(name));
        if (atNameCache.size > 500) atNameCache.clear(); // 简单防膨胀
        return String(name);
      }
    } catch { /* ignore */ }
    return null;
  }

  /**
   * 被引用的消息是否明显不属于当前会话。
   * 2026-11-28 修（P2）：message_id 跨群会撞号，resolveReply 之前直接 getMsg 就
   * 把正文/发言人拼进当前会话的引用块 —— 群 A 里可能引用到群 B 的内容。
   * 只在协议端给出了归属字段、且明确对不上时才拒绝（字段缺失时保持旧行为，
   * 避免把某些协议端的正常引用误杀）。
   */
  async function resolveReply(messageId, kind = '', id = '') {
    try {
      const msg = await onebot.getMsg(messageId);
      if (quoteOwnershipMismatch(msg, kind, id, onebot.selfId)) return null;
      const senderName = msg?.sender?.card || msg?.sender?.nickname || '';
      let text = '';
      let quoteCap = 120;
      let fwdMid = null;
      if (Array.isArray(msg?.message)) {
        // 2026-10-21：以前这里只有 text 段原样透传，其余一律 `[类型名]` —— 于是引用
        // 一条合并转发时，引用块里出现的是字面量 `[forward]`。模型看不懂这个英文占位，
        // 只看见"forward"就以为手上有条没展开的转发，转头拿**外层消息**的 mid 去调
        // read_forward（引用块里并没有给被引用消息的 mid），协议端当然拉不到 →
        // 用户看到的是「展开失败：OneBot get_forward_msg 失败：retcode=100」。
        // 现在统一走 segmentsToText，占位符与正文同口径：[图片]/[表情]/[合并转发聊天记录]。
        // includeReply:false 是为了不递归（被引用的消息里可能还有引用）。
        text = await segmentsToText(msg.message, { includeReply: false });
        // 07:57 再补一层：被引用的那条本身是合并转发时，只给占位符仍然没用 ——
        // 模型知道"这儿有条转发"，却拿不到它的 mid（引用块只带正文），只能拿外层消息
        // 去试 read_forward，试一次失败一次。就地展开塞进引用块，模型直接读到内容，
        // 根本不用调工具。展开不了（转发被服务端丢了）就保留占位符，退路仍是 read_forward。
        if (msg.message.some((s) => String(s?.type ?? '') === 'forward')) {
          try {
            // 4s 上限：这是 ingest 热路径，协议端要是卡住，不能连带把整条入库队列拖死。
            const nodes = await fetchForwardNodes(onebot, messageId, msg.message, 4000);
            const ex = await expandForwardNodes(nodes);
            // 引用块是拼在一行里的（`[引用 名字(QQ:x)：正文]`），换行会把整条消息的行结构拆散，
            // 所以展开出来的多条节点压成一行，用「 / 」隔开。
            if (ex?.text) {
              text = mergeForwardText(text, ex.text).replace(/\s*\n\s*/g, ' / ');
              quoteCap = 300;
              // 08:05 又踩一次：内容截到 300 字以后，模型看到「共 6 条」还想看全，
              // 但它手上只有**引用者**那条的 #数字，拿去展开必然"不是合并转发"。
              // 把**被引用消息自己**的 mid 带回引用块，模型要展开时填这个才对得上。
              fwdMid = String(messageId);
            }
          } catch { /* 保留占位符 */ }
        }
      } else if (typeof msg?.message === 'string') {
        text = msg.message;
      }
      // senderId 一并带回：引用块显示为 名字(QQ:xxx)，与发言人标签同口径 ——
      // 没有它，模型分不清引用的是"哪个张三"。
      // mid：以前只在「被引用的那条本身是合并转发且展开成功」时才给，纯图片引用
      //   一律没有编号 → 模型看见 `[引用 张三：[图片]]` 却拿不到消息号，没法调
      //   get_message_images，只能回一句「图没收到」（0.4.9.1 起的用户报障）。
      //   现在凡是被引用的消息里带图片，就把**被引用那条自己**的编号带进引用块；
      //   纯文本仍不给，避免模型拿着引用号去乱试工具。判定抽成 pickQuoteMid 便于回归。
      return { sender: String(senderName), senderId: String(msg?.sender?.user_id ?? ''), mid: pickQuoteMid(messageId, msg?.message, fwdMid), text: String(text).slice(0, quoteCap) };
    } catch {
      return null;
    }
  }

  async function ingestMessage(kind, id, event) {
    const cfgNow = getConfig();
    if (!allowed(kind, id, cfgNow)) return; // 白名单外的聊天完全不记录

    // 2026-11-28 修（P2）：message_format=string 的协议端把图片/@/表情都塞在
    //   CQ 码字符串里。旧实现只认数组，字符串事件会整条当纯文本存：
    //   图片不进缓存、模型看到的是字面量 [CQ:image,file=...]。这里统一解析成段。
    const segments = Array.isArray(event.message)
      ? event.message
      : (typeof event.message === 'string' && event.message
        ? cqStringToSegments(event.message)
        : null);
    // 2026-12-06：字段优先级不变，但空串必须跳过（?? 不会回落）。
    // 修正后的 senderId 同时用于 self 闸与 senderName 的兜底。
    const senderId = eventSenderId(event);
    const senderName = String(event.sender?.card || event.sender?.nickname || senderId || '');
    // 2026-12-06（自激触发专项）：身份过滤不能只放在 handleOneBotEvent 的
    // `event.user_id` 判定上。协议端字段形态不一（user_id 为空、sender.user_id
    // 才是真发送者、群临时会话 group_id 与 user_id 并存），任何一处漏判都会让
    // 机器人自己的消息以群友身份入库 → 唤醒 → 再发送 → 再回显。这里按入库字段
    // 再兜一道；selfId 未知时不误杀（无法判定就不阻断正常消息）。
    // self_id=0/'0' 统一视为未知并回落 onebot.selfId（与 poke/ban 同口径）。
    const selfQq = resolveSelfId(event.self_id, onebot.selfId);
    if (isSelfInboundMessage(event, selfQq)) return;

    // 2026-10-29：**本条消息自己**有没有艾特机器人 —— 只看 at 段，不看拍平后的正文。
    // 为什么必须单独算：合并转发会被展开成正文塞进 text，里面别人的 "@机器人"
    // 也跟着进来了。只用 isAtMe(text) 判的话，禁言期群友随手转发一条含 @ 的聊天记录
    // 就会被当成"被艾特"而开口说话（0.4.9.0 实测反馈）。
    // null = 没有段结构（CQ 字符串入站），下游退回文本判定。
    // 与同文件 :874/:945/:992 统一口径：事件自带 self_id 是"这次是谁的视角"
    // 的权威值，onebot.selfId 来自连接期 get_login_info，慢启动/切号时空窗或串号
    // 会让 @ 判定错（误唤醒/叫不醒）。false 是权威结论，下游不会回退文本判定。
    // 身份未就绪（selfQq 为空）时不能把 atSelf 写成 false：下游约定
    // atSelf != null 时不再用文本兜底；false 会被当成"权威地没 @ 我"，
    // 之后 selfId 恢复也不会重新识别，这条 @ 永久丢失。未知必须是 null。
    const selfQqUsable = Boolean(selfQq);
    const atSelf = (segments && selfQqUsable)
      ? segments.some((s) => String(s?.type ?? '') === 'at' && String(s?.data?.qq ?? '') === selfQq)
      : null;

    // 屏蔽名单：被屏蔽群员的消息直接丢弃 —— 不存档、不触发会话、不进提示词背景。
    // 放在最前面：连合并转发展开这种网络请求都不值得为它做。
    // 两道屏蔽：全局（所有群+私聊）优先，其次按群。
    if (senderId) {
      const globalBlocked = isGloballyBlocked(senderId);
      if (globalBlocked) return;
      if (kind === 'group' && asIdArray(cfgNow.blocklist?.[id]).some((x) => String(x) === senderId)) return;
    }
    const media = segments ? extractMediaFromSegments(segments) : [];

    let text;
    if (segments) {
      text = await segmentsToText(segments, {
        resolveReply: (mid) => resolveReply(mid, kind, id),
        resolveAtName: (qq) => kind === 'group' ? resolveAtName(id, qq) : null,
        // 语音转写（`media.transcribe`）要用它去 get_record 取音频
        onebot
      });
    } else {
      text = String(event.raw_message ?? event.message ?? '').trim();
    }

    // 合并转发：占位符 → 展开真实内容（模型要读懂、看懂转发的聊天记录）
    // ⚠️ 别退回"只传 message_id"（2026-10-21 又踩了一次）：本机协议端（SnowLuma/NapCat）的
    // get_forward_msg 只在 message_id > 0 时才替我们解析 forward 段 id，负数 id
    // （QQ NT 里很常见）会被原样当 res_id 去拉 → "payload is empty"，转发全挂。
    // fetchForwardNodes 会优先用 forward 段自带的 id（等价于协议端内部解析，
    // 不受正负限制），拿不到才退回 message_id。详见 onebot.js 该函数注释。
    // 媒体里的 url 此时是新鲜的，一并收进 media（取图/金句都能用）。
    // 展开失败时占位符留在存档里，模型可用 read_forward 工具稍后重试。
    // ⚠️ 2026-10-21：判据**必须**看"这条消息自己的段里有没有 forward"，不能用
    //    `text.includes('[合并转发')`。引用块现在会把被引用转发的正文就地内联，
    //    于是"引用了一条转发"的普通消息，text 里同样含 `[合并转发 共N条]` ——
    //    用文本判据会让它每次白跑一趟 fetchForwardNodes，再被 NOT_FORWARD 守卫拒掉，
    //    日志里留一句误导性的"展开合并转发失败"（21 日 07:57:08 / 07:59:38 实证）。
    const hasOwnForward = Array.isArray(segments)
      && segments.some((s) => String(s?.type ?? '') === 'forward');
    if (hasOwnForward && event.message_id != null) {
      try {
        const nodes = await fetchForwardNodes(onebot, event.message_id, segments);
        const ex = await expandForwardNodes(nodes);
        if (ex && ex.text) {
          text = mergeForwardText(text, ex.text);
          if (ex.media?.length) media.push(...ex.media);
        }
      } catch (e) {
        // ⚠️ 2026-10-21：这里原先只有一句笼统的"展开合并转发失败"，把两类完全不同的
        //    故障混成了一条日志，排查时指不到真原因。实测两类：
        //    ① NOT_FORWARD —— 我们自己的判据问题（已在上面用 hasOwnForward 修掉，
        //       现在走到这里基本不可能；留着分支是为了万一复发能一眼认出来）；
        //    ② retcode=100 / "payload is empty" —— **上游协议端拿不到长消息内容**。
        //       合并转发的长消息在服务器侧有保留期，过期或无权读取就返回空载荷
        //       （协议端侧 SsoRecvLongMsg 的 result.payload 为空，我们改不动）。
        //       这类失败重试也没用，话术要让用户知道"是这条转发读不了"，而不是"程序坏了"。
        const errMsg = String(e?.message ?? e);
        if (e?.code === 'NOT_FORWARD') {
          log(`[ingest] 展开合并转发被跳过（判据判定为非转发，属预期）: ${errMsg}`);
        } else if (e?.retcode === 100 || /payload is empty/i.test(errMsg)) {
          log(`[ingest] 合并转发内容读不到（协议端返回空载荷：该转发可能已过期或当前账号无权读取）: ${errMsg}`);
        } else {
          log(`[ingest] 展开合并转发失败（保留占位符）: ${errMsg}`);
        }
      }
    }

    if (!text && !media.length) return;

    // ── 图片入库缓存 ──
    // QQ(NTQQ) 的图片下载链接带 rkey 签名，**几分钟内就失效**（实测入库 48 秒后
    // get_message_images 去下载就 400，官方错误体 "download url has expired"）——
    // 模型只能回"这张读不出来"。入库这一刻 url 是新鲜的，所以在这里就地排队下载
    // （image-cache.js 后台串行，不阻塞 ingest），看图工具优先读本地缓存。
    if (media.length) {
      try { cacheIncomingImages(`${kind}:${id}`, event.message_id, media); } catch { /* 缓存失败不影响入库 */ }
    }

    // ── 指令禁言：群内任何人 @机器人 + 发送指定指令 → 该群暂时固定 1 档（仅艾特）──
    // 在存档前处理：指令本身也要留档（让机器人知道被禁言了），但先设置禁言状态。
    if (kind === 'group') {
      maybeTriggerCommandMute(id, text, event, atSelf);
    }

    store.appendIncoming(`${kind}:${id}`, {
      mid: event.message_id,
      ts: event.time ? Math.round(Number(event.time) * 1000) : Date.now(),
      senderId,
      senderName,
      text: text || '[图片]' ,
      media,
      atSelf
    });
    // 「收到消息」事件点（onMessage 钩子）：**每条**消息都经过这里 ——
    // 确定性扩展（反撤回缓存、开发工单的「开发 xxx」识别）不能依赖"参与度判定放行"
    // 这个不确定条件（2026-10-08：这条调用原先缺失 —— 反撤回的 onMessage 一直在空转，
    // 开发工单的指令也只有在"恰好被唤醒"时才可能被看见）。
    // send：把"话筒"递给插件（开发模式的回信直接走统一发送队列：限频/去重/切分/留档）。
    try {
      await skillManager.runHook('onMessage', {
        event,
        chatKey: `${kind}:${id}`,
        senderId,
        senderName,
        text: text || '',
        // 契约字段（CORE-PATCH.md）：onebot/sender/store/log/sendSegments —— 与 onRecall 同款。
        onebot,
        sender,
        store,
        log,
        // sendSegments 统一走发送队列（白名单 + 限频 + 留档），不再直连 onebot ——
        // 直连会绕过"白名单外不发言"的最终不变量（见 sender.js sendSegments 注释）。
        sendSegments: (k, id2, segs) => sender.sendSegments(`${k}:${id2}`, segs),
        // opts 可选透传（如 { dedupe: false }）—— 给"进度提示"这类本就该重复的内容用。
        // 不传时行为与以前完全一致（走默认去重）。
        send: (messages, opts) => sender.sendTextBatch(`${kind}:${id}`, Array.isArray(messages) ? messages : [String(messages)], opts || {})
      });
    } catch { /* 单个钩子出错由管理器隔离并记日志，这里不阻断 ingest */ }
    // ── 开发模式让路：由 dev-orders 提供 dev.route 能力表态 ──
    // 这条消息若已被开发会话接走（白名单 + 开发模式中），普通人格不再插嘴：
    // 标记已读（与"不响应"路径同款）、只广播 chat-update（消息照常留档、UI 可见）。
    let handledByDev = false;
    try {
      const ck = `${kind}:${id}`;
      const provs = skillManager.getCapabilityProviders('dev.route', { chatKey: ck, senderId });
      for (const p of provs) {
        try {
          if (p?.fn?.({ chatKey: ck, senderId, senderName, text: text || '', mid: event.message_id })?.handled === true) {
            handledByDev = true;
            break;
          }
        } catch { /* 单个 provider 出错不影响其它 */ }
      }
    } catch { /* 没装插件就无感 */ }
    if (handledByDev) {
      store.markAllRead(`${kind}:${id}`);
      emit('chat-update', `${kind}:${id}`);
      return;
    }
    emit('chat-update', `${kind}:${id}`);
    orchestrator.onIncoming(`${kind}:${id}`);

    // 链接媒体转发（确定性）：刻意不 await —— 百兆级下载/上传不能卡住 ingest 热路径。
    // 内部已把错误全部收口（含 provider 抛错），这里再挂一次 catch 只为防漏网。
    forwardLinkedMedia(kind, id, text).catch((e) => log(`[media] 链接转发失败：${e?.message ?? e}`));
  }

  /**
   * 指令禁言：检测"@机器人 + 指定指令"，命中则把该群响应档位暂时固定为 1 档。
   * 禁言状态写入 config.commandMute.active[群号] = 到期时间戳（0 = 直到手动解除）。
   */
  function maybeTriggerCommandMute(groupId, text, event, atSelf = null) {
    const cm = getConfig().commandMute;
    // ⚠️ 2026-10-29：默认值必须是**开**（=== false 才关）。
    //    原来写的是 `cm.enabled !== true`，而前端保存时缺省是 true、老配置里
    //    根本没有 enabled 字段 —— 结果这些机器上禁言指令**永久失效**，
    //    控制台也看不出来（开关显示是开的）。这正是"偶尔失效"的主要来源。
    if (!cm || cm.enabled === false) return;
    const command = String(cm.command || '').trim();
    if (!command) return;
    // 必须同条消息里既 @机器人 又含指令。
    // ⚠️ atSelf 是入库时按 **at 段** 判出来的真值（见 ingestMessage）：合并转发的
    //    正文里别人的 @ 不算数。只有拿不到段结构（atSelf === null）才退回文本判定。
    const atMe = atSelf === true || (atSelf === null && isAtMe(text, {
      selfId: onebot.selfId,
      botName: getConfig().persona?.botName || '',
      selfNickname: getConfig().persona?.selfNickname || onebot.selfNickname || ''
    }));
    if (!atMe) return;
    if (!text.includes(command)) return;
    // 设置禁言：durationMin>0 则到期时间戳，否则 0（直到手动解除）
    const durationMs = Math.max(0, Number(cm.durationMin) || 0) * 60000;
    const until = durationMs > 0 ? Date.now() + durationMs : 0;
    // 2026-10-17（报告3 M4）：改走 updateConfig 的**函数式入口** —— 读当前 active
    // 与写回同一个同步块，结构上不可能被并发的另一次禁言/解禁覆盖。
    // （原写法读 getConfig() 与 updateConfig() 之间也没有 await，本就不竞态；
    //   换成函数式入口是为了让"原子"由接口保证，而不是靠调用点的写法。）
    updateConfig((cfg) => ({
      commandMute: { active: { __replace__: { ...(cfg.commandMute?.active || {}), [String(groupId)]: until } } }
    }));
    const untilStr = until ? new Date(until).toLocaleTimeString('zh-CN', { hour12: false }) : '直到手动解除';
    log(`[指令禁言] 群 ${groupId} 已被「${command}」禁言，响应档位临时固定为 1 档（仅艾特），${untilStr} 解除`);
    emit('chat-update', `group:${groupId}`);
  }

  // ── 链接媒体转发（确定性触发） ──────────────────────────────────────────

  /**
   * 确定性触发：消息里出现 B站/抖音链接 → 下载并转发。
   *
   * 与 LLM 型（注册工具）的区别正在这里：插件开着，条件满足就一定会跑，
   * 模型想忽略也忽略不掉 —— 整条链路上没有任何"让模型决定"的环节。
   *
   * 一个提供者都不在（插件未装/未启用）时立刻返回 —— 零网络请求、零副作用。
   * 调度细节（候选链接提取、多提供者协商、失败文案）在 src/media-links.js，
   * 那部分是纯逻辑、可被测试直接驱动；这里只负责从 skillManager 取提供者。
   */
  async function forwardLinkedMedia(kind, id, text) {
    const providers = skillManager.getCapabilityProviders('media.download');
    if (!providers.length) return;
    // 调度逻辑可被启动组合替换（0.4.9.2，键名 core.media.forward）；缺省用原实现。
    await (components['core.media.forward'] ?? dispatchMediaLinks)({
      urls: extractCandidateUrls(text),
      providers,
      ctx: { onebot, sender, kind, chatId: id, text },
      log
    });
  }

  const recentPokeEvents = new Map();   // 协议端重连/重放：同一 notice 不重复处理
  const recentRecallEvents = new Map(); // 撤回通知重放：同一消息只跑一次 onRecall
  const recentBanEvents = new Map();    // 禁言通知重放：避免重复 noteMuted 把时长越滚越长
  const pokeWakeTimes = new Map();      // chatKey → 最近 60 秒唤醒时间（防拍一拍刷屏）
  const pokeUserWakeTimes = new Map();  // `${chatKey}|${operatorId}` → 上次唤醒时间（防同一人连拍）
  const POKE_WAKE_LIMIT = 8;
  const POKE_USER_COOLDOWN_MS = 10 * 60 * 1000;
  let pokeMissingIdWarned = false;
  let selfEchoWarned = false;
  // 2026-12-05 修（D-6）：selfEchoWarned 原本是"终身只告警一次"的布尔 —— 协议端长期拿不到
  //   self_id 时，第一条之后**全部** message_sent 都被静默丢弃、日志里再无任何痕迹，
  //   排障时只能看到"机器人不回复自己的消息"却查不到原因。改成节流计数：首次必告警，
  //   之后每丢弃 SELF_ECHO_WARN_EVERY 条或每过 SELF_ECHO_WARN_INTERVAL_MS 再告警一次。
  let selfEchoDropCount = 0;
  let selfEchoLastWarnAt = 0;
  const SELF_ECHO_WARN_EVERY = 50;
  const SELF_ECHO_WARN_INTERVAL_MS = 30 * 60 * 1000;

  async function ingestPoke(event) {    // OneBot v11: notice_type=notify, sub_type=poke；群拍 target_id，私聊拍自己
    const isGroup = event.group_id != null;
    const id = isGroup ? String(event.group_id) : String(event.user_id);
    const cfgNow = getConfig();
    if (!allowed(isGroup ? 'group' : 'private', id, cfgNow)) return;

    const operatorId = String(event.user_id ?? '');
    // 自己拍的拍（send_poke 的 OneBot 回显）不触发处理——与 message_sent 同理，发送时已留档
    // ⚠️ 2026-10-16：判定用**事件自带的 self_id**（优先），回落到 onebot.selfId。
    // 存档实证（2026-10-15）：onebot.selfId 曾不等于机器人真实 QQ（get_login_info
    // 在协议端慢启动/切号期间拿到的是别的账号或空值）—— 后果是双向的：
    //   ① 真被拍时文案写成"X 拍了拍 机器人名"而不是"我"，拍一拍召唤识别不到；
    //   ② 若 selfId 恰好是群里某个普通成员的 QQ，**群友拍那个人时文案变成
    //      "X 拍了拍 我"**，机器人误以为在拍自己、按 1 档响应 —— 用户反馈的
    //     "拍别人时机器人总会认为在拍自己"。self_id 是每条事件自带的真值，
    //     不依赖连接期的全局查询，才是"这次是谁的视角"的权威来源。
    const evSelfId = resolveSelfId(event.self_id, onebot.selfId);
    // 2026-12-04（群友反馈「一直检测到自己的戳戳，无限回复」）：
    //   self_id 缺失/为 0、selfInfo 还没拉到时，旧实现会把自己的回拍当成别人拍，
    //   触发新一轮回复 → 再回拍 → 无限循环。拿不到可靠身份就**不处理**（fail-closed），
    //   宁可漏一次拍一拍，也不能把回拍当召唤。
    if (!evSelfId || !operatorId) {
      if (!pokeMissingIdWarned) {
        pokeMissingIdWarned = true;
        logger.warn('poke', '拍一拍事件缺少可靠的 self_id / user_id，已忽略（避免把自己的回拍当成群友拍）');
      }
      return;
    }
    if (operatorId === evSelfId) return;
    // 屏蔽名单对拍一拍同样生效（操作者是被屏蔽群员则丢弃）：全局优先，其次按群
    if (operatorId) {
      if (isGloballyBlocked(operatorId)) return;
      if (isGroup && asIdArray(cfgNow.blocklist?.[id]).some((x) => String(x) === operatorId)) return;
    }
    const targetId = String(event.target_id ?? event.user_id ?? '');
    const selfId = evSelfId;
    // 拍一拍也要记下真实群名片：原先这里硬编码"（拍一拍事件）"，
    // 会覆盖同一 QQ 在普通消息里的真实昵称 —— 记忆整理时取名字会拿到这个占位符，
    // 导致"某群友的名字叫（拍一拍事件）"这种脏数据。
    const chatKeyNow = `${isGroup ? 'group' : 'private'}:${id}`;
    // 协议端断线重连/重放时会把同一条 notice 再推一遍；旧实现没有去重，
    // 每来一遍就唤醒一次模型。event.time 是事件自带时间，能唯一标识这次拍一拍。
    // 2026-12-06：带 time 的精确事件把窗口扩到 5 分钟（与消息补发窗口同口径）——
    // 15 秒覆盖不了"断线半分钟才重连"的补发；同一秒同一人拍同一目标的合法重复
    // 本来也无法与重放区分，宁可少唤醒一次。不带 time 的协议端用 15 秒兜底键，
    // 不再完全裸奔。
    const pokeEventTime = Number(event.time) || 0;
    const pokeKey = `${chatKeyNow}|${operatorId}|${targetId}|${pokeEventTime || 'na'}`;
    if (markNoticeSeen(recentPokeEvents, pokeKey, pokeEventTime ? 5 * 60 * 1000 : 15000, 2048)) return;
    let operatorName = isGroup ? ((await resolveAtName(id, operatorId)) || '') : '';
    if (!operatorName) {
      const prior = (store.recent(chatKeyNow, { limit: 500 }) || [])
        .find((m) => !m.self && String(m.senderId) === operatorId
          && String(m.senderName || '') && String(m.senderName) !== '（拍一拍事件）');
      operatorName = prior ? String(prior.senderName) : operatorId;
    }
    // 目标名字同样补齐（被拍者的群名片；解析不到就留 QQ 号，formatEntry 会拼 (QQ:xxx)）
    const targetName = (isGroup && String(targetId) !== String(selfId))
      ? ((await resolveAtName(id, targetId)) || targetId)
      : targetId;
    // 展示名：管理员备注 > 群名片（与消息历史同口径）
    const notes = cfgNow.memberNotes || {};
    const opLabel = notes[operatorId] || operatorName || operatorId;
    // 私聊里"用户拍机器人"没有 target_id 时回落 user_id（= 操作者），文案会变成
    // "拍了拍自己" —— 1v1 场景下能收到的拍一拍只可能是拍机器人，直接按"拍我"处理。
    const pokeSelf = isGroup ? String(targetId) === String(selfId) : true;
    const tgtLabel = pokeSelf
      ? '我'
      : (notes[targetId] || targetName || targetId);
    // 文案统一为「X 拍了拍 Y」视角（机器人被拍时 Y=我）。
    // 旧文案"你拍了拍（来自 张三）"视角混乱（读起来像"我拍了别人"），
    // 是机器人被拍时识别错乱的主因。名字带 QQ 号，与发言人标签同口径。
    const opWithId = String(operatorId) ? `${opLabel}(QQ:${operatorId})` : opLabel;
    const tgtWithId = (pokeSelf || !String(targetId)) ? tgtLabel : `${tgtLabel}(QQ:${targetId})`;
    // 群内"自己拍自己"（target_id 缺失回落成操作者，或真的自拍）→ "拍了拍自己"；
    // 私聊没有群自拍语义 —— 缺 target_id 时回落值就是操作者，但 1v1 里能收到的
    // 拍一拍只可能是拍机器人，走"拍了拍 我"分支（pokeSelf 已置 true）。
    const text = (operatorId === targetId && isGroup)
      ? `[拍一拍] ${opWithId} 拍了拍自己`
      : `[拍一拍] ${opWithId} 拍了拍 ${tgtWithId}`;
    // 拍一拍是"轻量召唤"信号：作为触发批发给模型（isPoke 标记让档位判定
    // 按 1 档响应），但**不进【过去状态】历史**——buildPastState 会跳过 isPoke，
    // 存档里只留一条轻量记录（聊天记录页仍可见，模型历史里不出现）。
    // ⚠️ 2026-10-16：同时落 pokeSelf 真值标记 —— 档位判定（"是不是拍我"）从此
    // 不靠正则猜文本（被拍者名字以"我"开头时会误判），以入库时的身份判定为准。
    store.appendIncoming(chatKeyNow, {
      mid: null,
      ts: event.time ? Math.round(Number(event.time) * 1000) : Date.now(),
      senderId: operatorId,
      senderName: operatorName,
      text,
      media: [],
      isPoke: true,
      pokeSelf
    });
    emit('chat-update', chatKeyNow);
    // 2026-12-04（群友反馈）：只有**拍机器人**才是召唤；群友之间互拍只存档、不唤醒模型。
    // 旧实现对所有拍一拍都 onIncoming，机器人自己的回拍（target=群友，pokeSelf=false）
    // 也会被当成新一轮召唤 → 回拍 → 再触发，形成无限回复。现在口径收进纯函数，
    // 同时限制 60 秒内最多唤醒 8 次（防刷屏/防循环）。
    const decision = pokeWakeDecision({
      pokeSelf, evSelfId, operatorId, chatKey: chatKeyNow,
      wakeTimes: pokeWakeTimes, limit: POKE_WAKE_LIMIT,
      userWakeTimes: pokeUserWakeTimes, userCooldownMs: POKE_USER_COOLDOWN_MS
    });
    if (!decision.wake) {
      if (decision.reason === 'burst') {
        logger.warn('poke', `${chatKeyNow} 60 秒内被拍次数过多，本次不再唤醒模型（防刷屏）`);
      } else if (decision.reason === 'user-cooldown') {
        logger.info('poke', `${chatKeyNow} 同一用户 ${Math.round(POKE_USER_COOLDOWN_MS / 60000)} 分钟内重复拍，已存档但不唤醒模型`);
      }
      return;
    }
    orchestrator.onIncoming(chatKeyNow);
  }

  async function handleOneBotEvent(event) {
    if (!event || typeof event !== 'object') return;
    if (event.post_type === 'message' || event.post_type === 'message_sent') {
      // 自己发的消息（message_sent / self_id 相同）不触发处理（发送时已自行记录）
      // ⚠️ 2026-10-16：判定优先用事件自带的 self_id（每条事件的权威"这是谁的
      // 视角"），回落到 onebot.selfId —— 后者来自连接时的 get_login_info，
      // 在协议端慢启动/切号期间可能为空或指向别的账号，用错时机器人的
      // 发言会被当群友消息入库、真群友的消息反被丢弃（与拍一拍同一根因）。
      // 2026-12-06（自激触发专项）：身份判定统一收进纯函数。
      //   · message_sent 按规范全是本账号发出的：无条件丢弃（发送时已 appendSelf），
      //     不再依赖 self_id 是否可用，也不存在"身份可用就入库"的缝。
      //   · message 路径同时检查 user_id / sender.user_id / private:<selfId>，
      //     并用「同会话同 mid 已作为 self 留档」兜底 self_id 缺失的窗口。
      //   · 旧实现用 `event.user_id ?? sender.user_id`：user_id 若是空串（?? 不会
      //     回落到 sender），自己的消息会被当群友入库 → 再唤醒 → 再发送。
      const evSelfId = resolveSelfId(event.self_id, onebot.selfId);
      // 只有身份不可用时才查存档：findByMid 是 O(n) 线性扫描（2 万条消息的单群
      // 每条消息都要扫一遍），身份可用时 eventSenderId 已能直接判定 self，这趟
      // 查询纯属浪费 —— 热群每来一条消息都会在主线程上多付一次全量遍历。
      let storedSelfMid = false;
      if (!evSelfId && event.message_id != null && event.post_type === 'message') {
        const chat = inboundChatKey(event);
        if (chat) {
          try { storedSelfMid = store.findByMid(chat, event.message_id)?.self === true; } catch {
            /* 存档读不出来时按"未留档"处理，交给身份字段与去重 */
          }
        }
      }
      // self_id 不可用时（0/空 + get_login_info 未就绪）没有 QQ 号可比对。
      // test-send 等直连 OneBot 的发送又只 appendSelf 文本、不带 mid，store 兜底
      // 也失效；用 OneBotClient 在发送前登记的短期文本指纹补这一道。
      // 2026-12-11 修（A-4）：这里始终传 mid，onebot.recentOutboundMatch 见到 mid
      // 就走严格模式 —— 短文本（<20 字）只有 mid 真正命中才认回显；否则群友在
      // 30 秒内发同样的「确实/在/？」会被误吞。长文本仍可文本兜底，且有命中次数上限。
      let recentOutbound = false;
      if (!evSelfId && !storedSelfMid && event.post_type === 'message' && event.message_id != null) {
        const chat = inboundChatKey(event);
        const [kind, id2] = chat.split(':');
        if (kind && id2 && typeof onebot.recentOutboundMatch === 'function') {
          try {
            recentOutbound = onebot.recentOutboundMatch(kind, id2, {
              text: eventPlainText(event), mid: event.message_id, windowMs: 30000
            }) === true;
          } catch { /* 指纹查询失败不阻断正常消息 */ }
        }
      }
      const dropReason = selfEchoDropReason({ event, selfId: evSelfId, storedSelfMid, recentOutbound });
      if (dropReason) {
        if (dropReason === 'message_sent-without-self') {
          // 2026-12-05 修（D-6）：见 selfEchoDropCount 声明处的说明 —— 首条必报，
          // 之后按「每 50 条」或「每 30 分钟」节流，避免长期缺 self_id 时静默丢弃。
          selfEchoDropCount += 1;
          const nowAt = Date.now();
          if (!selfEchoWarned
            || selfEchoDropCount % SELF_ECHO_WARN_EVERY === 0
            || (nowAt - selfEchoLastWarnAt) >= SELF_ECHO_WARN_INTERVAL_MS) {
            selfEchoWarned = true;
            selfEchoLastWarnAt = nowAt;
            logger.warn('app', `收到 message_sent 但事件与连接都没有 self_id，已忽略（累计丢弃 ${selfEchoDropCount} 条；避免把自己的回显当成群友消息）`);
          }
        } else if (dropReason !== 'sender-is-self' && dropReason !== 'message_sent-self') {
          // 靠存档 mid / 文本指纹 / 私聊自己判出来的回显：留一条 debug，排障时
          // 能看到"为什么这条没回"。正常自己发的消息（sender-is-self）不刷屏。
          logger.debug('app', `已丢弃自身消息回显（${dropReason}）：message_id=${event.message_id ?? '-'}`);
        }
        return;
      }
      // BUGHUNT-T2 BUG-1：重连补发的同 mid 事件直接丢弃，不入库、不触发插件钩子
      if (isDuplicateInbound(event)) return;
      // 2026-11-28 修（P3）：入库失败要撤销“已见过”标记，否则协议端重发同一条
      // 会被 5 分钟窗口吞掉，这条消息永久丢失（没入库、也没重试机会）。
      try {
        if (event.message_type === 'group' && event.group_id != null) return await ingestMessage('group', String(event.group_id), event);
        // user_id 可能为空串而真实发送者在 sender.user_id（私聊/临时会话常见）。
        // 旧判据 `event.user_id != null` 会把空串放进去，得到非法会话 private:。
        const privateId = firstNonEmptyId(event.user_id, event.sender?.user_id);
        if (event.message_type === 'private' && privateId) return await ingestMessage('private', privateId, event);
      } catch (error) {
        forgetInbound(event);
        throw error;
      }
      return;
    }
    if (event.post_type === 'notice' && event.notice_type === 'notify' && event.sub_type === 'poke') {
      return ingestPoke(event);
    }
    // 撤回事件：群撤回 group_recall / 好友撤回 friend_recall
    // 用户撤回的消息，后续会话不再发给大模型（从存档里标记/删除）。
    if (event.post_type === 'notice' && (event.notice_type === 'group_recall' || event.notice_type === 'friend_recall')) {
      return handleRecall(event);
    }
    // 群禁言通知（2026-10-22 F2）：OneBot group_ban —— 机器人自己被禁言/解禁的
    // **权威事件源**。此前这条通知到达 app 后被当"不关心的事件"直接丢弃，
    // ban-state 插件的两条写入来源（协议层通知 / 发送被拒兜底）双双落空，
    // 唯一的查询兜底又被缓存架空 —— 2026-10-22 实测禁言 10 分钟烧 19.5 万 token。
    if (event.post_type === 'notice' && event.notice_type === 'group_ban' && event.group_id != null) {
      return handleGroupBan(event);
    }
    // 未识别的 notice / request：记一条 debug 落盘（默认级别 info 过滤掉，零噪音；
    // 排障时把日志级别调到 debug 就能看见）。**静默丢弃是这次排查最大的障碍** ——
    // group_ban 被丢了一年都没人发现，同类 bug（通知到了、没人处理、无痕迹）
    // 从此在日志里可见。meta_event（心跳）除外，那条没有排查价值。
    if ((event.post_type === 'notice' || event.post_type === 'request') && event.post_type !== 'meta_event') {
      logger.debug('app',
        `未处理的事件：post_type=${event.post_type}`
        + ` notice_type=${event.notice_type ?? '-'} sub_type=${event.sub_type ?? '-'}`
        + ` group_id=${event.group_id ?? '-'} user_id=${event.user_id ?? '-'}`);
    }
    // meta/心跳等事件忽略
  }

  /**
   * 处理群禁言通知（OneBot v11: notice_type=group_ban）。
   *
   * 协议端（SnowLuma）的转换口径（to-notice.ts convertGroupMute）：
   *   sub_type = duration > 0 ? 'ban' : 'lift_ban'，duration 为禁言秒数。
   *   注意 OneBot v11 原语义里「ban 且 duration=0」也是解禁，一并按解禁处理。
   *
   * 只认 **user_id === self_id** 的通知 —— 群友被禁言与机器人无关，
   * 误把自己标成禁言会让整个群停止回复（2026-10-22 报告 P0 级风险）。
   * self_id 用事件自带值优先，回落 onebot.selfId（与 message / poke 同口径，
   * 慢启动/切号期间 get_login_info 可能为空或指向别的账号）。
   */
  function handleGroupBan(event) {
    const evSelfId = resolveSelfId(event.self_id, onebot.selfId);
    const userId = String(event.user_id ?? '');
    // ⚠️ 2026-11-23 修（P3）：user_id 缺失时不能 fail-open 当成“机器人被禁言”。
    // 某些协议端/通知类型不带 user_id；旧判断 `if (userId && userId !== evSelfId)`
    // 会让一次无 user_id 的群友禁言通知把整个群静默数小时/数天。两者都为空时
    // 相等判断也会放行，所以必须先判空。拿不到归属就忽略，
    // 禁言状态由 ban-state 的发送失败/查询兜底。
    if (!userId || userId !== evSelfId) {
      logger.debug('app', `群 ${event.group_id} 的禁言通知与机器人无关（user_id=${userId || '(缺失)'}），忽略`);
      return;
    }
    const chatKey = `group:${String(event.group_id)}`;
    const duration = Number(event.duration) || 0;
    const isBan = event.sub_type === 'ban' && duration > 0;
    // 2026-12-06（自愈/重复事件专项）：协议端重连会补发同一条 group_ban。
    // noteMuted 是按「现在 + duration」算到期时刻的，同一通知重放一次就把禁言
    // 时长往后滚一次（解禁前可能被无限延长）。带 time 的按事件时间精确去重
    // （5 分钟覆盖重连窗口）；不带 time 的只能短窗口，避免误吞合法的再次禁言。
    if (markNoticeSeen(recentBanEvents, banNoticeKey(event), event.time != null ? 5 * 60 * 1000 : 10000, 2048)) {
      logger.debug('app', `群 ${event.group_id} 的重复禁言通知已忽略（${event.sub_type ?? '-'}）`);
      return;
    }
    try {
      if (isBan) {
        noteMuted(chatKey, duration);
        logger.info('app', `群 ${event.group_id} 机器人被禁言 ${duration} 秒，已记录禁言状态（期间跳过处理）`);
      } else {
        noteUnmuted(chatKey);
        logger.info('app', `群 ${event.group_id} 机器人禁言解除，已恢复正常处理`);
      }
    } catch (error) {
      // ban-state 插件缺失/坏了不该影响事件处理本身（查询兜底仍在）
      logger.warn('app', `禁言状态写入失败（${chatKey}）：${error?.message ?? error}`);
    }
  }

  /** 处理消息撤回：把对应 mid 的存档消息标记为已撤回（后续提示词过滤掉）。 */
  function handleRecall(event) {
    const isGroup = event.notice_type === 'group_recall';
    const chatKey = isGroup ? `group:${String(event.group_id)}` : `private:${String(event.user_id)}`;
    const mid = event.message_id;
    if (mid == null) return;
    // 2026-12-06（自愈/重复事件专项）：撤回通知没有去重时，协议端重连补发一条
    // group_recall 就会让 onRecall 插件（反撤回）把同一段原文再发一遍。撤回是
    // 一次性事实 —— 同会话同 mid 只处理一次；存档标记仍然先做（幂等），这样
    // 首次处理时消息恰好还没入库的极端乱序也能在重放时补上标记。
    const duplicateRecall = markNoticeSeen(recentRecallEvents, recallNoticeKey(event, chatKey), 5 * 60 * 1000, 2048);
    const marked = store.markRecalled(chatKey, mid);
    if (marked) {
      log(`[撤回] ${chatKey} 消息 #${mid} 已被撤回，后续不再发给模型`);
      emit('chat-update', chatKey);
    }
    if (duplicateRecall) {
      logger.debug('app', `重复的撤回通知已忽略：${chatKey} #${mid}`);
      return;
    }
    // 自己撤自己的消息不触发 onRecall：反撤回插件会把原文再发回群，与撤回意图相反。
    if (isSelfRecallEvent(event, resolveSelfId(event.self_id, onebot.selfId))) {
      logger.debug('app', `自身撤回不触发 onRecall：${chatKey} #${mid}`);
      return;
    }
    // onRecall 钩子：反撤回插件在这里把撤回的消息原文重发回群（2026-10-08 补的触发点）。
    // 无论 store 里有没有标记成功都要发 —— 插件的缓存与 store 是两套记录。
    // ⚠️ ctx 必须带齐 onebot/sender/store/log/sendSegments（2026-10-08 修）：
    //   之前只传了 { chatKey, mid, event }，而 runHook 原样透传 ctx，于是
    //   anti-recall 的 sendSegmentsSafe 三级回退全落空（ctx.onebot.call 抛
    //   TypeError 被 catch 吞掉）→ 撤回时机器人毫无反应。见 CORE-PATCH.md 的契约。
    //   段发送走 sender.sendSegments（2026-11-17 起 SendQueue 有了这个受闸方法：
    //   白名单 + 限频 + 留档；此前直连 onebot.sendSegments 会绕过这些闸）。
    try {
      skillManager.runHook('onRecall', {
        event, chatKey, mid, onebot, sender, store, log,
        sendSegments: (kind, id2, segs) => sender.sendSegments(`${kind}:${id2}`, segs)
      }).catch(() => {});
    } catch { /* ignore */ }
  }

  // ── HTTP API ──
  const server = http.createServer((req, res) => {
    handleHttp(req, res).catch((error) => {
      log('[http] 处理出错:', error?.message ?? error);
      try {
        // 2026-11-18 修：原始 message 可能带绝对路径 / 内部模块名，
        // 而这条 catch 在 /api 的鉴权 try 之外 —— 细节只进日志，响应给固定文案。
        res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: '服务器内部错误' }));
      } catch { /* ignore */ }
    });
  });

  // 2026-11-18 修（P2）：补请求侧超时/连接上限。原来 Node 默认 requestTimeout=300s，
  // 本机进程可以开 N 条连接以极低速率灌满 body，把 socket 占住 5 分钟。
  // SSE（/api/events）是**响应**侧长连接，不受这两个值影响。
  server.requestTimeout = 30_000;
  server.headersTimeout = 20_000;

  function json(res, code, data) {
    // 2026-12-04：所有 API 响应都带回当前配置世代号。此前只有 GET/POST /api/config
    // 带，而"换控制台令牌""记群友备注""协议端自动填令牌"等内部 updateConfig 也会
    // 推进世代 —— 前端还拿旧 rev 去保存，就会在只有一个标签页时误报"另一个标签页
    // 已修改"。统一在 json() 里写，前端任何一次请求都能把 rev 对齐。
    try { res.setHeader('X-Config-Rev', String(getConfigVersion())); } catch { /* 头已发送 */ }
    res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify(data));
  }

  // ── 请求体读取 ──────────────────────────────────────────────────────────
  // 抛出的错误必须是**可暴露的 HTTP 错误**（带 .expose 标记），由 /api 分发层
  // 统一转成 4xx。否则：JSON.parse 异常会冒成 500；"超限直接 throw" 会让没读完的
  // socket 变脏 —— 客户端连接池下次复用这条连接就是 ECONNRESET。
  const MAX_BODY_BYTES = 2 * 1024 * 1024;
  const HARD_BODY_LIMIT = 16 * 1024 * 1024;   // 超此值不再排空，直接断链
  function httpError(status, message) {
    const e = new Error(message);
    e.expose = true;
    e.status = status;
    return e;
  }

  async function readBody(req, { maxBytes = MAX_BODY_BYTES } = {}) {
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > HARD_BODY_LIMIT) {
        req.destroy();
        throw httpError(413, '请求体过大');
      }
      if (size > maxBytes) {
        tooLarge = true;          // 继续读干净（内容丢弃），保证连接可复用
        chunks.length = 0;
        continue;
      }
      chunks.push(chunk);
    }
    if (tooLarge) throw httpError(413, `请求体过大（上限 ${Math.round(maxBytes / 1024)}KB）`);
    const text = Buffer.concat(chunks).toString('utf8');
    if (!text) return {};
    try {
      return JSON.parse(text);
    } catch {
      throw httpError(400, '请求体不是合法 JSON');
    }
  }

  // ── 来源校验（CSRF / DNS rebinding 防护）────────────────────────────────
  // 服务只监听回环，但**浏览器里的任意网页都能向 127.0.0.1 发简单请求**，
  // 而 CORS 只挡"读响应"、挡不住"副作用"（改配置、暂停、重置数据…）。
  // 所以所有 /api/* 都必须来自回环 Host；带 Origin/Referer 时必须同源。
  function isLoopbackHostHeader(host) {
    return /^127\.0\.0\.1(:\d+)?$/.test(host)
      || /^localhost(:\d+)?$/.test(host)
      || /^\[::1\](:\d+)?$/.test(host);
  }

  /** 请求是否带了「可归属来源」信息（Origin 或 Referer 或 Sec-Fetch-Site）。 */
  function hasProvenance(req) {
    if (String(req.headers.origin ?? '')) return true;
    if (String(req.headers.referer ?? '')) return true;
    // ⚠️ 2026-10-17 补：**本应用自己把 Referer 掐掉了**。
    //   静态服务器给控制台页面发的是 `referrer-policy: no-referrer`
    //   （见本文件 2818/2863 两处），所以页面里发的同源 fetch **永远不带 Referer**；
    //   而同源 GET 也不带 Origin。于是"页面 fetch 有来源信息"这个前提在这里并不成立
    //   （原注释写的就是这个假设，它已经被同一份代码里的 referrer-policy 推翻了）。
    //   Sec-Fetch-Site 是浏览器强制标注的请求来源类别：页面脚本改不了、不受
    //   referrer-policy 影响、curl 默认也不会发 —— 正好补上"请求确实出自我们自己的页面"。
    //   安全性没有放宽：本机进程本来就能伪造 Referer（伪造 Sec-Fetch-Site 同理），
    //   这里仍要再过 originAllowed() 的回环 Host 校验；密钥端点的强凭据是
    //   keyEndpointAllowed() 里那个进程私有的渲染进程凭据。
    if (String(req.headers['sec-fetch-site'] ?? '').toLowerCase() === 'same-origin') return true;
    return false;
  }

  /**
   * @param {boolean} [opts.readOnly] 传入true 时表示这是一个**只读**请求
   *   （GET/HEAD）。无来源信息时，只读请求放行、有副作用的请求拒绝。
   *
   * ⚠️ 2026-10-07 审查修正：原实现对"无来源信息"一律放行，
   *   理由写的是「留空 = 只监听 127.0.0.1」——**这个推理是错的**：
   *   回环绑定只挡远程，**不挡本机上的任何进程**（非管理员即可）。
   *   于是 `curl http://127.0.0.1:3210/api/api-key` 能读走明文主 API Key
   *   （curl 不发 Origin/Referer → 命中最后一行放行），
   *   /api/reset-data（删库）、/api/config（改配置）同理。
   *
   *   现在的规则：无来源信息（curl / 本机脚本 / 地址栏直达）时，
   *   **只有只读请求放行**，任何有副作用的请求（POST/PUT/DELETE/PATCH）
   *   一律拒绝。这样既关掉了本机进程的越权面，
   *   又不影响控制台正常使用 —— 页面里的 fetch 虽然是同源，
   *   但浏览器会带 Referer（有来源信息），走的是上面两条正常校验。
   */
  /**
   * 控制台令牌校验（0.4.9.3）。
   *
   * `?token=` 为外部脚本保留（无头调用方不好加请求头），但它比请求头危险得多：
   * URL 会进浏览器历史、代理日志、以及任何外链的 Referer。所以命中时记一条
   * 一次性警告 —— 不改变行为，只给信号。
   */
  let urlTokenWarned = false;
  // 常量时间比较（2026-11-17）：令牌比对从 `===` 换成 timingSafeEqual ——
  // 服务只绑回环，实际可利用性低，但代价近零；长度不同时也做一次等长假比较，
  // 不让比较耗时成为侧信道。所有令牌判断点（header / query / 渲染进程凭据）统一走它。
  function tokenEquals(a, b) {
    const ba = Buffer.from(String(a ?? ''), 'utf8');
    const bb = Buffer.from(String(b ?? ''), 'utf8');
    if (ba.length !== bb.length) {
      timingSafeEqual(ba, ba);   // 恒定耗时的假比较
      return false;
    }
    return ba.length > 0 && timingSafeEqual(ba, bb);
  }
  function consoleTokenMatches(req, token) {
    if (!token) return false;
    if (tokenEquals(req.headers['x-console-token'], token)) return true;
    let url;
    try { url = new URL(req.url, 'http://127.0.0.1'); } catch { return false; }
    if (!tokenEquals(url.searchParams.get('token'), token)) return false;
    if (!urlTokenWarned) {
      urlTokenWarned = true;
      logger.warn('server', '检测到用 ?token= 传控制台令牌：URL 会留在浏览器历史与代理日志里，建议改用 x-console-token 请求头');
    }
    return true;
  }

  function originAllowed(req, opts = {}) {
    const host = String(req.headers.host ?? '');
    if (!isLoopbackHostHeader(host)) return false;
    const origin = String(req.headers.origin ?? '');
    if (origin) {
      try {
        const u = new URL(origin);
        return isLoopbackHostHeader(u.host) && u.host === host;
      } catch { return false; }
    }
    const referer = String(req.headers.referer ?? '');
    if (referer) {
      try { return new URL(referer).host === host; } catch { return false; }
    }
    // 无来源信息（curl / 本机脚本 / 地址栏直达）
    const method = String(req.method ?? 'GET').toUpperCase();
    if (method === 'GET' || method === 'HEAD') return true;
    if (opts.readOnly) return true;
    // 收包人报告（bug 清单 E3，2026-10-27）：配了 server.token 的外部脚本带
    // x-console-token 调 POST，仍被这里 403 —— 注释里写的"两条正路"其实
    // 只通了一条（Origin 同源）。token 本身就是"本机可信进程"的凭据
    // （与 authorize 同口径），值匹配即放行写请求。
    // P1（2026-11-16）：token 空时会自动生成并落盘，不再出现"空 token 全放行"。
    try {
      const token = getConsoleToken();
      if (token && consoleTokenMatches(req, token)) return true;
      // 渲染进程凭据（主进程 webRequest 注入，每启动随机、不落盘不进 DOM），
      // 桌宠等本机上下文走它 —— 与 keyEndpointAllowed ① 同口径。
      if (rendererAuthToken && tokenEquals(req.headers['x-console-token'], rendererAuthToken)) return true;
    } catch { /* URL 解析失败按无凭据处理 */ }
    return false;
  }
  // ── 外部脚本调用口径（P1 修复后，2026-11-16）───────────────────────────
  // 回环绑定挡不住本机其它进程，所以现在**所有 /api 请求**都要过 authorize：
  //   1. 外部脚本：带 `x-console-token: <token>` 头（推荐）或 `?token=<token>`；
  //      token 在首次启动时自动生成并落盘，见 <DATA_DIR>/console-token
  //      与设置页「界面与应用 → 桌面端 → 控制台访问令牌」；
  //   2. Electron 控制台：主进程通过 webRequest 注入进程私有的 rendererAuthToken，
  //      不落盘、不进 DOM，也不暴露给渲染页面脚本。
  // 浏览器直接打开控制台时需带 `?token=<token>`（前端会缓存到 sessionStorage）。
  // 单靠伪造 Origin / 无来源 GET 已经拿不到任何 /api 权限。

  function authorize(req) {
    // P1（2026-11-16）：空 token 不再恒放行。getConsoleToken() 在首次取用时
    // 自动生成随机令牌并写盘；之后所有 /api 请求都必须带 server.token
    // （请求头或 ?token=）或 Electron 渲染进程的私有凭据。
    const token = getConsoleToken();
    if (!token) return false;
    return consoleTokenMatches(req, token)
      || tokenEquals(req.headers['x-console-token'], rendererAuthToken);
  }

  // ── 配置脱敏 ────────────────────────────────────────────────────────────
  // 凡是字段名命中这些模式的，值一律删除（保留"有/无"的 hasXxx 标记）。
  // 覆盖：apiKey / api_key / accessToken / httpAccessToken / token / secret / password / cookie …
  // ⚠️ cookie 必须在内：media-download 插件的 bilibiliCookie / douyinCookie
  //    是登录凭据，曾经 pattern 不认导致 /api/config 明文返回。
  // 2026-11-26 修（白板第七轮）：旧 pattern 只认 accessToken / access_token，
  //    独立的 token、serverToken、botToken、webhookToken 一律明文回给 /api/config。
  //    补入 token 词根；必须按「完整路径」豁免 server.token，见下方说明。
  const SECRET_KEY_PATTERN =
    /(apikey|api_key|accesstoken|access_token|token|communitykey|cookie|secret|password|privatekey|private_key)/i;
  // 形如 apiKeyFrom 的字段存的是"密钥来源标识"（如 manual），不是密钥本身，不要脱敏
  const SECRET_KEY_EXCLUDE = /from$/i;
  // 唯一豁免：设置页「控制台令牌」只读输入框直接展示 config.server.token，
  // 且它本身就是外部浏览器访问 /api/config 的凭据（见 keyEndpointAllowed）。
  // ⚠️ 必须按完整路径豁免，不能只按 key 名豁免 —— 否则任何叫 token 的字段都不再脱敏。
  const SECRET_PATH_ALLOW = /^server\.token$/;

  function sanitizeConfig(cfg) {
    const out = JSON.parse(JSON.stringify(cfg ?? {}));
    const seen = new WeakSet();

    const walk = (node, prefix = '') => {
      if (!node || typeof node !== 'object' || seen.has(node)) return;
      seen.add(node);
      for (const key of Object.keys(node)) {
        const value = node[key];
        const path = prefix ? `${prefix}.${key}` : key;
        if (value && typeof value === 'object') { walk(value, path); continue; }
        if (SECRET_KEY_EXCLUDE.test(key)) continue;
        // 已生成的 hasXxx 布尔标记本身也会被 apikey 模式匹配到，
        // 不排除就会连锁生成 hasHasXxx
        if (/^has/i.test(key) && typeof value === 'boolean') continue;
        // 2026-11-27 BUGHUNT-W2 BUG-3：此前用拼接字符串 `path` 匹配豁免，
        // 顶层键名字面量 "server.token" 会拼出同样的字符串被误判豁免 → 明文回传。
        // 按层级判断：只有 prefix='server' 且 key='token' 才是真豁免。
        const isConsoleToken = prefix === 'server' && key === 'token';
        if (!isConsoleToken && SECRET_KEY_PATTERN.test(key)) {
          // ⚠️ 必须"删除字段"而不是"置为空串"。
          // 前端保存设置时会把整个 config 展开成 patch 回传（...c.webSearch?.deepseek），
          // 若这里留一个空串，deepMerge 会拿空串覆盖掉服务端保存的真 Key ——
          // 表现为：用户点一次"保存设置"，所有搜索 Key 就被静默清空。
          // 删掉字段则展开时不会带上该键，服务端原值得以保留。
          delete node[key];
          const flagName = `has${key.charAt(0).toUpperCase()}${key.slice(1)}`;
          node[flagName] = Boolean(String(value ?? '').trim());
        }
      }
    };
    walk(out);

    // 密钥集合整体清空（不逐 key 暴露存在性）
    if (out.dshProviderKeys && typeof out.dshProviderKeys === 'object') {
      const has = {};
      for (const [k, v] of Object.entries(out.dshProviderKeys)) has[k] = Boolean(String(v ?? '').trim());
      out.dshProviderKeys = {};
      out.dshProviderKeyPresence = has;
    }

    // 提供商列表：删掉 key 字段（同样不能置空串，否则回传时覆盖真实 Key），补 hasKey
    if (Array.isArray(out.providers)) {
      for (const p of out.providers) {
        const real = (cfg?.dshProviderKeys || {})[p.id] || p.apiKey;
        delete p.apiKey;
        p.hasKey = Boolean(String(real ?? '').trim());
      }
    }
    // 顶层 api：walk 已生成 hasApiKey，这里补一个简写的 hasKey 供旧代码读取
    if (out.api) out.api.hasKey = out.api.hasApiKey ?? Boolean(String(cfg?.api?.apiKey ?? '').trim());

    return out;
  }

  // ── 明文密钥端点守卫 ────────────────────────────────────────────────────
  /**
   * 这是本地单机程序，控制台就在本机浏览器打开，「显示密钥」是用户自己的操作，
   * 不该被禁用。真正的风险来自**外部网页**冒用浏览器读 127.0.0.1（CSRF /
   * DNS rebinding）—— 所以防线是「校验请求来源」。
   *
   * ⚠️ 历史实现里有一句 `if (req.headers['x-console-token']) return true`：
   *    只看"有没有这个头"、不看值，等于任何人加个头就能读明文密钥。
   *    已删除 —— 来源校验交由 originAllowed() 统一负责。
   */
  function keyEndpointAllowed(req) {
    // ① 渲染进程凭据：主进程用 webRequest 注入，进程私有（每次启动随机 32 字节）、
    //    不落盘、不进 DOM、不进 preload。这是控制台自己的最强凭据，**必须独立判定**。
    //    ⚠️ 2026-10-17 修（本次 bug 的根因）：这条判断原先被写在下面对 `if (token)` 的
    //    分支里 —— `config.server.token` 为空（默认值，也是 Electron 控制台的常态）时
    //    整段被跳过，于是**最强的凭据从头到尾没被看过一眼**，只能落到 hasProvenance()。
    //    而静态服务器给控制台页面发 referrer-policy: no-referrer，同源 GET 又不带
    //    Origin ⇒ 控制台里所有密钥端点恒 403：协议端「控制台密码」永远是
    //    「读取失败（后端没有应答）」，设置页的「显示 API Key」同理。
    //    修前沙箱实测：带渲染进程凭据的请求 403（见 _luofix/t-verify-keyendpoint.mjs）。
    if (rendererAuthToken && tokenEquals(req.headers['x-console-token'], rendererAuthToken)) return true;

    // ② 控制台令牌（用户自配或首次启动自动生成；给外部脚本用，也可放 ?token=）。
    const token = getConsoleToken();
    if (token && consoleTokenMatches(req, token)) return true;
    // ⚠️ 这里**不能**退化成 originAllowed 的"无来源即放行"（见上面 originAllowed 注释）：
    //   明文密钥端点全是只读 GET，若跟着放行，本机任意进程 curl 一下就能读走主 API Key。
    //   也没必要退化 —— ①② 已经覆盖了控制台（渲染进程凭据）和脚本（server.token）两条正路；
    //   剩下的 ③ 只是"没有配置 token、又从浏览器里打开控制台"的兜底。
    //    ⚠️ 2026-10-21 修（体检 F5）：③ 不能默认生效 —— Origin / Referer / Sec-Fetch-Site
    //    都是**客户端可自由设置**的请求头，本机任意进程伪造一个同源 Origin 就能读走
    //    明文凭据（实测：带 `Origin: http://127.0.0.1:<port>` 请求密钥读取端点
    //    返回 200 + 明文）。
    //    ①② 已经覆盖了"控制台"与"脚本"两条正路，这一层没有存在的必要；
    //    外部浏览器要读密钥 → 先配 server.token 带 x-console-token，或显式打开
    //    server.allowBrowserKeyRead（默认 false，自己承担本机其他进程可读的风险）。
    if (getConfig().server?.allowBrowserKeyRead === true) {
      return hasProvenance(req) && originAllowed(req);
    }
    return false;
  }

  /**
   * 提供商对象脱敏：去掉明文 apiKey，只留 hasKey。
   * upsertProvider / addModelsToProvider / removeModelFromProvider 的返回值都带
   * 明文 key（来自 withResolvedKey），不能直接 json 给前端。
   */
  function sanitizeProvider(p) {
    if (!p || typeof p !== 'object') return p;
    const { apiKey, ...rest } = p;
    return { ...rest, apiKey: '', hasKey: Boolean(String(apiKey ?? '').trim()) };
  }

  // 声明式路由表（src/routes.js）：把所有依赖一次性注入。
  // 路由 handler 通过闭包取用这些依赖，handleHttp 只负责匹配分发。
  // 自更新服务（2026-11-12）：一个 createApp 实例一份（job 状态在服务闭包里）。
  // electron/main.js 通过 components['app.quit'] 注入退出钩子，路由层直接读 components。
  const selfUpdate = createSelfUpdateService({ appDir: ROOT, log, getConfig, localVersion, compareSemver });

  const apiRoutes = createRoutes({
    store, memory, sessions, onebot, orchestrator,
    emit, log,
    localVersion, compareSemver, UPDATE_INFO_URL,
    selfUpdate,
    // electron/main.js 注入的进程能力（含 app.quit）——/api/app/quit 靠它触发
    // 真正的退出链路；headless/测试不传时路由会明确告知"手动退出"。
    components,
    sanitizeConfig, keyEndpointAllowed, sanitizeProvider,
    readBody, authorize,
    qqPortableStatus, qqPortableLogs, launchPortableQQ, stopPortableQQ,
    showPortableQQ, setupPortableQQFromLocal,
    visionScan, isPortOpen,
    buildUsageStats, buildUsageBreakdown,
    reloadSkills,
    // 协议端配置探测（连接页「自动读取」/ 首次启动兜底）
    autoFillProtocol, detectProtocol,
    // 协议端进程托管（连接页「无窗口启动」/ 日志面板）
    protocolLauncher,
    // 协议端「一键接入」（连接页注入向导）
    protocolOnboard,
    // 启动组合（0.4.9.3）：console.routes 可追加/覆盖路由表；composition 供 /api/composition 查询
    // components 已在上方（/api/app/quit 依赖）注入一次，这里不再重复。
    composition,
    lifecycle
  });

  /** 把当前令牌单独落一份，方便外部脚本/运维读取（与 console-port 同目录）。
   *  ⚠️ 2026-11-18 澄清口径：Windows 上 Node 的 `mode: 0o600` **不会**变成 ACL ——
   *  同用户的任意进程都能直接读这个文件。这条令牌的边界是"挡跨用户 / 受限进程 /
   *  浏览器里的恶意网页（CSRF）"，不是"挡同用户的任意程序"。真要更强隔离请用
   *  Windows 凭据管理器或 DPAPI 存令牌。 */
  function writeConsoleTokenFile(token) {
    try {
      fs.writeFileSync(path.join(DATA_DIR, 'console-token'), `${token}\n`, { encoding: 'utf8', mode: 0o600 });
      return { ok: true };
    } catch (error) {
      const reason = String(error?.message ?? error);
      log(`[api] ⚠️ 控制台令牌落盘失败（不影响本进程使用，可从设置页复制）：${reason}`);
      return { ok: false, reason };
    }
  }

  async function handleHttp(req, res) {
    const url = new URL(req.url, 'http://127.0.0.1');
    const pathname = url.pathname;

    // SSE
    if (pathname === '/api/events' && req.method === 'GET') {
      if (!authorize(req)) return json(res, 401, { error: '未授权' });
      if (!originAllowed(req)) return json(res, 403, { error: '请求来源不被信任' });
      // 2026-11-18 修：限制并发 SSE 连接数。原来没有上限，本机进程可以一直开连接，
      // 每条都常驻一个心跳定时器 + 一个 Set 条目。
      if (sseClients.size >= 32) {
        res.writeHead(503, { 'content-type': 'text/plain; charset=utf-8', 'retry-after': '5' });
        res.end('Too many event streams');
        return;
      }
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'keep-alive'
      });
      res.write(`event: hello\ndata: {}\n\n`);
      sseClients.add(res);
      // 心跳：半开 TCP（拔网线 / NAT 超时，没有 FIN）不会触发 req 'close'，
      // 少了心跳这些客户端会永久留在 sseClients 里，之后每次 emit 都白写一遍。
      const heartbeat = setInterval(() => {
        try { res.write(': ping\n\n'); } catch { /* 下面 error/close 会清理 */ }
      }, 15000);
      heartbeat.unref?.();
      const cleanup = () => {
        clearInterval(heartbeat);
        sseClients.delete(res);
      };
      // 异步写错误不会走 try/catch，必须显式兜住，否则会变成 uncaughtException
      res.on('error', cleanup);
      res.on('close', cleanup);
      req.on('close', cleanup);
      return;
    }

    if (pathname.startsWith('/api/')) {
      if (!authorize(req)) return json(res, 401, { error: '未授权' });
      // 来源校验：挡住"恶意网页借浏览器打 127.0.0.1"（CSRF / DNS rebinding）。
      // 必须在 authorize 之后、路由分发之前。
      if (!originAllowed(req)) {
        return json(res, 403, { error: '请求来源不被信任（仅接受本机控制台的同源请求）' });
      }
      const method = req.method;

      // 设置页「重新生成控制台令牌」：轮换后立即返回新值并同步 console-token 文件。
      // 放在统一鉴权之后 —— 不知道旧令牌的本机进程同样调不动它。
      if (pathname === '/api/console-token/regenerate' && method === 'POST') {
        const token = rotateConsoleToken();
        // 轮换有两个独立持久化目标：config.json 与 data/console-token。
        // 任一失败都必须如实回报，不能给出「已写入文件」的假承诺。
        const tokenFile = writeConsoleTokenFile(token);
        const blocked = getConfigWriteBlock();
        const persist = getLastConfigPersist();
        const configFailed = !blocked && !!persist && persist.ok === false;
        const tokenFileFailed = tokenFile.ok !== true;
        const saveFailed = configFailed || tokenFileFailed;
        const failed = [
          ...(blocked ? [`配置（启动读配置失败：${blocked.code}）`]
            : configFailed ? [`配置（${persist.reason || '磁盘写入失败'}）`] : []),
          ...(tokenFileFailed ? [`console-token 文件（${tokenFile.reason || '磁盘写入失败'}）`] : [])
        ];
        return json(res, 200, {
          token,
          saved: !blocked && !saveFailed,
          persisted: { config: !blocked && !configFailed, tokenFile: !tokenFileFailed },
          ...(failed.length ? {
            warning: `新令牌已在本进程生效，但没能写入${failed.join('、')}。重启后会退回旧令牌，请检查磁盘空间/权限或杀毒软件占用后重新生成一次。`
          } : {})
        });
      }

      // 桌宠接口：必须留在上面 authorize + originAllowed 之后 —— 它复用控制台
      // 鉴权与同源口径，屏幕截图只进桌面上下文，不额外开口子。
      if (pathname.startsWith('/api/desktop-pet/')) {
        try {
          await handleDesktopPetRequest({ req, res, url, readBody, json, desktopHost: desktopPetHost, emit });
        } catch (error) {
          log('[desktop-pet] API 处理失败：', error?.message ?? error);
          if (!res.headersSent) json(res, error?.status || error?.statusCode || 500, { ok: false, error: String(error?.message || '桌宠操作失败') });
          else if (!res.writableEnded) res.end();
        }
        return;
      }

      // 声明式路由分发（路由表在 src/routes.js）
      try {
        for (const route of apiRoutes) {
          if (route.method !== '*' && route.method !== method) continue;
          let match = null;
          if (typeof route.pattern === 'string') {
            if (route.pattern !== pathname) continue;
          } else {
            match = route.pattern.exec(pathname);
            if (!match) continue;
          }
          return await route.handler({ req, res, url, pathname, method, match, json });
        }
      } catch (error) {
        // readBody 等抛出的"可暴露错误"统一转 4xx；其余记日志、返回 500 而不是让连接挂掉
        if (error?.expose && Number.isInteger(error.status)) {
          return json(res, error.status, { error: String(error.message || '请求无效') });
        }
        log(`[api] ${method} ${pathname} 处理失败：${error?.stack ?? error?.message ?? error}`);
        return json(res, 500, { error: '服务器内部错误' });
      }
      return json(res, 404, { error: `未知 API：${method} ${pathname}` });
    }


    // 静态 UI
    if (req.method === 'GET') {
      // 2026-11-19 修（第八轮 P3，DNS rebinding 纵深）：静态分支原来不校验 Host ——
      // 攻击页把域名轮换解析到 127.0.0.1 时，浏览器发出的请求 Host 是攻击者域名，
      // 能把本应用控制台 UI 整页装进恶意页面（实测 ui/ 目录全部为界面资产、无敏感
      // 数据，故 P3；但"以本应用的面目示人"仍是完整的钓鱼布景）。与 /api 同一
      // 回环 Host 判据 —— 本机浏览器访问的 Host 永远是 127.0.0.1/localhost/[::1]；
      // 空 Host（HTTP/1.0 罕见客户端）不拦。
      const hostHeader = String(req.headers.host ?? '');
      if (hostHeader && !isLoopbackHostHeader(hostHeader)) {
        res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('Forbidden');
        return;
      }
      // 路径穿越防护：
      // 旧实现 file.replace(/\.\./g,'') 只删字面 ".." —— "/....//" 删完仍还原出 ".."，
      // 且 startsWith 校验在 path.join 之后做（顺序颠倒），形同虚设。
      // 正确做法：先 URL 解码 → 规范化 → 拼接 → 用 path.relative 判断跳出界。
      let decoded;
      try {
        decoded = decodeURIComponent(pathname === '/' ? '/index.html' : pathname);
      } catch {
        res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('Bad Request');
        return;
      }
      // 去掉前导斜杠后按 / 与 \ 切段，逐段校验
      const segs = decoded.replace(/^([/\\])+/, '').split(/[/\\]+/);
      // 逐段过滤：拒绝空段、"."、".."、以及任何含控制字符的段
      let blocked = false;
      const clean = [];
      for (const seg of segs) {
        if (seg === '' || seg === '.') continue;      // 空段/当前目录，忽略
        if (seg === '..') { blocked = true; break; }  // 任何 .. 直接拒绝，不做消解
        if (/[\x00-\x1f]/.test(seg)) { blocked = true; break; }
        clean.push(seg);
      }
      if (blocked || clean.length === 0) {
        res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('Forbidden');
        return;
      }
      // ── 插件自带页面：/plugin-panel/<id>/…（只读）───────────────────────
      // 这是"插件能在控制台里放自己界面"的唯一出口。完整契约见 src/skills/panel.js；
      // 插件在 plugin.json 的 configSchema 里声明 { type: 'action', panel: 'panel/x.html' }，
      // 加载时被规范成 manifest.panels（含校验好的 URL），设置弹窗据此渲染按钮。
      //
      // 两个根，都**只读**：
      //   /plugin-panel/<id>/…        → <APP_ROOT>/plugins/<id>/… 或 <APP_ROOT>/skills/<id>/…
      //   /plugin-panel/<id>/@data/…  → <DATA_DIR>/plugin-data/<id>/…
      // 后者是插件运行时数据的出口：api.storage 写进去的东西，页面 fetch 出来用。
      // 没有它，插件想给页面喂数据就只能塞一份静态副本，每次变化都要重新生成。
      //
      // 安全（五道）：
      //   ① 来源校验：只有本机控制台同源 / 无来源的 GET 能过（同 /api 的口径）。
      //      ⚠️ 与 /ui 的静态分支不同 —— 那边是应用自身资源，这里可能带插件运行时数据，
      //         不能让"恶意网页借浏览器读 127.0.0.1"顺手读走。
      //   ② id 只允许 [A-Za-z0-9._-] 且必须真实存在于 plugins/ 或 skills/ 下。
      //      上面已按 / \ 切过段，所以 id 里不可能带路径分隔符。
      //   ③ 其余段沿用同一套校验（拒 .. / 控制字符）。
      //   ④ 扩展名白名单（PANEL_FILE_TYPES）：不做通用文件下载器。
      //   ⑤ realpath 二次确认 —— 挡符号链接/目录联接指向目录外，这是 path.relative 挡不住的。
      if (clean[0] === PANEL_ROUTE_PREFIX.slice(1) && clean.length >= 3) {
        if (!originAllowed(req)) {
          res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
          res.end('Forbidden');
          return;
        }
        const panelId = clean[1];
        const rest = clean.slice(2);
        const fromData = rest[0] === PANEL_DATA_SEGMENT;
        if (fromData) rest.shift();
        // ⚠️ 2026-11-18 修（P1-9）：`@data` 映射到 <DATA_DIR>/plugin-data/<id>/，
        //   里面有开发工单 transcript、自修复补丁、插件私有存储（bundle.js 明确说
        //   account-pool 这类会把账号凭据放这里）。原来这条分支**只查 Origin**，
        //   而无 Origin/Referer 的 GET 一律放行 → 本机任意进程都能直接下载。
        //   面板 iframe 是同源子框架，主进程会给它的请求注入 x-console-token
        //   （electron/main.js 的 installConsoleRequestAuth），所以加鉴权不影响面板；
        //   外部浏览器用 ?token= 或 x-console-token 也能访问。
        // 2026-11-19 修（第八轮 P3）：authorize 从 @data 分支扩到**整个
        // plugin-panel 分支** —— 静态面板文件原来只查 originAllowed，本机无来源
        // 进程可读插件面板文件（同机进程本就能读盘，故 P3；P1-9 已证明 token
        // 注入对 iframe 的请求生效，这里同样不破坏面板）。
        // 2026-11-28 修（P1）：静态面板文件（非 @data）允许无令牌读取 —— 它们随
        //   插件一起分发，本来就在磁盘上，不是敏感数据；而 @data 里可能有工单/
        //   私有存储，仍然必须带令牌。
        //   这样面板 iframe 的 URL 不再需要 ?token=（面板 JS 能从 location.search
        //   读到控制台令牌，进而读取 /api/api-key）。
        if (fromData && !authorize(req)) {
          res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
          res.end('Forbidden');
          return;
        }
        // 2026-12-06（P2）：@data 不能只验“共享 token”，还要验请求来自哪个面板。
        // Electron 的主进程已用 frame URL 做同一绑定；这里是第二道防线，给
        // 会带 Referer 的浏览器/面板客户端兜底（面板 iframe 目前是 no-referrer，
        // 空 Referer 不能仅凭这一点拒绝，否则会打断现有面板）。
        if (fromData) {
          const refererId = panelIdFromUrl(req.headers.referer);
          if (refererId && refererId !== panelId) {
            res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
            res.end('Forbidden');
            return;
          }
        }
        const idOk = /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(panelId);
        let root = null;
        if (idOk && rest.length) {
          if (fromData) {
            root = path.join(DATA_DIR, 'plugin-data', panelId);
          } else {
            for (const base of [PLUGINS_DIR, SKILLS_DIR]) {
              const cand = path.join(base, panelId);
              try { if (fs.statSync(cand).isDirectory()) { root = cand; break; } } catch { /* 试下一个 */ }
            }
          }
        }
        // realpath 一把过：既确认存在，又消掉符号链接
        let realRoot = null;
        let realFile = null;
        if (root) {
          try {
            realRoot = fs.realpathSync(root);
            realFile = fs.realpathSync(path.join(root, ...rest));
          } catch { /* 不存在 → 走下面 404 */ }
        }
        const inside = Boolean(realRoot && realFile)
          && (realFile === realRoot || realFile.startsWith(realRoot + path.sep));
        const panelType = inside ? PANEL_FILE_TYPES[path.extname(realFile).toLowerCase()] : null;
        if (!panelType) {
          res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
          res.end('Not Found');
          return;
        }
        // @data 是插件运行时数据，可能很大且经常变；只对静态面板文件做内存缓存，
        // 避免一个插件写几十 MB 的 JSON 后被缓存 300 份。@data 仍直接读盘。
        const file = readStaticFileCached(realFile, { cache: !fromData });
        if (!file) {
          res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
          res.end('Not Found');
          return;
        }
        const headers = {
          'content-type': panelType,
          'cache-control': 'no-cache',
          'content-length': String(file.data.length)
        };
        if (file.etag) headers.etag = file.etag;
        if (file.etag && ifNoneMatch(req, file.etag)) {
          res.writeHead(304, { etag: file.etag, 'cache-control': 'no-cache' });
          res.end();
          return;
        }
        if (panelType.startsWith('text/html')) {
          // CSP 由 panelCsp() 统一给出（见 src/skills/panel.js 的注释：
          // script-src 'self' 禁内联脚本、frame-ancestors 'self' 允许被设置弹窗嵌）。
          headers['content-security-policy'] = panelCsp();
          headers['x-content-type-options'] = 'nosniff';
          headers['referrer-policy'] = 'no-referrer';
        }
        res.writeHead(200, headers);
        res.end(file.data);
        return;
      }

      const fullPath = path.join(UI_DIR, ...clean);
      // 二次校验：解析后的路径必须仍在 UI_DIR 内
      const relCheck = path.relative(UI_DIR, fullPath);
      if (relCheck === '' || relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
        res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('Forbidden');
        return;
      }
      const file = readStaticFileCached(fullPath);
      if (!file) {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('Not Found');
        return;
      }
      const ext = path.extname(fullPath);
      const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.gif': 'image/gif', '.webp': 'image/webp', '.json': 'application/json; charset=utf-8', '.woff2': 'font/woff2' };
      const headers = {
        'content-type': types[ext] ?? 'application/octet-stream',
        'cache-control': 'no-cache',
        'content-length': String(file.data.length)
      };
      if (file.etag) headers.etag = file.etag;
      // 浏览器刷新/切页会带 If-None-Match；命中就直接 304，不再读盘/发 body。
      if (file.etag && ifNoneMatch(req, file.etag)) {
        res.writeHead(304, { etag: file.etag, 'cache-control': 'no-cache' });
        res.end();
        return;
      }
      if (ext === '.html') {
          // CSP 用 HTTP 头再声明一次：header 里的 frame-ancestors 才生效
          // （meta 版本会被浏览器忽略该指令），同时给不解析 meta 的场景兜底。
          // ⚠️ 口径必须与 index.html 的 meta 版本**逐条一致** —— 双份 CSP 是
          //    取交集执行的：2026-10-17 人机验证接入时只改了 meta、漏了这份头，
          //    script-src 少了 kondius.cn，结果 SDK 脚本被头拦死，滑块永远
          //    "加载失败"（界面出现脚本错误 toast 就是它）。改 meta 时务必同步这里。
          headers['content-security-policy'] = [
            "default-src 'self'",
            // 桌宠页（/desktop-pet/pet.html）要跑 Live2D：Cubism Core 是 WebAssembly，
            // 必须放行 wasm-unsafe-eval。**只对这一个路径**开口子 —— 注意它不等于
            // JavaScript 的 'unsafe-eval'（那条仍然全线禁止，PixiJS 用随包的
            // unsafe-eval 替代实现绕开 eval，见 ui/desktop-pet/vendor/）。
            clean.join('/') === 'desktop-pet/pet.html'
              ? "script-src 'self' 'wasm-unsafe-eval'"
              : "script-src 'self' https://kondius.cn https://o.alicdn.com",
            "style-src 'self' 'unsafe-inline'",
            "img-src 'self' data: blob: http: https:",
            "media-src 'self' data: blob:",
            "connect-src 'self' https://kondius.cn",
            "font-src 'self' data:",
            // ⚠️ 'self' 不能省（2026-10-18）：插件自带页面（表情库 viewer.html 等）
            //    是同源 http://127.0.0.1:port/plugin-panel/... 的 iframe，只写 https:
            //    会让「查看收藏的表情」等入口直接 ERR_BLOCKED_BY_CSP。
            //    与 ui/index.html 的 meta 版本必须逐条一致（双份 CSP 取交集）。
            "frame-src 'self' https:",
            "object-src 'none'",
            "base-uri 'none'",
            "form-action 'none'",
            "frame-ancestors 'none'"
          ].join('; ');
          headers['x-content-type-options'] = 'nosniff';
          headers['referrer-policy'] = 'no-referrer';
        }
      res.writeHead(200, headers);
      res.end(file.data);
      return;
    }

    res.writeHead(404);
    res.end();
  }

  // ── 启停 ──
  // DSH 自动导入已移除：模型目录改为在设置页手动维护（见 /api/providers 相关接口）。

  // ── 启停 ──
  async function listenOn(port) {
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      // R112：localhost 长连接下 Node 默认 keepAliveTimeout(5s) 比 Chromium 空闲
      // socket 复用窗口短 —— 服务端先关了 socket，渲染进程还拿它复用，触发
      // ERR_CONNECTION_RESET，前端表现为"Failed to fetch"（curl 是新连接不受影响）。
      // 这正是"长期运行后用量页/会话列表反复卡加载"的根因。把服务端保活时间抬到
      // Chromium 空闲超时之上，避免"服务端已关、客户端还在用"的半死 socket。
      server.keepAliveTimeout = 61000;
      server.headersTimeout = 65000;
      server.listen(port, '127.0.0.1', () => {
        server.off('error', reject);
        // P1（2026-11-16）：不再出现"空 token 全放行"。getConsoleToken()
        // 在首次取用时已自动生成并落盘，这里只记录令牌位置，不打印明文。
        const consoleToken = getConsoleToken();
        if (consoleToken) {
          logger.info?.('server', '控制台已启用令牌鉴权；令牌见设置页或 <DATA_DIR>/console-token');
        }
        resolve(port); // 必须把实际端口传回去，Electron 壳要用它加载页面
      });
    });
  }

  async function start() {
    obStopping = false;   // 2026-11-19（第十二轮 P3）：重开时解除 stop 置位的守护
    // ── 版本迁移（必须排在插件扫描之前）──────────────────────────────────
    // 为什么排第一：老用户升级后，旧版被删掉的插件目录可能还在（免安装覆盖路径
    // 只写新文件、不删旧文件），而 config.trustedPlugins 里指向它的引用也还在
    // —— 信任闸按目录名直接放行，残留插件就会照常加载、与新插件抢同名能力。
    // reloadSkills 读的正是这份 trustedPlugins，晚一步处理等于白做。
    // 同步、开销极小（几次 stat，最多写一次 config）；内部已逐项隔离失败。
    try {
      runUpgrades({ log });
    } catch (error) {
      log(`[upgrade] ⚠️ 迁移流程异常（不影响启动）：${error?.message ?? error}`);
    }

    // ── 启动顺序（2026-09-18 按耗时画像重排）────────────────────────────
    // 旧顺序的瓶颈：HTTP → 遥测 → Skill加载(串行import) → 协议端启动(最长20s等端口)
    //              → OneBot连接 → 就绪。Skill 与协议端互不依赖却串行，
    //             白白把两段等待加在一起。协议端改由用户自行运行后，启动路径只余
    //             HTTP → 遥测 → Skill 加载 → OneBot 连接。会话索引的磁盘对账
    //             （reconcileInBackground）
    //         在 HTTP 起来后就排上，不占启动关键路径。
    const basePort = Number(getConfig().server?.port) || 3210;
    // ── 粘性端口（2026-10-27，群友反馈"重启后壁纸消失"的根因之一）──────────
    // 控制台页面 origin = http://127.0.0.1:<实际端口>，渲染进程的 localStorage
    // （壁纸选择、界面本地状态）按 origin 隔离 —— 端口从 3210 漂到 3211 的那次
    // 启动，localStorage 就是全新的空库，壁纸选择随之"消失"。
    // 所以优先复用**上次实际监听**的端口（console-port 落盘值）：它背后挂着
    // 用户全部的界面本地状态。basePort 空闲时也不例外 —— 状态稳定比端口号
    // "归位"重要。（上次端口被占/没落过盘，才退回 basePort 起步的逐个试听。）
    let lastPort = 0;
    try { lastPort = Number(fs.readFileSync(path.join(DATA_DIR, 'console-port'), 'utf8').trim()) || 0; } catch { /* 首次启动/文件坏 */ }
    const portCandidates = [];
    if (lastPort >= 1024 && lastPort <= 65535) portCandidates.push(lastPort);
    for (let p = basePort; p < basePort + 10; p++) portCandidates.push(p);
    let port = null;
    let lastError = null;
    for (const p of [...new Set(portCandidates)]) {
      try {
        port = await listenOn(p);
        break;
      } catch (error) {
        lastError = error;
        if (error?.code !== 'EADDRINUSE') throw error;
      }
    }
    if (port == null) throw lastError ?? new Error('无法监听端口');

    // 实际端口落盘（收包人报告 P4）：多安装并存时 basePort 起步逐个 +10 试听，
    // 实际端口往往 ≠ config.server.port（配置里写 3210、实际在 3211）——
    // 外部脚本/运维无从得知。写到 <DATA_DIR>/console-port（一行数字），
    // 每次启动覆盖；故意**不**在退出时删除 —— 应用没起时脚本还能读到
    // "上次端口"作为猜测起点，比没有强。
    try {
      fs.writeFileSync(path.join(DATA_DIR, 'console-port'), String(port), 'utf8');
      log(`[api] 控制台实际端口 ${port} 已写入 ${path.join(DATA_DIR, 'console-port')}`);
    } catch (e) { log(`[api] ⚠️ 端口落盘失败（不影响使用）：${e?.message ?? e}`); }

    // P1：确保令牌已生成并落盘，再写一份独立文件供外部脚本/运维读取。
    // 顺序放在端口落盘之后 —— 二者常被脚本一起读（console-port + console-token）。
    writeConsoleTokenFile(getConsoleToken());

    // 匿名用量遥测：启动 90 秒后发第一次，之后每 6 小时一次；失败静默不影响使用
    startTelemetryLoop(log);

    // 会话索引后台对账：启动读的是毫秒级缓存，这里异步补扫磁盘修正差异
    // （缓存缺失的新文件/外部删除的文件）。不 await —— 不挡任何启动步骤。
    sessions.reconcileInBackground();

    // 用量预热：首次打开用量页的卡顿来自"冷 parse 全部会话文件 + 冷聚合"。
    // 启动后台先 collect，再算一份 7 天统计写进结果缓存 —— 用户点开用量页时
    // 直接命中 3 小时结果缓存，不再现场扫盘。两步都分片让步；不 await。
    collectUsageRows({ range: '7' })
      .then(() => buildUsageStats({ range: '7' }))
      .then((s) => log(`[usage] 统计已后台预热（${Number(s?.totals?.runs) || 0} 次运行）`))
      .catch((error) => log(`[usage] 后台预热失败（首次打开用量页时会现场重算）：${error?.message ?? error}`));

    const skillsReady = (async () => {
      try {
        const pluginResult = await reloadSkills({ reason: 'boot' });
        const okCount = pluginResult.loaded.length;
        const failCount = pluginResult.failed.length;
        if (okCount > 0) log(`[skill] 已加载 ${okCount} 个 Skill`);
        for (const f of pluginResult.failed) {
          log(`[skill] ❌ ${f.id || '(未知)'}：${f.error}`);
        }
        if (failCount > 0) log(`[skill] ${failCount} 个 Skill 加载失败`);

        const toolCount = orchestrator.refreshToolDefs();
        log(`[skill] 工具集已刷新：${toolCount} 个工具`);

        // 热重载日志：reloadSkills({reason:'boot'}) 里已经把 watcher 建好了
        // （默认开 config.extensions.hotReload，QQ_AGENT_DEV=1 可强制打开）
        if (pluginWatcher) {
          // 明确告知"落地的代码会被执行"，让用户知道这个行为的边界
          log('[skill] 热重载已启用：放入 plugins/ 或 skills/ 的目录会自动加载并执行'
            + '（要关闭请设 config.extensions.hotReload=false）');
        } else {
          log('[skill] 热重载未启用（config.extensions.hotReload=false）：改动后需重启');
        }
      } catch (error) {
        log('[skill] 加载失败:', error?.message ?? error);
      }
    })();

    // R81（BUG-10 轻量版）：出窗不死等 Skill 加载。
    // 原实现会等协议端就绪（最长 20 秒）才返回，而 main.js 是 core.start()
    // 完成后才 createWindow —— 那段时间用户连窗口都没有。协议端就绪只影响
    // OneBot 首连，而首连失败有现成兜底：connectLoop 退避重试 + 2 秒一次的
    // 端口就绪轮询（端口一通立即 reconnect）。所以启动关键路径只给 Skill
    // 加载留 5 秒宽限，到点继续，连接恢复交给轮询。
    const SKILL_GRACE_MS = 5000;
    let skillGraceTimer = null;
    const boundedSkillsReady = Promise.race([
      skillsReady,
      new Promise((resolve) => {
        skillGraceTimer = setTimeout(() => {
          log(`[skill] 初始化超过 ${SKILL_GRACE_MS / 1000} 秒，先继续打开控制台；插件加载仍在后台等待。`);
          resolve('skills-grace-timeout');
        }, SKILL_GRACE_MS);
      }),
    ]);
    await boundedSkillsReady;
    if (skillGraceTimer) clearTimeout(skillGraceTimer);

    // ── 协议端自动拉起（2026-10-27，R125）──────────────────────────────────
    // 只有用户显式勾了「随 QQ Agent 启动协议端」才走这里（默认关）：
    // 协议端仍是用户自己的程序，本软件只是替他按下"启动"，不代签任何协议。
    // 不 await —— SnowLuma 起来要几秒，启动关键路径不该等它；OneBot 有
    // connectLoop 退避重连 + 2 秒端口轮询兜底，端口一通就会自己连上。
    if (getConfig().protocol?.launcher?.autoLaunch === true) {
      protocolLauncher.launch({ auto: true })
        .then((r) => { if (!r.ok) log(`[protocol] 自动启动协议端失败：${r.error}`); })
        .catch((e) => log(`[protocol] 自动启动协议端异常：${e?.message ?? e}`));
    }

    await onebot.connect();

    // ── 首次启动自动读取协议端配置（2026-10-24）──────────────────────────────
    // 协议端自 10-23 起由用户自行安装，令牌是 SnowLuma 按账号随机生成的；让新用户
    // 从 WebUI 抄两串 43 位随机字符，是首次配置最容易卡死的一步（现象：端口通了但
    // 401，页面只会说"令牌不一致"，用户根本不知道该去哪找）。
    //
    // 只在**两个令牌都为空**时跑：这是"从没配过"的可靠信号；用户手填过任何一枚，
    // 就说明他会配，此时静默探测反而可能把对的值覆盖成错的。
    // 异步、不 await —— 探测要 spawn 一次 PowerShell（实测约 0.8 秒），不能挡住开窗。
    const shouldAutoFill = () => {
      const p = getConfig().protocol || {};
      return !String(p.accessToken || '').trim() && !String(p.httpAccessToken || '').trim();
    };
    let lastAutoFillAt = 0;
    const runAutoFill = async (why) => {
      lastAutoFillAt = Date.now();
      try {
        const r = await autoFillProtocol();
        if (r?.applied) log(`[onebot] ${why}：已自动读取协议端配置并重连（账号 ${r.uin || '未知'}）`);
        // skipped：多开守卫主动放弃（探测到的是别的实例的协议端）。必须原样说出
        // 原因 —— 否则会落到下面那条"与当前设置一致"，看着像一切正常。
        else if (r?.skipped) log(`[onebot] ${why}：${r.reason}`);
        else if (r?.found) log(`[onebot] ${why}：探测到协议端配置，与当前设置一致`);
        else log(`[onebot] ${why}：${r?.reason || '未找到协议端配置'}`);
      } catch (error) {
        // 探测是"锦上添花"：失败一律不影响连接，用户还能手动填
        log('[onebot] 自动读取协议端配置失败（已忽略）：', error?.message ?? error);
      }
    };
    if (shouldAutoFill()) setTimeout(() => void runAutoFill('首次启动'), 0);

    // 2026-11-19 修（第十二轮 P3）：onebot.js 定义了 onAuthError（注释明说"app.js 用它
    //   触发令牌轮换"），但全仓从未有人注册订阅者 —— HTTP 401 时 #notifyAuthError 遍历
    //   空 Set，注释承诺的"通知上层轮换"完全空转，令牌变更后机器人持续失声需人工介入。
    //   这里补上订阅：401 时以 force 模式重读协议端配置并 setEndpoint 重连；60 秒节流
    //   防止一次令牌错误触发 401 风暴反复 spawn 探测。失败一律不影响主流程。
    let lastAuthRotateAt = 0;
    // 同一 app 实例若被重复 start()，先退订上一次的回调，避免重复注册叠加。
    try { unsubscribeAuthError?.(); } catch { /* ignore */ }
    unsubscribeAuthError = onebot.onAuthError?.(() => {
      // 2026-11-27：时钟回拨安全。旧写法 `Date.now() - last < 60_000` 在
      // last 落到未来时恒真，401 会一直不触发令牌轮换（表现为持续失声）。
      if (withinWindow(lastAuthRotateAt, 60_000)) return;
      lastAuthRotateAt = Date.now();
      void (async () => {
        try {
          const r = await autoFillProtocol({ force: true });
          if (r?.applied) log('[onebot] HTTP 401：已重读协议端令牌并重连');
          else log(`[onebot] HTTP 401：令牌轮换未生效（${r?.reason || '未找到新令牌'}）`);
        } catch (error) {
          log('[onebot] HTTP 401 令牌轮换失败（已忽略）：', error?.message ?? error);
        }
      })();
    });

    // ── OneBot 端口就绪轮询（2026-09-19）────────────────────────────────────
    // WS 3001 只有「QQ 登录 → Hook 检出 → OneBot 实例拉起」后才监听。常见时序：
    // QQ Agent 先启动（此时 3001 未开）→ connectLoop 吃 ECONNREFUSED → 退避
    // 涨到 30 秒 → 用户在这中间扫码登录 → 3001 开了，但下一次重试可能还要等
    // 二十多秒，用户看到的就是"登录了半天连不上 / 重启就好了"。
    // 这里加一个主动轮询：每 2 秒探一次 WS 端口，端口一开立即触发重连（走
    // connectLoop 的代际互斥，不会产生并发连接）。已连接后轮询自动停止；
    // 断线（协议端重启等）时轮询自动恢复 —— 恢复延迟从"最多 30 秒"降到
    // "最多 2 秒 + 一次连接建立"。
    const obWsPort = protocolWsPort();
    // r92（R78-3）：边沿触发。原实现端口开着就每 2 秒无条件 reconnect()，而
    // reconnect 会清零 onebot 的指数退避 —— 端口已开但连接失败（如 token 未
    // 就绪）时，3s→6s→12s→24s→30s 的退避完全失效，被钉死在 2 秒一轮，
    // 协议端侧日志里全是永不收敛的 unauthorized 尝试。只在"关→开"的
    // 边沿触发一次重连，之后交给 onebot 自己的退避循环。
    let obPortWasOpen = false;
    // 2026-10-20（S4 补）：首轮探测只建立基线，不能当成"关→开"边沿。
    // 冷启动时进程已经是连接状态、obPortWasOpen 初值为 false，若不区分，
    // 第一次探测就会误判为"端口刚开"而白重连一次（还会清掉一次退避）。
    let obPortEdgePrimed = false;
    obPortPollTimer = setInterval(async () => {
      // 整段兜住异常（2026-10-17 加固）：这是个 async 定时器回调，里面抛出的异常
      // 没人 await → 变成 unhandledRejection。主进程那条兜底只记日志、**不退出**
      // （electron/main.js:243），所以一旦这里每 2 秒抛一次，用户看到的就是
      // "窗口还在、但什么都不工作"的半死状态，日志里刷满同一条。宁可单轮失败。
      try {
      // ── 2026-10-20（S4 修）：已连接时也要更新端口边沿状态 ─────────────────
      // 旧写法是 `if (onebot.connected) return;` —— obPortWasOpen 只在"未连接"
      // 分支里更新。若协议端在一个轮询周期内快速重启（端口关→开），而 QQ Agent 的
      // socket 还没收到 close（TCP 半开，connected 仍为 true），这次边沿就被永久
      // 吞掉，只能等 onebot 自己的退避（最长 30 秒）或 TCP 超时 —— 与下面注释承诺的
      // "恢复延迟最多 2 秒"不符。connected 时顺手探一次端口，成本是一次本机 connect。
      if (onebot.connected) {
        const stillOpen = await isPortOpen('127.0.0.1', obWsPort);
        // 2026-10-20（S4 补）：只是"把状态记下来"还不够 —— 记下来不等于处理了。
        // 端口关过一次又开（协议端重启 / 换端口前的短暂关闭），说明手里这条 socket
        // 连的已经是上一代进程，边沿必须在**这里**消费掉，否则要等 TCP 自己超时
        // 才发现断线。reconnect 内部有连接代际互斥（onebot.js:143），不会双连。
        // 2026-11-19（第十二轮 P3）：stop() 期间 clearInterval 中断不了已卡在 await 的
        //   在途回调；这里在 await 恢复后、reconnect 前复核停止标志，避免复活 WS。
        if (obStopping) return;
        if (obPortEdgePrimed && stillOpen && !obPortWasOpen) {
          // 协议端重启过（端口关→开）：旧 socket 连的已是上一代进程，立即重连
          // （reconnect 内部有连接代际互斥，不会双连）。
          onebot.reconnect();
        }
        obPortWasOpen = stillOpen;
        obPortEdgePrimed = true;
        return;
      }
      // 注：曾经在这里做「selfId 自动学习 botQQ」，已移除（2026-10-15 三次调整）——
      // selfId 只是「当前占用 OneBot 端口的账号」，双号在线时会抓到个人号（实测
      // 个人号被学成了机器人）。botQQ 现在只有两个可靠来源：
      //   ① 用户在页面「注入目标」显式输入/点选；
      //   ② QQ Agent 自己启动的 QQ 注入成功后，把 probe-login 读到的 uin 记下来
      //     （协议端自行管理账号注入）。
      const open = await isPortOpen('127.0.0.1', obWsPort);
      if (obStopping) return;   // 2026-11-19（第十二轮 P3）：同上，await 恢复后复核停止标志
      obPortEdgePrimed = true;   // 未连接分支自己就在处理边沿，从此开始按边沿判定
      if (open && !obPortWasOpen && !onebot.connected) {
        // 端口从关到开：协议端就绪（QQ 登录完成 / 协议端刚拉起）。
        // 若这时还没配令牌（典型时序：先开 Agent，再去装/登录 SnowLuma），先试一次
        // 自动读取 —— 否则只会拿空令牌去撞 401，撞到用户自己去翻配置为止。
        // 30 秒冷却：协议端反复重启时，别每次都 spawn 一遍 PowerShell。
        // 2026-11-27：用 withinWindow，未来时间戳不阻塞自动读取。
        if (shouldAutoFill() && !withinWindow(lastAutoFillAt, 30000)) {
          // 探测成功会自己走 setEndpoint → reconnect；失败时下面这条 reconnect
          // 负责恢复，两条路径都有连接代际互斥兜底，不会双连。
          void runAutoFill('检测到协议端启动');
        }
        // 立即重连（reconnect 会重置退避，秒级恢复）。
        onebot.reconnect();
      }
      obPortWasOpen = open;
      } catch (error) {
        try { log('[onebot] 端口轮询异常（已忽略，2 秒后继续）:', error?.message ?? error); } catch { /* ignore */ }
      }
    }, 2000);
    obPortPollTimer.unref?.();

    // ── WS 就绪后的账号信息兜底（2026-09-19）
    // 协议端重启/换号后，QQ Agent 侧的 WS 可能先于 OneBot 实例完全就绪连上，
    // open 时的 get_login_info 失败 → selfInfo 恒空 → UI"检测不到账号"。
    // onebot.js 里已有 15 秒延迟补拉；这里再挂一道 45 秒后的终检：
    // 连着但仍没有 selfInfo 就强制补一次并广播状态（长期运行的兜底，幂等）。
    setTimeout(() => {
      if (!onebot.connected || onebot.selfInfo) return;
      // 2026-11-29 修（ASYNC-1）：get_login_info 在途期间用户可能切号/换端点，
      // reconnect() 会清空 selfInfo 并换掉 socket（连接身份换代）。旧连接的查询结果
      // 若在此刻回填，会覆盖新连接的空 selfInfo 并广播 connected:true，导致
      // @判定 / 自消息过滤 / 状态接口全用错账号。与 onebot.js:#refreshSelfInfoLater()
      // 同口径：记录 socket 代际，await 后复核，换代即放弃。
      const sock = onebot.socket;
      onebot.call('get_login_info').then((info) => {
        if (!onebot.connected) return;                    // 断线
        if (onebot.socket !== sock) return;               // 连接已换代（切号/换端点）
        if (onebot.selfInfo) return;                      // 新连接已拿到身份，不覆盖
        if (info) {
          onebot.selfInfo = info;
          emit('onebot-status', { connected: true, everConnected: true, error: '' });
          log('[onebot] 账号信息延迟恢复成功');
        }
      }).catch(() => { /* 仍失败：连接层已尽力，UI 状态如实反映 */ });
    }, 45_000).unref?.();
    if (getConfig().proactive?.enabled) orchestrator.startProactiveLoop();
    orchestrator.startReminderLoop();   // 提醒（闹钟）调度：到点往群里发提醒
    log(`控制台已就绪：http://127.0.0.1:${port}`);

    // ── 数据目录维护：重复的损坏隔离副本（2026-12-05）────────────────────
    // 历史上坏文件会被反复隔离成 `.corrupt-*`，但没人清理；实测一台机器 58 个
    // 副本 / 215MB，其中大量是完全相同的重复份。这里只删“同原文件 + 同 sha256”
    // 的旧副本（保留最新一份），不碰有效文件，也不碰内容不同的隔离文件。
    // 延迟 12 秒：避开启动高峰；10 分钟内的文件不处理，避开正在写入的窗口。
    if (dataJanitorTimer) clearTimeout(dataJanitorTimer);
    dataJanitorTimer = setTimeout(() => {
      dataJanitorTimer = null;
      try {
        dedupeCorruptBackups({ log });
      } catch (error) {
        log(`[data] 清理重复损坏备份失败（已忽略）：${error?.message ?? error}`);
      }
    }, 12_000);
    dataJanitorTimer.unref?.();

    // ── 数据盘空间巡检（2026-10-16 外部审查 #9）──────────────────────────
    // 应用本体原来没有任何磁盘满处理：写不进去时只会看到一串次级错误，真正的
    // "盘满了"反而不见。这里启动时查一次 + 每小时一次，水位过低就记警告/错误；
    // critical 档另由 image-cache.js 的 enabled() 停止写入（见 disk-space.js）。
    const diskCheck = () => {
      // 同步定时器回调**必须**自己兜异常（2026-10-17 加固）：这里抛出去没有任何
      // try/catch 能接住，直接变成 uncaughtException → 主进程弹窗后 app.exit(1)。
      // diskPressure() 内部要 statfs / 查盘，权限、卷被卸载、网络盘掉线都可能抛 ——
      // 「磁盘巡检失败」绝不该等于「整个程序退出」。
      try {
        const level = diskPressure();
        if (level === 'ok') return;
        const text = diskPressureText();
        if (level === 'critical') log(`[disk] 🔴 ${text} —— 已暂停图片缓存写入，请清理空间`);
        else log(`[disk] 🟡 ${text} —— 建议清理（图片缓存 TTL 3 天 + 总量闸 2GB）`);
      } catch (error) {
        // 同上：catch 里也不许再抛（log 失败 → 这里的抛出就是 uncaughtException）
        try { log(`[disk] 磁盘巡检异常（已忽略，不影响运行）: ${error?.message ?? error}`); } catch { /* ignore */ }
      }
    };
    diskCheck();
    // 注意：赋值给外层 let，不能用 const（会遮蔽，stop() 里的 clearInterval 永远清不到）
    diskPatrolTimer = setInterval(diskCheck, 60 * 60 * 1000);
    diskPatrolTimer.unref?.();
    log(`OneBot 协议端: ws=${getConfig().protocol?.wsUrl} http=${getConfig().protocol?.httpUrl}`);
    log(`模型: ${getConfig().api.model || '（未设置，请在设置里选择）'} @ ${getConfig().api.baseUrl}`);
    return port;
  }

  // ── Skill 重扫：UI「刷新」按钮的唯一后端入口 ──────────────────────────
  // 之前「刷新」只重读内存注册表（GET /api/skills），不碰磁盘 —— watcher 丢事件
  // （目录删除重建后 fs.watch 句柄失效、网络盘、杀毒软件）时，点多少次刷新都
  // 看不到新插件。这里把"重扫磁盘 + 激活 + 刷工具 + 重建 watcher"做成一个
  // 幂等函数，启动流程和手动重扫共用，行为完全一致。
  async function reloadSkills({ reason = 'manual', result: preloaded = null } = {}) {
    const myGen = skillsGen;
    // ── 批量加载静默期（2026-10-23）───────────────────────────────────────
    // loadSkillRoot 是**串行**加载（并行 import 时两个 Skill 抢同一 id 顺序不
    // 确定），而每个插件的 setup() 在 import 期间就把工具注册进表。于是 N 个
    // 带工具的插件会产生 N 次工具集增长：35 → 38 → 41 → 44 …
    // 群聊活跃时每一级增长都可能被某个请求看到 = 一次 17k 全价重算。
    // "新加插件后缓存爆炸"就是这个 —— 不是插件让前缀变大，是中间态被看见了。
    //
    // 包进 batch 后：中间态一律沿用旧集合，endToolsetBatch() 把所有桶标脏，
    // 下一次请求立即按最终集合重建基线。N 次折叠成 1 次，且"装完就能用"
    // 的体验不变（延迟上限 = 一次重扫耗时）。
    beginToolsetBatch();
    try {
      // r92：watcher 的 runReload 已经 loadPlugins 过一遍（它的 result 通过
      // onReload 传进来）—— 原实现这里无视入参再 loadPlugins 一遍，每个插件的
      // setup() 实跑两遍（import(url?t=) 两次）：日志洪水、插件副作用双跑
      // （计时器/计数/通知）、工具集反复重建导致系统提示重建 → 前缀缓存断裂 ×N。
      // 手动/接口入口没有预载结果，照常全量扫。
      const result = preloaded || await loadPlugins({ log });
      // 2026-11-28 修（P2）：loadPlugins 期间若 stop() 已执行（disposeAll 已跑），
      //   这里再 registerHarness/activate 会把刚停掉的插件重新拉起来，留下计时器和
      //   关停后的写盘。仅靠文件尾部的 watcher 检查太晚。
      if (myGen !== skillsGen) return result;
      // 内置工具链（自检/修复/锻造台/开发工单）：不走插件目录，由核心直接注册。
      // 放在 loadPlugins 之后、激活循环之前 —— 它同样需要参与 activate 与工具刷新。
      try { registerHarness({ skillManager, log }); } catch (error) { log(`[harness] 注册失败：${error?.message ?? error}`); }
      for (const st of skillManager.list()) {
        if (myGen !== skillsGen) return result;
        if (st.enabled && st.loaded) {
          try {
            // schedule 等需要后台 ticker 的扩展要拿到核心 reminders/sender；
            // 只在工具 ctx 里注入会让它们重启后永远不启动。
            skillManager.activate(st.id, { reminders, sender });
          } catch (error) { log(`[skill] 激活 ${st.id} 失败：${error?.message ?? error}`); }
        }
      }
      try { orchestrator.refreshToolDefs(); } catch { /* 刷新失败不影响主流程 */ }

      // watcher 自愈：fs.watch 监听的目录被删除再重建后收不到任何事件，
      // 这里关掉旧的重新建。热重载关闭时保持关闭（尊重用户配置）。
      const hotReloadOn = process.env.QQ_AGENT_DEV === '1'
        || getConfig().extensions?.hotReload !== false;
      try { pluginWatcher?.close?.(); } catch { /* ignore */ }
      pluginWatcher = null;
      // 2026-11-24 修（P3）：stop() 若在本轮 await 期间发生过，不再新建 watcher。
      if (myGen !== skillsGen) return result;
      if (hotReloadOn) {
        // r92：新 watcher 继承一段静默期 —— 原实现重建后 quietUntil=0，而重扫
        // 自己会 import/触碰 skill 目录里的文件，晚到的事件会立刻再触发一轮
        // 全量重扫（旧 watcher 花 2.5s 建的静默期随 close 一起作废）。
        pluginWatcher = watchPlugins({ log, quietMs: 2500, onReload: (r) => reloadSkills({ reason: 'watch', result: r }) });
      }

      if (reason !== 'boot') {
        log(`[skill] 重扫完成（${reason}）：${result.loaded.length} 成功，${result.failed.length} 失败`
          + (result.pruned?.length ? `，卸载 ${result.pruned.length} 个已删除的 Skill` : ''));
        emit('status', { configUpdated: true });
      }
      return result;
    } finally {
      // 必须放 finally：加载中途抛异常时也要放开静默期，否则工具集永久冻结
      // （虽然 tool-registry 里还有 30s 超时兜底，但那是最后一道保险）。
      const released = endToolsetBatch();
      // absorbed = 本轮扫描被折叠掉的中间变化次数，每一次原本都是一次
      // 全前缀重算（实测 17k tok）。这条日志是"装插件到底省了几次击穿"的凭据。
      if (released && released.absorbed > 0) {
        log(`[tools-batch] 重扫结束：折叠 ${released.absorbed} 次中间工具集变化`
          + `（原本各击穿一次前缀缓存），${released.scopes} 个会话桶待下次请求按最终集合生效`);
      }
    }
  }

  async function stop() {
    // 2026-11-19（第十二轮 P3）：最先置停止标志（在任何 await 之前）—— clearInterval
    //   不会中断已卡在 await 的轮询回调，靠这个标志让它们恢复后放弃 reconnect。
    obStopping = true;
    // 退订 HTTP 401 令牌轮换回调（第十二轮 P3）：退出后不再触发探测/重连。
    try { unsubscribeAuthError?.(); } catch { /* ignore */ }
    unsubscribeAuthError = null;
    // 启动组合资源（0.4.9.3）：先让覆盖层组件停掉自己登记的定时器/订阅/句柄。
    // 放在**最前面** —— 组件清理时可能还要访问 onebot / store，这些此时都还活着。
    // 清理失败绝不能阻断退出路径（单实例锁必须释放），所以整段包起来只记日志。
    try {
      await lifecycle.close();
    } catch (error) {
      log?.(`[composition] 资源清理失败：${error?.message ?? error}`);
    }
    // 先停掉热重载 watcher：否则 stop() 之后文件变动仍会触发重载 + 广播
    // 2026-11-24：递增代次，阻止在途的 boot reloadSkills 事后新建 watcher。
    skillsGen += 1;
    try { pluginWatcher?.close?.(); } catch { /* ignore */ }
    pluginWatcher = null;
    // r92：退订本次 createApp 挂的日志监听器（见上方 onLog 注释）
    try { unsubscribeAppLog?.(); } catch { /* ignore */ }
    unsubscribeAppLog = null;
    await orchestrator.abortAll();
    orchestrator.stopReminderLoop();
    // 主动发言循环也要停（2026-09-26 补）：此前只停了 reminderLoop，
    // proactiveTimer 在 stop() 后仍会继续 tick，headless 下进程不死就一直调度。
    try { orchestrator.stopProactiveLoop(); } catch { /* ignore */ }
    // 回收全部 Skill 实例：插件自己的 setInterval/落盘定时器（health-system
    // 的状态衰减等）此前从不 dispose —— 句柄泄漏 + 退出窗口可能写坏数据文件。
    try { skillManager.disposeAll({ reason: 'shutdown' }); } catch { /* ignore */ }
    if (communitySyncTimer) clearInterval(communitySyncTimer);
    try { cacheWarm?.stop?.(); } catch { /* ignore */ }
    if (obPortPollTimer) clearInterval(obPortPollTimer);
    if (diskPatrolTimer) clearInterval(diskPatrolTimer);
    if (dataJanitorTimer) clearTimeout(dataJanitorTimer);
    dataJanitorTimer = null;
    // 退出前停掉遥测与价格表轮询（2026-09-25 补）：headless 模式 stop() 后进程若
    // 继续存活，这两个定时器会照常发起网络请求。
    try { stopTelemetryLoop(); } catch { /* ignore */ }
    try { stopPriceFeed(); } catch { /* ignore */ }
    // 索引缓存立刻落盘：正常运行中靠防抖（5s），退出前必须写一次，
    // 否则最后的会话变动丢失、下次启动要靠后台对账补（慢路径）
    sessions.flushIndexCache();
    // 消息存档的延迟落盘也要立刻兑现（报告3 M5）：saveChat 现在按会话节流 1s，
    // 退出前不 flush 就会丢掉"刚看到消息就关程序"那最后几百毫秒的聊天记录。
    try { store.flushPendingSaves(); } catch { /* 退出路径上不再抛 */ }
    // 关闭所有 SSE 长连接，避免 server.close() 一直等它们
    for (const c of [...sseClients]) {
      try { c.end(); } catch { /* ignore */ }
    }
    sseClients.clear();
    onebot.close();
    // 协议端进程（2026-10-27）：只回收**本软件拉起的**那个 —— 用户自己开的窗口
    // 不动。必须停：stdout 管道随主进程断开，留着它就成了"看不见日志的孤儿进程"，
    // 下次启动还会占着 3001 端口，表现为"连上了旧实例"。
    try { protocolLauncher.dispose(); } catch { /* 退出路径上不再抛 */ }
    server.close();
    // 便携 QQ：默认保留运行（避免误杀用户登录态），如需清理可在 UI 手动关闭
    // try { await stopPortableQQ(); } catch { /* ignore */ }
    // 释放单实例锁（下次启动才能再抢到）
    releaseInstanceLock();
  }

  return {
    server, onebot, store, memory, sender, sessions, orchestrator, start, stop, emit, getConfig, updateConfig, getRendererAuthToken: () => rendererAuthToken, launchPortableQQ, stopPortableQQ, qqPortableStatus, reloadSkills,
    // 协议端托管句柄：自愈重启/未捕获异常走 app.exit() 时不会经过 app.stop()，
    // 主进程需要显式 dispose，避免把 SnowLuma 留成占端口的孤儿进程。
    protocolLauncher,
    // 启动组合生命周期（0.4.9.3）：外部也能登记清理函数，或检查 signal
    lifecycle,
    // 2026-10-24：桌宠宿主（electron/desktop-pet.js）要反向调用这三个，但一直
    // 没有挂在返回值上 —— 主进程侧 `core?.xxx?.()` 全是 undefined，
    // 于是「模型已加载」上报、角色预览、动作预览、屏幕观察、今日用量卡片、开发工单
    // 全部静默失效，表现为桌面上的角色好好的、控制台永远停在"正在加载"。
    // bindHost 是幂等的，这里多一条从 reconcileService 来的绑定不会重复。
    getDesktopPetService, getUsageToday, devApi,
    // 2026-10-24：双击桌宠的第二个落点 —— 一对一私聊（文字 + 表情包）。
    // 同样走闭包延迟取值：core 建好之前主进程拿到的是 null，窗口自己会退回"不可用"。
    chatApi
  };
}