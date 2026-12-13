// 2026-12-06：src-protocol-media 审计报告修复回归。
// 覆盖：bundle 新身份字段/URL query/成员名脱敏、video-reader 本地路径闸、
// protocol-onboard 显式密码绕过 token 缓存、logger 代理 userinfo、holidays 上限、
// PNG 截断、reply-confirm 新式密钥、reminders 非法条目。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-protocol-media-'));
const prevDataDir = process.env.QQ_AGENT_DATA_DIR;
process.env.QQ_AGENT_DATA_DIR = TMP;

test.after(() => {
  if (prevDataDir === undefined) delete process.env.QQ_AGENT_DATA_DIR;
  else process.env.QQ_AGENT_DATA_DIR = prevDataDir;
  fs.rmSync(TMP, { recursive: true, force: true });
});

test('bundle：createdBy/operatorName/uploader、签名 URL、成员名都脱敏', async () => {
  const { redactPiiValue } = await import('../src/bundle.js');
  const names = new Set(['张三', '李四']);
  const out = redactPiiValue({
    reminders: [{
      createdBy: '1000000001',
      operatorName: '张三',
      uploader: 1000000002,
      text: '提醒张三，@李四 电话 13000000000 https://example.com/a?rkey=TEXT_SECRET'
    }],
    media: [{ url: 'https://example.com/a?rkey=SECRET_RKEY&sign=SECRET_SIGN' }]
  }, '', names);
  const text = JSON.stringify(out);
  assert.doesNotMatch(text, /1000000001|1000000002/, 'createdBy/uploader 数字身份必须哈希');
  assert.doesNotMatch(text, /张三|李四/, '已知成员名与 @昵称必须掩码');
  assert.doesNotMatch(text, /SECRET_RKEY|SECRET_SIGN|TEXT_SECRET/, 'rkey/sign 必须清掉');
  assert.match(out.reminders[0].createdBy, /^anon_/, '身份字段应换成稳定假 ID');
  assert.equal(out.reminders[0].operatorName, '[已脱敏]');
  assert.match(out.media[0].url, /rkey=\*\*\*/, 'rkey 应替换为 ***');
});

test('bundle export：memory 里已知成员名不会随消息正文导出', async () => {
  const dataDir = TMP;
  fs.mkdirSync(path.join(dataDir, 'messages'), { recursive: true });
  fs.mkdirSync(path.join(dataDir, 'memory', 'group_1000000001'), { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'messages', 'group_1000000001.json'), JSON.stringify({
    chatKey: 'group:1000000001',
    nextLocalId: 1,
    messages: [{ mid: 1234567890, senderId: '123456789', senderName: '张三', text: '张三在吗', media: [] }]
  }));
  fs.writeFileSync(path.join(dataDir, 'memory', 'group_1000000001', '123456789.json'), JSON.stringify({
    userId: '123456789', name: '张三', impressions: [{ content: '张三喜欢猫', createdAt: 1 }]
  }));

  const { exportBundle } = await import('../src/bundle.js');
  const { parseZip } = await import('../src/zip-install.js');
  const r = exportBundle({ data: ['messages', 'memory'], note: 'regression' });
  assert.equal(r.ok, true, r.error);
  const all = parseZip(fs.readFileSync(r.file)).map((e) => e.data.toString('utf8')).join('\n');
  assert.doesNotMatch(all, /张三/, '正文/印象里的已知成员名必须脱敏');
  assert.doesNotMatch(all, /1000000001|123456789/, 'QQ/群号不能出现在导出包');
});

test('video-reader：OneBot 返回缓存外路径时不读取', async () => {
  const outside = path.join(TMP, 'outside.mp4');
  fs.writeFileSync(outside, Buffer.alloc(32, 1));
  const { VideoReader } = await import('../src/video-reader.js');
  const reader = new VideoReader({ call: async () => ({ file: outside }) });
  const out = await reader.probe({ file: 'attacker-controlled' });
  assert.match(out.note, /无法获取视频文件/);
  assert.equal(out.sizeBytes, undefined, '不应 stat 缓存外文件');
});

test('protocol-onboard：日志密码成功时纠正配置里的旧错密码', async () => {
  const { createProtocolOnboard } = await import('../src/protocol-onboard.js');
  const saved = { webui: { password: 'wrong-stale' } };
  const calls = [];
  const proc = { pid: 1, uin: '10001', nickname: '小号', injected: true, loggedIn: true, status: 'ok', error: '' };
  const onboard = createProtocolOnboard({
    getConfig: () => ({ protocol: { launcher: { dir: 'D:/sl' }, ...saved } }),
    updateConfig: (patch) => { Object.assign(saved, patch.protocol || {}); return saved; },
    launcher: { status: () => ({ running: true, dir: 'D:/sl' }), logs: () => [{ text: 'initial credentials: user=admin password=from-log-123456' }] },
    client: {
      login: async (pw) => {
        calls.push(pw);
        return pw === 'from-log-123456'
          ? { ok: true, kind: 'ok', token: 'tk', mustChangePassword: false }
          : { ok: false, kind: 'rejected', message: '密码错误' };
      },
      processes: async () => ({ ok: true, list: [proc] }),
      load: async () => ({ ok: true, process: proc }),
      unload: async () => ({ ok: true })
    },
    isPortOpen: async () => true
  });
  const r = await onboard.connect({});
  assert.equal(r.ok, true);
  assert.deepEqual(calls.slice(0, 2), ['wrong-stale', 'from-log-123456']);
  assert.equal(saved.webui.password, 'from-log-123456', '日志验证成功的密码应纠正旧配置');
});

test('protocol-onboard：显式新密码时绕过 10 分钟 token 缓存', async () => {
  const { createProtocolOnboard, STAGE } = await import('../src/protocol-onboard.js');
  const calls = [];
  let injected = false;
  const saved = { webui: { password: 'old-password' } };
  const proc = { pid: 1, uin: '10001', nickname: '小号', injected: false, loggedIn: true, status: 'ok', error: '' };
  const onboard = createProtocolOnboard({
    getConfig: () => ({ protocol: { launcher: { dir: 'D:/sl' }, ...saved } }),
    updateConfig: (patch) => { Object.assign(saved, patch.protocol || {}); return saved; },
    launcher: { status: () => ({ running: true, dir: 'D:/sl' }), logs: () => [] },
    client: {
      login: async (pw) => {
        calls.push(pw);
        return { ok: true, kind: 'ok', token: `tk-${pw}`, mustChangePassword: false };
      },
      processes: async () => ({ ok: true, list: [{ ...proc, injected }] }),
      load: async () => { injected = true; return { ok: true, process: { ...proc, injected: true } }; },
      unload: async () => ({ ok: true })
    },
    isPortOpen: async () => true
  });
  const first = await onboard.connect({ password: 'old-password' });
  assert.equal(first.ok, true);
  assert.equal(first.stage, STAGE.READY);
  const second = await onboard.connect({ password: 'new-password' });
  assert.equal(second.ok, true);
  assert.ok(calls.includes('new-password'), `新密码必须真正尝试，实际：${calls.join(',')}`);
  assert.equal(saved.webui.password, 'new-password', '验证成功的新密码必须落盘');
});

test('logger：URL userinfo 与短 password 不再原样落日志', async () => {
  const { redact } = await import('../src/logger.js');
  const proxy = redact('LLM 请求将走代理 http://alice:longpassword123@proxy:8080');
  assert.doesNotMatch(proxy, /longpassword123/);
  assert.match(proxy, /proxy:8080/);
  assert.equal(redact('password=abc1234'), 'password=***');
});

test('holidays：超大 days 被限制，不会长时间循环', async () => {
  const { upcomingHoliday } = await import('../src/holidays.js');
  const start = Date.now();
  upcomingHoliday(1_000_000_000);
  assert.ok(Date.now() - start < 1000, 'upcomingHoliday 应被 366 天上限截断');
  upcomingHoliday(-1);
  upcomingHoliday(Number.NaN);
});

test('image-compress：20 字节截断 PNG 返回 null，不抛 RangeError', async () => {
  const { imageDimensionsFromHeader } = await import('../src/image-compress.js');
  const b = Buffer.alloc(20);
  b[0] = 0x89; b[1] = 0x50; b[2] = 0x4e; b[3] = 0x47;
  b.write('IHDR', 12, 'ascii');
  assert.equal(imageDimensionsFromHeader(b), null);
});

test('reply-confirm：sk-proj-/sk-ant- 新格式密钥也会命中泄露闸', async () => {
  const { looksLikeLeak } = await import('../src/reply-confirm.js');
  assert.equal(looksLikeLeak('sk-proj-abcdefghijklmnopqrstuvwxyz0123456789'), true);
  assert.equal(looksLikeLeak('sk-ant-api03-abcdefghijklmnopqrstuvwxyz'), true);
});

test('reminders：数组里的 null 条目不再让调度读取崩溃', async () => {
  const { ReminderStore } = await import('../src/reminders.js');
  fs.writeFileSync(path.join(TMP, 'reminders.json'), JSON.stringify({
    reminders: [null, { id: 'r_ok', chatKey: 'group:1', text: 'ok', dueAt: Date.now() + 60000, fired: false }]
  }));
  const store = new ReminderStore();
  assert.equal(store.pending().length, 1);
  assert.equal(store.due(Date.now()).length, 0);
});
