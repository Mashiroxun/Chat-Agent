// 第三轮深挖最终确认 4 条缺陷的回归（修复代理 B，2026-12-11）。
// D3B-1: checks.js 的 validateManifestFile 漏剥 BOM（行为测试）
// D3B-2: frames.js 超时 close 抢跑导致返回截断输出（run / runCapture）
// D3A-1: desktop-pet.js 多屏 display_id 尾号死分支 + 误导性报错
// D3A-4: self-update.js LOCK_FUTURE_TOLERANCE_MS 死常量（行为 + 源码测试）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(APP, rel), 'utf8');

// ── D3B-1 ────────────────────────────────────────────────────────────────
test('D3B-1: 带 BOM 的 manifest 能通过 validateManifestFile', async () => {
  const { validateManifestFile } = await import(pathToFileURL(path.join(APP, 'src/harness/fix/checks.js')).href);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fix3-bom-'));
  try {
    const body = JSON.stringify({ id: 'demo', name: 'Demo', version: '1.0.0' });
    const withBom = path.join(dir, 'skill-bom.json');
    const withoutBom = path.join(dir, 'skill-plain.json');
    // 用 Buffer 精确写 BOM，避免编辑器/编码把 \uFEFF 吞掉。
    fs.writeFileSync(withBom, Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), Buffer.from(body, 'utf8')]));
    fs.writeFileSync(withoutBom, body, 'utf8');
    assert.equal(validateManifestFile(withBom, 'demo'), '', '带 BOM 的清单不应被判"清单无法解析"');
    assert.equal(validateManifestFile(withoutBom, 'demo'), '', '不带 BOM 的清单仍通过（无回归）');
    // 真正的坏 JSON 仍要报错，确保剥 BOM 没有放宽解析。
    const bad = path.join(dir, 'bad.json');
    fs.writeFileSync(bad, '\uFEFF{ broken', 'utf8');
    assert.match(validateManifestFile(bad), /清单无法解析/, '坏 JSON 不能因剥 BOM 而放行');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── D3B-2 ────────────────────────────────────────────────────────────────
test('D3B-2: run()/runCapture() 超时后不返回截断的 stdout/stderr', () => {
  const s = read('plugins/video-frames/frames.js');
  // 两处各有独立 timedOut 标志（run + runCapture）。
  assert.equal((s.match(/let timedOut = false;/g) || []).length, 2, '两个调用器都要有 timedOut 标志');
  assert.equal((s.match(/timedOut = true;/g) || []).length, 2, '两处超时回调都要置位');
  assert.ok(s.includes('finish(timedOut ? null : (out || null))'), 'run() 超时后必须返回 null');
  assert.ok(s.includes('finish(timedOut ? null : { out, err })'), 'runCapture() 超时后必须返回 null');
  // 2s grace 兜底不能被移除（2026-11-24 P3 的修复要保留）。
  assert.equal((s.match(/setTimeout\(\(\) => \{ clearTimeout\(timer\); finish\(null\); \}, 2000\)/g) || []).length, 2,
    'kill 后的 2s close 兜底必须保留');
});

// ── D3A-1 ────────────────────────────────────────────────────────────────
test('D3A-1: 多屏选屏尾号匹配非死分支 + 报错区分权限与编号', () => {
  const s = read('electron/desktop-pet.js');
  // 死分支 normId(...)endsWith('display'+num) 已移除（normId 擦冒号后恒 false）。
  assert.ok(!s.includes('normId(item.display_id).endsWith'), '擦掉冒号后 endsWith(displayN) 恒 false，须移除');
  assert.ok(s.includes('displayNumOf(item.display_id) === num'), '改为对冒号前的 display(\\d+) 段比较');
  assert.ok(s.includes('/(?:^|[^a-z0-9])display(\\d+)/i'), '须从原始 display_id 提取序号');
  // 两级报错分开：source 为空 = 编号对应失败；缩略图空 = 权限提示。
  assert.ok(s.includes('显示器编号对应失败，请重新选择屏幕'), '无 source 时给出编号对应失败的明确文案');
  assert.ok(s.includes('if (source.thumbnail.isEmpty())'), '权限提示只在缩略图为空时出现');
  // 不引入按索引猜屏（多屏热插拔会截错屏）：只允许 sources[0] 的单屏安全兜底，
  // 不得出现变量索引 / 纯索引兜底。
  assert.ok(!/source = sources\[(?!0\])/.test(s), '不得按索引猜屏（sources[0] 单屏兜底除外）');
});

// ── D3A-4 ────────────────────────────────────────────────────────────────
test('D3A-4: LOCK_FUTURE_TOLERANCE_MS 在 isLockLiveFile 中真正被消费', () => {
  const s = read('src/self-update.js');
  const seg = s.slice(s.indexOf('function isLockLiveFile'), s.indexOf('export function isHelperLive'));
  assert.ok(seg.includes('at > now + LOCK_FUTURE_TOLERANCE_MS'), '超时容差常量须参与未来心跳判定');
  assert.ok(seg.includes('console.warn'), '超出容差须记录日志');
});

test('D3A-4: 容差内未来心跳仍判活，超出容差记日志且 fail-closed', async () => {
  const mod = await import(pathToFileURL(path.join(APP, 'src/self-update.js')).href);
  const {
    writeHelperLock, isHelperLive, LOCK_FUTURE_TOLERANCE_MS,
    __setHelperImageProbeForTest, __setHelperCreationProbeForTest
  } = mod;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fix3-lock-'));
  // 跳过镜像/创建时刻探测，让判定只由 pid + at 决定，跨机器稳定。
  const restoreImage = __setHelperImageProbeForTest(() => null);
  const restoreCreation = __setHelperCreationProbeForTest(() => 0);
  const origWarn = console.warn;
  const warnings = [];
  console.warn = (...a) => { warnings.push(a.join(' ')); };
  try {
    // 容差内未来：按存活，且不打"不可判定"日志。
    writeHelperLock(dir, process.pid, { at: Date.now() + Math.floor(LOCK_FUTURE_TOLERANCE_MS / 2), creationMs: 0 });
    assert.equal(isHelperLive(dir), true, '容差内未来心跳须按存活（防时钟回拨清掉活锁）');
    assert.equal(warnings.length, 0, '容差内不应打不可判定日志');

    // 超出容差：仍 fail-closed（保留锁），但必须记录不可判定日志。
    warnings.length = 0;
    writeHelperLock(dir, process.pid, { at: Date.now() + LOCK_FUTURE_TOLERANCE_MS + 60_000, creationMs: 0 });
    assert.equal(isHelperLive(dir), true, '超出容差仍 fail-closed，不能因离谱未来值清掉活锁');
    assert.ok(warnings.some((w) => w.includes('不可判定')), '超容差须记录不可判定日志');
  } finally {
    console.warn = origWarn;
    restoreImage();
    restoreCreation();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
