// 2026-11-25 终审补测：本轮修复中原缺少测试覆盖的 4 处。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const APP = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');

test('we-control：恶意工坊预览路径不能穿越目录（P1 安全）', async () => {
  const { safeJoinInside } = await import('../src/wallpaper/lib/paths.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wp-preview-'));
  fs.writeFileSync(path.join(dir, 'ok.jpg'), 'x');
  assert.ok(safeJoinInside(dir, 'ok.jpg'), '正常相对路径应放行');
  assert.equal(safeJoinInside(dir, '../../../secret.jpg'), '', '穿越路径必须拒绝');
  // resolvePreview 本身也走同一道闸（静态确认它不再直接使用 path.join 拼 declared）
  const src = fs.readFileSync(path.join(APP, 'src/wallpaper/we-control.js'), 'utf8');
  const seg = src.slice(src.indexOf('function resolvePreview'), src.indexOf('function readEntry'));
  assert.match(seg, /safeJoinInside\(dir, n\)/, 'resolvePreview 必须用 safeJoinInside');
  assert.doesNotMatch(seg, /path\.join\(dir, n\)/, '不得再用裸 path.join');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('media-links：中文分号切分、括号 URL 不截断、中文注释不拼入', async () => {
  const { extractCandidateUrls } = await import('../src/media-links.js');
  assert.deepEqual(extractCandidateUrls('看 https://b23.tv/aaa；https://b23.tv/bbb'),
    ['https://b23.tv/aaa', 'https://b23.tv/bbb']);
  assert.deepEqual(extractCandidateUrls('https://example.com/Foo_(bar)'),
    ['https://example.com/Foo_(bar)']);
  assert.deepEqual(extractCandidateUrls('https://b23.tv/ccc 好看'), ['https://b23.tv/ccc']);
  // 2026-11-25 复审：尾随 ')' 必须裁掉，否则与裸短链正则无法去重、同一视频转发两次
  assert.deepEqual(extractCandidateUrls('看这个 https://b23.tv/abc) 不错'), ['https://b23.tv/abc']);
  assert.deepEqual(extractCandidateUrls('https://example.com/x).'), ['https://example.com/x']);
  // 2026-11-25 终审：先剥标点再配平会漏掉 `.)` 暴露的新尾点，必须循环到稳定
  assert.deepEqual(extractCandidateUrls('看图 https://b23.tv/abc.) 好看'), ['https://b23.tv/abc']);
  // 2026-11-25 终审：未闭合左括号同样导致去重失效
  assert.deepEqual(extractCandidateUrls('看图 https://b23.tv/abc( 好看'), ['https://b23.tv/abc']);
  assert.deepEqual(extractCandidateUrls('https://example.com/Foo_(bar)'), ['https://example.com/Foo_(bar)']);
});

test('model-vision-docs：混合大小写键改为小写后可查到', async () => {
  const { PROVIDER_DOCS, getVisionVerdict } = await import('../src/model-vision-docs.js');
  const key = 'a6api|||deepseek-v4-flash-0731';
  assert.ok(Object.keys(PROVIDER_DOCS).includes(key), '键必须小写才可达');
  if (typeof getVisionVerdict === 'function') {
    const v = getVisionVerdict({ providerId: 'a6api', model: 'DeepSeek-V4-Flash-0731' });
    assert.equal(v.verdict, 'no-vision');
  }
});

test('pending：负号 QQ 号写入后两种 personIds 写法都能匹配', async () => {
  const { Pending } = await import('../plugins/mem-layered/lib/pending.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pending-uid-'));
  const p = new Pending(path.join(dir, 'memory-v3'), () => ({ pendingTodoEnabled: true }));
  await p.add({ chatKey: 'private:-123456', text: '问进度', userId: '-123456' });
  for (const ids of [['-123456'], ['123456']]) {
    const list = p.list({ chatKey: 'private:-123456', personIds: ids });
    assert.ok(list.length > 0, `personIds=${ids} 应匹配到待办`);
  }
  fs.rmSync(dir, { recursive: true, force: true });
});
