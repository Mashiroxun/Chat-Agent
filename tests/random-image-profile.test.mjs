// random-image（二次元随机图片）—— 2026-11-18 P2 修复的回归。
//
// 三件事：
//   1. 多实例 data 目录必须跟 QQ_AGENT_PROFILE 走（data-2/…），否则
//      setu-dedup.json / setu-tmp 会串写到主实例；
//   2. 工具路径调用 image.random 时必须把 ctx.chatKey 穿下去，否则会话级
//      黑白名单/NSFW 白名单在工具路径下全部失效；
//   3. 内部 provider 可能返回 { url }，发送侧不能只认 { file }/{ payload }。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CONFIG_URL = pathToFileURL(path.join(APP, 'skills/random-image/config.js')).href;

function dataDirWith(env) {
  const code = `const { TMP_DIR } = await import(${JSON.stringify(CONFIG_URL)});`
    + ` const path = await import('node:path'); process.stdout.write(path.dirname(TMP_DIR));`;
  const childEnv = { ...process.env, ...env };
  if (!('QQ_AGENT_DATA_DIR' in env)) delete childEnv.QQ_AGENT_DATA_DIR;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { env: childEnv, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
}

test('QQ_AGENT_PROFILE=2 -> 数据目录带 data-2 后缀', () => {
  const dir = dataDirWith({ QQ_AGENT_PROFILE: '2' });
  assert.equal(path.basename(dir), 'data-2');
  assert.equal(path.dirname(dir), APP);
});

test('显式 QQ_AGENT_DATA_DIR 优先于 profile 后缀', () => {
  const custom = fs.mkdtempSync(path.join(os.tmpdir(), 'ri-data-'));
  const dir = dataDirWith({ QQ_AGENT_PROFILE: '3', QQ_AGENT_DATA_DIR: custom });
  assert.equal(dir, custom);
});

test('工具把 chatKey 传给 image.random，发送侧兼容 { url }', () => {
  const src = fs.readFileSync(path.join(APP, 'skills/random-image/index.js'), 'utf8');
  assert.match(src, /capability\('image\.random',\s*\{[^}]*chatKey:\s*ctx\.chatKey/s);
  assert.match(src, /chatKey:\s*String\(chatKey \|\| ''\)/);
  assert.match(src, /image\?\.file \|\| image\?\.payload \|\| image\?\.url/);
});
