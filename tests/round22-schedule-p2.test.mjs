// 2026-11-22 P2 回归：日程删除序号误判、历史日程清理失效。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-sched-p2-'));
process.env.QQ_AGENT_DATA_DIR = TMP;

const { findItem, tick, loadData, saveData } = await import('../skills/schedule/index.js');

after(() => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ } });

const item = (over) => ({
  id: 's_x', title: 'x', at: 0, nextAt: 0, repeat: '', done: false, enabled: true,
  firedAt: 0, firedCount: 0, coreReminderId: '', ...over
});

test('findItem：纯数字查询只按列表序号解，不能被 id 后缀抢先命中', () => {
  const now = Date.now();
  const later = item({ id: 's_abc1', title: '后面那条', at: now + 60_000 });
  const sooner = item({ id: 's_xyz2', title: '列表第一条', at: now + 10_000 });
  const r = findItem([later, sooner], '1', now);
  assert.ok(r.match, '应命中列表第 1 条');
  assert.equal(r.match.id, 's_xyz2', '数字 1 表示列表序号，不是 id 末尾的 1');
  // 非数字后缀仍然可以定位
  assert.equal(findItem([later, sooner], 'abc1', now).match?.id, 's_abc1');
  // 完整 id 精确命中优先
  assert.equal(findItem([later, sooner], 's_abc1', now).match?.id, 's_abc1');
});

test('tick：超过 keepDays 的已触发一次性日程会被真正删掉并落盘', async () => {
  const now = Date.now();
  const old = item({
    id: 's_old', title: '很久以前', at: now - 40 * 86400000, done: true,
    firedAt: now - 40 * 86400000, firedCount: 1
  });
  const keep = item({ id: 's_future', title: '以后', at: now + 3600_000 });
  const data = { version: 1, items: [old, keep] };
  saveData(data);
  const r = await tick({ now, settings: { keepDays: 30, staleMs: 7200000 }, reminders: null });
  assert.equal(r.pruned, 1, '应清理 1 条历史日程');
  const after1 = loadData();
  assert.equal(after1.items.some((x) => x.id === 's_old'), false, '历史条目不能又被合并写回');
  assert.equal(after1.items.some((x) => x.id === 's_future'), true, '未到期的日程必须保留');
});
