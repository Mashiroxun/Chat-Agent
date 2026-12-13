// 2026-12-04：系统 Node 探测会把 Windows 的「应用执行别名」node.exe（0 字节占位）
// 当成真的 Node —— 启动协议端时运行它只会弹出 Microsoft Store 的 Node.js 页面，
// 看着就是「无限弹 node 环境弹窗」。这里钉住候选路径的过滤口径。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isWindowsStoreAlias, pickSystemNodePath, probeLaunchDir } from '../src/protocol-launcher.js';

const exists = (p) => !/missing/i.test(p);
const isFile = (p) => !/dir[\\/]/i.test(p) && exists(p);

test('WindowsApps 里的 node.exe 是商店占位符，必须识别并跳过', () => {
  assert.equal(isWindowsStoreAlias('C:\\Users\\a\\AppData\\Local\\Microsoft\\WindowsApps\\node.exe'), true);
  assert.equal(isWindowsStoreAlias('C:/Users/a/AppData/Local/Microsoft/WindowsApps/node.exe'), true);
  assert.equal(isWindowsStoreAlias('C:\\Program Files\\nodejs\\node.exe'), false);
  assert.equal(isWindowsStoreAlias(''), false);
});

test('where 输出第一行是商店占位符时，继续找后面真实的 Node', () => {
  const out = [
    'C:\\Users\\a\\AppData\\Local\\Microsoft\\WindowsApps\\node.exe',
    'C:\\Program Files\\nodejs\\node.exe'
  ].join('\r\n');
  assert.equal(
    pickSystemNodePath(out, { exists, isFile }),
    'C:\\Program Files\\nodejs\\node.exe'
  );
});

test('不存在的路径 / 目录 / 空行都跳过；带引号的路径能正常取用', () => {
  const out = ['', 'C:\\missing\\node.exe', 'C:\\dir\\node.exe', '"D:\\Tools\\node\\node.exe"'].join('\n');
  assert.equal(pickSystemNodePath(out, { exists, isFile }), 'D:\\Tools\\node\\node.exe');
});

test('只有商店占位符时返回空 —— 让上层明确报「没找到 Node.js」而不是弹出商店', () => {
  const out = 'C:\\Users\\a\\AppData\\Local\\Microsoft\\WindowsApps\\node.exe';
  assert.equal(pickSystemNodePath(out, { exists, isFile }), '');
  assert.equal(pickSystemNodePath('', { exists, isFile }), '');
});

test('findSystemNode 必须走这个过滤器（不是只取第一行）', () => {
  const src = fs.readFileSync(new URL('../src/protocol-launcher.js', import.meta.url), 'utf8');
  const start = src.indexOf('function findSystemNode()');
  assert.ok(start >= 0, '必须保留 findSystemNode');
  const seg = src.slice(start, start + 700);
  assert.match(seg, /pickSystemNodePath\(out\)/, '必须把 where 输出交给候选过滤器');
  assert.doesNotMatch(seg, /filter\(Boolean\)\[0\]/, '不能再直接取第一行');
});

test('0 字节的 index.mjs 按“下载不完整”拒绝，不再启动后立刻退出', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-entry-stub-'));
  try {
    fs.writeFileSync(path.join(dir, 'index.mjs'), '');
    const bad = probeLaunchDir(dir);
    assert.equal(bad.ok, false);
    assert.match(bad.reason, /0 字节|空文件|不完整/);
    fs.writeFileSync(path.join(dir, 'index.mjs'), 'console.log(1)\n');
    assert.equal(probeLaunchDir(dir).ok, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
test('0 字节 node.exe 即使不在 WindowsApps 也不能用（损坏安装 / 半截下载）', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-node-stub-'));
  try {
    const p = path.join(dir, 'node.exe');
    fs.writeFileSync(p, '');
    assert.equal(pickSystemNodePath(p), '', '0 字节文件必须跳过');
    fs.writeFileSync(p, 'MZ\u0000\u0000fake-node-binary');
    assert.equal(pickSystemNodePath(p), p, '非空真实文件仍可用');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
