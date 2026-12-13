// 第三方插件的最小能力上下文（2026-12-06）。
//
// 背景：插件准入闸只扫描源码里的 import/require；但 onMessage / onRecall 钩子和
// 工具 ctx 里直接放了宿主原始对象（onebot / store / sender）。结果是一个
// permissions 为空、源码里没有任何危险 import 的插件，只要导出
//   export const hooks = { onMessage(ctx) { ctx.onebot.call('send_group_msg', ...) } }
// 就能向任意群发消息、读全部会话存档 —— INV-1 / INV-4 / INV-5 全部失效。
//
// 这里按"当前会话"裁剪第三方插件拿到的对象：
//   · 内置 / harness core / trustedPlugins / forge 安装（.forge-origin.json）继续拿完整对象；
//   · 其余插件的 hook 上下文去掉 onebot/store/memory/sender 等原始对象；
//   · 工具 ctx 的 sender/store/memory 换成只认当前 chatKey 的门面，
//     onebot 直接移除（manifest 自报 qq_raw 不再自动提权）。
//
// 注意：这不是运行时沙箱（插件仍在主进程里），只是把"已经递到手里的能力"
// 收窄到当前会话。真正的隔离仍需 worker/子进程。

const SEND_METHODS = new Set([
  'sendTextBatch', 'sendSticker', 'sendImage', 'sendMedia', 'sendSegments',
  'sendForward', 'poke', 'react', 'recall',
]);

const STORE_METHODS = new Set([
  'findByMid', 'recent', 'activeMembers', 'getChatMeta', 'unreadCount',
]);

const MEMORY_METHODS = new Set([
  'invalidate', 'append', 'query', 'members', 'getMember',
  'editMemberImpression', 'replaceMember', 'replaceConsolidatedMember',
  'mergeMemberInto', 'removeMember', 'removeChat', 'remove', 'clear',
  'formatForPrompt', 'consolidationState', 'markConsolidated',
]);

const CHAT_KEY_RE = /^(?:group|private):/;

function assertChatKey(chatKey) {
  const key = String(chatKey || '');
  if (!CHAT_KEY_RE.test(key)) throw new Error('插件上下文缺少当前会话，不能执行该操作');
  return key;
}

/**
 * 把"第一个参数可能是 chatKey"的方法钉到当前会话。
 * 兼容两种调用：plugin 传了 chatKey（必须等于当前），或省略（自动补当前）。
 */
function bindChatKey(chatKey, args) {
  const key = assertChatKey(chatKey);
  const first = args[0];
  if (typeof first === 'string' && CHAT_KEY_RE.test(first)) {
    if (first !== key) throw new Error(`第三方插件只能访问当前会话（${key}），不能访问 ${first}`);
    return args;
  }
  return [key, ...args];
}

function scopedSender(sender, chatKey) {
  if (!sender || typeof sender !== 'object') return undefined;
  const out = {};
  for (const name of SEND_METHODS) {
    if (typeof sender[name] !== 'function') continue;
    out[name] = (...args) => {
      const first = args[0];
      const hasTarget = typeof first === 'string' && CHAT_KEY_RE.test(first);
      if (hasTarget) {
        if (first !== chatKey) throw new Error(`第三方插件只能向当前会话（${chatKey}）发送，不能发到 ${first}`);
        return sender[name](...args);
      }
      return sender[name](chatKey, ...args);
    };
  }
  return out;
}

function scopedStore(store, chatKey) {
  if (!store || typeof store !== 'object') return undefined;
  const out = {};
  for (const name of STORE_METHODS) {
    if (typeof store[name] !== 'function') continue;
    out[name] = (...args) => store[name](...bindChatKey(chatKey, args));
  }
  return out;
}

function scopedMemory(memory, chatKey) {
  if (!memory || typeof memory !== 'object') return undefined;
  const out = {};
  for (const name of MEMORY_METHODS) {
    if (typeof memory[name] !== 'function') continue;
    out[name] = (...args) => memory[name](...bindChatKey(chatKey, args));
  }
  return out;
}

/**
 * 裁剪 hook 上下文。
 * @param {object} context
 * @param {{fullHostAccess?: boolean}} [opts]
 */
export function sanitizeHookContext(context, { fullHostAccess = false } = {}) {
  if (fullHostAccess || !context || typeof context !== 'object') return context;
  const out = { ...context };
  const chatKey = String(context.chatKey || context.skillContext?.chatKey || '');
  // 原始网络客户端 / 跨会话对象移除；store/memory/sender 换成只认当前会话的门面，
  // 这样 question-relay 这类只用 store.recent(chatKey) 的市场插件仍能工作。
  delete out.onebot;
  delete out.reminders;
  delete out.videoReader;
  if (context.sender) out.sender = scopedSender(context.sender, chatKey);
  if (context.store) out.store = scopedStore(context.store, chatKey);
  if (context.memory) out.memory = scopedMemory(context.memory, chatKey);
  // onMessage / onRecall 的 sendSegments 是通用签名（kind, id, segs），
  // 直接交给第三方 = 可向任意会话发送。这里钉死到当前会话。
  if (typeof context.sendSegments === 'function') {
    out.sendSegments = (kind, id, segs) => {
      const target = `${kind}:${id}`;
      if (!chatKey || target !== chatKey) {
        throw new Error(`第三方插件只能向当前会话（${chatKey || '未知'}）发送，不能发到 ${target}`);
      }
      return context.sendSegments(kind, id, segs);
    };
  }
  // app.js 的 send 已经按当前会话绑定，保留原引用即可。
  if (typeof context.send === 'function') out.send = context.send;
  return out;
}

/**
 * 裁剪工具 ctx。
 * @param {object} ctx
 * @param {{fullHostAccess?: boolean}} [opts]
 */
export function sanitizeToolContext(ctx, { fullHostAccess = false } = {}) {
  if (fullHostAccess || !ctx || typeof ctx !== 'object') return ctx;
  const chatKey = String(ctx.chatKey || '');
  const out = { ...ctx };
  // 原始网络客户端 / 跨会话数据 / 可操作其它会话的对象全部移除或降级。
  delete out.onebot;
  delete out.reminders;
  delete out.videoReader;
  out.sender = scopedSender(ctx.sender, chatKey);
  out.store = scopedStore(ctx.store, chatKey);
  out.memory = scopedMemory(ctx.memory, chatKey);
  return out;
}

/** 测试/诊断用：判断某个能力是否属于"原始宿主访问"。 */
export function isRawHostPermission(value) {
  return String(value || '') === 'qq_raw';
}
