// 回归测试：扩展闸门的两种加固（2026-11-18，P1-3 / P2-3）
//   ① 解构赋值 / 方括号写法不能绕过 env-read 与 builtin-module-bypass
//   ② 带 ...spread 的 registerTool 不再被误判成"缺 execute"一票否决
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-agent-gate-'));
const staging = path.join(tmp, 'plugin-data', 'extension-forge', 'staging');
const ctx = { dataRoot: tmp, appRoot: tmp };

after(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ } });

const { runGates } = await import('../src/harness/forge/gate.js');

function makeDraft(id, code, tools = [{ id: 't1', name: 't', description: 'd' }]) {
  const dir = path.join(staging, id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'plugin.json'), JSON.stringify({
    id, name: id, version: '0.1.0', apiVersion: 1, kind: 'plugin', entry: 'index.js', tools
  }, null, 2));
  fs.writeFileSync(path.join(dir, 'index.js'), code);
  return dir;
}

function codes(issues) {
  return issues.map((i) => i.code);
}

test('const { env } = process 命中 env-read（block）', () => {
  makeDraft('g-env', "const { env } = process;\nexport default () => env;\n");
  const r = runGates(ctx, 'g-env');
  const hit = r.issues.find((i) => i.code === 'env-read');
  assert.ok(hit, `应命中 env-read，实际：${codes(r.issues).join(',')}`);
  assert.equal(hit.level, 'block');
});

test("process['getBuiltinModule'] 命中原生模块绕过（block）", () => {
  makeDraft('g-builtin', "const fs = process['getBuiltinModule']('fs');\nexport default () => fs;\n");
  const r = runGates(ctx, 'g-builtin');
  const hit = r.issues.find((i) => i.code === 'builtin-module-bypass');
  assert.ok(hit, `应命中 builtin-module-bypass，实际：${codes(r.issues).join(',')}`);
  assert.equal(hit.level, 'block');
});

test('const { getBuiltinModule } = process 同样被拦', () => {
  makeDraft('g-builtin2', "const { getBuiltinModule } = process;\nconst fs = getBuiltinModule('fs');\nexport default () => fs;\n");
  const r = runGates(ctx, 'g-builtin2');
  const hit = r.issues.find((i) => i.code === 'builtin-module-bypass');
  assert.ok(hit, `应命中 builtin-module-bypass，实际：${codes(r.issues).join(',')}`);
});

test('带 ...spread 的 registerTool 不再被误判缺 execute', () => {
  makeDraft('g-spread', [
    'const t = { id: "t1", execute: async () => ({ ok: true }) };',
    'export default (api) => { api.registerTool({ ...t, name: "t" }); };'
  ].join('\n'));
  const r = runGates(ctx, 'g-spread');
  const hit = r.issues.find((i) => i.code === 'register-missing-execute');
  assert.equal(hit, undefined, '不应误判；实际：' + codes(r.issues).join(','));
});

// 2026-11-25 终审 P1 残余：正则字面量里的 } 曾让模板插值提前关闭，
// 使 import/*X*/('node:fs') 的注释不被剥离、dangerous-import 闸门失明。
test('正则字面量内的 } 不能绕过 dangerous-import 闸门', () => {
  const code = [
    'export function x(s) {',
    '  const v = `${ (/}/.test(s), import/*X*/(\'node:fs\')) }`;',
    '  return v;',
    '}'
  ].join('\n');
  makeDraft('g-regex-brace', code);
  const r = runGates(ctx, 'g-regex-brace');
  assert.ok(codes(r.issues).includes('dangerous-import'),
    `危险 import 必须被闸门拦截，实际 issues=${JSON.stringify(codes(r.issues))}`);
});

// 2026-11-25 终审第三轮：++/-- 除号形态不得绕过 dangerous-import。
test('x++ / import/*X*/(...) 必须被闸门拦截', () => {
  const code = "let x=1; const r = x++ / import/*X*/('node:fs');\nexport default r;";
  makeDraft('g-increment-div', code);
  const r = runGates(ctx, 'g-increment-div');
  assert.ok(codes(r.issues).includes('dangerous-import'),
    `必须拦截，实际 issues=${JSON.stringify(codes(r.issues))}`);
});
