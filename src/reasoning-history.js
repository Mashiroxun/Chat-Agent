// assistant 历史的「思考原文」回传 —— DeepSeek V3.2+/V4.x thinking 协议。
//
// 协议要求：**请求带 tools 时，每一条历史 assistant 消息的 reasoning_content
// 必须原样回传**（包括没执行工具调用的轮次），否则工具循环第二轮直接 400：
//   The `reasoning_content` in the thinking mode must be passed back to the API.
// 不带 tools 的请求回传可选、会被忽略。
//
// 为什么需要这个模块：
//   本项目有 5 处各自手写的工具循环（群聊 orchestrator、控制台 4 条路由、
//   开发工单 executor），过去都只挑 role/content/tool_calls 三个字段，
//   reasoning 被丢掉。2026-10-17 DeepSeek 静默把 deepseek-flash 换成
//   V4.1 Flash 1017 后开始严格执行该协议，于是零星出现 400 + 切备用模型。
//
// 设计：
//   · 这里只负责把思考原文存成**私有字段 `_reasoning`**；
//   · thinking-adapters 在发请求前按方言决定是否落成 reasoning_content
//     （非 deepseek 方言直接丢弃，避免未知字段把严格网关打 400）；
//   · llm.js 的 stripPrivateMessageFields 在发送前兜底清洗 `_` 前缀字段。
//   三层配合的结果：只有 deepseek 方言 + 带 tools 的请求会真的带上它。

/**
 * 构建一条 assistant 历史条目（自动附带思考原文）。
 *
 * @param {object} msg   模型响应里的 message（含 content / tool_calls / reasoning_content）
 * @param {object} extra 额外字段（如 raw、或调用方改写过的 tool_calls）
 */
export function assistantHistoryEntry(msg, extra = {}) {
  const entry = {
    role: 'assistant',
    content: msg?.content ?? null,
    tool_calls: msg?.tool_calls,
    ...extra
  };
  const reasoning = typeof msg?.reasoning_content === 'string' ? msg.reasoning_content : '';
  // 原样保存：协议要求 verbatim，不 trim、不改写（只判空）
  if (reasoning.trim()) entry._reasoning = reasoning;
  return entry;
}

/**
 * 给已构建好的条目补上思考原文。
 *
 * 用于"条目的 content/tool_calls 被调用方改写过"的场景（如 inline tool calls
 * 会让正文清空、tool_calls 换成合成 id），此时不能直接用 assistantHistoryEntry。
 *
 * @param {object} entry    目标条目（就地修改并返回）
 * @param {object} msg      模型响应里的 message
 * @param {string} fallback 备选来源（如 Skill 归一化后的 result.reasoning）
 */
export function attachReasoning(entry, msg, fallback = '') {
  const fromMsg = typeof msg?.reasoning_content === 'string' ? msg.reasoning_content : '';
  const reasoning = fromMsg.trim() ? fromMsg : (typeof fallback === 'string' ? fallback : '');
  if (reasoning && reasoning.trim()) entry._reasoning = reasoning;
  return entry;
}

/** 工具循环被时间墙打断时，补给"没执行的那些调用"的结果正文。 */
export const TOOL_ABORT_NOTE = '（未执行：本段时间已用尽，这次调用没有生效。若仍需要，请重新发起。）';

/**
 * 工具循环被时间墙打断时，给"从 from 起（含）还没执行"的 tool_call 各补一条说明性结果。
 *
 * 为什么需要（2026-12-05，适配续段）：循环里 `if (signal.aborted) break` 之后，
 * messages 末尾是一条带 N 个 tool_calls 的 assistant 条目，却只有前 K 条有 tool 结果。
 * /api/forge/adapt 在"有进展"时会带着**同一份 messages** 续一段，严格的上游对这种
 * 序列直接 400（每个 tool_call_id 都必须有一条 tool 消息回应）—— 本该"接着改"的
 * 那一单变成整单失败，而草稿其实已经改了一半。补上结果后序列保持合法，模型也
 * 知道哪几处没有落地、需要重新发起。群聊 orchestrator 中止时同样补占位结果，同一口径。
 *
 * 只在"中止后还会把这份 messages 再发出去"的循环里需要（目前只有适配续段）；
 * 中止即结束的循环（起草 / 升级）不必调。
 *
 * @param {Array<object>} messages  对话历史（就地追加）
 * @param {Array<object>} calls     本轮响应里的全部 tool_calls
 * @param {number} from             第一条**未执行**的 tool_call 下标
 * @param {string} [note]           占位结果的正文
 * @returns {number} 补了几条
 */
export function padUnexecutedToolCalls(messages, calls, from, note = TOOL_ABORT_NOTE) {
  const list = Array.isArray(calls) ? calls : [];
  const start = Number.isInteger(from) && from >= 0 ? from : list.length;
  let padded = 0;
  for (const call of list.slice(start)) {
    messages.push({
      role: 'tool',
      tool_call_id: call?.id,
      name: String(call?.function?.name || ''),
      content: note
    });
    padded += 1;
  }
  return padded;
}

/** 会话存档里单条思考原文的上限（字符）。太长会把 sessions/*.json 撑爆。 */
export const MAX_SESSION_REASONING = 20000;

/**
 * 生成会话存档用的思考文本（UI 展示）。
 *
 * 与 `_reasoning` 的职责分开：
 *   · `_reasoning` 只服务协议回传（thinking-adapters 按方言落成 reasoning_content）；
 *   · 会话存档写 `reasoning`，供「会话详情 → 推理过程」展示，不参与上游请求。
 * 超长时截断并标注原长度，避免单条思考拖垮会话文件。
 *
 * @param {object} entry 已调用 attachReasoning 的 assistant 条目
 * @param {number} max   上限字符数
 * @returns {string}     空字符串表示没有可展示的思考
 */
export function sessionReasoning(entry, max = MAX_SESSION_REASONING) {
  const raw = typeof entry?._reasoning === 'string' ? entry._reasoning : '';
  if (!raw.trim()) return '';
  if (raw.length <= max) return raw;
  return `${raw.slice(0, max)}\n…（思考过长，已截断；原文 ${raw.length} 字）`;
}
