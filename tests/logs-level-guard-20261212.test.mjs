// 2026-12-12：D4A-1（P2）回归网 —— /api/logs/level 原型链键污染导致磁盘日志静默全关。
// 两层防护缺一不可：logger.setLevel 白名单 + 路由层 400（只改前者仍回 ok:true 谎报）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { logger } from '../src/logger.js';

const SRC_LOGGER = fs.readFileSync(new URL('../src/logger.js', import.meta.url), 'utf8');
const SRC_ROUTE = fs.readFileSync(new URL('../src/routes/system.js', import.meta.url), 'utf8');

test('setLevel 拒绝原型链键，this.level 保持数字且落盘判据有效', () => {
  const original = logger.level;
  try {
    // 先设到一个已知档位
    logger.setLevel('warn');
    assert.equal(logger.level, 30);

    // 原型链键全部不能改级别
    for (const bad of ['constructor', '__proto__', 'toString', 'hasOwnProperty', '__defineGetter__', 'valueOf']) {
      logger.setLevel(bad);
      assert.equal(logger.level, 30, `setLevel(${bad}) 不应改变级别`);
      assert.equal(typeof logger.level, 'number', `setLevel(${bad}) 不能把 level 变成函数/对象`);
    }
    // 数字比较仍正常（旧 bug 下 `30 >= function` 恒 false，磁盘日志全关）
    assert.ok(30 >= logger.level, '落盘判据必须仍能命中');
    assert.equal(logger.getLevel(), 'warn', 'getLevel 应反映真实级别');

    // 合法四档照常工作
    for (const [lv, n] of [['debug', 10], ['info', 20], ['warn', 30], ['error', 40]]) {
      logger.setLevel(lv);
      assert.equal(logger.level, n);
      assert.equal(logger.getLevel(), lv);
    }
  } finally {
    logger.level = original;
  }
});

test('setLevel 源码用 Object.hasOwn 白名单，不再用 LEVELS[level] != null', () => {
  assert.match(SRC_LOGGER, /Object\.hasOwn\(LEVELS, level\)/, '必须用自有键判断');
  assert.match(SRC_LOGGER, /Number\.isInteger\(LEVELS\[level\]\)/, '值必须是数字');
  assert.doesNotMatch(SRC_LOGGER, /if \(LEVELS\[level\] != null\)/, '旧的不安全写法必须移除');
});

test('/api/logs/level 路由层白名单校验，非法值 400 且不谎报 ok:true', () => {
  const m = SRC_ROUTE.match(/pattern: '\/api\/logs\/level',[\s\S]*?return json\(res, 200, \{ ok: true, level: logger\.getLevel\(\) \}\);/);
  assert.ok(m, '找不到 /api/logs/level 路由块');
  const block = m[0];
  assert.match(block, /return json\(res, 400, \{ ok: false/, '非法值必须显式 400');
  assert.match(block, /\['debug', 'info', 'warn', 'error'\]\.includes\(level\)/, '必须四档白名单');
  // 校验必须在 setLevel 调用之前（用带参数的调用形式，避开注释里提到的函数名）
  assert.ok(block.indexOf('return json(res, 400') < block.indexOf('logger.setLevel(level)'), '校验要早于 setLevel');
});
