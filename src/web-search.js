// 联网搜索（移植自原版 bingSearch）：Bing 中文搜索，无需 API key。
// 搜索请求本身用普通 fetch（搜索 URL 是管理端配置的可信地址，只需清洗查询词）；
// 对外抓取网页正文一律走 safe-fetch（web_fetch 工具）。
// ⚠️ L15 备注（2026-09-19）：主搜索的裸 fetch 属"管理员自伤面"而非远程可利用面
//    （URL 来自本机配置，不经模型/群友控制）。这里维持普通 fetch 的原因：
//    safe-fetch 会拒绝解析到内网的地址，而"搜索接口部署在自家内网/反代后"是
//    合法配置。真正的远程输入（模型传进来的 query）已由 sanitizeQuery 清洗。
import { getConfig } from './config.js';
import { safeFetch, validateFetchUrl } from './safe-fetch.js';
import { safeSlice } from './util.js';

/**
 * 搜索端点安全校验。
 *
 * 2026-11-23 修（P2）：Bing/各搜索 API 的 baseUrl 来自配置，原来直接裸 fetch，
 * 可指向内网/环回；POST 类还跟随 30x 跳到内网。这里统一先过 validateFetchUrl，
 * 并允许用 webSearch.allowPrivateEndpoints / allowLoopbackEndpoints 显式放行
 * 自建搜索服务（默认关闭）。POST 请求本身保留 body，但加 redirect:'error'。
 */
async function safeSearchEndpoint(raw) {
  const cfg = getConfig().webSearch || {};
  const { url } = await validateFetchUrl(String(raw ?? ''), {
    allowPrivate: cfg.allowPrivateEndpoints === true,
    allowLoopback: cfg.allowLoopbackEndpoints === true
  });
  return url.toString();
}

/** 查询词清洗：去 CQ 码、控制字符、超长截断（按码点截，不劈开 emoji）。 */
export function sanitizeQuery(query) {
  return safeSlice(String(query ?? '')
    .replace(/\[CQ:[^\]]*\]/gi, ' ')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim(), 120);
}

/**
 * 简化查询：去掉搜索口语与时间词，留下真正要搜的内容。
 * 例："帮我搜一下 今日 AI 新闻" → "AI 新闻"
 */
export function simplifyQuery(query) {
  return String(query ?? '')
    .replace(/(帮我|麻烦|请)?\s*(搜一下|搜索一下|搜索|搜搜|查一下|查询一下|查询|找一下|找找|搜|查)/g, ' ')
    // 2026-11-27：时间词后面常跟“的”（“查一下最近的原神攻略”），
    // 只删时间词会留下孤零零的“的”。把“最近的”当一个整体删掉；
    // 但“的士 / 的哥 / 的确 / 的话”里的“的”是词的一部分，负向断言保留。
    .replace(/(今日|今天|昨日|昨天|明天|明日|最新|最近|近期)\s*的?(?!(?:士|哥|姐|确|话|黎波里))/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * 提取关键词：拉丁词按词取；中文按相邻二元词（bigram）滑窗取。
 * 用于搜索引擎结果的相关性打分/重排。
 */
export function queryKeywords(query) {
  const s = String(query ?? '');
  const latin = s.match(/[A-Za-z][A-Za-z0-9_.-]*/g) || [];
  const bigrams = [];
  for (const run of s.match(/[一-鿿]+/g) || []) {
    for (let i = 0; i < run.length - 1; i++) bigrams.push(run.slice(i, i + 2));
  }
  return { latin, bigrams };
}

// 2026-11-28 加（审查 P3）：POST provider 的响应体原来裸 res.json() —— 只有
// 超时没有体积防线（safe-fetch 的限量只覆盖 Bing GET 与图搜）。端点异常返回
// 超大 body 时无内存护栏。读流限量（默认 8MB）后手动 JSON.parse。
async function readJsonCapped(res, { maxBytes = 8 * 1024 * 1024 } = {}) {
  const reader = res.body?.getReader?.();
  if (!reader) {
    const text = await res.text();
    return JSON.parse(text);
  }
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > maxBytes) {
      try { await reader.cancel(); } catch { /* ignore */ }
      throw new Error(`搜索响应超过体积上限（${Math.round(maxBytes / 1048576)}MB），已中止`);
    }
    chunks.push(value);
  }
  const totalLen = chunks.reduce((n, c) => n + c.length, 0);
  const merged = new Uint8Array(totalLen);
  let offset = 0;
  for (const c of chunks) { merged.set(c, offset); offset += c.length; }
  return JSON.parse(new TextDecoder().decode(merged));
}

function decodeHtml(s) {
  // 2026-11-28 修（审查 P3）：① 不解码数字实体（&#20013; 之类原样残留，中文
  // 结果页对非 ASCII 常用数字实体）；② 命名实体先于 &amp; 解码造成双重解码
  // （&amp;lt; → &lt;）。与 tools.js 的 decodeAnnouncementText 同口径：
  // 先解数字/命名实体，**最后**解 &amp;。
  // 2026-11-29 补：第三方页面可能带越界码点（&#x110000; / &#99999999;），
  // 裸 fromCodePoint 会抛 RangeError 打断整次搜索；越界/非字符实体保留原文。
  const numericEntity = (n, raw) => {
    if (!Number.isInteger(n) || n < 0 || n > 0x10FFFF || (n >= 0xD800 && n <= 0xDFFF)) return raw;
    try { return String.fromCodePoint(n); } catch { return raw; }
  };
  return String(s ?? '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&#x([0-9a-f]+);/gi, (raw, h) => numericEntity(parseInt(h, 16), raw))
    .replace(/&#(\d+);/g, (raw, d) => numericEntity(Number(d), raw))
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Bing 结果页解析（b_algo 结果块）。
 * bingSearch（主搜索）与自定义 bing 类型共用这一份 —— 之前两处各写一遍，
 * 单边改解析规则另一边悄悄漂移（原 bingSearchWithUrl 的注释甚至已与实现脱节）。
 * 返回 [{ title, url, snippet }]，失败抛错（页面改版/非 200）。
 */
async function fetchBingoResults(searchUrl, query, maxResults) {
  const url = new URL(searchUrl);
  url.searchParams.set('q', query);
  const cfg = getConfig().webSearch || {};
  const target = await safeSearchEndpoint(url.toString());
  const res = await safeFetch(target, {
    headers: {
      'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
      'accept-language': 'zh-CN,zh;q=0.9'
    },
    timeoutMs: 15000,
    maxBytes: 2 * 1024 * 1024,
    allowPrivate: cfg.allowPrivateEndpoints === true,
    allowLoopback: cfg.allowLoopbackEndpoints === true
  });
  if (res.statusCode !== 200) throw new Error(`搜索服务 HTTP ${res.statusCode}`);
  // 2026-11-28：把"页面里有没有 b_results 结果容器"一并带回 —— 调用方据此区分
  // "真的没有结果"（返回空数组，走友好分支）与"页面结构改版"（抛错）。
  const hasContainer = /class="[^"]*b_results/i.test(String(res.body || ''));
  return { results: parseBingResults(res.body, maxResults), hasContainer };
}

/** 从 Bing HTML 里解析 b_algo 块（纯函数，测试可直接驱动）。 */
export function parseBingResults(html, maxResults = 6) {
  const results = [];
  const seen = new Set();
  for (const block of String(html ?? '').split('<li class="b_algo"').slice(1)) {
    // 2026-11-28 修（审查 P3）：标题链接优先从 <h2> 里取 —— 原来"块内第一个
    // <a href>"，Bing 块内出现来源链接/广告位时整块错位。
    const h2 = block.match(/<h2[^>]*>([\s\S]*?)<\/h2>/i);
    const hrefMatch = (h2 && h2[1].match(/<a[^>]+href="(https?:\/\/[^"]+)"/i))
      || block.match(/<a[^>]+href="(https?:\/\/[^"]+)"/i);
    if (!hrefMatch) continue;
    const urlStr = decodeHtml(hrefMatch[1]);
    // 2026-11-28 修（审查 P3）：同一 URL 去重（原来同一链接两条都进结果）。
    const dedupeKey = urlStr.toLowerCase();
    if (seen.has(dedupeKey)) continue;
    const titleMatch = h2 || block.match(/<h2[^>]*>([\s\S]*?)<\/h2>/i);
    const title = titleMatch ? decodeHtml(titleMatch[1]) : '';
    const snippetMatch = block.match(/<p[^>]*>([\s\S]*?)<\/p>/i);
    const snippet = snippetMatch ? decodeHtml(snippetMatch[1]) : '';
    if (urlStr && title) {
      seen.add(dedupeKey);
      results.push({ title, url: urlStr, snippet });
    }
    if (results.length >= maxResults) break;
  }
  return results;
}

/** Bing 搜索（解析 b_algo 结果块）。searchUrl 可在配置中替换（测试/换引擎）。 */
export async function bingSearch(query) {
  const cfg = getConfig().webSearch ?? {};
  const searchUrl = String(cfg.searchUrl || 'https://cn.bing.com/search');
  const maxResults = Math.max(1, Math.min(10, Number(cfg.maxResults) || 6));
  // 2026-11-28 修（审查 P3）：区分"真的没有结果"与"页面结构改版" —— 原来两者
  // 都抛"改版"，web_search 工具里"没有搜到结果，试试换关键词"的友好分支对
  // 默认 bing provider 永不可达，模型拿到误导性诊断。判据：页面里还有 b_algo
  // 容器（b_results）但没解析出条目 → 无结果返回空数组；连容器都没有才算改版。
  const { results, hasContainer } = await fetchBingoResults(searchUrl, sanitizeQuery(query), maxResults);
  if (!results.length) {
    if (hasContainer) return { query, results: [] };
    throw new Error('搜索没有解析到结果（引擎页面结构可能已改版）');
  }
  return { query, results };
}

/** 给工具用的统一入口：搜索 + 紧凑序列化。 */
export async function webSearch(query) {
  const clean = sanitizeQuery(query);
  if (!clean) throw new Error('查询词为空');
  const cfg = getConfig().webSearch ?? {};
  const provider = String(cfg.provider || 'bing').toLowerCase();
  if (provider === 'deepseek') return deepSeekSearch(clean);
  if (provider === 'zhipu') return zhipuSearch(clean);
  if (provider === 'bocha') return bochaSearch(clean);
  if (provider === 'baidu') return baiduSearch(clean);
  if (provider === 'metaso') return metasoSearch(clean);
  // 自定义：'custom'（旧单槽位）或 'custom:<id>'（设置页添加的多个之一）
  if (provider === 'custom' || provider.startsWith('custom:')) {
    return customSearch(clean, provider);
  }
  return bingSearch(clean);
}

/**
 * DeepSeek 服务端原生搜索（Responses API，web_search 工具）。
 * 文档：https://api-docs.deepseek.com/zh-cn/guides/responses_api
 * 说明：搜索在 DeepSeek 服务端完成并注入上下文，客户端能拿到的是模型基于
 * 搜索结果生成的最终回答；URL/标题/摘要为黑盒，拿不到结构化来源。适合
 * “只要能搜到并总结”的场景；需要引用列表时请用 Bing / 其他搜索 API。
 */
export async function deepSeekSearch(query) {
  const cfg = getConfig().webSearch?.deepseek ?? {};
  const apiKey = String(cfg.apiKey || process.env.DEEPSEEK_API_KEY || '').trim();
  if (!apiKey) throw new Error('DeepSeek 搜索需要 API Key（设置里填，或环境变量 DEEPSEEK_API_KEY）');
  const baseUrl = String(cfg.baseUrl || 'https://api.deepseek.com/responses').replace(/\/+$/, '');
  const model = String(cfg.model || 'deepseek-v4-flash');
  const safeBase = await safeSearchEndpoint(baseUrl);

  const res = await fetch(safeBase, {
    method: 'POST',
    redirect: 'error',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`
    },
    body: JSON.stringify({
      model,
      input: `请联网搜索并回答（用中文，简洁、只给结论和关键信息）：${query}`,
      tools: [{ type: 'web_search' }],
      stream: false
    }),
    signal: AbortSignal.timeout(Math.max(10000, Number(cfg.timeoutMs) || 60000))
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`DeepSeek 搜索 HTTP ${res.status}：${text.slice(0, 300)}`);
  }
  const data = await readJsonCapped(res).catch(() => { throw new Error('DeepSeek 搜索返回了无法解析的 JSON'); });
  const outputText = String(data?.output_text ?? '').trim();
  if (!outputText) {
    // 兼容不同字段位置
    const alt = data?.output?.find?.((item) => item?.type === 'message' && item?.content?.length)
      ?.content?.map((c) => c?.text ?? '').join('') ?? '';
    if (!alt) throw new Error('DeepSeek 搜索没有返回文本（可能是模型不支持 web_search 工具）');
    return { query, results: [{ title: 'DeepSeek 搜索', url: '', snippet: alt }] };
  }
  return { query, results: [{ title: 'DeepSeek 搜索', url: '', snippet: outputText }] };
}

/** 抓取网页正文（走 safe-fetch 的 SSRF 全防护）。
 * browseLocked：浏览锁定开启时必须传 true —— safeFetch 会逐跳校验
 * （含重定向目标）是否在白名单内。web_fetch 工具曾经漏传这个参数，
 * 锁定开启时模型照样能抓任意站点，白名单形同虚设。 */
export async function webFetch(url, { browseLocked = false } = {}) {
  // ⚠️ 显式提高读取上限（2026-10-08）：safeFetch 的默认文本上限是 50KB，
  //   很多正常页面光 HTML 就 >50KB → 正文/图片会被无声截掉。
  //   工具的**输出**另有 2 万字符的硬截断，所以放宽抓取上限只是"让截断发生在该发生的地方"。
  const result = await safeFetch(url, { browseLocked, maxBytes: WEB_FETCH_MAX_BYTES });
  return result;
}

/** 智谱 Web Search API（结构化结果：标题/链接/摘要/网站名/日期）。 */
export async function zhipuSearch(query) {
  const cfg = getConfig().webSearch?.zhipu ?? {};
  const apiKey = String(cfg.apiKey || process.env.ZHIPU_API_KEY || '').trim();
  if (!apiKey) throw new Error('智谱搜索需要 API Key（设置里填，或环境变量 ZHIPU_API_KEY）');
  const endpoint = String(cfg.baseUrl || 'https://open.bigmodel.cn/api/paas/v4/web_search').replace(/\/+$/, '');
  const engine = String(cfg.engine || 'search_std');
  const count = Math.min(50, Math.max(1, Number(cfg.count) || 10));
  const safeEndpoint = await safeSearchEndpoint(endpoint);

  const res = await fetch(safeEndpoint, {
    method: 'POST',
    redirect: 'error',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`
    },
    body: JSON.stringify({ search_engine: engine, search_query: query, count }),
    signal: AbortSignal.timeout(Math.max(10000, Number(cfg.timeoutMs) || 20000))
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`智谱搜索 HTTP ${res.status}：${text.slice(0, 300)}`);
  }
  const data = await readJsonCapped(res).catch(() => { throw new Error('智谱搜索返回了无法解析的 JSON'); });
  const arr = Array.isArray(data?.search_result) ? data.search_result : [];
  const results = arr
    .filter((r) => r?.link || r?.url)
    .map((r) => ({
      title: String(r.title ?? r.name ?? '').trim() || '（无标题）',
      url: String(r.link ?? r.url ?? ''),
      snippet: String(r.content ?? r.summary ?? '').trim()
    }))
    .slice(0, Math.max(1, Number(getConfig().webSearch?.maxResults) || 6));
  if (!results.length) throw new Error('智谱搜索没有返回有效结果（检查 API Key 或搜索引擎编码）');
  return { query, results };
}

/** 博查 Web Search API（国内中文优化，网页结果在 data.webPages.value）。 */
export async function bochaSearch(query) {
  const cfg = getConfig().webSearch?.bocha ?? {};
  const apiKey = String(cfg.apiKey || process.env.BOCHA_API_KEY || '').trim();
  if (!apiKey) throw new Error('博查搜索需要 API Key（设置里填，或环境变量 BOCHA_API_KEY）');
  const endpoint = String(cfg.baseUrl || 'https://api.bochaai.com/v1/web-search').replace(/\/+$/, '');
  const count = Math.min(50, Math.max(1, Number(cfg.count) || 10));
  const safeEndpoint = await safeSearchEndpoint(endpoint);

  const res = await fetch(safeEndpoint, {
    method: 'POST',
    redirect: 'error',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`
    },
    body: JSON.stringify({ query, count, freshness: 'noLimit', summary: false }),
    signal: AbortSignal.timeout(Math.max(10000, Number(cfg.timeoutMs) || 20000))
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`博查搜索 HTTP ${res.status}：${text.slice(0, 300)}`);
  }
  const data = await readJsonCapped(res).catch(() => { throw new Error('博查搜索返回了无法解析的 JSON'); });
  if (data?.code && Number(data.code) !== 200) {
    throw new Error(`博查搜索 API 错误（code ${data.code}）：${data.message || data.msg || '未知'}`);
  }
  const arr = Array.isArray(data?.data?.webPages?.value) ? data.data.webPages.value : [];
  const results = arr
    .filter((r) => r?.url)
    .map((r) => ({
      title: String(r.name ?? r.title ?? '').trim() || '（无标题）',
      url: String(r.url ?? ''),
      snippet: String(r.snippet ?? r.summary ?? r.content ?? '').trim()
    }))
    .slice(0, Math.max(1, Number(getConfig().webSearch?.maxResults) || 6));
  if (!results.length) throw new Error('博查搜索没有返回网页结果');
  return { query, results };
}

/** 百度千帆 AI Search（web_search，返回 references）。 */
export async function baiduSearch(query) {
  const cfg = getConfig().webSearch?.baidu ?? {};
  const apiKey = String(cfg.apiKey || process.env.BAIDU_SEARCH_API_KEY || '').trim();
  if (!apiKey) throw new Error('百度搜索需要 API Key（设置里填，或环境变量 BAIDU_SEARCH_API_KEY）');
  const endpoint = String(cfg.baseUrl || 'https://qianfan.baidubce.com/v2/ai_search/web_search').replace(/\/+$/, '');
  const topK = Math.min(10, Math.max(1, Number(cfg.count) || 6));
  const safeEndpoint = await safeSearchEndpoint(endpoint);

  const res = await fetch(safeEndpoint, {
    method: 'POST',
    redirect: 'error',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`
    },
    body: JSON.stringify({
      messages: [{ role: 'user', content: query }],
      search_source: 'baidu_search_v2',
      resource_type_filter: [{ type: 'web', top_k: topK }]
    }),
    signal: AbortSignal.timeout(Math.max(10000, Number(cfg.timeoutMs) || 20000))
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`百度搜索 HTTP ${res.status}：${text.slice(0, 300)}`);
  }
  const data = await readJsonCapped(res).catch(() => { throw new Error('百度搜索返回了无法解析的 JSON'); });
  if (data?.error_code && Number(data.error_code) !== 0) {
    throw new Error(`百度搜索 API 错误（code ${data.error_code}）：${data.error_msg || data.message || '未知'}`);
  }
  const arr = Array.isArray(data?.references) ? data.references : [];
  const results = arr
    .filter((r) => r?.url || r?.link)
    .map((r) => ({
      title: String(r.title ?? r.name ?? '').trim() || '（无标题）',
      url: String(r.url ?? r.link ?? ''),
      snippet: String(r.content ?? r.snippet ?? r.summary ?? '').trim()
    }))
    .slice(0, Math.max(1, Number(getConfig().webSearch?.maxResults) || 6));
  if (!results.length) throw new Error('百度搜索没有返回有效结果');
  return { query, results };
}

/** 秘塔 AI 搜索（metaso.cn，每天 100 次免费）。 */
export async function metasoSearch(query) {
  const cfg = getConfig().webSearch?.metaso ?? {};
  const apiKey = String(cfg.apiKey || process.env.METASO_API_KEY || '').trim();
  const endpoint = String(cfg.baseUrl || 'https://metaso.cn/api/open/v1/search').replace(/\/+$/, '');
  const safeEndpoint = await safeSearchEndpoint(endpoint);

  const res = await fetch(safeEndpoint, {
    method: 'POST',
    redirect: 'error',
    headers: {
      'content-type': 'application/json',
      ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {})
    },
    body: JSON.stringify({ query, top_k: Math.min(10, Math.max(1, Number(cfg.count) || 6)) }),
    signal: AbortSignal.timeout(Math.max(10000, Number(cfg.timeoutMs) || 20000))
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`秘塔搜索 HTTP ${res.status}：${text.slice(0, 300)}`);
  }
  const data = await readJsonCapped(res).catch(() => { throw new Error('秘塔搜索返回了无法解析的 JSON'); });
  const arr = Array.isArray(data?.results) ? data.results
    : Array.isArray(data?.data) ? data.data
    : Array.isArray(data?.sources) ? data.sources
    : [];
  const results = arr
    .filter((r) => r?.url || r?.link)
    .map((r) => ({
      title: String(r.title ?? r.name ?? '').trim() || '（无标题）',
      url: String(r.url ?? r.link ?? ''),
      snippet: String(r.content ?? r.snippet ?? r.summary ?? '').trim()
    }))
    .slice(0, Math.max(1, Number(getConfig().webSearch?.maxResults) || 6));
  if (!results.length) throw new Error('秘塔搜索没有返回有效结果（可能已用完免费额度或接口地址需要更新）');
  return { query, results };
}

/**
 * 解析自定义搜索配置。
 * providerId 形如 'custom:abc123' 时从 webSearch.providers 数组里取对应项；
 * 否则退回旧的单槽位 webSearch.custom（兼容早期配置）。
 */
function resolveCustomConfig(providerId = null) {
  const ws = getConfig().webSearch ?? {};
  if (providerId && String(providerId).startsWith('custom:')) {
    const id = String(providerId).slice('custom:'.length);
    const found = (Array.isArray(ws.providers) ? ws.providers : []).find((p) => String(p?.id) === id);
    if (found) return found;
    // 列表里找不到 → 回退单槽位，避免配置丢失后完全搜不了
  }
  return ws.custom ?? {};
}

/**
 * 用户自定义的搜索服务（provider = 'custom' 或 'custom:<id>'）。
 *
 * 两种类型：
 *   - 'openai'：POST 一个 JSON 搜索接口。为兼容各家实现，会尝试多种常见请求体字段
 *     （query / q / messages）与响应结构（results / data / sources / references / webPages）。
 *     适合 SearXNG、Tavily、自建聚合搜索等。
 *   - 'bing'：GET 一个搜索页并用 b_algo 块解析（兼容 Bing 结果格式的引擎，如部分 SearXNG 实例）。
 */
export async function customSearch(query, providerId = null) {
  const cfg = resolveCustomConfig(providerId);
  const type = String(cfg.type || 'openai').toLowerCase();

  if (type === 'bing') {
    return bingSearchWithUrl(query, String(cfg.baseUrl || ''));
  }

  const endpoint = String(cfg.baseUrl || '').replace(/\/+$/, '');
  if (!endpoint) throw new Error('自定义搜索未配置接口地址（设置 → 模型与搜索 → 搜索服务 → 搜索提供方）');
  const apiKey = String(cfg.apiKey || '').trim();
  const model = String(cfg.model || '').trim();
  const topK = Math.min(10, Math.max(1, Number(cfg.count) || 6));
  const safeEndpoint = await safeSearchEndpoint(endpoint);

  // 兼容多种请求体：优先 query / q，带 model 时额外附上 messages（Responses API 风格）
  const body = { query, q: query, top_k: topK, count: topK };
  if (model) {
    body.model = model;
    body.messages = [{ role: 'user', content: query }];
  }

  const res = await fetch(safeEndpoint, {
    method: 'POST',
    redirect: 'error',
    headers: {
      'content-type': 'application/json',
      ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {})
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(Math.max(10000, Number(cfg.timeoutMs) || 20000))
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`自定义搜索 HTTP ${res.status}：${text.slice(0, 300)}`);
  }
  const data = await readJsonCapped(res).catch(() => { throw new Error('自定义搜索返回了无法解析的 JSON'); });

  // 兜住各家字段名
  const arr = Array.isArray(data?.results) ? data.results
    : Array.isArray(data?.data) ? data.data
    : Array.isArray(data?.sources) ? data.sources
    : Array.isArray(data?.references) ? data.references
    : Array.isArray(data?.webPages?.value) ? data.webPages.value
    : Array.isArray(data) ? data
    : [];

  const results = arr
    .filter((r) => r && (r.url || r.link))
    .map((r) => ({
      title: String(r.title ?? r.name ?? r.headline ?? '').trim() || '（无标题）',
      url: String(r.url ?? r.link ?? ''),
      snippet: String(r.content ?? r.snippet ?? r.summary ?? r.body ?? '').trim()
    }))
    .slice(0, Math.max(1, Number(getConfig().webSearch?.maxResults) || 6));
  if (!results.length) {
    throw new Error('自定义搜索没有返回可识别的结果（请检查接口返回是否包含 results/data/sources 等数组，或改用 bing 类型抓页面）');
  }
  return { query, results };
}

/** 用指定 URL 跑一次 Bing 结果解析（供自定义 bing 类型复用，与主搜索共用同一实现）。 */
async function bingSearchWithUrl(query, searchUrl) {
  const cfg = getConfig().webSearch ?? {};
  const url = String(searchUrl || cfg.searchUrl || 'https://cn.bing.com/search');
  const maxResults = Math.max(1, Math.min(10, Number(cfg.maxResults) || 6));
  const { results, hasContainer } = await fetchBingoResults(url, query, maxResults)
    .catch((error) => { throw new Error(`自定义搜索（bing 类型）：${error?.message ?? error}`); });
  // 2026-11-29 修（回归复查 P3）：与主搜索 bingSearch 同款分流 —— 页面还有
  // b_results 容器只是没解析出条目 = 真的没结果（返回空走友好分支），连容器
  // 都没有才算引擎改版。原来"没搜到"被伪装成"改版"，工具的友好分支不可达。
  if (!results.length) {
    if (hasContainer) return { query, results: [] };
    throw new Error('自定义搜索（bing 类型）没有解析到结果，请确认该引擎返回 b_algo 结构');
  }
  return { query, results };
}

// ══════════════════════════════════════════════════════════════════════════
// 图片搜索与站内搜索（供 send_image / search_images 工具使用）
// ══════════════════════════════════════════════════════════════════════════
//
// 为什么单独一组函数，而不是复用 webSearch：
//   webSearch 返回的是**网页链接**，模型拿到后往往"再抓一次页面、再从中挑图"，
//   多两轮工具调用。发图场景需要的是**图片直链**，直接给它，省一轮。
//
// 注意：这两个解析器依赖搜索引擎的 HTML 结构，**页面改版就会失效**。
// 所以失败时抛错而不是返回空数组 —— 让调用方知道"是解析坏了"而不是"没结果"。

/**
 * 站内搜索：把 `{query}` 模板替换成 URL 编码的关键词。
 *
 * 配合 browseLock 使用：锁定站点 + 站内搜索模板 = "机器人只能在这几个站里搜"。
 * 模板里没有 `{query}` 时按 Bing 的 `?q=` 约定兜底（而不是静默拼错 URL）。
 *
 * @param {string} template 形如 'https://example.com/search?q={query}'
 * @param {string} query 关键词
 * @returns {string} 完整 URL
 */
export function buildSiteSearchUrl(template, query) {
  const tpl = String(template ?? '').trim();
  if (!tpl) throw new Error('站内搜索模板为空');
  const q = String(query ?? '').trim();
  if (tpl.includes('{query}')) return tpl.replaceAll('{query}', encodeURIComponent(q));
  // 兼容 %s 写法（部分搜索站用这个占位）
  if (tpl.includes('%s')) return tpl.replaceAll('%s', encodeURIComponent(q));
  // 没有占位符：按是否已有 query string 决定拼 ?q= 还是 &q=
  return tpl + (tpl.includes('?') ? '&' : '?') + 'q=' + encodeURIComponent(q);
}

/** 从 HTML 里提取图片直链。相对路径补成绝对、去重、按出现顺序。 */
export function extractImageUrls(html, baseUrl = '', max = 10) {
  const out = [];
  const seen = new Set();
  const push = (raw) => {
    const s = String(raw ?? '').trim();
    if (!s) return;
    // 接受：绝对 http(s)、协议相对 //、根相对 /、普通相对（a.jpg / images/a.png）、data:
    // 普通相对路径必须有 baseUrl 才能补全，否则没有意义
    const isBareRelative = !/^https?:\/\//i.test(s) && !s.startsWith('//') && !s.startsWith('/') && !s.startsWith('data:');
    if (isBareRelative && !baseUrl) return;
    let abs = s;
    try {
      abs = s.startsWith('//') ? new URL(`https:${s}`).toString() : new URL(s, baseUrl || undefined).toString();
    } catch { return; }
    if (!/^https?:/i.test(abs)) return;          // 丢掉 data: 之类
    if (seen.has(abs)) return;
    seen.add(abs);
    out.push(abs);
  };
  // ① 各种懒加载属性优先（它们的优先级通常高于 src 里的占位图）
  for (const m of String(html ?? '').matchAll(/<img[^>]+>/gi)) {
    const tag = m[0];
    for (const attr of ['data-src', 'data-original', 'data-lazy-src', 'srcset', 'src']) {
      const mm = tag.match(new RegExp(`${attr}\\s*=\\s*["']([^"']+)["']`, 'i'));
      if (!mm) continue;
      // srcset 是 "url 1x, url2 2x" 形式，只取第一个 URL
      push(String(mm[1]).split(',')[0].trim().split(/\s+/)[0]);
      if (out.length >= max) return out;
    }
    if (out.length >= max) break;
  }
  if (out.length < max) {
    for (const m of String(html ?? '').matchAll(/["'](https?:\/\/[^"'\s]+\.(?:jpg|jpeg|png|gif|webp)(?:\?[^"'\s]*)?)["']/gi)) {
      push(m[1]);
      if (out.length >= max) break;
    }
  }
  return out.slice(0, Math.max(1, Number(max) || 10));
}

/** 从 HTML 里提炼可读正文（去标签、压空白），供 attachPageContents 之类的场景用。 */
export function extractPageDigest(html, _baseUrl = '', { maxChars = 6000, maxLinks = 24 } = {}) {
  const raw = String(html ?? '');
  // 先干掉 script/style/nav 这些纯噪音，否则正文里会混进一堆 JS
  const cleaned = raw
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ');
  const text = decodeHtml(cleaned.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
  const links = [];
  for (const m of cleaned.matchAll(/<a[^>]+href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
    if (links.length >= maxLinks) break;
    const href = String(m[1]).trim();
    if (!/^https?:\/\//i.test(href)) continue;
    const label = decodeHtml(m[2].replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
    if (label) links.push({ title: safeSlice(label, 80), url: href });
  }
  const cap = Math.max(200, Number(maxChars) || 6000);
  return { text: text.length > cap ? `${safeSlice(text, cap)}…（已截断）` : text, links, images: extractImageUrls(cleaned, _baseUrl, 10) };
}

// ── 图片搜索 ──────────────────────────────────────────────────────────────
//
// 2026-10-08 重写（用户报障「联网搜图经常搜不了」）。原实现有两处致命伤：
//   ① 抓的是**完整搜索页 HTML**，而 safe-fetch 的文本上限当时被硬编码成 50KB →
//      页面在结果数据之前就被截断 → 两个源都报"没解析到结果"。实测当时**两家 100% 全挂**。
//   ② 百度那条路已经彻底死了：`image.baidu.com/search/index` 现在只回一个 469 字节的
//      桩页（0 个直链字段），AJAX 接口 `acjson` 直接回 `{"antiFlag":1,"message":"Forbid spider access"}`；
//      搜狗的 `napi` 也回 `{"status":1,"info":"forbid"}`。所以百度源已删除。
// 现在：**360 图搜 JSON 接口**（主）+ **Bing images/async 片段**（备）。
// 解析抽成纯函数，可被测试直接驱动。
const IMG_FETCH_MAX_BYTES = 1024 * 1024;   // 实测图搜响应 ~90KB，给到 1MB 足够
const WEB_FETCH_MAX_BYTES = 512 * 1024;    // 抓网页正文：50KB 太小（页面光 HTML 就常超）

/**
 * 解析 Bing `images/async` 片段里的图片直链（纯函数）。
 *
 * Bing 把结果塞在 `m="{&quot;murl&quot;:&quot;...&quot;}"` 这样的属性里（HTML 实体编码）。
 * 解析不出来就返回空数组，不抛错 —— 由调用方决定"这一源没结果 → 换源"。
 * @returns {string[]}
 */
export function parseBingImageUrls(html, limit = 8) {
  const n = Math.max(1, Number(limit) || 8);
  const out = [];
  const seen = new Set();
  for (const m of String(html ?? '').matchAll(/m="([^"]+)"/g)) {
    const raw = decodeHtml(m[1]).replace(/&quot;/g, '"');
    let url = '';
    try {
      const j = JSON.parse(raw);
      url = String(j.murl || j.mediaurl || '').trim();
    } catch {
      // 属性里偶尔不是合法 JSON（被截断），用正则兜一次
      const mm = raw.match(/"murl"\s*:\s*"([^"]+)"/);
      url = mm ? mm[1] : '';
    }
    if (!/^https?:\/\//i.test(url) || seen.has(url)) continue;
    seen.add(url);
    out.push(url);
    if (out.length >= n) break;
  }
  return out;
}

/**
 * 解析 360 图搜（`image.so.com/j`）的 JSON 响应（纯函数）。
 * 优先 https（发送链路对 http 直链更挑剔；360 的 https 走 CDN 更稳），
 * 顺序：thumb_bak → thumb → img。
 * @returns {string[]}
 */
export function parseSoImageUrls(data, limit = 8) {
  const n = Math.max(1, Number(limit) || 8);
  const list = Array.isArray(data?.list) ? data.list : [];
  const out = [];
  const seen = new Set();
  for (const it of list) {
    const cands = [it?.thumb_bak, it?.thumb, it?.img]
      .map((x) => String(x ?? '').trim())
      .filter((x) => /^https?:\/\//i.test(x));
    const ordered = cands.filter((x) => /^https:/i.test(x)).concat(cands.filter((x) => /^http:/i.test(x)));
    const pick = ordered.find((x) => !seen.has(x));
    if (!pick) continue;
    seen.add(pick);
    out.push(pick);
    if (out.length >= n) break;
  }
  return out;
}

/** 360 图搜（主源）：标准 JSON 接口，最稳。 */
export async function soImageSearch(query, { limit = 8, browseLocked = false } = {}) {
  const q = String(query ?? '').trim();
  if (!q) throw new Error('搜索关键词为空');
  const n = Math.max(1, Math.min(40, Number(limit) || 8));
  const url = `https://image.so.com/j?q=${encodeURIComponent(q)}&src=srp&sn=0&pn=${Math.max(n, 10)}`;
  const { body, truncated } = await safeFetch(url, { browseLocked, maxBytes: IMG_FETCH_MAX_BYTES });
  let data = null;
  try { data = JSON.parse(String(body ?? '')); } catch { data = null; }
  const urls = data ? parseSoImageUrls(data, n) : [];
  if (!urls.length) {
    throw new Error(`360 图搜没返回可用直链${truncated ? '（响应被截断）' : '（接口可能改版或限流）'}`);
  }
  return urls.map((u) => ({ title: q, url: u }));
}

/**
 * Bing 图搜（备源）。
 *
 * 用 `images/async` **片段**而不是完整搜索页：完整页 >200KB 且结果埋得很深，
 * 这个接口专供懒加载，体积小、结果集中。
 */
export async function bingImageSearch(query, { limit = 8, browseLocked = false } = {}) {
  const q = String(query ?? '').trim();
  if (!q) throw new Error('搜索关键词为空');
  const n = Math.max(1, Math.min(35, Number(limit) || 8));
  const url = `https://cn.bing.com/images/async?q=${encodeURIComponent(q)}`
    + `&first=0&count=${Math.max(n, 10)}&mmasync=1`;
  const { body, truncated } = await safeFetch(url, { browseLocked, maxBytes: IMG_FETCH_MAX_BYTES });
  const urls = parseBingImageUrls(body, n);
  if (!urls.length) {
    throw new Error(`Bing 图搜没解析到结果${truncated ? '（响应被截断）' : '（页面结构可能已改版）'}`);
  }
  return urls.map((u) => ({ title: q, url: u }));
}

/**
 * 图片搜索入口：按顺序试多个源，任一有结果就用。
 *
 * 为什么必须多源：这几家的接口都随时可能改版 / 封爬（2026-10-08 实测百度、搜狗都已封）。
 * 只押一个源的话，封掉当天功能就整个不可用。
 */
export async function searchImages(query, { limit = 8, browseLocked = false } = {}) {
  const q = String(query ?? '').trim();
  if (!q) throw new Error('搜索关键词为空');
  const n = Math.max(1, Math.min(12, Number(limit) || 8));
  const errors = [];
  for (const fn of [soImageSearch, bingImageSearch]) {
    try {
      const list = await fn(q, { limit: n, browseLocked });
      if (list.length) return list;
    } catch (error) {
      errors.push(`${fn.name}: ${error?.message ?? error}`);
    }
  }
  throw new Error(`图片搜索全部失败 —— ${errors.join('；')}`);
}

