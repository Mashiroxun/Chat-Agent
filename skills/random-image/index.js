// 二次元随机图片（LLM 型）—— 注册工具供模型调用。
//
// 定位说明：本模块在 skills/ 下，属于 **LLM 型**（由模型决定何时发图），
// 所以必须有 registerTool；只提供 image.random 能力是没人消费的（核心不认这个能力名）。
// 能力仍然保留：别的模块想复用取图逻辑时可以软依赖它。
import fs from 'node:fs';
import path from 'node:path';
import { runSetuRequest } from './setu.js';
import { NSFW_TRIGGER_RE } from './config.js';

let getConfig = () => ({
  maxCount: 3,
  maxImageBytes: 4 * 1024 * 1024,
  safeMode: true,
  source: 'auto'
});
let skillApi = null;

function normalizedConfig() {
  const raw = getConfig() || {};
  const maxCount = Math.min(10, Math.max(1, Math.trunc(Number(raw.maxCount) || 3)));
  const maxImageBytes = Math.min(4 * 1024 * 1024, Math.max(1, Math.trunc(Number(raw.maxImageBytes) || 4 * 1024 * 1024)));
  const safeMode = raw.safeMode !== false;
  const source = ['auto', 'pixiv', 'local'].includes(raw.source) ? raw.source : 'auto';
  const api = raw.api || {};
  const booru = raw.booru || {};
  return {
    enabled: true,
    api,
    booru: { ...booru, enabled: source !== 'local' && booru.enabled !== false },
    send: { ...(raw.send || {}), count: maxCount, maxImageBytes, nsfwAllowed: !safeMode, sfwAllowed: true },
    nsfwFilter: { ...(raw.nsfwFilter || {}) },
    chatFilter: raw.chatFilter
  };
}

/** 把取图结果转成"能交给 ctx.sender.sendImage 的形式"（返回 { dataUrl } 或 { file }）。 */
async function toSendable(image) {
  // 兼容两条产出链：内部 provider result 返回 {url}（:115），
  // 而 setu.js 的直接结果用 {file}/{payload}。任一命中都能发图。
  const src = String(image?.file || image?.payload || image?.url || '').trim();
  if (!src) return null;
  if (src.startsWith('base64://') || /^https?:/i.test(src)) return { dataUrl: src };
  // ⚠️ 2026-11-23 修（P2）：本地大图不再一律转 base64。
  //   4MB 图转 base64 是 ~5.3MB 请求体；SnowLuma 对 ~3MB base64 会 ECONNRESET
  //   （setu.js 注释里有实测）。超过 2MB 时交给协议端读本机 file://（同机部署
  //   是常态），小图仍走 base64，保持"协议端能不能解析本机路径"的兼容性。
  // ⚠️ 2026-11-24 修（P3）：大图改传 { file: 路径 } 而不是把 file:// 塞进 dataUrl ——
  //   sender 的分级兜底（路径被拒 → 读回转 base64 → dataUrl 备份）只在 img.file
  //   存在时启用；原先跨机部署下协议端拒绝 file:// 引用时 >2MB 图必败、≤2MB 反而能发。
  try {
    const st = await fs.promises.stat(src);
    if (st.size > 2 * 1024 * 1024) return { file: src };
  } catch { /* 文件读不到就走下面的读取，失败返回 null */ }
  try {
    const buf = await fs.promises.readFile(src);
    return { dataUrl: `base64://${buf.toString('base64')}` };
  } catch {
    return null;
  }
}

export function setup(api) {
  if (api && typeof api.config === 'function') getConfig = api.config;
  // 走能力取图：本模块自己提供 image.random，工具通过 api.capability 取用，
  // 保证"取图逻辑"只有一份实现（也避免能力因为没有消费方被审计判为孤儿）。
  skillApi = api;

  api.registerTool({
    id: 'random_image',
    name: '发二次元随机图',
    description: '随机取若干张二次元插画并发到群里。当用户说"来张图/涩图/随机图/二次元图"，或要求"发点好看的图"时使用。可传关键词缩小范围（如"猫娘""风景"）。',
    category: 'media',
    parameters: {
      type: 'object',
      properties: {
        keyword: { type: 'string', description: '关键词，可选。如"猫娘""风景""白发"。不填则完全随机。' },
        count: { type: 'number', description: '要几张，1~10，不填用设置里的默认值（默认 3）。' }
      }
    },
    async execute(ctx, args) {
      try {
        const cfg = normalizedConfig();
        const want = Math.min(
          cfg.send.count,
          Math.max(1, Math.trunc(Number(args?.count) || cfg.send.count))
        );

        if (!skillApi?.capability) return { content: '内部错误：能力接口不可用', isError: true };
        const r = await skillApi.capability('image.random', { count: want, tags: String(args?.keyword || '').trim(), chatKey: ctx.chatKey });
        if (!r?.ok || !(r.images || []).length) {
          return { content: `没取到图：${r?.error || '未知原因'}`, isError: true };
        }

        let sent = 0;
        const errors = [];
        for (const image of r.images) {
          const sendable = await toSendable(image);
          if (!sendable) { errors.push('图片读取失败'); continue; }
          try {
            await ctx.sender.sendImage(ctx.chatKey, sendable, { note: args?.keyword || '' });
            sent += 1;
            ctx.session?.sent?.push({ type: 'image', text: `[随机图${args?.keyword ? `:${String(args.keyword).slice(0, 20)}` : ''}]`, at: new Date().toLocaleTimeString('zh-CN', { hour12: false }) });
          } catch (error) {
            errors.push(String(error?.message ?? error));
          }
        }
        if (!sent) return { content: `图片发送失败：${errors.join('；') || '未知原因'}`, isError: true };

        ctx.emit?.('session-update', ctx.session?.id);
        return { content: `已发送 ${sent} 张${args?.keyword ? `「${args.keyword}」` : ''}图片。不要再复述图片内容，按用户的话自然回应即可。` };
      } catch (error) {
        return { content: `发图失败：${error?.message ?? error}`, isError: true };
      }
    }
  });
}

// 能力保留：别的模块/技能想复用取图逻辑时可软依赖
export const providers = {
  'image.random': async ({ count, tags, chatKey } = {}) => {
    const cfg = normalizedConfig();
    const keyword = String(tags || '').trim();
    // 默认发 SFW；只有用户明确要色图（且全局允许 NSFW）时才走 NSFW。
    // 随机池没有“本次 category = nsfw”的显式信号，不能因为 safeMode 关闭就默认发色图。
    const wanted = cfg.send.nsfwAllowed && NSFW_TRIGGER_RE.test(keyword) ? 'nsfw' : 'sfw';
    const result = await runSetuRequest({
      cfg: { ...cfg, send: { ...cfg.send, count: Math.min(cfg.send.count, Math.max(1, Math.trunc(Number(count) || cfg.send.count))) } },
      // 2026-11-18 修（P2）：这里原来写死空串，导致会话级黑白名单 / NSFW 白名单在
      // 工具路径下全部失效（空 chatKey 被当成"私聊、无 id"，白名单语义默认放行）。
      chatKey: String(chatKey || ''), requested: wanted, keyword
    });
    if (result?.outcome !== 'ok') return { ok: false, images: [], error: result?.message || result?.outcome || 'image unavailable' };
    // 2026-11-28 修（审查 P3）：`url` 字段装的是**本地绝对路径**（image.file）——
    // 按字段名语义消费的新调用方会把它当网络地址用。保留 url（现有消费方
    // toSendable 兼容这条链）并补一个语义正确的 localPath 字段。
    return {
      ok: true,
      images: (result.images || []).map((image) => ({
        url: image.file || image.payload,
        localPath: image.file || '',
        payload: image.payload || undefined
      }))
    };
  }
};

export function available() { return { ok: true }; }
