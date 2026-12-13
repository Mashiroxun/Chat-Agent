// 前缀缓存保活（2026-09-20）。
//
// ── 为什么需要它（全部基于实测，不是推测）──────────────────────────────
// 用户的会话存档里，每个会话的「第 1 次调用」只有约 36% 命中缓存，
// 而同一会话第 2 次调用就有 97%+。用真实系统提示 + 真实工具集直连实测复现：
//
//     只带 tools 的第 1 次调用：prompt=6832  cached=2688  (39.3%)
//     带 tools 的第 2 次调用：  prompt=6833  cached=6656  (97.4%)
//
// 也就是说：「工具 schema + 系统提示」这段前缀（约 6600 token）本身是
// 跨会话字节一致的，但服务商要**先有请求写过它**才会命中。用户的实际会话
// 大多是"被叫一次、回一句就结束"，于是每个新会话都在为这段前缀付全价。
//
// ── 做法 ──────────────────────────────────────────────────────────────
// 后台按固定间隔发一次**与真实调用前缀完全相同**、尾部极短的请求：
//   messages = [ { role:'system', content: <真实系统提示> } ,
//                { role:'user',   content: '.' } ]
//   tools    = <与真实调用完全相同的工具集>
// 这样服务商就把这段前缀缓存住；此后任何新会话的第一次调用都能命中。
//
// ── 与真实调用的前缀必须"字节一致" ────────────────────────────────────
// 这是本模块唯一的正确性要求，也是最容易写错的地方：
//   · 系统提示必须用与 orchestrator 相同的入参构造（同一 buildSystemPrompt）
//   · 工具集必须用与 orchestrator 相同的可用性过滤（同一 getToolAvailability）
//   · 任何顺序/字段差异都会让保活白做（缓存写的是另一段前缀）
// 所以下面直接复用 core 的构造函数，不另写一份。
//
// ── 不消耗 Conversation 额度 ─────────────────────────────────────────
// 保活请求**不经过 orchestrator**，因此：
//   · 不创建会话、不写 data/sessions、不进用量统计（用量页不会凭空多出记录）
//   · 不经过 sender，不可能误发消息
//   · 失败只记一行日志，绝不影响主流程
import fs from 'node:fs';
import path from 'node:path';
import { getConfig, personaForChat, DATA_DIR } from './config.js';
import { elapsedSince, withinWindow, expiredSince } from './elapsed.js';
import { buildSystemPrompt } from './prompt.js';
import { buildToolDefs, toOpenAiTools } from './tools.js';
import { getToolAvailability } from './tool-registry.js';
import { skillManager } from './skills/manager.js';
import { chatCompletion, addUsage, emptyUsage } from './llm.js';
import { effectiveVisionEnabled } from './vision-scan.js';
import { logger } from './logger.js';

/** 保活用的会话上下文。取值只需保证"与真实调用同构"，不需要真实存在。 */
function warmContext() {
  const cfg = getConfig();
  // 与 orchestrator 同一个判定入口：主模型看不了图时，还要看识图模型填没填（R135）
  const visionEnabled = effectiveVisionEnabled(cfg);
  return {
    // 用私聊形态：真实调用里私聊没有 chatName，群聊才有；
    // 而 chatName 不进系统提示（实测三个会话的系统提示字节一致），所以两者等价。
    chatKey: 'private:0-warm',
    kind: 'private',
    chatId: '0',
    chatName: '',
    model: cfg.api?.model || '',
    provider: cfg.api?.provider || '',
    visionEnabled,
    searchEnabled: cfg.webSearch?.enabled !== false,
    proactive: false,
    sessionId: 'cache-warm'
  };
}

/**
 * 最近一次**真实运行**实际发送的 system prompt。
 *
 * 为什么要记这个（2026-09-20，一次真实的保活失效事故）：
 *   保活原先是"自己重新构造一份 system prompt"。这看起来等价，实际不等价 ——
 *   插件可以有自己的运行时状态，构造结果会随探测进度变化。实测到的例子：
 *   video-frames 的 available() 是「首次乐观放行 + 后台探测 ffmpeg」，
 *   于是启动后 20 秒的保活请求**多注入了一段「视频理解」**，
 *   而 3 分钟后真实调用的探测已完成（本机没装 ffmpeg）→ 那一段消失。
 *   两者前缀差一段 → 缓存白写，保活完全无效。
 *
 * 这种事无法靠"把构造参数写对"来根治：任何插件都可能引入类似的时间相关状态。
 * 所以改为**采集真实值**：orchestrator 每次运行把实际发出去的 system prompt
 * 记在这里，保活直接复用它。这样"逐字节一致"由构造保证，而不是靠约定。
 */
let lastRealSystemPrompt = '';
let lastRealToolsJson = '';
// 2026-11-19：最近一次真实调用属于哪个群。noteContextTier 在"档位变化"时会
// 安排一次预热；如果这次预热复用 lastRealBody，而它其实是另一个群的 body，
// 就会把别人的历史写进缓存（白暖，还可能挤掉真正要暖的形状）。记下 chatKey，
// 只有同一个群才允许复用 lastRealBody。
let lastRealChatKey = '';
// 2026-11-19：最近见过的 system 形状（最多 4 个）。默认所有人设共用同一份
// system prompt，这里只有 1 条；只有用户给某个群设了 systemPromptOverride
// 才会出现多条。后台保活如果只看 lastRealSystemPrompt 单槽，就只会暖最后
// 说话的那个群，另一个群的 10k 前缀空闲后会冷掉 —— tick 里会用这个表补暖。
const recentShapes = new Map();   // shapeKey -> { system, tools, at }
const MAX_RECENT_SHAPES = 4;
function rememberShape(systemPrompt, tools) {
  if (typeof systemPrompt !== 'string' || !systemPrompt) return;
  const key = shapeKeyOfSystem(systemPrompt);
  if (!key) return;
  const prev = recentShapes.get(key);
  recentShapes.set(key, {
    system: systemPrompt,
    tools: Array.isArray(tools) ? tools : (prev?.tools || null),
    at: Date.now()
  });
  while (recentShapes.size > MAX_RECENT_SHAPES) {
    recentShapes.delete(recentShapes.keys().next().value);
  }
}
// 真实调用**实际发出**的完整请求体与端点（含账号池挑的 baseUrl、专用模型等）。
// 预热必须原样复用它们 —— 自己重造 body 会打到别的端点/模型，缓存键不同，
// 缓存写进别处，真实调用读不到（实测就是这个现象）。
let lastRealBody = null;
let lastRealBodyApi = null;

/**
 * 采集真实调用实际发出的请求（body + 端点）。由 orchestrator 调用。
 *
 * 为什么必须连同 api 一起存：账号池（llm.endpoint-pick）会给**每次真实请求**
 * 重新挑端点，专用模型逻辑也可能换模型。若预热自己拼 body 或换端点，
 * 缓存键就与真实调用不同 —— 缓存写进了别处，真实调用读不到。
 * @param {{body:object, api:object}} p
 */
export function captureRealBody({ body, api, chatKey = '' } = {}) {
  // 只克隆一次（2026-11-03）：原实现在这里做了两遍 JSON 往返 —— 一遍给
  // lastRealBody、一遍给返回值，同一个 body 序列化+反序列化两次。
  // body 里带着 23 个工具定义，单次几十到上百 KB，而这条路径**每次真实调用都走**。
  // 改用 structuredClone（V8 原生，比 JSON 往返快 2~3 倍，且能保留 undefined）。
  // 共享同一个快照是安全的：调用方 warmBeforeRealCall 内部还会再拷一份才改字段。
  const usable = Boolean(body && Array.isArray(body.messages));
  let snapshot = null;
  if (usable) {
    try { snapshot = structuredClone(body); } catch { snapshot = null; }
  }
  try {
    if (snapshot) {
      lastRealBody = snapshot;
      // 2026-11-19：把 system/tools 与 body 一起原子更新。原来 system/tools 在
      // noteRealPrompt（更早）写、body 在这里写；两个会话并发时可能出现
      // 「A 的 body + B 的 system」—— 保活按这个组合去暖，写进的是错误形状。
      // body 本身就是最终发出的请求，system/tools 从它里面取才是同源。
      const sys = snapshot.messages[0]?.role === 'system' ? String(snapshot.messages[0].content || '') : '';
      if (sys) lastRealSystemPrompt = sys;
      if (Array.isArray(snapshot.tools)) lastRealToolsJson = JSON.stringify(snapshot.tools);
      if (sys) rememberShape(sys, snapshot.tools);
      if (chatKey) lastRealChatKey = String(chatKey);
    }
    if (api && api.baseUrl) lastRealBodyApi = { baseUrl: api.baseUrl, apiKey: api.apiKey, model: api.model };
  } catch { /* 采集失败不影响 */ }
  // 同时把这一份样本**交回给调用方**：lastRealBody 是模块级单槽，两个会话
  // 并发时（群里同时被叫到两次）后采集的会覆盖先采集的，先发的那次预热就会
  // 拿着**别人的 body** 去写缓存 —— 写完也是白写，真实调用照样打不中。
  // 实测症状正是"命中档位在 2688 与 6784 之间无规律跳变"。
  // 调用方拿着返回值直接交给 warmBeforeRealCall({ sample })，从此不再依赖单槽。
  return {
    body: snapshot,
    api: api && api.baseUrl ? { baseUrl: api.baseUrl, apiKey: api.apiKey, model: api.model } : null
  };
}

/**
 * 采集到新前缀后，多久补一次保活。
 *
 * 为什么需要它（2026-09-20 实测踩到）：
 *   保活循环的首次 tick 在启动后 20 秒，而那时**一次真实运行都还没发生**，
 *   按"没有真实样本就不发"的规则它直接跳过了；下一个 tick 却要等一整个
 *   interval（默认 60 分钟）。实测表现：启动后 10:35 的会话第 1 次调用命中
 *   仅 2688（35%），要等到真实调用自己把缓存写热才升到 6656（86%）。
 *   ——保活等于迟到了一小时，期间所有新会话都在付全价。
 *
 * 所以前缀一确定就尽快补一次：延迟 20 秒（避开这次运行自身的请求高峰），
 * 且同一前缀只补一次（避免每次运行都触发一次保活请求）。
 */
const EARLY_WARM_DELAY_MS = 20000;
let earlyWarmTimer = null;           // 已排期的 early-warm（同一时刻只排一个）
let cycleTick = null;           // 由 startCacheWarm 注入的 tick（未启动时为空）
// 前缀落盘节流（2026-11-28）：形状没变就别每条消息写一次盘。
let lastPersistedShapeKey = '';
let lastPersistedAt = 0;

/** 由 orchestrator 在每次运行开始时调用（见 src/orchestrator.js）。 */
export function noteRealPrompt({ systemPrompt, tools, chatKey = '' } = {}) {
  try {
    if (typeof systemPrompt === 'string' && systemPrompt) lastRealSystemPrompt = systemPrompt;
    if (Array.isArray(tools)) lastRealToolsJson = JSON.stringify(tools);
    lastRealChatKey = String(chatKey || '');
    rememberShape(systemPrompt, tools);
  } catch { return; /* 记不下来不影响主流程 */ }
  // 顺手落盘：下次启动时可以直接用它预热，不必等第一条消息。
  // 2026-11-28 修（审查 P3）：原来**每次真实运行**都同步重写一次 10KB 的
  // cache-warm-prefix.json —— 每条消息一次同步 IO。前缀只有形状变化时才值得
  // 落盘；内存态 lastRealSystemPrompt/lastRealToolsJson 始终是最新的，
  // 节流落盘只影响"进程被杀后启动预热用哪个前缀"，最多滞后 5 分钟，可接受。
  const shapeKey = `${String(lastRealSystemPrompt || '').length}:${String(lastRealToolsJson || '').length}`;
  // 2026-11-29：`Date.now() - lastPersistedAt` 在时钟回拨后为负，节流会一直不落盘。
  // elapsedSince 对未来时间戳返回 Infinity（视为早已过期），正常时间下与减法等价。
  if (shapeKey !== lastPersistedShapeKey || elapsedSince(lastPersistedAt) > 5 * 60000) {
    lastPersistedShapeKey = shapeKey;
    lastPersistedAt = Date.now();
    persistPrefix();
  }
  scheduleEarlyWarm();
  // 形状变化检测（R1/R2）：systemPrompt 或工具集变了 → 安排一次按新形状的预热。
  // ⚠️ 放在 scheduleEarlyWarm 之后：earlyWarm 是「尽快补一次」，本函数是
  //    「形状变了才补」。两者都走 warmOnce，靠各自的时间窗去重，不会重复发。
  noteShapeChange({ systemPrompt, tools });
}

// ── 前缀持久化（2026-09-20）─────────────────────────────────────────────
// 为什么需要：预热必须知道"这次调用会发什么前缀"。原先只能等本次运行构造完
// system prompt 才知道 —— 于是本会话的**第一次**调用永远赶不上预热
// （实测：11:12:17 第一次调用只命中 32%，而预热 11:12:34 才发出）。
// 把上次的前缀落盘，启动时就能先暖好，第一条消息的调用即可命中。
//
// 只存 system 文本与工具名（不存用户消息、不含聊天内容），且工具只靠名字重建
// 描述 —— 描述可能随时长变化，但 system+工具名足以覆盖绝大部分前缀 token。
const PREFIX_FILE = path.join(DATA_DIR, 'cache-warm-prefix.json');

function persistPrefix() {
  try {
    const names = [];
    try {
      for (const t of (lastRealToolsJson ? JSON.parse(lastRealToolsJson) : [])) {
        const n = t?.function?.name;
        if (n) names.push(n);
      }
    } catch { /* 忽略 */ }
    fs.mkdirSync(DATA_DIR, { recursive: true });
    // r92（R78-6）：临时名带 pid（理由同 config.js）
    const tmp = `${PREFIX_FILE}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({
      system: lastRealSystemPrompt,
      toolNames: names,
      savedAt: Date.now()
    }), 'utf8');
    fs.renameSync(tmp, PREFIX_FILE);
  } catch { /* 落盘失败不影响 */ }
}

/**
 * 按当前配置可用性过滤工具定义（2026-11-27 BUGHUNT-V2 BUG-C1）。
 * 落盘前缀重建与会话播种两条路径必须共用，否则一处漏过滤就会让预热请求
 * 带上真实调用永远不会发的工具（如默认关闭的 send_to），tools 段逐字节
 * 不一致 → 预热白做、首条真实调用掉档。
 */
function filteredToolDefs() {
  try {
    const c = warmContext();
    const tc = getConfig().tools || {};
    return buildToolDefs().filter((d) => getToolAvailability(d.id, {
      skills: skillManager,
      toolsCfg: tc,
      visionEnabled: c.visionEnabled,
      searchEnabled: c.searchEnabled,
      runtimeContext: c
    }).enabled);
  } catch {
    return buildToolDefs();
  }
}

/** 启动时载入上次的前缀。返回是否载入成功。 */
export function loadPersistedPrefix() {
  try {
    const d = JSON.parse(fs.readFileSync(PREFIX_FILE, 'utf8'));
    if (typeof d?.system === 'string' && d.system) {
      lastRealSystemPrompt = d.system;
      // 用名字从当前注册表重建 tools（描述按当前代码为准）
      const names = Array.isArray(d.toolNames) ? d.toolNames : [];
      if (names.length) {
        // C1：与 seedPrefixFromSessions 同口径做可用性过滤，只保留落盘名单里
        // 且当前仍然可用的工具（换配置后关闭的工具不再混进预热前缀）。
        const defs = filteredToolDefs().filter((x) => names.includes(x.id));
        lastRealToolsJson = JSON.stringify(toOpenAiTools(defs));
      }
      return true;
    }
  } catch { /* 首次运行没有这个文件 */ }
  return false;
}

/**
 * 从会话存档里"借"一份 system prompt 来播种前缀。
 *
 * 为什么需要（2026-09-20）：落盘文件只在**一次真实运行之后**才存在，
 * 于是"启动预热"在第一次安装/第一次重启后总是没有样本可预热 —— 而第一次调用
 * 恰恰是最需要它的那一次。会话存档里已经有真实发出去过的 systemPrompt，
 * 直接借来用即可打破这个循环。
 *
 * 只读 systemPrompt 字段（不含任何聊天内容），工具用当前注册表重建。
 * @returns {boolean} 是否播种成功
 */
export function seedPrefixFromSessions() {
  try {
    const dir = path.join(DATA_DIR, 'sessions');
    if (!fs.existsSync(dir)) return false;
    const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json'));
    if (!files.length) return false;
    // 取修改时间最新的几个里第一个带 systemPrompt 的
    const sorted = files
      .map((f) => ({ f, m: (() => { try { return fs.statSync(path.join(dir, f)).mtimeMs; } catch { return 0; } })() }))
      .sort((a, b) => b.m - a.m);
    for (const { f } of sorted.slice(0, 5)) {
      try {
        const s = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
        if (typeof s?.systemPrompt === 'string' && s.systemPrompt) {
          lastRealSystemPrompt = s.systemPrompt;
          // ⚠️ 工具必须跑**与真实调用相同的可用性过滤**，不能用全部工具：
          //    真实调用会排掉未开启的（例如 send_to 默认关），少一个工具就是
          //    另一段 tools 前缀 → 预热白做。这里复用 warmContext()，与
          //    buildWarmPayload 的回退分支同源。
          // 与 loadPersistedPrefix 共用同一份过滤实现（C1：杜绝两处口径漂移）
          lastRealToolsJson = JSON.stringify(toOpenAiTools(filteredToolDefs()));
          logger.info('cache-warm', `已从会话存档播种前缀（system ${s.systemPrompt.length} 字符，tools ${
            (() => { try { return JSON.parse(lastRealToolsJson).length; } catch { return '?'; } })()} 个）`);
          return true;
        }
      } catch { /* 坏文件跳过 */ }
    }
  } catch { /* 忽略 */ }
  return false;
}

/** 新前缀确定后尽快补一次保活（同一前缀只补一次，按前缀集合判重）。 */
function scheduleEarlyWarm() {
  if (typeof cycleTick !== 'function') return;          // 保活循环没启动
  if (!lastRealSystemPrompt) return;
  if (earlyWarmDone.has(lastRealSystemPrompt)) return;  // 这份前缀已经补过
  if (earlyWarmTimer) return;                            // 已排期，等它跑
  earlyWarmTimer = setTimeout(() => {
    earlyWarmTimer = null;
    // ⚠️ 只在**真的成功**之后才标记（2026-10-07 修）。
    //   原实现是先赋值 earlyWarmDoneFor = ... 再跑 cycleTick()，且成功后不清零：
    //   一旦这次预热因网络/Key 失效/网络抖动失败，这份前缀在**整个进程生命周期内**
    //   都不会再走 early warm（只剩 N 分钟一次的周期 tick）→ 缓存命中白白少一档，
    //   而日志上完全看不出"曾经失败过"。
    // ⚠️ 判重用 Set 而不是单槽（2026-10-21 修）：单槽在多群交替下永远"不等于
    //   上一份"，每个群都被反复 early-warm（日志里"已保活前缀"连轴转的元凶之一）。
    const forPrompt = lastRealSystemPrompt;
    Promise.resolve(cycleTick())
      .then((r) => {
        // 只有 tick 真正执行并返回 ok:true 才置位；busy/disabled 的 skipped
        // 结果必须允许下次前缀事件重试。
        if (r?.ok === true) {
          earlyWarmDone.add(forPrompt);
          if (earlyWarmDone.size > 64) earlyWarmDone.delete(earlyWarmDone.values().next().value);
        }
      })
      .catch(() => { /* 失败不置位 —— 下一次前缀事件还会再试 */ });
  }, EARLY_WARM_DELAY_MS);
  earlyWarmTimer.unref?.();
}

/** 供诊断/测试查看当前采集到的真实前缀。 */
export function peekRealPrompt() {
  return {
    hasSystem: Boolean(lastRealSystemPrompt),
    systemLen: lastRealSystemPrompt.length,
    hasTools: Boolean(lastRealToolsJson),
    toolsLen: lastRealToolsJson.length
  };
}

// ── 形状变化预热（R1 + R3 + T2 合并，2026-10-12）───────────────────────
//
// 背景：前缀缓存按「前缀逐字节比对」计费。有三类事件会让**下一枪**的前缀
// 与上一枪不同 —— 而保活缓存里存的还是「上一枪的形状」，于是必然错位一次：
//
//   R1 应用重启     ：systemPrompt / 工具集/段落顺序都可能随代码版本变
//   R2 工具集变化   ：加载/卸载扩展 → tools 数组变化（T1 已把影响收敛到扩展区，
//                     但扩展区本身仍变）
//   R3 上下文档变化 ：contextTier 从 1(读20条) 跳到 4(读80条) →
//                     【过去状态】窗口起点变 → 历史块整体错位
//
// 三者本质是**同一件事**：保活缓存的形状 ≠ 真实调用的形状。
// 所以合并成一个基础设施：**一旦检测到形状变化，立刻按「新形状」预热一次**。
//
// ⚠️ 所有状态都按形状（systemPrompt 哈希）分桶（2026-10-21 修）：
// 多群同时在线时，单槽状态会让群与群之间互相"顶"：A 群预热完，
// B 群一跑就算"形状变了"，A 群再跑又变一次 —— 实测每个群每来一条消息
// 都触发一次形状预热，既烧钱又给服务端并发限额添堵（日志里
// "形状变化预热完成"连轴转、保活开始报"请求太频繁了"）。
// 每个形状独立记：已预热指纹 / 上下文档档位 / 已 early-warm。
//
// ⚠️ 能力边界（必须诚实）：
//   预热时**不知道**下一条真实消息的内容（【本次唤醒】是新消息），
//   所以只能做到「system + tools + 历史窗口形状」一致，做不到逐字节一致。
//   收益是把 cached 从 3200(20%) 提到 system+tools 边界(~12.6k) 那一档，
//   而不是提到 96%。这是设计使然，不是实现缺陷。
//
// 形状指纹 = systemPrompt + 工具名序列 + 窗口起点。
// 任一变化 → 重预热。同一指纹只预热一次（避免每轮都发）。
const SHAPE_MAP_MAX = 128;              // 分桶 Map 的容量上限（超出抛最旧的）
const SHAPE_WARM_DELAY_MS = 3000;       // 略等一拍，让并发变化合并成一次预热
const warmedShapeByShape = new Map();   // shapeKey -> 上次预热成功的指纹
const tierByShape = new Map();          // shapeKey -> 最近一次已知的上下文档档位
// 2026-11-19：档位其实是**每个群**的（storeConfigForChat），而 systemPrompt 不含
// 群名/人设 —— 两个群共用同一个 shapeKey。只用 tierByShape 会让 A 群的档位覆盖
// B 群，pre-call 桶键里的档位分量变成"最后一个说话的群"。这里按 chatKey 再存一份。
const tierByChat = new Map();           // chatKey -> 该群最近一次档位
const earlyWarmDone = new Set();        // 已补过 early-warm 的 systemPrompt 原文
// shapeKey -> 上次**预热成功**的时刻。warmOnce 的统一去重窗口用它
// （见 warmOnce 里「同形状预热去重」一节：启动/保活/early/形状变化 四条路径
//  各自判重，曾导致同一 shape 8 秒内被暖 5 次，白占上游并发位）。
const lastWarmOkByShape = new Map();

/** 有界写入：Map 超容时抛掉最旧的一条（Map 保序，first 即最旧）。 */
function boundedMapSet(map, key, val) {
  if (!map.has(key) && map.size >= SHAPE_MAP_MAX) {
    const oldest = map.keys().next().value;
    map.delete(oldest);
  }
  map.set(key, val);
}

/** systemPrompt 的形状键（内容哈希）。同一群/systemPrompt 稳定（实测 78/78 字节相同）。 */
function shapeKeyOfSystem(systemPrompt) {
  return typeof systemPrompt === 'string' && systemPrompt ? strHash(systemPrompt) : '';
}

/** 滚动哈希（r92 ③ 抽出：systemPrompt 的内容也要参与指纹）。 */
function strHash(s) {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
  return (h >>> 0).toString(16);
}

/**
 * 计算当前前缀的形状指纹。
 * @param {{systemPrompt?:string, tools?:Array}} p
 * @returns {string}
 */
function shapeFingerprint(p) {
  const sys = typeof p?.systemPrompt === 'string' ? p.systemPrompt : lastRealSystemPrompt;
  let toolSig = '';
  try {
    const arr = Array.isArray(p?.tools) ? p.tools : (lastRealToolsJson ? JSON.parse(lastRealToolsJson) : []);
    toolSig = arr.map((t) => t?.function?.name || '').join(',');
  } catch { toolSig = ''; }
  // r92 ③：systemPrompt 的**内容**必须参与哈希。原实现只放了 sys.length ——
  // 注释写着"长度+内容哈希"，实际 sys 只有长度：systemPrompt 变了但长度恰好
  // 不变（改错别字、同长度换词）时指纹相同，变化检测不到。工具集那边
  // toolSig 是全量参与的，只有 system 这一路是空的。
  const s = `${sys.length}|${strHash(sys)}|${toolSig.length}|${toolSig}`;
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
  return `sys${sys.length}-tool${toolSig.length}-${(h >>> 0).toString(16)}`;
}

/**
 * 通知「前缀形状变了」，安排一次按新形状的预热。
 *
 * 调用点：
 *   · noteRealPrompt()        —— 每次真实运行后（覆盖 R1/R2/R3 全部场景）
 *   · 启动预热之后             —— 覆盖「启动即变」的 R1 场景
 *
 * 实现要点：**按形状分桶 + 延迟 + 去重**。
 *   · 延迟 3 秒：变化可能在几百毫秒内连续发生（如工具集刷新的同时上下文
 *     档也在变），合并成一次预热请求，省钱且避免互相驱逐。
 *   · 去重按**形状**判：同一形状"已预热指纹相同"或"已排队"就跳过。
 *     多群在线上这很关键 —— 单槽判重会让 A 群每来一条消息都算"形状变了"
 *     （因为 B 群刚改过），形状预热连轴转。
 */
export function noteShapeChange({ systemPrompt, tools, log = () => {}, force = false, shapeKey = '' } = {}) {
  if (getConfig().cacheWarm?.enabled !== true) return;
  const key = shapeKey || shapeKeyOfSystem(systemPrompt) || shapeKeyOfSystem(lastRealSystemPrompt);
  if (!key) return;
  if (systemPrompt) rememberShape(systemPrompt, tools);
  const fp = shapeFingerprint({ systemPrompt, tools });
  // r92 ①：force 跳过"形状没变"短路。noteContextTier 场景下 system/tools 都
  // 不传（回退到 lastReal*，必然等于上次预热所用的形状），不带 force 时这里
  // 永远 return —— "tier 变化触发一次预热"是**死路径**，功能从未生效过。
  if (warmedShapeByShape.get(key) === fp && !force) return;   // 这个形状没变，不用预热
  // r92 ②：同一形状同一指纹已排队就不重排。原实现每次调用都 clearTimeout +
  // 重设 3 秒，而"已预热"只在预热成功后才更新 —— "形状已变但还没预热"的
  // 窗口里，每次真实调用都会把定时器往后推：群消息间隔 < 3s 的活跃群
  // （恰恰是最该预热的场景）永远等不到触发。
  const queued = pendingShapeWarms.get(key);
  if (queued && queued.fp === fp && !force) return;
  pendingShapeWarms.set(key, { fp, systemPrompt, tools, log, force });
  // 2026-11-25 修（P2）：定时器是全局单个，但去重是按形状的 —— 不同形状交替
  // 出现时每次都 clearTimeout + 重排 3s，新形状持续以 <3s 间隔到来就永远不触发，
  // 队列里的形状迟迟不预热。给合并等待设总上限（最多 2×delay）：首个排队时间
  // 超过上限就立刻 flush，不再往后推。
  const nowMs = Date.now();
  if (!shapeWarmFirstQueuedAt) shapeWarmFirstQueuedAt = nowMs;
  const waited = nowMs - shapeWarmFirstQueuedAt;
  const delay = Math.max(0, Math.min(SHAPE_WARM_DELAY_MS, SHAPE_WARM_DELAY_MS * 2 - waited));
  if (shapeWarmTimer) clearTimeout(shapeWarmTimer);          // 合并同一批变化
  shapeWarmTimer = setTimeout(flushShapeWarms, delay);
  shapeWarmTimer.unref?.();
}

// 待预热的形状队列（shapeKey -> { fp, systemPrompt, tools, log }）+ 一个合并定时器。
const pendingShapeWarms = new Map();
let shapeWarmTimer = null;
let shapeWarmFirstQueuedAt = 0;   // 本批最早排队时间（限制合并等待总时长）

/**
 * 清空全部预热状态（测试用；也用于「切换模型 / 改了系统提示词后重新预热」）。
 *
 * 之前这五个 Map/Set 散在模块顶部，没有任何重置入口 —— 测试之间会互相污染
 * （上一个用例预热过的 shape，下一个用例直接命中缓存，行为看起来"不对"）。
 */
export function resetWarmState() {
  warmedShapeByShape.clear();
  tierByShape.clear();
  tierByChat.clear();
  recentShapes.clear();
  earlyWarmDone.clear();
  lastWarmOkByShape.clear();
  pendingShapeWarms.clear();
  if (shapeWarmTimer) {
    clearTimeout(shapeWarmTimer);
    shapeWarmTimer = null;
  }
  shapeWarmFirstQueuedAt = 0;
}

/** 预热状态的只读快照（诊断用：看现在缓存了多少形状）。 */
export function warmStateSnapshot() {
  return {
    warmed: warmedShapeByShape.size,
    tiers: tierByShape.size,
    tiersByChat: tierByChat.size,
    recentShapes: recentShapes.size,
    earlyDone: earlyWarmDone.size,
    lastOk: lastWarmOkByShape.size,
    pending: pendingShapeWarms.size,
    timerActive: shapeWarmTimer !== null,
  };
}

/** 3 秒到点：把这一批形状**各自**暖一次（串行，避免并发把服务端限额打满）。 */
async function flushShapeWarms() {
  shapeWarmTimer = null;
  shapeWarmFirstQueuedAt = 0;
  const entries = [...pendingShapeWarms.entries()];
  pendingShapeWarms.clear();
  for (const [key, e] of entries) {
    try {
      // 档位跳变（R3）走 force：指纹里**没有**历史窗口分量，档位变而指纹不变时
      // 不能按"形状没变"跳过 —— 要暖的正是新档位的历史块（真实 body 那条路）。
      if (!e.force && warmedShapeByShape.get(key) === e.fp) continue;
      // systemPrompt 传**这个形状自己的**：warmOnce 默认暖 lastRealBody（单槽，
      // 多群下可能是别人的），显式传入才能保证暖的是触发预热的那个群。
      // force 透传：档位跳变（R3）要暖的是新历史窗口，必须绕过 warmOnce 的同形状去重。
      const r = await warmOnce({
        log: e.log,
        systemPrompt: e.systemPrompt || lastRealSystemPrompt,
        tools: e.tools,
        force: Boolean(e.force)
      });
      if (r?.ok !== false) {
        boundedMapSet(warmedShapeByShape, key, e.fp);
        if (r?.dedup) logger.info('cache-warm', `形状变化预热跳过（${r.reason}）`);
        else logger.info('cache-warm', `形状变化预热完成（${r.prompt} tok，命中 ${r.cached}）`);
      }
      // 失败不置位：下一次形状事件还会再试（与 early-warm 的教训一致）。
    } catch { /* 单形状失败不影响同批其他形状 */ }
  }
}

/**
 * 通知「上下文档（历史窗口）变了」。
 *
 * R3 专用：tier 从 1→4 时【过去状态】窗口起点变化，system+tools 形状其实没变
 * （所以 shapeFingerprint 认不出来），但历史块要重写。这里独立记录 tier，
 * 变化时也触发一次预热。
 *
 * ⚠️ 档位按形状分桶记（2026-10-21 修）：lastTier 曾是单槽，多群交替调用时
 * 它每秒都在"变"——每个群都被误判成档位跳变，noteShapeChange 被反复触发
 * （日志里"上下文档变化（4）/（3）"每几秒一对就是这么来的）。现在 key 由
 * 调用方传入该次运行的 systemPrompt（orchestrator 侧有现成的），
 * 只有**这个群自己的**档位真的变了才触发。
 *
 * 注：真实调用的 messages 里含具体历史内容，预热无法逐字节复刻 —— 这里能做到
 * 的是"把 system+tools 段写热 + 让历史块的**起点**与真实调用一致"，
 * 收益有限但成本也低（复用同一条 shape 预热链路）。
 */
export function noteContextTier(tier, { log = () => {}, systemPrompt = '', chatKey = '' } = {}) {
  if (getConfig().cacheWarm?.enabled !== true) return;
  const key = shapeKeyOfSystem(systemPrompt) || shapeKeyOfSystem(lastRealSystemPrompt);
  if (!key) return;
  const t = tier === null || tier === undefined ? null : Number(tier);
  // 2026-11-19：档位是**每个群**的（storeConfigForChat），而 systemPrompt 不含
  // 群名/人设 → 两个群共用一个 shapeKey。优先按 chatKey 记录；没有 chatKey
  // （旧调用/测试）才退回按 shape 记录，保持兼容。
  const chat = String(chatKey || '');
  const store = chat ? tierByChat : tierByShape;
  const storeKey = chat || key;
  if (store.get(storeKey) === t) return;
  const first = !store.has(storeKey);   // 第一次见：只记录（启动预热已覆盖）
  boundedMapSet(store, storeKey, t);
  if (first) return;
  // 2026-11-19：档位变化的预热会复用 lastRealBody（含历史窗口）。如果最近一次
  // 真实请求是另一个群的，复用就会把别人的历史写进缓存 —— 跳过，让本群下一次
  // 真实调用自己把缓存写热。
  if (chat && lastRealChatKey && lastRealChatKey !== chat) {
    logger.info('cache-warm', `上下文档变化（${t}）：最近一次真实请求属于 ${lastRealChatKey}，跳过跨群预热`);
    return;
  }
  logger.info('cache-warm', `上下文档变化（${t}），安排一次预热`);
  // r92 ①：必须带 force —— 不传 system/tools 时指纹必然等于已预热指纹，
  // 不带 force 这条路在 noteShapeChange 的短路处永远返回（死路径）。
  noteShapeChange({ log, force: true, shapeKey: key, systemPrompt: systemPrompt || lastRealSystemPrompt });
}

/**
 * 把「当前采集到的真实前缀」登记为已预热形状。
 *
 * 用途：`loadPersistedPrefix` / `seedPrefixFromSessions` 把落盘前缀装进
 * lastRealSystemPrompt 之后调用它 —— 这样启动预热完成时，形状指纹就被记为
 * 「已预热」，真实运行若形状没变就不会重复预热；若形状变了（重启后代码/工具
 * 集不同）则 noteShapeChange 会检测到差异并补一次。
 */
export function markCurrentShapeWarmed() {
  if (!lastRealSystemPrompt) return;
  boundedMapSet(warmedShapeByShape, shapeKeyOfSystem(lastRealSystemPrompt), shapeFingerprint({}));
}

// ── 调用前预热（2026-09-20）────────────────────────────────────────────
// 实测结论（A/B/C 三组对照，各 3 次）：
//   直接发真实调用：      首轮命中 6656/7252 = 91.8%
//   先发同前缀预热再发：  首轮命中 7040/7252 = 97.1%   ← 稳定 +5.3 个百分点
// 原理：真实调用是"这个前缀的第一次请求"时，只能命中服务商恰好已有的部分；
//       先让一次**没有后续负担**的请求把这段前缀写进缓存，真实调用就能读到完整前缀。
//
// 成本：一次预热约 7000 token 输入，但命中率 90%+（按缓存价 0.02 元/M 计费）
//       → 约 0.00035 元/次，相对一次真实调用的 0.008 元可忽略。
//
// 触发条件（三条同时满足才发，避免滥用）：
//   ① 配置里 cacheWarm.enabled 且 cacheWarm.preCall !== false
//   ② 已经有真实前缀样本（否则不知道要预热什么）
// ③ 这份前缀最近没有预热过（preCallGapSec 秒内不重复，见下方热读取）
//    默认 45 秒。开小（如 5-10s）≈ 接近"每条消息都预热"——真实调用能冲到
//    97-100%（预热用的就是真实 body，写完真实调用全命中），代价是请求数翻倍、
//    上游限流时适得其反（429 冷却会自动兜底暂停）。配置项 cacheWarm.preCallGapSec。
const PRE_CALL_GAP_SEC_DEFAULT = 45;
function preCallGapMs() {
  const sec = Number(getConfig().cacheWarm?.preCallGapSec);
  const v = Number.isFinite(sec) ? Math.max(0, sec) : PRE_CALL_GAP_SEC_DEFAULT;
  return v * 1000;
}
// 按「群 + 前缀形状 + 端点 + 档位」分桶（2026-10-21 初版，2026-11-19 补群标识）。
// 旧实现只有一个全局槽（lastPreCallPrefix / lastPreCallWarmAt / preCallInFlight），
// 在并发会话下有两个洞：
//   ① system prompt 本身**不含群名/人设**（群名在 user prompt 的【场景】，
//      人设是 user prompt 的【角色设定】）—— 两个群会算成同一个 shapeKey，
//      但它们的 user 历史不同，预热必须按群隔离；
//   ② preCallInFlight 互斥让 B 群"蹭"A 群的预热：等来的是写给 A 群 body 的
//      缓存，B 群自己的 user 历史一个字节都没暖 → 那一枪真实调用必掉档
//      （注释里记录的「命中档位在 2688 与 6784 之间无规律跳变」正是这个）。
// 现在桶键 = 群 + system 哈希 + 端点 + 该群档位；同桶并发仍然合并成一次，
// 不同桶并行各暖各的（有并发上限，超过就让真实调用自己写缓存）。
const PRE_CALL_MAX_CONCURRENT = 5;   // 同时在飞的预热请求上限（活跃多群 burst 时放宽，单次预热仅 ~0.00035 元）
const PRE_CALL_BUCKET_TTL_MS = 10 * 60 * 1000;   // 桶的保留时长（超过且空闲就清）
const preCallBuckets = new Map();    // key -> { warmedAt:number, inFlight:Promise|null }

// ── 限流自保（2026-10-21，对 DeepSeek-V4.1-Flash 的 16 并发实测）──────────
// 线上观察到：上游限流（HTTP 429 / concurrency limit）时预热还在往里冲 ——
// 预热请求在队列里排 90-180 秒，占着上游并发位不放，限流越滚越紧（真实调用
// 也开始 429）。两道自保：
//   ① 预热超时压到 30 秒：排不上就早断，快速释放并发位（llm.js 的 timeoutMs 入参）；
//   ② 触发限流后全局冷却 2 分钟：冷却期内一切预热（调用前/形状/保活）都不发，
//      只留真实调用 —— 真实调用有 WithRetry 兜底，预热没有。
const WARM_TIMEOUT_MS = 30000;
const WARM_429_COOLDOWN_MS = 120000;
// 记「何时开始冷却」而不是「冷却到几点」：时钟回拨时后者会被当成遥远的未来，
// 预热会被永久跳过（且日志里看不出异常）。窗口判定统一走 elapsed.js。
let warmCooldownAt = 0;
function warmCooldownActive(now = Date.now()) { return withinWindow(warmCooldownAt, WARM_429_COOLDOWN_MS, now); }
function noteWarmFailure(error) {
  const msg = String(error?.message ?? error ?? '');
  if (/429|rate.?limit|too many|太频繁|concurrency/i.test(msg)) {
    warmCooldownAt = Date.now();
    logger.info('cache-warm', `预热触发限流冷却（${WARM_429_COOLDOWN_MS / 1000}s 内暂停一切预热，只保真实调用）：${msg.slice(0, 120)}`);
  }
}

/**
 * 算这次调用前预热对应的桶键。入参必须是**发送路径真正会用的那两个值**
 * （resolvedBody / resolvedApi），键与请求必须同源 —— 键算 A、请求发 B，
 * 等于把一个并发洞换成了另一个。
 * 键 = 群标识 + system prompt 内容哈希 + 端点（baseUrl|model）+ 该群的上下文档档位。
 * 群标识必须进键（2026-11-19 补）：system prompt 不含群名/人设，两个群会算成
 * 同一个 shape；A 群刚暖过会让 B 群在间隔内跳过预热，B 的 user 历史就是冷的。
 * 端点必须进键：账号池/渠道的决定不同就是不同的缓存键，白暖。
 * 档位必须进键（2026-10-21 补，对"命中率突然掉到七十多"）：R3 档位跳变
 * （tier1→tier4，群从冷变热）时【过去状态】窗口起点改变 → 历史块整体错位，
 * 缓存只能吃到 system+tools 边界（orchestrator 实测掉到 60%）。档位不变时
 * 桶键不变（间隔内不重复暖），档位一变就是**另一个桶** —— 间隔挡不住它，
 *  新档位的第一枪也能拿到带真实历史的预热。
 */
export function preCallBucketKey(resolvedBody, resolvedApi, chatKey = '') {
  const reuse = Boolean(resolvedBody && Array.isArray(resolvedBody.messages) && resolvedBody.messages.length && resolvedApi?.baseUrl);
  // 复用分支发的是 body 里的 system；自建分支发的是单槽里的 system。
  const sys = reuse
    ? (resolvedBody.messages[0]?.role === 'system' ? String(resolvedBody.messages[0].content || '') : '')
    : (typeof lastRealSystemPrompt === 'string' ? lastRealSystemPrompt : '');
  if (!sys) return '';
  // 自建分支不带 overrides，走的是默认端点 —— 端点串必须与之一致（空串）。
  const endpoint = reuse ? `${resolvedApi.baseUrl}|${resolvedApi.model || ''}` : '';
  const shapeKey = shapeKeyOfSystem(sys);
  // 2026-11-19：桶键必须带**群标识**。systemPrompt 里没有群名/人设，同端点同档位
  // 的两个群会算成同一个桶：A 群刚暖过 → B 群 45 秒内跳过自己的预热 → B 的
  // user 历史（【场景】【记忆】【过去状态】）是冷的。preCall 默认关闭，但一开就会踩。
  const chat = String(chatKey || '');
  const t = chat && tierByChat.has(chat)
    ? tierByChat.get(chat)
    : (tierByShape.has(shapeKey) ? tierByShape.get(shapeKey) : null);
  const tier = (t === null || t === undefined) ? '-' : String(t);
  const chatPart = chat ? `${chat.length}-${strHash(chat)}` : '-';
  return `${shapeKey}|${endpoint.length}|${strHash(endpoint)}|c${chatPart}|t${tier.length}-${strHash(tier)}`;
}

/** 顺手清掉过期且空闲的桶，避免 Map 随形状种类无限长。 */
function prunePreCallBuckets(now) {
  if (preCallBuckets.size < 64) return;
  for (const [k, b] of preCallBuckets) {
    if (!b.inFlight && expiredSince(b.warmedAt, PRE_CALL_BUCKET_TTL_MS, now)) preCallBuckets.delete(k);
  }
}

/**
 * 预热请求的发送：失败后快重试一次（250ms，不指数退避 —— orchestrator 会
 * await 预热，退避等待直接加在真实调用的延迟上）。
 * ⚠️ 刻意**不用** chatCompletionWithRetry：它会在失败后按 1s/2s 指数退避重试（最多
 * 3 次），而预热是被 orchestrator await 的，退避等待会直接加在真实调用的延迟上。
 * 这里要的是 250ms 快重试一次。
 * （2026-10-27 起 chatCompletionWithRetry 已经会尊重 args.overrides —— 早先它把
 *   overrides 换成备选渠道端点的行为已修掉。所以"防端点漂移"不再是这里的理由，
 *   但即便如此，预热也必须是同端点同参数的幂等重发。）
 */
async function sendWarmRequest(args) {
  try {
    return await chatCompletion(args);
  } catch (error) {
    // 限流（429）不重试：上游明说"retry later"，250ms 后原样再打只是给并发
    // 限额添堵，还会让 noteWarmFailure 的冷却晚一个来回。这类直接放行让上层
    // 记失败 + 进冷却。
    if (/429|rate.?limit|too many|太频繁|concurrency/i.test(String(error?.message ?? error))) throw error;
    await new Promise((r) => setTimeout(r, 250));
    return await chatCompletion(args);
  }
}

/**
 * 在真实调用前预热缓存。**不阻塞主流程**：调用方 await 它也只是等它发出请求，
 * 失败/超时都不影响后续真实调用。
 */
export async function warmBeforeRealCall({ log = () => {}, label = '', sample = null, chatKey = '' } = {}) {
  const cfg = getConfig();
  if (cfg.cacheWarm?.enabled !== true) return { ok: false, reason: '未启用' };
  if (cfg.cacheWarm?.preCall === false) return { ok: false, reason: '调用前预热已关闭' };
  if (warmCooldownActive()) return { ok: false, reason: '限流冷却中，跳过预热' };
  // 先定发送路径真正会用的两个输入（优先调用方当场交回的样本，并发安全），
  // 再算桶键 —— 顺序不能反，键必须与请求同源。
  const sampleBody = sample?.body || lastRealBody;
  const sampleApi = sample?.api || lastRealBodyApi;
  const bucketKey = preCallBucketKey(sampleBody, sampleApi, chatKey);
  if (!bucketKey) return { ok: false, reason: '还没有真实前缀样本' };

  const now = Date.now();
  prunePreCallBuckets(now);
  const bucket = preCallBuckets.get(bucketKey) || { warmedAt: 0, inFlight: null };
  if (bucket.inFlight) return bucket.inFlight;   // 同一形状并发只发一次
  if (withinWindow(bucket.warmedAt, preCallGapMs(), now)) {
    return { ok: false, reason: `该前缀 ${Math.round(elapsedSince(bucket.warmedAt, now) / 1000)} 秒前刚预热过` };
  }
  // 并发上限：不同形状同时预热最多 PRE_CALL_MAX_CONCURRENT 个。超了就跳过 ——
  // 预热只是"提前写缓存"，跳过不会更差，真实调用自己会把缓存写热。
  let inFlightCount = 0;
  for (const b of preCallBuckets.values()) if (b.inFlight) inFlightCount++;
  if (inFlightCount >= PRE_CALL_MAX_CONCURRENT) {
    preCallBuckets.set(bucketKey, bucket);
    return { ok: false, reason: '预热并发已满，跳过（真实调用会自行写缓存）' };
  }

  bucket.warmedAt = now;
  bucket.inFlight = (async () => {
    try {
      // ── 首选：原样复用真实调用的请求体与端点 ──
      // ⚠️ 两条实测教训（2026-09-20）：
      //   ① 只留「system + 一个句号」→ 预热自身只命中 2688（40%），等于没暖到；
      //      必须带上真实调用的完整 user 消息，才能落到高价值那一档。
      //   ② 尾部**不要**再加任何东西。实测对比过"尾部相同"与"尾部多个句号"，
      //      结果两者命中量完全一样（预热都 6784、真实都 8320）——说明服务商
      //      按前缀分档，尾部差异不影响；但**消息与真实调用完全一致**能保证
      //      两者共享同一份缓存档位，不再各占一档互相驱逐。
      //      所以这里逐字节复用真实消息，只改 max_tokens / temperature / thinking。
      if (sampleBody && sampleApi) {
        const warmBody = JSON.parse(JSON.stringify(sampleBody));
        const msgs = Array.isArray(warmBody.messages) ? warmBody.messages : [];
        // 逐字节复用真实消息（含 system + user），不增不减不做尾部替换 ——
        // 这是"与真实调用共享同一缓存档位"的唯一保证。
        if (!msgs.length) return { ok: false, reason: '没有可复用的消息' };
        // ⚠️ 关键：把**整份真实 body** 原样交给 llm 发送（sameBody），而不是只交
        //    messages/tools 让它重新构造。只交 messages 的话，核心会用
        //    temperature/maxTokens 两个入参再算一遍 buildBaseBody + 各 Skill 的
        //    request-params —— 得到的是**另一个 body**，与真实调用各占一个缓存
        //    档位并互相驱逐。实测：预热命中 2688 时，紧随其后的真实调用必然也是
        //    2688（31%），两者命运完全绑定，就是这个原因。
        //    现在唯一允许的差异是 max_tokens=1（只写缓存、不要它说话），它在
        //    messages 之后，不影响前缀哈希。
        const res = await sendWarmRequest({
          messages: msgs,
          tools: warmBody.tools || null,
          temperature: null,
          maxTokens: 1,
          sameBody: warmBody,
          tag: `warm${label ? ':' + label : ''}`,
          timeoutMs: WARM_TIMEOUT_MS,
          // 2026-12-08：同一会话必须共用同一个 x-opencode-session，否则预热
          // 和真实调用会落到不同缓存分片（OpenCode Go 按会话粘分片）。
          skillContext: { chatKey },
          // 用真实调用用的那个端点（含账号池的决定），否则缓存键不同 —— 白写
          overrides: sampleApi
        });
        const acc = addUsage(emptyUsage(), res?.usage);
        // 带上会话 id：预热与真实调用必须能**精确配对**，否则只能靠时间戳猜。
        // 实测过这个坑：只按顺序配对时，出现过"预热 8537 / 真实 8546"这种
        // 差几个 token 的组合，无法判断是配对错了还是真的前缀不同。
        logger.info('cache-warm', `调用前预热完成${label ? ` [${label}]` : ''}（${acc.promptTokens} tok，命中 ${acc.cachedTokens}）`);
        return { ok: true, prompt: acc.promptTokens, cached: acc.cachedTokens, mode: 'reuse-real-body', label };
      }

      // ── 回退：用采集到的 system + tools 自建（启动初期还没跑过真实调用时）──
      let tools = [];
      try { tools = lastRealToolsJson ? JSON.parse(lastRealToolsJson) : []; } catch { tools = []; }
      const res = await sendWarmRequest({
        messages: [
          { role: 'system', content: lastRealSystemPrompt },
          { role: 'user', content: '。' }
        ],
        tools,
        maxTokens: 1,
        temperature: 0,
        // 自建前缀也要落在真实会话的分片里，否则真实调用读不到
        skillContext: { chatKey }
      });
      const acc = addUsage(emptyUsage(), res?.usage);
      // ⚠️ 走 logger 而不是调用方传进来的 log：orchestrator 传的是
      //    skillManager.recordError(id, msg)，而它**每个 id 只保留最后一条消息**，
      //    连续两次预热会把第一条覆盖掉 —— 日志里就永远看不到预热成功。
      logger.info('cache-warm', `调用前预热完成（${acc.promptTokens} tok，命中 ${acc.cachedTokens}）[自建前缀]`);
      void log;
      return { ok: true, prompt: acc.promptTokens, cached: acc.cachedTokens, mode: 'built' };
    } catch (error) {
      // 预热失败绝不能影响真实调用 —— 只记一行
      noteWarmFailure(error);
      // 2026-11-25 修（P2）：warmedAt 在请求发出前就写了，失败时若不回滚，
      // 接下来 45 秒内所有真实调用都会命中 withinWindow 被跳过 —— 一次瞬时
      // 失败等于静默禁用"调用前预热"45 秒（首轮命中率 97%→92%）。失败时归零，
      // 允许下一次调用立即重试。
      bucket.warmedAt = 0;
      logger.info('cache-warm', `调用前预热失败（忽略）：${error?.message ?? error}`);
      return { ok: false, reason: String(error?.message ?? error) };
    } finally {
      bucket.inFlight = null;   // 同形状的下一次预热等 45 秒 gap 过后自然来
    }
  })();
  preCallBuckets.set(bucketKey, bucket);
  return bucket.inFlight;
}

/**
 * 构造一次保活请求的 { system, tools }。
 *
 * 优先用**真实运行采集到的**那份（保证逐字节一致）；还没采集到（例如刚启动、
 * 一次真实运行都没发生过）才回退到自行构造，并且此时**不发送** ——
 * 因为自行构造的前缀很可能与真实前缀不一致，发了也是白写缓存、还花钱。
 *
 * @returns {{system:string, tools:Array, source:'real'|'built'}}
 */
export function buildWarmPayload() {
  // ① 优先：真实运行采集到的（唯一能保证逐字节一致的来源）
  if (lastRealSystemPrompt) {
    let tools = [];
    try { tools = lastRealToolsJson ? JSON.parse(lastRealToolsJson) : []; } catch { tools = []; }
    return { system: lastRealSystemPrompt, tools, source: 'real' };
  }
  // ② 回退：自行构造（仅供诊断；warmOnce 会因 source !== 'real' 而跳过发送）
  const cfg = getConfig();
  const skillContext = warmContext();
  // ⚠️ 必须与 orchestrator 的真实调用同样 `deferVolatile: true` —— 预热的前缀
  //    只有与真实 systemPrompt 逐字节一致才有意义（见 src/prompt.js 方案 A 注释）。
  const system = buildSystemPrompt({
    skillContext,
    persona: personaForChat(skillContext.chatKey),
    deferVolatile: true
  });
  const toolsCfg = cfg.tools || {};
  const defs = buildToolDefs().filter((d) => getToolAvailability(d.id, {
    skills: skillManager,
    toolsCfg,
    visionEnabled: skillContext.visionEnabled,
    searchEnabled: skillContext.searchEnabled,
    runtimeContext: skillContext
  }).enabled);
  return { system, tools: toOpenAiTools(defs), source: 'built' };
}

/** 静默时段判断（quietHours 里的小时不发请求）。空数组 = 全天保活。 */
function inQuietHours(now = new Date()) {
  const q = getConfig().cacheWarm?.quietHours;
  if (!Array.isArray(q) || !q.length) return false;
  return q.map(Number).includes(now.getHours());
}

/**
 * 发一次保活请求。
 * @param {{log?:Function, systemPrompt?:string, tools?:Array, force?:boolean}} args
 *   force=true 绕过「同形状去重」（档位跳变 R3 要暖的是新历史窗口，不是同一份前缀）
 * @returns {{ok:boolean, reason?:string, cached?:number, prompt?:number, dedup?:boolean}}
 */
export async function warmOnce({ log = () => {}, systemPrompt = '', tools = null, force = false } = {}) {
  const cfg = getConfig();
  if (cfg.cacheWarm?.enabled !== true) return { ok: false, reason: '未启用' };
  if (warmCooldownActive()) return { ok: false, reason: '限流冷却中，跳过预热' };
  if (!String(cfg.api?.model || '').trim()) return { ok: false, reason: '模型未设置' };
  if (inQuietHours()) return { ok: false, reason: '静默时段' };

  let payload;
  try {
    payload = buildWarmPayload();
  } catch (error) {
    return { ok: false, reason: `构造前缀失败：${error?.message ?? error}` };
  }
  // 定向预热（flushShapeWarms 用）：调用方指名要暖**某个形状**的 system+tools。
  // 判据是"传入的 systemPrompt 与当前单槽里的不是同一份" —— 同一份时走下面
  // 原有的形状感知路径（连真实 body 一起暖，覆盖更全）。
  const targeted = Boolean(systemPrompt) && systemPrompt !== lastRealSystemPrompt;
  if (targeted) {
    payload = { system: systemPrompt, tools: Array.isArray(tools) ? tools : payload.tools, source: 'real' };
  }
  // ── 同形状预热去重（2026-10-21 晚）────────────────────────────────────
  // 实测：应用重启后 8 秒内对**同一个 shape**（18773 tok）连发了 5 次预热：
  //   13:09:47 形状变化预热 / 13:09:48 保活首 tick / 13:09:48 启动预热
  //   13:09:51 保活 / 13:09:55 保活
  // 四条路径（启动 / 保活 tick / early-warm / 形状变化）各走各的判重，互相看不见。
  // 每次要 1.5~6 秒，等于把 5 个上游并发位占掉十几秒；而 DeepSeek-V4.1-Flash
  // 的并发上限只有 16，13:00-13:31 有 41 次**真实调用**被 429 打回。
  // 重复暖同一份前缀没有任何收益（缓存里已经写进去了），所以在 warmOnce 这个
  // 唯一收口处按形状做一次时间窗判重 —— 而不是在四条路径上各补一遍。
  // 配置项 cacheWarm.warmDedupSec（默认 20；设 0 关闭）。
  // 2026-11-27 BUGHUNT-V2 BUG-C3：去重键此前只含 system 形状，换模型/端点后
  // 20 秒内的预热被当成"同形状刚暖过"跳过，新模型的缓存一个请求都没发。
  // 模型与端点必须参与身份（前缀缓存本身就是按它们分桶的）。
  const apiNow = getConfig().api || {};
  const dedupKey = `${String(payload.system || '').length}:${shapeKeyOfSystem(payload.system || '') || '(none)'}`
    + `|${String(apiNow.model || '')}|${String(apiNow.baseUrl || '')}`;
  const dedupMs = (() => {
    const sec = Number(getConfig().cacheWarm?.warmDedupSec);
    return (Number.isFinite(sec) ? Math.max(0, sec) : 20) * 1000;
  })();
  if (!force && dedupMs > 0) {
    const gap = elapsedSince(lastWarmOkByShape.get(dedupKey) || 0);
    if (gap < dedupMs) {
      return { ok: true, dedup: true, prompt: 0, cached: 0, ms: 0,
        reason: `同形状 ${(gap / 1000).toFixed(0)}s 前刚暖过（<${dedupMs / 1000}s 去重窗口）` };
    }
  }
  // 没有真实样本就不发：自行构造的前缀很可能与真实调用不一致，
  // 发了只会白写一段没人读的缓存，还照样花掉输入 token。
  //
  // ⚠️ 判定放宽（2026-10-12，形状感知路径）：`lastRealBody`（真实调用的完整
  //    请求体）是比 `lastRealSystemPrompt` 更强的"真实样本"—— 有它就能走
  //    形状感知路径（连历史块一起预热）。所以只要**任一**真实样本存在就放行。
  const hasRealBody = Boolean(lastRealBody && Array.isArray(lastRealBody.messages) && lastRealBody.messages.length);
  if (payload.source !== 'real' && !hasRealBody) {
    return { ok: false, reason: '还没有真实运行可作为前缀样本（等下一次群消息后再保活）' };
  }
  if (!payload.system && !hasRealBody) return { ok: false, reason: '系统提示为空' };

  const startedAt = Date.now();
  try {
    // ── 形状感知（R1+R3+T2，2026-10-12）────────────────────────────────
    // 优先级：真实 body > 自建。
    //
    // 为什么优先用真实 body：前缀缓存按「逐字节前缀」计费。真实 body 里的
    // user 消息含**完整历史块**（【过去状态】+【本次唤醒】+ 末尾动态段），
    // 用它预热能让「system + tools + 历史窗口」整体落在同一缓存档；
    // 只发 system + '。' 的话，服务商那边 system+tools 是一档、历史块是另一档，
    // 真实调用读历史块时仍然 miss（这正是 R1/R3 掉档的机制）。
    //
    // ⚠️ 但【本次唤醒】是新消息、预热时拿不到 → 无法完全复刻。
    //    所以这里用「真实 body 的形状」而不是「真实 body 的内容」：
    //    只改 max_tokens（在 messages 之后，不影响前缀哈希），
    //    其余原样复用 —— 与 warmBeforeRealCall 的做法一致。
    const body = lastRealBody;
    const api = lastRealBodyApi;
    // 2026-12-10（B-02）：用户在设置里切了模型/端点后，lastRealBody 仍是旧模型的。
    // 直接拿它预热会把缓存写进旧模型的桶，随后真实调用仍然全价（日志里
    // body-lcp 会在 `{"model":"` 后立刻断掉）。这里先核对模型/端点，不一致就
    // 丢弃旧 body，走下面的 system+tools 回退，用**当前配置**重新暖。
    // OpenCode Go 的 Claude 真实调用会把 api.baseUrl 改写成 /anthropic/v1；
    // 配置里仍是 /openai/v1。两者是同一个端点族，不能因为协议改写就误判“切了端点”
    // 而丢掉真实 body 预热。只归一化这两条路径，其它差异仍按切换处理。
    const warmBase = (u) => String(u || '').trim().replace(/\/+$/, '')
      .replace(/\/anthropic\/v1$/i, '/openai/v1');
    const sameWarmTarget = !api
      || ((!api.model || !apiNow.model || String(api.model) === String(apiNow.model))
        && (!api.baseUrl || !apiNow.baseUrl || warmBase(api.baseUrl) === warmBase(apiNow.baseUrl)));
    if (!targeted && body && api && !sameWarmTarget) {
      logger.info('cache-warm', `模型/端点已切换（旧 ${api.model || '?'} → 新 ${apiNow.model || '?'}），跳过旧 body 预热，改用当前配置的 system+tools`);
      // 旧 body 对当前模型/端点已经无效；清掉，避免每个保活 tick 都重复走“跳过”分支。
      // 下一次真实调用会重新 captureRealBody，恢复形状预热。
      lastRealBody = null;
      lastRealBodyApi = null;
    }
    // targeted 时 lastRealBody 是**别的形状**的（多群交替调用），绝不能拿来暖
    // 本形状 —— 写进去的是别人的缓存档，白暖。定向预热只走 system+tools。
    if (!targeted && sameWarmTarget && body && Array.isArray(body.messages) && body.messages.length && api?.baseUrl) {
      const warmBody = JSON.parse(JSON.stringify(body));
      const res = await chatCompletion({
        messages: warmBody.messages,
        tools: warmBody.tools || payload.tools,
        temperature: null,
        maxTokens: 1,
        sameBody: warmBody,
        tag: 'warm:shape',
        timeoutMs: WARM_TIMEOUT_MS,
        // 形状预热用的是 lastRealBody，必须带上它所属的 chatKey，
        // 才能和该会话的真实调用落在同一个 OpenCode Go 缓存分片。
        skillContext: { chatKey: lastRealChatKey },
        overrides: api
      });
      const acc = addUsage(emptyUsage(), res?.usage);
      const cached = acc.cachedTokens;
      const prompt = acc.promptTokens;
      const ms = Date.now() - startedAt;
      const rate = prompt ? (cached / prompt * 100).toFixed(0) : '?';
      boundedMapSet(lastWarmOkByShape, dedupKey, Date.now());
      log(`[cache-warm] 已保活前缀（形状=真实body，${prompt} tok，命中 ${cached} = ${rate}%，${ms}ms）`);
      return { ok: true, cached, prompt, ms, mode: 'shape-real-body' };
    }

    // ── 回退：只有 system+tools 样本时（启动初期还没跑过真实调用）──
    const res = await chatCompletion({
      messages: [
        { role: 'system', content: payload.system },
        // 尾部越短越省：这一句不参与缓存，只用来让请求合法。
        { role: 'user', content: '。' }
      ],
      tools: payload.tools,
      // 不让它思考、不要它输出：这只是"写缓存"的动作
      maxTokens: 1,
      temperature: 0,
      timeoutMs: WARM_TIMEOUT_MS,
      // 有明确会话时落到该会话分片；启动初期没有会话则用进程级兜底 ID
      skillContext: { chatKey: lastRealChatKey }
    });
    // ⚠️ chatCompletion 返回的 usage 是**服务端原始字段**（snake_case），
    //    不是项目内部的驼峰结构。必须走 addUsage 归一化 —— 直接读
    //    usage.cachedTokens 会永远拿到 0（曾经就这样白打了一版日志）。
    const acc = addUsage(emptyUsage(), res?.usage);
    const cached = acc.cachedTokens;
    const prompt = acc.promptTokens;
    const ms = Date.now() - startedAt;
    const rate = prompt ? (cached / prompt * 100).toFixed(0) : '?';
    boundedMapSet(lastWarmOkByShape, dedupKey, Date.now());
    log(`[cache-warm] 已保活前缀（${prompt} tok，命中 ${cached} = ${rate}%，${ms}ms）`);
    return { ok: true, cached, prompt, ms, mode: 'system-only' };
  } catch (error) {
    // 失败不抛出：保活是尽力而为的后台动作，绝不能影响主流程。
    // 但也不能静默 —— 一直失败说明配置有问题（Key 失效 / 余额不足），
    // 用户需要能在日志里看到。限流类失败额外触发冷却（见 WARM_429_COOLDOWN_MS）。
    noteWarmFailure(error);
    log(`[cache-warm] 保活失败（忽略，不影响使用）：${error?.message ?? error}`);
    return { ok: false, reason: String(error?.message ?? error) };
  }
}

/**
 * 启动保活循环。
 *
 * 配置热生效：每次 tick 都重新读 getConfig().cacheWarm.enabled ——
 * 用户在设置页打开/关闭开关后**不需要重启**，下一次 tick 就按新值走。
 * （定时器本身固定间隔创建；enabled 的判定放在 tick 里。）
 *
 * @returns {{stop:Function, warmNow:Function}} 句柄
 */
export function startCacheWarm(log = console.log) {
  let timer = null;
  let stopped = false;
  let running = false;

  const tick = async () => {
    // 防重入 / 未启用时返回显式结果：early-warm 的调用方以前把 undefined
    // 当成成功（`r?.ok !== false`），会把根本没跑的预热标记为已完成。
    if (stopped || running) return { ok: false, skipped: true, reason: 'busy' };
    // 热读开关：关掉后不再发请求（但保留定时器，以便再次打开时立即生效）
    if (getConfig().cacheWarm?.enabled !== true) return { ok: false, skipped: true, reason: 'disabled' };
    running = true;
    try {
      const primary = await warmOnce({ log });
      // 2026-11-19：多形状补暖。默认所有人设共用一份 system prompt，这里没有
      // 额外请求；只有某个群用了 systemPromptOverride 时才会出现第 2 个形状。
      // 单槽保活只会暖最近说话的那个群，另一个群空闲后首调会掉 10k 前缀。
      // 只补最近 24h 见过的、最多 2 个其他形状（每个形状一次 system+tools）。
      if (getConfig().cacheWarm?.multiShape !== false) {
        const latest = shapeKeyOfSystem(lastRealSystemPrompt);
        let extra = 0;
        for (const [key, s] of [...recentShapes.entries()].sort((a, b) => b[1].at - a[1].at)) {
          if (key === latest) continue;
          if (extra >= 2) break;
          if (expiredSince(s.at, 24 * 3600 * 1000)) continue;   // 2026-11-27：时钟回拨安全
          extra++;
          try {
            await warmOnce({ log, systemPrompt: s.system, tools: s.tools, force: true });
          } catch { /* 单个形状失败不影响其它形状 */ }
        }
      }
      return primary;
    }
    finally { running = false; }
  };

  const min = Math.max(1, Number(getConfig().cacheWarm?.intervalMin) || 10);
  // 把 tick 暴露给 noteRealPrompt：前缀一确定就补一次保活，不必等下一个整周期。
  cycleTick = tick;
  // 首次延迟 20 秒：避开启动高峰（与遥测的 90 秒同理，但保活要早点建立缓存）
  const first = setTimeout(() => { tick().catch(() => {}); }, 20000);
  first.unref?.();
  timer = setInterval(() => { tick().catch(() => {}); }, min * 60000);
  timer.unref?.();

  log(getConfig().cacheWarm?.enabled === true
    ? `[cache-warm] 前缀缓存保活已启用：每 ${min} 分钟一次`
    : '[cache-warm] 前缀缓存保活未启用（可在 设置 → 模型 API 打开）');

  return {
    stop: () => {
      stopped = true;
      cycleTick = null;
      clearTimeout(first);
      if (earlyWarmTimer) { clearTimeout(earlyWarmTimer); earlyWarmTimer = null; }
      // 2026-11-19 修（第十二轮 P3）：原 stop() 漏清形状预热的 3 秒定时器与队列
      //   （resetWarmState:423 会清它们，证明作者知道要回收，但退出路径没调），
      //   headless 下 stop 后 3 秒仍可能发一次 LLM 预热请求。比照 resetWarmState 补清。
      if (shapeWarmTimer) { clearTimeout(shapeWarmTimer); shapeWarmTimer = null; }
      pendingShapeWarms.clear();
      shapeWarmFirstQueuedAt = 0;
      if (timer) clearInterval(timer);
      timer = null;
    },
    warmNow: () => warmOnce({ log })
  };
}
