// 本地「像人话」审计：扫 data/messages 里机器人自己的发言，给出命中率和样本。
//
// 用法：
//   node scripts/style-audit.mjs                 // 最近 7 天
//   node scripts/style-audit.mjs --days 30
//   node scripts/style-audit.mjs --json
//   node scripts/style-audit.mjs --samples 30
//
// 只读本地文件，不上传任何内容。样本会打印到终端，方便把新形态补进测试。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { auditMessages } from '../src/style-audit.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// 数据目录在不同运行形态下不一样：开发态常被 QQ_AGENT_DATA_DIR 指到 QQagent/data，
// 便携版可能在 exe 旁边。这里按“哪个目录真的有 messages/”来选，别写死。
function pickDataDir() {
  const candidates = [
    process.env.QQ_AGENT_DATA_DIR,
    path.join(ROOT, 'data'),
    path.resolve(ROOT, '..', '..', 'data'),
    path.resolve(ROOT, '..', 'data')
  ].filter(Boolean);
  for (const dir of candidates) {
    try { if (fs.existsSync(path.join(dir, 'messages'))) return dir; } catch { /* ignore */ }
  }
  return candidates[0] || path.join(ROOT, 'data');
}
const DATA = pickDataDir();
const MSG_DIR = path.join(DATA, 'messages');

function arg(name, fallback = '') {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}
const days = Math.max(0, Number(arg('--days', '7')) || 7);
const sampleLimit = Math.max(1, Number(arg('--samples', '20')) || 20);
const json = process.argv.includes('--json');
const maxRate = Math.max(0, Number(arg('--max-rate', '0')) || 0);
const cutoff = days > 0 ? Date.now() - days * 86400000 : 0;

const rows = [];
let files = [];
try {
  files = fs.readdirSync(MSG_DIR).filter((f) => f.endsWith('.json'));
} catch {
  console.error(`没有消息目录：${MSG_DIR}`);
  process.exit(2);
}
for (const file of files) {
  let j;
  try {
    j = JSON.parse(fs.readFileSync(path.join(MSG_DIR, file), 'utf8'));
  } catch {
    continue;
  }
  const chatKey = String(j.chatKey || file.replace(/\.json$/, ''));
  for (const m of (j.messages || [])) {
    if (m?.senderId !== 'self') continue;
    const text = String(m?.text ?? '').trim();
    if (!text || text.startsWith('[')) continue;   // 工具回执/表情回应不算聊天文本
    if (cutoff && Number(m.ts) < cutoff) continue;
    rows.push({ chatKey, ts: Number(m.ts) || 0, text });
  }
}

const result = auditMessages(rows, { sampleLimit });
const fmt = (n) => `${(n * 100).toFixed(2)}%`;
const pass = !maxRate || result.rate <= maxRate;
if (json) {
  console.log(JSON.stringify({ days, maxRate, pass, ...result }, null, 2));
} else {
  console.log(`像人话审计 · 最近 ${days || '全部'} 天`);
  console.log(`消息 ${result.total} 条，命中 ${result.flagged} 条（${fmt(result.rate)}）`);
  if (maxRate) console.log(`阈值 ${fmt(maxRate)}：${pass ? '通过' : '超限'}`);
  const rules = Object.entries(result.byRule).sort((a, b) => b[1] - a[1]);
  console.log('\n规则分布：');
  for (const [id, n] of rules) console.log(`  ${id.padEnd(12)} ${n}`);
  const chats = Object.entries(result.byChat).sort((a, b) => b[1] - a[1]).slice(0, 8);
  console.log('\n会话分布（前 8）：');
  for (const [ck, n] of chats) console.log(`  ${ck.padEnd(24)} ${n}`);
  console.log('\n样本：');
  for (const s of result.samples) {
    const t = new Date(s.ts).toLocaleString('zh-CN', { hour12: false });
    console.log(`  [${s.rules.join('+')}] ${s.chatKey} ${t} | ${s.text}`);
  }
  console.log('\n提示：命中不等于必须改；用来定位新形态，再补 humanize 规则和测试。');
}
if (!pass) process.exitCode = 1;
