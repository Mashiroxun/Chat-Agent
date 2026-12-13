// 2026-12-04：非常规安装目录（便携版 / 非 C 盘）下，壁纸库、主题跟随、
// 聊天侧控制应该共用同一个 wallpaperEngineDir，不能只有壁纸库认得。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-we-path-'));
process.env.QQ_AGENT_DATA_DIR = tmp;
const weDir = path.join(tmp, 'Portable WE');
fs.mkdirSync(weDir, { recursive: true });
fs.writeFileSync(path.join(weDir, 'wallpaper64.exe'), 'MZ');

const { updateConfig } = await import('../src/config.js');
const { internals } = await import('../src/wallpaper/theme.js');
const { detectInstall } = await import('../src/wallpaper/we-control.js');

after(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ } });

test('主题跟随认设置里的 wallpaperEngineDir', () => {
  updateConfig({ wallpaperEngineDir: weDir });
  const r = internals.detectWe({ force: true });
  assert.equal(r.ok, true);
  assert.equal(path.basename(r.exe), 'wallpaper64.exe');
  assert.equal(path.resolve(r.installDir), path.resolve(weDir));
});

test('聊天侧 detectInstall：手填目录 / exe 都能解析', () => {
  const byDir = detectInstall({ executable: weDir, force: true });
  assert.equal(byDir.ok, true);
  assert.equal(path.basename(byDir.exe), 'wallpaper64.exe');
  const byExe = detectInstall({ executable: path.join(weDir, 'wallpaper64.exe'), force: true });
  assert.equal(byExe.ok, true);
});
