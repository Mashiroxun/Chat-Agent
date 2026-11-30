// 2026-11-29（E2E BUG-5）真实行为回归：多标签页配置乐观锁。
// GET /api/config 发 X-Config-Rev；POST 带过期 rev → 409 + 最新配置；
// 不带 rev 老客户端兼容放行；成功后 rev 递增。
// 走真实 skillsRoutes handler + 真实 config.js（临时数据目录），deps 用最小桩。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'qqa-confrev-'));
process.env.QQ_AGENT_DATA_DIR = TMP;   // 必须早于 import config.js

const { skillsRoutes } = await import('../src/routes/skills.js');
const { getConfigVersion, loadConfig, setRuntimeConfig } = await import('../src/config.js');

const makeRes = () => {
  const headers = new Map();
  return {
    headers,
    setHeader(k, v) { headers.set(k.toLowerCase(), String(v)); },
    code: null, body: null,
    writeHead(code) { this.code = code; },
    end(data) { this.body = JSON.parse(data); }
  };
};
const json = (res, code, data) => { res.writeHead(code); res.end(JSON.stringify(data)); };

function buildRoutes() {
  const events = [];
  const deps = {
    store: { setMaxPerChat() {} },
    sessions: { setKeepFiles() {} },
    orchestrator: { startProactiveLoop() {}, stopProactiveLoop() {} },
    emit: (name, data) => events.push({ name, data }),
    log: () => {},
    sanitizeConfig: (c) => JSON.parse(JSON.stringify(c)),
    keyEndpointAllowed: () => true,
    sanitizeProvider: (x) => x,
    readBody: async () => ({})
  };
  const shared = {
    bodyOf: async (req) => (req._body && typeof req._body === 'object' ? req._body : {})
  };
  const routes = skillsRoutes(deps, shared);
  const get = routes.find((r) => r.method === 'GET' && r.pattern === '/api/config');
  const post = routes.find((r) => r.method === 'POST' && r.pattern === '/api/config');
  return { get, post, events };
}
const req = (body, rev) => ({ headers: rev !== undefined ? { 'x-config-rev': String(rev) } : {}, _body: body });

// 每个 test 用 setRuntimeConfig 重置回一份干净配置，拿到确定的 rev 基线。
function fresh() {
  const cfg = loadConfig();
  setRuntimeConfig(JSON.parse(JSON.stringify(cfg)));
  return buildRoutes();
}

test('E2E5-1：GET /api/config 响应头带回当前世代号 X-Config-Rev', async () => {
  const { get } = fresh();
  const res = makeRes();
  await get.handler({ req: req(), res, json });
  assert.equal(res.code, 200);
  assert.ok(/^\d+$/.test(res.headers.get('x-config-rev') || ''), '须带回数字世代号');
  assert.equal(res.headers.get('x-config-rev'), String(getConfigVersion()));
  assert.ok(res.body && typeof res.body === 'object' && !('config' in res.body), 'body 仍是裸配置，不污染结构');
});

test('E2E5-2：POST 带当前 rev → 正常保存、rev 递增', async () => {
  const { get, post } = fresh();
  const gres = makeRes();
  await get.handler({ req: req(), res: gres, json });
  const rev = Number(gres.headers.get('x-config-rev'));

  const pres = makeRes();
  await post.handler({ req: req({ ui: { theme: 'dark' } }, rev), res: pres, json });
  assert.equal(pres.code, 200, '当前 rev 应放行');
  assert.equal(pres.body.ok, true);
  assert.equal(pres.body.saved, true);
  assert.ok(Number(pres.headers.get('x-config-rev')) > rev, '成功后 rev 递增');
});

test('E2E5-3：POST 带过期 rev（另一标签页先写）→ 409 + 最新配置，不落盘', async () => {
  const { get, post } = fresh();
  const gres = makeRes();
  await get.handler({ req: req(), res: gres, json });
  const staleRev = Number(gres.headers.get('x-config-rev'));

  // 模拟另一个标签页先保存了一次（rev 递增）
  const first = makeRes();
  await post.handler({ req: req({ ui: { x: 1 } }, staleRev), res: first, json });
  assert.equal(first.code, 200);

  // 本标签页拿旧 rev 再保存 → 必须被拒
  const stale = makeRes();
  await post.handler({ req: req({ __replace__: { allow: { groups: ['999'] } } }, staleRev), res: stale, json });
  assert.equal(stale.code, 409, '过期 rev 必须 409');
  assert.equal(stale.body.conflict, true);
  assert.ok(stale.body.error && stale.body.error.includes('另一个标签页'), '须有可读冲突文案');
  assert.equal(stale.body.rev, getConfigVersion(), '返回最新 rev');
  assert.ok(stale.body.config && typeof stale.body.config === 'object', '返回最新配置供 UI 灌回');
});

test('E2E5-4：POST 不带 rev（老客户端/直接调接口）→ 兼容放行', async () => {
  const { post } = fresh();
  const res = makeRes();
  await post.handler({ req: req({ ui: { legacy: true } }), res, json });
  assert.equal(res.code, 200, '不带 rev 应放行，不破坏既有调用');
  assert.equal(res.body.saved, true);
});
