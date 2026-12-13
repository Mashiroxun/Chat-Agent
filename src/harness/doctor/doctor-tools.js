// 对话排查的**只读工具层**：让诊断模型自己去看代码、日志、体检单。
//
// ── 为什么需要它 ──
//   原来「对话排查」只把一张预先算好的体检单文本塞进 system prompt，模型是"盲"的：
//   它只能复述体检单，问到体检单没覆盖的东西（某个插件为何没加载、昨天 3 点报了什么错）
//   就只能猜或说"不知道"。而项目里其实**什么都有** —— 源码、日志、体检数据。
//   差的就是"让它自己去读"的能力。
//
// ── 安全边界（三件事必须同时成立）──
//   1. **只读**。本文件不 import fs.write*，一个写操作都没有。
//   2. **沙箱**。所有路径必须解析到白名单根目录之内（realpath 后再比，防符号链接逃逸）。
//   3. **限额**。单次返回字节数、行数、grep 命中数都有硬上限 ——
//      否则一次 grep 整个 2.4MB 日志就能把上下文和钱包一起烧穿。
//
// ── 与 CC/其它 harness 的差别 ──
//   不做"会话式"多轮编辑，也不给写权限。诊断场景要的是"取证"，不是"改造"。

import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

// 在 vm 里执行“逐行匹配”，超时由独立 watchdog 线程强制中断。
// 为什么不能只在主线程循环 `re.test`：V8 的正则回溯是同步的，一旦进入回溯，
// Date.now() 预算、Promise 超时、事件循环全部轮不到；实测 40 个字符就能卡 30 秒。
// vm 的 timeout 能真正掐断回溯（见 tests/final-audit-20261126.test.mjs 的探针），
// 这是目前唯一能对“未知形态正则”兜底的手段。
const MATCH_LINES_SCRIPT = new vm.Script(`
  for (let i = 0; i < lines.length; i++) {
    if (out.length >= max) break;
    if (re.test(lines[i])) out.push(i);
  }
`);

/**
 * 在 vm 里跑 lines 上的正则，返回命中的行下标；超时返回已得到的部分结果。
 * 导出给回归测试用（不暴露给模型）。
 */
export function matchLinesBounded(re, lines, max, timeoutMs = 10000) {
  const ctx = vm.createContext({ re, lines, out: [], max });
  try {
    MATCH_LINES_SCRIPT.runInContext(ctx, { timeout: Math.max(1, Math.ceil(timeoutMs)) });
    return { indexes: ctx.out, timedOut: false };
  } catch (error) {
    if (error && error.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT') {
      return { indexes: ctx.out, timedOut: true };
    }
    throw error;
  }
}

// ── 限额（集中定义，便于一眼看清成本上界）─────────────────────────────────
export const LIMITS = {
  readFileBytes: 60 * 1024,      // 单文件最多返回 60KB（超出取尾部，日志场景尾部最新）
  listDirEntries: 300,           // 单次列目录最多 300 条
  grepHits: 80,                  // 单次 grep 最多 80 条命中
  grepScanBytes: 6 * 1024 * 1024, // grep 最多扫 6MB（防误打到大文件）
  globResults: 200,              // 按文件名找最多 200 条
  globPatternChars: 256,         // 通配模式长度上限（模型输入，先于任何匹配）
  globPatternStars: 16           // 通配模式中 * 的数量上限（连续 * 会先折叠）
};

/**
 * 通配模式归一化：限制长度、折叠连续 `*`、限制星号数量。
 * 归因（2026-12-06 审计 P1）：原来 `*` 直接转成 `.*`，`**********x` 对
 * 30~255 字符文件名指数回溯，主进程没有超时可中断。这里改用 O(n*m) 的
 * 非回溯匹配，模式本身也必须有硬上限。
 */
function normalizeGlobPattern(raw) {
  let s = String(raw ?? '');
  if (s.length > LIMITS.globPatternChars) {
    return { ok: false, error: `通配模式过长（上限 ${LIMITS.globPatternChars} 字符）` };
  }
  s = s.replace(/\*+/g, '*');
  const stars = (s.match(/\*/g) || []).length;
  if (stars > LIMITS.globPatternStars) {
    return { ok: false, error: `通配模式星号过多（上限 ${LIMITS.globPatternStars} 个）` };
  }
  return { ok: true, pattern: s };
}

/** 仅支持 `*` 的非回溯通配匹配（大小写不敏感；`?` 等按字面量）。 */
function wildcardMatch(text, pattern) {
  const t = String(text ?? '').toLowerCase();
  const p = String(pattern ?? '').toLowerCase();
  let prev = new Array(p.length + 1).fill(false);
  prev[0] = true;
  for (let j = 1; j <= p.length; j += 1) {
    if (p[j - 1] === '*') prev[j] = prev[j - 1];
  }
  for (let i = 1; i <= t.length; i += 1) {
    const cur = new Array(p.length + 1).fill(false);
    for (let j = 1; j <= p.length; j += 1) {
      if (p[j - 1] === '*') cur[j] = cur[j - 1] || prev[j];
      else if (p[j - 1] === t[i - 1]) cur[j] = prev[j - 1];
    }
    prev = cur;
  }
  return prev[p.length];
}

/** 白名单目录（相对项目根）与其可读后缀。 */
const READ_ROOTS = {
  code: { dirs: ['src', 'ui', 'plugins', 'skills'], ext: /\.(js|mjs|cjs|json|html|css|md|txt)$/i },
  logs: { dirs: ['logs'], ext: /\.log$/i },
  data: { dirs: ['plugin-data'], ext: /\.(json|log|txt|md)$/i }
};

/**
 * 2026-11-25 复审：内部工单/审批数据判据（self-fix / extension-forge）。
 * resolveSafe 与 grep/find/list 三类遍历工具共用，避免只读其中一条路径而漏掉其余。
 * 入参是相对项目根的路径（用 / 分隔）。
 */
function isForbiddenInternalRel(rel) {
  const s = String(rel || '').replace(/\\/g, '/');
  // 2026-11-26 外部审查（P2）：plugin-data 是插件私有存储，可能有账号/令牌。
  //   原来只挡 self-fix / extension-forge；这里把“名字就说明是凭据”的目录和文件
  //   一并挡掉（宁可少读一个排障文件，也不把明文密钥送进模型上下文）。
  if (/(^|\/)plugin-data\/(self-fix|extension-forge|account-pool|credentials?|secrets?|tokens?|auth|oauth|passwords?|cookies?)(\/|$)/i.test(s)) return true;
  return /(^|\/)(accounts?|tokens?|secrets?|credentials?|cookies?|auth)\.json$/i.test(s);
}

/**
 * 解析并校验一个相对路径，返回绝对路径。
 * 四道闸：语法干净 → 落在白名单目录 → realpath 后仍在白名单内 → 后缀合法。
 * 任一条不过返回 { ok:false, error }。
 */
function resolveSafe(rel, kind, ctx) {
  const raw = String(rel || '').trim().replace(/\\/g, '/');
  if (!raw) return { ok: false, error: '路径为空' };
  if (raw.startsWith('/') || /^[A-Za-z]:/.test(raw)) {
    return { ok: false, error: '只接受相对项目根的路径（不接受绝对路径）' };
  }
  if (raw.split('/').includes('..')) return { ok: false, error: '路径中不允许 ..' };
  // 显式禁掉几个即便在白名单目录里也不该读的
  if (/(^|\/)node_modules\//.test(raw) || /\.env$/i.test(raw) || /account\.json$/i.test(raw)) {
    return { ok: false, error: '该文件不在可读范围（敏感或第三方）' };
  }
  // ⚠️ 2026-11-18 修（P1）：self-fix / extension-forge 的审批票据与备份不能读。
  //   fix 侧专门做过补强（publicRecord 把 approval.token 抹成空串），forge 也声明
  //   票据"只能由人工在控制台签发"；而 kind=data 的白名单能把 plugin-data/self-fix/
  //   fixes/*.json 原文喂给模型 —— 拿到票据再配合 dev_run 发 HTTP，就能自动串起
  //   approve→apply。这里把这两个内部目录整体挡掉。
  // 2026-11-25 修（P1 复审）：原禁令只写在 resolveSafe 里，grep/find/list 三类
  //   遍历工具不走该闸、直接 walk 白名单根，仍能读出审批票据。抽成共用判据，
  //   在每条路径上都调用，杜绝多实现漂移。
  if (isForbiddenInternalRel(raw)) {
    return { ok: false, error: '该目录属于内部工单与审批数据，不在可读范围' };
  }

  const spec = READ_ROOTS[kind];
  const firstSeg = raw.split('/')[0];
  if (!spec.dirs.includes(firstSeg)) {
    return { ok: false, error: `kind=${kind} 只允许读 ${spec.dirs.map((d) => d + '/').join(' 或 ')}` };
  }
  if (!spec.ext.test(raw)) return { ok: false, error: `后缀不允许（允许：${spec.ext}）` };

  const abs = path.join(rootFor(kind, ctx), raw);
  // realpath：防符号链接指到白名单外
  let real;
  try { real = fs.realpathSync(abs); } catch { return { ok: false, error: `路径不存在：${raw}` }; }
  const okRoot = spec.dirs.some((d) => {
    const base = path.join(rootFor(kind, ctx), d);
    let baseReal;
    try { baseReal = fs.realpathSync(base); } catch { return false; }
    const r = path.relative(baseReal, real);
    return r === '' || (!r.startsWith('..') && !path.isAbsolute(r));
  });
  if (!okRoot) return { ok: false, error: '路径解析后落在允许目录之外' };
  return { ok: true, abs: real, rel: raw };
}

/**
 * 2026-11-25 补（P3）：realpath 收口的共用判据。
 *   find / grep / 无 name 的 tail 三条路径此前只做字符串拼接或 path.relative，
 *   没走 realpath，与文件头「所有路径 realpath 后再比」的声明不符 —— 白名单
 *   目录内的符号链接可指向外部，grep/tail 的 readFileSync 会跟随链接读出外部
 *   文件内容。通过返回 realpath 后的绝对路径，越界返回 null。
 */
function realpathWithin(abs, roots) {
  let real;
  try { real = fs.realpathSync(abs); } catch { return null; }
  for (const root of roots) {
    let baseReal;
    try { baseReal = fs.realpathSync(root); } catch { continue; }
    const r = path.relative(baseReal, real);
    if (r === '' || r === '..' || r.startsWith('..' + path.sep) || path.isAbsolute(r)) continue;
    return real;
  }
  return null;
}

/** 日志目录的实际位置（DATA_DIR 可被 QQ_AGENT_DATA_DIR 覆盖，不能写死）。 */
function logsDir(ctx) {
  return path.join(ctx.dataRoot, 'logs');
}

/** 插件数据目录。 */
function pluginDataDir(ctx) {
  return path.join(ctx.dataRoot, 'plugin-data');
}

/**
 * kind → 根目录。code 在应用安装目录，logs / data 在**数据目录**。
 * 原实现四个取证工具全拼 ctx.appRoot，导致 data 类读/列/找/搜恒失败
 * （pluginDataDir 定义了却从未调用），grep 还报告"没有匹配（扫描完整）"
 * 误导模型下结论（R14 P2）。
 */
function rootFor(kind, ctx) {
  return (kind === 'logs' || kind === 'data') ? ctx.dataRoot : ctx.appRoot;
}

/** 把 data/ 下的相对路径映射成绝对路径（logs 与 plugin-data 走不同根）。 */
function resolveDataPath(rel, kind, ctx) {
  const raw = String(rel || '').trim().replace(/\\/g, '/');
  if (kind === 'logs') {
    const name = raw.replace(/^logs\//, '');
    if (name.includes('/') || name.includes('..')) return { ok: false, error: '日志参数应为文件名，不含路径分隔符' };
    if (!/^[\w.-]+\.log$/i.test(name)) return { ok: false, error: '日志文件名不合法（应为 xxx.log）' };
    const abs = path.join(logsDir(ctx), name);
    // ⚠️ 2026-10-28 修（审计 L4）：原实现只确认"文件存在"，**没有校验 realpath 落在 logs/ 内** ——
    //    logs 目录里放一个 `evil.log` 符号链接（Windows 上是 junction）就能读到 data/ 之外
    //    的文件（config.json、甚至系统文件），而文件名正则完全合法。
    //    与 resolveSafe 的第三道闸同口径：realpath 之后必须仍在白名单根内。
    let real;
    try { real = fs.realpathSync(abs); } catch { return { ok: false, error: `日志不存在：${name}` }; }
    let baseReal;
    try { baseReal = fs.realpathSync(logsDir(ctx)); } catch { return { ok: false, error: '日志目录不存在' }; }
    if (real !== baseReal && !real.startsWith(baseReal + path.sep)) {
      return { ok: false, error: '日志路径解析到了 logs/ 之外（疑似符号链接），已拒绝' };
    }
    return { ok: true, abs: real, rel: `logs/${name}` };
  }
  return resolveSafe(rel, kind, ctx);
}

// ── 工具实现 ──────────────────────────────────────────────────────────────

/** 读一个文件（带行号），超出上限取尾部。 */
export function readFileTool(ctx, args) {
  const kind = args.kind || 'code';
  const r = kind === 'logs' ? resolveDataPath(args.path, 'logs', ctx) : resolveSafe(args.path, kind, ctx);
  if (!r.ok) return { content: `读取失败：${r.error}`, isError: true };

  let text;
  try {
    // 2026-11-18 修（P2）：读之前先看大小。日志轮转前的单文件可能几十上百 MB，
    // 整份 readFileSync + split('\n') 会把主进程顶到几百 MB（GC 抖动、收发卡顿）。
    // 超过 8MB 只读尾部窗口（与 dev 的 readTranscriptWindow 同思路）。
    const st = fs.statSync(r.abs);
    if (st.size > 8 * 1024 * 1024) {
      const fd = fs.openSync(r.abs, 'r');
      try {
        const start = st.size - 8 * 1024 * 1024;
        const buf = Buffer.alloc(8 * 1024 * 1024);
        fs.readSync(fd, buf, 0, buf.length, start);
        // 2026-11-25 修（P3）：start 字节偏移很可能落在多字节 UTF-8 字符中间，
        // buf.toString('utf8') 开头会出现 U+FFFD。丢弃开头残缺的多字节序列，
        // 从第一个完整字符开始解码（最多回退 3 字节）。
        let skip = 0;
        while (skip < 3 && skip < buf.length) {
          const b = buf[skip];
          // UTF-8 后续字节形如 10xxxxxx（0x80~0xBF）说明前一个字节是多字节起始
          if ((b & 0xc0) !== 0x80) break;
          skip++;
        }
        text = buf.toString('utf8', skip);
      } finally { fs.closeSync(fd); }
      text = `…（文件 ${Math.round(st.size / 1024 / 1024)}MB，只显示最后 8MB）\n${text}`;
    } else {
      text = fs.readFileSync(r.abs, 'utf8');
    }
  }
  catch (e) { return { content: `读取失败：${e.message}`, isError: true }; }

  const allLines = text.split('\n');
  const totalLines = allLines.length;
  const totalBytes = Buffer.byteLength(text, 'utf8');
  // 2026-11-25 修（P3）：旧实现对 to_line="abc" 得 NaN → slice(9,NaN) 返回空，
  // 但头部仍写"显示 10-NaN 行"，诊断模型会误判文件为空。这里显式校验：
  // 非法/颠倒的范围按"读到末尾"兜底，头部显示的是真实生效范围。
  const fromNum = Number(args.from_line);
  const from = Number.isFinite(fromNum) && fromNum >= 1 ? Math.floor(fromNum) : 1;
  let to = totalLines;
  if (args.to_line !== undefined && args.to_line !== null && args.to_line !== '') {
    const toNum = Number(args.to_line);
    if (Number.isFinite(toNum) && toNum >= 1) to = Math.min(totalLines, Math.floor(toNum));
  }
  if (to < from) to = from;   // 范围颠倒时至少返回起点那一行，不返回空
  if (from > totalLines) { return { content: `${r.rel}（共 ${totalLines} 行），from_line=${from} 超出文件范围`, isError: true }; }

  let slice = allLines.slice(from - 1, to);
  let sliceStart = from;                 // 当前片段的首行行号（截断后会变）
  let truncated = '';
  const render = () => slice.map((l, i) => `${String(sliceStart + i).padStart(5)}| ${l}`).join('\n');
  // 超限时往哪边砍，取决于这份内容"哪一头更关键"：
  //   · 日志：最新在尾部 → 保尾砍头（排除故障时"刚刚发生了什么"最重要）
  //   · 源码/数据：声明（import/export/常量/类定义）在头部 → 保头砍尾
  //     ⚠️ 早期版本一律保尾，导致读 orchestrator.js 这种近 2000 行的文件时，
  //        模型看到的全是文件末尾的工具函数，而不是它要找的定义 —— 方向反了。
  const keepHead = kind !== 'logs';
  while (Buffer.byteLength(render(), 'utf8') > LIMITS.readFileBytes && slice.length > 1) {
    const drop = Math.max(1, Math.ceil(slice.length / 4));   // 每次砍 1/4，收敛快
    if (keepHead) {
      slice = slice.slice(0, slice.length - drop);
      truncated = 'tail';                                    // 砍掉了尾部
    } else {
      slice = slice.slice(drop);
      sliceStart += drop;
      truncated = 'head';                                    // 砍掉了头部
    }
  }
  const joined = render();

  const head = `${r.rel}（共 ${totalLines} 行 / ${(totalBytes / 1024).toFixed(1)}KB）`
    + (from > 1 || to < totalLines ? ` 显示 ${from}-${to} 行` : '')
    + (truncated
      ? `  ⚠️ 超 ${LIMITS.readFileBytes / 1024}KB，已保留${truncated === 'head' ? '尾部' : '头部'}`
        + `（${truncated === 'head' ? '前面的行' : '后面的行'}被省略，需要请用 from_line/to_line 指定范围）`
      : '');
  return { content: `${head}\n${joined}` };
}

/** 列目录。 */
export function listFilesTool(ctx, args) {
  const kind = args.kind || 'code';
  const dirRaw = String(args.path || (kind === 'logs' ? 'logs' : 'src')).trim().replace(/\\/g, '/');
  let abs, rel;
  if (kind === 'logs') {
    // 2026-11-25 修（P2）：旧实现只做字符串级 path.resolve/relative，不 realpath ——
    // logs/ 下的 junction/符号链接指向外部时会被 readdir 跟随、列出外部目录，
    // 与同文件 resolveSafe/find/grep/tail 的 realpath 口径不一致。这里改为
    // realpath 后再与 logs 真实根比对（与 resolveSafe 同款）。
    const base = path.resolve(logsDir(ctx));
    const cand = path.resolve(base, dirRaw.replace(/^logs\/?/, '') || '.');
    let baseReal, real;
    try { baseReal = fs.realpathSync(base); real = fs.realpathSync(cand); }
    catch { return { content: '列目录失败：不存在或不可解析', isError: true }; }
    const r = path.relative(baseReal, real);
    if (r.startsWith('..') || path.isAbsolute(r)) return { content: '列目录失败：越界', isError: true };
    abs = real; rel = 'logs/' + (dirRaw.replace(/^logs\/?/, '') || '');
  } else {
    const rr = resolveSafe(dirRaw, kind, ctx);
    if (!rr.ok) {
      // 目录没有后缀，resolveSafe 的后缀闸会拦 —— 这里对目录放宽：只查目录存在性。
      // 2026-11-25 修（P2）：但放宽的是"后缀"，不是"敏感禁令" —— 旧 fallback 丢掉了
      // node_modules/.env/account.json 与 .. 校验（resolveSafe 里的三道闸），
      // kind=code 传 src/node_modules 能直接列出依赖目录。这里补齐与 resolveSafe 同判据。
      if (dirRaw.split('/').includes('..')
        || /(^|\/)node_modules(\/|$)/.test(dirRaw)
        || /\.env$/i.test(dirRaw) || /account\.json$/i.test(dirRaw)
        || isForbiddenInternalRel(dirRaw)) {
        return { content: '列目录失败：该目录不在可读范围（敏感或第三方）', isError: true };
      }
      const spec = READ_ROOTS[kind];
      const first = dirRaw.split('/')[0];
      if (!spec.dirs.includes(first)) return { content: `列目录失败：kind=${kind} 只允许 ${spec.dirs.join('/ ')}`, isError: true };
      const cand = path.join(rootFor(kind, ctx), dirRaw);
      let real;
      try { real = fs.realpathSync(cand); } catch { return { content: `列目录失败：不存在 ${dirRaw}`, isError: true }; }
      const okRoot = spec.dirs.some((d) => {
        const b = path.join(rootFor(kind, ctx), d);
        let br; try { br = fs.realpathSync(b); } catch { return false; }
        const r2 = path.relative(br, real);
        return r2 === '' || (!r2.startsWith('..') && !path.isAbsolute(r2));
      });
      if (!okRoot) return { content: '列目录失败：越界', isError: true };
      abs = real; rel = dirRaw;
    } else { abs = rr.abs; rel = rr.rel; }
  }

  // 2026-11-25 修（P1）：list 也不能列出内部工单/审批目录的内容
  if (isForbiddenInternalRel(rel)) {
    return { content: '该目录属于内部工单与审批数据，不在可读范围', isError: true };
  }
  let entries;
  try { entries = fs.readdirSync(abs, { withFileTypes: true }); }
  catch (e) { return { content: `列目录失败：${e.message}`, isError: true }; }

  const dirs = [], files = [];
  for (const e of entries) {
    if (dirs.length + files.length >= LIMITS.listDirEntries) break;
    // 2026-11-25 修（P1）：不列出内部工单/审批子目录（连名字都不暴露）
    if (isForbiddenInternalRel(`${rel}/${e.name}`)) continue;
    if (e.isDirectory()) dirs.push(e.name + '/');
    else {
      let size = '';
      try { size = (fs.statSync(path.join(abs, e.name)).size / 1024).toFixed(1) + 'K'; } catch { /* */ }
      files.push(`${e.name}  ${size}`);
    }
  }
  const more = (dirs.length + files.length) >= LIMITS.listDirEntries ? `\n…（已达 ${LIMITS.listDirEntries} 条上限）` : '';
  return { content: `${rel}\n[目录] ${dirs.join('  ') || '（无）'}\n[文件] ${files.join('\n        ') || '（无）'}${more}` };
}

/** 按文件名模式查找（不搜内容，很快）。 */
export function findFilesTool(ctx, args) {
  const kind = args.kind || 'code';
  const spec = READ_ROOTS[kind];
  const pattern = String(args.pattern || '').trim();
  if (!pattern) return { content: '缺少 pattern', isError: true };
  // 只支持 * 通配。不要转正则：`*` 连续展开成 `.*` 会产生无界回溯，
  // 且这里的匹配在 walk 里对每个文件名同步执行。
  const compiled = normalizeGlobPattern(pattern);
  if (!compiled.ok) return { content: compiled.error, isError: true };

  const roots = spec.dirs.map((d) => (kind === 'logs' ? logsDir(ctx) : path.join(rootFor(kind, ctx), d)));
  const out = [];
  const walk = (dir, depth) => {
    if (out.length >= LIMITS.globResults || depth > 12) return;
    let ents; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      if (out.length >= LIMITS.globResults) return;
      if (e.name === 'node_modules') continue;
      const fp = path.join(dir, e.name);
      // 2026-11-25 修（P1）：遍历也要挡内部工单/审批目录（与 resolveSafe 同判据）
      const relHere = path.relative(rootFor(kind, ctx), fp).replace(/\\/g, '/');
      if (isForbiddenInternalRel(relHere)) continue;
      if (e.isDirectory()) walk(fp, depth + 1);
      else if (wildcardMatch(e.name, compiled.pattern)) {
        // 2026-11-25 补（P3）：符号链接可能指向白名单外，realpath 收口后再返回
        if (!realpathWithin(fp, roots)) continue;
        out.push(relHere);
      }
    }
  };
  for (const r of roots) walk(r, 0);
  return { content: out.length ? `${out.length} 个匹配：\n${out.join('\n')}` : `没有匹配 ${pattern} 的文件` };
}

/** 在文件内容里搜（正则），返回 file:line: 文本。 */
export function grepTool(ctx, args) {
  const kind = args.kind || 'code';
  const spec = READ_ROOTS[kind];
  const pattern = String(args.pattern || '').trim();
  if (!pattern) return { content: '缺少 pattern', isError: true };
  // ⚠️（2026-10-14 修 M8）ReDoS 防护：这个正则来自**模型**，且同步跑在主进程上 ——
  //   嵌套量词形态（(a+)+ / (x*)* / (d+){2,}）在长行上会指数级回溯，一次调用就能把
  //   整个应用冻住（同仓库 dev-orders/executor.js 已为同类问题重写过文本解析并留了实测）。
  //   只拦高置信形态：无内部量词的 (a|b)+ 这类正常写法不拦，避免误伤诊断。
  //   兜底还有 TIME_BUDGET_MS —— 扫描累计超时即停并如实报告"结果不完整"。
  // 2026-11-25 修（P1）：旧判据只拦 `(a+)+ / (x*)* / (d+){2,}`（括号内是量词），
  //   但交替嵌套 `(a|a)* / (\w|\d)* / (a|aa)+` 全部放行 —— 实测 n=20 就 14ms、
  //   n=1000 直接跑不动，且下面的时间预算只在每 256 行检查，单行超长时根本兜不住。
  // 2026-11-26 复审（P2）：第一版修复把「分组内出现 | 且后跟量词」一刀切拒绝，
  //   误伤了 `(error|warn)+` / `(foo|bar)*` 这类分支首字符互斥的合法诊断正则
  //   （实测 20000 字符上 0ms，根本不是回溯源）。改为只拦两类**真正的**指数源：
  //   ① 分组内含量词 + 分组后跟量词（经典 (a+)+）；
  //   ② 交替分支存在前缀重叠（(a|a)、(a|aa)、(\w|\d)）——同一位置可被多分支匹配。
  //   分支互斥的交替放行，仍由 TIME_BUDGET_MS 与单行 20000 截断兜底。
  // 2026-11-26 终审（P1）：上一版只认「分组内含 +/* + 外层带逗号的量词」，实测两个漏网
  //   形态在 **40 个字符**上就能把主进程卡死 5 秒以上：
  //     `(a*){20}b`      —— 外层是**精确** {n}（没有逗号），旧量词分支 `\{\d+,\d*\}` 不匹配
  //     `(a?){25}a{26}b` —— 分组内只有 `?`，旧内部量词分支 `[+*]` 不匹配
  //   现改为结构化解析：找出每个「`)` 后紧跟重复量词」的分组，回溯配对 `(`，再判断
  //   分组内容是否「自带 +/* 量词」或「可匹配空串」—— 这两者都让外层量词能在同一位置
  //   反复分配同一批字符，才是指数回溯的真正成因（`(ab?)+` 这种分组不空、无内部量词的
  //   写法实测 0ms，必须放行）。
  //   仍然保留「互斥交替放行」：`(foo|bar)+` / `(error|warn)+` 实测 20000 字符 0ms。
  function dangerousNestedRepeat(p) {
    // 去掉字符类与转义字符，避免把 `[+*]` / `\+` 里的**字面量**当成量词
    const strip = (s) => s.replace(/\[(?:\\.|[^\]\\])*\]/g, 'C').replace(/\\./g, 'C');
    // 分组内容能否匹配空串：逐原子扫描，全部原子可省略才算（`a?` / `a*b?` / `(x)?` 可空）
    function canMatchEmpty(s) {
      let i = 0;
      while (i < s.length) {
        const c = s[i];
        let len = 1;
        if (c === '\\') len = 2;
        else if (c === '[') {
          let j = i + 1;
          if (s[j] === '^') j++;
          if (s[j] === ']') j++;            // `[]]` 这种首字符是 ] 的字面写法
          while (j < s.length && s[j] !== ']') { if (s[j] === '\\') j++; j++; }
          len = j - i + 1;
        } else if (c === '(') {
          let depth = 0, j = i;
          for (; j < s.length; j++) {
            if (s[j] === '\\') { j++; continue; }
            if (s[j] === '(') depth++;
            else if (s[j] === ')') { depth--; if (depth === 0) break; }
          }
          len = j - i + 1;
        }
        let k = i + len, q = '';
        if (s[k] === '?' || s[k] === '*' || s[k] === '+') { q = s[k]; k++; }
        else if (s[k] === '{') {
          const m = /^\{(\d+)(?:,(\d*))?\}/.exec(s.slice(k));
          if (m) { q = m[0]; k += m[0].length; }
        }
        const optional = q === '?' || q === '*' || /^\{0(?:,|\})/.test(q);
        if (!optional) return false;
        i = k;
      }
      return true;
    }
    // 外层「重复」量词。`?` 只重复 0/1 次，不构成指数源，故意排除。
    const OUTER = /^(?:\{(\d+)(?:,(\d*))?\}|[+*])/;
    // 正向扫描 + 括号栈配对（反向扫会被转义括号 `\(` 骗到，正扫更可靠）
    const stack = [];
    for (let i = 0; i < p.length; i++) {
      const c = p[i];
      if (c === '\\') { i++; continue; }                 // 跳过转义字符
      if (c === '[') {                                   // 跳过整个字符类
        let j = i + 1;
        if (p[j] === '^') j++;
        if (p[j] === ']') j++;
        while (j < p.length && p[j] !== ']') { if (p[j] === '\\') j++; j++; }
        i = j;
        continue;
      }
      if (c === '(') { stack.push(i); continue; }
      if (c !== ')') continue;
      const open = stack.pop();
      if (open === undefined) continue;
      if (!OUTER.test(p.slice(i + 1))) continue;
      const content = p.slice(open + 1, i);
      // 去掉 `?:` / `?=` / `?<name>` 这类分组前缀：它们不是原子，不参与“能否匹配空串”。
      const body = content.replace(/^\?(?::|=|!|<[=!]|<[A-Za-z_$][\w$]*>)/, '');
      // ① 分组自带 +/* 量词 → 嵌套量词（(a+)+ / (a*){20} / ((a|b)+)+）
      if (/[+*]/.test(strip(body))) return true;
      // ② 分组内带“范围”量词（{1,2}/{2,}/…）→ 同一段字符可在多轮之间重新分配
      //    （(x{1,2})+ / (a{2,3}){20}）。(a{2})+ 这种精确次数不在此列，实测无回溯。
      if (/\{\d+,\d*\}/.test(strip(body))) return true;
      // ③ 分组可匹配空串 → 外层量词能在同一位置反复分配字符（(a?){25} / (a*)+）
      if (canMatchEmpty(body)) return true;
      // ④ 交替：分支首标记重叠、或含宽字符类才拦；互斥分支放行
      if (body.includes('|')) {
        const branches = body.split('|').map((s) => s.trim());
        // 空分支 / 可空分支同样让分组可匹配空串（(a|)+ / (a|b?)+）
        if (branches.some((b) => !b || canMatchEmpty(b))) return true;
        const heads = branches.filter(Boolean).map((b) => {
          // `\\.` 必须排在 `.` 前面，否则 `(\+|\*)+` 两个分支的"首标记"都取成 `\`
          // 会被误判成重复首字符（实测这是合法写法，20 万字符 0ms）。
          const mm = /^(\[[^\]]*\]|\\.|.)/.exec(b);
          return mm ? mm[1] : '';
        });
        if (new Set(heads).size < heads.length) return true;
        if (heads.length > 1 && heads.some((h) => ['.', '\\w', '\\W', '\\s', '\\S'].includes(h))) return true;
      }
    }
    return false;
  }
  // 静态判据只能覆盖「已知形态」，而 pattern 由模型自由填写 —— 再加一道**真实执行**的
  // 行为探测：拿 pattern 去跑几条专门构造的对抗串，在 vm 里限时执行。
  // 为什么必须是 vm：V8 的正则回溯是同步的，一旦进入就再也回不到 JS 层的任何计时检查
  // （上面的「单行截 20000 字符」只是减少工作量，实测 40 个字符就能卡死，根本挡不住）。
  // vm 的 timeout 由独立 watchdog 线程强制中断 —— 实测能把 300ms 就超时的回溯真的掐断，
  // 这是目前唯一能对未知形态兜底的手段。开销：一次 grep 只跑 10 条探针，约 1.5ms。
  function probeReDoS(re) {
    const PROBE_BUDGET_MS = 120;
    const probes = [
      'a'.repeat(64), 'A'.repeat(64), '0'.repeat(64), ' '.repeat(64),
      'ab'.repeat(32), 'a0'.repeat(32), 'aaaabbbbcccc'.repeat(6),
      '-'.repeat(64) + '!', '\n' + 'a'.repeat(64) + 'x', 'a_b.c-d'.repeat(12)
    ];
    let ctx, script;
    try {
      ctx = vm.createContext({ re: null, s: '', out: false });
      script = new vm.Script('out = re.test(s);');
    } catch { return { ok: true }; }   // vm 不可用时不因此禁用工具，仍有静态判据
    for (const s of probes) {
      // 2026-12-06（复核）：vm 的 timeout 是**墙钟**，机器负载高（杀软扫描、全量
      //   测试并行、用户同时开一堆程序）时，正常正则也可能在 120ms 内跑不完而被
      //   判成"指数级回溯"，结果是医生的搜索功能对合法 pattern 报"会卡死进程"。
      //   真正的 ReDoS 每条探针都会超时，偶发的调度延迟只会超一次 —— 所以超时后
      //   重试一次，两次都超时才判定危险。代价：真 ReDoS 多花 120ms，可接受。
      let timedOut = false;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          ctx.re = re; ctx.s = s;
          script.runInContext(ctx, { timeout: PROBE_BUDGET_MS });
          timedOut = false;
          break;
        } catch (e) {
          if (e && e.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT') { timedOut = true; continue; }
          return { ok: true };           // 其它异常交给外层统一处理，这里不误判
        }
      }
      if (timedOut) return { ok: false, probe: s };
    }
    return { ok: true };
  }
  if (dangerousNestedRepeat(pattern)) {
    return {
      content: '这个正则含嵌套重复（形如 (a+)+ / (a|a)* / (a*){20}），在长行上会指数级回溯、卡死进程，已拒绝执行。'
        + '请改成不嵌套的等价写法（例如先缩小 pattern 再搜，或用更明确的字符类替代嵌套分组）。',
      isError: true
    };
  }
  let re;
  try { re = new RegExp(pattern, 'i'); } catch (e) { return { content: `正则不合法：${e.message}`, isError: true }; }
  // 2026-11-26 终审（P1）：静态判据之外，再真实跑一遍对抗串（vm 限时）——
  //   静态判据再怎么写也只是黑名单，模型换个写法就绕过去了；这一道是**行为验证**。
  const probe = probeReDoS(re);
  if (!probe.ok) {
    return {
      content: '这个正则在对抗性输入上出现了指数级回溯（实测执行超时），会卡死整个进程，已拒绝执行。'
        + '请换更简单、更明确的 pattern（避免在重复分组内部再套可省略的量词）。',
      isError: true
    };
  }

  const roots = spec.dirs.map((d) => (kind === 'logs' ? logsDir(ctx) : path.join(rootFor(kind, ctx), d)));
  const hits = [];
  let scanned = 0;
  let filesScanned = 0;
  let skippedBig = 0;          // 因单文件 >2MB 跳过的
  let readErrors = 0;          // readdir/stat/readFile 失败，结果必然不完整
  let longLinesTruncated = 0;  // 因单行 >20000 字符被截断匹配的（防病态正则卡死）
  let budgetOut = false;       // 扫描预算是否耗尽（决定了结果是否"完整"）
  const TIME_BUDGET_MS = 10000;   // M8：扫描累计墙钟预算（防病态正则长跑）
  const startedAt = Date.now();
  let timeOut = false;
  const fileFilter = String(args.filter || '').trim();
  // 2026-12-06（审计 P1）：filter 也是模型输入，不能先转成 `.*` 正则。
  // 语义与原实现一致：不锚定文件名开头（相当于前置一个 `*`），只锚定结尾。
  const filterCompiled = fileFilter ? normalizeGlobPattern(`*${fileFilter}`) : null;
  if (filterCompiled && !filterCompiled.ok) {
    return { content: filterCompiled.error, isError: true };
  }

  const walk = (dir, depth) => {
    if (hits.length >= LIMITS.grepHits || scanned >= LIMITS.grepScanBytes || depth > 12) return;
    let ents; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { readErrors += 1; return; }
    for (const e of ents) {
      if (hits.length >= LIMITS.grepHits) return;
      if (scanned >= LIMITS.grepScanBytes) { budgetOut = true; return; }
      if (e.name === 'node_modules') continue;
      const fp = path.join(dir, e.name);
      // 2026-11-25 修（P1）：grep 遍历同样要挡审批票据目录（与 resolveSafe 同判据）
      const relHere = path.relative(rootFor(kind, ctx), fp).replace(/\\/g, '/');
      if (isForbiddenInternalRel(relHere)) continue;
      if (e.isDirectory()) { walk(fp, depth + 1); continue; }
      if (!spec.ext.test(e.name)) continue;
      if (filterCompiled && !wildcardMatch(e.name, filterCompiled.pattern)) continue;
      // 2026-11-25 补（P3）：statSync/readFileSync 都会跟随符号链接，白名单
      //   目录里的链接（如 evil.log → ../../config.json）必须 realpath 后仍在
      //   白名单内，否则会把外部文件内容 grep 出来。
      if (!realpathWithin(fp, roots)) continue;
      let st; try { st = fs.statSync(fp); } catch { readErrors += 1; continue; }
      if (st.size > 2 * 1024 * 1024) { skippedBig++; continue; }   // 单文件超 2MB 跳过（并记账）
      let text; try { text = fs.readFileSync(fp, 'utf8'); } catch { readErrors += 1; continue; }
      scanned += st.size;
      filesScanned++;
      const rel = path.relative(rootFor(kind, ctx), fp).replace(/\\/g, '/');
      const lines = text.split('\n');
      const scanLines = new Array(lines.length);
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (line.length > 20000) {
          longLinesTruncated++;
          scanLines[i] = line.slice(0, 20000);
        } else {
          scanLines[i] = line;
        }
      }
      const remaining = TIME_BUDGET_MS - (Date.now() - startedAt);
      if (remaining <= 0) { timeOut = true; return; }
      let matched;
      try {
        // 真正的兜底：匹配在 vm 里跑，超时由 watchdog 中断 —— 静态判据/探针漏掉的
        // 未知形态也只能拖到预算上限，不会冻住主进程。异常一律按“扫描未完成”处理。
        matched = matchLinesBounded(re, scanLines, LIMITS.grepHits - hits.length, remaining);
      } catch {
        timeOut = true;
        return;
      }
      for (const i of matched.indexes) {
        hits.push(`${rel}:${i + 1}: ${lines[i].trim().slice(0, 200)}`);
        if (hits.length >= LIMITS.grepHits) break;
      }
      if (matched.timedOut) { timeOut = true; return; }
    }
  };
  for (const r of roots) { if (fs.existsSync(r)) walk(r, 0); }
  // ── 扫描范围必须如实报告 ──
  // 为什么重要：日志里"没有匹配"可能是真没有，也可能是**没扫到**（预算耗尽/单文件太大跳过）。
  // 早期版本两者返回一模一样的 `没有匹配「xxx」的内容`，模型无法分辨，会当成"确认不存在"，
  // 于是得出一个看起来很确定、其实是"我没看完"的结论。诊断工具最不该犯这种错。
  const notes = [];
  if (hits.length >= LIMITS.grepHits) notes.push(`已达 ${LIMITS.grepHits} 条命中上限，请缩小 pattern`);
  if (budgetOut) notes.push(`扫描预算 ${(LIMITS.grepScanBytes / 1024 / 1024).toFixed(0)}MB 已耗尽，**后面的文件没扫**`);
  if (timeOut) notes.push(`扫描超时（${TIME_BUDGET_MS / 1000}s 墙钟预算用尽，通常是正则回溯太慢），**后面的文件没扫** —— 建议换更简单的 pattern`);
  if (skippedBig) notes.push(`${skippedBig} 个超过 2MB 的文件被跳过`);
  if (readErrors) notes.push(`${readErrors} 个目录/文件读取失败，**内容未扫描**`);
  if (longLinesTruncated) notes.push(`${longLinesTruncated} 行超过 20000 字符，只匹配了前段`);
  const scope = `（已扫 ${filesScanned} 个文件 / ${(scanned / 1024 / 1024).toFixed(1)}MB）`;
  const note = notes.length ? `\n⚠️ ${notes.join('；')} —— 结果可能不完整。` : '';
  return {
    content: hits.length
      ? `${hits.length} 条命中 ${scope}：\n${hits.join('\n')}${note}`
      : `没有匹配「${pattern}」的内容 ${scope}${note || '（扫描完整）'}`
  };
}

/** 列出可用日志文件（含大小与日期）。 */
export function listLogsTool(ctx, _args) {
  const dir = logsDir(ctx);
  let ents;
  try { ents = fs.readdirSync(dir); } catch { return { content: '（还没有日志文件）' }; }
  const rows = [];
  for (const n of ents) {
    if (!/\.log$/i.test(n)) continue;
    try {
      const st = fs.statSync(path.join(dir, n));
      rows.push(`${n}  ${(st.size / 1024).toFixed(1)}KB  最后修改 ${new Date(st.mtimeMs).toISOString().slice(0, 19).replace('T', ' ')}`);
    } catch { /* */ }
  }
  rows.sort().reverse();   // 新的在前
  return { content: rows.length ? `${rows.length} 个日志文件（新的在前）：\n${rows.join('\n')}` : '（还没有日志文件）' };
}

/** 取某日志的最后 N 行（最常用的"最近报什么错"）。 */
export function tailLogTool(ctx, args) {
  const name = String(args.name || '').trim();
  const n = Math.max(1, Math.min(Number(args.lines) || 80, 500));
  let abs;
  if (name) {
    const r = resolveDataPath(`logs/${name}`, 'logs', ctx);
    if (!r.ok) return { content: `读取失败：${r.error}`, isError: true };
    abs = r.abs;
  } else {
    // 不指定就用最新那个
    const dir = logsDir(ctx);
    let ents; try { ents = fs.readdirSync(dir).filter((f) => /\.log$/i.test(f)).sort(); }
    catch { return { content: '（没有日志文件）', isError: true }; }
    if (!ents.length) return { content: '（没有日志文件）', isError: true };
    abs = path.join(dir, ents[ents.length - 1]);
    // 2026-11-25 补（P3）：不传 name 时取到的"最新日志"若是符号链接，
    //   readFileSync 会跟随它读到 logs/ 之外。与 resolveDataPath(:117-123) 同口径收口。
    const real = realpathWithin(abs, [dir]);
    if (!real) return { content: '读取失败：最新日志解析到 logs/ 之外（疑似符号链接），已拒绝', isError: true };
    abs = real;
  }
  // 2026-11-26 终审（P2）：旧实现无条件 readFileSync 整份日志，再 split('\n')。
  //   logger 允许单文件长到 256MB，一次同步读取会顶爆主进程内存并长时间阻塞；
  //   而返回值本来就只有 60KB。这里与 readFileTool 同口径：超过 4MB 只读尾部窗口
  //   （最多 500 行，4MB 远够），内存峰值与耗时都变成常量级。
  let text;
  let windowedSize = 0;
  try {
    const st = fs.statSync(abs);
    const WIN = 4 * 1024 * 1024;
    if (st.size > WIN) {
      windowedSize = st.size;
      const fd = fs.openSync(abs, 'r');
      try {
        const buf = Buffer.alloc(WIN);
        const bytes = fs.readSync(fd, buf, 0, WIN, st.size - WIN);
        // 起点可能落在多字节 UTF-8 字符中间，丢掉开头残缺的后续字节。
        let skip = 0;
        while (skip < 3 && skip < bytes && (buf[skip] & 0xc0) === 0x80) skip++;
        text = buf.toString('utf8', skip, bytes);
      } finally { fs.closeSync(fd); }
      // 窗口起点通常落在某行中间，丢掉这段残缺的半行。
      const nl = text.indexOf('\n');
      if (nl >= 0) text = text.slice(nl + 1);
    } else {
      text = fs.readFileSync(abs, 'utf8');
    }
  } catch (e) { return { content: `读取失败：${e.message}`, isError: true }; }
  const lines = text.split('\n');
  const start = Math.max(0, lines.length - n);
  const tail = lines.slice(start).join('\n');
  // 2026-11-25 修（P3）：旧实现用 String.slice 按 UTF-16 码元截断，
  // 中文日志每字符 3 字节，实际返回可达声明上限的 3 倍。改为按字节截断，
  // 且从第一个完整字符开始（避免切断多字节序列产生乱码）。
  const windowNote = windowedSize
    ? `（文件 ${Math.round(windowedSize / 1024 / 1024)}MB，仅统计最后 4MB）`
    : '';
  const headInfo = `${path.basename(abs)} 最后 ${lines.length - start} 行（共 ${lines.length} 行）${windowNote}：\n`;
  const budget = Math.max(0, LIMITS.readFileBytes - Buffer.byteLength(headInfo, 'utf8'));
  let tailBuf = Buffer.from(tail, 'utf8');
  if (tailBuf.length > budget) {
    tailBuf = tailBuf.subarray(tailBuf.length - budget);
    let skip = 0;
    while (skip < 3 && skip < tailBuf.length && (tailBuf[skip] & 0xc0) === 0x80) skip++;
    tailBuf = tailBuf.subarray(skip);
  }
  return { content: headInfo + tailBuf.toString('utf8') };
}

/** 工具清单（给模型看的 schema + 给 harness 用的执行器）。 */
export const DOCTOR_TOOLS = [
  {
    id: 'doctor_read_file',
    name: '读文件',
    description: '读取项目内的一个文件（带行号）。kind=code 读 src/ui/plugins/skills 下的源码；kind=logs 读日志文件（path 传文件名）；kind=data 读 plugin-data 下的数据。超过上限会自动只返回尾部。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '相对项目根的路径，如 src/harness/doctor/scan.js' },
        kind: { type: 'string', enum: ['code', 'logs', 'data'], description: '默认 code' },
        from_line: { type: 'number', description: '起始行（可选）' },
        to_line: { type: 'number', description: '结束行（可选）' }
      },
      required: ['path']
    },
    execute: readFileTool
  },
  {
    id: 'doctor_list_files',
    name: '列目录',
    description: '列出一个目录下的子目录与文件（含大小）。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '相对路径，如 plugins/ 或 logs' },
        kind: { type: 'string', enum: ['code', 'logs', 'data'], description: '默认 code' }
      },
      required: ['path']
    },
    execute: listFilesTool
  },
  {
    id: 'doctor_find_files',
    name: '按名找文件',
    description: '按文件名通配符查找（如 *.js、bili*）。只匹配文件名，不搜内容。',
    parameters: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: '通配模式，如 *.js' },
        kind: { type: 'string', enum: ['code', 'logs', 'data'], description: '默认 code' }
      },
      required: ['pattern']
    },
    execute: findFilesTool
  },
  {
    id: 'doctor_grep',
    name: '搜索内容',
    description: '在文件内容里搜正则，返回 file:line: 文本。适合"哪里抛了这个错""谁调用了这个函数"。',
    parameters: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: '正则，如 unhandledRejection' },
        kind: { type: 'string', enum: ['code', 'logs', 'data'], description: '默认 code' },
        filter: { type: 'string', description: '只搜匹配该通配的**文件名**（可选），如 *.js' }
      },
      required: ['pattern']
    },
    execute: grepTool
  },
  {
    id: 'doctor_list_logs',
    name: '列日志文件',
    description: '列出所有日志文件（含大小与最后修改时间，新的在前）。排查"最近"的问题先调这个。',
    parameters: { type: 'object', properties: {} },
    execute: listLogsTool
  },
  {
    id: 'doctor_tail_log',
    name: '看日志尾部',
    description: '取某个日志文件的最后 N 行。不传 name 就用最新那个日志。排查报错时最常用。',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: '日志文件名（如 qq-agent-2026-09-27.log）；不传用最新的' },
        lines: { type: 'number', description: '行数，默认 80，上限 500' }
      }
    },
    execute: tailLogTool
  }
];

/** 转成 OpenAI function 定义。 */
export function toOpenAiTools(defs = DOCTOR_TOOLS) {
  return defs.map((d) => ({
    type: 'function',
    function: { name: d.id, description: d.description, parameters: d.parameters }
  }));
}

/** 按 id 找定义并执行（容错 JSON 参数）。 */
export async function runDoctorTool(name, argsJson, ctx) {
  const def = DOCTOR_TOOLS.find((d) => d.id === name);
  if (!def) return { content: `未知工具：${name}`, isError: true };
  let args = {};
  try { args = typeof argsJson === 'string' ? JSON.parse(argsJson || '{}') : (argsJson || {}); }
  catch { return { content: `参数不是合法 JSON：${String(argsJson).slice(0, 160)}`, isError: true }; }
  try {
    const r = await def.execute(ctx, args);
    return r && typeof r === 'object' ? r : { content: String(r) };
  } catch (e) {
    return { content: `工具执行异常：${e?.message ?? e}`, isError: true };
  }
}
