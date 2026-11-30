// 2026-11-29：发版链路复核。
// 版本号 / 更新文案 / 随包说明三者是最容易"代码都对、发出去才炸"的地方：
//   · version.json 是更新弹窗和 Release notes 的唯一来源，漏写 = 用户看不到本版改了什么；
//   · 使用说明.txt 不在 git 仓库里，靠手改，0.4.9.5 就漏过版本号；
//   · release-preflight 是最后一道自动红灯，缺了检查就只能靠人记。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ROOT = path.resolve(APP, '..', '..');

const pkg = JSON.parse(fs.readFileSync(path.join(APP, 'package.json'), 'utf8'));
const ver = JSON.parse(fs.readFileSync(path.join(APP, 'version.json'), 'utf8'));

test('package.json 与 version.json 版本一致，且 notes 覆盖本版用户可感知变化', () => {
  assert.equal(ver.version, pkg.version, '两处版本必须同时改');
  const notes = String(ver.notes || '');
  assert.ok(notes.length >= 200, 'notes 太短，更新弹窗等于没写');
  for (const marker of ['存档', '图片缓存', '记忆', '插件', '搜索', '发布中']) {
    assert.ok(notes.includes(marker), `notes 缺少本版关键变化：${marker}`);
  }
  // notes 是纯文本，直接进更新弹窗 —— 不能夹 HTML 标签
  assert.equal(/<[a-z][^>]*>/i.test(notes), false, 'notes 不应包含 HTML 标签');
});

test('随包《使用说明.txt》的版本号与当前版本一致（安装根存在时）', (t) => {
  const guide = path.join(ROOT, '使用说明.txt');
  if (!fs.existsSync(guide)) {
    t.skip('安装根没有 使用说明.txt（CI / 纯源码检出）');
    return;
  }
  const text = fs.readFileSync(guide, 'utf8');
  assert.ok(text.includes(pkg.version), `使用说明里必须出现 ${pkg.version}`);
  assert.equal(/\d+\.\d+\.\d+\.\d+/.test(text.replaceAll(pkg.version, '')), false,
    '使用说明里不应残留其它四段式版本号');
});

test('release-preflight 会把随包说明的版本号漂移报出来', () => {
  const pre = fs.readFileSync(path.join(APP, 'scripts/release-preflight.mjs'), 'utf8');
  assert.ok(pre.includes("'使用说明.txt'"), 'preflight 必须检查安装根的 使用说明.txt');
  assert.match(pre, /没有出现当前版本号/);
});

test('更新失败不能只写日志：主进程要在窗口起来后弹一次说明', () => {
  const main = fs.readFileSync(path.join(APP, 'electron', 'main.js'), 'utf8');
  assert.match(main, /janitor && janitor\.result/, '必须读 janitor 回传的结果');
  assert.match(main, /rolledBackPartial/, '部分回滚要单独用 error 级提示');
  assert.match(main, /\.update-old/, '部分回滚要提示保留备份');
  assert.match(main, /showDialog\(\{[\s\S]{0,400}parent: mainWindow/, '提示要挂主窗口，避免无父框占任务栏');
  assert.match(main, /notifyUpdateFailed/, '窗口还没建好时要等待而不是直接弹无父框');
});

