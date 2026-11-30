// 第十轮快审（2026-11-27）两条已确认缺陷的回归测试。
//
// ① forge.import-zip 失败（parseZip 安全拒绝）时不得清空既有草稿：
//    真实执行 —— 子进程里设置 QQ_AGENT_DATA_DIR（config.js 在 import 时固化 DATA_DIR，
//    必须在 import 之前设好，故用 spawnSync 隔离），动态 import forge 插件并 setup，
//    在 staging/<draftId>/ 预置 important.js，再导入一个含 setup.sh 的 zip（触发
//    parseZip 的「安装包包含禁止的文件类型」整包拒绝），断言失败返回且 important.js
//    内容与标记都原样保留。
//
// ② make-zip 校验失败走 fail() 时，退出前必须清掉 .stage 暂存目录（且尊重 --keep-stage）：
//    真跑 make-zip 会复制并打包整个项目（数百 MB + 外部 tar + check-package），不适合单测，
//    故用源码契约断言：fail() 体内对 stage 的 rmSync 清理存在、在 process.exit 之前、
//    并受 !keepStage 守卫。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(APP, rel), 'utf8');

// ── ① import-zip 失败不清既有草稿（真实执行）────────────────────────────────
test('① forge.import-zip 安全拒绝后既有草稿 important.js 原样保留', () => {
  const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-r10-forge-'));
  try {
    // 子进程脚本：env 里已带 QQ_AGENT_DATA_DIR，import config.js 时 DATA_DIR 即被固化到临时目录。
    // 脚本内用绝对 file URL import forge，避免 -e 模式相对路径歧义；结果以 QA_JSON: 前缀输出。
    const script = [
      "import fs from 'node:fs';",
      "import path from 'node:path';",
      "import { pathToFileURL } from 'node:url';",
      "const APP = process.env.QA_APP;",
      "const DATA = process.env.QQ_AGENT_DATA_DIR;",
      "const imp = (rel) => pathToFileURL(path.join(APP, rel)).href;",
      "const mod = await import(imp('src/harness/forge/index.js'));",
      "const ft = await import(imp('src/harness/forge/forge-tools.js'));",
      "mod.setup({ config: () => ({}), log: () => {}, appRoot: APP });",
      "const rawId = '测试用固定id';",
      "const id = ft.sanitizeDraftId(rawId);",
      "const dir = ft.draftDir({ dataRoot: DATA }, id);",
      "fs.mkdirSync(dir, { recursive: true });",
      "const marker = path.join(dir, 'important.js');",
      "const MARK = 'IMPORTANT-USER-DATA-DO-NOT-DELETE';",
      "fs.writeFileSync(marker, MARK, 'utf8');",
      'function crc32(buf){ let c = 0xFFFFFFFF; for (const b of buf){ c ^= b; for (let k=0;k<8;k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1); } return (c ^ 0xFFFFFFFF) >>> 0; }',
      'function makeStoredZip(files){',
      '  const local = []; const central = []; let offset = 0;',
      '  for (const f of files){',
      "    const name = Buffer.from(f.name, 'utf8');",
      '    const data = f.data; const crc = crc32(data);',
      '    const lh = Buffer.alloc(30);',
      '    lh.writeUInt32LE(0x04034b50, 0);',
      '    lh.writeUInt16LE(20, 4);',
      '    lh.writeUInt16LE(0x0800, 6);',
      '    lh.writeUInt16LE(0, 8);',
      '    lh.writeUInt16LE(0, 10);',
      '    lh.writeUInt16LE(0, 12);',
      '    lh.writeUInt32LE(crc, 14);',
      '    lh.writeUInt32LE(data.length, 18);',
      '    lh.writeUInt32LE(data.length, 22);',
      '    lh.writeUInt16LE(name.length, 26);',
      '    lh.writeUInt16LE(0, 28);',
      '    local.push(Buffer.concat([lh, name, data]));',
      '    const ch = Buffer.alloc(46);',
      '    ch.writeUInt32LE(0x02014b50, 0);',
      '    ch.writeUInt16LE(20, 4);',
      '    ch.writeUInt16LE(20, 6);',
      '    ch.writeUInt16LE(0x0800, 8);',
      '    ch.writeUInt16LE(0, 10);',
      '    ch.writeUInt16LE(0, 12);',
      '    ch.writeUInt16LE(0, 14);',
      '    ch.writeUInt32LE(crc, 16);',
      '    ch.writeUInt32LE(data.length, 20);',
      '    ch.writeUInt32LE(data.length, 24);',
      '    ch.writeUInt16LE(name.length, 28);',
      '    ch.writeUInt16LE(0, 30);',
      '    ch.writeUInt16LE(0, 32);',
      '    ch.writeUInt16LE(0, 34);',
      '    ch.writeUInt16LE(0, 36);',
      '    ch.writeUInt32LE(0, 38);',
      '    ch.writeUInt32LE(offset, 42);',
      '    central.push(Buffer.concat([ch, name]));',
      '    offset += lh.length + name.length + data.length;',
      '  }',
      '  const cd = Buffer.concat(central);',
      '  const eocd = Buffer.alloc(22);',
      '  eocd.writeUInt32LE(0x06054b50, 0);',
      '  eocd.writeUInt16LE(0, 4);',
      '  eocd.writeUInt16LE(0, 6);',
      '  eocd.writeUInt16LE(files.length, 8);',
      '  eocd.writeUInt16LE(files.length, 10);',
      '  eocd.writeUInt32LE(cd.length, 12);',
      '  eocd.writeUInt32LE(offset, 16);',
      '  eocd.writeUInt16LE(0, 20);',
      '  return Buffer.concat([...local, cd, eocd]);',
      '}',
      "const buf = makeStoredZip([",
      "  { name: 'setup.sh', data: Buffer.from('#!/bin/sh\\necho pwned\\n', 'utf8') },",
      "  { name: 'skill.json', data: Buffer.from('{\"name\":\"x\"}', 'utf8') }",
      ']);',
      "const zipBase64 = buf.toString('base64');",
      "const out = mod.providers['forge.import-zip']({ zipBase64, zipName: 'x.zip', draftId: rawId });",
      'const result = {',
      '  ok: out.ok,',
      '  error: out.error,',
      '  rejected: out.rejected,',
      '  markerExists: fs.existsSync(marker),',
      "  markerContent: fs.existsSync(marker) ? fs.readFileSync(marker, 'utf8') : null,",
      '  markerExpected: MARK',
      '};',
      "console.log('QA_JSON:' + JSON.stringify(result));"
    ].join('\n');

    const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: APP,
      env: { ...process.env, QQ_AGENT_DATA_DIR: DATA, QA_APP: APP },
      encoding: 'utf8',
      timeout: 30000
    });
    const line = (r.stdout || '').split('\n').find((l) => l.startsWith('QA_JSON:'));
    assert.ok(line, `子进程须输出 QA_JSON 结果；stdout=${r.stdout || ''}\nstderr=${r.stderr || ''}`);
    const out = JSON.parse(line.slice('QA_JSON:'.length));

    assert.equal(out.ok, false, '含 setup.sh 的包必须被整包拒绝');
    assert.match(String(out.error), /安装包包含禁止的文件类型/, '拒绝原因应是禁止的文件类型（setup.sh）');
    assert.equal(out.markerExists, true, '失败后既有 important.js 不得被删除');
    assert.equal(out.markerContent, out.markerExpected, '既有 important.js 内容必须原样保留');
  } finally {
    fs.rmSync(DATA, { recursive: true, force: true });
  }
});

// ── ② make-zip fail() 退出前清理 stage（源码契约断言）───────────────────────
test('② make-zip fail() 在 process.exit 前、受 !keepStage 守卫地 rmSync(stage)', () => {
  const src = read('scripts/make-zip.mjs');
  const m = /function\s+fail\s*\([^)]*\)\s*\{([\s\S]*?)\n\}/.exec(src);
  assert.ok(m, 'make-zip.mjs 应存在 fail() 函数体');
  const body = m[1];

  const rmIdx = body.indexOf('fs.rmSync(stage');
  // 用带左括号的调用形式定位，避免命中注释里的「校验失败走 process.exit 会跳过…」。
  const exitIdx = /process\.exit\s*\(/.exec(body)?.index ?? -1;
  assert.ok(rmIdx >= 0, 'fail() 体内必须包含对 stage 的 rmSync 清理');
  assert.ok(exitIdx >= 0, 'fail() 体内应包含 process.exit 调用');
  assert.ok(rmIdx < exitIdx, 'stage 清理必须发生在 process.exit 之前（否则被跳过）');

  const guarded = /if\s*\(\s*!\s*keepStage\s*\)\s*\{[\s\S]*fs\.rmSync\(\s*stage\b/.test(body);
  assert.ok(guarded, 'stage 清理必须受 !keepStage 守卫（尊重 --keep-stage 保留语义）');
});
