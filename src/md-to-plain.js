// 把 agent 的 Markdown 回复转成适合 QQ 发送的纯文本。（移植自 qq-bridge src/md-to-plain.js）

export function mdToPlain(md) {
  let s = String(md ?? '');
  // 代码块：保留内容，去掉围栏
  s = s.replace(/```[a-zA-Z0-9_+-]*\n?([\s\S]*?)```/g, (_, body) => body.replace(/\n+$/, ''));
  // 行内代码
  s = s.replace(/`([^`\n]+)`/g, '$1');
  // 图片/链接：保留文字，链接附在括号里（QQ 可点）
  s = s.replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (_, alt, url) => (alt || url));
  s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, '$1 ($2)');
  // 粗体/斜体/删除线标记
  s = s.replace(/\*\*\*([^*]+)\*\*\*/g, '$1');
  s = s.replace(/\*\*([^*]+)\*\*/g, '$1');
  s = s.replace(/\*([^*]+)\*/g, '$1');
  s = s.replace(/~~([^~]+)~~/g, '$1');
  s = s.replace(/__([^_]+)__/g, '$1');
  // 标题符
  s = s.replace(/^#{1,6}\s+/gm, '');
  // 引用符
  s = s.replace(/^>\s?/gm, '');
  // 列表符
  s = s.replace(/^\s*[-*+]\s+/gm, '• ');
  // 表格：按行保留文本
  s = s.split('\n').filter((line) => !/^\s*\|?[\s:|-]+\|?\s*$/.test(line) || line.includes('|') === false || /\S/.test(line.replace(/[\s:|-]/g, ''))).join('\n');
  s = s.replace(/^\s*\|/gm, '').replace(/\|\s*$/gm, '');
  // 折叠的连续空行
  s = s.replace(/\n{3,}/g, '\n\n');
  return s.trim();
}

/**
 * 剥掉模型偶尔给整条回复套上的那层方括号（2026-10-20，实锤来自会话存档：
 * send_message 的参数就是 "[那不就是纯躺平了]"）。上下文里 [图片] [表情] [语音]
 * [引用 …] 这类系统媒体标记太多，小模型会照猫画虎把自己的整条回复也包进一层
 * 方括号 —— 用户看到的就是一句话戴了个玻璃罩子。
 *
 * 刻意收得极窄，只处理确证的失败形态，其它内容一律不碰：
 *   ① 去掉首尾空白后，整条消息恰好是**一个**方括号组；
 *   ② 内部 ≤60 字、不含换行、不含嵌套方括号（`[[x]]` 不匹配，不会剥成 `[x]`）；
 *   ③ 内部不是 CQ 码（[CQ:xxx] 是 OneBot 的功能语法，剥了就坏）；
 *   ④ 只剥一层，剥完不再递归。
 */
export function unwrapStrayBrackets(text) {
  const s = String(text ?? '');
  const m = s.match(/^\s*\[([^\[\]\n]{1,60})\]\s*$/);
  if (!m) return s;
  const inner = m[1].trim();
  if (!inner) return s;
  // 2026-11-28 修：除 CQ 码外，模型还会照着存档里的标记发"整条 = [图片] /
  // [引用 张三：你好] / [表情包:xx]"——这些剥完壳就成了裸字"图片"发进群。
  // 与 util.js sanitizeUserText 的标记白名单同口径：凡是我们自己归档标记
  // 开头的整条方括号一律不剥，原样保留。
  if (/^(?:CQ:|引用|图片|表情|语音|视频|文件|卡片消息|合并转发|拍一拍|表情回应|撤回)/i.test(inner)) return s;
  return inner;
}

/**
 * QQ 聊天文本的最后一层“去 AI 味”清洗。
 * 只做确定性、低风险的事：
 *  - 去零宽字符；
 *  - 去“当然可以，/以下是，”这类客服开场（必须带标点且后面还有内容）；
 *  - 去“希望这个回答对你有帮助”这类结尾；
 *  - 合并重复标点；
 *  - 非代码文本去掉行首 bullet/编号；
 *  - 40 字以内的单行去掉句末句号。
 * 不改写句子、不碰代码（检测到代码特征就跳过列表符处理）。
 */
export function humanizeChatText(text) {
  let s = String(text ?? '').trim();
  if (!s) return '';
  s = s.replace(/[\u200b-\u200d\ufeff]/g, '');
  // 代码特征：不仅用于“去列表符”，也用于挡住会改写正文的语义替换（见下方 socialJudge）。
  const looksCodey = /[{};]|=>|\b(?:const|let|var|function|class|import|export|def|return)\b/.test(s);
  // 客服开场：必须带标点，且后面还有内容 —— 单独一句“好的”不能被吃掉
  s = s.replace(/^(?:当然可以|好的|没问题|以下是|下面是|我来帮你(?:看看|分析|解释)?)[，,、：:]\s*/u, '');
  // 自报 AI / 论文式连接词：带标点才删，避免误伤“最后他还是走了”这类正文
  s = s.replace(/^(?:作为(?:一个)?(?:AI|人工智能|语言模型|助手))[，,、：:]\s*/u, '');
  // AI 自报的其它常见变体（不是“作为AI”开头，但同样是自曝）
  s = s.replace(/^(?:我只是(?:一个|个)?(?:程序|AI|人工智能|语言模型)|我没有(?:真实)?的?(?:情感|感情|情绪))[，,。、：:\s]*/u, '');
  // 亲密动作词单独开头：只处理“抱抱，/摸摸，/乖，”这种，不碰“乖你个头”
  s = s.replace(/^(?:抱抱|摸摸|乖)(?=[，,。！!\s]|$)[，,。！!\s]*/u, '');
  if (!looksCodey) s = s.replace(/(?:我理解你的感受|我懂你的感受|我明白你的感受)/gu, '懂');
  s = s.replace(/(^|[。！？!?\n])\s*(?:首先|其次|再次|最后|另外|此外|总之|综上|总而言之|总的来说|值得注意的是|需要指出的是|不难发现|由此可见|需要强调的是)[，,、：:]\s*/g, '$1');
  // 书面语/汇报腔 → 群聊口语（2026-11-28：用户反馈“这条我认 / 这个我记下了”不像口语）。
  // 只替换完整短语，后面必须跟标点/空白/结尾，避免把正文里的半句改坏。
  s = s.replace(/这个我记下了(?=[，。！？!?,\s]|$)/gu, '记住了');
  s = s.replace(/这条我认(?=[，。！？!?,\s]|$)/gu, '行 我认');
  s = s.replace(/我理解你的意思(?=[，。！？!?,\s]|$)/gu, '懂了');
  s = s.replace(/我明白了(?=[，。！？!?,\s]|$)/gu, '懂了');
  s = s.replace(/我会注意的(?=[，。！？!?,\s]|$)/gu, '好');
  s = s.replace(/你说得对(?=[，。！？!?,\s]|$)/gu, '确实');
  s = s.replace(/我同意你的看法(?=[，。！？!?,\s]|$)/gu, '确实');
  s = s.replace(/感谢你的建议(?=[，。！？!?,\s]|$)/gu, '谢了');
  s = s.replace(/我记下了(?=[，。！？!?,\s]|$)/gu, '记住了');
  // 2026-11-28：金句式判词尾巴（用户反馈“完全不像人”）。只在句尾、且是固定判词时削，
  // 不碰正文里的“说白了，我不想去”这种。
  s = s.replace(/[，,\s]\s*(?:这[笔本]?账算得(?:明白|清楚|过来)|这就是(?:现实|人生|规矩|人性)|说到底|归根结底|说白了)[。！!]?\s*$/u, '');
  // 乙女味/鲸鱼味：动作神态括号、“……”暧昧停顿、结尾开放式邀请
  s = s.replace(/[（(]\s*(?:笑|轻笑|苦笑|低声|小声|沉默|顿了顿|叹气|歪头|眨眼|点头|摇头|耸肩|摊手|扶额|捂脸|摸头|拍拍|抱抱|贴贴)\s*[）)]/g, '');
  // 2026-11-28 修（审查 P1）：这条原来是无守卫的 \*[^*\n]{1,12}\* —— 两个 `*`
  // 相距 ≤12 字符时把中间的**正文**当神态词吞掉（实测："我说**真的**，2*3 得 6"
  // → "我说*3 得 6"；"看下 2*3*4 的结果" → "看下 24 的结果"）。本函数对每条
  // 出站文本执行，等于静默改写要发进群的内容。
  // 修法（保住"删 *动作*"的原意图）：① 撞代码特征时整条跳过（与上方语义替换
  // 同一守卫）；② `*` 两侧不得紧贴字母数字或另一个 `*`（数学乘法 2*3、加粗
  // **xx** 的内侧星号直接排除），中文/标点/行首行尾不受影响——"*蹭蹭*"照删。
  if (!looksCodey) {
    s = s.replace(/(?<![\w*])\*([^*\n]{1,12})\*(?![\w*])/g, (whole, inner) => (
      // 空格包夹的单个字母数字 token 是乘号写法（2 * 3 * 4 / a * b * c），
      // 必须原样保留；其它仍是“神态词”边界，照旧删除。
      /^\s*[A-Za-z0-9]+\s*$/.test(inner) ? whole : ''
    ));
  }
  s = s.replace(/…{2,}/g, '…');
  s = s.replace(/[~～]+$/g, '');
  // 乙女味/客服味的开放式邀请：只在“前面已经说了一句”时删掉尾巴。
  // 单独一句“要不要我帮你带饭”“我可以陪你打一把”是正常邀请，不能吃成空串。
  s = s.replace(
    /(^|[。！!？?…\n])\s*(?:(?:如果你愿意|要是你愿意|想聊的话)[，,]?\s*我?(?:可以|能)?(?:陪你聊聊|陪你聊天|陪你说说话|听你说|听你讲)[^。！!？?\n]*|(?:需要的话|想聊的话)[，,]?\s*(?:随时)?(?:可以)?找我(?=[。！!？?\s]|$)[^。！!？?\n]*|随时(?:可以)?找我(?=[。！!？?\s]|$)[^。！!？?\n]*)[。！!？?]?\s*$/u,
    (m, lead) => (lead ? lead : m)
  );
  // 整条只有“如果你愿意，我可以陪你聊聊 / 随时找我”这类服务收尾：直接不发。
  s = s.replace(
    /^[。！!]?\s*(?:(?:如果你愿意|要是你愿意|想聊的话)[，,]?\s*我?(?:可以|能)?(?:陪你聊聊|陪你聊天|陪你说说话|听你说|听你讲)[^。！!？?\n]*|(?:需要的话|想聊的话)[，,]?\s*(?:随时)?(?:可以)?找我(?=[。！!？?\s]|$)[^。！!？?\n]*|随时(?:可以)?找我(?=[。！!？?\s]|$)[^。！!？?\n]*)[。！!？?]?\s*$/u,
    ''
  );
  // 客服结尾：只匹配固定的服务话术，不碰正文
  s = s.replace(/[。！!]?\s*(?:希望(?:这|以上)?(?:个|些)?(?:回答|内容|信息)?(?:对你)?有(?:所)?帮助|如果(?:你)?还有(?:其他)?问题[，,]?(?:随时|欢迎)[^。！!]*|有什么(?:可以|能)帮(?:你|您)的[^。！!]*)[。！!]?\s*$/u, '');
  // 2026-11-28：感情/钱相关的“旁白式判词”（“复合理由是豪 这感情挺务实”）。
  // 这类句子不是群友接梗，是给关系下结论；短句直接降级成“啊这”。
  const socialJudge = /(?:这|那)(?:感情|爱情|关系|婚姻|人性|现实|社会|生活|人生|世道)[^，。！？!?\n]{0,10}(?:挺|真|太|很|确实|就是|无非|不过|未免|有点)[^，。！？!?\n]{0,8}(?:务实|现实|真实|可笑|讽刺|残酷|赤裸|明白|清醒|通透|廉价|值钱|功利|势利)/u;
  if (!looksCodey && s.length <= 40 && socialJudge.test(s)
    && /(?:复合|结婚|恋爱|分手|对象|相亲|彩礼|感情|爱情|钱|豪|富)/u.test(s)) {
    s = '啊这';
  }
  // 重复标点：。。。 / ！！！ → 一个
  s = s.replace(/([。！？!?])\1+/g, '$1');
  // 非代码文本去掉行首 bullet / 编号（mdToPlain 会把 - 转成 •）
  if (!looksCodey) {
    s = s.replace(/^\s*[•·]\s+/gm, '');
    s = s.replace(/^\s*\d+[.、)]\s+/gm, '');
  }
  // 聊天短句通常不打句号；长文本/多行保留，避免影响代码和长说明
  if (!s.includes('\n') && s.length <= 40) s = s.replace(/[。．.]+$/u, '');
  return s.trim();
}

/** 按 QQ 单条消息长度上限切分（群消息一般 ≤ 4500 字，留余量）。 */

// 2026-11-29 BUGHUNT-Z1 BUG-6（P3）：只处理代理对不够 —— 👍🏻（基字符+肤色修饰符）、
// 🇨🇳（两枚 regional indicator）、👨‍👩‍👧（ZWJ 序列）都会在切点处被撕成两半，
// 群里看到"半块 emoji"。用 Intl.Segmenter 把切点对齐到字素簇边界。
let _graphemeSeg;
function graphemeSafeCut(text, target) {
  if (target <= 0) return target;
  try {
    const seg = _graphemeSeg || (_graphemeSeg = new Intl.Segmenter(undefined, { granularity: 'grapheme' }));
    let idx = 0;
    for (const { segment } of seg.segment(text)) {
      const next = idx + segment.length;
      if (next > target) return idx;
      idx = next;
    }
    return idx;
  } catch { return target; }
}

export function splitForQQ(text, max = 4000) {
  const safeMax = Number.isFinite(max) && max >= 1 ? Math.floor(max) : 4000;
  const parts = [];
  let rest = text;
  while (rest.length > safeMax) {
    // 2026-11-27 修（P3）：lastIndexOf 的上界须是 safeMax-1 —— 若换行恰在
    // safeMax 处，加上 eat=1 后本段长 safeMax+1，超出 QQ 单条上限 1 字符。
    let cut = rest.lastIndexOf('\n', safeMax - 1);
    let eat = 0;
    if (cut <= 0) {
      cut = safeMax;
    } else {
      eat = 1; // 换行符保留给前一段，避免拼接后丢换行
    }
    // 若切点正好落在代理对中间（emoji 等会被切成乱码），把切点前移一个码元
    const code = rest.charCodeAt(cut - 1);
    if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
    if (cut <= 0) {
      const first = rest.charCodeAt(0);
      const second = rest.charCodeAt(1);
      cut = (first >= 0xd800 && first <= 0xdbff && second >= 0xdc00 && second <= 0xdfff) ? 2 : 1;
      eat = 0;
    }
    // Z1 BUG-6：把切点再对齐到字素簇边界，避免组合 emoji / 国旗 / ZWJ 序列被切碎
    if (cut > 0) {
      const aligned = graphemeSafeCut(rest, cut);
      if (aligned > 0) cut = aligned;
    }
    parts.push(rest.slice(0, cut + eat));
    rest = rest.slice(cut + eat);
  }
  if (rest.length > 0) parts.push(rest);
  return parts;
}
