// 2026-11-23 回归：改过内置模块后必须刷新 builtin-modules.json 基线。
// 不刷新时信任闸会把内置模块当成“被替换的危险插件”拦下，日志却写成“导入了高危 Node 模块”。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { checkBuiltinBaseline } from '../src/plugin-loader.js';

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('内置模块基线：哈希一致、无缺失、无基线之外的新增文件', () => {
  const r = checkBuiltinBaseline({ appRoot: APP });
  assert.ok(r.checked > 0, '基线里应有可核对的文件');
  assert.deepEqual(r.problems, [],
    `内置模块基线不一致（缺失/多出/哈希不符都会在启动时被安全闸拦下）：\n${(r.problems || []).join('\n')}\n`
    + '修复：node scripts/refresh-builtin-baseline.mjs <模块目录名...>');
});
