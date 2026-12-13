// 2026-12-10：切模型后预热复用旧 body / 能力开关击穿核心头部 的回归。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const APP = path.resolve(import.meta.dirname, '..');
const read = (rel) => fs.readFileSync(path.join(APP, rel), 'utf8');

test('切模型/端点后不再用旧模型的 lastRealBody 预热', () => {
  const src = read('src/cache-warm.js');
  assert.match(src, /const sameWarmTarget = !api/, '缺少旧 body 目标校验');
  assert.match(src, /String\(api\.model\) === String\(apiNow\.model\)/, '必须比较模型');
  assert.match(src, /warmBase\(api\.baseUrl\) === warmBase\(apiNow\.baseUrl\)/, '必须比较归一化后的端点');
  assert.match(src, /anthropic\\\/v1\$\/i/, 'OpenCode Go 的 anthropic/openai 路径要归一，避免协议改写误判切端点');
  assert.match(src, /模型\/端点已切换/, '切换时要留日志');
  assert.match(src, /lastRealBody = null;/, '旧 body 要清掉，避免每个 tick 重复跳过');
  assert.match(src, /!targeted && sameWarmTarget && body/, '目标不一致时不能走真实 body 分支');
});

test('识图/联网开关固定在系统提示末尾的独立段', () => {
  const src = read('src/prompt.js');
  assert.match(src, /function qqCapabilityRules\(\)/, '缺少能力开关段构造器');
  const platform = src.slice(src.indexOf('function qqPlatformRules()'), src.indexOf('function qqCapabilityRules()'));
  assert.doesNotMatch(platform, /cfg\.api\?\.vision|cfg\.webSearch\?\.enabled/, '平台硬约束里不能读运行时开关');
  assert.match(src, /▸ 能力开关（随设置变化）/, '能力开关必须单独成段，便于指纹归因');
  assert.equal((src.match(/parts\.push\('', '▸ 能力开关（随设置变化）', qqCapabilityRules\(\)\);/g) || []).length, 2,
    '默认分支与 override 分支都要追加能力开关段');
});
