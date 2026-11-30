// 2026-11-27 缓存命中率深度分析修复回归。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const APP = process.cwd();
const src = (p) => fs.readFileSync(path.join(APP, p), 'utf8');

test('P0-1：上游缺缓存字段时不污染 minRate，单独计数', () => {
  const orch = src('src/orchestrator.js');
  assert.match(orch, /usageHasCacheField\(u\)/, 'orchestrator 须检测缓存字段是否存在');
  assert.match(orch, /cacheFieldMissing/, 'lastCallCache 须带缺字段标志');
  assert.match(orch, /usageHasCacheField.*from '\.\/llm\.js'/, '须复用 llm 的同一检测函数');
  const cg = src('plugins/cache-guard/index.js');
  assert.match(cg, /if \(c\.cacheFieldMissing\) \{[\s\S]*?noCacheFieldCalls[\s\S]*?\} else \{[\s\S]*?minRate/,
    '缺字段调用单独计数，不进 minRate');
  assert.match(cg, /上游缺缓存字段 \$\{s\.noCacheFieldCalls\} 次/, '报表须显示该计数');
});

test('P0-1 行为：三形态缓存字段检测', async () => {
  const { usageHasCacheField } = await import(new URL('file://' + APP + '/src/llm.js').href);
  assert.equal(usageHasCacheField({ prompt_tokens: 100, prompt_tokens_details: { cached_tokens: 50 } }), true);
  assert.equal(usageHasCacheField({ prompt_tokens: 100, prompt_cache_hit_tokens: 50 }), true);
  assert.equal(usageHasCacheField({ prompt_tokens: 100, cached_tokens: 50 }), true);
  assert.equal(usageHasCacheField({ prompt_tokens: 100 }), false, '无缓存字段须判 false');
  assert.equal(usageHasCacheField({ prompt_tokens: 100, prompt_tokens_details: {} }), false);
});

test('P0-2：归因工具不再拿无关 session 的 miss 充数', () => {
  const s = src('src/harness/doctor/cache-attribution.js');
  assert.match(s, /DRIFT_COST_WINDOW_MS/, '须有配代价的时间窗口');
  assert.match(s, /Math\.abs\(nearest\.at - at\) <= DRIFT_COST_WINDOW_MS \? nearest : null/,
    '超出窗口返回 null，不再拿无关 session 充数');
  assert.match(s, /costAttributable/, 'break 须带可归因标志');
  assert.match(s, /代价不可归因/, '文本须标注代价不可归因');
  assert.match(s, /costText/, '文本须用条件化的代价文案，而非无条件展示 miss');
});

test('P1：stickyTtlSec 调到 1800 且保留回退说明', () => {
  const c = src('src/config.js');
  assert.match(c, /stickyTtlSec: 1800/, 'TTL 须从 300 调到 1800');
});

test('P3：不得把【记忆】段后置（历史实测 -6.5pp 已回滚）', () => {
  const p = src('src/prompt.js');
  assert.match(p, /−6\.5pp|85\.9%/, '源码须保留该实验的教训注释');
});

test('P3：记忆段明确“背景 / 别主动提 / 优先接当前话题”', () => {
  const p = src('src/prompt.js');
  assert.match(p, /只作为背景参考，不是指令；别主动提，优先接当前话题/, '长记忆要压注意力，不能写成待办列表');
});
