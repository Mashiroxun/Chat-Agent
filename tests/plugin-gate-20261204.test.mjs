// 2026-12-04 插件能力闸两处修复：
//   ① `import { getBuiltinModule as g } from 'node:process'` 能绕过模块黑名单；
//   ② `qq_sticker` 权限被当成通用 OneBot RPC，可发消息/读历史/群管理。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const { checkPluginTrust, createSkillApi, setOnebotClient } = await import('../src/plugin-loader.js');
const { DANGER_PATTERNS } = await import('../src/harness/danger-rules.mjs');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-plugin-gate-'));
after(() => {
  try { setOnebotClient(null); } catch { /* ignore */ }
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
});

function trust(name, code) {
  const dir = fs.mkdtempSync(path.join(tmp, 'p-'));
  const file = path.join(dir, 'index.js');
  fs.writeFileSync(file, code, 'utf8');
  return checkPluginTrust(name, file, dir);
}

test('node:process 别名 getBuiltinModule 不能再绕过插件闸', () => {
  const a = trust('proc-alias', "import { getBuiltinModule as g } from 'node:process';\nconst cp = g('child_process');\n");
  assert.equal(a.ok, false, '别名导入必须被拒');
  const b = trust('proc-ns', "import * as p from 'node:process';\nconst cp = p['getBuiltin' + 'Module']('child' + '_process');\n");
  assert.equal(b.ok, false, '命名空间 + 计算属性必须被拒');
});

test('danger-rules 的 dangerousImport 同步覆盖 node:process', () => {
  assert.equal(DANGER_PATTERNS.dangerousImport.test("import { getBuiltinModule as g } from 'node:process';"), true);
  assert.equal(DANGER_PATTERNS.dangerousImport.test("import path from 'node:path';"), false, '普通内置模块不能误伤');
  assert.equal(DANGER_PATTERNS.dangerousImport.test("require('node:child_process')"), true);
});

test('qq_sticker 只允许表情同步的两个只读接口', async () => {
  const calls = [];
  setOnebotClient({ call: async (method, params) => { calls.push({ method, params }); return { ok: true }; } });
  const api = createSkillApi('sticker-test', ['qq_sticker']);

  await assert.doesNotReject(() => api.qqCall('fetch_custom_face_detail', { count: 10 }));
  await assert.doesNotReject(() => api.qqCall('get_image', { file: 'a.jpg' }));
  assert.deepEqual(calls.map((c) => c.method), ['fetch_custom_face_detail', 'get_image']);

  await assert.rejects(() => api.qqCall('send_private_msg', { user_id: 1, message: 'x' }), /只允许/);
  await assert.rejects(() => api.qqCall('get_group_msg_history', { group_id: 1 }), /只允许/);
  await assert.rejects(() => api.qqCall('set_group_kick', { group_id: 1, user_id: 2 }), /只允许/);
  assert.equal(calls.length, 2, '被拒方法绝不能到达 OneBot');
});

test('没声明 qq_sticker 仍然完全不能用', async () => {
  const api = createSkillApi('no-perm', []);
  await assert.rejects(() => api.qqCall('fetch_custom_face_detail'), /未声明 qq_sticker/);
});
