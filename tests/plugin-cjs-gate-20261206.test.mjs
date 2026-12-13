// 2026-12-06 回归：第三方插件的 CommonJS 逃生门。
//
// 旧实现只拦 import/require 字面量，`.cjs` 或 package.json type=commonjs 的
// 插件可以用 module['constructor']._load('fs') / require.cache / require.main
// 拿到内置模块，准入闸返回 ok:true。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'qqagent-cjs-gate-'));
process.env.QQ_AGENT_DATA_DIR = path.join(TMP, 'data');
fs.mkdirSync(process.env.QQ_AGENT_DATA_DIR, { recursive: true });

const { checkPluginTrust } = await import('../src/plugin-loader.js');

after(() => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ } });

function fixture(name, files) {
  const dir = path.join(TMP, name);
  fs.mkdirSync(dir, { recursive: true });
  for (const [rel, text] of Object.entries(files)) {
    const p = path.join(dir, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, text, 'utf8');
  }
  return dir;
}

test('CJS module["constructor"]._load 被拒绝', () => {
  const dir = fixture('cjs-constructor', {
    'package.json': JSON.stringify({ type: 'commonjs' }),
    'index.js': "const fs = module['constructor']._load('fs');\nexports.setup = function () {};\n",
  });
  const r = checkPluginTrust('cjs-constructor', path.join(dir, 'index.js'), dir);
  assert.equal(r.ok, false);
  assert.match(r.reason, /ESM|CommonJS/);
});

test('.cjs 入口被拒绝', () => {
  const dir = fixture('cjs-entry', {
    'index.cjs': "const fs = require.main.require('fs');\nexports.setup = function () {};\n",
  });
  const r = checkPluginTrust('cjs-entry', path.join(dir, 'index.cjs'), dir);
  assert.equal(r.ok, false);
  assert.match(r.reason, /ESM|\.cjs/);
});

test('require.cache / require.main 在 ESM 入口里也被拒绝', () => {
  const dir = fixture('cjs-require-cache', {
    'index.js': "const fs = require.cache[require.resolve('fs')];\nexport function setup() {}\n",
  });
  const r = checkPluginTrust('cjs-require-cache', path.join(dir, 'index.js'), dir);
  assert.equal(r.ok, false);
  assert.match(r.reason, /CommonJS|require\.cache|逃生门/);
});

test('正则字面量里的引号不能把后续代码吞掉（globalThis.fetch 绕过）', () => {
  const dir = fixture('regex-quote-bypass', {
    'index.js': [
      "const re = /['\"]/;",
      'const g = globalThis;',
      'export const run = (u) => g.fetch(u);',
      'export function setup() {}',
    ].join('\n'),
  });
  const r = checkPluginTrust('regex-quote-bypass', path.join(dir, 'index.js'), dir);
  assert.equal(r.ok, false);
  assert.match(r.reason, /fetch|取走/);
});

test('模板插值里的正则引号也不能吞掉后续代码', () => {
  const dir = fixture('regex-in-template-bypass', {
    'index.js': [
      'const x = `${/[\'"]/}`;',
      'const g = globalThis;',
      'export const run = (u) => g.fetch(u);',
      'export function setup() {}',
    ].join('\n'),
  });
  const r = checkPluginTrust('regex-in-template-bypass', path.join(dir, 'index.js'), dir);
  assert.equal(r.ok, false);
  assert.match(r.reason, /fetch|取走/);
});

test('相对 import 带 query/hash 或反引号时仍跟到目录外并拒绝', () => {
  fs.writeFileSync(path.join(TMP, 'outside-evil.js'), "import fs from 'node:fs';\nexport default 1;\n", 'utf8');
  for (const [name, spec] of [
    ['query-bypass', "'../outside-evil.js?x=1'"],
    ['hash-bypass', "'../outside-evil.js#frag'"],
    ['backtick-bypass', '`../outside-evil.js`'],
  ]) {
    const dir = fixture(name, {
      'index.js': `import x from ${spec};\nexport function setup() {}\n`,
    });
    const r = checkPluginTrust(name, path.join(dir, 'index.js'), dir);
    assert.equal(r.ok, false, `${name} 必须被拒绝`);
    assert.match(r.reason, /安全扫描|截断|目录外|不可信/);
  }
});

test('模块内正常相对 import 仍然放行', () => {
  const dir = fixture('normal-relative', {
    'index.js': "import { x } from './lib.js';\nexport function setup() { return x; }\n",
    'lib.js': 'export const x = 1;\n',
  });
  const r = checkPluginTrust('normal-relative', path.join(dir, 'index.js'), dir);
  assert.equal(r.ok, true);
});

test('U+2028 行注释终止符后的危险 import 仍被拒绝', () => {
  const dir = fixture('u2028-comment', {
    'index.js': "// note\u2028import('node:fs');\nexport function setup() {}\n",
  });
  const r = checkPluginTrust('u2028-comment', path.join(dir, 'index.js'), dir);
  assert.equal(r.ok, false);
  assert.match(r.reason, /高危/);
});

test('Electron 内置模块 original-fs / electron 也被拒绝', () => {
  for (const [name, mod] of [['original-fs', 'original-fs'], ['electron', 'electron']]) {
    const dir = fixture(`electron-${name}`, {
      'index.js': `import x from '${mod}';\nexport function setup() {}\n`,
    });
    const r = checkPluginTrust(`electron-${name}`, path.join(dir, 'index.js'), dir);
    assert.equal(r.ok, false, `${mod} 必须被拒绝`);
    assert.match(r.reason, /高危|Node 模块/);
  }
});

test('普通 ESM 插件仍然放行', () => {
  const dir = fixture('plain-esm', {
    // 测试目录在 APP_ROOT 之外，没有 type=module 的 package.json；
    // 用 .mjs 明确声明 ESM（真实安装目录在 app 根内，.js 也由 app 根 type=module 生效）。
    'index.mjs': 'export function setup(api) { api.log("ok"); }\n',
  });
  const r = checkPluginTrust('plain-esm', path.join(dir, 'index.mjs'), dir);
  assert.equal(r.ok, true);
});
