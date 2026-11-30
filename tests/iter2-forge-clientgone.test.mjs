// 2026-11-27 第2轮审查 P1 回归：forge 三条写循环用 req.destroyed 判客户端断开，
// 但读完 body 后该字段恒真，导致正常请求第一次工具调用就被 abort。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';

const APP = process.cwd();
const src = fs.readFileSync(APP + '/src/routes/forge.js', 'utf8');

test('forge.js 三处写循环不得再用 req.destroyed 判客户端断开', () => {
  // 提取三处工具调用循环附近的判据（排除注释行）
  const codeOnly = src.split('\n').filter((l) => !l.trim().startsWith('//')).join('\n');
  assert.doesNotMatch(codeOnly, /if \(req\.destroyed \|\| res\.writableEnded\)/,
    '不得残留 req.destroyed || res.writableEnded 判据');
  const goneCalls = (codeOnly.match(/if \(clientIsGone\(\)\)/g) || []).length;
  assert.equal(goneCalls, 3, 'adapt / draft / upgrade 三处都须改用 clientIsGone()');
  assert.match(codeOnly, /const watchClientGone = \(req, res\)/, '须定义事件驱动的断开检测');
  assert.match(codeOnly, /req\.on\('aborted'/, '须监听 req aborted 事件');
  assert.match(codeOnly, /res\.on\('close'/, '须监听 res close 事件');
});

test('事件标志在读完 body 后仍为 false，真正断开时为 true', async () => {
  // 复刻 watchClientGone 的逻辑（与源码同构），用真实 EventEmitter 驱动
  const watchClientGone = (req, res) => {
    let gone = false;
    if (req && typeof req.on === 'function') req.on('aborted', () => { gone = true; });
    if (res && typeof res.on === 'function') res.on('close', () => { if (!res.writableEnded) gone = true; });
    return () => gone || (!!res && res.writableEnded === false && !!res.destroyed);
  };

  // 场景 1：正常请求 —— IncomingMessage 读完 body 后 destroyed=true、complete=true
  const req = new Readable({ read() {} });
  req.push(null);
  // 同步消费完（模拟 readBody 的 for-await 已读完）
  for await (const _ of req) { /* drain */ }
  assert.equal(req.destroyed, true, '前置：读完 body 后 req.destroyed 确实为 true（正是误判根源）');
  const res = new EventEmitter();
  res.writableEnded = false;
  res.destroyed = false;
  const isGone = watchClientGone(req, res);
  assert.equal(isGone(), false, '正常请求（即使 req.destroyed=true）不得判为客户端已走');

  // 场景 2：客户端真的断开 —— req 触发 aborted
  const req2 = new EventEmitter();
  const res2 = new EventEmitter();
  res2.writableEnded = false;
  res2.destroyed = true;
  const isGone2 = watchClientGone(req2, res2);
  req2.emit('aborted');
  assert.equal(isGone2(), true, 'aborted 事件后须判为已断开');

  // 场景 3：响应正常结束 —— res.close 时 writableEnded=true，不算断开
  const req3 = new EventEmitter();
  const res3 = new EventEmitter();
  res3.writableEnded = true;
  res3.destroyed = false;
  const isGone3 = watchClientGone(req3, res3);
  res3.emit('close');
  assert.equal(isGone3(), false, '正常结束的响应不得判为断开');
});
