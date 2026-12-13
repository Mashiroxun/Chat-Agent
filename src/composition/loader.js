// 启动组合加载器（0.4.9.2 引入）
//
// 扫描 APP_ROOT/overrides/<层目录>/composition.json，按 order 升序叠加，
// 返回一张组件表交给 createApp({ components })。不修改任何出厂源码即可替换实现。
//
// 清单格式（对齐 0.5，但只支持 replace —— 洛版的组件是类实例，
// 包装单个方法请在自己的工厂里做，本加载器不提供 wrap 语义）：
//
//   {
//     "version": 1,
//     "id": "my-setup",
//     "order": 20,
//     "enabled": true,
//     "components": {
//       "core.prompt.system": { "module": "./impl.mjs", "export": "systemPrompt" },
//       "data.messages": "./store.mjs"            // 简写 = 默认导出
//     }
//   }
//
// 安全边界：路径必须落在本层目录内、不接受绝对路径 / 目录穿越 / 符号链接；
// 模块只接受 .js/.mjs/.cjs；导出必须是函数。任何一条不满足都明确抛错，不静默降级。
// 注意：启动组合是原生代码，信任等级等同于直接改源码。

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { listComponentKeys } from './factories.js';
import { finiteOr } from '../util.js';
import { scrubComments } from '../comment-strip.js';
import { stripStringLiterals } from '../deobfuscate.js';

/**
 * 已知组件键（用于拒绝层清单里的拼写错误，见 loadComposition）。
 *
 * 工厂表只覆盖 createApp 直接 new 的 9 个实例；Orchestrator / Sender / app.js
 * 还会直接从 components 取一批**策略键**（core.prompt.*、llm.*、runtime.* 等）。
 * 旧实现只用 listComponentKeys()，于是官方示例里的 core.prompt.system 会被
 * 误报成"不在内置表里、没人取用"（2026-12-06 实测）。这里把实际消费点补齐。
 */
const EXTRA_COMPONENT_KEYS = [
  // app.js 直接消费
  'runtime.config', 'runtime.plugins', 'runtime.fetch', 'runtime.logger',
  'llm.target', 'core.prompt.pastState', 'core.prompt.anchor',
  'core.events', 'core.media.forward', 'console.routes', 'app.quit',
  // orchestrator policy
  'core.prompt.system', 'core.prompt.user', 'core.prompt.persona',
  'core.wake.resolve', 'core.reply.rescue', 'core.session.retryable',
  'llm.complete', 'core.tools.bundle', 'core.tools.parseInline',
  'core.memory.consolidate',
  // sender 文本策略
  'core.text.plain', 'core.text.split',
];
const KNOWN_COMPONENT_KEYS = [...new Set([...listComponentKeys(), ...EXTRA_COMPONENT_KEYS])];

const MAX_LAYERS = 64;
const MAX_MANIFEST_BYTES = 64 * 1024;
const MODULE_EXT = new Set(['.js', '.mjs', '.cjs']);
const LAYER_ID = /^[A-Za-z0-9_-]{1,64}$/;

function isInside(parent, child) {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel));
}

/** 逐段检查符号链接，防止启动后换目录绕过范围。 */
function safeFilePath(layerDir, relative) {
  if (typeof relative !== 'string' || !relative || relative.length > 512) return null;
  if (path.isAbsolute(relative) || /[\\%:\x00-\x1f?#]/.test(relative)) return null;
  if (relative.split('/').some((part) => !part || part === '.' || part === '..')) return null;
  let current = layerDir;
  try {
    for (const part of relative.split('/')) {
      current = path.join(current, part);
      if (fs.lstatSync(current).isSymbolicLink()) return null;
    }
    if (!isInside(layerDir, current)) return null;
    if (!fs.statSync(current).isFile()) return null;
    return current;
  } catch {
    return null;
  }
}

function readManifest(layerDir) {
  const file = path.join(layerDir, 'composition.json');
  let raw;
  try {
    const stat = fs.lstatSync(file);
    if (stat.isSymbolicLink() || !stat.isFile()) throw new Error('composition.json 不是普通文件');
    if (stat.size > MAX_MANIFEST_BYTES) throw new Error('composition.json 超过 64 KiB');
    raw = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return null;   // 没有清单 = 不是一层，跳过
    throw error;
  }
  const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;   // 允许 BOM
  let manifest;
  try {
    manifest = JSON.parse(text);
  } catch (error) {
    throw new Error(`composition.json 不是合法 JSON：${error.message}`);
  }
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new Error('composition.json 必须是对象');
  }
  if (manifest.version !== 1) {
    throw new Error(`不支持的清单版本 ${JSON.stringify(manifest.version)}（当前只接受 1）`);
  }
  if (typeof manifest.id !== 'string' || !LAYER_ID.test(manifest.id)) {
    throw new Error('清单 id 缺失或非法（只允许字母数字下划线短横线，1-64 字符）');
  }
  return manifest;
}

/**
 * 加载所有启用的覆盖层。
 *
 * @param {object} options
 * @param {string} options.appRoot 应用根目录（含 overrides/）
 * @param {Function} [options.log]
 * @param {Function} [options.warn] 层加载失败时的报告出口（默认同 log）
 * @returns {Promise<{components: Record<string, Function>, layers: Array, errors: Array}>}
 */
// ── 能力审计（0.4.9.3）───────────────────────────────────────────────────
//
// 层是原生 ESM，理论上能 import 任何东西。**真正的隔离**（层拿不到 process、
// 拿不到 Electron API）只能靠 worker_threads 或子进程，那需要重写层规范 ——
// 层就不能再"返回一个函数对象"了。这里做的是能做实的那一层：
// 读源码提取 import 说明符，比对清单里的 permissions，未声明就拒绝加载。
//
// 挡得住：import fs from 'node:fs'、await import('child_process')、
//         export ... from 'node:net' 这类直接写法。
// 挡不住：await import('child' + 'process')、process.binding()、eval 拼字符串。
// 定位是「显式声明 + 防误用」，不是防蓄意攻击。README 里写明，别让人误解。
const CAPABILITY_BY_MODULE = new Map([
  ['node:child_process', 'proc.spawn'],
  ['child_process', 'proc.spawn'],
  ['node:worker_threads', 'proc.worker'],
  ['worker_threads', 'proc.worker'],
  ['node:vm', 'code.vm'],
  ['vm', 'code.vm'],
  ['node:net', 'net.socket'],
  ['net', 'net.socket'],
  ['node:dgram', 'net.udp'],
  ['dgram', 'net.udp'],
  ['node:http', 'net.http'],
  ['http', 'net.http'],
  ['node:https', 'net.http'],
  ['https', 'net.http'],
  // ⚠️ 2026-11-18 修（P1-2）：createRequire 是**不经 import 拿模块**的唯一入口。
  //   原表缺它，于是 `import { createRequire } from 'node:module'` + `require('child_process')`
  //   能绕过整套能力声明（gate.js 的黑名单里 module 是有的，两张表本意同源却不同步）。
  ['node:module', 'proc.require'],
  ['module', 'proc.require'],
]);

const FS_MODULES = new Set(['node:fs', 'fs', 'node:fs/promises', 'fs/promises']);
// 只用来判断"这个文件有没有写盘动作"，命中就把 fs.write 也算进需求里。
const FS_WRITE_HINT = /\b(writeFileSync|writeFile|appendFileSync|appendFile|unlinkSync|unlink|rmSync|rmdirSync|mkdirSync|mkdir|renameSync|rename|copyFileSync|copyFile|chmodSync|chmod|createWriteStream|truncateSync|truncate)\s*\(/;

/**
 * 从源码里提取它需要的能力。导出是为了能单独测。
 * @param {string} source
 * @returns {Set<string>}
 */
export function scanCapabilities(source) {
  const found = new Set();
  const specs = [];
  // 2026-12-06：先剥注释再扫。否则 `// import('node:fs')` 或
  // `import/*x*/('node:' + 'fs')` 会让下面的动态说明符正则失明/误报。
  // 这里不能 collapse：下面要用 noStrings 的**同下标**判断某个匹配是否落在
  // 字符串/正则字面量里（stripStringLiterals 保持长度）。
  const code = scrubComments(String(source ?? ''));
  // 全局能力检查只看代码（字符串里的 "fetch(" 只是提示文案，不是调用）。
  const noStrings = stripStringLiterals(code);
  const collect = (re, group = 1) => {
    for (const m of code.matchAll(re)) {
      // 2026-12-06 回归复查：提示词/说明字符串里出现 `import('node:fs')` 只是文案。
      // 匹配起点在 noStrings 里已被抹成空格/换行 → 不是真正的代码，跳过。
      // 真正的静态 import 在 noStrings 里仍是 `import...`，不受影响。
      const at = noStrings[m.index];
      if (at === ' ' || at === '\n' || at === '\r') continue;
      specs.push(m[group]);
    }
  };
  // 2026-11-26 修（P2）：静态 import/export 原用 `\s+`（强制空白），但 ESM 合法
  // 写法 `import{readFileSync}from'node:fs'` / `export{writeFileSync}from'node:fs'` 无空格，
  // 实测绕过能力闸（needed 为空 → 未声明 fs.read 也放行）。与 plugin-loader.js 的
  // DANGEROUS_MODULE_RE 同口径改为 `\s*`；动态 import / require 分支本就是 `\s*`。
  // 2026-11-26 终审（P3）：说明符引号原来只认 ' 和 "，`import(`node:fs`)` 这种
  // 反引号静态写法抽不到；现在统一接受三种引号，含 ${} 的模板串按“无法静态判定”
  // fail-closed（见下方 code.dynamic-specifier）。
  collect(/\bimport\s*(?:[^'"`]*?\bfrom\s*)?(['"`])([^'"`\r\n]+)\1/g, 2);   // import x from 'm'
  collect(/\bimport\s*\(\s*(['"`])([^'"`\r\n]+)\1\s*\)/g, 2);              // await import('m')
  collect(/\bexport\s*[^'"`]*?\bfrom\s*(['"`])([^'"`\r\n]+)\1/g, 2);        // export ... from 'm'
  collect(/\brequire\s*\(\s*(['"`])([^'"`\r\n]+)\1\s*\)/g, 2);             // require('m') / createRequire 之后

  for (const spec of specs) {
    // 拼不出静态目标（`import(`${x}`)`）或走包内映射/协议说明符（#alias、file:、data:）：
    // 我们无法确定它最终加载什么，按“未知能力”拒绝，而不是当作没写 import。
    if (spec.includes('${') || /^(?:#|file:|data:|blob:)/i.test(spec)) {
      found.add('code.dynamic-specifier');
      continue;
    }
    const cap = CAPABILITY_BY_MODULE.get(spec);
    if (cap) found.add(cap);
    if (FS_MODULES.has(spec)) {
      found.add('fs.read');
      if (FS_WRITE_HINT.test(code)) found.add('fs.write');
    }
  }
  // 2026-12-06（INV-4）：拼接 / 变量 / 函数返回等非字面量说明符也按未知能力拒绝。
  // 旧实现只从上面四条静态正则里取说明符，`import('node:' + 'fs')` 一个都抽不到 →
  // needed 为空 → 空 permissions 的覆盖层也能读文件（实测）。
  //
  // 2026-12-06 回归复查：必须在**去掉字符串内容**的文本上判，不能在 code 上判 ——
  // 覆盖层常把提示词写成普通字符串，里面出现 `import(` 只是文案，不是调用。
  // noStrings 里静态字面量只剩 `import(   )`（括号内为空），动态写法会留下标识符、
  // `+` 或模板插值的 `${`；因此只需看括号后第一个有效字符是不是字面量/右括号。
  if (/\b(?:import|require)\s*\(\s*(?!['"`\s)])/.test(noStrings)) {
    found.add('code.dynamic-specifier');
  }
  // 全局 fetch / WebSocket 是不需要 import 的网络能力；与 plugin-loader 的
  // FETCH_BYPASS_RE 同口径，但覆盖层这边以前完全没查。
  if (/(?:^|[^\w$.])(?:fetch|WebSocket)\s*\(|(?:globalThis|global|window|self)\s*\.\s*(?:fetch|WebSocket)\b/.test(noStrings)) {
    found.add('net.fetch');
  }
  if (/\bprocess\s*\.\s*env\b|\bprocess\s*\[\s*['"]env['"]\s*\]/.test(noStrings)) found.add('process.env');
  if (/\bprocess\s*\.\s*(?:exit|abort|kill)\s*\(|\bprocess\s*\[\s*['"](?:exit|abort|kill)['"]\s*\]\s*\(/.test(noStrings)) {
    found.add('process.exit');
  }
  if (/\bprocess\.binding\s*\(/.test(code)) found.add('proc.binding');
  if (/\bnew\s+Function\s*\(|\beval\s*\(/.test(code)) found.add('code.eval');
  return found;
}

/** 读文件 → 审计 → 返回未声明的能力。 */
// 2026-11-18：按文件路径缓存 —— 一个文件导出多个组件时原来会被重复读盘 + 重扫。
const auditCache = new Map();
function auditFile(file, declared) {
  const cacheKey = `${file}\u0000${[...declared].sort().join(',')}`;
  if (auditCache.has(cacheKey)) return auditCache.get(cacheKey);
  let source;
  try {
    source = fs.readFileSync(file, 'utf8');
  } catch (error) {
    const r = { error: `无法读取源码做能力审计：${error.message}`, undeclared: [] };
    auditCache.set(cacheKey, r);
    return r;
  }
  const needed = scanCapabilities(source);
  const r = { error: null, undeclared: [...needed].filter((cap) => !declared.has(cap)) };
  auditCache.set(cacheKey, r);
  return r;
}

/**
 * 审计**整个层目录**（2026-11-18 修，P1-2）。
 *
 * 原实现只审计清单里 `module` 指向的那一个文件：`impl.mjs` 里 `import './helper.mjs'`，
 * 把敏感 import 放进 helper 就完全绕过（连"拼接字符串"都不需要）。
 * 这里把层目录下所有 .js/.mjs/.cjs 都过一遍（跳过 node_modules，限深度与文件数）。
 * @returns {string[]} 未声明的能力
 */
function auditLayerDir(layerDir, declared) {
  const undeclared = new Set();
  let scanned = 0;
  let truncated = false;
  const walk = (dir, depth) => {
    if (depth > 4) { truncated = true; return; }
    let ents;
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { truncated = true; return; }
    for (const e of ents) {
      if (scanned > 300) { truncated = true; return; }
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        // 2026-11-26 外部审查（P3）：不再跳过 node_modules —— 层入口可以
        // `import './node_modules/dep/evil.mjs'`，那个文件会被真实执行却逃过审计。
        // .git 仍跳过（不是可执行代码，且可能很大）。
        if (e.name !== '.git') walk(p, depth + 1);
        continue;
      }
      if (!/\.(js|mjs|cjs)$/i.test(e.name)) continue;
      scanned += 1;
      const a = auditFile(p, declared);
      if (a.error) { truncated = true; continue; }   // 读不出 = 审计未完成 = 拒绝
      for (const cap of a.undeclared) undeclared.add(cap);
    }
  };
  walk(layerDir, 0);
  return { undeclared: [...undeclared], truncated };
}

export async function loadComposition({ appRoot, log = console.log, warn = null } = {}) {
  const report = { components: {}, layers: [], errors: [] };
  if (typeof appRoot !== 'string' || !appRoot) return report;
  const root = path.join(appRoot, 'overrides');
  let entries;
  try {
    const stat = fs.lstatSync(root);
    if (stat.isSymbolicLink() || !stat.isDirectory()) return report;
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return report;   // 没有 overrides/ = 没有层，正常
  }

  const layers = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    const layerDir = path.join(root, entry.name);
    try {
      const manifest = readManifest(layerDir);
      if (!manifest) continue;
      if (manifest.enabled === false) {
        report.layers.push({ dir: entry.name, id: manifest.id, order: finiteOr(manifest.order, 100), enabled: false });
        continue;
      }
      // 2026-11-28 修（审查 P3）：显式 order: 0 被 `|| 100` 吞成 100（0 是"升序
      // 叠加"语义下合法的最高优先级）；且禁用层分支用的是原始 manifest.order ?? 100，
      // 两条路径对同一字段归一化不一致。统一走 finiteOr：null/空串回落 100。
      layers.push({
        dir: entry.name, layerDir, manifest,
        order: finiteOr(manifest.order, 100)
      });
    } catch (error) {
      report.errors.push({ dir: entry.name, error: `清单无效：${error.message}` });
    }
  }

  if (layers.length > MAX_LAYERS) {
    throw new Error(`启用层数 ${layers.length} 超过上限 ${MAX_LAYERS}`);
  }
  // 相同 order 按目录名字符序，保证结果稳定。
  layers.sort((a, b) => (a.order - b.order) || a.dir.localeCompare(b.dir));

  const seen = new Set();
  for (const { dir, layerDir, manifest, order } of layers) {
    if (seen.has(manifest.id)) {
      report.errors.push({ dir, error: `层 id 重复：${manifest.id}` });
      continue;
    }
    seen.add(manifest.id);

    const decls = manifest.components ?? {};
    if (typeof decls !== 'object' || Array.isArray(decls)) {
      report.errors.push({ dir, error: 'components 必须是对象' });
      continue;
    }

    const applied = [];
    // 2026-12-06 修（INV-6）：按层 staging，全部组件成功后才 commit。
    // 旧实现每成功一个就写 report.components；后面的组件失败只 push error，
    // 于是"层启用 = true + 只覆盖一半组件"的半初始化状态会进入 createApp。
    const staged = new Map();
    let layerFailed = false;
    // 2026-11-18 修（P1-2）：能力审计改为**整层目录**，不再只看入口文件。
    const declared = new Set(Array.isArray(manifest.permissions) ? manifest.permissions : []);
    const auditAll = auditLayerDir(layerDir, declared);
    if (auditAll.truncated) {
      report.errors.push({
        dir,
        error: '能力审计未完成（文件过多、嵌套太深或部分文件读不出来）—— 按不可信拒绝加载',
      });
      continue;
    }
    const undeclaredAll = auditAll.undeclared;
    if (undeclaredAll.length) {
      report.errors.push({
        dir,
        error: `未声明能力：${undeclaredAll.join('、')} —— 在 composition.json 的 permissions 里声明后才允许加载`,
      });
      continue;
    }
    for (const [key, decl] of Object.entries(decls)) {
      const spec = typeof decl === 'string' ? { module: decl } : decl;
      if (!spec || typeof spec !== 'object' || typeof spec.module !== 'string') {
        report.errors.push({ dir, key, error: '组件声明必须是路径字符串或 { module, export }' });
        layerFailed = true;
        break;
      }
      const keyKnown = KNOWN_COMPONENT_KEYS.includes(key);
      const file = safeFilePath(layerDir, spec.module.replace(/^\.\//, ''));
      if (!file) {
        report.errors.push({ dir, key, error: `模块路径非法或不存在：${spec.module}` });
        layerFailed = true;
        break;
      }
      if (!MODULE_EXT.has(path.extname(file).toLowerCase())) {
        report.errors.push({ dir, key, error: `模块必须是 .js/.mjs/.cjs：${spec.module}` });
        layerFailed = true;
        break;
      }
      // 能力审计：未声明的敏感模块直接拒绝加载，不做"警告后放行"。
      const audit = auditFile(file, declared);
      if (audit.error) {
        report.errors.push({ dir, key, error: audit.error });
        layerFailed = true;
        break;
      }
      if (audit.undeclared.length) {
        report.errors.push({
          dir,
          key,
          error: `未声明能力：${audit.undeclared.join('、')} —— 在 composition.json 的 permissions 里声明后才允许加载`,
        });
        layerFailed = true;
        break;
      }
      try {
        const mod = await import(pathToFileURL(file).href);
        const name = typeof spec.export === 'string' && spec.export ? spec.export : 'default';
        const impl = mod[name];
        if (typeof impl !== 'function') {
          report.errors.push({ dir, key, error: `导出 ${name} 不是函数` });
          layerFailed = true;
          break;
        }
        staged.set(key, impl);
        applied.push(key);
        // 2026-11-18 修（P2）：未知组件键原来被静默接受 —— 层报"已加载"、实际没有任何
        // 代码会取用它（composite 层最需要避免的"静默降级"）。不阻断加载（允许自定义键），
        // 但要在报告和日志里明确说出来。
        if (!keyKnown) {
          if (!Array.isArray(report.warnings)) report.warnings = [];
          report.warnings.push({ dir, key, warning: `组件键 ${key} 不在内置表里（拼写错误？该层仍会加载，但没人取用它）` });
          log?.(`[composition] ⚠️ 未知组件键 ${key}（${dir}）—— 该层不会生效`);
        }
      } catch (error) {
        report.errors.push({ dir, key, error: `模块加载失败：${error.message}` });
        layerFailed = true;
        break;
      }
    }
    if (layerFailed) {
      // 整层丢弃：已经 import 的模块可能有副作用，但至少不把半套组件交给 createApp。
      report.layers.push({ dir, id: manifest.id, order, enabled: false, failed: true, components: [] });
      log?.(`[composition] ❌ 层 ${manifest.id}（${dir}）未完整加载，整层已丢弃`);
      continue;
    }
    for (const [key, impl] of staged) report.components[key] = impl;
    report.layers.push({ dir, id: manifest.id, order, enabled: true, components: applied });
    log?.(`[composition] 已加载层 ${manifest.id}（${dir}，order=${order}）：${applied.join(', ') || '无组件'}`);
  }

  for (const item of report.errors) {
    const message = `[composition] 层 ${item.dir}${item.key ? ` / ${item.key}` : ''} 加载失败：${item.error}`;
    if (typeof warn === 'function') warn(message);
    else log?.(message);
  }
  return report;
}
