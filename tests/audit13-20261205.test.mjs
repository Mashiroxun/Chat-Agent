// 2026-12-05 第十三轮审查修复回归（真实执行 + 源码契约）
//
//   ① [P2] 记忆成员文件「旧名 + 哈希名」共存 → 同一人重复行 + 旧印象对模型不可见
//   ② [P2] 会话删除/清空失败被吞 → 界面报成功、重启后条目复活
//   ③ [P3] 入站去重窗口用裸时钟减法（本文件只做源码契约：闭包内函数不可直连）
//   ④ [P3] capPromptToBudget 超预算且无【过去状态】段时静默放行
//   ⑤ [P3] forge 安装 check-then-write 竞态 → 改为原子占位（源码契约）
//   ⑥ [P3] fix 验证 overlay 复制失败被吞 → 假绿（源码契约）
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const imp = (rel) => pathToFileURL(path.join(APP, rel)).href;
const read = (rel) => fs.readFileSync(path.join(APP, rel), 'utf8');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-a13-'));
process.env.QQ_AGENT_DATA_DIR = TMP;
after(() => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ } });

const w = (p, o) => fs.writeFileSync(p, JSON.stringify(o));

test('① 记忆：旧名 + 哈希名共存 → 单条成员、印象并集、提示词不重复', async () => {
  const { shortHash } = await import(imp('src/member-filename.js'));
  const { MemoryStore } = await import(imp('src/memory.js'));
  const dir = path.join(TMP, 'memory', 'group_1');
  fs.mkdirSync(dir, { recursive: true });
  const name = 'apple banana';
  w(path.join(dir, '_n_apple_banana.json'), {
    userId: '', name, impressions: [{ content: '旧印象A', createdAt: 1 }], updatedAt: 1, lastConsolidatedAt: 0
  });
  w(path.join(dir, `_n_apple_banana_${shortHash(name)}.json`), {
    userId: '', name, impressions: [{ content: '导入印象B', createdAt: 2 }], updatedAt: 2, lastConsolidatedAt: 0
  });
  const mem = new MemoryStore();
  const ms = mem.members('group:1');
  assert.equal(ms.length, 1, '同一人两份文件只能出现一条记录');
  const texts = ms[0].impressions.map((e) => e.content).sort();
  assert.deepEqual(texts, ['导入印象B', '旧印象A'].sort(), '两份文件的印象都必须在');
  const prompt = mem.formatForPrompt('group:1');
  assert.equal((prompt.match(/旧印象A/g) || []).length, 1, '提示词不得重复注入');
  assert.equal((prompt.match(/导入印象B/g) || []).length, 1);

  // 追加走 canonical（哈希名）文件，且不新增成员行
  mem.append('group:1', 'memberImpression', '新印象C', { target: name });
  assert.equal(mem.members('group:1').length, 1, '追加后仍是一条');
  const hashed = JSON.parse(fs.readFileSync(path.join(dir, `_n_apple_banana_${shortHash(name)}.json`), 'utf8'));
  assert.ok(hashed.impressions.some((e) => e.content === '新印象C'), '追加必须写进 canonical 文件');
  assert.ok(!fs.existsSync(path.join(dir, '_n_apple_banana.json')),
    '写回成功后旧名副本必须清理，否则下次扫描会把它再并回来');
});

test('①b 记忆：仅旧名文件（升级路径）与「不同人同名清洗」不受影响', async () => {
  const { shortHash } = await import(imp('src/member-filename.js'));
  const { MemoryStore } = await import(imp('src/memory.js'));
  // 仅 legacy
  const d2 = path.join(TMP, 'memory', 'group_2');
  fs.mkdirSync(d2, { recursive: true });
  w(path.join(d2, '_n_小明.json'), { userId: '', name: '小明', impressions: [{ content: '只有旧文件', createdAt: 1 }], updatedAt: 1 });
  const m2 = new MemoryStore().members('group:2');
  assert.equal(m2.length, 1);
  assert.equal(m2[0].impressions[0].content, '只有旧文件');
  // 两个不同的人（清洗后同名）仍各自独立
  const d3 = path.join(TMP, 'memory', 'group_3');
  fs.mkdirSync(d3, { recursive: true });
  w(path.join(d3, '_n_a_b.json'), { userId: '', name: 'a_b', impressions: [{ content: 'A的印象', createdAt: 1 }], updatedAt: 1 });
  w(path.join(d3, `_n_a_b_${shortHash('a b')}.json`), { userId: '', name: 'a b', impressions: [{ content: 'B的印象', createdAt: 2 }], updatedAt: 2 });
  const m3 = new MemoryStore().members('group:3');
  assert.equal(m3.length, 2, '同名但不是同一身份（a_b / a b）不得合并');
  const all = m3.flatMap((m) => m.impressions.map((e) => e.content)).sort();
  assert.deepEqual(all, ['A的印象', 'B的印象'].sort());
});

test('①c 记忆：canonical 读不出来时不得绕过只读保护去覆盖它', async () => {
  const { shortHash } = await import(imp('src/member-filename.js'));
  const { MemoryStore } = await import(imp('src/memory.js'));
  const dir = path.join(TMP, 'memory', 'group_5');
  fs.mkdirSync(dir, { recursive: true });
  const name = 'locked guy';
  const canonical = path.join(dir, `_n_locked_guy_${shortHash(name)}.json`);
  // canonical 内容损坏（JSON 解析失败 → readJsonStrict 报错 → 必须登记只读保护）
  fs.writeFileSync(canonical, '{ 这不是合法 JSON', 'utf8');
  const before = fs.readFileSync(canonical, 'utf8');
  w(path.join(dir, '_n_locked_guy.json'), {
    userId: '', name, impressions: [{ content: '旧名里的印象', createdAt: 1 }], updatedAt: 1, lastConsolidatedAt: 0
  });

  const mem = new MemoryStore();
  mem.members('group:5');   // 触发扫描（canonical 读失败 → 该会话不缓存）
  assert.throws(
    () => mem.append('group:5', 'memberImpression', '新印象', { target: name }),
    /不可写|读取失败/,
    'canonical 读不出来时追加必须失败，不能静默覆盖'
  );
  assert.equal(fs.readFileSync(canonical, 'utf8'), before, '损坏的 canonical 必须原样保留');
});

test('①d 记忆：没有 name 字段的老文件按自身落键，不得并进 _n_unknown', async () => {
  const { MemoryStore } = await import(imp('src/memory.js'));
  const dir = path.join(TMP, 'memory', 'group_6');
  fs.mkdirSync(dir, { recursive: true });
  // 一个"别人的" unknown 条目（真实存在）
  w(path.join(dir, '_n_unknown.json'), {
    userId: '', name: '未知群友', impressions: [{ content: '不该被合并', createdAt: 1 }], updatedAt: 1
  });
  // 一个没有 name 字段的老文件
  w(path.join(dir, '_n_老王.json'), {
    userId: '', impressions: [{ content: '老王的印象', createdAt: 2 }], updatedAt: 2
  });
  const ms = new MemoryStore().members('group:6');
  assert.equal(ms.length, 2, '两个不同身份必须各自成条');
  const byContent = ms.map((m) => m.impressions.map((e) => e.content).join('|')).sort();
  assert.deepEqual(byContent, ['不该被合并', '老王的印象'].sort(), '无 name 文件不得并进 unknown');
});

test('①h 记忆：旧名文件里有本次未合并的内容时，追加不得删它', async () => {
  const { shortHash } = await import(imp('src/member-filename.js'));
  const { MemoryStore } = await import(imp('src/memory.js'));
  const dir = path.join(TMP, 'memory', 'group_10');
  fs.mkdirSync(dir, { recursive: true });
  const name = 'late guy';
  w(path.join(dir, `_n_late_guy_${shortHash(name)}.json`), {
    userId: '', name, impressions: [{ content: '已有', createdAt: 1 }], updatedAt: 1, lastConsolidatedAt: 0
  });
  const mem = new MemoryStore();
  mem.members('group:10');    // 先建缓存（此时旧名文件还不存在）
  // 外部在缓存建立后写入一份旧名文件（不走 invalidate 的极端情形）
  w(path.join(dir, '_n_late_guy.json'), {
    userId: '', name, impressions: [{ content: '外部新增，未进缓存', createdAt: 2 }], updatedAt: 2, lastConsolidatedAt: 0
  });
  mem.append('group:10', 'memberImpression', '第三条', { target: name });
  assert.ok(fs.existsSync(path.join(dir, '_n_late_guy.json')),
    '旧名文件含未合并内容时不得删除（否则那一条随之丢失）');
});

test('①f 记忆：删掉"只存在于旧名文件"的印象后，重启不得复活', async () => {
  const { shortHash } = await import(imp('src/member-filename.js'));
  const { MemoryStore } = await import(imp('src/memory.js'));
  const dir = path.join(TMP, 'memory', 'group_8');
  fs.mkdirSync(dir, { recursive: true });
  const name = 'revive guy';
  w(path.join(dir, `_n_revive_guy_${shortHash(name)}.json`), {
    userId: '', name, impressions: [{ content: '会留的', createdAt: 2 }], updatedAt: 2, lastConsolidatedAt: 0
  });
  w(path.join(dir, '_n_revive_guy.json'), {
    userId: '', name, impressions: [{ content: '要删掉的', createdAt: 1 }], updatedAt: 1, lastConsolidatedAt: 0
  });
  const mem = new MemoryStore();
  const r = mem.remove('group:8', 'memberImpression', { content: '要删掉的' });
  assert.equal(r.ok, true, '删除应成功');
  // 模拟重启：新实例重新扫描磁盘
  const after = new MemoryStore().members('group:8');
  const all = after.flatMap((m) => m.impressions.map((e) => e.content));
  assert.ok(!all.includes('要删掉的'), '被删的印象不得从旧名文件复活');
  assert.ok(all.includes('会留的'), '没删的必须保留');
});

test('①g 记忆：清理旧名副本不得误删"清洗后同名"的另一个人', async () => {
  const { shortHash } = await import(imp('src/member-filename.js'));
  const { MemoryStore } = await import(imp('src/memory.js'));
  const dir = path.join(TMP, 'memory', 'group_9');
  fs.mkdirSync(dir, { recursive: true });
  // A：安全名 a_b（文件 _n_a_b.json 就是他的 canonical）
  w(path.join(dir, '_n_a_b.json'), {
    userId: '', name: 'a_b', impressions: [{ content: 'A 的印象', createdAt: 1 }], updatedAt: 1, lastConsolidatedAt: 0
  });
  // B：a b（canonical 是带哈希的），旧名路径恰好也指向 _n_a_b.json
  w(path.join(dir, `_n_a_b_${shortHash('a b')}.json`), {
    userId: '', name: 'a b', impressions: [{ content: 'B 的印象', createdAt: 2 }], updatedAt: 2, lastConsolidatedAt: 0
  });
  const mem = new MemoryStore();
  // 在 B 的 canonical 上删一条 —— 收尾的 dropLegacyCopy 会看到 _n_a_b.json，
  // 但那里面的 name 是 a_b，身份不同，绝不能删。
  const r = mem.remove('group:9', 'memberImpression', { content: 'B 的印象' });
  assert.equal(r.ok, true);
  assert.ok(fs.existsSync(path.join(dir, '_n_a_b.json')), '另一个人的旧名文件必须原样保留');
  const all = new MemoryStore().members('group:9').flatMap((m) => m.impressions.map((e) => e.content));
  assert.ok(all.includes('A 的印象'), 'a_b 的印象不得丢失');
  assert.ok(!all.includes('B 的印象'), 'B 被删的那条不得复活');
});

test('①e 记忆：合并后按 createdAt 升序，提示词取到的是"最近三条"', async () => {
  const { shortHash } = await import(imp('src/member-filename.js'));
  const { MemoryStore } = await import(imp('src/memory.js'));
  const dir = path.join(TMP, 'memory', 'group_7');
  fs.mkdirSync(dir, { recursive: true });
  const name = 'order guy';
  w(path.join(dir, `_n_order_guy_${shortHash(name)}.json`), {
    userId: '', name, updatedAt: 7,
    impressions: [{ content: 'C5', createdAt: 5 }, { content: 'C6', createdAt: 6 }, { content: 'C7', createdAt: 7 }]
  });
  w(path.join(dir, '_n_order_guy.json'), {
    userId: '', name, updatedAt: 2,
    impressions: [{ content: 'L1', createdAt: 1 }, { content: 'L2', createdAt: 2 }]
  });
  const mem = new MemoryStore();
  const [m] = mem.members('group:7');
  assert.deepEqual(m.impressions.map((e) => e.content), ['L1', 'L2', 'C5', 'C6', 'C7'],
    '合并后必须按时间升序，否则 slice(-3) 取到的是最老的三条');
  const prompt = mem.formatForPrompt('group:7');
  for (const c of ['C5', 'C6', 'C7']) assert.ok(prompt.includes(c), `最新印象 ${c} 必须在提示词里`);
  for (const c of ['L1', 'L2']) assert.ok(!prompt.includes(`：${c}`), `较老的 ${c} 不应占掉最近三条名额`);
});

test('② 会话：删不掉文件时必须如实报 ok:false（真实执行）', async () => {
  const { SessionRegistry, sessionFile } = await import(imp('src/sessions.js'));
  const reg = new SessionRegistry(0);
  const id = 'audit13-baddel';
  // 会话文件位置放一个同名目录：existsSync 为真，unlinkSync 必然失败（Windows EPERM）
  fs.mkdirSync(sessionFile(id));
  const r = reg.remove(id);
  assert.equal(typeof r, 'object', 'remove 必须返回结构体');
  assert.equal(r.ok, false, '删除失败不能报成功');
  assert.match(String(r.error || ''), /删除失败/, '必须给出可读原因');
  assert.ok(!String(r.error || '').includes(os.tmpdir()), '回给界面的原因不得带本机绝对路径');
  fs.rmSync(sessionFile(id), { recursive: true, force: true });
});

test('②b 会话：正常删除仍 ok:true；清空已结束要区分 removed/failed', async () => {
  const { SessionRegistry, sessionFile } = await import(imp('src/sessions.js'));
  const reg = new SessionRegistry(0);
  const okId = 'audit13-ok';
  fs.writeFileSync(sessionFile(okId), JSON.stringify({ id: okId, status: 'done', chatKey: 'group:9', startedAt: 1, endedAt: 2, messages: [] }));
  assert.deepEqual(reg.remove(okId), { ok: true }, '正常删除必须 ok:true');
  assert.ok(!fs.existsSync(sessionFile(okId)));

  const badId = 'audit13-bad';
  fs.mkdirSync(sessionFile(badId));
  reg.index = [
    { id: 'audit13-ok2', chatKey: 'group:9', status: 'done', startedAt: 1, endedAt: 2 },
    { id: badId, chatKey: 'group:9', status: 'done', startedAt: 1, endedAt: 2 }
  ];
  fs.writeFileSync(sessionFile('audit13-ok2'), JSON.stringify({ id: 'audit13-ok2', status: 'done', chatKey: 'group:9', startedAt: 1, endedAt: 2, messages: [] }));
  const r = reg.clearFinished();
  assert.equal(typeof r.removed, 'number');
  assert.equal(r.failed, 1, '删不掉的那条必须计入 failed');
  assert.deepEqual(r.failedIds, [badId]);
  fs.rmSync(sessionFile(badId), { recursive: true, force: true });
});

test('②c 路由：删除/清空按新契约回 409（源码契约）', () => {
  const src = read('src/routes/sessions.js');
  const del = src.slice(src.indexOf("pattern: /^\\/api\\/sessions\\/([\\w-]+)$/"), src.indexOf("pattern: '/api/sessions/clear-finished'"));
  assert.match(del, /sessions\.remove\(match\[1\]\)/, '必须调用 sessions.remove');
  assert.match(del, /if \(!r\.ok\)/, '必须按 ok 判断');
  assert.match(del, /json\(res, 409/, '失败必须回 409');
  const clear = src.slice(src.indexOf("pattern: '/api/sessions/clear-finished'"), src.indexOf("pattern: /^\\/api\\/sessions\\/([\\w-]+)\\/retry$/"));
  assert.match(clear, /r\.failed/, '清空必须看 failed');
  assert.match(clear, /409/, '有失败必须回 409');
});

test('③ 入站去重窗口：不得再用裸时钟减法（源码契约）', () => {
  const src = read('src/app.js');
  const at = src.indexOf('function isDuplicateInbound(');
  assert.ok(at > 0);
  const fn = src.slice(at, src.indexOf('\n  }', at));
  assert.doesNotMatch(fn, /now\s*-\s*at\s*<=/, '不得用 now - at <=');
  assert.doesNotMatch(fn, /now\s*-\s*t\s*>/, '不得用 now - t >');
  assert.match(fn, /withinWindow\(at, SEEN_MID_WINDOW_MS, now\)/);
  assert.match(fn, /expiredSince\(t, SEEN_MID_WINDOW_MS, now\)/);
});

test('④ 提示词：超预算且无【过去状态】段必须留日志（源码契约）', () => {
  const src = read('src/prompt.js');
  const at = src.indexOf('export function capPromptToBudget(');
  const fn = src.slice(at, src.indexOf('\n}', at));
  const early = fn.indexOf('if (idx < 0)');
  assert.ok(early > 0);
  const block = fn.slice(early, early + 600);
  assert.match(block, /logger\.warn\('prompt'/, '早退分支内必须 warn');
});

test('⑤ forge 安装：必须原子占位目录，不得 existsSync 后 recursive mkdir（源码契约）', () => {
  const src = read('src/harness/forge/index.js');
  const at = src.indexOf("'forge.install': (");
  const fn = src.slice(at, src.indexOf("'forge.installed'", at));
  assert.match(fn, /fs\.mkdirSync\(path\.join\(baseDir, cand\)\)/, '必须用非 recursive 的排他创建');
  assert.doesNotMatch(fn, /fs\.mkdirSync\(target, \{ recursive: true \}\)/, '不得先 recursive 建目标目录');
  assert.match(fn, /error\?\.code !== 'EEXIST'/, 'EEXIST 才换名，其它错误要如实报');
});

test('⑥ 修复验证：overlay 复制失败必须判 fail，不得静默（源码契约）', () => {
  const src = read('src/harness/fix/checks.js');
  assert.match(src, /overlayFailed\.push/, 'overlay 复制失败必须记录');
  const at = src.indexOf('stagedCopy = stageModuleCopy(');
  assert.ok(at > 0);
  const after = src.slice(at, at + 900);
  assert.match(after, /overlayFailed\?\.length/, '调用方必须检查 overlayFailed');
  assert.match(after, /status: 'fail'/, 'overlay 失败必须判 fail');
});

// ---------------------------------------------------------------------------
// 2026-12-05 第十三轮修复后的补充回归（D-1 / D-2 / D-4）
//   全部是行为测试，直接跑真实代码；不新增源码契约测试（那类很脆）。
// ---------------------------------------------------------------------------

test('①i 记忆：QQ 号成员的旧名副本必须在合并时清掉，删掉的印象重启不得复活（D-2）', async () => {
  const { shortHash } = await import(imp('src/member-filename.js'));
  const { MemoryStore } = await import(imp('src/memory.js'));
  const dir = path.join(TMP, 'memory', 'group_11');
  fs.mkdirSync(dir, { recursive: true });
  // 升级前：无 QQ 号、名字含空格 → 旧名文件 _n_a_b.json（含 X / Y）
  w(path.join(dir, '_n_a_b.json'), {
    userId: '', name: 'a b',
    impressions: [{ content: 'X', createdAt: 1 }, { content: 'Y', createdAt: 2 }],
    updatedAt: 2, lastConsolidatedAt: 0
  });
  // 升级后：canonical 哈希名（空）+ 同一人的 QQ 号文件（空）
  w(path.join(dir, `_n_a_b_${shortHash('a b')}.json`), {
    userId: '', name: 'a b', impressions: [], updatedAt: 0, lastConsolidatedAt: 0
  });
  w(path.join(dir, '12345.json'), {
    userId: '12345', name: 'a b', impressions: [], updatedAt: 0, lastConsolidatedAt: 0
  });

  const mem = new MemoryStore();
  const boot1 = mem.members('group:11');
  assert.equal(boot1.length, 1, '同一人只能有一条记录');
  assert.deepEqual(boot1[0].impressions.map((e) => e.content).sort(), ['X', 'Y'],
    '无号文件里的两条印象必须并进 QQ 号成员');
  assert.ok(!fs.existsSync(path.join(dir, '_n_a_b.json')),
    '合并成功后旧名文件必须删掉，否则每次启动都会把内容并回来');
  assert.ok(fs.existsSync(path.join(dir, '12345.json')), '目标 canonical 绝不能被误删');

  const r = mem.remove('group:11', 'memberImpression', { userId: '12345', content: 'Y' });
  assert.equal(r.ok, true, '删除应成功');

  // 模拟重启：新实例重新扫磁盘
  const after = new MemoryStore().members('group:11');
  const all = after.flatMap((m) => m.impressions.map((e) => e.content));
  assert.ok(!all.includes('Y'), '删掉的 Y 不得从旧名副本复活');
  assert.ok(all.includes('X'), '没删的 X 必须保留');
  assert.ok(!fs.existsSync(path.join(dir, '_n_a_b.json')),
    '磁盘上的旧名副本必须已经不存在（否则下次启动还会再并回来）');
});

test('①j 记忆：合并时不得误删"清洗后同名"的另一个人的旧名文件（D-2 安全边界）', async () => {
  const { shortHash } = await import(imp('src/member-filename.js'));
  const { MemoryStore } = await import(imp('src/memory.js'));
  const dir = path.join(TMP, 'memory', 'group_12');
  fs.mkdirSync(dir, { recursive: true });
  // 另一个人 a_b（安全名）：他的 canonical 恰好就是 _n_a_b.json
  w(path.join(dir, '_n_a_b.json'), {
    userId: '', name: 'a_b', impressions: [{ content: 'A 的印象', createdAt: 1 }],
    updatedAt: 1, lastConsolidatedAt: 0
  });
  // a b（含空格）：canonical 是哈希名，旧名路径恰好也指向 _n_a_b.json
  w(path.join(dir, `_n_a_b_${shortHash('a b')}.json`), {
    userId: '', name: 'a b', impressions: [{ content: 'B 的印象', createdAt: 2 }],
    updatedAt: 2, lastConsolidatedAt: 0
  });
  w(path.join(dir, '100086.json'), {
    // 2026-12-05 补强（N-2 复验反馈）：目标成员**也**包含「A 的印象」，
    //   这样 removeNameIdentityFiles 的「内容已全部合入目标」护栏（subsetOf）会放行
    //   _n_a_b.json，唯一的防线就只剩「文件里的 name 必须逐字相同」那道闸 ——
    //   删掉 name 判断时本条用例必然变红（QA 变异实验：旧 fixture 里 subset 先一步
    //   continue，name 闸从未被执行，用例形同虚设）。
    userId: '100086', name: 'a b',
    impressions: [{ content: 'A 的印象', createdAt: 1 }], updatedAt: 1, lastConsolidatedAt: 0
  });

  const mem = new MemoryStore();
  const ms = mem.members('group:12');
  assert.ok(ms.some((m) => m.impressions.some((e) => e.content === 'B 的印象')),
    'a b 的印象必须并进 100086');
  assert.ok(fs.existsSync(path.join(dir, '_n_a_b.json')),
    'a_b 的旧名文件里 name 是 a_b，身份不同，合并时绝不能删');
  assert.ok(ms.some((m) => m.impressions.some((e) => e.content === 'A 的印象')),
    'a_b 的印象不得丢失');
  // 文件被误删时内存 map 仍能答出「A 的印象」，所以必须重启一次（重新扫磁盘）再确认。
  const afterRestart = new MemoryStore().members('group:12');
  assert.ok(afterRestart.some((m) => m.impressions.some((e) => e.content === 'A 的印象')),
    '重启后 a_b 的印象仍必须在（证明文件没被误删）');
});

test('②d 会话：清空失败后重试必须仍报 failed=1，不得假成功（D-1）', async () => {
  const { SessionRegistry, sessionFile } = await import(imp('src/sessions.js'));
  const reg = new SessionRegistry(0);
  const badId = 'a13-d1-locked';
  const okId = 'a13-d1-ok';
  // 目录占位：existsSync 为真，unlinkSync 必然失败（Windows：EPERM）
  fs.mkdirSync(sessionFile(badId), { recursive: true });
  fs.writeFileSync(sessionFile(okId), JSON.stringify({
    id: okId, status: 'done', chatKey: 'group:9', startedAt: 1, endedAt: 2, messages: []
  }));
  reg.index = [
    { id: okId, chatKey: 'group:9', status: 'done', startedAt: 1, endedAt: 2 },
    { id: badId, chatKey: 'group:9', status: 'done', startedAt: 1, endedAt: 2 }
  ];

  const r1 = reg.clearFinished();
  assert.equal(r1.failed, 1, '删不掉的那条必须计入 failed');
  assert.deepEqual(r1.failedIds, [badId], 'failedIds 必须指出是哪一条');
  assert.equal(r1.removed, 1, 'removed 只统计真正删掉的条目');
  assert.ok(!fs.existsSync(sessionFile(okId)), '成功那条的文件必须已删');
  assert.ok(reg.index.some((e) => e.id === badId),
    '删除失败的条目必须留在索引里，否则重试时看不到它');

  // 关键断言：用户看到 409 后重试一次 —— 旧实现在这里返回 {removed:0,failed:0} → 200 假成功
  const r2 = reg.clearFinished();
  assert.equal(r2.failed, 1, '第二次清空仍必须如实报 failed=1（修复核心）');
  assert.deepEqual(r2.failedIds, [badId], '第二次仍要指出同一条');
  assert.equal(r2.removed, 0, '已删成功的那条第二次不应再计入 removed');
  assert.ok(reg.index.some((e) => e.id === badId), '仍删不掉，索引项必须继续保留');
  assert.ok(fs.existsSync(sessionFile(badId)), '磁盘文件仍在（所以必须报失败）');
  fs.rmSync(sessionFile(badId), { recursive: true, force: true });
});

test('②e 路由：清空失败的 409 body 必须带 failedIds（D-4）', async () => {
  const { SessionRegistry, sessionFile } = await import(imp('src/sessions.js'));
  const { sessionsRoutes } = await import(imp('src/routes/sessions.js'));
  const reg = new SessionRegistry(0);
  const deps = {
    sessions: reg, store: {}, memory: {}, onebot: {}, orchestrator: {}, emit: () => {}, log: () => {}
  };
  const routes = sessionsRoutes(deps, { bodyOf: () => ({}) });
  const clear = routes.find((r) => r.method === 'POST' && r.pattern === '/api/sessions/clear-finished');
  assert.ok(clear, '路由必须存在');

  const lockedId = 'a13-d4-locked';
  fs.mkdirSync(sessionFile(lockedId), { recursive: true });
  reg.index = [{ id: lockedId, chatKey: 'group:9', status: 'done', startedAt: 1, endedAt: 2 }];

  const call = async (route) => {
    const out = {};
    const res = { setHeader() {}, end() {} };
    const json = (_r, s, b) => { out.status = s; out.body = b; return out; };
    await route.handler({ res, json, match: [] });
    return out;
  };
  const r1 = await call(clear);
  assert.equal(r1.status, 409, '有失败必须回 409');
  assert.equal(r1.body.failed, 1);
  assert.deepEqual(r1.body.failedIds, [lockedId], '409 body 必须回传 failedIds');
  assert.equal(r1.body.removed, 0, 'removed 与 failed 不得重叠');

  const r2 = await call(clear);
  assert.equal(r2.status, 409, '重试仍必须 409（不得变成 200 假成功）');
  fs.rmSync(sessionFile(lockedId), { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// 2026-12-05 第二轮复验（N-1 / N-2）
// ---------------------------------------------------------------------------

test('②f 会话：单条删除失败时索引必须原样保留，重试仍报失败（N-1）', async () => {
  const { SessionRegistry, sessionFile } = await import(imp('src/sessions.js'));
  const reg = new SessionRegistry(0);
  const otherId = 'a13-n1-other';
  const badId = 'a13-n1-locked';
  // 目录占位：existsSync 为真、unlinkSync 必然失败（Windows：EPERM）
  fs.mkdirSync(sessionFile(badId), { recursive: true });
  reg.index = [
    { id: otherId, chatKey: 'group:9', status: 'done', startedAt: 9, endedAt: 9 },
    { id: badId, chatKey: 'group:9', status: 'done', startedAt: 1, endedAt: 2 }
  ];
  reg.current.set(badId, { id: badId, status: 'done' });
  // 节流时间戳是惰性建的（#persist 里 ||= new Map()），这里先铺一条，验证失败时不被动过
  reg._lastPersistAt = new Map([[badId, 1234567890]]);
  const idsBefore = reg.index.map((e) => e.id);

  const r1 = reg.remove(badId);
  assert.equal(r1.ok, false, '文件删不掉必须 ok:false');
  assert.match(String(r1.error || ''), /删除失败/, '必须给出可读原因');
  assert.match(String(r1.error || ''), /文件被占用或只读/, '对外文案格式必须保持不变');
  assert.ok(!String(r1.error || '').includes(os.tmpdir()), '原因不得带本机绝对路径');
  assert.deepEqual(reg.index.map((e) => e.id), idsBefore,
    '删失败时索引必须原样保留（旧实现已摘掉这一行，界面上的行消失、用户无从重试）');
  assert.ok(reg.current.has(badId), '删失败时 current 里的会话也不能被删');
  assert.equal(reg._lastPersistAt.get(badId), 1234567890,
    '删失败时不得清除/改写节流时间戳（说明根本没走到"成功摘索引"那段）');
  assert.ok(fs.existsSync(sessionFile(badId)), '磁盘文件仍在');

  // 核心：用户重试第二次，必须仍然如实报失败（而不是"索引里没有了"变成不存在）
  const r2 = reg.remove(badId);
  assert.equal(r2.ok, false, '第二次仍必须 ok:false');
  assert.match(String(r2.error || ''), /删除失败/, '第二次仍要给同样的原因格式');
  assert.deepEqual(reg.index.map((e) => e.id), idsBefore, '第二次索引仍必须原样保留');
  fs.rmSync(sessionFile(badId), { recursive: true, force: true });

  // 变体一：id 在索引但磁盘没有文件 → 等效已删除，ok:true 且索引缩短
  const ghostId = 'a13-n1-ghost';
  reg.index = [{ id: ghostId, chatKey: 'group:9', status: 'done', startedAt: 1, endedAt: 2 }];
  assert.deepEqual(reg.remove(ghostId), { ok: true }, '索引有、磁盘无 → 应视为删除成功');
  assert.equal(reg.index.length, 0, '成功后索引必须缩短');

  // 变体二：索引没有、磁盘也没有 → 会话不存在，ok:false
  reg.index = [];
  assert.equal(reg.remove('a13-n1-none').ok, false, '两处都没有 → 会话不存在');
});

// 2026-12-05 口径更正：N-2「清空后顺序错位」经 QA 复验为**误报**（0110 版在同一 fixture
//   下结果相同 —— 旧实现的 remaining.push 全在循环内，幸存项相对顺序天然保持）。
//   因此本用例不是「修复验证」，而是**顺序不变量护栏**：它拦住的是将来把实现写成
//   「保留项先收集 + 失败项后追加」这种等价但脆弱的写法（那种写法下断言会变 [running,bad]）。
test('②g 会话：清空后剩余条目必须保持原相对顺序（不变量护栏，N-2 为误报）', async () => {
  const { SessionRegistry, sessionFile } = await import(imp('src/sessions.js'));
  const reg = new SessionRegistry(0);
  const laterId = 'a13-n2-later';      // 较新（列表靠前）
  const badId = 'a13-n2-bad';          // 删不掉
  const runningId = 'a13-n2-running';  // 运行中（保留）
  const olderId = 'a13-n2-older';      // 较老（列表靠后）
  reg.index = [
    { id: laterId, chatKey: 'group:9', status: 'done', startedAt: 9, endedAt: 9 },
    { id: badId, chatKey: 'group:9', status: 'done', startedAt: 8, endedAt: 8 },
    { id: runningId, chatKey: 'group:9', status: 'running', startedAt: 6, endedAt: 0 },
    { id: olderId, chatKey: 'group:9', status: 'done', startedAt: 5, endedAt: 5 }
  ];
  reg.current.set(runningId, { id: runningId, status: 'running' });
  fs.mkdirSync(sessionFile(badId), { recursive: true });   // 目录占位 → unlink 失败
  for (const id of [laterId, olderId]) {
    fs.writeFileSync(sessionFile(id), JSON.stringify({ id, status: 'done', chatKey: 'group:9', startedAt: 1, endedAt: 2 }));
  }

  const r = reg.clearFinished();
  assert.equal(r.failed, 1, '删不掉的那条计入 failed');
  assert.deepEqual(r.failedIds, [badId]);
  assert.equal(r.removed, 2, '两条成功的计入 removed');
  assert.deepEqual(reg.index.map((e) => e.id), [badId, runningId],
    '剩余条目必须保持原相对顺序：删不掉的仍在前面，运行中的不得被挤到末尾');
  fs.rmSync(sessionFile(badId), { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// 2026-12-05 收口批（P3 加固）：failedIds 截断标记 / discard 失败留痕
// ---------------------------------------------------------------------------

test('②h 会话：failedIds 超过 8 条必须给出 failedIdsTruncated（加固 A）', async () => {
  const { SessionRegistry, sessionFile } = await import(imp('src/sessions.js'));
  const { sessionsRoutes } = await import(imp('src/routes/sessions.js'));

  // 10 条全部用目录占位 → unlink 必失败（Windows：EPERM）
  const ids = Array.from({ length: 10 }, (_, i) => `a13-a-lock${i}`);
  for (const id of ids) fs.mkdirSync(sessionFile(id), { recursive: true });
  const reg = new SessionRegistry(0);
  reg.index = ids.map((id, i) => ({ id, chatKey: 'group:9', status: 'done', startedAt: i, endedAt: i }));

  const r = reg.clearFinished();
  assert.equal(r.failed, 10, '10 条都删不掉');
  assert.equal(r.removed, 0, '一条也没删掉');
  assert.equal(r.failedIds.length, 8, 'failedIds 最多列 8 条（409 body 不能无上限）');
  assert.equal(r.failedIdsTruncated, true,
    '必须明确告知"还有更多没列出" —— 否则上层按 failedIds 重试会漏掉后面那 2 条');
  assert.equal(reg.index.length, 10, '10 条失败项都还在索引里（下次清空会一起重试）');

  // 对照组：3 条失败 → 未截断，必须为 false（不能恒 true）
  const fewIds = ['a13-a-few0', 'a13-a-few1', 'a13-a-few2'];
  for (const id of fewIds) fs.mkdirSync(sessionFile(id), { recursive: true });
  const reg2 = new SessionRegistry(0);
  reg2.index = fewIds.map((id, i) => ({ id, chatKey: 'group:9', status: 'done', startedAt: i, endedAt: i }));
  const r2 = reg2.clearFinished();
  assert.equal(r2.failed, 3);
  assert.equal(r2.failedIds.length, 3);
  assert.equal(r2.failedIdsTruncated, false, '未截断时必须是 false');

  // 路由：409 body 原样带上布尔字段，原有五字段与文案不变
  const routeIds = Array.from({ length: 10 }, (_, i) => `a13-a-route${i}`);
  for (const id of routeIds) fs.mkdirSync(sessionFile(id), { recursive: true });
  const reg3 = new SessionRegistry(0);
  reg3.index = routeIds.map((id, i) => ({ id, chatKey: 'group:9', status: 'done', startedAt: i, endedAt: i }));
  const deps = {
    sessions: reg3, store: {}, memory: {}, onebot: {}, orchestrator: {}, emit: () => {}, log: () => {}
  };
  const routes = sessionsRoutes(deps, { bodyOf: () => ({}) });
  const clear = routes.find((rr) => rr.method === 'POST' && rr.pattern === '/api/sessions/clear-finished');
  const out = {};
  const res = { setHeader() {}, end() {} };
  const json = (_r, s, b) => { out.status = s; out.body = b; return out; };
  await clear.handler({ res, json, match: [] });
  assert.equal(out.status, 409);
  assert.equal(out.body.ok, false);
  assert.equal(out.body.failed, 10);
  assert.equal(out.body.failedIds.length, 8);
  assert.equal(out.body.failedIdsTruncated, true, '409 body 必须带 failedIdsTruncated=true');
  assert.match(String(out.body.error || ''), /被占用或只读/, '原有文案不得改动');

  for (const id of [...ids, ...fewIds, ...routeIds]) {
    fs.rmSync(sessionFile(id), { recursive: true, force: true });
  }
});

test('②i 会话：discard 删文件失败要留 warn 日志但行为不变（加固 D）', async () => {
  const { SessionRegistry, sessionFile } = await import(imp('src/sessions.js'));
  const { logger, setLogger } = await import(imp('src/logger.js'));
  const reg = new SessionRegistry(0);
  const id = 'a13-d-locked';
  fs.mkdirSync(sessionFile(id), { recursive: true });   // 目录占位 → unlink 必失败
  reg.index = [{ id, chatKey: 'group:9', status: 'waiting', startedAt: 1, endedAt: 0 }];
  reg.current.set(id, { id, status: 'waiting' });

  const captured = [];
  const original = logger;
  setLogger({
    debug: () => {}, info: () => {}, error: () => {},
    warn: (module, message) => { captured.push(`${module}|${message}`); }
  });
  let ret;
  try {
    assert.doesNotThrow(() => { ret = reg.discard(id); }, '删文件失败不得把异常抛给调用方');
  } finally {
    setLogger(original);
  }

  assert.equal(ret, true, '行为不变：索引已缩短 → 仍返回 true');
  assert.ok(!reg.index.some((e) => e.id === id), '索引里不再有该 id（discard 的既定行为，不回滚）');
  assert.ok(!reg.current.has(id), 'current 里也不再保留');
  assert.ok(fs.existsSync(sessionFile(id)), '磁盘占位目录仍在（失败被如实记录，但没有改行为）');

  const hit = captured.find((line) => line.includes('丢弃等待中会话') && line.includes(id));
  assert.ok(hit, `删文件失败必须留下 warn 日志（实际捕获：${JSON.stringify(captured)}）`);
  assert.match(hit, /删除文件失败/, '日志要说清是"删除文件失败"，排障靠这条定位幽灵会话');
  fs.rmSync(sessionFile(id), { recursive: true, force: true });
});
