// 预加载桥：无边框窗口（frame: false）下，渲染进程没有任何原生窗口控件可用，
// 只能由页面自绘按钮，再通过这里把「最小化 / 最大化 / 关闭」三个意图转给主进程。
//
// 安全边界（刻意收得很紧）：
//   1. 只暴露窗口控制这一个能力面，不暴露 ipcRenderer 本体、不暴露 fs/path/shell 等任何模块。
//      渲染进程即使被 XSS 攻破，能做的也只有"动这个窗口"，拿不到文件系统和命令执行。
//   2. 全部方法都不接收渲染进程传来的参数（window 由主进程按 e.sender 反查），
//      不存在"传个 id 就操作别的窗口"的路径。
//   3. contextIsolation 保持 true、nodeIntegration 保持 false —— 与改动前一致，
//      这个文件的唯一新增能力就是 contextBridge 上那 5 个方法。
//
// ⚠️ 必须是 .cjs：package.json 是 "type": "module"，preload 在沙箱下按 CommonJS 加载，
//    用 .js 会被当成 ESM 解析而直接加载失败（表现为"窗口起来了但按钮全无反应"）。
const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('qqaDesktop', {
  /**
   * 桌宠右键「打开控制台」：主进程的桌宠宿主在用户点菜单项时向本窗口发
   * 'qqa-pet:open-console'，这里只做转发订阅，不暴露 ipcRenderer 本体。
   * 返回取消订阅函数（与 onMaximizeChange 同一套约定）。
   */
  onPetOpenConsole: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const listener = () => callback();
    ipcRenderer.on('qqa-pet:open-console', listener);
    return () => ipcRenderer.removeListener('qqa-pet:open-console', listener);
  },
  /** 最小化窗口。 */
  minimize: () => ipcRenderer.send('win:minimize'),
  /** 最大化 / 还原（由主进程按当前状态判断，渲染进程不需要自己维护状态）。 */
  toggleMaximize: () => ipcRenderer.send('win:toggle-maximize'),
  /** 关闭窗口。语义与系统标题栏的 ✕ 完全一致：默认缩到托盘，而不是退出进程。 */
  close: () => ipcRenderer.send('win:close'),
  /** 当前是否最大化（首屏对齐用）。 */
  isMaximized: () => ipcRenderer.invoke('win:is-maximized'),
  /**
   * R67：把当前窗口位置/尺寸**立刻**写进存档（设置页「保存当前排布」按钮用）。
   * 平时 moved/resize 会防抖 400ms 自动落盘，这条是显式入口 —— 无参数，
   * 与上面几个方法同样的边界：渲染进程指不了任何窗口。
   * 返回 { ok, x, y, width, height, maximized }；拿不到窗口时只回 { ok:false }。
   */
  saveWindowGeometry: () => ipcRenderer.invoke('win:save-geometry'),
  /**
   * 订阅最大化状态变化（用户双击拖拽区 / Win+↑ / Aero Snap 都会触发）。
   * 返回取消订阅函数。
   */
  onMaximizeChange: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const handler = (_event, value) => callback(Boolean(value));
    ipcRenderer.on('win:maximized-changed', handler);
    return () => ipcRenderer.removeListener('win:maximized-changed', handler);
  },

  // ── 多账号 POC：只给控制台窗口顶层框架用 ──
  // 账号列表只含名称/状态/是否当前，不含端口令牌；切换由主进程 show/hide 窗口。
  listAccounts: () => ipcRenderer.invoke('accounts:list'),
  /** 注册表健康状态：{ok,missing,corrupt,backup,error}；错误横幅用，不改变账号列表形状。 */
  registryStatus: () => ipcRenderer.invoke('accounts:registry-status'),
  switchAccount: (id) => ipcRenderer.invoke('accounts:switch', String(id || '')),
  startAccount: (id) => ipcRenderer.invoke('accounts:start', String(id || '')),
  stopAccount: (id) => ipcRenderer.invoke('accounts:stop', String(id || '')),
  renameAccount: (id, name) => ipcRenderer.invoke('accounts:rename', String(id || ''), String(name || '')),
  /** 移除账号：worker 停止、data-N 改名隔离（不直接删数据），返回 {ok,reason?}。 */
  removeAccount: (id) => ipcRenderer.invoke('accounts:remove', String(id || '')),
  /** 一键切到该账号并打开「连接 QQ」页。 */
  openAccountConnection: (id) => ipcRenderer.invoke('accounts:open-connection', String(id || '')),
  setAccountAutoStart: (id, on) => ipcRenderer.invoke('accounts:set-auto-start', String(id || ''), !!on),
  // 不做 !! 强转：与 HTTP /api/pause 同口径，由主进程只接受原生 boolean。
  setAccountPaused: (id, paused) => ipcRenderer.invoke('accounts:set-paused', String(id || ''), paused),
  /** 添加一个账号：spawn 独立 worker + 建数据目录，返回 {ok,id,profile,name,reused}。 */
  addAccount: () => ipcRenderer.invoke('accounts:add'),
  /** 是否还能添加账号（未达 10 个上限）。 */
  canAddAccount: () => ipcRenderer.invoke('accounts:can-add'),
  /** 账号列表发生变化（增删改停/自启/暂停）时广播，牌堆与管理页立即刷新。 */
  onAccountsChanged: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const listener = () => callback();
    ipcRenderer.on('qqa-accounts:changed', listener);
    return () => ipcRenderer.removeListener('qqa-accounts:changed', listener);
  },
  /** 主进程要求本窗口跳到某个设置分区（账号管理 → 接入 QQ）。 */
  onOpenAccountSection: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const listener = (_event, payload) => callback(payload || {});
    ipcRenderer.on('qqa-account:open-section', listener);
    return () => ipcRenderer.removeListener('qqa-account:open-section', listener);
  },
  /** 当前账号窗口被切到前台时触发：用于播“账号卡落位”动画。 */
  onAccountShown: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const listener = (_event, payload) => callback(payload || {});
    ipcRenderer.on('qqa-account:shown', listener);
    return () => ipcRenderer.removeListener('qqa-account:shown', listener);
  },

  // ── 外观个性化（R40）──
  // 这三项是"渲染进程做不到"才过桥的：整窗不透明度只能由主进程 setOpacity；
  // 背景图要原生文件对话框 + 复制进数据目录（页面是 http 源，读不了 file://）。
  // ⚠️ 依然**不接受文件路径参数**（对话框在主进程弹出、复制由主进程完成），
  //    所以没有"渲染进程指哪读哪"的能力面。
  /** 整窗不透明度：0.3~1（主进程夹取）。浏览器里打开控制台时此能力不存在。 */
  setOpacity: (value) => ipcRenderer.invoke('win:set-opacity', value),
  /** 选择界面背景图：返回 { ok, name } 或 { ok:false, canceled:true }。 */
  pickBgImage: () => ipcRenderer.invoke('ui:pick-bg-image'),
  /** 清除已选背景图（不删其它数据）。 */
  clearBgImage: () => ipcRenderer.invoke('ui:clear-bg-image'),
  /** 配置保存成功后清理旧背景图，只保留 keepName。 */
  pruneBgImages: (keepName) => ipcRenderer.invoke('ui:prune-bg-images', keepName),

  // ── 本地导入技能/插件（R41）──
  // 「把文件拖进来就能装」要用到两个只有主进程能给的东西：原生对话框、
  // 以及拖放的 File 对象背后的真实磁盘路径。两者都只返回路径字符串，
  // 读写全部交给后端 /api/skills/import（只有那里有校验与落地规则）。
  /** 选 zip 包或文件夹（可多选）：返回 { ok, paths } 或 { ok:false, canceled:true }。 */
  pickModuleFiles: () => ipcRenderer.invoke('dialog:pick-modules'),
  /**
   * 拖放反查路径：传入 dataTransfer 里的 File，返回 { ok, path }。
   * 2026-11-25 修（P2）：webUtils.getPathForFile 官方标注 Renderer-only，
   * 必须在这里（preload，属渲染上下文）解析；原来把 File 经 IPC 送主进程再
   * 调它，序列化后已不是原生 File，抛异常 → 拖放附件失效且误报"版本不支持"。
   * 只回路径字符串，不扩大任何能力面。
   */
  pathForFile: (file) => {
    try {
      if (webUtils?.getPathForFile) {
        const p = webUtils.getPathForFile(file);
        return Promise.resolve(p ? { ok: true, path: p } : { ok: false });
      }
      const legacy = file?.path;
      return Promise.resolve(legacy ? { ok: true, path: legacy, legacy: true } : { ok: false });
    } catch { return Promise.resolve({ ok: false }); }
  },

  // ── 启动失败兜底（R125-P0-2 / P2-4）──
  // 这两项是"纯前端做不到"才过桥的：开系统文件管理器要到主进程走 shell.openPath；
  // 把启动失败日志上报给主进程落盘也要经 IPC。依然**不接受任何参数**（路径 / 内容
  // 一律由主进程或渲染进程自身决定），没有"渲染进程指哪写哪"的能力面。
  /** 打开主进程日志目录（data/logs）。无参数。 */
  openLogDir: () => ipcRenderer.invoke('boot:open-log-dir'),
  /**
   * 打开 skills/ 或 plugins/ 目录，或其中某个模块的文件夹（2026-11-26）。
   * 与下方 openProtocolConsole 同一套约束：kind 只接受 'skill' | 'plugin' 枚举值；
   * 第二个参数是模块相对路径（如 skills/sticker-master），主进程会再次校验它
   * 必须落在对应根目录内 —— 渲染进程依然传不进任意路径，能力面没有变大。
   */
  openModuleDir: (kind, relDir) => ipcRenderer.invoke(
    'modules:open-dir', kind, relDir == null ? undefined : String(relDir)
  ),
  /** R125-P2-4：把启动失败 + 尾部日志上报主进程，由它写进主进程日志文件。无返回值（fire-and-forget）。 */
  reportBootFailure: (payload) => ipcRenderer.send('boot-failure', payload),

  /**
   * 2026-10-24：打开协议端自己的控制台（SnowLuma / NapCat 的 WebUI）。
   * 只接受 'snowluma' | 'napcat' 两个枚举值 —— 真正打开的地址写死在主进程
   * （PROTOCOL_CONSOLE_URLS）。渲染进程传不进任意 URL，"本机地址不外开"
   * 这条安全规则没有因为这个入口放松。
   */
  openProtocolConsole: (which) => ipcRenderer.invoke('app:open-protocol-console', String(which || '')),
  /**
   * 2026-10-27：让用户挑一个文件夹（连接页「选择文件夹」）。
   * 只返回系统对话框里亲手选中的路径 —— 渲染进程既不能指定起始目录，
   * 也不能传任意路径进来。网页版没有这个桥，调用方要自行回退到手动填。
   *
   * ⚠️ 2026-10-28：这里曾经**定义过两次** pickDirectory（另一条走 'dialog:pick-dir'，
   * 返回 `{ok, path}`）。对象字面量是后者覆盖前者，实际生效的一直是这条，
   * 而壁纸页按被覆盖那条的字段名读 `r.path` —— 于是「浏览…」选完目录后
   * 输入框一个字都不填、也没有任何报错。现在只保留这一条（返回 `{ok, dir}`），
   * 调用方一律读 `dir`。新增同类桥时注意别再出现同名键。
   */
  pickDirectory: (title) => ipcRenderer.invoke('app:pick-directory', String(title || ''))
});
