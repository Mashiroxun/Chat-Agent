// 2026-11-28：主推理请求必须和「测试连接 / 拉模型」走同一条 SSRF 守卫。
// 旧实现 llm.js 直接 fetch(baseUrl)，307 会把整段对话 body 重放到内网/元数据地址。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const llm = fs.readFileSync('src/llm.js', 'utf8');
const providers = fs.readFileSync('src/providers.js', 'utf8');
const route = fs.readFileSync('src/routes/providers.js', 'utf8');

test('llm：主对话和模型列表都走 guardedProviderFetch', () => {
  assert.match(llm, /import \{ describeNetError, guardedProviderFetch \} from '\.\/providers\.js'/);
  assert.equal((llm.match(/guardedProviderFetch\(/g) || []).length >= 2, true);
  assert.doesNotMatch(llm, /await fetch\(built\.url/);
  assert.doesNotMatch(llm, /res = await fetch\(url/);
});

test('providers：导出统一守卫包装，且不跟随重定向', () => {
  assert.match(providers, /export function guardedProviderFetch/);
  assert.match(providers, /redirect: 'error'/, '主推理请求禁止跟随重定向');
  assert.match(providers, /globalThis\.fetch\(input, \{ \.\.\.init, redirect: 'error' \}\)/, '不要再去掉 dispatcher/代理');
});
