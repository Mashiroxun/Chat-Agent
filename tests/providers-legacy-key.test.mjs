// 2026-11-22 修（P1）：老配置把 Key 存在 providers[].apiKey 时，编辑提供商
// 不能把唯一副本剥掉；必须迁到 dshProviderKeys。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'qqagent-provider-key-'));
process.env.QQ_AGENT_DATA_DIR = TMP;

const { setRuntimeConfig, getConfig } = await import('../src/config.js');
const { setProviderProtocol } = await import('../src/providers.js');

test('setProviderProtocol 保留 legacy providers[].apiKey（迁移到 dshProviderKeys）', () => {
  setRuntimeConfig({
    providers: [{ id: 'p1', displayName: 'x', baseURL: 'https://example.invalid/v1', models: ['m'], apiKey: 'legacy-key' }],
    dshProviderKeys: {}
  });
  setProviderProtocol('p1', 'anthropic');
  const cfg = getConfig();
  assert.equal(cfg.dshProviderKeys.p1, 'legacy-key');
  assert.equal(cfg.providers[0].apiKey, undefined);
  assert.equal(cfg.providers[0].apiProtocol, 'anthropic');
});
