// Electron 启动引导：先做一次安装完整性自检，再加载真正的 main.js。
//
// 为什么单独作为 package.json 的 main：
//   任何静态 import 失败（依赖缺失、导出名不存在）都会让 main.js 整个模块加载
//   失败 → 主进程起不来 → 双击 exe 毫无反应（即「exe 打不开」的体感）。
//   把自检放在 main.js 之前、且只用 node 内建 + electron 两个不可能缺失的模块，
//   就能在「静默崩溃」之前给用户一个明确的原生消息框。
//
// 2026-11-19 补两件事（针对"解压后双击没反应"的零散反馈）：
//   ① 第一行先写 data/boot.log（时间 / exe 路径 / 架构 / Electron 版本 / 自检结果）。
//      如果用户连 boot.log 都没有，说明 exe 根本没被系统放起来（杀软/SmartScreen/
//      系统版本/架构），而不是我们的代码崩了 —— 排查方向立刻不同。
//   ② 在加载 main.js 之前先验证安装目录可写。放在 C:\Program Files、只读盘、
//      受控文件夹保护目录里时，程序连 data/ 都建不出来；以前只会给一段栈，
//      用户看不懂。现在直接告诉他"解压到普通文件夹"。
import { app, dialog } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runStartupSelfCheck } from './startup-selfcheck.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const appDir = path.resolve(here, '..'); // resources/app

/** 数据目录名：与 src/profile.js 的 dataDirName() 同口径（env > exe 旁 data[-N] > 开发态 app/data[-N]）。
 *  ⚠️ 2026-11-22 修（P1-13 配套）：旧实现固定用 `data`，第二实例（QQ_AGENT_PROFILE=2）
 *  的 boot.log / 可写性探测会写到主实例的 data/，与 main.js 的 data-2 分叉。 */
function dataDirName() {
  const id = String(process.env.QQ_AGENT_PROFILE ?? '').trim();
  return /^\d+$/.test(id) ? `data-${id}` : 'data';
}
function resolveDataDir() {
  const env = String(process.env.QQ_AGENT_DATA_DIR || '').trim();
  if (env) return env;
  try {
    if (app.isPackaged) return path.join(path.dirname(app.getPath('exe')), dataDirName());
  } catch { /* app 还没 ready 时 getPath 偶尔不可用，走下面的回退 */ }
  return path.join(appDir, dataDirName());
}

// 2026-11-25 修（历轮暂缓项复核）：迁移失败后本次启动会照常往 portable 目录写
//   启动产物（config.json / logs / 缓存 json 等），下次启动的"除 boot.log 外
//   任何文件都算有意义"判据随即永久短路，旧数据滞留 APPDATA 再也不接管。
//   这里把判据放宽为"仅含启动产物"：白名单里的都是目录空时程序自己会生成的，
//   不含消息/记忆等用户真实数据；白名单外只要出现任何一项（如 messages/、
//   memory/、sessions/）即视为目录已被使用，绝不覆盖。
//   config.json 可能含用户改动，但它只在"目录本来空"的迁移前提下被放行覆盖。
const STARTUP_ARTIFACTS = new Set([
  'boot.log',
  'config.json',
  'logs',
  'market-list-skill.json',
  'price-feed-cache.json',
  'usage-daily.json',
  'cloud-global-blocklist.json'
]);
function onlyStartupArtifacts(dir) {
  try { return fs.readdirSync(dir).every((n) => STARTUP_ARTIFACTS.has(n)); }
  catch { return false; }
}

/**
 * 旧版外置数据（%APPDATA%/qq-agent/data）接管。
 *
 * ⚠️ 2026-11-22 修（P1-13）：main.js 的迁移条件是"安装目录旁还没有 data/"，
 *   但 bootstrap 在本函数之前已经 mkdir + 写 boot.log 把目录建出来了 ——
 *   迁移永远不执行，用户看到的配置/聊天记录全部消失，实际还躺在 APPDATA。
 *   必须在 bootstrap 建目录**之前**搬，条件放宽为"目录不存在或只有 boot.log"。
 * ⚠️ 2026-11-24 修（工作流第 1 轮 P2）：旧实现直接 cpSync 到目标目录，复制中途
 *   任一文件抛错（外置期旧版还开着占用日志/数据库、磁盘满、杀软独占）都会留下
 *   部分拷贝 —— 目标目录随即被当成"有真实数据"，剩余旧数据无提示、无重试，
 *   只能手动搬文件恢复。改为复制到同盘临时目录、全部成功后整体 rename 替换
 *   目标目录；失败则清掉临时目录（目标目录不会被写入半成品）并写 boot.log 留痕。
 * ⚠️ 2026-11-25 复核：上面的"下次启动自动重试"原先并不成立 —— 失败后本次启动
 *   照常往 portable 写启动产物，旧判据下次直接短路。判据已放宽为"仅含启动产物"
 *   （见 STARTUP_ARTIFACTS），重试才真正生效；main.js 的接管通道在打包态被
 *   bootstrap 前置的 env 短路，无需重复改。
 */
function migrateLegacyData(portable) {
  if (!app.isPackaged || dataDirName() !== 'data') return false;
  try {
    if (fs.existsSync(portable)) {
      // 2026-11-25：放宽为"仅含启动产物"（见 STARTUP_ARTIFACTS 注释），
      // 失败重启留下的 config.json/logs 等不再把迁移判据永久短路。
      const meaningful = fs.readdirSync(portable).filter((n) => !STARTUP_ARTIFACTS.has(n));
      if (meaningful.length) return false;
    }
    const legacy = path.join(app.getPath('userData'), 'data');
    if (!fs.existsSync(legacy)) return false;
    if (!fs.readdirSync(legacy).length) return false;
    // 2026-11-24 修（工作流第 1 轮 P2）：tmp+rename 原子迁移，见上方函数注释。
    const tmp = path.join(path.dirname(portable), `.${path.basename(portable)}.migrate-tmp`);
    try {
      fs.rmSync(tmp, { recursive: true, force: true }); // 清掉上次中途崩溃的残留
      fs.cpSync(legacy, tmp, { recursive: true });
      // 2026-11-25 复审修复：config.json 虽在启动产物白名单里，但用户可能在
      // "迁移失败 → 下次启动"这段窗口里手动改过 portable/config.json。
      // 整体 rename 会用 legacy 版本覆盖它。若 portable 的 config.json 明显更新
      // （mtime 更晚），把它拷到 tmp 保留，避免用户的手动配置被静默回退。
      try {
        const portableCfg = path.join(portable, 'config.json');
        const tmpCfg = path.join(tmp, 'config.json');
        if (fs.existsSync(portableCfg) && fs.existsSync(tmpCfg)
          && fs.statSync(portableCfg).mtimeMs > fs.statSync(tmpCfg).mtimeMs) {
          fs.copyFileSync(portableCfg, tmpCfg);
        }
      } catch { /* 比较/保留失败不影响迁移主流程 */ }
      // 走到这里说明复制全部成功；目标目录此刻最多只有 boot.log（上面判据保证）。
      // Windows 的 rename 不能覆盖已存在的目录（实测 EPERM），整体删除后换名；
      // 删前重查内容，期间若出现了 boot.log 以外的新文件（竞态）则放弃本轮、绝不多删。
      if (fs.existsSync(portable)) {
        const leftovers = fs.readdirSync(portable);
        // 2026-11-25：白名单内是启动产物（见 STARTUP_ARTIFACTS），允许原地覆盖；
        // 只有出现白名单外的新文件（竞态写入了真实数据）才放弃本轮，绝不多删。
        if (!onlyStartupArtifacts(portable) && leftovers.some((n) => n !== 'boot.log')) return false;
        fs.rmSync(portable, { recursive: true, force: true });
      }
      fs.renameSync(tmp, portable);
      return true;
    } catch (err) {
      try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* 尽力清理 */ }
      bootNote(`legacy data migration FAILED (will retry next start): ${err && err.stack ? err.stack : String(err)}`);
      return false;
    }
  } catch (err) {
    bootNote(`legacy data migration FAILED: ${err && err.stack ? err.stack : String(err)}`);
    return false;
  }
}

/**
 * 启动留痕：只追加一行，绝不抛错。
 * 读不到/写不进就静默跳过 —— 这条日志是"锦上添花"，不能因为它启动不了。
 */
function bootNote(line) {
  try {
    const dir = resolveDataDir();
    fs.mkdirSync(dir, { recursive: true });
    const stamp = new Date().toISOString();
    fs.appendFileSync(path.join(dir, 'boot.log'), `[${stamp}] ${line}\n`, 'utf8');
  } catch { /* 目录不可写时由 ensureWritable 给出明确提示 */ }
}

/** 目录可写性：真的写一个临时文件再删，比只看 access 标志可靠（受控文件夹保护会拦写）。 */
function ensureWritable(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    const probe = path.join(dir, `.write-test-${process.pid}`);
    fs.writeFileSync(probe, 'ok', 'utf8');
    fs.unlinkSync(probe);
    return true;
  } catch {
    return false;
  }
}

function failBox(title, detail) {
  try {
    dialog.showErrorBox(title, detail);
  } catch {
    // 极端情况下对话框也起不来，直接退出
  }
  if (typeof app.exit === 'function') app.exit(1);
  else process.exit(1);
}

function main() {
  const dataDir = resolveDataDir();
  // 2026-11-24 修（工作流第 1 轮 P2）：把解析结果提前写进 env。main.js 的
  // resolveDataDir() 里另有一条裸 cpSync 接管通道（:1085-1097），bootstrap 迁移
  // 失败后目标目录只剩 boot.log 时它会在同一次启动里再直接拷一遍 —— 同样的
  // 环境问题下同样可能中途失败留下部分拷贝，把本文件刚修掉的「部分拷贝永久
  // 短路」重新引入。提前设 env（main.js:1077 首行即认 env，headless 的
  // src/server.js:25 已有同一先例）让 main.js 直接采用同一目录、跳过它自己的
  // 裸拷贝：迁移只由上面的 tmp+rename 流程负责，失败下次启动重试。
  process.env.QQ_AGENT_DATA_DIR = dataDir;
  // 必须在 bootNote/mkdir 之前：目录一旦建出来，main.js 的旧条件就再也不会搬。
  if (migrateLegacyData(dataDir)) {
    bootNote(`legacy data migrated from ${path.join(app.getPath('userData'), 'data')} to ${dataDir}`);
  }
  bootNote(`start exe=${process.execPath} arch=${process.arch} electron=${process.versions.electron} `
    + `packaged=${app.isPackaged} node=${process.versions.node} appDir=${appDir} dataDir=${dataDir}`);

  // ① 先确认数据目录可写。不可写时的失败点很早、栈很难看懂，必须在这里给结论。
  if (!ensureWritable(dataDir)) {
    bootNote(`dataDir not writable: ${dataDir}`);
    failBox(
      'QQ Agent 无法写入数据目录',
      '程序需要在自己旁边创建 data 文件夹（保存配置、日志和聊天记录），但当前位置不可写：\n\n'
        + `${dataDir}\n\n`
        + '请把 QQ Agent 解压到一个普通文件夹再运行，例如：\n'
        + '• 桌面 / 文档 / D 盘下的任意文件夹\n'
        + '• 不要放在 C:\\Program Files、C:\\Windows、只读盘，或杀毒软件的「受控文件夹」里\n\n'
        + '如果是覆盖安装，也请用普通文件夹替换，不要装进系统目录。'
    );
    return;
  }

  const result = runStartupSelfCheck(appDir);
  if (!result.ok) {
    const list = result.problems.map((p) => '• ' + p.detail).join('\n');
    bootNote(`selfcheck FAIL: ${result.problems.map((p) => p.detail).join(' | ')}`);
    failBox(
      'QQ Agent 安装不完整',
      '检测到程序文件缺失或被覆盖安装破坏，无法启动。\n\n' +
        '建议按以下步骤重试：\n' +
        '1. 彻底退出 QQ Agent（托盘右键退出，并在任务管理器确认没有 QQ Agent.exe 进程）\n' +
        '2. 重新解压完整包（保留 data 目录，不要覆盖本机配置）\n' +
        '3. 如果旧目录里有 resources/app.asar，先删掉再解压\n\n' +
        '检测到的问题：\n' +
        list
    );
    return;
  }
  bootNote('selfcheck OK');

  // 自检通过：加载真正的入口。任何加载期异常都兜底成可读的消息框，
  // 而不是把用户丢进「闪一下就没了」的黑洞。
  import('./main.js').catch((err) => {
    bootNote(`main.js import FAIL: ${err && err.stack ? err.stack : String(err)}`);
    failBox('QQ Agent 启动失败', '主程序加载异常：\n' + (err && err.stack ? err.stack : String(err)));
  });
}

try {
  main();
} catch (err) {
  bootNote(`bootstrap FAIL: ${err && err.stack ? err.stack : String(err)}`);
  failBox('QQ Agent 启动引导失败', '自检过程异常：\n' + (err && err.stack ? err.stack : String(err)));
}
