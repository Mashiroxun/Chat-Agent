// 2026-11-29：UI 异步竞态 / 双胞胎状态同步（Wave B 复核）。
// 这两类问题都不会报错：一个把旧页面画到新页面上，一个让同字段的两个开关互相打架。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(APP, rel), 'utf8');

test('壁纸页：/api/config 的迟到响应不得画进已经换掉的页面', () => {
  const s = read('ui/app/14-wallpaper.js');
  assert.match(s, /if \(seq !== wpLoadSeq\) return;/, 'loadWallpaperPage 必须有代次守卫');
  // 关键点：/api/wallpaper/list 之后还有一次 await（/api/config），
  // 第二次 await 之后也必须重新校验代次，否则旧请求会把页画回来。
  const start = s.indexOf("let data;");
  const listAwait = s.indexOf("await api('/api/wallpaper/list')", start);
  const cfgAwait = s.indexOf('await api(\'/api/config\')', listAwait);
  const guardAfterCfg = s.indexOf('if (seq !== wpLoadSeq) return;', cfgAwait);
  const htmlWrite = s.indexOf('box.innerHTML = wpPageHtml(data, cfg, wpSettings);', cfgAwait);
  assert.ok(listAwait > 0 && cfgAwait > listAwait, '两次 await 的先后关系应保持');
  assert.ok(guardAfterCfg > cfgAwait && guardAfterCfg < htmlWrite,
    '/api/config 之后、写 DOM 之前必须再校验一次代次');
});

test('前缀缓存保活：设置页开关与侧栏快捷开关双向同步', () => {
  const s = read('ui/app/07-settings-events.js');
  // 反向（侧栏 → 表单）已有；这里钉住正向（表单 → 侧栏 + state），
  // 否则点设置页那颗开关后，侧栏要等下一次整页重渲染才跟手。
  assert.match(s, /state\.config\.cacheWarm = \{ \.\.\.\(state\.config\.cacheWarm \|\| \{\}\), enabled \}/);
  assert.match(s, /document\.querySelector\('input\[data-quick="cacheWarm"\]'\)/);
  assert.match(s, /if \(twin && twin !== document\.activeElement\) twin\.checked = enabled;/);
});

test('开发工单轮询：在途请求挂死必须换代际重启，不能只把标志置 false', () => {
  const s = read('ui/app/13-doctor.js');
  const block = s.slice(s.indexOf('function startOrdersWatchdog()'), s.indexOf('function devOrdersSignature()'));
  const a = block.indexOf('if (o.pollInFlight)');
  const b = block.indexOf('// 有待跑定时器，正常');
  assert.ok(a >= 0 && b > a, '看门狗里应能定位到在途判定分支');
  const branch = block.slice(a, b);
  // 只置 pollInFlight=false 的话，定时器还在、代际没变：挂死的请求迟到回来
  // 仍会覆盖新快照并清掉新请求的在途标志。必须换代际 + 重启整条链。
  assert.match(branch, /window\.__elapsedWithin\(o\.pollInFlightSince \|\| 0, 90000\)/,
    '挂死判定要走时钟回拨安全的 __elapsedWithin');
  assert.match(branch, /o\.pollGen \+= 1;/);
  assert.match(branch, /startDevPolling\(\);/);
});
