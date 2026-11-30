// 2026-11-24 第四轮（工作流逐轮审查）修复回归测试。
//
// 对应工作流 run dwfrun-274659cf 两轮 9 条确证修复（原版备份在
// data/code-backups/wf-round1-20261124、wf-round2-20261124）：
//   第 1 轮 · Electron 主进程（4 条）：
//     P2 bootstrap 旧数据迁移改 tmp+rename 原子复制，并把解析结果提前写 env
//        关闭 main.js 侧残余的裸 cpSync 接管通道；
//     P3 桌宠用量卡/工单/对话/气泡四个子窗渲染崩溃后的恢复策略；
//     P3 importModel 把 pickModel 纳入 try/catch，选错文件有气泡反馈；
//     P3 退出清理期间禁止 rebuildWindow，before-quit 收掉看门狗定时器。
//   第 2 轮 · UI 与 IPC 契约（5 条，均在连接页/桌宠面板）：
//     令牌掩码回显死分支（探测布尔补齐 proto）、onboard 收尾提示与真实卡点矛盾、
//     两处 await 后写游离 note 节点、状态轮询把日志区回写成旧快照、
//     桌宠轮询瞬时失败的红色横幅永不自愈。
// 这些修复都在 Electron/渲染进程运行时路径上，按仓库既有约定做源码契约断言；
// 修复逻辑本身已由独立复核者 + 修复复审者两道人工审 + 全量测试验证。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

// ── 第 1 轮 ─────────────────────────────────────────────────────────────────
test('bootstrap：旧数据迁移改 tmp+rename 原子复制，失败不留半成品', () => {
  const src = read('electron/bootstrap.js');
  assert.match(src, /\.migrate-tmp/, '复制目标必须是同盘临时目录');
  assert.match(src, /fs\.cpSync\(legacy, tmp, \{ recursive: true \}\)/, '先拷到 tmp');
  assert.match(src, /清掉上次中途崩溃的残留/, '开工前清残留 tmp');
  // 竞态守卫：rename 前重查目标目录，出现 boot.log 以外的新文件就放弃本轮
  assert.match(src, /leftovers\.some\(\(n\) => n !== 'boot\.log'\)\) return false/);
});

test('bootstrap：main() 把数据目录提前写进 env，关闭 main.js 裸 cpSync 通道', () => {
  const src = read('electron/bootstrap.js');
  const envAt = src.indexOf('process.env.QQ_AGENT_DATA_DIR = dataDir;');
  const migrateAt = src.indexOf('if (migrateLegacyData(dataDir))');
  assert.ok(envAt > 0, 'env 前置必须存在');
  assert.ok(migrateAt > envAt, 'env 必须写在迁移调用之前（main.js:1077 首行认 env）');
});

test('desktop-pet：四个子窗渲染崩溃有恢复策略（attachChildRecovery）', () => {
  const src = read('electron/desktop-pet.js');
  assert.match(src, /function attachChildRecovery\(win, \{ label, setReady, onGiveUp = null \}\)/);
  assert.match(src, /60_000/, '稳定 60 秒后重置崩溃预算');
  assert.match(src, /首次崩溃延迟 800ms/, '首次崩溃重载一次而非直接销毁');
});

test('desktop-pet：importModel 把 pickModel 纳入 try，失败走 speech 气泡', () => {
  const src = read('electron/desktop-pet.js');
  assert.match(src, /try \{[\s\S]{0,80}const filename = await host\.pickModel\(\);/);
  assert.match(src, /导入失败：\$\{error\.message\}/);
});

test('main：退出清理期间不重建窗口，before-quit 收掉看门狗定时器', () => {
  const src = read('electron/main.js');
  const fn = src.slice(src.indexOf('async function rebuildWindow(reason)'), src.indexOf('async function rebuildWindow(reason)') + 1200);
  assert.match(fn, /if \(quitting \|\| shuttingDown\) return true;/, '退出态入口直接挡下');
  const quit = src.slice(src.indexOf("app.on('before-quit'"), src.indexOf("app.on('before-quit'") + 900);
  assert.match(quit, /if \(bootWatchdog\) \{ clearInterval\(bootWatchdog\); bootWatchdog = null; \}/);
});

// ── 第 2 轮 ─────────────────────────────────────────────────────────────────
test('connection：令牌掩码回显不再死分支（渲染前探测布尔并复核代际）', () => {
  const src = read('ui/app/03-connection.js');
  assert.match(src, /async function connProbeTokenFlags\(v\)/, '探测函数存在');
  const load = src.slice(src.indexOf('await connProbeTokenFlags(v);') - 400, src.indexOf('await connProbeTokenFlags(v);') + 400);
  assert.match(load, /await connProbeTokenFlags\(v\);/, '整页渲染前探测');
  assert.match(load, /if \(seq !== connLoadSeq\) return;/, '探测有 await，代际复核不能省');
  assert.match(load, /只取布尔不碰明文/);
});

test('connection：onboard 收尾提示区分用户输入卡点与真正超时', () => {
  const src = read('ui/app/03-connection.js');
  // 后端原始名（no-qq 而非 UI 映射名 need-qq），locked 在列 —— 修复复审抓出的回归已修
  assert.match(src, /\['need-password', 'no-qq', 'locked', 'pick', 'consent', 'must-change', 'need-totp'\]\.includes\(stageNow\)/);
  assert.match(src, /connOnboardCache && connOnboardCache\.stage/, 'stage 取最后一次 onboard 结果');
  assert.match(src, /第 2 轮修复回归/, '复审回归留痕');
});

test('connection：选目录/帮我找的失败反馈每次现取 note 节点（不再写游离节点）', () => {
  const src = read('ui/app/03-connection.js');
  const hits = src.match(/const say = \(m\) => \{ const n = \$\('#conn-check-note'\); if \(n\) n\.textContent = m \|\| ''; \};/g) || [];
  assert.ok(hits.length >= 2, `connPickFolderRun 与 connFindDirRun 都要改为现取，实际 ${hits.length} 处`);
});

test('connection：quiet 轮询不再把日志区回写成旧快照、不清掉刻意保留的 note', () => {
  const src = read('ui/app/03-connection.js');
  assert.match(src, /updateConnectionLive\(nv, connLogsCache, connLastProcData \|\| connProcCache, true\)/,
    '改传 connLogsCache 并保留 note（true=preserveNote）');
});

test('desktop-pet 面板：轮询瞬时失败的红色横幅恢复成功后自愈', () => {
  const src = read('ui/app/15-desktop-pet.js');
  assert.match(src, /let dpPollErrorHint = '';/, '记录本轮失败写入的文案');
  assert.match(src, /dpQ\('#dp-hint'\)\?\.textContent === dpPollErrorHint\) dpHint\(''\);/, '恢复成功且原文仍在时清空');
  assert.match(src, /dpPollErrorHint = `读取桌宠状态失败：\$\{e\.message\}`;/, '失败时记录');
});
