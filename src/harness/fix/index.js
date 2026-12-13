// 自动修复（self-fix）—— 带两道人工闸的修复链路的行为层入口。
//
// 全链路（每一步都对应一个 capability，核心只按能力名取，不 import 本插件）：
//
//   fix.prompt  拼提案 prompt（本地读文件片段，不调模型）
//   fix.parse   解析提案 JSON（校验 P1 schema / P8 单一目标 / P9 计划完整性）
//   fix.create  落一笔工单（status=proposed），发一次性 approvalToken  ← 闸①之前，不写任何真实文件
//   fix.apply   校验令牌 → 把 hunks 确定性地写进暂存区 → 跑协议闸      ← 闸①在这里被强制执行
//   fix.verify  跑白名单验证器（沙箱），记一轮
//   fix.rerun   同一版本重跑（不改码），限次
//   fix.commit  快照 → 写真实文件（唯一允许写真实路径的地方）
//   fix.rollback 从快照回滚
//   fix.discard 丢弃（理由落盘）
//   fix.list / fix.detail / fix.delete / fix.prune / fix.export / fix.status
//
// ── 与 self-doctor 的关系 ──
//   软依赖：`api.capability('doctor.scan-project')` 拿来跑"自检扫描"对比。
//   self-doctor 没装或没开 → 该项验证降级为 skip，其余照跑（不把整条链路堵死）。
//
// ── 红线 ──
//   1. 本插件所有写盘都在 <DATA_DIR>/plugin-data/self-fix/ 之下，唯一的例外是 fix.commit，
//      且它必须先成功落快照 + fsync 才允许写真实文件。
//   2. 模型没有任何写盘工具 —— "应用改动"是把提案里的 hunks **确定性地**套到暂存区副本上，
//      不是让模型再写一遍文件。这样 P2（最小改动）才有可能被静态校验。
//   3. 默认关闭（enabledByDefault:false + fixEnabled:false 双保险）。

import fs from 'node:fs';
import { expiredSince } from '../../elapsed.js';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
// 数据目录的唯一真源：config.js 已处理 QQ_AGENT_DATA_DIR / PROFILE 推导。
// 不再自行 `|| '.'` 回落到 cwd —— headless / 单测里 cwd 不是数据目录，
// 会把审计记录写到工作目录、并让多个进程互相串数据（安全审查项）。
import { DATA_DIR } from '../../config.js';
import {
  ensureDir, newFixId, newApprovalToken, sanitizeId, fixesDir,
  stagingDir, sandboxDir, backupDir, recordFile,
  readRecord, writeRecord, writeVerify, readVerify, listRecords, deleteRecord, pruneRecords,
  resolveTarget, stagedPath, backupPath, commit, rollback,
  writeJsonAtomic, diffStat, simpleDiff, sha1
} from './core.js';
import { runProtocolGate, runVerifyPlan, validateManifestFile, VERIFIERS, VERIFIER_IDS } from './checks.js';
import { buildProposePrompt, parseProposal, applyHunks } from './prompt.js';
import { buildEvidencePack, packToMarkdown, buildDocx, buildReportPrompt, parseReport, grepLogs } from './doc.js';

const DEFAULTS = {
  fixEnabled: false,
  maxReruns: 3,
  maxVerifyRounds: 8,
  verifyTimeoutSec: 30,
  auditKeepDays: 90,
  auditMaxRecords: 500,
  snapshotKeepDays: 30,
  allowCoreFiles: false
};

let cfg = () => DEFAULTS;
let log = (..._a) => {};

/**
 * 批准票据的有效期（2026-10-28 审计 M4）。
 * 票据不再随 propose / detail 下发，只在人工点「批准并应用」时由 fix.approve 现签，
 * 因此必须有时效 —— 否则一张票可以躺在页面里无限期等待"自动"使用。
 */
const APPROVAL_TTL_MS = 10 * 60 * 1000;

let root = null;        // <DATA_DIR>/plugin-data/self-fix
let dataRoot = null;    // <DATA_DIR>（寻址 scope='data' 用）
let appRoot = null;     // resources/app（寻址 scope='code' 用）
let projectRoot = null; // 项目根（.workbuddy/tools 在这里）
let logsDir = null;
let isEnabled = false;

function ctxOf() {
  return {
    root, dataRoot, appRoot, projectRoot, logsDir,
    nodePath: process.execPath,
    timeoutSec: Math.max(5, Number(cfg().verifyTimeoutSec) || 30),
    sandbox: null
  };
}

function nowEnabled() {
  return cfg().fixEnabled === true;
}

function guardEnabled() {
  if (!nowEnabled()) return { ok: false, available: true, enabled: false, error: '「自动修复」未启用（自检 → 自动修复 页可当场开启）' };
  return null;
}

// ── 相关文件收集（给提案 prompt 用）────────────────────────────────────────
//
// 为什么在插件侧做：这与 doctor-tools 的"沙箱是唯一路径解析入口"同一逻辑 ——
// 核心不该懂路径规则。核心只把 question/answer/target 交给插件，插件回一段拼好的 prompt。

const WINDOW = 60;      // 命中行上下各留多少行
const MAX_CHARS = 24000;
const MANIFEST_PATH_RE = /^(?:plugins|skills)\/[^/]+\/(?:plugin|skill)\.json$/i;

function readWindow(abs, line) {
  let text = '';
  try { text = fs.readFileSync(abs, 'utf8'); } catch { return null; }
  const lines = text.split('\n');
  const c = Number(line) || 0;
  const lo = c > 0 ? Math.max(1, c - WINDOW) : 1;
  const hi = c > 0 ? Math.min(lines.length, c + WINDOW) : Math.min(lines.length, 240);
  const body = lines.slice(lo - 1, hi)
    .map((l, i) => `${String(lo + i).padStart(5)}| ${l}`).join('\n');
  return { total: lines.length, excerpt: body.slice(0, MAX_CHARS) };
}

/** 从诊断结论里抠出被提到的文件名，作为"顺带看看"的候选。 */
function mentionedFiles(text, appRoot) {
  const out = new Set();
  const re = /([\w./-]+\.(?:js|mjs|cjs|json|css|html))/g;
  let rootReal = '';
  try { rootReal = fs.realpathSync(appRoot); } catch { return []; }
  let m;
  while ((m = re.exec(String(text || '')))) {
    const rel = m[1].replace(/\\/g, '/').replace(/^\.\//, '');
    if (!/^(src|ui|plugins|skills)\//.test(rel)) continue;
    if (rel.split('/').includes('..')) continue;
    if (/(^|\/)node_modules\//.test(rel)) continue;
    const abs = path.join(appRoot, rel);
    let real;
    try { real = fs.realpathSync(abs); } catch { continue; }
    const inside = path.relative(rootReal, real);
    if (inside === '..' || inside.startsWith('..' + path.sep) || path.isAbsolute(inside)) continue;
    out.add(rel);
    if (out.size >= 3) break;
  }
  return [...out];
}

function collectRelevantFiles({ target, answer }) {
  const files = [];
  const push = (rel, line, scope = 'code') => {
    // 2026-12-06（审计 P1）：这里以前直接 path.join 读任意文件，绕开了
    // resolveTarget 的凭据/用户数据/L0/realpath 四道闸，能把 config.json 或
    // messages/*.json 拼进 prompt。现在所有候选都先过同一套写入闸（只读用途，
    // 但拒读规则与拒写一致）。
    const r = resolveTarget(root, appRoot, dataRoot, { scope, path: rel });
    if (!r.ok) return;
    if (files.some((f) => f.path === r.rel)) return;
    const w = readWindow(r.abs, line);
    if (!w) return;
    files.push({ scope: r.scope, path: r.rel, level: r.level, lines: w.total, excerpt: w.excerpt });
  };
  if (target?.file) push(String(target.file).replace(/\\/g, '/'), target.line, target.scope === 'data' ? 'data' : 'code');
  for (const rel of mentionedFiles(answer, appRoot)) push(rel, 0);
  return files;
}

// ── 暂存区写入（确定性地套 hunks）──────────────────────────────────────────

/**
 * 把一个改动项的 hunks 套到"改动前文本"上，写进暂存区。
 * 改动前文本的来源：真实文件（首次 apply）—— 因为暂存区是"待落地的完整新版本"。
 */
function stageOne(id, change) {
  const r = resolveTarget(root, appRoot, dataRoot, change);
  if (!r.ok) return { ok: false, error: r.error };
  if (r.level === 'L1' && cfg().allowCoreFiles !== true) {
    return { ok: false, error: `核心文件默认不允许修改（${change.path}）—— 需要在设置里打开「允许修改核心代码」` };
  }
  let before = '';
  let exists = false;
  try { before = fs.readFileSync(r.abs, 'utf8'); exists = true; } catch { before = ''; }
  if (!exists && !change.hunks.some((h) => h.from <= 1)) {
    // 新文件：必须从第 1 行开始写整段，否则会静默产出半截文件
    return { ok: false, error: `目标文件不存在（${change.path}）：新建文件时 hunk 必须从第 1 行开始` };
  }
  let after;
  try { after = applyHunks(before, change.hunks); }
  catch (e) { return { ok: false, error: `应用 hunks 失败（${change.path}）：${e?.message || e}` }; }
  const st = stagedPath(root, id, change);
  ensureDir(path.dirname(st));
  fs.writeFileSync(st, after, 'utf8');
  return { ok: true, path: change.path, level: r.level, isNew: !exists, stat: diffStat(before, after) };
}

/**
 * 算一份改动预览（改动前 / 改动后 / diff 行），给 UI 与报告用。
 *
 * ⚠️ 闸① 之前**暂存区里还没有文件**（批准前一个字节都不写），所以这里必须能
 *    在内存里把 hunks 套一遍得到"改后文本"。否则提案卡会显示成"整份文件被删光了" ——
 *    那会让所有人在批准前误判。批准之后暂存区就有文件了，两条路径结果一致。
 */
function previewAll(id, rec) {
  const readMaybe = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return null; } };
  return (rec?.proposal?.changes || []).map((c) => {
    const r = resolveTarget(root, appRoot, dataRoot, c);
    const st = stagedPath(root, id, c);
    const exists = fs.existsSync(st);
    const before = (exists ? readMaybe(backupPath(root, id, c)) : null)
      ?? (r.ok ? readMaybe(r.abs) : null)
      ?? '';
    const after = exists ? (readMaybe(st) ?? '') : applyHunks(before, c.hunks || []);
    return {
      scope: c.scope, path: c.path, level: r.ok ? r.level : (c.level || '?'), intent: c.intent,
      staged: exists,
      stat: diffStat(before, after),
      lines: simpleDiff(before, after, 2),
      protocol: (rec.protocol?.violations || []).filter((v) => (v.title || '').includes(c.path) || (v.detail || '').includes(c.path))
    };
  });
}

/**
 * 工单的"可对外"视图：绝不把 approval.token 送出 HTTP 边界。
 * 人工闸①的一次性票据只能由 fix.approve 现签并直接回给调用方；
 * detail / create / list / apply失败 / rollback 这些入口一律走这里脱敏。
 * 只保留票据的"状态"字段（是否已批准/消费/签发时间），供界面显示 approvable。
 */
function publicRecord(rec) {
  if (!rec || typeof rec !== 'object') return rec;
  const a = rec.approval && typeof rec.approval === 'object' ? rec.approval : {};
  return {
    ...rec,
    approval: {
      ...a,
      token: ''   // 明文票据绝不外泄；界面用 approvable 判断是否显示批准入口
    }
  };
}

function summarize(rec) {
  return {
    id: rec.id, createdAt: rec.createdAt, updatedAt: rec.updatedAt, status: rec.status,
    question: rec.question || '', target: rec.target || {},
    rootCause: rec.proposal?.rootCause || '',
    paths: (rec.proposal?.changes || []).map((c) => `${c.scope === 'data' ? 'data:' : ''}${c.path}`),
    noChange: rec.noChange === true || !(rec.proposal?.changes || []).length,
    blocking: rec.protocol?.blocking || 0,
    warn: (rec.protocol?.violations || []).filter((v) => v.level === 'warn').length,
    rounds: (rec.rounds || []).length,
    reruns: rec.decision?.reruns || 0,
    verdict: rec.decision?.verdict || null,
    reason: rec.decision?.reason || '',
    unverifiable: rec.proposal?.unverifiable || []
  };
}

// ── 批准令牌的生命周期（2026-10-21 修）──────────────────────────────────
//
// 问题（外部反馈）：模型把代码改到闸门能通过了，闸门却始终不放行。
//   根因不是闸门判定，而是 approve 令牌只消费、不归还：
//     fix.apply 置 consumed=true → 自验失败(status=failed) / 人工回滚(rolled-back)
//     → 再想 apply 直接 403「批准令牌已使用过」，而 commit 又要求 status=verified
//     → 这笔工单就此死透，界面上表现为"改好了、点了没反应"。
//
// 修法两条，缺一不可：
//   ① 令牌绑定**提案内容**（指纹）：人工批准的是这份 diff，不是这个工单号。
//      内容改了就作废旧令牌、要求重新批准 —— 这是安全性，不能靠"允许重复 apply"换来。
//   ② 失败/回滚时**重发**令牌并把状态退回 proposed：工单能继续用，但每次都是新的一次人工批准。

/**
 * 提案指纹：内容任何一处变化都会变。旧记录没有该字段时按"无指纹"处理（向后兼容）。
 *
 * 2026-11-29（P2-2）：hunks 是**行号**驱动的，基文件在批准窗口内被改动会让
 * from=N 套到错误的行上，而验证拿"暂存 vs 当前文件"算 diff 天然吻合、察觉不到。
 * 因此每个 change 的**基内容 sha1** 也进指纹（有值时才进，老工单没有该字段
 * 时指纹保持旧口径，避免历史工单全部失效）。
 */
function proposalFingerprint(p) {
  const changes = (Array.isArray(p?.changes) ? p.changes : []).map((c) => ({
    scope: String(c?.scope || 'code'),
    path: String(c?.path || ''),
    level: String(c?.level || ''),
    intent: String(c?.intent || ''),
    // 有基内容 sha1 才纳入 —— 老工单无此字段，指纹须与旧算法一致。
    ...(c?.baseSha1 ? { baseSha1: String(c.baseSha1) } : {}),
    hunks: (Array.isArray(c?.hunks) ? c.hunks : []).map((h) => [
      Number(h?.from) || 0, Number(h?.to) || 0, String(h?.replacement ?? '')
    ])
  }));
  return sha1(JSON.stringify({
    rootCause: String(p?.rootCause || ''),
    expectedEffect: String(p?.expectedEffect || ''),
    rollback: String(p?.rollback || ''),
    changes
  }));
}

/** 读一个改动项当前基文件的 sha1；文件不存在（新建）时按空串算。 */
function baseSha1Of(change) {
  const r = resolveTarget(root, appRoot, dataRoot, change);
  if (!r.ok) return '';
  try { return sha1(fs.readFileSync(r.abs, 'utf8')); } catch { return ''; }
}

/**
 * 提案阶段给每个 change 打上基内容 sha1（只打一次：缺字段才写）。
 * 调用点：fix.create 预检之后、算批准指纹之前。
 */
function stampBaseline(rec) {
  for (const c of (rec?.proposal?.changes || [])) {
    if (!c || typeof c !== 'object' || c.baseSha1) continue;
    c.baseSha1 = baseSha1Of(c);
  }
}

/**
 * apply / commit 前复核基文件：返回首个漂移项，没漂移返回 null。
 * 老工单（无 baseSha1）跳过 —— 向后兼容，不把历史工单全部卡死。
 */
function findBaselineDrift(rec) {
  const written = new Set(
    (rec?.snapshot?.written || []).map((f) => `${String(f?.scope || 'code')}:${String(f?.path || '')}`)
  );
  for (const c of (rec?.proposal?.changes || [])) {
    if (!c?.baseSha1) continue;
    // 部分落地后重试：本工单自己已经写成功的文件，当前内容当然不等于提案时
    // 的 baseSha1。只对尚未写成功的文件做外部漂移复核。
    if (written.has(`${String(c?.scope || 'code')}:${String(c?.path || '')}`)) continue;
    const now = baseSha1Of(c);
    if (now !== String(c.baseSha1)) {
      return { path: String(c?.path || ''), expected: String(c.baseSha1), actual: now };
    }
  }
  return null;
}

/**
 * 重发一张批准令牌，把工单退回 proposed（detail 接口据此重新下发 approvalTicket）。
 * 只在"改动没有落地、且需要模型/人再试一次"的分支调用：写暂存区失败、自验未通过、人工回滚。
 */
function reissueApproval(rec, why = '') {
  rec.approval = {
    token: newApprovalToken(),
    approvedAt: null,
    consumed: false,
    fingerprint: proposalFingerprint(rec.proposal)
  };
  rec.status = 'proposed';           // 回到"待批准"，不是"已废弃"
  rec.reissues = (Number(rec.reissues) || 0) + 1;
  rec.lastReissueAt = Date.now();
  if (why) rec.reissueReason = String(why).slice(0, 200);
  return rec.approval.token;
}

// ── Skill 接口 ────────────────────────────────────────────────────────────

export function setup(api) {
  cfg = () => ({ ...DEFAULTS, ...(api.config() || {}) });
  log = api.log;

  root = path.join(DATA_DIR, 'plugin-data', 'self-fix');
  // <DATA_DIR> = root 往上两级（root=<DATA>/plugin-data/self-fix）
  dataRoot = path.dirname(path.dirname(root));
  // appRoot：本文件位于 <appRoot>/plugins/self-fix/index.js
  // ⚠️ 必须用 fileURLToPath —— new URL().pathname 在 Windows 上会给 /E:/... 前导斜杠（踩过）
  // 内置化后本文件位于 <appRoot>/src/harness/<mod>/index.js —— 层级比插件期深一层，
  // 优先用宿主注入的 appRoot（见 src/harness/index.js），算错会让自检/修复指向 src/。
  appRoot = api.appRoot || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
  projectRoot = path.dirname(path.dirname(appRoot));
  logsDir = path.join(dataRoot, 'logs');

  try { ensureDir(fixesDir(root)); } catch { /* 无权限时后续每步都会明确报错 */ }

  isEnabled = nowEnabled();
  log(`已启动（自动修复 ${isEnabled ? '开启' : '关闭'}；数据目录 ${root}）；` +
      `可改范围：plugins/ skills/${cfg().allowCoreFiles ? ' + src/ ui/ electron/（核心）' : '（核心默认关闭）'}`);

  // 启动时按保留策略清一次（只清未落地记录；committed 保留以保住回滚能力）
  try {
    const days = Math.max(0, Number(cfg().auditKeepDays) || 0);
    const maxRec = Math.max(0, Number(cfg().auditMaxRecords) || 0);
    const before = days ? Date.now() - days * 86400000 : 0;
    const r = pruneRecords(root, {
      before, maxRecords: days === 0 && maxRec === 0 ? 0 : maxRec, dryRun: false
    });
    if (r.removed) log(`按保留策略清理了 ${r.removed} 笔过期审计记录`);
  } catch (e) {
    log('保留策略清理失败：', e?.message || e);
  }
}

export function deactivate() { /* 无需定时器：全部落盘即时完成 */ }
export function dispose() { deactivate(); }

export const providers = {
  'fix.status': () => {
    const { records, corrupt } = listRecords(root);
    const by = {};
    for (const r of records) by[r.status] = (by[r.status] || 0) + 1;
    return {
      available: true,
      enabled: nowEnabled(),
      root,
      allowCoreFiles: cfg().allowCoreFiles === true,
      limits: {
        maxReruns: Number(cfg().maxReruns) || 3,
        maxVerifyRounds: Number(cfg().maxVerifyRounds) || 8,
        verifyTimeoutSec: Number(cfg().verifyTimeoutSec) || 30,
        auditKeepDays: Number(cfg().auditKeepDays) || 0,
        auditMaxRecords: Number(cfg().auditMaxRecords) || 0
      },
      verifiers: VERIFIERS.map((v) => ({ id: v.id, label: v.label, hard: !!v.hard, desc: v.desc })),
      counts: { total: records.length, byStatus: by, corrupt }
    };
  },

  'fix.list': ({ status = '', limit = 200 } = {}) => {
    const { records, corrupt } = listRecords(root);
    const filtered = status ? records.filter((r) => r.status === status) : records;
    return { records: filtered.slice(0, Math.max(1, Number(limit) || 200)).map(summarize), total: filtered.length, corrupt };
  },

  'fix.detail': ({ fixId } = {}) => {
    const rec = readRecord(root, fixId);
    if (!rec) return { ok: false, error: '工单不存在' };
    return {
      ok: true, record: publicRecord(rec), summary: summarize(rec),
      preview: previewAll(rec.id, rec),
      verify: readVerify(root, rec.id) || { rounds: [] },
      backupExists: fs.existsSync(backupDir(root, rec.id)),
      // ⚠️ 2026-10-28 修（审计 M4）：**不再回传明文票据**。
      //    原实现把 approvalToken 直接放进 detail 响应，于是任何 API 客户端
      //    （包括模型经 dev_run 发的请求）读一次 detail 就能自动串起 propose→apply，
      //    人工闸①退化成装饰。现在 detail 只说明"这笔可批准"，票据由 fix.approve
      //    在人工点击时现签（一次性 + 10 分钟有效 + 与内容指纹绑定）。
      approvable: rec.status === 'proposed' && !!rec.approval && !rec.approval.consumed
    };
  },

  /** 拼提案 prompt（不调模型）。 */
  'fix.prompt': ({ fixId, question = '', answer = '', target = null, extraNote = '' } = {}) => {
    const g = guardEnabled(); if (g) return g;
    const actualFixId = String(fixId || '').trim() || newFixId();
    const files = collectRelevantFiles({ target, answer });
    const p = buildProposePrompt({ fixId: actualFixId, question, answer, target, files, extraNote });
    return { ok: true, fixId: actualFixId, sys: p.sys, user: p.user, files: files.map((f) => ({ path: f.path, level: f.level, lines: f.lines })) };
  },

  /** 解析提案（不调模型）。 */
  'fix.parse': ({ text } = {}) => {
    const r = parseProposal(text);
    if (!r.ok) return { ok: false, error: r.error };
    return { ok: true, proposal: r.proposal };
  },

  /** 落一笔工单（status=proposed）。**不写任何真实文件**。 */
  'fix.create': ({ fixId = '', question = '', answer = '', target = null, proposal = null, model = '' } = {}) => {
    const g = guardEnabled(); if (g) return g;
    if (!proposal || !Array.isArray(proposal.changes)) return { ok: false, error: '缺少 proposal' };
    // 空提案 = 「本次无需代码修复」（prompt 允许的合法产物，见 checks.js 的同名注释）。
    // 标出来，好让界面把它显示成正常终态，而不是"被闸门拦下的失败单"。
    const noChange = proposal.changes.length === 0;
    // prompt 阶段已经生成过 fixId；create 复用它，模型在 prompt 里看到的工单号
    // 才和实际工单一致。自定义 id 只接受安全字符且不能覆盖已有工单。
    const preferred = String(fixId || '').trim();
    const candidate = preferred ? sanitizeId(preferred) : '';
    const id = candidate && candidate !== 'fix' && !readRecord(root, candidate) ? candidate : newFixId();
    const rec = {
      id,
      createdAt: Date.now(), updatedAt: Date.now(),
      status: 'proposed',
      noChange,
      question: String(question).slice(0, 2000),
      answer: String(answer).slice(0, 8000),
      model: String(model || ''),
      target: {
        file: String(target?.file || proposal.changes[0]?.path || '').replace(/\\/g, '/'),
        line: Number(target?.line) || 0,
        ruleId: String(target?.ruleId || ''),
        title: String(target?.title || '')
      },
      proposal,
      protocol: null,
      rounds: [],
      approval: {
        token: newApprovalToken(),
        approvedAt: null,
        consumed: false,
        // 指纹先留空：协议闸预检会**改写 change.level**（checks.js:142 按路径重算等级），
        // 必须在预检之后再算，否则 create 与 apply 两端算出的指纹天然不一致。
        fingerprint: ''
      },
      decision: null,
      snapshot: { files: [] },
      appliedAt: null, committedAt: null
    };
    // 预检一次协议闸（不改 status，只是让闸① 的界面上能有结论可看）。
    // preview:true —— 此刻暂存区还没生成（批准前不写盘），协议闸改用 hunks 在内存里
    // 套出改后文本再做 P2/P6 检查。原实现不传这个参数，预检恒报「P2 暂存区缺少文件」，
    // 人工看到的是必然成立的假阻断（2026-10-28 审计 M3）。
    try { rec.protocol = runProtocolGate(root, appRoot, dataRoot, rec, { preview: true }); } catch (e) { rec.protocol = { passed: false, blocking: 1, violations: [{ code: 'P?', level: 'block', title: '协议闸预检失败', detail: String(e?.message || e) }] }; }
    // 预检会归一化 changes（含 level）—— 指纹必须在这一步之后算，才是"用户将看到并批准的那份内容"
    // 2026-11-29（P2-2）：先把每个目标文件的基内容 sha1 打进提案，再算指纹。
    stampBaseline(rec);
    rec.approval.fingerprint = proposalFingerprint(rec.proposal);
    writeRecord(root, id, rec);
    // ⚠️ 不回传 approvalToken（审计 M4）：票据改由 fix.approve 在人工点击时签发。
    return { ok: true, fixId: id, record: publicRecord(rec), summary: summarize(rec), noChange };
  },

  /**
   * 闸① 的「换票」：人工点「批准并应用」时调用，现签一张一次性票据。
   *
   * 为什么单独一个动作（2026-10-28 审计 M4）：票据原先由 propose / detail 直接下发，
   * 任何能发 HTTP 的客户端（含模型经 dev_run）都能自动串起 propose→apply。
   * 拆出这一步后，自动链路至少要显式走一遍"批准"语义，且会在工单里留下 issuedAt
   * —— 审计时能看清"谁在什么时候申请了批准"。这不是密码学意义上的人机边界，
   * 而是把"静默自动批准"变成"必须显式调用批准接口"，并让票据短命。
   */
  'fix.approve': ({ fixId } = {}) => {
    const g = guardEnabled(); if (g) return g;
    const rec = readRecord(root, fixId);
    if (!rec) return { ok: false, error: '工单不存在' };
    if (rec.noChange === true || !(rec.proposal?.changes || []).length) {
      return { ok: false, noChange: true, error: '本次提案没有任何改动（判定为「无需代码修复」）—— 无需批准。' };
    }
    if (rec.status !== 'proposed') {
      return { ok: false, error: `工单当前状态是 ${rec.status || '未知'}，只有「待批准」的工单可以批准。` };
    }
    // 每次换票都作废旧票：同一工单不允许两张同时有效
    rec.approval = {
      token: newApprovalToken(),
      approvedAt: null,
      consumed: false,
      issuedAt: Date.now(),
      fingerprint: proposalFingerprint(rec.proposal)
    };
    writeRecord(root, fixId, rec);
    return { ok: true, fixId, approvalToken: rec.approval.token, expiresInMs: APPROVAL_TTL_MS };
  },

  /**
   * 闸①：校验一次性批准令牌 → 把改动写进暂存区 → 跑协议闸。
   * 令牌不对/过期/已用过一律 403 语义（ok:false），**什么都不做** ——
   * 这让"人工批准"成为后端绕不过去的门，而不是界面上的一个装饰按钮。
   */
  'fix.apply': ({ fixId, approvalToken, extraNote = '' } = {}) => {
    const g = guardEnabled(); if (g) return g;
    const rec = readRecord(root, fixId);
    if (!rec) return { ok: false, error: '工单不存在' };
    // 空提案没有任何可应用的内容 —— 明确拒绝，别让它在 apply 之后变成一个"空的暂存区工单"。
    if (rec.noChange === true || !(rec.proposal?.changes || []).length) {
      return { ok: false, noChange: true, error: '本次提案没有任何改动（判定为「无需代码修复」）—— 无需应用，直接丢弃这条即可。' };
    }
    if (!rec.approval || rec.approval.consumed) return { ok: false, code: 403, error: '批准令牌已使用过（一个令牌只能批准一次）' };
    // 票据必须由 fix.approve 现签（审计 M4 补强）：create / reissue 阶段生成的占位票据
    // 没有 issuedAt。过去 apply 对"无 issuedAt"直接跳过 → 只要能从 detail/create/rollback
    // 读到那枚占位票据，就能静默串起 propose→apply，人工闸①退化成装饰。现在一律要求
    // issuedAt 存在且未过期；唯一签发入口是 fix.approve（UI 点「批准并应用」时调用）。
    if (!Number(rec.approval.issuedAt)) {
      return { ok: false, code: 403, error: '批准票据必须由人工点击「批准并应用」现签 —— 请先批准再应用。' };
    }
    if (expiredSince(Number(rec.approval.issuedAt), APPROVAL_TTL_MS)) {
      return { ok: false, code: 403, error: '批准票据已过期（10 分钟内有效）—— 请重新点「批准并应用」。' };
    }
    if (String(approvalToken || '') !== String(rec.approval.token || '')) {
      return { ok: false, code: 403, error: '批准令牌不匹配 —— 必须由人工点击「批准并应用」才会带上正确的令牌' };
    }
    // 指纹校验：批准的是"这份提案"，不是"这个工单号"。
    // 没有 fingerprint 的老记录跳过（向后兼容）；新记录一律要求内容未变。
    const currentFp = proposalFingerprint(rec.proposal);
    if (rec.approval.fingerprint && rec.approval.fingerprint !== currentFp) {
      return {
        ok: false, code: 403,
        error: '提案在批准之后又被改动过 —— 旧批准作废。请重新审阅当前提案再批准（工单详情里会给出新的批准入口）。'
      };
    }
    // 2026-11-29（P2-2）：基文件漂移复核。hunks 按提案时的行号算，批准窗口内
    // 基文件被改（同文件另一工单落地 / 用户手改 / dev 模式）再套就是静默套错行 ——
    // 验证拿"暂存 vs 当前文件"算 diff 天然吻合，根本察觉不到。这里在写暂存前拒绝。
    const drift = findBaselineDrift(rec);
    if (drift) {
      rec.status = 'failed';
      rec.failReason = `基文件在提案后已变化（${drift.path}），原 hunk 已过期`;
      rec.lastDrift = { at: Date.now(), ...drift };
      writeRecord(root, fixId, rec);
      return {
        ok: false, code: 403, rePropose: true, drift,
        error: `基文件在提案/批准之后已变化（${drift.path}）：原 hunk 是按旧内容算的行号，`
          + '拒绝套用到新文件上。请基于当前文件重新提案（不要复用旧工单）。'
      };
    }
    if (extraNote) rec.note = String(extraNote).slice(0, 1000);

    const staged = [];
    for (const c of rec.proposal.changes) {
      const r = stageOne(rec.id, c);
      if (!r.ok) {
        // ⚠️ 写暂存区失败**不能**把令牌一起吃掉：修前 consumed 在循环之前就置位，
        //    一次写盘异常 = 这笔工单永久无法再应用（外部反馈的死路）。
        //    现在改为"全部写成功才消费"，失败则原地换一张新票，用户可以立刻重试。
        rec.status = 'failed';
        rec.failReason = r.error;
        reissueApproval(rec, `写暂存区失败：${r.error}`.slice(0, 180));
        writeRecord(root, fixId, rec);
        // 不再回传明文票据：换票后必须重新走 fix.approve 人工批准（票据才有 issuedAt）。
        return { ok: false, error: r.error, applied: staged, retryable: true, reapproved: true };
      }
      staged.push(r);
    }
    // 全部落进暂存区之后再消费令牌 + 记批准时间（commit 据此确认"确有人批准过"）
    rec.approval.consumed = true;
    rec.approval.approvedAt = Date.now();
    rec.status = 'applied';
    rec.appliedAt = Date.now();
    // 新一轮应用从干净快照开始；旧 written 只属于上一轮 commit/回滚，
    // 不能带进新一轮的进度合并（否则回滚会拿旧 hashAfter 与新文件比较）。
    rec.snapshot = { files: [], written: [] };
    rec.protocol = runProtocolGate(root, appRoot, dataRoot, rec);
    // 协议闸会再做一次 changes 归一化（level 等），指纹必须在它之后落定，
    // 否则下一次 apply 算出的指纹会和这里存的不一致（create 里也踩过同一条）。
    rec.approval.fingerprint = proposalFingerprint(rec.proposal);
    writeRecord(root, fixId, rec);
    return { ok: true, fixId, staged, protocol: rec.protocol, preview: previewAll(rec.id, rec) };
  },

  /** 重新跑一次协议闸（人工改过暂存区、或只想复核）。 */
  'fix.gate': ({ fixId } = {}) => {
    const g = guardEnabled(); if (g) return g;
    const rec = readRecord(root, fixId);
    if (!rec) return { ok: false, error: '工单不存在' };
    // 2026-11-29（P3-6）：终态工单的 protocol 是审计字段。原来这里没有
    // guardEnabled / 终态守卫，对已 committed / discarded 的工单重跑会改写它，
    // 让"落地时到底过了哪版闸"失真；终态只读，要再修请新建工单。
    if (rec.status === 'committed' || rec.status === 'discarded') {
      return {
        ok: false,
        error: `工单已处于终态（${rec.status}），不能重跑协议闸 —— protocol 是落地审计的一部分，不应被改写。`
      };
    }
    rec.protocol = runProtocolGate(root, appRoot, dataRoot, rec);
    writeRecord(root, fixId, rec);
    return { ok: true, protocol: rec.protocol };
  },

  /** 自验：跑一遍验证计划（沙箱）。记一轮，更新状态。 */
  'fix.verify': ({ fixId } = {}) => {
    const g = guardEnabled(); if (g) return g;
    const rec = readRecord(root, fixId);
    if (!rec) return { ok: false, error: '工单不存在' };
    // ⚠️ 2026-10-28 修（审计 M1）：原实现没有状态守卫 —— 对已 committed / discarded 的工单
    //    再跑一次 verify，会把 status 覆盖成 verified/failed，落地记录与回滚审计就此失真
    //    （snapshot / committedAt 还在，但"这笔工单最终有没有落地"的判据被抹掉，
    //     而 fix.commit 正是靠 status==='verified' 这一条放行的）。
    //    终态工单只读；要再修请新建工单。
    if (rec.status === 'committed' || rec.status === 'discarded') {
      return {
        ok: false,
        error: `工单已处于终态（${rec.status}），不能再跑自验。需要继续修复请新建工单。`
      };
    }
    if (!Array.isArray(rec.proposal?.changes) || !rec.proposal.changes.length) {
      rec.status = 'verified';
      writeRecord(root, fixId, rec);
      return { ok: true, verify: { plan: [], items: [], passed: true, failCount: 0, failureKey: '' }, note: '本次没有改动，无需自验' };
    }
    const priorRounds = Array.isArray(rec.rounds) ? rec.rounds : [];
    const maxVerifyRounds = Math.max(1, Number(cfg().maxVerifyRounds) || 8);
    if (priorRounds.length >= maxVerifyRounds) {
      return {
        ok: false,
        error: `自验轮次已达上限（${maxVerifyRounds} 次）。请根据当前产物决定通过/丢弃，不要无限重跑到通过。`
      };
    }
    // 沙箱：先把受影响文件复制过去（改动后的版本）
    const sb = sandboxDir(root, rec.id);
    try {
      fs.rmSync(sb, { recursive: true, force: true });
      ensureDir(sb);
      for (const c of rec.proposal.changes) {
        const st = stagedPath(root, rec.id, c);
        const dst = path.join(sb, c.scope === 'data' ? 'data' : 'code', ...String(c.path).split('/'));
        ensureDir(path.dirname(dst));
        fs.copyFileSync(st, dst);
      }
    } catch (e) {
      return { ok: false, error: `准备沙箱失败：${e.message}` };
    }

    const ctx = { ...ctxOf(), sandbox: sb };
    const res = runVerifyPlan(root, appRoot, dataRoot, rec, ctx);

    const n = priorRounds.length + 1;
    // 收敛保护：连续两轮失败项集合没有缩小 → 停（由 routes 读 lastTwoSameFailure 决定）
    const prev = priorRounds[priorRounds.length - 1];
    const sameAsPrev = !!prev?.verify && prev.verify.failureKey === res.failureKey && res.failCount > 0;
    const round = { n, at: Date.now(), verify: res, sameAsPrev };
    rec.rounds = [...priorRounds, round];
    rec.status = res.passed ? 'verified' : 'failed';
    rec.lastVerifyPassed = !!res.passed;
    // 自验没过 → 换一张新票退回"待批准"。
    // 为什么：验失败后工单若停在 failed，apply 会被已消费的令牌挡住，commit 又要求 verified
    //       —— 用户只能看着"改好了却推不动"。换票后模型改完可直接再应用一次。
    // 暂存区**保留**：fix.rerun 仍能对同一份暂存重跑（验证抖动时不丢当前成果）。
    if (!res.passed) reissueApproval(rec, `自验未通过（第 ${n} 轮，${res.failCount} 项失败）`);
    writeRecord(root, fixId, rec);
    writeVerify(root, fixId, { fixId: rec.id, rounds: rec.rounds });

    // 跑完就清沙箱（原始产物已进 rounds[].verify，不需要留目录）
    try { fs.rmSync(sb, { recursive: true, force: true }); } catch { /* ignore */ }

    return { ok: true, round: n, verify: res, sameAsPrev, converged: sameAsPrev };
  },

  /** 闸②的「重跑」：同一版本再跑一遍验证，**不改码**。限次。 */
  'fix.rerun': ({ fixId } = {}) => {
    const g = guardEnabled(); if (g) return g;
    const rec = readRecord(root, fixId);
    if (!rec) return { ok: false, error: '工单不存在' };
    const max = Math.max(0, Number(cfg().maxReruns) || 0);
    const used = Number(rec.decision?.reruns || 0);
    if (used >= max) {
      return { ok: false, error: `重跑已达上限（${max} 次）。真跑有抖动，但不能无限重跑到"通过"为止 —— 请直接看产物决定通过或丢弃。` };
    }
    // 重跑不改码：暂存区原样，只是重新执行一遍验证器
    const out = providers['fix.verify']({ fixId });
    if (!out.ok) return out;
    const rec2 = readRecord(root, fixId);
    rec2.decision = { ...(rec2.decision || {}), reruns: used + 1 };
    writeRecord(root, fixId, rec2);
    return { ok: true, reruns: used + 1, maxReruns: max, round: out.round, verify: out.verify, converged: out.converged };
  },

  /** 闸②的「通过」：快照 → 写真实文件。 */
  'fix.commit': ({ fixId } = {}) => {
    const g = guardEnabled(); if (g) return g;
    const rec = readRecord(root, fixId);
    if (!rec) return { ok: false, error: '工单不存在' };
    if (rec.status === 'committed') return { ok: false, error: '这笔工单已经落地过了' };
    if (!rec.approval?.approvedAt) return { ok: false, error: '没有人工批准的记录，拒绝落地' };
    // 闸②必须真的成立：**必须先通过自验**（status='verified'，由 fix.verify 在 passed 时写入），
    // 否则「闸②」只是个装饰按钮 —— 跳过 verify 直接 commit 会让未经任何验证、协议闸明确不合规的
    // 改动被写进 src/ ui/，随后热重载。这两条是闸②的全部价值所在，不能省。
    if (rec.status !== 'verified') {
      return {
        ok: false,
        error: `尚未通过自验，拒绝落地（当前状态：${rec.status || '未知'}）。`
          + '下一步：在闸②点「运行验证」；若验证项本身要改代码，请改完后重新批准应用（工单详情里会给新的批准入口）。'
      };
    }
    // ⚠️ CHANGELOG:4142：syntax 是硬性项，必须**确实跑过且通过**（skip/缺失都不许落地）。
    //   模型可以在 verifyPlan 里省略 syntax，旧版 runVerifyPlan 只看 anyFailed，于是带
    //   SyntaxError 的 JS 被判 verified 后写进 src/，下次启动整机崩。runVerifyPlan 已收紧
    //   passed，这里在落地前再独立复核一遍最后一轮的 syntax 结果，防旧工单/被改过的记录。
    //   没有 JS 改动时 syntax 本就不产出检查项，这种"合法空跑"不该拦，故先判 hasJs。
    const hasJs = (Array.isArray(rec.proposal?.changes) ? rec.proposal.changes : [])
      .some((c) => /\.(js|mjs|cjs)$/i.test(String(c?.path || '')));
    if (hasJs) {
      const rounds = Array.isArray(rec.rounds) ? rec.rounds : [];
      const lastRows = rounds.length ? (rounds[rounds.length - 1]?.verify?.items || []) : [];
      const syntaxRows = lastRows.filter((i) => i?.verifier === 'syntax');
      if (!syntaxRows.length || syntaxRows.some((i) => i.status !== 'pass')) {
        return {
          ok: false,
          error: '缺少通过的语法检查（syntax）结果：syntax 为硬性项，必须实际运行并通过，'
            + 'skip / 超时 / 省略都不允许落地。下一步：在闸②重新运行验证（确认验证计划包含 syntax）。'
        };
      }
    }
    // ⚠️ fail-closed：`!rec.protocol` 也要拒（2026-10-07 安全验证实测）。
    //   早期写的是 `if (rec.protocol && rec.protocol.passed === false)` ——
    //   protocol 为 null/undefined 时整个协议复检被**跳过**，于是
    //   `{status:'verified', protocol:null}` 就能直接落地（实测真实文件被写入）。
    //   工单是普通 JSON（<DATA_DIR>/plugin-data/self-fix/fixes/*.json），
    //   status/protocol 全部自报、无完整性校验，所以判据必须要求"确凿通过"。
    if (!rec.protocol || rec.protocol.passed !== true) {
      const why = rec.protocol
        ? `协议闸未通过（${rec.protocol.blocking ?? '?'} 项阻断）`
        : '缺少协议闸结果（工单可能被外部改动过）';
      const detail = (rec.protocol?.violations || [])
        .filter((v) => v.level === 'block')
        .map((v) => `${v.code} ${v.title}`).join('；');
      return { ok: false, error: `${why}，拒绝落地。${detail}` };
    }
    // 2026-11-29（P2-2）：落地前再复核一次基文件 —— apply 与 commit 之间
    // （验证轮、人工决断的时间窗）基文件同样可能被改；此时暂存内容是按旧基文件
    // 套出来的，写回真实文件会覆盖掉别人的改动，必须拒绝。
    const drift = findBaselineDrift(rec);
    if (drift) {
      return {
        ok: false, rePropose: true, drift,
        error: `基文件在应用之后、落地之前已变化（${drift.path}）：暂存内容是按旧基文件套的，`
          + '拒绝写回真实文件。请基于当前文件重新提案。'
      };
    }
    // 2026-12-06（审计 P2）：先把“计划清单 + 已写进度”落盘，再开始写真实文件。
    // 进程在写文件后、最终 writeRecord 前崩溃时，工单仍有 partial snapshot，
    // rollback 能按 written 找到备份；不能只把 snapshot 留在内存里。
    // 重试时 commit 会重新走 prepared，必须保留上一轮已写文件，否则工单落盘
    // 进度会在下一次 prepared 被清空，崩溃后回滚又看不见它们。
    const previousWritten = Array.isArray(rec.snapshot?.written) ? rec.snapshot.written : [];
    const mergeWritten = (current) => {
      const map = new Map();
      for (const f of previousWritten) map.set(`${f.scope || 'code'}:${f.path}`, f);
      for (const f of (current || [])) map.set(`${f.scope || 'code'}:${f.path}`, f);
      return [...map.values()];
    };
    const persistProgress = ({ phase, files, written }) => {
      rec.snapshot = {
        files,
        written: mergeWritten(written),
        at: Date.now(),
        partial: true,
        pending: phase === 'prepared' && mergeWritten(written).length === 0
      };
      writeRecord(root, fixId, rec);
    };
    const out = commit(root, rec.id, appRoot, dataRoot, rec, { onProgress: persistProgress });
    if (!out.ok) {
      // 中途失败但部分文件已落地：快照必须写回工单，否则回滚找不到清单。
      // 状态不改成 committed —— 这是部分落地，需要用户明确选择回滚。
      if (out.files?.length && rec?.id) {
        rec.snapshot = {
          files: out.files,
          written: mergeWritten(out.written || []),
          at: Date.now(),
          partial: true
        };
        writeRecord(root, fixId, rec);
      }
      return out;
    }
    // 2026-12-06（审计 P1）：落地后对真实 manifest 再跑一遍 normalizeManifest。
    // 协议闸阶段已做语义 diff；这里防“暂存文件被替换/写入后清单仍不可加载”。
    const manifestErrors = [];
    for (const f of (out.files || [])) {
      if (f.scope !== 'code' || !MANIFEST_PATH_RE.test(String(f.path || ''))) continue;
      const r = resolveTarget(root, appRoot, dataRoot, { scope: 'code', path: f.path });
      if (!r.ok) { manifestErrors.push(`${f.path}：${r.error}`); continue; }
      const fallbackId = path.posix.basename(path.posix.dirname(String(f.path).replace(/\\/g, '/')));
      const err = validateManifestFile(r.abs, fallbackId);
      if (err) manifestErrors.push(`${f.path}：${err}`);
    }
    if (manifestErrors.length) {
      rec.snapshot = { files: out.files, written: out.written || [], at: Date.now() };
      const rb = rollback(root, rec.id, appRoot, dataRoot, rec);
      rec.manifestCheck = { ok: false, errors: manifestErrors, at: Date.now() };
      rec.status = 'failed';
      rec.failReason = `commit 后 manifest 校验失败：${manifestErrors.join('；')}`;
      if (rb.ok) rec.snapshot = { ...rec.snapshot, rolledBackAt: Date.now() };
      else rec.snapshot = { ...rec.snapshot, partial: true };
      writeRecord(root, fixId, rec);
      return {
        ok: false,
        error: `commit 后 manifest 校验失败，已${rb.ok ? '回滚' : '尝试回滚但失败'}：${manifestErrors.join('；')}`,
        manifestErrors,
        rolledBack: rb.ok
      };
    }
    rec.manifestCheck = { ok: true, at: Date.now() };
    // 落地动到内置模块的话，core 里已同步重算过基线（见 core.js refreshTouchedBuiltins）
    for (const b of (out.baseline || [])) log(`已重算内置基线：${b.dir}（${b.files} 个文件）`);
    rec.snapshot = { files: out.files, written: out.written || [], at: Date.now() };
    rec.status = 'committed';
    rec.committedAt = Date.now();
    rec.decision = { ...(rec.decision || {}), verdict: 'accept', decidedAt: Date.now() };
    writeRecord(root, fixId, rec);
    return { ok: true, fixId, files: out.files, coreChanged: out.files.some((f) => f.level === 'L1'), needsRestart: out.files.some((f) => f.level === 'L1') };
  },

  /** 回滚（按工单）。 */
  'fix.rollback': ({ fixId } = {}) => {
    const g = guardEnabled(); if (g) return g;
    const rec = readRecord(root, fixId);
    if (!rec) return { ok: false, error: '工单不存在' };
    // 2026-11-26 终审（P3）：rollback 原本**没有任何状态守卫**，读完工单就直接按快照删/覆盖。
    //   而 reissueApproval 会把状态改回 proposed 并**保留 snapshot**，于是同一张票能被反复
    //   回滚；快照里 isNew 的路径每次都被 rmSync。第一次删掉后若该路径被别的主体重新创建
    //   （另一个工单落地同名文件 / 用户手工恢复 / 插件生成产物），第二次回滚就会删掉
    //   **不属于这笔工单**的文件，而且回滚报告还显示成功。
    //   两个守卫都要有：
    //   ① 只有「确实往磁盘写过」的工单才允许回滚 —— 否则删的是别人写的文件；
    //   ② 同一份快照只能回滚一次 —— 这是 ① 之后唯一还会重复删除的入口。
    //   ⚠️ 不能只判 status==='committed'：commit 中途失败时状态**故意**停在 verified
    //     并留下 snapshot.partial，那条路径必须仍能回滚（见上面 fix.commit 的注释）。
    //   顺序很重要：先判"已经回滚过"，再判"没落地" —— 否则第二次回滚拿到的是
    //   「改动没有落到磁盘上（当前状态：rolled-back）」这种不准确的提示。
    if (rec.snapshot?.rolledBackAt) {
      return {
        ok: false,
        error: '这笔工单已经回滚过了，拒绝再次回滚（重复回滚会误删回滚后重新出现的同名文件）。'
          + '如需重新应用，请重新批准并落地。'
      };
    }
    const applied = rec.status === 'committed' || rec.snapshot?.partial === true;
    if (!applied) {
      return {
        ok: false,
        error: `这笔工单的改动没有落到磁盘上（当前状态：${rec.status || '未知'}），没有可回滚的内容。`
      };
    }
    const out = rollback(root, rec.id, appRoot, dataRoot, rec);
    if (!out.ok) return out;
    for (const b of (out.baseline || [])) log(`已重算内置基线：${b.dir}（${b.files} 个文件）`);
    rec.status = 'rolled-back';
    rec.rolledBackAt = Date.now();
    // 标记这份快照已用掉：reissueApproval 会保留 snapshot，不记这一笔就无法区分
    // 「还没回滚过」和「已经回滚过」。重新落地时 snapshot 会被整体替换，标记自然失效。
    rec.snapshot = { ...(rec.snapshot || {}), rolledBackAt: rec.rolledBackAt };
    // 回滚 = 改动没留在磁盘上。工单不能就此作废：换票退回待批准，
    // 模型可以按新的诊断再改一版、重新走一次人工批准（旧快照与验证轮次都保留）。
    reissueApproval(rec, '已回滚，等待重新批准');
    writeRecord(root, fixId, rec);
    // 不再回传明文票据：回滚后重新批准须走 fix.approve。
    return { ok: true, fixId, ...out };
  },

  /** 丢弃（理由必填并落盘 —— "不采纳"比"采纳"信息量大得多）。 */
  'fix.discard': ({ fixId, reason = '' } = {}) => {
    const g = guardEnabled(); if (g) return g;
    const rec = readRecord(root, fixId);
    if (!rec) return { ok: false, error: '工单不存在' };
    if (rec.status === 'committed') return { ok: false, error: '已落地的工单不能丢弃，请用「回滚」' };
    rec.status = 'discarded';
    rec.decision = { ...(rec.decision || {}), verdict: 'reject', reason: String(reason).slice(0, 1000) || '（未填写理由）', decidedAt: Date.now() };
    writeRecord(root, fixId, rec);
    try {
      fs.rmSync(stagingDir(root, rec.id), { recursive: true, force: true });
    } catch { /* ignore */ }
    return { ok: true, fixId };
  },

  /** 删一笔审计（是否连删快照要显式指定）。 */
  'fix.delete': ({ fixId, deleteSnapshot = false } = {}) => {
    const g = guardEnabled(); if (g) return g;
    return deleteRecord(root, fixId, { deleteBackup: !!deleteSnapshot });
  },

  /** 批量清理（dryRun 先给预览）。 */
  'fix.prune': ({ before = 0, status = '', maxRecords = 0, dryRun = true } = {}) => {
    const g = guardEnabled(); if (g) return g;
    return pruneRecords(root, { before: Number(before) || 0, status: String(status || ''), maxRecords: Number(maxRecords) || 0, dryRun: dryRun !== false });
  },

  /** 导出报告：Markdown（主产物）或 .docx（分发形态）。 */
  'fix.export': ({ fixId, format = 'md' } = {}) => {
    const rec = readRecord(root, fixId);
    if (!rec) return { ok: false, error: '工单不存在' };
    const preview = previewAll(rec.id, rec);
    const pack = buildEvidencePack({ root, rec, preview });
    pack.logs = grepLogs(logsDir, [rec?.target?.file, ...(rec?.proposal?.changes || []).map((c) => c.path), rec?.target?.ruleId].filter(Boolean), { maxFiles: 2, maxLines: 25 });
    const md = packToMarkdown(pack, rec.report || null);
    if (String(format) === 'docx') {
      return { ok: true, format: 'docx', filename: `修复报告-${rec.id}.docx`, buffer: buildDocx(md), markdown: md };
    }
    return { ok: true, format: 'md', filename: `修复报告-${rec.id}.md`, markdown: md };
  },

  /** 报告叙事化的 prompt（核心拿去调模型）。 */
  'fix.report-prompt': ({ fixId } = {}) => {
    const rec = readRecord(root, fixId);
    if (!rec) return { ok: false, error: '工单不存在' };
    const pack = buildEvidencePack({ root, rec, preview: previewAll(rec.id, rec) });
    const p = buildReportPrompt(pack);
    return { ok: true, sys: p.sys, user: p.user };
  },

  /** 存下模型写的叙事（导出时用）。 */
  'fix.report-save': ({ fixId, text } = {}) => {
    const rec = readRecord(root, fixId);
    if (!rec) return { ok: false, error: '工单不存在' };
    const parsed = parseReport(text);
    if (!parsed) return { ok: false, error: '报告叙事不是合法 JSON' };
    rec.report = parsed;
    writeRecord(root, fixId, rec);
    return { ok: true };
  }
};
