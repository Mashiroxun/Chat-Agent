// 路由域：模型与服务商：渠道、密钥、模型目录、识图、搜索源
//
// 本文件由 src/routes.js 拆分而来（2026-11-04，R164）。**handler 代码逐字节原样搬运**，
// 只换了所在文件与函数外壳 —— 拆分的目的只是把 5248 行的单一函数按域切开，
// 不改任何一条路由的行为。新增路由请按域放进对应文件，不要再往 routes.js 里堆。
import { getConfig, updateConfig } from '../config.js';
import { customSearch } from '../web-search.js';
import { chatCompletion, resolveApiKey } from '../llm.js';
import { resolveOfficialPrice, listOfficialPrices } from '../model-prices.js';
import { refreshPriceFeed, priceFeedStatus } from '../price-feed.js';
import {
  currentProviders, setProviderKey, setProviderProtocol, testAllProviders,
  testOneProvider, testModelChat, fetchModelsFrom, upsertProvider,
  addModelsToProvider, removeModelFromProvider, removeProvider, providerKeyValue,
  normalizeBaseUrl, validateProviderBaseUrl
} from '../providers.js';
import { normalizeProtocol, protocolLabel } from '../api-protocols.js';
import { scanModelsVision, visionResults } from '../vision-scan.js';
import { builtinVisionResults } from '../model-vision-docs.js';
import { skillManager } from '../skills/manager.js';
import { FIXED_PRICE_FEED_URL } from '../community.js';
import { configPersistStatus } from './_shared.js';
// 探测结果的"可对外"视图：删掉两枚令牌，只留有无标记。
// 令牌不越过 HTTP 边界的保证在这个纯函数里，路由只负责调它。

export function providersRoutes(deps, shared) {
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
      method: 'GET', pattern: '/api/model-prices',
      handler: async ({ res, json, url }) => json(res, 200, {
        prices: listOfficialPrices(),
        current: resolveOfficialPrice(String(url.searchParams.get('model') || getConfig().api?.model || '')),
        remote: { ...priceFeedStatus(), url: FIXED_PRICE_FEED_URL }
      })
    },
    {
      method: 'POST', pattern: '/api/model-prices/refresh',
      handler: async ({ res, json }) => {
        const st = await refreshPriceFeed(FIXED_PRICE_FEED_URL);
        return json(res, 200, {
          ok: st.ok, remote: st,
          prices: listOfficialPrices(),
          current: resolveOfficialPrice(getConfig().api?.model || '')
        });
      }
    },
    {
      method: 'GET', pattern: '/api/providers',
      handler: async ({ res, json }) => {
        const providers = currentProviders().map((p) => ({
          id: p.id, displayName: p.displayName, baseURL: p.baseURL,
          apiKey: '', apiKeyFrom: p.apiKeyFrom || '', needsBaseUrl: p.needsBaseUrl === true,
          hasKey: !!p.apiKey, anthropicOrigin: p.anthropicOrigin === true,
          // API 协议（2026-10-19）：旧数据无 apiProtocol → openai；label 供前端直接显示
          apiProtocol: normalizeProtocol(p.apiProtocol || p.api),
          protocolLabel: protocolLabel(p.apiProtocol || p.api),
          models: p.models, modelNames: p.modelNames || {}
        }));
        return json(res, 200, { providers, source: getConfig().providersSourceYaml });
      }
    },
    {
      method: 'GET', pattern: '/api/providers/key',
      handler: async ({ req, res, json, url }) => {
        if (!keyEndpointAllowed(req)) return json(res, 403, { error: '请求来源不被信任，已拒绝读取明文密钥。' });
        const pid = String(url.searchParams.get('providerId') || '');
        const p = currentProviders().find((x) => x.id === pid);
        return json(res, 200, { apiKey: p?.apiKey || '' });
      }
    },
    {
      method: 'GET', pattern: '/api/api-key',
      handler: async ({ req, res, json }) => {
        if (!keyEndpointAllowed(req)) return json(res, 403, { error: '请求来源不被信任，已拒绝读取明文密钥。' });
        return json(res, 200, { apiKey: String(getConfig().api.apiKey || '') });
      }
    },
    {
      method: 'GET', pattern: '/api/search-key',
      handler: async ({ req, res, json, url }) => {
        if (!keyEndpointAllowed(req)) return json(res, 403, { error: '请求来源不被信任，已拒绝读取明文密钥。' });
        const field = String(url.searchParams.get('field') || '');
        const allowed = ['deepseek', 'zhipu', 'bocha', 'baidu', 'metaso'];
        // 各家对应的环境变量名：Key 没存进配置但环境里有时，也算"有 Key"
        //（web-search.js 的取值优先级就是 cfg.apiKey > env），UI 的掩码/显示
        // 口径必须与之一致，否则会出现"明明能搜，Key 框却显示空"的错觉。
        const ENV_OF = {
          deepseek: 'DEEPSEEK_API_KEY',
          zhipu: 'ZHIPU_API_KEY',
          bocha: 'BOCHA_API_KEY',
          baidu: 'BAIDU_SEARCH_API_KEY',
          metaso: 'METASO_API_KEY'
        };
        if (allowed.includes(field)) {
          const fromCfg = String(getConfig().webSearch?.[field]?.apiKey || '');
          return json(res, 200, { apiKey: fromCfg, hasApiKey: Boolean(fromCfg || (ENV_OF[field] && process.env[ENV_OF[field]])) });
        }
        // 自定义搜索服务：field 形如 custom:<id>，按 id 在 providers 数组里找
        if (field.startsWith('custom:')) {
          const id = field.slice('custom:'.length);
          const entry = (getConfig().webSearch?.providers || []).find((p) => String(p.id) === id);
          const k = String(entry?.apiKey || '');
          return json(res, 200, { apiKey: k, hasApiKey: Boolean(k) });
        }
        return json(res, 400, { error: `未知搜索服务：${field}` });
      }
    },
    {
      method: 'POST', pattern: '/api/providers/fetch-models',
      handler: async ({ req, res, json }) => {
        try {
          const body = await bodyOf(req);
          const cfgNow = getConfig();
          const baseUrl = String(body.baseUrl || cfgNow.api.baseUrl || '');
          // P1 SSRF：路由层先校验前端传入的 baseUrl；内网/链路本地/元数据/非 http(s) 直接拒绝
          await validateProviderBaseUrl(baseUrl);
          // API 协议口径（2026-10-19）：显式传入 > 按 providerId 查已存 > 主提供商的
          const pid0 = String(body.providerId ?? '').trim();
          const proto = normalizeProtocol(
            body.apiProtocol
            || (currentProviders().find((x) => x.id === pid0)?.apiProtocol)
            || (currentProviders().find((x) => x.id === cfgNow.api?.provider)?.apiProtocol)
            || 'openai'
          );
          // Key 解析顺序（2026-09-20 修 401 高发）：显式明文 > 按 providerId 查该提供商
          // 保存的 Key（dshProviderKeys / providers[].apiKey）> 顶层 api.apiKey。
          // 旧实现只看顶层 Key —— 多提供商场景下顶层只存"当前选中那个"的 Key，
          // 从其它提供商拉列表就会拿错 Key，全部 401。
          // 2026-10-27 修：顶层兜底改走 resolveApiKey（dshProviderKeys 优先、
          // '******' 脱敏值正确跳过）—— 此前这里裸读 api.apiKey，拿到的是脱敏
          // 值后清空，表现为"模型管理/自检页拉取模型恒 401"，而连接检测（用的是
          // resolveApiKey）却能通过，两条链路结论互相矛盾。
          let apiKey = '';
          if (body.apiKey !== undefined && String(body.apiKey ?? '').trim() && body.apiKey !== '******') {
            apiKey = String(body.apiKey).trim();
          } else {
            // 修复（401 高发根因）：取「该 provider 自己的 key」（providerKeyValue 已优先
            // dshProviderKeys，其次 providers[].apiKey），而不是回退到当前激活 provider 的
            // key。否则非激活 provider 拉列表会拿到错 key → 401。若该 provider 真没存 key，
            // 就让 fetchModelsFrom 用空 key 去请求，由 401 提示用户先去保存 key。
            const p = pid0 ? currentProviders().find((x) => x.id === pid0) : null;
            apiKey = providerKeyValue(p, cfgNow);
            if (apiKey === '******') apiKey = '';
          }
          const models = await fetchModelsFrom(baseUrl, apiKey, 15000, proto);
          return json(res, 200, { ok: true, models, apiProtocol: proto });
        } catch (error) {
          // 2026-11-28 修（审查 P3）：bodyOf 抛出的 400/413（带 expose 标记）原来被
          // 兜底 catch 一并改写成 502"上游失败"——非法 JSON 会被前端按"服务商
          // 不可用/稍后重试"分流。与 test-one 的同类修复（2026-11-18）同口径：
          // 可暴露的参数类错误先放行回 4xx。
          if (error?.expose && Number.isInteger(error.status)) {
            return json(res, error.status, { ok: false, error: String(error.message || '请求无效') });
          }
          return json(res, 502, { ok: false, error: String(error?.message ?? error) });
        }
      }
    },
    {
      method: 'POST', pattern: '/api/providers/test-one',
      handler: async ({ req, res, json }) => {
        try {
          const body = await bodyOf(req);
          // P1 SSRF：路由层先校验前端传入的 baseUrl（空值表示走已存 provider，交由下游校验）
          // 2026-11-18 修（P2）：参数类错误回 400，不要混进 500（前端会提示"稍后重试"）。
          try { await validateProviderBaseUrl(body.baseUrl); }
          catch (e) { return json(res, 400, { ok: false, error: String(e?.message ?? e) }); }
          const result = await testOneProvider({
            providerId: String(body.providerId ?? ''),
            baseUrl: String(body.baseUrl ?? ''),
            apiKey: String(body.apiKey ?? ''),
            protocol: String(body.apiProtocol ?? '')
          });
          return json(res, 200, { ok: true, result });
        } catch (error) {
          // 2026-11-26 第八轮快审：bodyOf 的形状错误是带 expose 的 400，
          // 不能被下面的"上游失败 502"兜底改写，否则前端仍读成服务不可用。
          if (error?.expose) {
            return json(res, error.status || 400, { ok: false, error: String(error?.message ?? error) });
          }
          // 2026-11-18 修（P2）：连不上/超时属于上游失败，回 502；参数问题已在上面单独回 400。
          return json(res, 502, { ok: false, error: String(error?.message ?? error) });
        }
      }
    },
    {
      method: 'POST', pattern: '/api/providers/test-chat',
      handler: async ({ req, res, json }) => {
        try {
          const body = await bodyOf(req);
          const cfgNow = getConfig();
          const submitted = String(body.apiKey ?? '').trim();
          // 修复（401 高发根因）：连接测试的 key 必须取「被测 provider 自己的 key」，
          // 而非当前激活 provider 的 key。否则多 provider 下会把 A 家 key 打到 B 家
          // 端点 → 401。优先级：手动填写 > 按 baseUrl 匹配到的 provider 自己的 key
          // （providerKeyValue 已优先 dshProviderKeys）> 最后才回退激活 provider 的 key。
          const target = String(body.baseUrl ?? '').trim();
          const matchByUrl = target
            ? currentProviders().find((x) => normalizeBaseUrl(x.baseURL) === normalizeBaseUrl(target))
            : null;
          const apiKey = (submitted && submitted !== '******')
            ? submitted
            : (providerKeyValue(matchByUrl, cfgNow) || resolveApiKey(cfgNow));
          const baseUrl = String(body.baseUrl ?? '');
          // P1 SSRF：路由层先校验前端传入的 baseUrl；内网/链路本地/元数据/非 http(s) 直接拒绝
          // 2026-11-18 修（P2）：参数错误回 400；上游失败（401/超时）才回 502。
          try { await validateProviderBaseUrl(baseUrl); }
          catch (e) { return json(res, 400, { ok: false, error: String(e?.message ?? e) }); }
          const model = String(body.model ?? '');
          // 测试协议必须与实跑同源（2026-10-19）：显式传入 > 主提供商已存的协议
          const proto = normalizeProtocol(
            body.apiProtocol
            || (currentProviders().find((x) => x.id === cfgNow.api?.provider)?.apiProtocol)
            || 'openai'
          );
          const result = await testModelChat({ baseUrl, apiKey, model, protocol: proto });
          // 「思考方言」是 model.thinking-detect 能力（thinking-adapters Skill 提供）。
          // 接在这里是为了让用户在"测试连通性"时就能看到这个模型会走哪套思考参数，
          // 而不是开了思考模式后默默不生效、只能去翻日志。
          let thinking = null;
          try {
            const fn = skillManager.getCapabilityProviders('model.thinking-detect')[0]?.fn;
            if (fn) thinking = fn({ baseUrl, model }) || null;
          } catch { /* 识别失败不影响连通性测试结论 */ }
          return json(res, 200, { ok: true, result: { ...result, thinking } });
        } catch (error) {
          // 2026-11-18 修（P2）：上游 401/超时曾被当成"请求非法"（400），
          // 前端按状态码分流时会去掉"检查 Key"的提示。参数错误已在上面单独回 400。
          // 2026-11-28 修（审查 P3）：bodyOf 的 400/413（expose）同样不能被这条
          // 兜底改写成 502（fetch-models 同款问题，与 test-one 口径对齐）。
          if (error?.expose && Number.isInteger(error.status)) {
            return json(res, error.status, { ok: false, error: String(error.message || '请求无效') });
          }
          return json(res, 502, { ok: false, error: String(error?.message ?? error) });
        }
      }
    },
    {
      method: 'POST', pattern: '/api/providers',
      handler: async ({ req, res, json }) => {
        try {
          const body = await bodyOf(req);
          // 2026-11-28：这里不再做「禁止内网」校验 —— Base URL 是用户自己填的，
          // 本机 Ollama / LM Studio（127.0.0.1、192.168.x）必须允许保存。
          // 真正的 SSRF 风险在**重定向**（307 会把对话 body 重放到别处），
          // 已由 guardedProviderFetch 的 redirect:'error' 统一挡住。
          const r = upsertProvider({
            baseUrl: String(body.baseUrl ?? ''), apiKey: String(body.apiKey ?? ''), models: body.models || [],
            protocol: body.apiProtocol
          });
          return json(res, 200, { ok: true, ...r, provider: sanitizeProvider(r.provider) });
        } catch (error) {
          return json(res, 400, { ok: false, error: String(error?.message ?? error) });
        }
      }
    },
    {
      method: 'POST', pattern: '/api/providers/models',
      handler: async ({ req, res, json }) => {
        try {
          const body = await bodyOf(req);
          const p = addModelsToProvider(String(body.providerId ?? ''), body.models || []);
          if (!p) return json(res, 404, { ok: false, error: '提供商不存在' });
          return json(res, 200, { ok: true, provider: sanitizeProvider(p) });
        } catch (error) {
          return json(res, 400, { ok: false, error: String(error?.message ?? error) });
        }
      }
    },
    {
      method: 'DELETE', pattern: '/api/providers/models',
      handler: async ({ req, res, json }) => {
        try {
          const body = await bodyOf(req);
          const p = removeModelFromProvider(String(body.providerId ?? ''), String(body.modelId ?? ''));
          if (!p) return json(res, 404, { ok: false, error: '提供商或模型不存在' });
          return json(res, 200, { ok: true, provider: sanitizeProvider(p) });
        } catch (error) {
          return json(res, 400, { ok: false, error: String(error?.message ?? error) });
        }
      }
    },
    {
      method: 'POST', pattern: '/api/providers/set-key',
      handler: async ({ req, res, json }) => {
        const body = await bodyOf(req);
        const updated = setProviderKey(String(body.providerId ?? ''), String(body.apiKey ?? ''));
        if (!updated) return json(res, 404, { ok: false, error: '提供商不存在' });
        return json(res, 200, { ok: true, hasKey: !!updated.apiKey });
      }
    },
    {
      // 修改已有提供商的 API 协议（「API 协议」下拉，2026-10-19）
      method: 'POST', pattern: '/api/providers/protocol',
      handler: async ({ req, res, json }) => {
        const body = await bodyOf(req);
        const updated = setProviderProtocol(String(body.providerId ?? ''), body.apiProtocol);
        if (!updated) return json(res, 404, { ok: false, error: '提供商不存在' });
        return json(res, 200, { ok: true, apiProtocol: normalizeProtocol(updated.apiProtocol), protocolLabel: protocolLabel(updated.apiProtocol) });
      }
    },
    {
      // 删除整个提供商（含 Key 与模型目录；当前选中它时一并清空选中态）
      method: 'DELETE', pattern: '/api/providers',
      handler: async ({ req, res, json }) => {
        try {
          const body = await bodyOf(req);
          const removed = removeProvider(String(body.providerId ?? ''));
          if (!removed) return json(res, 404, { ok: false, error: '提供商不存在' });
          return json(res, 200, { ok: true });
        } catch (error) {
          return json(res, 400, { ok: false, error: String(error?.message ?? error) });
        }
      }
    },
    {
      method: 'POST', pattern: '/api/providers/test-all',
      handler: async ({ res, json }) => {
        const results = await testAllProviders(currentProviders());
        const okCount = Object.values(results).filter((r) => r.ok).length;
        return json(res, 200, { ok: true, results, okCount, total: Object.keys(results).length });
      }
    },
    {
      method: 'GET', pattern: '/api/vision/results',
      handler: async ({ res, json }) => json(res, 200, {
        results: { ...builtinVisionResults(currentProviders()), ...visionResults() },
        scanning: visionScan.running
      })
    },
    {
      method: 'POST', pattern: '/api/vision/scan',
      handler: async ({ req, res, json }) => {
        if (visionScan.running) return json(res, 409, { ok: false, error: '已有一次扫描正在进行' });
        // 2026-11-24 修（P3）：检查与置位之间不能有 await。原实现先 await bodyOf(req)
        //   再置 running=true，两个并发请求都能通过 409 检查 → 重复扫描、SSE 事件
        //   交错、running 被先完成者提前清零。对照 bundle.js / skills.js 的正确写法。
        visionScan.running = true;
        // 2026-11-24 复核修：bodyOf 对非法 JSON/超大请求体会抛 400/413，
        //   此时 scanModelsVision 还没启动，下面挂它的 .finally() 不会执行 ——
        //   running 永远为 true，此后所有扫描恒 409（不重启无法恢复）。
        //   解析失败必须在这里复位，并让错误按 bodyOf 既有语义透传。
        let body;
        try {
          body = await bodyOf(req);
        } catch (error) {
          visionScan.running = false;
          throw error;
        }
        const onlyProviderIds = Array.isArray(body?.providerIds) ? body.providerIds.map(String) : null;
        emit('vision-scan', { phase: 'start' });
        scanModelsVision({ providers: currentProviders(), emit, onlyProviderIds, timeoutMs: 25000, limit: 3 })
          .then(({ total }) => emit('vision-scan', { phase: 'done', total }))
          .catch((error) => emit('vision-scan', { phase: 'error', error: String(error?.message ?? error) }))
          .finally(() => { visionScan.running = false; });
        return json(res, 202, { ok: true, started: true });
      }
    },
    {
      method: 'GET', pattern: '/api/search-providers',
      handler: async ({ res, json }) => {
        const list = (getConfig().webSearch?.providers || []).map((p) => ({
          id: p.id, name: p.name, type: p.type, baseUrl: p.baseUrl, model: p.model,
          count: p.count, timeoutMs: p.timeoutMs, hasApiKey: Boolean(String(p.apiKey || '').trim())
        }));
        return json(res, 200, { providers: list });
      }
    },
    {
      method: 'POST', pattern: '/api/search-providers',
      handler: async ({ req, res, json }) => {
        try {
          const body = await bodyOf(req);
          const baseUrl = String(body.baseUrl ?? '').trim();
          const type = String(body.type ?? 'openai').trim() === 'bing' ? 'bing' : 'openai';
          if (!baseUrl) return json(res, 400, { ok: false, error: '接口地址不能为空' });
          const list = [...(getConfig().webSearch?.providers || [])].map((p) => ({ ...p }));
          const existing = list.find((p) => p.baseUrl === baseUrl && p.type === type);
          let entry;
          if (existing) {
            existing.name = String(body.name ?? existing.name ?? '').trim() || existing.name;
            existing.baseUrl = baseUrl;
            existing.type = type;
            existing.model = String(body.model ?? existing.model ?? '').trim();
            existing.count = Math.min(20, Math.max(1, Number(body.count) || existing.count || 6));
            // 2026-12-12：补上限 —— 只设下限时，极大值会让 AbortSignal.timeout 抛
            // RangeError 或被 clamp 到 1ms 秒失败（Node22 实测），不是"永不超时"。
            existing.timeoutMs = Math.min(120000, Math.max(5000, Number(body.timeoutMs) || existing.timeoutMs || 20000));
            // apiKey 语义（与「清除密钥」按钮配套）：
            //   undefined / '******' → 不动（保持原 Key）
            //   非空字符串           → 覆盖为新 Key
            //   ''（显式空串）        → 清除
            if (body.apiKey === undefined) {
              /* 未提交：保持原值 */
            } else if (String(body.apiKey) === '******') {
              /* 掩码回传：保持原值 */
            } else {
              existing.apiKey = String(body.apiKey).trim();
            }
            entry = existing;
          } else {
            entry = {
              id: `sp_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
              name: String(body.name ?? '').trim() || baseUrl,
              type, baseUrl,
              apiKey: String(body.apiKey ?? '').trim() === '******' ? '' : String(body.apiKey ?? '').trim(),
              model: String(body.model ?? '').trim(),
              count: Math.min(20, Math.max(1, Number(body.count) || 6)),
              timeoutMs: Math.min(120000, Math.max(5000, Number(body.timeoutMs) || 20000))
            };
            list.push(entry);
          }
          updateConfig({ webSearch: { providers: list } });
          const persist = configPersistStatus();
          try { emit('status', { configUpdated: true }); } catch { /* ignore */ }
          return json(res, 200, {
            ok: true, ...persist,
            provider: { ...entry, apiKey: '', hasApiKey: Boolean(String(entry.apiKey || '').trim()) }
          });
        } catch (error) {
          return json(res, 400, { ok: false, error: String(error?.message ?? error) });
        }
      }
    },
    {
      method: 'DELETE', pattern: '/api/search-providers',
      handler: async ({ req, res, json }) => {
        try {
          const body = await bodyOf(req);
          const id = String(body.id ?? '').trim();
          if (!id) return json(res, 400, { ok: false, error: '缺少 id' });
          const list = (getConfig().webSearch?.providers || []).filter((p) => String(p.id) !== id);
          updateConfig({ webSearch: { providers: list } });
          const cur = String(getConfig().webSearch?.provider || '');
          if (cur === `custom:${id}`) updateConfig({ webSearch: { provider: 'bing' } });
          const persist = configPersistStatus();
          try { emit('status', { configUpdated: true }); } catch { /* ignore */ }
          return json(res, 200, { ok: true, ...persist });
        } catch (error) {
          return json(res, 400, { ok: false, error: String(error?.message ?? error) });
        }
      }
    },
    {
      method: 'POST', pattern: '/api/search-providers/test',
      handler: async ({ req, res, json }) => {
        const startedAt = Date.now();
        try {
          const body = await bodyOf(req);
          const provId = String(body.providerId ?? '').trim();
          const r = await customSearch('qq agent 测试', provId || null);
          return json(res, 200, { ok: true, result: { ok: true, count: r.results.length, sample: r.results[0]?.title || '', latencyMs: Date.now() - startedAt } });
        } catch (error) {
          return json(res, 200, { ok: true, result: { ok: false, note: String(error?.message ?? error), latencyMs: Date.now() - startedAt } });
        }
      }
    },
    {
      method: 'POST', pattern: '/api/test/api',
      handler: async ({ res, json }) => {
        const startedAt = Date.now();
        try {
          const r = await chatCompletion({ messages: [{ role: 'user', content: '请只回复两个字符：pong' }], tools: null, temperature: 0 });
          const reply = typeof r.message.content === 'string' ? r.message.content.slice(0, 100) : '';
          return json(res, 200, { ok: true, model: r.model, reply, latencyMs: Date.now() - startedAt });
        } catch (error) {
          return json(res, 200, { ok: false, error: String(error?.message ?? error), latencyMs: Date.now() - startedAt });
        }
      }
    },
  ];
}
