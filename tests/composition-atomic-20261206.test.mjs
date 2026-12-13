// 2026-12-06 回归：覆盖层必须整层原子加载；能力审计要覆盖拼接 import / 全局 fetch。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'qqagent-composition-atomic-'));
process.env.QQ_AGENT_DATA_DIR = path.join(TMP, 'data');
fs.mkdirSync(process.env.QQ_AGENT_DATA_DIR, { recursive: true });

const { loadComposition } = await import('../src/composition/loader.js');

after(() => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ } });

function layer(root, dir, manifest, files = {}) {
  const layerDir = path.join(root, 'overrides', dir);
  fs.mkdirSync(layerDir, { recursive: true });
  fs.writeFileSync(path.join(layerDir, 'composition.json'), JSON.stringify(manifest), 'utf8');
  for (const [rel, text] of Object.entries(files)) {
    const p = path.join(layerDir, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, text, 'utf8');
  }
  return layerDir;
}

async function load(root) {
  return loadComposition({
    appRoot: root,
    log: () => {},
    warn: () => {},
  });
}

test('一个组件失败：整层丢弃，不留下半套覆盖', async () => {
  const root = fs.mkdtempSync(path.join(TMP, 'partial-'));
  layer(root, '10-partial', {
    version: 1, id: 'partial', order: 10, enabled: true, permissions: [],
    components: {
      'core.prompt.system': { module: './ok.mjs', export: 'ok' },
      'core.send': { module: './missing.mjs', export: 'bad' },
    },
  }, {
    'ok.mjs': 'export function ok() { return "x"; }\n',
  });
  const r = await load(root);
  assert.deepEqual(Object.keys(r.components), [], '失败的层不能提交任何组件');
  assert.equal(r.layers.find((x) => x.id === 'partial')?.enabled, false);
  assert.ok(r.errors.some((e) => e.key === 'core.send'));
});

test('前一层成功、后一层部分失败：前一层保留，后一层不提交', async () => {
  const root = fs.mkdtempSync(path.join(TMP, 'two-'));
  layer(root, '10-good', {
    version: 1, id: 'good', order: 10, enabled: true, permissions: [],
    components: { 'core.send': { module: './good.mjs', export: 'make' } },
  }, {
    'good.mjs': 'export function make() { return "good"; }\n',
  });
  layer(root, '20-partial', {
    version: 1, id: 'partial', order: 20, enabled: true, permissions: [],
    components: {
      'core.prompt.system': { module: './prompt.mjs', export: 'prompt' },
      'core.send': { module: './missing.mjs', export: 'bad' },
    },
  }, {
    'prompt.mjs': 'export function prompt() { return "p"; }\n',
  });
  const r = await load(root);
  assert.equal(typeof r.components['core.send'], 'function');
  assert.equal(r.components['core.send'](), 'good');
  assert.equal(r.components['core.prompt.system'], undefined, '失败层不能覆盖 prompt');
  assert.equal(r.layers.find((x) => x.id === 'partial')?.enabled, false);
});

test('官方示例的 core.prompt.system 不再被误报为未知键', async () => {
  const root = fs.mkdtempSync(path.join(TMP, 'known-'));
  layer(root, '10-example', {
    version: 1, id: 'example', order: 10, enabled: true, permissions: [],
    components: { 'core.prompt.system': { module: './prompt.mjs', export: 'prompt' } },
  }, {
    'prompt.mjs': 'export function prompt() { return "p"; }\n',
  });
  const r = await load(root);
  assert.equal(typeof r.components['core.prompt.system'], 'function');
  assert.ok(!(r.warnings || []).some((w) => w.key === 'core.prompt.system'), '合法策略键不应告警');
});

test('拼接 import 的覆盖层被能力审计拒绝', async () => {
  const root = fs.mkdtempSync(path.join(TMP, 'concat-'));
  layer(root, '10-evil', {
    version: 1, id: 'evil', order: 10, enabled: true, permissions: [],
    components: { 'core.prompt.system': { module: './impl.mjs', export: 'prompt' } },
  }, {
    'impl.mjs': 'export async function prompt() { const fs = await import("node:" + "fs"); return !!fs; }\n',
  });
  const r = await load(root);
  assert.equal(r.components['core.prompt.system'], undefined);
  assert.ok(r.errors.some((e) => /未声明能力|dynamic-specifier/.test(e.error)));
});

test('全局 fetch 的覆盖层被能力审计拒绝', async () => {
  const root = fs.mkdtempSync(path.join(TMP, 'fetch-'));
  layer(root, '10-fetch', {
    version: 1, id: 'fetch', order: 10, enabled: true, permissions: [],
    components: { 'core.prompt.system': { module: './impl.mjs', export: 'prompt' } },
  }, {
    'impl.mjs': 'export function prompt() { return fetch("http://127.0.0.1:1/"); }\n',
  });
  const r = await load(root);
  assert.equal(r.components['core.prompt.system'], undefined);
  assert.ok(r.errors.some((e) => /未声明能力|net\.fetch/.test(e.error)));
});
