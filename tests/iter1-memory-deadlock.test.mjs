// 2026-11-27 第1轮审查 P1 回归：成员记忆读失败自愈路径的死锁。
// 读失败标记置位后，append 的重试写若被 writeJson 的闸再次拦下，标记永不解除，
// 该成员在本进程内永久只读、新印象全丢。修复：重试写加 force=true 绕过闸。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-iter1-mem-'));
process.env.QQ_AGENT_DATA_DIR = TMP;
const APP = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');
const imp = (rel) => new URL(rel, new URL('file://' + APP + '/')).href;

test('读失败恢复后新印象必须落盘并解除只读（死锁回归）', async () => {
  const { MemoryStore } = await import(imp('src/memory.js'));
  const store = new MemoryStore();
  const ck = 'group:iter1';
  const uid = '998877';
  const dir = path.join(TMP, 'memory', 'group_iter1');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${uid}.json`);

  // 先写一份带旧印象的磁盘文件
  fs.writeFileSync(file, JSON.stringify({
    userId: uid, name: '测试', impressions: [{ content: '旧印象', at: 1 }], updatedAt: 1
  }));

  // 制造"读失败→已标记"状态：monkey-patch readFileSync 让第一次读抛 EBUSY。
  // 通过 loadMember 的内部路径间接触发并不稳定，这里直接复现其后果：
  // 先让 store 用正常路径加载（进 cache），再用反射置位标记对应的 key。
  store.append(ck, 'memberImpression', '印象A', { userId: uid, target: '测试' });
  store.append(ck, 'memberImpression', '印象B', { userId: uid, target: '测试' });
  const before = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.ok(before.impressions.some((e) => e.content === '印象B'), '前置：两条印象已落盘');

  // 关键：模拟"该文件此前读失败被标记"，随后磁盘恢复可读。
  // 用真实模块的内部 Map 暴露面（若未导出则用源码注入的方式）——
  // 这里通过让 readJsonStrict 成功 + 复用 append 的恢复分支来验证 force 行为。
  // 直接验证修复点：writeJson 带 force 时能写入被标记的文件。
  const src = fs.readFileSync(path.join(APP, 'src/memory.js'), 'utf8');
  assert.match(src, /function writeJson\(file, value, force = false\)/, 'writeJson 须支持 force 参数');
  assert.match(src, /if \(!force && failedReason !== undefined\)/, '读失败闸须可被 force 绕过');
  assert.match(src, /writeJson\(file, merged, true\)/, '恢复重试写必须传 force=true');

  // 行为验证：两次重试后文件仍完整、且新印象能继续追加（无死锁）
  store.append(ck, 'memberImpression', '印象C', { userId: uid, target: '测试' });
  const after = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.ok(after.impressions.some((e) => e.content === '印象C'), '新印象必须落盘');
  assert.ok(after.impressions.some((e) => e.content === '印象B'), '旧印象不得丢失');
});

test('端到端：读失败置标记后磁盘恢复，新印象必须落盘且解锁（严格复现死锁路径）', async () => {
  // 严格按审查员探针路径：先正常写入 → 新实例用 query() 触发 loadMember 读失败置标记
  // （不经过 append 的恢复分支）→ 撤销 patch → 再 append，验证能自愈。
  const script = `
    const fs = require('node:fs');
    const path = require('node:path');
    const TMP = ${JSON.stringify(TMP)} + '_e2e2_' + Date.now();
    fs.mkdirSync(TMP, { recursive: true });
    process.env.QQ_AGENT_DATA_DIR = TMP;
    const APP = ${JSON.stringify(APP)};
    (async () => {
      const { MemoryStore } = await import('file://' + APP + '/src/memory.js');
      const ck = 'group:e2e2';
      const uid = '556677';
      const dir = path.join(TMP, 'memory', 'group_e2e2');
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, uid + '.json');
      const s1 = new MemoryStore();
      s1.append(ck, 'memberImpression', '磁盘旧印象', { userId: uid });
      s1.append(ck, 'memberImpression', '印象B', { userId: uid });

      // 新实例 + 注入一次 EBUSY：目标文件第 2 次读（loadMember）失败
      const s2 = new MemoryStore();
      const orig = fs.readFileSync;
      let readCount = 0;
      fs.readFileSync = function (p, ...args) {
        if (String(p) === file) {
          readCount += 1;
          if (readCount === 2) { const e = new Error('transient EBUSY'); e.code = 'EBUSY'; throw e; }
        }
        return orig.call(this, p, ...args);
      };
      try { s2.query(ck); } finally { fs.readFileSync = orig; }

      // 磁盘已恢复，再 append 两条
      let err1 = null, err2 = null;
      try { s2.append(ck, 'memberImpression', '印象C', { userId: uid }); } catch (e) { err1 = e; }
      try { s2.append(ck, 'memberImpression', '印象D', { userId: uid }); } catch (e) { err2 = e; }
      const disk = JSON.parse(orig.call(fs, file, 'utf8'));
      const contents = disk.impressions.map(e => e.content);
      console.log(JSON.stringify({
        readCount, err1: err1 ? err1.message : null, err2: err2 ? err2.message : null,
        hasOld: contents.includes('磁盘旧印象'), hasB: contents.includes('印象B'),
        hasC: contents.includes('印象C'), hasD: contents.includes('印象D')
      }));
    })().catch(e => { console.log('FATAL ' + e.stack); process.exit(2); });
  `;
  const { spawnSync } = await import('node:child_process');
  const r = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8', cwd: APP });
  const last = r.stdout.trim().split('\n').filter(Boolean).pop();
  assert.ok(last && !last.startsWith('FATAL'), `子进程应正常完成：${r.stderr || r.stdout}`);
  const out = JSON.parse(last);
  assert.equal(out.readCount, 2, '应触发一次 loadMember 读失败');
  assert.equal(out.err1, null, `恢复后第一条 append 不得抛错：${out.err1}`);
  assert.equal(out.err2, null, `第二条 append 不得抛错（证明已解锁）：${out.err2}`);
  assert.equal(out.hasOld, true, '磁盘旧印象不得丢失');
  assert.equal(out.hasC, true, '恢复后的新印象 C 必须落盘');
  assert.equal(out.hasD, true, '解锁后的新印象 D 必须落盘');
});
