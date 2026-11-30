// 2026-11-23 深挖复审（四路）回归测试。
//
// 覆盖：协议翻译（Google 交替轮 / Responses 截断原因 / Anthropic 思考额度）、
// usage 统计口径（四种上游 usage / runs 显式 0）、协议按 baseUrl 反查、
// 插件逻辑（私聊旁听 / 图片降级 / 日程 / 进制 / 本地方言 / 表情剪枝）、
// 存储（三态读 / 重置清内存 / 记忆原子写）与 UI 防回归标记。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { buildProtocolRequest, parseProtocolResponse } from '../src/api-protocols.js';
import { __rawUsageOfForTest, __costOfRowsForTest } from '../src/usage-stats.js';
import { __protocolOfEndpointForTest } from '../src/llm.js';
import { __readJsonStateForTest } from '../src/migrate.js';
import { detectDialect, isOllamaEndpoint } from '../plugins/thinking-adapters/dialects.js';
import { applyMeridian, parseWhen, parseRepeat } from '../skills/schedule/index.js';
import { register as registerCalculator } from '../skills/calculator/index.js';
import { Peek } from '../plugins/mem-layered/lib/peek.js';
import { isStickerFetchComplete } from '../plugins/sticker/lib/stickers.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

// ── 1. Gemini：并行工具调用后的连续 user 轮必须合并 ───────────────────────
test('googleBody：并行工具结果 + 后续 user 文本合并为同一轮，保持 user/model 交替', () => {
  const req = buildProtocolRequest('google', {
    baseUrl: 'https://generativelanguage.googleapis.com',
    apiKey: 'k',
    model: 'gemini-2.0',
    openaiBody: {
      model: 'gemini-2.0',
      messages: [
        { role: 'user', content: '看看这两张' },
        {
          role: 'assistant',
          content: null,
          tool_calls: [
            { id: 'a', type: 'function', function: { name: 'f1', arguments: '{}' } },
            { id: 'b', type: 'function', function: { name: 'f2', arguments: '{}' } }
          ]
        },
        { role: 'tool', tool_call_id: 'a', content: '结果一' },
        { role: 'tool', tool_call_id: 'b', content: '结果二' },
        { role: 'user', content: '继续' }
      ]
    }
  });
  const contents = req.body.contents;
  assert.deepEqual(contents.map((c) => c.role), ['user', 'model', 'user']);
  assert.equal(contents[2].parts.length, 3);   // 2 个 functionResponse + 1 段文本
  assert.equal(contents[1].parts.filter((p) => p.functionCall).length, 2);
});

test('googleBody：历史以 assistant 开头时补一条引导 user', () => {
  const req = buildProtocolRequest('google', {
    baseUrl: 'https://x',
    model: 'gemini',
    openaiBody: { model: 'gemini', messages: [{ role: 'assistant', content: '你好' }] }
  });
  assert.equal(req.body.contents[0].role, 'user');
  assert.equal(req.body.contents[1].role, 'model');
});

// ── 2. Responses：只有 max_output_tokens 才算 length ──────────────────────
test('parseResponses：content_filter 不再伪装成 length（避免空正文升额重试）', () => {
  const filter = parseProtocolResponse('openai-responses', {
    status: 'incomplete',
    incomplete_details: { reason: 'content_filter' },
    output: [],
    usage: { input_tokens: 10, output_tokens: 0 }
  });
  assert.equal(filter.choices[0].finish_reason, 'content_filter');
  const maxOut = parseProtocolResponse('openai-responses', {
    status: 'incomplete',
    incomplete_details: { reason: 'max_output_tokens' },
    output: [],
    usage: { input_tokens: 10, output_tokens: 0 }
  });
  assert.equal(maxOut.choices[0].finish_reason, 'length');
  const unknown = parseProtocolResponse('openai-responses', {
    status: 'incomplete', output: [], usage: {}
  });
  assert.equal(unknown.choices[0].finish_reason, 'stop');
});

// ── 3. Anthropic：小 max_tokens 下不再静默丢弃思考 ────────────────────────
test('anthropicBody：思考开启时把 max_tokens 抬到能容纳预算，而不是丢掉 thinking', () => {
  const req = buildProtocolRequest('anthropic', {
    baseUrl: 'https://api.anthropic.com',
    apiKey: 'k',
    openaiBody: {
      model: 'claude',
      max_tokens: 96,
      messages: [{ role: 'user', content: '分类一下' }],
      thinking: { type: 'enabled' },
      thinking_budget: 1024,
      temperature: 0.3
    }
  });
  assert.equal(req.body.thinking?.type, 'enabled');
  assert.equal(req.body.thinking?.budget_tokens, 1024);
  assert.ok(req.body.max_tokens > req.body.thinking.budget_tokens);
  assert.equal(req.body.temperature, undefined);
});

// ── 4. usage 统计：四种上游口径都要认 ─────────────────────────────────────
test('rawUsageOf：OpenAI / Anthropic / Gemini / Responses 字段兼容', () => {
  assert.deepEqual(__rawUsageOfForTest({
    usage: { prompt_tokens: 10, completion_tokens: 2, prompt_cache_hit_tokens: 6 }
  }), { prompt: 10, completion: 2, cached: 6 });

  assert.deepEqual(__rawUsageOfForTest({
    usage: {
      input_tokens: 100, output_tokens: 20,
      cache_read_input_tokens: 50, cache_creation_input_tokens: 10
    }
  }), { prompt: 160, completion: 20, cached: 50 });

  assert.deepEqual(__rawUsageOfForTest({
    usageMetadata: {
      promptTokenCount: 100, candidatesTokenCount: 20,
      thoughtsTokenCount: 5, cachedContentTokenCount: 30
    }
  }), { prompt: 100, completion: 25, cached: 30 });

  assert.deepEqual(__rawUsageOfForTest({
    usage: { input_tokens: 100, output_tokens: 20, input_tokens_details: { cached_tokens: 40 } }
  }), { prompt: 100, completion: 20, cached: 40 });

  assert.equal(__rawUsageOfForTest({ usage: {} }), null);
});

test('costOfRows：显式 runs:0 不再被当成 1 次运行', () => {
  const r = __costOfRowsForTest([
    { promptTokens: 0, completionTokens: 0, runs: 0 },
    { promptTokens: 0, completionTokens: 0 }
  ]);
  assert.equal(r.runs, 1);
});

// ── 5. 独立模型 overrides 的协议反查 ──────────────────────────────────────
test('protocolOfEndpoint：provider id / baseUrl 显式 openai 不被全局 anthropic 覆盖', () => {
  const cfg = {
    api: { provider: 'global' },
    providers: [
      { id: 'global', apiProtocol: 'anthropic', baseURL: 'https://global.example' },
      { id: 'oa', apiProtocol: 'openai', baseURL: 'https://oa.example/' }
    ]
  };
  assert.equal(__protocolOfEndpointForTest(cfg, { provider: 'oa' }), 'openai');
  assert.equal(__protocolOfEndpointForTest(cfg, { baseUrl: 'https://oa.example' }), 'openai');
  assert.equal(__protocolOfEndpointForTest(cfg, { protocol: 'google' }), 'google');
  assert.equal(__protocolOfEndpointForTest(cfg, { baseUrl: 'https://unknown.example' }), '');
});

// ── 6. 迁移三态读：坏 JSON 不再被当成“目标为空” ───────────────────────────
test('readJsonState：missing / 可解析 / 损坏 三种结果可区分', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'migrate-state-'));
  try {
    assert.deepEqual(__readJsonStateForTest(path.join(dir, 'none.json')), { ok: true, value: null, missing: true });
    const bad = path.join(dir, 'bad.json');
    fs.writeFileSync(bad, '{oops');
    const r = __readJsonStateForTest(bad);
    assert.equal(r.ok, false);
    assert.ok(r.error);
    const good = path.join(dir, 'good.json');
    fs.writeFileSync(good, JSON.stringify({ a: 1 }));
    assert.deepEqual(__readJsonStateForTest(good), { ok: true, value: { a: 1 } });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── 7. 私聊不再被默认旁听 ─────────────────────────────────────────────────
test('Peek：默认只旁听群聊，私聊必须显式列入白名单', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'peek-'));
  const now = Date.now();
  const msgs = (prefix) => Array.from({ length: 6 }, (_, i) => ({
    ts: now - i * 1000, text: `${prefix}第${i}句话呀`, senderName: '甲', senderId: '1'
  }));
  try {
    fs.writeFileSync(path.join(dir, 'group_1.json'), JSON.stringify({ messages: msgs('群聊话题') }));
    fs.writeFileSync(path.join(dir, 'private_2.json'), JSON.stringify({ messages: msgs('私聊秘密') }));
    const base = {
      crossChatPeek: true, crossChatPeekMinutes: 12,
      crossChatPeekChats: 5, crossChatPeekChars: 500
    };
    const onlyGroups = new Peek({ messagesDir: dir, settings: () => ({ ...base, crossChatPeekAllow: '' }) });
    const t1 = onlyGroups.build('group:9');
    assert.match(t1, /群1/);
    assert.doesNotMatch(t1, /私聊/);

    const allowPrivate = new Peek({ messagesDir: dir, settings: () => ({ ...base, crossChatPeekAllow: 'private:2' }) });
    const t2 = allowPrivate.build('group:9');
    assert.match(t2, /私聊2/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── 8. 日程：晚上 12 点 = 次日 00:00；中文 repeat 可归一 ───────────────────
test('schedule：今晚12点落在次日 0 点，下午12点仍是中午', () => {
  assert.equal(applyMeridian(12, 0, '今晚12点').h, 0);
  assert.equal(applyMeridian(12, 0, '半夜12点').h, 0);
  assert.equal(applyMeridian(12, 0, '下午12点').h, 12);
  const now = new Date(2026, 10, 23, 13, 0, 0).getTime();
  const p = parseWhen('今晚12点', { now });
  const d = new Date(p.at);
  assert.equal(d.getHours(), 0);
  assert.equal(d.getDate(), 24);
});

test('schedule：中文 repeat 归一，不再退化成“每天”', () => {
  assert.deepEqual(parseRepeat('每周一'), { type: 'weekly', weekday: 1 });
  assert.deepEqual(parseRepeat('每天'), { type: 'daily' });
  const src = read('skills/schedule/index.js');
  assert.match(src, /repeat = parseRepeat\(rawRepeat\)/);
  assert.match(src, /没认出重复规则/);
});

// ── 9. 计算器：进制前缀参与定源进制 ───────────────────────────────────────
test('calculator：0b/0o/0x 前缀决定源进制，冲突时报错', async () => {
  let tool = null;
  registerCalculator({ registerTool: (t) => { tool = t; } });
  assert.ok(tool);
  const bin = JSON.parse((await tool.execute({}, { value: '0b1010', toBase: 10 })).content);
  assert.equal(bin.fromBase, 2);
  assert.equal(bin.result, '10');
  const neg = JSON.parse((await tool.execute({}, { value: '-0b1010', toBase: 10 })).content);
  assert.equal(neg.result, '-10');
  const conflict = await tool.execute({}, { value: '0b1010', fromBase: 10, toBase: 10 });
  assert.equal(conflict.isError, true);
});

// ── 10. 本地端点：只有 11434 才算 Ollama ──────────────────────────────────
test('thinking-adapters：本地非 11434 端口落到 local-openai，不再发 think', () => {
  assert.equal(detectDialect({ baseUrl: 'http://127.0.0.1:11434', model: 'llama3' }).dialect, 'ollama');
  assert.equal(detectDialect({ baseUrl: 'http://127.0.0.1:1234/v1', model: 'qwen2.5' }).dialect, 'local-openai');
  assert.equal(isOllamaEndpoint('http://127.0.0.1:11434'), true);
  assert.equal(isOllamaEndpoint('http://127.0.0.1:1234'), false);
});

// ── 11. 表情剪枝开关已接线 ───────────────────────────────────────────────
test('sticker：剪枝默认关，显式开启才允许删除远端已移除条目', () => {
  assert.equal(isStickerFetchComplete(10, 500), false);
  assert.equal(isStickerFetchComplete(10, 500, { allowPrune: true }), true);
  assert.match(read('plugins/sticker/lib/manager.js'), /allowPrune: this\.pruneRemovedOnSync/);
});

// ── 12. 关键修复的静态回归标记 ───────────────────────────────────────────
test('回归标记：禁言缺 user_id / 提醒代际 / 图片 415 / 协议测试 / 内存态清理', () => {
  assert.match(read('src/app.js'), /if \(!userId \|\| userId !== evSelfId\)/);
  assert.match(read('src/orchestrator.js'), /provider: p\.id/);
  assert.match(read('src/llm.js'), /res\.status === 415/);
  assert.match(read('src/providers.js'), /patch\.apiProtocol = normalizeProtocol/);
  assert.match(read('src/routes/bundle.js'), /store\.dropAllCaches\(\)/);
  assert.match(read('src/routes/bundle.js'), /sessions\.resetAfterDataWipe\(\)/);
});

test('回归标记：记忆原子写 / 归档与花名册读失败保护', () => {
  assert.match(read('src/memory.js'), /atomicWriteJson\(file, value, 1\)/);
  assert.match(read('src/sessions.js'), /chatDirDegraded/);
  assert.match(read('src/sessions.js'), /用量归档读取失败/);
  assert.match(read('src/migrate.js'), /readJsonState\(dstFile\)/);
  assert.match(read('src/migrate.js'), /目标统计文件读取失败/);
});

test('回归标记：UI 关窗守卫 / 官方价 / 自检过期 / 市场失败提示 / 人设还原', () => {
  assert.match(read('ui/app/10-feedback.js'), /overlay\._closingDone \|\| !overlay\.isConnected/);
  assert.match(read('ui/app/08-modals.js'), /officialOnForSave/);
  assert.match(read('ui/app/13-doctor.js'), /doctorState\.triage = null/);
  assert.match(read('ui/app/16-market.js'), /刷新失败/);
  assert.match(read('ui/app/09-community.js'), /timeoutMs: 120000/);
  assert.match(read('ui/app/19-personas.js'), /personaTryBackup = null/);
  assert.match(read('ui/app/07-settings-events.js'), /renderSettingsSidebar/);
});

test('回归标记：图片降级只在错误文本指向 GIF 时换首帧', () => {
  assert.match(read('plugins/image-compat/index.js'), /gif\|动图\|animated\|animation/);
});

test('回归标记：迁移与打包的统计文件口径一致', () => {
  const b = read('src/bundle.js');
  assert.match(b, /cost-guard\.json/);
  assert.match(b, /telemetry-totals\.json/);
  assert.match(b, /files\.some/);
  const m = read('src/migrate.js');
  assert.match(m, /usageArchived/);
  assert.match(m, /usageToday/);
});
