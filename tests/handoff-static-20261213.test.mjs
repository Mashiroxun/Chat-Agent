// 2026-12-13：交接单中无法用 Node 行为测试覆盖的静态/窗口修复回归。
// 覆盖 U1/U2 草稿保留、T1 背景图删除时序、T2 重复键、T3 隔离回滚可见性、
// T4 帮助面板部分送达、W1 BOM、B3 发布预检相对路径。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const read = (p) => fs.readFileSync(p, 'utf8');
const petChat = read('ui/desktop-pet/pet-chat.js');
const devChat = read('ui/desktop-pet/dev-chat.js');
const mainJs = read('electron/main.js');
const preload = read('electron/preload.cjs');
const settingsEvents = read('ui/app/07-settings-events.js');
const appJs = read('src/app.js');
const visionDocs = read('src/model-vision-docs.js');
const helpBoard = read('skills/help-board/index.js');
const preflight = read('scripts/release-preflight.mjs');
const bootState = read('electron/boot-state.js');
const accountUi = read('ui/app/21-account-switch.js');

function between(src, startNeedle, endNeedle) {
  const a = src.indexOf(startNeedle);
  const b = src.indexOf(endNeedle, a + startNeedle.length);
  assert.ok(a >= 0 && b > a, `找不到片段：${startNeedle} → ${endNeedle}`);
  return src.slice(a, b);
}

test('U1/U2：发送成功只清发送时那份草稿，新写的 second 保留', () => {
  assert.match(petChat, /const draftAtSend = input\.value;/, '宠物聊天要记发送时草稿');
  assert.match(petChat, /if \(input\.value === draftAtSend\)/, '只在未编辑时清空');
  assert.match(petChat, /filesAtSend/, '附件也要按发送时快照清理');
  assert.match(devChat, /const sentFor = state\.selected;/, '开发工单要记发送时工单');
  assert.match(devChat, /const draftAtSend = input\.value;/, '开发工单要记发送时草稿');
  assert.match(devChat, /const sameSession = state\.selected === sentFor;/, '迟到回执不能操作别的工单');
  assert.match(devChat, /if \(sameSession && input\.value === draftAtSend\)/, '只清同工单且未编辑的草稿');
});

test('T1：背景图保存成功后才删除旧图 / 清除后才删文件', () => {
  const pick = between(mainJs, "ipcMain.handle('ui:pick-bg-image'", "ipcMain.handle('ui:prune-bg-images'");
  assert.ok(!pick.includes('rmSync'), '选图阶段不能先删旧图');
  assert.match(mainJs, /ipcMain\.handle\('ui:prune-bg-images'/, '保存成功后要有清理入口');
  assert.match(preload, /pruneBgImages:/, 'preload 要暴露清理方法');
  const pickUi = between(settingsEvents, "// 选择背景图", '// 清除背景图');
  assert.ok(pickUi.indexOf('pruneBgImages') > pickUi.indexOf("await api('/api/config'"), '先保存配置再清理');
  const clearUi = between(settingsEvents, '// 清除背景图', '// 外观恢复默认');
  assert.ok(clearUi.indexOf("await api('/api/config'") < clearUi.indexOf('clearBgImage'), '先保存配置再删文件');
});

test('T2：没有重复的 components 注入与重复的模型文档键', () => {
  const components = appJs.match(/^\s*components,\s*$/gm) || [];
  assert.equal(components.length, 1, 'createRoutes 只能注入一次 components');
  const a = visionDocs.indexOf('export const MODEL_DOCS = {');
  const b = visionDocs.indexOf('\n};', a);
  assert.ok(a >= 0 && b > a, '找不到 MODEL_DOCS');
  const block = visionDocs.slice(a, b);
  const keys = [...block.matchAll(/^\s*'([^']+)':/gm)].map((m) => m[1]);
  assert.equal(keys.length, new Set(keys).size, `MODEL_DOCS 存在重复键：${keys.filter((k, i) => keys.indexOf(k) !== i).join(', ')}`);
});

test('T3：隔离目录回滚失败要带路径返回，界面有明确提示', () => {
  const rollback = between(mainJs, 'function rollbackQuarantine', 'async function openAccountConnection');
  assert.match(rollback, /for \(let attempt = 0; attempt < 3/, '回滚要重试');
  assert.match(rollback, /return \{ ok: false, reason:/, '失败要返回原因');
  const remove = between(mainJs, 'async function removeAccount', 'function rollbackQuarantine');
  assert.match(remove, /rollbackFailed: true, quarantineTarget: q\.target/, '失败时带隔离路径');
  assert.match(accountUi, /rollbackFailed && r\.quarantineTarget/, '界面要展示隔离路径');
});

test('T4：帮助面板文字降级检查部分失败，不误报完成', () => {
  const fallback = between(helpBoard, 'const text = buildText', '当前环境不支持生成图片');
  assert.match(fallback, /const delivery = await ctx\.sender\.sendTextBatch/, '要拿回执');
  assert.match(fallback, /failed\.length/, '要检查失败分片');
  assert.match(fallback, /部分送达|发送失败/, '失败要明确报告');
});

test('W1：批处理写无 BOM UTF-8，程序读取兼容旧 BOM', () => {
  const bat = path.resolve('..', '..', 'video-decode-cpu.bat');
  if (fs.existsSync(bat)) {
    const src = read(bat);
    assert.match(src, /UTF8Encoding\(\$false\)/, '批处理必须写无 BOM');
    assert.ok(!src.includes('Set-Content'), '不再用会写 BOM 的 Set-Content');
  }
  assert.match(bootState, /readFileSync\(file, 'utf8'\)\.replace\(\/\^\\uFEFF\//, 'boot-state 读配置要剥 BOM');
  assert.match(mainJs, /readFileSync\(rcPath, 'utf8'\)\.replace\(\/\^\\uFEFF\//, 'main 读配置要剥 BOM');
});

test('B3：发布预检测试路径改用相对路径，并区分启动失败与超时', () => {
  assert.match(preflight, /path\.join\('tests', entry\.name\)/, '测试文件参数必须是相对路径');
  assert.match(preflight, /else if \(run\.error\)/, 'spawn 失败不能当成超时');
});
