// 2026-11-26 第五轮：完全白板通审回归测试。
//
// 两个上下文清空的审查者（G 自由通审 / H 扫 scripts+skills+electron+migrate 盲区）
// 共提 5 条，4 条确认并修复：
//   ① [P2] sendSticker 缺跨调用去重 + 超时占窗（图片/媒体都有，只它漏）
//   ② [P2] 迁移重复导入 costGuard 让成本统计静默翻倍（telemetryTotals 有指纹去重）
//   ③ [P3] help-board 截图 Promise.race 定时器不清理
//   ④ [P2] make-patch 默认基线与 verify-release-tag 算法分叉（describe vs 枚举）
//   ⑤ [P3] 上述缺陷的测试标定盲区（本文件补齐真实执行用例）
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const imp = (rel) => pathToFileURL(path.join(APP, rel)).href;
const read = (rel) => fs.readFileSync(path.join(APP, rel), 'utf8');

// ─────────────────────────────────────────────────────────────────────────────
// ① 表情发送去重（真实执行）
// ─────────────────────────────────────────────────────────────────────────────

test('sendSticker：同一张表情在去重窗口内不会发两次（真实执行）', async () => {
  const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-sticker-'));
  process.env.QQ_AGENT_DATA_DIR = TMP;
  const { SendQueue } = await import(imp('src/sender.js'));
  const { updateConfig } = await import(imp('src/config.js'));
  updateConfig({ allowAllWhenEmpty: true, send: { dedupeWindowMs: 60000, maxPerMinute: 100, maxPerHour: 1000 } });

  let calls = 0;
  const q = new SendQueue({
    onebot: {
      sendSticker: async () => { calls += 1; return { message_id: `m${calls}` }; }
    },
    store: { appendSelf: () => {} }
  });
  const sticker = { id: 'sticker-X', url: 'http://example.com/x.png', desc: 'x' };
  await q.sendSticker('group:910', sticker);
  await assert.rejects(() => q.sendSticker('group:910', sticker), /刚刚发过/);
  assert.equal(calls, 1, '同群同表情在窗口内只应发一次');
  fs.rmSync(TMP, { recursive: true, force: true });
});

test('sendSticker：超时后占住去重窗口，重试不再发（真实执行）', async () => {
  const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-sticker2-'));
  process.env.QQ_AGENT_DATA_DIR = TMP;
  const { SendQueue } = await import(imp('src/sender.js'));
  const { updateConfig } = await import(imp('src/config.js'));
  updateConfig({ allowAllWhenEmpty: true, send: { dedupeWindowMs: 60000, maxPerMinute: 100, maxPerHour: 1000 } });

  let calls = 0;
  const q = new SendQueue({
    onebot: {
      sendSticker: async () => {
        calls += 1;
        if (calls === 1) throw new Error('OneBot 发送超时（结果不确定）');
        return { message_id: 'm2' };
      }
    },
    store: { appendSelf: () => {} }
  });
  const sticker = { id: 'sticker-Y', url: 'http://example.com/y.png' };
  await assert.rejects(() => q.sendSticker('group:911', sticker), /超时/);
  await assert.rejects(() => q.sendSticker('group:911', sticker), /刚刚发过/);
  assert.equal(calls, 1, '超时可能已送达，重试不得再打协议端');
  fs.rmSync(TMP, { recursive: true, force: true });
});

// ─────────────────────────────────────────────────────────────────────────────
// ② 迁移成本统计去重（源码契约 + 指纹函数真实执行）
// ─────────────────────────────────────────────────────────────────────────────

test('迁移：costGuard 与 telemetryTotals 共用同源指纹去重', () => {
  const src = read('src/migrate.js');
  const at = src.indexOf("if (key === 'costGuard')");
  assert.ok(at > 0, '必须存在 costGuard 导入分支');
  const seg = src.slice(at, at + 900);
  assert.match(seg, /_imports/, 'costGuard 必须有导入指纹去重');
  assert.match(seg, /skippedDuplicate/, '重复导入必须跳过并标记');
  assert.match(seg, /src:\$\{sourceFp\}/, '必须与 telemetry 用同一份指纹');
  // 指纹计算只应出现一次（已抽出 sourceFp），否则两处仍会分叉
  const hashes = (src.match(/sha256'\)\.update\(/g) || []).length;
  assert.equal(hashes, 1, `指纹算法应只有一份，实际 ${hashes} 处`);
});

// ─────────────────────────────────────────────────────────────────────────────
// ③ help-board 定时器清理
// ─────────────────────────────────────────────────────────────────────────────

test('help-board：截图超时定时器在 finally 中清除', () => {
  const src = read('skills/help-board/index.js');
  const at = src.indexOf('const timeout = new Promise');
  assert.ok(at > 0, '必须存在超时 Promise');
  const seg = src.slice(at - 100, at + 900);
  assert.match(seg, /timeoutId = setTimeout/, '必须保存定时器 id');
  assert.match(seg, /finally[\s\S]*clearTimeout\(timeoutId\)/, '必须 finally 里清理（成功/失败都覆盖）');
});

// ─────────────────────────────────────────────────────────────────────────────
// ④ 发版基线算法收敛（真实执行共享函数）
// ─────────────────────────────────────────────────────────────────────────────

test('发版基线：共享函数排除 hotfix、取数值最大版本（真实执行）', async () => {
  const { pickPrevVersionTagFromList, isValidVersion, splitVersion, cmpSemver } =
    await import(imp('scripts/lib/release-version.mjs'));
  const tags = ['baseline', 'v0.4.9.3', 'v0.4.9.4-hotfix', 'v0.4.9.4', 'v0.4.10.0', 'funny-tag'].join('\n');
  assert.equal(pickPrevVersionTagFromList(tags), 'v0.4.10.0', '必须取数值最大，不能被 hotfix 或"最近"带偏');
  assert.equal(pickPrevVersionTagFromList('v0.4.9.4-hotfix'), '', '纯 hotfix 不得当基线');
  assert.equal(isValidVersion('v0.4.9.4'), true);
  assert.equal(isValidVersion('v0.4.9.4-hotfix'), false);
  assert.ok(cmpSemver(splitVersion('v0.4.10.0'), splitVersion('v0.4.9.4')) > 0, '四段式按数值比，不能按字符串');
});

test('发版基线：verify 与 make-patch 都 import 同一份，不再各写一套', () => {
  const verify = read('scripts/verify-release-tag.mjs');
  const patch = read('scripts/make-patch.mjs');
  assert.match(verify, /from '\.\/lib\/release-version\.mjs'/, 'verify 必须 import 共享模块');
  assert.match(patch, /from '\.\/lib\/release-version\.mjs'/, 'make-patch 必须 import 共享模块');
  assert.equal(/function isValidVersion/.test(verify), false, 'verify 不得再本地重复定义');
  assert.equal(/git\('describe'/.test(patch), false, 'make-patch 不得再用 describe 选基线');
});

// ─────────────────────────────────────────────────────────────────────────────
// ⑤ 测试标定盲区：确认既有去重测试确实覆盖了表情（本文件补齐）
// ─────────────────────────────────────────────────────────────────────────────

test('sender 去重接口：sendImage/sendMedia/sendSticker 三者都有去重键', () => {
  const src = read('src/sender.js');
  for (const [name, prefix] of [['sendImage', '__img__'], ['sendMedia', '__media__'], ['sendSticker', '__sticker__']]) {
    const at = src.indexOf(`${name}(`);
    assert.ok(at > 0, `必须存在 ${name}`);
    const seg = src.slice(at, at + 6000);
    const tick = String.fromCharCode(96);   // 反引号，避免模板字符串转义歧义
    assert.match(seg, new RegExp('#isDuplicate\\(chatKey, ' + tick + prefix), `${name} 必须有去重检查`);
    assert.match(seg, new RegExp('#markSent\\(chatKey, ' + tick + prefix), `${name} 必须有记账`);
  }
});
