# QQ Agent（洛版 v0.4.9.7 · 桌面端）
![平台](https://img.shields.io/badge/platform-Windows%20%7C%20Electron-lightgrey)
![技术栈](https://img.shields.io/badge/stack-Node.js%20%7C%20原生前端-orange)
![测试](https://img.shields.io/badge/tests-2112%20cases-brightgreen)
一个跑在你自己电脑上的 QQ 群聊机器人：装完双击启动，扫码登录，填个模型 Key 就能用。
事件驱动 + 无状态会话架构，每次处理的 token 成本恒定可控；所有操作都在图形控制台里完成，不用碰命令行。
从 [Derpyu520/qq-bridge](https://github.com/Derpyu520/qq-bridge) 彻底改造而来的独立 QQ agent 应用。
## 能实现什么
- **像真人一样混群**：被 @ 或被叫到时回话，平时看心情插嘴；会发文字、表情包、戳一戳，会引用、会 @ 人，知道什么时候该闭嘴
- **记住每个群友**：双向长期记忆——它记得谁是什么风格、爱什么梗、雷点是什么，下次聊天自然带上；记忆页随时可查看、手动编辑
- **看得懂图、上得了网**：视觉模型直接看消息里的图片；内置 6 家搜索服务（含免 Key 的 Bing 网页解析），还能自己加任意兼容搜索服务
- **花多少看多少**：每次调用的 token 和成本精确记录，按天 / 按会话 / 按模型 / 按插件四个维度统计，缓存命中率、峰谷分时计价、图片计费口径全标清楚
- **思考量按需分配**：拍一拍、接短话这类轻互动只给最低强度思考，@ 提问、复杂任务才放开全力；DeepSeek / 通义 / GLM / Kimi 等各家思考参数自动适配（方言层），档位切换不破坏提示词缓存
- **零编程门槛**：所有配置都在控制台点选——白名单从 QQ 里直接勾选群，模型从模型目录里点选切换，不用查群号、不用写配置
## 技术架构
**事件驱动 + 无状态会话（成本控制的核心）**
1. 群聊消息持续写入本地 JSON 存档（每条带时间与已读状态）
2. 每次有新消息（或主动机会），**新开一个独立会话**：提示词 = 静态系统提示（人设/规则/策略）+ 存档摘要 + 本次新消息
3. 会话结束即弃置，LLM 层面零历史——一次处理的成本是恒定小份，不随聊天量膨胀
4. 处理期间新来的消息只写存档；本次结束后发现未读 → 自动再开新会话，直到清空
5. 长期信息走记忆工具持久化，跨运行生效
**整体组成**
- **协议端**：通过 OneBot v11（正向 WebSocket 收事件 + HTTP 发动作）接 QQ。协议端由用户自行安装运行 —— **SnowLuma 或 NapCat 任选其一**，两者默认端口一致（WS 3001 / HTTP 3000）；本项目只做客户端，**不分发、不打包**协议端。SnowLuma 装好后可以选择让本程序代为无窗口启动（「连接 → 协议端进程」，需用户点一下，默认不自动启动），也可以继续用它自己的 `launcher.bat`
- **大脑**：任意 OpenAI 兼容 API——官方 / 中转站 / 本地网关均可，模型在设置里自选
- **桌面壳**：Electron，托盘常驻、开机自启、关窗不退出、端口被占自动让位
- **控制台**：零框架原生 HTML/CSS/JS，明暗双主题 + 跟随系统，带完整设计 token 体系
- **安全边界**：工具天然绑定会话（模型无法把消息发到别的群）、发送白名单 + 限频、联网抓取带完整 SSRF 防护（DNS 校验 / IP 固定 / 手动跟重定向）、图片地址禁内网
- **启动组合**：消息仓、记忆仓、会话仓、发送队列、编排器、媒体读取、系统/用户提示词、模型目标等可替换 —— 放一个 `overrides/` 目录 + `composition.json` 即可，删掉重启恢复原样；不装任何覆盖层时行为与 0.4.9.1 一致。层能力有静态审计，未声明的敏感模块拒绝加载
## 设置项都能做什么
**模型 API**
- 多提供商模型目录：填 Base URL + Key，点「获取列表」自动拉模型，选中即切换；中转站返回几百个模型时内置搜索 + 厂商/模型双栏
- 一键测试：发个 ping 立刻验证地址/Key/模型通不通，显示延迟
- 成本核算：内置 140 个模型的官方价格表自动匹配；走中转站可关掉官方价自填单价，支持「渠道：模型」两级定价、峰谷分时、图片计费规则提示
- 视觉开关：模型不支持图片时关掉，看图工具自动从提示词移除
**聊天设置**
- **响应档位滑条**（省 token 核心）：0~100 无级调节——1 档仅 @ 响应、2 档 +关键词、3 档按概率随机响应（滑条位置线性决定概率）、4 档全响应；没命中的消息直接标已读，零 token 消耗。触发原因决定上下文条数：被 @ 时永远带最多上下文
- **思考档分流（默认关闭）**：需要时在「聊天设置」里手动开启，按触发内容判"这轮要多重"，轻互动不空烧 reasoning token；关闭时所有请求都按模型 / 网关的默认思考强度走。档位切换对前缀缓存零冲击（DeepSeek 实测定标）
- **表情包积极程度** 0~3 档：不鼓励 / 偶尔 / 较积极 / 表情包爱好者（提示词层面引导，不强制）
- 人设系统：内置「小鲸鱼」角色卡开箱即用，多套模板一键填充可改；参与度风格（安静/普通/活跃）可调
- 关键词、每群独立开关、私聊开关、屏蔽名单（被屏蔽者不存档、不触发、不进提示词）
**记忆**
- 自动记录对群友的长期印象；可手动触发整理（合并重复、删过时），或对单个群友「更新记忆」
**搜索服务**
- 6 家内置（Bing 免 Key / DeepSeek / 智谱 / 博查 / 百度千帆 / 秘塔）+ 自定义添加任意兼容服务，可加多个
**白名单**
- 从 QQ 账号拉群列表/好友列表直接勾选；机器人只对名单内的会话工作
**桌面端**
- 托盘常驻 / 开机自启 / 关窗不退出；明暗主题；版本更新检查（发现新版本时直接提示）
**桌宠（洛版内置）**
- Live2D 桌面伙伴（插件 `desktop-pet`，PixiJS + Cubism Core）：随包带 DS鼠控版 默认模型（8 个动作组 / 44 个表情），
  控制台「桌宠」页可导入 Cubism 4 模型（自动读动作组与表情），支持置顶/穿透/缩放/透明度、待机动作与表情
- 交互：**单击**弹「今日用量」卡片（一行式用量串：今日 N 次运行 · X tok · 缓存 Y% · ¥Z，
  下面一行「搜索：N 次」，16 秒自动收起，期间每 5 秒刷新）；
  **双击**按设置打开「**直接对话**」（默认）或「开发工单」（需启用 `dev-orders`）——
  默认对话，可在桌宠右键菜单或「桌宠」页切换
- 「直接对话」是**一条只属于主人的会话**（`private:<机器人自己的 QQ 号>`，控制台会话页里
  显示为「私聊 号码」）：你在窗口里打的这句以「主人」身份进这条会话的存档，跑一次完整唤醒
  （同一份人设、这段对话自己的历史、同一套记忆与工具、同一份表情包策略），回复被接在窗口里、
  **不会**发到任何群。窗口不提供选群能力 —— 从根上排除"把话塞进别的群"
- 协议端没连上时拿不到机器人 QQ 号，窗口会明说，而不是悄悄换个会话
- **能发文件**：输入框旁的 **＋** 选文件（可多选），或把文件**拖进窗口**。图片走
  `image-cache` 受控目录（模型用看图工具看，要求看图能力开着）；文本（.txt/.md/.json/
  .log/代码等）直接读进正文，单文件 64KB、一条消息总预算 128KB；其它类型明确拒发。
  渲染进程只过路径与文件名，不碰文件字节
- 表情包从表情插件本地库里取（`sticker.catalog` / `sticker.image` 两条只读能力），不经过 OneBot
- 模型放在 `data/desktop-pet/models/<模型 id>/`，导入走插件真实链路 `service.importModel`；
  运行时导入会被 5 秒一次的状态落盘覆盖，**导入前先完整退出应用**
- 依赖 GPU 渲染：显卡驱动异常导致画面白屏/崩溃时，先用根目录 `wallpaper-gpu-off.bat` 关掉 GPU 再试
**OneBot**
- 协议端地址可改，适配任何 OneBot v11 实现
**外链**
- 页面里的链接（金句墙 / 意见墙 / 更新提示 / 模型输出里的网址）交给系统浏览器前要过四道判据：
  协议只放 http(s)、拒绝带 userinfo 的 URL（`https://trusted@evil.com` 这类钓鱼形态）、
  本机地址不外开、主机需在白名单内（官网 / GitHub / 各供应商后台）。
- ⚠️ 被拦时只写进 `data/logs`，界面上就是"点了没反应" —— 这是刻意的默认拒绝。
  自建文档站之类的额外域名加 `config.security.externalHosts`（写裸域名，子域自动放行）。
## 界面一览
- **会话**：每次处理一个会话卡片，完整留档——提示词、思考、工具调用与结果、实际发出的每条消息、用量；运行中实时刷新
- **存档**：每个群/好友的消息库，未读标记一目了然；可手动唤醒一次处理或全部标已读
- **记忆**：每个群友一份档案，可编辑、删除、单独更新
- **用量**：三维度统计 + 下钻明细 + 调用次数明细（17 种工具按类别分组的趣味统计）
- **设置**：以上所有
## 扩展（两型：插件 / Skill）

扩展分**两型**，按"什么时候该运行"来选，放进对应目录即生效：

| 类型 | 放哪 | 靠什么生效 | 谁决定何时执行 |
|---|---|---|---|
| **确定性型（插件）** | `plugins/<id>/` | 能力 `providers` / 钩子 `hooks` | **核心代码**：满足条件必然执行，不经过 LLM |
| **LLM 型（Skill）** | `skills/<id>/` | 工具 `registerTool` + 提示词片段 | **模型**：看工具说明自己判断 |

```
plugins/my-plugin/            skills/my-skill/
  plugin.json  清单              skill.json   清单
  index.js     providers/hooks   index.js     registerTool
```

判据一句话：**规则能写死 → 插件（`plugins/`）；要理解人话 → 技能（`skills/`）**。
（完整的定义与三问判断法见两份开发文档的 §0。）
选错类型的后果是**功能静默失效**（不报错、不崩、就是没反应），所以两份开发文档请先读：

- **确定性型** → [doc/extend_development/plugin-development.md](doc/extend_development/plugin-development.md)
- **LLM 型** → [doc/extend_development/skill-development.md](doc/extend_development/skill-development.md)
- 共同机制完整参考 → [doc/extend_development/skill-reference.md](doc/extend_development/skill-reference.md)
- 插件往控制台放自己的界面 → [doc/extend_development/panel-ui-contract.md](doc/extend_development/panel-ui-contract.md)

其它约定：

- **开关只有一处**：`config.skills[id].enabled`。关掉一个扩展，它注册的工具、
  提供的能力、提示词片段、请求改写会**同时**失效 —— 不会出现"界面关了但还在偷偷工作"。
- **按能力依赖，不按名字**：核心模块问"谁提供 `llm.request-params`"，
  不 import 具体扩展，所以换实现不用改核心代码。
- **不可能覆盖安全规则**：扩展的提示词片段优先级被强制压在核心规则之下。
- **状态可解释**：控制台的「技能」与「插件」两个页签各自直接告诉你为什么某项没生效
  （未启用 / 依赖缺失 / 加载失败 / 模型不支持），不是笼统的"工具关闭"。
- **两种清单文件功能等价**：`plugin.json` 与 `skill.json` 走同一条规范化流程，
  目录只决定语义分类，不限制能用哪些特性。
- **插件可以自带界面**：在 `configSchema` 里写一条 `type: "action"`（`panel` 指向插件目录里的
  `.html`），设置弹窗就多出一颗按钮，点开是只读 iframe —— **不用改宿主 UI 代码**。
  路径规则、CSP、数据通道（`api.storage` ↔ `@data/storage.json`）见上面的契约文档。
- 内置示例：`speaker-identity`（身份标注）、`thinking-adapters`（思考参数方言适配）为确定性型；
  `calculator`、`weather-query` 为 LLM 型。
- **热重载默认开启**：目录放进去就生效，无需重启（`config.extensions.hotReload` 可关；
  等价于"任意落地的 JS 会被执行"，共享机器建议关掉）。
- 架构总览见 [doc/extend_development/skill-system.md](doc/extend_development/skill-system.md)。
## 安装与使用

**用发布包（推荐，Windows 免安装）**
1. 解压发布包，双击 `QQ Agent.exe`（系统要求：Windows 10 1809+ / Windows 11；Electron 33 已不支持 Win7/8）。
   **覆盖安装**：先托盘退出（任务管理器确认没有 `QQ Agent.exe`），再把新包解压到干净目录、
   只把旧的 `data/` 拷过去；不要在程序运行时直接覆盖，也不要双击旧目录里的 `.lnk`（它指向旧路径）。
   旧目录里若有 `resources/app.asar` 要先删掉 —— Electron 会优先加载它，新代码会被忽略。
2. **装协议端**（必做，二选一）：
   - **SnowLuma**：独立第三方项目，自带 EULA —— 其许可**禁止**把它的原生组件并入第三方
     安装包、也禁止用脚本自动部署。所以本项目**不附带、不下载**它，
     请从官方仓库获取并安装：<https://github.com/SnowLuma/SnowLuma>，然后启动它。
     启动方式二选一：双击它自带的 `launcher.bat`（会有一个控制台窗口），
     或在「工具 → 连接 → 协议端进程」里填它的目录，由本程序**无窗口启动**并把日志接进页面
     —— 这只是替你按下"启动"，不改它的任何文件、不代你同意协议，且必须你点了才发生。
     启动后打开控制台 <http://localhost:5099>（初始账号 `admin`，密码见启动日志），
     在控制台里按引导把 QQ 接进来，再登录机器人号。
   - **NapCat**：开源协议端，从 <https://github.com/NapNeko/NapCatQQ> 获取。
     启动后打开控制台 <http://127.0.0.1:6099/webui>（首次启动的日志里会打印带 token 的完整地址），
     登录机器人号后进「网络配置」建服务。
   两者默认都会开 OneBot v11：**WS 3001 / HTTP 3000**，与程序默认值一致，装好即连。
   在协议端里登录**机器人专用小号**（别用日常号）。
3. **配置**：设置页顶部体检卡会告诉你缺什么 —— 填接口地址和 Key → 选模型 → 勾白名单。
4. **便携 QQ**（可选，仅 Windows）：在「设置 → 连接 QQ」里点「一键启动」准备一份与日常 QQ
   完全隔离的客户端（首次会从已装 QQ 复制到 `runtime/qq-portable/`，约 1.6 GB），
   之后可让程序代为启动；也可以继续用它自己的启动器。

> **双击 `QQ Agent.exe` 没反应？** 先按顺序排这四件：
> 1. **必须先解压再运行**——直接在压缩包预览里双击 exe，`resources/` 不会被解出来，等于裸跑一个 Electron 壳。
> 2. 确认是 **64 位 Windows 10 1809+ / Windows 11**（Win7/8、32 位系统不支持）。
> 3. 看杀毒软件隔离区和 SmartScreen：安装包**未做代码签名**，可能被拦。首次运行点「更多信息 → 仍要运行」，或把安装目录加白。
> 4. 旧版本还在托盘里：先右键退出旧版本，再启动新版本（新 exe 会被单实例拦下，不会另开窗口）。
>
> 还不行：先看 `data/boot.log` 有没有这次的启动记录。**没有**说明 exe 根本没被系统放起来（杀软/SmartScreen/32 位/Win7）；**有**就看同一目录 `data/logs/` 当日日志里的 `[启动链未捕获异常]`，把这两个文件发回来。

> 换了协议端端口 / 加了令牌？在「工具 → 连接」页的「端点设置」里改，点「保存并重连」
> 立刻生效，不用重启；设置页「连接 QQ」里也有同样的四个字段。

**从源码运行（开发）**
```bash
git clone https://github.com/Mashiroxun/Chat-Agent.git
cd Chat-Agent
npm install
npx electron .      # 需要自备 Electron 运行时；日常使用请用发布包
npm test            # 全量测试：2112 个用例（node --test tests/*.test.mjs）
npm run clean:temp  # 统计/清理测试留下的系统临时目录（默认 dry-run，加 -- --apply 才删）
npm run baseline    # 改了 plugins/ 或 skills/ 后重算内置指纹基线
```
源码只声明了 `js-yaml` / `undici` / `ws` 三个运行时依赖，桌面壳（Electron）由发布包提供。

### 测试
`npm test`（等价 `npm run check`）跑 `tests/*.test.mjs`，当前 **2112 个用例**，覆盖启动组合装配与生命周期、
能力审计、协议与消息规范化、发送闸与白名单、记忆与提示词注入、用量统计、头像缓存、便携 QQ 进程管理等。

### QQ 怎么来的？（免安装包，推荐）
QQ 9.9.x 用的是腾讯自研的 **HummerSetup** 安装器，**不支持静默安装**（会弹 GUI）。
更麻烦的是：**机器上已有更新版本时，根本装不回指定版本**（会拒绝或直接升级掉），
而且为了做个便携版去覆盖用户日常用的 QQ，代价也不对。
所以 **QQ 以「免安装包」形式分发**：下载解压即用，**完全不需要安装 QQ**，
也不触碰系统里已装的任何东西。
在「设置 → 连接 QQ」里点「一键启动」即可准备（首次会下载免安装包或从已装 QQ 复制，
并校验 SHA256）。

免安装包的特点：
- **不需要装 QQ**，解压约 1.5 GB，不写注册表、不装服务
- **不与系统里已装的 QQ 冲突**（启动时带 `--user-data-dir`，数据完全隔离）
- **不含任何用户数据**（聊天记录、登录态、账号 —— 一个字节都没有）
- 剥离了运行日志与卸载器（卸载器指向原安装路径，带过去会误导）
- 保留全部许可文件（`QQLicense.rtf` / `LICENSE.electron.txt` 等）
#### 版本与来源
- **目标版本**：`9.9.33.51802`（`EXPECTED_CLIENT_BUILD` 由它推导），免安装包里就是 `9.9.33-51802`。
- **来源优先级**：分发的免安装包 → 机器上已装的 QQ（需先完全退出 QQ）→ 在设置里手动指定目录。
  程序按「指定目录 → 注册表/常见路径里**版本匹配**的那份 → 读不到版本的 → 版本不符的（会警告）」
  选来源，**不会随手拿第一个** —— 机器上同时有 QQ 9.7 和 9.9 时，拿错版本会表现为登录失败，
  排查方向会完全跑偏。
- **安装器类型**：QQ 9.9.x 用的是腾讯自研 **HummerSetup**（不是 NSIS/Inno），`/s /D=` 这类开关无效；
  做便携运行靠的是 `--user-data-dir`，不需要一份干净副本。
> ⚠️ QQ 是腾讯公司的专有软件，版权与许可归腾讯所有。
> 免安装包只是为了让「免安装」成为可能而做的**复制**，不含任何修改；
> **再分发前请自行确认符合腾讯的许可条款**。本仓库不随代码分发 QQ 本体。
### 便携 QQ 是怎么来的？
- **来源**：优先从注册表 / 常见安装路径找一份**版本匹配**的已装 QQ，复制到
  `runtime/qq-portable/`；也可以在「设置 → 连接 QQ」里手动选目录。
- **安装器类型**：QQ 9.9.x 用的是腾讯自研 **HummerSetup**（不是 NSIS/Inno），
  `/s /D=` 这类开关无效。脚本会识别类型，对这类安装器**不去盲试**，
  而是改用"复制机器上已装的 QQ"这条路（做便携运行靠的是 `--user-data-dir`，不需要干净副本）。
- **完全隔离**：便携 QQ 使用独立 `--user-data-dir`，与用户日常 QQ 互不干扰
- **精准控制**：关闭时只杀路径匹配 `runtime/qq-portable` 的进程，绝不碰用户已登录的 QQ
> ⚠️ **协议端与 QQ 的版本要对得上**：协议端（SnowLuma / NapCat）通过注入 / 挂载
> QQ NT 工作，QQ 大版本更新后常常要等协议端跟进。如果登录被拒或接口行为异常，
> 先怀疑这一对版本不匹配，而不是网络或账号 —— 换回协议端支持的 QQ 版本，
> 或把协议端升到支持当前 QQ 的版本。
### 风险与免责声明
- 本项目通过非官方方式接入 QQ 协议，**账号存在被风控/封禁的风险**，建议使用小号
- SnowLuma 是独立第三方项目，受其自身 EULA 约束 —— 本项目**不分发其代码、不随包附带**，
  只按 OneBot v11 协议连接用户自行运行的协议端；「协议端进程」那节提供的只是
  "用户点一下、本程序代为无窗口启动"的便利，可不用，也不影响其它功能
- 用户自行承担使用本项目的所有风险
### 发版流程（维护者）
客户端只认 `main` 分支上的 `version.json` —— 它不读 tag，也不读 Release。所以顺序不能颠倒：

**第 0 步：`git fetch --tags origin`。** `git fetch origin main` 的 tag auto-follow 只带"指向本次已下载提交"的 tag；上一版 tag 若在别的分支上就拉不到，本机算出的补丁基线会静默退回更早的版本，`manifest.base` 随之漂移。这种情况 `verify` 只会给一条 warn，真正避免要在拉 tag 这一层做。

1. 同步改四处版本说明：`package.json` 与 `version.json` 的 `version`；`version.json` 的 `notes`（发版说明——流水线用它生成 GitHub Release 的 notes）；`ui/app/14-chrome.js` 的 `STAGE_CHANGELOG`（设置页"更新日志"）；`CHANGELOG.md` 的版本条目（开发日志，必须以 `## <版本>` 这样的标题行开头 —— 只在正文里提一句版本号不算，`verify` 会 warn）；
2. commit 并 **push `main`** —— 务必包含 `.github/workflows/release-patch.yml`、`scripts/verify-release-tag.mjs`、`scripts/make-patch.mjs`。这三个文件不进 `main`，推 tag 时流水线**不会触发**：GitHub 用被推 commit 里的 workflow 文件，而不是远端分支上的；
3. 本地打 tag（先不推）：`git tag v<版本>`；
4. 校验：`node scripts/release-preflight.mjs` 与 `node scripts/verify-release-tag.mjs --tag v<版本>` 都要全绿。**`release-preflight` 有前置条件**：清理安装根的两个 `.bak-*`、把 `data/` 移走（或用 `QQ_AGENT_DATA_DIR` 重定向到别处）—— 只要跑过本程序，安装根就必然有 `data/`，而它在 `ROOT_MUST_EXCLUDE` 里是 FATAL 级，不清理必然不绿；
5. `git push origin v<版本>` 触发流水线：它出补丁 `patch-<版本>.zip`，并建一个 **draft** Release（draft 不进 `releases/latest`；此时点「一键更新」会明确提示「新版本正在发布中」，不会下载半套资产）；
6. 本机打全量包 `<版本>.zip`，先 `gh release upload v<版本> <版本>.zip`，再 `gh release edit v<版本> --draft=false` 发布。Release 此时是 **draft**，客户端检查更新走 `version.json`（会提示发现新版本），但一键更新读 `releases/latest` —— 所以在补齐全量包之前，点更新只会得到「新版本正在发布中，请稍后重试」，不会开始下载。必须先补全量包再发布，**顺序不能反**：客户端在有更新时只认 `releases/latest`，一旦 Release 已经发布但里面只有补丁、没有全量包，`manifest.base` 对不上的用户走不到"回退全量包"那条路（回退要求全量资产存在），拿到的是带内部术语（"补丁基线"）的硬错误，而不是自动下载全量包；
7. 首次发版或本版改了 `package.json` 的依赖/入口字段时，流水线只建 draft、不产补丁（补丁带不了 `node_modules`），全量包就是唯一通道。
8. **发版后验收**（这一步没有自动红灯：draft 未发布就等于用户永远收不到，而 Actions 可能全绿）：

   ```bash
   # ① Release 状态与资产
   gh release view v<版本> --json isDraft,assets --jq '{isDraft, assets: [.assets[].name]}'

   # ② 线上更新源
   curl -s "https://fastly.jsdelivr.net/gh/Mashiroxun/Chat-Agent@main/version.json" | head -3

   # ③ 包完整性（依赖入口 / 本地 import 图 / 关键文件 / 版本一致）
   npm run check:package -- --zip dist/<版本>.zip
   ```

   - **必须满足**：`isDraft` 为 `false`，assets 里含 `<版本>.zip`，且 ③ 退出码为 `0`。
   - **条件项**：`patch-<版本>.zip` 与 `patch-<版本>.zip.sha256` —— 仅当流水线 summary 里出现「补丁基线 = X」（说明本次确实产出了补丁）时才要求；若 summary 写的是「本版需发全量包（补丁不适用）」，那么**没有**补丁资产是正常的，不要因此判失败。
   - ②的期望是 `"version": "<版本>"`。若仍是旧版，通常是 jsDelivr 的 `@main` 缓存（约 12 小时），不是发版失败 —— 可用 `https://cdn.jsdelivr.net/gh/Mashiroxun/Chat-Agent@main/version.json?t=<任意值>` 绕过缓存自查。

   **draft 未发布 = 用户收不到**，这是整条链路唯一没有自动红灯的环节。

补丁只覆盖相邻版本（`manifest.base` 必须等于用户当前版本）；跨版本用户要走"自动回退全量包"，前提是该 Release 里**确实已上传**全量包 —— 没有全量包时回退不成立，用户拿到的是硬错误，所以第 6 步的顺序不能反；
`package.json` 的 `dependencies` / `main` / `type` / `engines` 有变动时补丁不适用，只能发全量。

### 打全量包（推荐：`make-zip`）

```bash
node scripts/make-zip.mjs
```

它用**白名单**复制（不依赖排除通配），打包前先对暂存目录、打包后再对成品 zip 各跑一次
`check-package`；任一失败就停止产出，不会生成一个"看起来正常"的坏包。默认输出
`dist/QQAgent-<版本>-full.zip`。

### 手工 tar：排除规则必须锚定顶层（仅作后备）

`dist`、`data-*` 这类**裸目录名**在 bsdtar 里是「任意层级 basename 匹配」：
`--exclude=dist` 会把 `node_modules/js-yaml/dist` 一起排掉，
`--exclude=data-*` 会排掉 `src/data-dir.js` 和 `undici/lib/web/fetch/data-url.js`。
0.4.9.4 连续两次「装完双击没反应」都是这么来的，而当时的校验收全都过得去 ——
因为包内文件数、关键文件、`package.json` 都在，缺的正是依赖自己的入口文件。

所以顶层目录一律用 `^./ + 精确相对路径` 锚定（**只写 `^dist/` 不生效**，`^` 必须和 `./` 一起用）：

```bash
"C:/Windows/System32/tar.exe" -a -c -f "<安装根>/dist/<版本>.zip" -C "<安装根>" \
  --exclude=^./data/ --exclude=^./backup/ --exclude=^./dev-sandbox/ \
  --exclude=^./docs/ --exclude=^./plugin-data/ --exclude=^./dist/ \
  --exclude=^./.git/ --exclude=^./.workbuddy/ \
  --exclude=^./resources/app/data/ --exclude=^./resources/app/backup/ \
  --exclude=^./resources/app/docs/ --exclude=^./resources/app/dist/ \
  --exclude=^./resources/app/plugin-data/ --exclude=^./resources/app/.git/ \
  --exclude=^./resources/app/.workbuddy/ --exclude=^./resources/app/tests/ \
  --exclude='*.lnk' --exclude='*.log' --exclude='.update-*' \
  --exclude='*.bak-*' --exclude='*.orig' .
```

两个 `dist` 都要排：顶层 `dist/` 是打包输出目录，`resources/app/dist/` 是
`check:package` 用 `--report` 时写报告的地方（默认不落盘，但不排除的话一旦写过就会进包）。

打完必须过一遍 `npm run check:package -- --zip dist/<版本>.zip`：它解 zip（自动还原 GBK 中文条目名）、
按每个依赖的 `main` / `module` / `exports` 逐个断言入口文件存在、从 `main` 入口走一遍本地 import 图，
再校验版本一致与关键文件非空。**文件数对得上不等于运行时需要的文件都在。**

**`docs` 只能锚定仓库文档，绝不能裸名排除。** `plugins/mem-layered/docs/human-like-memory.html`
是内置插件的文件，而启动时 `plugin-loader` 会用随包的 `builtin-modules.json` 做**逐文件 sha1 核对**
—— 少一个文件，整个 mem-layered 就会被判成「被替换过的插件」拒绝加载。日志里只是 INFO 级的
「扩展加载失败」，界面上表现为记忆功能静默消失、工具集从 58 掉到 57，极难察觉。
所以只排 `^docs/` 与 `^resources/app/docs/` 两个精确路径，`plugins/*/docs` 与
`node_modules/undici/docs` 一律保留。

注意一个例外，别改成锚定：

- `--exclude=data.*` **必须保持任意层级**：它用来排 `resources/app/data.removed-*/`
  这类含 API Key 的旧数据备份，锚定顶层反而会把它们打进包。

### 安全边界与信任根

- **更新包的兜底校验和同源锚定**：兜底路径下，下载用 `asset.url`，校验用同一资产名拼出的
  `.sha256` 兄弟资产（`${asset.url}.sha256`）——信任根就是下载源本身，它给的包和它给的摘要
  必须对得上。`.sha256` 拉取失败时直接拒绝更新（不"告警放行"），这是有意的可用性取舍：
  宁可让用户手动下载安装，也不让无法验证的包进入覆盖流程。release API 的 `digest` 同理。
- **静态插件检查不是沙箱**：插件加载前的静态检查只是初筛，不构成隔离。插件与主进程共享
  同一个 `process`，可以 `import('node:fs')` / `import('node:child_process')`、读环境变量与配置，
  进而拿到 `apiKey`。因此**只应安装可信来源的插件**，静态检查不能当信任依据。
- **控制台令牌**：首次启动会自动生成 24 字节随机令牌，写入 `data/config.json` 并另存
  `<数据目录>/console-token`。所有 `/api` 请求都需带 `x-console-token: <令牌>`（或 `?token=`），
  设置页「界面与应用 → 桌面端」可查看、复制、重新生成。
- **匿名遥测可关闭**：应用会每 6 小时向作者的统计端点上报一次匿名计数
  （随机 installId + 版本号 + 调用次数与 token 总量）——**不含聊天内容、QQ 号、
  群号与任何账号信息**。不想让它往外发任何请求时，在 `data/config.json` 里加
  `"telemetry": { "enabled": false }` 即可，本地用量统计不受影响。
- **云端共享屏蔽名单**：屏蔽名单主数据源在作者的服务器（kondius.cn），所有安装实例
  每 5 分钟同步一次；任何实例都可以**追加**屏蔽项（公开接口），**删除/覆盖**需要管理密钥。
  方向是 fail-closed：同步失败时本地名单照常生效，不会放开已屏蔽的人；本机解除屏蔽
  即使没有密钥也立即生效（写进 `communityExemptions`，不会被云端同步回滚）。
  依赖这份名单=信任作者的云端判断，介意者可自行清空 `globalBlocklist` 并停用同步。

### 分发前脱敏
分享自己的部署副本前，直接删除 `data/` 目录即可 —— 里面是 API Key、群白名单、聊天存档、
登录态与记忆，程序下次启动会重建一份干净的。只想清聊天记录时，删 `data/sessions/`
与 `data/memory*/` 即可，配置保留。
有点忘了为什么要开发这个了，本来就是看见一个qq机器人的项目，然后自己就去搭建一下拿来玩，不过没想到效果确实还不错，所以也是想到了一些可以优化节省成本的方式，然后就做了，效果至少也还不错。
改完发现省成本省的的确特别多，然后就拿去评论区装个大b（笑），不过当时也是想着把我用得这个版本里面我使用过的痕迹都删了就可以发出去给大伙用了。
但插眼的人有点过于多了，如果这个做的太糊弄感觉也不太好，想了想就多做了点东西，然后关注的人还在一直增长，插眼的人越来越多，也有一些的确提意见的，做着做着就越来越膨胀了，实际上核心的功能还是就那么一个机器人，说实话，原来那个项目的提示词写的是效果真好，如果没这个效果的话我大概率也就用两天就扔了。
其实现在之所以加一个意见收集功能和一个金句上传，其实是有点想做成一个算是社区的东西，毕竟独乐乐不如众乐乐，这种东西大家一起玩才好玩，让大家都看看肥鱼都会说些什么骚话（或者情话。谁知道。）
最近的确是一直通宵坐在这边搞，一天基本上去除睡觉时间都在做这个东西，毕竟如果做自己都要拿来用的东西的话的确不累，再加上一想到有很多人会用这个，也许他们也会觉得大肥鱼很有趣（至少我的朋友都觉得...吧），那么至少我也做了一份贡献在里面，也会有很多源源不断的灵感，再加上现在目前也是处于一个长久的无业的状态，的确求职也相当的失败的man，因此也需要这么一个东西来让我感觉我暂时还“处于一种有用的活着的状态”。
于是QQ-agent诞生了。
以后也会有更多的版本，只要我的灵感和大家的灵感还存在的话。
我爱你们。
## 致谢
- **[Derpyu520/qq-bridge](https://github.com/Derpyu520/qq-bridge)**——本项目由其彻底改造而来，"仿真群友"的思路是这一切的起点
- **SnowLuma** / **NapCat**——QQ 协议端（OneBot v11）提供者，各自独立、各自受自身许可约束
本项目最初由 **Kondius** 开发；当前仓库（[Mashiroxun/Chat-Agent](https://github.com/Mashiroxun/Chat-Agent)）是洛版二次开发，按 MIT 许可发布。
## 许可
本项目以 MIT 许可发布（见 [LICENSE](LICENSE)）。协议端（SnowLuma / NapCat）是**独立项目**，
不随本项目分发，受其自身许可约束，不受本项目许可覆盖。
