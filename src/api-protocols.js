// API 协议适配层（2026-10-19）——「API 协议」下拉的下半场。
//
// 为什么单独一个模块：llm.js 已经 1180 行，而且它内部的一切（工具调用、
// Skill 请求改写、前缀缓存指纹、媒体预算、sameBody 预热）都建立在
// **OpenAI 形态**的 body 上。本模块的职责是把边界收窄到"发出去/收回来"两刻：
//
//   发送前：OpenAI 形态 body  →  buildProtocolRequest()  →  目标协议的 URL/headers/body
//   收到后：目标协议的 JSON   →  parseProtocolResponse() →  OpenAI 形态 {choices, usage, model}
//
// 这样 llm.js 的其余机制一字不改：Skill 改写的仍是 OpenAI 形态（各家中转站
// 的思考参数本来就按 OpenAI 兼容网关设计）、req-fp / body-lcp / media-cap
// 看到的仍是同一份 body，sameBody 逐字节预热照旧成立 —— 同一份 OpenAI body
// 经本模块的确定性翻译，落到线上仍是逐字节一致的请求。
//
// 支持的协议：
//   openai           OpenAI Chat Completions（现状，逐字节直通）
//   openai-responses OpenAI Responses API（/responses，DeepSeek 等也在用）
//   anthropic        Anthropic Messages API（x-api-key + content blocks）
//   google           Google Gemini generateContent（functionCall/functionResponse）
//   mistral          Mistral 官方 API（本身就是 OpenAI 兼容格式，仅默认端点不同）
//
// 注意：此项"不总是和模型相关联"——多数中转站（A6API 等）对各家模型都提供
// OpenAI 兼容协议，默认 openai 即可；只有直连官方端点或明确要求原生协议时才需要换。

// ── 协议目录 ────────────────────────────────────────────────────────────────

export const API_PROTOCOLS = [
  { id: 'openai', label: 'OpenAI (Chat Completions)' },
  { id: 'openai-responses', label: 'OpenAI (Responses API)' },
  { id: 'anthropic', label: 'Anthropic' },
  { id: 'google', label: 'Google' },
  { id: 'mistral', label: 'Mistral' }
];

// 未填 Base URL 时的官方默认端点（openai 不给默认：手动模式历来必须手填）。
export const PROTOCOL_DEFAULT_BASES = {
  openai: '',
  'openai-responses': 'https://api.openai.com/v1',
  anthropic: 'https://api.anthropic.com/v1',
  google: 'https://generativelanguage.googleapis.com/v1beta',
  mistral: 'https://api.mistral.ai/v1'
};

const KNOWN = new Set(API_PROTOCOLS.map((p) => p.id));

/** 任意历史值 → 合法协议 id（providers[].api 可能是 'openai'，anthropic 类旧值回落 openai）。 */
export function normalizeProtocol(v) {
  const s = String(v ?? '').trim().toLowerCase();
  if (KNOWN.has(s)) return s;
  // DSH 导入时 api: anthropic-messages 的旧值：当初按 OpenAI 兼容调用，维持该口径
  return 'openai';
}

export function protocolLabel(id) {
  return API_PROTOCOLS.find((p) => p.id === normalizeProtocol(id))?.label || 'OpenAI (Chat Completions)';
}

/** openai 家族（Chat Completions / Responses / Mistral）——鉴权与 /models 同一套。 */
export function isOpenAiFamily(proto) {
  return proto === 'openai' || proto === 'openai-responses' || proto === 'mistral';
}

function joinUrl(base, suffix) {
  return `${String(base).replace(/\/+$/, '')}${suffix}`;
}

function safeJsonParse(text) {
  try { return JSON.parse(text); } catch { return null; }
}

/**
 * 统一归一化 tool_call.arguments 为「JSON 对象字符串」（2026-11-27 BUGHUNT-S1 BUG-1/2）。
 * 四个协议分支原本三种口径：String() 会把对象变成 "[object Object]"（真的被
 * send_message 发进群），JSON.stringify() 会把已是字符串的 input/args 双重编码。
 * 统一口径：对象 → stringify；字符串 → 校验是 JSON 对象就原样，否则包一层；
 * null/畸形 → '{}'。保证下游 JSON.parse 拿到的永远是普通对象。
 */
function normalizeToolArguments(raw, { strict = false } = {}) {
  if (raw == null) return '{}';
  if (typeof raw === 'string') {
    const s = raw.trim();
    if (!s) return '{}';
    const parsed = safeJsonParse(s);
    // 已是合法 JSON 对象/数组 → 原样交给下游；是 JSON 标量或非 JSON → 包成对象，
    // 避免下游拿到裸字符串当 args（send_message 会报"消息内容为空"）。
    // Responses 协议传 strict：截断/坏参数不要包装成合法 JSON —— 包装后 orchestrator
    // 的 JSON.parse 守卫会失效，坏参数会被当成 {value:"..."} 真执行。
    if (parsed && typeof parsed === 'object') return s;
    if (strict) return s;
    return JSON.stringify({ value: raw });
  }
  if (typeof raw === 'object') {
    try { return JSON.stringify(raw); } catch { return '{}'; }
  }
  return JSON.stringify({ value: raw });
}

/** 取消息的纯文本（content 可能是 string，也可能是多模态 parts 数组）。 */
function textOf(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((p) => (p && typeof p === 'object' ? p.text ?? '' : String(p ?? ''))).join('');
  }
  return '';
}

/** data:image/png;base64,xxx → { mediaType, data }；非 data URL 返回 null。 */
function parseDataUrl(url) {
  // 2026-11-25 修（P3）：合法 data URL 可带额外参数（如 charset=utf-8），
  // 旧正则只认 `type;base64,` 两段式，带参数的图片被判为格式不支持而静默省略。
  // 允许 base64 前有任意 `;param=value` 段。
  const m = /^data:([^;,]+)(?:;[^;,]+)*;base64,(.*)$/s.exec(String(url || ''));
  if (!m) return null;
  return { mediaType: m[1], data: m[2] };
}

/** OpenCode Go 的 Claude 模型：OpenAI 兼容端点只写缓存不读，必须走原生 Messages 端点。 */
function isOpencodeGoBase(baseUrl) {
  return /opencode\.ai/i.test(String(baseUrl || ''));
}

/** 把 OpenCode Go 的 OpenAI 兼容端点换成同源的 Anthropic Messages 端点。 */
function opencodeGoAnthropicBase(baseUrl) {
  return String(baseUrl || '')
    .replace(/\/+$/, '')
    .replace(/\/openai\/v1(?:\/chat\/completions)?$/i, '/anthropic/v1');
}

/** Anthropic 官方端点要求 /v1 前缀：仅对"裸域名"自动补 /v1，写明路径的信任用户。 */
function anthroBase(baseUrl) {
  const base = String(baseUrl || '').replace(/\/+$/, '');
  if (!base) return PROTOCOL_DEFAULT_BASES.anthropic;
  if (/\/v\d+$/.test(base)) return base;
  try {
    const u = new URL(base);
    if (u.pathname === '' || u.pathname === '/') return `${base}/v1`;
  } catch { /* 非法 URL 交给 fetch 报错 */ }
  return base;
}

// ── 请求侧：OpenAI 形态 → 目标协议 ──────────────────────────────────────────

/**
 * OpenAI 家族的鉴权头。**必须由这里统一给**，不能只靠调用方的 extraHeaders：
 * 2026-10-20 修 —— 此前 buildProtocolRequest 对 openai/openai-responses/mistral
 * 只吐 content-type，Authorization 由 llm.js 的 authHeaders() 经 extraHeaders 注入。
 * 于是「测试连通性」（providers.js → testModelChat，只传了 opencode 路由头）发出去的
 * 是一个**没有任何鉴权信息的请求**，任何 OpenAI 兼容端点都会回 401 —— 用户看到的
 * 是"所有配置都对，测试却报 401"，看起来像 Key 填错了，实际是头根本没带。
 * 顺序：先鉴权、后 extraHeaders，调用方仍可覆盖（llm.js 传的值与这里等价）。
 */
function bearerHeader(apiKey) {
  // 掩码值（前端回传的 ******）绝不能当成真 Key 发出去 —— 那会得到一个
  // "Key 无效"的 401，而真实原因是"这本来就不是 Key"。
  const k = String(apiKey ?? '').trim();
  return (k && k !== '******') ? { authorization: `Bearer ${k}` } : {};
}

/**
 * 把 OpenAI 形态的对话 body 翻译成目标协议的请求。
 * @returns {{ url: string, headers: object, body: object }}
 */
export function buildProtocolRequest(protocol, { baseUrl, apiKey, model, openaiBody, extraHeaders = {} }) {
  const proto = normalizeProtocol(protocol);
  if (isOpenAiFamily(proto)) {
    // Chat Completions 与 Mistral 同一条线；Responses API 换端点与 body 结构。
    const path = proto === 'openai-responses' ? '/responses' : '/chat/completions';
    return {
      url: joinUrl(baseUrl || PROTOCOL_DEFAULT_BASES[proto], path),
      headers: { 'content-type': 'application/json', ...bearerHeader(apiKey), ...extraHeaders },
      body: proto === 'openai-responses' ? responsesBody(openaiBody) : openaiBody
    };
  }
  if (proto === 'anthropic') {
    const key = String(apiKey ?? '').trim();
    const opencode = isOpencodeGoBase(baseUrl);
    const hasAuth = Object.keys(extraHeaders || {}).some((k) => k.toLowerCase() === 'authorization');
    const bearer = (opencode && key && key !== '******' && !hasAuth)
      ? { authorization: `Bearer ${key}` }
      : {};
    return {
      url: joinUrl(anthroBase(opencode ? opencodeGoAnthropicBase(baseUrl) : baseUrl), '/messages'),
      headers: {
        'content-type': 'application/json',
        ...extraHeaders,
        ...bearer,
        // 没有 Key 的本地 Anthropic 兼容端点不要发空 x-api-key；有 Key 时覆盖 extraHeaders。
        // OpenCode Go 只认 Authorization: Bearer（官方示例），不能同时再发 x-api-key。
        ...(key && key !== '******' && !opencode && !hasAuth ? { 'x-api-key': key } : {}),
        'anthropic-version': '2023-06-01'
      },
      body: anthropicBody(openaiBody, { cacheControl: opencode })
    };
  }
  // google
  const base = String(baseUrl || PROTOCOL_DEFAULT_BASES.google).replace(/\/+$/, '');
  const gKey = String(apiKey ?? '').trim();
  return {
    url: joinUrl(base, `/models/${encodeURIComponent(String(model || ''))}:generateContent`),
    headers: {
      'content-type': 'application/json',
      ...extraHeaders,
      ...(gKey && gKey !== '******' ? { 'x-goog-api-key': gKey } : {})
    },
    body: googleBody(openaiBody)
  };
}

/**
 * 从 OpenAI 形态的 body 里读出「要不要思考、预算多少」。
 *
 * 2026-11-23 修（P2）：thinking-adapters 往 body 里塞的是 OpenAI/DeepSeek 形态的
 *   `thinking` / `reasoning_effort` / `thinking_budget`，而 Anthropic/Google 的
 *   body 构造器有白名单，直接把这几个字段丢了 —— 插件却回报 applied:true。
 *   这里统一翻译成目标协议认的字段。
 * @returns {{disabled:boolean,budget:number}|null} null = 没有思考诉求
 */
function desiredThinking(openaiBody) {
  const t = openaiBody?.thinking;
  const rawBudget = Number(openaiBody?.thinking_budget) || 0;
  const effort = String(openaiBody?.reasoning_effort ?? '').trim().toLowerCase();
  if (t && typeof t === 'object' && t.type === 'disabled') return { disabled: true, budget: 0 };
  // 2026-11-25 审修（P2）：插件的"关闭思考"信号有几种写法，旧实现一律当成开启，
  // 导致 Anthropic 输出 thinking:enabled、Google 输出 thinkingBudget，静默多烧 token，
  // 部分端点直接 400。显式 off 信号优先判 disabled。
  //   · reasoning_effort:'none' —— thinking-adapters 多家方言的 off 写法（dialects.js）
  //   · enable_thinking:false —— Qwen 系的 off 写法
  // 'minimal' 虽在个别方言当 off，但在主流语义里是最低档思考，这里保留为最低预算，
  // 避免把正常的最低档误关。
  const explicitlyEnabled = t && typeof t === 'object' && t.type === 'enabled';
  if (!explicitlyEnabled && (effort === 'none' || openaiBody?.enable_thinking === false)) {
    return { disabled: true, budget: 0 };
  }
  const enabled = explicitlyEnabled
    || rawBudget > 0
    || Boolean(effort)
    || openaiBody?.enable_thinking === true;
  if (!enabled) return null;
  const byEffort = { minimal: 1024, low: 1024, medium: 4096, high: 8192, max: 16384 };
  const budget = rawBudget > 0 ? rawBudget : (byEffort[effort] || 4096);
  return { disabled: false, budget };
}

/** 连续同角色消息合并（Anthropic 要求 user/assistant 交替）。 */
function anthropicPush(msgs, role, blocks) {
  const last = msgs[msgs.length - 1];
  if (last && last.role === role) last.content.push(...blocks);
  else msgs.push({ role, content: blocks });
}

function anthropicBody(openaiBody, { cacheControl = false } = {}) {
  const system = [];
  const msgs = [];
  for (const m of Array.isArray(openaiBody?.messages) ? openaiBody.messages : []) {
    if (m?.role === 'system') {
      const t = textOf(m.content).trim();
      if (t) system.push(t);
      continue;
    }
    if (m?.role === 'tool') {
      // OpenAI 的 tool 结果 → Anthropic 的 tool_result（挂在 user 轮上）
      anthropicPush(msgs, 'user', [{
        type: 'tool_result',
        tool_use_id: String(m.tool_call_id ?? ''),
        content: textOf(m.content) || '（工具返回为空）'
      }]);
      continue;
    }
    const role = m?.role === 'assistant' ? 'assistant' : 'user';
    const blocks = [];
    const parts = Array.isArray(m?.content)
      ? m.content
      : [{ type: 'text', text: String(m?.content ?? '') }];
    for (const part of parts) {
      if (!part || typeof part !== 'object') { if (part) blocks.push({ type: 'text', text: String(part) }); continue; }
      if (part.type === 'text') {
        if (part.text) blocks.push({ type: 'text', text: part.text });
      } else if (part.type === 'image_url') {
        const url = String(part.image_url?.url ?? '');
        const b64 = parseDataUrl(url);
        if (b64) blocks.push({ type: 'image', source: { type: 'base64', media_type: b64.mediaType, data: b64.data } });
        else if (/^https?:\/\//i.test(url)) blocks.push({ type: 'image', source: { type: 'url', url } });
        else blocks.push({ type: 'text', text: '[一张图片输入因格式不支持已被省略]' });
      } else if (part.type === 'video_url') {
        blocks.push({ type: 'text', text: '[视频输入：Anthropic 协议暂不支持，请改用 OpenAI 兼容端点]' });
      }
    }
    if (role === 'assistant' && Array.isArray(m?.tool_calls)) {
      for (const tc of m.tool_calls) {
        blocks.push({
          type: 'tool_use',
          id: String(tc?.id ?? ''),
          name: String(tc?.function?.name ?? ''),
          input: safeJsonParse(tc?.function?.arguments) ?? {}
        });
      }
    }
    if (!blocks.length) blocks.push({ type: 'text', text: '' });
    anthropicPush(msgs, role, blocks);
  }
  // Anthropic 要求首轮是 user：以 assistant 开头的历史（少见但存在）补一句引导
  if (msgs.length && msgs[0].role === 'assistant') {
    msgs.unshift({ role: 'user', content: [{ type: 'text', text: '（继续之前的对话）' }] });
  }
  const body = {
    model: String(openaiBody?.model ?? ''),
    max_tokens: Number(openaiBody?.max_tokens) > 0 ? Math.floor(Number(openaiBody.max_tokens)) : 8192,
    messages: msgs,
    stream: false
  };
  if (system.length) {
    const text = system.join('\n\n');
    // OpenCode Go 的 Anthropic 端点支持显式缓存断点。把断点放在 system 末尾，
    // 缓存 tools + system 这段稳定前缀；真实对话只重算后面的消息。官方 Anthropic
    // 端点也支持这种数组形态，但这里只对 OpenCode Go 开启，避免影响其它中转站。
    body.system = cacheControl
      ? [{ type: 'text', text, cache_control: { type: 'ephemeral' } }]
      : text;
  }
  if (Array.isArray(openaiBody?.tools) && openaiBody.tools.length) {
    body.tools = openaiBody.tools.map((t) => ({
      name: String(t?.function?.name ?? ''),
      description: String(t?.function?.description ?? ''),
      input_schema: t?.function?.parameters && typeof t.function.parameters === 'object'
        ? t.function.parameters
        : { type: 'object' }
    }));
    // tool_choice：'auto'|'none'|'required'|{...}（OpenAI 形态）→ Anthropic 形态
    const tc = openaiBody.tool_choice ?? 'auto';
    body.tool_choice = tc === 'required' ? { type: 'any' }
      : tc === 'none' ? { type: 'none' }
        : (tc && typeof tc === 'object' && tc.function?.name) ? { type: 'tool', name: tc.function.name }
          : { type: 'auto' };
  }
  // OpenCode Go 的新版 Claude 已弃用 temperature（传了直接 400：
  // "temperature is deprecated for this model"）。仅在走这条原生端点时忽略它；
  // 其它 Anthropic 端点/模型保持原行为。
  const noTemperature = cacheControl && /^claude/i.test(String(openaiBody?.model || ''));
  if (!noTemperature && openaiBody?.temperature !== undefined && openaiBody.temperature !== null) {
    body.temperature = Number(openaiBody.temperature);
  }
  // Anthropic 原生思考：{ thinking: { type:'enabled', budget_tokens } }。
  // 开了思考就不能再带 temperature（Anthropic 要求 1 或不传），否则直接 400。
  // ⚠️ 2026-11-23 修（P2）：原来 `body.max_tokens > 2048` 才发 thinking，否则
  //    **静默丢弃**思考参数 —— 判分类调用（maxTokens=96）等小额度场景明明开了
  //    思考却完全没生效，插件侧还回报 applied:true，无日志可查。现在显式把
  //    max_tokens 抬到能容纳思考预算的最小值，而不是悄悄关掉。
  const think = desiredThinking(openaiBody);
  if (think && !think.disabled) {
    const wantBudget = Math.max(1024, Number(think.budget) || 1024);
    // 只有额度小到装不下思考（max_tokens ≤ 2048）时才抬额度；
    // 额度本来就够时保持调用方给的值，预算仍按 max_tokens-1024 夹（原行为）。
    if (body.max_tokens <= 2048) {
      // 2026-11-23 修（P3）：原始额度极小（<512，典型是判分类调用）时，不按
      // wantBudget 一把抬到 1.7 万 —— 部分 Anthropic 兼容端点的 budget_tokens
      // 上限更低会直接 400，且为 96 token 的分类任务开 max 档思考本就反直觉。
      // 这类只抬到 3072（够 low 档思考），预算随后按 max_tokens-1024 夹到 2048。
      const tinyCall = body.max_tokens < 512;
      const target = tinyCall ? 3072 : wantBudget + 1024;
      body.max_tokens = Math.min(32768, Math.max(3072, target));
    }
    const budget = Math.max(1024, Math.min(wantBudget, body.max_tokens - 1024));
    body.thinking = { type: 'enabled', budget_tokens: budget };
    delete body.temperature;
  }
  return body;
}

/**
 * 往 Gemini contents 里追加一轮。
 *
 * 2026-11-23 修（P1）：Gemini 的 generateContent **要求 user/model 严格交替**。
 * 并行工具调用会产生多条连续的 `role:'user'`（每条 tool 结果一条），工具返回
 * 媒体时 orchestrator 还会再追加一条 user 图片消息；相邻 user 会让 Gemini 直接
 * 400（Please ensure that multiturn requests alternate between user and model）。
 * Anthropic 分支早有 anthropicPush 做同样的事，Google 这边漏了 —— 工具链第二轮
 * 必挂，且错误不可重试 → 静默切备选模型。
 */
function googlePush(contents, role, parts) {
  const list = (Array.isArray(parts) ? parts : []).filter(Boolean);
  if (!list.length) return;
  const last = contents[contents.length - 1];
  if (last && last.role === role) {
    last.parts.push(...list);
    return;
  }
  contents.push({ role, parts: list });
}

function googleBody(openaiBody) {
  const sys = [];
  const contents = [];
  let lastToolCalls = [];   // 上一条 assistant 的 tool_calls：tool_call_id → 工具名
  for (const m of Array.isArray(openaiBody?.messages) ? openaiBody.messages : []) {
    if (m?.role === 'system') {
      const t = textOf(m.content).trim();
      if (t) sys.push(t);
      continue;
    }
    if (m?.role === 'tool') {
      // functionResponse 的 name 必须与发起调用的 functionCall.name 一致，
      // 否则 Gemini 直接 400。用 tool_call_id 回上一条 assistant 里找名字。
      const hit = lastToolCalls.find((t) => t.id === m.tool_call_id);
      const name = String(hit?.function?.name ?? m.tool_call_id ?? 'tool');
      googlePush(contents, 'user', [
        { functionResponse: { name, response: { result: textOf(m.content) || '（工具返回为空）' } } }
      ]);
      continue;
    }
    if (m?.role === 'assistant') {
      const parts = [];
      const t = textOf(m.content);
      if (t) parts.push({ text: t });
      lastToolCalls = Array.isArray(m?.tool_calls) ? m.tool_calls : [];
      for (const tc of lastToolCalls) {
        parts.push({
          functionCall: {
            name: String(tc?.function?.name ?? ''),
            args: safeJsonParse(tc?.function?.arguments) ?? {}
          }
        });
      }
      googlePush(contents, 'model', parts.length ? parts : [{ text: '' }]);
      continue;
    }
    // user
    const parts = [];
    const items = Array.isArray(m?.content) ? m.content : [{ type: 'text', text: String(m?.content ?? '') }];
    for (const part of items) {
      if (!part || typeof part !== 'object') { parts.push({ text: String(part) }); continue; }
      if (part.type === 'text') {
        if (part.text) parts.push({ text: part.text });
      } else if (part.type === 'image_url' || part.type === 'video_url') {
        const url = String(part.image_url?.url ?? part.video_url?.url ?? '');
        const b64 = parseDataUrl(url);
        if (b64) parts.push({ inlineData: { mimeType: b64.mediaType, data: b64.data } });
        else parts.push({ text: '[媒体输入：该格式无法直连 Gemini，请改用 OpenAI 兼容端点或中转站]' });
      }
    }
    googlePush(contents, 'user', parts.length ? parts : [{ text: '' }]);
  }
  // Gemini 同样要求首轮是 user（Anthropic 分支在 :242 已有同样处理）
  if (contents.length && contents[0].role === 'model') {
    contents.unshift({ role: 'user', parts: [{ text: '（继续之前的对话）' }] });
  }
  const body = { contents };
  if (sys.length) body.systemInstruction = { parts: [{ text: sys.join('\n\n') }] };
  if (Array.isArray(openaiBody?.tools) && openaiBody.tools.length) {
    body.tools = [{
      functionDeclarations: openaiBody.tools.map((t) => ({
        name: String(t?.function?.name ?? ''),
        description: String(t?.function?.description ?? ''),
        parameters: t?.function?.parameters && typeof t.function.parameters === 'object'
          ? t.function.parameters
          : { type: 'object' }
      }))
    }];
  }
  const gen = {};
  if (openaiBody?.temperature !== undefined && openaiBody.temperature !== null) gen.temperature = Number(openaiBody.temperature);
  if (Number(openaiBody?.max_tokens) > 0) gen.maxOutputTokens = Math.floor(Number(openaiBody.max_tokens));
  // Gemini 原生思考：generationConfig.thinkingConfig.thinkingBudget（0 = 关闭）。
  const think = desiredThinking(openaiBody);
  if (think) {
    gen.thinkingConfig = { thinkingBudget: think.disabled ? 0 : think.budget };
  } else {
    // 2026-11-24 修（第五轮 P2）：thinking-adapters 插件的 gemini 方言把思考参数写进
    //   extra_body.google.thinking_config（dialects.js:340），而这里只认顶层字段 ——
    //   原生 Google 协议下 extra_body 被整体丢弃，思考控制静默失效（插件却回报
    //   applied:true）。兜底读插件写入的位置，字段与 dialects.js 一致（0 = 关闭，
    //   -1 = 动态思考按 Gemini 原生语义透传）。
    const cfg = openaiBody?.extra_body?.google?.thinking_config;
    if (cfg && typeof cfg === 'object') {
      gen.thinkingConfig = { thinkingBudget: Number(cfg.thinkingBudget ?? cfg.thinking_budget) || 0 };
    }
  }
  if (Object.keys(gen).length) body.generationConfig = gen;
  return body;
}

function responsesBody(openaiBody) {
  const instructions = [];
  const input = [];
  for (const m of Array.isArray(openaiBody?.messages) ? openaiBody.messages : []) {
    if (m?.role === 'system') {
      const t = textOf(m.content).trim();
      if (t) instructions.push(t);
      continue;
    }
    if (m?.role === 'tool') {
      input.push({ type: 'function_call_output', call_id: String(m.tool_call_id ?? ''), output: textOf(m.content) || '（工具返回为空）' });
      continue;
    }
    if (m?.role === 'assistant') {
      const t = textOf(m.content);
      if (t) input.push({ role: 'assistant', content: [{ type: 'output_text', text: t }] });
      for (const tc of Array.isArray(m?.tool_calls) ? m.tool_calls : []) {
        input.push({
          type: 'function_call',
          call_id: String(tc?.id ?? ''),
          name: String(tc?.function?.name ?? ''),
          arguments: normalizeToolArguments(tc?.function?.arguments)
        });
      }
      continue;
    }
    // user：纯文本直接给字符串（对第三方 Responses 网关兼容性最好），带媒体才用 parts
    const items = Array.isArray(m?.content) ? m.content : null;
    if (!items) { input.push({ role: 'user', content: String(m?.content ?? '') }); continue; }
    const parts = [];
    let onlyText = true;
    for (const part of items) {
      if (!part || typeof part !== 'object') { parts.push({ type: 'input_text', text: String(part) }); continue; }
      if (part.type === 'text') parts.push({ type: 'input_text', text: part.text || '' });
      else if (part.type === 'image_url') {
        const url = String(part.image_url?.url ?? '');
        if (url) { parts.push({ type: 'input_image', image_url: url }); onlyText = false; }
      } else if (part.type === 'video_url') {
        parts.push({ type: 'input_text', text: '[视频输入：Responses API 通道暂不支持视频]' });
      }
    }
    input.push({ role: 'user', content: onlyText ? parts.map((p) => p.text || '').join('') : parts });
  }
  const body = { model: String(openaiBody?.model ?? ''), input, stream: false };
  if (instructions.length) body.instructions = instructions.join('\n\n');
  if (Array.isArray(openaiBody?.tools) && openaiBody.tools.length) {
    // Responses API 的 function 工具是"摊平"的（不再嵌套 function 字段）
    body.tools = openaiBody.tools.map((t) => ({
      type: 'function',
      name: String(t?.function?.name ?? ''),
      description: String(t?.function?.description ?? ''),
      parameters: t?.function?.parameters && typeof t.function.parameters === 'object'
        ? t.function.parameters
        : { type: 'object' }
    }));
    const tc = openaiBody.tool_choice ?? 'auto';
    body.tool_choice = (tc && typeof tc === 'object' && tc.function?.name)
      ? { type: 'function', name: tc.function.name }
      : (tc === 'none' || tc === 'required') ? tc : 'auto';
  }
  if (Number(openaiBody?.max_tokens) > 0) body.max_output_tokens = Math.floor(Number(openaiBody.max_tokens));
  if (openaiBody?.temperature !== undefined && openaiBody.temperature !== null) body.temperature = Number(openaiBody.temperature);
  // Responses API 原生思考：reasoning: { effort }（low/medium/high/none）。
  const think = desiredThinking(openaiBody);
  // 2026-11-25 复审修复：显式"关闭思考"必须落下 reasoning:{effort:'none'}。
  // 修复前只在不 disabled 时写 reasoning，none 时字段完全缺失 → o 系/gpt-5
  // 按默认档（medium=开启）处理，与用户意图相反。
  if (think && think.disabled) {
    body.reasoning = { effort: 'none' };
  } else if (think) {
    const effort = String(openaiBody?.reasoning_effort ?? '').trim().toLowerCase();
    body.reasoning = { effort: effort === 'max' ? 'high' : (effort || 'medium') };
  }
  return body;
}

// ── 响应侧：目标协议 → OpenAI 形态 ──────────────────────────────────────────

/**
 * 把目标协议的响应 JSON 归一成 OpenAI 形态。
 * @returns {{ choices: [{ message, finish_reason }], usage, model }} openai 直通原样返回
 */
export function parseProtocolResponse(protocol, data, fallbackModel = '') {
  // ⚠️ 2026-11-23 修（P2）：有些网关/安全审查会回 **HTTP 200 + {"error":...}**
  //   （Google 的 blocked/错误体、Anthropic 的 {type:"error"}）。旧实现照样伪造
  //   一个 content:null、finish_reason:"stop" 的 choice，上层把它当成"模型正常
  //   但没说话" —— 既不会重试/换端点，也可能把被拦截的模型标成可用。
  //   这里在协议翻译前统一识别错误体，直接抛出带原因的错误。
  if (data && typeof data === 'object' && data.error
      && !data.choices && !data.candidates && !data.output && !data.content) {
    const errObj = data.error;
    const detail = typeof errObj === 'string'
      ? errObj
      : String(errObj?.message ?? errObj?.status ?? JSON.stringify(errObj));
    const e = new Error(`模型 API 返回错误：${detail}`);
    e.status = Number(errObj?.code) || Number(errObj?.status) || 0;
    e.code = 'upstream_error';
    e.upstreamError = errObj;
    throw e;
  }
  const proto = normalizeProtocol(protocol);
  if (proto === 'openai' || proto === 'mistral') {
    return { choices: data?.choices ?? [], usage: data?.usage ?? null, model: data?.model ?? fallbackModel };
  }
  if (proto === 'openai-responses') return parseResponses(data, fallbackModel);
  if (proto === 'anthropic') return parseAnthropic(data, fallbackModel);
  return parseGoogle(data, fallbackModel);
}

function usageOf(prompt, completion, total, cached = 0) {
  return {
    prompt_tokens: Number(prompt) || 0,
    completion_tokens: Number(completion) || 0,
    total_tokens: Number(total) || ((Number(prompt) || 0) + (Number(completion) || 0)),
    ...(Number(cached) ? { prompt_tokens_details: { cached_tokens: Number(cached) } } : {})
  };
}

function parseResponses(data, fallbackModel) {
  let text = '';
  let reasoning = '';
  const toolCalls = [];
  for (const item of Array.isArray(data?.output) ? data.output : []) {
    if (item?.type === 'message') {
      for (const c of Array.isArray(item.content) ? item.content : []) {
        if (c?.type === 'output_text') text += String(c.text ?? '');
        else if (c?.type === 'refusal') text += `\n[模型拒绝] ${String(c.refusal ?? '')}`;
      }
    } else if (item?.type === 'reasoning') {
      // 思考段不进正文，但保留给 thinking-adapters 做统计/回传（不暴露给群友）。
      for (const s of Array.isArray(item.summary) ? item.summary : []) {
        if (typeof s?.text === 'string') reasoning += s.text;
      }
    } else if (item?.type === 'function_call') {
      toolCalls.push({
        id: String(item.call_id ?? item.id ?? `call_${toolCalls.length}`),
        type: 'function',
        function: { name: String(item.name ?? ''), arguments: normalizeToolArguments(item.arguments, { strict: true }) }
      });
    }
    // reasoning 等其它 item 类型：不进正文
  }
  const message = { role: 'assistant', content: text || null };
  if (toolCalls.length) message.tool_calls = toolCalls;
  if (reasoning.trim()) message.thinking = reasoning;
  const u = data?.usage ?? {};
  // 2026-11-23 修（P2）：原先把任意 `status:'incomplete'` 都翻译成 finish_reason
  //   'length'。content_filter 触发的 incomplete 会被 llm.js 当成"推理把额度
  //   花完"，再发一次 max_tokens×4 的完整请求 —— 同样会被过滤，纯重复计费，
  //   日志还误导成"被 max_tokens 截断"。只把明确的 max_output_tokens 映射成 length。
  const incomplete = data?.status === 'incomplete';
  const incompleteReason = String(data?.incomplete_details?.reason ?? '');
  // 2026-12-04（P1）：max_output_tokens 必须优先于 tool_calls —— 推理模型把额度
  // 花在思考上时，function_call 的 arguments 是截断的；旧顺序先判 tool_calls，
  // orchestrator 的"截断调用丢弃"守卫就永远看不到 length。
  const truncatedByTokens = incomplete && incompleteReason === 'max_output_tokens';
  const finish = truncatedByTokens ? 'length'
    : toolCalls.length ? 'tool_calls'
      : !incomplete ? 'stop'
        : incompleteReason === 'content_filter' ? 'content_filter' : 'stop';
  return {
    choices: [{
      message,
      finish_reason: finish
    }],
    usage: usageOf(u.input_tokens, u.output_tokens, u.total_tokens, u.input_tokens_details?.cached_tokens),
    model: data?.model ?? fallbackModel
  };
}

function parseAnthropic(data, fallbackModel) {
  const blocks = Array.isArray(data?.content) ? data.content : [];
  let text = '';
  let reasoning = '';
  const toolCalls = [];
  for (const b of blocks) {
    if (b?.type === 'text') text += String(b.text ?? '');
    // Anthropic 原生思考块：不进正文，留给 thinking-adapters 统计/回传。
    else if (b?.type === 'thinking') reasoning += String(b.thinking ?? b.text ?? '');
    else if (b?.type === 'tool_use') {
      toolCalls.push({
        id: String(b.id ?? `call_${toolCalls.length}`),
        type: 'function',
        function: { name: String(b.name ?? ''), arguments: normalizeToolArguments(b.input) }
      });
    }
  }
  const message = { role: 'assistant', content: text || null };
  if (toolCalls.length) message.tool_calls = toolCalls;
  if (reasoning.trim()) message.thinking = reasoning;
  const stop = data?.stop_reason;
  const finish = toolCalls.length ? 'tool_calls'
    : stop === 'max_tokens' ? 'length'
      : stop === 'refusal' ? 'content_filter' : 'stop';
  const u = data?.usage ?? {};
  // ⚠️ 2026-11-18 修（P2）：Anthropic 的 `input_tokens` **不含**缓存输入。
  //   原实现直接拿它当完整 prompt → ① totalTokens 里缓存输入整块消失（大缓存场景
  //   可差 90%+）；② cacheHitRate = cached/prompt 恒 >1 被 clamp 成 100%；
  //   ③ estimateCost 里 cachedTokens=min(cached,prompt) 会把 fresh 归零，于是
  //   cache_read 那一大块完全不计价。prompt 必须把 read + creation 都加回去。
  const cacheRead = Number(u.cache_read_input_tokens) || 0;
  const cacheCreate = Number(u.cache_creation_input_tokens) || 0;
  const promptTokens = (Number(u.input_tokens) || 0) + cacheRead + cacheCreate;
  return {
    choices: [{ message, finish_reason: finish }],
    usage: usageOf(promptTokens, u.output_tokens, null, cacheRead),
    model: data?.model ?? fallbackModel
  };
}

function parseGoogle(data, fallbackModel) {
  const cand = Array.isArray(data?.candidates) ? data.candidates[0] : null;
  const u = data?.usageMetadata ?? {};
  // 200 但没有 candidates（安全拦截、错误体、空响应）→ 不给伪造的 choice。
  // 上层看到 choices 为空会抛"响应缺少 choices"，而不是当成模型正常沉默。
  if (!cand) {
    return { choices: [], usage: usageOf(u.promptTokenCount, u.candidatesTokenCount, u.totalTokenCount, u.cachedContentTokenCount), model: data?.modelVersion ?? fallbackModel };
  }
  const parts = Array.isArray(cand?.content?.parts) ? cand.content.parts : [];
  let text = '';
  let reasoning = '';
  const toolCalls = [];
  for (const p of parts) {
    if (!p || typeof p !== 'object') continue;
    if (p.thought === true) {   // 思考段不进正文，交给 thinking-adapters 统计
      if (typeof p.text === 'string') reasoning += p.text;
      continue;
    }
    if (typeof p.text === 'string') text += p.text;
    if (p.functionCall?.name) {
      toolCalls.push({
        id: `call_${toolCalls.length}`,
        type: 'function',
        function: {
          name: String(p.functionCall.name),
          arguments: normalizeToolArguments(p.functionCall.args)
        }
      });
    }
  }
  const message = { role: 'assistant', content: text || null };
  if (toolCalls.length) message.tool_calls = toolCalls;
  if (reasoning.trim()) message.thinking = reasoning;
  const fr = String(cand?.finishReason ?? '');
  const finish = toolCalls.length ? 'tool_calls'
    : fr === 'MAX_TOKENS' ? 'length'
      : (fr === 'SAFETY' || fr === 'RECITATION' || fr === 'PROHIBITED_CONTENT') ? 'content_filter' : 'stop';
  // Gemini 的 candidatesTokenCount **不含**思考 token；totalTokenCount 包含。
  // 旧实现漏掉 thoughtsTokenCount → 思考模型成本/统计少算（2026-11-23 修 P2）。
  const thoughts = Number(u.thoughtsTokenCount) || 0;
  const usage = usageOf(u.promptTokenCount, (Number(u.candidatesTokenCount) || 0) + thoughts,
    u.totalTokenCount, u.cachedContentTokenCount);
  if (thoughts) usage.completion_tokens_details = { reasoning_tokens: thoughts };
  return {
    choices: [{ message, finish_reason: finish }],
    usage,
    model: data?.modelVersion ?? fallbackModel
  };
}

// ── 模型列表：按协议拉 /models ──────────────────────────────────────────────

/**
 * 目标协议的"列模型"请求描述。
 * @returns {{ url: string, headers: object }}
 */
export function protocolModelsRequest(protocol, baseUrl, apiKey) {
  const proto = normalizeProtocol(protocol);
  if (proto === 'anthropic') {
    return {
      url: `${joinUrl(anthroBase(baseUrl), '/models')}?limit=1000`,
      headers: { 'x-api-key': String(apiKey ?? ''), 'anthropic-version': '2023-06-01' }
    };
  }
  if (proto === 'google') {
    const base = String(baseUrl || PROTOCOL_DEFAULT_BASES.google).replace(/\/+$/, '');
    return { url: joinUrl(base, '/models'), headers: { 'x-goog-api-key': String(apiKey ?? '') } };
  }
  // openai / openai-responses / mistral：同一套 /models
  return {
    url: joinUrl(baseUrl || PROTOCOL_DEFAULT_BASES[proto], '/models'),
    headers: { ...bearerHeader(apiKey) }
  };
}

/** 解析各协议的模型列表响应 → [id]。解析不出返回 []（调用方给用户可操作的报错）。 */
export function parseProtocolModels(protocol, data) {
  const proto = normalizeProtocol(protocol);
  if (proto === 'google') {
    const list = Array.isArray(data?.models) ? data.models : [];
    return list
      .filter((m) => !Array.isArray(m?.supportedGenerationMethods) || m.supportedGenerationMethods.includes('generateContent'))
      .map((m) => String(m?.name ?? '').replace(/^models\//, ''))
      .filter(Boolean);
  }
  // anthropic 与 openai 家族都是 { data: [{ id }] }（anthropic 也有 data 数组）
  const list = Array.isArray(data?.data) ? data.data : (Array.isArray(data) ? data : []);
  return list.map((m) => String(m?.id ?? m?.model ?? m ?? '')).filter(Boolean);
}
