// help-board（指令一览）—— 2026-11-18 P2 修复的回归。
//
// 这次修的是「渲染失败」和「发送失败」被混在同一个 catch 里：
//   原来发送图片抛错会被当成渲染失败，再补发一份文字版 —— 群里会看到
//   "图没发出去、文字却发了"的重复内容；同时图片文件名固定，两个群同时
//   /help 会互相覆盖。
//
// 本测试不依赖 Electron：
//   · 在普通 Node 里 renderPng 必然抛错（拿不到 electron），正好覆盖"降级文字"；
//   · 发送代码在 catch 之外、文件名唯一、finally 清理，用源码结构钉住
//     （项目里 round17-static-ui 也是这种静态回归风格）。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
process.env.QQ_AGENT_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'hb-fallback-'));

const mod = await import('../skills/help-board/index.js');

function makeApi() {
  let tool = null;
  mod.setup({
    config: () => ({ seedTriggers: false }),
    log: () => {},
    registerTool: (t) => { tool = t; },
    isSkillActive: () => true
  });
  assert.ok(tool, 'setup 应注册 help_board 工具');
  return tool;
}

test('拿不到 Electron / 渲染失败 -> 降级发文字版（不报错）', async () => {
  const tool = makeApi();
  const sent = [];
  const ctx = {
    chatKey: 'group:1234',
    sender: {
      sendTextBatch: async (chatKey, texts) => { sent.push({ chatKey, texts }); }
    }
  };
  const r = await tool.execute(ctx, { reason: 'test' });
  assert.equal(r.isError, undefined);
  assert.match(r.content, /已改为发送文字版一览/);
  assert.equal(sent.length, 1, '应只发一次文字版');
  assert.equal(sent[0].chatKey, 'group:1234');
  assert.ok(Array.isArray(sent[0].texts) && sent[0].texts.length === 1);
  assert.match(sent[0].texts[0], /功能指令一览/);
  assert.match(sent[0].texts[0], /自动/);
});

test('发送图片在渲染 catch 之外，且文件名唯一、finally 清理', () => {
  const src = fs.readFileSync(path.join(APP, 'skills/help-board/index.js'), 'utf8');
  const renderCatch = src.indexOf('catch (renderError)');
  const sendImage = src.indexOf('ctx.sender.sendImage');
  assert.ok(renderCatch > 0, '应保留 renderError 分支');
  assert.ok(sendImage > renderCatch, 'sendImage 必须在渲染 catch 之后（发送失败不触发文字降级）');
  assert.equal((src.match(/sendTextBatch/g) || []).length, 1, '文字降级只应出现在渲染失败分支');
  assert.match(src, /help-board-\$\{Date\.now\(\)\}-\$\{Math\.random\(\)/);
  assert.match(src, /finally\s*\{[\s\S]{0,120}unlinkSync\(file\)/);
});
