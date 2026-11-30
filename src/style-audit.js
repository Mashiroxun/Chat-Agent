// 「像人话」审计：把“AI 味/文案腔”从感觉变成可统计的指标。
//
// 用途：
//   · scripts/style-audit.mjs 扫本地消息存档，给出最近 N 天的命中率、规则分布、样本；
//   · 单元测试锁规则本身，防止改 humanize 时把已知形态放回来；
//   · 发版前可以拿它跑一批真实/合成语料，作为“风格回归”的量化依据。
//
// 只做**检测**，不改消息。真正的发送侧清洗在 src/md-to-plain.js。

const AI_SELF = /(?:作为(?:一个)?(?:AI|人工智能|语言模型|助手)|我只是(?:一个|个)?(?:程序|AI|人工智能|语言模型)|我没有(?:真实)?的?(?:情感|感情|情绪))/u;
const ESSAY = /(?:^|[。！？!?\n])\s*(?:首先|其次|再次|最后|另外|此外|总之|综上|总而言之|总的来说|值得注意的是|需要指出的是|不难发现|由此可见|需要强调的是)[，,、：:]/u;
const SERVICE = /(?:我理解你的感受|我懂你的感受|我明白你的感受|希望(?:这|以上)?(?:个|些)?(?:回答|内容|信息)?对你有(?:所)?帮助|有什么(?:可以|能)帮(?:你|您)的|随时(?:可以)?找我|(?:^|[。！？!?\n])\s*(?:当然可以|没问题|好的)[，,])/u;
const MARKDOWN = /(?:\*\*|^#{1,6}\s|```|^\s*[-*+]\s+|^\s*\d+[.、)]\s+)/mu;
const GOLD_TAIL = /(?:这[笔本]?账算得(?:明白|清楚|过来)|这就是(?:现实|人生|规矩|人性)|说到底|归根结底|说白了)[。！!]?\s*$/u;
const VERDICT_LAST = /^(?:这[笔本]?账算得|这就是(?:现实|人生|规矩|人性|命)|说到底|归根结底|说白了|这才叫|这就叫)/u;
const SOCIAL_JUDGE = /(?:这|那)(?:感情|爱情|关系|婚姻|人性|现实|社会|生活|人生|世道)[^，。！？!?\n]{0,10}(?:挺|真|太|很|确实|就是|无非|不过|未免|有点)[^，。！？!?\n]{0,8}(?:务实|现实|真实|可笑|讽刺|残酷|赤裸|明白|清醒|通透|廉价|值钱|功利|势利)/u;
const RELATION_MONEY = /(?:复合|结婚|恋爱|分手|对象|相亲|彩礼|感情|爱情|钱|豪|富)/u;

/** 判断一句话是否像“三连金句”：三个以上短句，最后一句是短判词。 */
function looksLikeGoldQuote(text) {
  const s = String(text || '').trim();
  if (!s) return false;
  if (GOLD_TAIL.test(s)) return true;
  const parts = s.split(/[，,]/u).map((x) => x.trim()).filter(Boolean);
  if (parts.length < 3) return false;
  const last = parts[parts.length - 1];
  // 只认“判词”开头的最后一句，不能见到短句就报：真人也会说“来了来了，别催，这就倒过去”。
  return last.length <= 12 && VERDICT_LAST.test(last);
}

/**
 * 检测一段机器人发言里的“人机味”规则。
 * @param {string} text
 * @returns {Array<{id:string, why:string}>}
 */
export function detectStyleIssues(text) {
  const s = String(text ?? '').trim();
  if (!s) return [];
  const hits = [];
  if (AI_SELF.test(s)) hits.push({ id: 'ai-self', why: 'AI 自报' });
  if (ESSAY.test(s)) hits.push({ id: 'essay', why: '论文连接词' });
  if (SERVICE.test(s)) hits.push({ id: 'service', why: '客服腔' });
  if (MARKDOWN.test(s)) hits.push({ id: 'markdown', why: 'Markdown/列表' });
  if (looksLikeGoldQuote(s)) hits.push({ id: 'gold-quote', why: '三连金句/短判词' });
  if (s.length <= 40 && SOCIAL_JUDGE.test(s) && RELATION_MONEY.test(s)) {
    hits.push({ id: 'social-judge', why: '感情/钱旁白判词' });
  }
  return hits;
}

/**
 * 汇总一批消息的命中情况。
 * @param {Array<{chatKey?:string, ts?:number, text:string}>} rows
 * @param {{sampleLimit?:number}} [opts]
 */
export function auditMessages(rows, { sampleLimit = 20 } = {}) {
  const list = Array.isArray(rows) ? rows : [];
  const byRule = {};
  const byChat = {};
  const samples = [];
  let flagged = 0;
  for (const row of list) {
    const text = String(row?.text ?? '').trim();
    if (!text) continue;
    const hits = detectStyleIssues(text);
    if (!hits.length) continue;
    flagged += 1;
    const key = String(row?.chatKey || '?');
    byChat[key] = (byChat[key] || 0) + 1;
    for (const h of hits) byRule[h.id] = (byRule[h.id] || 0) + 1;
    if (samples.length < sampleLimit) {
      samples.push({ chatKey: key, ts: Number(row?.ts) || 0, text: text.replace(/\s+/g, ' ').slice(0, 180), rules: hits.map((h) => h.id) });
    }
  }
  const total = list.filter((r) => String(r?.text ?? '').trim()).length;
  return {
    total,
    flagged,
    rate: total ? flagged / total : 0,
    byRule,
    byChat,
    samples
  };
}
