// 2026-12-06 UI market/pet/shell 修复回归。
// 覆盖：桌宠保存代次、人设超时/配置未确认、人设页加载代次、悬浮窗超时、
// 市场草稿缓存代次、落地页遥测转义、插件面板未启用入口/同源提示。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(APP, rel), 'utf8');
const slice = (src, from, to) => {
  const a = src.indexOf(from);
  assert.ok(a >= 0, `找不到起点：${from}`);
  const b = src.indexOf(to, a);
  assert.ok(b > a, `找不到终点：${to}`);
  return src.slice(a, b);
};
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
};

test('桌宠保存：快照分区版本、禁用控件，回填只碰版本未变的分区', () => {
  const src = read('ui/app/15-desktop-pet.js');
  assert.match(src, /const dpSectionVersions = \{ display: 0, motion: 0, companion: 0 \}/);
  assert.match(src, /function dpCaptureSectionVersions\(sections\)/);
  assert.match(src, /function dpSetSectionsDisabled\(sections, disabled\)/);
  assert.match(src, /function dpFillForms\(sections = \['display', 'motion', 'companion'\], \{ preserveVersions = null, skipSections = null \} = \{\}\)/);
  assert.match(src, /preserveVersions\[section\] === dpSectionVersion\(section\)/);
  assert.match(src, /skipSections = \(fill && !forceFill\)/);
  assert.match(src, /dpSectionVersions\[section\] = dpSectionVersion\(section\) \+ 1/);
  const save = slice(src, 'async function dpSave(sections) {', 'async function dpClick(event) {');
  assert.match(save, /dpCaptureSectionVersions\(sections\)/);
  assert.match(save, /dpSetSectionsDisabled\(sections, true\)/);
  assert.match(save, /dpRefresh\(\{ fill: true, sections, preserveVersions: versions \}\)/);
  assert.match(save, /if \(dpSectionVersion\(section\) === versions\[section\]\) dpDirtySections\.delete\(section\)/);
  // 旧实现先无条件 delete 再 refresh，必须不再出现。
  assert.doesNotMatch(save, /sections\.forEach\(\(s\) => dpDirtySections\.delete\(s\)\);\s*\n\s*await dpRefresh\(\{ fill: true, sections \}\);/);
  const select = slice(src, "else if (action === 'select') {", "else if (action === 'reopen') {");
  assert.match(select, /dpCaptureSectionVersions\(fillSections\)/);
  assert.match(select, /dpSetSectionsDisabled\(fillSections, true\)/);
  assert.match(select, /preserveVersions: versions/);
  // P3：预览旧版本对象 URL 立即回收
  assert.match(src, /function dpPrunePreviewCache\(validUrls\)/);
  assert.match(src, /record\.cancelled/);
  assert.match(src, /dpPrunePreviewCache\(new Set\(models\.map/);
});

test('桌宠回填行为：版本变化或 dirty 跳过分区，未变化才写入', () => {
  const src = read('ui/app/15-desktop-pet.js');
  const fn = src.slice(src.indexOf('function dpFillForms('), src.indexOf('function dpStat('));
  const controls = {};
  const ctl = (id, init = {}) => (controls[id] = { value: '', checked: false, ...init });
  for (const id of ['dp-scale', 'dp-opacity', 'dp-dclick', 'dp-visible', 'dp-top', 'dp-through', 'dp-gaze', 'dp-lock', 'dp-ai-model', 'dp-provider', 'dp-display', 'dp-observe-interval', 'dp-hour-limit', 'dp-day-limit', 'dp-idle-pause', 'dp-persona', 'dp-auto']) ctl(id);
  const ctx = {
    dpData: {
      settings: { scale: 2.5, opacity: 0.8, doubleClick: 'dev', visible: true, alwaysOnTop: true, motion: {}, companion: {} },
      activeModel: null, aiModels: [], models: [],
    },
    dpSectionVersions: { display: 0, motion: 0, companion: 0 },
    dpQ: (sel) => controls[String(sel).replace(/^#/, '')] || null,
    dpQa: () => [],
    dpEsc: (s) => String(s ?? ''),
    dpMotionName: (m) => String(m?.name || m?.id || ''),
    dpFillOptions: () => {},
    dpFillAiModelOptions: () => {},
    dpUpdateVisionNote: () => {},
    dpUpdateOutputs: () => {},
    dpUpdateDirty: () => {},
    console,
  };
  vm.createContext(ctx);
  vm.runInContext(
    'const dpSectionVersions = { display: 0, motion: 0, companion: 0 };\n'
      + 'function dpSectionVersion(section) { return Number(dpSectionVersions[section]) || 0; }\n'
      + fn
      + '\n;globalThis.__fill = { fill: dpFillForms, bump: (s) => { dpSectionVersions[s] += 1; } };',
    ctx,
    { filename: '15-desktop-pet.js (dpFillForms)' }
  );
  ctx.__fill.fill(['display'], { preserveVersions: { display: 0 } });
  assert.equal(controls['dp-scale'].value, 2.5, '版本未变应回填');
  controls['dp-scale'].value = 1.1;
  ctx.__fill.bump('display');
  ctx.__fill.fill(['display'], { preserveVersions: { display: 0 } });
  assert.equal(controls['dp-scale'].value, 1.1, '版本变化必须跳过');
  const before = controls['dp-opacity'].value;
  ctx.__fill.fill(['display'], { preserveVersions: { display: 1 }, skipSections: new Set(['display']) });
  assert.equal(controls['dp-opacity'].value, before, 'dirty 分区必须跳过');
});

test('人设市场：apply/undo/config 有超时，config 未确认时清空 appliedRoleText', () => {
  const src = read('ui/app/17-persona-market.js');
  assert.match(src, /api\('\/api\/persona-market\/apply',[\s\S]{0,120}timeoutMs: 20000/);
  assert.match(src, /api\('\/api\/config', \{ timeoutMs: 8000 \}\)/);
  assert.match(src, /let configConfirmed = false;/);
  assert.match(src, /if \(!configConfirmed\) personaTryBackup\.appliedRoleText = '';/);
  assert.match(src, /api\('\/api\/config', \{[\s\S]{0,160}timeoutMs: 10000/);
  // 还原时不能只凭 cur===bak.roleText 清备份
  assert.match(src, /const appliedKnown = String\(bak\.appliedRoleText \|\| ''\);/);
  assert.match(src, /if \(appliedKnown && cur === bak\.roleText\)/);
  // 跨页：人设页切换/删除在途时，市场操作也要让路
  assert.match(src, /typeof personasSwitching !== 'undefined' && personasSwitching/);
});

test('已装人设：refreshPersonaData 只接受最新代次', async () => {
  const src = read('ui/app/19-personas.js');
  assert.match(src, /var personasLoadSeq = 0;/);
  const fn = slice(src, 'async function refreshPersonaData(seq = personasLoadSeq) {', '/** 人设统计');
  const dTpl = deferred();
  const dCfg = deferred();
  const ctx = {
    state: { config: {}, personaTemplates: {} },
    api: (url) => url.includes('persona-templates') ? dTpl.promise : dCfg.promise,
    console,
  };
  vm.createContext(ctx);
  vm.runInContext(
    'let personasLoadSeq = 1;\n' + fn
      + '\n;globalThis.__persona = { refreshPersonaData, setSeq(n) { personasLoadSeq = n; } };',
    ctx,
    { filename: '19-personas.js (refreshPersonaData)' }
  );
  const p = ctx.__persona.refreshPersonaData(1);
  ctx.__persona.setSeq(2);
  dTpl.resolve({ templates: [{ id: 'old', name: '旧', text: '旧正文' }] });
  dCfg.resolve({ persona: { roleText: '旧正文' } });
  assert.equal(await p, null);
  assert.deepEqual(Object.keys(ctx.state.personaTemplates), [], '旧代次不得写入 state');
});

test('已装人设：删除前先回落、回落失败保留条目，删除/切换共用锁', () => {
  const src = read('ui/app/19-personas.js');
  const del = src.slice(src.indexOf('async function personaDeleteInstalled(id) {'));
  const cfg = del.indexOf("await api('/api/config'");
  const delReq = del.indexOf('await api(`/api/persona-templates/');
  assert.ok(cfg > 0 && delReq > cfg, '必须先回落 config，再删模板');
  assert.match(del, /删除已取消：切换到内置默认人设失败/);
  assert.match(del, /条目仍保留，可重试/);
  assert.doesNotMatch(del, /\.catch\(\(\) => \{ \/\* 回落失败不阻塞列表刷新/);
  assert.match(del, /personasSwitching = true;/);
  assert.match(del, /finally \{\s*\n\s*personasSwitching = false;/);
  assert.match(src, /function personaTrialBusy\(\)/);
  const use = slice(src, 'async function personaUseInstalled(id, btn) {', 'async function personaToggleUse(id, checked) {');
  assert.match(use, /personasSwitching \|\| personaTrialBusy\(\)/);
  assert.match(use, /timeoutMs: 10000/);
});

test('已装人设删除行为：回落失败不删模板；DELETE 失败后模板仍在才恢复 roleText', async () => {
  const src = read('ui/app/19-personas.js');
  const fn = src.slice(src.indexOf('async function personaDeleteInstalled(id) {'));
  const makeEnv = (apiImpl) => {
    const toasts = [];
    const calls = [];
    const st = {
      config: { persona: { roleText: '当前正文', customRules: '' } },
      personaTemplates: {
        custom_0: { name: '测试人设', text: '测试正文', builtin: false, customRules: '' },
        xiaojingyu: { name: '小鲸鱼', text: '内置正文', builtin: true, customRules: '' },
      },
    };
    const ctx = {
      state: st,
      personaIsCurrent: () => true,
      personaTrialBusy: () => false,
      qaConfirm: async () => true,
      personaToast: (text, tone) => toasts.push({ text, tone }),
      loadPersonasPage: async () => {},
      api: (...args) => { calls.push(args); return apiImpl(...args); },
      console,
    };
    vm.createContext(ctx);
    vm.runInContext(
      'var personasSwitching = false;\n' + fn
        + '\n;globalThis.__del = { run: (id) => personaDeleteInstalled(id), busy: () => personasSwitching };',
      ctx,
      { filename: '19-personas.js (personaDeleteInstalled)' }
    );
    return { ctx, st, toasts, calls };
  };

  // 回落 POST 失败：不能 DELETE，条目必须保留
  let env = makeEnv(async (url, opts = {}) => {
    if (url === '/api/config' && opts.method === 'POST') throw new Error('回落超时');
    throw new Error('不应走到这里');
  });
  await env.ctx.__del.run('custom_0');
  assert.equal(env.calls.some(([url, opts]) => String(url).includes('/api/persona-templates/custom_0') && opts?.method === 'DELETE'), false, '回落失败不得删模板');
  assert.match(env.toasts.at(-1).text, /条目仍保留/);
  assert.equal(env.ctx.__del.busy(), false, '失败后必须释放锁');

  // DELETE 失败、模板仍在：恢复原 roleText，并提示可重试
  env = makeEnv(async (url, opts = {}) => {
    if (url === '/api/config' && opts.method === 'POST' && opts.body.includes('内置正文')) return { ok: true };
    if (String(url).includes('/api/persona-templates/custom_0') && opts.method === 'DELETE') throw new Error('删除超时');
    if (url === '/api/persona-templates') return { templates: [{ id: 'custom_0' }] };
    if (url === '/api/config' && opts.method === 'POST' && opts.body.includes('测试正文')) return { ok: true };
    throw new Error(`unexpected ${url}`);
  });
  await env.ctx.__del.run('custom_0');
  assert.match(env.toasts.at(-1).text, /条目仍保留/);
  assert.match(env.calls.at(-1)[1].body, /测试正文/, '模板仍在时应恢复原正文');

  // DELETE 失败但查询确认模板已删：按成功收尾，绝不把 roleText 写回已删除正文
  env = makeEnv(async (url, opts = {}) => {
    if (url === '/api/config' && opts.method === 'POST') return { ok: true };
    if (String(url).includes('/api/persona-templates/custom_0') && opts.method === 'DELETE') throw new Error('删除响应超时');
    if (url === '/api/persona-templates') return { templates: [] };
    throw new Error(`unexpected ${url}`);
  });
  await env.ctx.__del.run('custom_0');
  assert.match(env.toasts.at(-1).text, /已删除/);
  assert.equal(env.calls.some(([url, opts]) => url === '/api/config' && opts?.body?.includes('测试正文')), false);
});

test('悬浮窗：status/config 均有超时，loadPrefs 有 in-flight 保护', () => {
  const src = read('ui/app/widget.js');
  assert.match(src, /let prefsInFlight = false;/);
  assert.match(src, /if \(prefsInFlight\) return;/);
  assert.match(src, /signal: AbortSignal\.timeout\(7000\)/);
  assert.match(src, /signal: AbortSignal\.timeout\(6000\)/);
  assert.match(src, /finally \{ prefsInFlight = false; \}/);
});

test('市场草稿缓存：旧响应不覆盖新 pending；请求后新建的本地草稿会保留', async () => {
  const src = read('ui/app/16-market.js');
  const fn = slice(src, 'let forgeDrafts = [];', '/* 把暂存区草稿对齐后');
  const ctx = { api: null, console };
  vm.createContext(ctx);
  vm.runInContext(
    fn + '\n;globalThis.__forge = { refreshForgeDrafts, get: () => forgeDrafts, set: (v) => { forgeDrafts = v; }, incRev: () => ++forgeDraftsRevision };',
    ctx,
    { filename: '16-market.js (forge drafts)' }
  );
  const d = deferred();
  ctx.api = () => d.promise;
  const p = ctx.__forge.refreshForgeDrafts(true);
  // 模拟安装返回 pending：本地草稿晚于本次请求开始
  ctx.__forge.set([{ draftId: 'local-new', originCode: 'CODE', __localPending: true, __localRevision: ctx.__forge.incRev() }]);
  d.resolve({ drafts: [] });
  await p;
  assert.deepEqual(ctx.__forge.get().map((x) => x.draftId), ['local-new'], '旧响应必须保留本地 pending');

  // 两个请求乱序：先发的旧响应不得覆盖后发的新响应
  const d1 = deferred(), d2 = deferred();
  let n = 0;
  ctx.api = () => (++n === 1 ? d1.promise : d2.promise);
  const p1 = ctx.__forge.refreshForgeDrafts(true);
  const p2 = ctx.__forge.refreshForgeDrafts(true);
  d1.resolve({ drafts: [{ draftId: 'old-response' }] });
  await p1;
  assert.deepEqual(ctx.__forge.get().map((x) => x.draftId), ['local-new'], '旧响应不得写入');
  d2.resolve({ drafts: [{ draftId: 'new-response' }] });
  await p2;
  assert.deepEqual(ctx.__forge.get().map((x) => x.draftId), ['new-response']);
});

test('市场已装列表：/api/skills 带超时且有代次守卫', () => {
  const src = read('ui/app/16-market.js');
  assert.match(src, /let marketSkillsSeq = 0;/);
  const block = slice(src, 'async function ensureModuleState(kind) {', 'if (typeof orig !== \'function\') return;');
  assert.match(block, /const seq = \+\+marketSkillsSeq;/);
  assert.match(block, /await api\('\/api\/skills', \{ timeoutMs: 15000 \}\)/);
  assert.match(block, /if \(seq !== marketSkillsSeq\) return false;/);
});

test('落地页遥测：计数归一化为数字并转义后再拼 HTML', () => {
  const src = read('ui/landing.html');
  assert.match(src, /\.map\(function \(kv\) \{ return \[kv\[0\], Number\(kv\[1\]\)\]; \}\)/);
  assert.match(src, /Number\.isFinite\(kv\[1\]\) && kv\[1\] > 0/);
  assert.match(src, /esc\(it\.n\)/);
  assert.match(src, /esc\(it\.icon\)/);
});

test('插件面板：仅启用插件渲染入口，打开前明确同源风险，不新增 sandbox', () => {
  const src = read('ui/app/06-settings-render.js');
  assert.match(src, /skill\.enabled === true && skill\.loaded !== false/);
  assert.match(src, /Array\.isArray\(skill\.panels\)/);
  assert.match(src, /面板与主控制台同源，仅打开可信插件/);
  // 本轮不直接加 sandbox：面板仍依赖同源 @data/脚本加载，独立 origin 待架构改造。
  assert.doesNotMatch(src, /<iframe class="plugin-panel__frame"[^>]*\bsandbox=/);
});
