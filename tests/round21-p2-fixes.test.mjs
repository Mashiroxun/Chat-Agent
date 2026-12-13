// 2026-11-22 第三批 P2 回归：市场假成功、导入报告丢失、用量轮询代次、
// 金句附图错位、配置写盘失败仍报“已保存”。
//
// UI 代码没有 DOM 测试环境，这里用源码契约锁定关键分支（与 package-zip.test.mjs
// 等既有测试同一做法）：删掉对应守卫会立刻失败。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(APP, rel), 'utf8');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-round21-'));
process.env.QQ_AGENT_DATA_DIR = TMP;

after(() => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ } });

test('市场安装：HTTP 200 + ok:false 不再显示“已安装”', () => {
  const single = read('ui/app/16-market.js');
  assert.match(single, /if \(r && r\.ok === false\)/);
  assert.match(single, /r\.rejected \? `被安全闸拒绝/);
  const batch = read('ui/app/09-community.js');
  assert.match(batch, /if \(res && res\.ok === false\)/);
  assert.match(batch, /notes\.push\(`\$\{r\.entry\?\.name \|\| r\.code\} 安装失败/);
});

test('api() 把非 2xx 的完整报告挂到 error.data 上', () => {
  const src = read('ui/app/00-core.js');
  assert.match(src, /const err = new Error\(data\.error \|\| httpStatusText\(res\.status\)\)/);
  assert.match(src, /err\.data = data/);
});

test('整包导入：失败也保留报告，并按 ok 显示“部分失败”', () => {
  const src = read('ui/app/13-doctor.js');
  assert.match(src, /b\.dataResult = null;/, '发起前要清掉上一次成功态');
  assert.match(src, /const report = e\?\.data/);
  assert.match(src, /数据导入部分失败/);
  assert.match(src, /msgFailed/);
});

test('用量页轮询：强刷开始后丢弃在途旧结果', () => {
  const src = read('ui/app/04-archive-usage.js');
  assert.match(src, /const token = usageLoadToken;\s*\n\s*try \{/);
  assert.match(src, /if \(usageLoadToken !== token\) return;/);
});

test('金句附图：按媒体下标回填，失败图不会让后面的图前移', () => {
  const src = read('ui/app/10-feedback.js');
  assert.match(src, /const mediaSlot = \[\]/);
  assert.match(src, /dataUrls\.get\(m\)\[mediaSlot\[i\]\] = res\.dataUrl/);
  assert.doesNotMatch(src, /dus\[di\+\+\]/);
});

test('自动保存：saved:false 不再闪“✓ 已保存”', () => {
  const src = read('ui/app/07-settings-events.js');
  assert.match(src, /if \(data && data\.saved === false\)/);
  assert.match(src, /改动未写入磁盘，正在重试/);
  assert.match(src, /scheduleSave\(saveRetryDelay\)/, '失败后按退避重试');
  assert.match(src, /saveRetryDelay = Math\.min\(60000, saveRetryDelay \* 2\)/, '退避要封顶');
});

test('配置路由：atomicWriteText 失败也回 saved:false', () => {
  const src = read('src/routes/skills.js');
  assert.match(src, /getLastConfigPersist/);
  assert.match(src, /const saveFailed = !blocked && persist && persist\.ok === false/);
  assert.match(src, /saved: !blocked && !saveFailed/);
});

test('getLastConfigPersist：成功写入后为 ok:true', async () => {
  const { setRuntimeConfig, updateConfig, getLastConfigPersist, DEFAULT_CONFIG } = await import('../src/config.js');
  setRuntimeConfig(structuredClone(DEFAULT_CONFIG));
  updateConfig({ store: { maxMessagesPerChat: 43 } });
  const p = getLastConfigPersist();
  assert.equal(p.ok, true, `落盘应成功：${JSON.stringify(p)}`);
});
