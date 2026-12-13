// 2026-12-06：本地目录导入只接受带 manifest 的模块，避免任意目录拷贝。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qqagent-import-manifest-'));
process.env.QQ_AGENT_DATA_DIR = tmp;
const { importPath } = await import('../src/module-import.js');

after(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ } });

test('目录导入缺少 plugin.json/skill.json 时拒绝，不复制任意目录', () => {
  const src = path.join(tmp, 'not-a-module');
  fs.mkdirSync(src, { recursive: true });
  fs.writeFileSync(path.join(src, 'secret.txt'), 'do not copy me');
  assert.throws(() => importPath(src), /plugin\.json|skill\.json|模块目录/);
});
