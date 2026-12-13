// 2026-12-06 UI 设置/弹窗/社区安全与竞态修复回归（源码契约）。
// 这些路径是 DOM/Electron 行为，纯 node 跑整页不现实；按项目既有 UI 回归口径
// 锁定关键实现，防止以后又改回“掩码当 value / 重置不冻结 / 旧表单覆盖新配置”。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const read = (p) => fs.readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

test('密钥输入框不再把 ****** 作为可编辑 value；保存端有 cleanSecretValue 归一化', () => {
  const core = read('ui/app/00-core.js');
  assert.match(core, /function cleanSecretValue/, '00-core 必须提供掩码/空值归一化');
  // 2026-12-06 复核：只认「整串都是星号」= 保持不变，**不再按前缀剥离** ——
  //   OneBot 令牌是用户自定义任意字符串，`******abc` 被剥成 `abc` 会静默存错、
  //   协议端连不上且界面没有任何提示，比"掩码被当值"更难排查。
  assert.match(core, /\^\\\*\{6,\}\$/, '整串星号才判空');
  assert.doesNotMatch(core, /startsWith\('\*\*\*\*\*\*'\)/, '不得再按前缀剥离真实令牌');

  const s = read('ui/app/06-settings-render.js');
  for (const id of ['cfg-ds-searchkey', 'cfg-zhipu-key', 'cfg-bocha-key', 'cfg-baidu-key', 'cfg-metaso-key', 'cfg-custom-sp-key', 'cfg-obtoken', 'cfg-obhttptoken']) {
    const re = new RegExp(`id="${id}"[^>]*data-secret="1"[^>]*value=""`);
    assert.match(s, re, `${id} 必须为空 value + data-secret`);
  }
  const m = read('ui/app/08-modals.js');
  assert.match(m, /id="mc-apikey"[^>]*data-secret="1"[^>]*value=""/, '模型弹窗 API Key 必须为空 value');
  const c = read('ui/app/03-connection.js');
  assert.match(c, /id="conn-wstoken"[^>]*value=""/, '连接页 WS 令牌必须为空 value');
  assert.match(c, /id="conn-httptoken"[^>]*value=""/, '连接页 HTTP 令牌必须为空 value');
  assert.match(m, /const secretVal = \(sel\)/, 'saveConfig 应集中读取 secret');
  assert.match(m, /cleanSecretValue\(overlay\.querySelector\('#mc-apikey'\)\.value\)/, '模型保存应清洗 Key');
  const ev = read('ui/app/07-settings-events.js');
  assert.doesNotMatch(ev, /cpKey\.value = cp\?\.hasApiKey \? '\*\*\*\*\*\*'/,
    '切换自定义搜索服务时也不能把掩码写回可编辑 value');
  assert.match(ev, /__qaSettingsDirty\?\.delete\('#cfg-custom-sp-key'\)/,
    '切换服务要丢掉上一家的脏值，避免 dirtyRestore 把旧 Key 填回新服务');
  assert.match(ev, /__qaSettingsDirty\?\.delete\(`#\$\{inputId\}`\)/,
    '搜索 Key 清除后要丢掉该字段的脏值，避免重绘把刚清掉的 Key 填回来');
  assert.match(ev, /__qaSettingsDirty\?\.delete\(`#\$\{btnId\.replace\('-clear', ''\)\}`\)/,
    'OneBot 令牌清除后同样不能留下待恢复的脏值');
});

test('插件面板：未启用禁用入口，打开前有风险确认（不加 sandbox）', () => {
  const s = read('ui/app/06-settings-render.js');
  assert.match(s, /const panelsEnabled = skill\.enabled === true/);
  assert.match(s, /data-skill-panel="\$\{esc\(p\.url\)\}"[^>]*\$\{panelsEnabled \? '' : 'disabled'\}/);
  assert.match(s, /async function openPluginPanel/);
  assert.match(s, /面板与主控制台同源/);
  assert.doesNotMatch(s, /<iframe[^>]*sandbox=/, '本次明确不引入 sandbox（会破坏插件页）');
});

test('「群聊 @ 才响应」有持久快照、失败不清空；快捷开关有串行链', () => {
  const s = read('ui/app/06-settings-render.js');
  assert.match(s, /AT_ONLY_SNAPSHOT_KEY/);
  assert.match(s, /readAtOnlySnapshot\(\)/);
  assert.match(s, /atOnlySnapshotOfStore\(qc\.store/);
  assert.match(s, /const quickToggleChains = new Map/);
  assert.match(s, /const quickToggleSeq = new Map/);
  assert.match(s, /if \(!isLatest\(\)\) return/);
  assert.match(s, /if \(!on\) \{ atOnlyPrevContext = null; clearAtOnlySnapshot\(\); \}/);
  const before = s.indexOf('const pos = Number.isFinite(Number(snap?.contextSliderPos))');
  const clear = s.indexOf('atOnlyPrevContext = null', before);
  assert.ok(clear < 0 || s.slice(before, clear).indexOf('await api') >= 0, '关闭分支不能提前清快照');
});

test('OneBot 令牌失焦保存；只有地址变化才重连', () => {
  const m = read('ui/app/08-modals.js');
  assert.match(m, /const enteredWsToken = secretVal\('#cfg-obtoken'\)/);
  assert.match(m, /const urlChanged = patch\.protocol\.wsUrl !== prevWs/);
  assert.match(m, /if \(urlChanged\) \{[\s\S]*?api\('\/api\/protocol\/apply'/);
  const s = read('ui/app/07-settings-events.js');
  assert.match(s, /if \(el\?\.dataset\?\.secret === '1'\) return;/, '密钥输入不参与 input 防抖');
});

test('金句上传确认页展示图片数量；群发停止能中止当前请求', () => {
  const f = read('ui/app/10-feedback.js');
  assert.match(f, /const mediaCount = picked\.reduce/);
  assert.match(f, /同时会公开上传这 \$\{mediaCount\} 张消息图片/);
  assert.match(f, /let sendAbort = null/);
  assert.match(f, /sendAbort\?\.abort\(new Error\('用户停止发送'\)\)/);
  assert.match(f, /AbortSignal\.any\(\[ac\.signal, AbortSignal\.timeout\(30000\)\]\)/);
});

test('口令安装关闭时 abort 当前安装请求', () => {
  const s = read('ui/app/09-community.js');
  assert.match(s, /let installAbort = null/);
  assert.match(s, /const closeInstall = \(\) => \{[\s\S]*?installAbort\?\.abort/);
  assert.match(s, /signal: installAc\.signal/);
  assert.match(s, /if \(installAc\.signal\.aborted\) \{ aborted = true; break; \}/);
});

test('重置从请求前冻结，api 统一拦截配置写；失败解除', () => {
  const core = read('ui/app/00-core.js');
  assert.match(core, /QA_CONFIG_FREEZE_KEY/);
  assert.match(core, /isConfigPost && window\.__qaConfigWriteFrozen/);
  assert.match(core, /CONFIG_WRITE_FROZEN/);
  assert.match(core, /BroadcastChannel/);
  const s = read('ui/app/07-settings-events.js');
  const start = s.indexOf("const r = await api('/api/reset-data'");
  const before = s.slice(0, start);
  assert.ok(before.lastIndexOf('setConfigWriteFrozen(true)') > before.lastIndexOf("const r = await api('/api/reset-data'") - 1500);
  assert.match(s, /const unfreezeResetUi = \(\) =>/);
  assert.match(s, /setConfigWriteFrozen\(false\)/);
});

test('远端配置/409 会识别旧表单并重拉，不拿旧 DOM 覆盖', () => {
  const s = read('ui/app/07-settings-events.js');
  assert.match(s, /serverRev > formRev/);
  assert.match(s, /__qaSettingsFreshRender = true/);
  assert.match(s, /e\?\.conflict/);
  assert.match(s, /settingsDirtyFields\.clear\(\)/);
  const r = read('ui/app/06-settings-render.js');
  assert.match(r, /window\.__settingsFormRev = Number\(state\.configRev\)/);
  assert.match(r, /const suppressFocusRestore = window\.__qaSettingsFreshRender === true/);
  assert.match(r, /const dirtyRestore = \(\(\) =>/);
});

test('本页自己的配置写入不会被表单保存误判成远端更新', () => {
  // 侧栏快捷开关 / 清除密钥等也走 api('/api/config')；它们推进 configRev
  // 但并不是“别的标签页改的”。doSave 必须排除这些本地写，否则会把用户
  // 正在输入的脏字段当成过期表单清掉。
  const core = read('ui/app/00-core.js');
  assert.match(core, /state\.configLocalRev = Math\.max/, 'api 成功写配置后要记下本地世代');
  const s = read('ui/app/07-settings-events.js');
  assert.match(s, /const localRev = Number\(state\.configLocalRev\)/);
  assert.match(s, /serverRev > formRev && serverRev > localRev/,
    '只有远端推进的世代才触发旧表单重拉');
  const quick = read('ui/app/06-settings-render.js');
  const fail = quick.slice(quick.indexOf("} catch (err) {\n          if (!isLatest()) return;"), quick.indexOf('qaAlert(`保存失败：${err.message}`);', quick.indexOf("} catch (err) {\n          if (!isLatest()) return;")));
  assert.ok(!/settingsDirtyFields\?\.clear\(\)/.test(fail),
    '快捷开关失败不能顺手清掉其它分区未保存的输入');
});

test('记忆页配置读取带代次校验；峰谷预设/禁言/历史前缀有防护', () => {
  const mem = read('ui/app/05-memory-settings.js');
  assert.match(mem, /const configRevAtFetch = Number\(state\.configRev\)/);
  assert.match(mem, /configRevNow !== configRevAtFetch/);

  const c = read('ui/app/09-community.js');
  assert.match(c, /ps\.custom = cu/);
  assert.match(c, /const durRaw = String\(g\('ac-cmdmute-duration'\)\)\.trim\(\)/);
  assert.match(c, /const bareGid = \(v\) => String\(v \?\? ''\)\.replace/);
  const f = read('ui/app/10-feedback.js');
  assert.match(f, /const bareBlockId = \(v\) => String\(v \?\? ''\)\.replace/);
});

test('自动保存连续失败只弹一次提示，重试时不叠模态框', () => {
  const s = read('ui/app/07-settings-events.js');
  assert.match(s, /let saveFailureAlerted = false/, '要有一次连续失败只提醒一次的闸');
  const guarded = s.match(/if \(saveFailures % 3 === 0 && !saveFailureAlerted\)/g) || [];
  assert.equal(guarded.length, 2, '写入失败与自动保存失败两个分支都要加一次性闸');
  assert.match(s, /saveFailureAlerted = true/);
  assert.match(s, /saveFailures = 0;\r?\n\s*saveFailureAlerted = false;/, '保存成功后要复位，允许下次真出问题时再提醒');
  assert.match(s, /let saveRetryDelay = 3000;/, '自动重试要有退避变量');
  assert.match(s, /scheduleSave\(saveRetryDelay\);/, '失败重试不能固定 3 秒无限打后端');
  assert.match(s, /saveRetryDelay = Math\.min\(60000, saveRetryDelay \* 2\);/, '退避要封顶 60 秒');
});
