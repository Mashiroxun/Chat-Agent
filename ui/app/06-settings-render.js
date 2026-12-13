// 〔设置渲染 / 模型目录 / 技能插件页〕——M9 拆分第 7 段
'use strict';

// 2026-12-04（第二批 B4）：侧栏「群聊 @ 才响应」快捷开关的前值快照。
// 原实现开启时把滑条拨到 1 档、关闭时一律拨回 3 档 50%，峰谷开启时还把
// peak/valley 双点压成同一个值 —— 用户在「活跃设置」里调好的分时段曲线
// 被悄悄抹平。这里记住切换前的真实值，关闭时原样恢复。
// 模块级变量：侧栏 innerHTML 每次重建都不丢，直到用户下次切换。
let atOnlyPrevContext = null;
const AT_ONLY_SNAPSHOT_KEY = 'qqa.atOnlyPrevSnapshot';
// 2026-12-06（P2）：首次加载就是开态时也要有快照；关闭失败时快照必须保留到
// 真正保存成功，否则用户再点一次关就会回退到固定 3 档 50%，把峰谷曲线抹平。
function readAtOnlySnapshot() {
  try {
    const raw = localStorage.getItem(AT_ONLY_SNAPSHOT_KEY);
    if (!raw) return null;
    const s = JSON.parse(raw);
    if (!s || typeof s !== 'object') return null;
    return s;
  } catch { return null; }
}
function writeAtOnlySnapshot(snap) {
  try { localStorage.setItem(AT_ONLY_SNAPSHOT_KEY, JSON.stringify(snap)); } catch { /* 存储满/隐私模式忽略 */ }
}
function clearAtOnlySnapshot() {
  try { localStorage.removeItem(AT_ONLY_SNAPSHOT_KEY); } catch { /* ignore */ }
}
function atOnlySnapshotOfStore(storeCfg) {
  return {
    contextSliderPos: storeCfg?.contextSliderPos,
    peak: storeCfg?.peakSchedule?.enabled === true
      ? { sliderPos: storeCfg.peakSchedule?.peak?.sliderPos }
      : null,
    valley: storeCfg?.peakSchedule?.enabled === true
      ? { sliderPos: storeCfg?.peakSchedule?.valley?.sliderPos }
      : null
  };
}
// 同一开关的请求串行化；每个 kind 保留最新意图，快速开→关最终以后一次为准。
const quickToggleChains = new Map();
const quickToggleSeq = new Map();
// ── 模型目录（多提供商；面板式选择 + 图片输入能力徽标） ──
function visionBadge(providerId, model) {
  const r = (state.visionResults || {})[`${providerId}|||${model}`];
  const src = r?.source === 'docs' ? '官方资料' : (r?.source === 'probe' ? '在线探测' : '');
  const show = state.config?.ui?.showVision !== false;
  const t = (cls, text) => `<span class="vbadge ${cls}" style="${show ? '' : 'display:none'}" title="${esc((src ? `【${src}】` : '') + (r?.note || ''))}">${text}</span>`;
  if (!r) return t('unk', '未检测');
  if (r.verdict === 'vision') return t('ok', '支持图片输入');
  if (r.verdict === 'no-vision') return t('no', '不支持图片输入');
  return t('unk', '无法判定');
}

// ── 两栏悬停下拉：左供应商 / 右模型 ──
function visionVerdictOf(providerId, model) {
  return (state.visionResults || {})[`${providerId}|||${model}`]?.verdict;
}

// 说明：这里曾经有一个 bindModelDdDismiss()，目标是 #model-dd / #model-pick-btn，
// 但真正的模型选择控件 id 是 #cfg-model-pick / #cfg-model（记忆页是 #cfg-mem-model-pick），
// 那两个 id 全项目从未被创建过 —— 函数也从未被调用，属于纯死代码，已删除。
// 若将来需要一个"点击外部/Esc 收起目录"的通用行为，请在 modelModalShell 里统一实现。




function renderSettingsSidebar() {
  const s = state.status;
  const sidebar = $('#settings-sidebar');
  if (!sidebar) return;
  // ── 分区合并（移植旧版）──
  // 9 项菜单太长，找东西靠扫两遍。按"用户脑子里的任务"合并成 5 项：
  //   模型与搜索（api+search）/ 人设与记忆（persona+memory）/ 聊天（allow+chat）/
  //   运行环境（onebot+desktop）/ 工具与技能（tools）。
  // 合并页 = 两个渲染函数直接字符串拼接（各自内部逻辑一行未动）。敢拼的前提：
  // 两两表单的元素 id 无交集（api∩search、persona∩memory、allow∩chat、onebot∩desktop
  // 全为空集），不会出现 getElementById 取错元素。
  // ⚠️ 被并掉的 id（search / memory / chat / onebot）不再出现在菜单里，但 saveConfig
  //    仍按这些 id 收集字段 —— 条件已放宽到合并后的宿主 id（见 08-modals.js saveConfig），
  //    否则合并页里另一半表单不会被保存（静默丢配置）。
  // 2026-09-20 二次重排：原「运行环境」(desktop) 一页塞了 OneBot 连接 + 桌面端 +
  //    界面 + 数据管理四类互不相关的内容，长滚动里主题混杂。拆成两页：
  //    「连接与启动」(onebot) = 机器人怎么连上 QQ；「界面与应用」(app) = 软件本身
  //    （主题/刷新/预览 → 自启/托盘 → 数据 → 更新）。'desktop' 保留为兼容别名。
  //    2026-09-21：页签名从「应用与界面」改为「**界面与应用**」，并同步把区块顺序调成
  //    界面 → 桌面端（按使用频率：主题是这页最常改的；自启/托盘装完设一次就基本不动）。
  // 第三列是图标 path，与原型 v2 的 NAV 逐字符相同（照原型 .sn-logo）
  // 2026-10-23：分区名从"实现模块"改成"我要做的事"，并把「连接 QQ」从第 5 提到第 2 ——
  // 新人的顺序是「填模型 → 连 QQ → 选群 → 调性格」，而不是"模型与搜索 / 人设与记忆"。
  // ⚠️ id 一个都不能改：settingsSection 的取值、hc-fix-btn 的 data-target、
  //    各分区 h3 的锚点（settings-api 等）全靠它。
  const menu = [
    ['api', '模型与搜索', 'M4 7h16M4 12h10M4 17h7'],
    // 「连接 QQ」已并入「账号」：连接是某个账号的属性，不是全局设置。
    ['accounts', '账号', 'M8 11a3 3 0 1 0 0-6 3 3 0 0 0 0 6z M16 13a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5z M2 20a6 6 0 0 1 12 0 M14 20a4.5 4.5 0 0 1 8 0'],
    ['allow', '聊天与权限', 'M4 5h16v11H8l-4 4z'],
    ['persona', '性格与记忆', 'M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8z M5 20a7 7 0 0 1 14 0'],
    ['tools', '能力与工具', 'M14 6l4 4-8 8H6v-4z'],
    ['app', '界面与应用', 'M3 5h18v14H3z M3 9h18']
  ];
  // ── 快捷开关（r43，照原型 v2 设置左栏底部那 4 个，全部映射真实字段）──
  //   自动回复     = autoReply.enabled（r43 新增后端字段：关 = 只读模式，消息照常存档不回复）
  //   记忆功能     = memory.enabled（r43 新增：关 = 提示词不注入记忆 + memory_* 工具停 + 整理停）
  //   前缀缓存保活 = cacheWarm.enabled（与「模型与搜索」页的同名开关同一字段，两处联动）
  //   群聊 @ 才响应 = 全局响应档位是否为 1 档：开 = 拨到 1 档，关 = 回 3 档 50%
  //                  （写 store.contextSliderPos，后端保存时权威重算 contextTier）
  const qc = state.config || {};
  // 峰谷时段判定（r46 审查补）：与 src/config.js 的 peakWindowActive/parseHHMM 逐条镜像 ——
  // 峰谷开启时实际档位走 peak/valley 双点（storeConfigForChat 会覆盖全局滑条），
  // 开关初始态必须按"当前时刻实际生效的那个点"算，否则显示与行为不符。
  // 返回值：null = 峰谷没开（不参与）；true/false = 当前是否在高峰时段。
  const inPeakNow = (() => {
    const ps = qc.store?.peakSchedule;
    if (ps?.enabled !== true) return null;
    const parse = (raw) => {
      const m = /^(\d{1,2}):(\d{2})$/.exec(String(raw || '').trim());
      if (!m) return null;
      const h = Number(m[1]), min = Number(m[2]);
      return (h >= 0 && h <= 23 && min >= 0 && min <= 59) ? h * 60 + min : null;
    };
    const now = new Date();
    const minutes = now.getHours() * 60 + now.getMinutes();
    const s = parse(ps.peak?.start), e = parse(ps.peak?.end);
    if (s === null || e === null || s === e) return false;
    return s < e ? (minutes >= s && minutes < e) : (minutes >= s || minutes < e);
  })();
  const atOnlyOn = (() => {
    try {
      const st = qc.store || {};
      // 峰谷开 → 按当前时段取双点（缺省 sliderPos 钳到 100，与后端 clampSliderPos 同语义）；
      // 峰谷关 → 走全局滑条（老配置没有位置就从 tier/概率反推）。
      const ps = st.peakSchedule;
      if (inPeakNow !== null && ps) {
        const clamp = (p) => { const n = Number(p); return Number.isFinite(n) ? Math.min(100, Math.max(0, n)) : 100; };
        const pos = clamp(inPeakNow ? ps.peak?.sliderPos : ps.valley?.sliderPos);
        return sliderToTierUI(pos).tier === 1;
      }
      return sliderToTierUI(sliderToTierUI_tierToSlider(st)).tier === 1;
    } catch (e) { console.warn('[settings-quick] atOnly 初始态计算失败：', e && e.message); return false; }
  })();
  // 首次加载就是开态：优先恢复上次持久化的快照；没有则把当前值当作快照。
  // （当前值本身可能已是 1 档，但至少不会在关闭时突然改成 3 档 50%。）
  if (atOnlyOn && !atOnlyPrevContext) {
    atOnlyPrevContext = readAtOnlySnapshot() || atOnlySnapshotOfStore(qc.store || {});
    writeAtOnlySnapshot(atOnlyPrevContext);
  }
  const quick = [
    { id: 'autoReply', label: '自动回复', on: qc.autoReply?.enabled !== false },
    { id: 'memory', label: '记忆功能', on: qc.memory?.enabled !== false },
    { id: 'cacheWarm', label: '前缀缓存保活', on: qc.cacheWarm?.enabled === true },
    { id: 'atOnly', label: '群聊 @ 才响应', on: atOnlyOn }
  ];
  // 2026-10-23：侧栏常驻"配置就绪"三枚小标 —— 体检卡只在未就绪时出现在页头，
  // 老用户不被打扰；但新人在任何分区都应该随时看到"还差哪一项"。
  // 口径与 assessReadiness 一致（地址+模型算「模型」一项）。
  const readyModel = !!String(qc.api?.baseUrl || '').trim() && !!String(qc.api?.model || '').trim();
  const readyAllow = !!(qc.allow?.groups?.length || qc.allow?.private?.length || qc.allowAllWhenEmpty);
  const readyQq = !!s?.onebot?.connected;
  // 运行状态卡（2026-10-27 重排）：
  // 原来四行文字 + 三个胶囊，模型名在窄栏里被硬折断（sensenova-6.8- / flash-lite），
  // 胶囊排成 2+1 参差。现在压成三段：状态 / 模型单行省略 / 就绪胶囊一行折行。
  // 「机器人运行状态」这个标题去掉了 —— 侧栏里"● 运行中"已经说清是什么，
  // 标题只占高度；无障碍名改用 aria-label 保留。
  const runState = state.paused ? 'paused' : (s?.onebot?.connected ? 'on' : 'off');
  const runStateText = runState === 'paused' ? '已暂停' : runState === 'on' ? '运行中' : '未就绪';
  const runDot = runState === 'on' ? 'dot-on' : runState === 'paused' ? 'dot-pause' : 'dot-off';
  const runModel = String(s?.orchestrator?.model || '');
  sidebar.innerHTML = `
    <div class="settings-runstate" role="group" aria-label="机器人运行状态">
      <div class="rs-head"><span class="dot ${runDot}"></span><span class="rs-state">${runStateText}</span></div>
      <div class="rs-model" title="${esc(runModel ? `当前模型：${runModel}` : '还没设置模型 —— 去「模型与搜索」填')}">
        <span class="rs-k">模型</span><span class="rs-v${runModel ? '' : ' rs-v-empty'}">${runModel ? esc(runModel) : '未设置'}</span>
      </div>
      <div class="rs-ready" role="group" aria-label="配置就绪情况">
        ${[
          { k: 'api', t: '模型', ok: readyModel, tip: readyModel ? '接口地址与模型已配置' : '还缺接口地址或模型 —— 点这里去填' },
          { k: 'accounts', t: 'QQ', ok: readyQq, tip: readyQq ? 'QQ 已连上' : 'QQ 还没连上 —— 点这里去当前账号的连接区' },
          { k: 'allow', t: '白名单', ok: readyAllow, tip: readyAllow ? '已配置允许的群 / 好友' : '还没配白名单 —— 点这里去勾选' }
        ].map((x) => `<button type="button" class="rs-chip ${x.ok ? 'ok' : 'bad'}" data-rs-goto="${x.k}" title="${esc(x.tip)}"><span class="rs-dot"></span>${x.t}</button>`).join('')}
      </div>
    </div>
    <div class="settings-menu">
      ${menu.map(([id, label, ico]) => {
        // 2026-10-23 萌新化 P4：未配过的分区在菜单项上点小橙点，配好消失。
        // 口径与侧栏就绪标三枚 chip 完全一致（模型/QQ/白名单三项首次必配），
        // 不扩到全部六项 —— "配没配过"对 persona/tools/app 没有可靠判据，
        // 乱点圆点反而误导。老用户配好后菜单干净如初。
        const needDot = (id === 'api' && !readyModel) || (id === 'accounts' && !readyQq) || (id === 'allow' && !readyAllow);
        return `<button class="settings-menu-item ${state.settingsSection === id ? 'active' : ''}" data-section="${id}"><svg class="sm-ico" viewBox="0 0 24 24" aria-hidden="true"><path d="${ico}" stroke-linejoin="round" stroke-linecap="round"/></svg><span class="sm-t">${label}</span>${needDot ? '<span class="sm-dot" title="这项还没配置，点这里去设置"></span>' : ''}${id === 'app' && updateAvailable ? '<span class="update-dot" title="发现新版本"></span>' : ''}</button>`;
      }).join('')}
      <!-- 滑动高亮条：切分区时平滑滑到当前项（首次定位不加过渡） -->
      <span class="settings-menu-ind" aria-hidden="true"></span>
    </div>
    <!-- 使用引导（OOBE）手动入口：群友反馈"把说明书设置开屏弹出"之外，
         也要能随时回看。刻意**不带** data-section —— 下面的点击绑定靠它
         区分"分区项 / 功能项"，见该处 if (!el.dataset.section) 守卫。 -->
    <button class="settings-menu-item ob-entry" id="open-onboarding-btn" type="button" title="重新查看使用引导（怎么把这个机器人跑起来）">
      <svg class="sm-ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3a9 9 0 1 0 9 9h-2a7 7 0 1 1-7-7V3z M11 8h2v5h-2z M11 14h2v2h-2z" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round" stroke-linecap="round"/></svg>
      <span class="sm-t">使用引导</span>
    </button>
    <div class="settings-quick">
      <div class="sq-title">快捷开关</div>
      ${quick.map((q) => `<label class="sq-row"><span class="sq-t">${q.label}</span><input type="checkbox" class="sw" data-quick="${q.id}"${q.id === 'atOnly' ? ` data-atonly-was-on="${atOnlyOn ? '1' : '0'}"` : ''}${q.on ? ' checked' : ''} aria-label="${q.label}" /></label>`).join('')}
    </div>`;
  moveMenuInd(sidebar, false);
  // 进入设置页的第一次左栏渲染：播 PCL CE 式逐项入场。
  // loadSettings 通常渲染两次（config 先到一次、慢数据到齐再一次），这里按
  // 「进入后已过去多久」续播，第二次重建不会把动画从头重播，也不会中断。
  if (settingsSideEnterAt) {
    const elapsed = performance.now() - settingsSideEnterAt;
    if (state.tab === 'settings' && !sidebar.hidden && elapsed < 800) {
      animateSettingsSidebarIn(sidebar, elapsed);
    } else {
      settingsSideEnterAt = 0;
    }
  }
  // ── 快捷开关：同 kind 串行，失败回滚并拉一次权威 config ──
  // 快速开→关时，第一个请求结束后才发第二个；isLatest 保证旧响应不覆盖新意图。
  // 侧栏 innerHTML 每次重建，监听器在这里随重建重新挂，不会叠。
  sidebar.querySelectorAll('input[data-quick]').forEach((el) => {
    el.addEventListener('change', () => {
      const on = !!el.checked;
      const kind = el.dataset.quick;
      const seq = (quickToggleSeq.get(kind) || 0) + 1;
      quickToggleSeq.set(kind, seq);
      const isLatest = () => quickToggleSeq.get(kind) === seq;
      const run = async () => {
        let patch;
        if (kind === 'autoReply') patch = { autoReply: { enabled: on } };
        else if (kind === 'memory') patch = { memory: { enabled: on } };
        else if (kind === 'cacheWarm') patch = { cacheWarm: { enabled: on } };
        else {
          // 「群聊 @ 才响应」：开 = 拨到 1 档；关 = 恢复打开前的原值。
          // 首次加载就是开态时，renderSettingsSidebar 已经按当前值建过快照。
          const storeCfg = state.config?.store || {};
          const wasOn = el.dataset.atonlyWasOn === '1';
          if (on) {
            // 只有从关→开才重新拍快照；重复点开不覆盖本次会话的第一份快照。
            if (!wasOn || !atOnlyPrevContext) {
              atOnlyPrevContext = atOnlySnapshotOfStore(storeCfg);
              writeAtOnlySnapshot(atOnlyPrevContext);
            }
            const pos = tierToSlider(1, 0);
            patch = { store: { contextSliderPos: pos } };
            if (state.config?.store?.peakSchedule?.enabled === true) {
              patch.store.peakSchedule = { peak: { sliderPos: pos }, valley: { sliderPos: pos } };
            }
          } else {
            // 关 = 恢复快照。没有快照时用当前滑条（不能固定回 3/50 抹掉曲线）；
            // 这里**不清空**快照 —— POST 成功后才清，失败时还能重试。
            const snap = atOnlyPrevContext;
            const pos = Number.isFinite(Number(snap?.contextSliderPos))
              ? Number(snap.contextSliderPos)
              : (Number.isFinite(Number(storeCfg.contextSliderPos))
                ? Number(storeCfg.contextSliderPos) : tierToSlider(3, 50));
            patch = { store: { contextSliderPos: pos } };
            if (state.config?.store?.peakSchedule?.enabled === true) {
              const peakPos = Number.isFinite(Number(snap?.peak?.sliderPos)) ? Number(snap.peak.sliderPos) : pos;
              const valleyPos = Number.isFinite(Number(snap?.valley?.sliderPos)) ? Number(snap.valley.sliderPos) : pos;
              patch.store.peakSchedule = { peak: { sliderPos: peakPos }, valley: { sliderPos: valleyPos } };
            }
          }
        }
        try {
          await api('/api/config', {
            method: 'POST',
            body: JSON.stringify(patch),
            timeoutMs: 15000
          });
          if (!isLatest()) return;   // 已有更新意图：不要用旧响应覆盖本次 UI/state
          // 同步本地缓存：侧栏随后重建时开关不回跳；「模型与搜索」页的
          // cfg-cachewarm 勾选态也由同一份 state.config 驱动，自动跟手。
          if (kind === 'atOnly') {
            state.config = state.config || {};
            const prevStore = state.config.store || {};
            const nextStore = { ...prevStore, contextSliderPos: patch.store.contextSliderPos };
            if (patch.store.peakSchedule) {
              nextStore.peakSchedule = {
                ...(prevStore.peakSchedule || {}),
                peak: { ...(prevStore.peakSchedule?.peak || {}), ...(patch.store.peakSchedule.peak || {}) },
                valley: { ...(prevStore.peakSchedule?.valley || {}), ...(patch.store.peakSchedule.valley || {}) }
              };
            }
            state.config.store = nextStore;
            el.dataset.atonlyWasOn = on ? '1' : '0';
            if (!on) { atOnlyPrevContext = null; clearAtOnlySnapshot(); }
            else if (atOnlyPrevContext) writeAtOnlySnapshot(atOnlyPrevContext);
          } else if (kind === 'autoReply') {
            state.config = state.config || {};
            state.config.autoReply = { ...(state.config.autoReply || {}), enabled: on };
          } else if (kind === 'memory') {
            state.config = state.config || {};
            state.config.memory = { ...(state.config.memory || {}), enabled: on };
          } else {
            state.config = state.config || {};
            state.config.cacheWarm = { ...(state.config.cacheWarm || {}), enabled: on };
            // 双胞胎同步：设置页默认就停在「模型与搜索」区，表单里的 #cfg-cachewarm
            // 与本开关是同一字段 —— 点同区菜单项会早退不重渲染，必须在这里直接刷。
            const twin = document.querySelector('#cfg-cachewarm');
            if (twin && twin !== document.activeElement) twin.checked = on;
          }
          // 本次请求已经推进了 configRev；若表单没有别的脏字段，把基线同步到
          // 当前 rev，避免下一次保存被误判成"别处更新过"而丢输入。
          try {
            if (!window.__qaSettingsDirty?.size) window.__settingsFormRev = Number(state.configRev) || 0;
          } catch { /* ignore */ }
        } catch (err) {
          if (!isLatest()) return;
          // 失败先把勾选态回滚，再拉后端权威值（请求可能其实已落盘）。
          // 不要在这里清 __qaSettingsDirty：那会把用户在表单里尚未保存的其它
          // 改动一并丢掉；loadSettings 重绘时 dirtyRestore 会按原值恢复它们。
          // （若失败是 409 真冲突，qa-config-server-update 已按冲突语义处理。）
          el.checked = !on;
          try { await loadSettings(); } catch { /* 拉不到就保留回滚态 */ }
          qaAlert(`保存失败：${err.message}`);
        }
      };
      const prev = quickToggleChains.get(kind) || Promise.resolve();
      const next = prev.catch(() => {}).then(run);
      const tracked = next.finally(() => {
        if (quickToggleChains.get(kind) === tracked) quickToggleChains.delete(kind);
      });
      quickToggleChains.set(kind, tracked);
    });
  });
  // 就绪小标：点击跳到对应分区。走真实菜单项的 click —— 复用它的 flush + 入场动画 +
  // 重渲染，不另写一套切换逻辑（避免两条路径行为漂移）。
  // 已经在目标分区时菜单 click 会早退，但 chip 的承诺是“去填/去勾/去连接区”，
  // 所以仍然滚到该分区里对应的小节（尤其 QQ chip → 当前账号的连接表单）。
  const rsScrollTargets = { accounts: 'settings-onebot', api: 'settings-api', allow: 'settings-allow' };
  const rsScrollTo = (id) => {
    if (!id) return;
    let landed = false;
    const focusTarget = (el) => {
      const active = document.activeElement;
      const fromChip = !!(active && active.classList && active.classList.contains('rs-chip'));
      if (active && active !== document.body && active !== document.documentElement && !fromChip) return;
      try {
        if (!el.matches('input, select, textarea, button, a[href], [tabindex]')) {
          el.setAttribute('tabindex', '-1');
        }
        el.focus({ preventScroll: true });
      } catch { /* 非聚焦元素忽略 */ }
    };
    // 分区切换可能被在途自动保存推迟（最多 2.5s），用几次重试兜住异步重建；
    // 第一次真正找到目标后就停，避免用户已经开始操作又被后面的重试抢滚动。
    [120, 520, 1200, 2400, 3200].forEach((delay) => {
      setTimeout(() => {
        if (landed) return;
        const el = document.getElementById(id);
        if (!el) return;
        const rect = el.getBoundingClientRect();
        if (rect.top >= 0 && rect.bottom <= window.innerHeight) { landed = true; focusTarget(el); return; }
        landed = true;
        try { el.scrollIntoView({ behavior: 'smooth', block: 'start' }); }
        catch { try { el.scrollIntoView(); } catch { /* ignore */ } }
        focusTarget(el);
      }, delay);
    });
  };
  sidebar.querySelectorAll('[data-rs-goto]').forEach((chip) => {
    chip.addEventListener('click', () => {
      const sec = chip.dataset.rsGoto;
      const item = sidebar.querySelector(`.settings-menu-item[data-section="${sec}"]`);
      if (item && sec !== state.settingsSection) item.click();
      rsScrollTo(rsScrollTargets[sec]);
    });
  });
  // 「使用引导」入口：手动重开 OOBE（18-onboarding.js 的 window.openOnboarding）。
  // 侧栏每次 renderSettingsSidebar 都重建，监听器随之重挂，不会叠。
  sidebar.querySelector('#open-onboarding-btn')?.addEventListener('click', () => {
    if (typeof window.openOnboarding === 'function') window.openOnboarding();
  });
  sidebar.querySelectorAll('.settings-menu-item').forEach((el) => {
    // 无 data-section 的是功能项（如「使用引导」入口），不走分区切换逻辑 ——
    // 没有这道守卫，state.settingsSection 会被写成 undefined，整页渲染崩掉。
    if (!el.dataset.section) return;
    el.addEventListener('click', () => {
      if (el.dataset.section === state.settingsSection) return;
      // 切区块 = 整页表单重建：先把防抖窗口内挂起的保存发出，
      // 否则刚输入的内容直接被重渲染吹掉（与切页签同一条防线）。
      flushSettingsSaves();
      // 2026-11-20 复审（P2）：先给点击反馈（高亮 + 指示条滑动），再决定是否推迟
      // 重建。推迟最长 2.5s，如果连高亮都不动，用户体感就是"点了没反应"。
      // state.settingsSection 仍然等真正重建时才写（applySettingsSection）。
      sidebar.querySelectorAll('.settings-menu-item').forEach((b) => b.classList.toggle('active', b === el));
      moveMenuInd(sidebar, true);
      // ⚠️ 2026-11-20 修（P0）：flush 时若已有一次保存**在途**，这笔新改动只能
      //    排到它后面（07 的 saveQueued）。此刻立刻重建 DOM 的话，排队那次保存
      //    面对的已经是新分区的表单 —— 旧分区最后几下输入静默消失。
      //    记下目标分区，等 07 在在途保存结束、补存一次之后再切。
      if (typeof settingsSavePending === 'function' && settingsSavePending()) {
        deferSettingsSwitch(el.dataset.section);
        return;
      }
      state.settingsSection = el.dataset.section;
      // 只切换 active 类（不重建侧栏）→ 指示条平滑滑动、悬停态不闪断
      // （已在上面提前做过，这里是正常路径的收尾说明）
      // R123：① 先挂入场动画的欠条 —— 由下面"真正完成重建"的那一次 renderSettings
      //   兑现并播放（见其后的 if (pendingSwitchAnim)）。绝不在 click 里立刻播：
      //   一旦重建被推迟，动画就播在旧内容上，旧分区会半透明地"回来一下"再被
      //   整体换掉（用户报的"闪一下"）。
      pendingSwitchAnim = true;
      // R123：② 越过"自动保存在途"守卫，当场重建。
      //   不越过的话，flushSettingsSaves() 起的这次保存会把重建推迟到 POST 返回后
      //   （实测 DOM 在 +23ms 才掉包，后端忙时更久），换区变成"等网络"。
      //   安全性（2026-11-20 复核）：能走到这里说明**没有排队的补存** —— 要么这一次
      //   flush 刚刚同步读完表单才发的 POST，要么在途那次保存早已读完；两种情况下
      //   DOM 都不再被保存流程需要。新分区的字段不属于这次保存要写回的范围，
      //   不会被陈旧 state.config 覆盖。
      settingsSwitchBypass = true;
      try {
        renderSettings();
      } finally {
        settingsSwitchBypass = false;
      }
      // R123：③ 撤掉"保存返回后再补一次重建"的待重绘。
      //   重建已经在上面完成，POST 返回时 endSettingsGuard 再重建一次 = 20ms 内
      //   两次全量 innerHTML 换血（第二次还会再播一遍动画）= 又闪一下。
      settingsGuard.needRerender = false;
    });
  });
}

/** 把菜单滑动指示条对齐到当前 active 项。
 *  animate=false 用于定位；但若记住了上一次的位置（menuIndPrevTop），
 *  即使是重建后的首次定位也从旧位置滑过去 —— 否则切换时挂起的自动保存
 *  完成后会重建侧栏，指示条瞬移，滑动动画被打断。 */
let menuIndPrevTop = null;
let settingsSwitchAnim = 0;   // 分区切换内容块入场定时器（不是 Animation 句柄）

/**
 * 程序化切换设置分区（搜索直达 / 健康卡 / 其它页跳转共用）。
 * 2026-11-18 修（P2）：直接改 state.settingsSection + renderSettings() 会被
 * "自动保存在途"守卫挡下 —— 左栏已高亮新分区、右栏还停在旧分区，高亮的
 * 重试预算（约 480ms）用完就变成"搜了没反应"。
 */
function switchSettingsSection(id) {
  // 旧深链/旧状态里的 onebot 已并入 accounts，统一映射过去，避免菜单没有高亮。
  if (id === 'onebot') id = 'accounts';
  if (!id || state.settingsSection === id) return;
  flushSettingsSaves();
  // 同侧栏点击：有"排队的补存"时等它落地再重建（见 07 的 saveQueued 注释）
  if (typeof settingsSavePending === 'function' && settingsSavePending()) {
    deferSettingsSwitch(id);
    return;
  }
  applySettingsSection(id);
}

/** 真正执行分区切换（副作用：重建侧栏 + 整页表单）。 */
function applySettingsSection(id) {
  if (id === 'onebot') id = 'accounts';
  state.settingsSection = id;
  renderSettingsSidebar();
  pendingSwitchAnim = true;
  settingsSwitchBypass = true;
  try { renderSettings(); } finally { settingsSwitchBypass = false; }
  if (typeof settingsGuard !== 'undefined' && settingsGuard) settingsGuard.needRerender = false;
  // 搜索直达 / 健康卡 / open-section 可能在“自动保存在途”时被推迟到这里。
  // 目标元素只有本次重建后才存在，发一个完成事件让调用方重新尝试滚动/高亮。
  try {
    window.dispatchEvent(new CustomEvent('qa-settings-section-applied', { detail: { section: id } }));
  } catch { /* ignore */ }
}

/** 在途保存结束、补存已发出后，由 07 调用：兑现被推迟的分区切换。 */
let deferredSettingsSection = null;
let deferredSwitchTimer = null;
function cancelDeferredSwitchTimer() {
  if (deferredSwitchTimer) { clearTimeout(deferredSwitchTimer); deferredSwitchTimer = null; }
}
function deferSettingsSwitch(id) {
  deferredSettingsSection = id;
  // 兜底：配置保存的 POST 没有超时，后端若挂死，不能让"切分区"永远没反应。
  // 2.5 秒后强制切过去（此时旧分区的值仍可能丢，但总比界面死住好；
  // 正常情况几十毫秒就兑现了，这条永远轮不到）。
  cancelDeferredSwitchTimer();
  deferredSwitchTimer = setTimeout(function () {
    deferredSwitchTimer = null;
    if (deferredSettingsSection === id) runDeferredSettingsSwitch();
  }, 2500);
}
function runDeferredSettingsSwitch() {
  cancelDeferredSwitchTimer();
  const id = deferredSettingsSection;
  deferredSettingsSection = null;
  if (!id || state.settingsSection === id) return;
  // ⚠️ 2026-11-20 复审（P2）：用户已经离开设置页时不要重建隐藏的表单
  //    （会白跑一次 render + 播 240ms 动画，状态栏/轮询也会被无谓触发）。
  if (state.tab !== 'settings') return;
  applySettingsSection(id);
}

/* R123：切分区的两条新契约 ——
     settingsSwitchBypass：允许这一次 renderSettings 越过"自动保存在途"守卫。
     pendingSwitchAnim：入场动画的**欠条**，由真正完成重建的那一次 renderSettings
     兑现并播放。

   为什么必须拆开：旧写法是 click → renderSettings() → form.animate() 三连，
   而 flushSettingsSaves()（07:27）对每个登记的 flushSave 都无条件 doSave()（07:294），
   于是每次切分区都会当场起一次保存 → 守卫 pending=1 → renderSettings 被挡下并
   推迟到 POST 返回之后（实测：DOM 在 +23ms 才掉包，真机后端忙时更长）。
   动画不等它：从 +0ms 起就在**旧分区**上把不透明度从 0 拉起来，旧内容以
   20%~50% 的半透明态回来一下、再被整体换掉 —— 用户眼里就是"闪一下"。
   现在：动画挂在"新建完成的那一刻"，谁建谁播；同时不再依赖网络往返。 */
let settingsSwitchBypass = false;
let pendingSwitchAnim = false;

/** 分区切换的入场过渡：Web Animations API，播完自动释放（不留合成层）。
 *  R107：从「单段淡入上移 7px」升级成 PCL2 MyPageRight 式**两段式弹出** ——
 *   0→62% 走 --ease-out-quart（OutFluent）快速到位，62%→100% 走 --ease-spring
 *   （OutBack）轻微过冲收尾。与 .view.active 的 pageIn、弹窗的 popIn 同一套手感。
 *  ⚠️ R127（2026-10-15 用户报「设置页动画有点卡顿」）：**去掉 scale**。
 *     本窗口 disableHardwareAcceleration() + --disable-gpu（electron/main.js:25/68），
 *     一切绘制走 CPU 光栅化。transform 的 translateY / opacity 提层后只搬层、
 *     不重画，软件渲染下也便宜；而 **scale 是唯一会迫使合成器每帧重光栅化**
 *     整个 #settings-form 的属性（工具页 = 30 张 tool-card、几百个节点），
 *     320ms 动画大面积掉帧 —— 用户看到的"卡顿"就是它。「被放下来」的到位感
 *     由 translateY + 两段 easing 保留（12px 仍比 pageIn 的 4px 强一个量级，
 *     不会和卡片阶梯打架），过冲收尾的"弹"由 translateY(-2px) 继承，
 *     只去掉缩放这一项。时长 320→240ms，少一帧是一帧。
 *  ⚠️ 卡片阶梯现在只在第一次渲染播放；切分区不再叠加。
 *  ⚠️ 2026-12-06 晚：整块 opacity 在软件渲染下同样贵（每帧混合整个表单），
 *     改为只做 10px translateY，内容首帧即完全可见；reduce 下直接不播。
 *  ⚠️ 连点多个分区时先 cancel 上一条，避免两条动画叠着跑。 */
function playSwitchAnim() {
  const form = $('#settings-form');
  if (!form) return;
  const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches === true;
  if (reduce) return;
  // 2026-12-07：不再平移整个 #settings-form。整块 4px 位移在软件渲染下
  // 仍会被看成“右边跳一下”；改为只让本次分区里的 .set-card 淡入上移，
  // 标题栏和表单外框保持不动。动画类只挂在当前这批卡片上，后续保存 / SSE
  // 重建出的新卡片不会重新播一遍。
  const cards = Array.prototype.slice.call(form.children)
    .filter(function (el) { return el.classList && el.classList.contains('set-card'); })
    .slice(0, 6);
  cards.forEach(function (card, i) {
    card.classList.remove('qa-sec-card-in');
    card.style.animationDelay = (i * 18) + 'ms';
    card.classList.add('qa-sec-card-in');
  });
  clearTimeout(settingsSwitchAnim);
  settingsSwitchAnim = setTimeout(function () {
    cards.forEach(function (card) {
      card.classList.remove('qa-sec-card-in');
      card.style.animationDelay = '';
    });
    settingsSwitchAnim = 0;
  }, 400);
}
/* ── 侧栏入场（对齐 PCL CE MyPageLeft / MyListItem）─────────────────
   进入设置页时，左栏不是整块淡入，而是从左侧 -25px 处一项接一项“弹”进来：
   位移 340ms 一条连续缓动（收尾轻微过冲），淡入单独 130ms；每项错开约
   22ms。比 PCL CE 原版的两段式更连贯，软件光栅化下不会在 -20px 处“停一下”。
   只在「切到设置页」后的 800ms 内播放；loadSettings 的两次渲染会按已过去时间
   续播（负 delay 从当前进度接上），保存回包 / SSE 的后续重建不再重播，避免一直闪。
   ⚠️ 用 WAAPI 逐元素播放，而不是给容器加 CSS 动画类：renderSettingsSidebar 会
     反复重建 innerHTML，CSS 动画类会跟着新节点重播；WAAPI 随旧节点销毁即止。 */
let settingsSideEnterAt = 0;
function beginSettingsSideEnter() { settingsSideEnterAt = performance.now(); }

/** 通用「左栏逐项入场」：PCL CE MyPageLeft 的两段式滑入。
 *  container 里匹配 selector 的节点从 -25px 处依次弹进来；opts.elapsed 用于
 *  重建后按已过去时间续播（负 delay），避免 innerHTML 重绘把动画从头再来。
 *  只动 transform / opacity，动画结束即 cancel，不留下常驻合成层。 */
function qaSideCascade(container, selector, opts) {
  if (!container) return;
  const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches === true;
  if (reduce) return;
  const o = opts || {};
  const base = Math.max(0, o.elapsed || 0);
  const step = o.step || 22;
  const cap = o.maxDelay || 160;
  const limit = o.limit || 40;
  const items = container.querySelectorAll(selector);
  items.forEach((el, i) => {
    if (i >= limit) return;
    try {
      const delay = Math.min(i * step, cap) - base;
      // 已经播完的项不再补播（延迟比整段动画还早 = 早该到位了）。
      if (delay < -340) return;
      // 位移和淡入分开：位移用一条连续的缓动 + 轻微过冲，避免两段式在
      // -20px 处“停一下”被看成卡顿；淡入单独 130ms，先让人看见。
      // 2026-12-09 审查修复：给两段动画都打上 __qaKeep。
      //   15-chat-chrome 的 settleEntranceAnimations 会 finish() 掉 root 子树里所有
      //   非 CSSTransition、非无限循环的在播动画 —— 左栏级联在这里没有任何保护，
      //   右栏一旦重建（切聊天对象 / 切存档记忆页）就会把它瞬间推到终态，
      //   观感是"动画播到一半被砍掉"。
      const slide = el.animate(
        [{ transform: 'translateX(-25px)' }, { transform: 'none' }],
        { duration: 340, delay: delay, easing: 'cubic-bezier(.22, 1.16, .36, 1)', fill: 'backwards' }
      );
      // 2026-12-09 晚：淡入**保留原来的 0 → 1 逐项弹出**。
      //   中途试过从 .62 起步来消除“左栏先空白”的观感，但用户反馈弹出感被削平了
      //   —— 真正造成闪烁 / 上跳的是右栏整块淡入和整页 6px 位移（已单独删除），
      //   左栏这里恢复原参数，保留逐项错峰的“啪、啪、啪”手感。
      //   如果以后还觉得空白帧明显，优先缩短 delay/时长，不要抬 opacity 起点。
      const fade = el.animate(
        [{ opacity: 0 }, { opacity: 1 }],
        { duration: 130, delay: delay, easing: 'cubic-bezier(.33, 1, .68, 1)', fill: 'backwards' }
      );
      slide.__qaKeep = true;
      fade.__qaKeep = true;
      // 播完释放合成层；被重建提前移除时它们会自行取消。
      slide.addEventListener('finish', () => { try { slide.cancel(); } catch { /* 已销毁 */ } }, { once: true });
      fade.addEventListener('finish', () => { try { fade.cancel(); } catch { /* 已销毁 */ } }, { once: true });
    } catch { /* WAAPI 不可用时保持静态 */ }
  });
}

function animateSettingsSidebarIn(sidebar, elapsed) {
  qaSideCascade(sidebar, '.settings-runstate, .settings-menu-item, .settings-quick', { elapsed });
}

function moveMenuInd(sidebar, animate) {
  const ind = sidebar.querySelector('.settings-menu-ind');
  const act = sidebar.querySelector('.settings-menu-item.active');
  if (!ind) return;
  if (!act) { ind.style.opacity = '0'; menuIndPrevTop = null; return; }
  ind.style.opacity = '1';
  // r101：蓝条与「二级导航」的 .sn-bar 同款 —— 上下各内缩 6px（36 - 12 = 24）。
  // ⚠️ 位置用 transform: translateY() 而不是 top：软件渲染下 top 过渡每帧触发布局，
  //    transform 只走合成。高度对所有菜单项相同，直接写 height，不做过渡。
  const IND_IN = 6;
  const y = act.offsetTop + IND_IN;
  const h = Math.max(0, act.offsetHeight - IND_IN * 2);
  ind.style.height = h + 'px';
  const slide = menuIndPrevTop != null && Math.abs(menuIndPrevTop - y) > 2;
  if (slide) {
    ind.classList.add('no-anim');
    ind.style.transform = 'translateY(' + menuIndPrevTop + 'px)';
    void ind.offsetHeight;   // 强制回流：让起点先生效，再开过渡
    ind.classList.remove('no-anim');
  }
  ind.style.transform = 'translateY(' + y + 'px)';
  menuIndPrevTop = y;
}

function renderSettings() {
  // 渲染守卫：自动保存进行中（表单正在被读取 / state.config 即将被覆盖）时
  // 不允许重建表单 DOM —— 会吹掉用户正在输入的未保存内容。
  // 拦下的请求由 endSettingsGuard() 在保存完成后补放。
  // ⚠️ R123：切分区**越过**守卫（settingsSwitchBypass）—— 见菜单项 click 处理里的
  //   说明。那是一次用户主动的全量换区，保存要读的值已被 flushSettingsSaves()
  //   读走并发出请求，重建不会丢数据；而落在守卫后面会把重建推迟到 POST 返回
  //   之后（真机 20~300ms），入场动画却已经播在旧内容上 = 用户看到的"闪一下"。
  if (settingsGuard.pending > 0 && !settingsSwitchBypass) {
    settingsGuard.needRerender = true;
    return;
  }
  // 焦点保护（2026-09-19 修"文本框偶发点不进/失焦"）：守卫只护住"保存进行中"的
  // 窗口，但守卫之外仍有一批异步重渲染（群名补底 / 视觉扫描完成 / 技能开关保存 /
  // 守卫补放的延迟渲染）会在用户打字途中重建 innerHTML —— 焦点、光标位置、
  // 未落盘的输入值全部被吹掉。这里在重建前后做"焦点与选区快照恢复"：
  //   ① 记下正在聚焦的输入框 id + 光标位置 + 当前值；
  //   ② 重建后按 id 找回元素，把值写回（渲染用的是 state.config，可能还没
  //      带上防抖窗口内的输入），恢复焦点与光标。
  //   ⚠️ 曾用 id 作唯一身份 —— 但**没有 id 的输入框**（如 `05-memory-settings.js:705`
  //      的批量价格 `.bp-in/.bp-out/.bp-cached`）会走 `querySelector('#')`，
  //      抛 SyntaxError 后被下面的 try/catch 静默吞掉，焦点再也找不回来。
  //      R75 改成 id 优先 + **DOM 路径兜底**：路径是索引序列，与 id 无关。
  const box = $('#settings-form');
  // 切分区时不要沿用上一个分区的滚动位置：单页内部重渲染（保存 / SSE）继续
  // 保留滚动；只有 settingsSection 真的变了才回顶。
  const curSec = (typeof state !== 'undefined' && state.settingsSection) || 'api';
  const prevSec = box.dataset.settingsSec || '';
  const sectionChanged = !!prevSec && prevSec !== curSec;
  // 2026-12-06（P1）：远端配置更新/409 触发 reload 时，不能把旧焦点框的
  // 旧值再恢复回新表单；由 07 在 loadSettings 前设置，本次渲染消费一次。
  const suppressFocusRestore = window.__qaSettingsFreshRender === true;
  if (suppressFocusRestore) window.__qaSettingsFreshRender = false;
  // 2026-10-23 修复：整页重建会丢滚动位置（焦点恢复用的是 preventScroll，不做补偿）。
  // 长页面（「工具与技能」30 张卡）滚到中部时，任何一次异步补渲染 —— 保存完成、
  // loadSettings 慢路径、技能开关、群名补底 —— 都会把用户弹回顶部。
  // 这里通用地找最近的滚动祖先（.settings-pane 或外层），重建后写回。
  const scroller = (() => {
    let n = box;
    while (n && n !== document.body) {
      const oy = getComputedStyle(n).overflowY;
      if (oy === 'auto' || oy === 'scroll') return n;
      n = n.parentElement;
    }
    return null;
  })();
  const prevScrollTop = sectionChanged ? 0 : (scroller ? scroller.scrollTop : 0);
  const pathOf = (el, root) => {
    const parts = [];
    let n = el;
    while (n && n !== root) {
      const p = n.parentElement;
      if (!p) return null;
      parts.push([...p.children].indexOf(n));
      n = p;
    }
    return parts.reverse().join('/');
  };
  const byPath = (root, path) => {
    let n = root;
    for (const seg of String(path).split('/')) {
      if (!n) return null;
      n = n.children[Number(seg)] || null;
    }
    return n;
  };
  const focusSnap = (() => {
    if (suppressFocusRestore) return null;
    const el = document.activeElement;
    if (!box || !el || el.tagName !== 'TEXTAREA' && el.tagName !== 'INPUT') return null;
    if (el.type === 'checkbox' || el.type === 'radio' || !box.contains(el)) return null;
    return {
      id: el.id,
      path: pathOf(el, box),
      tag: el.tagName,
      selStart: el.selectionStart ?? null,
      selEnd: el.selectionEnd ?? null,
      value: el.value
    };
  })();
  const c = state.config;
  // 组字中不清场（R75）：输入法正在组字时重建 DOM 会**连同组字状态一起炸掉**，
  // 用户看到的就是"中文打到一半没反应"。延到上屏/取消后再补一次重绘。
  const composingEl = document.activeElement;
  // __composePending 防止组字期间反复被调用时挂上一串 once 监听（结束会连着重绘 N 次）
  if (composingEl && composingEl.isComposing && box?.contains(composingEl)) {
    if (renderSettings.__composePending) return;
    renderSettings.__composePending = true;
    composingEl.addEventListener('compositionend', () => {
      renderSettings.__composePending = false;
      renderSettings();
    }, { once: true });
    return;
  }
  // 切分区时侧栏已经在 click / applySettingsSection 里更新过 active 与指示条：
  // 这里不能再重建，否则刚起头的 180ms 滑动会被新 DOM 打断成一帧瞬移。
  if (!settingsSwitchBypass) renderSettingsSidebar();
  // 2026-10-23：预览演示模式下 POST /api/config 被 00-preview.js 拦截（不落真实后端），
  // 但保存反馈仍显示「✓ 已保存」—— 用户改半天，退出演示模式后全部消失。显式告知。
  const previewBanner = (typeof state !== 'undefined' && state.preview)
    ? '<div class="hint" style="margin:0 0 10px;color:var(--orange)">⚠️ 预览演示模式：这里的改动不会保存到真实配置。</div>'
    : '';
  // 2026-10-23：只在「首次渲染 / 切分区」时播卡片阶梯（CSS 见 .settings-pane.anim-stagger）。
  // 保存完成后的补渲染、loadSettings 慢路径、SSE 引发的重建都不再重播 ——
  // 此前是无条件播，用户每改一个开关，整页卡片就重新淡入一次。
  // 2026-12-06 晚：阶梯只在**第一次**渲染设置页时播。切分区已经有整块 10px 位移，
  // 再叠每张卡片的 opacity 阶梯，在软件渲染下会同时混合十几层，反而顿。
  const playStagger = !box.dataset.staggerPlayed;
  box.dataset.staggerPlayed = '1';
  box.classList.toggle('anim-stagger', !!playStagger);
  // 2026-12-06（P2）：loadSettings 慢路径/远端刷新会重建整页，旧实现只恢复
  // 当前焦点字段；其它正在防抖窗口里的输入会被清空并随后落旧值。这里按
  // 07 记录的"脏字段"逐个保存/恢复值（不派发事件，避免二次保存）。
  const dirtyRestore = (() => {
    const map = window.__qaSettingsDirty;
    if (!map || typeof map.forEach !== 'function' || !map.size) return [];
    const out = [];
    map.forEach((meta, sel) => {
      let el = null;
      try { el = box.querySelector(sel); } catch { el = null; }
      if (el) out.push({ sel, meta });
    });
    return out;
  })();
  box.innerHTML = `
    ${setPageHeadHtml()}${previewBanner}${renderSettingsSection(c)}`;
  box.dataset.settingsSec = curSec;
  bindSettingsEvents(c);
  for (const { sel, meta } of dirtyRestore) {
    let el = null;
    try { el = box.querySelector(sel); } catch { el = null; }
    if (!el || !meta) continue;
    if (el.type === 'checkbox' || el.type === 'radio') el.checked = meta.checked === true;
    else if (el.type !== 'file') el.value = String(meta.value ?? '');
  }
  // 记录本次 DOM 对应的服务端世代号；doSave 在写入前用它识别"表单已过期"。
  window.__settingsFormRev = Number(state.configRev) || 0;
  // R123：分区切换的入场动画在这里播 —— 内容刚落到新分区的 DOM 上，动画覆盖的
  // 必然是新内容（旧写法在 click 里紧跟 renderSettings() 之后播，重建被守卫推迟
  // 时就会播在旧内容上 = 旧分区半透明地回来一下再被换掉）。
  if (pendingSwitchAnim) { pendingSwitchAnim = false; playSwitchAnim(); }
  if (focusSnap) {
    // id 优先（快），路径兜底（覆盖无 id 的输入框）——两者都失效时才放弃 + 取证。
    let back = null;
    if (focusSnap.id) {
      try { back = box.querySelector('#' + CSS.escape(focusSnap.id)); } catch { back = null; }
    }
    if (!back && focusSnap.path) back = byPath(box, focusSnap.path);
    if (back && (back.tagName === 'INPUT' || back.tagName === 'TEXTAREA')) {
      try {
        back.value = focusSnap.value;   // 覆盖渲染值：防抖窗口内的输入不被回滚
        if (focusSnap.selStart != null) back.setSelectionRange(focusSnap.selStart, focusSnap.selEnd ?? focusSnap.selStart);
        back.focus({ preventScroll: true });
      } catch { /* 恢复失败不致命 */ }
    } else if (back === null) {
      // level 3 = error → 主进程 R71 的 console-message 监听会落盘（打包版也能取证）
      console.error(`[焦点恢复失败] id=${JSON.stringify(focusSnap.id)} path=${focusSnap.path} tag=${focusSnap.tag}`);
    }
  }
  // 2026-10-23：滚动位置写回（与上面的 prevScrollTop 配对）。
  // 2026-12-07：切分区（settingsSection 变了）时不沿用旧位置，直接回顶；
  // 同分区内的保存 / SSE 重渲染才保留滚动。
  if (scroller) {
    if (sectionChanged) scroller.scrollTop = 0;
    else if (prevScrollTop > 0) scroller.scrollTop = prevScrollTop;
  }
  // 群名补底（一次性）：分群按钮/活跃设置下拉第一次渲染时 state.chats 可能还没到
  // （switchTab 只在列表为空时才拉）。这里发现为空就补拉，到达后重渲染一次。
  if (!(state.chats || []).length && !renderSettings.__chatsFetch) {
    renderSettings.__chatsFetch = true;
    api('/api/chats').then((d) => {
      if ((d.chats || []).length && state.tab === 'settings') renderSettings();
    }).catch(() => {}).finally(() => { renderSettings.__chatsFetch = false; });
  }
}

// r107：已移除「设置 → 扩展」分区（含 extRowHtml / renderExtensionsSection /
// setExtModuleEnabled / bindExtensionsEvents）。技能 / 插件的全局启用开关改由
// 「会话设置 → 扩展 → 技能 / 插件」承载（renderModulePage compact 模式），避免
// 两处重复管理同一份数据。下载页只负责装新的（市场）。

function renderSettingsSection(c) {
  const sec = state.settingsSection || 'api';
  // 合并页 = 两个渲染函数直接字符串拼接（各自内部逻辑一行未动），
  // 各段自带的 <h3> 分组标题照常渲染，长页里仍能看出"这一段是什么"。
  // 2026-09-21 重排「模型与搜索」：按使用习惯分三组、组间用虚线分隔 ——
  //   ① 模型（主模型 → 备选模型）② 搜索（搜索服务 → 添加自定义服务[折叠]）③ 成本（成本核算 → 前缀缓存）
  // 原先的顺序是 模型 → 备选 → 成本 → 缓存 → 搜索 → 添加搜索，主题来回横跳，
  // 且「当前模型单价」卡被"前缀缓存"截断、成了无标题孤儿块。
  const sections = {
    api: () => renderApiSection(c) + renderSearchSection(c) + renderModelCostSection(c),
    persona: () => renderPersonaSection(c) + renderMemorySettingsSection(c),
    allow: () => renderAllowSection(c) + renderChatSection(c),
    desktop: () => renderOnebotSection(c) + renderDesktopSection(c),   // 兼容别名 → 旧 state 恢复
    onebot: () => renderOnebotSection(c),
    accounts: () => {
      const list = typeof window.qaRenderAccountsSection === 'function'
        ? window.qaRenderAccountsSection()
        : '<h3 id="settings-accounts">账号管理</h3><div class="acc-manage-tip">账号管理只在桌面版可用。</div>';
      // 连接 QQ 是“当前账号”的属性：并到账号页后，切到哪个账号就配置哪个。
      // 这里只追加一次 renderOnebotSection，不复制表单，id 不会重复。
      return list + renderOnebotSection(c);
    },
    app: () => renderDesktopSection(c),
    tools: () => renderToolsSection(c)
  };
  const render = sections[sec] || sections.api;
  const raw = render();
  // ⚠️「工具与技能」的 h3 嵌在 .module-split-left 里（不是顶层），字符串切分会切碎标签 → 跳过。
  return sec === 'tools' ? raw : settingsCards(raw);
}

/* ── 「设置」页头 + 全局/会话分工提示条（照原型 v2 的 .page-head + .bs-hint）──
   ⚠️ 必须容忍「被借走」：全屏「会话设置」页会把 #settings-form 整体 appendChild 到
      #bp-setup-scroll（14-chrome.js:238），那时这块必须消失 —— 显隐交给 style.css 的
      `#view-settings > #settings-form .set-page`，不靠 JS 判断当前宿主是谁。 */
function setPageHeadHtml() {
  // 2026-10-18：长提示默认完整显示，点「知道了」后收成一行（记住选择）。
  // 老用户天天进设置，两行提示每次都在眼前，属于纯噪音；新用户第一次仍看全。
  let hintClosed = false;
  try { hintClosed = localStorage.getItem('qa.settingsHintClosed') === '1'; } catch { /* 隐私模式 */ }
  // 多账号后不能再写“全局设置”：这些只作用于当前窗口所属账号，
  // 只是对该账号的所有会话生效。页头直接写清楚是谁的设置。
  const self = state.status?.onebot?.self || {};
  const desktopLabel = typeof window.qaCurrentAccountLabel === 'function'
    ? String(window.qaCurrentAccountLabel() || '').trim() : '';
  const accountLabel = desktopLabel || String(self.nickname || self.userId || '').trim();
  const scopeText = accountLabel ? `当前账号：${accountLabel}` : '当前账号设置';
  const hintHtml = hintClosed
    ? `<div class="set-hint set-hint--mini">
        <svg class="set-hint-ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 8h.01M11 12h1v5h1M3 12a9 9 0 1 0 18 0 9 9 0 0 0-18 0" stroke-linecap="round" stroke-linejoin="round"/></svg>
        <span><b>当前账号设置</b>：只对这个账号的会话生效；切号用左上角头像。</span>
        <button class="set-hint-x" type="button" id="set-hint-open" title="展开完整说明">展开</button>
      </div>`
    : `<div class="set-hint">
        <svg class="set-hint-ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 8h.01M11 12h1v5h1M3 12a9 9 0 1 0 18 0 9 9 0 0 0-18 0" stroke-linecap="round" stroke-linejoin="round"/></svg>
        <span>这些是<b>当前账号</b>的设置，对<b>这个账号</b>的所有会话生效；切换账号用左上角头像或「设置 → 账号」。想针对某个 QQ 群 / 私聊单独配置（人设覆盖、响应规则、成员屏蔽…），用左下角「<b>会话设置</b>」。</span>
        <button class="set-hint-x" type="button" id="set-hint-close" title="以后收成一行">知道了</button>
      </div>`;
  // 就绪度体检卡（2026-10-19 复活）：r84 移除首启强制跳设置页后，"没填接口地址 /
  // 模型 / 白名单"在界面上只剩顶栏就绪圆点的 hover 提示，新用户没有任何主动文案
  // 告诉他缺什么、去哪填。体检卡的按钮绑定（.hc-fix-btn / #test-api-btn）一直在
  // bindSettingsEvents 里活着，缺的只是渲染调用 —— 挂回页头即整链复活。
  // 口径：只在**未就绪**时显示（就绪后老用户不该被常驻卡片打扰，r84 的教训）；
  // 用户保存配置后 renderSettings 重渲染，缺失项补齐后卡片自动消失。
  // OneBot 连接状态是渲染时刻快照（略滞后），实时口径以横幅 / 就绪圆点为准。
  const healthReady = assessReadiness(state.config, state.status).ready;
  return `
    <div class="set-page">
      <div class="set-head">
        <h2>设置</h2>
        <span class="set-head-sub">${esc(scopeText)} · 改动自动保存</span>
        <div class="set-search" role="search">
          <svg class="set-search-ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M10 4a6 6 0 1 0 3.7 10.7L20 21M10 4a6 6 0 1 1 0 12 6 6 0 0 1 0-12z" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>
          <input type="text" id="set-search-input" placeholder="搜设置…" autocomplete="off" aria-label="搜索设置项：密钥 / 账号 / 群 / 令牌 / 积极度" title="搜设置：密钥 / 账号 / 群 / 令牌 / 积极度…（直达对应分区并高亮；Esc 清空）" />
          <div class="set-search-panel" id="set-search-panel" hidden></div>
        </div>
        <span class="set-save-state" id="set-save-state" role="status" aria-live="polite"></span>
      </div>
      ${hintHtml}
      ${healthReady ? '' : renderHealthCard()}
    </div>`;
}

/* ── 设置搜索索引（2026-10-23 萌新化 P4）──────────────────────────────
   小白最大的成本是"记路径"：想改密钥要在 6 个分区里猜。这张表把高频意图
   （用户会输入的说法）映射到「分区 + 高亮目标」，点一下直达。
   写法约定：
     · keys  = 用户可能输入的说法（含口语 / 拼音首字母 / 开发者术语），全小写比对；
     · target = 跳到分区后高亮的元素 id（可空 = 只切分区）；
     · 一条可以同时命中多个分区（如「令牌」→ onebot）。
   匹配：输入串的任一字串作为子串出现在 key 里，或 key 包含输入串（防"ap"这种
   超短输入全表乱炸，至少 1 个字符即生效，但结果数交给排序：分区优先级的权重）。 */
const SETTINGS_SEARCH_INDEX = [
  { keys: ['密钥', 'api key', 'apikey', 'key', 'sk-', '接口地址', 'base url', 'baseurl', '模型', '搜索', '提供商', '服务商', '地址', 'moxing', 'miyue', 'sousuo'], label: '模型与搜索', desc: '接口地址、密钥、选模型、搜索服务、成本', section: 'api', target: 'open-model-config-btn', w: 10 },
  { keys: ['群', '白名单', '好友', '允许', '谁能', '群号', 'qq号', 'qun', 'baimingdan'], label: '谁能找它（白名单）', desc: '勾选允许的群和好友', section: 'allow', target: 'pick-groups-btn', w: 10 },
  { keys: ['qq', '连接', 'onebot', '启动', '登录', 'snowluma', '令牌', 'token', '连接密码', '一键', 'lianjie', 'qidong'], label: '连接 QQ（当前账号）', desc: '一键启动、连接地址与令牌', section: 'accounts', target: 'quick-start-btn', w: 9 },
  { keys: ['账号', '多账号', '小号', '切换账号', '添加账号', '删除账号', '改名', 'account', 'zhanghao', 'duokai', 'xiaohao'], label: '账号管理', desc: '添加 / 切换 / 启动 / 停止 / 重命名 / 移除账号', section: 'accounts', w: 10 },
  { keys: ['积极度', '活跃', '档位', '回话', '回复', '限速', '发送', '间隔', '峰谷', '高峰', '省钱', '安静', 'jijidu', 'huifu'], label: '回复积极度 · 发送与限速', desc: '什么时候接话、说多快、高峰时段更安静', section: 'allow', target: 'open-active-config-btn', w: 8 },
  { keys: ['人设', '性格', '记忆', '提示词', 'prompt', '语气', '人格', 'renge', 'jiyi'], label: '性格与记忆', desc: '机器人是谁、记不记得事', section: 'persona', w: 7 },
  { keys: ['工具', '技能', '插件', '网图', '搜图', '搜索', '能力', 'gongju', 'jineng'], label: '能力与工具', desc: '允许机器人用哪些工具', section: 'tools', w: 7 },
  // 2026-10-23 晚：壁纸页收回「外观与数据」之后，设置搜索成了它的主要发现路径。
  // 单列一条直达条目（target 指向下面那一节的 h3 锚点），而不是把「壁纸」塞进
  // 「外观与数据」的 keys —— 后者只会带用户到分区顶部，还得自己往下滚一屏。
  { keys: ['壁纸', '背景', '背景图', '小红车', '壁纸引擎', '引擎壁纸', 'bizhi', 'beijing'], label: '界面背景（本地图片 / 壁纸）', desc: '两层背景二选一：本地导入图，或 Wallpaper Engine 壁纸', section: 'app', target: 'settings-bg', w: 10 },
  { keys: ['主题', '皮肤', '外观', '界面', '应用', '数据', '重置', '备份', '更新', '小窗', '颜色', 'zhuti', 'waiguan'], label: '界面与应用', desc: '主题、桌面端、数据目录与更新（重置在底部）', section: 'app', w: 7 },
  { keys: ['屏蔽', '拉黑', '禁言', '成员', 'pingbi'], label: '屏蔽名单', desc: '谁的话当没看见', section: 'allow', target: 'blocklist-btn', w: 6 },
  { keys: ['备用模型', '备选', 'fallback', 'beiyong'], label: '备用模型', desc: '主模型失败时自动换', section: 'api', target: 'add-fallback-row-btn', w: 6 },
  { keys: ['代理', 'proxy', 'daili'], label: '网络代理', desc: '接入国外 API 时用', section: 'api', target: 'open-model-config-btn', w: 6 },
  { keys: ['自动回复', '只读', 'zidong'], label: '自动回复（快捷开关）', desc: '左侧栏「快捷开关」第一个', section: 'api', w: 5 },
  { keys: ['表情', 'sticker', 'biaoqing'], label: '表情包', desc: '在「聊天与权限」分区', section: 'allow', w: 5 },
  { keys: ['价格', '单价', '成本', 'jiage', 'chengben'], label: '成本核算与价格', desc: 'token 单价、自定义价格', section: 'api', w: 5 },

  /* 2026-11-04：补四类「重要，但字面上完全猜不到在哪」的入口。
     起因是逐个模拟用户输入，实测 19 个意图搜不到 —— 其中这四类属于
     "改它真有影响，却既没有菜单项也没有关键词"：
       · 安全开关：浏览锁定 / 内网图片 / 外链放行，只是「能力与工具」页里的一个小按钮
       · 发送与限速：弹窗里藏着思考强度、工具轮数、并发、重试，以及**发网图的执行总开关**
         （与工具列表里的 send_image 开关不是一回事）
       · 前缀缓存：在「连接模型」分区末尾，但"缓存"这个词一个 key 都没有
       · 开机自启 / 托盘：在「界面与应用」分区的「桌面端」小节里
     target 都指向真实存在的元素 id，跳转沿用既有的"切分区 + 高亮"逻辑，无新增机制。 */
  { keys: ['安全', '安全开关', '浏览锁定', '锁定', '内网', '外链', '域名白名单', 'ssrf', 'anquan', 'suoding'], label: '安全开关（浏览锁定 / 内网 / 外链）', desc: '限制工具能访问哪些域名，入口在「能力与工具」页', section: 'tools', target: 'tools-security', w: 9 },
  { keys: ['思考', '思考强度', '推理', 'reasoning', '轮数', '工具轮数', '并发', '同时处理', '重试', '温度', 'temperature', '网图', '发图', '发网图', 'sikao', 'lunshu'], label: '发送与限速 · 思考强度 / 工具轮数 / 并发 / 发网图', desc: '决定回得多快多深；「允许机器人发网图」的执行总开关也在这里', section: 'allow', target: 'open-send-config-btn', w: 9 },
  { keys: ['缓存', '前缀缓存', '命中率', 'cache', 'huancun'], label: '前缀缓存', desc: '命中率与保活，直接关系到花多少钱', section: 'api', target: 'cfg-cachewarm', w: 6 },
  { keys: ['开机', '自启', '开机启动', '托盘', '最小化', '关闭窗口', 'kaiji', 'tuopan'], label: '开机自启 / 托盘', desc: '装完设一次就基本不动的两项', section: 'app', target: 'cfg-autostart', w: 7 },
  { keys: ['控制台令牌', '控制台密码', 'server token', '访问令牌', 'token', 'lingpai'], label: '控制台访问令牌', desc: '本机脚本/浏览器调用控制台的凭据，在「界面与应用 → 桌面端」', section: 'app', target: 'cfg-console-token', w: 9 },

  /* 2026-11-04（R178）：跨页条目 —— 目标不在设置页里的功能。
     带 `goTab` 的条目由 ssGoto 走"先切页、再高亮"的分支（见 07-settings-events.js）。
     以前搜"日志"「报错」「自检」在设置里全是零结果，用户必须自己知道
     这些东西在顶部导航的「工具」里 —— 那是最典型的"知道在哪才找得到"。 */
  { keys: ['日志', '报错', '出错', '排查', 'log', 'rizhi', '看日志'], label: '运行日志', desc: '在「工具 → 连接 → 应用日志」（这里会直接跳过去并展开）', goTab: 'connection', target: 'conn-logs', w: 8 },
  { keys: ['自检', '体检', '健康', '诊断', 'doctor', 'zijian', 'tijian'], label: '自检与体检', desc: '在「工具」页：体检单、修复提案、开发工单', goTab: 'harness', w: 7 }
];

/* ── 分区内容 → 卡片（照原型 v2 的 fieldset）──
   渲染函数把每个小节写成 `<h3>标题</h3> + 内容`，并在跨大组的边界放一条
   `.settings-divider`。这里按**顶层** <h3> 把整串切成若干块、各自包进 .set-card；
   那条 divider 落在卡片末尾，而卡片本身已经把这个边界表达出来了，一并删掉。
   ⚠️ 只搬字符串，不碰任何控件的 id 与 DOM 层级 —— 06:136 的焦点恢复靠
      #settings-form 的子元素索引路径定位，中间插一层包装就会对不上。
   ⚠️ 只用于 h3 位于顶层的分区；`usage-h3`（工具页的统计小标题）不切。 */
/**
 * 设置卡片里的「?」说明（2026-10-27）。
 *
 * 每张卡只回答三件事，不重复卡片里已有的字段说明：
 *   ① 这一块是干什么的　② 改它会影响什么　③ 常见坑 / 默认该不该动
 * 键优先用 h3 的 id（settings-api 这类锚点），没有 id 的用标题原文。
 */
const SETTINGS_CARD_HELP = {
  'settings-api': {
    title: '连接模型',
    body: `<p>决定机器人用哪个 AI 思考。地址、密钥、模型三样配齐，它才能开口说话。</p>
      <p>地址要填到 <code>/v1</code> 这一级（例如 <code>https://api.deepseek.com/v1</code>）。走中转站就换成中转站的地址和密钥 —— 两边混用会直接 401。</p>
      <p>改完点「测试并保存」：它会拉模型列表、选第一个、试一次连通，失败会当场说明原因。</p>`
  },
  '备用模型（主模型失败时自动换）': {
    title: '备用模型',
    body: `<p>主模型重试后仍然失败时，按列表顺序逐个替补，全试完才报错。</p>
      <p>留空也完全能用：那就没有替补，主模型挂了会直接把失败说出来。日常不建议填太多 —— 替补越多，一次失败要等的时间越长。</p>`
  },
  '成本核算': {
    title: '成本核算',
    body: `<p>只影响界面上显示的费用数字，<b>不改变服务商实际怎么扣费</b>。</p>
      <p>内置价格表按模型 id 自动匹配。走中转站、或者服务商调过价之后，关掉它自己填单价更准 —— 否则算出来的数会跟账单对不上。</p>`
  },
  '前缀缓存': {
    title: '前缀缓存',
    body: `<p>每次新会话的第一次请求，都要为「工具清单 + 系统提示」这段固定前缀付全价。</p>
      <p>打开保活后，程序会定期用这段前缀发一次极短请求，让服务商把它留在缓存里，之后新会话的第一次调用就能命中缓存。</p>
      <p>代价是后台定期联网：单次很便宜但不是零。<b>当前默认开启</b>（可在下方随时关闭）；若不需要后台联网，请把开关关掉 —— 间隔调错反而会多花钱。</p>`
  },
  'settings-search': {
    title: '搜索服务',
    body: `<p>给机器人装上「联网搜索」和「抓网页」两个工具（<code>web_search</code> / <code>web_fetch</code>），它才能查资料、读链接。</p>
      <p>换提供方要配对应那家的密钥；Bing 网页解析不需要 Key。关掉总开关，这两个工具会从模型的工具清单里消失。</p>`
  },
  'settings-memory': {
    title: '记忆整理',
    body: `<p>决定长期记忆怎么被自动归纳：开关、多久整理一次、用哪个模型整理。</p>
      <p>整理是个「读一堆聊天再总结」的活，用便宜的小模型完全够。勾「与聊天相同的模型」最省事，但也最贵。</p>`
  },
  '人设': {
    title: '人设',
    body: `<p>决定它说话的语气、身份和分寸。人设是纯文本，<b>不改变它能做什么</b> —— 技能和插件照旧。</p>
      <p>这里改的是<b>全局人设</b>。某些会话可以单独覆盖，那种情况要在那个会话的设置里改，这一页切不动它们。</p>`
  },
  'settings-allow': {
    title: '谁能找它（白名单）',
    body: `<p>只有名单里的群和好友会被回应，<b>白名单为空时它在任何地方都不说话</b> —— 这是防误触的设计，不是坏了。</p>
      <p>加进白名单之后还要看那个群的「响应档位」：档位低时它只在被 @ 时回。</p>`
  },
  '屏蔽名单': {
    title: '屏蔽名单',
    body: `<p>这里是「永远不回应」的名单：明确不想让它掺和的人或群放进来。</p>
      <p>全局名单保存在云端、所有安装实例共享；云端暂时不可用时会退回本地缓存。群级名单只对当前实例生效。</p>`
  },
  '回复节奏': {
    title: '回复节奏',
    body: `<p>「回复积极度」决定它什么时候接话：只在被 @ 时回 / 偶尔接话 / 每条都回，也能按时间段切换。</p>
      <p>「发送与限速」是更底层的发送间隔与保护，用来防刷屏和防封号。<b>不确定就别动</b>，调激进会真的出问题。</p>`
  },
  '主动开话题': {
    title: '主动开话题',
    body: `<p>群里冷场时由它自己起个头，而不是干等人 @。</p>
      <p>三个参数：多久检查一次（上下限随机）、触发概率。概率调高会很吵，建议从 0.05 这类小值试起。</p>`
  },
  'settings-accounts': {
    title: '账号管理',
    body: `<p>每个账号使用独立的数据目录（主账号 <code>data</code>、子账号 <code>data-N</code>）、端口和协议端；人设、群白名单、记忆、聊天记录不会串。</p>
      <p>「连接 QQ」只作用于当前窗口所属账号。要配置别的账号，点对应行的「接入 QQ」，它会切到那个账号并回到本页的连接区。</p>
      <p>「移除」只是把 <code>data-N</code> 改名为 <code>data-N.removed-时间戳</code> 隔离，不会直接删除数据。移除或停止当前账号会回到主账号。</p>`
  },
  'settings-onebot': {
    title: '连接 QQ（启动与登录）',
    body: `<p>「一键启动」只负责启动<b>当前账号用的那个 QQ</b>。协议端（SnowLuma 或 NapCat）要你自己装、自己启动；多开时每个账号必须用独立的 OneBot 端口，不能共用。</p>
      <p>账号管理页会显示本账号建议的 WS / HTTP / WebUI 端口；多开优先用 NapCat，SnowLuma 需要逐个改 OneBot 端口。</p>
      <p>⚠️ 用专用小号。机器人会以这个号的身份在群里发言，用日常号等于把它交出去。</p>`
  },
  'QQ 来源': {
    title: 'QQ 来源',
    body: `<p>优先用你电脑里已经装好的 QQ —— 检测到就自动用它，不需要任何额外安装。</p>
      <p>下面的「装独立副本」是给想要彻底隔离的人准备的可选项，不装也完全能用。</p>`
  },
  '连接': {
    title: '连接（协议端地址）',
    body: `<p>这是协议端的 OneBot v11 正向 WS 地址，默认 <code>ws://127.0.0.1:3001</code>。</p>
      <p>只有你自己改过协议端端口才需要动这里。地址写错的表现是「一直连不上」，不是「不回话」。</p>`
  },
  '界面': {
    title: '界面',
    body: `<p>主题、徽标显示、预览演示模式、刷新间隔 —— 都是显示层设置，<b>不影响机器人行为</b>。</p>
      <p>「预览演示模式」用模拟数据展示消息和用量页，适合截图或演示，不会碰真实数据。</p>`
  },
  '外观个性化': {
    title: '外观个性化',
    body: `<p>强调色、底色、不透明度、字体大小与背景图，纯外观，不改变任何功能。</p>
      <p>调歪了点「恢复默认」即可，这些值都只存在本地配置里。</p>`
  },
  'settings-bg': {
    title: '界面背景',
    body: `<p>给窗口换背景图或背景视频，纯装饰。</p>
      <p>视频背景会明显吃显卡和电 —— 机器发热或风扇起飞时，先把它关掉再排查别的原因。</p>`
  },
  '桌面端': {
    title: '桌面端',
    body: `<p>开机自启、托盘常驻、关闭主窗口时是退出还是缩到托盘。</p>
      <p>⚠️ 注意：只关窗口不等于退出程序 —— 托盘里还在跑，机器人在群里照样说话。账号窗口的关闭按钮是“回到主账号”，不是退出。</p>`
  },
  '数据管理': {
    title: '数据管理',
    body: `<p>所有用户数据（配置、聊天记录、长期记忆、表情包）都在这个目录里，建议定期整份复制备份。</p>
      <p>下面的危险区会<b>真的删除且不可恢复</b>。动手前先点「打开文件夹」，把整个 data/ 目录复制一份。</p>`
  },
  '版本更新': {
    title: '版本更新',
    body: `<p>检查线上有没有新版本，以及更新日志在哪看。</p>
      <p>更新不会动你的配置和数据 —— 它们都在数据目录里，跟程序目录分开。</p>`
  }
};

/** 渲染时把「这次真正挂上按钮的卡」登记进来，点击时按 key 取正文。 */
const SETTINGS_HELP_LIVE = new Map();

function openSettingsCardHelp(key) {
  const help = SETTINGS_HELP_LIVE.get(key);
  if (!help) return;
  const { body } = openHelpModalShell(help.title);
  body.innerHTML = help.body;
}

// 卡片「?」的点击：document 级委托一次就够（卡片会随分区重渲染，逐个绑会重复）。
document.addEventListener('click', (e) => {
  const btn = e.target && e.target.closest ? e.target.closest('[data-card-help]') : null;
  if (!btn) return;
  e.preventDefault();
  openSettingsCardHelp(btn.dataset.cardHelp);
});

function settingsCards(html) {
  // 前面垫一个换行：如果字符串正好以 <h3> 开头，split 不会在 0 位置切出
  // 空串，整段会被 parts.shift() 当 lead 吞掉，第一张卡就丢了外壳。
  const parts = (`\n${html}`).split(/(?=<h3(?![^>]*usage-h3)(?:\s|>))/);
  const lead = parts.shift() || '';
  const cards = parts.map((p) => {
    let out = p;
    const m = p.match(/^<h3([^>]*)>([\s\S]*?)<\/h3>/);
    if (m) {
      const idMatch = m[1].match(/id="([^"]+)"/);
      const title = m[2].replace(/<[^>]+>/g, '').trim();
      // id 优先；没有 id 的卡（成本核算 / 前缀缓存…）用标题前缀匹配，
      // 因为标题里可能带 <b> / 动态片段，渲染后不总是与键完全相等。
      const key = idMatch ? idMatch[1] : Object.keys(SETTINGS_CARD_HELP).find((k) => title.startsWith(k));
      const help = key ? SETTINGS_CARD_HELP[key] : null;
      if (help) {
        SETTINGS_HELP_LIVE.set(key, help);
        const btn = `<button class="h3-help" type="button" data-card-help="${esc(key)}"`
          + ` aria-label="说明：${esc(help.title)}" title="这一块是干什么的">?</button>`;
        // 标题文字包进 .h3-t：h3 变成 flex 之后，文字与按钮才是两个真正的 flex 项，
        // 才能用 align-items:center 精确对齐（见 style.css 里那段的说明）。
        out = `<h3${m[1]}><span class="h3-t">${m[2]}</span>${btn}</h3>` + p.slice(m[0].length);
      }
    }
    return `<section class="set-card">${out.replace(/<div class="settings-divider"><\/div>\s*$/, '').trim()}</section>`;
  });
  return lead + cards.join('');
}
function renderApiSection(c) {
  const currentProvider = (state.providers || []).find((p) => p.id === c.api.provider);
  const currentModelDisplay = (currentProvider?.modelNames || {})[c.api.model] || c.api.model;
  // 专用模型的显示名：跨提供商选择时也能读出目录名（找不到就显示裸 id）
  const displayOf = (modelId) => {
    const m = String(modelId || '').trim();
    if (!m) return '';
    for (const p of (state.providers || [])) {
      if ((p.modelNames || {})[m]) return `${p.modelNames[m]}`;
    }
    return m;
  };
  const visionModelDisplay = displayOf(c.api.visionModel);
  const videoModelDisplay = displayOf(c.api.videoModel);
  // 2026-10-23 萌新化 P1：按"是否已配好模型"分叉渲染。
  //   · 未配置（新人第一次进来）→ 整张卡只有两个输入框 + 一个按钮，不再把
  //     「模型配置 / 模型管理 / 添加提供商 / 模型目录 / 批量价格」5 个入口一次摊开；
  //   · 已配置 → 原有结构一行不改（两按钮 + provider-hint 摘要 + 备用模型区块）。
  // 口径与 assessReadiness / 侧栏就绪标一致：地址 + 模型都有了才算"已连接"。
  const readyModel = !!String(c.api?.baseUrl || '').trim() && !!String(c.api?.model || '').trim();
  // ⚠️ 三个 hidden input 两个态都必须渲染：saveConfig 读它们带出
  //    model/provider/baseUrl（08-modals.js:2343-2345）。val() 的兜底虽也是旧值，
  //    但字段与改版前完全一致更稳（合并保存时不丢模型身份）。
  const hiddenIds = `
      <input type="hidden" id="cfg-provider" value="${esc(c.api.provider || '')}" />
      <input type="hidden" id="cfg-model" value="${esc(c.api.model || '')}" />
      <input type="hidden" id="cfg-baseurl-value" value="${esc(c.api.baseUrl)}" />`;
  if (!readyModel) {
    // ── 未配置：新手引导卡（两输入框 + 一次点击） ──
    // 「我有多家服务商」按钮复用 open-model-manage-btn 这个 id：行为本就是打开
    // 模型管理（添加提供商/多 Key 场景），健康卡「去设置」的高亮逻辑也自动落到它。
    return `
    <h3 id="settings-api">连接模型</h3>
    <div class="set-guide">
      <div class="sg-head"><span class="sg-step">第 1 步</span><span class="sg-title">把机器人连上一个 AI 模型</span></div>
      <p class="sg-sub">只需要两样东西，都在你买模型服务的网站上：<b>接口地址</b>和<b>密钥</b>。填完点「测试并保存」—— 拉模型列表、选第一个、试连通，都自动完成。</p>
      <div class="field">
        <label for="fg-baseurl">接口地址（Base URL，必填）</label>
        <input type="text" id="fg-baseurl" required aria-required="true" aria-describedby="fg-baseurl-hint" placeholder="例如 https://api.deepseek.com/v1" autocomplete="off" />
        <div class="hint" id="fg-baseurl-hint">服务商给你的网址，一般以 <code>/v1</code> 结尾。用 DeepSeek 官方就是 <code>https://api.deepseek.com/v1</code>。</div>
      </div>
      <div class="field">
        <label for="fg-apikey">密钥（API Key，必填）</label>
        <div class="sg-keyrow">
          <input type="password" id="fg-apikey" required aria-required="true" aria-describedby="fg-apikey-hint" placeholder="sk- 开头的那一串" autocomplete="new-password" />
          <button class="btn btn-small" type="button" id="fg-key-toggle">显示</button>
        </div>
        <div class="hint" id="fg-apikey-hint">在服务商网站的「API Keys / 密钥管理」页创建。只保存在你自己电脑上，不发往任何别处。</div>
      </div>
      <div class="sg-actions">
        <button class="btn btn-primary" type="button" id="fg-start">测试并保存</button>
        <button class="btn" type="button" id="open-model-manage-btn">我有多家服务商 / 手动添加</button>
      </div>
      <div class="hint sg-result" id="fg-result" role="status" aria-live="polite"></div>
      ${hiddenIds}
    </div>
    <div class="settings-divider"></div>`;
  }
  // 首次配置向导的连通性测试结果（runFirstTimeGuide 写入 state.__modelTestNote）。
  // 为什么不直接 setHintText：loadSettings 的慢路径还会再渲染一次，写在 DOM 上的
  // 文案会被冲掉；放 state 里让渲染函数读，重渲染天然带上，刷新页面后消失也合理
  // （一次性反馈，不持久化）。model 比对保证"换了模型旧结果不残留"。
  const note = state.__modelTestNote;
  const testNote = (note && note.model === String(c.api?.model || '').trim())
    ? `<div class="hint" style="margin-top:4px;color:${note.ok ? 'var(--ok, #2fa55c)' : 'var(--orange)'}">${esc(note.text)}</div>`
    : '';
  return `
    <h3 id="settings-api">连接模型</h3>
    <div class="field">
      <div style="display:flex;gap:8px;flex-wrap:wrap">
        <button class="btn" id="open-model-config-btn">⚙ 模型与密钥</button>
        <button class="btn" id="open-model-manage-btn">🗂 管理服务商</button>
      </div>
      <div class="hint" id="provider-hint" style="margin-top:6px">${currentProvider ? `当前：${esc(currentProvider.displayName)} · ${esc(c.api.model || '未选模型')} @ ${esc(currentProvider.baseURL)}${currentProvider.hasKey ? ' · 已保存密钥（不显示）' : ' · 未保存密钥'}` : '尚未选择模型'}</div>
      ${testNote}
      <div class="hint" id="model-vision-hint" style="margin-top:6px"></div>
      ${hiddenIds}
    </div>

    <h3>备用模型（主模型失败时自动换）</h3>
    <div class="hint" style="margin-bottom:6px">主模型重试后仍失败时，按顺序逐个试这些模型，直到成功。一般不填也没问题。</div>
    <div id="fallback-model-rows"></div>
    <div style="display:flex;gap:8px;margin-top:6px">
      <button class="btn btn-small" id="add-fallback-row-btn">＋ 添加备用模型</button>
    </div>
    <div class="settings-divider"></div>`;
}

/* ── 「账」这一组（渲染顺序排在最后）──
   为什么把成本核算 / 当前单价 / 批量编辑 / 前缀缓存放在一起、且排在搜索之后：
     1) 原先「当前模型单价」卡片和「批量自定义价格编辑」被「前缀缓存」隔开，
        成了**没有标题的孤儿块**（挂在"前缀缓存"名下），成本信息被切成两半；
     2) 按使用习惯：先配"机器人靠什么思考 / 靠什么查资料"（模型组 → 搜索组），
        配完才关心"花多少钱"（成本组）。价格/缓存都是低频查看项，压到最后。
   id 一个没改，saveConfig 与各处绑定照旧按 id 取值。 */
function renderModelCostSection(c) {
  return `
    <h3>成本核算</h3>

    <div class="checkbox-row"><input type="checkbox" class="sw" id="cfg-useofficialprice" ${c.api.useOfficialPrice !== false ? 'checked' : ''} />
      <label for="cfg-useofficialprice">用内置官方价格表估算（按模型 id 自动匹配；走中转站请关掉）</label></div>

    <div id="price-sub" class="fold-sub${c.api.useOfficialPrice === false ? ' folded' : ''}"><div class="fold-sub-inner">
      <div class="field" style="margin-top:6px"><label>远程价格表</label>
        <div style="display:flex;align-items:center;gap:8px">
          <span class="muted">官网统一价格表</span>
          <button class="btn btn-small" id="price-feed-refresh-btn" title="从官网拉取最新价格表">拉取价格表</button>
        </div>
        <div class="hint" id="price-feed-status" style="margin-top:4px"></div>
      </div>
    </div></div>

    <!-- 当前模型的价格卡片：切换模型时内容跟着变。
         紧跟在"价格从哪来"之后 —— 价格来源 → 这个模型多少钱 → 批量改价，读起来是一条线。 -->
    <div class="price-card" id="model-price-card">
      <div class="pc-head">
        <span class="pc-title">当前模型单价</span>
        <span class="pc-model" id="pc-model">${esc(c.api.model || '（未选择模型）')}</span>
      </div>
      <div class="pc-rows">
        <div class="pc-row"><span class="pc-label">输入</span>
          <input type="number" id="cfg-price-in" step="0.01" min="0" value="0" /><span class="pc-unit">元/百万</span></div>
        <div class="pc-row"><span class="pc-label">输出</span>
          <input type="number" id="cfg-price-out" step="0.01" min="0" value="0" /><span class="pc-unit">元/百万</span></div>
        <div class="pc-row"><span class="pc-label">缓存命中</span>
          <input type="number" id="cfg-price-cached" step="0.01" min="0" value="0" /><span class="pc-unit">元/百万</span></div>
      </div>
      <div class="pc-note" id="pc-note"></div>
    </div>

    <div style="display:flex;gap:8px;margin:8px 0">
      <button class="btn btn-small" id="batch-price-btn">批量自定义价格编辑</button>
      <span class="muted" style="font-size:12px;align-self:center">为多个模型分别设定单价</span>
    </div>

    <h3>前缀缓存</h3>
    <div class="hint" style="margin-bottom:6px">
      每次新会话的第一次调用，都要为「工具 schema + 系统提示」这段固定前缀付全价
      （实测约占单次请求的 36%）。打开保活后，程序会在后台定期用这段前缀发一次极短的
      请求，让服务商把它留在缓存里，之后新会话的第一次调用即可命中。
    </div>
    <div class="checkbox-row"><input type="checkbox" class="sw" id="cfg-cachewarm" ${c.cacheWarm?.enabled === true ? 'checked' : ''} />
      <label for="cfg-cachewarm">开启前缀缓存保活（会在后台定期联网，默认开启）</label></div>
    <div id="cachewarm-sub" class="fold-sub${c.cacheWarm?.enabled === true ? '' : ' folded'}"><div class="fold-sub-inner">
      <div class="field" style="margin-top:6px;max-width:280px"><label>保活间隔（分钟）</label>
        <input type="number" id="cfg-cachewarm-interval" min="1" max="1440" value="${Number(c.cacheWarm?.intervalMin) || 10}" />
        <div class="hint" style="margin-top:4px">
          取值取决于服务商的缓存存活时间。间隔过长缓存已过期 = 白做；过短则多花保活请求本身的钱。
          建议从 10 分钟起，逐档放大并观察新会话第一次调用的 cached 是否仍然很高。
        </div>
      </div>
    </div></div>`;
}


function renderSearchSection(c) {
  // 每个提供方区块的初始显隐都要跟当前 provider 一致
  const prov = String(c.webSearch?.provider || 'bing');
  // 自定义搜索提供商列表（可多个），用于动态生成下拉框选项
  const customProvs = Array.isArray(c.webSearch?.providers) ? c.webSearch.providers : [];
  return `
    <h3 id="settings-search">搜索服务</h3>
    <div class="hint" style="margin-bottom:12px">
      当前提供方：${prov === 'bing' ? 'Bing 网页解析' : prov === 'deepseek' ? 'DeepSeek 原生搜索' : prov === 'zhipu' ? '智谱 Web Search' : prov === 'bocha' ? '博查 AI Search' : prov === 'baidu' ? '百度千帆 AI Search' : prov === 'metaso' ? '秘塔 AI 搜索' : '自定义'}
      ${(() => {
        // 当前提供方已保存的 Key 状态（与模型 API 页同款提示口径）
        const keyState = {
          deepseek: c.webSearch?.deepseek?.hasApiKey,
          zhipu: c.webSearch?.zhipu?.hasApiKey,
          bocha: c.webSearch?.bocha?.hasApiKey,
          baidu: c.webSearch?.baidu?.hasApiKey,
          metaso: c.webSearch?.metaso?.hasApiKey
        }[prov];
        if (prov === 'bing') return ' · 无需 API Key';
        if (prov?.startsWith('custom:')) return '';
        return keyState ? ' · 已保存 API Key（不显示）' : ' · 未保存 API Key';
      })()}
    </div>
    <div class="checkbox-row"><input type="checkbox" class="sw" id="cfg-websearch" ${c.webSearch?.enabled !== false ? 'checked' : ''} />
      <label for="cfg-websearch">联网搜索：启用 web_search / web_fetch 工具</label></div>
    <div id="websearch-sub" class="fold-sub${c.webSearch?.enabled === false ? ' folded' : ''}"><div class="fold-sub-inner">
    <div class="field"><label>搜索提供方</label>
      <select id="cfg-searchprovider">
        <option value="bing" ${prov === 'bing' ? 'selected' : ''}>Bing 网页解析</option>
        <option value="deepseek" ${prov === 'deepseek' ? 'selected' : ''}>DeepSeek 原生搜索</option>
        <option value="zhipu" ${prov === 'zhipu' ? 'selected' : ''}>智谱 Web Search</option>
        <option value="bocha" ${prov === 'bocha' ? 'selected' : ''}>博查 AI Search</option>
        <option value="baidu" ${prov === 'baidu' ? 'selected' : ''}>百度千帆 AI Search</option>
        <option value="metaso" ${prov === 'metaso' ? 'selected' : ''}>秘塔 AI 搜索</option>
        ${customProvs.map((p) => `<option value="custom:${esc(p.id)}" ${prov === `custom:${p.id}` ? 'selected' : ''}>${esc(p.name || p.baseUrl)}（自定义 · ${p.type === 'bing' ? '网页解析' : 'JSON 接口'}）</option>`).join('')}
      </select></div>
    <div class="field" id="custom-provider-manage" style="margin-top:14px;${prov.startsWith('custom:') ? '' : 'display:none'}">
      <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:12px">
        <button class="btn btn-small" id="test-search-provider-btn">测试这个搜索服务</button>
        <button class="btn btn-small btn-danger" id="del-search-provider-btn">删除这个搜索服务</button>
        <span id="search-provider-action-hint" class="muted" style="font-size:12px"></span>
      </div>
      <label>API Key${(() => {
        const cp = customProvs.find((p) => `custom:${p.id}` === prov);
        return cp?.hasApiKey ? '（已保存，可查看/替换/清除）' : '（未保存；多数自建服务留空即可）';
      })()}</label>
      <div style="display:flex;gap:8px">
        <input type="password" id="cfg-custom-sp-key" data-secret="1" value="" placeholder="${customProvs.find((p) => `custom:${p.id}` === prov)?.hasApiKey ? '已保存，留空不修改；输入新 Key 可替换' : '输入 API Key（多数自建服务可留空）'}" autocomplete="new-password" style="flex:1" />
        <button class="btn btn-small" id="cfg-custom-sp-key-toggle" type="button">显示</button>
        <button class="btn btn-small btn-danger" id="cfg-custom-sp-key-clear" type="button" title="清除已保存的 API Key（留空保存并不会清除，必须点这个按钮）">清除密钥</button>
      </div>
    </div>
    <div class="field" id="bing-search-fields" style="${prov === 'bing' ? '' : 'display:none'}"><label>搜索地址（高级：可替换为兼容 Bing 结果格式的引擎）</label><input type="text" id="cfg-searchurl" value="${esc(c.webSearch?.searchUrl || 'https://cn.bing.com/search')}" /></div>
    <div class="field-row" id="deepseek-search-fields" style="${prov === 'deepseek' ? '' : 'display:none'}">
      <div class="field"><label>DeepSeek 搜索 API Key（留空用环境变量 DEEPSEEK_API_KEY）</label>
        <div style="display:flex;gap:8px">
          <input type="password" id="cfg-ds-searchkey" data-secret="1" value="" placeholder="${c.webSearch?.deepseek?.hasApiKey ? '已保存，留空不修改；输入新 Key 可替换' : '输入 API Key'}" autocomplete="new-password" style="flex:1" />
          <button class="btn btn-small" id="cfg-ds-searchkey-toggle" type="button">显示</button>
          <button class="btn btn-small btn-danger" id="cfg-ds-searchkey-clear" type="button" title="清除已保存的 API Key（留空保存并不会清除，必须点这个按钮）">清除密钥</button>
        </div></div>
      <div class="field"><label>模型</label><input type="text" id="cfg-ds-searchmodel" value="${esc(c.webSearch?.deepseek?.model || 'deepseek-chat')}" /></div>
    </div>
    <div class="field-row" id="zhipu-search-fields" style="${prov === 'zhipu' ? '' : 'display:none'}">
      <div class="field"><label>智谱 API Key（留空用环境变量 ZHIPU_API_KEY）</label>
        <div style="display:flex;gap:8px">
          <input type="password" id="cfg-zhipu-key" data-secret="1" value="" placeholder="${c.webSearch?.zhipu?.hasApiKey ? '已保存，留空不修改；输入新 Key 可替换' : '输入 API Key'}" autocomplete="new-password" style="flex:1" />
          <button class="btn btn-small" id="cfg-zhipu-key-toggle" type="button">显示</button>
          <button class="btn btn-small btn-danger" id="cfg-zhipu-key-clear" type="button" title="清除已保存的 API Key（留空保存并不会清除，必须点这个按钮）">清除密钥</button>
        </div></div>
      <div class="field"><label>搜索引擎</label>
        <select id="cfg-zhipu-engine">
          <option value="search_std" ${c.webSearch?.zhipu?.engine === 'search_std' ? 'selected' : ''}>基础版 ¥0.01/次</option>
          <option value="search_pro" ${c.webSearch?.zhipu?.engine === 'search_pro' ? 'selected' : ''}>高级版 ¥0.03/次</option>
          <option value="search_pro_sogou" ${c.webSearch?.zhipu?.engine === 'search_pro_sogou' ? 'selected' : ''}>搜狗版 ¥0.05/次</option>
          <option value="search_pro_quark" ${c.webSearch?.zhipu?.engine === 'search_pro_quark' ? 'selected' : ''}>夸克版 ¥0.05/次</option>
        </select></div>
    </div>
    <div class="field" id="bocha-search-fields" style="${prov === 'bocha' ? '' : 'display:none'}">
      <label>博查 API Key</label>
      <div style="display:flex;gap:8px">
        <input type="password" id="cfg-bocha-key" data-secret="1" value="" placeholder="${c.webSearch?.bocha?.hasApiKey ? '已保存，留空不修改；输入新 Key 可替换' : '输入 API Key'}" autocomplete="new-password" style="flex:1" />
        <button class="btn btn-small" id="cfg-bocha-key-toggle" type="button">显示</button>
        <button class="btn btn-small btn-danger" id="cfg-bocha-key-clear" type="button" title="清除已保存的 API Key（留空保存并不会清除，必须点这个按钮）">清除密钥</button>
      </div></div>
    <div class="field" id="baidu-search-fields" style="${prov === 'baidu' ? '' : 'display:none'}">
      <label>百度千帆 API Key（留空用环境变量 BAIDU_SEARCH_API_KEY）</label>
      <div style="display:flex;gap:8px">
        <input type="password" id="cfg-baidu-key" data-secret="1" value="" placeholder="${c.webSearch?.baidu?.hasApiKey ? '已保存，留空不修改；输入新 Key 可替换' : '输入 API Key'}" autocomplete="new-password" style="flex:1" />
        <button class="btn btn-small" id="cfg-baidu-key-toggle" type="button">显示</button>
        <button class="btn btn-small btn-danger" id="cfg-baidu-key-clear" type="button" title="清除已保存的 API Key（留空保存并不会清除，必须点这个按钮）">清除密钥</button>
      </div></div>
    <div class="field" id="metaso-search-fields" style="${prov === 'metaso' ? '' : 'display:none'}">
      <label>秘塔 API Key（可选，留空用官方免费额度 / 环境变量 METASO_API_KEY）</label>
      <div style="display:flex;gap:8px">
        <input type="password" id="cfg-metaso-key" data-secret="1" value="" placeholder="${c.webSearch?.metaso?.hasApiKey ? '已保存，留空不修改；输入新 Key 可替换' : '输入 API Key'}" autocomplete="new-password" style="flex:1" />
        <button class="btn btn-small" id="cfg-metaso-key-toggle" type="button">显示</button>
        <button class="btn btn-small btn-danger" id="cfg-metaso-key-clear" type="button" title="清除已保存的 API Key（留空保存并不会清除，必须点这个按钮）">清除密钥</button>
      </div></div>
    </div></div>

    <!-- 添加自定义搜索服务：与「模型配置」同款的"入口按钮 → 专门弹窗"形态
         （2026-09-21 用户要求：折叠的 <details> 看着不像能点）。一次性动作不铺页面；
         表单整体搬进 openAddSearchProviderModal()（08-modals.js），字段 id 原样保留
         （new-sp-* / add-search-provider-btn / add-search-provider-hint，只是挪了家），
         添加成功后弹窗自动关闭并 loadSettings() 重渲染（新服务已自动选中）。 -->
    <!-- margin-top:14px 与 R35 按钮间隔规范一致：上方自定义服务的 URL 输入框
         （#custom-provider-manage 末尾）与本按钮原来贴死，用户 R38 要求留空隙。 -->
    <div class="field" id="add-search-provider-box" style="margin-top:14px">
      <div style="display:flex;gap:8px;flex-wrap:wrap">
        <button class="btn" id="open-add-search-provider-btn">⚙ 添加自定义搜索服务</button>
      </div>
      <div class="hint" style="margin-top:6px">自建 SearXNG / JSON 搜索接口 / Bing 兼容页都可接入；点按钮在弹窗里配置，添加后自动选中。</div>
    </div>

    <!-- 组边界：虚线分隔「搜索（能力）」与「成本（账）」两个大组。
         同组内的 h3 只靠自带下边框分隔，虚线留给跨组。 -->
    <div class="settings-divider"></div>
  `;
}

function renderMemorySettingsSection(c) {
  const mem = c.memory || {};
  const providers = state.providers || [];
  const useChat = mem.useChatModel !== false;
  const selP = providers.find((p) => p.id === mem.provider);
  const currentDisplay = selP ? `${selP.displayName || selP.id} · ${mem.model || '未选模型'}` : (mem.model || '未选模型');
  return `
    <h3 id="settings-memory">记忆整理</h3>
    <div class="checkbox-row"><input type="checkbox" class="sw" id="cfg-mem-consolidate" ${mem.consolidateEnabled !== false ? 'checked' : ''} />
      <label for="cfg-mem-consolidate">启用记忆自动整理</label></div>
    <div id="mem-sub" class="fold-sub${mem.consolidateEnabled === false ? ' folded' : ''}"><div class="fold-sub-inner">
      <div class="checkbox-row"><input type="checkbox" class="sw" id="cfg-mem-usechat" ${useChat ? 'checked' : ''} />
        <label for="cfg-mem-usechat">使用与聊天机器人相同的模型</label></div>
      <!-- 反向：勾上「用主模型」就不需要选专用模型 → 折叠；取消勾选才展开 -->
      <div id="mem-model-box" class="fold-sub${useChat ? ' folded' : ''}"><div class="fold-sub-inner">
        <div class="field"><label>记忆整理模型（点击选择）</label>
          <div style="display:flex;gap:8px">
            <input type="text" id="cfg-mem-model-pick" readonly placeholder="点击选择模型" value="${esc(currentDisplay)}" style="flex:1;cursor:pointer" />
          </div>
          <div class="hint" id="mem-model-hint">${selP ? `当前：${esc(selP.displayName)} @ ${esc(selP.baseURL)}` : '尚未选择专用模型'}</div>
          <input type="hidden" id="cfg-mem-provider" value="${esc(mem.provider || '')}" />
          <input type="hidden" id="cfg-mem-model" value="${esc(mem.model || '')}" />
        </div>
      </div></div>
      <div class="field"><label>整理冷却时间（毫秒）</label><input type="number" id="cfg-mem-interval" min="1800000" step="600000" value="${esc(mem.consolidateMinIntervalMs ?? 21600000)}" /></div>
      <div class="hint">条数超过阈值且距上次整理超过该冷却时间后，才会在运行结束后后台整理。默认 6 小时（21600000 毫秒）。</div>
    </div></div>`;
}

function renderPersonaSection(c) {
  // 统一人设开关：开启（默认）= 所有用同一套全局人设（下方完整编辑器）；
  // 关闭 = 每个白名单会话一个按钮，点开模态框单独编辑（personaByChat）。
  const unified = c.personaUnified !== false;
  const perChat = c.personaByChat || {};
  const allowIds = [
    ...(c.allow?.groups || []).map((g) => `group:${g}`),
    ...(c.allow?.private || []).map((p) => `private:${p}`)
  ].map(String);
  const extraIds = Object.keys(perChat).filter((id) => !allowIds.includes(id));
  const chatIds = [...allowIds, ...extraIds];

  // 统一人设模式：只给**摘要卡 + 编辑入口**，不再把三个大文本框铺在页面上
  // （角色设定 360 + 附加规则 100 + 系统提示覆盖 120 ≈ 607px，占本页 2/3 高度；
  //  而这三样平时只看不改）。编辑走人设弹窗，弹窗自己 POST 保存。
  //  ⚠️ 字段撤出页面后，saveConfig 的 persona 分支靠 `val(sel, fallback)` 回落到
  //     当前配置值 —— 不会把弹窗刚存的值覆盖成空（已确认 val 的兜底语义）。
  //  ⚠️ 这里**不能**沿用页面上的 #cfg-roletext 等 id：会和弹窗里的 #gp-* 并存冲突。
  const PARTICIPATION_LABEL = { low: '安静型', medium: '普通群友', high: '活跃型' };
  const roleText = String(c.persona.roleText || '').trim();
  const rolePreview = roleText
    ? esc(Array.from(roleText).length > 96 ? `${clipChars(roleText, 96)}…` : roleText)
    : '（未设置角色设定，机器人会用内置默认提示词）';
  // 2026-10-16：两个"覆盖全局人设"的隐形层，摘要卡必须显式报出来 ——
  // 否则用户切换全局人设后在这两种场景下看到旧行为，会以为切换坏了：
  //   ① 分会话独立人设（personaByChat）：优先级高于全局（personaForChat 逐会话
  //      合并）。统一模式下按钮网格是隐藏的，残留条目完全不可见。
  //   ② 主人专属人设（owner-identity 插件）：主人发言时优先用专属设定
  //      （orchestrator.js：`persona: ownerPersona || personaForChat(chatKey)`）。
  //      插件设置存在 config.skills 下。
  const perChatActiveCount = Object.values(perChat).filter((v) => v && (v.roleText || v.participation || v.customRules || v.systemPromptOverride)).length;
  const ownerCfg = ((c.skills || {})['owner-identity']) || {};
  const ownerPersonaOn = ownerCfg.personaEnabled === true && String(ownerCfg.personaRoleText || '').trim();
  const personaSummary = `
    <div class="persona-summary">
      <div class="ps-row"><span class="ps-label">机器人名字</span><span class="ps-value">${esc(c.persona.botName || '（未设置）')}</span></div>
      <div class="ps-row"><span class="ps-label">群内展示名</span><span class="ps-value">${c.persona.selfNickname ? esc(c.persona.selfNickname) : '<span class="ps-none">未设置（用 QQ 昵称）</span>'}</span></div>
      <div class="ps-row"><span class="ps-label">参与度</span><span class="ps-value">${PARTICIPATION_LABEL[c.persona.participation] || esc(c.persona.participation || '普通群友')}</span></div>
      <div class="ps-row ps-row-text"><span class="ps-label">角色设定</span><span class="ps-value ps-text">${rolePreview}</span></div>
    </div>
    <div class="ps-badges">
      ${c.persona.customRules ? '<span class="ps-badge">已设置管理员附加规则</span>' : ''}
      ${perChatActiveCount ? `<span class="ps-badge ps-badge-warn" title="这些会话配过独立人设（点左侧会话按钮或关闭「统一人设」可见），优先级高于全局人设 —— 全局切换对它们不生效">⚠️ ${perChatActiveCount} 个会话有独立人设（覆盖全局）</span>` : ''}
      ${ownerPersonaOn ? '<span class="ps-badge ps-badge-warn" title="主人识别插件已启用主人专属人设：主人发言时优先使用专属角色设定，全局切换对主人不生效">⚠️ 主人专属人设生效中（覆盖全局）</span>' : ''}
      <!-- ⚠️ 覆盖系统提示词是危险设置（会让内置安全规则/工具协议失效），
           摘要卡上必须显式提示，不能让它静静藏在弹窗里被忘记 -->
      ${c.persona.systemPromptOverride ? '<span class="ps-badge ps-badge-warn">⚠️ 已覆盖系统提示词</span>' : ''}
      ${(!roleText && !c.persona.customRules && !c.persona.systemPromptOverride) ? '<span class="ps-badge ps-badge-none">尚未配置角色设定</span>' : ''}
    </div>
    <div class="field" style="margin-top:12px">
      <button class="btn" id="open-persona-editor-btn">⚙ 编辑人设</button>
      <span class="hint" style="margin-left:10px">名字 / 展示名 / 参与度 / 角色设定 / 附加规则 / 系统提示词覆盖都在这里改</span>
    </div>`;

  // 页面只放摘要卡：选择人设 / 添加人设 / 删除自定义人设 也一并收进弹窗
  // （页面上那套 `#cfg-persona-pick` 控件的存在意义就是"把模板填进下面的角色设定框"，
  //  框都搬进弹窗了，留在页面上就成了点不动的空控件）。
  const unifiedEditor = personaSummary;

  // 分会话模式：按钮网格（白名单 ∪ 已配置过的会话）
  const chatButtons = chatIds.map((chatKey) => {
    const conf = perChat[chatKey] || {};
    const hasCustom = Boolean(conf.roleText || conf.participation || conf.customRules || conf.systemPromptOverride);
    const title = formatChatTitle(chatKey, extraIds.includes(chatKey) ? '' : chatNameOf(chatKey));
    return `
      <button class="btn persona-chat-btn ${hasCustom ? 'has-custom' : ''}" data-chat="${esc(chatKey)}" title="${esc(title)}的人设">
        ${esc(title)}${hasCustom ? ' ●' : ''}
      </button>`;
  }).join('');

  return `
    <h3>人设</h3>
    <div class="checkbox-row"><input type="checkbox" class="sw" id="cfg-persona-unified" ${unified ? 'checked' : ''} />
      <label for="cfg-persona-unified">为所有的群聊/私聊使用同一个人设</label></div>
    <div class="hint" style="margin-bottom:12px">${unified
      ? '所有会话共用下方这一套人设。'
      : '每个会话独立人设：点按对应按钮弹窗编辑（● = 已配置独立人设；未配置的跟随当前账号的默认人设）。机器人名字/群内展示名是账号身份，只能在当前账号设置里改。'}</div>
    <div id="persona-unified-box" style="${unified ? '' : 'display:none'}">
      ${unifiedEditor}
    </div>
    <div id="persona-perchat-box" style="${unified ? 'display:none' : ''}">
      <div class="field" style="margin-bottom:10px">
        <button class="btn" id="open-global-persona-btn">⚙ 全局人设设置（未单独配置的会话用这套）</button>
      </div>
      <div class="persona-chat-grid">${chatButtons || '<div class="hint">（白名单为空——先在「聊天白名单」里添加群聊/私聊）</div>'}</div>
    </div>

    <!-- 组边界：人设（机器人是谁）↔ 记忆整理（机器人怎么记事）用虚线分开 -->
    <div class="settings-divider"></div>`;
}

/**
 * 「全局人设设置」模态框（2026-09-18）：统一人设关闭（分群模式）时，
 * persona 主编辑器不在场 —— 没有独立人设的会话跟随的全局字段就没了编辑入口。
 * 这里弹出同款字段（选择人设 / 参与度 / 角色设定 / 附加规则 / 系统提示覆盖 /
 * 机器人名字 / 群内展示名），保存直接 POST /api/config 的 persona 补丁。
 */
/**
 * 人设编辑弹窗（统一/分群两种模式共用同一个弹窗）。
 *   统一人设模式：它就是"人设设置"本体 —— 页面上只留摘要卡 + 入口按钮（原来三个大
 *   文本框铺在页面上占 607px，是该页 2/3 高度）。
 *   分群模式：它管"未单独配置的会话所跟随的全局字段"。
 * ⚠️ 字段用 `#gp-*` 前缀，**故意不与页面的 `#cfg-*` 重名** —— 同名 id 会让
 *    `$('#id')` 抓到先出现的那个，自动保存链从此读错元素。保存走自己的 POST。
 */
function openGlobalPersonaModal() {
  const c = state.config || {};
  const per = c.persona || {};
  const unified = c.personaUnified !== false;
  // 2026-10-16：主人专属人设（owner-identity 插件）在运行时的优先级
  // **高于**全局人设（orchestrator.js：`persona: ownerPersona || personaForChat`）。
  // 启用时主人自己测试切换效果会"看起来不生效"。插件设置存在 config.skills 下，
  // 读出来给显式提示，别让用户以为切换坏了去反复重试。
  const ownerCfg = ((c.skills || {})['owner-identity']) || {};
  const ownerPersonaOn = ownerCfg.personaEnabled === true && String(ownerCfg.personaRoleText || '').trim();
  const overlay = modelModalShell({
    head: unified ? '人设设置' : '全局人设设置',
    // 编辑型弹窗：点外部不关闭（误触丢内容太伤体验，2026-10-18）；×/取消/Esc 照常
    closeOnBackdrop: false,
    body: `
      <div class="field" style="margin-bottom:8px">
        <label>选择人设</label>
        <div style="display:flex;gap:8px">
          <input type="text" id="gp-pick" readonly placeholder="点击选择人设" value="${esc(Object.values(state.personaTemplates || {}).find((p) => String(p.text ?? '').trim() === String(per.roleText ?? '').trim())?.name || '')}" style="flex:1;cursor:pointer" />
          <button class="btn btn-small" id="gp-new-btn">＋ 添加人设</button>
          <!-- 删除自定义人设：原来只在页面上的选择器旁边，选择器收进弹窗后必须跟过来，
               否则「删除自定义人设」这个功能就彻底没有入口了 -->
          <button class="btn btn-small btn-danger hidden" id="gp-del-btn">删除当前自定义人设</button>
        </div>
        <span class="hint" id="gp-hint"></span>
      </div>
      <div class="field-row">
        <div class="field"><label>机器人名字</label><input type="text" id="gp-botname" value="${esc(per.botName || '')}" /></div>
        <div class="field"><label>群内展示名（可选）</label><input type="text" id="gp-selfnick" value="${esc(per.selfNickname || '')}" /></div>
        <div class="field"><label>参与度</label>
          <select id="gp-participation">
            <option value="low" ${per.participation === 'low' ? 'selected' : ''}>安静型</option>
            <option value="medium" ${per.participation === 'medium' ? 'selected' : ''}>普通群友</option>
            <option value="high" ${per.participation === 'high' ? 'selected' : ''}>活跃型</option>
          </select></div>
      </div>
      <div class="field"><label>角色设定</label>
        <textarea id="gp-roletext" class="persona-role-text" style="min-height:180px" placeholder="例如：你是运维群里的老油条……">${esc(per.roleText || '')}</textarea></div>
      ${ownerPersonaOn ? `<div class="hint" style="color:var(--orange);margin-bottom:8px">⚠️ 已启用「主人专属人设」（主人识别插件）：<b>主人发言时优先使用其专属角色设定，这里的全局人设对主人不生效</b>。想统一用这套人设，去「扩展 → 已安装 → 插件」找到「主人识别」，关掉「启用主人专属人设」。</div>` : ''}
      <div class="field"><label>管理员附加规则（可选，追加到系统提示）</label>
        <textarea id="gp-customrules" class="persona-role-text" style="min-height:80px">${esc(per.customRules || '')}</textarea></div>
      <div class="field"><label>系统提示词覆盖（高级 · 可选）</label>
        <textarea id="gp-sysprompt" class="persona-role-text" style="min-height:80px" placeholder="留空 = 使用内置默认系统提示词">${esc(per.systemPromptOverride || '')}</textarea></div>
      <div class="hint" style="margin-top:6px">${unified
        ? '所有群聊/私聊共用这一套人设。'
        : '未配置独立人设的群聊/私聊全部使用这套全局字段。'} <b>改动要点下方「保存」才会生效</b>（设置页里其它项是自动保存，这个弹窗不是 —— 因为人设是一大段文本，边打边存会把半句话写进去）；直接关闭（Esc/×/点外部）时会提示丢弃未保存的修改。</div>`,
    foot: `<button class="btn" id="gp-cancel">取消</button>
           <button class="btn btn-primary" id="gp-save">保存</button>`
  });

  // ── 未保存改动守卫（2026-10-17）：与分群独立人设弹窗同一套做法。
  // Esc/点遮罩/× 会先弹确认（守卫实现在 08-modals.js modelModalShell），
  // 不再把写了一半的「管理员附加规则/角色设定」静默丢掉。取消/保存按钮不拦。
  const gpSnap = () => JSON.stringify([
    overlay.querySelector('#gp-botname').value,
    overlay.querySelector('#gp-selfnick').value,
    overlay.querySelector('#gp-participation').value,
    overlay.querySelector('#gp-roletext').value,
    overlay.querySelector('#gp-customrules').value,
    overlay.querySelector('#gp-sysprompt').value
  ]);
  const gpInit = gpSnap();
  overlay.__dirtyGuard = () => gpSnap() !== gpInit;

  // 关闭本弹窗（保存 / 取消 / × / Esc / 点遮罩 —— 全部走 closeModelModal 的
  // qa-close）时通知引导：人设是**可选**步骤，"处理过"就该回引导接着走。
  // 只认状态变化不行 —— 用户选回原版默认人设保存时 roleText 与模板一致，
  // 状态没变，引导的守候永远等不到（2026-10-18 用户反馈）。
  overlay.addEventListener('qa-close', () => {
    if (typeof window.qaOnboardingStepTouched === 'function') window.qaOnboardingStepTouched('persona');
  });

  // 选择人设 / 添加人设：都复用共享弹窗，但**填回本弹窗的 gp-* 字段**
  // （不传 target 的话会填到设置页的 cfg-* 里，而这个弹窗里根本看不到效果）
  // focusSel：子弹窗（选择人设）关闭后焦点要交还的本弹窗可编辑目标 —— 否则焦点
  // 回到 readonly 的 #gp-pick 上，之后 Ctrl+V 静默失效（2026-10-18 修粘贴问题）。
  const gpTarget = { roleSel: '#gp-roletext', rulesSel: '#gp-customrules', pickSel: '#gp-pick', hintSel: '#gp-hint', focusSel: '#gp-roletext' };
  const gpHint = overlay.querySelector('#gp-hint');
  const gpRole = overlay.querySelector('#gp-roletext');
  const gpRules = overlay.querySelector('#gp-customrules');
  overlay.querySelector('#gp-pick').addEventListener('click', () => openPersonaPicker(gpTarget));
  overlay.querySelector('#gp-new-btn').addEventListener('click', () => openPersonaCreateModal(gpTarget));

  // 删除自定义人设：当前角色设定命中某个 custom_ 模板时才可删（内置人设不给删）。
  // 靠 roleEl 的 input 事件同步显隐 —— openPersonaPicker 改完值会派发一次，
  // 所以从选择器里挑一个自定义人设后按钮会自己出现。
  const gpDel = overlay.querySelector('#gp-del-btn');
  const syncGpDel = () => {
    const hit = Object.entries(state.personaTemplates || {}).find(([, p]) => String(p?.text ?? '').trim() === String(gpRole.value ?? '').trim());
    const id = hit ? hit[0] : '';
    gpDel.classList.toggle('hidden', !id.startsWith('custom_'));
    gpDel.dataset.personaId = id;
  };
  syncGpDel();
  gpRole.addEventListener('input', syncGpDel);
  gpDel.addEventListener('click', async () => {
    const id = gpDel.dataset.personaId || '';
    const tpl = state.personaTemplates[id];
    if (!id.startsWith('custom_') || !tpl) return;
    // ⚠️（2026-10-10 r86 修 P2）破坏性 → danger:true
    if (!await qaConfirm({
      danger: true,
      confirmText: '删除人设',
      message: `确定删除自定义人设「${tpl.name}」？`
    })) return;
    try {
      await api(`/api/persona-templates/${id}`, { method: 'DELETE', body: '{}' });
      // 删掉后角色设定回落到内置默认（与页面版行为一致）。
      // 只改弹窗内的字段，真正落盘靠「保存」—— 弹窗是"改完再存"的模型，
      // 混进页面的自动保存链反而会被 loadSettings 重渲染吹掉。
      const fallback = state.personaTemplates.xiaojingyu;
      gpRole.value = fallback?.text || '';
      gpRules.value = '';
      overlay.querySelector('#gp-pick').value = fallback?.name || '';
      await loadSettings();            // 刷新模板列表（人设选择器读的就是它）
      syncGpDel();
      gpHint.textContent = `人设「${tpl.name}」已删除，角色设定回落到内置默认；点「保存」生效。`;
    } catch (e) {
      gpHint.textContent = `删除失败：${e.message}`;
    }
  });

  overlay.querySelector('#gp-cancel').addEventListener('click', () => closeModelModal(overlay));
  overlay.querySelector('#gp-save').addEventListener('click', async () => {
    const patch = {
      persona: {
        ...(c.persona || {}),
        botName: overlay.querySelector('#gp-botname').value.trim() || '小鲸鱼',
        selfNickname: overlay.querySelector('#gp-selfnick').value.trim(),
        participation: overlay.querySelector('#gp-participation').value,
        roleText: overlay.querySelector('#gp-roletext').value.trim(),
        customRules: overlay.querySelector('#gp-customrules').value.trim(),
        systemPromptOverride: overlay.querySelector('#gp-sysprompt').value.trim()
      }
    };
    try {
      const r = await api('/api/config', { method: 'POST', body: JSON.stringify(patch) });
      // ⚠️ 2026-10-16 修「切换人设不成功」：POST 响应里带着最新 config，
      // **必须立即回写 state.config**。旧实现只调 loadSettings()（7 个接口
      // 的 Promise.all，含联网价格表，慢到几百 ms~数秒），这段窗口内
      // state.config 仍是旧人设 —— 期间任何一次自动保存（切页签 flush /
      // 关窗 beforeunload / 防抖）都会把旧 persona 整段回传、把刚切的
      // 人设深合并还原（saveConfig 的分支已改为不写不存在的字段，
      // 这里是双保险：把窗口压到零）。
      if (r?.config) state.config = r.config;
      closeModelModal(overlay);
      loadSettings();
    } catch (e) {
      qaAlert(`保存人设失败：${e.message}`);
    }
  });
}

/**
 * 分会话人设编辑模态框：与统一编辑器同款字段（人设选择/添加/机器人名字沿用全局说明/参与度/
 * 角色设定/附加规则/系统提示词覆盖）。保存按钮直接 POST /api/config 落盘
 * （personaByChat 整体 __replace__），不经过表单自动保存链。
 */
function openPerChatPersonaModal(chatKey) {
  const conf = (state.config?.personaByChat || {})[chatKey] || {};
  const chatName = formatChatTitle(chatKey, chatNameOf(chatKey));
  const overlay = modelModalShell({
    head: `${chatName} 的独立人设`,
    // 同 openGlobalPersonaModal：编辑型弹窗点外部不关闭
    closeOnBackdrop: false,
    body: `
      <div style="display:flex;gap:8px;margin-bottom:8px">
        <input type="text" id="pcp-pick" readonly placeholder="点击选择人设" value="${esc(conf.roleText ? (Object.values(state.personaTemplates || {}).find((p) => String(p.text ?? '').trim() === String(conf.roleText ?? '').trim())?.name || '自定义') : '')}" style="flex:1;cursor:pointer" />
        <button class="btn btn-small" id="pcp-new-btn">＋ 添加人设</button>
      </div>
      <span class="hint" id="pcp-hint" style="display:block;margin-bottom:8px"></span>
      <div class="field"><label>参与度（留空跟随全局）</label>
        <select id="pcp-participation">
          <option value="" ${!conf.participation ? 'selected' : ''}>跟随全局</option>
          <option value="low" ${conf.participation === 'low' ? 'selected' : ''}>安静型</option>
          <option value="medium" ${conf.participation === 'medium' ? 'selected' : ''}>普通群友</option>
          <option value="high" ${conf.participation === 'high' ? 'selected' : ''}>活跃型</option>
        </select></div>
      <div class="field"><label>角色设定（留空跟随全局）</label>
        <textarea id="pcp-roletext" class="persona-role-text" style="min-height:180px" placeholder="留空 = 用全局人设的角色设定">${esc(conf.roleText || '')}</textarea></div>
      <div class="field"><label>管理员附加规则（可选）</label>
        <textarea id="pcp-customrules" style="min-height:80px" placeholder="可选：追加到系统提示的规则（留空 = 用全局）">${esc(conf.customRules || '')}</textarea></div>
      <div class="field"><label>系统提示词覆盖（高级 · 可选）</label>
        <textarea id="pcp-sysprompt" style="min-height:80px" placeholder="可选：整体替换系统提示（留空 = 用全局）">${esc(conf.systemPromptOverride || '')}</textarea></div>
      <div class="hint" style="margin-top:6px">机器人名字/群内展示名不按会话变化（账号身份，改了会与 @ 判定对不上），在统一人设里设置。<b>改动要点下方「保存」才会生效</b>（这个弹窗不会自动保存）；直接关闭（Esc/×/点外部）时会提示丢弃未保存的修改。</div>`,
    foot: `<button class="btn" id="pcp-clear">清空独立人设</button>
           <button class="btn" id="pcp-cancel">取消</button>
           <button class="btn btn-primary" id="pcp-save">保存</button>`
  });

  // ── 未保存改动守卫（2026-10-17）──
  // 群友反馈"管理员附加规则没法自动保存"：本弹窗是"改完点保存"模型（不走表单
  // 自动保存链，原因见下方 saveToMap 注释），保存按钮本身没问题，坑在 Esc/点遮罩/×
  // 三条被动关闭路径会静默丢弃刚写的规则。现在这三条路径会先弹确认（守卫实现在
  // 08-modals.js modelModalShell 的 requestClose）。取消/保存按钮是明确意图，不拦。
  const pcpSnap = () => JSON.stringify([
    overlay.querySelector('#pcp-roletext').value,
    overlay.querySelector('#pcp-participation').value,
    overlay.querySelector('#pcp-customrules').value,
    overlay.querySelector('#pcp-sysprompt').value
  ]);
  const pcpInit = pcpSnap();
  overlay.__dirtyGuard = () => pcpSnap() !== pcpInit;

  // 选择人设 / 添加人设：统一走共享弹窗，**填回本弹窗的 pcp-* 字段**。
  // 原来这里自己抄了一份选择器、并且「添加人设」调用的是不带 target 的
  // openPersonaCreateModal() —— 那会把新模板填进设置页的 #cfg-roletext，
  // 而分群模式下页面根本没有那个框（弹窗里看不到任何反应）。
  // focusSel 同 openGlobalPersonaModal：子弹窗关闭后焦点交还 #pcp-roletext，
  // 不停在 readonly 的 #pcp-pick 上（2026-10-18 修粘贴问题）。
  const pcpTarget = { roleSel: '#pcp-roletext', rulesSel: '#pcp-customrules', pickSel: '#pcp-pick', hintSel: '#pcp-hint', focusSel: '#pcp-roletext' };
  overlay.querySelector('#pcp-pick').addEventListener('click', () => openPersonaPicker(pcpTarget));
  overlay.querySelector('#pcp-new-btn').addEventListener('click', () => openPersonaCreateModal(pcpTarget));

  // 直接 POST 落盘：不走"写隐藏 JSON + 等表单链保存"的老路。
  // 老路的两个坑（2026-09-17 用户实测）：
  //   1. modal 挂在 body 下、不在 #settings-form 内，dispatchEvent(change) 冒泡
  //      到不了 form 的委托监听 —— 从来没触发过自动保存；
  //   2. 就算触发了，随后的 loadSettings() 重建表单 DOM，隐藏 input 被重渲染成
  //      GET 回来的旧值，用户刚写的条目被无声丢弃 → 重开 modal 一片空白。
  const saveToMap = async (entry) => {
    const current = state.config?.personaByChat || {};
    const next = { ...current };
    if (entry) next[chatKey] = entry; else delete next[chatKey];
    try {
      const r = await api('/api/config', {
        method: 'POST',
        body: JSON.stringify({ personaByChat: { __replace__: next } })
      });
      if (r?.config) state.config = r.config;
    } catch (e) {
      qaAlert(`保存独立人设失败：${e?.message || e}`);
      throw e;
    }
  };

  overlay.querySelector('#pcp-cancel').addEventListener('click', () => closeModelModal(overlay));
  overlay.querySelector('#pcp-clear').addEventListener('click', async () => {
    // 2026-11-25 修（P2）：清空独立人设是永久删除整段人设，补 danger 二次确认。
    if (!await qaConfirm({
      danger: true,
      confirmText: '清空独立人设',
      message: '确定清空这个会话的独立人设？\n\n该会话会回落到全局人设，已填写的角色设定/参与度/额外规矩/系统提示都会删除，不可撤销。'
    })) return;
    try { await saveToMap(null); } catch { return; }
    closeModelModal(overlay);
    renderSettings();   // 只刷人设区块（按钮上的 ● 标记），不整页重拉 7 个接口
  });
  overlay.querySelector('#pcp-save').addEventListener('click', async () => {
    const roleText = overlay.querySelector('#pcp-roletext').value.trim();
    const participation = overlay.querySelector('#pcp-participation').value;
    const customRules = overlay.querySelector('#pcp-customrules').value.trim();
    const sysPrompt = overlay.querySelector('#pcp-sysprompt').value.trim();
    if (!roleText && !participation && !customRules && !sysPrompt) {
      if (!await qaConfirm({
        danger: true,
        confirmText: '清空并保存',
        message: '四个字段都是空的，保存会清除这个会话的独立人设。确定继续？'
      })) return;
      try { await saveToMap(null); } catch { return; }   // 全空 = 清除独立人设
    } else {
      const entry = {};
      if (roleText) entry.roleText = roleText;
      if (participation) entry.participation = participation;
      if (customRules) entry.customRules = customRules;
      if (sysPrompt) entry.systemPromptOverride = sysPrompt;
      try { await saveToMap(entry); } catch { return; }
    }
    closeModelModal(overlay);
    renderSettings();
  });
}

/* 白名单条目归一化（r64）：后端权威格式是**裸号**（src/store.js 的 allowed() 与
   src/routes.js 直接 `includes(String(id))`，设置页表单、跨会话发送工具同样按裸号比对）。
   历史脏数据里可能残留 `group:xxx` / `private:xxx` 前缀（r60 之前 setAllowState 的写入
   bug 遗留）。渲染与解析都必须剥掉前缀，否则会出现「输入框显示 group:xxx」以及
   更隐蔽的「选择群弹窗里已加白名单的群勾不上、点确定把老项丢掉」。 */
function bareAllowId(entry) {
  const m = /^(?:group|private):(.+)$/.exec(String(entry ?? ''));
  return m ? m[1] : String(entry ?? '');
}

function renderAllowSection(c) {
  return `
    <h3 id="settings-allow">谁能找它（白名单）</h3>
    <div class="hint" style="margin-bottom:10px">白名单为空时机器人不会在任何群聊/私聊内运行。</div>
    <div class="field"><label>从 QQ 账号直接勾选</label>
      <div style="display:flex;gap:8px">
        <button class="btn btn-small" id="pick-groups-btn">选择群</button>
        <button class="btn btn-small" id="pick-friends-btn">选择好友</button>
        <span id="pick-result" class="muted" style="align-self:center"></span>
      </div></div>
    <div class="field-row">
      <div class="field"><label>允许的群号（逗号分隔）</label><input type="text" id="cfg-allowgroups" value="${esc((c.allow.groups || []).map(bareAllowId).join(','))}" />
        <div class="hint" style="margin-top:4px">不知道群号？用上面的「选择群」按钮直接勾，不用手抄。</div></div>
      <div class="field"><label>允许的 QQ（逗号分隔）</label><input type="text" id="cfg-allowprivate" value="${esc((c.allow.private || []).map(bareAllowId).join(','))}" />
        <div class="hint" style="margin-top:4px">好友的 QQ 号；也可以用「选择好友」按钮勾。</div></div>
    </div>
    <div class="checkbox-row"><input type="checkbox" class="sw" id="cfg-allowallwhenempty" ${c.allowAllWhenEmpty === true ? 'checked' : ''} />
      <label for="cfg-allowallwhenempty">白名单留空时允许所有会话</label></div>
    <div class="hint">说明：勾选后，若上方两个列表都为空，机器人会在<b>所有</b>群聊和私聊中运行；只要填了任意一项，就只按名单过滤。</div>
    <div class="hint" style="margin-top:8px">按会话的独立人设在「人设」页签配置（关闭"统一人设"后出现）。</div>

    <!-- 屏蔽名单紧跟白名单（2026-09-21 重排）：两者是"让谁参与"的一体两面
         （准入 ↔ 拒绝），openBlocklistModal 的提示语本身就是"先去「白名单」页签
         添加群聊，再来屏蔽群员"。原先它排在 运行节奏 / 主动开话题 / 表情包 之后，
         被三个功能块隔开，读起来像两件不相干的事。 -->
    <h3>屏蔽名单</h3>
    <div class="field">
      <button class="btn btn-small" id="blocklist-btn">管理屏蔽名单</button>
      <div class="hint" style="margin-top:6px">全局名单保存在 QQ Agent 云端，所有安装实例共享；云端暂时不可用时使用本地缓存。群级名单仍只对当前实例生效。</div>
    </div>

    <!-- 组边界：虚线分隔「管谁（准入）」与「怎么说话（行为）」两个大组 -->
    <div class="settings-divider"></div>`;
}

// 读取历史档位：名称与说明（档位制，累积生效）
/** 把输入钳制到 [min,max]，非法值退回 fallback。 */
/**
 * 取会话的群名（群聊才有）。
 * 群名由后端 /api/chats 附带（走 OneBot get_group_info，带缓存与超时保护），
 * 拿不到就返回空串 —— 调用方会自动退回只显示群号。
 */
function chatNameOf(chatKey) {
  const c = (state.chats || []).find((x) => x.key === chatKey);
  return String(c?.chatName || '').trim();
}

/**
 * 会话标题：群名（群号） / 群 群号 / 私聊 号
 * 拿到群名时显示"群名（群号）"，既好认又能确认身份；拿不到就退回原来的"群 群号"。
 */
function formatChatTitle(chatKey, name = '') {
  const m = /^group:(\d+)$/.exec(String(chatKey || ''));
  if (m) return name ? `${name}（${m[1]}）` : `群 ${m[1]}`;
  const p = /^private:(\d+)$/.exec(String(chatKey || ''));
  if (p) return name ? `${name}（${p[1]}）` : `私聊 ${p[1]}`;
  return String(chatKey || '');
}

// clampInt 用 00-core.js 里的共享版本（两边实现原本完全相同，重复声明属于隐患：
// 顶层 function 声明后者静默覆盖前者，哪天有人只改一处就会出现难以排查的不一致）。

/*
 * 滑条换算（前端显示用）。
 *
 * 换算逻辑来自 /vendor/tier-slider.js（与 src/tier-slider.js 同一份镜像）。
 * 后端保存配置时会用它**重新权威换算**档位与概率，前端这里只负责界面即时反馈。
 * 下面的 sliderToTierUI / sliderToTierUI_tierToSlider 是对共享函数的薄封装，
 * 保持既有调用点签名不变。
 */
function sliderToTierUI(pos) {
  return sliderToTier(pos);
}

/** 已保存配置 → 滑条位置（优先用存下来的位置，老配置没有就从 tier/概率反推）。 */
function sliderToTierUI_tierToSlider(st) {
  const saved = Number(st?.contextSliderPos);
  if (Number.isFinite(saved)) return Math.min(100, Math.max(0, saved));
  return tierToSlider(st?.contextTier, st?.randomPercent);
}

/** 滑条位置 → 一句话说明（给用户的即时反馈）。 */
function sliderDesc(pos) {
  const { tier, randomPercent } = sliderToTierUI(pos);
  if (tier === 1) return '<b>积极度 1/4 · 只在被 @ 时回</b>：其余消息只标记已读、不请模型出手（最省 token）';
  if (tier === 2) return '<b>积极度 2/4 · @ 或关键词才回</b>：被 @ 或命中关键词时响应';
  // 3 档概率展示必须与后端判定同源：resolveContextTier 用 Math.random()*100 与
  // randomPercent 比较（即"骰子值 < 阈值"），滑条换算出的 randomPercent 就是这个阈值。
  // 之前这里展示的是 sliderToTier 的 randomPercent 四舍五入值，而后端在保存时会
  // 重新权威换算一次 —— 两边都来自同一公式，但旧版 desc 里取整方式不同导致偶发不一致，
  // 现在统一保留一位小数（与 sliderToTier 一致）。
  if (tier === 3) return `<b>积极度 3/4 · 偶尔主动接话</b>：被 @ / 关键词必响应；此外每批普通消息有 <b>${randomPercent}%</b> 概率响应`;
  return '<b>积极度 4/4 · 每条都回</b>：任何消息都响应，且艾特/关键词/随机的判定全部失效';
}

const TIER_NAME = { 1: '只在被 @ 时回', 2: '@ 或关键词', 3: '偶尔接话', 4: '每条都回' };

/** 滑条位置 → 纯文本档位名（无 HTML 标签，供双点滑条说明文字使用）。 */
function sliderDescText(pos) {
  const { tier, randomPercent } = sliderToTierUI(pos);
  if (tier === 3) return `积极度 3/4 · 约 ${randomPercent}%`;
  return `积极度 ${tier}/4 · ${TIER_NAME[tier]}`;
}
const TIER_HINT = {
  1: '只有被 @ 时才响应，其余消息标记已读、不调模型（最省 token）',
  2: '在 1 档基础上，命中关键词也响应',
  3: '在 2 档基础上，再按概率随机响应一些消息',
  4: '任何消息都响应（改造前的行为，最费 token）'
};

function renderChatSection(c) {
  const st = c.store || {};
  // 响应档位/峰谷/指令禁言已移入「活跃设置」模态框（openActiveConfigModal），
  // 本区块只剩 主动话题 一个短块 + 两个收纳入口按钮。
  // （屏蔽名单 2026-09-21 已上移到 renderAllowSection，跟白名单作伴）

  // 2026-11-04（R177）：两个入口拆开、各自带一句人话说明 + 关键项当前值。
  // 以前并排两个按钮，一长句 hint 把两件事混着讲 —— 萌新看不出「发送与限速」
  // 里装的是思考强度、工具轮数和发网图开关，也看不出它们现在是什么状态。
  const apiCfg = c.api || {};
  const THINK_TEXT = { off: '关（最快）', low: '低', medium: '中', high: '高' };
  const thinkText = apiCfg.thinkingMode === 'off'
    ? THINK_TEXT.off
    : (THINK_TEXT[apiCfg.thinkingEffort] || '默认');
  const imageSendOn = c.security?.imageSend?.enabled === true;

return `
    <h3>回复节奏</h3>
    <div class="field" style="margin-bottom:14px">
      <button class="btn" id="open-active-config-btn">⚡ 回复积极度</button>
      <div class="hint" style="margin-top:6px">决定它什么时候接话：只在被 @ 时回 / 偶尔接话 / 每条都回。也能按时间段切换。</div>
    </div>
    <div class="field" style="margin-bottom:12px">
      <button class="btn" id="open-send-config-btn" title="温度、思考强度、单次最大工具轮数、并发会话数、失败重试次数，以及「允许机器人发送网图」的执行总开关">📨 发送与限速</button>
      <div class="hint" style="margin-top:6px">
        当前：思考 <b>${thinkText}</b> · 工具轮数 <b>${Number(apiCfg.maxRounds) || 12}</b> · 并发 <b>${Number(c.maxConcurrentRuns) || 2}</b> · 发网图 <b>${imageSendOn ? '开' : '关'}</b><br>
        另外还有发送间隔、每分钟上限、失败重试。不确定就别动。
      </div>
    </div>

    <h3>主动开话题</h3>
    <div class="checkbox-row"><input type="checkbox" class="sw" id="cfg-proactive" ${c.proactive.enabled ? 'checked' : ''} />
      <label for="cfg-proactive">冷场时按概率主动开话题</label></div>
    <div id="proactive-sub" class="fold-sub${c.proactive.enabled ? '' : ' folded'}"><div class="fold-sub-inner">
      <div class="field-row">
        <div class="field"><label>检查间隔下限（毫秒）</label><input type="number" id="cfg-pro-min" min="60000" value="${esc(c.proactive.checkIntervalMinMs)}" /></div>
        <div class="field"><label>检查间隔上限（毫秒）</label><input type="number" id="cfg-pro-max" min="120000" value="${esc(c.proactive.checkIntervalMaxMs)}" /></div>
        <div class="field"><label>触发概率 0~1</label><input type="number" id="cfg-pro-prob" step="0.05" min="0" max="1" value="${esc(c.proactive.probability)}" /></div>
      </div>
    </div></div>`;
}

function renderDesktopSection(c) {
  return `
    <!-- 2026-09-21 重排：界面 提到桌面端之前（按使用频率 —— 主题是这页最常改的，
         自启/托盘装完设一次基本不动）；页签名同步改成「界面与应用」。
         分组：界面 + 桌面端 = "软件长什么样、怎么表现"；数据管理 + 版本更新 = "维护"，
         两组之间用虚线分开（同组内只用 h3 自带下边框）。 -->
    <h3>界面</h3>
    <div class="field"><label>主题</label>
      <div class="theme-picker" id="theme-picker">
        ${['dark', 'light', 'system', '?'].map((t) => `
          <div class="theme-option${getThemePref() === t ? ' on' : ''}" data-theme-opt="${t}" role="button" tabindex="0">
            <span class="t-ico">${THEME_ICON[t]}</span>
            <span>${THEME_LABEL[t]}</span>
          </div>`).join('')}
      </div>
    </div>
    <div class="checkbox-row"><input type="checkbox" class="sw" id="cfg-showvision" ${c.ui?.showVision !== false ? 'checked' : ''} />
      <label for="cfg-showvision">模型目录显示“支持图片输入/不支持图片输入”徽标</label></div>
    <!-- 预览演示模式：原先在顶栏的 #preview-btn 已删，入口收进这里（滑动开关）。
         它不是配置项（不写 config），只切换 URL 的 #preview 哈希后重载整个界面。 -->
    <div class="checkbox-row"><input type="checkbox" class="sw" id="cfg-previewmode" ${state.preview ? 'checked' : ''} />
      <label for="cfg-previewmode">预览演示模式（用模拟数据展示消息与用量页，不影响真实机器人）</label></div>
    <div class="field"><label>界面刷新间隔（毫秒）</label><input type="number" id="cfg-refreshms" min="1000" step="1000" value="${esc(c.ui?.refreshMs ?? 15000)}" /></div>

    <!-- 外观个性化（R40）：颜色 / 底色 / 不透明度 / 背景图。
         同在「界面」组里（都是"软件长什么样"），所以只用 h3 自带下边框、不加虚线。 -->
    <h3>外观个性化</h3>
    <div class="field"><label>强调色（按钮、链接、选中态的那一抹颜色）</label>
      <div class="swatch-row" id="accent-swatches">
        ${ACCENT_PRESETS.map(([hex, name]) => `
          <span class="swatch${String(c.ui?.accent || '').toLowerCase() === hex ? ' on' : ''}"
                data-accent="${hex}" title="${esc(name)} ${hex}" role="button" tabindex="0"
                style="--sw:${hex}"></span>`).join('')}
        <span class="swatch swatch-reset${c.ui?.accent ? '' : ' on'}" data-accent="" title="跟随主题（默认）" role="button" tabindex="0">跟随主题</span>
      </div>
      <div style="display:flex;gap:8px;align-items:center;margin-top:6px">
        <input type="color" id="cfg-accent" value="${esc(isHexColor(c.ui?.accent) ? c.ui.accent : (c.ui?.accent ? '#5b8cff' : '#5b8cff'))}" style="width:44px;height:28px;padding:0" />
        <input type="text" id="cfg-accent-hex" value="${esc(c.ui?.accent || '')}" placeholder="#5b8cff（留空=跟随主题）" style="width:180px" />
      </div>
    </div>
    <div class="field"><label>界面底色（窗口最底层的颜色）</label>
      <div class="swatch-row" id="bg-swatches">
        ${BG_PRESETS.map(([hex, name]) => `
          <span class="swatch${String(c.ui?.bgColor || '').toLowerCase() === hex ? ' on' : ''}"
                data-bg="${hex}" title="${esc(name)} ${hex}" role="button" tabindex="0"
                style="--sw:${hex}"></span>`).join('')}
        <span class="swatch swatch-reset${c.ui?.bgColor ? '' : ' on'}" data-bg="" title="跟随主题（默认）" role="button" tabindex="0">跟随主题</span>
      </div>
      <div style="display:flex;gap:8px;align-items:center;margin-top:6px">
        <input type="color" id="cfg-bgcolor" value="${esc(isHexColor(c.ui?.bgColor) ? c.ui.bgColor : '#0e1013')}" style="width:44px;height:28px;padding:0" />
        <input type="text" id="cfg-bgcolor-hex" value="${esc(c.ui?.bgColor || '')}" placeholder="#0e1013（留空=跟随主题）" style="width:180px" />
      </div>
    </div>
    <div class="field"><label>底色不透明度：<b id="framealpha-val">${clampInt(c.ui?.frameAlpha, 0, 100, 100)}</b>%</label>
      <input type="range" id="cfg-framealpha" min="0" max="100" step="1" value="${clampInt(c.ui?.frameAlpha, 0, 100, 100)}" style="width:260px" />
      <div class="hint">调低后窗口底色变半透明：设了背景图就能透出图片。⚠️ 没有背景图时<b>不会</b>透出桌面 —— 主窗口按不透明窗口建（为了避开"透明窗口只显示第一帧就冻结"那条已知问题，见 electron/main.js 的 R46 记录），桌面透不上来。想看到桌面请用下面的「整窗不透明度」。</div>
    </div>
    <div class="field"><label>整窗不透明度：<b id="winopacity-val">${clampInt(c.ui?.winOpacity, 30, 100, 100)}</b>%</label>
      <input type="range" id="cfg-winopacity" min="30" max="100" step="1" value="${clampInt(c.ui?.winOpacity, 30, 100, 100)}" style="width:260px" />
      <div class="hint">整个窗口（含文字）一起变淡，适合长期挂在一边偷看群消息。仅桌面端生效。</div>
    </div>
    <div class="field">
      <button class="btn btn-small" id="cfg-uicustom-reset" type="button">↺ 外观恢复默认</button>
      <span class="hint" id="cfg-uicustom-hint" style="margin-left:8px"></span>
      <!-- 2026-12-04（第二批 B5）：原提示写"不动下面的界面背景"，但 07-settings-events.js:491-505
           的确认与 clearBgImage() 确实会清掉本地背景图 —— 两处矛盾让用户按"背景安全"点下去
           却丢了图。按"不改变核心功能"约束，统一文案为如实告知，在确认前就能看清作用域。 -->
      <div class="hint">重置本节的颜色与透明度（强调色 / 界面底色 / 底色不透明度 / 整窗不透明度），<b>同时会清除本地背景图</b>；壁纸来源（小红车 / Wallpaper Engine）不受影响。若只想改颜色，请逐项调整，不要点此按钮。</div>
    </div>

    <!-- ── 界面背景（2026-10-23 晚合入）────────────────────────────────────
         原来「本地背景图」在「外观个性化」里、小红车壁纸是独立一级页，两处分开导致
         一个必然踩的坑：两层背景其实是**互斥**的，而 WE 壁纸优先 ——
         01-base.css 里有一条 html[data-wp='on'] #app-bg { display: none }，
         壁纸一启用，本地图被整层隐藏。用户在设置里选完图看不到任何变化，只会以为按钮坏了。
         所以这里把两种来源摆到同一屏，并明确标出「当前生效的是哪一层」。

         两层的存储与渲染链路完全不同，不要混：
           ① 本地图片  config.ui.bgImage（图片由主进程复制进数据目录）→ #app-bg 的 background-image
           ② WE 壁纸   localStorage['wp-console-bg']（{id,title,blur,dim,monet,fit}）
                        → html[data-wp='on'] + #wp-bg-video / #wp-bg-img（真媒体层）
         状态行由 07-settings-events.js 的 refreshBgStatus() 刷新，这里只给首帧内容。 -->
    <h3 id="settings-bg">界面背景</h3>
    <div class="field">
      <div class="hint" id="cfg-bgstatus" style="font-size:12px">${(() => {
        // 运行时才执行（renderSettings 由用户点设置页触发），此时 14-wallpaper.js 早已就位；
        // typeof 守卫只防"纯核心部署、壁纸模块被摘掉"这一种情况。
        const wp = typeof wpCfgLoad === 'function' ? wpCfgLoad() : null;
        const wpOn = !!(wp && wp.id);
        const local = String(c.ui?.bgImage || '').trim();
        // 注意 bg-we- 前缀的图是本项目"旧版自动抓的小红车缩略图"，不是用户自己选的图，
        // 口径与 00-core.js 的 applyUiCustom 保持一致（那里用 autoThumb 判定是否让位给壁纸）。
        const localIsAutoThumb = local.startsWith('bg-we-');
        if (wpOn) return `<b style="color:var(--accent)">当前生效：Wallpaper Engine 壁纸</b>（${esc(wp.title || wp.id)}）${local ? '　·　本地图片已被隐藏' : ''}`;
        if (local && !localIsAutoThumb) return `<b style="color:var(--accent)">当前生效：本地图片</b>（${esc(local)}）`;
        if (local) return `<b style="color:var(--accent)">当前生效：自动缩略图</b>（${esc(local)}，壁纸模块的降级兜底）`;
        return '当前生效：无 —— 只有界面底色。两层背景都没有启用。';
      })()}</div>
      <div class="hint">两层<b>互斥</b>：挂上壁纸后本地图片不显示，选了本地图片会顺手把壁纸撤下来。想同时"有图"和"动态"，只能二选一。</div>
    </div>

    <div class="field"><label>① 本地图片（一张静态图）</label>
      <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
        <button class="btn btn-small" id="cfg-bg-pick" type="button">🖼 选择图片</button>
        <!-- 清除（R50）：没有背景图时禁用 —— 可点但点了只是把空值再写一遍，
             视觉上一枚"能点的危险按钮"摆在"没有东西可清"的地方也很违和 -->
        <button class="btn btn-small btn-danger" id="cfg-bg-clear" type="button" ${c.ui?.bgImage ? '' : 'disabled'} title="${c.ui?.bgImage ? '移除当前背景图' : '还没有设置背景图'}">清除</button>
        <select id="cfg-bgfit" style="width:120px">
          ${[['cover', '铺满裁剪'], ['contain', '完整显示'], ['repeat', '平铺']].map(([v, t]) => `<option value="${v}" ${String(c.ui?.bgFit || 'cover') === v ? 'selected' : ''}>${t}</option>`).join('')}
        </select>
      </div>
      <div class="field" style="margin-top:8px"><label>背景图暗化：<b id="bgdim-val">${clampInt(c.ui?.bgDim, 0, 85, 0)}</b>%</label>
        <input type="range" id="cfg-bgdim" min="0" max="85" step="1" value="${clampInt(c.ui?.bgDim, 0, 85, 0)}" style="width:260px" /></div>
      <div class="hint" id="cfg-bg-hint">${c.ui?.bgImage ? `已设置：${esc(c.ui.bgImage)}（图片已复制到数据目录，换电脑不会丢）` : '未设置。选好图片后，把上面的「底色不透明度」调低就能看到它。'}</div>
    </div>

    <div class="field"><label>② Wallpaper Engine 壁纸（小红车，可动）</label>
      <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
        <span class="hint" id="cfg-wp-current" style="font-size:12px"></span>
      </div>
      <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-top:8px">
        <button class="btn btn-small" id="cfg-open-wallpaper" type="button">🎨 打开壁纸库…</button>
        <button class="btn btn-small btn-danger" id="cfg-wp-off" type="button">关闭壁纸</button>
        <!-- 自动撤壁纸时会把原选择备份到 wp-console-bg-prev，这里给一条退路 ——
             否则"选了本地图，回来发现壁纸没了、还得重新在几百张里找"又是一个坑。 -->
        <button class="btn btn-small" id="cfg-wp-restore" type="button" hidden>↩ 恢复上次的壁纸</button>
      </div>
      <div class="hint">模糊、压暗、字体、莫奈取色这些只对壁纸生效的选项，在壁纸库里调（点上面的按钮弹出来，选完点「关闭」就回到这里）。</div>
    </div>

    <h3>桌面端</h3>
    <div class="checkbox-row"><input type="checkbox" class="sw" id="cfg-autostart" ${c.server?.autoStart ? 'checked' : ''} />
      <label for="cfg-autostart">开机自启</label></div>
    <div class="checkbox-row"><input type="checkbox" class="sw" id="cfg-closetray" ${c.server?.closeToTray !== false ? 'checked' : ''} />
      <label for="cfg-closetray">关闭主窗口时最小化到托盘</label></div>

    <!-- P1（2026-11-16）：控制台令牌首次启动自动生成并落盘，空 token 不再全放行。
         2026-11-18：改成普通人看得懂的表述 + 默认打码（避免随手截图把钥匙发出去）。 -->
    <div class="field" style="margin-top:10px">
      <label>控制台访问令牌 <span class="hint" style="font-weight:400">（高级，平时不用管）</span></label>
      <div class="hint" style="margin:-2px 0 8px">这是本机控制台的「钥匙」：只在你用脚本或别的程序调用这个软件时才用得上。没有它，别的程序就没法读你的配置、替你发消息或清数据。</div>
      <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
        <input type="password" id="cfg-console-token" readonly value="${esc(c.server?.token || '')}" style="flex:1;min-width:240px;font-family:ui-monospace,Consolas,monospace" />
        <button class="btn btn-small" id="cfg-console-token-show" type="button">显示</button>
        <button class="btn btn-small" id="cfg-console-token-copy" type="button">复制</button>
        <button class="btn btn-small" id="cfg-console-token-rotate" type="button">换一把</button>
      </div>
      <div class="hint" style="color:#e5534b">⚠️ 别截图、也别发给别人 —— 拿到它的人可以在你这台电脑上操作这个软件。</div>
      <details style="margin-top:6px">
        <summary class="hint" style="cursor:pointer">给脚本 / 开发者看：怎么带这把钥匙</summary>
        <div class="hint">请求头带 <code>x-console-token: &lt;令牌&gt;</code>（GET 也可以用 <code>?token=&lt;令牌&gt;</code>）；用浏览器打开控制台则访问 <code>http://127.0.0.1:&lt;端口&gt;/?token=&lt;令牌&gt;</code>。令牌另存一份在 <code>&lt;数据目录&gt;/console-token</code>。点「换一把」后旧令牌立即失效。</div>
      </details>
    </div>

    <!-- ── 桌面悬浮小窗（2026-10-20）──
         打开后桌面右下角（默认）出现一张无边框小卡片：今日调用 / 估算成本 /
         总 Token / 缓存命中率 + 机器人连接状态。数据走 /api/status 轮询，
         与主界面顶栏同一个接口。卡片整体可拖动移位；右键有菜单（置顶 /
         鼠标穿透 / 尺寸三档 / 关闭）。改动即时生效（主进程 1 秒内同步）。 -->
    <div class="checkbox-row"><input type="checkbox" class="sw" id="cfg-widget-enabled" ${c.widget?.enabled !== false ? 'checked' : ''} />
      <label for="cfg-widget-enabled">显示桌面悬浮小窗（用量 / 命中率 / 机器人状态）</label></div>
    <div class="field" id="cfg-widget-opts" style="${c.widget?.enabled !== false ? '' : 'opacity:.45;pointer-events:none'}">
      <div class="field-row">
        <div class="field"><label>尺寸</label>
          <select id="cfg-widget-size" style="width:120px">
            ${[['s', '小'], ['m', '中'], ['l', '大']].map(([v, t]) => `<option value="${v}" ${(c.widget?.size || 'm') === v ? 'selected' : ''}>${t}</option>`).join('')}
          </select></div>
        <div class="field"><label>刷新间隔（毫秒）</label>
          <input type="number" id="cfg-widget-refresh" min="1000" step="500" max="60000" value="${clampInt(c.widget?.refreshMs, 1000, 60000, 2500)}" /></div>
      </div>
      <div class="checkbox-row"><input type="checkbox" class="sw" id="cfg-widget-top" ${c.widget?.alwaysOnTop !== false ? 'checked' : ''} />
        <label for="cfg-widget-top">总是置顶（压在其他窗口上面）</label></div>
      <div class="checkbox-row"><input type="checkbox" class="sw" id="cfg-widget-click" ${c.widget?.clickThrough ? 'checked' : ''} />
        <label for="cfg-widget-click">鼠标穿透（点它不会抢焦点；开启后小窗右键菜单会失效，用托盘菜单或这里关掉）</label></div>
      <div class="checkbox-row"><input type="checkbox" class="sw" id="cfg-widget-edgehide" ${c.widget?.edgeHide !== false ? 'checked' : ''} />
        <label for="cfg-widget-edgehide">贴边自动收起（拖到屏幕边缘会收起成一条细缝，鼠标移近即展开，和 QQ 一样）</label></div>
      <div class="field-row">
        <div class="field"><label>背景不透明度</label>
          <div style="display:flex;align-items:center;gap:10px">
            <input type="range" id="cfg-widget-opacity" min="30" max="100" step="1" value="${clampInt(c.widget?.opacity, 30, 100, 50)}" style="width:260px" />
            <span id="cfg-widget-opacity-val" style="min-width:40px;text-align:right">${clampInt(c.widget?.opacity, 30, 100, 50)}%</span>
          </div>
          <div class="hint" style="margin-top:4px">50% = 默认的半透明卡片。100% = 不透明深色小卡；关掉「真·透明背景」时，100% 以下会走 Windows 11 acrylic 毛玻璃背板（真模糊桌面）。拖动时小窗即时跟随；调过 100% 这条线会重建一次小窗，位置和贴边状态都不变。若你的系统上小窗显示异常，调回 100% 即可。</div>
        </div>
      </div>
      <div class="checkbox-row"><input type="checkbox" class="sw" id="cfg-widget-transparent" ${c.widget?.transparent !== false ? 'checked' : ''} />
        <label for="cfg-widget-transparent">真·透明背景（实验：部分电脑上透明窗口会冻结不刷新，出问题关掉此项即可）</label></div>
      <div class="hint">小窗整体可拖动换位置；右键菜单里也能改置顶 / 穿透 / 尺寸 / 不透明度、或直接关闭。默认档 = 本项<b>开</b> + 不透明度 50%：卡片浮在桌面上、直接看见桌面。<br>
        <b>两种"透明"不是一回事，按需选一个：</b><br>
        · 想要<b>直接看见桌面</b>（卡片浮在桌面上、四角是真圆角）→ 保持本项打开，再用「背景不透明度」调卡片浓淡；<br>
        · 想要<b>磨砂玻璃</b>（背后桌面被糊掉）→ 关掉本项，把「背景不透明度」调到 60~85%。<br>
        本项是实验档：它不糊桌面（系统限制），且部分电脑上会冻结不刷新 —— 真出问题就关掉它、把不透明度调回 100%。</div>
    </div>

    <div class="settings-divider"></div>
    <h3>数据管理</h3>
    <div class="field"><label>用户数据目录</label>
      <div style="display:flex;gap:8px">
        <input type="text" id="cfg-datadir" readonly value="${esc(state.dataDir || '（加载中…）')}" style="flex:1" />
        <button class="btn btn-small" id="copy-datadir-btn" type="button">复制路径</button>
        <button class="btn btn-small" id="open-datadir-btn" type="button">打开文件夹</button>
      </div>
      <div class="hint">所有用户数据（配置、聊天记录、记忆、表情包）都存在这个目录里。建议定期复制一份到别处备份。</div>
    </div>
    <div class="field">
      <button class="btn btn-small" id="clear-image-cache-btn">清理图片缓存</button>
      <span class="hint" id="clear-image-cache-hint" style="margin-left:10px">图片缓存会保留 3 天、最多 2GB；只删缓存图片，不影响聊天记录、记忆和表情库。</span>
    </div>
    <div class="danger-zone">
      <div class="dz-title">⚠️ 危险区</div>
      <div class="dz-sub">下面的操作会删除数据且<b>不可恢复</b>。动手前建议先点上面的「打开文件夹」，把整个 data/ 目录复制一份。</div>
      <div class="field">
        <button class="btn btn-danger" id="reset-data-btn">重置为初始形态</button>
        <span class="hint" id="reset-data-hint" style="margin-left:10px"></span>
        <div class="hint" style="margin-top:6px">删除所有用户数据：配置（API Key、模型、白名单）、聊天记录、长期记忆、表情包库。</div>
      </div>
    </div>
    <h3>版本更新</h3>
    <div class="field"><label>当前版本 <b id="update-current">…</b><span id="update-status-text">${updateAvailable ? '<b style="color:var(--orange)">；发现新版本</b>' : '；检查线上是否有新版本'}</span></label>
      <div style="display:flex;gap:10px;align-items:center">
        <button class="btn btn-small" id="check-update-btn">检查更新</button>
        <span class="hint" id="update-hint" style="margin:0"><span id="update-hint-text"></span><button class="btn btn-small" id="apply-update-btn" style="display:none;margin-left:6px">一键更新</button><button class="btn btn-small" id="cancel-update-btn" style="display:none;margin-left:6px">取消更新</button><a id="update-download-link" href="https://github.com/Mashiroxun/Chat-Agent/releases/latest" target="_blank" rel="noopener" style="display:none;margin-left:6px">去下载</a></span>
      </div></div>`;
}

function renderOnebotSection(c) {
  /* 2026-10-23：协议端解耦后的「连接 QQ」分区。
     本分区只剩两件事：
       ① 启动机器人的 QQ（一键启动 = **只启动 QQ**；协议端由用户自装、自启）；
       ② 连接地址与令牌（协议端默认 3001/3000，改了才需要动）。
     随内置协议端一起删掉的控件：自动拉起 SnowLuma、SnowLuma 程序目录、打开文件夹。
     状态说明：renderSettings 是同步渲染，QQ 运行态是异步接口 —— 这里先渲染占位
     （disabled 按钮 + "正在读取"），bindSettingsEvents 里的 qbRefresh() 拉到状态后
     **只更新这块的文字与按钮态**，不重建表单（绑定不丢）。 */
  const proto = c.protocol || {};
  return `
    <h3 id="settings-onebot">连接 QQ（启动与登录）</h3>
    <div class="hint" style="margin-bottom:10px">「一键启动」只负责启动机器人用的 QQ。协议端（SnowLuma 或 NapCat）由你自己安装、自己启动 —— 两者默认端口一致，装好就能连上。连接状态与排查在「工具 → 连接」页。</div>
    <div class="sl-quickbar" id="settings-quickbar">
      <span class="sl-quickbar-text" id="quick-start-text">正在读取 QQ 状态…</span>
      <button class="btn btn-small btn-primary" id="quick-start-btn" disabled>…</button>
      <span id="quick-start-hint" class="sl-hint"></span>
    </div>

    <h3 style="margin-top:22px">QQ 来源</h3>
    <div class="hint" style="margin-bottom:10px">当前窗口只负责这个账号的 QQ，每个账号要登录不同的 QQ。推荐直接用你电脑里已装的 QQ；多开时再给这个号「装独立副本」，或用另一份 QQ 登录。下面的「装独立副本」是可选隔离方案，不装也能用。</div>
    <div class="field">
      <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
        <button class="btn btn-small" id="qq-portable-start-btn" title="启动应用自带的便携版 QQ（装了独立副本才有意义）" style="display:none">单独启动便携 QQ</button>
        <button class="btn btn-small" id="qq-install-btn" title="复制一份独立的 QQ 副本（1~2GB，需几分钟），和你自己的 QQ 完全分开；需要先把 QQ 完全退出" style="display:none">装独立副本（可选）</button>
        <span id="qq-portable-state" class="hint" style="margin:0">正在读取 QQ 状态…</span>
      </div>
      <div class="hint" id="qq-portable-hint" style="margin-top:6px"></div>
    </div>

    <h3 style="margin-top:22px">连接</h3>
    <div class="field-row">
      <div class="field"><label>WebSocket 地址（收消息）</label><input type="text" id="cfg-wsurl" value="${esc(proto.wsUrl || '')}" />
        <div class="hint" style="margin-top:4px">协议端的 OneBot v11 正向 WS，默认 ws://127.0.0.1:3001。</div></div>
      <div class="field"><label>HTTP 地址（发消息）</label><input type="text" id="cfg-httpurl" value="${esc(proto.httpUrl || '')}" />
        <div class="hint" style="margin-top:4px">协议端的 OneBot HTTP 接口，默认 http://127.0.0.1:3000。</div></div>
      <div class="field"><label>WebSocket 令牌</label>
        <div style="display:flex;gap:8px">
          <input type="password" id="cfg-obtoken" data-secret="1" value="" placeholder="${proto.hasAccessToken ? '已保存，留空不修改；输入新令牌可替换' : '协议端没设令牌就留空'}" autocomplete="new-password" style="flex:1" />
          <button class="btn btn-small" id="cfg-obtoken-toggle" type="button">显示</button>
          <button class="btn btn-small" id="cfg-obtoken-clear" type="button" title="清除已保存的 WS 令牌">清除</button>
        </div>
        <div class="hint" style="margin-top:4px">连接密码，防止别的程序连你的机器人。要和协议端里填的一致。改完点下方「保存并重连」立即生效。</div></div>
      <div class="field"><label>HTTP 令牌（与 WS 不同时才填）</label>
        <div style="display:flex;gap:8px">
          <input type="password" id="cfg-obhttptoken" data-secret="1" value="" placeholder="${proto.hasHttpAccessToken ? '已保存，留空不修改；输入新令牌可替换' : '留空 = 与 WS 令牌相同'}" autocomplete="new-password" style="flex:1" />
          <button class="btn btn-small" id="cfg-obhttptoken-toggle" type="button">显示</button>
          <button class="btn btn-small" id="cfg-obhttptoken-clear" type="button" title="清除已保存的 HTTP 令牌">清除</button>
        </div>
        <div class="hint" style="margin-top:4px">同上；两个令牌相同就填一样的。改完点下方「保存并重连」立即生效。</div></div>
    </div>
    <div class="settings-conn-actions">
      <button class="btn btn-small btn-primary" id="settings-ob-apply" type="button">保存并重连</button>
      <span class="hint" id="settings-ob-apply-hint" role="status" aria-live="polite"></span>
    </div>
    <div class="hint">地址与令牌会自动保存；点「保存并重连」立即用新值重连。换了端口、加了令牌、或者双开（端口带偏移）时才需要动这里。</div>`;
}

/**
 * 刷新 Skill 状态（后端判定结果）。
 * 单独抽出来是因为开关切换后需要立即重取，而不是等下一次 loadSettings。
 */
/**
 * 拉取技能/插件列表（内存态）。**不含磁盘重扫** —— 想让新放入的目录
 * 被看到，走 rescanSkills()。
 */
async function loadSkillsStatus() {
  try {
    const data = await api('/api/skills');
    state.skills = data.skills || [];
    state.skillsSummary = data.summary || {};
    state.uninstalledSkills = data.uninstalled || [];
  } catch {
    /* 取不到就保持原值，不覆盖成空列表造成"条目都不见了"的假象 */
  }
}

/**
 * 重扫磁盘并刷新列表：技能/插件页「刷新」按钮的完整动作。
 * 之前刷新只重读内存注册表，后台文件监听一旦丢事件（目录删除重建、
 * 网络盘、杀毒软件），放进去的新插件无论点多少次刷新都看不到。
 * 现在先 POST /api/skills/reload 让后端真正重扫；接口不可用时退回
 * 普通列表拉取（不比旧行为差）。
 */
async function rescanSkills({ quiet = false } = {}) {
  try {
    const r = await api('/api/skills/reload', { method: 'POST' });
    if (r && r.skills) {
      state.skills = r.skills;
      state.skillsSummary = r.summary || {};
      // 重扫接口的响应没有 uninstalled 字段，补拉一次（很轻，还能顺带拿脱敏配置）
      await loadSkillsStatus();
      if (!quiet && r.failed?.length) {
        console.warn('[skill] 本次重扫失败条目：', r.failed);
      }
      return r;
    }
  } catch (e) {
    console.warn('[skill] 重扫请求失败：', e?.message || e);
  }
  await loadSkillsStatus();
  return null;
}

/**
 * 技能设置弹窗。
 *
 * 为什么把设置放在技能自己的弹窗里（而不是塞进设置页）：
 *   · 这些字段**只对这个技能有意义** —— 分散在全局设置页里，用户根本对不上号
 *   · 技能页本来就该是"这个技能能配什么"的唯一入口
 *   · 开关和设置放在一起，改完立刻能看到状态徽章变化
 *
 * 表单**完全按 manifest 的 configSchema 渲染**，前端不硬编码任何字段名 ——
 * 加一个新技能、加一个字段，这里一行都不用改。
 * 支持的 type：boolean（复选框）/ number（数字输入）/ enum（下拉）/ string（文本框）
 * 另外 secret: true 的字段用密码框，且留空 = 不修改（后端也按同一约定处理）。
 */
/**
 * 生成技能设置弹窗的 HTML（**纯函数**，不碰 DOM）。
 *
 * 拆出来的唯一目的是可测：这次改动的重点是视觉层级
 * （名字用等宽大字、介绍用正文小字、模态框加宽），
 * 埋在 DOM 操作里就只能靠肉眼看，改坏了没人发现。
 *
 * @returns {{ html: string } | { error: string }}
 */
function renderSkillSettingsModal(skill) {
  if (!skill) return { error: '技能不存在' };
  const skillId = skill.id;
  const schema = skill.configSchema || {};
  const values = skill.settings || {};
  // 界面入口（configSchema 里 type:'action' 的条目）**不在这里**：后端在
  // normalizeManifest 阶段就把它们摘出来、校验好、拼好 URL，放在 skill.panels 上
  // （见 src/skills/panel.js）。所以下面 schema 里剩下的全是"真配置项"，
  // 前端不必再过滤一遍，也不必再把它从「共 N 项设置」里减掉。
  //
  // 安全缓解（2026-12-06）：面板与主控制台同源，未启用/加载失败的插件不渲染
  // 面板入口。真正的隔离要等独立 origin/sandbox 架构改造，不能靠前端按钮当边界。
  const panels = (skill.enabled === true && skill.loaded !== false && Array.isArray(skill.panels))
    ? skill.panels
    : [];
  // 2026-12-06（P1 纵深）：未启用的插件不提供面板入口。面板是同源 iframe，
  // 其脚本能访问父窗口；至少不要让用户从"已关闭/未信任"的模块一步打开它。
  const panelsEnabled = skill.enabled === true;
  // internal 字段（列表/对象类）不渲染成表单输入 —— 它们由专用界面管理。
  // 但仍然要在弹窗里列出来并说明去哪改，否则用户会以为"这个设置根本不存在"。
  const allKeys = Object.keys(schema);
  const internalKeys = allKeys.filter((k) => schema[k]?.type === 'internal');
  const keys = allKeys.filter((k) => schema[k]?.type !== 'internal');
  if (!allKeys.length && !panels.length) return { error: '这个技能没有可配置项' };

  const fieldHtml = (key) => {
    const d = schema[key] || {};
    const v = values[key] ?? d.default ?? '';
    const label = esc(d.label || key);
    const hint = d.description ? `<div class="hint">${esc(d.description)}</div>` : '';
    const id = `skset-${esc(skillId)}-${esc(key)}`;
    // secret：用密码框 + 占位符提示"留空不改"，避免把脱敏值当明文回填
    const isSecret = d.secret === true;
    // 长文本字段跨整行：窄列里换行会碎成一条，读起来很累
    const isWide = d.type === 'string' && (d.multiline === true || String(d.description || '').length > 60);
    const cls = 'field' + (isWide ? ' field--wide' : '');

    let input;
    if (d.type === 'boolean') {
      // 整行做成可点区域：单摆一个小复选框在宽弹窗里像没渲染完
      input = `<label class="skill-toggle-row">
        <input type="checkbox" class="sw" id="${id}" data-key="${esc(key)}" data-type="boolean" ${v ? 'checked' : ''} />
        <span class="st-text">${v ? '已开启' : '已关闭'}</span>
      </label>`;
    } else if (d.type === 'number') {
      input = `<input type="number" id="${id}" data-key="${esc(key)}" data-type="number" value="${esc(v)}" step="any" />`;
    } else if (d.type === 'enum' && (Array.isArray(d.values) || Array.isArray(d.options))) {
      // 枚举渲染成下拉：值写错会让技能行为异常，下拉从根上避免手抖。
      // 两种写法都支持：
      //   values:  ['a','b']                —— 值即显示文本
      //   options: [{ value, label }]       —— 值/显示分离（如把 0~3 档显示成中文档位）
      const opts = Array.isArray(d.options)
        ? d.options.map((o) => ({ value: o?.value, label: o?.label ?? o?.value }))
        : d.values.map((x) => ({ value: x, label: x }));
      input = `<select id="${id}" data-key="${esc(key)}" data-type="enum">${
        opts.map((o) => `<option value="${esc(o.value)}" ${String(v) === String(o.value) ? 'selected' : ''}>${esc(o.label)}</option>`).join('')
      }</select>`;
    } else {
      input = `<input type="${isSecret ? 'password' : 'text'}" id="${id}" data-key="${esc(key)}" data-type="string" value="${isSecret ? '' : esc(v)}" placeholder="${isSecret ? (v ? '已设置（留空 = 不修改）' : '未设置') : ''}" autocomplete="off" />`;
    }
    return `<div class="${cls}"><label>${label}${d.secret ? ' 🔒' : ''}</label>${input}${hint}</div>`;
  };

  return { html: `<div class="modal skill-modal" role="dialog" aria-modal="true" aria-label="${esc(skill.name)} 设置">
    <div class="skill-modal__head">
      <div class="skill-modal__titles">
        <div class="skill-modal__name">
          ${esc(skill.name)}
          <span class="skill-modal__ver">v${esc(skill.version || '')}</span>
        </div>
        <div class="skill-modal__id">${esc(skillId)}</div>
        <div class="skill-modal__desc">${esc(skill.description || '（这个技能没有写介绍）')}</div>
      </div>
      <button class="icon-btn" id="skset-x" title="关闭" aria-label="关闭">✕</button>
    </div>
    <div class="skill-modal__body">
      <div class="skill-modal__note">
        ${keys.length
          ? `共 <b>${keys.length}</b> 项设置 · 保存在 <code>config.skills['${esc(skillId)}']</code>，只有这个技能会读到它们。`
          : '这个技能没有可调设置。'}
      </div>
      ${panels.length ? `<div class="skill-panels">
        <div class="skill-panels__head">界面</div>
        ${panels.map((p) => `<div class="skill-panel-row">
          <div class="skill-panel-row__text">
            <div class="skill-panel-row__label">${p.icon ? `${esc(p.icon)} ` : ''}${esc(p.label)}</div>
            ${p.description ? `<div class="hint">${esc(p.description)}</div>` : ''}
          </div>
          ${p.url
            ? `<button class="btn btn-small" type="button" data-skill-panel="${esc(p.url)}" data-skill-panel-title="${esc(p.label)}" ${panelsEnabled ? '' : 'disabled'} title="${panelsEnabled ? '打开插件自带页面' : '插件未启用：先启用插件再打开面板'}">${esc(p.button)}${panelsEnabled ? '' : '（未启用）'}</button>`
            : `<span class="skill-panel-row__bad">打不开：${esc(p.problem || '入口配置有误')}</span>`}
        </div>`).join('')}
      </div>` : ''}
      <div class="skill-form">${keys.map(fieldHtml).join('')}</div>
      ${internalKeys.length ? `<div class="skill-modal__internal">
        <div class="skill-modal__internal-head">以下设置不在这里改</div>
        ${internalKeys.map((k) => `<div class="skill-modal__internal-item"><b>${esc(schema[k].label || k)}</b><br />${esc(schema[k].description || '')}</div>`).join('')}
      </div>` : ''}
    </div>
    <div class="skill-modal__foot">
      <!-- 上传到市场：从卡片上收进来（卡片只留开关 + 设置，低频动作不常驻） -->
      <button class="btn btn-small" id="skset-upload" title="把这个条目发布到社区市场">上传到市场</button>
      <span class="skill-modal__foot-tip">改动即时生效，无需重启</span>
      <span class="spacer"></span>
      <button class="btn btn-small" id="skset-cancel">取消</button>
      <button class="btn btn-primary" id="skset-save">保存</button>
    </div>
  </div>` };
}

/**
 * 打开插件自带的静态页。
 *
 * ⚠️ 这里**只接收后端算好的 URL**（`skill.panels[].url`），前端不拼路径。
 * 为什么：这条通道的三段 —— 后端静态服务、这个弹层、插件侧的 `api.panel` ——
 * 必须对同一套路径规则与编码方式达成一致。前端要是自己拼一遍，两处拼法一旦
 * 有分歧（多一个斜杠、少一次 encodeURIComponent），症状就是"点了白屏"且不报错。
 * 规则与拼装都在 src/skills/panel.js，后端在加载时就校验完并算好 URL。
 *
 * 后端把 `<APP_ROOT>/plugins|skills/<id>/` 与 `<DATA_DIR>/plugin-data/<id>/`
 * 只读挂在 `/plugin-panel/<id>/` 下（见 src/app.js 静态服务的"插件自带页面"分支），
 * 插件因此可以在**不改 UI 代码**的前提下提供自己的界面 —— 表情库查看器、
 * 日志面板、配置向导之类。
 *
 * 为什么用 iframe 而不是把插件 HTML 注进来：
 *   ① 插件页有自己的 `<script>`，注进来会被主页面 CSP 的 script-src 'self' 拦掉；
 *   ② 它的 `<style>` 会串味到整个控制台；
 *   ③ iframe 能隔离布局与样式，但它与主控制台**同源**（不是安全沙箱）——
 *      面板脚本仍可访问父页面；独立 origin/sandbox 架构改造完成前，入口只对
 *      已启用插件开放，并在打开前明确告知用户。
 * 代价是插件页要自己再发一次请求，且只能读 `/plugin-panel/` 与 `/api` 的公开数据。
 *
 * @param {string} url    形如 /plugin-panel/<id>/panel/viewer.html（后端产出，已编码）
 * @param {string} title  弹层标题（取 panel.label）
 */
async function openPluginPanel(url, title) {
  // 只认自家前缀：URL 来自 /api/skills 的响应，正常一定是后端 panelUrl() 的产物，
  // 但它是可以被插件间接影响的数据（label/panel 都在插件目录里），多一道形状检查。
  const src = String(url || '');
  if (src.indexOf('/plugin-panel/') !== 0) { qaAlert('这个入口没有可打开的页面'); return; }

  // ⚠️ 2026-10-28（黑屏崩溃排查）：同一时刻只允许一个面板弹层。
  // 连点 / 双击会叠出多个 overlay + iframe，而表情库这一页要加载 78 张本地图（30MB，
  // 含 9 个 1.5–3.7MB 的 GIF）+ 25 张热链 —— 每多一层 iframe，图片解码与合成内存就翻一倍。
  // 本机 12:15 起连续 5 次渲染进程崩溃（0xC000001D），这是可疑的放大器之一。
  if (document.querySelector('.plugin-panel-overlay')) return;
  // 2026-12-06（P1 纵深）：面板是同源 iframe，插件页面脚本能访问父窗口；
  // 在不动 sandbox（会破坏插件页面）的前提下，至少让用户明确知道风险再打开。
  if (typeof qaConfirm === 'function') {
    const ok = await qaConfirm({
      title: '打开插件面板',
      message: '面板与主控制台同源，仅打开可信插件。\n\n'
        + `即将打开「${String(title || '插件页面')}」。面板里的脚本可以读取主控制台的页面与会话数据；`
        + '请只打开你信任的插件提供的页面。',
      confirmText: '仍然打开',
      cancelText: '取消'
    });
    if (!ok) return;
  }

  const layer = document.createElement('div');
  layer.className = 'modal-overlay plugin-panel-overlay';
  layer.innerHTML = `<div class="skill-modal plugin-panel-modal" role="dialog" aria-modal="true" aria-label="${esc(title || '插件页面')}">
    <div class="skill-modal__head">
      <div class="skill-modal__titles">
        <div class="skill-modal__name">${esc(title || '插件页面')}</div>
        <div class="skill-modal__id">${esc(src)}</div>
      </div>
      <button class="icon-btn" id="ppanel-x" title="关闭" aria-label="关闭">✕</button>
    </div>
    <div class="plugin-panel__body">
      <iframe class="plugin-panel__frame" src="${esc(withConsoleToken(src))}" referrerpolicy="no-referrer" title="${esc(title || '插件页面')}"></iframe>
      <div class="plugin-panel__fallback" hidden>
        <div class="plugin-panel__fallback-title">页面没能加载出来</div>
        <div class="plugin-panel__fallback-body">
          常见原因：插件目录被删了、<code>panel</code> 指的文件不存在、或者这个插件还没被信任。<br />
          地址：<code>${esc(src)}</code>
        </div>
      </div>
    </div>
  </div>`;
  // 记住打开它的那颗「插件界面」按钮：关闭后把焦点还回去。
  // 2026-11-16 审查修复（问题1 收尾）：此前 close() 只摘节点，焦点掉回 body ——
  // 而下面那层技能设置弹窗还开着，键盘用户得从头 Tab 一遍才能回到原处。
  const prevFocus = document.activeElement;
  document.body.appendChild(layer);
  // 外部浏览器：iframe 内的相对 API 请求也要带令牌（Electron 由主进程注入，不碰）。
  const panelFrame = layer.querySelector('.plugin-panel__frame');
  if (panelFrame) {
    panelFrame.addEventListener('load', () => patchConsoleIframe(panelFrame));
    if (panelFrame.contentWindow) {
      try { patchConsoleIframe(panelFrame); } catch { /* 还没导航完，load 时会再试 */ }
    }
  }

  let closed = false;
  // 关掉时要把探活定时器一起清掉，否则弹层已移除、回调还在跑（且会往已脱离的节点写）
  let probeTimer = 0;
  const close = () => {
    if (closed) return;
    closed = true;
    if (probeTimer) clearTimeout(probeTimer);
    document.removeEventListener('keydown', onEsc, true);
    // 摘掉面板命令桥（onPanelMsg 在下方定义；close 只在用户交互时调用，晚于它初始化）
    try { window.removeEventListener('message', onPanelMsg); } catch { /* 未定义时忽略 */ }
    // 平滑退场：遮罩淡出 + 面板下沉（与入场对称，避免"砰"地消失）。
    // 动画结束后再移除 DOM；400ms 兜底应对 reduce-motion 把动画压成 1ms 的情形。
    layer.classList.add('closing');
    // 焦点归还 —— **必须在挂上 .closing 之后**：本层一旦进入退场就不再是
    // "最上层遮罩"（__topModalOverlay 会跳过 .closing），否则刚 focus() 到下面那层
    // 的按钮上，焦点陷阱会立刻把它拽回这张正在淡出的面板里。
    if (prevFocus && typeof prevFocus.focus === 'function' && prevFocus.isConnected) {
      try { prevFocus.focus({ preventScroll: true }); } catch { /* ignore */ }
    }
    let done = false;
    const finish = () => { if (!done) { done = true; layer.remove(); } };
    // 2026-12-09 动画审查（第二轮 N1）：animationend 会冒泡，监听器必须只认遮罩自己的
    // 退场动画。面板 .skill-modal 的 popOut 与内部任何子动画（勾选框 checkPop、
    // 表格行 itemIn、折叠面板 pageIn）都会冒泡到 layer 上把 finish() 提前触发，
    // 退场动画被砍 → "砰地消失"。同时去掉 once，避免冒泡事件把监听器消耗掉。
    const onLayerAnimEnd = (e) => {
      if (e.target !== layer) return;
      layer.removeEventListener('animationend', onLayerAnimEnd);
      finish();
    };
    layer.addEventListener('animationend', onLayerAnimEnd);
    setTimeout(finish, 400);
  };
  // 挂 document 捕获、且**在设置弹窗的 onEsc 之后注册** —— 那一层会先跑，
  // 它靠 `document.querySelector('.plugin-panel-overlay')` 判断上面还压着一层而让路，
  // 于是 Esc 只关这一层（见 openSkillSettings 里的 onEsc）。
  const onEsc = (e) => {
    if (e.key === 'Escape') {
      if (e.defaultPrevented) return;   // 页面里的自绘下拉已经收起了，别连查看器一起关
      e.preventDefault(); e.stopPropagation(); close();
    }
  };
  document.addEventListener('keydown', onEsc, true);

  // 加载探活。iframe 的 error 事件对 HTTP 错误**不触发**（404 也算一次"成功"的导航），
  // 所以不能靠它。两条路一起用：
  //   ① load 之后直接看文档内容 —— 页面与宿主同源，读得到 contentDocument。
  //      后端的 404/403 返回的是 text/plain 的 "Not Found" / "Forbidden"，
  //      浏览器会把它当文档渲染，于是能精确识别"页面其实没找到"；
  //   ② 4 秒还没 load（被 CSP 挡、连接层失败）就按"没加载出来"处理。
  // 目的只有一个：不要留一片空白让用户猜。
  const frame = layer.querySelector('.plugin-panel__frame');
  const fallback = layer.querySelector('.plugin-panel__fallback');
  const looksLikeErrorPage = () => {
    let text = '';
    try { text = String(frame.contentDocument?.body?.textContent || '').trim(); } catch { return false; }
    return text === 'Not Found' || text === 'Forbidden';
  };
  frame.addEventListener('load', () => {
    if (probeTimer) { clearTimeout(probeTimer); probeTimer = 0; }
    fallback.hidden = !looksLikeErrorPage();
  });
  probeTimer = setTimeout(() => {
    probeTimer = 0;
    if (!closed) fallback.hidden = false;
  }, 4000);

  // ── 面板 → 宿主 的命令桥（2026-10-18）─────────────────────────────────
  // 插件面板是只读静态页（安全模型见 src/skills/panel.js），但群友需要能
  // 直接编辑表情备注/标签。约定：面板 postMessage({ type:'qa-plugin-cmd',
  // tool, args, reqId })，宿主校验来源后转发到 /api/plugin-tool（该端点
  // 自带工具白名单 + 来源校验），再把结果 postMessage 回去。
  // ⚠️ 只认**自己嵌的这个 iframe**（e.source 比对），且 origin 必须同源；
  //    结果 targetOrigin 也钉死同源，不往 '*' 发。
  const onPanelMsg = async (e) => {
    if (closed || e.origin !== location.origin) return;
    if (e.source !== frame.contentWindow) return;
    const d = e.data;
    if (!d || d.type !== 'qa-plugin-cmd' || typeof d.tool !== 'string') return;
    const reply = (payload) => {
      try { frame.contentWindow?.postMessage({ type: 'qa-plugin-cmd-result', reqId: d.reqId, ...payload }, location.origin); } catch { /* 面板已卸载 */ }
    };
    try {
      const r = await api('/api/plugin-tool', {
        method: 'POST',
        body: JSON.stringify({ name: d.tool, args: d.args || {} })
      });
      if (r && r.ok) {
        reply({ ok: true, result: r.result || '' });
        if (d.reload || d.tool === 'sticker__note') {
          // 写完数据后，插件会在下一次快照里体现；面板自己会重新 load()，这里不用插手。
        }
      } else {
        reply({ ok: false, error: String(r?.error || '执行失败') });
      }
    } catch (err) {
      reply({ ok: false, error: String(err?.message ?? err) });
    }
  };
  window.addEventListener('message', onPanelMsg);

  layer.querySelector('#ppanel-x').addEventListener('click', close);
  // 2026-10-27（群友反馈）：点空白/遮罩不再关闭 —— 手机操控云电脑时点一下空白
  // 整个插件设置页就没了。关闭只走明确路径：右上角 × / Esc。
}

/**
 * 「页头 ?」说明弹窗的公共外壳（2026-10-27）。
 *
 * 技能 / 插件 / 人设三页的说明现在都挂在页头一颗圆形「?」上，外壳（标题 + 关闭 +
 * 可滚动正文 + 底部「知道了」）完全一样。抽出来一份，是为了让 Esc、点遮罩关闭、
 * 焦点陷阱、关闭后归还焦点这四件事只有一处实现 —— 复制三份迟早漏掉一份。
 *
 * 返回 { overlay, body, foot, close }：body 是正文容器，foot 是底栏（调用方若要
 * 额外按钮，插在 #hlp-ok 之前）。
 */
// 2026-12-08：帮助弹窗同一时间只允许一个。
// 原来每个「?」都会 append 一个新的 .modal-overlay，设置页有 5 个分区的「?」，
// 连点几次就叠出 5~9 层；关闭只能关最上面那层，下面的还挡着，Esc 也只关一层。
// 现在新弹窗出现前先关掉旧的（旧弹窗自己的 close 会摘焦点陷阱 / Esc 监听）。
let activeHelpClose = null;
function openHelpModalShell(title) {
  if (activeHelpClose) {
    try { activeHelpClose(); } catch { /* 旧弹窗可能已被外部移除 */ }
    activeHelpClose = null;
  }
  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay';
  overlay.setAttribute('role', 'dialog');
  overlay.setAttribute('aria-modal', 'true');
  overlay.setAttribute('aria-label', title);
  overlay.innerHTML = `
    <div class="modal page-help">
      <div class="modal-head">
        <span>${esc(title)}</span>
        <button class="icon-btn" id="hlp-x" type="button" aria-label="关闭">✕</button>
      </div>
      <div class="page-help-body"></div>
      <div class="modal-foot">
        <span class="hint" id="hlp-hint" style="margin-right:auto"></span>
        <button class="btn btn-small btn-primary" id="hlp-ok" type="button">知道了</button>
      </div>
    </div>`;
  document.body.appendChild(overlay);
  // 手搓遮罩要手动纳入焦点陷阱（自动登记只认 .model-modal-overlay），
  // 否则 Tab 会跑出弹窗到背后的列表上。
  registerFocusTrap(overlay);

  const prevFocus = document.activeElement;
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    if (activeHelpClose === close) activeHelpClose = null;
    document.removeEventListener('keydown', onEsc, true);
    // 2026-11-16：**先摘登记、再还焦点**。反过来的话这笔 focus() 会触发
    // focusin 兜底，把焦点立刻拽回这张马上要消失的遮罩 —— 表现就是
    // "关掉弹窗后焦点没回到打开它的按钮"。
    unregisterFocusTrap(overlay);
    if (prevFocus && typeof prevFocus.focus === 'function' && prevFocus.isConnected) {
      try { prevFocus.focus({ preventScroll: true }); } catch { /* ignore */ }
    }
    overlay.remove();
  };
  // Esc 挂 document 捕获阶段：焦点一旦 Tab 出弹窗，挂 overlay 上就再也收不到。
  const onEsc = (e) => {
    if (e.key !== 'Escape') return;
    if (e.defaultPrevented) return;   // 下拉/输入法已消费
    e.preventDefault(); e.stopPropagation(); close();
  };
  document.addEventListener('keydown', onEsc, true);
  overlay.querySelector('#hlp-x').addEventListener('click', close);
  overlay.querySelector('#hlp-ok').addEventListener('click', close);
  overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });
  overlay.setAttribute('tabindex', '-1');
  overlay.focus();
  activeHelpClose = close;

  return {
    overlay,
    body: overlay.querySelector('.page-help-body'),
    foot: overlay.querySelector('.modal-foot'),
    close
  };
}

/**
 * 「?」工具 / 能力清单弹窗（2026-10-27）。
 *
 * 为什么做成弹窗：这份清单（十几个工具名）+ 用法说明原来平铺在模块页底部，
 * 把列表页压出 3~5 行与浏览无关的信息（用户反馈「界面显得太凌乱」）。
 * 清单属于"要查才看"的参考资料，不属于浏览路径 —— 收到页头一颗「?」后面。
 *
 * 工具的中文名 / 用途 / 图标来自 GET /api/tools（state.toolRegistry）：
 * 只取真实存在的元数据，查不到就退回显示 id 本身，不编造描述。
 */
function openToolsHelpModal(kind, names = []) {
  // 工具元数据（中文名 / 用途 / 图标）由 /api/tools 提供，平常在设置页慢路径里已经拉过。
  // 用户从别的入口直接进「扩展」页时 state.toolRegistry 可能还是空的 —— 那样弹窗里只剩
  // 一串英文 id，等于没给"用途"。缺了就先拉一次（本地接口，毫秒级），拉到（或失败）再画。
  if ((state.toolRegistry || []).length) { renderToolsHelpModal(kind, names); return; }
  api('/api/tools')
    .then((d) => { state.toolRegistry = d.tools || []; })
    .catch(() => { /* 拉不到就退回只显示 id，不影响弹窗本身 */ })
    .finally(() => renderToolsHelpModal(kind, names));
}

/** 真正把弹窗画出来（元数据已就位时调用）。 */
function renderToolsHelpModal(kind, names = []) {
  const isSkill = kind === 'skill';
  const unit = isSkill ? '工具' : '能力';
  const meta = MODULE_KINDS[kind] || {};
  const registry = state.toolRegistry || [];
  const rows = names.map((id) => {
    const meta = isSkill ? registry.find((t) => t.id === id) : null;
    const title = meta?.name || '';
    const desc = meta?.description || '';
    const icon = meta?.icon || (isSkill ? '🔧' : '◆');
    return `<div class="thm-row">
        <span class="thm-ico" aria-hidden="true">${esc(icon)}</span>
        <div class="thm-main">
          <div class="thm-title">${title ? `${esc(title)}<code>${esc(id)}</code>` : `<code>${esc(id)}</code>`}</div>
          ${desc ? `<div class="thm-desc">${esc(desc)}</div>` : ''}
        </div>
      </div>`;
  }).join('');

  const { body, foot } = openHelpModalShell(meta.title || (isSkill ? '技能' : '插件'));

  body.innerHTML = `
        <div class="help-sec">
          <div class="help-sec-t">${esc(meta.noteSummary || '')}</div>
          <div class="hint help-sec-b">
            ${meta.lead || ''}<br />
            开关只有这一处 —— 关闭后它注册的工具、提供的能力、提示词片段和请求改写会<b>同时</b>失效。
            不可用时列表里会直接写明原因（未启用 / 缺依赖 / 模型不支持 / 加载失败）。
            卡片顺序可以自己排：按住左侧的点阵手柄拖到想要的位置，顺序会记住。
          </div>
        </div>
        <div class="help-sec-t">${isSkill ? '这一页注册的工具' : '这一页声明的能力'} <span class="thm-count">${names.length}</span></div>
        <p class="hint" style="margin:4px 0 8px">${isSkill
          ? '这些工具会被放进发给模型的 function 列表：模型看得到工具名和参数，看不到技能本身的代码。所以装了技能、模型仍可能说「没有这个能力」—— 先来这里确认工具名对不对。'
          : '核心模块按这些能力名找提供者，不依赖具体插件名 —— 所以换实现不用改核心代码。'}</p>
        <div class="thm-list">${rows || `<div class="empty-hint">这一页还没有${isSkill ? '注册任何工具' : '声明任何能力'}。</div>`}</div>`;

  // 「复制全部」是这一页特有的动作，外壳只提供「知道了」—— 插在它左边。
  const hintEl = foot.querySelector('#hlp-hint');
  const copyBtn = document.createElement('button');
  copyBtn.type = 'button';
  copyBtn.className = 'btn btn-small';
  copyBtn.textContent = `复制全部${unit}名`;
  hintEl.before(copyBtn);
  copyBtn.addEventListener('click', async () => {
    if (!names.length) { hintEl.textContent = '这一页还没有条目'; return; }
    try {
      await navigator.clipboard.writeText(names.join('\n'));
      copyBtn.textContent = `已复制 ${names.length} 个`;
      hintEl.textContent = '';
      setTimeout(() => { copyBtn.textContent = `复制全部${unit}名`; }, 1600);
    } catch { hintEl.textContent = '复制失败，请手动选中'; }
  });
}

/** 打开某个技能的设置弹窗。 */
function openSkillSettings(skillId) {
  const skill = (state.skills || []).find((x) => x.id === skillId);
  if (!skill) return;
  const built = renderSkillSettingsModal(skill);
  if (built.error) { qaAlert(built.error); return; }

  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay';
  overlay.innerHTML = built.html;
  document.body.appendChild(overlay);
  // 2026-10-23 修复：手搓遮罩纳入焦点陷阱（自动登记只认 .model-modal-overlay），
  // 否则 Tab 能跑出技能设置弹窗到背后的页面。
  registerFocusTrap(overlay);

  // ── 关闭：归还焦点 + 解绑全局监听（2026-10-10 r86 修）──
  // 此前 close 只 overlay.remove()：① 焦点落回 body，键盘/读屏用户关闭后迷失；
  // ② Esc 监听挂在 overlay 自身 —— 焦点一旦 Tab 出弹窗就再也按不掉 Esc。
  const prevFocus = document.activeElement;   // 记住打开它的那个按钮
  let closed = false;
  let closing = false;   // 未保存确认框开着：挡住这期间的重复关闭
  let saved = false;
  // ⚠️ 2026-11-20 修（P1，与项目其它编辑型弹窗对齐）：Esc / × / 取消都是
  //    "显式关闭"，但用户可能已经改了一半（尤其 secret）—— 旧实现无提示直接
  //    移除，重开一片旧值。这里对比打开时的快照，脏了就确认一次再关。
  const snapFields = () => Array.prototype.map.call(
    overlay.querySelectorAll('[data-key]'),
    (el) => (el.type === 'checkbox' ? (el.checked ? '1' : '0') : String(el.value))
  ).join('\u0001');
  const openedSnap = snapFields();
  const close = async () => {
    if (closed || closing) return;
    if (!saved && snapFields() !== openedSnap) {
      closing = true;
      let ok = false;
      try {
        ok = await qaConfirm({
          danger: true,
          title: '放弃未保存的修改？',
          message: '这个技能的设置里有改动还没保存。\n关闭后这些改动会丢失。',
          confirmText: '放弃修改',
          cancelText: '继续编辑'
        });
      } catch { ok = false; }
      closing = false;
      if (!ok) return;
    }
    if (closed) return;
    closed = true;
    document.removeEventListener('keydown', onEsc, true);
    // 2026-11-16：先摘登记 + 挂 .closing，再还焦点 —— 顺序反了的话这笔 focus()
    // 会被 focusin 兜底拽回这张正在退场的遮罩（它此刻还是"最上层"）。
    unregisterFocusTrap(overlay);
    overlay.classList.add('closing');
    if (prevFocus && typeof prevFocus.focus === 'function' && prevFocus.isConnected) {
      try { prevFocus.focus({ preventScroll: true }); } catch { /* ignore */ }
    }
    // 平滑退场：遮罩淡出 + 面板下沉（与入场 fadeIn/popIn 对称，避免"砰"地消失）。
    // 动画结束后再移除 DOM；400ms 兜底应对 reduce-motion 把动画压成 1ms 的情形。
    let done = false;
    const finish = () => { if (!done) { done = true; overlay.remove(); } };
    // 2026-12-09 动画审查（第二轮 N1）：animationend 会冒泡，监听器必须只认遮罩自己的
    // 退场动画。面板 popOut 与内部子动画（勾选框 checkPop、表格行 itemIn、折叠面板
    // pageIn）都会冒泡上来提前触发 finish() → 退场被砍。同样去掉 once。
    const onOverlayAnimEnd = (e) => {
      if (e.target !== overlay) return;
      overlay.removeEventListener('animationend', onOverlayAnimEnd);
      finish();
    };
    overlay.addEventListener('animationend', onOverlayAnimEnd);
    setTimeout(finish, 400);
  };
  // ⚠️ Esc 走**捕获阶段**挂 document，而不是挂在 overlay 上：
  //   挂 overlay 时只在"焦点在弹窗内"才收得到；挂 document 捕获则先于
  //   14-chrome.js:727 的冒泡处理器执行，stopPropagation 后不会连带关掉全屏页。
  const onEsc = (e) => {
    if (e.key === 'Escape') {
      if (e.defaultPrevented) return;   // 弹窗里的自绘下拉已经消费了这次 Esc
      // 上面还压着一层插件页面弹层时让路：Esc 该先关那一层（它自己的处理器负责），
      // 否则一次 Esc 会连设置弹窗一起关掉 —— 而用户只是想从查看器退回来。
      if (document.querySelector('.plugin-panel-overlay')) return;
      // 未保存确认框压在上面时同理：让 Esc 只关确认框，不然这里会再弹一个。
      if (__topModalOverlay() !== overlay) return;
      e.preventDefault(); e.stopPropagation(); close();
    }
  };
  document.addEventListener('keydown', onEsc, true);

  overlay.querySelector('#skset-x').addEventListener('click', close);
  overlay.querySelector('#skset-cancel').addEventListener('click', close);
  // 上传到市场：带上条目类型（kind 为 null = 自定义目录，按技能处理）
  overlay.querySelector('#skset-upload')?.addEventListener('click', () => {
    openMarketUploadModal(skill.kind || 'skill', skillId);
  });
  // 插件界面入口（manifest.panels，来自 configSchema 里 type:'action' 的条目）：
  // 按钮点开插件自带的静态页。事件委托挂在 overlay 上，插件加多少入口都不用改这里。
  overlay.addEventListener('click', (e) => {
    const btn = e.target?.closest?.('[data-skill-panel]');
    if (!btn) return;
    const cur = (state.skills || []).find((x) => x.id === skillId);
    if (!cur || cur.enabled !== true) {
      qaAlert('这个插件当前未启用。先启用插件，再打开它的面板。');
      return;
    }
    openPluginPanel(btn.dataset.skillPanel, btn.dataset.skillPanelTitle)
      .catch((err) => qaAlert(`打开插件面板失败：${err?.message || err}`));
  });
  // 2026-10-27（群友反馈）：点空白/遮罩不再关闭设置弹窗 —— 手机操控云电脑时
  // 点一下空白页面就没了，填了一半的设置全部丢失。关闭只走明确路径：
  // 右上角 × / 「取消」/ 「保存」/ Esc。
  overlay.setAttribute('tabindex', '-1');
  overlay.focus();

  // 复选框旁边的"已开启/已关闭"文字要跟着变，否则看不出当前状态
  overlay.querySelectorAll('input[type="checkbox"][data-type="boolean"]').forEach((cb) => {
    cb.addEventListener('change', () => {
      const span = cb.parentElement?.querySelector('.st-text');
      if (span) span.textContent = cb.checked ? '已开启' : '已关闭';
    });
  });

  overlay.querySelector('#skset-save').addEventListener('click', async () => {
    const settings = {};
    overlay.querySelectorAll('[data-key]').forEach((el) => {
      const key = el.dataset.key;
      const type = el.dataset.type;
      if (type === 'boolean') settings[key] = el.checked;
      else if (type === 'number') {
        const n = Number(el.value);
        // 空值/非数字：不提交这个键，让后端保留原值（而不是写进一个 NaN）
        if (el.value.trim() !== '' && Number.isFinite(n)) settings[key] = n;
      } else if (type === 'enum') {
        // options 里的 number 值经 DOM 往返会变成字符串：纯数字就还原成 number，
        // 否则（自由文本枚举）保持字符串。
        const raw = el.value;
        settings[key] = /^-?\d+(?:\.\d+)?$/.test(raw) ? Number(raw) : raw;
      }
      else settings[key] = el.value;   // secret 留空 → 后端按"不修改"处理
    });
    try {
      const r = await api(`/api/skills/${encodeURIComponent(skillId)}`, {
        method: 'POST',
        body: JSON.stringify({ settings })
      });
      const idx = (state.skills || []).findIndex((x) => x.id === skillId);
      if (idx >= 0 && r.skill) {
        // 后端返回的是 status 视图；把设置与 schema 合并回去，避免卡片丢掉这两项
        state.skills[idx] = { ...state.skills[idx], ...r.skill, settings: r.settings || {}, configSchema: state.skills[idx].configSchema };
      }
      if (r.config) state.config = r.config;
      await loadSkillsStatus();
      // 两页都重绘：设置弹窗可能从技能页或插件页打开，
      // 而改动会同时影响状态徽章。重绘代价可忽略（每页最多十来张卡片）。
      renderModulePage('skill');
      renderModulePage('plugin');
      saved = true;   // 已落盘：关窗时不再弹「放弃未保存的修改」
      close();
    } catch (err) {
      qaAlert(`保存失败：${err.message}`);
    }
  });
}

/**
 * 扩展页（技能 / 插件）
 *
 * 两型在**代码里完全同构**（同一条加载器、同一套清单字段、同一个开关），
 * 唯一的区别是"谁决定何时执行"：
 *   skill  （LLM 型）  —— 注册工具，模型看了 description 自己决定调不调
 *   plugin （确定性型）—— 提供能力/钩子，核心代码按能力名确定性调用，必然执行
 *
 * 这件事对使用者太重要了（决定"这个功能会不会被模型忽略"），所以拆成两个页签，
 * 但渲染逻辑共用一份 —— 否则两页的卡片、分组、开关行为迟早会分叉。
 *
 * ⚠️ 状态一律用后端 /api/skills 的判定结果，前端**不自己推断**能不能用 ——
 * 否则又会出现"界面说能用、实际不生效"的两套口径。
 */
const MODULE_KINDS = {
  skill: {
    kind: 'skill',
    tab: 'skills',
    boxSel: '#skills-page',
    title: '技能（Skill）',
    dir: 'skills/',
    emptyHint: `还没加载到任何技能。<br />LLM 型技能放在项目的 <code>skills/&lt;id&gt;/</code> 目录，需要 <code>skill.json</code> + <code>index.js</code>。`,
    lead: `技能是 <b>LLM 型</b>扩展：它们注册工具进模型的 function 列表，<b>用不用、什么时候用由模型自己判断</b>。<br />
      所以技能不会"一定生效" —— 模型可能一直不调用它。需要"条件满足必跑"的功能，应该做成插件（见旁边的「插件」页签）。`,
    // 折叠条上那一行摘要（2026-10-09 r30）：完整说明收进 <details>，默认收起。
    // 这一句必须把"这一页跟旁边那页的区别"讲完 —— 它是两页唯一真正重要的分野。
    noteSummary: '技能是 LLM 型扩展 —— 用不用、什么时候用，由模型自己判断',
    setupTitle: '新增技能',
    setupHint: `在 <code>skills/&lt;id&gt;/</code> 放 <code>skill.json</code> + <code>index.js</code>，
      导出 <code>setup(api)</code> 并在里面 <code>api.registerTool({...})</code>。
      热重载默认开启，保存即生效。完整规范见 <code>doc/extend_development/skill-development.md</code>。`
  },
  plugin: {
    kind: 'plugin',
    tab: 'plugins',
    boxSel: '#plugins-page',
    title: '插件（Plugin）',
    dir: 'plugins/',
    emptyHint: `还没加载到任何插件。<br />确定性型插件放在项目的 <code>plugins/&lt;id&gt;/</code> 目录，需要 <code>plugin.json</code> + <code>index.js</code>。`,
    lead: `插件是 <b>确定性型</b>扩展：它们提供<b>能力</b>（<code>providers</code>）或<b>钩子</b>（<code>hooks</code>），
      由核心代码按能力名确定性调用 —— <b>条件满足就一定会执行，不经过 LLM，模型想忽略也忽略不掉</b>。<br />
      代价是它不能"看情况发挥"：什么时候触发必须在代码里写死。需要模型理解意图的功能，应该做成技能（见旁边的「技能」页签）。`,
    noteSummary: '插件是确定性型扩展 —— 宿主按能力名调用，条件满足必然执行',
    setupTitle: '新增插件',
    setupHint: `在 <code>plugins/&lt;id&gt;/</code> 放 <code>plugin.json</code> + <code>index.js</code>，
      导出 <code>setup(api)</code>，并用 <code>export const providers = {...}</code> 或 <code>export const hooks = {...}</code> 声明扩展点。
      热重载默认开启，保存即生效。完整规范见 <code>doc/extend_development/plugin-development.md</code>。`
  }
};

/* ══════════════════════════════════════════════════════════════
   卡片顺序（用户拖拽排序，2026-09-20）
   ══════════════════════════════════════════════════════════════
   两层持久化，和主题一个套路：
     1. localStorage —— 拖完立即生效，不等接口
     2. 后端 config.ui.moduleOrder.{skill|plugin} —— 换设备/重装后还在
   没排过序（取不到任何顺序）就保持后端给的原顺序，不做任何重排。
*/
function moduleOrderKey(kind) { return `qqa-module-order-${kind}`; }

/** 取本页顺序（id 数组）；没排过返回 null。 */
function readModuleOrder(kind) {
  try {
    const raw = localStorage.getItem(moduleOrderKey(kind));
    if (raw) {
      const arr = JSON.parse(raw);
      if (Array.isArray(arr)) return arr;
    }
  } catch { /* 隐私模式下可能不可用 */ }
  const fromCfg = state.config?.ui?.moduleOrder?.[kind];
  return Array.isArray(fromCfg) ? fromCfg : null;
}

/**
 * 内置模块的默认展示顺序（2026-10-18）。
 *
 * 排序逻辑是"重要性与常用度"，不是目录字母序：
 *   每天在用的（记忆 / 表情 / 前缀缓存）→ 影响回答准确度的（发言人身份 /
 *   思考适配 / 图片格式）→ 运行状态与账号（禁言 / 账号池 / 主人识别）→
 *   运维（自检 / 修复 / 工单）→ 进阶能力（语音 / 视频下载 / 锻造台 / 抽帧）。
 * 字母序会把 account-pool、cache-guard 顶到最前面，用户完全看不出哪个是核心。
 *
 * ⚠️ 只作**默认值**：用户拖拽过的顺序（localStorage / config.ui.moduleOrder）优先。
 * ⚠️ 新装或第三方插件不在此表 → 落最后，保持后端原相对顺序（applyModuleOrder 的稳定排序）。
 */
const DEFAULT_MODULE_ORDER = {
  plugin: [
    'mem-layered', 'sticker', 'cache-guard',
    'speaker-identity', 'thinking-adapters', 'image-compat',
    'ban-state', 'account-pool', 'owner-identity',
    'self-doctor', 'self-fix', 'dev-orders',
    'speech-to-text', 'media-download', 'extension-forge', 'video-frames'
  ]
};

/** 按保存的顺序重排条目；没排过的 / 新装的条目按原相对顺序落在最后。 */
function applyModuleOrder(items, kind) {
  // 用户没拖过 → 用内置默认顺序（2026-10-18），不再落到 plugins/ 目录的字母序
  const ord = readModuleOrder(kind) || DEFAULT_MODULE_ORDER[kind];
  if (!ord || !ord.length) return items;
  const pos = new Map();
  ord.forEach((id, i) => { if (!pos.has(id)) pos.set(id, i); });
  return items.slice().sort((a, b) => {
    const pa = pos.has(a.id) ? pos.get(a.id) : Number.MAX_SAFE_INTEGER;
    const pb = pos.has(b.id) ? pos.get(b.id) : Number.MAX_SAFE_INTEGER;
    return pa - pb;   // 同为"没排过"时 sort 稳定 → 保持后端原顺序
  });
}

/** 把 grid 里现在的顺序落盘（本地 + 后端，后端失败静默）。 */
function saveModuleOrder(kind, grid) {
  const ids = [...grid.querySelectorAll('.mcard[data-skill-id]')].map((el) => el.dataset.skillId);
  if (!ids.length) return;
  const key = moduleOrderKey(kind);
  try { localStorage.setItem(key, JSON.stringify(ids)); } catch { /* 忽略 */ }
  const ui = { ...(state.config?.ui || {}) };
  const next = { ...(ui.moduleOrder || {}), [kind]: ids };
  ui.moduleOrder = next;
  if (state.config) state.config.ui = ui;   // 让紧接着的重渲染直接用新顺序
  api('/api/config', { method: 'POST', body: JSON.stringify({ ui: { moduleOrder: next } }) })
    .catch(() => { /* 后端不可达时静默：localStorage 已经生效 */ });
}

/**
 * 给一页的卡片装上拖拽排序。
 *
 * 用 Pointer Events 手动实现（2026-09-20 晚，替换 HTML5 DnD）。旧 DnD 方案两个
 * 体验问题：
 *   1. 拖动时浏览器自带"半透明快照"（drag image）跟着光标走 —— 用户看到
 *      两个标签（"留下拖动的标签"）；
 *   2. 让位是"插入式"的：拖卡与目标之间的所有卡整体平移一格 —— 用户预期
 *      是"和目标卡直接互换"。
 * 新交互：
 *   · 按住卡片左缘 26px 热区（手柄列）移动 ≥5px 才算拖起 —— 点卡片仍是开关；
 *   · 拖起：克隆一张浮层卡跟手（微倾斜 + 大投影），原卡淡出占位；
 *   · 悬停到另一张卡上：**只交换这两张** —— 目标卡 180ms 滑到拖卡原槽位，
 *     其余卡片纹丝不动（目标不变时过渡只跑一次，丝滑不抖）；
 *   · 松手：一次性提交 DOM 顺序并持久化（localStorage + 后端）。
 */
function setupCardDrag(scope, kind) {
  const grid = scope.querySelector('.module-grid');
  if (!grid) return;
  // ⚠️ 本函数每渲染一次就跑一次（技能/插件页的初次加载、重扫、导入、删除、
  //    开关、拖拽重排后重渲染……）。window 级监听若只加不移，长会话里反复
  //    操作会往 window 上叠出一串 pointermove/up 监听 —— 每次移动指针都把它们
  //    全跑一遍（旧闭包的 drag 恒为 null 属空转，但监听器数量无上限地涨）。
  //    先把上一次挂在这块 scope 上的摘掉，再挂本次的（见函数尾）。
  const prevWin = scope.__cardDragWin;
  if (prevWin) {
    window.removeEventListener('pointermove', prevWin.onMove);
    window.removeEventListener('pointerup', prevWin.onUp);
    window.removeEventListener('pointercancel', prevWin.onCancel);
  }
  let drag = null;   // { el, clone, cards, slots, fromIdx, toIdx, started, startX, startY }

  const beginDrag = () => {
    const el = drag.el;
    const cards = [...grid.querySelectorAll('.mcard')];
    const slots = cards.map((c) => c.getBoundingClientRect());
    const r = slots[cards.indexOf(el)];
    const clone = el.cloneNode(true);
    clone.classList.add('mcard-ghost');
    clone.style.left = r.left + 'px';
    clone.style.top = r.top + 'px';
    clone.style.width = r.width + 'px';
    clone.style.height = r.height + 'px';
    // ⚠️ 抬起效果（rotate + scale，见 .mcard-ghost）默认绕**中心**变换，会把抓取点
    // 从指针下挪走（实测约漂移 11px，卡片越大越明显）。把变换原点设为抓取点，
    // 卡片就绕"手指按住的那一点"倾斜放大 —— 指针始终钉在按下时的位置。
    clone.style.transformOrigin = `${drag.offX}px ${drag.offY}px`;
    document.body.appendChild(clone);
    el.classList.add('mcard-src');
    for (const c of cards) if (c !== el) c.classList.add('mcard-shifting');
    Object.assign(drag, { started: true, cards, slots, fromIdx: cards.indexOf(el), toIdx: -1, clone });
    grid.classList.add('mdrag-active');
    document.body.style.cursor = 'grabbing';
  };

  /** 与悬停卡互换：目标卡滑到拖卡原槽位，其余不动。idx=-1 = 未悬停，复位。 */
  const swapTo = (idx) => {
    if (idx === drag.toIdx) return;
    if (drag.toIdx >= 0) drag.cards[drag.toIdx].style.transform = '';
    drag.toIdx = idx;
    if (idx >= 0 && idx !== drag.fromIdx) {
      const r = drag.slots[idx];
      const o = drag.slots[drag.fromIdx];
      const dx = Math.round(o.left - r.left);
      const dy = Math.round(o.top - r.top);
      drag.cards[idx].style.transform = (dx || dy) ? `translate(${dx}px, ${dy}px)` : '';
    }
  };

  const endDrag = (commit) => {
    if (!drag) return;
    const d = drag;
    drag = null;
    document.body.style.cursor = '';
    grid.classList.remove('mdrag-active');
    d.clone?.remove();
    d.el.classList.remove('mcard-src');
    if (!d.started) return;   // 没超过 5px 阈值 = 普通点击，交给 click 事件
    const settle = () => {
      for (const c of d.cards) { c.classList.remove('mcard-shifting'); c.style.transform = ''; }
    };
    if (commit && d.toIdx >= 0 && d.toIdx !== d.fromIdx) {
      const order = [...d.cards];
      order[d.fromIdx] = d.cards[d.toIdx];
      order[d.toIdx] = d.cards[d.fromIdx];
      // ⚠️ 落位必须「零动画」（r38，用户反馈"拖动结束后有一小段奇怪的动画"）：
      //   appendChild 移动已有节点时，浏览器会把**重挂前**的样式（目标卡身上还挂着
      //   inline translate）当成过渡起点 —— 松手后那张已经滑到位的卡会再滑一遍，
      //   叠上 :hover 的 1px 上浮就是两段诡异滑动（实测 document.getAnimations()
      //   松手后同卡上有 2 个 CSSTransition(transform)，跑约 100ms）。
      //   正解：先禁过渡 → 提交 DOM / 清 transform → 强制 reflow 让"零过渡下的
      //   终态"先成为样式事实 → 再恢复过渡。一帧内钉死，无任何收尾动画。
      d.cards.forEach((c) => { c.style.transition = 'none'; });
      for (const c of order) grid.appendChild(c);
      settle();
      void grid.offsetWidth;              // 强制 reflow：落位在这一帧完成
      d.cards.forEach((c) => { c.style.transition = ''; });
    } else {
      settle();
    }
    saveModuleOrder(kind, grid);
  };

  grid.querySelectorAll('.mcard').forEach((cardEl) => {
    // 2026-10-23：键盘排序。拖拽是唯一的排序方式，键盘用户无法调整技能/插件顺序。
    // 给卡片补 Alt+↑/↓（与拖拽同一套落位逻辑：交换相邻卡后立即落盘）。
    cardEl.addEventListener('keydown', (e) => {
      if (!e.altKey || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown')) return;
      e.preventDefault();
      const sib = e.key === 'ArrowUp' ? cardEl.previousElementSibling : cardEl.nextElementSibling;
      if (!sib || !sib.classList.contains('mcard')) return;
      if (e.key === 'ArrowUp') grid.insertBefore(cardEl, sib);
      else grid.insertBefore(sib, cardEl);
      try { cardEl.focus({ preventScroll: true }); } catch { /* ignore */ }
      saveModuleOrder(kind, grid);
    });
    // 2026-12-10：拖拽柄本身可聚焦后，直接按上下方向键即可排序（无需先记 Alt）。
    // 复用卡片上的 Alt+↑/↓ 落位逻辑，并通过 qaAnnounce 播报新位置。
    const grip = cardEl.querySelector('.mcard-grip');
    if (grip) {
      grip.addEventListener('keydown', (e) => {
        if (e.altKey || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown')) return;
        e.preventDefault();
        e.stopPropagation();
        const sib = e.key === 'ArrowUp' ? cardEl.previousElementSibling : cardEl.nextElementSibling;
        if (!sib || !sib.classList.contains('mcard')) return;
        if (e.key === 'ArrowUp') grid.insertBefore(cardEl, sib);
        else grid.insertBefore(sib, cardEl);
        try { grip.focus({ preventScroll: true }); } catch { /* ignore */ }
        saveModuleOrder(kind, grid);
        const all = [...grid.querySelectorAll('.mcard')];
        qaAnnounce(`已移到第 ${all.indexOf(cardEl) + 1} 项，共 ${all.length} 项`);
      });
    }
    cardEl.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      if (e.target.closest('button, input, label, a, textarea, select')) return;
      const r = cardEl.getBoundingClientRect();
      // 热区：卡片左缘 26px（手柄列 + 余量）。整卡可点（点一下切开关），
      // 不能整卡都算拖拽，否则开关点不准。
      if (e.clientX - r.left > 26) return;
      // offX/offY = 抓取点相对卡片左上角的偏移：拖起来后浮层卡按这个偏移跟手，
      // 指针始终停在你按下的那个位置上（曾经是中心对齐，一拖起卡片就"跳"到
      // 鼠标正下方，手感像被甩了一下——2026-09-20 用户反馈）。
      drag = {
        el: cardEl, startX: e.clientX, startY: e.clientY,
        offX: e.clientX - r.left, offY: e.clientY - r.top, started: false
      };
    });
  });

  const onMove = (e) => {
    if (!drag) return;
    if (!drag.started) {
      if (Math.hypot(e.clientX - drag.startX, e.clientY - drag.startY) < 5) return;
      beginDrag();
    }
    // 浮层卡跟手：按按下时的抓取偏移走（指针停在你按的那个点上，不居中吸附）
    drag.clone.style.left = Math.round(e.clientX - drag.offX) + 'px';
    drag.clone.style.top = Math.round(e.clientY - drag.offY) + 'px';
    // 悬停到哪张卡 → 与它互换。
    // ⚠️ 不能拿「指针点」判定：从上往下拖会路过中间的卡，擦个边就误触发互换，
    //    被擦过的卡猛地滑上来又弹回去 —— 用户说的"意义不明的动画"就是它。
    //    改用**浮层卡与槽位的重叠面积**判定，并且带**回滞**（2026-09-21）：
    //    接管新目标要 >50%，但已接管的目标要等重叠 <30% 才放手。只有一条阈值时，
    //    拖卡悬在目标槽位边缘（重叠在 50% 附近）+ 鼠标轻微上下修正，会让下方卡
    //    反复"顶上去→滑回来"（用户反馈的"一小段上弹然后滑下来"）—— 30~50% 的
    //    回滞带把这个抖动整个吸收掉：一旦顶上去，只要还压着 3 成就不松手。
    const gr = drag.clone.getBoundingClientRect();
    /** 拖卡与第 i 个槽位的重叠面积占该槽位的比例 */
    const fracOf = (i) => {
      const s = drag.slots[i];
      const ox = Math.min(gr.right, s.right) - Math.max(gr.left, s.left);
      const oy = Math.min(gr.bottom, s.bottom) - Math.max(gr.top, s.top);
      return (ox <= 0 || oy <= 0) ? 0 : (ox * oy) / (s.width * s.height);
    };
    let best = -1;
    let bestArea = 0;
    for (let i = 0; i < drag.slots.length; i++) {
      if (i === drag.fromIdx) continue;
      const s = drag.slots[i];
      const ox = Math.min(gr.right, s.right) - Math.max(gr.left, s.left);
      const oy = Math.min(gr.bottom, s.bottom) - Math.max(gr.top, s.top);
      if (ox <= 0 || oy <= 0) continue;
      const area = ox * oy;
      if (area > bestArea) { bestArea = area; best = i; }
    }
    let hit = -1;
    if (drag.toIdx >= 0 && drag.toIdx !== drag.fromIdx) {
      // 已有目标：黏住，重叠掉到 30% 以下才放手
      if (fracOf(drag.toIdx) >= 0.3) hit = drag.toIdx;
      else if (best >= 0 && fracOf(best) >= 0.5) hit = best;
    } else if (best >= 0) {
      if (fracOf(best) >= 0.5) hit = best;   // 擦边（<半张卡）不算
    }
    swapTo(hit);
  };
  const onUp = () => endDrag(true);
  const onCancel = () => endDrag(false);
  window.addEventListener('pointermove', onMove);
  window.addEventListener('pointerup', onUp);
  window.addEventListener('pointercancel', onCancel);
  // 记到 scope 上：下次渲染时先摘掉这一组（见函数开头）
  scope.__cardDragWin = { onMove, onUp, onCancel };
}

/* 列表状态指纹：只取"会影响这一页长什么样"的字段，用来判断后台对齐回来的
   数据和屏幕上这份是不是同一份。变了才重渲染，没变就不动 DOM。 */
function moduleStateFingerprint() {
  const list = Array.isArray(state.skills) ? state.skills : [];
  // 2026-11-28 修（审查 P2）：卡片渲染还由 s.callability（"工具被关"徽章）与
  // s.warnings（"⚠️ 有警告"徽章）驱动 —— 原指纹漏了这两个输入，改了工具开关
  // / 出了新 lint 警告后进模块页，徽章显示旧值且不自愈。
  const parts = list.map((s) => {
    const cal = s.callability || {};
    const warnCount = Array.isArray(s.warnings) ? s.warnings.length : 0;
    return `${s.id}:${s.loaded ? 1 : 0}${s.enabled ? 1 : 0}${s.active ? 1 : 0}${(s.breaker && s.breaker.open) ? 'b' : ''}`
      + `${cal.total ?? ''}/${cal.callables ?? ''}w${warnCount}`;
  });
  const un = Array.isArray(state.uninstalledSkills) ? state.uninstalledSkills.length : 0;
  return parts.join('|') + '#' + un;
}

/* 整页渲染指纹（2026-12-07）：在"数据指纹"之外再算上会改变页面 HTML 的三份内存态
   ——搜索词、状态筛选、来源筛选——以及拖拽顺序。切页 quiet 时只要这份指纹没变，
   顶部（标题 / 按钮 / 两排筛选）与卡片就一个字节都不重建，避免 innerHTML 覆盖 +
   .view.active 入场位移叠加出的"顶部跳一下"。工具注册表只影响"按工具名搜索"，
   用户输入时 bindModulePageEvents 会拿最新注册表重画，故不计入本指纹。 */
function moduleRenderSig(kind) {
  const order = (state.config && state.config.ui && state.config.ui.moduleOrder) || '';
  return moduleStateFingerprint() + '|' + (MODULE_QUERY[kind] || '')
    + '|' + (MODULE_FILTER[kind] || 'all') + '|' + (MODULE_SOURCE[kind] || 'all')
    + '|' + JSON.stringify(order);
}

/**
 * 载入并渲染「技能 / 插件」管理页。
 *
 * ⚠️ 2026-10-20（修「从别的页签点『下载』会明显卡一下」）：
 *    根因不是后端慢（实测 /api/skills 9.7ms、/api/prompt-preview 2.2ms），
 *    而是这个函数**每次进入都从头来一遍**：
 *      清空成骨架 → 等两个接口 → 整页重建 → 重绑所有事件
 *    骨架是同步写进去的，所以它至少会被画到屏幕上一帧 —— 用户看到的就是
 *    「旧页 → 骨架闪白 → 完整页」的三段跳；再叠加 .view 刚从 display:none
 *    变成 flex（一次全量布局）、强制 reflow（第二次）、innerHTML 覆盖（第三次），
 *    点一下的代价被放大成肉眼可见的卡顿。
 *
 *    现在分三条路：
 *      ① 已有数据 + 普通进入（绝大多数情况，包括从导航栏切过来）
 *         → 直接用内存数据渲染，**同步一次 DOM 写入**就出完整页；
 *           与后端的对齐放到后台，指纹没变就一个字节都不动。
 *      ② 首次进入（还没数据）/ fresh 强制 → 数据没到之前**不清空**，
 *         只有慢过 120ms 才补骨架（本地接口通常 10ms 就回来了，
 *         那条"必闪一帧"的骨架就是这么省掉的）。
 *      ③ rescan（「刷新」按钮 / 装完插件）→ 保留骨架，因为这个动作本来就慢，
 *         需要即时反馈。
 *
 * @param {'skill'|'plugin'} kind
 * @param {{rescan?: boolean, fresh?: boolean, quiet?: boolean}} opts
 *   rescan —— 让后端真的重扫磁盘（慢，带骨架）。
 *   fresh  —— 数据刚被别处改过（如清理未安装残留），别用缓存先画一遍。
 *   quiet  —— 切页进入时用：渲染指纹没变就整页短路，一个 DOM 字节都不动。
 */
async function loadModulePage(kind, { rescan = false, fresh = false, quiet = false } = {}) {
  const meta = MODULE_KINDS[kind];
  if (!meta) return;
  const box = $(meta.boxSel);
  if (!box) return;

  const hasCache = Array.isArray(state.skills) && state.skills.length > 0;

  // 工具中文名/说明也参与搜索（见 renderModulePage 的 toolTextById）。这个注册表
  // 平常由设置页慢路径预取；用户直接切到「技能 / 插件」页时可能一次都没拉过 ——
  // 缺了它搜索仍然可用，只是搜不到“那个发表情的插件”这类工具名。这里补一次。
  const needTools = rescan || !(Array.isArray(state.toolRegistry) && state.toolRegistry.length);
  const toolsP = needTools
    ? api('/api/tools')
      .then((d) => { state.toolRegistry = Array.isArray(d?.tools) ? d.tools : []; })
      .catch(() => { /* 拿不到就退回按名称 / id / 说明 / 目录搜，不打断页面 */ })
    : null;

  // ① 缓存命中：同步出页，后台对齐
  if (hasCache && !rescan && !fresh) {
    // 2026-12-07：quiet 切页 + 渲染指纹没变 → 整页短路。
    // 顶部（标题 / 按钮 / 两排筛选）与卡片保持原样，不再每次切页都 innerHTML 覆盖
    // 一遍（旧逻辑这里必画一次，工具回包再画一次，状态回包可能再画一次 —— 叠加
    // .view.active 的入场位移就是用户看到的"顶部跳一下"）。
    // 指纹把搜索词/两种筛选/拖拽顺序都算进去，所以页内改这些状态仍会正常重画。
    const sig = moduleRenderSig(kind);
    const skip = quiet && box.__moduleSig === sig && !!box.querySelector('.module-grid');
    if (!skip) renderModulePage(kind);   // 签名由 renderModulePage 统一写入
    if (toolsP) {
      // 工具注册表只影响"按工具名搜索"。回填数据即可，不再无条件重画整页 ——
      // 搜索框输入时 bindModulePageEvents 会拿最新注册表重算并画（见下方工具名注释）。
      // 用户若正在搜索，回填后下一次按键自然带上工具名；此刻重画反而会打断输入。
    }
    // 技能页自己**不再**显示预览（右栏已撤，见 renderModulePage 顶部注释），
    // 但「设置 → 工具与技能」那份要的是最新数据 —— 所以还是刷，只是**不再 await**：
    // 它是纯后台预热，没有任何理由挡住这一帧。（加载慢时它的代价也就跟着消失了）
    if (kind === 'skill') refreshPromptPreview(state.config || {});
    const before = moduleStateFingerprint();
    loadSkillsStatus()
      .then(() => {
        if (moduleStateFingerprint() === before) return;      // 数据没变：什么都不做
        if (state.tab !== meta.tab) return;                   // 人已经走了：不必重画
        // 正在搜索框里打字：别把节点换掉（换掉就丢焦点/光标，输入被打断）。
        // 新数据下一轮再对齐，不影响正确性。
        const ae = document.activeElement;
        if (ae && ae.classList && ae.classList.contains('mod-search-input')) return;
        try { renderModulePage(kind); } catch (e) { console.warn('[module] 后台对齐重渲染失败：', e && e.message); }
      })
      .catch(() => { /* 拿不到就用屏幕上这份，不打断 */ });
    return;
  }

  // ② / ③ 需要等数据：先不主动清空，慢过 120ms 才补骨架
  let settled = false;
  const skelTimer = setTimeout(() => {
    if (settled) return;
    // ⚠️ 2026-10-22：**已有内容时不要用骨架覆盖**。
    // 群友反馈「安装插件 / skills 会重置页面」「每次安装完都得重新划下去」——
    // 安装后 rescan 走的就是这条路：等 /api/skills 的这段时间里把列表换成骨架，
    // 容器内容先清空再填，scrollTop 必然归零（实测：一次性同步替换 innerHTML
    // 是**保留**滚动位置的，700 还是 700；但只要中间出现一次"清空"就归零）。
    // 保留旧内容直到新数据回来 —— 用户眼前的列表位置不动，代价只是这
    // 100~300ms 里看到的还是稍旧的一份，比"被弹回顶部"好得多。
    if (box.querySelector('.module-grid')) return;
    try { box.innerHTML = renderModuleSkeleton(meta); } catch { /* 骨架画不出来也不影响后续渲染 */ }
  }, 120);
  try {
    if (rescan) {
      await rescanSkills({ quiet: true });
      // 重扫之后才拉工具：新装模块的工具是在 rescan 里注册的，先拉会少名字。
      if (toolsP) await toolsP;
    } else {
      await Promise.all([loadSkillsStatus(), toolsP]);
    }
  } finally {
    settled = true;
    clearTimeout(skelTimer);
  }
  if (kind === 'skill') refreshPromptPreview(state.config || {});
  renderModulePage(kind);
}

function renderModuleSkeleton(meta) {
  return `<div class="usage-wrap">
    <div class="usage-head"><h2>${esc(meta.title)}</h2></div>
    <div class="sk-block">${'<div class="sk-row"></div>'.repeat(5)}</div>
  </div>`;
}

/**
 * 渲染一页（技能或插件）。
 *
 * @param {'skill'|'plugin'} kind 只渲染该类型；另一类的条目**完全不进这一页**
 */
/* 技能页 / 插件页各自的状态筛选（PCL「实例设置 → 资源」那排 全部 / 启用 / 禁用）。
   r94 新增：模块一多，"想找那个被我关掉的技能"得把整页卡片从头扫一遍。
   只放内存态，不落配置 —— 刷新页面回到「全部」是符合直觉的。 */
const MODULE_FILTER = { skill: 'all', plugin: 'all' };
/* 来源筛选（2026-10-22 新增）：把随应用分发的内置模块和自己后来装的隔开，方便管理。
   与 MODULE_FILTER（状态）是**两个独立维度**，同时生效（AND）。
   数据来自 /api/skills 每条上的 builtin 字段（后端按 builtin-modules.json 的目录名判定）。 */
const MODULE_SOURCE = { skill: 'all', plugin: 'all' };
/* 搜索框（2026-11-29）：装的技能/插件一多，靠状态/来源两排筛选仍然找不到。
   只放内存态、不落配置；按名称 / id / 说明 / 目录 / 工具 id / 加载错误搜索，
   多个关键词用空格分隔（AND）。 */
const MODULE_QUERY = { skill: '', plugin: '' };
/* 2026-12-08：筛选选中底色改成绝对定位的 .mod-flt-ind。整页重渲染会换掉按钮
   节点，所以切换前先记住旧按钮相对分组的位置，重建后把指示条放到新按钮上，
   再用 WAAPI 从旧位置滑到新位置（180ms，小块 left/width，不碰页面布局）。 */
function captureModFilterIndicator(root, kind) {
  const group = root?.querySelector(kind === 'src' ? '.mod-filters--src' : '.mod-filters--status');
  const on = group?.querySelector('.mod-flt.on');
  if (!on) return null;
  return { kind, left: on.offsetLeft, top: on.offsetTop, width: on.offsetWidth, height: on.offsetHeight };
}
function syncModFilterIndicators(root = document, animateFrom = null) {
  const scope = (root && root.querySelectorAll) ? root : document;
  scope.querySelectorAll('.mod-filters').forEach((group) => {
    const ind = group.querySelector('.mod-flt-ind');
    if (!ind) return;
    const on = group.querySelector('.mod-flt.on');
    if (!on || !on.offsetWidth) return;   // 分组隐藏时先不动，等可见由 ResizeObserver 再同步
    const to = { left: on.offsetLeft, top: on.offsetTop, width: on.offsetWidth, height: on.offsetHeight };
    // 2026-12-09 审查修复：
    //   ① 位置改用 transform。旧实现让 WAAPI 逐帧改 left / top / width / height 四个
    //      布局属性；.mod-flt-ind 是 absolute、只影响自身，但每帧仍要重跑一次 layout。
    //      现在位移交给合成器，只有 width 还在动（圆角胶囊不能改 scaleX，会把
    //      border-radius:999px 压成椭圆）。top / height 不进动画：同排按钮等高等位，
    //      它们只在 flex-wrap 换行时才变，而换行本身是布局事件、瞬切更正确。
    //   ② 动画引用存到 ind.__qaIndAnim —— 供 syncModFilterIndicatorsWhenIdle 判断
    //      "是否正在播"，避免 ResizeObserver / resize 在动画途中改写 inline 值。
    const kind = group.classList.contains('mod-filters--src') ? 'src' : 'status';
    const wantAnim = !!animateFrom && animateFrom.kind === kind;
    if (wantAnim) {
      // 用户主动点筛选：上一段滑动作废，从它当前所在的位置接到新目标。
      try { if (ind.__qaIndAnim) ind.__qaIndAnim.cancel(); } catch { /* 已结束 */ }
      ind.__qaIndAnim = null;
    }
    ind.style.transform = `translate(${to.left}px, ${to.top}px)`;
    ind.style.width = to.width + 'px';
    ind.style.height = to.height + 'px';
    ind.style.opacity = '1';
    if (!wantAnim) return;
    try {
      const a = ind.animate([
        { transform: `translate(${animateFrom.left}px, ${animateFrom.top}px)`, width: animateFrom.width + 'px' },
        { transform: `translate(${to.left}px, ${to.top}px)`, width: to.width + 'px' }
      ], { duration: 180, easing: 'cubic-bezier(.22, 1, .36, 1)' });
      ind.__qaIndAnim = a;
      a.addEventListener('finish', () => { if (ind.__qaIndAnim === a) ind.__qaIndAnim = null; }, { once: true });
    } catch { /* WAAPI 不可用则直接落位 */ }
  });
}
/* 2026-12-09 审查修复：ResizeObserver / resize 触发的落位走这里，**在播动画期间推迟**。
   旧实现里这两条路径都直接调 syncModFilterIndicators(document)，它会改写 inline
   transform / width；而 WAAPI 动画没有 fill、仍在跑，动画一结束元素就跳到新写的
   inline 值 —— 观感就是"滑到一半跳一下"。现在检测到有指示条正在播动画时，把这次
   落位推迟到动画结束之后（200ms 一轮，不会超过动画时长 + 一帧）。 */
let modIndDeferTimer = 0;
function syncModFilterIndicatorsWhenIdle() {
  let busy = false;
  try {
    document.querySelectorAll('.mod-flt-ind').forEach((ind) => {
      const a = ind.__qaIndAnim;
      if (a && a.playState === 'running') busy = true;
    });
  } catch { /* 忽略 */ }
  if (busy) {
    clearTimeout(modIndDeferTimer);
    modIndDeferTimer = setTimeout(syncModFilterIndicatorsWhenIdle, 200);
    return;
  }
  try { syncModFilterIndicators(document); } catch { /* ignore */ }
}
if (typeof window !== 'undefined' && !window.__qaModIndResize) {
  window.__qaModIndResize = true;
  window.addEventListener('resize', () => { try { syncModFilterIndicatorsWhenIdle(); } catch { /* ignore */ } }, { passive: true });
}
/* 页面从隐藏切到可见（或换行）时，ResizeObserver 触发一次重新落位；
   每次重绘后重新 observe 当前分组，避免旧节点被 observer 一直引用。 */
let modIndRO = null;
function ensureModFilterIndicatorObserver() {
  if (typeof ResizeObserver === 'undefined') return;
  if (!modIndRO) {
    modIndRO = new ResizeObserver(() => {
      try { syncModFilterIndicatorsWhenIdle(); } catch { /* ignore */ }
    });
  }
  try { modIndRO.disconnect(); } catch { /* ignore */ }
  document.querySelectorAll('.mod-filters').forEach((g) => {
    try { modIndRO.observe(g); } catch { /* ignore */ }
  });
}

/* r95：target / opts 是给「会话设置」页右栏复用的入口 —— 不传时行为与以前逐字相同。
   · target：渲染到哪个容器（默认仍是本页自己的 #skills-page / #plugins-page）。
   · opts.compact：精简版 —— 只出「标题 + 计数 + 状态筛选 + 卡片网格」。
     省掉的三块（去市场 / ＋添加 / 刷新、未安装残留清理）都带**全局唯一 id**
     （#skills-refresh-btn、#skills-cleanup-btn…），而 #view-skills / #view-plugins
     一直挂在 DOM 里 —— 两份同 id 的 DOM 会让 $() 只认先出现的那一个，
     另一份的按钮全成哑的（点了没反应，还查不出原因）。 */
function renderModulePage(kind, target, opts) {
  const meta = MODULE_KINDS[kind];
  if (!meta) return '';
  const box = target || $(meta.boxSel);
  const compact = !!(opts && opts.compact);
  const all = state.skills || [];
  // 只留本页该管的类型。
  // ⚠️ kind 为 null（自定义根目录，如测试用的临时目录）时归入**技能页**而不是丢弃 ——
  // "界面上凭空少了一个条目"比"归错页"难排查得多（用户刚刚就踩过这个坑）。
  // 卡片上会标「目录未识别」提示作者去确认放置位置。
  const items = all.filter((s) => s.kind === meta.kind || (s.kind == null && meta.kind === 'skill'));

  // 状态四态的唯一判定出口（2026-10-28）：筛选条计数、列表筛选、卡片状态
  // 三处共用这一份，防止再出现"计数一套口径、列表一套口径"。
  //   bad = 加载失败    （!loaded）
  //   off = 已关        （loaded && !enabled）
  //   dep = 依赖未就绪   （loaded && enabled 但 requires 不满足 —— 旧版筛选条漏数的第 4 态）
  //   on  = 生效        （其余，即后端 active=true）
  const stateOf = (s) => (!s.loaded ? 'bad'
    : (!s.enabled ? 'off'
      : (s.active ? 'on' : 'dep')));
  const matchState = (s, f) => f === 'all' || stateOf(s) === f;
  const matchSrc = (s, f) => f === 'all' || (f === 'builtin' ? !!s.builtin : !s.builtin);

  // 统计按本页条目现算：后端 summary 是全量的，直接用会把另一类也算进来
  const mine = {
    total: items.length,
    active: items.filter((s) => stateOf(s) === 'on').length,
    off: items.filter((s) => stateOf(s) === 'off').length,
    broken: items.filter((s) => stateOf(s) === 'bad').length
  };

  if (!items.length) {
    // 2026-10-18：首次进入（扩展列表还没拉回来）与"真的一件都没装"必须分开 ——
    // 否则切页签的瞬间会闪一下"还没有插件/技能"，看起来像数据丢了。
    if (!state.skillsReady) {
      const loading = `<div class="usage-wrap">
        <div class="usage-head"><h2>${esc(meta.title)}</h2></div>
        <div class="empty-hint">正在读取已安装的${meta.kind === 'skill' ? '技能' : '插件'}…</div>
      </div>`;
      if (box) box.innerHTML = loading;
      return loading;
    }
    const emptyHtml = `<div class="usage-wrap">
      <div class="usage-head"><h2>${esc(meta.title)}</h2>
        <div class="usage-days">
          <button class="btn btn-small" id="${esc(meta.tab)}-market-btn" title="在应用内浏览市场，点一下就装">去市场</button>
          <button class="btn btn-small" id="${esc(meta.tab)}-create-btn">＋ 添加${meta.kind === 'skill' ? '技能' : '插件'}</button>
          ${typeof window.qqaDesktop?.openModuleDir === 'function' ? `<button class="btn btn-small" id="${esc(meta.tab)}-opendir-btn" title="在文件管理器里打开 ${esc(meta.dir)} 目录">打开文件夹</button>` : ''}
          <button class="btn btn-small" id="${esc(meta.tab)}-refresh-btn">刷新</button>
        </div></div>
      <div class="empty-hint">${meta.emptyHint}</div>
      <div class="hint" style="margin-top:10px">${meta.lead}</div>
      <div class="hint" style="margin-top:10px"><b>最省事的办法是点上面「去市场」</b>直接挑一个装；也可以把 zip 包或整个文件夹拖到这一页，或点「＋ 添加${meta.kind === 'skill' ? '技能' : '插件'}」选「导入本地文件」。</div>
    </div>`;
    // compact 版不能复用 emptyHtml：它带 #skills-market-btn / #skills-create-btn
    // 等全局唯一 id（理由同函数头注释）。
    const empty = compact
      ? `<div class="usage-wrap">
      <div class="usage-head"><h2>${esc(meta.title)}</h2>
        <div class="usage-days"><span class="uc-tag" title="生效中 / 这一页的总数">0 / 0 生效</span></div></div>
      <div class="empty-hint">${meta.emptyHint}</div>
      <div class="hint" style="margin-top:10px">装新的${meta.kind === 'skill' ? '技能' : '插件'}去顶部导航栏「<b>下载</b>」页 —— 那边有市场，点一下就装。</div>
    </div>`
      : emptyHtml;
    if (box) box.innerHTML = empty;
    bindModulePageEvents(kind, box, opts);
    return empty;
  }

  // ── 半宽卡片 + 拖拽排序（2026-09-20 改版）──
  // 上一版是「一整行大卡 + 按分类分组」：一屏放不下几个，翻很久。
  // 现在：取消分类（分类图标/标签一并去掉），一屏两列半宽卡；
  // 顺序由用户按住左侧手柄拖动决定，存 config.ui.moduleOrder + localStorage。
  // 卡左条颜色表达状态（绿=生效 / 灰=已关 / 红=加载失败 / 黄=依赖未就绪）。
  // 设置钮图标（2026-09-20 换版）：用户点名要「齿轮」造型（线性 outline 风格）。
  // 上一版用的滑块图标被换掉；这颗齿是 8 齿 + 中轴双圈，stroke 线性，
  // 与顶栏自绘窗口按钮同一套图标语言（fill:none / stroke:currentColor 由 CSS 提供）。
  const GEAR_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true">'
    + '<circle cx="12" cy="12" r="3.2"/>'
    + '<path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z"/>'
    + '</svg>';
  // 文件夹图标（2026-11-26）：只在桌面壳有 openModuleDir 桥时出现。
  // 与齿轮同一套线性风格（fill:none / stroke:currentColor 由 CSS 提供）。
  const FOLDER_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true">'
    + '<path d="M3 6.75A1.75 1.75 0 0 1 4.75 5h3.9c.46 0 .9.18 1.23.51l1.24 1.24c.33.33.77.51 1.23.51h6.9A1.75 1.75 0 0 1 21 9.01v8.24A1.75 1.75 0 0 1 19.25 19H4.75A1.75 1.75 0 0 1 3 17.25z"/>'
    + '</svg>';
  // 拖动手柄：两列三点，纯线条点阵（不用 ⠿ 文本字形，各平台字体不一致）
  const GRIP_SVG = '<svg viewBox="0 0 8 16" aria-hidden="true">'
    + '<circle class="dt" cx="2.2" cy="3.5" r="1.05"/>'
    + '<circle class="dt" cx="5.8" cy="3.5" r="1.05"/>'
    + '<circle class="dt" cx="2.2" cy="8" r="1.05"/>'
    + '<circle class="dt" cx="5.8" cy="8" r="1.05"/>'
    + '<circle class="dt" cx="2.2" cy="12.5" r="1.05"/>'
    + '<circle class="dt" cx="5.8" cy="12.5" r="1.05"/>'
    + '</svg>';
  // 删除钮：小垃圾桶（feather trash-2 造型：盖线 + 提手 + 桶身 + 两条竖线），
  // 与齿轮同一套线性图标语言（fill:none / stroke:currentColor 由 CSS 提供）。
  const TRASH_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true">'
    + '<path d="M3 6h18"/>'
    + '<path d="M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2"/>'
    + '<path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/>'
    + '<path d="M10 11v6"/>'
    + '<path d="M14 11v6"/>'
    + '</svg>';
  const card = (s) => {
    const loadedOk = s.loaded;
    const active = loadedOk && s.enabled && s.active;
    // 状态类名：驱动卡片边框/底色（CSS 里 .mcard-* 定义）
    const stateCls = !loadedOk ? 'mcard-broken' : (!s.enabled ? 'mcard-off' : (active ? 'mcard-on' : 'mcard-dep'));
    const stateTitle = !loadedOk ? `加载失败：${s.loadError || '原因未知'}`
      : (!s.enabled ? '已关闭（用右侧开关开启）'
        : (active ? '生效中（用右侧开关关闭）' : `已启用但依赖未就绪：${s.reason || (s.missingRequires || []).join('、') || '原因未知'}`));
    const stateText = !loadedOk ? '加载失败' : (!s.enabled ? '已关闭' : (active ? '生效中' : '依赖未就绪'));
    // 运行时熔断徽章（2026-10-19）：加载成功、开关开着、但工具连续失败触发了
    // 护栏熔断 —— 这是"启用后跑不正常"的唯一目前可自动感知的信号，必须可见。
    // 熔断到期自动恢复（半开），成功一次即复位，所以徽章是临时态不是封禁。
    const brk = (s.breaker && s.breaker.open) ? s.breaker : null;
    const brkTitle = brk
      ? `运行异常：工具连续失败 ${brk.fails} 次已被临时熔断（数分钟后自动恢复，成功一次即复位；最近失败的工具：${brk.lastTool || '未知'}）`
      : '';
    const brkBadge = brk
      ? `<span class="mcard-state mcard-brk" title="${esc(brkTitle)}">已熔断</span>`
      : '';
    // 调用性诊断（2026-10-19）：生效中 ≠ 模型调得到。callability 由后端
    // 按 skillId 聚合 /api/tools/availability 的结果：工具可以因为「单工具
    // 开关 / 分类开关 / 视觉依赖」等被静默拦在模型列表外 —— 以前这种卡片
    // 也显示"生效中"，用户体感就是"插件没法正常调用"。
    const cal = (loadedOk && s.enabled && s.active && s.callability) ? s.callability : null;
    const calAllBlocked = !!(cal && cal.total > 0 && cal.callables === 0);
    const calBlockedBadge = calAllBlocked
      ? `<span class="mcard-state mcard-brk" title="它的 ${cal.total} 个工具当前全部进不了模型列表：${esc((cal.blocked[0] || {}).reason || '原因未知')}">工具被关</span>`
      : '';
    // 放置/引导 lint 警告：skills/ 里没工具（模型完全看不见）、注册了工具
    // 却没有策略段引导等 —— 不是故障，但正是"写了东西却没人调用"的来源。
    const lintWarns = (loadedOk && Array.isArray(s.warnings)) ? s.warnings : [];
    const lintBadge = lintWarns.length
      ? `<span class="mcard-state mcard-brk" title="${esc(lintWarns.join('；').slice(0, 400))}">⚠️ 有警告</span>`
      : '';
    const allFields = Object.keys(s.configSchema || {});
    const panelCount = Array.isArray(s.panels) ? s.panels.length : 0;
    // ⚙ 出现的条件要**同时**看设置项和界面入口：只有 panels、没有配置项的插件
    // 一样需要这颗齿轮才能进弹窗 —— 否则它的界面就完全没入口了。
    const gearTitle = panelCount
      ? `界面 / 设置（${panelCount} 个界面 · ${allFields.length} 项设置）`
      : `设置（${allFields.length} 项）`;
    const settingsBtn = (allFields.length || panelCount)
      ? `<button class="mcard-gear" data-skill-id="${esc(s.id)}" title="${esc(gearTitle)}" aria-label="打开 ${esc(s.name)} 的设置">${GEAR_SVG}</button>`
      : '';
    // 删除钮：从磁盘移除这个 Skill/插件的整个目录（不可逆）。
    // 图标按钮有自己的点击处理，不会误触旁边的滑块开关。
    const kindLabel = (s.kind || kind) === 'plugin' ? '插件' : '技能';
    const delBtn = `<button class="mcard-del" data-skill-id="${esc(s.id)}" data-skill-name="${esc(s.name)}" data-skill-kind="${esc(s.kind || kind || '')}" title="删除${kindLabel}（从磁盘移除整个文件夹，不可恢复）" aria-label="删除 ${esc(s.name)}">${TRASH_SVG}</button>`;
    // 文件夹钮（2026-11-26）：直接打开这个模块自己的目录（skills/xxx、plugins/xxx），
    // 省得先开整个 skills/ 再翻。只有桌面壳有这座桥；浏览器版没有文件管理器，不渲染。
    const folderBtn = typeof window.qqaDesktop?.openModuleDir === 'function'
      ? `<button class="mcard-folder" data-skill-id="${esc(s.id)}" data-skill-kind="${esc(s.kind || kind || '')}" data-skill-dir="${esc(s.dir || '')}" title="打开文件夹${s.dir ? `：${esc(s.dir)}` : ''}" aria-label="打开 ${esc(s.name)} 的文件夹">${FOLDER_SVG}</button>`
      : '';
    // 「信任并重试」按钮（2026-10-07 新增）：仅在**因高危能力被拦**时出现。
    // 准入闸是为了保护用户，但用户自己写的插件常常确实需要 fs；
    // 没有这一键就只剩"手改 data/config.json"或"把闸门关掉"两个坏选择。
    // 按钮只在该模块处于这个特定失败状态时出现 —— 不是所有加载失败都能点信任。
    const trustable = !loadedOk && /触碰了高危能力/.test(String(s.loadError || ''));
    const trustBtn = trustable
      ? `<button class="mcard-trust" data-skill-id="${esc(s.id)}" data-skill-dir="${esc(s.dir || s.id)}"
           title="我信任这个${kindLabel}，允许它使用本机能力（会记入信任名单）"
           aria-label="信任并重试 ${esc(s.name)}">信任并重试</button>`
      : '';
    // 自动适配入口（2026-10-19）：加载失败、或加载正常但触发熔断（工具连续失败）
    // 的模块，一键送去「升级扩展」工作台 —— 那是现成的适配 harness：
    // 复制进暂存区 → 模型按本机环境改 → 五道闸门 + 自动修复回路 → 你确认后才
    // 备份覆盖安装（可回滚）。全程不原地改，失败也不伤原文件。
    const adaptCandidate = !loadedOk || brk;
    const adaptDir = (String(s.dir || '').replace(/\\/g, '/').split('/').pop()) || s.id;
    const adaptBtn = adaptCandidate
      ? `<button class="mcard-adapt" data-skill-id="${esc(s.id)}" data-skill-name="${esc(s.name)}"
           data-skill-kind="${esc(s.kind || kind || 'plugin')}" data-skill-dir="${esc(adaptDir)}"
           title="去「升级扩展」工作台自动适配：复制进暂存区，让模型修好它，过闸确认后才覆盖安装（原版自动备份，可回滚）"
           aria-label="自动适配 ${esc(s.name)}">🔧 自动适配</button>`
      : '';
    return `
    <div class="mcard mcard-big mcard-half ${stateCls}" data-skill-id="${esc(s.id)}" title="${esc(stateTitle)}">
      <span class="mcard-grip" title="按住拖动排序；聚焦后按上下方向键移动" aria-label="拖动 ${esc(s.name)} 排序；聚焦后按上下方向键移动" role="button" tabindex="0">${GRIP_SVG}</span>
      <div class="mcard-info">
        <div class="mcard-title-line">
          <span class="mcard-name">${esc(s.name)}</span>
          <span class="skill-card__ver">v${esc(s.version)}</span>
          ${brkBadge}
          ${calBlockedBadge}
          ${lintBadge}
          <span class="mcard-state">${stateText}</span>
        </div>
        <div class="mcard-desc">${esc(s.description || '（没有写介绍）')}</div>
        <div class="mcard-dir" title="${esc(s.dir || '')}">${esc(s.dir || '')}</div>
      </div>
      <div class="mcard-acts">
        ${settingsBtn}
        ${delBtn}
        <label class="mcard-sw" title="${esc(stateTitle)}">
          <input type="checkbox" class="sw" data-skill-toggle="${esc(s.id)}" ${s.enabled ? 'checked' : ''} ${!loadedOk ? 'disabled' : ''} />
        </label>
      </div>
      ${folderBtn}
      ${!loadedOk && s.loadError ? `<span class="mcard-err">${esc(String(s.loadError).slice(0, 120))}</span>` : ''}
      ${brk && loadedOk ? `<span class="mcard-err mcard-err-brk">工具连续失败 ${esc(String(brk.fails))} 次已熔断 —— 点「自动适配」让模型修</span>` : ''}
      ${calAllBlocked ? `<span class="mcard-err mcard-err-brk">它的 ${esc(String(cal.total))} 个工具当前全被拦在模型列表外：${esc((cal.blocked[0] || {}).reason || '原因未知')}（去 设置 → 能力与工具 开启）</span>` : ''}
      ${lintWarns.length ? `<span class="mcard-err mcard-err-brk">⚠️ ${esc(lintWarns[0].slice(0, 160))}${lintWarns.length > 1 ? `（另有 ${lintWarns.length - 1} 条警告，悬停徽章可看）` : ''}</span>` : ''}
      ${trustBtn}
      ${adaptBtn}
    </div>`;
  };

  // ── 两页共用一个骨架：标题 / 说明折叠条 / 卡片网格 / 尾注 / 新增说明 ──
  // （2026-10-09 r30）这里原来还有个"技能页专属右栏"放提示词预览，撤掉了：
  //   ① 原型里这一页根本没有预览栏 —— 预览在「设置 → 工具与技能」（真机设置页
  //      06-settings-render.js:2051 也**已经有一份**，技能页那份是重复的）；
  //   ② 它把技能页左栏挤到 630px，而插件页是 1048px —— 两页卡片宽 309 vs 464、
  //      说明块 7 行 vs 5 行，实测差异全从这一栏来。
  //   撤掉后两页左栏都是 1048，.usage-wrap(940) 上限两页同时触发，卡片/换行完全一致。
  // 分类分组已取消：全部条目平铺进**一个** grid，顺序 = 用户拖出来的顺序。
  const ordered = applyModuleOrder(items, kind);
  // 默认排序（2026-10-28，用户指定）：生效中的排前面、其余（已关 / 加载失败 / 依赖未就绪）
  // 排后面 —— 打开页面先看到能用的，与筛选条「生效 N / 已关 M」的口径一致。
  // 只在用户**没有拖过排序**时生效：拖过的顺序是显式指定，不覆盖（stateOf 见上方判定出口）。
  const orderedFinal = readModuleOrder(kind)
    ? ordered
    : ordered.slice().sort((a, b) => ((stateOf(b) === 'on') ? 1 : 0) - ((stateOf(a) === 'on') ? 1 : 0));
  // ── 状态筛选条（r94；2026-10-28 改为分面计数）──
  // 两行筛选是 AND 关系，所以**每一行的数字都先按另一行的选中档过滤再数**：
  // 旧版两行各自数全页，选了「已关」后来源行还写「内置 8」，跟下面实际
  // 列出来的卡片对不上 —— 反馈的"数字显示逻辑有点问题"就是这里。
  const filter = MODULE_FILTER[kind] || 'all';
  const srcFilter = MODULE_SOURCE[kind] || 'all';
  // 显示用**原始值**、匹配用 trim 后的 token：
  // 旧写法把 trim 后的值回填进输入框，用户停顿时尾随空格会被吃掉 ——
  // 想输入「表情 禁用」会在暂停后变成「表情禁用」，多关键词搜索直接失效。
  const rawQuery = String(MODULE_QUERY[kind] || '');
  const query = rawQuery.trim();
  const qTokens = rawQuery.toLowerCase().split(/\s+/).filter(Boolean);
  // /api/tools 里的工具中文名/说明也纳入搜索：用户常常只记得“那个发表情的插件叫什么”。
  // skillId 缺失时退回工具 id 的 `模块__工具` 前缀（旧版后端 / 缓存里的旧载荷也能用）。
  const toolTextById = (() => {
    const map = new Map();
    const registry = Array.isArray(state.toolRegistry) ? state.toolRegistry : [];
    for (const t of registry) {
      const id = String(t?.skillId || String(t?.id || '').split('__')[0] || '');
      if (!id) continue;
      map.set(id, `${map.get(id) || ''} ${t.name || ''} ${t.description || ''}`);
    }
    return map;
  })();
  const matchQuery = (s) => {
    if (!qTokens.length) return true;
    const hay = [
      s.id, s.name, s.description, s.dir, s.version, s.category,
      s.builtin ? '内置' : '第三方', s.loadError, s.reason,
      toolTextById.get(String(s.id || '')) || '',
      ...(Array.isArray(s.toolIds) ? s.toolIds : [])
    ].map((x) => String(x ?? '').toLowerCase()).join(' ');
    return qTokens.every((t) => hay.includes(t));
  };
  const byQuery = items.filter(matchQuery);
  const bySrc = byQuery.filter((s) => matchSrc(s, srcFilter));
  const byState = byQuery.filter((s) => matchState(s, filter));
  const filterTabs = [
    { id: 'all', label: '全部', n: bySrc.length },
    { id: 'on', label: '生效', n: bySrc.filter((s) => stateOf(s) === 'on').length },
    { id: 'off', label: '已关', n: bySrc.filter((s) => stateOf(s) === 'off').length },
    { id: 'bad', label: '加载失败', n: bySrc.filter((s) => stateOf(s) === 'bad').length }
  ];
  // 依赖未就绪不属于生/关/败任何一档（旧版漏数：三档加起来会 < 全部，且点遍
  // 三档都找不到这张卡）。常态是 0，只在真的出现时才补出这一档，免得常驻占位。
  const depCount = bySrc.filter((s) => stateOf(s) === 'dep').length;
  if (depCount > 0) filterTabs.push({ id: 'dep', label: '依赖未就绪', n: depCount });
  // 来源维度：内置 / 第三方（s.builtin 由后端按 builtin-modules.json 的目录名给出）
  const builtinCount = byState.filter((s) => s.builtin).length;
  // 过渡期兜底：后端还没带上 builtin 字段时（换了前端没重启进程），整组不显示 ——
  // 否则会写「内置 0 / 第三方 12」，看着像"内置的都不见了"，比不显示更吓人。
  const hasBuiltinInfo = items.some((s) => typeof s.builtin === 'boolean');
  const srcTabs = [
    { id: 'all', label: '不限来源', n: byState.length },
    { id: 'builtin', label: '内置', n: builtinCount },
    { id: 'third', label: '第三方', n: byState.length - builtinCount }
  ];
  // 列表口径与计数用同一份谓词（来源先过、再过状态），保证"数字 = 卡片数"恒成立。
  const shown = orderedFinal.filter((s) => matchQuery(s) && matchSrc(s, srcFilter) && matchState(s, filter));
  // 两组筛选条：状态一行、来源一行。挤在一行放不下（状态 4 档 + 来源 3 档），
  // 而且混在一起会让人以为"内置"也是一种状态 —— 分成两行、来源那行加个小标签。
  const searchHtml = `<div class="mod-search mod-search-inline">
    <span class="mod-search-box">
      <svg class="mod-search-ico" viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="M20 20l-3.6-3.6"/></svg>
      <input type="search" class="mod-search-input" value="${esc(rawQuery)}"
        placeholder="搜索${kind === 'skill' ? '技能' : '插件'}：名称 / id / 说明 / 目录 / 工具"
        aria-label="搜索${kind === 'skill' ? '技能' : '插件'}" autocomplete="off" spellcheck="false" />
    </span>
    ${query ? `<button type="button" class="btn btn-small" data-mod-search-clear="${esc(kind)}">清空</button>` : ''}
    <span class="mod-search-count">${query ? `匹配 ${byQuery.length} / ${items.length}` : ''}</span>
  </div>`;
  // 搜索框放在状态筛选同一行的右侧：不额外占一整行，窄屏时自动换行。
  // 2026-12-08：两组筛选各带一个「状态 / 来源」标签并统一成胶囊；
  //   状态是主筛选用实心强调色，来源是次筛选用浅色描边，避免两个蓝胶囊抢视线。
  //   选中底色改成绝对定位的 .mod-flt-ind，切换时由 syncModFilterIndicators()
  //   从旧按钮的位置滑到新按钮（180ms），不再只是换一下背景色。
  const filterBar = `<div class="mod-filters mod-filters--status" role="group" aria-label="按状态筛选">`
    + '<span class="mod-flt-label">状态</span>'
    + '<span class="mod-flt-ind" aria-hidden="true"></span>'
    + filterTabs.map((f) => `<button type="button" class="mod-flt${f.id === filter ? ' on' : ''}" data-mod-filter="${f.id}" aria-pressed="${f.id === filter ? 'true' : 'false'}">${f.label}<span class="mod-flt-n">${f.n}</span></button>`).join('')
    + searchHtml
    + '</div>'
    + (hasBuiltinInfo
      ? `<div class="mod-filters mod-filters--src" role="group" aria-label="按来源筛选">`
        + '<span class="mod-flt-label">来源</span>'
        + '<span class="mod-flt-ind" aria-hidden="true"></span>'
        + srcTabs.map((f) => `<button type="button" class="mod-flt mod-flt--src${f.id === srcFilter ? ' on' : ''}" data-mod-src="${f.id}" aria-pressed="${f.id === srcFilter ? 'true' : 'false'}">${f.label}<span class="mod-flt-n">${f.n}</span></button>`).join('')
        + '</div>'
      : '');
  const grid = `
    <div class="module-grid">
      ${shown.map(card).join('') || `<div class="empty-hint" style="grid-column:1/-1">${query ? '没有匹配的条目，换个关键词试试。' : '这一档里没有条目。'}</div>`}
    </div>`;

  // 安装路径常驻一行（2026-10-27）：这句话原本在页头说明条里、后来被我一起收进了「?」弹窗，
  // 但"怎么装新的"是**要做的事**，不是参考资料 —— 藏在弹窗里等于让人先知道有颗问号才装得上。
  // 因此单独放回页面（筛选条与卡片之间），一行、不解释、只说动作。
  // compact（会话设置右栏）没有「＋ 添加」按钮、也不接拖放，故不渲染，免得指路指到不存在的地方。
  const dropHint = compact ? '' : `<div class="mod-drop-hint">装新的：把 zip 包或整个文件夹直接拖到这一页；也可以点右上角「＋ 添加${meta.kind === 'skill' ? '技能' : '插件'}」。</div>`;

  // 工具 / 能力清单（2026-10-27）：
  // "这一页注册了哪些工具、各自干什么"是技能页最有用的一条信息，但把它平铺在
  // 列表页底部会把页面压乱 —— 十几个名字要占 3~5 行（用户反馈「界面显得太凌乱」）。
  // 现在改为页头标题旁的圆形「?」按钮：点开在弹窗里给完整清单 + 每个工具的中文名
  // 与用途（数据来自 /api/tools 的 state.toolRegistry）。清单在
  // bindModulePageEvents 里按同样的过滤口径现算，见 openToolsHelpModal()。

  // 已配置但未安装的残留配置段：删目录后 config.skills.<id> 还留着。
  // 只在技能页展示一次（两页共用 state，插件页不重复渲染）；
  // 一键清理走 POST /api/skills/cleanup，后端会再次校验"确实未安装"。
  const uninstalledHtml = (kind === 'skill' && (state.uninstalledSkills || []).length)
    ? `<h3 class="usage-h3">已配置但未安装（${state.uninstalledSkills.length}）</h3>
      <div class="hint" style="margin-bottom:6px">这些条目在配置里留着开关/设置，但 <code>skills/</code> 与 <code>plugins/</code> 目录里已经没有对应的文件夹。重装同名插件会自动恢复这些设置；确认不要了可以清理掉。</div>
      <div class="tool-meta" style="gap:6px;margin-bottom:8px">
        ${state.uninstalledSkills.map((u) => `<span class="tool-dep">${esc(u.id)}${u.enabled ? '' : '（已关）'}${u.hasSettings ? ' · 有设置' : ''}</span>`).join('')}
      </div>
      <button class="btn btn-small" id="skills-cleanup-btn">清理这些残留配置</button>`
    : '';

  // 工具条（r95）：compact（会话设置页右栏）只留标题 + 计数 + 一颗「打开完整管理页」——
  // 其余三颗钮的 id 与「下载」页那一份同名，这里不能再来一份（见函数头注释）。
  // 「打开文件夹」（2026-10-27）：只有桌面壳有这座桥（浏览器版没有文件管理器），
  // 没有就不渲染 —— 点不开的按钮比没有按钮更糟。
  const canOpenDir = typeof window.qqaDesktop?.openModuleDir === 'function';
  const headHtml = compact
    ? `<div class="usage-head">
          <h2>${esc(meta.title)}<button class="h2-help" data-tools-help="1" type="button"
                aria-label="查看这一页注册的${kind === 'skill' ? '工具' : '能力'}清单与用途"
                title="这一页注册了哪些${kind === 'skill' ? '工具' : '能力'}、各自干什么">?</button></h2>
          <div class="usage-days">
            <span class="uc-tag" title="生效中 / 这一页的总数">${mine.active} / ${mine.total} 生效</span>
            <button class="btn btn-small" data-mod-fullpage="${esc(kind)}" title="回到「扩展」页看完整的管理界面（含去市场 / ＋添加 / 刷新）">打开完整管理页</button>
          </div>
        </div>`
    : `<div class="usage-head">
          <h2>${esc(meta.title)}<button class="h2-help" data-tools-help="1" type="button"
                aria-label="查看这一页注册的${kind === 'skill' ? '工具' : '能力'}清单与用途"
                title="这一页注册了哪些${kind === 'skill' ? '工具' : '能力'}、各自干什么">?</button></h2>
          <div class="usage-days">
            <span class="uc-tag" title="生效中 / 这一页的总数">${mine.active} / ${mine.total} 生效</span>
            <button class="btn btn-small" id="${esc(meta.tab)}-market-btn" title="在应用内浏览市场，点一下就装">去市场</button>
            <button class="btn btn-small" id="${esc(meta.tab)}-create-btn">＋ 添加${meta.kind === 'skill' ? '技能' : '插件'}</button>
            ${canOpenDir ? `<button class="btn btn-small" id="${esc(meta.tab)}-opendir-btn" title="在文件管理器里打开 ${esc(meta.dir)} 目录（装模块就是把文件夹放进去）">打开文件夹</button>` : ''}
            <button class="btn btn-small" id="${esc(meta.tab)}-refresh-btn">刷新</button>
          </div>
        </div>`;

  // r107：一键信任全部 banner —— 当本页存在"因高危能力被拦"的卡时，
  //   在筛选条上方挂一条提示 + 一颗按钮，省得用户挨个点。
  //   在 compact 模式（会话设置 → 扩展 那份）也照样渲染：那边也会显示这些卡。
  //   判据与卡片自己渲染"信任并重试"按钮用的同一条 —— 不可能错挂/漏挂。
  const trustableItems = items.filter((s) => !s.loaded && /触碰了高危能力/.test(String(s.loadError || '')));
  const trustAllBanner = trustableItems.length > 0
    ? `<div class="mod-trust-all">
         <span class="mta-text">有 <b>${trustableItems.length}</b> 个${meta.kind === 'skill' ? '技能' : '插件'}因需要本机能力被拦截</span>
         <button class="btn btn-small btn-primary" id="mod-trust-all-btn">一键信任全部</button>
       </div>`
    : '';

  const html = `<div class="module-split">
    <div class="module-split-left">
      <div class="usage-wrap">
        ${headHtml}
        <!-- 顶部说明条（2026-10-09 r30 加的 <details>）已于 2026-10-27 移除：
             那段"技能/插件是什么"的说明与工具清单一样属于"要查才看"的参考，
             一并收进页头「?」的弹窗里（见 renderToolsHelpModal）。本页从此只剩
             标题 + 筛选 + 卡片，不再有常驻说明块。 -->
        ${trustAllBanner}
        ${filterBar}
        ${dropHint}
        ${grid}
        ${compact ? '' : uninstalledHtml}
        ${compact ? '' : `<h3 class="usage-h3">${esc(meta.setupTitle)}</h3>
        <div class="hint">${meta.setupHint}</div>`}
      </div>
    </div>
  </div>`;

  if (box) {
    box.innerHTML = html;
    // 2026-12-07：本页渲染完写一份指纹，供切页 quiet 短路比对。
    // compact 模式（会话设置右栏）的 target 是另一个容器，不写、也不影响主页面。
    if (!target) box.__moduleSig = moduleRenderSig(kind);
    // 2026-12-08：首次进入本页时卡片是异步渲染的 —— 通知切页层补播一次
    // 错峰淡入（只在 switchTab 后 1.2s 窗口内生效，平时刷新不重播）。
    if (!target && typeof window.__qaModuleCardsEnter === 'function') {
      try { window.__qaModuleCardsEnter(box); } catch (e) { /* 忽略 */ }
    }
  }
  bindModulePageEvents(kind, box, opts);
  return html;
}

/** 供渲染测试按名取用的两个入口（render-test 会逐个执行这些函数）。 */
function renderSkillsPage() { return renderModulePage('skill'); }
function renderPluginsPage() { return renderModulePage('plugin'); }

/**
 * 绑定一页卡片上的全部交互。
 *
 * @param {'skill'|'plugin'} kind
 * @param {Element} [scopeEl] 渲染容器。不传 = 本页自己的 #skills-page / #plugins-page；
 *        「会话设置」页右栏复用时传它（r95）。
 * @param {{compact?:boolean}} [opts] 与 renderModulePage 同一份 —— 重渲染时要原样带回去。
 */
function bindModulePageEvents(kind, scopeEl, opts) {
  const meta = MODULE_KINDS[kind];
  if (!meta) return;
  const compact = !!(opts && opts.compact);
  /* ⚠️ 绑定范围必须是**本次渲染的那个容器**：
     两个视图（#view-skills / #view-plugins）一直挂在 DOM 里（只是 display 切换），
     而「会话设置」页右栏是第三份 —— 用全局 $ / $$ 会把别的容器命中一遍，
     同一个开关被绑两次，拨一下发两个请求。
     r95 起 id 那几颗钮（刷新 / 去市场 / ＋添加 / 清理残留）一律走 q()：
     compact 版根本没渲染它们，q() 返回 null → 直接跳过，不会再误绑到「下载」页那份。 */
  const scope = scopeEl || $(meta.boxSel);
  if (!scope) return;
  const boxEl = scope;
  const q = (sel) => scope.querySelector(sel);
  // 重渲染：把本次的容器与选项原样带回（不传 → 与 r94 及以前逐字相同）
  const rerender = () => renderModulePage(kind, scopeEl, opts);
  // 整页放置区：把 zip / 文件夹拖进来直接装（绑在容器上，页面重渲染不会丢）
  // ⚠️ compact（会话设置页右栏）不接拖放：拖进来的包装完之后只重画「下载」页那一份，
  //    这一页会停在旧列表上，看着像"没装上"。
  if (!compact) bindModuleDropZone(kind, boxEl);
  q(`#${meta.tab}-refresh-btn`)?.addEventListener('click', () => loadModulePage(kind, { rescan: true }));
  // 「去市场逛逛」（r87）：直接切到应用内市场页 —— 这是最省事的装法，
  // 所以放在「＋ 添加」左边更靠前的位置。
  q(`#${meta.tab}-market-btn`)?.addEventListener('click', () => {
    try { if (typeof switchTab === 'function') switchTab(meta.kind === 'plugin' ? 'pluginmarket' : 'skillmarket'); }
    catch (e) { /* 忽略：切页失败不应打断当前页 */ }
  });
  // 「添加技能/插件」：三个去处 —— 市场 / 导入本地 / 自己造（2026-10-10 r87 改版）。
  q(`#${meta.tab}-create-btn`)?.addEventListener('click', () => openAddModuleModal(kind));
  // 页头那颗「?」：打开工具 / 能力清单弹窗。
  // ⚠️ 清单**在这里现算**（不能借用 renderModulePage 里的 toolsOfMine ——
  //    本函数与那个函数是两个作用域，引用它会 ReferenceError，2026-10-27 已踩）。
  // 过滤口径与 renderModulePage 里完全一致，保证弹窗里的数字和页面上的条目对得上。
  q('[data-tools-help]')?.addEventListener('click', () => {
    const list = (state.skills || []).filter((s) => s.kind === meta.kind || (s.kind == null && meta.kind === 'skill'));
    const ids = kind === 'skill'
      ? list.flatMap((s) => s.toolIds || [])
      : list.flatMap((s) => s.capabilities || []);
    openToolsHelpModal(kind, [...new Set(ids)]);
  });
  // 「打开文件夹」：在系统文件管理器里定位 skills/ 或 plugins/。
  // 失败时把路径一起说出来 —— 打不开文件管理器的人至少能照着路径自己找过去。
  q(`#${meta.tab}-opendir-btn`)?.addEventListener('click', async () => {
    const bridge = window.qqaDesktop?.openModuleDir;
    if (typeof bridge !== 'function') return;   // 浏览器版：按钮本来就不渲染
    try {
      const r = await bridge(kind);
      if (r && r.ok === false) {
        qaAlert(`没能打开${r.dir ? ` ${r.dir}` : '目录'}${r.reason ? `：${r.reason}` : ''}`);
      }
    } catch (e) {
      qaAlert(`打开文件夹失败：${e?.message || e}`);
    }
  });

  // 卡片上的文件夹钮：直接打开这个模块自己的目录（2026-11-26）。
  // 与上面工具栏那颗共用 openModuleDir 桥，多传一个相对路径；路径校验在主进程。
  scope.querySelectorAll('.mcard-folder').forEach((btn) => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();   // 卡片左缘可拖拽，按钮上的点击不要冒泡成拖卡
      const bridge = window.qqaDesktop?.openModuleDir;
      if (typeof bridge !== 'function') return;
      try {
        const r = await bridge(btn.dataset.skillKind === 'plugin' ? 'plugin' : 'skill', btn.dataset.skillDir || '');
        if (r && r.ok === false) {
          qaAlert(`没能打开${r.dir ? ` ${r.dir}` : '文件夹'}${r.reason ? `：${r.reason}` : ''}`);
        }
      } catch (err) {
        qaAlert(`打开文件夹失败：${err?.message || err}`);
      }
    });
  });

  // 残留配置清理（只在技能页渲染，按钮也只在这一页出现）
  q('#skills-cleanup-btn')?.addEventListener('click', async () => {
    const btn = q('#skills-cleanup-btn');
    if (!btn || !state.uninstalledSkills?.length) return;
    const ids = state.uninstalledSkills.map((u) => u.id);
    // ⚠️（2026-10-10 r86 修 P2）清理配置=删除条目 → danger:true
    if (!await qaConfirm({
      danger: true,
      confirmText: `清理 ${ids.length} 条`,
      message: `清理 ${ids.length} 个未安装条目的配置（${ids.join('、')}）？\n清理后重装同名插件将恢复默认设置。`
    })) return;
    btn.disabled = true;
    try {
      const r = await api('/api/skills/cleanup', { method: 'POST', body: JSON.stringify({ ids }) });
      if (r.config) state.config = r.config;
      // fresh：刚清掉一批残留配置，缓存里那份已经不对了 —— 不能先拿它画一遍再等后台对齐
      await loadModulePage('skill', { fresh: true });
    } catch (e) {
      qaAlert(`清理失败：${e?.message || e}`);
      btn.disabled = false;
    }
  });
  // 注意这里是 $$ （返回数组）不是 $（返回单个元素）：
  // 卡片可能有多个，用 $ 会拿到一个元素然后 .forEach 报错。
  // ⚠️ 绑定范围必须限定在**本页容器内**：两个页面同时存在于 DOM 里（只是 view 切换显隐），
  // 用全局 $$ 会把另一页的卡片也绑一遍 —— 同一个开关被绑两次，一次切换会发两个请求。
  // compact 版多一颗「打开完整管理页」（r95）：关掉全屏页、切到「下载 → 技能 / 插件」。
  // ⚠️ 关页与切页之间必须隔一拍：15-chat-chrome.js 的 sync() 会在微任务里把 tab
  //    还原成"打开全屏页之前那一页"，同一 tick 里的 switchTab 会被它顶掉（r95 实测）。
  //    closeBigPageThen 就是 14-chrome.js 里那份带延时的版本；取不到时退回本地同款实现。
  q('[data-mod-fullpage]')?.addEventListener('click', () => {
    const tab = meta.tab;
    if (typeof window.closeBigPageThen === 'function') { window.closeBigPageThen(tab); return; }
    const back = document.getElementById('bp-back');
    if (back) back.click();
    setTimeout(() => { try { if (typeof switchTab === 'function') switchTab(tab); } catch (e) { /* 忽略 */ } }, 0);
  });
  // 搜索框（2026-11-29）：防抖后重渲染，并把焦点/光标还给新输入框。
  // 不每敲一个字就重排整页，也不让用户输入到一半焦点掉到 body。
  const searchEl = q('.mod-search-input');
  // 去抖定时器提到外层：点筛选 / 清空时先把在途输入落进 MODULE_QUERY，
  // 否则「输入后 180ms 内点筛选」会触发两次重画，第二次还会把焦点抢回搜索框。
  let searchTimer = null;
  const flushSearchInput = () => {
    if (!searchTimer || !searchEl) return;
    clearTimeout(searchTimer);
    searchTimer = null;
    MODULE_QUERY[kind] = searchEl.value;
  };
  if (searchEl) {
    // 中文输入法：composition 期间不能重画输入框 —— 节点一换，候选词和已输入的
    // 内容都会丢。compositionend 后再按正常去抖提交（值此时已是最终文本）。
    let composing = false;
    const scheduleSearch = () => {
      if (searchTimer) clearTimeout(searchTimer);
      searchTimer = setTimeout(commitSearch, 180);
    };
    const commitSearch = () => {
      searchTimer = null;
      const value = searchEl.value;
      MODULE_QUERY[kind] = value;
      let caret = value.length;
      try { caret = searchEl.selectionStart; } catch { /* 取不到就放末尾 */ }
      rerender();
      const next = q('.mod-search-input');
      if (next) {
        try { next.focus({ preventScroll: true }); } catch { try { next.focus(); } catch { /* ignore */ } }
        try { next.setSelectionRange(caret, caret); } catch { /* type=search 某些环境不支持 */ }
      }
    };
    searchEl.addEventListener('compositionstart', () => {
      composing = true;
      if (searchTimer) { clearTimeout(searchTimer); searchTimer = null; }
    });
    searchEl.addEventListener('compositionend', () => {
      composing = false;
      scheduleSearch();
    });
    searchEl.addEventListener('input', (e) => {
      if (composing || e.isComposing) return;
      scheduleSearch();
    });
    searchEl.addEventListener('keydown', (e) => {
      if (composing) return;                 // Esc 先交给输入法取消候选
      if (e.key !== 'Escape' || !searchEl.value) return;
      e.preventDefault();
      searchEl.value = '';
      MODULE_QUERY[kind] = '';
      if (searchTimer) { clearTimeout(searchTimer); searchTimer = null; }
      commitSearch();
    });
  }
  q(`[data-mod-search-clear="${kind}"]`)?.addEventListener('click', () => {
    if (searchTimer) { clearTimeout(searchTimer); searchTimer = null; }
    MODULE_QUERY[kind] = '';
    rerender();
    const next = q('.mod-search-input');
    try { next?.focus?.({ preventScroll: true }); } catch { /* ignore */ }
  });
  // 状态筛选（r94）：只切内存里的筛选态后重渲染本页，不重新拉数据、不发请求。
  scope.querySelectorAll('[data-mod-filter]').forEach((b) => {
    b.addEventListener('click', () => {
      flushSearchInput();
      MODULE_FILTER[kind] = b.dataset.modFilter;
      const wantId = MODULE_FILTER[kind];
      const from = captureModFilterIndicator(scope, 'status');
      rerender();
      syncModFilterIndicators(scope, from);
      // 整页重建会换掉筛选按钮；把焦点还给新选中的那颗，键盘用户不会掉回 body。
      const next = [...scope.querySelectorAll('[data-mod-filter]')].find((x) => x.dataset.modFilter === wantId);
      next?.focus({ preventScroll: true });
    });
  });
  // 来源筛选（内置 / 第三方）—— 与状态筛选独立，各自记各自的选中档
  scope.querySelectorAll('[data-mod-src]').forEach((b) => {
    b.addEventListener('click', () => {
      flushSearchInput();
      MODULE_SOURCE[kind] = b.dataset.modSrc;
      const wantId = MODULE_SOURCE[kind];
      const from = captureModFilterIndicator(scope, 'src');
      rerender();
      syncModFilterIndicators(scope, from);
      const next = [...scope.querySelectorAll('[data-mod-src]')].find((x) => x.dataset.modSrc === wantId);
      next?.focus({ preventScroll: true });
    });
  });
  // 齿轮按钮：卡片里的唯一入口（class 名是 mcard-gear）。
  // ⚠️ 2026-10-21：这里原先还带一个 `.skill-settings-btn`，全仓搜不到任何地方产出这个 class
  //    （HTML/CSS/模板都没有），属于改版后残留的死选择器 —— 已删，别再照着旧代码加回来。
  scope.querySelectorAll('.mcard-gear').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();   // 齿轮在卡片内部，点它不能触发整卡开关
      openSkillSettings(btn.dataset.skillId);
    });
  });
  // 删除：垃圾桶钮 → 二次确认 → DELETE /api/skills/<id>（后端删目录 + 热重扫）。
  // click 与 keydown 都要 stopPropagation：否则点它 / 在上面回车会顺带触发整卡开关。
  scope.querySelectorAll('.mcard-del').forEach((btn) => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const id = btn.dataset.skillId;
      const name = btn.dataset.skillName || id;
      const isPlugin = btn.dataset.skillKind === 'plugin';
      const kindLabel = isPlugin ? '插件' : '技能';
      const dirLabel = isPlugin ? 'plugins' : 'skills';
      // ⚠️（2026-10-10 r86 修 P2）从磁盘整体移除 → danger:true
      if (!await qaConfirm({
        danger: true,
        confirmText: `删除${kindLabel}`,
        message: `确定删除${kindLabel}「${name}」吗？\n\n它会从磁盘上被整体移除（删除 ${dirLabel}/ 下的整个文件夹），此操作不可恢复。`
      })) return;
      btn.disabled = true;
      try {
        const r = await api(`/api/skills/${encodeURIComponent(id)}`, { method: 'DELETE' });
        if (r.config) state.config = r.config;
        await loadSkillsStatus();
        rerender();
      } catch (err) {
        qaAlert(`删除失败：${err?.message || err}`);
        btn.disabled = false;
      }
    });
    btn.addEventListener('keydown', (e) => e.stopPropagation());
  });
  // 信任并重试（2026-10-07 新增）：只有「因高危能力被拦」的卡片上才有这个钮。
  // 后端会校验它此刻确实处于该状态（不是万能放行口），登记后立刻 reloadSkills，
  // 用户点完就能看到结果 —— 不用去手改 data/config.json，也不用把闸门整个关掉。
  // r107：抽出 trustPluginInline() 给「卡片点信任」和「一键信任全部」共用。
  // bug fix：原先 `body: { id: dir }` 直接传对象，fetch 行为在不同 Electron 版本里
  //   不一致（有的自动 JSON.stringify 有的把对象 toString 成 "[object Object]"），
  //   后端拿到非 JSON body 就回 "缺少 id"。统一改成 JSON.stringify。
  // 错误文案：把后端"缺少 id / 找不到模块 / 当前不是因高危能力被拦截"等技术错误
  //   翻译成用户能看懂的提示 —— 不暴露 JSON 格式规约。
  async function trustPluginInline(dir) {
    const r = await api('/api/skills/trust', { method: 'POST', body: JSON.stringify({ id: dir }) });
    if (r.config) state.config = r.config;
    return r;
  }
  function translateTrustError(rawMsg) {
    const m = String(rawMsg || '');
    if (m.includes('缺少 id')) return '提交格式异常，请刷新页面后重试。';
    if (m.includes('找不到模块')) return '该插件已被移除，请刷新列表后再试。';
    if (m.includes('当前不是因高危能力')) return '该插件当前不处于"需信任"状态（可能已被自动恢复）。';
    return m || '未知错误';
  }
  // 自动适配（2026-10-19）：把「加载失败 / 熔断中」的模块送去 harness 的
  // 「升级扩展」工作台（self-doctor 前端页，extension-forge 供能力）并自动
  // 起草适配草稿。升级管线 = 复制进暂存区 → 模型按本机环境改 → 五道闸门
  // （带自动修复回路）→ 人工确认 → 备份原版后覆盖安装 → 随时可回滚。
  // 与「信任并重试」的分工：信任管"能力被闸拦下"（人审即可），适配管
  // "代码本身跑不起来"（需要模型动手）。
  async function goAdaptInForge({ kind, dir, name }) {
    const kindLabel = kind === 'plugin' ? '插件' : '技能';
    // 先探 forge 是否可用：没启用就直接告诉用户去哪开，别让用户跳过去看半页空
    try {
      const d = await api('/api/forge/installed', { timeoutMs: 10000 });
      if (d && d.available === false) {
        qaAlert(`自动适配由「扩展锻造台」插件提供 —— 它当前未启用。\n\n去「扩展 → 已安装 → 插件」找到 extension-forge 并启用，然后回来点这个「自动适配」。`);
        return;
      }
    } catch { /* 探测失败继续跳 —— 升级页内部还有一层未启用提示兜底 */ }
    if (typeof switchTab !== 'function' || typeof switchDoctorSub !== 'function' || typeof runUpgradeStart !== 'function') {
      qaAlert('升级扩展工作台不可用（前端脚本可能不是最新），请刷新页面后重试。');
      return;
    }
    switchTab('harness');                    // 切到排障工作台（同步重绘出容器）
    switchDoctorSub('upgrade');              // 切到「升级扩展」子页（同步）
    runUpgradeStart(kind, dir);              // 直接对该模块起草适配草稿（异步，busy 横幅自会显示）
    try { window.scrollTo?.({ top: 0, behavior: 'smooth' }); } catch { /* 忽略 */ }
  }
  scope.querySelectorAll('.mcard-adapt').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();                   // 不触发整卡开关
      goAdaptInForge({
        kind: btn.dataset.skillKind || 'plugin',
        dir: btn.dataset.skillDir || btn.dataset.skillId,
        name: btn.dataset.skillName || btn.dataset.skillId
      }).catch((err) => qaAlert(`跳转失败：${err?.message || err}`));
    });
    btn.addEventListener('keydown', (e) => e.stopPropagation());
  });
  scope.querySelectorAll('.mcard-trust').forEach((btn) => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const id = btn.dataset.skillId;
      const dir = btn.dataset.skillDir || id;
      const name = btn.closest('.mcard')?.querySelector('.mcard-name')?.textContent || id;
      // r107：把"config.trustedPlugins 里的「xxx」"这种技术细节摘掉，
      //   改成"加入信任名单"一句话讲清楚后果 —— 用户不关心配置字段名。
      const ok = await qaConfirm(
        `信任「${name}」并允许它使用本机能力吗？\n\n`
        + `它会读取文件、调用进程、访问网络 —— 与本程序同进程运行，\n`
        + `意味着它能碰到你机器上的一切。请只在确认来源可信时点确定。\n\n`
        + `加入信任名单后，下次启动会自动放行，不用再问。`
      );
      if (!ok) return;
      // 2026-12-12（P2-8）：这颗钮是 .mcard-trust，**不是** .btn —— qaBtnBusy 注入的
      // .btn-spin 在它上面永远是 display:none（01-base.css:780 的显隐只对
      // `.btn.is-loading .btn-spin` 生效），换过去等于只加了个 disabled，反而丢掉
      // 文字反馈。所以这里保留换字，但把宽度锁住：「信任并重试」换成「信任中…」会窄
      // 两个字，卡片右侧那一排会跟着缩。成功路径走 rerender()，节点被整个换掉，
      // minWidth 随之消失；失败路径手动清掉。
      const holdW = btn.offsetWidth;
      if (holdW > 0) btn.style.minWidth = holdW + 'px';
      btn.disabled = true;
      const old = btn.textContent;
      btn.textContent = '信任中…';
      try {
        const r = await trustPluginInline(dir);
        await loadSkillsStatus();
        rerender();
        // 成功时不需要额外提示 —— renderModulePage 之后卡片自己就从
        // "加载失败" 变回可用了，那就是反馈。（本项目只有阻塞式对话框，
        // 没有 toast；为一个成功态弹窗反而是干扰。）
        if (r.stillFailing) qaAlert(`已记入信任名单，但仍然加载失败：\n${r.stillFailing}`);
      } catch (err) {
        btn.disabled = false;
        btn.textContent = old;
        btn.style.minWidth = '';
        qaAlert(`信任失败：${translateTrustError(err?.message || err)}`);
      }
    });
    btn.addEventListener('keydown', (e) => e.stopPropagation());
  });
  // 一键信任全部（r107）：与卡片级「信任并重试」共用 trustPluginInline + translateTrustError。
  // ⚠️ 必须用**全量** items 算 trustable（不能用 DOM 里的 .mcard-trust 钮来代算）：
  //   筛选条停在「生效 / 已关」时，被拦的卡根本没渲染出来 → 钮为 0 颗，
  //   却仍按 banner 文案提示"已信任 N 个"，造成"点了没反应"的错觉。
  //   所以这里原样重算一遍（判据与 banner、与卡片按钮同一条正则），保证对得上。
  const allTrustBtn = q('#mod-trust-all-btn');
  if (allTrustBtn) {
    allTrustBtn.addEventListener('click', async () => {
      const allItems = (state.skills || []).filter((s) => s.kind === meta.kind || (s.kind == null && meta.kind === 'skill'));
      const trustable = allItems.filter((s) => !s.loaded && /触碰了高危能力/.test(String(s.loadError || '')));
      if (!trustable.length) return;
      const kindLabel = meta.kind === 'skill' ? '技能' : '插件';
      const ok = await qaConfirm(
        `确认信任这 ${trustable.length} 个${kindLabel}并允许它们使用本机能力吗？\n\n`
        + `它们会读取文件、调用进程、访问网络 —— 与本程序同进程运行，\n`
        + `意味着它们能碰到你机器上的一切。请只在确认来源可信时继续。\n\n`
        + `加入信任名单后，下次启动会自动放行，不用再问。`
      );
      if (!ok) return;
      // 2026-12-12（P2-8）：原来换成「信任中…」→ 按钮从「一键信任全部」6 字缩成 4 字，
      // banner 那一行整体横跳。改走 01-base.css:759 的加载态契约：原文案 + spinner。
      // 成功路径走 rerender()，节点被整个换掉；失败路径手动复位。
      qaBtnBusy(allTrustBtn, true);
      let failed = 0;
      try {
        // 单条失败不中断其余：用户可能手滑装了同名残留，逐条信任更稳妥。
        for (const s of trustable) {
          const dir = s.dir || s.id;
          try { await trustPluginInline(dir); }
          catch (e) { failed++; }
        }
        await loadSkillsStatus();
        rerender();
        if (failed) qaAlert(`有 ${failed} 个信任失败（可能已被移除或已自动恢复），其余已加入信任名单。`);
      } catch (err) {
        qaBtnBusy(allTrustBtn, false);
        qaAlert(`信任失败：${translateTrustError(err?.message || err)}`);
      }
    });
  }
  // 上传到市场：入口已收进「设置」弹窗（卡片上不再放 ⬆ 钮）。
  // ── 切换启停：只认滑块开关本身（2026-10-27，群友反馈改）──────────────
  // 旧行为是"点卡片其余区域也能切换"（保留旧习惯），实测在手机操控云电脑的
  // 场景里点名字/看简介就误触了开关 —— 启停插件是重操作（跑生命周期回调），
  // 误触代价高。现在卡片点击不再切换；滑块是原生 checkbox，键盘照常可达。
  const toggleModule = async (id, next, busyEl) => {
    const cur = (state.skills || []).find((s) => s.id === id);
    if (!cur || !cur.loaded) return;   // 加载失败的条目切不动
    // P2：在途保护 —— 400ms 模块级守卫只拦 button，checkbox 键盘 Space 连点拦不住。
    // 必须用 disabled（dataset.pending 之前写了却没人读，形同虚设）。
    if (busyEl.dataset.pending === '1') return;
    const hadFocus = document.activeElement === busyEl;
    const toggleStartedAt = (typeof performance !== 'undefined' ? performance.now() : Date.now());
    busyEl.dataset.pending = '1';
    busyEl.disabled = true;
    busyEl.style.pointerEvents = 'none';
    try {
      const r = await api(`/api/skills/${encodeURIComponent(id)}`, {
        method: 'POST',
        body: JSON.stringify({ enabled: next })
      });
      const idx = (state.skills || []).findIndex((s) => s.id === id);
      if (idx >= 0 && r.skill) state.skills[idx] = r.skill;
      if (r.config) state.config = r.config;
      await loadSkillsStatus();
      // 先让开关自己的 180ms 滑动跑完，再重建卡片。
      // 旧实现请求一回来就 rerender()，switch 节点被立刻替换成终态，
      // 用户看到的是"啪"地跳过去（与能力与工具分类总开关同一类问题）。
      const elapsed = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - toggleStartedAt;
      const remain = 200 - elapsed;
      if (remain > 0) await new Promise((resolve) => setTimeout(resolve, remain));
      rerender();
      // 开关在请求期间被 disabled，焦点会掉回 body；重建后还给同一张卡的新开关。
      // 如果用户在等待期间已经把焦点放到别处，就不要抢回来。
      if (hadFocus && (document.activeElement === document.body || !document.activeElement?.isConnected)) {
        const nextEl = [...scope.querySelectorAll('input[data-skill-toggle]')]
          .find((el) => el.dataset.skillToggle === id);
        const fallback = scope.querySelector('[data-mod-filter].on');
        (nextEl || fallback)?.focus({ preventScroll: true });
      }
    } catch (err) {
      // 2026-11-25 修（P2）：失败要把勾选态拨回去，否则界面显示"已启用"、
      //   实际后端没改，直到下次整页重渲染才自己弹回。
      try { busyEl.checked = !next; } catch { /* ignore */ }
      qaAlert(`切换失败：${err.message}`);
    } finally {
      // 成功路径 rerender 会换掉 DOM，这里复位的是旧节点（无害）；
      // 失败路径必须复位，否则这个开关永久 disabled。
      delete busyEl.dataset.pending;
      busyEl.disabled = false;
      busyEl.style.pointerEvents = '';
      // 失败时旧节点还在：把焦点还回去，别让键盘用户掉到 body。
      if (hadFocus && busyEl.isConnected
        && (document.activeElement === document.body || document.activeElement === busyEl)) {
        try { busyEl.focus({ preventScroll: true }); } catch { /* ignore */ }
      }
    }
  };
  scope.querySelectorAll('input[data-skill-toggle]').forEach((sw) => {
    // label 一并拦下：点 label 的 click 目标是 label 本身，冒泡出去没有兜底
    // 行为了，但拦住仍是零成本的防误触加固
    sw.closest('.mcard-sw')?.addEventListener('click', (e) => e.stopPropagation());
    sw.addEventListener('change', () => toggleModule(sw.dataset.skillToggle, sw.checked, sw));
  });
  // 键盘可达性：卡片不再是按钮（点卡片不切换了），滑块本身是原生 checkbox，
  // Tab 聚焦 + Space 切换的原生链路仍然完整，无需额外的 keydown 转发。
  // 拖拽排序：放在最后 —— 它要读 grid 里最终的卡片顺序
  setupCardDrag(scope, kind);

  // 2026-12-08：筛选指示条落位。同步一次，下一帧再同步一次（页面从隐藏切到
  // 可见时布局才量得到非 0 宽度）。
  syncModFilterIndicators(scope);
  ensureModFilterIndicatorObserver();
  if (typeof requestAnimationFrame === 'function') {
    requestAnimationFrame(() => { try { syncModFilterIndicators(scope); } catch { /* ignore */ } });
  }
}

// 工具分类的顺序与名字提到模块级：buildToolCategoryHTML（局部刷新共用）
// 和 renderToolsSection（整页渲染）必须读到同一份定义。
// 工具分类：KNOWN_TOOL_CATEGORIES 只决定「已知分类的先后排序」。
// 实际渲染哪些块由「已注册工具里真实出现的分类」决定 —— 新增插件只要
// registerTool 用了合法 category，设置页就自动出现对应分类块，无需回来改这里（保证插件通用性）。
// 旧版这里写死 6 类，漏了 media/knowledge/utility，导致这些分类下的工具在设置页完全不可见、也无法开关。
const KNOWN_TOOL_CATEGORIES = ['messaging', 'sticker', 'query', 'memory', 'web', 'system', 'media', 'knowledge', 'utility', 'model', 'message', 'fun'];
const TOOL_CATEGORY_NAMES = {
  messaging: '💬 消息发送',
  sticker: '😀 表情管理',
  query: '🔍 消息查询',
  memory: '🧠 记忆系统',
  web: '🌐 联网搜索',
  system: '⚙️ 系统反馈',
  media: '🖼️ 媒体理解',
  knowledge: '📚 知识库',
  utility: '🧰 实用工具',
  model: '🤖 模型相关',
  message: '💭 消息增强',
  fun: '🎉 趣味'
};
// 由实际已注册工具派生分类顺序：已知分类在前（按 KNOWN 顺序），未来插件用到的未知分类追加在末尾，保证不丢。
function resolveToolCategoryOrder(tools) {
  const actual = new Set((tools || []).map((t) => t.category).filter(Boolean));
  const ordered = KNOWN_TOOL_CATEGORIES.filter((c) => actual.has(c));
  for (const c of actual) if (!KNOWN_TOOL_CATEGORIES.includes(c)) ordered.push(c);
  return ordered;
}

/**
 * 生成单个分类块（.tool-category）的 HTML。整页渲染与局部刷新共用这一份：
 * 07-settings-events.js 的 refreshToolCategory 在分类总开关/折叠展开时只替换
 * 这一个块（整页 innerHTML 重建在软件渲染下是肉眼可见的闪烁），
 * 两处渲染不同源就会出现"点一下开关 DOM 结构变样"的怪象。
 */
function buildToolCategoryHTML(cat) {
  const c = state.config;
  const toolsCfg = c.tools || {};
  const tools = state.toolRegistry || [];
  const catTools = tools.filter((t) => t.category === cat);
  if (!catTools.length) return '';
  // 分类总开关：关 = 整类工具全部停用（后端本来就按 categories[cat] 拦，
  // 这里补的是**视觉**：子开关要跟着显示成关、且不可拨，而不是"开着却没生效"）。
  const catEnabled = toolsCfg.categories?.[cat] !== false;
  const expandedCategories = state.expandedToolCategories || new Set(['messaging']);
  const isExpanded = expandedCategories.has(cat);

  const toolCards = catTools.map((t) => {
    const enabled = toolsCfg.overrides?.[t.id] ?? t.defaultEnabled ?? true;
    const disabledByDep = (t.requiresVision && c.api?.vision === false) || (t.requiresSearch && c.webSearch?.enabled === false);
    // 功能名字 + 一句话概括
    const funcName = t.id.split(':').pop(); // 去掉插件前缀
    const desc = String(t.description || '').trim();
    const summary = desc ? desc.split('。')[0] + '。' : '（无描述）'; // 第一句话
    // send_to 的开关就是「跨会话发送」本身（tools.crossChatSend）：
    // 开关收编进消息发送分类，用户在工具卡上直接控制，不再单独设全局勾选框。
    const isSendTo = t.id === 'send_to';
    const ownChecked = isSendTo ? (toolsCfg.crossChatSend === true) : enabled;
    // 2026-10-20 补「两层开关互指」：send_image / search_images 除了这里的工具开关，
    //   还受 security.imageSend.enabled 这个安全总开关管。总开关被显式关掉（false）时，
    //   卡片开着也白开 —— 与其等模型调用失败再报错，不如在用户第一次看到这张卡时就说明。
    //   注意 2026-10-23 起该总开关默认开启，只有显式 false 才需要提示。
    const needsImageSend = (t.id === 'send_image' || t.id === 'search_images')
      && ((c.security || {}).imageSend || {}).enabled === false;
    // 实际生效 = 自己开着 **且** 分类总开关开着；总开关关时子开关显示关 + disabled
    const checked = catEnabled && ownChecked;
    return `
        <div class="tool-card ${checked ? 'enabled' : 'disabled'} ${disabledByDep ? 'dep-disabled' : ''}" data-tool-id="${t.id}">
          <div class="tool-header">
            <span class="tool-switch-wrap">
              <label class="tool-switch">
                <input type="checkbox" class="tool-checkbox sw" data-tool-id="${t.id}" aria-label="启用或停用 ${esc(funcName)}" ${isSendTo ? 'data-cross-chat="1"' : ''} ${checked ? 'checked' : ''} ${(!catEnabled || (disabledByDep && !isSendTo)) ? 'disabled' : ''} />
              </label>
            </span>
            <span class="tool-icon">${esc(t.icon)}</span>
            <div class="tool-title">
              <div class="tool-name">${esc(funcName)}</div>
              <div class="tool-summary">${esc(summary)}</div>
            </div>
          </div>
          <div class="tool-meta">
            ${t.requiresVision ? '<span class="tool-dep">需要视觉模型</span>' : ''}
            ${t.requiresSearch ? '<span class="tool-dep">需要搜索服务</span>' : ''}
            ${disabledByDep ? '<span class="tool-dep-warn">依赖未满足</span>' : ''}
            ${isSendTo ? '<span class="tool-dep">目标须在白名单内</span>' : ''}
            ${needsImageSend ? '<span class="tool-dep-warn">还需在 聊天 →「📨 信息发送配置」勾选「允许机器人发送网图」，否则调用会被拒绝</span>' : ''}
          </div>
        </div>`;
  }).join('');

  return `
      <div class="tool-category ${isExpanded ? 'expanded' : 'collapsed'}" data-category="${esc(cat)}">
        <div class="tool-category-header" data-category="${esc(cat)}">
          <button class="tool-category-expand" type="button"
                  aria-expanded="${isExpanded ? 'true' : 'false'}"
                  aria-controls="tool-cat-body-${encodeURIComponent(cat)}">
            <span class="tool-category-arrow" aria-hidden="true">▶</span>
            <span class="tool-category-name">${esc(TOOL_CATEGORY_NAMES[cat] || cat)}</span>
            <span class="tool-category-count">${catTools.length} 个工具</span>
          </button>
          <!-- R76：不要在这里写 inline onclick —— CSP script-src 'self' 会把它拦下
               （日志里 4 条 Refused to execute inline event handler 就是它）。 -->
          <label class="tool-category-toggle"
                 title="启用 / 停用整个分类（开启时会把该分类下的工具全部打开）">
            <input type="checkbox" class="category-checkbox sw" data-category="${esc(cat)}"
                   aria-label="${esc(TOOL_CATEGORY_NAMES[cat] || cat)}：启用或停用整个分类"
                   ${catEnabled ? 'checked' : ''} />
          </label>
        </div>
        <div class="tool-category-body" id="tool-cat-body-${encodeURIComponent(cat)}"${isExpanded ? '' : ' inert'}>
          <div class="tool-list">${toolCards}</div>
        </div>
      </div>`;
}

function renderToolsSection(c) {
  // 按分类分组（只用来决定哪些分类要渲染；块内逻辑在 buildToolCategoryHTML）
  const tools = state.toolRegistry || [];
  const toolsCfg = c.tools || {};
  // 动态派生：已注册工具实际用了哪些分类，就渲染哪些分类块（插件通用性）
  const categories = resolveToolCategoryOrder(tools);

  const categoryCards = categories.map((cat) => buildToolCategoryHTML(cat)).join('');

  // 安全开关的当前状态摘要（2026-11-04，R177）。以前这个按钮挤在批量按钮排里，
  // 既找不到、也看不出现在是开还是关 —— 而它管的是"真执行时放不放行"。
  const sec = c.security || {};
  const lock = sec.browseLock || {};
  const lockHosts = Array.isArray(lock.hosts) ? lock.hosts.length : 0;
  const secBits = [
    lock.enabled === true
      ? `<b style="color:var(--green)">浏览锁定：开</b>（只放行 ${lockHosts} 个域名）`
      : '浏览锁定：<b>关</b>（可访问任意公网地址）',
    sec.allowPrivateImageHosts === true ? '允许读内网图片' : '内网图片：禁止',
    (Array.isArray(sec.externalHosts) && sec.externalHosts.length) ? `外链额外放行 ${sec.externalHosts.length} 个` : ''
  ].filter(Boolean).join(' · ');

  // 完整提示词预览（文本统一走 renderPromptPreviewText，见其注释）

  // 页面级左右分栏：左=标题/开关/工具卡（随滚动），右=整块预览（钉住）。
  // 标题与说明全部在左半边，不进右栏。
  return `
    <div class="module-split">
      <div class="module-split-left">
        <h3 id="settings-tools">能力与工具</h3>
        <div class="hint" style="margin-bottom:16px">
          勾选启用机器人可调用的工具。禁用后模型将无法使用该功能。
          当前已注册 ${tools.length} 个工具（含技能/插件注册的工具），
          技能与插件的启用 / 禁用统一在「会话设置 → 扩展」页管理（全局生效）。
          ${toolsCfg.enabled === false ? '<span style="color:var(--red)">⚠️ 全局开关已关闭，所有工具均不可用</span>' : ''}
        </div>
        <div class="field">
          <label class="tool-global-toggle">
            <input type="checkbox" class="sw" id="cfg-tools-enabled" ${toolsCfg.enabled !== false ? 'checked' : ''} />
            <span>启用工具系统（关闭后机器人只能看不能做任何操作）</span>
          </label>
        </div>
        <div class="tool-actions" style="margin-bottom:6px;display:flex;gap:8px">
          <button class="btn btn-small" id="tools-enable-all">全部启用</button>
          <button class="btn btn-small" id="tools-disable-all">全部禁用</button>
          <button class="btn btn-small" id="tools-reset">恢复默认</button>
        </div>
        <div class="hint" id="tools-action-hint" style="margin:0 0 12px"></div>
        <!-- 2026-11-04（R177）：安全开关从上面那排批量按钮里挪出来单独成块。
             它和「全部启用 / 全部禁用 / 恢复默认」不是一类东西 —— 那三个改的是
             "模型看得见哪些工具"，这里改的是"真正执行时放不放行"。挤在一起时
             萌新既找不到，也容易把它当成又一个批量操作。 -->
        <div style="border:1px solid var(--border);border-radius:12px;padding:12px 14px;margin-bottom:16px;background:color-mix(in srgb, var(--card) 55%, transparent)">
          <div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap">
            <button class="btn btn-small" id="tools-security">🛡 安全开关</button>
            <span class="hint" style="margin:0">${secBits}</span>
          </div>
          <div class="hint" style="margin-top:6px">
            限制机器人能访问哪些网站、能不能读内网图片、外部链接额外放行。
            与上面的「工具开关」不是一回事 —— 那些只决定模型看不看得见，这里决定真正执行时放不放行。
          </div>
        </div>
        ${categoryCards}
      </div>
      <div class="module-split-right">
        <div class="prompt-preview-card tools-preview-card">
          <div class="prompt-preview-title">📝 完整提示词预览</div>
          <div class="prompt-preview-hint">按当前的插件/技能/工具开关实时组装（没开的不会出现）：</div>
          <pre class="prompt-preview-content">${esc(renderPromptPreviewText())}</pre>
        </div>
      </div>
    </div>`;
}

/**
 * 完整提示词预览文本（设置-工具与技能 & 技能页右侧共用同一份）。
 * 数据来自 GET /api/prompt-preview —— 后端用运行时同一套
 * buildSystemPrompt + getToolAvailability 组装，按当前启停状态实时反映；
 * 前端不再自己拼（曾经前端复制了一份静态模板，永远是"全启用"的样子，
 * 与实际发送的提示词越漂越远）。
 * 后端返回结果缓存在 state.promptPreview；render* 渲染时同步取，
 * 开关变动后由 refreshPromptPreview() 异步拉新并原地更新 DOM。
 */
function renderPromptPreviewText() {
  const d = state.promptPreview;
  if (!d || typeof d.systemPrompt !== 'string') return '（正在加载提示词预览…）';
  const tools = d.tools || [];
  const toolLines = tools.length
    ? tools.map((t) => `- ${t.id}：${t.description}`).join('\n')
    : '（当前没有可用工具）';
  // ⚠️ 方案 A（2026-10-11）：易变片段（思考模式/系统自检/开发模式）已从系统提示
  //    拆出、实际拼在**用户提示词末尾**。预览里把它们单独列一段并注明去向，
  //    否则用户会以为"这些说明怎么没有了"。
  const volatile = typeof d.volatileNote === 'string' && d.volatileNote.trim()
    ? `\n\n【以下内容实际拼在用户提示词末尾（不进系统提示，保前缀缓存命中）】\n${d.volatileNote}`
    : '';
  return `${d.systemPrompt}${volatile}\n\n【本次可用工具清单（function calling）】\n${toolLines}`;
}

/**
 * 拉取/刷新提示词预览。
 * 实时性设计（2026-09-17）：预览读的是**后端活配置**（getConfig），而设置的
 * 自动保存有 600ms 防抖 —— 直接刷看到的是旧状态。所以本函数可带 overrides
 * （与配置同结构的临时补丁）：请求发给 /api/prompt-preview，后端先深合并补丁
 * 再组装（不落盘），预览即刻反映刚点的开关，不用等自动保存落地。
 *
 * 2026-11-23 修（P2）：快速连点工具开关会并发多个预览请求，慢的旧响应回来后
 * 会覆盖新状态（页面显示的还是上一次开关组合）。给每次请求编号，只认最新一代。
 */
let promptPreviewSeq = 0;
async function refreshPromptPreview(overrides = null) {
  const seq = ++promptPreviewSeq;
  try {
    // 空对象不附 body（GET 语义）——没有补丁就按后端活配置组装
    const hasOverrides = overrides && Object.keys(overrides).length > 0;
    const d = await api('/api/prompt-preview', hasOverrides ? {
      method: 'POST',
      body: JSON.stringify(overrides)
    } : {});
    if (seq !== promptPreviewSeq) return;   // 已有更新的请求，丢弃旧结果
    state.promptPreview = d;
  } catch {
    if (seq !== promptPreviewSeq) return;
    state.promptPreview = null;
  }
  if (seq !== promptPreviewSeq) return;
  // 两处预览 DOM（设置-工具页 / 技能页右侧）都原地换文本，不整页重渲染
  $$('.prompt-preview-content').forEach((pre) => {
    pre.textContent = renderPromptPreviewText();
  });
}
