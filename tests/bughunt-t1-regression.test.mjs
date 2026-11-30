// 2026-11-27 BUGHUNT-T1（隐私脱敏）真实 bug 回归测试。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { redact } from '../src/logger.js';
import { redactPiiValue } from '../src/bundle.js';

// ── BUG-1：整包导出的 PII 脱敏 ────────────────────────────────────────
test('T1-1：bundle 导出内容脱敏——QQ号/昵称/手机号/邮箱不原样带出', () => {
  const sample = {
    senderId: '123456789',
    senderName: '快乐小王子',
    text: '打给 13000000000 或 test@qq.com，群 987654321',
    reply: { name: '李四' }
  };
  const out = JSON.stringify(redactPiiValue(sample));
  assert.equal(out.includes('123456789'), false, 'QQ 号须脱敏');
  assert.equal(out.includes('快乐小王子'), false, '昵称须脱敏');
  assert.equal(out.includes('13000000000'), false, '手机号须脱敏');
  assert.equal(out.includes('test@qq.com'), false, '邮箱须脱敏');
  assert.equal(out.includes('987654321'), false, '群号须脱敏');
  assert.ok(out.includes('anon_'), '身份须换成稳定假 ID');
});

test('T1-1：导出路径里的群号文件名也脱敏 + UI 不再做虚假承诺', () => {
  const b = fs.readFileSync('src/bundle.js', 'utf8');
  assert.match(b, /redactBundlePath/, '路径须脱敏');
  assert.match(b, /needRedact = \['reminders', 'usage', 'stickers'\]\.includes\(cat\.key\)/, '提醒/用量/表情文件须脱敏');
  const ui = fs.readFileSync('ui/app/13-doctor.js', 'utf8');
  assert.equal(ui.includes('包里<b>不含</b> API Key / QQ 号 / 网关 token'), false, '不得再承诺不含 QQ 号');
  assert.ok(ui.includes('自动脱敏'), '须告知用户已脱敏');
});

// ── BUG-2：logger 脱敏覆盖个人标识 ────────────────────────────────────
test('T1-2：logger 脱敏 QQ/群号/手机号/邮箱/用户目录', () => {
  assert.equal(redact('用户 123456789 发了消息').includes('123456789'), false);
  assert.equal(redact('群 987654321 触发').includes('987654321'), false);
  assert.equal(redact('手机号 13000000000').includes('13000000000'), false);
  assert.equal(redact('邮箱 test@qq.com').includes('test@qq.com'), false);
  const p = 'C:' + '\\Users\\ZhangSan\\AppData\\config.json';
  assert.equal(redact(p).includes('ZhangSan'), false, '用户目录名须脱敏');
});

test('T1-2：脱敏保留稳定假 ID（同一 ID 跨日志可关联）', () => {
  const a = redact('用户 123456789 发言');
  const b = redact('另一个地方 123456789');
  const idA = a.match(/uid_[0-9a-f]+/)?.[0];
  const idB = b.match(/uid_[0-9a-f]+/)?.[0];
  assert.ok(idA && idA === idB, '同一 QQ 号应映射同一假 ID');
});

// ── BUG-3/4：早启动通道与 bootLogs 脱敏 ───────────────────────────────
test('T1-3：fallbackLog 走内联脱敏，bootLogs 昵称掩码', () => {
  const m = fs.readFileSync('electron/main.js', 'utf8');
  assert.match(m, /function redactEarly/, '须有早启动脱敏函数');
  assert.ok(m.includes('redactEarly(text)'), 'fallbackLog 须调用脱敏');
  assert.match(m, /「\[已脱敏\]」/, 'bootLogs 昵称须掩码');
});

// ── 自查修复：数字 mid 脱敏 + 时间戳/本地 id 结构保留 ───────────────────
test('T1-5：数字类型 mid 也脱敏，且不破坏 ts/本地 id 结构', () => {
  const chat = {
    nextLocalId: 2,
    messages: [
      { id: 1, mid: 1234567890, ts: 1700000000000, senderId: '987654321', senderName: '张三', text: '打给 13000000000', self: false },
      { id: 2, mid: '1234567891', ts: 1700000001000, senderId: '987654321', senderName: '张三', text: '在吗', self: false }
    ]
  };
  const out = JSON.stringify(redactPiiValue(chat));
  assert.equal(out.includes('1234567890'), false, '数字 mid 须脱敏');
  assert.equal(out.includes('1234567891'), false, '字符串 mid 须脱敏');
  assert.ok(out.includes('1700000000000'), '时间戳须保留（会话排序依赖）');
  assert.ok(out.includes('"id":1') && out.includes('"id":2'), '本地自增 id 须保留');
  assert.equal(out.includes('13000000000'), false, '正文手机号须掩码');
});

test('T1-6：消息文件顶层 chatKey 里的群号也必须脱敏', () => {
  const chat = { chatKey: 'group:987654321', nextLocalId: 7, messages: [] };
  const out = JSON.stringify(redactPiiValue(chat));
  assert.equal(out.includes('987654321'), false, '群号不能随 chatKey 原样带出');
  assert.ok(out.includes('group:anon_'), '保留 group/private 前缀，只换数字段');
  assert.ok(out.includes('"nextLocalId":7'), '本地自增 id 结构须保留');

  // 同一群号无论出现在 chatKey 还是文件路径，都应落到同一个假 ID（稳定映射）
  const a = JSON.stringify(redactPiiValue({ chatKey: 'group:123456789' }));
  const b = JSON.stringify(redactPiiValue({ chatKey: 'group:123456789' }));
  assert.equal(a, b, '同一群号每次脱敏结果须一致');
});

test('T1-7：media.url / media.file 里的 QQ 号、群号不能随包带出', () => {
  const msg = {
    messages: [{
      media: [{
        kind: 'image',
        url: 'http://gchat.qpic.cn/gchatpic_new/123456789/987654321-1234567890-ABCD/0?term=255',
        file: 'draw-20261028185048-123456789.png'
      }]
    }]
  };
  const out = JSON.stringify(redactPiiValue(msg));
  assert.equal(out.includes('123456789'), false, '发送者 QQ 号不能泄漏');
  assert.equal(out.includes('987654321'), false, '群号不能泄漏');
  assert.ok(out.includes('"kind":"image"'), 'kind 等结构字段须保留');
  assert.ok(out.includes('"url":""') && out.includes('"file":""'), '带身份数字的直链/文件名清空');
});

test('T1-8：用量统计里的群号 key 也必须脱敏，数值字段保留', () => {
  const usage = {
    days: {
      '2026-10-22': {
        aggregates: {
          totals: { totalTokens: 123456 },
          chats: [{ key: 'group:1000000003', totalTokens: 999 }]
        }
      }
    }
  };
  const out = JSON.stringify(redactPiiValue(usage));
  assert.equal(out.includes('1000000003'), false, '用量统计不能带群号');
  assert.ok(out.includes('"totalTokens":123456') && out.includes('"totalTokens":999'), '数值字段须保留');
  const src = fs.readFileSync('src/bundle.js', 'utf8');
  assert.match(src, /needRedact = \['reminders', 'usage', 'stickers'\]\.includes\(cat\.key\)/, 'usage/stickers 文件必须走脱敏');
});

test('T1-9：表情配置里的添加者 QQ 号、本机路径、上下文也要脱敏', () => {
  const sticker = [{
    id: '1000000005_0_0_0_0F54AC286EB50C80BE43451F473689C4_0_0',
    resId: '1000000005_0_0_0_0F54AC286EB50C80BE43451F473689C4_0_0',
    url: 'file:///G:/AgentInstall/data/sticker-images/st_1000000005_0_0.jpg',
    localFile: 'file:///G:/AgentInstall/data/sticker-images/st_1000000005_0_0.jpg',
    md5: '0F54AC286EB50C80BE43451F473689C4',
    desc: '给 13000000000 的图',
    lastContext: '张三(123456789): 发个图',
    localNote: '备注 987654321'
  }];
  const out = JSON.stringify(redactPiiValue(sticker));
  assert.equal(out.includes('1000000005'), false, '添加者 QQ 号不能泄漏');
  assert.equal(out.includes('G:/AgentInstall'), false, '本机用户目录不能泄漏');
  assert.equal(out.includes('13000000000'), false, '描述手机号须掩码');
  assert.equal(out.includes('123456789'), false, '上下文里的 QQ 号须掩码');
  assert.equal(out.includes('987654321'), false, '本地备注里的群号须掩码');
  assert.ok(out.includes('0F54AC286EB50C80BE43451F473689C4'), 'md5 等结构字段须保留');

  // 另一种表情 id 形态：collected_-1607806721（负数来源 id）
  const collected = JSON.stringify(redactPiiValue({ id: 'collected_-1607806721', resId: 'collected_-1607806721' }));
  assert.equal(collected.includes('1607806721'), false, 'collected_ 前缀里的来源号也要脱敏');
});
