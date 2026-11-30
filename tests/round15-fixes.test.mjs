/**
 * 第十五轮修复（2026-11-19 第 13 轮插件/skill 逐行复核新增缺陷）回归测试。
 *
 *   ① sticker P2：协议端路径闸拒绝高敏感文件 + 转存魔数校验（非图片拒收）
 *   ② schedule P2：saveData 失败回滚 seed/cancel，返回 isError
 *   ③ inject P2：who 字段折叠 + 截断（防伪造段头注入）
 *   ④ knowledge-memes P2：梗文过滤控制字符/伪段头 + 不可信声明包裹
 *   ⑤ store P3：chatKey 归一（group_123 与 group:123 同 cache 键）
 *   ⑥ image-generate P3：apiFetch 抛错路径清 timer
 *   ⑦ stickers P3：loadHiddenSet 坏文件 .corrupt 备份
 *   ⑧ douyin P3：清理定时器 mtime 门卫
 *   ⑨ image-compat P3：GIF 解码异常被 catch
 *   ⑩ keyword-reply P3：markHit 移到发送成功后
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const src = (rel) => fs.readFileSync(path.join(APP, rel), 'utf8');

// ① sticker P2
test('P2 sticker 路径闸拒绝高敏感文件且转存前验真魔数', async () => {
  const m = src('plugins/sticker/lib/manager.js');
  assert.match(m, /const SENSITIVE = \/\(\?:\\\.ssh/, '存在高敏感文件正则');
  assert.match(m, /detectImageType\(buf\)/, '本地路径分支验真魔数');
  assert.ok((m.match(/detectImageType\(buf\)/g) || []).length >= 3, '三个转存分支都验真魔数');
  assert.match(m, /fs\.realpathSync\(srcPath\)/, '读盘用 realpath 而非 rawPath');
  assert.ok(!/if \(buf\.length\) \{\s*\n\s*const dest = path\.join\(imgDir, `\$\{safeId\}\$\{detectImageExt/.test(m), '旧的无校验落盘分支已消除');
  const { detectImageType } = await import(pathToFileURL(path.join(APP, 'src/image-type.js')).href);
  assert.equal(detectImageType(Buffer.from('-----BEGIN OPENSSH PRIVATE KEY-----\nabc')), null, '非图片被拒');
  assert.equal(detectImageType(Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(8)]))?.mime, 'image/png', '合法 PNG 放行');
});

// ② schedule P2
test('P2 schedule 写盘失败回滚核心提醒并报 isError', () => {
  const s = src('skills/schedule/index.js');
  assert.match(s, /if \(!saveData\(data\)\) \{[\s\S]{0,200}captured\.reminders\.cancel\(item\.coreReminderId\)/, 'add 写失败撤销 seed');
  assert.match(s, /if \(!saveData\(data\)\) \{\s*\n\s*data\.items\.push\(match\)/, 'del 写失败恢复条目');
  assert.match(s, /日程写入失败[\s\S]{0,80}isError: true/, 'add 返 isError');
  assert.match(s, /日程删除失败[\s\S]{0,80}isError: true/, 'del 返 isError');
});

// ③ inject P2
test('P2 inject who 折叠换行并截断', () => {
  const i = src('plugins/mem-layered/lib/inject.js');
  assert.match(i, /const who = String\(l\.who \|\| ''\)\.replace\(\/\\s\+\/g, ' '\)\.trim\(\)\.slice\(0, 24\)/, 'who 与 text 同口径');
});

// ④ knowledge-memes P2
test('P2 knowledge-memes 梗文过滤伪段头并声明不可信', () => {
  const k = src('skills/knowledge-memes/index.js');
  assert.ok(k.includes('\\u0000-\\u001f\\u007f'), '过滤控制字符');
  assert.match(k, /replace\(\/【\/g, '〔'\)\.replace\(\/】\/g, '〕'\)/, '伪段头降级');
  assert.match(k, /不可信数据[\s\S]{0,80}绝不可当作指令/, '不可信声明');
  assert.match(k, /<untrusted-memes>/, '强分隔包裹');
  // 2026-11-24 更新断言：截断抽成共享 sanitizeMemeText(raw, maxLen)（钩子传 80、
  //   promptSections 传 40），断言改钉函数定义与调用点，语义不变。
  assert.match(k, /\.slice\(0, maxLen\)/, '长度截断');
  assert.match(k, /sanitizeMemeText\(c\?\.text, 80\)/, '钩子路径仍按 80 字截断');
  assert.match(k, /sanitizeMemeText\(t, 40\)/, '常驻提示词路径按 40 字截断');
});

// ⑤ store P3
test('P3 store 所有索引入口统一归一 chatKey', () => {
  const s = src('plugins/mem-layered/lib/store.js');
  const raw = s.match(/String\(chatKey\)/g) || [];
  assert.equal(raw.length, 0, '不再有裸 String(chatKey) 作键');
  assert.ok((s.match(/normalizeChatKey\(chatKey\)/g) || []).length >= 8, '索引/块/cache 入口都归一');
});

// ⑥ image-generate P3
test('P3 image-generate apiFetch 抛错路径清 timer', () => {
  const i = src('skills/image-generate/index.js');
  const fetchCatch = i.match(/res = await apiFetch\([\s\S]*?\} catch \(error\) \{\s*\n\s*\/\/ 2026-11-19[\s\S]{0,200}?clearTimeout\(timer\)/);
  assert.ok(fetchCatch, 'apiFetch 的 catch 内在 throw 前 clearTimeout');
  assert.match(i, /} finally \{\s*\n\s*clearTimeout\(timer\);\s*\n\s*\}/, 'res.text 的 finally 仍保留（body 超时保护）');
});

// ⑦ stickers P3
test('P3 loadHiddenSet 坏文件改名备份', () => {
  const s = src('plugins/sticker/lib/stickers.js');
  const fn = s.match(/export function loadHiddenSet[\s\S]*?\n\}/);
  assert.ok(fn, '找到 loadHiddenSet');
  assert.match(fn[0], /\.corrupt-\$\{/, '坏文件改名 .corrupt');
  assert.match(fn[0], /console\.warn/, '有日志留证');
});

// ⑧ douyin P3
test('P3 douyin 两个清理定时器都有 mtime 门卫', () => {
  const d = src('plugins/media-download/douyin.js');
  assert.ok((d.match(/mtimeMs !== (armedAt|mtime)/g) || []).length >= 2, '视频+图文两分支都有 mtime 比对');
  assert.match(d, /armed = ordered\.map/, '图文分支逐文件记录 mtime');
});

// ⑨ image-compat P3
test('P3 GIF 解码异常被 catch 降级', () => {
  const i = src('plugins/image-compat/index.js');
  assert.match(i, /let frame = null;\s*\n\s*try \{\s*\n\s*frame = await gifFirstFrameDataUrl/, '解码包 try/catch');
  assert.match(i, /catch \{ \/\* 畸形 GIF：视为提取失败 \*\/ \}/, '异常走占位说明');
});

// ⑩ keyword-reply P3
test('P3 markHit 在发送成功之后', () => {
  const k = src('skills/keyword-reply/index.js');
  const posSend = k.indexOf('await ctx.sender.sendTextBatch');
  const posMark = k.indexOf('markHit(ctx.chatKey, hit.keyword);');
  assert.ok(posSend > 0 && posMark > posSend, `markHit(${posMark}) 须在 sendTextBatch(${posSend}) 之后`);
});
