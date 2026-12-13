// 桌宠管理页（经典脚本）。只消费脱敏状态；截图、API 凭据与模型请求留在后端。
'use strict';

let dpData = null;
let dpTimer = null;
let dpLoadSeq = 0;
let dpLoading = false;
let dpBusy = false;
// 2026-11-24 修（工作流第 2 轮 P3）：记录轮询上次失败写入的错误文案，
//   用于下一次轮询恢复成功后精准清除，见 startDpPolling。
let dpPollErrorHint = '';
/**
 * 正在切换兼容模式、等主进程重启（2026-10-28）。
 *
 * 切换成功后主进程会 relaunch —— 这中间有 10~30 秒整个控制台服务是断的。
 * 没有这个标记时：4 秒一次的轮询会连续失败，把"正在重启，请稍候…"覆盖成
 * 一条红色"读取桌宠状态失败：连不上控制台服务"；而 finally 又把按钮恢复成可点，
 * 用户能再点一次「开启并重启」，叠出第二个重启请求。页面重载后这个标记自然清零。
 */
let dpRestarting = false;
let dpObservePending = false;
/* 2026-12-08：状态条每轮轮询都会重建 innerHTML；记住上一次的值，只给真正变化的
   那一段加一次淡入，避免整条每几秒闪一下。 */
let dpStatusPrev = null;
let dpStatusPrevProblems = null;
let dpLibraryKey = '';
let dpPreviewController = null;
const dpPreviewCache = new Map();
const dpDirtySections = new Set();
// 每个分区的编辑版本：保存/切换角色时快照一份，回填时只碰版本没变的分区，
// 避免在 await 期间用户继续输入的内容被服务端旧快照覆盖。
const dpSectionVersions = { display: 0, motion: 0, companion: 0 };
const dpQ = (s) => document.querySelector(s);
const dpQa = (s, root = document) => [...root.querySelectorAll(s)];
const dpEsc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const dpNum = (n) => Number.isFinite(Number(n)) ? Number(n) : 0;
const dpCount = (n) => dpNum(n).toLocaleString('zh-CN');
const dpPct = (a, b) => b > 0 ? Math.min(100, Math.max(0, 100 * dpNum(a) / b)) : 0;
const dpSceneName = (s) => ({ work: '工作', entertainment: '娱乐', other: '日常', rest: '休息' }[s] || '日常');
const dpMotionName = (motion) => String(motion?.name || motion?.id || '').replace(/（基础曲线）/g, '');

function dpDuration(seconds) {
  const n = Math.max(0, Math.floor(dpNum(seconds)));
  if (n >= 3600) return `${Math.floor(n / 3600)} 小时 ${Math.floor(n % 3600 / 60)} 分`;
  return n >= 60 ? `${Math.floor(n / 60)} 分` : `${n} 秒`;
}

function dpTime(value) {
  if (!value) return '刚刚';
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
}

/**
 * 桌宠接口的统一入口。
 *
 * ⚠️ 2026-10-28：原来不传 timeoutMs。api() 只有拿到 timeoutMs 才会装
 * AbortSignal.timeout —— 于是桥接/后端一旦不回包（例如主进程正在重启、
 * 或 osascript/文件复制卡住），这个 await 就永远悬着：
 *   · 首次进页面 → 状态条永远停在「读取中」，没有任何错误；
 *   · 轮询里 → `dpLoading` 因为 finally 还没跑到而一直为 true，
 *     之后每次 tick 都在 `if (dpLoading) return` 上被静默跳过 —— 页面看起来
 *     "活着"，其实再也不会自己刷新了，用户只能靠手动点「刷新状态」。
 * 现在统一给超时，慢接口（导入模型、观察屏幕、切兼容模式）单独放宽。
 */
async function dpRequest(path, body, { timeoutMs = 20000 } = {}) {
  const result = await api(`/api/desktop-pet/${path}`, {
    ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }),
    timeoutMs
  });
  if (result?.ok === false && !result.skipped && !result.cancelled && !result.canceled) throw new Error(result.error || result.reason || '操作未完成');
  return result;
}

function dpHint(text, error = false) {
  const target = dpQ('#dp-hint');
  if (!target) return;
  target.textContent = text || '';
  target.classList.toggle('err', error);
}

function initDesktopPetPage() {
  const root = dpQ('#desktop-pet-page');
  if (!root || root.dataset.initialized) return;
  root.dataset.initialized = 'true';
  /* 2026-10-24 整页重设计：外壳走全站设计语言（.snowluma-page-card / .sl-* / .btn / .field），
     与「连接」「自检」页同宽同款。所有 ID 与 data-dp-* 钩子原样保留，JS 逻辑不动。
     旧版这里是一套 dp-card/dp-btn 私有组件，引用的令牌已在扁平化时改名，
     var() 取不到值 → 边框/圆角/配色整页失效（IACVT），详见 desktop-pet-panel.css 顶部注释。 */
  root.innerHTML = `<div class="dp-wrap snowluma-page-card">
    <div class="sl-head">
      <div class="sl-head-main">
        <h2>桌面伙伴</h2>
        <div class="sl-head-sub">你的角色住进桌面，和你一起看见日常。</div>
      </div>
      <div class="dp-head-tools">
        <button class="btn btn-small" id="dp-toggle-visible" data-dp-action="toggle-visible" disabled>显示桌宠</button>
        <button class="btn btn-small" data-dp-action="refresh" title="重新读取一次桌面伙伴状态">刷新状态</button>
        <button class="btn btn-small btn-ghost" data-dp-action="plugins">插件管理</button>
      </div>
    </div>

    <div class="dp-status" id="dp-status" aria-live="polite">
      <span class="dp-seg"><span class="dot dot-wait"></span><span class="dp-seg-k">插件</span><span class="dp-seg-v">读取中</span></span><span class="dp-seg"><span class="dot dot-wait"></span><span class="dp-seg-k">桌面窗口</span><span class="dp-seg-v">读取中</span></span><span class="dp-seg dp-seg-grow"><span class="dot dot-wait"></span><span class="dp-seg-k">当前角色</span><span class="dp-seg-v">读取中</span></span><span class="dp-seg"><span class="dot dot-wait"></span><span class="dp-seg-k">桌宠</span><span class="dp-seg-v">读取中</span></span>
    </div>

    <div id="dp-hint" class="dp-alert" role="status" aria-live="polite"></div>

    <nav class="dp-nav" aria-label="桌宠设置区域">
      <button type="button" data-dp-scroll="dp-character">角色与显示</button><button type="button" data-dp-scroll="dp-motion">动作控制台</button><button type="button" data-dp-scroll="dp-companion">屏幕陪伴</button><button type="button" data-dp-scroll="dp-life">生活与成就</button>
    </nav>

    <section class="dp-card sl-section" id="dp-character" data-dp-section="display">
      <div class="sl-section-title">角色与显示<span class="sl-section-sub">外观来自 Live2D 文件，AI 能力沿用 QQ Agent 的模型配置</span></div>
      <div class="sl-panel">
        <div class="sl-panel-head">
          <span class="sl-panel-title">角色库</span>
          <span class="dp-count-badge" id="dp-model-count">0 个</span>
          <span class="sl-panel-tools">
            <button class="btn btn-small" data-dp-action="reset-position">找回桌宠位置</button>
            <button class="btn btn-small btn-primary" data-dp-action="import">导入角色模型</button>
          </span>
        </div>
        <div class="dp-panel-body">
          <div id="dp-model-library" class="dp-model-library" aria-label="已有 Live2D 角色"></div>
          <div id="dp-model-note" class="dp-inline-note"></div>
        </div>
      </div>
      <div class="sl-panel">
        <div class="sl-panel-head">
          <span class="sl-panel-title">桌面显示</span>
          <span class="sl-panel-tools">
            <button class="btn btn-small" data-dp-action="preview-speech" id="dp-preview-speech">预览文字气泡</button>
            <button class="btn btn-small btn-primary" data-dp-action="save" data-dp-save="display">保存显示设置</button>
          </span>
        </div>
        <div class="dp-panel-body">
          <div class="dp-field-grid">
            <label class="dp-field dp-range-field"><span>角色大小 <output id="dp-scale-output"></output></span><input id="dp-scale" type="range" min="0.5" max="3" step="0.05" data-dp-field="scale" aria-label="角色大小"></label>
            <label class="dp-field dp-range-field"><span>窗口不透明度 <output id="dp-opacity-output"></output></span><input id="dp-opacity" type="range" min="0.2" max="1" step="0.05" data-dp-field="opacity" aria-label="窗口不透明度"></label>
            <div class="field"><label for="dp-dclick">双击桌宠打开</label><select id="dp-dclick" data-dp-field="doubleClick"><option value="chat">直接对话</option><option value="dev">开发工单</option></select></div>
          </div>
          <div class="dp-checks">
            <label class="dp-check"><input id="dp-visible" type="checkbox" class="sw" data-dp-field="visible">显示桌宠</label>
            <label class="dp-check"><input id="dp-top" type="checkbox" class="sw" data-dp-field="alwaysOnTop">保持置顶</label>
            <label class="dp-check"><input id="dp-through" type="checkbox" class="sw" data-dp-field="mouseThrough">鼠标穿透</label>
            <label class="dp-check"><input id="dp-gaze" type="checkbox" class="sw" data-dp-field="gazeTracking">视线跟随鼠标</label>
            <label class="dp-check"><input id="dp-lock" type="checkbox" class="sw" data-dp-field="positionLocked">锁定位置</label>
          </div>
          <p class="hint">按住角色即可拖动，位置自动保存。鼠标穿透后仍可在本页关闭穿透、隐藏桌宠。高 DPI 和多屏位置由桌面窗口处理。</p>
        </div>
      </div>
    </section>

    <section class="dp-card sl-section" id="dp-motion" data-dp-section="motion">
      <div class="sl-section-title">动作控制台<span class="sl-section-sub">预览当前角色真实支持的动作，并安排触发时机</span></div>
      <div class="sl-panel">
        <div class="sl-panel-head">
          <span class="sl-panel-title">自主行为</span>
          <span class="sl-panel-meta" id="dp-motion-count">等待角色</span>
        </div>
        <div class="dp-panel-body">
          <div class="dp-checks">
            <label class="dp-check"><input id="dp-random-motion" type="checkbox" class="sw" data-dp-field="randomEnabled">自主随机动作</label>
            <label class="dp-check"><input id="dp-random-expression" type="checkbox" class="sw" data-dp-field="expressionEnabled">自主切换表情</label>
            <label class="dp-check"><input id="dp-auto-posture" type="checkbox" class="sw" data-dp-field="postureEnabled">自然坐下 / 站起</label>
          </div>
          <p class="hint">坐姿会避开不适合坐着播放的动作；每 60–120 秒决定坐站，约 70% 站立、30% 坐下。没有坐姿资源的角色会保持站姿。</p>
          <div id="dp-animation-status" class="dp-inline-note" aria-live="polite"></div>
          <div class="dp-field-grid">
            <div class="field"><label for="dp-idle-interval">随机动作间隔上限（秒）</label><input id="dp-idle-interval" type="number" min="5" max="600" step="1" data-dp-field="idleIntervalSeconds"></div>
            <div class="field"><label for="dp-click-cooldown">点击动作冷却（秒）</label><input id="dp-click-cooldown" type="number" min="0.2" max="60" step="0.1" data-dp-field="clickCooldownSeconds"></div>
          </div>
        </div>
      </div>
      <div class="sl-panel">
        <div class="sl-panel-head">
          <span class="sl-panel-title">状态与动作的对应关系</span>
          <span class="sl-panel-meta">权重越大越容易被选中</span>
        </div>
        <div class="dp-panel-body">
          <div class="dp-field-grid three" id="dp-bindings"></div>
          <p class="hint">随机间隔在 5 秒到上限之间变化，默认 5–20 秒。待机绑定只影响进入待机时的动作，后续仍从随机池选择；连续随机会避免重复。</p>
        </div>
      </div>
      <div class="sl-panel">
        <div class="sl-panel-head">
          <span class="sl-panel-title">动作与表情</span>
          <span class="sl-panel-tools">
            <button class="btn btn-small btn-primary" data-dp-action="save" data-dp-save="motion">保存动作设置</button>
          </span>
        </div>
        <div class="dp-panel-body">
          <div id="dp-motions"></div>
          <h4 class="dp-sub-title">表情列表</h4>
          <div id="dp-expressions"></div>
        </div>
      </div>
    </section>

    <section class="dp-card sl-section" id="dp-companion" data-dp-section="companion">
      <div class="sl-section-title">屏幕陪伴<span class="sl-section-sub">看懂当前画面，再按照角色人设简短接话</span></div>
      <div class="sl-panel">
        <div class="sl-panel-head">
          <span class="sl-panel-title">观察设置</span>
          <span class="dp-count-badge" id="dp-observe-status">未开启自动观察</span>
          <span class="sl-panel-tools">
            <button class="btn btn-small" data-dp-action="save" data-dp-save="companion">保存陪伴设置</button>
            <button class="btn btn-small" data-dp-action="cancel-observe" id="dp-cancel-observe" hidden>取消本次观察</button>
            <button class="btn btn-small btn-primary" data-dp-action="observe" id="dp-observe">看看屏幕</button>
          </span>
        </div>
        <div class="dp-panel-body">
          <div class="dp-field-grid">
            <div class="field"><label for="dp-provider">已有 API 配置</label><select id="dp-provider" data-dp-field="providerId"></select></div>
            <div class="field"><label for="dp-ai-model">AI 模型</label><select id="dp-ai-model" data-dp-field="model"></select></div>
          </div>
          <div id="dp-vision-note" class="dp-inline-note"></div>
          <div class="dp-field-grid three">
            <div class="field"><label for="dp-observe-interval">自动观察间隔（秒）</label><input id="dp-observe-interval" type="number" min="10" max="3600" step="1" data-dp-field="intervalSeconds"></div>
            <div class="field"><label for="dp-hour-limit">自动每小时请求上限</label><input id="dp-hour-limit" type="number" min="1" max="500" step="1" data-dp-field="maxPerHour"></div>
            <div class="field"><label for="dp-day-limit">自动每日请求上限</label><input id="dp-day-limit" type="number" min="1" max="5000" step="1" data-dp-field="maxPerDay"></div>
          </div>
          <div class="dp-field-grid">
            <div class="field"><label for="dp-display">观察显示器</label><select id="dp-display" data-dp-field="displayId"><option value="">桌宠所在屏幕</option></select></div>
            <div class="field"><label for="dp-idle-pause">无操作后暂停（秒）</label><input id="dp-idle-pause" type="number" min="60" max="3600" step="1" data-dp-field="idlePauseSeconds"></div>
          </div>
          <label class="dp-field"><span>桌宠补充人设（可选）</span><textarea id="dp-persona" maxlength="4000" data-dp-field="persona" placeholder="例如：像朋友一样简短陪伴，偶尔俏皮吐槽。留空沿用当前角色人设。"></textarea></label>
          <div class="dp-checks"><label class="dp-check"><input id="dp-auto" type="checkbox" class="sw" data-dp-field="enabled">开启自动屏幕陪伴</label></div>
          <p class="hint">开启后按间隔检查画面，有明显变化才请求模型。截图会发送至你选择的 API 服务，仅用于本次理解；桌面观察不会发送到 QQ 群。切换设置后请先保存，再开始观察。</p>
          <p class="hint">上述次数上限仅适用于自动观察。手动“看看屏幕”不受这些次数上限限制，也不占用自动观察额度；同一时间只运行一次观察，避免重复请求。手动和自动观察都仍按所选 API 服务的规则计费。</p>
          <div id="dp-runtime-note" class="dp-alert" aria-live="polite"></div>
        </div>
      </div>
      <div class="sl-panel">
        <div class="sl-panel-head"><span class="sl-panel-title">最近动态</span></div>
        <div class="dp-panel-body">
          <h4 class="dp-sub-title">最近一句</h4>
          <div class="dp-reply" id="dp-last-reply">还没有屏幕回复，点击“看看屏幕”开始一次观察。</div>
          <div class="dp-stats" id="dp-usage" style="grid-template-columns:repeat(auto-fit,minmax(145px,1fr))"></div>
          <details class="dp-details"><summary>最近观察记录</summary><div class="dp-history" id="dp-history"></div></details>
        </div>
      </div>
    </section>

    <section class="dp-card sl-section" id="dp-life">
      <div class="sl-section-title">生活与成就<span class="sl-section-sub">陪伴慢慢积累，日常也有值得记住的小事</span></div>
      <div class="sl-panel">
        <div class="sl-panel-head"><span class="sl-panel-title">陪伴统计</span></div>
        <div class="dp-panel-body">
          <div class="dp-stats" id="dp-life-stats"></div>
          <div class="dp-inline-note" id="dp-time-slots"></div>
          <h4 class="dp-sub-title">一起经历的场景</h4>
          <div class="dp-scene" id="dp-scenes"></div>
          <p class="hint">场景比例来自观察画面的分类次数，用于陪伴词条，不代表精确的工作或娱乐时长。</p>
        </div>
      </div>
      <div class="sl-panel">
        <div class="sl-panel-head"><span class="sl-panel-title">成就进度</span></div>
        <div class="dp-panel-body"><div class="dp-achievements" id="dp-achievements"></div></div>
      </div>
    </section>

    <div class="dp-savebar" id="dp-savebar" hidden><span>有未保存的设置</span><div class="dp-savebar-tools"><button class="btn btn-small" data-dp-action="discard">撤销改动</button><button class="btn btn-small btn-primary" data-dp-action="save" data-dp-save="all">保存全部设置</button></div></div>
  </div>`;
  root.addEventListener('input', dpInputChanged);
  root.addEventListener('change', dpInputChanged);
  root.addEventListener('click', dpClick);
  root.addEventListener('error', (event) => {
    const image = event.target;
    if (image?.matches?.('[data-dp-preview]')) dpHidePreview(image);
  }, true);
  dpStartSpy();
  dpSetActiveNav('dp-character');
}

/* 页内导航高亮：哪一区滚进视口上方就点亮哪一项。
   用 IntersectionObserver 而不是 scroll 事件 —— 轮询每 4 秒拉一次状态、
   用户也可能一边滚动一边编辑表单，监听器只切 class，不碰任何数据。 */
let dpSpy = null;
function dpNavButtons() { return dpQa('.dp-nav [data-dp-scroll]'); }
function dpSetActiveNav(id) {
  for (const button of dpNavButtons()) button.classList.toggle('is-active', button.dataset.dpScroll === id);
}
function dpStartSpy() {
  dpStopSpy();
  const root = dpQ('#desktop-pet-page');
  const links = dpNavButtons();
  if (!root || !links.length || typeof IntersectionObserver !== 'function') return;
  const seen = new Map();
  dpSpy = new IntersectionObserver((entries) => {
    for (const entry of entries) seen.set(entry.target.id, entry);
    let best = null;
    for (const entry of seen.values()) {
      if (!entry.isIntersecting) continue;
      if (!best || entry.boundingClientRect.top < best.boundingClientRect.top) best = entry;
    }
    if (best) dpSetActiveNav(best.target.id);
  }, { root, rootMargin: '-64px 0px -60% 0px', threshold: 0 });
  for (const button of links) {
    const section = dpQ(`#${button.dataset.dpScroll}`);
    if (section) dpSpy.observe(section);
  }
}
function dpStopSpy() {
  if (dpSpy) { dpSpy.disconnect(); dpSpy = null; }
}

// 2026-12-04（A2）：显示/隐藏原先有两个入口且行为不一致 —— 页头按钮即时生效，
//   页内复选框却走"草稿 + 保存"。用户在页内勾上以为生效了，其实还要再点保存；
//   点页头按钮又和复选框状态对不上，两个入口互相打脸。
//   现在页内复选框也走即时命令：后端 normalizeSettings(patch, base) 是合并语义，
//   只传 visible 不会动其它字段；失败时回滚勾选，不让界面留下错误状态。
async function dpSetVisibleImmediate(want) {
  const box = dpQ('#dp-visible');
  const head = dpQ('#dp-toggle-visible');
  if (dpBusy) { if (box) box.checked = !want; return; }
  if (!dpData || (head && head.disabled)) {
    if (box) box.checked = !want;
    dpHint('桌面伙伴运行时不可用，暂时无法切换显示状态。', true);
    return;
  }
  dpBusy = true;
  if (head) head.disabled = true;
  try {
    await dpRequest('settings', { settings: { visible: want } });
    await dpRefresh();
    const b2 = dpQ('#dp-visible');
    if (b2) b2.checked = !!dpData.settings.visible;
    dpHint(dpData.settings.visible ? '桌宠已显示。' : '桌宠已隐藏，可随时在此恢复。');
  } catch (e) {
    const b2 = dpQ('#dp-visible');
    if (b2) b2.checked = !want;
    dpHint(e?.message || String(e), true);
  } finally {
    dpBusy = false;
    const h2 = dpQ('#dp-toggle-visible');
    if (h2 && h2.isConnected) h2.disabled = false;
    dpRenderDynamic();
  }
}

function dpInputChanged(event) {
  const target = event.target;
  // 2026-12-04（A2）：显示开关即时生效，不参与草稿保存。
  //   ⚠️ checkbox 点击会**同时**触发 input 与 change，两者都绑了本函数 ——
  //   只在 change 上执行，否则会发两次请求、第二次把状态又翻回去。
  if (target.id === 'dp-visible') {
    if (event.type === 'change') dpSetVisibleImmediate(!!target.checked);
    return;
  }
  if (target.id === 'dp-provider') dpFillAiModelOptions(target.value, '');
  const section = target.closest('[data-dp-section]')?.dataset.dpSection;
  if (section) {
    dpDirtySections.add(section);
    dpSectionVersions[section] = dpSectionVersion(section) + 1;
  }
  dpUpdateOutputs();
  dpUpdateDirty();
  if (target.id === 'dp-provider' || target.id === 'dp-ai-model') dpUpdateVisionNote();
}

function dpUpdateOutputs() {
  if (dpQ('#dp-scale-output')) dpQ('#dp-scale-output').textContent = `${Math.round(dpNum(dpQ('#dp-scale').value) * 100)}%`;
  if (dpQ('#dp-opacity-output')) dpQ('#dp-opacity-output').textContent = `${Math.round(dpNum(dpQ('#dp-opacity').value) * 100)}%`;
  for (const id of ['dp-scale', 'dp-opacity']) {
    const input = dpQ(`#${id}`);
    if (input?.style) input.style.setProperty('--dp-range-fill', `${dpPct(dpNum(input.value) - dpNum(input.min), dpNum(input.max) - dpNum(input.min))}%`);
  }
}

function dpUpdateDirty() {
  const bar = dpQ('#dp-savebar');
  if (bar) bar.hidden = dpDirtySections.size === 0;
  const observe = dpQ('#dp-observe');
  if (observe) {
    const item = dpSelectedAi();
    observe.disabled = dpBusy || dpObservePending || !!dpData?.runtime?.observing || dpDirtySections.has('companion') || !item || item.vision === 'no' || item.configured === false || !dpData?.runtime?.hostAvailable || dpData?.runtime?.active === false;
    observe.title = dpDirtySections.has('companion') ? '请先保存陪伴设置' : '';
  }
}

function dpSectionVersion(section) {
  return Number(dpSectionVersions[section]) || 0;
}

/** 保存/切换请求发出前拍快照；回填时版本变了就跳过该分区。 */
function dpCaptureSectionVersions(sections) {
  const out = {};
  for (const section of sections || []) out[section] = dpSectionVersion(section);
  return out;
}

/**
 * 保存/切换角色期间禁用该分区的表单控件（input/select/textarea）。
 * 只记录原本 disabled 的控件，恢复时还原原状，避免把业务上本就禁用的控件
 * （例如不支持看图的模型下拉）错误地启用。
 */
function dpSetSectionsDisabled(sections, disabled) {
  for (const section of sections || []) {
    const root = document.querySelector(`[data-dp-section="${section}"]`);
    if (!root) continue;
    for (const el of root.querySelectorAll('input, select, textarea')) {
      if (disabled) {
        if (el.dataset.dpSaveWasDisabled === undefined) el.dataset.dpSaveWasDisabled = el.disabled ? '1' : '0';
        el.disabled = true;
      } else if (el.dataset.dpSaveWasDisabled !== undefined) {
        el.disabled = el.dataset.dpSaveWasDisabled === '1';
        delete el.dataset.dpSaveWasDisabled;
      }
    }
  }
}

function dpFillOptions(target, items, selected, fallback) {
  if (!target) return;
  target.innerHTML = (fallback ? `<option value="">${dpEsc(fallback)}</option>` : '') + items.map((item) => `<option value="${dpEsc(item.value)}"${String(item.value) === String(selected ?? '') ? ' selected' : ''}${item.disabled ? ' disabled' : ''}>${dpEsc(item.label)}</option>`).join('');
  if (selected != null) target.value = String(selected);
}

function dpFillAiModelOptions(providerId, selectedModel) {
  const items = (dpData?.aiModels || []).filter((m) => String(m.providerId) === String(providerId));
  dpFillOptions(dpQ('#dp-ai-model'), items.map((m) => ({ value: m.model, label: `${m.name || m.model} · ${m.vision === 'yes' ? '支持看图' : m.vision === 'no' ? '不支持看图' : '看图能力待确认'}`, disabled: m.configured === false || m.vision === 'no' })), selectedModel, '请选择已有视觉模型');
}

function dpSelectedAi() {
  return (dpData?.aiModels || []).find((m) => String(m.providerId) === String(dpQ('#dp-provider')?.value) && String(m.model) === String(dpQ('#dp-ai-model')?.value));
}

function dpUpdateVisionNote() {
  const item = dpSelectedAi();
  const target = dpQ('#dp-vision-note');
  if (!target) return;
  target.classList.toggle('warn', !item || item.vision !== 'yes');
  target.textContent = !dpData?.aiModels?.length ? '还没有可用的 API 模型，请先到 QQ Agent「设置」页配置。这里直接复用已有配置，无需填写 API Key。' : !item ? '请从已有 API 配置中选择支持图片输入的模型；不支持看图的模型无法用于屏幕陪伴。' : item.vision === 'yes' ? '此模型已标记支持图片输入。调用沿用现有 API 配置，费用按该服务的计费规则产生。' : item.vision === 'no' ? '此模型不支持看图，请选择视觉模型。' : '模型目录尚未确认看图能力。可手动观察验证；若服务不支持图片，错误会直接显示在这里。';
}

function dpFillForms(sections = ['display', 'motion', 'companion'], { preserveVersions = null, skipSections = null } = {}) {
  const settings = dpData?.settings || {};
  const active = dpData?.activeModel;
  const canFill = (section) => (!skipSections || !skipSections.has(section))
    && (!preserveVersions
      || !Object.prototype.hasOwnProperty.call(preserveVersions, section)
      || preserveVersions[section] === dpSectionVersion(section));
  if (sections.includes('display') && canFill('display')) {
    for (const [id, value] of Object.entries({ 'dp-scale': settings.scale ?? 1, 'dp-opacity': settings.opacity ?? 1 })) dpQ(`#${id}`).value = value;
    dpQ('#dp-dclick').value = settings.doubleClick === 'dev' ? 'dev' : 'chat';
    for (const [id, value] of Object.entries({ 'dp-visible': settings.visible, 'dp-top': settings.alwaysOnTop, 'dp-through': settings.mouseThrough, 'dp-gaze': settings.gazeTracking, 'dp-lock': settings.positionLocked })) dpQ(`#${id}`).checked = !!value;
  }
  if (sections.includes('motion') && canFill('motion')) {
    const motion = settings.motion || {};
    const motions = active?.motions || [];
    dpQ('#dp-idle-interval').value = motion.idleIntervalSeconds ?? 20;
    dpQ('#dp-click-cooldown').value = motion.clickCooldownSeconds ?? 1.5;
    dpQ('#dp-random-motion').checked = motion.randomEnabled !== false;
    dpQ('#dp-random-expression').checked = motion.expressionEnabled !== false;
    dpQ('#dp-auto-posture').checked = motion.postureEnabled !== false;
    dpQ('#dp-bindings').innerHTML = [['idle', '待机'], ['click', '点击角色'], ['thinking', '思考 / 处理中'], ['reply', '回复完成'], ['error', '出错 / 断线']].map(([key, name]) => `<label class="dp-field"><span>${name}</span><select data-dp-binding="${key}" aria-label="${name}动作"><option value="">自动 / 待机回退</option>${motions.map((m) => `<option value="${dpEsc(m.id)}"${motion.stateMap?.[key] === m.id ? ' selected' : ''}>${dpEsc(dpMotionName(m))}</option>`).join('')}</select></label>`).join('');
    dpQ('#dp-motion-count').textContent = `${motions.length} 个动作 · ${(active?.expressions || []).length} 个表情`;
    dpQ('#dp-motions').innerHTML = motions.length ? `<div class="dp-table-wrap"><table class="dp-table"><thead><tr><th>动作</th><th>允许随机播放</th><th>随机权重</th><th>预览</th></tr></thead><tbody>${motions.map((m) => `<tr><td>${dpEsc(dpMotionName(m))}<div class="dp-muted">${dpEsc(String(m.group || '默认动作组').replace(/（基础曲线）/g, ''))}</div></td><td><input type="checkbox" class="sw" data-dp-motion-enabled="${dpEsc(m.id)}" aria-label="启用 ${dpEsc(dpMotionName(m))}"${!(motion.disabled || []).includes(m.id) ? ' checked' : ''}></td><td><input type="number" min="0" max="100" step="0.1" value="${dpEsc(motion.weights?.[m.id] ?? 1)}" data-dp-motion-weight="${dpEsc(m.id)}" aria-label="${dpEsc(dpMotionName(m))} 随机权重"></td><td><button class="btn btn-small" data-dp-action="preview-motion" data-dp-id="${dpEsc(m.id)}">播放</button></td></tr>`).join('')}</tbody></table></div>` : '<div class="dp-empty">此角色没有提供独立动作文件。仍可使用基础待机、视线追踪和回复气泡。</div>';
    dpQ('#dp-expressions').innerHTML = active?.expressions?.length ? `<div class="dp-chip-row">${active.expressions.map((e) => `<button class="btn btn-small" data-dp-action="preview-expression" data-dp-id="${dpEsc(e.id)}">${dpEsc(e.name || e.id)}</button>`).join('')}<button class="btn btn-small btn-ghost" data-dp-action="reset-expression">恢复默认表情</button></div>` : '<div class="dp-muted">此角色没有单独的表情文件。</div>';
  }
  if (sections.includes('companion') && canFill('companion')) {
    const cfg = settings.companion || {};
    const providerId = cfg.providerId || dpData.defaultAi?.providerId || '';
    const model = cfg.model || dpData.defaultAi?.model || '';
    const providers = [...new Map((dpData.aiModels || []).map((m) => [m.providerId, { value: m.providerId, label: m.providerName || m.providerId || '当前 API 配置' }])).values()];
    dpFillOptions(dpQ('#dp-provider'), providers, providerId, providers.some((p) => p.value === '') ? '' : '请选择已有配置');
    dpFillAiModelOptions(providerId, model);
    for (const [id, value] of Object.entries({ 'dp-observe-interval': cfg.intervalSeconds ?? 30, 'dp-hour-limit': cfg.maxPerHour ?? 60, 'dp-day-limit': cfg.maxPerDay ?? 200, 'dp-idle-pause': cfg.idlePauseSeconds ?? 180, 'dp-persona': cfg.persona || '' })) dpQ(`#${id}`).value = value;
    dpQ('#dp-auto').checked = !!cfg.enabled;
    const displays = (dpData.displays || dpData.runtime?.displays || []).map((d) => ({ value: String(d.id), label: d.name || d.label || `显示器 ${d.id}` }));
    if (cfg.displayId && !displays.some((d) => d.value === String(cfg.displayId))) displays.push({ value: String(cfg.displayId), label: `显示器 ${cfg.displayId}` });
    dpFillOptions(dpQ('#dp-display'), displays, cfg.displayId || '', '桌宠所在屏幕');
    dpUpdateVisionNote();
  }
  dpUpdateOutputs();
  dpUpdateDirty();
}

function dpStat(label, value) { return `<div class="dp-stat"><span>${dpEsc(label)}</span><strong>${dpEsc(value)}</strong></div>`; }

function dpModelPreviewUrl(model) {
  const expected = `/api/desktop-pet/model/${encodeURIComponent(model.id)}/__qqa_preview.png`;
  const url = String(model.previewUrl || '');
  const version = url.startsWith(`${expected}?v=`) ? url.slice(expected.length + 3) : '';
  return model.previewKind === 'render' && (url === expected || /^\d{1,20}$/.test(version)) ? url : '';
}

function dpHidePreview(image) {
  image.hidden = true;
  image.closest('.dp-model-visual')?.classList.remove('has-preview');
}

// Fetch previews through the same console header as other API calls. Credentials
// never appear in image URLs; object URLs are released when leaving the page.
function dpLoadPreviews() {
  if (state.tab !== 'desktop-pet') return;
  const images = dpQa('[data-dp-preview]');
  if (!images.length) return;
  if (!dpPreviewController || dpPreviewController.signal.aborted) dpPreviewController = new AbortController();
  const controller = dpPreviewController;
  for (const image of images) {
    const url = image.dataset.dpPreview;
    if (!(dpData.models || []).some((model) => dpModelPreviewUrl(model) === url)) continue;
    let record = dpPreviewCache.get(url);
    if (!record) {
      record = { objectUrl: '', promise: null };
      dpPreviewCache.set(url, record);
      record.promise = (async () => {
        const response = await fetch(url, { headers: { 'x-console-token': CONSOLE_MARKER }, signal: controller.signal, credentials: 'same-origin' });
        if (!response.ok || !/^image\/png(?:;|$)/i.test(response.headers.get('content-type') || '')) throw new Error('角色预览暂不可用');
        const blob = await response.blob();
        if (blob.size > 512 * 1024 || controller.signal.aborted || record.cancelled) throw new Error('角色预览无效');
        record.objectUrl = URL.createObjectURL(blob);
        return record.objectUrl;
      })().catch(() => {
        if (dpPreviewCache.get(url) === record) dpPreviewCache.delete(url);
        return '';
      });
    }
    void record.promise.then((objectUrl) => {
      if (!image.isConnected || controller !== dpPreviewController || controller.signal.aborted) return;
      if (!objectUrl) { dpHidePreview(image); return; }
      image.src = objectUrl;
      image.hidden = false;
      image.closest('.dp-model-visual')?.classList.add('has-preview');
    }).catch(() => { /* 渲染回调内的意外错误不影响列表其余预览 */ });
  }
}

/** 预览 URL 会随重新生成带新版本号；旧版本的对象 URL 立即回收，避免只在离开页面时清理。 */
function dpPrunePreviewCache(validUrls) {
  for (const [url, record] of dpPreviewCache) {
    if (validUrls.has(url)) continue;
    record.cancelled = true;
    if (record.objectUrl) {
      URL.revokeObjectURL(record.objectUrl);
      record.objectUrl = '';
    }
    dpPreviewCache.delete(url);
  }
}

function dpRenderLibrary() {
  const library = dpQ('#dp-model-library');
  if (!library || !dpData) return;
  const models = (dpData.models || []).filter(Boolean);
  const activeId = dpData.activeModel?.id || dpData.settings?.activeModelId;
  const runtime = dpData.runtime || {};
  dpQ('#dp-model-count').textContent = `${models.length} 个`;
  dpPrunePreviewCache(new Set(models.map((model) => dpModelPreviewUrl(model)).filter(Boolean)));
  // Keep card DOM and keyboard focus stable during routine status polling.
  const key = JSON.stringify([models.map((m) => [m.id, m.name, m.bytes, m.previewUrl, m.previewKind, m.motions?.length, m.expressions?.length]), activeId, runtime.modelLoaded, !!runtime.modelError, runtime.hostAvailable, runtime.active, dpBusy]);
  if (key === dpLibraryKey) return;
  const focusedModelId = document.activeElement?.closest?.('[data-dp-model-card]')?.dataset.dpModelCard;
  dpLibraryKey = key;
  library.innerHTML = models.length ? models.map((model) => {
    const current = model.id === activeId;
    const loaded = current && runtime.modelLoaded && !runtime.modelError;
    const preview = dpModelPreviewUrl(model);
    const label = current ? loaded ? '正在使用' : runtime.modelError ? '加载未完成' : runtime.hostAvailable ? '正在加载' : '当前选择' : '可切换';
    const bytes = dpNum(model.bytes);
    return `<article class="dp-model-card${current ? ' is-current' : ''}" data-dp-model-card="${dpEsc(model.id)}" tabindex="-1" aria-label="${dpEsc(model.name || model.id)}${current ? '，当前角色' : ''}">
      <div class="dp-model-visual"><span class="dp-model-state${loaded ? ' ok' : ''}">${dpEsc(label)}</span>
        <div class="dp-model-placeholder"><svg viewBox="0 0 80 92" fill="none" aria-hidden="true"><circle cx="40" cy="28" r="16"/><path d="M12 84v-9c0-17 12-28 28-28s28 11 28 28v9"/><path d="M30 27h1m18 0h1M35 35c3 3 7 3 10 0"/></svg><span>暂无角色预览</span><small>${current && !runtime.modelError ? '角色加载后自动生成' : '使用一次后自动生成'}</small></div>
        ${preview ? `<img class="dp-model-image" data-dp-preview="${dpEsc(preview)}" alt="${dpEsc(model.name || model.id)}的角色预览" hidden decoding="async">` : ''}
      </div>
      <div class="dp-model-info"><h5 title="${dpEsc(model.name || model.id)}">${dpEsc(model.name || model.id)}</h5><p>${dpCount(model.motions?.length)} 个动作 <span>·</span> ${dpCount(model.expressions?.length)} 个表情</p><div class="dp-model-footer"><span class="dp-model-meta">Live2D${bytes ? ` · ${(bytes / 1024 / 1024).toFixed(1)} MB` : ''}</span><button type="button" class="btn btn-small${current ? '' : ' btn-primary'}" data-dp-action="select" data-dp-id="${dpEsc(model.id)}" aria-label="${current ? '当前角色：' : '使用角色：'}${dpEsc(model.name || model.id)}"${dpBusy || current || !runtime.hostAvailable || runtime.active === false ? ' disabled' : ''}>${current ? loaded ? '正在使用' : '已选择' : '使用此角色'}</button></div></div>
    </article>`;
  }).join('') + `<button type="button" class="dp-model-add" data-dp-action="import"${dpBusy || !runtime.hostAvailable ? ' disabled' : ''}><span aria-hidden="true">＋</span><strong>添加新角色</strong><small>导入本地 Live2D 模型</small></button>` : '<div class="dp-library-empty"><strong>还没有角色</strong><p>导入完整 Live2D 模型后，就能在这里查看和切换。</p><button type="button" class="btn btn-small btn-primary" data-dp-action="import">导入第一个角色</button></div>';
  dpLoadPreviews();
  if (focusedModelId) dpQa('[data-dp-model-card]', library).find((card) => card.dataset.dpModelCard === focusedModelId)?.focus({ preventScroll: true });
}

function dpRenderDynamic() {
  if (state.tab !== 'desktop-pet' || !dpData || !dpQ('#dp-status')) return;
  const runtime = dpData.runtime || {};
  const settings = dpData.settings || {};
  const active = dpData.activeModel;
  const animation = runtime.animation;
  // 2026-11-19 修（第三轮 P2）：无角色时 active=null、animation 常为 null/无
  // modelId —— `animation?.modelId === active?.id` 两侧同为 undefined 仍相等进入
  // 真分支，而分支内 `active.motions` 没有可选链 → TypeError 中断动态状态渲染。
  // active 为 null 是代码明确支持的合法状态（下方「尚未选择」），必须先排除。
  const animMatches = !!active && animation?.modelId === active.id;
  dpQ('#dp-animation-status').textContent = animMatches ? `当前姿态：${animation.posture === 'sit' ? '坐下' : '站立'} · 最近动作：${dpMotionName(active.motions?.find((m) => m.id === animation.motionId)) || active.expressions?.find((e) => e.id === animation.expressionId)?.name || '自然待机'} · 本次自主活动 ${dpCount(animation.automaticCount)} 次${animation.error ? ` · ${animation.error}` : ''}` : '角色加载完成后会自主活动；正在播放的动作和姿态会显示在这里。';
  dpQ('#dp-animation-status').classList.toggle('warn', !!animation?.error);
  const stats = dpData.stats || {};
  const observing = dpObservePending || runtime.observing;
  // 状态条：一行四段（插件 / 桌面窗口 / 当前角色 / 桌宠）。
  // 刻意不用四张卡片 —— 四个几乎等重的绿框会把页面顶部堆成一坨，还抢下面分区面板的层级；
  // 一切正常时它就该安静，只有插件没开 / 窗口没连 / 角色加载失败时才追加一行说明。
  const dpFacts = [
    { k: '插件', v: runtime.active === false ? '未启用' : '已启用', ok: runtime.active !== false },
    { k: '桌面窗口', v: runtime.hostAvailable ? '已连接' : '未连接', ok: !!runtime.hostAvailable },
    { k: '当前角色', v: active?.name || '尚未选择', ok: !!active, grow: true },
    // 2026-10-28：这里原来只看 settings.visible（配置开关），于是出现
    // 「桌面窗口 未连接」和「桌宠 显示中」两个绿点同屏 —— 用户看不出到底显示了没有。
    // 现在把"开关打开"和"真的显示出来了"分开说；ok 仍按配置算（加载中不闪红点）。
    {
      k: '桌宠',
      v: !settings.visible ? '已隐藏'
        : (runtime.hostAvailable && runtime.modelLoaded) ? '显示中' : '已开启·等待加载',
      ok: !!settings.visible
    },
  ];
  const dpProblems = [];
  if (runtime.active === false) dpProblems.push('桌面伙伴插件未启用 —— 到右上角「插件管理」里启用，再点「刷新状态」。');
  if (!runtime.hostAvailable) {
    // 2026-10-28：宿主"没起来"可能不是没连上，而是主进程主动跳过了建窗
    // （软件渲染 + 沙箱拿不到 WebGL，硬起会崩整个界面）。有真实原因就直说，
    // 别再统一回"需要桌面程序"，那会把用户引向错误方向。
    dpProblems.push(runtime.hostUnavailableReason
      ? runtime.hostUnavailableReason
      : '桌面窗口没连上 —— 需要 QQ Agent 桌面程序；透明桌宠与屏幕观察暂不可用。');
  }
  if (runtime.modelError) dpProblems.push(`角色加载失败：${runtime.modelError}。可重新导入完整角色模型，或换一个角色。`);
  // 只给真正变化的状态值 / 问题行加一次淡入（轮询重建 innerHTML 时不整条闪）。
  const prevStatus = dpStatusPrev || {};
  const changedKeys = new Set(dpFacts
    .filter((f) => prevStatus[f.k] !== undefined && prevStatus[f.k] !== f.v)
    .map((f) => f.k));
  dpStatusPrev = Object.fromEntries(dpFacts.map((f) => [f.k, f.v]));
  const problemsKey = dpProblems.join(' ');
  const problemsChanged = dpStatusPrevProblems !== null && dpStatusPrevProblems !== problemsKey;
  dpStatusPrevProblems = problemsKey;
  // 兼容模式按钮：只有"宿主确实被跳过、且当前还没切到兼容模式"时才出现。
  const dpCompatBtn = (runtime.canEnableCompatMode && !runtime.hostAvailable)
    ? `<button class="btn btn-small" data-dp-action="compat-mode"${dpBusy || dpRestarting ? ' disabled' : ''} style="margin-left:8px">开启兼容模式并重启</button>`
    : '';
  // 2026-11-23：渲染进程二次崩溃后窗口被关闭（不是兼容模式跳过），给出重开入口。
  const dpReopenBtn = (runtime.canReopen && !runtime.hostAvailable)
    ? `<button class="btn btn-small" data-dp-action="reopen"${dpBusy || dpRestarting ? ' disabled' : ''} style="margin-left:8px">重新打开桌宠</button>`
    : '';
  dpQ('#dp-status').innerHTML = dpFacts.map((f) => `<span class="dp-seg${f.ok ? ' is-on' : ''}${f.grow ? ' dp-seg-grow' : ''}"><span class="dot ${f.ok ? 'dot-on' : 'dot-off'}"></span><span class="dp-seg-k">${dpEsc(f.k)}</span><span class="dp-seg-v${changedKeys.has(f.k) ? ' qa-val-fade' : ''}" title="${dpEsc(f.v)}">${dpEsc(f.v)}</span></span>`).join('')
    + (dpProblems.length ? `<span class="dp-status-note${problemsChanged ? ' qa-val-fade' : ''}">⚠️ ${dpEsc(dpProblems.join(' '))}${dpCompatBtn}${dpReopenBtn}</span>` : '');
  dpQ('#dp-model-note').classList.toggle('warn', !active || !!runtime.modelError);
  dpQ('#dp-model-note').textContent = runtime.modelError ? `角色加载失败：${runtime.modelError}。可重新导入完整角色模型，或使用其他角色。` : active ? `当前角色：${active.name || active.id} · ${runtime.modelLoaded ? settings.visible ? '已加载，桌面显示中' : '已加载，桌宠已隐藏' : runtime.hostAvailable ? '等待窗口加载' : '等待桌面窗口连接'}。导入新角色时，选择完整模型文件夹里的 .model3.json 文件。` : '点击“导入角色模型”，选择完整模型文件夹里的 .model3.json 文件；模型、贴图和动作文件需保留原目录结构。';
  dpRenderLibrary();
  dpQ('#dp-toggle-visible').disabled = dpBusy || !runtime.hostAvailable || runtime.active === false;
  dpQ('#dp-toggle-visible').textContent = settings.visible ? '隐藏桌宠' : '显示桌宠';
  dpQ('#dp-preview-speech').disabled = dpBusy || !runtime.hostAvailable || runtime.active === false || !settings.visible;
  dpQ('#dp-preview-speech').title = settings.visible ? '显示一段示例文字，查看气泡效果' : '先显示桌宠，再预览气泡';
  const status = dpQ('#dp-observe-status');
  status.textContent = observing ? '正在观察并生成回复…' : settings.companion?.enabled ? '自动观察已开启' : '自动观察已关闭';
  status.className = `dp-count-badge${observing || settings.companion?.enabled ? ' ok' : ''}`;
  dpQ('#dp-cancel-observe').hidden = !observing;
  let runtimeText = '';
  if (!runtime.hostAvailable) runtimeText = '屏幕观察与透明桌宠需要桌面窗口连接；请使用 QQ Agent 桌面程序。';
  if (runtime.active === false) runtimeText = '桌面伙伴插件当前未启用，可从右上角“插件管理”中启用。';
  if (runtime.pausedReason) runtimeText = String(runtime.pausedReason);
  if (runtime.backoffUntil && new Date(runtime.backoffUntil).getTime() > Date.now()) runtimeText = `请求暂缓至 ${dpTime(runtime.backoffUntil)}，稍后会自动恢复。`;
  if (runtime.lastError) runtimeText = `最近一次错误：${typeof runtime.lastError === 'string' ? runtime.lastError : runtime.lastError.message || JSON.stringify(runtime.lastError)}`;
  dpQ('#dp-runtime-note').textContent = runtimeText;
  dpQ('#dp-runtime-note').classList.toggle('err', !!runtime.lastError);
  const lastReply = typeof runtime.lastReply === 'object' ? runtime.lastReply?.reply || runtime.lastReply?.text : runtime.lastReply;
  dpQ('#dp-last-reply').textContent = lastReply || '还没有屏幕回复，点击“看看屏幕”开始一次观察。';
  const usage = stats.usage || {};
  const cost = typeof usage.cost === 'number' && usage.cost > 0 ? `¥${usage.cost.toFixed(4)}` : usage.calls ? '价格未匹配' : '—';
  const todayAutoCalls = stats.today?.autoCalls ?? stats.today?.calls;
  dpQ('#dp-usage').innerHTML = dpStat('今日自动请求', dpCount(todayAutoCalls)) + dpStat('今日总请求', dpCount(stats.today?.calls)) + dpStat('累计请求', dpCount(usage.calls || stats.observations)) + dpStat('累计 Token', dpCount(usage.totalTokens)) + dpStat('估算费用', cost);
  const history = [...(dpData.history || [])].sort((a, b) => new Date(b.at || b.createdAt || b.timestamp || 0) - new Date(a.at || a.createdAt || a.timestamp || 0)).slice(0, 30);
  dpQ('#dp-history').innerHTML = history.length ? history.map((item) => `<div class="dp-history-item"><div class="dp-history-meta">${dpEsc(dpTime(item.at || item.createdAt || item.timestamp))} · ${dpEsc(dpSceneName(item.scene))} · ${item.source === 'auto' ? '自动观察' : '手动观察'}${item.usage?.totalTokens ? ` · ${dpCount(item.usage.totalTokens)} Token` : ''}</div><p>${dpEsc(item.reply || item.text || item.content || item.error || '')}</p></div>`).join('') : '<div class="dp-empty">还没有观察记录。</div>';
  dpQ('#dp-life-stats').innerHTML = dpStat('陪伴天数', `${dpCount(stats.days)} 天`) + dpStat('有效陪伴', dpDuration(stats.activeSeconds)) + dpStat('点击互动', `${dpCount(stats.interactions)} 次`) + dpStat('屏幕观察', `${dpCount(stats.observations)} 次`);
  const scenes = stats.sceneCounts || {};
  const total = dpNum(scenes.work) + dpNum(scenes.entertainment) + dpNum(scenes.other);
  dpQ('#dp-scenes').innerHTML = [['work', '工作搭子'], ['entertainment', '娱乐搭子'], ['other', '日常陪伴']].map(([key, label]) => `<div class="dp-scene-row"><span>${label}</span><div class="dp-progress"><i style="width:${dpPct(scenes[key], total)}%"></i></div><span class="dp-muted">${Math.round(dpPct(scenes[key], total))}% · ${dpCount(scenes[key])} 次</span></div>`).join('');
  const slots = stats.timeSlots || stats.activePeriods;
  const hours = stats.hourCounts;
  let slotText = '活跃时段会随着有效陪伴逐渐积累。';
  if (slots && typeof slots === 'object') slotText = '活跃时段：' + Object.entries(slots).map(([key, n]) => `${({ morning: '早晨', afternoon: '午后', evening: '傍晚', night: '夜间', daytime: '白天' }[key] || key)} ${dpCount(n)}`).join(' · ');
  else if (Array.isArray(hours) && hours.some((n) => n > 0)) { const top = hours.map((n, h) => ({ n: dpNum(n), h })).sort((a, b) => b.n - a.n).slice(0, 3).filter((x) => x.n > 0); slotText = `常见陪伴时段：${top.map((x) => `${x.h}:00–${x.h + 1}:00`).join('、')}`; }
  dpQ('#dp-time-slots').textContent = slotText;
  dpQ('#dp-achievements').innerHTML = (dpData.achievements || []).length ? dpData.achievements.map((item) => `<article class="dp-achievement${item.unlocked ? ' unlocked' : ''}"><strong>${item.unlocked ? '✓ ' : ''}${dpEsc(item.name)}</strong><p>${dpEsc(item.description)}</p><div class="dp-progress"><i style="width:${item.unlocked ? 100 : dpPct(item.progress, item.target)}%"></i></div><span class="dp-muted">${item.unlocked ? `已解锁${item.unlockedAt ? ` · ${dpTime(item.unlockedAt)}` : ''}` : `${dpCount(item.progress)} / ${dpCount(item.target)}`}</span></article>`).join('') : '<div class="dp-empty">和角色开始相处后，这里会记录你的成就。</div>';
  dpUpdateDirty();
}

function dpReadNumber(id, label) {
  const input = dpQ(`#${id}`);
  const n = Number(input.value);
  if (input.value === '' || !Number.isFinite(n) || (input.min !== '' && n < Number(input.min)) || (input.max !== '' && n > Number(input.max))) {
    input.focus();
    throw new Error(`${label}需要填写 ${input.min}–${input.max} 范围内的数字。`);
  }
  return n;
}

function dpCollect(sections) {
  const settings = {};
  if (sections.includes('display')) {
    for (const [key, id] of Object.entries({ visible: 'dp-visible', alwaysOnTop: 'dp-top', mouseThrough: 'dp-through', gazeTracking: 'dp-gaze', positionLocked: 'dp-lock' })) settings[key] = dpQ(`#${id}`).checked;
    settings.scale = dpReadNumber('dp-scale', '角色大小');
    settings.opacity = dpReadNumber('dp-opacity', '不透明度');
    settings.doubleClick = dpQ('#dp-dclick').value === 'dev' ? 'dev' : 'chat';
  }
  if (sections.includes('motion')) {
    const weights = {};
    for (const input of dpQa('[data-dp-motion-weight]')) {
      const n = Number(input.value);
      if (input.value === '' || !Number.isFinite(n) || n < 0 || n > 100) { input.focus(); throw new Error('动作权重需要填写 0–100 范围内的数字。'); }
      weights[input.dataset.dpMotionWeight] = n;
    }
    settings.motion = { ...(dpData.settings.motion || {}), randomEnabled: dpQ('#dp-random-motion').checked, expressionEnabled: dpQ('#dp-random-expression').checked, postureEnabled: dpQ('#dp-auto-posture').checked, idleIntervalSeconds: dpReadNumber('dp-idle-interval', '待机间隔'), clickCooldownSeconds: dpReadNumber('dp-click-cooldown', '点击冷却'), disabled: dpQa('[data-dp-motion-enabled]').filter((el) => !el.checked).map((el) => el.dataset.dpMotionEnabled), weights, stateMap: Object.fromEntries(dpQa('[data-dp-binding]').map((el) => [el.dataset.dpBinding, el.value])) };
  }
  if (sections.includes('companion')) {
    const enabled = dpQ('#dp-auto').checked;
    const selected = dpSelectedAi();
    if (enabled && (!selected || selected.vision === 'no' || selected.configured === false)) throw new Error('开启自动陪伴前，请选择已配置且支持看图的 AI 模型。');
    settings.companion = { ...(dpData.settings.companion || {}), enabled, providerId: dpQ('#dp-provider').value, model: dpQ('#dp-ai-model').value, intervalSeconds: dpReadNumber('dp-observe-interval', '自动观察间隔'), maxPerHour: dpReadNumber('dp-hour-limit', '自动每小时请求上限'), maxPerDay: dpReadNumber('dp-day-limit', '自动每日请求上限'), idlePauseSeconds: dpReadNumber('dp-idle-pause', '空闲暂停时间'), displayId: dpQ('#dp-display').value, persona: dpQ('#dp-persona').value.trim() };
  }
  return settings;
}

async function dpRefresh({ fill = false, sections, preserveVersions = null, forceFill = false } = {}) {
  // 2026-11-24 修（P3）：原先只读取 dpLoadSeq，保存触发的 dpRefresh 与 4s 轮询的
  //   state 请求可同时在途，晚返回的旧快照覆盖刚保存的状态。这里递增代次号，
  //   让在途轮询的 seq 立即过期（与 loadDesktopPetPage 的 ++dpLoadSeq 同口径）。
  const seq = ++dpLoadSeq;
  // 回填保护必须在 await 之前拍快照：请求期间用户继续输入时，版本会变；
  // 请求发起时已经 dirty 的分区也不能回填（除 discard 这种显式恢复）。
  const targetSections = sections || ['display', 'motion', 'companion'];
  const guardVersions = preserveVersions
    || (fill && !forceFill ? dpCaptureSectionVersions(targetSections) : null);
  const skipSections = (fill && !forceFill)
    ? new Set(targetSections.filter((section) => dpDirtySections.has(section)))
    : null;
  const data = await dpRequest('state');
  if (seq !== dpLoadSeq || state.tab !== 'desktop-pet') return data;
  const first = !dpData;
  dpData = data;
  if (fill || first) dpFillForms(sections, { preserveVersions: guardVersions, skipSections });
  dpRenderDynamic();
  return data;
}

// 2026-11-24 修（P2）：轮询定时器抽成函数，供首次加载与"兼容模式重启被拦"的
//   90s 兜底复用 —— 后者原先只重绘 UI 不再启动轮询，页面看似正常但状态永久冻结。
function startDpPolling() {
  if (dpTimer) clearInterval(dpTimer);
  dpTimer = setInterval(async () => {
    if (dpLoading || dpRestarting || state.tab !== 'desktop-pet' || document.hidden) return;
    // 2026-11-24 复核修：轮询发起前取当前代次号（不能用闭包里的固定 seq）。
    //   原先捕获 loadDesktopPetPage 的 seq，而 dpRefresh 每次 ++dpLoadSeq，
    //   任意一次保存/刷新后闭包 seq 永久过期 → 4s tick 全部早退、状态冻结。
    //   每次 tick 读当前值即可：dpRefresh 的在途请求仍会被它自己递增的 seq 作废，
    //   而 stopDesktopPetPage 清 timer，两者不冲突。
    const seq = dpLoadSeq;
    dpLoading = true;
    try {
      const fresh = await dpRequest('state');
      if (seq !== dpLoadSeq || state.tab !== 'desktop-pet') return;
      // 2026-11-24 修（工作流第 2 轮 P3）：上一轮瞬时失败留下的红色「读取桌宠状态失败」
      //   此前永不自愈，状态条已在实时刷新而横幅仍宣称读取失败。恢复成功时若提示位
      //   仍是本轮失败写入的原文则清空（.dp-alert:empty 会整体隐藏，无空白残留）；
      //   仅比对原文是为了不覆盖失败之后用户主动动作写入的新提示。
      if (dpPollErrorHint && dpQ('#dp-hint')?.textContent === dpPollErrorHint) dpHint('');
      dpPollErrorHint = '';
      const oldActive = dpData?.activeModel?.id;
      dpData = fresh;
      // 轮询只更新动态状态；不重建正在编辑的表单、动作行或下拉列表。
      if (oldActive !== fresh.activeModel?.id && !dpDirtySections.has('motion')) dpFillForms(['motion']);
      dpRenderDynamic();
    } catch (e) {
      if (seq === dpLoadSeq && !dpRestarting) {
        dpPollErrorHint = `读取桌宠状态失败：${e.message}`;
        dpHint(dpPollErrorHint, true);
      }
    }
    finally { dpLoading = false; }
  }, 4000);
}

async function loadDesktopPetPage() {
  initDesktopPetPage();
  // 2026-11-19 修（第三轮 P3）：stop 会把 init 刚起的滚动高亮观察器一并拆掉
  // （init 末尾 dpStartSpy → 紧跟 stopDesktopPetPage 的 dpStopSpy），而 init 有
  // dataset.initialized 守卫只构建一次 DOM、不会再走 dpStartSpy —— 结果页内
  // 导航高亮从首次进入起就失效。这里补一次 dpStartSpy（DOM 已就绪，重复调用
  // 安全：dpStartSpy 开头自带 dpStopSpy）。
  stopDesktopPetPage();
  dpStartSpy();
  const seq = ++dpLoadSeq;
  try {
    const data = await dpRequest('state');
    if (seq !== dpLoadSeq || state.tab !== 'desktop-pet') return;
    const first = !dpData;
    dpData = data;
    dpFillForms(first ? undefined : ['display', 'motion', 'companion'].filter((s) => !dpDirtySections.has(s)));
    dpRenderDynamic();
    startDpPolling();
  } catch (e) {
    if (seq === dpLoadSeq) {
      dpHint(`桌面伙伴暂时不可用：${e.message}`, true);
      if (!dpData) dpQ('#dp-status').innerHTML = '<span class="dp-seg"><span class="dot dot-off"></span><span class="dp-seg-k">桌面伙伴</span><span class="dp-seg-v">尚未连接</span></span><span class="dp-status-note">可前往插件管理检查“桌面伙伴”，再点「刷新状态」。</span>';
    }
  }
}

function stopDesktopPetPage() {
  if (dpTimer) clearInterval(dpTimer);
  dpTimer = null;
  dpLoadSeq += 1;
  dpStopSpy();
  dpPreviewController?.abort();
  dpPreviewController = null;
  for (const record of dpPreviewCache.values()) if (record.objectUrl) URL.revokeObjectURL(record.objectUrl);
  dpPreviewCache.clear();
  dpLibraryKey = '';
}

async function dpSave(sections) {
  // 保存期间禁用该分区控件，并记录版本；请求/刷新返回后只回填版本未变的分区。
  // 这样用户在 POST 等待（最长 20s）里继续拖滑条/勾选，不会被服务端旧快照覆盖。
  const versions = dpCaptureSectionVersions(sections);
  dpSetSectionsDisabled(sections, true);
  try {
    const settings = dpCollect(sections);
    await dpRequest('settings', { settings });
    for (const section of sections) {
      if (dpSectionVersion(section) === versions[section]) dpDirtySections.delete(section);
    }
    await dpRefresh({ fill: true, sections, preserveVersions: versions });
    const changedAfter = sections.some((section) => dpSectionVersion(section) !== versions[section]);
    dpHint(changedAfter
      ? '设置已保存；保存期间的新改动尚未保存，请再点一次保存。'
      : '设置已保存，桌宠会立即使用新设置。');
  } finally {
    dpSetSectionsDisabled(sections, false);
    dpUpdateDirty();
  }
}

async function dpClick(event) {
  const nav = event.target.closest('[data-dp-scroll]');
  if (nav) { dpSetActiveNav(nav.dataset.dpScroll); dpQ(`#${nav.dataset.dpScroll}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' }); return; }
  const button = event.target.closest('[data-dp-action]');
  if (!button || button.disabled) return;
  const action = button.dataset.dpAction;
  if (action === 'plugins') { switchTab('plugins'); return; }
  if (action === 'cancel-observe') {
    try { await dpRequest('command', { type: 'cancel-observe' }); dpHint('已取消本次观察。'); await dpRefresh(); }
    catch (e) { dpHint(e.message, true); }
    return;
  }
  if (dpBusy) return;
  if (!dpData && action !== 'refresh') { dpHint('桌面伙伴状态尚未加载，请先刷新状态，或前往插件管理检查桌面伙伴是否已启用。', true); return; }
  dpBusy = true;
  button.disabled = true;
  try {
    if (action === 'save') await dpSave(button.dataset.dpSave === 'all' ? ['display', 'motion', 'companion'] : [button.dataset.dpSave]);
    else if (action === 'refresh') { await dpRefresh(); dpHint('状态已更新，未保存的设置已保留。'); }
    else if (action === 'discard') { await dpRefresh({ fill: true, forceFill: true }); dpDirtySections.clear(); dpUpdateDirty(); dpHint('已恢复已保存的设置。'); }
    else if (action === 'import') {
      if (dpDirtySections.has('motion')) throw new Error('导入角色前，请先保存动作设置或撤销改动。');
      const fillSections = ['display', 'motion'].filter((s) => !dpDirtySections.has(s));
      const versions = dpCaptureSectionVersions(fillSections);
      const result = await dpRequest('import', {}, { timeoutMs: 180000 });   // 复制模型文件夹，慢
      if (result.canceled || result.cancelled) dpHint('已取消导入。');
      else { await dpRefresh({ fill: true, sections: fillSections, preserveVersions: versions }); dpHint('角色模型已导入并应用，请查看桌面窗口。'); }
    }
    else if (action === 'select') {
      const modelId = button.dataset.dpId;
      const selected = (dpData.models || []).find((model) => model?.id === modelId);
      if (!selected) throw new Error('此角色已不在列表中，请刷新后重新选择。');
      if (modelId === dpData.activeModel?.id) return;
      if (dpDirtySections.has('motion')) throw new Error('切换角色前，请先保存动作设置或撤销改动。');
      const fillSections = ['motion', ...(!dpDirtySections.has('display') ? ['display'] : [])];
      const versions = dpCaptureSectionVersions(fillSections);
      dpSetSectionsDisabled(fillSections, true);
      try {
        dpRenderLibrary();
        await dpRequest('select', { modelId });
        await dpRefresh({ fill: true, sections: fillSections, preserveVersions: versions });
      } finally {
        dpSetSectionsDisabled(fillSections, false);
        dpUpdateDirty();
      }
      dpHint(`已选择「${selected.name || selected.id}」，桌面窗口会自动加载。`);
    }
    else if (action === 'reopen') {
      await dpRequest('reopen', {}, { timeoutMs: 30000 });
      await dpRefresh({ fill: true });
      dpHint('已重新打开桌宠窗口。');
    }
    else if (action === 'compat-mode') {
      // 2026-10-28：软件渲染下桌宠起不来的唯一出路。必须让用户知情 ——
      // 这是拿"渲染沙箱"换"桌宠能显示"，不是普通开关。
      const ok = await qaConfirm({
        message: '开启兼容模式会关闭渲染进程沙箱，并自动重启软件。\n\n'
          + '原因：当前是软件渲染模式（显卡加速关闭），Live2D 桌宠需要 WebGL 上下文；'
          + '要让软件渲染提供 GL，就必须放开 SwiftShader，而它与沙箱渲染进程不能共存 —— '
          + '两者只能选一个。\n\n'
          + '开启后桌宠可正常显示；代价是渲染进程失去沙箱隔离（本软件已启用上下文隔离、'
          + '禁用 Node 集成，页面只加载本机自带资源）。\n\n这个选择会记住，下次启动直接生效。',
        confirmText: '开启并重启',
        cancelText: '取消'
      });
      if (!ok) return;
      await dpRequest('compat-mode', {}, { timeoutMs: 30000 });
      // 主进程收到后会 relaunch：先把界面钉在"正在重启"，别再让轮询把这句话冲掉
      dpRestarting = true;
      dpHint('已切换兼容模式，软件正在重启，请稍候…');
      if (dpTimer) { clearInterval(dpTimer); dpTimer = null; }
      // 兜底：万一重启被安全软件拦下、进程没真的退出，不能让按钮永远锁死
      setTimeout(() => {
        if (!dpRestarting) return;
        dpRestarting = false;
        dpHint('没等到重启完成。兼容模式已经保存，请手动关掉软件再打开一次即可生效。', true);
        dpRenderDynamic();
        // 2026-11-24 修（P2）：进程没真的重启、页面未重载时要恢复轮询，
        //   否则状态永久冻结在此刻，直到用户切走再切回。
        startDpPolling();
      }, 90000);
    }
    else if (action === 'toggle-visible') {
      await dpRequest('settings', { settings: { visible: !dpData.settings.visible } });
      await dpRefresh();
      // 显示开关不属于"表单草稿"：即使其它显示项有未保存改动，这个按钮也必须如实
      // 反映当前状态，否则会出现"提示说已隐藏、复选框还勾着"的矛盾（2026-10-28）。
      dpQ('#dp-visible').checked = !!dpData.settings.visible;
      dpHint(dpData.settings.visible ? '桌宠已显示。' : '桌宠已隐藏，可随时在此恢复。');
    }
    else if (action === 'reset-position') {
      await dpRequest('command', { type: 'reset-position' });
      await dpRefresh();
      dpHint('桌宠已移回可见屏幕范围。');
    }
    else if (action === 'preview-motion' || action === 'preview-expression') {
      await dpRequest('command', { type: action === 'preview-motion' ? 'motion' : 'expression', id: button.dataset.dpId });
      dpHint('动作已开始播放，请查看桌面上的角色。');
    }
    else if (action === 'reset-expression') {
      await dpRequest('command', { type: 'reset-expression' });
      dpHint('已恢复默认表情与站姿。');
    }
    else if (action === 'preview-speech') {
      await dpRequest('command', { type: 'preview-speech' });
      dpHint('示例气泡已显示。长文会自动展开，鼠标停在气泡上可慢慢阅读，点击 × 可关闭。');
    }
    else if (action === 'observe') {
      if (dpDirtySections.has('companion')) throw new Error('请先保存陪伴设置，再开始观察。');
      dpObservePending = true;
      dpRenderDynamic();
      dpHint('正在理解屏幕画面并生成回复…');
      const result = await dpRequest('observe', {}, { timeoutMs: 180000 });  // 截图 + 模型生成回复
      await dpRefresh();
      dpHint(result.skipped ? (result.reason || '画面没有明显变化，本次跳过模型请求。') : result.canceled || result.cancelled ? '本次观察已取消。' : '屏幕观察已完成。');
    }
  } catch (e) { dpHint(e.message || String(e), true); }
  finally {
    dpBusy = false;
    if (action === 'observe') dpObservePending = false;
    // 重启在即：既不恢复按钮也不重绘 —— 重绘会把刚禁用的「开启兼容模式」变回可点，
    // 用户连点两下就是两个重启请求。页面重载后一切自然复位。
    if (!dpRestarting) {
      if (button.isConnected) button.disabled = false;
      dpRenderDynamic();
    }
  }
}

// 被隐藏的页面不发轮询请求；重新可见后由现有计时器恢复。
window.addEventListener('beforeunload', stopDesktopPetPage);
// 桌宠双击 / 右键菜单打开控制台时直接进入本页。
// 桥名按宿主：洛版 electron/preload.cjs 暴露的是 qqaDesktop（不是 qqAgentShell）。
let dpConsoleUnsubscribe = null;
try {
  dpConsoleUnsubscribe = window.qqaDesktop?.onPetOpenConsole?.(() => switchTab('desktop-pet'));
} catch { /* 网页控制台没有桌面桥时仍可正常管理设置。 */ }
window.addEventListener('beforeunload', () => { if (typeof dpConsoleUnsubscribe === 'function') dpConsoleUnsubscribe(); });
