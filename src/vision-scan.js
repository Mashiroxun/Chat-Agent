// 模型图片输入能力探测（vision scan）。
// 做法：对目录里的每个模型发一条带 1×1 测试图的最小 chat 请求，看网关接不接受 image_url 内容。
// 判定标准（业界通行做法）：OpenAI 兼容网关对纯文本模型通常会直接 4xx 拒绝图片内容，
// 接受（HTTP 200 且有 choices）即视为支持看图。与图片无关的失败（密钥、模型名、网络）记为
// unknown，不武断下结论。
// 结果持久化在 config.modelVision["providerId|||model"]，运行时用它门控看图工具。
import { getConfig, updateConfig } from './config.js';
import { builtinVisionResults } from './model-vision-docs.js';
import { dispatcherFor } from './proxy-agent.js';
import { normalizeProtocol, buildProtocolRequest, parseProtocolResponse } from './api-protocols.js';

// 64×64 像素 PNG（184 字节，棋盘格）：足够让视觉模型"看到点什么"，也不会浪费 token。
// 为什么不用 1×1（2026-11-19）：部分网关/模型对图片尺寸有最小值，1×1 会被
// 400 "image too small / invalid dimensions" 拒绝，从而把能看图的模型误判成
// no-vision。64×64 仍在低 token 档，但足以通过常见的尺寸校验。
export const VISION_PROBE_PNG =
  'iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAYAAACqaXHeAAAAf0lEQVR42u3YMREAIAwEQeSgCcWIiBdwEGqSLShTsNXNj7n2yV5EpO/3+wEAAAAAAAA0Bqj+wdc9AAAAAAAA0BlACQIAAAAAAAD2ACUIAAAAAAAA2AOUIAAAAAAAAGAPUIIAAAAAAACAPUAJAgAAAAAAAPYAJQgAAAAAAACUA7gQieKzKS9mpAAAAABJRU5ErkJggg==';
const TINY_PNG = VISION_PROBE_PNG;

/** 读取已保存的探测结果（含未检测的模型不存在条目）。 */
export function visionResults() {
  return getConfig().modelVision || {};
}

/** 查询某个模型（providerId|||modelId）的探测结论：'vision' | 'no-vision' | 'unknown' | undefined。 */
export function modelVisionVerdict(providerId, modelId) {
  const key = `${providerId || ''}|||${modelId || ''}`;
  return getConfig().modelVision?.[key]?.verdict;
}

/** 查询某个模型的图片输入结论：优先已持久化结论，其次内置官方资料表。 */
export function modelImageVerdict(providerId, modelId) {
  const saved = modelVisionVerdict(providerId, modelId);
  if (saved === 'vision' || saved === 'no-vision') return saved;
  const doc = builtinVisionResults([{ id: providerId, models: [modelId] }]);
  return doc[`${providerId || ''}|||${modelId || ''}`]?.verdict ?? saved;
}

/**
 * 「现在能不能看图」的唯一判定入口。
 *
 * ⚠️ 2026-10-27（R135）修 —— 这是个真 bug，不是口味问题：
 *    此前四处判定（orchestrator 的 skillContext、routes 的 skillRuntimeContext、
 *    routes 的提示词预览、cache-warm 的保活上下文）**全都只查主模型**：
 *        visionEnabled = api.vision !== false && modelImageVerdict(provider, api.model) !== 'no-vision'
 *    于是「主模型 deepseek-v4-pro（纯文本）+ 识图模型 deepseek-v4-flash（支持图片）」
 *    这套**本来正是为了看图而设计**的组合被判成 no-vision：
 *      · 需要视觉的工具被 getToolAvailability() 整批剔除（模型压根看不到「看图」这件事）；
 *      · 设置页提示「当前模型不支持图片输入」。
 *    而 llm.js 的 specializedModelFor() 早就会在请求带图时把 model 换成 visionModel ——
 *    两套逻辑互相打架：判定说不能看，实际请求又切到了能看的模型。
 *
 * 口径（沿用既有的"未探测不阻断"）：
 *   1. 全局开关 api.vision === false → 关（用户的明确意图优先）；
 *   2. 主模型没有被**明确**判成 no-vision（vision / unknown / 从没探测过）→ 开；
 *   3. 主模型明确 no-vision 时看识图模型：
 *        没填 → 关；填了且没被明确判 no-vision → 开。
 *
 * 识图模型为什么沿用主模型的 provider：llm.js 切模型时只换 model id，
 * baseUrl / apiKey 仍取主模型那一套（见 specializedModelFor 的调用处）。
 */
export function effectiveVisionEnabled(cfg) {
  const api = cfg?.api || {};
  if (api.vision === false) return false;
  // 没配主模型就谈不上看图（也让"空配置"这条边界有确定答案，而不是靠
  // modelImageVerdict 对空 id 返回 undefined 恰好不等于 'no-vision' 蒙对）。
  const mainModel = String(api.model ?? '').trim();
  if (!mainModel) return false;
  const provider = api.provider;
  if (modelImageVerdict(provider, mainModel) !== 'no-vision') return true;
  const vm = String(api.visionModel ?? '').trim();
  if (!vm) return false;
  // 2026-11-19：识图模型可能挂在**另一个** provider 下（resolveSpecializedRoute
  // 会按模型名找归属并切 baseUrl/apiKey）。判定也要用同一个 provider 的探测结果，
  // 否则会把别的 provider 的 no-vision 结论套到当前模型上。
  const providers = Array.isArray(cfg?.providers) ? cfg.providers : [];
  const visionProvider = providers.find((p) =>
    Array.isArray(p?.models) && p.models.some((m) => String(m) === vm)
  )?.id || provider;
  return modelImageVerdict(visionProvider, vm) !== 'no-vision';
}

/**
 * 把探测响应归类成 vision / no-vision / unknown（纯函数，便于回归）。
 *
 * 分类优先级（2026-11-19，接多种 API 时按真实网关措辞重排）：
 *   1. 401/403/404/429/5xx → unknown（鉴权/模型/限流/服务端问题，与图片能力无关）；
 *   2. 内容审核（Inappropriate input / security reasons / safety）→ unknown
 *      —— 探测图是安全棋盘格，审核拒绝说明不了图片能力，不能据此关掉看图；
 *   3. 明确 text-only / image not supported → no-vision；
 *   4. 识别到图片但嫌尺寸 → vision（网关已经解析了 image 字段）；
 *   5. 鉴权/模型名错误即使错误文本里带 "vision/image" → unknown
 *      （例如 `model "gpt-4-vision" not found` 不能判成不支持图片）；
 *   6. 400/415/422 且错误文本明确提到图片 → no-vision；
 *   7. 其它 4xx → unknown（宁可保持看图开关，也不武断判死）。
 */
const AUTH_OR_MODEL_RE = /unauthorized|api key|forbidden|quota|billing|余额|权限|密钥|not found|does not exist|不存在|无可用渠道|no available channel/i;
const MODERATION_RE = /inappropriate|security reasons|content policy|moderation|safety|违规|内容审核|敏感/i;
const TEXT_ONLY_RE = /only supports text|text[- ]only|不支持(?:图片|图像|视频|音频)|(?:does not|doesn't|cannot|can't|do not) support[^.;]{0,40}(?:image|vision|multimodal)|(?:image|vision|multimodal)[^.;]{0,60}(?:is|are) not supported/i;
const IMAGE_SIZE_RE = /image[^.;]{0,40}(?:too small|dimension|resolution|size)|(?:尺寸|分辨率)[^。；]{0,20}(?:太小|过小|不符)/i;
const IMAGE_RE = /image|图片|multimodal|multi-modal|visual|vision|modality|图像|看图|多模态/i;

export function classifyVisionProbe(status, errText = '') {
  const s = String(errText || '');
  const code = Number(status) || 0;
  if (code === 401 || code === 403 || code === 404 || code === 429 || code >= 500) {
    return { verdict: 'unknown', reason: '鉴权/模型/限流/服务端错误，无法判定' };
  }
  // 2026-11-26 白板审查：审核拒绝可能同时带 "only supports text" 之类的
  // 泛化文案。按文件头写明的优先级，审核要先判，否则会把安全棋盘格被审核
  // 拦下误判成"模型不支持图片"，直接关掉看图开关（实测可复现）。
  if (MODERATION_RE.test(s)) {
    return { verdict: 'unknown', reason: '内容审核拒绝，无法判定图片能力' };
  }
  if (TEXT_ONLY_RE.test(s)) {
    return { verdict: 'no-vision', reason: '模型明确不支持图片/多模态' };
  }
  if (IMAGE_SIZE_RE.test(s)) {
    return { verdict: 'vision', reason: '网关识别了图片但拒绝尺寸，按支持图片处理' };
  }
  if (AUTH_OR_MODEL_RE.test(s)) {
    return { verdict: 'unknown', reason: '鉴权/模型错误，无法判定' };
  }
  if ([400, 415, 422].includes(code) && IMAGE_RE.test(s)) {
    return { verdict: 'no-vision', reason: '网关拒绝图片内容' };
  }
  return { verdict: 'unknown', reason: `HTTP ${code || '?'} 无法判定` };
}

/** 扫描任务列表（纯函数，便于测试"没 Key 的本地端点也要扫"）。 */
export function visionScanTasks(providers, onlyProviderIds = null) {
  const out = [];
  for (const p of providers || []) {
    if (onlyProviderIds && !onlyProviderIds.includes(p.id)) continue;
    if (!p.baseURL) continue;   // 没端点无从探测；本地 Ollama/LM Studio 可以没有 Key
    for (const model of p.models || []) {
      out.push({
        providerId: p.id,
        model,
        baseURL: p.baseURL,
        apiKey: p.apiKey || '',
        protocol: p.apiProtocol || p.api || ''
      });
    }
  }
  return out;
}

/**
 * 探测单个模型。返回 { verdict, note, httpStatus, latencyMs }。
 * verdict: 'vision' 接受图片内容；'no-vision' 明确拒绝图片内容；'unknown' 无法判定。
 *
 * 2026-10-20（扫"测试/探测请求与实跑不同源"这个 bug 家族时发现的同源问题）：
 * 请求此前**硬编码** OpenAI 形态的 `/chat/completions`，于是 anthropic / google
 * 提供商的每个模型都打到不存在的路径上 → 404/400 → 一律判 'unknown'，
 * 表现是"配了 Claude / Gemini 就永远探测不出能不能看图，看图工具被永久门控"。
 * 现在改走 `buildProtocolRequest()` —— 与真实对话同一条翻译边界，URL / 鉴权头 / body
 * 按 provider 自己的协议生成（图片内容块三家都能翻译，见 anthropicBody / googleBody）。
 * 顺带补上 `dispatcherFor()`：此前不走代理，配了 proxy 的实例会"实跑能看图、探测 unknown"。
 */
export async function detectModelVision({ baseUrl, apiKey, model, protocol = '' }, timeoutMs = 25000) {
  const started = Date.now();
  const base = { verdict: 'unknown', note: '', httpStatus: null, latencyMs: null };
  if (!baseUrl || !model) return { ...base, note: '缺端点地址或模型名' };

  const proto = normalizeProtocol(protocol);
  const modelId = String(model).trim();
  const openaiBody = {
    model: modelId,
    messages: [{
      role: 'user',
      content: [
        { type: 'text', text: '这张图片里是什么？用一句不超过十个字的话回答。' },
        { type: 'image_url', image_url: { url: `data:image/png;base64,${TINY_PNG}` } }
      ]
    }],
    max_tokens: 24,
    stream: false
  };
  const built = buildProtocolRequest(proto, {
    baseUrl: String(baseUrl).trim(), apiKey, model: modelId, openaiBody
  });

  let res;
  try {
    res = await fetch(built.url, {
      method: 'POST',
      headers: built.headers,
      body: JSON.stringify(built.body),
      signal: AbortSignal.timeout(timeoutMs),
      dispatcher: dispatcherFor()   // 网络代理：与真实对话同一条通道
    });
  } catch (error) {
    return { ...base, note: error?.name === 'TimeoutError' ? '探测请求超时' : `网络错误：${error?.message ?? error}` };
  }
  const latencyMs = Date.now() - started;
  const body = await res.json().catch(() => ({}));
  const errText = String(
    (typeof body?.error === 'string' ? body.error : body?.error?.message)
    ?? body?.message
    ?? body?.detail?.error?.message
    ?? ''
  );

  if (res.ok) {
    // 有些网关会 200 + {"error":...}（或 type:"error"），不能因为 HTTP 200 就判 vision。
    if (body?.error || body?.type === 'error') {
      return {
        ...base,
        verdict: 'unknown',
        note: `HTTP 200 但返回错误：${String(body?.error?.message ?? body?.message ?? '').slice(0, 80)}`,
        httpStatus: res.status,
        latencyMs
      };
    }
    const parsed = parseProtocolResponse(proto, body, modelId);
    const choices = Array.isArray(parsed?.choices) ? parsed.choices : [];
    if (!choices.length) {
      return { ...base, verdict: 'unknown', note: 'HTTP 200 但没有 choices，无法判定', httpStatus: res.status, latencyMs };
    }
    const reply = String(choices[0]?.message?.content ?? '').trim();
    return { verdict: 'vision', note: reply ? `接受图片并回复：「${reply.slice(0, 30)}」` : '接受图片内容', httpStatus: res.status, latencyMs };
  }

  const cls = classifyVisionProbe(res.status, errText);
  return {
    verdict: cls.verdict,
    note: cls.verdict === 'no-vision'
      ? `HTTP ${res.status}${errText ? `：${errText.slice(0, 80)}` : ''}（${cls.reason}）`
      : `无法判定：${errText.slice(0, 80) || cls.reason}（HTTP ${res.status}）`,
    httpStatus: res.status,
    latencyMs
  };
}

/**
 * 扫描目录（providerId 过滤可选）。并发受控，结果逐个写进 config 并通过 emit 汇报进度。
 * 返回 { total, results }。
 */
export async function scanModelsVision({ providers, emit = null, limit = 3, timeoutMs = 25000, onlyProviderIds = null } = {}) {
  const tasks = visionScanTasks(providers, onlyProviderIds);
  const total = tasks.length;
  let done = 0;

  // 结果先在内存累积，扫描结束（或每满 5 条 / 每 2 秒）统一写一次盘。
  // 原先每个模型都调一次 updateConfig → 每次 deepMerge + structuredClone 全量配置
  // + fs.writeFileSync 同步落盘。扫 50 个模型 = 50 次全量序列化 + 50 次阻塞写盘，
  // 扫描期间主线程被 I/O 拖住，中途崩溃还会留下半写状态。
  const pending = new Map();
  const flushPending = () => {
    if (!pending.size) return;
    const patch = {};
    for (const [key, v] of pending) patch[key] = v;
    pending.clear();
    updateConfig({ modelVision: patch });
  };
  const flushTimer = setInterval(flushPending, 2000);
  flushTimer.unref?.();   // R80（R79-5）：别拖住进程退出（旧逻辑没 unref）

  const runTask = async (task) => {
    const key = `${task.providerId}|||${task.model}`;
    const r = await detectModelVision({ baseUrl: task.baseURL, apiKey: task.apiKey, model: task.model, protocol: task.protocol }, timeoutMs);
        pending.set(key, {
          providerId: task.providerId,
          model: task.model,
          verdict: r.verdict,
          note: r.note,
          httpStatus: r.httpStatus,
          latencyMs: r.latencyMs,
          source: 'probe',
          checkedAt: Date.now()
        });
        if (pending.size >= 5) flushPending();
    done += 1;
    emit?.('vision-scan', { key, providerId: task.providerId, model: task.model, verdict: r.verdict, done, total });
  };

  // 简单并发池
  let index = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, tasks.length || 1)) }, async () => {
    while (index < tasks.length) {
      const task = tasks[index++];
      await runTask(task).catch((error) => {
        done += 1;
        emit?.('vision-scan', { key: `${task.providerId}|||${task.model}`, providerId: task.providerId, model: task.model, verdict: 'unknown', done, total, error: String(error?.message ?? error) });
      });
    }
  });
  // R80（R79-5）：clearInterval + flushPending 挪进 finally。旧逻辑只在正常
  // 收尾路径做这两步，扫描中途抛错（updateConfig 失败等）时定时器泄漏 →
  // 每 2 秒一次的 flushPending 拖住进程不退出。
  try {
    await Promise.all(workers);
  } finally {
    clearInterval(flushTimer);
    flushPending();   // 收尾：剩余结果一次写盘，确保不丢
  }
  return { total, results: { ...builtinVisionResults(providers || []), ...visionResults() } };
}
