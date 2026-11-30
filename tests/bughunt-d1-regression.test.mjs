// 2026-11-27 BUGHUNT-D1 四条真实 bug 的回归测试。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { isPrivateIp } from '../src/safe-fetch.js';
import { usageHasCacheField } from '../src/llm.js';

// BUG-1：NAT64 /48 的前置判定短路
test('BUG-1：64:ff9b:1::/48 内嵌公网 IPv4 写法也必须判私网（SSRF）', () => {
  // 旧实现：parseEmbeddedIpv4 取出 8.8.8.8 → 前置 return false，/48 规则成死代码
  for (const ip of [
    '64:ff9b:1::808:808',      // 内嵌 8.8.8.8（公网）—— 曾放行
    '64:ff9b:1::0808:0808',    // 补零写法 —— 曾放行
    '64:ff9b:1::7f00:1',       // 内嵌 127.0.0.1
    '64:ff9b:1::1',            // 普通写法
    '64:FF9B:1::808:808',      // 大写
    '64:ff9b:1:0:0:0:0:808:808' // 展开
  ]) {
    assert.equal(isPrivateIp(ip), true, `NAT64 本地前缀必须判私网：${ip}`);
  }
  // 不过度拦截：真正的公网 IPv6 与标准 NAT64 /96 内嵌公网仍放行
  assert.equal(isPrivateIp('2001:4860:4860::8888'), false);
  assert.equal(isPrivateIp('64:ff9b::0808:0808'), false);
});

// BUG-2：三形态口径不一致
test('BUG-2：usageHasCacheField 认的三种形态，cached 取值都要认', () => {
  const forms = [
    { prompt_tokens: 100, prompt_tokens_details: { cached_tokens: 50 } },
    { prompt_tokens: 100, prompt_cache_hit_tokens: 50 },
    { prompt_tokens: 100, cached_tokens: 50 }
  ];
  for (const u of forms) {
    assert.equal(usageHasCacheField(u), true, '三形态都应判为字段存在');
  }
  // orchestrator 的取值表达式必须覆盖第三种（源码行为契约）
  const orch = fs.readFileSync('src/orchestrator.js', 'utf8');
  assert.match(orch, /u\.prompt_tokens_details\?\.cached_tokens \?\? u\.prompt_cache_hit_tokens \?\? u\.cached_tokens/,
    'cached 取值须与 usageHasCacheField 三形态一致');
});

// BUG-3：报表极值自相矛盾
test('BUG-3：只有参与极值的调用才显示单次最低/最高', () => {
  const cg = fs.readFileSync('plugins/cache-guard/index.js', 'utf8');
  assert.match(cg, /rateCalls/, '须记录参与极值的调用数');
  assert.match(cg, /hasRate[\s\S]{0,200}单次最低/, '报表须按 hasRate 条件显示极值');
});

// BUG-4：UI 消费 costAttributable
test('BUG-4：doctor UI 标注不可归因事件，不显示误导性的 miss 0', () => {
  const ui = fs.readFileSync('ui/app/13-doctor.js', 'utf8');
  assert.match(ui, /costAttributable === false/, 'UI 须判不可归因');
  assert.match(ui, /代价不可归因/, 'UI 须显示不可归因文案');
});
