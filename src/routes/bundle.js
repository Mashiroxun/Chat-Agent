// 路由域：数据管理：打包 / 接收 / 移植 / 重置 / 背景
//
// 本文件由 src/routes.js 拆分而来（2026-11-04，R164）。**handler 代码逐字节原样搬运**，
// 只换了所在文件与函数外壳 —— 拆分的目的只是把 5248 行的单一函数按域切开，
// 不改任何一条路由的行为。新增路由请按域放进对应文件，不要再往 routes.js 里堆。
import { skillRuntimeContext, configPersistStatus } from './_shared.js';
import { acquireForgeDraftLock } from '../forge-draft-lock.js';
import { sanitizeDraftId } from '../harness/forge/forge-tools.js';
import { logger } from '../logger.js';   // 2026-11-26 修（P3）：日志级别不能当正文参数传
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

/**
 * 揭示目录（2026-11-27 BUGHUNT-W3 BUG-3）。spawn 的 'error' 事件若无人监听
 * 会升级成 uncaughtException 直接崩进程；此前两处 explorer.exe 都没挂监听。
 *
 * 2026-11-27 二修：上一版仍然在 spawn 后**同步**检查 failed 并回 200 ——
 * 'error' 是下一个 tick 才触发，这个判断永远为 false，失败时照样谎报成功。
 * 现在等 'spawn' / 'error' 事件再回包，并加 1.5s 兜底，避免极端环境请求挂死。
 */
function revealDirectory(dir, json, res) {
  let child;
  try {
    child = spawn('explorer.exe', [dir], { detached: true, stdio: 'ignore' });
  } catch (error) {
    if (!res.headersSent) {
      try { json(res, 500, { ok: false, error: String(error?.message ?? error) }); } catch { /* 已断开 */ }
    }
    return;
  }
  let settled = false;
  let timer = null;
  const finish = (code, body) => {
    if (settled) return;
    settled = true;
    if (timer) clearTimeout(timer);
    if (res.headersSent) return;
    try { json(res, code, body); } catch { /* 已断开 */ }
  };
  child.once('spawn', () => finish(200, { ok: true, dir }));
  child.once('error', (error) => finish(500, { ok: false, error: `无法打开目录：${error?.message || error}` }));
  timer = setTimeout(() => finish(200, { ok: true, dir }), 1500);
  timer.unref?.();
  child.unref?.();
}
import { getConfig, updateConfig, DATA_DIR } from '../config.js';
import { skillManager } from '../skills/manager.js';
import { setSkillEnabled } from '../skills/config.js';
import { applyImport, rollbackImport, listBackups } from '../migrate.js';
import {
  listBundleOptions, exportBundle, inspectBundle, moduleZipOf,
  dataDirOf, discardBundle
} from '../bundle.js';

// 重置数据的重入闸（2026-11-18）：连点两次会用"已被清空一半"的目录再备份一次。
let resetInFlight = false;

/**
 * 重置数据的最后一道安全闸：只允许重置“看起来确实是 QQ Agent 数据目录”的路径。
 *
 * 2026-11-27 修（P2）：旧判据是 `basename.startsWith('data')`，于是
 * `QQ_AGENT_DATA_DIR=D:\database` 这种误设也会通过 —— 用户点一下“重置数据”
 * 就会把整个 database 目录备份后清空。现在只认三种强信号：
 *   · 目录里有 config.json（最可靠，正常数据目录一定有）；
 *   · 目录名恰好是 data（默认安装路径）；
 *   · 目录里有 sessions/messages/memory/logs 之一（旧版本/迁移中的目录）。
 * 空目录或名字只是“以 data 开头”的无关目录一律拒绝。
 */
export function looksLikeDataDir(dir) {
  let resolved;
  try { resolved = path.resolve(String(dir || '')); } catch { return false; }
  if (!resolved || resolved === path.parse(resolved).root) return false;
  const base = path.basename(resolved).toLowerCase();
  if (base === 'data') return true;
  if (fs.existsSync(path.join(resolved, 'config.json'))) return true;
  return ['sessions', 'messages', 'memory', 'logs']
    .some((name) => fs.existsSync(path.join(resolved, name)));
}

/** 只保留最近 N 个同级 data.backup-*，避免每次重置都永久多一份完整副本。 */
export function pruneSiblingBackups(dir, keep = 3) {
  try {
    const abs = path.resolve(dir);
    const parent = path.dirname(abs);
    const prefix = `${path.basename(abs)}.backup-`;
    const dirs = fs.readdirSync(parent, { withFileTypes: true })
      .filter((e) => e.isDirectory() && e.name.startsWith(prefix))
      .map((e) => e.name)
      .sort()
      .reverse();
    for (const name of dirs.slice(Math.max(1, keep))) {
      try { fs.rmSync(path.join(parent, name), { recursive: true, force: true }); } catch { /* 删不掉不影响重置 */ }
    }
  } catch { /* 清理失败不影响重置 */ }
}
// 探测结果的"可对外"视图：删掉两枚令牌，只留有无标记。
// 令牌不越过 HTTP 边界的保证在这个纯函数里，路由只负责调它。

export function bundleRoutes(deps, shared) {
  const {
    store, memory, sessions, onebot, orchestrator,
    emit, log,
    // app.js 内部的过程/状态
    localVersion, compareSemver, UPDATE_INFO_URL,
    sanitizeConfig, keyEndpointAllowed, sanitizeProvider,
    // r92：删掉 authorize 的死解构 —— 本文件从未用它，鉴权实际在 app.js
    // 统一执行。留着它会误导后来者以为某条路由漏鉴权。
    readBody,
    qqPortableStatus, qqPortableLogs, launchPortableQQ, stopPortableQQ,
    showPortableQQ, setupPortableQQFromLocal,
    visionScan,
    buildUsageStats, buildUsageBreakdown,
    reloadSkills,
    // 协议端配置探测（见 app.js autoFillProtocol）
    autoFillProtocol, detectProtocol,
    // 协议端进程托管（无窗口启动 + 日志，见 src/protocol-launcher.js）
    protocolLauncher,
    // 协议端「一键接入」向导（登录控制台 → 挑号 → 注入，见 src/protocol-onboard.js）
    protocolOnboard
  } = deps;
  const { bodyOf } = shared;

  return [
    {
      method: 'POST', pattern: '/api/migrate/rollback',
      handler: async ({ req, res, json }) => {
        const body = await bodyOf(req);
        const rebuildChat = async (chatKey) => {
          const ctx = skillRuntimeContext();
          const provs = skillManager.getCapabilityProviders('memory.rebuild', ctx);
          if (!provs.length || typeof provs[0].fn !== 'function') return null;
          const out = provs[0].fn({ chatKey });
          return out?.ok ? { mode: out.mode, added: out.added, chunks: out.chunks } : null;
        };
        try {
          const report = await rollbackImport(body.backupId, {
            // 2026-11-25 修（P1）：回滚前必须把在途尾随消息落盘，否则这些内容既
            // 不在备份快照里、又会随 storeInvalidate 静默丢弃（动态复现消息丢失）。
            storeFlush: (chatKey) => { try { return store?.flushChat?.(chatKey); } catch { return false; } },
            storeInvalidate: (chatKey) => { try { store?.invalidate(chatKey); } catch { /* ignore */ } },
            memoryInvalidate: (chatKey) => { try { memory?.invalidate(chatKey); } catch { /* ignore */ } },
            rebuildChat
          });
          return json(res, report.ok ? 200 : 400, report);
        } catch (error) {
          return json(res, 500, { ok: false, error: String(error?.message ?? error) });
        }
      }
    },
    {
      method: 'GET', pattern: '/api/migrate/backups',
      handler: async ({ res, json }) => {
        try {
          return json(res, 200, { ok: true, backups: listBackups() });
        } catch (error) {
          return json(res, 500, { ok: false, error: String(error?.message ?? error) });
        }
      }
    },
    {
      method: 'GET', pattern: '/api/bundle/options',
      handler: async ({ res, json }) => {
        try { return json(res, 200, listBundleOptions()); }
        catch (error) { return json(res, 500, { ok: false, error: String(error?.message ?? error) }); }
      }
    },
    {
      method: 'POST', pattern: '/api/bundle/export',
      handler: async ({ req, res, json }) => {
        const body = await bodyOf(req);
        try {
          const r = exportBundle({
            modules: Array.isArray(body.modules) ? body.modules : [],
            data: body.data,
            note: body.note,
            appVersion: String(localVersion() || '')
          });
          return json(res, r.ok ? 200 : 400, r);
        } catch (error) {
          return json(res, 500, { ok: false, error: `打包失败：${String(error?.message ?? error)}` });
        }
      }
    },
    {
      // 打开导出目录。固定路径、不接受任何用户参数 —— 没有路径穿越面。
      method: 'POST', pattern: '/api/bundle/reveal',
      handler: async ({ res, json }) => {
        try {
          const dir = listBundleOptions().exportsDir;
          return revealDirectory(dir, json, res);
        } catch (error) {
          return json(res, 500, { ok: false, error: String(error?.message ?? error) });
        }
      }
    },
    {
      // 读包：{ path } 优先（存档包动辄几十 MB，本机直接读盘比 upload 实在），
      // { zipBase64 } 兜底给小包 / 拖拽。只解到临时区，不装任何东西。
      method: 'POST', pattern: '/api/bundle/inspect',
      handler: async ({ req, res, json }) => {
        const body = await bodyOf(req);
        try {
          const base64 = typeof body.zipBase64 === 'string' ? body.zipBase64 : '';
          const r = inspectBundle({
            filePath: String(body.path || ''),
            buffer: base64 ? Buffer.from(base64, 'base64') : null
          });
          return json(res, r.ok ? 200 : 400, r);
        } catch (error) {
          // 不回显 error.message —— 它可能带出磁盘绝对路径（2026-11-16 审计修）。
          return json(res, 500, { ok: false, error: `读取失败（${error?.name || 'Error'}）` });
        }
      }
    },
    {
      // 把包里的扩展送进锻造台暂存区（**不安装**，只产出草稿 + 闸门结论）
      method: 'POST', pattern: '/api/bundle/stage',
      handler: async ({ req, res, json }) => {
        const body = await bodyOf(req);
        const bundleId = String(body.bundleId || '');
        const keys = Array.isArray(body.keys) ? body.keys.map(String) : [];
        if (!bundleId || !keys.length) return json(res, 400, { ok: false, error: '缺少 bundleId / keys' });

        const ctx = skillRuntimeContext();
        const imp = skillManager.getCapabilityProviders('forge.import-zip', ctx)[0];
        if (!imp) return json(res, 200, { ok: false, available: false, error: '扩展锻造台未就绪（内置模块异常）' });

        const drafts = [];
        for (const key of keys) {
          const zip = moduleZipOf(bundleId, key);
          if (!zip) { drafts.push({ key, ok: false, error: '模块缺失或为空' }); continue; }
          let out;
          try { out = imp.fn({ zipBase64: zip.toString('base64'), zipName: `${key.replace(':', '-')}.zip` }); }
          catch (error) { drafts.push({ key, ok: false, error: String(error?.message ?? error) }); continue; }
          if (!out?.ok) { drafts.push({ key, ok: false, rejected: !!out?.rejected, error: out?.error || '导入暂存区失败' }); continue; }

          try { skillManager.getCapabilityProviders('forge.snapshot', ctx)[0]?.fn({ draftId: out.draftId, label: 'pre' }); } catch { /* 快照失败不阻断 */ }
          try {
            skillManager.getCapabilityProviders('forge.save-meta', ctx)[0]?.fn({
              draftId: out.draftId,
              source: 'bundle',
              originName: String(key).split(':')[1] || '',
              requirement: `接收整包导入：${String(key)}`
            });
          } catch { /* 元数据失败只影响展示 */ }

          let gate = null;
          try { gate = skillManager.getCapabilityProviders('forge.gate', ctx)[0]?.fn({ draftId: out.draftId }) || null; }
          catch (error) { gate = { ok: false, error: String(error?.message ?? error) }; }
          drafts.push({ key, ok: true, draftId: out.draftId, gate });
        }
        logger.info('routes', `[bundle] 解包登台：${drafts.filter((d) => d.ok).length}/${keys.length} 个扩展进入暂存区（bundle ${bundleId}）`);
        return json(res, 200, { ok: true, drafts });
      }
    },
    {
      // 一次确认，批量安装。
      // 每个草稿仍然单独签票（票据绑内容摘要、一次性、10 分钟）—— 批量省的只是"点几次"，
      // 不是"验不验"。带上 keyEndpointAllowed：只有控制台发起的请求能签票。
      method: 'POST', pattern: '/api/bundle/install',
      handler: async ({ req, res, json }) => {
        if (!keyEndpointAllowed(req)) {
          return json(res, 403, {
            ok: false,
            error: '确认安装只能从控制台窗口发起（当前请求没有控制台凭据）。'
              + '用外部浏览器打开控制台的话，先在设置里配置「服务 token」，再用 控制台地址?token=<你的token> 打开。'
          });
        }
        const body = await bodyOf(req);
        const items = Array.isArray(body.items) ? body.items : [];
        const enable = body.enable === true;   // 装完是否直接启用（默认不启）
        const ctx = skillRuntimeContext();
        const conf = skillManager.getCapabilityProviders('forge.confirm-ticket', ctx)[0];
        const inst = skillManager.getCapabilityProviders('forge.install', ctx)[0];
        if (!conf || !inst) {
          return json(res, 200, { ok: false, available: false, error: '扩展锻造台版本过旧（缺少「确认票据」能力）—— 请重启应用后再试' });
        }

        const results = [];
        let installed = 0;
        for (const it of items) {
          // 锁键必须与 provider 实际操作的草稿 id 同口径：harness 内部还会再
          // sanitizeDraftId 一次，若这里用原始字符串，`abc!` 与 `abc` 会拿到
          // 两把不同的锁却写同一个目录（适配/升级并发时内容可能错位）。
          const rawDraftId = String(it?.draftId || '').trim();
          if (!rawDraftId) continue;
          const draftId = sanitizeDraftId(rawDraftId);
          // 2026-11-28 修（审查 P2）：整包安装原来全程无锁，绕过了 forge 全域互斥
          // —— 草稿正在跑分钟级适配（LLM 循环持续写盘）时：①装进去的是"适配
          // 中途"的半成品，闸门结论对不上最终内容；②harness forge.install 末尾
          // clearDraft 会把**正在被适配循环写的草稿目录整个删掉**。与 forge.js
          // 同一把锁（routes/_shared.js lockForgeDraft 的底层）：忙的项逐条跳过，
          // 不中断其余项。
          const lock = acquireForgeDraftLock(draftId, '整包安装');
          if (lock.busy) {
            const secs = Math.max(0, Math.round((Date.now() - lock.busy.since) / 1000));
            results.push({ draftId, ok: false, error: `草稿正在被「${lock.busy.kind}」处理（已 ${secs} 秒），本项已跳过` });
            continue;
          }
          let ticket = null;
          let out = null;
          try {
            ticket = conf.fn({ draftId, human: true });
            if (!ticket?.ok) {
              out = { ok: false, error: ticket?.error || '签票失败' };
            } else {
              out = inst.fn({ draftId, confirmIssues: it?.confirmIssues === true, approvalToken: ticket.approvalToken });
            }
          } catch (error) {
            // 2026-11-29 修（回归复查 P2）：conf.fn 原来在 try 之外 —— 能力提供方
            // 抛异常会冲出整个 handler，该草稿的锁要等 10 分钟 TTL 才自愈，且剩余
            // items 一个都不会再处理。现在签票与安装共用同一个 try，任何抛错都
            // 记一条结果并继续下一项。
            out = { ok: false, error: String(error?.message ?? error) };
          }
          lock.release();
          let enabled = enable === true;
          let enabledPersisted = true;
          let enableWarning = '';
          if (out?.ok) {
            installed += 1;
            // 与 /api/forge/install 同口径：默认装成"关闭"，由用户决定何时启用。
            // 整包场景下用户已经在清单里挑过一遍，界面上给了"装完直接启用"开关。
            // 但 setSkillEnabled 只保证内存生效；配置落盘失败时必须如实回报，
            // 否则“装后关闭”会在重启后被清单里的 enabledByDefault:true 覆盖。
            try {
              setSkillEnabled(out.id, enabled);
              const persisted = configPersistStatus();
              enabledPersisted = persisted.saved;
              if (!persisted.saved) {
                enableWarning = `扩展已安装，当前进程也已${enabled ? '启用' : '关闭'}它，`
                  + `但该状态没能写入磁盘（${persisted.warning || '磁盘写入失败'}）。`
                  + `重启后状态可能还原${enabled ? '' : '（若清单 enabledByDefault 为 true 则可能自动启用）'}；`
                  + '请到扩展列表确认并手动调整。';
              }
            } catch (error) {
              enabledPersisted = false;
              enableWarning = `扩展已安装，但写入${enabled ? '启用' : '「装后默认关闭」'}配置失败：`
                + String(error?.message ?? error)
                + '。请立即到扩展列表手动调整；重启后状态可能还原。';
            }
          }
          results.push({
            draftId, ok: !!out?.ok, id: out?.id, dir: out?.dir, error: out?.error,
            ...(out?.ok ? { enabled, enabledPersisted } : {}),
            ...(enableWarning ? { warning: enableWarning, needsAttention: true } : {})
          });
        }
        if (installed) {
          try { await reloadSkills({ reason: 'bundle-install' }); } catch { /* 重扫失败不影响安装结果 */ }
        }
        logger.info('routes', `[bundle] 批量安装：${installed}/${results.length} 成功（${enable ? '已启用' : '装后关闭'}）`);
        const resultWarnings = results.filter((r) => r.warning);
        return json(res, 200, {
          ok: installed > 0, installed, total: results.length, results,
          ...(resultWarnings.length ? {
            saved: false,
            needsAttention: true,
            warning: `有 ${resultWarnings.length} 个扩展的启用/关闭状态没能写入磁盘；重启后可能还原。`
          } : {})
        });
      }
    },
    {
      // 导入包里的数据（会话存档 / 群友印象 / 统计…）。落地逻辑与 migrate.applyImport 同一套：
      // 先备份、可回滚、导入的历史消息一律置已读。
      method: 'POST', pattern: '/api/bundle/import-data',
      handler: async ({ req, res, json }) => {
        const body = await bodyOf(req);
        const dir = dataDirOf(String(body.bundleId || ''));
        if (!fs.existsSync(dir)) return json(res, 400, { ok: false, error: '解包临时区已失效（可能被清理），请重新选择包' });
        const rebuildChat = async (chatKey) => {
          const ctx = skillRuntimeContext();
          const provs = skillManager.getCapabilityProviders('memory.rebuild', ctx);
          if (!provs.length || typeof provs[0].fn !== 'function') return null;
          const out = provs[0].fn({ chatKey });
          return out?.ok ? { mode: out.mode, added: out.added, chunks: out.chunks } : null;
        };
        try {
          const report = await applyImport(dir, body.selection || {}, {
            storeFlush: (chatKey) => { try { return store?.flushChat?.(chatKey); } catch { return false; } },
            storeInvalidate: (chatKey) => { try { store?.invalidate(chatKey); } catch { /* ignore */ } },
            memoryInvalidate: (chatKey) => { try { memory?.invalidate(chatKey); } catch { /* ignore */ } },
            rebuildChat
          });
          return json(res, report.ok ? 200 : 400, report);
        } catch (error) {
          return json(res, 500, { ok: false, error: String(error?.message ?? error) });
        }
      }
    },
    {
      method: 'POST', pattern: '/api/bundle/discard',
      handler: async ({ req, res, json }) => {
        const body = await bodyOf(req);
        try { return json(res, 200, discardBundle(body.bundleId)); }
        catch (error) { return json(res, 500, { ok: false, error: String(error?.message ?? error) }); }
      }
    },
    {
      method: 'POST', pattern: '/api/open-data-dir',
      handler: async ({ res, json }) => {
        try {
          return revealDirectory(DATA_DIR, json, res);
        } catch (error) {
          return json(res, 500, { ok: false, error: String(error?.message ?? error) });
        }
      }
    },
    {
      // 界面背景图（R40 外观个性化）。
      // 图片由 Electron 主进程经原生文件对话框选好后**复制**进 data/ui/ 下，
      // 这里只按 config.ui.bgImage 记录的文件名把它读出来 —— 不接受任何路径参数，
      // 所以不存在"传 ../../ 读任意文件"的穿越面。
      // ⚠️ 必须走同源 HTTP（img-src 'self'），file:// 图片会被 Chromium 拦下。
      // ⚠️ 路径必须带 /api/ 前缀 —— app.js 只对 /api/* 做路由表分发，
      //    其余路径一律走 ui/ 静态文件（会 404）。
      method: 'GET', pattern: '/api/ui-bg',
      handler: async ({ res }) => {
        const name = String(getConfig().ui?.bgImage || '').trim();
        const extOk = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif', '.bmp': 'image/bmp' };
        const ext = path.extname(name).toLowerCase();
        if (!name || !extOk[ext] || /[/\\]/.test(name)) {
          res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
          res.end('No background');
          return;
        }
        const file = path.join(DATA_DIR, 'ui', name);
        // 二次校验：解析后必须仍在 data/ui/ 内（防配置被写进奇怪的值）
        const rel = path.relative(path.join(DATA_DIR, 'ui'), file);
        if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) {
          res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
          res.end('Forbidden');
          return;
        }
        try {
          const data = fs.readFileSync(file);
          res.writeHead(200, { 'content-type': extOk[ext], 'cache-control': 'no-cache' });
          res.end(data);
        } catch {
          res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
          res.end('No background');
        }
      }
    },
    {
      method: 'POST', pattern: '/api/reset-data',
      handler: async ({ res, json }) => {
        // 2026-11-23 修（P2）：409 拒绝分支必须在 try 之外。原实现把检查放在 try 内、
        // 置位之前，第二个请求命中 409 后 finally 仍会执行，替正在跑的第一个请求
        // 清掉 resetInFlight，第三个请求即可穿透互斥并发清盘。这里把检查移出 try，
        // 只有真正持锁的请求才进入 try/finally。
        if (resetInFlight) return json(res, 409, { ok: false, error: '已有重置正在进行，请等它完成' });
        resetInFlight = true;
        try {
          // 2026-11-18 修（P2）：重置是"备份 → 清盘 → 换内存配置"的多步破坏性流程，
          // 连点两次会用"已被第一次清空一半"的目录再备份一次，两份备份都不完整。
          // 安全闸：只允许重置"看起来确实是数据目录"的路径。
          // QQ_AGENT_DATA_DIR 被误设成 C:\ 或用户目录时，无闸直接 rmSync 就是删盘。
          const resolved = path.resolve(DATA_DIR);
          if (!looksLikeDataDir(resolved)) {
            return json(res, 400, { ok: false, error: `数据目录不像 QQ Agent 数据目录，已拒绝重置：${resolved}` });
          }

          // 删前先备份：同级带时间戳的副本，出问题还能捞回来。
          // 2026-11-19 修（第四轮 P2）：备份必须排在停服**之前** —— abortAll 不可逆
          // （aborted 置位后没有任何代码路径复位：wake/follow 定时器全清、在途会话被
          // abort、startingChats 清空），onebot 也已断开。原顺序在备份失败时返回
          // "已中止重置"，但机器人其实已经被停掉、必须重启应用 —— 用户以为什么
          // 都没发生。现在顺序为 校验 → 备份 → 停服 → 清盘 → 换配置：备份失败时
          // 运行状态与数据都确实未动，"已中止"名副其实。
          let backupDir = '';
          try {
            const stamp = new Date().toISOString().replace(/[:.]/g, '-');
            backupDir = `${resolved}.backup-${stamp}`;
            fs.cpSync(resolved, backupDir, { recursive: true, force: true });
          } catch (error) {
            return json(res, 500, { ok: false, error: `备份失败，已中止重置（未触碰运行状态与数据）：${String(error?.message ?? error)}` });
          }

          // 备份成功后才停服（从这里起流程不可逆，失败也要如实报告）
          await orchestrator.abortAll();
          onebot.close();

          // 只清内容，不删目录本身（目录可能被占用/是挂载点）；
          // 跳过 qq-agent.lock —— 那是本进程活着的凭证，删了会让第二个实例误判无锁启动。
          // 2026-11-19 修：清盘失败不再静默（原实现中途抛错会落进外层 catch，
          // 文案只说异常不说"已删了一半"）。
          const clearErrors = [];
          for (const name of fs.readdirSync(resolved)) {
            if (name === 'qq-agent.lock') continue;
            try {
              fs.rmSync(path.join(resolved, name), { recursive: true, force: true });
            } catch (e) {
              clearErrors.push(`${name}：${String(e?.message ?? e)}`);
            }
          }
          if (clearErrors.length) {
            return json(res, 500, {
              ok: false,
              error: `备份已完成（${backupDir}），机器人已停止；但数据清盘部分失败，请重启应用后手动处理：${clearErrors.join('；')}`
            });
          }
          // 2026-11-23 修（P1）：清盘后必须同时丢弃内存态，否则进程退出时
          //   flushPendingSaves() / flushIndexCache() 会把旧消息、旧花名册与索引
          //   重新写回已清空的 data（重启后左栏与聊天记录整份复活）。
          try { store.dropAllCaches(); } catch (e) { log(`重置：清理消息缓存失败：${String(e?.message ?? e)}`); }
          try { sessions.resetAfterDataWipe(); } catch (e) { log(`重置：清理会话索引失败：${String(e?.message ?? e)}`); }
          const { loadConfig, setRuntimeConfig } = await import('../config.js');
          // ⚠️ 不能用 updateConfig(loadConfig()) —— deepMerge 会把对象型字段
          //   （dshProviderKeys 含真实 Key、personaByChat、blocklist、skills…）
          //   从旧配置原样保留，等于「重置」了却什么都没清（R14 P2 实测复现）。
          //   磁盘内容已清空，这里直接整份替换内存配置，重启后从磁盘读回默认。
          setRuntimeConfig(loadConfig());
          // 2026-11-29（E2E 断点5 的次要项）：重置换了整份内存配置，却不广播事件 ——
          //   其它标签页仍握着旧配置快照，随手保存就把已清空的数据写回去。
          try { emit('status', { configUpdated: true, dataReset: true }); } catch { /* 广播失败不阻塞重置 */ }
          // 2026-11-26 外部审查（P3）：重置备份不能无限增长（每次都是整份数据副本）。
          pruneSiblingBackups(resolved, 3);
          return json(res, 200, { ok: true, backupDir, message: `已重置为初始形态（原数据已备份到 ${backupDir}），请重启应用` });
        } catch (error) {
          return json(res, 500, { ok: false, error: String(error?.message ?? error) });
        } finally {
          resetInFlight = false;
        }
      }
    },
  ];
}
