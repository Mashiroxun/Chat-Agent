// 2026-11-29：图片索引除了坏 JSON / NUL，还可能是"合法但不是对象"（[] / null / 数字 / 字符串）。
// 旧写法 `|| {}` 只兜住 null —— 数组会被当成索引继续用：JSON.stringify 丢掉挂在数组上的
// 键，保存"成功"但什么都没留下；字符串/数字上赋值在严格模式下直接抛。
// 这类文件同样不可用，必须按坏索引隔离重建。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'qqagent-imgidx-'));
process.env.QQ_AGENT_DATA_DIR = TMP;
const { lookupCachedImage, __resetForTest } = await import('../src/image-cache.js');

test('索引文件不是对象（[] / null / 数字 / 字符串）→ 隔离重建，不抛错', () => {
  const dir = path.join(TMP, 'image-cache');
  const idx = path.join(dir, 'index.json');
  const cases = ['[]', 'null', '123', '"x"', 'true'];
  for (const raw of cases) {
    __resetForTest();
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(idx, raw);
    assert.equal(lookupCachedImage('private:1', 'm1', 0), null, `${raw} 不应命中任何缓存`);
    assert.equal(fs.existsSync(idx), false, `${raw} 应被改名隔离`);
    const backups = fs.readdirSync(dir).filter((n) => n.startsWith('index.json.corrupt-'));
    assert.equal(backups.length, 1, `${raw} 应留下一份隔离备份`);
  }
  // 合法对象不能被误伤
  __resetForTest();
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(idx, '{}');
  assert.equal(lookupCachedImage('private:1', 'm1', 0), null);
  assert.ok(fs.existsSync(idx), '合法的 {} 不应被隔离');
});
