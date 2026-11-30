// 回归测试：composition 层的能力审计（2026-11-18 修，P1-2）
//
// 原实现只审计清单里 `module` 指向的那一个文件：
//   · `import { createRequire } from 'node:module'` 不在能力表里 → 可以 require('child_process')
//   · `import './helper.mjs'` 把敏感 import 放子文件 → 完全绕过
// 这里锁住三条：node:module 也算能力、整层目录都要审、声明了才放行。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-agent-comp-'));
const overrides = path.join(tmp, 'overrides');

function layer(name, manifest, files) {
  const dir = path.join(overrides, name);
  fs.mkdirSync(dir, { recursive: true });
  // 清单必须带 version: 1（loader 的格式门禁）
  fs.writeFileSync(path.join(dir, 'composition.json'), JSON.stringify({ version: 1, ...manifest }, null, 2));
  for (const [rel, text] of Object.entries(files)) {
    const p = path.join(dir, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, text);
  }
}

after(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ } });

const { loadComposition, scanCapabilities } = await import('../src/composition/loader.js');

test('scanCapabilities：createRequire / require 也算能力', () => {
  const caps = scanCapabilities("import { createRequire } from 'node:module';\nconst require = createRequire(import.meta.url);\n");
  assert.equal(caps.has('proc.require'), true, 'node:module 必须映射到 proc.require');
  const caps2 = scanCapabilities("const cp = require('child_process');\n");
  assert.equal(caps2.has('proc.spawn'), true, 'require(字面量) 必须被采集');
});

test('未声明的 createRequire + child_process：拒绝加载', async () => {
  layer('l1', { id: 'l1', order: 10, permissions: [], components: { 'core.send': { module: './impl.mjs' } } }, {
    'impl.mjs': "import { createRequire } from 'node:module';\nconst require = createRequire(import.meta.url);\nconst cp = require('node:child_process');\nexport default (() => ({ cp }));\n"
  });
  const r = await loadComposition({ appRoot: tmp, log: () => {} });
  assert.equal(r.components['core.send'], undefined, '未声明能力的层不能被加载');
  assert.ok(r.errors.some((e) => /未声明能力/.test(e.error || '')), '应报未声明能力');
});

test('敏感 import 藏在子文件里：整层审计同样拦下', async () => {
  layer('l2', { id: 'l2', order: 20, permissions: [], components: { 'core.send': { module: './impl.mjs' } } }, {
    'impl.mjs': "import './helper.mjs';\nexport default (() => ({}));\n",
    'helper.mjs': "import { exec } from 'node:child_process';\nexport const run = exec;\n"
  });
  const r = await loadComposition({ appRoot: tmp, log: () => {} });
  assert.equal(r.components['core.send'], undefined, '子文件里的高危 import 不能被漏掉');
});

test('声明了能力就能加载', async () => {
  layer('l3', { id: 'l3', order: 30, permissions: ['proc.spawn'], components: { 'core.send': { module: './impl.mjs' } } }, {
    'impl.mjs': "import { exec } from 'node:child_process';\nexport default ((ctx) => ({ ok: true, hasExec: typeof exec === 'function' }));\n"
  });
  const r = await loadComposition({ appRoot: tmp, log: () => {} });
  assert.equal(typeof r.components['core.send'], 'function', '声明后应可加载');
  assert.equal(r.components['core.send']({}).ok, true);
});

test('未知组件键：加载但给出 warning（不再静默）', async () => {
  layer('l4', { id: 'l4', order: 40, permissions: [], components: { 'core.sendx': { module: './impl.mjs' } } }, {
    'impl.mjs': 'export default (() => ({}));\n'
  });
  const r = await loadComposition({ appRoot: tmp, log: () => {} });
  assert.equal(typeof r.components['core.sendx'], 'function', '仍然加载（允许自定义键）');
  assert.ok(Array.isArray(r.warnings) && r.warnings.some((w) => w.key === 'core.sendx'), '必须给出 warning');
});
