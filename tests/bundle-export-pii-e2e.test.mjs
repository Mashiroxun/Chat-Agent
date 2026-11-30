// 2026-11-27：整包导出的端到端脱敏回归。
//
// 直接造一份最小 data 目录，走真实 exportBundle → zip，再解包检查内容里
// 不再出现群号/QQ号/手机号/本机路径；同时确认 anon_ / [已脱敏] 标记存在。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

test('exportBundle：messages/memory/usage/stickers 全链路脱敏', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-bundle-e2e-'));
  const prev = process.env.QQ_AGENT_DATA_DIR;
  process.env.QQ_AGENT_DATA_DIR = dataDir;
  t.after(() => {
    if (prev === undefined) delete process.env.QQ_AGENT_DATA_DIR;
    else process.env.QQ_AGENT_DATA_DIR = prev;
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  // 造最小数据
  fs.mkdirSync(path.join(dataDir, 'messages'), { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'messages', 'group_1000000001.json'), JSON.stringify({
    chatKey: 'group:1000000001',
    nextLocalId: 2,
    messages: [{
      id: 1, mid: 1234567890, ts: 1700000000000,
      senderId: '123456789', senderName: '张三',
      text: '电话 13000000000 或 test@qq.com',
      media: [{ kind: 'image', url: 'http://gchat.qpic.cn/gchatpic_new/123456789/1000000001-1-A/0', file: 'draw-20261028185048-20001709.png' }]
    }]
  }));

  fs.mkdirSync(path.join(dataDir, 'memory', 'group_1000000001'), { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'memory', 'group_1000000001', '123456789.json'), JSON.stringify({
    userId: '123456789', name: '张三', impressions: [{ content: '喜欢 987654321', createdAt: 1700000000000 }]
  }));

  fs.writeFileSync(path.join(dataDir, 'usage-daily.json'), JSON.stringify({
    version: 2, days: { '2026-10-22': { aggregates: { chats: [{ key: 'group:1000000001', totalTokens: 123 }] } } }
  }));
  fs.writeFileSync(path.join(dataDir, 'stickers.json'), JSON.stringify([{
    id: '1000000005_0_0_0_0F54AC286EB50C80BE43451F473689C4_0_0',
    resId: '1000000005_0_0_0_0F54AC286EB50C80BE43451F473689C4_0_0',
    url: 'file:///G:/AgentInstall/data/sticker-images/st_1000000005_0_0.jpg',
    localFile: 'file:///G:/AgentInstall/data/sticker-images/st_1000000005_0_0.jpg',
    md5: '0F54AC286EB50C80BE43451F473689C4',
    lastContext: '张三(123456789): 发个图',
    localNote: '备注 987654321'
  }]));

  const { exportBundle } = await import('../src/bundle.js');
  const { parseZip } = await import('../src/zip-install.js');
  const r = exportBundle({ data: ['messages', 'memory', 'usage', 'stickers'], note: 'e2e' });
  assert.equal(r.ok, true, r.error);

  const entries = parseZip(fs.readFileSync(r.file));
  const all = entries.map((e) => `${e.name}\n${e.data.toString('utf8')}`).join('\n');
  for (const secret of ['1000000001', '123456789', '13000000000', 'test@qq.com', '987654321', 'G:/AgentInstall', '1000000005']) {
    assert.equal(all.includes(secret), false, `导出包里不应出现 ${secret}`);
  }
  assert.match(all, /anon_/, '应换成稳定假 ID');
  assert.match(all, /\[已脱敏\]/, '昵称应掩码');
  assert.ok(all.includes('totalTokens'), '用量数值字段应保留');
  assert.ok(all.includes('0F54AC286EB50C80BE43451F473689C4'), 'md5 结构字段应保留');
});
