// 路由域：会话与存档：会话控制、聊天记录、记忆文件、媒体
//
// 本文件由 src/routes.js 拆分而来（2026-11-04，R164）。**handler 代码逐字节原样搬运**，
// 只换了所在文件与函数外壳 —— 拆分的目的只是把 5248 行的单一函数按域切开，
// 不改任何一条路由的行为。新增路由请按域放进对应文件，不要再往 routes.js 里堆。
import fs from 'node:fs';
import { getConfig, isChatAllowed } from '../config.js';
import { listModels } from '../llm.js';
import { safeFetchBinary, browseLockState } from '../safe-fetch.js';
import { resolveCachedMediaPath } from '../media-path.js';
import { expiredSince } from '../elapsed.js';
// 探测结果的"可对外"视图：删掉两枚令牌，只留有无标记。
// 令牌不越过 HTTP 边界的保证在这个纯函数里，路由只负责调它。

export function sessionsRoutes(deps, shared) {
  const {
    store, memory, sessions, onebot, orchestrator,
    emit, log,
    // app.js 内部的过程/状态
    localVersion, compareSemver, UPDATE_INFO_URL,
    sanitizeConfig, keyEndpointAllowed, sanitizeProvider,
    // r92：删掉 authorize 的死解构 —— 本文件从未用它，鉴权实际在 app.js
    // 统一执行。留着它会误导后来者以为某条路由漏鉴权。
    readBody,
    qqPortableStatus, qqPortableLogs, launchPortableQQ, stopPortableQQ,
    showPortableQQ, setupPortableQQFromLocal,
    visionScan,
    buildUsageStats, buildUsageBreakdown,
    reloadSkills,
    // 协议端配置探测（见 app.js autoFillProtocol）
    autoFillProtocol, detectProtocol,
    // 协议端进程托管（无窗口启动 + 日志，见 src/protocol-launcher.js）
    protocolLauncher,
    // 协议端「一键接入」向导（登录控制台 → 挑号 → 注入，见 src/protocol-onboard.js）
    protocolOnboard
  } = deps;
  const { bodyOf } = shared;

  return [
    {
      method: 'GET', pattern: '/api/models',
      handler: async ({ res, json }) => {
        // 没配 Base URL 时直接说清楚，别让它走到 fetch 变成
        // 「网络错误 ERR_INVALID_URL：/models Invalid URL」——用户会去查网络（体检 F3）。
        const baseUrl = String(getConfig().api?.baseUrl ?? '').trim();
        if (!baseUrl) {
          return json(res, 400, {
            ok: false,
            error: '未配置模型服务商：请先在设置 → 模型里填写 Base URL 与 API Key',
            code: 'no-base-url'
          });
        }
        try {
          const models = await listModels();
          return json(res, 200, { models });
        } catch (error) {
          return json(res, 502, { error: String(error?.message ?? error) });
        }
      }
    },
    {
      method: 'GET', pattern: '/api/sessions',
      handler: async ({ res, json, url }) => {
        // 2026-11-17 修：这里曾被收窄到 200，而前端 02-sse-sessions.js 按"一次全取"
        // 请求 limit=1048576、00-core.js 的 SESSION_KEEP=400 做前端分页。cap 200 < 400
        // 直接把第 201 条及更早的会话砍掉 —— 老会话在列表里永久不可见、无法恢复，且无报错。
        // 会话摘要不含聊天正文、路由已有统一鉴权，放回与前端请求一致的上限；真正的
        // "保留多少条"由前端 SESSION_KEEP 与 keepSessionFiles 配置决定，不在这个只读接口硬砍。
        const limit = Math.min(1048576, Math.max(1, Number(url.searchParams.get('limit')) || 1048576));
        return json(res, 200, {
          sessions: sessions.listSummaries(limit),
          // 聊天花名册（2026-11-12）：出现过会话的全部 chatKey + 最近会话时间。
          // 会话文件按 keepSessionFiles 滚动清理，但左栏的群列表不该跟着滚动
          // 消失 —— 前端把名单里"近期没有会话"的群也渲染出来（排在后面）。
          knownChats: sessions.listKnownChats()
        });
      }
    },
    {
      method: 'GET', pattern: /^\/api\/sessions\/([\w-]+)$/,
      handler: async ({ res, json, match }) => {
        const s = sessions.get(match[1]);
        if (!s) return json(res, 404, { error: '会话不存在' });
        return json(res, 200, s);
      }
    },
    {
      // 主动删除一条会话记录（正在运行的不能删）
      method: 'DELETE', pattern: /^\/api\/sessions\/([\w-]+)$/,
      handler: async ({ res, json, match }) => {
        // 2026-12-05 修（NEW-P2-003）：remove() 现在会如实报告"文件删不掉"，
        //   不能再按布尔真假一律回 200 —— 那会让界面显示已删、重启后条目复活。
        const r = sessions.remove(match[1]);
        if (!r.ok) {
          return json(res, 409, { ok: false, error: r.error || '会话不存在或正在运行（运行中的会话不能删除）' });
        }
        emit('session-end', { sessionId: match[1], status: 'deleted' });
        return json(res, 200, { ok: true });
      }
    },
    {
      // 清空全部已结束的会话记录（保留运行中/等待中的）
      method: 'POST', pattern: '/api/sessions/clear-finished',
      handler: async ({ res, json }) => {
        const r = sessions.clearFinished();
        emit('session-end', { status: 'cleared', removed: r.removed, failed: r.failed || 0 });
        if (r.failed) {
          // 2026-12-05 修（D-4）：failedIds 原先算了却没回传 —— 界面只能提示"有 N 个没删掉"，
          //   用户不知道该重试哪几条（这些条目已如实留在索引里，下一次"清空"仍会重试到）。
          //   removed 与 failed 现在不重叠：只有 unlink 成功/本来无文件才计 removed。
          // 2026-12-05 加固：failedIds 最多 8 条，被截断时回 failedIdsTruncated=true，
          //   让界面能说清"另有 N 个未列出"（纯增字段，原有五个字段与文案不变）。
          return json(res, 409, {
            ok: false, removed: r.removed, failed: r.failed, failedIds: r.failedIds || [],
            failedIdsTruncated: Boolean(r.failedIdsTruncated),
            error: `有 ${r.failed} 个会话文件未能删除（被占用或只读），重启后这些会话会重新出现；请关闭占用程序后重试`
          });
        }
        return json(res, 200, { ok: true, removed: r.removed });
      }
    },
    {
      // 手动重试一条失败的会话：把触发批翻回未读并立即唤醒（会话页「重试」按钮）。
      // 只有 error 状态且未发出过消息的会话允许重试（已发言的重试 = 群里看到两遍）。
      method: 'POST', pattern: /^\/api\/sessions\/([\w-]+)\/retry$/,
      handler: async ({ res, json, match }) => {
        const r = orchestrator.retrySession(match[1]);
        if (!r.ok) return json(res, 409, { ok: false, error: r.reason });
        return json(res, 200, { ok: true, restored: r.restored });
      }
    },
    {
      // 中止一个运行中/等待中的会话（会话页「中止」按钮）。
      // 运行中的会话在下一轮 LLM 请求前安全收尾（不截断途中的请求/发送）；
      // 等待中的会话直接干净消失。不在两种状态之一（如已结束）则拒绝。
      method: 'POST', pattern: /^\/api\/sessions\/([\w-]+)\/abort$/,
      handler: async ({ res, json, match }) => {
        const r = orchestrator.abortSession(match[1]);
        if (!r.ok) return json(res, 409, { ok: false, error: r.reason });
        return json(res, 200, { ok: true });
      }
    },
    {
      method: 'GET', pattern: '/api/chats',
      handler: async ({ res, json }) => {
        // 2026-11-23 修（P2）：重启后元信息缓存为空，这里原来在事件循环里对每个
        //   会话同步 stat + readFile + JSON.parse（本机实测 2277 个文件 / 单群 1MB），
        //   首屏请求会把窗口/HTTP/agent 一起卡住。改为每 20 个让出一次事件循环。
        const keys = store.listChats();
        const chats = [];
        for (let i = 0; i < keys.length; i++) {
          const key = keys[i];
          chats.push({ key, ...store.getChatMeta(key) });
          if ((i + 1) % 20 === 0) await new Promise((r) => setImmediate(r));
        }
        chats.sort((a, b) => b.lastTs - a.lastTs);
        await Promise.allSettled(chats.map(async (c) => {
          const m = /^group:(\d+)$/.exec(String(c.key || ''));
          if (!m) { c.chatName = ''; return; }
          // ⚠️（2026-10-17 修 L1）超时定时器必须在**正常路径**上也清掉。
          //   原写法从不 clearTimeout：缓存命中时 getChatName 立刻 resolve，可那个
          //   3 秒定时器仍挂在事件循环上 —— 而本端点被 UI 每 15 秒轮询一次、每次对
          //   **每个群**各起一个。几百个群时，事件循环里长期漂着上千个无用定时器
          //   （每个都带一个 Promise 与闭包），纯浪费。放在 finally 里清，两条路径都覆盖。
          let timer = null;
          try {
            c.chatName = await Promise.race([
              orchestrator.getChatName(m[1]),
              new Promise((r) => { timer = setTimeout(() => r(''), 3000); })
            ]) || '';
          } catch { c.chatName = ''; } finally { if (timer) clearTimeout(timer); }
        }));
        return json(res, 200, { chats });
      }
    },
    {
      method: 'GET', pattern: '/api/memory-files',
      handler: async ({ res, json }) => {
        const files = memory.listChats().map((chatKey) => {
          const members = memory.members(chatKey);
          const impressionCount = members.reduce((n, m) => n + m.impressions.length, 0);
          return {
            chatKey, impressionCount, memberCount: members.length,
            updatedAt: Math.max(0, ...members.map((m) => Number(m.updatedAt) || 0))
          };
        });
        const seen = new Set(files.map((f) => f.chatKey));
        for (const gid of (getConfig().allow?.groups || [])) {
          const key = `group:${String(gid)}`;
          if (!seen.has(key)) { files.push({ chatKey: key, impressionCount: 0, memberCount: 0, updatedAt: 0, consolidating: false }); seen.add(key); }
        }
        for (const uid of (getConfig().allow?.private || [])) {
          const key = `private:${String(uid)}`;
          if (!seen.has(key)) { files.push({ chatKey: key, impressionCount: 0, memberCount: 0, updatedAt: 0, consolidating: false }); seen.add(key); }
        }
        // r125：聊过但既没有记忆文件、也不在白名单里的会话（典型：allowAllWhenEmpty
        // 模式下机器人回过话的群）也要出现在记忆页 —— 否则这种群永远进不了列表，
        // 就没机会点「整理本群记忆」，永远不会有记忆文件，卡死循环（2026-10-14 用户实测：
        // 56 条消息的群因为"从来没被整理过"在记忆页里连入口都没有）。
        // 只补轻量占位条目：updatedAt 用消息存档的最后一条时间，点开详情走
        // GET /api/memory-files/:key —— 对没有文件的会话返回空结构，不会报错，
        // 详情页里的「整理本群记忆」按钮照常可用。
        for (const key of store.listChats()) {
          if (seen.has(key)) continue;
          let lastTs = 0;
          try { lastTs = Number(store.getChatMeta(key)?.lastTs) || 0; } catch { /* 元信息拿不到就按 0 排序 */ }
          files.push({ chatKey: key, impressionCount: 0, memberCount: 0, updatedAt: lastTs, consolidating: false });
          seen.add(key);
        }
        const busy = orchestrator.consolidating;
        for (const f of files) f.consolidating = busy.has(f.chatKey);
        files.sort((a, b) => b.updatedAt - a.updatedAt);
        return json(res, 200, { files, consolidating: [...busy] });
      }
    },
    {
      method: 'GET', pattern: /^\/api\/memory-files\/(group|private)_(\d+)$/,
      handler: async ({ res, json, match }) => {
        const chatKey = `${match[1]}:${match[2]}`;
        return json(res, 200, { ...memory.query(chatKey), members: memory.members(chatKey) });
      }
    },
    {
      method: 'PUT', pattern: /^\/api\/memory-files\/(group|private)_(\d+)\/members\/(\d+)$/,
      handler: async ({ req, res, json, match }) => {
        const chatKey = `${match[1]}:${match[2]}`;
        const body = await bodyOf(req);
        try {
          const member = memory.editMemberImpression(chatKey, {
            userId: match[3],
            name: String(body.name ?? ''),
            note: body.note ?? '',
            impressions: body.impressions ?? []
          });
          // 2026-11-26 外部审查（P3）：editMemberImpression 写盘失败会返回
          //   {ok:false,error}（不抛），旧路由仍回 200 {ok:true} 并广播 memory-update，
          //   前端以为保存成功，重启后改动全丢。按失败如实回 409。
          if (member?.ok === false) {
            return json(res, 409, { ok: false, error: member.error || '印象保存失败' });
          }
          emit('memory-update', { chatKey });
          return json(res, 200, { ok: true, member });
        } catch (error) {
          return json(res, 400, { ok: false, error: String(error?.message ?? error) });
        }
      }
    },
    {
      method: 'DELETE', pattern: /^\/api\/memory-files\/(group|private)_(\d+)\/members\/(\d+)$/,
      handler: async ({ res, json, match }) => {
        const chatKey = `${match[1]}:${match[2]}`;
        const r = memory.removeMember(chatKey, match[3]);
        if (!r.ok) return json(res, r.error.includes('必须是数字') ? 400 : 409, r);
        emit('memory-update', { chatKey });
        return json(res, 200, { ok: true });
      }
    },
    {
      // 删除整个会话的记忆（记忆页「删除本会话记忆」按钮）
      method: 'DELETE', pattern: /^\/api\/memory-files\/(group|private)_(\d+)$/,
      handler: async ({ res, json, match }) => {
        const chatKey = `${match[1]}:${match[2]}`;
        const r = memory.removeChat(chatKey);
        if (!r.ok) return json(res, 409, r);
        emit('memory-update', { chatKey });
        return json(res, 200, { ok: true, removed: r.removed });
      }
    },
    {
      method: 'POST', pattern: '/api/memory-files/consolidate',
      handler: async ({ req, res, json }) => {
        try {
          const body = await bodyOf(req);
          const chatKey = String(body.chatKey || '');
          if (!/^(group|private):\d+$/.test(chatKey)) return json(res, 400, { ok: false, error: 'chatKey 格式错误' });
          // 2026-11-29（E2E 断点3）：提醒与主动话题都有 isChatAllowed 闸，但记忆整理
          //   是唯一漏掉的入口 —— 群被移出白名单后仍会花 token 整理并改写它的记忆文件。
          const [mk, mid] = chatKey.split(':');
          if (!isChatAllowed(mk, mid)) {
            return json(res, 403, { ok: false, error: '该会话不在参与白名单内，不整理它的记忆' });
          }
          let userIds = null;
          if (body.userIds != null) {
            const arr = Array.isArray(body.userIds) ? body.userIds : [body.userIds];
            // 2026-12-12：与 verify 端点对齐，限制条数 —— 不截断时下游 Set + find
            // 的 O(n×成员数) 同步循环可能造成事件循环卡顿。
            userIds = arr.map((u) => String(u ?? '').trim()).filter((u) => /^\d{1,15}$/.test(u)).slice(0, 30);
            if (!userIds.length) return json(res, 400, { ok: false, error: 'userIds 需为 QQ 号数组' });
          }
          const force = body.force !== false;
          if (orchestrator.consolidating.has(chatKey)) return json(res, 409, { ok: false, error: '该群已在整理中' });
          orchestrator.consolidating.add(chatKey);
          emit('memory-update', { chatKey, phase: 'consolidate-start', userIds });
          orchestrator.consolidateMemoryForChat(chatKey, { userIds, force })
            .then((result) => emit('memory-update', { chatKey, phase: 'consolidate-done', ...(result || {}) }))
            .catch((error) => emit('memory-update', { chatKey, phase: 'consolidate-error', error: String(error?.message ?? error) }))
            .finally(() => orchestrator.consolidating.delete(chatKey));
          return json(res, 202, { ok: true, started: true });
        } catch (error) {
          return json(res, 400, { ok: false, error: String(error?.message ?? error) });
        }
      }
    },
    {
      method: 'GET', pattern: /^\/api\/chats\/(group|private)_(\d+)\/messages$/,
      handler: async ({ res, json, url, match }) => {
        const chatKey = `${match[1]}:${match[2]}`;
        // 2026-10-28：默认值原来是 1048576 —— 等于"不传 limit 就要全部"。万条以上的
        // 老群打开存档页或脚本随手一调，主进程要一次 map + 序列化整个会话，事件循环
        // 卡住、响应体几百 MB。上限保留，默认改成翻页尺度（前端存档页显式传 5000，
        // 不受影响；真要全量请显式传 limit）。
        const rawLimit = Number(url.searchParams.get('limit'));
        // 2026-11-18 修：上限从 1048576 压到 20000。原来"显式传大 limit"仍能一次 map
        // 十几万条消息（几百 MB 响应体、主进程卡死）；20000 条足够覆盖前端所有视图。
        const limit = Math.min(20000, Math.max(1, Number.isFinite(rawLimit) && rawLimit > 0 ? rawLimit : 2000));
        const messages = store.recent(chatKey, { limit }).map((m) => ({
          id: m.id, mid: m.mid, ts: m.ts, senderId: m.senderId, senderName: m.senderName,
          // 2026-11-29（E2E 断点4）：撤回标记此前不传给 UI —— 存档页里撤回的消息
          //   和正常消息长得一模一样，用户以为那句话还在群里。
          text: m.text, self: m.self, read: m.read, recalled: !!m.recalled, reply: m.reply, media: m.media || []
        }));
        return json(res, 200, { chatKey, messages });
      }
    },
    {
      method: 'POST', pattern: '/api/media-data',
      handler: async ({ req, res, json }) => {
        try {
          const body = await readBody(req);
          const rawItems = Array.isArray(body?.items) ? body.items : [];
          // 2026-11-29（静默失败专项）：一次最多 20 张，超出的原来静默丢弃 ——
          //   调用方以为都拿到了。回包里带 truncated / total，让 UI 能说明。
          const items = rawItems.slice(0, 20);
          const mimeOf = (p) => /\.png$/i.test(p) ? 'image/png' : /\.gif$/i.test(p) ? 'image/gif' : /\.webp$/i.test(p) ? 'image/webp' : 'image/jpeg';
          // R81（R79-2）：同步 IO 改异步。旧逻辑 statSync + readFileSync，
          // 单请求最多 20 条 × 单文件 15MB = 最坏 300MB 同步读，直接堵主进程
          // 事件循环（存档页打开多张大图的群时窗口卡住的元凶之一）。
          const fileToDataUrl = async (fp) => {
            const st = await fs.promises.stat(fp);
            if (st.size > 15 * 1024 * 1024) return null;
            const buf = await fs.promises.readFile(fp);
            return `data:${mimeOf(fp)};base64,${buf.toString('base64')}`;
          };
          // 下载一律走 safe-fetch：这里的 url 来自请求体（前端/任何本机进程都能构造），
          // 直接 fetch 等于给了一个"让本机去抓内网"的 SSRF 入口。
          const safeToDataUrl = async (rawUrl) => {
            const { buffer, contentType } = await safeFetchBinary(String(rawUrl), 15 * 1024 * 1024, { browseLocked: browseLockState().enabled });
            if (!buffer?.length || buffer.length > 15 * 1024 * 1024) return null;
            const type = String(contentType || 'image/jpeg').split(';')[0].trim();
            if (!/^image\//i.test(type)) return null;
            return `data:${type};base64,${buffer.toString('base64')}`;
          };
          const results = [];
          // 单项 15MB × 20 条 = 最坏约 400MB 的 base64 JSON（再叠加序列化副本）。
          // 只限单项/条数挡不住这种总量，这里再加一道累计字符预算。
          const MEDIA_TOTAL_CHARS = 32 * 1024 * 1024;
          let totalChars = 0;
          let budgetTruncated = false;
          // 2026-11-18 修（P2）：整个请求要有总预算。原来 20 项串行，
          // 每项 (15s OneBot + 可能两次 20s 抓取) 最坏 ≈ 18 分钟，前端 20 秒就超时了。
          const budgetStart = Date.now();   // 2026-11-27 修（P3）：用起点 + expiredSince 判总预算，回拨不失效
          for (const it of items) {
            if (expiredSince(budgetStart, 30_000)) { results.push(null); continue; }  // 回拨也按超时跳过
            let dataUrl = null;
            try {
              const ret = await onebot.call('get_image', { file: String(it?.file || '') });
              // 2026-11-18 修（P2 纵深防御）：协议端返回的 file 是**转述字段**，不能
              // 直接当路径读（那等于"协议端说读哪个文件就读哪个"）。全项目其它本地媒体
              // 读取都走 resolveCachedMediaPath，唯独这里漏了。
              const cached = resolveCachedMediaPath(ret?.file, { kind: 'image' });
              // 2026-11-28 修（P2）：resolveCachedMediaPath 返回 { ok, path }，
              // 旧实现把整个对象当路径传给 fileToDataUrl → stat 抛错被 catch，
              // 本地缓存明明存在却永远走不到，只能依赖已经过期的 QQ 直链。
              if (cached.ok) dataUrl = await fileToDataUrl(cached.path);
              if (!dataUrl && ret?.url) dataUrl = await safeToDataUrl(ret.url);
            } catch { /* 缓存没有 / 地址不可信就走下一条 */ }
            if (!dataUrl && it?.url) {
              try { dataUrl = await safeToDataUrl(it.url); } catch { /* 过期或不可信就放弃 */ }
            }
            if (dataUrl && totalChars + dataUrl.length > MEDIA_TOTAL_CHARS) {
              budgetTruncated = true;
              dataUrl = null;
            }
            if (dataUrl) totalChars += dataUrl.length;
            results.push(dataUrl ? { dataUrl } : null);
          }
          return json(res, 200, {
            ok: true,
            results,
            // 2026-11-29：一次最多 20 张，超出的如实告知
            ...(rawItems.length > items.length ? { truncated: true, requested: rawItems.length } : {}),
            ...(budgetTruncated ? { budgetTruncated: true } : {})
          });
        } catch (error) {
          // 2026-11-18 修（P2）：readBody 的 4xx（非法 JSON / 超限）带 expose，
          // 不能吞成 200 —— 前端无法与"图片取不到"区分。
          if (error?.expose) throw error;
          return json(res, 200, { ok: false, error: String(error?.message ?? error), results: [] });
        }
      }
    },
    {
      method: 'GET', pattern: /^\/api\/groups\/(\d+)\/members$/,
      handler: async ({ res, json, match }) => {
        try {
          const list = await onebot.call('get_group_member_list', { group_id: Number(match[1]) });
          const members = (Array.isArray(list) ? list : (list?.data ?? []))
            .map((m) => ({ userId: String(m.user_id), nickname: String(m.nickname || ''), card: String(m.card || '') }))
            .sort((a, b) => String(a.card || a.nickname).localeCompare(String(b.card || b.nickname), 'zh-CN'));
          return json(res, 200, { members });
        } catch (error) {
          return json(res, 502, { error: String(error?.message ?? error) });
        }
      }
    },
    {
      method: 'POST', pattern: /^\/api\/chats\/(group|private)_(\d+)\/wake$/,
      handler: async ({ res, json, match }) => json(res, 200, { ok: orchestrator.forceWake(`${match[1]}:${match[2]}`) })
    },
    {
      method: 'POST', pattern: /^\/api\/chats\/(group|private)_(\d+)\/test-send$/,
      handler: async ({ req, res, json, match }) => {
        const body = await readBody(req);
        // 2026-11-28 修（审查 P3）：JSON body 允许字面 null，body.text 会抛
        // TypeError → 500。用可选链兜底（非法 JSON / 非对象体由分发层的
        // expose 统一转 400/413，与其它路由同一收口）。
        const text = String(body?.text ?? '').trim();
        if (!text) return json(res, 400, { error: '消息内容为空' });
        try {
          const chatKey = `${match[1]}:${match[2]}`;
          const data = await onebot.sendText(match[1], match[2], text);
          // 2026-11-18 修（P2）：消息**已经发出去**了，写存档失败不能回 5xx ——
          // 用户会以为没发成功而重试，群里就出现两条一样的消息。
          let stored = true;
          try { store.appendSelf(chatKey, { text, ts: Date.now() }); } catch { stored = false; }
          emit('chat-update', chatKey);
          return json(res, 200, { ok: true, stored, messageId: data?.message_id ?? null });
        } catch (error) {
          return json(res, 502, { error: String(error?.message ?? error) });
        }
      }
    },
    {
      method: 'POST', pattern: /^\/api\/chats\/(group|private)_(\d+)\/mark-read$/,
      handler: async ({ res, json, match }) => json(res, 200, { ok: true, marked: store.drainUnread(`${match[1]}:${match[2]}`).length })
    },
    {
      // 清空某会话的全部消息（整体清除存档）
      method: 'POST', pattern: /^\/api\/chats\/(group|private)_(\d+)\/clear$/,
      handler: async ({ res, json, match }) => {
        const chatKey = `${match[1]}:${match[2]}`;
        const removed = store.clearChat(chatKey);
        emit('chat-update', chatKey);
        return json(res, 200, { ok: true, removed });
      }
    },
    {
      // 仅屏蔽（不删除）：把某会话全部未读标记为已读，不再触发回复
      method: 'POST', pattern: /^\/api\/chats\/(group|private)_(\d+)\/mute$/,
      handler: async ({ res, json, match }) => {
        const chatKey = `${match[1]}:${match[2]}`;
        const marked = store.muteUnread(chatKey);
        emit('chat-update', chatKey);
        return json(res, 200, { ok: true, marked });
      }
    },
    {
      // 部分清除：删除指定本地 id 的消息
      method: 'POST', pattern: /^\/api\/chats\/(group|private)_(\d+)\/delete-messages$/,
      handler: async ({ req, res, json, match }) => {
        const chatKey = `${match[1]}:${match[2]}`;
        const body = await bodyOf(req);
        const ids = Array.isArray(body?.ids) ? body.ids.map(Number).filter((n) => Number.isFinite(n)) : [];
        if (!ids.length) return json(res, 400, { ok: false, error: '缺少要删除的消息 id 列表（ids）' });
        const removed = store.removeByLocalIds(chatKey, ids);
        emit('chat-update', chatKey);
        return json(res, 200, { ok: true, removed });
      }
    },
    {
      // 收紧本地 id：把空洞重排成 1..n，恢复【过去状态】窗口锚定（前缀缓存）。
      // 一次操作，幂等；已稠密时调用无副作用（重排结果不变）。
      method: 'POST', pattern: /^\/api\/chats\/(group|private)_(\d+)\/densify$/,
      handler: async ({ res, json, match }) => {
        const chatKey = `${match[1]}:${match[2]}`;
        const r = store.densify(chatKey);
        // 2026-11-29（SILENT-4 BUG-5）：同步会话快照里的 trigger id —— 否则原地重试
        //   按旧 id 恢复不到消息，该回的沉默、已回的再回一遍。
        // 2026-12-04（NEW-07）：原实现用 `Array.isArray(item.trigger)` 判断，但
        //   listSummaries() 的 trigger 是字符串 triggerSummary，条件恒假 —— 整段
        //   是死代码。改由 store.remapTriggerIds() 处理（运行中走 update，已结束
        //   直接读文件改写并落盘），这里只负责挑出本群的会话。
        if (r.idMap instanceof Map && r.idMap.size) {
          try {
            // 2026-12-06（复核）：listSummaries 默认只给**全局最新 100 个**会话，
            //   多群部署时本群较早的会话根本不在里面 —— 它们的 trigger 仍是旧 id，
            //   而 id 已被整体下移，旧 id 现在指向别的消息（重试会翻错消息）。
            //   densify 是低频操作，这里直接遍历全部摘要。
            for (const item of sessions.listSummaries(Number.MAX_SAFE_INTEGER)) {
              if (item.chatKey !== chatKey) continue;
              sessions.remapTriggerIds(item.id, r.idMap);
            }
          } catch (e) { console.error('[densify] 同步会话 trigger 快照失败:', e?.message ?? e); }
        }
        emit('chat-update', chatKey);
        const { idMap, ...rest } = r;   // idMap 是内部数据，不回给前端
        return json(res, 200, { ok: true, chatKey, ...rest });
      }
    },
    {
      method: 'POST', pattern: '/api/pause',
      handler: async ({ req, res, json }) => {
        const body = await readBody(req);
        const wasPaused = orchestrator.paused;
        // 2026-11-28 修（审查 P3）：body=null 时 body.paused 抛 TypeError → 500（同 test-send）。
        // 2026-12-04（NEW-04）：不能再用 !! 强转 —— 字符串 "false" / "0" 会被当成
        //   true，调用方想恢复却把机器人暂停了，还拿到 ok:true 以为成功。
        //   与 skills.js:519 同口径：只有明确的 true / false 才生效，其余回 400。
        const pausedRaw = body?.paused;
        if (pausedRaw !== true && pausedRaw !== false) {
          return json(res, 400, { ok: false, error: 'paused 必须是 true 或 false' });
        }
        orchestrator.setPaused(pausedRaw);
        if (wasPaused && !orchestrator.paused && !body?.skipBacklog) orchestrator.drainBacklogAfterResume();
        return json(res, 200, { ok: true, paused: orchestrator.paused });
      }
    },
    {
      method: 'DELETE', pattern: '/api/pause',
      handler: async ({ res, json }) => {
        orchestrator.setPaused(false);
        const marked = {};
        for (const chatKey of store.listChats()) {
          const n = store.drainUnread(chatKey).length;
          if (n > 0) marked[chatKey] = n;
        }
        emit('chat-update', '*');
        return json(res, 200, { ok: true, paused: false, marked });
      }
    },
  ];
}
