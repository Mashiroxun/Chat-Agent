// 2026-11-27：把 deep-audit 里"源码文本断言"锁的安全行为改成真实调用验证。
// 原来只查 `src.includes("dirRaw.split('/').includes('..')")` —— 字符串在不代表
// 禁令真的生效；这里直接调公开 API，断言恶意路径被拒。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFileTool, listFilesTool, grepTool, findFilesTool, matchLinesBounded } from '../src/harness/doctor/doctor-tools.js';

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CTX = { appRoot: APP, dataRoot: path.join(APP, 'data') };

// readFileTool 对恶意路径必须返回 isError
const mustRejectRead = (p, kind = 'code') => {
  const r = readFileTool(CTX, { path: p, kind });
  assert.equal(r.isError, true, `readFileTool 应拒绝 ${kind}:${p}，实际：${String(r.content).slice(0, 80)}`);
  return r;
};
const mustRejectList = (p, kind = 'code') => {
  const r = listFilesTool(CTX, { path: p, kind });
  assert.equal(r.isError, true, `listFilesTool 应拒绝 ${kind}:${p}，实际：${String(r.content).slice(0, 80)}`);
  return r;
};

test('readFileTool：路径穿越 .. 被拒（文本断言原来只查字符串）', () => {
  mustRejectRead('../package.json');
  mustRejectRead('src/../../package.json');
});

test('readFileTool：绝对路径与盘符路径被拒', () => {
  mustRejectRead('/etc/passwd');
  mustRejectRead('C:/Windows/win.ini');
});

test('readFileTool：node_modules / .env / account.json 敏感文件被拒', () => {
  mustRejectRead('src/node_modules/foo.js');
  mustRejectRead('.env');
  mustRejectRead('plugin-data/account.json');
});

test('readFileTool：审批票据/凭据目录被拒（self-fix / extension-forge / credentials）', () => {
  for (const p of [
    'plugin-data/self-fix/fixes/x.json',
    'plugin-data/extension-forge/drafts/y.json',
    'plugin-data/account-pool/accounts.json',
    'plugin-data/credentials/key.json',
    'plugin-data/secrets/token.txt'
  ]) {
    mustRejectRead(p, 'data');
  }
});

test('listFilesTool：fallback 分支同样挡 .. / node_modules / 敏感目录', () => {
  // 目录没有后缀，走的是 listFilesTool 的 fallback —— 正是历史 bug 所在
  mustRejectList('src/node_modules');
  mustRejectList('src/../data');
  mustRejectList('plugin-data/self-fix', 'data');
});

test('readFileTool：合法路径仍可读（禁令不过度）', () => {
  const r = readFileTool(CTX, { path: 'src/elapsed.js', kind: 'code' });
  assert.ok(!r.isError, `合法路径应可读：${String(r.content).slice(0, 100)}`);
  assert.match(r.content, /elapsedSince/, '应读到真实内容');
});

test('grepTool：合法检索真能找到结果，病态正则被拒', () => {
  // 2026-11-27 变异实证：只断言 !isError 时，把 grepTool 改成永远返回"没有匹配"
  // 测试仍全绿。必须断言它真的检索到了预期内容。
  const good = grepTool(CTX, { kind: 'code', pattern: 'export function elapsedSince' });
  assert.ok(!good.isError, `正常检索不应被拒：${String(good.content).slice(0, 100)}`);
  assert.doesNotMatch(String(good.content), /没有匹配/, '合法 pattern 应命中真实代码');
  assert.match(String(good.content), /elapsed\.js|elapsedSince/, '结果应含命中的文件/内容');
  const evil = grepTool(CTX, { kind: 'code', pattern: '(a+)+$' });
  assert.equal(evil.isError, true, 'ReDoS 模式必须被拒');
});

test('matchLinesBounded：超长行被截断、结果有界', () => {
  const longLine = 'x'.repeat(100_000);
  const re = /xxxx/;
  const r = matchLinesBounded(re, [longLine], 10);
  assert.ok(r, '应返回一个结果对象');
  assert.equal(r.timedOut, false, '简单正则不应超时');
  assert.deepEqual(r.indexes, [0], '命中第 0 行；超长行被截断但仍可匹配');
});
