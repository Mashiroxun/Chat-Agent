// 消息链接 → 媒体转发（确定性触发的"调度"部分）
//
// ── 为什么单独成模块 ──────────────────────────────────────────────────────
// 这段逻辑（候选链接提取、多提供者的"谁认领谁处理"协商、失败文案的发送时机）
// 是纯逻辑，不碰网络也不碰 QQ。留在 app.js 的闭包里就只能靠起整个应用才能验证；
// 抽出来后测试可以直接用假的 provider 驱动它，把每条分支都走一遍。
//
// ── 定位：核心只做"调度"，不认识任何平台 ───────────────────────────────────
// 核心不知道 B站/抖音 长什么样，只负责：
//   ① 从消息文本里挑出候选链接（粗提取，不判断平台）
//   ② 把每个链接喂给 `media.download` 能力的所有提供者
//   ③ 谁认领（不返回 skip）谁处理，认领后就不再问了
// 于是"新增一个平台"= 新插件再提供一个 media.download，核心零改动。

/** 单条消息最多处理几个链接：防止有人刷一屏链接把下载队列压满。 */
export const MAX_MEDIA_LINKS_PER_MESSAGE = 3;

/**
 * 剥掉链接末尾的「中文说明性括号」：https://b23.tv/abc123(补档) → .../abc123
 *
 * 判据刻意收窄：括号内必须含非 ASCII 字符、且不含 ASCII 字母。
 *   · (补档) / (补档2) → 说明文字，剥掉后才能与裸短链正则的结果去重；
 *   · (bar) / Foo_(bar) → URL 路径本身（合法），保留，不能截断。
 *
 * 必须与下面的裸短链正则一起改：只改一边仍会产生两条候选。
 */
function stripTrailingAnnotation(u) {
  if (!u.endsWith(')')) return u;
  let depth = 0;
  let open = -1;
  for (let i = u.length - 1; i >= 0; i -= 1) {
    const ch = u[i];
    if (ch === ')') depth += 1;
    else if (ch === '(') {
      depth -= 1;
      if (depth === 0) { open = i; break; }
    }
  }
  if (open < 0) return u;
  const inner = u.slice(open + 1, -1);
  if (!inner || !/[^\x00-\x7f]/.test(inner) || /[A-Za-z]/.test(inner)) return u;
  return u.slice(0, open);
}

/**
 * 从文本里挑候选链接。
 *
 * 带协议的 http(s) 全收；另外单独认不带协议的裸短链 —— 群友经常直接粘
 * `b23.tv/xxxx` 或 `v.douyin.com/xxxx`（分享文案里常把协议头吃掉）。
 *
 * ⚠️ 这里**不判断平台**。平台归属由提供者自己认（它手里才有精确解析器），
 * 否则核心就得维护"每个平台的链接长什么样"。
 */
export function extractCandidateUrls(text, max = MAX_MEDIA_LINKS_PER_MESSAGE) {
  const s = String(text || '');
  // 2026-11-25 覆盖盲区修复：排除集补齐中文标点。原集合漏了 ；、：、（ 等，
  // 中文群里"链接A；链接B"会被吞成一条畸形 URL，第二条视频永远不转发。
  // ⚠️ 只补中文全角括号：ASCII '(' / ')' 在 URL 路径里合法（如 /Foo_(bar)），
  //   复审发现加上它们会把这类链接截断（2026-11-25 修）。原集合里的 ASCII ')'
  //   一并移除——句尾右括号用中文全角 '）' 已能覆盖常见场景。
  const found = [
    ...(s.match(/https?:\/\/[^\s"'<>，。！？；：、（）【】]+/gi) || []),
    // 2026-11-26 修（白板第七轮）：裸短链也要吃下路径里的 () 和 /，
    // 否则 https://b23.tv/Foo_(bar)/x 会被这条截成 https://b23.tv/Foo_，
    // 与带协议版本凑成两条候选（同一壁纸/视频处理两次）。
    ...(s.match(/(?:b23\.tv|v\.douyin\.com)\/[A-Za-z0-9_\-()\/]+/gi) || []).map((u) => `https://${u}`)
  ];
  const seen = new Set();
  const out = [];
  for (const raw of found) {
    // 归一化：去掉句末标点（中文语境里链接后面常紧跟句号）与尾部斜杠。
    // ⚠️ 尾部斜杠必须一并去掉：同一个链接会同时被上面的两条正则命中
    // （带协议的匹配保留 `/`，裸短链的匹配不含 `/`），不归一化就会出现
    // `https://v.douyin.com/xxx/` 和 `https://v.douyin.com/xxx` 两条，
    // 于是同一个视频被下载转发两次。
    // 2026-11-25 补：尾部标点同时覆盖中文全角（；：，。），否则中文注释会被拼进 URL。
    // 2026-11-25 复审：右括号配平裁剪。排除集不能含 ASCII ')'（否则 /Foo_(bar)
    // 被截断），但聊天里短链后常有句尾 ')'——带协议正则会把它吞进 URL，与裸
    // 短链正则的结果无法去重，同一视频被转发两次。
    // ⚠️ 终审发现：必须先配平括号再剥标点，且反复到稳定 —— `.../abc.)` 先剥
    // 标点会停在 `.../abc.)`（末字符非标点），再裁 ')' 后暴露的 '.' 不再回扫。
      let u = String(raw);
      for (;;) {
        const before = u;
        // 中文尾注先剥：否则 "(补档)" 会让带协议版本与裸短链版本无法去重。
        u = stripTrailingAnnotation(u);
        u = u.replace(/[.,;:；：，。]+$/, '').replace(/\/+$/, '');
        // 2026-11-28 修（审查 P3）：原配平只处理"以 ) / ( 结尾"的形态 ——
        // `.../abc)补档`（ASCII 右括号后紧跟中文，尾注剥不掉时）串尾不是 ')'，
        // 未配平的右括号留在串里 → 畸形 URL 与干净短链两条候选并存、去重失效，
        // provider 认领失败还会多发一条失败提示。改为通用扫描：从左到右配平，
        // 遇到第一个"多出来的右括号"就地截断；尾部未配平的左括号照旧回剥。
        let opens = 0;
        let cutAt = -1;
        for (let i = 0; i < u.length; i++) {
          const ch = u[i];
          if (ch === '(') opens++;
          else if (ch === ')') {
            if (opens === 0) { cutAt = i; break; }
            opens--;
          }
        }
        if (cutAt >= 0) u = u.slice(0, cutAt);
        // 尾部未配平的左括号（'https://b23.tv/abc('）同样剥离
        while (u.endsWith('(')) u = u.slice(0, -1);
        if (u === before) break;   // 稳定：标点与括号都已处理干净
      }
    if (!u || seen.has(u)) continue;
    seen.add(u);
    out.push(u);
    if (out.length >= Math.max(1, Number(max) || MAX_MEDIA_LINKS_PER_MESSAGE)) break;
  }
  return out;
}

/**
 * 把候选链接依次交给提供者，谁认领谁处理。
 *
 * 失败处理的分工（刻意的）：
 *   · 普通失败只写日志 —— 自动触发的东西失败了不该往群里刷屏
 *   · 但提供者若给了 `friendly`，说明它认领了这条链接且失败对用户是有意义的
 *     （时长/体积超限之类），这时才提示一句
 *
 * @param {Array} urls              候选链接
 * @param {Array} providers         [{ skillId, fn }]，来自 getCapabilityProviders('media.download')
 * @param {object} ctx              { onebot, sender, kind, chatId }（会透传给 provider）
 * @param {Function} log
 * @returns {Promise<Array>} 每个链接的结果，便于测试与排障
 */
export async function dispatchMediaLinks({ urls, providers, ctx = {}, log = () => {} }) {
  const list = Array.isArray(urls) ? urls : [];
  const provs = Array.isArray(providers) ? providers : [];
  const outcomes = [];
  if (!list.length || !provs.length) return outcomes;

  const chatKey = `${ctx.kind}:${ctx.chatId}`;
  for (const url of list) {
    let settled = false;
    for (const p of provs) {
      let r = null;
      try {
        // 第三方 provider 只拿到认领链接所需的最小上下文：不能拿原始 onebot 跨群
        // 发送/读取消息，也不能拿原始 sender 绕过 SendQueue。内置、trusted、forge 安装
        // （fullHostAccess）保持旧行为；manifest 自报 qq_raw 不再提权。
        // media-download 本身仍走核心 sender。
        const providerCtx = p.fullHostAccess === true
          ? { url, ...ctx }
          : { url, kind: ctx.kind, chatId: ctx.chatId, text: ctx.text };
        r = await p.fn(providerCtx);
      } catch (error) {
        // provider 内部一般已 try/catch，这里再兜一层：一个提供者炸了不能连累别的
        log(`[media] ${p.skillId} 处理链接失败：${error?.message ?? error}`);
        continue;
      }
      if (!r || r.skip) continue;          // 不认领 → 把机会给下一个提供者

      settled = true;
      if (r.ok) {
        log(`[media] ${p.skillId} 已转发（${r.platform || '未知平台'}）：${r.title || url}`);
        outcomes.push({ url, skillId: p.skillId, status: 'handled', result: r });
        break;
      }

      log(`[media] ${p.skillId} 下载失败：${r.error || '未知原因'}`);
      outcomes.push({ url, skillId: p.skillId, status: 'failed', result: r });
      if (r.friendly) {
        try { await ctx.sender?.sendTextBatch?.(chatKey, [r.friendly]); } catch { /* 提示失败就算了 */ }
      }
      break;
    }
    if (!settled) outcomes.push({ url, status: 'skipped' });   // 没有任何提供者认领
  }
  return outcomes;
}
