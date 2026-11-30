// 2026-11-26 积压未修项清理：对前几轮「发现但因改动面/触发存疑暂缓」的清单复核后，
// 确认 5 条仍真实并修复。本文件锁定这些修复，防止回归。
//
//   ① [P2] sessions discard/remove/写入路径裸拼 id → 路径穿越删/写 sessions 外文件
//   ② [P2] market 5xx 非 JSON 体在 JSON.parse 处先抛错、不带 status → 重试失效
//   ③ [P3] tools.js send_to/forward_recent 只查 allow 不查 deny（sender 有 deny）
//   ④ [P3] 热重载手动 unregister 绕过旧实例 dispose（desktop-pet 服务泄漏）
//   ⑤ [P3] zip 中央目录名无条件 UTF-8 解码 → GBK 中文名乱码
//
// ①②⑤ 有真实执行用例（①另有源码契约补漏）；③④ 用源码契约（涉及 Electron 生命周期/复杂工具上下文）。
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
// ① 会话路径消毒（真实执行）
// ─────────────────────────────────────────────────────────────────────────────

test('会话路径：所有会话文件读写都走 sessionFile 严格消毒（真实执行）', async () => {
  const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-bl-sess-'));
  process.env.QQ_AGENT_DATA_DIR = TMP;

  // 真实执行：sessions 目录里放一个 id 被外部改写成 ../outside 的会话，
  // 启动时僵尸回收若仍裸拼 entry.id，就会读到并改写 DATA_DIR/outside.json。
  const sessionsDir = path.join(TMP, 'sessions');
  fs.mkdirSync(sessionsDir);
  const outside = path.join(TMP, 'outside.json');
  const outsideBefore = {
    id: '../outside', status: 'running', chatKey: 'group:OUTSIDE', startedAt: 1, messages: []
  };
  fs.writeFileSync(outside, JSON.stringify(outsideBefore));
  fs.writeFileSync(path.join(sessionsDir, 'legit.json'), JSON.stringify({
    id: '../outside', status: 'running', chatKey: 'group:INSIDE', startedAt: 2, messages: []
  }));

  const { sessionFile, SessionRegistry } = await import(imp('src/sessions.js'));
  for (const bad of ['../outside', 'a/b', '..', '', 'x\\y']) {
    assert.throws(() => sessionFile(bad), /非法会话 id/, `必须拒绝 ${JSON.stringify(bad)}`);
  }
  assert.equal(path.basename(sessionFile('abc-123')), 'abc-123.json', '正常 id 仍要可用');

  new SessionRegistry(0);
  assert.deepEqual(JSON.parse(fs.readFileSync(outside, 'utf8')), outsideBefore,
    '僵尸回收不得按恶意 id 读写 sessions 目录之外的文件');

  // 源码契约：写回入口与僵尸回收读取都必须走 sessionFile，不能裸拼 fileName / entry.id。
  // 注意 sessionFile() 自身那一行 `path.join(SESSIONS_DIR, `${safe}.json`)` 是合法定义。
  const src = read('src/sessions.js');
  const fnAt = src.indexOf('function atomicWriteSessionFile');
  assert.ok(fnAt > 0, '必须存在 atomicWriteSessionFile');
  const writeFn = src.slice(fnAt, src.indexOf('\n}', fnAt));
  assert.match(writeFn, /sessionFile\(String\(fileName\)/, 'atomicWriteSessionFile 必须消毒 fileName');
  assert.doesNotMatch(writeFn, /path\.join\(SESSIONS_DIR, fileName\)/, '不得裸拼 fileName');

  const zombieAt = src.indexOf('\n  #reclaimZombies() {');
  assert.ok(zombieAt > 0, '必须存在 #reclaimZombies');
  const zombie = src.slice(zombieAt, src.indexOf('\n  #sortIndex() {', zombieAt));
  assert.match(zombie, /sessionFile\(entry\.id\)/, '#reclaimZombies 读取必须消毒 entry.id');
  assert.doesNotMatch(zombie, /path\.join\(SESSIONS_DIR, file\)/, '#reclaimZombies 不得裸拼 file');

  fs.rmSync(TMP, { recursive: true, force: true });
});

// ─────────────────────────────────────────────────────────────────────────────
// ② market 5xx 非 JSON 重试（真实执行）
// ─────────────────────────────────────────────────────────────────────────────

test('market：502 非 JSON 响应体带回 status 并触发重试（真实执行）', async () => {
  const { marketFetch } = await import(imp('src/market.js'));
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return {
      ok: false, status: 502,
      text: async () => '<html><body>Bad Gateway</body></html>',
      headers: { get: () => 'text/html' }
    };
  };
  try {
    let err = null;
    try { await marketFetch('/skills', { timeoutMs: 3000 }); } catch (e) { err = e; }
    assert.ok(err, '502 必须抛错');
    assert.equal(err.status, 502, '错误必须带 status，重试判据依赖它');
    assert.equal(calls, 2, `502 非 JSON 体必须重试一次，实际请求 ${calls} 次`);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// ③ 工具层 deny 口径
// ─────────────────────────────────────────────────────────────────────────────

test('工具层：send_to / forward_recent 统一走 isChatAllowed（含 deny）', () => {
  const src = read('src/tools.js');
  const count = (src.match(/isChatAllowed\(tKind, tId\)/g) || []).length;
  assert.ok(count >= 2, `两处跨会话发送都必须用权威判定，实际 ${count} 处`);
  // 不得再有手写 allowList + allowedAll 的旧口径（漏 deny）
  assert.equal(/const allowedAll = allowList\.length === 0/.test(src), false,
    '不得再手写 allow 判定绕过 deny');
});

// ─────────────────────────────────────────────────────────────────────────────
// ④ 热重载 dispose
// ─────────────────────────────────────────────────────────────────────────────

test('热重载：手动 unregister 旧实例前补调 dispose', () => {
  const src = read('src/plugin-loader.js');
  const at = src.indexOf('skillManager.registry.unregister(manifest.id)');
  assert.ok(at > 0, '必须存在手动 unregister 分支');
  const seg = src.slice(at - 700, at);
  assert.match(seg, /prevSkill\.dispose\(\)/, '旧实例的 dispose 必须被显式调用');
  assert.match(seg, /typeof prevSkill\.dispose === 'function'/, 'dispose 调用必须有类型保护');
});

// ─────────────────────────────────────────────────────────────────────────────
// ⑤ zip GBK 条目名（真实执行）
// ─────────────────────────────────────────────────────────────────────────────

test('zip：通用标志位未置位时按 GBK 解中文条目名（真实执行）', async () => {
  const { parseZip } = await import(imp('src/zip-install.js'));
  // 手搓一个最小 zip：本地文件头 + 中央目录 + EOCD。文件名是 GBK 编码的中文，
  // flags 不含 0x800；内容为空（stored），因此不会走到 inflate。
  // Node 的 Buffer 不支持 'gbk' 编码（只有 TextDecoder 支持），这里直接写 GBK 字节：
  // 技=BC BC，能=C4 DC，后接 ASCII ".js"。
  const nameBytes = Buffer.from([0xBC, 0xBC, 0xC4, 0xDC, 0x2E, 0x6A, 0x73]);

  // 本地文件头：parseZip 会按中央目录里的 localOff 读取它，缺了这个就是假夹具。
  const local = Buffer.alloc(30 + nameBytes.length);
  local.writeUInt32LE(0x04034b50, 0);         // 本地头签名
  local.writeUInt16LE(20, 4);                 // version needed
  local.writeUInt16LE(0, 6);                  // flags：未置 UTF-8 位
  local.writeUInt16LE(0, 8);                  // method = stored
  local.writeUInt16LE(nameBytes.length, 26);  // nameLen
  local.writeUInt16LE(0, 28);                 // extraLen
  nameBytes.copy(local, 30);

  const central = Buffer.alloc(46 + nameBytes.length);
  central.writeUInt32LE(0x02014b50, 0);       // 中央目录签名
  central.writeUInt16LE(20, 4);               // version made by
  central.writeUInt16LE(20, 6);               // version needed
  central.writeUInt16LE(0, 8);                // flags：未置 UTF-8 位
  central.writeUInt16LE(0, 10);               // method = stored
  central.writeUInt32LE(0, 20);               // compSize
  central.writeUInt32LE(0, 24);               // uncompSize
  central.writeUInt16LE(nameBytes.length, 28);
  central.writeUInt16LE(0, 30);               // extraLen
  central.writeUInt16LE(0, 32);               // commentLen
  central.writeUInt32LE(0, 42);               // localOff = 0
  nameBytes.copy(central, 46);

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);                   // 条目数
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(central.length, 12);     // central directory size
  eocd.writeUInt32LE(local.length, 16);       // central directory offset
  eocd.writeUInt16LE(0, 20);                  // commentLen

  const buf = Buffer.concat([local, central, eocd]);
  const entries = parseZip(buf, { maxFiles: 5, maxTotal: 1024 });
  assert.equal(entries.length, 1, '应解析出一条');
  assert.equal(entries[0].name, '技能.js', `GBK 名应正确解出，实际 ${JSON.stringify(entries[0].name)}`);
  assert.equal(entries[0].data.length, 0, 'stored 空条目应解出 0 字节');
});
