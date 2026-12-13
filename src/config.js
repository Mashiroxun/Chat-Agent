// 配置管理：data/config.json，UI 可写。所有字段都有默认值。
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes, createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { PERSONAS, LEGACY_XIAOJINGYU_TEXT, PERSONA_TEXT_PATCHES } from './personas.js';
import { sliderToTier, tierToSlider } from './tier-slider.js';   // 零依赖模块，避免循环依赖
import { atomicWriteText } from './atomic-write.js';   // 只依赖 node:fs/path，不会成环

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(__dirname, '..');
// 2026-11-28：上一版默认人设（4151 字）的 SHA-256。用于“默认卡整体瘦身”的逐字迁移。
// 只对一字未改的旧默认卡生效；用户自己改过的人设 hash 不匹配，保持原样。
const PREVIOUS_DEFAULT_PERSONA_SHA256 = '493a8f91a59cebeb2b2f60c8cd36f25c78bf3c502a2246a2d4d15165688197c3';
// 2026-11-28：瘦身后的 1843 字短卡。用户重启后配置已固化，不能再靠 4151 的 hash
// 命中；这一条把它继续升到当前版本（补上“金句”示例、去掉重复规则）。
const PREVIOUS_SHORT_PERSONA_SHA256 = 'd6f878d5db086a4c0219d8002cfb47c5c03d8b9e7fcb88c4243ab7a0dbbec038';
// 2026-11-28：当前 1875 字短卡。用户保存后，下一次内置改版仍能靠它命中迁移；
// 与当前模板相同时下面的 !== 判断会跳过，避免每次启动打一条“已瘦身”日志。
const PREVIOUS_SHORT2_PERSONA_SHA256 = 'cabff7a549b94a4fe32d32e0af8dad5976ef63c1f9cefeed9f8638dbafbfaec9';
// 测试/便携场景可重定向数据目录
// ── 多实例 PROFILE ─────────────────────────────────────────────────────
// QQ_AGENT_PROFILE=2 时数据目录变成 data-2/、端口整体 +200（ID*100），
// 这样同一台机器可以跑两个机器人实例（两个 QQ 号）而不互相踩。
// 优先级：QQ_AGENT_DATA_DIR（显式覆盖）> PROFILE 推导 > 默认 data/
//
// ⚠️ 必须在这里就生效（而不是在 UI 或 app.js 里改）：
//   DATA_DIR 是整个进程的根路径，配置、会话、记忆、表情库全挂在它下面。
//   晚一步设置就会有一部分文件写到主实例的目录里，造成两个实例数据互相污染。
import { profileSuffix, portOffset } from './profile.js';
import { invalidateAllStickyMemory } from './memory-prompt-cache.js';

// 2026-09-19 起 https：http 版 301 跳转且明文传输可被 MITM 篡改成本展示。
// 证书与内容已实测可达（同一路径，nginx 直接 200）。
export const FIXED_PRICE_REMOTE_URL = 'https://kondius.cn/qq-agent/model-prices.json';
export const DATA_DIR = process.env.QQ_AGENT_DATA_DIR || path.join(ROOT, `data${profileSuffix()}`);
export const CONFIG_FILE = path.join(DATA_DIR, 'config.json');

export const DEFAULT_CONFIG = {
  // 更新检查（2026-11-04）：指向自己的仓库，推代码时顺带推 version.json 即可。
  // checkUrl 留空则用 app.js 里的内置默认（GitHub raw）。
  // ⚠️ 私有仓库的 raw 链接匿名访问不到（返回 404）——要么把仓库设为公开，
  //    要么另建一个只放 version.json 的公开仓库，把地址填到这里。
  update: {
    checkUrl: '',
    // 关掉检查（离线部署 / 不想被提示）
    disabled: false,
  },
  // OpenAI 兼容 API（必填才能跑）
  api: {
    // 出厂留空：这是作者本机的网关地址，对其他人毫无意义，
    // 留空能让「就绪度体检」正确提示"还没填 Base URL"。
    baseUrl: '',                             // 例如 https://api.deepseek.com/v1 或自建网关
    apiKey: '',
    // 网络代理（可选，2026-10-19 群友需求）：接入国外大模型 API 时填写，
    // 如 http://127.0.0.1:7890。只作用于 LLM 链路（对话/模型列表/连通性探测），
    // 仅支持 http:// 代理（undici ProxyAgent 边界，socks5 明确提示不支持）。
    // 留空 = 直连。网页阅读（safe-fetch）与 OneBot 协议端不受此项影响。
    proxy: '',
    model: '',                              // UI 里选择/填写
    provider: '',                           // 当前模型所属提供商（多提供商目录的选中项）
    // 备选模型列表：主模型在重试后仍失败时，逐个用备选模型重试直至成功。
    // 每项 { model, provider? }：provider 留空则沿用主模型的 provider/baseUrl/apiKey；
    // 填了 provider 则切到该提供商（用它的 baseUrl + Key）。按顺序尝试。
    fallbackModels: [],
    // 按输入类型分开选择模型（可选）：留空则都用上方主模型 api.model。
    // 图片/视频输入需要模型支持对应模态；文字输入用纯文本模型即可（可省成本）。
    // ⚠️ 这两个字段现在是**真的会被使用**的：llm.js 检测到请求里带图片/视频部分时，
    //    会用对应字段的模型替换主模型（仅主调用路径；记忆整理/备选模型降级不受影响）。
    //    此前它们只是存下来给 UI 看，没有任何代码读取 —— 填了不起作用。
    visionModel: '',            // 图片输入专用模型（留空 = 用主模型）
    videoModel: '',             // 视频输入专用模型（留空 = 用主模型）
    // 视频走哪条路。两条路**互斥**，不会同时喂 ——
    // 同时喂等于同一内容重复计费，而且多数网关会因格式冲突直接 400。
    //   auto   配了 videoModel 就认为你有全模态模型 → 原生读视频；否则抽帧；
    //          抽帧 Skill 不可用（没装 ffmpeg）就只给元信息
    //   native 强制原生视频输入（把视频地址作为 video 部分发给模型）
    //   frames 强制抽帧（把视频变成若干张图片，任何视觉模型都能用）
    //   off    不喂画面，只给时长/分辨率等元信息（纯文本模型 / 省 token）
    videoMode: 'auto',
    vision: true,                           // 模型是否支持图片输入（关掉则移除看图工具）
    // 视频输入（模型能不能吃 video 部分）。与 vision 相互独立：
    //   勾了 vision + video → 有人发 GIF 动图时，用 ffmpeg 转成 ≤480px / ≤24 帧的
    //                        mp4，按 video 部件发给模型（llm.js 自动切 videoModel）
    //   勾了 vision 没勾 video → GIF 按图片原样发（部分视觉模型能直接读动图）
    //   没勾 vision → 看图工具整个不存在，GIF 自然也看不到
    // 默认关闭：猜错"模型支持视频"的代价是请求 400，比不启用更糟（同 videoModel 的口径）。
    video: false,
    temperature: 0.8,
    maxRounds: 12,                          // 单次运行的最多工具轮数
    // ── 发言自确认（2026-10-26，修"内心戏被发进群"）─────────────────────
    // 模型看完消息、没调用任何工具就收尾时，正文按设计只是思考（prompt.js 明说
    // "不会发到 QQ"）。旧实现对这段正文跑正则猜"是不是没发出去的成稿"，猜中就
    // 合成 send_message 发出去 —— 实测 15 句典型内心戏有 13 句逃过黑名单。
    // 现在改成：不猜，追加一次确认让模型自己二选一（原样发 / finish），
    // 再让裁判复核一次，判错一律不发。
    //   on     默认：确认一次（每次唤醒最多一次，不占 maxRounds）
    //   shadow 灰度用：只记录"模型会怎么选"，不真发
    //   off    完全关闭（正文绝不外发，弱模型可能"思考完不回"）
    nudgeMode: 'on',
    // 自确认后的裁判复核（fail-closed）。关掉 = 取消最后一道闸，不建议。
    nudgeJudge: true,
    // 旧的"正文正则救援"。默认关：它正是"内心戏进群"的来源。
    // 只有"完全不会调用工具的本地小模型"才建议打开，且要接受可能误发。
    rescueUnsentReply: false,
    timeoutMs: 180000,
    // 思考强度（设置页-模型 API 区的口径；实际落成各厂商参数由 thinking-adapters 插件负责）：
    //   thinkingMode   off/auto/on —— off=能思考的模型也明确关闭，on=按渠道发开启参数
    //   thinkingEffort low/medium/high —— 推理强度，仅 OpenAI o 系 / OpenRouter 生效
    //   thinkingBudget token 数 —— 思考预算，仅 Claude 兼容 / 部分网关生效，0=不指定
    // 目的：防"雷霆大思考"（几千 token 的 reasoning 拖慢且烧钱）或该思考的完全不思考。
    thinkingMode: 'auto',
    thinkingEffort: '',
    thinkingBudget: 0,
    // 按触发类型分流思考档（2026-11-12 上线，2026-11-15 起默认关闭）：
    //   拍一拍/纯表情/极短附和 → 不思考，常规 @ / 引用 / 图片 / 闲聊 → 轻思考，
    //   长文本与明确任务意图 → 保持默认。
    // 见 src/thinking-route.js（判定）与 plugins/thinking-adapters（方言翻译）。
    // ⚠️ 默认 false = 不做任何干预，走改前的单一档行为（网关默认思考强度）。
    //    只有用户手动勾选「按消息类型分流思考档」并保存、显式写入 true 才启用；
    //    历史版本由默认勾选带出来的 true 由 src/upgrade.js 的迁移项一次性归零。
    // ⚠️ 仅当 thinkingMode === 'auto' 时生效：主设置里显式选了 off/on 就是用户
    //    的全局意图，分流不覆盖。
    thinkingRoute: false,
    // 「不思考」档默认关闭（2026-11-12 调整默认值）：
    // 实测 off 档下 reasoning 直接归零、completion 掉到 37~107 tok，回复明显变短变干；
    // 而它省的是思考 token，不是可见输出。默认只降档（light），不彻底关思考 ——
    // 想要最省再在「发送与限速」里把「允许不思考档」打开。
    thinkingRouteAllowOff: false,
    // 成本核算（仅本地估算展示，不参与任何请求）
    priceInputPerM: 0,      // 输入单价（元 / 百万 token）—— 兜底默认值
    priceOutputPerM: 0,     // 输出单价
    priceCachedPerM: 0,     // 输入且命中缓存的单价；留 0 时按 priceInputPerM 计
    useOfficialPrice: true, // true = 优先用内置官方价格表（按模型 id 匹配）
    // 远程价格表地址由 src/community.js 固定为官网公开表；此字段仅为历史配置兼容保留。
    // UI 不再展示或写入它，避免用户/页面改到错误地址。
    priceRemoteUrl: FIXED_PRICE_REMOTE_URL,
    // 按模型单独设定的价格：{ [模型 id]: { in, out, cached } }
    // 优先级最高 —— 一旦这里有记录，就不再用内置官方表，也不受全局默认单价影响。
    // 改动只存在这里，不会回写内置价格表（src/model-prices.js）。
    modelPrices: {}
  },
  // 多提供商模型目录（设置页手动维护）
  providers: [],
  dshProviderKeys: {},   // providerId -> 真实 API Key（providers[] 里不再存明文 Key）
  providersSourceYaml: '',
  providersImported: true,
  // 联网搜索（默认 Bing 网页解析，无需 key；可选 DeepSeek/智谱/博查/百度/秘塔）
  webSearch: {
    enabled: true,
    searchUrl: 'https://cn.bing.com/search',
    maxResults: 6,
    // 可选：'bing' | 'deepseek' | 'zhipu' | 'bocha' | 'baidu' | 'metaso'
    provider: 'bing',
    // 自建搜索服务（SearXNG / 内网聚合）需要显式打开；默认只允许公网地址。
    allowPrivateEndpoints: false,
    allowLoopbackEndpoints: false,
    deepseek: {
      apiKey: '',                     // 留空时回退环境变量 DEEPSEEK_API_KEY
      baseUrl: 'https://api.deepseek.com/responses',
      model: 'deepseek-v4-flash',     // Responses API 模型名：deepseek-v4-flash / deepseek-v4-pro
      timeoutMs: 60000
    },
    zhipu: {
      apiKey: '',                     // 留空时回退环境变量 ZHIPU_API_KEY
      baseUrl: 'https://open.bigmodel.cn/api/paas/v4/web_search',
      engine: 'search_std',           // search_std(¥0.01) | search_pro(¥0.03) | search_pro_sogou | search_pro_quark
      count: 10,
      timeoutMs: 20000
    },
    bocha: {
      apiKey: '',                     // 留空时回退环境变量 BOCHA_API_KEY
      baseUrl: 'https://api.bochaai.com/v1/web-search',
      count: 10,
      timeoutMs: 20000
    },
    baidu: {
      apiKey: '',                     // 留空时回退环境变量 BAIDU_SEARCH_API_KEY
      baseUrl: 'https://qianfan.baidubce.com/v2/ai_search/web_search',
      count: 6,
      timeoutMs: 20000
    },
    metaso: {
      apiKey: '',                     // 留空时回退环境变量 METASO_API_KEY（无 key 也尝试官方免费额度）
      baseUrl: 'https://metaso.cn/api/open/v1/search',
      count: 6,
      timeoutMs: 20000
    },
    // 自定义搜索提供商列表（设置页可像添加模型提供商一样自行添加，可多个）。
    // 每项：{ id, name, type, baseUrl, apiKey, model, count, timeoutMs }
    // type: 'openai' = POST JSON 搜索接口；'bing' = GET 页面并按 b_algo 解析
    // 在「搜索提供方」下拉框里以 custom:<id> 的形式出现
    providers: [],
    // 自定义搜索服务（旧的单槽位，保留以兼容；新添加的建议用上面的 providers 数组）
    custom: {
      name: '',                       // 展示名，如"我的 SearXNG"
      type: 'openai',                 // 'openai' = OpenAI 风格的 JSON 搜索 API；'bing' = 抓 HTML 解析 b_algo
      baseUrl: '',                    // openai: 搜索端点；bing: 搜索页地址
      apiKey: '',                     // openai 类型需要（可选，视服务而定）
      model: '',                      // openai 类型可选： Responses API 风格的模型名
      count: 6,
      timeoutMs: 20000
    }
  },
  // ── 插件信任名单（2026-10-07 安全加固）──
  // 插件是以 import() 直接进主进程执行的，与主进程共享同一个 process。
  // permissions 白名单只拦得住 fetch —— fs / child_process 是插件自己 import 的，
  // 权限层碰不到。所以「装一个插件」=「把本机权限交给它」。
  //
  // 随应用分发的内置插件由 plugin-loader.js 按 builtin-modules.json 的指纹基线放行；
  // **第三方插件**若 import 高危模块（fs/child_process/net/vm…）或触碰凭据文件，
  // 默认拒绝加载，需要在这里显式登记它的**目录名**才能装
  // （控制台卡片上的「信任并重试」/「一键信任全部」就是往这里写）。
  // 这不是沙箱（那需要 worker_threads / 子进程隔离），而是把信任边界**显式化**。
  //
  // ⚠️ 2026-10-15 R129：这个键原先被放在 `store`（消息存档/响应档位）段里，
  //    而 plugin-loader.js 读的是 `getConfig().trustedPlugins`（顶层），
  //    routes.js 的「信任并重试」也写顶层 —— 放错的那份默认值从来没被读过，
  //    只有注释会把后来的人指到错的位置。已挪到顶层与读写点对齐。
  trustedPlugins: [],
  // 安全例外（默认全部关闭）
  security: {
    allowPrivateImageHosts: false,          // true 时图片下载允许内网地址（仅本地测试/自建图床）
    // 只放行环回（127.x / ::1 / localhost），LAN / 链路本地 / 云元数据仍拦。
    // 用途：插件要调本机 Ollama(11434)、OneBot(3000)、宿主 HTTP(3210) 时，
    // 不必把 allowPrivateImageHosts 打开（那个开关会把整张内网一起放开）。
    // 默认关闭；改动由 security-guards.test.mjs 里的用例守着。
    allowLoopback: false,
    // ── 外链白名单（2026-10-15 R129）──
    // 主进程把页面里的链接交给系统浏览器前，要走 electron/external-link.js 的四道判据：
    //   ① 协议只允许 http/https（`file:` / `ms-msdt:` 这类交给 shell 是"执行"不是"打开"）；
    //   ② 拒绝带 userinfo 的 URL（`https://trusted@evil.com` 是经典钓鱼形态）；
    //   ③ 拒绝 127.0.0.1 / localhost（本机地址不该丢给系统浏览器）；
    //   ④ 主机必须在白名单里（精确匹配或它的子域）。
    // 前三条没有开关（它们挡的是执行/钓鱼，不是"访问了不喜欢的网站"）；第四条的内置名单
    // 见 external-link.js 的 DEFAULT_ALLOW_HOSTS（官网 / GitHub / 各供应商后台）。
    //
    // 这里填**额外**允许的主机，例如自建文档站、公司内网门户。
    // 写成 `example.com` 会同时放行 `a.example.com`（子域规则），不需要写通配符。
    // ⚠️ 不加 `*.` 之类前缀，写裸域名即可；匹配用的是 `h === base || h.endsWith('.' + base)`，
    //    所以 `evil-example.com` 不会命中（用 includes 就会，那是个洞）。
    externalHosts: [],
    // ── 发网图（send_image）──
    // 机器人主动往群里发网上找的图。
    // 2026-10-23：按用户要求**默认开启**（原为 false、要求显式打开）。
    // 安全闸门仍在，只是不再要求用户先去勾总开关：
    //   · requirePreview（默认 true）—— 模型必须先预览确认才真发；
    //   · maxPerRun / maxBytesMB —— 限量与体积上限；
    //   · 下载走 safe-fetch（SSRF 防护 + 浏览锁定）。
    // ⚠️ 已有用户的 config.json 里若已显式存过 enabled:false，deepMerge 会保留他们的
    //    选择（不会被这条默认值覆盖）—— 这是刻意的：默认值只管"从没设过"的人。
    imageSend: {
      enabled: true,
      // 是否强制"先看一眼再发"。开启时模型必须先 send_image(url, preview=true)
      // 把图给自己看一眼、确认合适，才能真的发出去。
      // 这是防"模型随手发一张不合适的图"的主要闸门。
      requirePreview: true,
      // 单次运行里最多发几张、最多预览几张（防一次刷屏或反复下载烧流量）
      maxPerRun: 3,
      maxPreviewsPerRun: 5,
      // 单图体积上限（MB）
      maxBytesMB: 5,
      // 浏览锁定站点内的图可以跳过预览（站内图源可信，省一轮）
      skipPreviewForLockedHosts: true
    },
    // ── 浏览锁定 ──
    // 把"机器人能访问哪些域名"收成白名单。开启后 fetch 与发图**逐跳**校验
    // （含重定向目标），不在清单内一律拒绝。
    browseLock: {
      enabled: false,
      hosts: [],                  // 允许的域名，如 ['zh.wikipedia.org', 'example.com']（支持子域）
      siteSearchUrl: ''           // 站内搜索模板，如 'https://example.com/search?q={query}'
    }
  },
  // ── 协议端（OneBot v11）────────────────────────────────────────────────
  // 2026-10-23：协议端不再随包分发、也不再由本软件启动/托管 —— SnowLuma 的
  // EULA 5.4 禁止其专有原生组件并入第三方安装包或经自动化脚本部署。现模型：
  // 用户自行安装 SnowLuma 或 NapCat（任选其一），自己运行，然后把 QQ Agent
  // 指向它的 OneBot v11 端点即可。两者默认端口一致（WS 3001 / HTTP 3000），
  // 默认值即开即用；换了端口或加了令牌再改这里（设置 → 连接 QQ）。
  protocol: {
    // 第二实例默认连自己的 OneBot 端口（3001/3000 + 偏移），
    // 否则两个实例会同时连到同一个协议端，消息被处理两遍。
    wsUrl: `ws://127.0.0.1:${3001 + portOffset()}`,
    httpUrl: `http://127.0.0.1:${3000 + portOffset()}`,
    accessToken: '',           // WebSocket 令牌
    httpAccessToken: '',       // HTTP API 令牌（可与 WS 不同；留空沿用 accessToken）
    // ── 无窗口启动（2026-10-27，R125）────────────────────────────────────
    // 协议端仍然**不随包分发、不改它的任何文件**；这里只记住"用户那份装在哪"，
    // 好让连接页能一键无窗口启动，并把它的控制台输出接进软件（替代常驻 cmd 窗口）。
    // autoLaunch 默认关：用户不点就什么都不发生 —— 与 EULA 那条线保持距离的关键。
    launcher: {
      dir: '',                 // SnowLuma 目录（含 index.mjs 的那一层）
      autoLaunch: false        // QQ Agent 启动时自动拉起协议端
    },
    // ── 控制台接入（2026-10-27，R126）────────────────────────────────────
    // 「一键接入」要登录 SnowLuma 的控制台调它自己的 API（等价于用户点 WebUI）。
    // 这里只存两样东西，都存在用户本地、都不进安装包：
    //   password —— 用户自己的控制台密码（sanitizeConfig 会脱敏，前端只拿得到 hasPassword）
    //   lastUin  —— 上次成功注入的机器人 QQ，用来判断"当前注入的是不是这个号"
    // 不读、不写协议端的 config/webui.json（那里只有 passwordHash，读了也登不进去）。
    webui: {
      password: ''
    },
    lastUin: ''
  },
  // 人设与行为
  persona: {
    botName: '小鲸鱼',
    selfNickname: '',                       // 在群里的展示名（留空用 QQ 昵称）
    roleText: PERSONAS.xiaojingyu.text,     // 默认人设：DeepSeek 小鲸鱼 QQ 群友版（2026-10-18 降攻击性重写版）
    participation: 'medium',                // low | medium | high —— 参与度参考
    customRules: '',                        // 追加自定义规则（可选）
    // 系统提示词覆盖（可选）：非空时**整体替换** buildSystemPrompt 的默认行为准则。
    // ⚠️ 高级功能：默认提示词包含安全规则/工具协议/反AI味等关键约束，
    //    覆盖后这些全部失效，需自行在覆盖文本里写明。留空 = 用内置默认提示词。
    // 可用占位符：{botName} {roleText} {participation}
    systemPromptOverride: ''
  },
  // 用户自定义人设库（保存在配置里，可在设置页添加/选择）
  customPersonas: [],
  // 按会话独立人设：{ [群号/QQ号]: { roleText, participation, customRules, systemPromptOverride } }
  // key 是白名单会话的 id（群号或私聊 QQ 号），值是该会话覆盖全局 persona 的字段；
  // 只覆盖写在这里的字段，其余（botName/selfNickname 等账号身份）永远用全局值 ——
  // 名字换了会和 @ 判定、存档里"我"的称呼对不上。
  personaByChat: {},
  // 统一人设（人设页开关）：true = 所有用一套全局人设；false = 人设页展示分会话
  // 独立编辑入口（personaByChat 生效）。仅控制 UI 形态与心智模型，运行时合并
  // 语义不变（personaByChat 有条目就按会话覆盖）。
  personaUnified: true,
  // 接入白名单
  allow: { groups: [], private: [] },
  deny: { groups: [], private: [] },
  allowAllWhenEmpty: false,
  // 运行节奏
  wakeDelayMs: 2000,        // 空闲时收到消息到发起运行的防抖窗口（等连发聚成一批）
  drainDelayMs: 1200,       // 一次运行结束后发现还有未读，到下一次运行的间隔
  maxConcurrentRuns: 2,     // 全局同时进行的 agent 运行数
  // 会话级自动重试：整轮运行失败且一条消息都没发出时，自动从头再来几次。
  // 0 = 关闭自动重试（失败会话仍可在会话页手动点「重试」）。
  // ⚠️ 已发出过消息的会话绝不自动重试 —— 重试会导致群里看到两遍同样的话。
  sessionRetryAttempts: 2,
  // 发送保护
  send: {
    minGapMs: 1000,         // 相邻两条消息最小间隔
    maxGapMs: 3000,         // 最大间隔
    byLengthMs: 20,         // 按字数附加的间隔（毫秒/字）
    maxPerMinute: 80,
    maxPerHour: 500,
    hardSplitAt: 4000,      // QQ 硬限制切分（0 = 不限制）
    // 发送去重窗口（毫秒）：同一会话在该窗口内完全相同的文本只发一次。
    // 防"模型重复调用 send_message / OneBot 超时看似失败但实际已发出、上层重试再发"导致的重复发言。
    // 0 = 关闭去重。
    // 2026-11-29：默认由 8 秒改为 30 秒 —— 实测"部分失败 → 模型重试"的间隔约 10.5 秒，
    //   8 秒窗口拦不住，已送达的分片会被整条重发（群里刷屏）。sender.js 里的 30000
    //   兜底走不到（本默认值始终非空），所以必须改在这里 + 迁移老的 8000。
    dedupeWindowMs: 30000
  },
  // 主动开话题（可选）
  proactive: {
    enabled: false,
    checkIntervalMinMs: 1800000,
    checkIntervalMaxMs: 5400000,
    idleThresholdMs: 1800000,   // 群里静默多久才算"冷场"
    probability: 0.25
  },
  // 活跃模式（chatActive）：1/2/3 档被召唤触发响应后，模型若认为话题值得持续参与，
  // 会在 finish 时带回话题总结 → 该群进入"活跃期"：忽略档位判定必响应，
  // 提示词注入话题锚点，模型每次自判"是否仍在话题上"，偏离则 finish("话题结束") 退出。
  // 让"开始活跃"容易、"停下"由模型自主判断 —— 恰好是档位系统的反向补充。
  chatActive: {
    enabled: false,
    ttlMinutes: 30   // 活跃期最长持续时间（分钟）：到期自动退出，兜住"模型忘了结束"
  },
  // ── 前缀缓存保活（2026-09-20）────────────────────────────────────────────
  // 背景（实测数据）：一个会话的第一次调用只能命中约 36% 的 prompt ——
  // 「工具 schema + 系统提示」这段前缀虽然跨会话字节一致，但服务商的缓存
  // 需要**先有请求写过它**才会命中；而用户的实际会话多是"一次唤醒就结束"，
  // 于是每个新会话都在付这段前缀的全价。
  //
  // 做法：后台按固定间隔发一次"只含固定前缀 + 极短用户消息"的请求，
  // 把这段前缀保持在服务商缓存里。之后任何新会话的第一次调用都能命中它。
  // 成本：一次保活约 2700 token 输入，命中后按缓存价计费（约为普通输入价的 1/10）。
  //
  // ⚠️ 当前默认开启（2026-10-15 用户明确要求；CHANGELOG 已同步）。它会在后台
  //    **主动联网**并产生少量费用；设置页的两个提示文案也已同步为"默认开启"。
  //    2026-11-27 BUGHUNT-W5：此前这段注释仍写"默认关闭"，与 enabled:true 和
  //    另一处注释自相矛盾，误导维护者。若不希望后台联网，可在设置页关掉。
  //    间隔的合适取值取决于服务商的缓存存活时间（TTL），需自行实测调整：
  //    逐档放大间隔，观察新会话第一次调用的 cached 是否仍然很高。
  cacheWarm: {
    // 2026-10-15：改为默认开启（用户要求）。⚠️ 它会主动联网发轻量请求保活缓存；
    // 间隔 10 分钟对服务商缓存 TTL 是安全的（app.js 注释有实测方法）。
    enabled: true,
    intervalMin: 10,
    // 调用前预热：真实 LLM 调用之前，先发一次同前缀的轻量请求把缓存写好。
    //
    // ⚠️ 默认关闭（2026-09-20 更正）。此前这里写着"把首轮命中率从 91.8% 提到
    //    97.1%"，那个结论是**只统计真实调用的未命中**得出的，把预热自己那一发
    //    藏起来了。预热必须逐字节复用真实 body（否则两者各占一个缓存档位），
    //    而"复用真实 body"就意味着它把真实调用**本来就要付的那笔全价 prefill
    //    提前自己付了一遍**。成对实测（同一会话内预热+真实一起算）：
    //        预热：预热未命中 2496 + 真实未命中 192 = 2688，成本 3005
    //        不预热：                    真实未命中 2481 = 2481，成本 2617
    //    → 预热净亏约 389×1e-6 元/次。它买到的是"命中率这个数字"。
    //    预热只有在前缀会被**多次**真实调用复用时才可能回本，而本项目的会话是
    //    一次一事（每个新会话的 user 消息都不同），所以它稳定为负。
    //
    //    真正把命中率提上去的是【过去状态】窗口起点锚定（见 prompt.js 的
    //    ANCHOR_MAX_CHUNK）：首轮未命中 2500 → 796，命中率 73% → 91.6%，
    //    而且是**同时**降低总成本，不像预热是拿成本换指标。
    //    后台定期保活（intervalMin）不受影响：它只发"固定前缀 + 极短用户消息"，
    //    命中的是已经缓存的那段，成本近乎为零，保留。
    preCall: false,
    // 调用前预热的防重间隔（秒，热生效）。默认 45。
    // 开 preCall 后，这个值控制"多久之内同一形状不重复预热"：调小（5-10s）
    // ≈ 接近每条消息都预热，真实调用能冲到 97-100%，但请求数翻倍 ——
    // 上游限流（429）时适得其反，cache-warm 的限流冷却会自动暂停预热兜底。
    // 注意 2026-09-20 的成对实测结论：一次性会话下 preCall 是净负成本
    // （它买到的是"命中率数字"），默认关闭，按需开。
    preCallGapSec: 45,
    // 同形状预热去重窗口（秒，热生效）。默认 20，设 0 关闭。
    // 启动/保活 tick/early-warm/形状变化 四条路径各自判重、互相看不见，
    // 实测重启后 8 秒内对同一个 shape（18773 tok）连发 5 次预热 ——
    // 每次 1.5~6 秒，白占上游并发位（该模型并发上限 16，当天有 41 次真实调用被 429）。
    // warmOnce 在这一层做统一收口：同形状 N 秒内只暖一次。
    warmDedupSec: 20,
    // 多 system 形状补暖（2026-11-19）：默认所有人设共用一份 system prompt，
    // 只有某群设了 systemPromptOverride 才会出现第 2 个形状。开启时每次保活
    // 额外补暖最多 2 个最近用过的形状（各一次 system+tools），避免另一个群
    // 空闲后首调掉 10k 前缀。设 false 可退回单形状保活。
    multiShape: true,
    // 静默时段（小时）：该区间内不发保活请求。空数组 = 全天保活。
    quietHours: [1, 2, 3, 4, 5, 6]
  },
  // 匿名用量遥测（src/telemetry.js）：只上报 installId + 版本 + 调用/token 计数，
  // 不含任何聊天内容与账号信息。enabled=false 后不再发起任何上报请求，
  // 本地统计（用量页 / telemetry-totals.json）不受影响。
  // 2026-11-17 加：此前没有任何关闭途径 —— 对一个"本地自托管"定位的程序，
  // "往外发请求"这件事必须能被用户关掉，哪怕是匿名的。
  telemetry: {
    enabled: true,
  },
  // 2026-11-28 补（审查 P3）：三个被引用却没默认值的顶层键 —— 读取点全有兜底
  // （`|| {}` / `?.` / `!== false`），不会崩，但"所有字段都有默认值"的约定不成立，
  // UI/文档也发现不了这些旋钮。
  // memberNotes：管理员备注（QQ 号 → 名字），存档/拍一拍渲染用它覆盖群名片。
  memberNotes: {},
  // imageCache：入站图片缓存闸（image-cache.js 读 enabled !== false）。
  imageCache: {
    enabled: true,
  },
  // modelVision：模型看图能力探测结论（vision-scan.js 持久化 providerId|||model → verdict）。
  modelVision: {},
  // 存储
  store: {
    // 单群 JSON 最大保留条数。**0 = 不限制**。
    // 用户明确要求取消上限（原为 2000）。配套措施：
    //   - 前端存档页已分页（首屏 500 条、滚动追加 200 条），不会因数据多而卡
    //   - store 的 #trim 在 maxPerChat<=0 时直接跳过
    // 注意：单群文件会随时间增长，磁盘占用请自行留意。
    maxMessagesPerChat: 0,
    // ── 上下文读取档位（决定本次唤醒读多少条历史）──
    // 档位是"累积生效"的：选 4 档时 1/2/3 档也都生效，按 4→3→2→1 顺序检查，
    // 第一个命中的决定读取条数。这个设置替代了原来的 pastStateLimit 固定值。
    contextTier: 4,             // 1=仅艾特 2=+关键词 3=+随机 4=全读
    atCount: 20,                // 档1：机器人被艾特时读 w 条
    keywordCount: 15,           // 档2：命中关键词时读 x 条
    keywords: [],               // 档2 的关键词表
    randomPercent: 10,          // 档3：y% 概率
    randomCount: 8,             // 档3：命中时读 z 条
    allCount: 40,               // 档4：读全部（上限）
    // 2026-11-12：80 → 40。实测 4 档群带 80 条时【过去状态】占 userPrompt 的 57%
    // （7,549 / 13,198 字符），单次 prompt 从 ~15k 涨到 ~19.6k tok；而且窗口越大
    // 越容易滑动，反而更容易把前缀缓存击穿。40 条足够接上群聊上下文。
    // ⚠️ 私聊也走档4（resolveContextTier 里 isPrivate 直接返回 tier4/allCount），
    //    所以这项改动对私聊同样生效。
    // ── 响应档位的作用范围 ──
    unifiedTier: true,          // true = 上方滑条对所有会话生效；false = 可按群单独设置
    groupSliderPos: {},         // { [群号]: 0~100 } 仅 unifiedTier=false 时生效；未设置的群/私聊跟随全局滑条
    // 分群峰谷（2026-09-18 四象限改版）：unifiedTier=false 且 peakSchedule.enabled 时，
    // 每个群可以有自己的峰谷档位 { [群号]: { peak: 0~100, valley: 0~100 } }。
    // 时段（start/end）全局共享 —— 每群分开拖两个点的档位值即可。
    groupPeakPos: {},           // { [群号]: { peak: 0~100, valley: 0~100 } }，未设置的群跟随全局峰谷双点
    // R78-11：默认 120（不再 0 = 不限制）。会话记录永不清理是确定的无界磁盘增长；
    // 120 个已结束会话对普通用户绰绰有余，且 settings 里可改回 0 恢复不限制。
    keepSessionFiles: 120,      // 保留最近多少个会话记录文件；**0 = 不限制**
    // ── 峰谷切换（按时段自动调整响应档位）──
    // 允许用户设定"高峰/低谷"两个时段及各自生效的响应档位（滑条位置 0~100）。
    // 例如：白天上班时间（高峰）设为 1 档仅艾特省 token，晚上（低谷）设为 4 档全响应。
    // 命中某时段时用该时段的档位覆盖全局滑条；都不命中用全局滑条。
    peakSchedule: {
      enabled: false,           // 总开关
      // 高峰时段：start~end（"HH:MM"，跨零点也支持，如 22:00~06:00）
      peak: { start: '09:00', end: '18:00', sliderPos: 10 },   // 高峰档位（默认 1 档仅艾特）
      // 低谷时段：start~end
      valley: { start: '18:00', end: '09:00', sliderPos: 100 } // 低谷档位（默认 4 档全响应）
    }
  },
  // 屏蔽名单：{ [群号]: [QQ号, ...] }
  // 被屏蔽群员的消息在入口处直接丢弃——不存档、不触发会话、不作为提示词背景。
  // 机器人自己的消息不受影响。仅群聊有意义（私聊要屏蔽请直接用白名单/黑名单）。
  blocklist: {},
  // 全局屏蔽名单（"上云"）：[QQ号, ...]
  // 与 blocklist 的区别：blocklist 是按群单独屏蔽；globalBlocklist 对**所有群**生效——
  // 一旦某人被加进来，他在任何群里的消息都会被丢弃（含私聊）。
  // 用于"这个人在所有群里都不该再被机器人看到"的场景（如骚扰者、广告号）。
  globalBlocklist: [],
  // 本机豁免名单：无管理密钥时"本机解除全局屏蔽"的持久化记录。
  // 云端名单仍含这些 id（移除需要密钥），但本机用 getGlobalBlocklist() 时扣除它们。
  // 独立字段 —— 5 分钟一次的云端同步会整体覆盖 globalBlocklist，但不会碰这里。
  communityExemptions: [],
  // 指令禁言：群内任何人 @机器人 并发送指定指令后，机器人暂时把响应档位固定为 1 档（仅艾特）。
  // 用于群里太吵时让机器人"闭嘴"，只回应被直接点名。
  commandMute: {
    enabled: true,              // 总开关
    command: '/安静',            // 触发指令（需与 @机器人 同条消息）
    durationMin: 30,            // 禁言时长（分钟），0 = 直到手动解除
    // 运行态（不在 UI 编辑）：{ [群号]: 禁言到期时间戳 }
    active: {}
  },
  // 记忆自动整理：条数超阈值且距上次超过冷却时间时，在运行结束后后台合并/去重/删过时
  memory: {
    consolidateEnabled: true,
    consolidateMinIntervalMs: 21600000,  // 默认 6 小时
    // 触发阈值（2026-10-21 补声明）：这 4 个键 orchestrator 早就在读
    // （`cfg.memory?.xxx || 类常量`），但 DEFAULT_CONFIG 里一直没写 —— 于是设置页按默认
    // 配置渲染时看不到它们，config.js 里也搜不到，想知道"还有哪些旋钮"只能翻 orchestrator。
    // 值必须与 orchestrator 的类常量保持一致，否则"默认值"与"兜底值"会打架：
    //   MEMORY_THRESHOLDS.memberImpression=4 / maxPerMember 兜底=5 /
    //   DISCOVER_MIN_MESSAGES=20 / DISCOVER_MAX_MEMBERS=3
    consolidateMinImpressions: 4,         // 全群印象总数超过它才触发整理
    maxImpressionsPerMember: 5,           // 单个成员印象条数超过它也会触发（照顾人少的群）
    discoverMinMessages: 20,              // "发现新人"：发言至少这么多条才纳入分析
    discoverMaxMembers: 3,                // "发现新人"：单次最多发现几个人（控成本）
    // 【记忆】段粘性缓存（2026-11-19，src/memory-prompt-cache.js）：
    // 只增不减地保留最近相关群友，窗口滑动不再让记忆段翻转。设 false 退回
    // 旧行为（每次按当前窗口重新过滤）—— 排查"记忆太旧/太长"时的紧急开关。
    stickyPrompt: true,
    // 记忆段快照冻结时长（秒）：>0 时该窗口内直接复用上次文本，把"新面孔/
    // 巩固更新"造成的翻转压到每群每 TTL 一次；0 = 每次按 sticky 集合重渲染。
    // 2026-11-27：300 → 1800（30 分钟）。实测记忆段翻转是日常命中率掉到 70~80% 的
    // 主因（sticky TTL 到点 → 整段字节位移 → 其后 3.4k tok 历史全废）。
    // 印象是长期背景，滞后 30 分钟可接受，翻转频率降为 1/6。紧急回退设 0。
    stickyTtlSec: 1800,
    // 2026-11-28：老配置里的 300 是旧默认，deepMerge 会压过新默认 1800；
    // 用一次性标记把它迁上来。用户自己改成 0/600/... 的不动。
    stickyTtlMigrated: false,
    useChatModel: true,                   // true = 整理模型跟随聊天模型；false = 使用下方专用模型
    provider: '',                         // 专用模型所属提供商 id（useChatModel=false 时生效）
    model: ''                             // 专用模型 id（useChatModel=false 时生效）
  },
  // 工具与技能（skill 化开关）
  //
  // ⚠️ 边界（避免"两个开关打架"）：
  //   tools.*  = **工具**层的开关：全局 / 分类 / 单个工具
  //   skills.* = **能力**层的开关：每个 Skill 一个命名空间
  // 最终"能不能用"由 tool-registry.getToolAvailability() 统一计算，
  // 顺序是：tools.enabled → skill 生效 → requires 能力 → 分类 → 单工具 → 运行期依赖。
  // 模块不允许再写自己的 isXxxEnabled 影子开关。
  tools: {
    enabled: true,              // 全局开关：false 时所有工具都禁用
    overrides: {},              // { [toolId]: boolean } 单个工具的启用状态
    // 跨会话发送（默认关）：开启后 send_message 支持 targetChatKey，
    // 允许模型按用户指示把消息发到白名单内的其它群/私聊。
    // 这是社交敏感操作（可能被诱导去骚扰别的会话），所以默认只允许当前会话。
    crossChatSend: false,
    categories: {
      messaging: true,          // 消息发送
      sticker: true,            // 表情管理
      query: true,              // 消息查询
      memory: true,             // 记忆系统
      web: true,                // 联网搜索
      knowledge: true,          // 知识库
      media: true,              // 媒体理解
      system: true              // 系统反馈
    }
  },
  // Skill 统一开关：唯一的"能力启停"来源。
  // 形状：{ [skillId]: { enabled: boolean, ...该 Skill 自己的设置 } }
  // 这里只存用户改过的值；默认值来自各 Skill 的 skill.json → settings。
  skills: {},
  // 扩展热重载：把自定义的插件/skill 目录放进 plugins/ 或 skills/ 后**自动生效**，无需重启。
  // 默认开 —— 这正是"放进去就能用"的体验来源。
  // ⚠️ 安全含义：等价于"任意落地的 JS 会被执行"。共享机器 / 只跑固定版本时建议关掉。
  extensions: {
    hotReload: true
  },
  // ── 系统自检页的「对话排查」专用模型 ────────────────────────────────────
  // 默认跟随全局 api（enabled=false 时 chatCompletion 不传 overrides，走 effectiveApi）。
  // 单独一份的价值：诊断用小模型省钱、或诊断走另一个端点避开限流，
  // 而群聊/记忆整理不受影响。
  // ⚠️ apiKey 存这里会走 sanitizeConfig 的密钥模式自动脱敏（读回来是 hasApiKey 布尔），
  //    前端要显示明文得走带来源校验的端点 —— 与搜索 Key / OneBot 令牌同一套。
  doctorApi: {
    enabled: false,     // true 时 /api/doctor/ask 走下面这套；false 时跟随全局
    baseUrl: '',
    model: '',
    apiKey: ''
  },
  // 「开发工单」专用模型（比 doctorApi 更优先）：开发模式对模型能力要求高，
  // 可以单独指到更强的模型（如 deepseek-v4-pro）。false 时 doctorApi > 全局。
  devApi: {
    enabled: false,
    baseUrl: '',
    model: '',
    apiKey: ''
  },
  // 桌面端/控制台
  server: {
    // 端口：QQ_AGENT_PORT 显式覆盖 > 默认 3210 + PROFILE 偏移
    // （第二实例整体 +100，避免和主实例撞端口）
    port: Number(process.env.QQ_AGENT_PORT) || (3210 + portOffset()),
    // 留空时首次启动自动生成随机令牌并写回这里（P1，2026-11-16）；
    // 空 token 不再代表"本机任意进程可写"，而是"等待自动生成"。
    token: '',
    autoStart: false,         // 开机自启（仅 Electron 桌面端生效）
    closeToTray: true,        // 点关闭 = 最小化到托盘
    // 允许"外部浏览器打开的控制台"读取明文凭据（API Key / SnowLuma 密码）。
    // 默认 false：Origin / Referer 都是客户端可伪造的头，不能当凭据用。
    // 需要外部浏览器读密钥时，配 server.token 并带 x-console-token，而不是打开这个开关。
    allowBrowserKeyRead: false,
    // LAN 中转端点白名单（2026-11-16 审计修）：默认 false 保持安全收紧。
    // 只有显式打开后，服务商 baseUrl 才允许解析到私网 / LAN 地址；
    // 公网端点不受影响。安全例外仍与 security.allowLoopback 分开，互不代替。
    allowLanProviders: false
  },
  // ── 桌面悬浮小窗（2026-10-20）──────────────────────────────────────────
  // 设置 → 界面与应用 → 桌面端 打开后，桌面上出现一张无边框小卡片，显示
  // 今日用量 / 缓存命中率 / 机器人连接状态。数据零新增：页面每 refreshMs
  // 轮询一次 /api/status（与主界面顶栏同一个接口），不新增任何后端接口。
  // 默认档（2026-10-24 按用户口径确定）：小窗默认**开**、真透明 + 50% 背景 ——
  //    卡片浮在桌面上、能直接看见桌面，四角由页面自己画（真圆角）。
  // ⚠️ transparent 曾经默认 false：主窗口那边因"启动时无条件 setOpacity(1)"把透明
  //    分层窗口打死（R46，根因已于 2026-10-23 查清并修复，见 electron/main.js
  //    createWindow 的注释）。悬浮窗自身不调 setOpacity，没有那条冲突；但透明窗口
  //    在 Windows 上仍有边缘情况（老显卡驱动、远程桌面会话）→ 所以它在设置里
  //    仍标着「实验」，出问题的用户关掉此项 + 把 opacity 调回 100 即可回到
  //    不透明深色卡（两条都在同一屏，各一行）。
  // ⚠️ 位置/尺寸**不存这里**：与主窗口一致落在 data/window-state.json 的
  //    widget 字段，避免每次拖动都整份重写配置（配置里可有密钥）。
  widget: {
    enabled: true,            // 总开关（默认开：开箱即见小窗）
    alwaysOnTop: true,        // 总是置顶
    clickThrough: false,      // 鼠标穿透（点了不抢焦点；开启后右键菜单也用不了，
                              //   需要关闭时走托盘菜单或设置页 —— 三条恢复路径）
    transparent: true,        // 真透明（默认开；实验档，见上）
    // 贴边自动收起（QQ 式）：拖到屏幕边缘 6px 内 → 收起只剩一条 6px 细缝，
    // 鼠标移近即展开；直接拖走细缝也会弹回。展开态坐标落 window-state.json，
    // 重启后仍是收起态。默认开（2026-10-24 用户确认：这一项默认是开的）。
    edgeHide: true,
    // 背景不透明度（百分数 30~100，默认 50 = 半透明卡片）。
    // transparent 关掉时 → <100 走 Windows 11 mica 毛玻璃背板（DWM 合成），
    // 而不是拿 transparent:true 去换半透明（R46 那条链路，见 main.js createWindow 注释）。
    // ⚠️ mica 背板建窗时决定：调过 100 这条线会重建小窗（位置保留）；
    //    100 以下来回拖只是改卡片 CSS 透明度，页面轮询 /api/config 即时生效。
    opacity: 50,
    size: 'm',                // 尺寸预设：s | m | l（像素表在 main.js WIDGET_SIZES）
    refreshMs: 2500           // 轮询间隔（主进程夹到 1000~60000）
  },
  ui: {
    // 主题：'dark' | 'light' | 'system'（system = 跟随系统偏好）。
    // 前端以 localStorage 为准做到即时生效，这里只是跨设备/重装后保留用。
    theme: 'dark',
    showVision: true,         // 模型目录显示图片输入能力徽标
    refreshMs: 15000,         // 界面轮询间隔
    // ── 外观个性化（2026-09-21 R40）──
    // 全部"空值 = 跟随主题"：留空时前端不覆盖对应 CSS 变量，
    // 换主题/换设备也不会因为写死颜色而变得不搭。
    accent: '',               // 强调色 hex（如 #5b8cff），空 = 用主题自带的 accent
    bgColor: '',              // 界面底色 hex，空 = 用主题自带的 --layer-0
    frameAlpha: 100,          // 底色不透明度 %（100 = 完全不透明；调低可透出背景图/桌面）
    bgImage: '',              // 背景图文件名（存在 data/ui/ 下），空 = 无背景图
    bgFit: 'cover',           // 背景图填充：cover | contain | repeat
    bgDim: 0,                 // 背景图暗化 %（压暗图片让文字更好读）
    winOpacity: 100           // 整窗不透明度 %（仅 Electron 桌面端，走 setOpacity）
  },
  // ── 启动引导（OOBE，2026-10-18）────────────────────────────────────
  // seen=false（或缺这个字段）= 下次启动自动弹「使用引导」。群友多次反馈
  // 新手不知道从哪下手（"oobe也确实应该有引导"），而 r84 的旧方案是
  // "没配好就强行跳设置页"，被"每次点开都在设置界面"的反馈否决 ——
  // 所以现在是**可随时关掉的全屏引导**，关掉照常进会话页，不拦截、不跳转。
  // version：引导内容大改版时 +1，老用户升级后会重新看到一版（见
  // ui/app/18-onboarding.js 的 ONBOARDING_VERSION）。
  onboarding: {
    seen: false,
    version: 0
  }
};

/** 深合并（含 __replace__ 整体替换约定）。导出供 routes.js 的预览端点做"不落盘的临时合并"。 */
export function deepMerge(base, override) {
  if (override === null || override === undefined) return structuredClone(base);
  if (typeof base !== 'object' || base === null || Array.isArray(base)) return structuredClone(override);
  const out = Array.isArray(base) ? [...base] : { ...base };
  for (const [key, value] of Object.entries(override)) {
    // ⚠️（2026-10-14 修 L3）这三个键必须跳过。override 来自 WebUI 提交的 JSON
    //   （或第三方扩展），JSON.parse 会把 "__proto__" 建成**普通自有属性**并出现在
    //   Object.entries 里；而下面 `out[key] = ...` 在普通对象上走的是原型 setter ——
    //   结果是：数据没写进去、合并结果的原型却被替换（后续 `out.api` 之类的读取
    //   会顺着原型链拿到"看不见"的值，配置看着没变却生效了，最难查的那类）。
    //   constructor / prototype 同理。合并语义上没有一个是合法的配置键名。
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
    // 整体替换约定：{ __replace__: X } → 该键直接用 X，不做递归合并。
    // 用于映射型字段（如 api.modelPrices）需要"删掉旧键"的场景 ——
    // 普通深合并传 {} 是删不掉已有键的。
    // 2026-12-06（P3）：替换值也不能绕过下面的形状保护。默认段是对象就必须
    // 换成对象、是数组就必须换成数组；null / 标量 / 异形数组一律忽略本次替换。
    // 否则 {store:{__replace__:null}} 会让下游 `getConfig().store` 变 null，
    // 每条消息构建提示词时直接 TypeError。
    if (value && typeof value === 'object' && !Array.isArray(value) && '__replace__' in value) {
      const replacement = value.__replace__;
      const baseValue = base[key];
      if (baseValue && typeof baseValue === 'object' && !Array.isArray(baseValue)) {
        if (!replacement || typeof replacement !== 'object' || Array.isArray(replacement)) continue;
      } else if (Array.isArray(baseValue)) {
        if (!Array.isArray(replacement)) continue;
      }
      out[key] = structuredClone(replacement);
      continue;
    }
    // 2026-11-27 BUGHUNT-R2 BUG-1：合法 JSON 里的 null 不应覆盖对象型默认段。
    // {"api":null} / {"persona":null} 会让下游 app.js / prompt.js 启动即崩。
    // 若默认是对象、用户给的是 null 或非对象标量，保留默认结构（忽略这次覆盖）。
    const baseIsObject = base[key] && typeof base[key] === 'object' && !Array.isArray(base[key]);
    const valueIsObject = value && typeof value === 'object' && !Array.isArray(value);
    if (valueIsObject && baseIsObject) {
      out[key] = deepMerge(base[key], value);
    } else if (baseIsObject) {
      // null / 数组 / 标量覆盖对象型段 → 保留默认结构。
      // 2026-11-28 修（P2）：旧实现只挡 null，`{api:[]}` / `{store:0}` 会把整段
      //   （模型、白名单相关默认、保留策略…）替换成数组/数字并落盘，下游读到的
      //   全是 undefined。要整体替换请用 { __replace__: X } 显式表达。
      continue;
    } else if (Array.isArray(base[key])) {
      // 2026-11-28 修（审查 P3）：数组型默认段的对称防御 —— 原来字符串/标量/null
      // 直接穿透（`{allow:{groups:'oops'}}` → allow.groups 变字符串），UI 的
      // `(c.allow?.groups || []).map(...)` 对字符串调 .map 直接 TypeError，
      // 设置页渲染中断。与上方对象段保护同口径：非数组覆盖一律忽略。
      if (!Array.isArray(value)) continue;
      out[key] = structuredClone(value);
    } else if (value !== undefined) {
      out[key] = structuredClone(value);
    }
  }
  return out;
}

/**
 * 对一份人设文本逐条应用内置补丁（纯函数，可单测）。
 *
 * 规则见 personas.js 的 PERSONA_TEXT_PATCHES 注释。这里额外做两件事：
 *   ① 幂等：已含新句的直接跳过（避免 from 恰好是 to 子串时反复替换）；
 *   ② 非字符串原样返回 —— roleText 可能是 undefined/用户删空，不能抛。
 *
 * @param {string} roleText 配置里的人设全文
 * @param {Array<{id:string,from:string,to:string}>} [patches] 测试可注入
 * @returns {string} 打完补丁的文本（无变化时返回原值，调用方可用 !== 判断）
 */
export function applyPersonaTextPatches(roleText, patches = PERSONA_TEXT_PATCHES) {
  if (typeof roleText !== 'string') return roleText;
  let out = roleText;
  for (const patch of patches) {
    if (!patch || typeof patch.from !== 'string' || typeof patch.to !== 'string') continue;
    if (!patch.from) continue;                       // 空 from 会匹配到任意位置，禁止
    if (out.includes(patch.to)) continue;            // 幂等
    if (!out.includes(patch.from)) continue;         // 用户改过这句 → 不动
    out = out.replace(patch.from, patch.to);
  }
  return out;
}

export function loadConfig() {
  configWriteBlock = null;   // 重新读一次就重算一次降级状态（重置流程会再调本函数）
  try {
    let text = fs.readFileSync(CONFIG_FILE, 'utf8');
    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
    const parsed = JSON.parse(text);
    const cfg = deepMerge(DEFAULT_CONFIG, migrateLegacySkills(migrateSnowlumaToProtocol(parsed)));
    // ── 记忆粘性 TTL 迁移（2026-11-28）──────────────────────────────
    // 旧默认 300 秒会被 deepMerge 保留下来，压过新默认 1800；老配置因此仍在
    // 每 5 分钟翻一次记忆段，长记忆群命中率会掉到 70~80%。只迁“仍是旧默认 300”
    // 的配置；用户主动改成 0/600/... 的不动。标记只在内存里，下次保存配置固化。
    try {
      const mem = cfg.memory;
      if (mem && mem.stickyTtlMigrated !== true) {
        if (Number(mem.stickyTtlSec) === 300) mem.stickyTtlSec = 1800;
        mem.stickyTtlMigrated = true;
      }
    } catch { /* 迁移失败不阻塞启动 */ }
    // ── 发送去重窗口默认值迁移（2026-11-29）──────────────────────────
    // 与上面 stickyTtl 同理：老配置里存着旧默认 8000，deepMerge 会压过新默认 30000，
    // 于是"放大窗口"对老用户完全无效。只迁"仍是旧默认 8000"的；用户主动改成
    // 0（关闭）/其他值的原样保留。标记只挂内存，下次保存自然固化。
    try {
      const snd = cfg.send;
      if (snd && snd.dedupeWindowMsMigrated !== true) {
        if (Number(snd.dedupeWindowMs) === 8000) snd.dedupeWindowMs = 30000;
        snd.dedupeWindowMsMigrated = true;
      }
    } catch { /* 迁移失败不阻塞启动 */ }
    // ── 内置人设改版迁移（2026-10-18）────────────────────────────────
    // 群友反馈旧版默认人设"怼人太厉害"，PERSONAS.xiaojingyu 已整体重写
    //（攻击性大降、长度减半）。老配置里存的是旧版全文，这里静默换成新版。
    // ⚠️ **精确匹配旧文本才替换**：用户基于旧卡自己改过/微调过的不动 ——
    //    个性化修改优先于内置改版，不能因为升级就把人设覆盖掉。
    // 不在此处写盘：内存里迁移即可，用户下次保存任何配置时会自然固化；
    // 每次启动重跑是幂等的，没有副作用。
    try {
      if (cfg?.persona && typeof cfg.persona.roleText === 'string'
        && cfg.persona.roleText.trim() === LEGACY_XIAOJINGYU_TEXT.trim()) {
        cfg.persona.roleText = PERSONAS.xiaojingyu.text;
      }
    } catch { /* 迁移失败不阻塞启动 */ }

    // ── 内置人设的句子级补丁（2026-11-04，R168）──────────────────────
    // LEGACY 那条只能救"一个字没改过的旧版全文"（且每版要存 9000 字全文）。
    // 这里按 personas.js 的 PERSONA_TEXT_PATCHES 逐句打补丁，解决"源码改了、
    // 用户人设副本没跟着变"这个反复出现的坑（R167 就踩过）。
    // 仍然只在内存迁移、仍然要求整句精确匹配（用户改过的句子不动）。
    try {
      if (cfg?.persona && typeof cfg.persona.roleText === 'string') {
        const before = cfg.persona.roleText;
        const after = applyPersonaTextPatches(before);
        if (after !== before) {
          cfg.persona.roleText = after;
          const ids = PERSONA_TEXT_PATCHES
            .filter((p) => before.includes(p.from) && !before.includes(p.to))
            .map((p) => p.id).join('、');
          console.log(`[config] 人设已应用内置更新：${ids}`);
        }
      }
    } catch { /* 迁移失败不阻塞启动 */ }

    // ── 默认人设整体瘦身（2026-11-28）────────────────────────────────
    // 用户反馈“人设过于详细，会有很强的扮演感”。上一版默认卡（4151 字）是
    // 一字未改的副本时，直接换成新的短卡；用户自己改过的人设不动（hash 不匹配）。
    // 用 hash 而不是再存一份 4K 原文：和 LEGACY 一样是“逐字匹配才迁移”，只是
    // 比较对象从全文变成了 SHA-256。
    try {
      const cur = cfg?.persona && typeof cfg.persona.roleText === 'string'
        ? cfg.persona.roleText.trim()
        : '';
      if (cur) {
        const hash = createHash('sha256').update(cur).digest('hex');
        if ((hash === PREVIOUS_DEFAULT_PERSONA_SHA256 || hash === PREVIOUS_SHORT_PERSONA_SHA256 || hash === PREVIOUS_SHORT2_PERSONA_SHA256)
          && cfg.persona.roleText !== PERSONAS.xiaojingyu.text) {
          cfg.persona.roleText = PERSONAS.xiaojingyu.text;
          console.log('[config] 默认人设已瘦身（旧版逐字匹配）');
        }
      }
    } catch { /* 迁移失败不阻塞启动 */ }
    return cfg;
  } catch (error) {
    const code = String(error?.code || '');
    const detail = String(error?.message ?? error);
    // ① 文件本来就不存在 —— 首次启动，或刚走过「重置为初始形态」（那条路径会先把
    //    data 下的文件删干净再重新 loadConfig）。这不是故障，允许正常写盘。
    if (code === 'ENOENT') {
      configWriteBlock = null;
      console.warn('[config] 还没有配置文件，本次以默认配置启动（首次启动或数据目录已重置）。');
      return structuredClone(DEFAULT_CONFIG);
    }
    // ② 文件真的坏了（JSON 语法错误）：改名备份后回落默认。
    //    原文件已经落地保存，写回默认不会丢任何东西，所以不禁写。
    if (error instanceof SyntaxError) {
      configWriteBlock = null;
      try {
        if (fs.existsSync(CONFIG_FILE)) {
          const stamp = new Date().toISOString().replace(/[:.]/g, '-');
          fs.renameSync(CONFIG_FILE, `${CONFIG_FILE}.corrupt-${stamp}`);
          console.error(`[config] 配置文件解析失败（${detail}），` +
            `已备份为 config.json.corrupt-${stamp}，本次以默认配置启动。` +
            `请尽快从备份抢救配置，否则下次保存会覆盖全量配置！`);
        }
      } catch (backupError) {
        // 2026-11-28 修（P1）：备份失败还允许写 = 下一次 updateConfig 用默认值
        // 覆盖原始坏文件，用户的 Key/白名单/人设彻底没了。和 case ③ 同口径：
        // 本次会话禁止写配置，磁盘上的坏文件原样保留，重启/手动处理。
        configWriteBlock = { code: 'CORRUPT_BACKUP_FAILED', reason: String(backupError?.message ?? backupError), at: new Date().toISOString() };
        console.error('[config] 配置文件解析失败且备份失败：', backupError,
          '—— 本次会话已暂停写配置，避免默认值覆盖原始文件；请手动备份/修复 config.json 后重启。');
      }
      return structuredClone(DEFAULT_CONFIG);
    }
    // ③ 其它 IO 错误（EACCES / EBUSY / EPERM / EMFILE / EISDIR…）：
    //    **文件多半是好的，只是这一次读不到** —— 这个时候绝不能改名，更不能让
    //    任何后续保存把默认值覆盖上去。用默认值先把应用跑起来（总比起不来强），
    //    但本次会话禁止写配置，磁盘上那份原样留着，重启读到即恢复。
    configWriteBlock = { code: code || 'EUNKNOWN', reason: detail, at: new Date().toISOString() };
    console.error(`[config] 配置文件读取失败（${code || '未知错误'}：${detail}），` +
      '本次以默认配置启动，并已暂停写配置 —— 磁盘上的 config.json 保持原样，' +
      '重启应用即可恢复；期间在界面上的保存不会落盘。');
    return structuredClone(DEFAULT_CONFIG);
  }
}

/**
 * 旧配置迁移：把历史上散落在各处的"能力开关"收拢进 config.skills。
 *
 * 为什么必须做：社区版/旧版把同一件事的开关放在 api.thinking、tools.knowledgeEnabled
 * 之类的字段里，而新架构只认 config.skills[id].enabled。若不迁移，
 * 用户升级后会出现"UI 显示已开启、实际 Skill 判定为关闭"——正是要消灭的冲突。
 *
 * 规则（表驱动，新增迁移只需加一行）：
 *   旧字段路径 → Skill id，可选值映射函数
 * 迁移是幂等的：只有在 skills[id] 尚未存在时才写入，不会覆盖用户新配置。
 */
const LEGACY_SKILL_MIGRATIONS = [
  // ⚠️ skill 名字必须与 skills/ 下的**目录名**完全一致。
  //    这里曾经写成 'thinking' / 'video-understanding' / 'sticker-annotation'，
  //    而真实技能叫 'thinking-adapters' / 'video-frames' / 'sticker-annotate' ——
  //    后果是旧配置被迁进了一个**没有任何技能读取**的命名空间：
  //    用户升级后开关看着"迁过来了"，实际按新架构判定仍是关的，
  //    正是这段注释开头说要消灭的那种不一致。test/skill-test.mjs 现在会校验目标技能存在。
  // 社区版的思考开关：api.thinking: boolean → skills['thinking-adapters'].enabled
  { from: ['api', 'thinking'], skill: 'thinking-adapters', map: (v) => ({ enabled: v !== false, mode: 'auto' }) },
  // 旧知识库开关（知识库技能尚未移植，先留位；目标不存在时迁移会跳过并记日志）
  { from: ['tools', 'knowledgeEnabled'], skill: 'knowledge-base', map: (v) => ({ enabled: v !== false }) },
  // 旧视频理解开关
  { from: ['tools', 'videoEnabled'], skill: 'video-frames', map: (v) => ({ enabled: v !== false }) },
  // 旧表情标注开关
  { from: ['tools', 'stickerAnnotate'], skill: 'sticker-annotate', map: (v) => ({ enabled: v !== false }) }
];

export function migrateLegacySkills(parsed) {
  if (!parsed || typeof parsed !== 'object') return parsed;
  const out = { ...parsed };
  out.skills = (out.skills && typeof out.skills === 'object' && !Array.isArray(out.skills)) ? { ...out.skills } : {};

  // 整块对象型迁移：表情包原先放在顶层 config.sticker，抽出内置插件 plugins/sticker 后
  // 改由 config.skills.sticker 读。已有新配置就不动（用户可能已在新 UI 里改过）。
  if (out.sticker && typeof out.sticker === 'object' && !Array.isArray(out.sticker)) {
    if (!('sticker' in out.skills)) out.skills.sticker = { ...out.sticker };
    delete out.sticker;
  }

  for (const rule of LEGACY_SKILL_MIGRATIONS) {
    const [parent, key] = rule.from;
    const container = out[parent];
    if (!container || typeof container !== 'object') continue;
    if (!(key in container)) continue;
    const legacyValue = container[key];
    // 已有新配置就不动（用户可能已经在新 UI 里改过）
    if (!(rule.skill in out.skills)) {
      out.skills[rule.skill] = { ...rule.map(legacyValue) };
    }
    // 清掉旧字段，避免下次启动重复迁移、也避免模块继续读到旧值
    const nextContainer = { ...container };
    delete nextContainer[key];
    out[parent] = nextContainer;
  }
  return out;
}

/**
 * 旧配置迁移：`config.snowluma` → `config.protocol`（2026-10-23）。
 *
 * 背景：协议端从"随包分发 + 本软件托管"改为"用户自选安装"（SnowLuma EULA 5.4）。
 * 旧配置块里只有四个字段与"连到哪里"有关，其余（dir / autoLaunch / autoInject /
 * botQQ / webuiPassword…）都是进程管理字段，随协议端托管一起废弃。
 *
 * 迁移是幂等的：只在 protocol 对应字段缺失时搬运，不覆盖用户已保存的新值；
 * 搬完即删除 snowluma 块，避免旧字段被继续读取。
 */
export function migrateSnowlumaToProtocol(parsed) {
  if (!parsed || typeof parsed !== 'object') return parsed;
  const sl = parsed.snowluma;
  if (!sl || typeof sl !== 'object') return parsed;
  const out = { ...parsed };
  const proto = (out.protocol && typeof out.protocol === 'object' && !Array.isArray(out.protocol))
    ? { ...out.protocol }
    : {};
  const CONNECTION_FIELDS = ['wsUrl', 'httpUrl', 'accessToken', 'httpAccessToken'];
  for (const key of CONNECTION_FIELDS) {
    if (proto[key] === undefined && sl[key] !== undefined && sl[key] !== '') proto[key] = sl[key];
  }
  out.protocol = proto;
  delete out.snowluma;
  return out;
}

let currentConfig = null;

/**
 * 本次启动的配置文件是否"读不出来但没坏"（2026-10-28 审计修）。
 *
 * 病灶：loadConfig 的 catch 原来是"一把抓" —— 读文件抛的 EACCES/EBUSY/EMFILE
 * 和 JSON.parse 的语法错误走同一条路：把 config.json **改名**成 .corrupt-*，
 * 内存回落出厂默认值。而 src/community.js 每 5 分钟同步一次云端屏蔽名单，
 * 那条链路会无条件 updateConfig 落盘 —— 于是默认配置被写回 config.json，
 * 用户的 API Key、群白名单、人设全部变成出厂值，只在旁边留一个 .corrupt 文件。
 * 触发它甚至不需要用户做错任何事：启动瞬间杀软/网盘/备份软件占着那个文件就够。
 *
 * 现在分三档处理（见 loadConfig）：
 *   · ENOENT（首次启动 / 刚重置过数据目录）→ 正常，用默认值且允许写盘；
 *   · 语法错误（文件真的坏了）→ 改名备份 + 默认值，允许写盘（原文件已保全）；
 *   · 其它 IO 错误（文件多半完好，只是这次读不到）→ 默认值跑起来不挡用户用，
 *     但**禁止本次落盘**，磁盘上那份原样留着，重启读到就恢复。
 *
 * 宁可这次会话的保存白改一次，也不能静默把用户已有配置毁掉。
 */
let configWriteBlock = null;

/** 本次启动是否被禁止写配置（供保存接口回一条准确的话，而不是假装成功）。 */
export function getConfigWriteBlock() {
  return configWriteBlock ? { ...configWriteBlock } : null;
}

/**
 * 最近一次 updateConfig 是否真的落盘成功。
 *
 * ⚠️ 2026-11-22 修（P1）：updateConfig 一直是"尽力而为"——写入失败只打日志、
 * 返回内存配置，调用方无从判断。版本迁移（upgrade.js）因此把"没写进去"
 * 当成成功记入 applied，下次启动直接 skip，迁移永远不再重试
 * （thinkingRoute 被永久写成 true、旧信任项永远清不掉）。
 * 这里额外暴露一个只读结果，迁移层写在 applied 之前先看它。
 */
let lastConfigPersist = { ok: true, reason: '', at: 0 };
export function getLastConfigPersist() {
  return { ...lastConfigPersist };
}

// 配置来源注入（0.4.9.3）：默认 null，走原来的磁盘读取路径。
// 由启动组合（runtime.config）设置；设置后 getConfig() 优先问它，仍是同步调用。
// 之所以做成 provider 而不是异步接口：全项目有 317 处同步调用 getConfig()，
// 改成 async 会让整条调用链传染 await。
let configProvider = null;

/**
 * 替换配置来源。传 null 恢复默认（读 data/config.json）。
 * provider 必须同步返回一个配置对象，形状与 DEFAULT_CONFIG 一致。
 * @param {null | (() => object)} fn
 */
export function setConfigProvider(fn) {
  const next = typeof fn === 'function' ? fn : null;
  // 注入时提醒一次：从此 getConfig() 只认 provider，updateConfig() 的写入
  // 仍会落到 currentConfig 与磁盘，但**读不到**——避免"改了配置没反应"查半天。
  if (next && !configProvider) {
    console.warn('[config] 已接管配置来源（runtime.config）：updateConfig() 的写入不会反映到 getConfig()');
  }
  configProvider = next;
}

/** 当前是否注入了配置来源（诊断用）。 */
export function hasConfigProvider() {
  return configProvider !== null;
}

// 防重入：provider 内部若又调 getConfig()（比如写 () => ({...getConfig(), x:1})），
// 没有这个闸会无限递归爆栈。触发时直接回落到磁盘配置，宁可拿旧值也不崩。
let resolvingConfig = false;

/**
 * 2026-11-29 修（INPUT-1）：blocklist[群号] 按约定是 QQ 号数组，但手工改配置 /
 * 第三方扩展 / 旧版本可能写成字符串或对象。下游 `(x || []).map(...)` 的 `|| []`
 * 只在 falsy 时兜底，truthy 的非数组会穿透并在 .map/.some 处抛 TypeError，
 * 让整条消息链路（提示词构建、消息入口、拍一拍）全线崩溃。
 * 统一在消费侧用这个函数取数组，畸形值一律回落空数组——屏蔽名单宁可漏屏蔽，
 * 不能让机器人对一个群整体失能。
 */
export function asIdArray(value) {
  return Array.isArray(value) ? value : [];
}

/** 取当前生效配置（未初始化时从磁盘读；注入了 provider 时优先问 provider）。 */
export function getConfig() {
  if (configProvider && !resolvingConfig) {
    resolvingConfig = true;
    try {
      const provided = configProvider();
      if (provided && typeof provided === 'object') return provided;
    } finally {
      resolvingConfig = false;
    }
  }
  if (!currentConfig) currentConfig = loadConfig();
  return currentConfig;
}

// ── 控制台令牌（P1，2026-11-16）───────────────────────────────────────
// 旧规则 `if (!token) return true` 意味着安装后默认无 token，本机任意进程
// 伪造一个回环 Origin 就能拿到全部写接口。现在改成：首次取用时自动生成
// 一枚 24 字节随机令牌，立刻写进 data/config.json，之后空 token 不再恒放行。
// 另外落盘一份 <DATA_DIR>/console-token，方便脚本/运维读取（见 app.js）。
// configProvider 注入的测试场景下写入不一定能反映到 getConfig()，所以内存里
// 再留一份 override，保证 rotate 后本进程立刻生效。
let consoleTokenOverride = '';
let lastRotatedFrom = '';        // 最近一次轮换前的旧令牌（识别 provider 未跟上）

function createConsoleToken() {
  return randomBytes(24).toString('base64url');
}

/** 当前生效的控制台令牌：用户配置优先，没有就自动生成并落盘。 */
export function getConsoleToken() {
  const configured = String(getConfig().server?.token ?? '').trim();
  // 2026-11-26 修（P2）：组合层注入 configProvider 时，getConfig() 返回 provider
  // 的对象，rotateConsoleToken 写盘后 provider 里仍是旧 token。旧逻辑发现
  // `configured !== override` 就当作"用户手改"清空 override → 轮换在进程内失效、
  // 旧令牌继续有效。区分方法：只有"override 为空"或"configured 是用户新填的、
  // 与轮换前的值不同"才算用户改动；provider 未跟上轮换时继续用 override。
  if (configured) {
    if (consoleTokenOverride && configured !== consoleTokenOverride) {
      // provider 落后于刚轮换的值：configured 会等于上一次的旧令牌。
      // 用一个专门的记录区分"轮换前旧值"与"用户手改的新值"。
      if (configured !== lastRotatedFrom) {
        // 真正的用户手改：以配置为准，清掉 override
        consoleTokenOverride = '';
        lastRotatedFrom = '';
        return configured;
      }
      // provider 还停在轮换前的旧值 → 用 override（新令牌）
      return consoleTokenOverride;
    }
    return configured;
  }
  if (consoleTokenOverride) return consoleTokenOverride;
  const token = createConsoleToken();
  try {
    updateConfig({ server: { token } });
  } catch (error) {
    // 落盘失败也要让本进程用上强凭据，否则又退回"空 token 全放行"。
    console.error('[config] 控制台令牌生成后落盘失败（本进程仍会强制校验）：', error?.message ?? error);
  }
  consoleTokenOverride = token;
  return token;
}

/** 设置页「重新生成」：轮换令牌并落盘，旧令牌立即失效。 */
export function rotateConsoleToken() {
  const old = String(getConfig().server?.token ?? '').trim();
  const token = createConsoleToken();
  lastRotatedFrom = old;           // 记下旧值，供 getConsoleToken 识别 provider 滞后
  consoleTokenOverride = token;
  updateConfig({ server: { token } });
  return token;
}

/**
 * 剔除**派生标记**：GET /api/config 的脱敏层会生成 hasXxx / dshProviderKeyPresence
 * 这类"只表示存在性"的字段。前端把它们当成配置的一部分回传时，
 * deepMerge 会把它们真的写进 config.json —— 于是配置文件里混进了派生数据，
 * 且会随密钥增删变得与实际不一致（清了 Key 但 hasKey 仍是 true）。
 */
function stripDerivedFlags(node) {
  if (!node || typeof node !== 'object') return node;
  if (Array.isArray(node)) {
    for (const item of node) stripDerivedFlags(item);
    return node;
  }
  for (const key of Object.keys(node)) {
    // hasApiKey / hasKey / hasAccessToken / hasHttpAccessToken …
    // 2026-11-27 BUGHUNT-W2 BUG-1：sanitizeConfig 的标记名是
    // `has${key[0].toUpperCase()}${key.slice(1)}` —— 原 key 含下划线时（如
    // api_key → hasApi_key），旧正则不含 `_` 剥不掉，标记被 deepMerge 真写进
    // config.json 并随 GET 回传（探针实测永久残留）。与生成规则对齐允许 `_`。
    if (/^has[A-Z][A-Za-z0-9_]*$/.test(key)) { delete node[key]; continue; }
    if (key === 'dshProviderKeyPresence') { delete node[key]; continue; }
    stripDerivedFlags(node[key]);
  }
  return node;
}

/**
 * 数组型密钥容器的脱敏回传保留：patch 里按 id 匹配的条目若**缺少**密钥字段，
 * 从现配置同 id 条目回填 —— 前端脱敏视图回传时密钥天然不在场，不回填就会
 * 在"数组整体替换"的合并语义下静默清空。显式传空串（''）= 真清除，不回填。
 * 目前只有 webSearch.providers 一处数组密钥容器；新增容器时往数组里加路径即可。
 */
function preserveSanitizedSecrets(current, patch) {
  try {
    // 2026-11-25 修（P1）：providers 也是"数组整体替换"的密钥容器。GET /api/config
    // 会删掉 providers[].apiKey（只留 hasKey），整份快照回传时旧的内联 Key 会被
    // 静默清空，重启/保存后 401。与 webSearch.providers 同一套按 id 回填规则：
    // 缺字段 = 未编辑 → 回填现值；显式空串 = 真清除。
    const containers = [
      [current?.webSearch?.providers, patch?.webSearch?.providers],
      [current?.providers, patch?.providers]
    ];
    for (const [cur, next] of containers) {
      if (!Array.isArray(cur) || !Array.isArray(next)) continue;
      for (const entry of next) {
        if (!entry || typeof entry !== 'object' || entry.id == null) continue;
        if (entry.apiKey !== undefined) continue;
        // 内部 patch（setProviderProtocol 等）会刻意把 legacy key 迁到
        // dshProviderKeys 并剥掉 apiKey；这时不能从旧 providers 再回填，
        // 否则迁移被抵消、providers 数组里又留下明文。
        const migrated = patch?.dshProviderKeys && patch.dshProviderKeys[String(entry.id)];
        if (String(migrated || '').trim()) continue;
        const stored = cur.find((p) => String(p?.id) === String(entry.id));
        if (!stored) continue;
        const key = stored.apiKey !== undefined ? stored.apiKey : stored.api_key;
        if (String(key || '').trim() && key !== '******') entry.apiKey = key;
      }
    }
  } catch { /* 保留失败不阻塞保存；最坏结果是回到旧行为 */ }
}

// ── trustedPlugins：信任闸不能被 /api/config 一条请求绕过（2026-11-16）──────
//
// POST /api/config 把请求体原样交给 updateConfig，而 trustedPlugins 是**数组整体替换**。
// 不校验的话，带令牌的任意请求写 `{trustedPlugins:["evil"]}` 就绕过了
// /api/skills/trust 的「该模块当前确实因高危能力被拦」前置闸 —— 那才是用户点
// 「信任并重试」时真正发生的事。这里在合并前收回该字段：
//   · 必须是数组；元素须为目录名字符串（也兼容 {id} 对象），形如 [A-Za-z0-9._-]；
//   · 拒绝 '.' / '..' / 含 '..' / 超长 / 其它字符 / 非数组；
//   · **新增**的 id 必须持有 trust 路由签发的一次性授予（进程内、单次调用有效）。
//     删除与保持原样不受影响 —— 普通设置保存 / 升级迁移里那些历史孤儿项不会被打断。
// 真正的 realpath containment 与「已装目录存在性」由 plugin-loader / 升级迁移把关；
// 这里只守"谁能改这份白名单"这条线。
const TRUSTED_ID_RE = /^[A-Za-z0-9._-]+$/;
function normalizeTrustedId(raw) {
  let id = '';
  if (typeof raw === 'string') id = raw;
  else if (raw && typeof raw === 'object' && !Array.isArray(raw)) id = String(raw.id ?? '');
  else return null;
  id = id.trim();
  if (!id || id === '.' || id === '..' || id.includes('..') || id.length > 128 || !TRUSTED_ID_RE.test(id)) return null;
  return id;
}

let pendingTrustGrant = null;

/**
 * trust 路由专用：为一次 updateConfig 调用授予「可新增某个 trustedPlugins id」。
 * 一次性、进程内、不落盘 —— 直接打 /api/config 的调用方拿不到它（P1 已要求所有
 * /api 请求带令牌，但令牌只证明"能连控制台"，不等于"有人在信任页点了确认"）。
 */
export function withTrustedPluginGrant(id, fn) {
  const prev = pendingTrustGrant;
  pendingTrustGrant = { id: String(id || ''), token: randomBytes(16).toString('base64url') };
  try { return fn(); } finally { pendingTrustGrant = prev; }
}

function sanitizeTrustedPluginsPatch(patch, current) {
  if (!Object.prototype.hasOwnProperty.call(patch, 'trustedPlugins')) return;
  const raw = patch.trustedPlugins;
  const cur = Array.isArray(current) ? current.map(String) : [];
  if (!Array.isArray(raw)) { delete patch.trustedPlugins; return; }
  const next = [];
  for (const item of raw) {
    const id = normalizeTrustedId(item);
    if (!id) { delete patch.trustedPlugins; return; }
    if (!next.includes(id)) next.push(id);
  }
  const added = next.filter((id) => !cur.includes(id));
  if (added.length) {
    const grant = pendingTrustGrant;
    pendingTrustGrant = null;
    // 一次授予只对应 trust 路由那一个新 id；多新增 / id 不符一律丢弃该字段。
    if (!grant?.token || added.length !== 1 || added[0] !== grant.id) {
      delete patch.trustedPlugins;
      return;
    }
  }
  patch.trustedPlugins = next;
}

/**
 * 更新并持久化配置（浅合并到当前值；patch 里传对象字段则整体替换该字段）。
 *
 * ⚠️（2026-10-17 修 M4）也接受**函数式入口**：`updateConfig(cfg => patch)`，
 *   回调收到当前配置、返回 patch —— 读-改-写在这一个同步块里完成。
 *
 *   为什么需要它：形如
 *     const active = { ...getConfig().commandMute.active }; active[群号] = until;
 *     updateConfig({ commandMute: { active: { __replace__: active } } });
 *   的写法，"读"与"写"之间只要插进任何一个 await（跨 await 的窗口可达数百毫秒），
 *   两次并发调用就会各自基于**同一份旧快照**构造，后写者覆盖前写者 —— 其中一个
 *   修改静默失效（群 A 的禁言指令看起来发了，其实被群 B 那次覆盖掉了）。
 *
 *   实测结论（2026-10-17 逐点核对 36 个 updateConfig 调用点）：当前所有调用点的
 *   读与写之间**都没有 await**，单线程下天然原子，报告里的那条竞态目前不可达。
 *   但"不可达"依赖的是每个调用点当下的写法，不是接口的约束 —— 加这个入口是把
 *   它变成**接口保证**：拿到 cfg 的那一刻就是原子的读-改-写。
 */

/**
 * 配置世代号（2026-10-19）：每次**可能改变工具可用性**的配置写入 +1。
 *
 * 消费方是工具集粘滞窗（tool-registry.js 的 stabilizeToolset）：它按会话桶
 * 缓冲"工具集合变化"90 秒，把插件热装卸的前缀缓存击穿折叠成一次。但用户
 * 在 UI 里主动开/关插件是**意图明确的操作**，不该被缓冲 —— 否则"刚启用的
 * 插件 90 秒内调不到"就是新的"插件无法调用"故障。
 *
 * 于是分流：配置世代变化（用户操作/安装/信任/任何 updateConfig）→ 粘滞窗
 * 立即重置按新集合走；没有配置写入的可用性漂移（fs.watch 重扫余波、探测
 * 结果翻转）→ 仍然粘滞吸收。世代号只单调递增、不落盘（重启后从 0 开始，
 * 而粘滞窗状态本身也在内存里，两者生命周期一致）。
 */
let configVersion = 0;

/** 当前配置世代号（每次 updateConfig / setRuntimeConfig +1）。 */
export function getConfigVersion() {
  return configVersion;
}

export function updateConfig(patchOrFn) {
  // 函数式入口：先取当前配置喂给回调，再走下面同一条合并路径
  const rawPatch = typeof patchOrFn === 'function' ? patchOrFn(getConfig()) : patchOrFn;
  const cleanPatch = stripDerivedFlags(structuredClone(rawPatch ?? {}));
  // 信任闸不可用 /api/config 绕过：非法或无一次性授予的 trustedPlugins 变更直接吞掉
  sanitizeTrustedPluginsPatch(cleanPatch, getConfig().trustedPlugins);
  // ── 脱敏回传的密钥保留（2026-09-19 修"搜索 Key 离开页签就消失"）──
  // 前端拿到的配置是脱敏的（apiKey 被删、hasApiKey 被加）；它把整个配置/区块
  // 回传保存时，密钥字段天然缺失。对**对象型**密钥容器 deepMerge 会保留基底值
  // （webSearch.deepseek.apiKey 没出现在 patch → 沿用现值），但**数组型**容器
  // （webSearch.providers[].apiKey）整体替换 —— 前端回传的数组里没有 apiKey，
  // 一次普通的设置保存就把所有自定义搜索服务的 Key 静默清空（表现为掩码消失、
  // 测试报 invalid API key）。这里在合并前把"patch 条目缺密钥字段"的数组按 id
  // 回填现值；想真清除必须显式传 apiKey: ''（专用清除按钮就是显式空串路径）。
  preserveSanitizedSecrets(getConfig(), cleanPatch);
  currentConfig = deepMerge(getConfig(), cleanPatch);
  // 2026-11-28 修（P2）：备注改名会影响【记忆】里的显示名，但记忆页/设置页是直接
  //   POST /api/config 写 memberNotes，不经过 MemoryStore 的写路径。不在这里清
  //   sticky 快照的话，提示词里同一个人会出现“新名字 + 旧名字”两套，最长 30 分钟。
  if (Object.prototype.hasOwnProperty.call(cleanPatch || {}, 'memberNotes')
      || Object.prototype.hasOwnProperty.call(cleanPatch || {}, 'blocklist')) {
    // 2026-11-29（E2E 断点2）：屏蔽名单变化同样要失效 —— 否则 TTL 内
    //   已拉黑群友的印象仍会粘在提示词快照里。
    try { invalidateAllStickyMemory(); } catch { /* 缓存失效失败不影响保存 */ }
  }
  // 磁盘上可能已经存过历史遗留的派生标记，一并清掉
  stripDerivedFlags(currentConfig);

  // ── 响应档位：以滑条位置为唯一真相，派生 tier 与随机概率 ──
  // 前端只负责上报滑条位置（contextSliderPos），档位和概率一律由这里换算。
  // 这样即使前端算错、或者有人直接调接口只传位置，配置也不会自相矛盾。
  const posRaw = currentConfig?.store?.contextSliderPos;
  if (posRaw !== undefined && posRaw !== null) {
    const { tier, randomPercent } = sliderToTier(posRaw);
    currentConfig.store.contextTier = tier;
    currentConfig.store.randomPercent = randomPercent;
  }

  // ── 降级保护（2026-10-28 审计修）──
  // 本次启动没能读出原来的配置（文件被占用/权限问题），内存里是从出厂默认值起步的。
  // 这时候落盘 = 用默认值覆盖用户磁盘上那份完好的配置（Key / 白名单 / 人设全没）。
  // 内存改动照常生效（用户当前这轮能正常用），只是不写盘；重启读到原文件即恢复。
  if (configWriteBlock) {
    lastConfigPersist = { ok: false, reason: `启动时配置读取失败（${configWriteBlock.code}）`, at: Date.now() };
    configVersion += 1;    // 内存配置确实变了，工具可用性缓存要跟着失效
    console.error(`[config] 已跳过落盘：本次启动配置读取失败（${configWriteBlock.code}），` +
      '为免覆盖磁盘上的原有配置，这次保存只改内存。重启应用后恢复正常。');
    return currentConfig;
  }

  fs.mkdirSync(DATA_DIR, { recursive: true });
  // r92（R78-6）：临时名带 pid —— 固定名 .tmp 在双开/两核心同数据目录时，
  // A 写一半被 B rename 走，落一个半新半旧的 config。
  // ⚠️ 2026-11-18 修：改用统一的 atomic-write。原实现是自己写的一份 tmp+rename，
  //   没有 EPERM/EBUSY 短退避（Windows 上杀软/索引器独占 config.json 时很常见），
  //   也没有失败时的临时文件清理，而且异常会直接抛给调用方 —— 表现为"保存失败但
  //   内存已改"，重启后设置全部丢失。
  //   2026-11-25 审修：落盘失败分支原先 return，漏掉 configVersion += 1，
  //   致开关工具后粘滞窗 epoch（stabilizeToolset）最长 90s 不生效。世代号按
  //   "本次内存配置是否改变"推进、与落盘成败无关，故两条分支都必须 +1。
  if (!atomicWriteText(CONFIG_FILE, JSON.stringify(currentConfig, null, 2))) {
    lastConfigPersist = { ok: false, reason: '磁盘写入被拒绝或文件被占用', at: Date.now() };
    console.error('[config] 配置落盘失败（磁盘写入被拒绝或文件被占用），本次只改内存；请检查磁盘权限/空间');
    configVersion += 1;   // 2026-11-25：内存配置已改，失败也要推进世代以失效粘滞窗
    return currentConfig;
  }
  lastConfigPersist = { ok: true, reason: '', at: Date.now() };
  configVersion += 1;   // 写盘成功同样是一次世代更替（见 getConfigVersion 注释）
  return currentConfig;
}

/** 内存态改动（不落盘）——用于运行期覆盖（如自测注入 mock）。 */
export function setRuntimeConfig(cfg) {
  currentConfig = cfg;
  configVersion += 1;   // 整份配置被替换，同样可能改变工具可用性
}

/**
 * 取某个会话实际生效的人设：全局 persona 被 personaByChat[id] 的同名字段覆盖。
 *
 * 只允许覆盖 roleText / participation / customRules / systemPromptOverride 四个
 * "说话风格"字段；botName / selfNickname 是账号身份，任何会话都不得单独改 ——
 * 换了会与 @ 判定（isAtMe 用昵称/名字匹配）、存档里"我"的称呼全部对不上。
 * 覆盖值一律做字符串 trim（空串视为"未设置"，回落全局值）。
 */
export function personaForChat(chatKey) {
  const base = getConfig().persona || {};
  const [kind, id] = String(chatKey || '').split(':');
  if (!id) return base;
  const perChat = getConfig().personaByChat || {};
  // 兼容两种键格式：UI 的隐藏 JSON 以 chatKey（group:123）为键保存，
  // 而这里按 id 段（123）查 —— 只认一种格式时保存成功但永不生效
  // （2026-09-17 用户实测踩中：独立人设存了却一直跟随全局）。
  const raw = perChat[String(id)] ?? perChat[String(chatKey)];
  if (!raw || typeof raw !== 'object') return base;
  const pick = (v) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
  const out = { ...base };
  if (kind === 'group' || kind === 'private') {
    const roleText = pick(raw.roleText);
    const customRules = pick(raw.customRules);
    const systemPromptOverride = pick(raw.systemPromptOverride);
    if (roleText !== undefined) out.roleText = roleText;
    if (customRules !== undefined) out.customRules = customRules;
    if (systemPromptOverride !== undefined) out.systemPromptOverride = systemPromptOverride;
    if (['low', 'medium', 'high'].includes(raw.participation)) out.participation = raw.participation;
  }
  return out;
}

/**
 * 取某个会话实际生效的 store 档位配置。
 * unifiedTier 开启 → 全局 store 原样返回；
 * 关闭 → 群聊查 groupSliderPos，有单独设置就换算出该群的 tier/randomPercent，
 * 其余字段（各档读取条数、关键词表）沿用全局值。私聊永远跟随全局档位。
 *
 * 峰谷切换：peakSchedule.enabled 时，先按当前时间判定落在高峰/低谷时段，
 * 用该时段的 sliderPos 换算出档位**覆盖**全局滑条（在 unifiedTier / 分群设置之前生效）。
 */
export function storeConfigForChat(chatKey) {
  const store = getConfig().store || {};
  // ── 指令禁言：该群被禁言且未到期 → 强制 1 档（仅艾特）──
  const mutedTier = commandMuteTier(chatKey);
  if (mutedTier !== null) {
    return { ...store, contextTier: 1, randomPercent: 0 };
  }
  const [kind, id] = String(chatKey || '').split(':');
  const isGroup = kind === 'group' && !!id;
  const peakOn = store.peakSchedule?.enabled === true;
  const inPeakNow = peakOn && peakWindowActive(store.peakSchedule);

  // ── 四象限（2026-09-18 改版）──
  //   统一 + 峰谷关：全局滑条（contextSliderPos）
  //   统一 + 峰谷开：全局峰谷双点按时段取高峰/低谷
  //   分群 + 峰谷关：群无单独设置 → 全局滑条；有 → groupSliderPos[群]
  //   分群 + 峰谷开：群无单独峰谷 → 全局双点按时段取；有 → groupPeakPos[群] 按时段取
  // 私聊永远跟随"全局"口径（峰谷开时同样受时段影响）。
  // 峰谷兜底（2026-10-16 修）：peak/valley 任一点缺失时，clampSliderPos 会对
  // undefined 返回 100（最贵的 4 档），配置残缺反而触发最高成本 —— 这是反直觉的
  // 失败模式。改为：缺失点先回退到全局滑条（用户明确设过的取值），全局滑条也缺失
  // 时再回退到 0（最保守的 1 档）。原则："配置残缺宁可少回，不可爆成本"。
  // 老配置没有 contextSliderPos（只有 contextTier/randomPercent）时，必须从
  // 旧档位反推。clampSliderPos(undefined) 会返回 100（4 档/每条都回）——
  // 那等于"配置残缺反而触发最高成本"，实测老配置 1 档升级后会变成 4 档。
  const fallbackPos = Number.isFinite(Number(store.contextSliderPos))
    ? clampSliderPos(store.contextSliderPos)
    : (Number.isFinite(Number(store.contextTier)) ? tierToSlider(store.contextTier, store.randomPercent) : 0);
  const safePeak = (v) => (v !== undefined && v !== null) ? clampSliderPos(v) : fallbackPos;
  const safeValley = (v) => (v !== undefined && v !== null) ? clampSliderPos(v) : fallbackPos;

  let pos = fallbackPos;
  if (peakOn) {
    if (isGroup && store.unifiedTier === false) {
      const gp = store.groupPeakPos?.[id];
      pos = gp
        ? (inPeakNow ? safePeak(gp.peak) : safeValley(gp.valley))
        : (inPeakNow ? safePeak(store.peakSchedule.peak?.sliderPos) : safeValley(store.peakSchedule.valley?.sliderPos));
    } else {
      pos = inPeakNow
        ? safePeak(store.peakSchedule.peak?.sliderPos)
        : safeValley(store.peakSchedule.valley?.sliderPos);
    }
  } else if (isGroup && store.unifiedTier === false) {
    const gp = store.groupSliderPos?.[id];
    if (gp !== undefined && gp !== null) pos = clampSliderPos(gp);
  }
  const { tier, randomPercent } = sliderToTier(pos);
  return { ...store, contextSliderPos: pos, contextTier: tier, randomPercent };
}

/**
 * 当前时间是否落在高峰时段内（峰谷判定的第一步，供 storeConfigForChat 复用）。
 */
function peakWindowActive(ps, at = new Date()) {
  const minutes = at.getHours() * 60 + at.getMinutes();
  const s = parseHHMM(ps?.peak?.start);
  const e = parseHHMM(ps?.peak?.end);
  if (s === null || e === null || s === e) return false;
  if (s < e) return minutes >= s && minutes < e;
  return minutes >= s || minutes < e;
}

/**
 * 指令禁言：该群是否处于禁言期（响应档位被强制为 1 档）。
 * @returns {number|null} 强制档位（1）；未禁言/已到期返回 null
 */
export function commandMuteTier(chatKey, at = Date.now()) {
  const cm = getConfig().commandMute;
  if (!cm || cm.enabled !== true) return null;
  const [kind, id] = String(chatKey || '').split(':');
  if (kind !== 'group' || !id) return null;
  const until = Number(cm.active?.[id]);
  if (!Number.isFinite(until)) return null;
  if (until === 0) return 1;              // 0 = 直到手动解除
  if (at < until) return 1;               // 未到解除时间
  return null;                            // 已到期
}

/**
 * 会话准入（白名单/黑名单）—— 全库唯一的判定实现。
 *
 * ⚠️ 2026-10-16 修「群聊移除白名单后机器人仍在该群发言」：判定此前只存在于
 * app.js 的 allowed()（消息**入口**用），**发送侧没有任何闸** —— 群被移出白名单前
 * 设下的提醒/闹钟，到点照样往那个群发消息；会话运行中途被移出时回复也照发。
 * 现在入口（app.js）与发送咽喉（sender.js 五个发送方法）统一走本函数，
 * 语义只维护这一份，杜绝两处各写一套日后漂移。
 *
 * 语义（与原 app.js allowed() 完全一致）：
 *   1. deny 命中 → 一票否决
 *   2. allow 名单非空 → 必须在名单内
 *   3. allow 名单为空 → 仅当 allowAllWhenEmpty=true 才放行
 * 键名兼容单复数：allow.group / allow.groups、deny.private / deny.privates。
 */
export function isChatAllowed(kind, id, cfg = getConfig()) {
  const s = String(id);
  const k = String(kind);
  // 2026-11-27 BUGHUNT-R2 BUG-2：配置被手工编辑成非数组（如 allow.group="oops"）
  // 时，原来的 .map() 直接抛 TypeError —— 而这是白名单唯一判定点，一抛所有
  // 群/私聊消息处理全崩。统一规范化为数组；非数组值视为空名单（保守）。
  const asList = (v) => (Array.isArray(v) ? v : []).map(String);
  const denyList = asList(cfg.deny?.[k] ?? cfg.deny?.[`${k}s`]);
  if (denyList.includes(s)) return false;
  const allowList = asList(cfg.allow?.[k] ?? cfg.allow?.[`${k}s`]);
  if (allowList.length > 0) return allowList.includes(s);
  return cfg.allowAllWhenEmpty === true;
}

/**
 * 峰谷切换：判定当前时间落在哪个时段，返回该时段的滑条位置（0~100）。
 * 未启用 / 时段未设定 → 返回 null（用全局滑条）。
 * 2026-09-18 四象限改版后的语义：高峰窗口内 = peak.sliderPos，
 * 窗口外一律 = valley.sliderPos（低谷时段不再单独编辑）。
 * 注意：这里只算**全局**双点；分群峰谷（groupPeakPos）由 storeConfigForChat 处理。
 */
export function resolvePeakSliderPos(store, at = new Date()) {
  const ps = store?.peakSchedule;
  if (!ps || ps.enabled !== true) return null;
  if (peakWindowActive(ps, at)) return clampSliderPos(ps.peak?.sliderPos);
  return clampSliderPos(ps.valley?.sliderPos);
}

function parseHHMM(raw) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(raw || '').trim());
  if (!m) return null;
  const h = Number(m[1]), min = Number(m[2]);
  if (h < 0 || h > 23 || min < 0 || min > 59) return null;
  return h * 60 + min;
}

function clampSliderPos(pos) {
  const n = Number(pos);
  if (!Number.isFinite(n)) return 100;
  return Math.min(100, Math.max(0, n));
}
