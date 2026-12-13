// Skill 管理器：核心模块与 Skill 之间唯一的交互口。
//
// 设计要点（对应"开关不打架"的三条规则）：
//   1. 唯一开关来源：启用状态只读 config.skills[id].enabled；
//      模块不再自己维护 isXxxEnabled，一律问 SkillManager。
//   2. 能力优先于名字：核心模块按 capability 取提供者
//      （如 hasCapability('llm.request-params')），不 import 具体 Skill。
//   3. 三层状态可解释：loaded / enabled / available 分开表达，
//      任何一层不通过都能给出明确 reason，UI 直接展示原因而不是"工具关闭"。
//
// 生命周期：
//   register → (activate) → … → deactivate → dispose
//   禁用 Skill 一定调 deactivate（清监听器/定时器/注册的工具），
//   不能只在前端把 checkbox 取消 —— 否则会留下幽灵行为。

import { SkillRegistry } from './registry.js';
import { CapabilityRegistry } from './capabilities.js';
import { SKILL_ERROR, SkillError, skillErrorText } from './errors.js';
import { isSkillEnabledInConfig, getSkillConfig } from './config.js';
// 运行时熔断状态（tool-guard）：工具连续失败 ≥5 次会熔断该扩展的全部工具。
// 以前只写 console.error，UI 完全看不到 —— "启用后到底跑没跑正常"是市场
// 下载插件的黑盒盲区之一，把它并进 status() 让模块卡片直接显示"已熔断"。
import { breakerStateOf, resetBreakerFor } from '../tool-guard.js';
import { sanitizeHookContext } from '../plugin-context.js';
import { finiteOr } from '../util.js';

/** hook 默认超时：单个 Skill 卡死不能拖垮整轮对话。 */
const DEFAULT_HOOK_TIMEOUT_MS = 5000;

// ── before-llm-messages 稳定区快照（2026-10-19）──────────────────────────
// 判定口径：钩子**不许改写或删除任何已有字节**，允许在任意位置插入新内容。
//   · messages[0]（system）：全文严格相等 —— 系统提示是 buildSystemPrompt 的
//     成品，没有合法的运行时改写场景；
//   · messages[1]（首条 user）：钩子后必须**按序包含**快照的全部字符
//     （子序列语义）—— 尾部追加（mem-layered 的 appendToLastUser）、尾部
//     push（knowledge-memes）、中部插入（sticker 的 insertBeforePastState，
//     插到【过去状态】标记前进可缓存区，2026-10-16 的合法优化）都放行；
//     改写、删除、重排任何原有字符都会被抓到。
//   为什么是子序列而不是子串：中部插入会把原内容"打断"，子串判断（includes）
//   会把 sticker 这种合法优化误报成违规；子序列允许穿插插入、只认原有字符
//   的相对顺序，与"允许插入、不许改写"的语义严格一一对应。
//   快路径：先试 includes（尾部追加是绝对主流，O(n) 内建实现直接过），
//   失败才走 O(n·m) 最坏情况的贪心子序列。
// ⚠️ 边界要诚实：本护栏只保证"单轮内已有字节不被改"，管不了"插入内容本身
//    是否每轮稳定"（那是跨轮属性，sticker 靠 rotatePeriodMin=0 硬约束自保，
//    其它插件由 cache-guard 的 seg-fp 分段指纹跨轮监测）。两层各司其职。
function stablePrefixSnapshot(messages) {
  try {
    const sys = messages[0]?.role === 'system' ? String(messages[0].content ?? '') : null;
    const firstUser = messages[1]?.role === 'user' ? String(messages[1].content ?? '') : null;
    return { sys, firstUser };
  } catch { return null; }
}

/** 贪心子序列：needle 的全部字符能否按序在 hay 中找到（允许穿插插入）。 */
function isSubsequence(needle, hay) {
  let i = 0;
  const n = needle.length;
  if (n === 0) return true;
  for (let j = 0; j < hay.length && i < n; j++) {
    if (hay.charCodeAt(j) === needle.charCodeAt(i)) i++;
  }
  return i === n;
}

/** 返回违规描述；null = 通过（无变化，或只是插入/追加新内容）。
 *  2026-11-19 修（第八轮 P3）：整条 splice 删除 / 改 role 原来不设防 ——
 *  messages[1] 不存在或不再是 user 时，字段比对整体跳过（返回 null），还原也
 *  失效（restoreStablePrefix 同样依赖 role 判断）。现在按"快照内容还找不找得到"
 *  判定：合法的中部插入会让槽位右移（允许，窗口内仍能找到快照）；删除或改写
 *  已有字节则窗口内再也找不到快照（拦截）。 */
function stablePrefixViolation(snap, messages) {
  if (!snap || !Array.isArray(messages)) return null;
  try {
    const window = messages.slice(0, 64);
    if (snap.sys !== null) {
      const ok = window.some((m) => m?.role === 'system' && String(m.content ?? '') === snap.sys);
      if (!ok) return '删除或改写了系统提示（messages[0] 快照全文已不在前缀窗口）';
    }
    if (snap.firstUser !== null) {
      const ok = window.some((m) => {
        if (m?.role !== 'user') return false;
        const c = String(m.content ?? '');
        return c.includes(snap.firstUser) || isSubsequence(snap.firstUser, c);
      });
      if (!ok) return '删除或改写了首条 user 消息（快照内容已不在前缀窗口）';
    }
  } catch { return null; }
  return null;
}

/** 把稳定区还原到快照（撤销违规钩子对本轮已有字节的改写）。
 *  只动被判违规的槽位的 content；钩子追加/插入的新消息是合法形态，保留它们。
 *  2026-11-19 修：槽位被 splice 掉时按快照内容重建插回原位（结构级兜底），
 *  不再因为"槽位没了"而整段还原失效。 */
function restoreStablePrefix(snap, messages) {
  if (!snap || !Array.isArray(messages)) return;
  try {
    if (snap.sys !== null) {
      let i = messages.findIndex((m) => m?.role === 'system');
      if (i < 0) { messages.unshift({ role: 'system', content: snap.sys }); i = 0; }
      messages[i].content = snap.sys;
    }
    if (snap.firstUser !== null) {
      let i = messages.findIndex((m) => {
        if (m?.role !== 'user') return false;
        const c = String(m.content ?? '');
        return c.includes(snap.firstUser) || isSubsequence(snap.firstUser, c);
      });
      if (i < 0) {
        messages.splice(1, 0, { role: 'user', content: snap.firstUser });
        i = 1;
      }
      messages[i].content = snap.firstUser;
    }
  } catch { /* ignore */ }
}

/**
 * 天生允许**多个提供者**的能力。
 *
 * 大多数能力是"单提供者"（比如 video.frames：抽帧只能有一份实现），
 * 两个技能抢同一个名字就是配置错误。
 * 但有几类语义上就是"一条流水线上的多个环节"，必须允许多个：
 *   · llm.retry-advisor —— 思考参数降级、图片格式降级……各管一类错误，
 *     llm.js 会挨个问过去，谁认领谁处理（返回 null 表示"不归我管"）
 *   · llm.request-params / llm.response / llm.usage —— 同理，是转换链
 *   · tool.guard —— 每个技能都可以加一道自己的守卫
 *   · media.download —— 按平台拆分实现：B站插件、抖音插件各提供一个，
 *     核心把消息里的链接挨个问过去，谁认领谁处理。新增平台 = 再加一个提供者，
 *     不需要改核心，所以这里必须允许多个。
 * 列出它们，是为了让"能力名冲突"检查既严格又不误报。
 */
export const MULTI_PROVIDER_CAPABILITIES = new Set([
  'llm.request-params',
  'llm.response',
  'llm.usage',
  'llm.retry-advisor',
  'tool.guard',
  'media.download'
]);

// ── 嵌套密文字段脱敏（2026-11-18 修，P1-10）────────────────────────────
// configSchema 的 secret:true 只覆盖**顶层**字段。像 account-pool 那种
// `accounts: [{ id, key, ... }]`（type:'internal'，由插件自带面板渲染）里的真实
// API Key 不在顶层，于是 GET /api/skills 原来会把它们原样返回 —— 而 /api/api-key
// 那种"明文密钥专用闸"是刻意挡住的，换个 URL 就能拿到，闸门等于没有。
// 读侧：递归把命中字段名且值是字符串的条目打码。
// 写侧：preserveMaskedSecrets 把 '******' 还原成旧值（按 id 对齐数组项）。
const NESTED_SECRET_FIELD_RE = /^(api_?key|key|token|access_?token|refresh_?token|secret|password|passwd|cookie|authorization)$/i;

export function redactNestedSecrets(value) {
  if (Array.isArray(value)) return value.map(redactNestedSecrets);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = (typeof v === 'string' && NESTED_SECRET_FIELD_RE.test(k))
        ? (v.trim() ? '******' : '')
        : redactNestedSecrets(v);
    }
    return out;
  }
  return value;
}

/**
 * 写回设置时把脱敏占位符还原成旧值。
 * @param {*} next 前端提交的新值
 * @param {*} prev 服务端当前的旧值
 */
export function preserveMaskedSecrets(next, prev) {
  if (next === '******') return prev;
  if (Array.isArray(next)) {
    const prevArr = Array.isArray(prev) ? prev : [];
    // 2026-11-19 修（第八轮 P3）：无 id 数组项原来恒按索引对齐 —— 重排/删项后
    // '******' 占位会串位还原成**别的条目**的旧密文（密钥写串）。现在：长度一致
    // （纯编辑）才允许索引对齐；长度不一致（增删/重排）且存在无 id 的掩码占位时，
    // 放弃本数组的还原、整体沿用旧值 —— 宁可让这次编辑不生效，也不把密文写串。
    const lenSame = next.length === prevArr.length;
    if (!lenSame) {
      const hasMaskedNoId = next.some((item) => item && typeof item === 'object'
        && item.id == null && JSON.stringify(item).includes('"******"'));
      if (hasMaskedNoId) {
        // 2026-11-19 复核补充：丢弃整份编辑必须有迹可循 —— 否则用户改了设置却
        // "没生效"，连一条日志都没有。
        console.warn('[skills] 本次数组设置被丢弃：数组长度变化且含无 id 的掩码占位'
          + '（无法安全还原密钥，按索引对齐会把密钥写串）。请给数组项带上稳定 id 后再编辑。');
        return prevArr;
      }
    }
    return next.map((item, i) => {
      const match = (item && typeof item === 'object' && item.id != null)
        ? (prevArr.find((p) => p && p.id != null && String(p.id) === String(item.id)) || prevArr[i])
        : prevArr[i];
      return preserveMaskedSecrets(item, match);
    });
  }
  if (next && typeof next === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(next)) out[k] = preserveMaskedSecrets(v, prev?.[k]);
    return out;
  }
  return next;
}

export class SkillManager {
  constructor({ log = () => {} } = {}) {
    this.registry = new SkillRegistry();
    this.capabilities = new CapabilityRegistry();
    this.log = log;
    this.hookTimeoutMs = DEFAULT_HOOK_TIMEOUT_MS;
    this.errors = new Map();         // id -> 最近一次错误文案（UI 排障用）
  }

  setLog(fn) {
    if (typeof fn === 'function') this.log = fn;
  }

  // ── 注册 / 卸载 ──────────────────────────────────────────────────────────

  /**
   * 注册一个 Skill。
   * @param {object} skill 见文件头部的实例形状说明
   * @returns {{ok: boolean, id: string, error?: string}}
   */
  register(skill) {
    const id = skill?.manifest?.id;
    if (!id) return { ok: false, id: '', error: '缺少 manifest.id' };

    // 覆盖注册（热重载）时必须走完整生命周期：**先 deactivate 再 dispose**。
    // 历史上这里只调 dispose（只回收工具），不调 deactivate ——
    // 开发模式每次保存文件都会重载，Skill 在 activate 里建立的定时器/订阅
    // 就永久泄漏（累积幽灵行为：重复推送、重复发言、内存增长）。
    const prev = this.registry.get(id);

    // 同名 id 冲突 = 真正拦截（安全审查项）：以前这里只 #warn 后照常覆盖，
    // 于是一个第三方扩展只要把 manifest.id 写成别人的 id，就能静默顶替对方的实现。
    // 现在拒绝覆盖、保留原技能并返回可读错误。只有两类"合法替换"放行：
    //   ① 同一 relDir 的重复注册 = 正常热重载（开发期保存重放、内置模块每次重扫
    //      都会重新登记；harness/index.js 没有 replace 标志，靠 relDir 区分）；
    //   ② 内置模块（kind='core'）顶掉遗留的同名扩展副本 = 内置化迁移路径
    //      （plugins/ 下的旧副本本就该被 src/harness/ 的新实现取代，拒绝等于让旧副本继续生效）。
    // 其余一律视为冲突：扩展顶替内置模块、两个不同目录的扩展撞 id、两个内置模块撞 id。
    if (prev) {
      const prevCore = prev.kind === 'core' || prev.manifest?.kind === 'core';
      const nextCore = skill?.kind === 'core' || skill?.manifest?.kind === 'core';
      const prevDir = String(prev.relDir || '');
      const nextDir = String(skill?.relDir || '');
      const sameDir = !!prevDir && !!nextDir && prevDir === nextDir;
      const allowedReplace = sameDir || (nextCore && !prevCore);
      if (!allowedReplace) {
        let how;
        if (prevCore && !nextCore) how = '扩展试图顶替内置模块';
        else if (prevCore && nextCore) how = '两个内置模块';
        else how = `两个不同目录的扩展（${prevDir || '?'} → ${nextDir || '?'}）`;
        const error = `技能 id「${id}」冲突：${how}用了同一个 id，已拒绝覆盖，保留原技能`;
        this.#warn(id, error);
        return { ok: false, id, error };
      }
    }

    // 同名覆盖必须留痕（2026-10-28 加）。
    // 真实事故：self-doctor / self-fix / extension-forge / dev-orders 内置化搬到
    // src/harness/ 之后，plugins/ 下的旧副本一直留着。启动顺序是
    // loadPlugins() → registerHarness()，于是旧副本注册完立刻被新实现覆盖 ——
    // 看起来一切正常，实际后果是**给旧副本打的补丁全部无效**（改了也"没效果"，
    // 排查方向会一路走偏，日志里连一条都找不到）。
    //
    // 两个方向都要报，含义不同：
    //   · 内核顶掉同名扩展 → 那份扩展（或它的修改）不会生效，是重复副本的信号；
    //   · 扩展顶掉内核模块 → 更严重，等于用第三方实现替换内置能力。
    if (prev) {
      const prevCore = prev.kind === 'core';
      const nextCore = skill?.kind === 'core';
      if (!prevCore && nextCore) {
        this.#warn(id, `内置模块覆盖了同名扩展（被覆盖方 relDir=${prev.relDir || '?'} source=${prev.source || '?'}）—— 那份实现不会生效，若有改动需迁移到 src/harness/ 下`);
      } else if (prevCore && !nextCore) {
        this.#warn(id, `⚠️ 扩展正在顶替内置模块（来源 source=${skill?.source || '?'} relDir=${skill?.relDir || '?'}）—— 内置能力被第三方实现替换`);
      } else if (!prevCore && !nextCore) {
        // 扩展 ↔ 扩展（2026-10-28 审计补）：原来这一档**完全静默**，只要两个扩展目录
        // 用了同一个 manifest.id，后加载的那个会静默顶掉前一个 —— 用户看到的是
        // "我装了两个插件，其中一个的功能怎么不见了/改了没效果"。
        // ⚠️ 但同一目录的重复注册是**正常热重载**（开发期每次保存文件都会重放），
        //    必须靠 relDir 区分，否则一次开发保存就刷一条警告。
        const prevDir = String(prev.relDir || '');
        const nextDir = String(skill?.relDir || '');
        if (prevDir && nextDir && prevDir !== nextDir) {
          this.#warn(id, `扩展覆盖了同名扩展（${prevDir} → ${nextDir}）—— 只有后者的实现生效，前者及其改动全部无效；两个扩展的 manifest.id 撞了`);
        }
      }
    }
    if (prev) {
      this.#safeCall(prev, 'deactivate', { reason: 'reload' });
      if (typeof prev.dispose === 'function') {
        try { prev.dispose(); } catch (error) { this.#warn(id, 'dispose 失败', error); }
      }
    }
    // 覆盖注册时先清掉旧能力，避免旧实现的能力残留；keepOrder 保持同能力
    // 的提供者顺序稳定（BUGUNT-V3 BUG-2：否则热重载会把第一提供者换成别人）
    this.capabilities.removeOwner(id, { keepOrder: true });

    const r = this.registry.register(skill);
    if (!r.ok) return { ok: false, id, error: r.error };
    // 2026-11-19 修（第八轮 P3-7）：覆盖注册成功即清旧错误文案。errors 的键是 id，
    // 旧实例的"上次出错"会一直挂到新实例的卡片上 —— plugin-loader 路径手动补过
    // errors.delete，但 harness/registerHarness 等直接 register 的调用方没有。
    if (r.replaced) this.errors.delete(id);

    // 注册能力提供者
    for (const [cap, fn] of Object.entries(skill.providers || {})) {
      if (typeof fn === 'function') this.capabilities.provide(cap, id, fn);
    }
    // manifest 里声明但没给实现的 capability 也登记占位（provider = null），
    // 让 hasCapability / explainCapability 能看到"这个 Skill 自称提供"，
    // 具体调用时再检查实现 —— 否则会出现"Skill 列表说提供、能力表查不到"的口径分裂。
    for (const cap of skill.manifest.capabilities || []) {
      if (!Object.prototype.hasOwnProperty.call(skill.providers || {}, cap)) {
        this.capabilities.provide(cap, id, null);
      }
    }
    return { ok: true, id, replaced: r.replaced };
  }

  /** 注销 Skill（热重载 / 卸载）。会先 deactivate 再 dispose。 */
  unregister(id, context = {}) {
    const skill = this.registry.get(id);
    if (!skill) return false;
    this.#safeCall(skill, 'deactivate', context);
    this.#safeCall(skill, 'dispose');
    this.capabilities.removeOwner(id);
    this.registry.unregister(id);
    this.errors.delete(id);
    return true;
  }

  /**
   * 让"注册表内容"与"磁盘上实际存在的 Skill"对齐：
   * 卸载掉已经不在磁盘上的（开发期删目录 / 改名），避免幽灵工具与能力残留。
   * @param {string[]} aliveIds 本次扫描到的全部 id
   * @returns {string[]} 被卸掉的 id
   */
  pruneMissing(aliveIds = [], context = {}) {
    const alive = new Set(aliveIds.map(String));
    const removed = [];
    for (const skill of this.registry.list()) {
      const id = skill?.manifest?.id;
      // 内置模块（kind='core'）不对应磁盘目录，天然不在 aliveIds 里。
      // 不豁免的话每次重扫都会把它们"清理"掉：能力当场消失、工具被孤儿清扫删除，
      // 要等重启才恢复（2026-10-21 内置化时实测：重扫后工具 50→48）。
      if (skill?.kind === 'core' || skill?.manifest?.kind === 'core') continue;
      if (id && !alive.has(id)) {
        this.unregister(id, { ...context, reason: 'pruned' });
        removed.push(id);
      }
    }
    return removed;
  }

  /**
   * 应用退出时回收全部 Skill（2026-09-26 补）：
   * 逐个 deactivate + dispose。此前 stop() 只停了核心自己的定时器，
   * 插件实例里的 setInterval / setTimeout（如 health-system 的状态衰减、
   * cache-guard 的节流落盘）在 headless 退出后仍会继续跑 —— 句柄泄漏，
   * 还可能在退出窗口里写坏数据文件。
   */
  disposeAll(context = {}) {
    const ids = this.registry.list().map((s) => s?.manifest?.id).filter(Boolean);
    for (const id of ids) {
      try { this.unregister(id, { ...context, reason: 'shutdown' }); } catch { /* 逐个隔离 */ }
    }
    return ids.length;
  }

  // ── 状态查询 ────────────────────────────────────────────────────────────

  isLoaded(id) {
    const skill = this.registry.get(id);
    return Boolean(skill) && skill.loadError == null;
  }

  isEnabled(id) {
    const skill = this.registry.get(id);
    // 内置模块（harness）：软件自带能力，没有"关闭"这个状态（2026-10-21 内置化）。
    // 它们不落盘、不可卸载，config 里即使残留 enabled:false 也不该让能力消失。
    if (skill?.kind === 'core' || skill?.manifest?.kind === 'core') return true;
    const dflt = skill?.manifest?.enabledByDefault !== false;
    return isSkillEnabledInConfig(id, dflt);
  }

  /**
   * 依赖是否满足。递归检查 requires（带 visited 防环）。
   * Skill 可以自定义 available(ctx) 返回 boolean 或 { ok, reason }。
   */
  isAvailable(id, context = {}, visited = new Set()) {
    const skill = this.registry.get(id);
    if (!skill) return { ok: false, code: SKILL_ERROR.NOT_FOUND, reason: skillErrorText(SKILL_ERROR.NOT_FOUND) };
    if (skill.loadError) {
      return { ok: false, code: SKILL_ERROR.NOT_LOADED, reason: skill.loadError };
    }
    if (visited.has(id)) return { ok: true, code: null, reason: '' };
    visited.add(id);

    // 依赖能力：必须存在**已启用且可用**的提供者
    for (const cap of skill.manifest.requires || []) {
      // 2026-11-27 BUGHUNT-V3 BUG-1：providersOf 会返回"声明了但没实现"的
      // null 占位（给 explainCapability 用的），消费侧必须自己过滤。此前只判
      // providers.length，占位也算"依赖已满足"，技能被误判 active、UI 显示
      // "生效中"但能力根本调不到。与 getCapabilityProviders 同口径过滤。
      const providers = this.capabilities.providersOf(cap)
        .filter((p) => p.provider !== null && p.provider !== undefined);
      if (!providers.length) {
        return {
          ok: false,
          code: SKILL_ERROR.CAPABILITY_MISSING,
          reason: `缺少能力：${cap}`,
          detail: { capability: cap }
        };
      }
      const usable = providers.some((p) => {
        if (p.ownerId === id) return false;   // 自己提供的不算（已从 requires 过滤，防御）
        // 2026-11-25 修（P1）：visited 的语义是"当前递归链上正在检查的节点"（防环），
        // 不是"已判定可用的节点"。旧实现把 visited 直接传下去，某个 provider 检查
        // 失败后仍留在集合里 —— 后续另一个 requires 若只由它提供，第 397 行的
        // `if (visited.has(id)) return ok:true` 会短路误判为可用。每个候选 provider
        // 用独立的 visited 副本，失败结果不污染其它依赖的判定；环检测（本节点已在
        // 链上）仍由副本中继承的 id 保证。
        return this.isActive(p.ownerId, context, new Set(visited)).active;
      });
      if (!usable) {
        return {
          ok: false,
          code: SKILL_ERROR.CAPABILITY_MISSING,
          reason: `能力提供者不可用：${cap}`,
          detail: { capability: cap }
        };
      }
    }

    // Skill 自检（缺 Key、缺二进制、模型不支持…）
    if (typeof skill.available === 'function') {
      try {
        const r = skill.available(context);
        // 2026-11-27 BUGHUNT-V3 BUG-5：能力系统契约是同步的。async available()
        // 返回 Promise 时，下面两个判断都不成立 → 被误判为可用，可用性闸形同虚设。
        // 与 prompt.js 已有的同类守卫同口径：thenable 一律判不可用。
        if (r && typeof r.then === 'function') {
          return { ok: false, code: SKILL_ERROR.UNAVAILABLE, reason: 'available() 必须同步返回，不能用 async' };
        }
        if (r === false) {
          return { ok: false, code: SKILL_ERROR.UNAVAILABLE, reason: skill.availableReason || '依赖不满足' };
        }
        if (r && typeof r === 'object' && r.ok === false) {
          return { ok: false, code: SKILL_ERROR.UNAVAILABLE, reason: String(r.reason || '依赖不满足'), detail: r.detail };
        }
      } catch (error) {
        return { ok: false, code: SKILL_ERROR.UNAVAILABLE, reason: `自检异常：${error?.message ?? error}` };
      }
    }
    return { ok: true, code: null, reason: '' };
  }

  /**
   * 最终是否实际生效：loaded && enabled && available && 依赖满足。
   * 这里是所有"这个功能能不能用"判断的唯一出口。
   */
  isActive(id, context = {}, visited = new Set()) {
    if (!this.isLoaded(id)) {
      const avail = this.isAvailable(id, context, visited);
      return { active: false, code: avail.code || SKILL_ERROR.NOT_LOADED, reason: avail.reason || skillErrorText(SKILL_ERROR.NOT_LOADED) };
    }
    if (!this.isEnabled(id)) {
      return { active: false, code: SKILL_ERROR.DISABLED, reason: skillErrorText(SKILL_ERROR.DISABLED) };
    }
    const avail = this.isAvailable(id, context, visited);
    if (!avail.ok) return { active: false, code: avail.code, reason: avail.reason, detail: avail.detail };
    return { active: true, code: null, reason: '' };
  }

  /** UI 用的完整状态列表。 */
  list(context = {}) {
    return this.registry.list().map((skill) => this.status(skill.manifest.id, context));
  }

  status(id, context = {}) {
    const skill = this.registry.get(id);
    if (!skill) {
      return {
        id: String(id), name: String(id), loaded: false, enabled: false, available: false, active: false,
        code: SKILL_ERROR.NOT_FOUND, reason: skillErrorText(SKILL_ERROR.NOT_FOUND)
      };
    }
    const m = skill.manifest;
    const enabled = this.isEnabled(id);
    const a = this.isActive(id, context);
    // BUG-1 同口径：占位 provider 不算"能力存在"，否则 UI 显示依赖已满足。
    const missing = (m.requires || []).filter((cap) =>
      !this.capabilities.providersOf(cap).some((p) => p.provider !== null && p.provider !== undefined));
    // 面板与主控制台同源，未启用/加载失败的插件不再暴露入口；第三方面板把安全
    // 提示放进 description（设置弹窗会显示），不改 UI 代码。
    const panelEntries = (enabled && !skill.loadError && Array.isArray(m.panels))
      ? m.panels.map((p) => ({
          ...p,
          description: [
            p.description,
            skill.builtin ? '' : '⚠️ 此页面与主控制台同源，只打开你信任的插件页面，不要在其中输入账号密码或令牌。'
          ].filter(Boolean).join(' ')
        }))
      : [];
    return {
      id: m.id,
      name: m.name,
      version: m.version,
      apiVersion: m.apiVersion,
      category: m.category,
      description: m.description,
      deprecated: m.deprecated,
      source: skill.source || 'skill',
      // 目录语义类型 + 所在目录（仓库相对路径）：
      //   kind = 'plugin' 确定性型（能力/钩子，必然触发）
      //   kind = 'skill'  LLM 型（注册工具，模型决定）
      // 放这里而不是让调用方按清单**文件名**去猜目录 —— "文件名"与"目录语义"是两件事，
      // 混用会在改名/挪目录时静默判错（审计脚本原来就是这么脆的）。
      kind: skill.kind || null,
      dir: skill.relDir || '',
      // 有"东西可配"的判断必须把**当前可打开**的界面入口也算上：只有 panels、
      // 没有配置项的插件一样需要那颗 ⚙ 才能进设置弹窗。禁用后 panelEntries 为空，
      // 但配置项/开关仍能通过卡片打开设置。
      hasSettings: Object.keys(m.settings || {}).length > 0
        || Object.keys(m.configSchema || {}).length > 0
        || panelEntries.length > 0,
      loaded: !skill.loadError,
      // loadError：本次加载失败的具体原因（清单/入口/setup 抛错）。
      // UI 据此渲染"加载失败"徽章与红色原因行 —— 失败条目现在也会注册进表，
      // 不再表现为"条目凭空消失"。
      loadError: skill.loadError || '',
      enabled,
      available: a.active || (a.code !== SKILL_ERROR.UNAVAILABLE && a.code !== SKILL_ERROR.CAPABILITY_MISSING && a.code !== SKILL_ERROR.NOT_FOUND),
      active: a.active,
      code: a.code,
      reason: a.reason,
      lastError: this.errors.get(id) || '',
      capabilities: [...(m.capabilities || [])],
      // implementedCapabilities：代码里**实际实现**的能力（providers 的键）。
      // 与声明的 capabilities 对比能发现两类静默故障：
      //   · 声明了但没实现 → 调用方拿到空数组，功能悄悄失效
      //   · 实现了但没声明 → 用户看不出它提供什么，也可能被别人重复实现
      // 放进视图（而不是只写在测试里），是为了让 UI 也能显示成警告。
      implementedCapabilities: Object.keys(skill.providers || {}),
      // 该模块注册的行为钩子名（确定性型常见形态：靠钩子插进主流程）
      hooks: Object.keys(skill.hooks || {}),
      // 当前设置值（密文已脱敏）与字段描述 —— UI 靠这两个渲染"技能设置"弹窗。
      // 放在列表里而不是让前端再发一次请求：技能页本来就要拉一次列表。
      settings: this.settingsView(id),
      configSchema: (m.configSchema && typeof m.configSchema === 'object') ? m.configSchema : {},
      // 界面入口（configSchema 里 type:'action' 的条目，已在 normalizeManifest 里
      // 校验并拼好 url）。UI 只遍历这个数组渲染按钮，不再自己拼 URL。
      panels: panelEntries,
      requires: [...(m.requires || [])],
      missingRequires: missing,
      toolIds: [...(skill.toolIds || [])],
      // 运行时熔断状态（tool-guard.js）：{ open, fails, openUntil?, lastTool? }。
      // open=true 表示该扩展的工具正因连续失败被熔断 —— 加载与开关都正常，
      // 但"跑起来"实际是坏的，此前这个状态只有日志知道。
      breaker: breakerStateOf(m.id),
      // 放置/引导类 lint 警告（plugin-loader 的 lintKindPlacement）：
      // 「skills/ 里没注册工具（模型完全看不见）」「plugins/ 里没人会调」
      // 「注册了工具但没有策略段引导（模型不知道何时用）」。
      // 这些不是加载失败 —— 卡片显示"生效中"，用户却遇到"没法正常调用"，
      // 警告必须进 UI 而不是只躺在启动日志里。
      warnings: Array.isArray(skill.lintWarnings) ? [...skill.lintWarnings] : []
    };
  }

  // ── 开关 ────────────────────────────────────────────────────────────────

  /**
   * 开启 Skill 并调用 activate 生命周期。
   * 配置写入由调用方（routes）负责，这里只管生命周期回调，
   * 避免"改配置"和"跑回调"两件事耦合在一个函数里。
   */
  activate(id, context = {}) {
    const skill = this.registry.get(id);
    if (!skill) throw new SkillError(SKILL_ERROR.NOT_FOUND, `Skill 不存在：${id}`);
    // 2026-11-27 BUGHUNT-Y1 BUG-1：热重载/停用再启用是"修复后再试"的自然信号，
    // 必须清掉旧版本的熔断状态，否则修好的插件最长仍被停 5 分钟、且没有自救入口。
    resetBreakerFor(id);
    this.#safeCall(skill, 'activate', context);
    return true;
  }

  deactivate(id, context = {}) {
    const skill = this.registry.get(id);
    if (!skill) return false;
    this.#safeCall(skill, 'deactivate', context);
    return true;
  }

  /** 当前配置下的 Skill 设置（已合并 manifest 默认值）。 */
  settingsOf(id) {
    const skill = this.registry.get(id);
    if (!skill) return {};
    return getSkillConfig(id, skill.manifest.settings || {});
  }

  // ── 能力 ────────────────────────────────────────────────────────────────

  /**
   * 技能的对外设置视图（给 UI 渲染表单用）。
   *
   * 密文字段（configSchema 里标了 secret: true）脱敏成 '******'：
   * 设置接口会把整个配置回给前端，明文 Key/Cookie 不该出现在响应里。
   * 写入侧约定：收到 '******' 或空串表示"不修改"，保持原值
   * —— 否则用户只是打开表单点保存，密文就被覆盖成六个星号了。
   */
  settingsView(id) {
    const skill = this.registry.get(id);
    if (!skill) return {};
    const values = this.settingsOf(id);
    const schema = skill.manifest.configSchema || {};
    const out = {};
    for (const [k, v] of Object.entries(values)) {
      out[k] = schema[k]?.secret ? (String(v ?? '').trim() ? '******' : '') : redactNestedSecrets(v);
    }
    return out;
  }

  /**
   * 该能力是否有**真实实现**的提供者（占位登记不算）。
   * 语义对齐 getCapabilityProviders：两边都以"能用"为准，
   * 避免出现"hasCapability 说能、取提供者却是空"的口径分裂。
   */
  hasCapability(capability) {
    return this.getCapabilityProviders(capability).length > 0;
  }

  /** 取所有**生效中**的能力提供者。context 用于可用性判断。 */
  getCapabilityProviders(capability, context = {}) {
    return this.capabilities.providersOf(capability)
      .filter((p) => p.provider !== null && p.provider !== undefined)   // 排除"仅声明未实现"的占位
      .filter((p) => this.isActive(p.ownerId, context).active)
      .map((p) => ({
        skillId: p.ownerId,
        fn: p.provider,
        // 供调度层按 owner 裁剪 provider 参数（如 media.download 的 onebot/sender）。
        // 老调用方只取 fn/skillId，新增字段不影响它们。
        fullHostAccess: this.registry.get(p.ownerId)?.fullHostAccess === true
      }));
  }

  /** 明确列出能力的不可用原因（UI/排障用）。 */
  explainCapability(capability, context = {}) {
    const all = this.capabilities.providersOf(capability);
    if (!all.length) {
      return { available: false, reason: `没有任何 Skill 提供能力：${capability}`, providers: [] };
    }
    const details = all.map((p) => {
      const a = this.isActive(p.ownerId, context);
      const implemented = p.provider !== null && p.provider !== undefined;
      return {
        skillId: p.ownerId,
        active: a.active,
        code: a.code,
        reason: a.reason,
        implemented,
        usable: a.active && implemented
      };
    });
    const anyUsable = details.some((d) => d.usable);
    let reason = '';
    if (!anyUsable) {
      reason = details
        .map((d) => (d.implemented
          ? `${d.skillId}：${d.reason || '不可用'}`
          : `${d.skillId}：声明了能力 ${capability} 但未提供实现`))
        .join('；') || '提供者均不可用';
    }
    return { available: anyUsable, reason, providers: details };
  }

  // ── 扩展点 ──────────────────────────────────────────────────────────────

  /**
   * 顺序执行某个 hook。错误隔离：单个 Skill 抛错只记日志，不影响其它 Skill；
   * 超时同样跳过（Promise.race + unref 定时器，不阻塞进程退出）。
   *
   * before-llm-messages 注入位置护栏（2026-10-19）：
   * 前缀缓存的稳定区 = system 消息全文 + 首条 user 消息的已有内容。钩子允许
   * 插入/追加新内容（appendToLastUser、messages.push、sticker 的中部插入都
   * 是合法形态），但不允许改写或删除任何已有字节 —— system 或首条 user 的
   * 之后的全部前缀缓存击穿（实测一次 ≈5k tok 全价，且每轮重复付）。
   * 以前注入位置全靠插件自觉（mem-layered/knowledge-memes 做对了），第三方
   * 插件写错位置时没有任何提示，群友只会看到"装了就命中率暴跌"。现在逐个
   * 钩子检测：检出注入不再只是警告，而是真正拦截 —— 撤销该钩子对稳定区的改写、
   * 丢弃其返回值、并把该 Skill 标记为加载失败（isActive 立即为 false，后续轮次
   * 不再执行），直到下次重扫加载了修好的版本才恢复。
   */
  async runHook(name, context = {}) {
    const results = [];
    const guardActive = name === 'before-llm-messages' && Array.isArray(context?.messages);
    for (const staleSkill of this.registry.list()) {
      const id = staleSkill.manifest.id;
      // 2026-11-19 修（第八轮 P3）：先查当前注册表的活跃态，再取**当前实例**的
      // 钩子函数。原来从迭代快照（旧条目）取 fn、isActive 查新条目 —— await
      // 期间热重载交织时，已 dispose 的旧实例会多跑一次钩子（fn 与 active
      // 两侧各看各的）。isActive 与 registry.get 都查当前表，两侧一致。
      const st = this.isActive(id, context);
      if (!st.active) continue;
      const skill = this.registry.get(id) || staleSkill;
      const fn = skill.hooks?.[name];
      if (typeof fn !== 'function') continue;
      // 每个钩子前单独取快照：只撤销**本钩子**的违规改写，保留此前钩子的合法注入。
      const before = guardActive ? stablePrefixSnapshot(context.messages) : null;
      try {
        // 2026-12-06：第三方 hook 只拿当前会话的最小上下文。内置 / harness core /
        // trustedPlugins / forge 安装的插件 fullHostAccess=true，行为不变。
        // manifest 自报 qq_raw 不再提权。
        // before-llm-messages 的 messages 数组引用被保留，稳定区护栏照旧生效。
        const hookContext = skill.fullHostAccess === true ? context : sanitizeHookContext(context);
        const out = await this.#withTimeout(fn(hookContext, { skillId: id }), id);
        if (before) {
          const v = stablePrefixViolation(before, context.messages);
          if (v) {
            restoreStablePrefix(before, context.messages);
            const reason = `钩子${v}：改写/删除了前缀缓存稳定区，已拒绝其注入并停用该 Skill`
              + `（合法注入应追加到消息末尾，不要改写开头）`;
            skill.loadError = reason;   // 立即失效：isLoaded=false / isActive=false
            this.#warn(id, reason, null);
            continue;                   // 不采纳该钩子的返回值
          }
        }
        if (out !== undefined) results.push({ skillId: id, value: out });
      } catch (error) {
        this.#warn(id, `hook ${name} 失败`, error);
        // 2026-11-19 修（第八轮 P3）：超时/抛错的钩子，僵尸 promise 仍可能在
        // 之后才完成对 messages 的改写 —— 上面的比对在 await 返回时就已经结束，
        // 延迟改写落在请求前无人检查。给 guard 场景补一个延迟复核：超时窗口
        // 过后重验稳定区，被改了就还原并停用（僵尸不可取消，只能事后撤销）。
        if (before) {
          const delay = (Number.isFinite(this.hookTimeoutMs) && this.hookTimeoutMs > 0)
            ? this.hookTimeoutMs + 1000 : 6000;
          setTimeout(() => {
            try {
              const v = stablePrefixViolation(before, context.messages);
              if (v) {
                restoreStablePrefix(before, context.messages);
                skill.loadError = `钩子${v}（超时后延迟复核检出）：已还原其改写并停用该 Skill`;
                this.#warn(id, skill.loadError, null);
              }
            } catch { /* ignore */ }
          }, delay).unref?.();
        }
      }
    }
    return results;
  }

  /**
   * 收集提示词片段。priority 降序（数字大的更靠前），
   * 且一律排在核心系统提示词之后由 prompt.js 决定插入位置。
   */
  getPromptSections(context = {}) {
    const out = [];
    for (const skill of this.registry.list()) {
      const st = this.isActive(skill.manifest.id, context);
      if (!st.active) continue;
      const sections = skill.manifest.prompt?.sections || [];
      for (const s of sections) out.push({ ...s, skillId: skill.manifest.id });
      // 动态片段：Skill 可选实现 promptSections(context)
      if (typeof skill.promptSections === 'function') {
        try {
          const dyn = skill.promptSections(context);
          for (const s of dyn || []) {
            if (!s?.content) continue;
            // priority 的显式 0 是合法值（排最末，缓存热区用）——不能用 `|| 40` 兜底，
            // 否则 0 被 falsy 吞掉变回 40，"排到最末"的意图静默失效。
            const p = finiteOr(s?.priority, 40);
            out.push({
              id: String(s.id || `${skill.manifest.id}-dynamic`),
              title: String(s.title || ''),
              content: String(s.content),
              priority: Math.min(99, p),
              // ⚠️ volatile 必须显式透传（2026-10-23）：本分支是**逐字段重建**对象，
              //    不写在这里的字段会被静默丢掉。插件即使返回 `volatile: true`，
              //    到了 buildSystemPrompt 也会变回普通段、继续留在系统提示里，
              //    击穿前缀缓存 —— 而且没有任何报错，只有 [body-lcp] 能看出来。
              //    只认严格的 true：避免 "false"/1 这类真值被误判成易变段。
              ...(s.volatile === true ? { volatile: true } : {}),
              skillId: skill.manifest.id
            });
          }
        } catch (error) {
          this.#warn(skill.manifest.id, 'promptSections 失败', error);
        }
      }
    }
    // 去重（同 id 后写覆盖），再按 priority 降序。
    // ⚠️ 同优先级必须再按 id 定序（2026-09-25）：加载器是缓存击穿式重扫
    //    （plugin-loader.js 用 import(url + '?t=Date.now())，每次重扫都是新实例），
    //    注册顺序受异步加载完成顺序影响 —— 不加第二排序键时，同优先级片段的
    //    相对顺序会在重扫后漂移，系统提示字节变化 → 前缀缓存整段失效（实测过）。
    const byId = new Map();
    for (const s of out) byId.set(s.id, s);
    return [...byId.values()].sort((a, b) =>
      (b.priority || 0) - (a.priority || 0)
      || String(a.id ?? '').localeCompare(String(b.id ?? '')));
  }

  /** LLM 请求参数转换器（按注册顺序串行，后者能看到前者的输出）。 */
  getRequestTransforms(context = {}) {
    return this.getCapabilityProviders('llm.request-params', context).map((p) => p.fn);
  }

  /** LLM 响应转换器。 */
  getResponseTransforms(context = {}) {
    return this.getCapabilityProviders('llm.response', context).map((p) => p.fn);
  }

  /** LLM usage 附加统计（如 reasoning tokens）。 */
  getUsageTransforms(context = {}) {
    return this.getCapabilityProviders('llm.usage', context).map((p) => p.fn);
  }

  /**
   * 请求失败后是否可以"换个姿势重试"。
   * Skill 只给建议，真正的重试仍由 llm.js 执行 —— 这样超时、abort、
   * 计费、日志、fallback 模型都不会被绕过。
   */
  getRetryAdvisors(context = {}) {
    return this.getCapabilityProviders('llm.retry-advisor', context).map((p) => ({ fn: p.fn, skillId: p.skillId }));
  }

  /** 工具可用性附加判断器：Skill 可以否决自己注册的工具。 */
  getToolGuards(context = {}) {
    return this.getCapabilityProviders('tool.guard', context).map((p) => ({ fn: p.fn, skillId: p.skillId }));
  }

  // ── 汇总 ────────────────────────────────────────────────────────────────

  /** 给 /api/status 用的紧凑摘要。 */
  summary(context = {}) {
    const list = this.list(context);
    return {
      total: list.length,
      active: list.filter((s) => s.active).length,
      disabled: list.filter((s) => s.loaded && !s.enabled).length,
      broken: list.filter((s) => !s.loaded).length,
      capabilities: this.capabilities.list().sort()
    };
  }

  /** 记录一个 Skill 的运行期错误（UI 展示"上次出错"）。 */
  recordError(id, error) {
    const msg = String(error?.message ?? error ?? '').slice(0, 300);
    if (msg) this.errors.set(String(id), msg);
  }

  #warn(id, message, error) {
    // error 可空：护栏检出类场景没有异常对象可附（拦截动作本身在调用处完成），
    // 早先直接传 null 会让日志尾缀一个裸 "：null"（2026-10-19 修）。
    const detail = error?.message ?? error;
    const text = detail == null ? `[skill:${id}] ${message}` : `[skill:${id}] ${message}：${detail}`;
    try { this.log(text); } catch { /* 日志失败不影响主流程 */ }
    this.recordError(id, error);
  }

  #safeCall(skill, method, arg) {
    const fn = skill?.[method];
    if (typeof fn !== 'function') return;
    try {
      const r = fn(arg);
      // 2026-11-27 BUGHUNT-Y1 BUG-3：async 的 activate/deactivate 返回的
      // rejected Promise 此前无人处理 → unhandledRejection，而调用方同步拿到
      // true 误报"已生效"。接住它并记同一个错误通道。
      if (r && typeof r.then === 'function') {
        Promise.resolve(r).catch((error) => this.#warn(skill.manifest.id, `${method} 失败`, error));
      }
    } catch (error) { this.#warn(skill.manifest.id, `${method} 失败`, error); }
  }

  #withTimeout(promise, id) {
    if (!this.hookTimeoutMs || !Number.isFinite(this.hookTimeoutMs)) return promise;
    let timer = null;
    const guard = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new SkillError(SKILL_ERROR.TIMEOUT, `Skill ${id} 执行超时（${this.hookTimeoutMs}ms）`)), this.hookTimeoutMs);
      // ⚠️ 这里**不能** unref：
      //    unref 后，如果 hook 自身永不 resolve 且当时没有其它任务让事件循环保持活跃
      //    （例如脚本里单独跑一次 hook），Node 会直接退出进程 —— 超时永远不触发，
      //    表现为"调用一个卡死的 Skill，进程静默消失"。
      //    定时器不会被漏掉：无论谁先结束，.finally 都会 clearTimeout。
    });
    return Promise.race([promise, guard]).finally(() => { if (timer) clearTimeout(timer); });
  }
}

/**
 * 进程级单例：所有模块共享同一份 Skill 状态。
 *
 * 0.4.9.3：从 const 改成 let，并开放 setSkillManager。
 * 依赖 ESM 的 live binding —— 15 个文件里 232 处 `skillManager.xxx()` 调用一行都不用改，
 * 换掉实例后它们自动看到新的。用于测试注入假管理器、或启动组合替换整套插件治理。
 */
export let skillManager = new SkillManager();

/**
 * 替换插件管理器实例。传 null 会恢复成一个全新的空管理器。
 * @param {SkillManager | null} instance
 */
export function setSkillManager(instance) {
  skillManager = instance instanceof SkillManager ? instance : new SkillManager();
  return skillManager;
}

/** 当前管理器是否被替换过（诊断用）。 */
export function isSkillManagerReplaced() {
  return !(skillManager instanceof SkillManager) || skillManager.__replaced === true;
}
