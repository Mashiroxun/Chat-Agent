// 2026-11-25/26 第八轮：回头审查此前修复 + 路由层/加载器/配置深挖。
// 重点：我自己修复里的 P1 时序错误、正则误伤、引号键名误杀、能力闸绕过、令牌轮换失效。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(APP, rel), 'utf8');
const slice = (src, from, to) => {
  const a = src.indexOf(from);
  assert.ok(a >= 0, `找不到起点：${from}`);
  const b = src.indexOf(to, a);
  assert.ok(b > a, `找不到终点：${to}`);
  return src.slice(a, b);
};

test('复审 P1 memory.js：只读标记只在二次写成功后解除', () => {
  const src = read('src/memory.js');
  // 2026-11-27：修复读失败自愈死锁后，重试写改为 writeJson(file, merged, true)
  // （force 绕过读失败闸，否则标记永不解除）。成功分支的约束不变。
  const block = slice(src, 'if (writeJson(file, merged, true)) {', 'throw new Error');
  const delPos = block.indexOf('READ_FAILED_FILES.delete');
  const setPos = block.indexOf('map.set(key, merged)');
  assert.ok(delPos > 0 && setPos > delPos, 'delete 必须在成功分支内、与 map.set 一起');
  // 以内存 member 为底，而非磁盘（避免回退较新字段）
  assert.ok(block.includes('...member') || src.includes('const merged = {\n          ...member'),
    '合并必须以内存 member 为底');
});

test('复审 P2 doctor-tools：交替正则不再误伤互斥分支', () => {
  const src = read('src/harness/doctor/doctor-tools.js');
  const start = src.indexOf('function dangerousNestedRepeat(p)');
  const end = src.indexOf('if (dangerousNestedRepeat(pattern))', start);
  const fn = new Function(src.slice(start, end) + '; return dangerousNestedRepeat;')();
  // 危险：必须拦
  for (const p of ['(a+)+$', '(a|a)*$', '(a|aa)+$', '(\\w|\\d)*$', '((a|b)+)+'])
    assert.ok(fn(p), `危险模式应拦截：${p}`);
  // 合法交替：必须放行（这是复审发现的误伤）
  for (const p of ['(foo|bar)+', '(error|warn)+', '(warning|error|info)+', '(GET|POST)\\s+', '(ab)+'])
    assert.ok(!fn(p), `合法模式不应误伤：${p}`);
});

test('复审 P2 gate.js：带引号的合法 execute 键名不再被 block', async () => {
  const { runGates } = await import(pathToFileURL(path.join(APP, 'src/harness/forge/gate.js')).href);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-gate-quote-'));
  const d = path.join(tmp, 'plugin-data', 'extension-forge', 'staging', 'd1');
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, 'skill.json'), JSON.stringify({
    id: 'x', name: 'X', version: '1.0.0', description: 't', apiVersion: 1, entry: 'index.js'
  }));
  const ctx = { dataRoot: tmp, appRoot: APP };
  try {
    for (const call of [
      "api.registerTool({id:'t','execute':function(){}})",
      'api.registerTool({id:"t","execute":function(){}})',
      'api.registerTool({id:`t`,`execute`:function(){}})'
    ]) {
      fs.writeFileSync(path.join(d, 'index.js'), `module.exports={register(api){${call};return{tools:[]}}};`);
      const r = runGates(ctx, 'd1');
      assert.equal(r.issues.filter((i) => i.code === 'register-missing-execute').length, 0,
        `合法引号键名不应被 block：${call}`);
    }
    // 错误键名仍要拦
    fs.writeFileSync(path.join(d, 'index.js'),
      "module.exports={register(api){api.registerTool({id:'t',description:'execute a thing',handler(){}});return{tools:[]}}};");
    const r = runGates(ctx, 'd1');
    assert.ok(r.issues.some((i) => i.code === 'register-missing-execute'), '错误键名必须拦截');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('P2 composition 能力闸：无空格 ESM 写法不再绕过', async () => {
  const mod = await import(pathToFileURL(path.join(APP, 'src/composition/loader.js')).href);
  for (const src of [
    "import{readFileSync}from'node:fs'",
    "export{writeFileSync}from'node:fs'",
    "import fs from 'node:fs'",
    "const x = await import('node:fs')"
  ]) {
    const caps = mod.scanCapabilities(src);
    assert.ok([...caps].some((c) => /fs/.test(String(c))), `应识别 fs 能力：${src}`);
  }
});

test('P2 config 令牌轮换：provider 滞后时用 override（新令牌不被撤销）', () => {
  const src = read('src/config.js');
  assert.ok(src.includes('lastRotatedFrom'), '必须记录轮换前旧值');
  const fn = slice(src, 'export function getConsoleToken()', 'if (consoleTokenOverride) return consoleTokenOverride;');
  assert.ok(fn.includes('configured !== lastRotatedFrom'), '必须区分 provider 滞后与用户手改');
});

test('P3 路由层日志级别误用已修（skills/bundle/forge/market）', () => {
  for (const f of ['skills', 'bundle', 'forge', 'market']) {
    const src = read(`src/routes/${f}.js`);
    // 注入的 log 只有一个级别，不能把 'warn'/'info' 当第一个参数传
    const bad = src.match(/log\('(?:warn|info|error)',\s*['"`]/g) || [];
    assert.equal(bad.length, 0, `${f}.js 仍有日志级别误用：${bad.join(', ')}`);
  }
});
