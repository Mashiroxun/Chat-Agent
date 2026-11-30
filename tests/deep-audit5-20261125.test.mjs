// 2026-11-25 第五轮深度挖掘（消息发送/会话/记忆/编排/壁纸媒体/市场）回归网。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(APP, rel), 'utf8');
const slice = (src, from, to) => {
  const a = src.indexOf(from);
  assert.ok(a >= 0, `找不到起点：${from}`);
  const b = src.indexOf(to, a);
  assert.ok(b > a, `找不到终点：${to}`);
  return src.slice(a, b);
};

test('P1 壁纸 id 正则含空格等合法文件名字符（本地项目壁纸可预览）', () => {
  const src = read('src/wallpaper/core.js');
  const line = src.split('\n').find((l) => l.includes('const ID_RE ='));
  assert.ok(line, '存在 ID_RE');
  const re = eval(line.trim().replace(/^const ID_RE = /, '').replace(/;$/, ''));
  assert.ok(re.test('mMy Scene 2'), '含空格的本地项目 id 必须合法');
  assert.ok(re.test('m初音 未来'), '含中文+空格的 id 必须合法');
  assert.ok(!re.test('m../evil'), '路径分隔符仍必须拒绝');
});

test('P2 成员记忆写失败后能自愈（重读磁盘合并，不丢旧印象）', () => {
  const src = read('src/memory.js');
  const block = slice(src, 'const file = memberFile(chatKey, userId, name);', 'map.set(key, member);');
  assert.ok(block.includes('const retry = readJsonStrict(file)'), '写失败必须重读磁盘');
  assert.ok(block.includes('disk.impressions'), '必须保留磁盘上的旧印象');
  assert.ok(block.includes('READ_FAILED_FILES.delete'), '恢复后必须解除只读');
  assert.ok(block.includes('map.set(key, merged)'), '缓存必须更新为合并后的对象');
});

test('P2 UNC 路径转 file URI 保留主机名（base64 回退可用）', () => {
  const src = read('src/sender.js');
  const fn = slice(src, 'function fileUriToPath', 'export class SendQueue');
  assert.ok(fn.includes('u.host'), '必须读取 host');
  assert.ok(fn.includes('\\\\\\\\${u.host}'), '必须拼回 UNC 主机名');
  // 纯逻辑实测
  const u = new URL('file://server/share/a.png');
  assert.equal(u.host, 'server');
  assert.equal(u.pathname, '/share/a.png');
});

test('P2 媒体超时先占去重窗口且不得在同一次调用里重发', () => {
  const src = read('src/sender.js');
  // sendImage catch：超时是“结果不确定”，标记去重后直接抛，不能再走 base64 回退。
  const imgAt = src.indexOf('isAmbiguousSendError(error)', src.indexOf('sendImage(chatKey'));
  assert.ok(imgAt > 0, '必须能定位 sendImage 的超时分支');
  const img = src.slice(imgAt, src.indexOf('本地路径被协议端拒绝', imgAt));
  assert.ok(img.includes('#markSent(chatKey, `__img__${dedupeKey}`)'), '图片超时必须占位');
  assert.ok(img.includes('throw error;'), '结果不确定时必须直接抛，不能继续重发');
  // sendMedia 同样处理
  const mediaAt = src.indexOf('isAmbiguousSendError(error)', src.indexOf('sendMedia(chatKey'));
  assert.ok(mediaAt > 0, '必须能定位 sendMedia 的超时分支');
  const media = src.slice(mediaAt, src.indexOf('本地文件段被协议端拒绝', mediaAt));
  assert.ok(media.includes('#markSent(chatKey, `__media__${dedupeKey}`)'), '媒体超时必须占位');
  assert.ok(media.includes('throw error;'), '媒体超时也不能继续 base64 重发');
});

test('P2 sensenova minimal 折叠为 low（平台只接受合法档位）', () => {
  const src = read('plugins/thinking-adapters/dialects.js');
  const block = slice(src, "case 'sensenova':", "case 'anthropic':");
  assert.ok(block.includes("eff === 'minimal'"), '必须识别 minimal');
  assert.ok(block.includes("? 'low'"), 'minimal 必须映射为 low');
});

test('P2 bundle 临时 manual-*.zip 纳入清理范围（不再磁盘泄漏）', () => {
  const src = read('src/bundle.js');
  const fn = slice(src, 'function pruneImportRoot', '/**\n * 检查一个包');
  assert.ok(fn.includes('manual-'), '必须匹配 manual-*.zip');
  assert.ok(fn.includes('e.isDirectory() ||'), '不能只处理目录');
});

test('P2 贴纸面板标签分隔符含顿号/分号（与收藏路径同口径）', () => {
  const src = read('plugins/sticker/panel/viewer.js');
  const line = src.split('\n').find((l) => l.includes('.split(/[,，'));
  assert.ok(line && line.includes('、') && line.includes(';'), '面板必须认顿号和分号');
  const split = (s) => s.split(/[,，、;；\s]+/).filter(Boolean);
  assert.deepEqual(split('无语、翻白眼'), ['无语', '翻白眼']);
});

test('P2 market 登出返回删除后的账号列表', () => {
  const src = read('src/market.js');
  const fn = slice(src, 'export async function removeAccount', '/**\n * 官网市场 API');
  assert.ok(fn.includes('const remaining ='), '过滤后的列表要存变量');
  assert.ok(fn.includes('return remaining'), '必须返回删除后的列表');
  assert.ok(!/\n\s*return list;/.test(fn), '不能再返回旧列表');
});

test('P3 data URL 带 charset 参数仍能解析出图片', () => {
  const src = read('src/api-protocols.js');
  const line = src.split('\n').find((l) => l.includes("^data:([^;,]+)"));
  assert.ok(line && line.includes('(?:;[^;,]+)*'), '正则必须允许额外参数');
  const re = eval(line.trim().replace(/const m = /, '').replace(/\.exec\(String\(url \|\| ''\)\);?$/, ''));
  const m = re.exec('data:image/png;charset=utf-8;base64,AA');
  assert.ok(m && m[1] === 'image/png' && m[2] === 'AA', '带 charset 的 data URL 必须解析成功');
});

test('P3 抖音 id 正则加锚点（非法 id 不通过校验）', () => {
  const src = read('plugins/media-download/douyin.js');
  const line = src.split('\n').find((l) => l.includes('const ID_RE ='));
  assert.ok(line.includes('^\\d{10,25}$'), '必须锚定');
  const re = /^\d{10,25}$/;
  assert.equal(re.test('1234567890123'), true);
  assert.equal(re.test('abc1234567890def'), false);
});

test('P3 sticker 下载把 timeoutMs 传给 safeFetchBinary', () => {
  const src = read('plugins/sticker/lib/manager.js');
  const fn = slice(src, 'async #downloadBytes', 'pruneOrphanImages');
  assert.ok(fn.includes('safeFetchBinary(String(url), 15 * 1024 * 1024, { timeoutMs })'), '必须透传 timeoutMs');
  assert.ok(!/^\s*void timeoutMs;/m.test(fn), '不能再有丢弃参数的代码行');
});
