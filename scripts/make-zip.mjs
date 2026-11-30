#!/usr/bin/env node
/**
 * make-zip.mjs — 打一个「解压就能双击」的完整发布包。
 *
 * 为什么需要它（2026-11-19）：
 *   0.4.9.4-fixed.zip 用 `--exclude=data-*` 这类**裸文件名通配**打包，把
 *   `src/data-dir.js` 和 `node_modules/undici/lib/web/fetch/data-url.js` 一起删了。
 *   undici 在主进程启动链上（main.js → src/app.js → src/llm.js → proxy-agent.js
 *   → undici → data-url.js），缺了它 `import('../src/app.js')` 直接 reject，
 *   而启动链最外层只落日志、不弹窗 —— 用户看到的就是「双击 exe 毫无反应」。
 *
 *   所以这里不再用「排除模式」，改成**白名单式复制**：只复制明确需要的目录，
 *   打包后强制跑 `check-package.mjs --zip`，过不了就不产出成品。
 *
 * 用法：
 *   node scripts/make-zip.mjs [--out <path>] [--keep-stage] [--no-check]
 *
 * 默认输出：<根目录>/dist/QQAgent-<version>-full.zip
 */

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const APP_DIR = path.resolve(SCRIPT_DIR, '..');           // resources/app
const ROOT = path.resolve(APP_DIR, '..', '..');           // 安装根目录（QQ Agent.exe 所在）

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const opt = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};

const pkg = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'package.json'), 'utf8'));
const version = String(pkg.version || '0.0.0');
const out = path.resolve(opt('--out', path.join(ROOT, 'dist', `QQAgent-${version}-full.zip`)));
const stage = path.join(ROOT, 'dist', `.stage-${version}`);
const keepStage = flag('--keep-stage');
const noCheck = flag('--no-check');

// ── 白名单：根目录下要带走的顶层项 ──────────────────────────────────────
// 不在这里的一律不打包（data / backup / dist / docs / dev-sandbox / .workbuddy …）。
const ROOT_ITEMS = [
  'QQ Agent.exe',
  // Uninstall.exe 不在白名单：它是安装器运行时才生成的文件，跟着 zip 走只会
  // 把上一代的旧卸载器（窗口标题还写着旧版本号）发给用户。解压版本来就不
  // 注册卸载项，使用说明里写的是"直接删文件夹"。
  'resources',
  'locales',
  'chrome_100_percent.pak',
  'chrome_200_percent.pak',
  'd3dcompiler_47.dll',
  'ffmpeg.dll',
  'icudtl.dat',
  'libEGL.dll',
  'libGLESv2.dll',
  'LICENSE.electron.txt',
  'LICENSES.chromium.html',
  'resources.pak',
  'snapshot_blob.bin',
  'v8_context_snapshot.bin',
  'version',
  'vk_swiftshader.dll',
  'vk_swiftshader_icd.json',
  'vulkan-1.dll',
  'video-decode-cpu.bat',
  'wallpaper-gpu-off.bat',
  '使用说明.txt',
];

// resources/app 下**必须**带走的目录/文件（其余一律排除：data、docs、backup、tests…）。
const APP_KEEP_DIRS = [
  'src',
  'electron',
  'plugins',
  'skills',
  'ui',
  'node_modules',
  'runtime',
  'scripts',
  'assets',
  'overrides',
  'composition',
];
const APP_KEEP_FILES = [
  'package.json',
  'version.json',
  'builtin-modules.json',
  'prices.json',
  'CHANGELOG.md',
  'README.md',
  'LICENSE',
  '.gitattributes',
  '.gitignore',
];

// 这两处就是 `data-*` 误伤的惯犯。缺一个都启动不了/半残，打包后单独再验一次。
const MUST_HAVE = [
  'QQ Agent.exe',
  'resources/app/package.json',
  'resources/app/electron/bootstrap.js',
  'resources/app/electron/main.js',
  'resources/app/src/app.js',
  'resources/app/src/data-dir.js',
  'resources/app/node_modules/undici/lib/web/fetch/data-url.js',
  'resources/app/node_modules/js-yaml/package.json',
  'resources/app/node_modules/ws/package.json',
  'resources/app/ui/app/00-core.js',
];

function fail(msg) {
  console.error(`\n✗ ${msg}`);
  // 校验失败走 process.exit 会跳过 main() 末尾的暂存目录清理，
  // 数百 MB 的 .stage-<ver> 会残留到下次 build；这里在退出前清掉，
  // 同时尊重 --keep-stage 的保留语义。
  if (!keepStage) {
    try {
      fs.rmSync(stage, { recursive: true, force: true });
    } catch {}
  }
  process.exit(1);
}

function assertRoot() {
  if (!fs.existsSync(path.join(ROOT, 'QQ Agent.exe'))) {
    fail(`找不到安装根目录（应包含 QQ Agent.exe）：${ROOT}`);
  }
}

function resetStage() {
  fs.rmSync(stage, { recursive: true, force: true });
  fs.mkdirSync(stage, { recursive: true });
}

function copyFileAbs(src, dst) {
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(src, dst);
}

// 2026-11-25 修复：内部工作目录绝不能进发布包。真实事故——电子目录里遗留的
// .zwork/artifacts/<uuid>/desktop-pet.js 被整树复制进包，它 import 了同目录并不
// 存在的 desktop-pet-geometry.js，check-package 全包依赖扫描判定 FAIL，
// 整个发版被一个审查中间产物卡死。这些目录在任何层级出现都跳过。
const SKIP_DIR_NAMES = new Set(['.zwork', '.workbuddy', '.git', 'node_modules_cache']);
function copyTreeAbs(srcDir, dstDir) {
  fs.mkdirSync(dstDir, { recursive: true });
  for (const ent of fs.readdirSync(srcDir, { withFileTypes: true })) {
    // 内部工作目录/仓库元数据：任意层级命中即跳过，连空目录都不留
    if (ent.isDirectory() && SKIP_DIR_NAMES.has(ent.name)) continue;
    const s = path.join(srcDir, ent.name);
    const d = path.join(dstDir, ent.name);
    if (ent.isDirectory()) copyTreeAbs(s, d);
    else if (ent.isFile()) copyFileAbs(s, d);
    // 符号链接/其它类型一律跳过（发布包不该依赖链接）
  }
}

function buildStage() {
  resetStage();
  // 1) 根目录白名单
  for (const name of ROOT_ITEMS) {
    const s = path.join(ROOT, name);
    if (!fs.existsSync(s)) { console.log(`  · 跳过不存在的根项：${name}`); continue; }
    const d = path.join(stage, name);
    const st = fs.statSync(s);
    if (st.isDirectory()) {
      // resources 下只复制 app 之外的内容（app.asar 等）；app 由下面的白名单单独复制，
      // 否则 .git / data / docs / backup 会跟着整棵树一起进来。
      if (name === 'resources') {
        fs.mkdirSync(d, { recursive: true });
        for (const ent of fs.readdirSync(s, { withFileTypes: true })) {
          if (ent.name === 'app') continue;
          const ss = path.join(s, ent.name);
          const dd = path.join(d, ent.name);
          if (ent.isDirectory()) copyTreeAbs(ss, dd);
          else if (ent.isFile()) copyFileAbs(ss, dd);
        }
        continue;
      }
      copyTreeAbs(s, d);
    } else copyFileAbs(s, d);
  }
  // 2) resources/app 白名单
  const appDst = path.join(stage, 'resources', 'app');
  for (const name of APP_KEEP_DIRS) {
    const s = path.join(APP_DIR, name);
    if (!fs.existsSync(s)) continue;
    copyTreeAbs(s, path.join(appDst, name));
  }
  for (const name of APP_KEEP_FILES) {
    const s = path.join(APP_DIR, name);
    if (fs.existsSync(s)) copyFileAbs(s, path.join(appDst, name));
  }
  // 2b) 发布包不能带打包机自己的用户数据：
  //   runtime/qq-portable* 是一键便携 QQ 的副本与登录数据；
  //   overrides 下除随包示例外的自定义层也不能进包。
  for (const name of ['qq-portable', 'qq-portable-data']) {
    fs.rmSync(path.join(appDst, 'runtime', name), { recursive: true, force: true });
  }
  const overridesDst = path.join(appDst, 'overrides');
  if (fs.existsSync(overridesDst)) {
    const shipped = new Set(['00-README.md', '10-example']);
    for (const ent of fs.readdirSync(overridesDst)) {
      if (!shipped.has(ent)) fs.rmSync(path.join(overridesDst, ent), { recursive: true, force: true });
    }
  }
  // 3) 必带文件自检（比 check-package 更早、更直白）
  const missing = MUST_HAVE.filter((rel) => !fs.existsSync(path.join(stage, rel)));
  if (missing.length) {
    fail(`打包结果缺少关键文件：\n  - ${missing.join('\n  - ')}`);
  }
}

function runCheck(target, kind) {
  const script = path.join(APP_DIR, 'scripts', 'check-package.mjs');
  console.log(`\n→ 运行完整性检查：check-package --${kind} ${target}`);
  try {
    const outText = execFileSync(process.execPath, [script, `--${kind}`, target], {
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const tail = String(outText).trim().split('\n').slice(-6).join('\n');
    console.log(tail);
    return true;
  } catch (error) {
    const text = `${error.stdout || ''}\n${error.stderr || ''}`.trim();
    console.error(text.split('\n').slice(-30).join('\n'));
    return false;
  }
}

/**
 * 2026-11-25 修复：优先用 Windows 自带的 bsdtar（libarchive）。
 * 裸 `tar` 在装了 Git Bash 的机器上会解析到 GNU tar 1.35，它不认
 * `--options zip:hdrcharset=UTF-8` 这个 bsdtar 专有选项，直接 status 64 打包失败
 * —— 实测本机就是这种情况。make-patch.mjs 已有同款 resolveTarBinary，这里对齐。
 */
function resolveTarBinary() {
  if (process.platform === 'win32') {
    const sysTar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
    if (fs.existsSync(sysTar)) return sysTar;
  }
  return 'tar';
}
function zipStage() {
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.rmSync(out, { force: true });
  console.log(`\n→ 压缩到 ${out}`);
  // bsdtar：-a 按扩展名选格式；-C stage . 保证包内没有多余的一层目录。
  // ⚠️ 2026-11-20：必须显式 zip:hdrcharset=UTF-8。默认按系统 ANSI 写文件名
  // 且不置 UTF-8 标志（实测 使用说明.txt 被写成 GBK 字节 + flag=0），
  // 7-Zip 解出来是 ??????.txt，payload 里更变成 ______.txt。
  execFileSync(resolveTarBinary(), ['-a', '-c', '-f', out, '--options', 'zip:hdrcharset=UTF-8', '-C', stage, '.'], { stdio: 'inherit' });
}

function main() {
  console.log('QQ Agent 发布包构建');
  console.log('  版本:', version);
  console.log('  根目录:', ROOT);
  console.log('  输出:', out);
  assertRoot();

  console.log('\n[1/3] 复制文件到暂存目录…');
  buildStage();

  if (!noCheck) {
    console.log('\n[2/3] 对暂存目录做启动完整性检查…');
    if (!runCheck(stage, 'dir')) fail('暂存目录未通过 check-package，已停止打包。');
  } else {
    console.log('\n[2/3] 已跳过暂存检查（--no-check）');
  }

  console.log('\n[3/3] 压缩…');
  // 2026-11-28 修（审查 P3）：压缩本身失败（GNU tar 混进 PATH、磁盘满等）原来
  // 异常直接冒出 main()，绕过 fail() 的暂存目录清理 —— 数百 MB 的 .stage-<ver>
  // 残留到下次构建。包进 try/catch 走同一清理通道。
  try {
    zipStage();
  } catch (error) {
    fail(`压缩失败：${error?.message ?? error}`);
  }

  if (!noCheck) {
    console.log('\n→ 对成品 zip 再做一次完整性检查…');
    if (!runCheck(out, 'zip')) fail('成品 zip 未通过 check-package，禁止分发。');
  }

  const size = (fs.statSync(out).size / 1048576).toFixed(1);
  console.log(`\n✓ 完成：${out}（${size} MB）`);
  if (!keepStage) fs.rmSync(stage, { recursive: true, force: true });
  else console.log(`  暂存目录保留：${stage}`);
}

main();
