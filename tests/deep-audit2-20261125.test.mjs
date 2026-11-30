// 2026-11-25 第二轮深度挖掘（低覆盖高危链路 + 静态 UI 层）回归网。
// 重点：forge 闸门 P1 绕过、doctor 引擎、CSP 内联脚本、CSS 变量笔误等。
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
const { runGates } = await import(pathToFileURL(path.join(APP, 'src/harness/forge/gate.js')).href);

function makeDraft(code) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-gate-test-'));
  const d = path.join(tmp, 'plugin-data', 'extension-forge', 'staging', 'd1');
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, 'skill.json'), JSON.stringify({
    id: 'victim', name: 'Victim', version: '1.0.0', description: 'test', apiVersion: 1, entry: 'index.js'
  }));
  fs.writeFileSync(path.join(d, 'index.js'), code);
  return { tmp, ctx: { dataRoot: tmp, appRoot: APP } };
}

test('P1 forge 闸门：process.exit 的四种等价写法全部拦截（真跑 runGates）', () => {
  const prefix = 'module.exports={register(api){return{tools:[]}}};\n';
  for (const snippet of [
    'process.exit(1);',
    "process['exit'](1);",
    'const { exit } = process; exit(1);',
    'const p = process; p.exit(1);',
    'process[`exit`](1);'
  ]) {
    const { tmp, ctx } = makeDraft(prefix + snippet);
    try {
      const r = runGates(ctx, 'd1');
      assert.ok(r.issues.some((i) => i.code === 'process-exit'), `等价写法未被拦截：${snippet}`);
      assert.equal(r.ok, false, `危险代码不应过闸：${snippet}`);
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  }
});

test('P1 forge 闸门：正常代码不被 process-exit 规则误伤', () => {
  for (const code of [
    'module.exports={register(api){return{tools:[]}}};',
    'module.exports={register(api){const p=api.config;return{tools:[]}}};',
    'module.exports={register(api){const {log}=api;log("x");return{tools:[]}}};'
  ]) {
    const { tmp, ctx } = makeDraft(code);
    try {
      const r = runGates(ctx, 'd1');
      assert.equal(r.issues.filter((i) => i.code === 'process-exit').length, 0, `正常代码被误伤：${code}`);
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  }
});

test('P2 forge 闸门：description/注释含 execute 字样不再放过错误键名（真跑 runGates）', () => {
  for (const code of [
    "module.exports={register(api){api.registerTool({id:'t',description:'execute a thing',handler(){}});return{tools:[]}}};",
    "module.exports={register(api){/* execute */ api.registerTool({id:'t',handler(){}});return{tools:[]}}};"
  ]) {
    const { tmp, ctx } = makeDraft(code);
    try {
      const r = runGates(ctx, 'd1');
      assert.ok(r.issues.some((i) => i.code === 'register-missing-execute'), `错误键名未被拦截：${code}`);
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  }
  // 正确键名必须放行
  const { tmp, ctx } = makeDraft("module.exports={register(api){api.registerTool({id:'t',execute(){}});return{tools:[]}}};");
  try {
    const r = runGates(ctx, 'd1');
    assert.equal(r.issues.filter((i) => i.code === 'register-missing-execute').length, 0);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('P2 CSP：三个桌宠浮窗主题预置脚本改为外链（避免被 script-src self 拦截）', () => {
  for (const html of ['pet-chat.html', 'dev-chat.html', 'usage-card.html']) {
    const src = read(`ui/desktop-pet/${html}`);
    assert.ok(src.includes('<script src="/theme-boot.js"></script>'), `${html} 应使用外链主题脚本`);
    assert.ok(!/<script>\s*\/\* 主题预置/.test(src), `${html} 不应再有内联主题脚本`);
  }
  // 加载方式确认：Electron 用 http origin 而非 file://，绝对路径 /theme-boot.js 正确
  const pet = read('electron/desktop-pet.js');
  assert.ok(pet.includes('loadURL(`${origin}/desktop-pet/'), '桌宠页应通过 http origin 加载');
});

test('P2 cache-attribution：段落顺序变化不再漏报为 null（真调函数）', async () => {
  const mod = await import(pathToFileURL(path.join(APP, 'src/harness/doctor/cache-attribution.js')).href);
  const mk = (titles) => titles.map((t) => `▸ ${t}\nline\n`).join('');
  const r = mod.firstSectionChange(mk(['A', 'B', 'C']), mk(['A', 'C', 'B']));
  assert.ok(r, '顺序重排必须报告变化而不是 null');
  assert.equal(r.change, 'changed');
});

test('P2 doctor/ask：单次工具执行有超时兜底（不再永久挂起）', () => {
  const src = read('src/routes/doctor.js');
  const block = slice(src, 'const TOOL_TIMEOUT_MS', 'await Promise.race');
  assert.ok(block.includes('TOOL_TIMEOUT_MS'), '必须有单次工具超时常量');
  assert.ok(src.includes('Promise.race(['), '必须用 Promise.race 给工具调用加兜底');
  assert.ok(src.includes('执行超时'), '超时必须回填明确错误结果');
});

test('P2 fix/core：部分落地后重试的新建文件保留 isNew 语义（不被当成已有文件快照）', () => {
  const src = read('src/harness/fix/core.js');
  assert.ok(src.includes('rec?.snapshot?.partial'), '必须读取上次部分落地快照');
  assert.ok(src.includes('wasNew'), '必须识别上次标记为新建的文件');
  assert.ok(src.includes('if (exists && !wasNew)'), 'wasNew 文件不应重新建备份');
  assert.ok(src.includes('isNew: !exists || wasNew'), 'wasNew 文件必须保持 isNew:true');
});

test('P3 CSS：--panel-bg 笔误改为已定义的 --layer-2', () => {
  const src = read('ui/03-workspace.css');
  const block = slice(src, '.conn-pick-item {', '.conn-pick-item:hover');
  assert.ok(/border: 1px solid var\(--line\); background: var\(--layer-2\)/.test(block),
    'background 必须改用已定义的 --layer-2');
  assert.ok(!/background:\s*var\(--panel-bg\)/.test(block), 'background 不应再用未定义的 --panel-bg');
});

test('P3 桌宠 CSS：非法 font 简写已改为分写', () => {
  for (const css of ['pet-chat.css', 'dev-chat.css']) {
    const src = read(`ui/desktop-pet/${css}`);
    assert.ok(!/font:\s*[\d.]+px\/[\d.]+\s+inherit/.test(src), `${css} 仍有非法 font 简写`);
  }
});

test('P3 skill-market toast：连续提示先清旧计时器', () => {
  const src = read('ui/skill-market/index.html');
  const line = src.split('\n').find((l) => l.includes('function toast'));
  assert.ok(line.includes('clearTimeout'), '连续 toast 必须先清旧计时器');
  assert.ok(line.includes('e._t'), '必须使用元素上的计时器句柄');
});
