// 〔屏蔽名单 / 意见收集 / 更新检查 / 金句上传〕——M9 拆分第 11 段
'use strict';
// ── 屏蔽名单 ──
function openBlocklistModal() {
  const cfg = state.config || {};
  // 历史脏数据可能是 group:123 / private:123；后端与 /api/groups/:id 都按裸号。
  const bareBlockId = (v) => String(v ?? '').replace(/^(?:group|private):/, '');
  const allowIds = (cfg.allow?.groups || []).map(bareBlockId).map(String);
  if (!allowIds.length) {
    modelModalShell({
      head: '屏蔽名单',
      body: '<div class="empty-hint">白名单为空——先去「白名单」页签添加群聊，再来屏蔽群员。</div>'
    });
    return;
  }
  const rawPending = structuredClone(cfg.blocklist || {});
  const pending = {};
  for (const [gid, ids] of Object.entries(rawPending)) {
    pending[bareBlockId(gid)] = Array.isArray(ids) ? ids.map((x) => bareBlockId(x)) : [];
  }
  // 全局屏蔽名单（所有群+私聊都生效）的工作副本
  let pendingGlobal = new Set((cfg.globalBlocklist || []).map((x) => bareBlockId(x)));
  // 回包前用户点过 ⊘ 的号码：云端回包只能以云端为底、这些号码保留本地选择，
  // 否则"以为屏蔽了"但回包把 ⊘ 冲掉，结果根本没保存（R13 P2）。
  const globalTouched = new Set();
  // 云端是全局名单的权威来源；打开弹窗时先刷新一次，失败继续显示本地缓存。
  api('/api/community/blocklist').then((d) => {
    if (!d.ok || !Array.isArray(d.ids)) return;
    const merged = new Set(d.ids.map((x) => bareBlockId(x)));
    for (const id of globalTouched) {
      if (pendingGlobal.has(id)) merged.add(id); else merged.delete(id);
    }
    pendingGlobal = merged;
    // ⚠️ 2026-11-16 审查修复：成员还没拉回来时**不要重绘** —— 那会把
    // "正在拉取群成员…"的 loading 态冲掉，列表变成"没有匹配的群员"，
    // 看起来像这个群没人（其实是还没到）。等成员就绪后那次渲染自然会带上 ⊘ 状态。
    if (membersReady) renderRight();
  }).catch(() => {});
  // 机器人自己的 QQ 号：从状态接口取（cfg.onebot?.selfId 这个字段根本不存在，
  // 曾经恒为空串 —— "过滤机器人自己"形同虚设，机器人自己出现在可屏蔽列表里）
  const selfId = String(state.status?.onebot?.self?.userId || cfg.onebot?.selfId || '');
  let activeGid = allowIds[0];
  let members = [];       // 当前群成员缓存（{userId, nickname, card}）
  let kw = '';
  // 成员加载的请求序号 + "当前群的成员是否已就绪"（2026-11-16 审查修复，见 loadMembers）
  let loadSeq = 0;
  let membersReady = false;

  const overlay = modelModalShell({
    head: '屏蔽名单',
    body: `
      <div class="ma-body dual">
        <div class="model-modal-left" id="bl-left"></div>
        <div class="model-modal-right" id="bl-right"></div>
      </div>
      <div class="muted" style="font-size:12px;flex-shrink:0;margin-top:8px">
        勾选 = 屏蔽：被屏蔽群员的消息不存档、不触发回复、不进提示词背景。<br>
        <b>全局屏蔽</b>（点名字旁的 ⊘）：此人在<b>所有群和私聊</b>里的消息都被丢弃 —— 用于骚扰者/广告号。
      </div>`,
    foot: `<span class="muted" id="bl-status" style="flex:1;text-align:left;font-size:12px"></span>
           <button class="btn" id="bl-cancel">取消</button>
           <button class="btn btn-primary" id="bl-save">保存设置</button>`
  });
  const left = overlay.querySelector('#bl-left');
  const right = overlay.querySelector('#bl-right');
  const statusEl = overlay.querySelector('#bl-status');

  const groupNames = new Map();   // 异步补群名
  function renderLeft() {
    left.innerHTML = allowIds.map((id) =>
      `<div class="mm-prov ${id === activeGid ? 'active' : ''}" data-gid="${esc(id)}">${esc(groupNames.get(id) || id)}<div class="muted" style="font-size:11px">${esc(id)}</div></div>`).join('');
    left.querySelectorAll('.mm-prov').forEach((el) => {
      el.addEventListener('click', () => { activeGid = el.dataset.gid; renderLeft(); loadMembers(); });
    });
  }
  api('/api/onebot/groups').then((d) => {
    for (const g of (d.groups || [])) groupNames.set(String(g.id), g.name);
    renderLeft();
  }).catch(() => {});

  // ── 右栏骨架（2026-11-16 审查修复）──
  // 搜索框此前写在 renderRight() 的 innerHTML 里：每敲一个字符就整块重建，
  // #bl-search 被换成新节点、焦点丢到 body —— 第 2 个字符根本打不进去，
  // **多字符搜索实际不可用**（功能性 bug，不是打磨项）。
  // 现在骨架只建一次：搜索框是固定部分，输入只重绘 #bl-list。
  right.innerHTML = `
    <div class="ma-toolbar">
      <input type="text" id="bl-search" placeholder="搜索群员（昵称 / 群名片 / QQ 号）…" autocomplete="off" aria-label="搜索群员" />
    </div>
    <div id="bl-list"></div>`;
  const searchEl = right.querySelector('#bl-search');
  const listEl = right.querySelector('#bl-list');
  searchEl.addEventListener('input', () => {
    kw = String(searchEl.value || '').trim().toLowerCase();
    renderRight();
  });

  function isBlocked(uid) { return (pending[activeGid] || []).map(String).includes(String(uid)); }
  function isGlobalBlocked(uid) { return pendingGlobal.has(String(uid)); }

  /** 只重绘成员列表（搜索框、状态条都不动）。 */
  function renderRight() {
    if (!listEl) return;
    const filtered = kw
      ? members.filter((m) => `${m.card} ${m.nickname} ${m.userId}`.toLowerCase().includes(kw))
      : members;
    const rows = filtered.map((m) => {
      const label = m.card || m.nickname || m.userId;
      const gb = isGlobalBlocked(m.userId);
      return `<label class="bl-member ${gb ? 'bl-global' : ''}" data-uid="${esc(m.userId)}">
        <input type="checkbox" class="bl-chk" data-uid="${esc(m.userId)}" ${isBlocked(m.userId) ? 'checked' : ''} />
        <span class="bl-name">${esc(label)}</span>
        <span class="muted" style="font-size:11px">${esc(m.userId)}</span>
        <button type="button" class="bl-global-toggle ${gb ? 'on' : ''}" data-uid="${esc(m.userId)}" title="${gb ? '取消全局屏蔽' : '全局屏蔽（所有群+私聊）'}">${gb ? '⊘ 全局' : '⊘'}</button>
      </label>`;
    }).join('');
    listEl.innerHTML = rows || '<div class="empty-hint" style="padding:18px">没有匹配的群员</div>';
    listEl.querySelectorAll('.bl-chk').forEach((chkEl) => {
      chkEl.addEventListener('change', () => {
        const uid = chkEl.dataset.uid;
        const set = new Set((pending[activeGid] || []).map(String));
        if (chkEl.checked) set.add(uid); else set.delete(uid);
        if (set.size) pending[activeGid] = [...set]; else delete pending[activeGid];
        const n = (pending[activeGid] || []).length;
        statusEl.textContent = n ? `当前群已屏蔽 ${n} 人` : '';
      });
    });
    // 全局屏蔽切换（点 ⊘ 按钮）
    listEl.querySelectorAll('.bl-global-toggle').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const uid = String(btn.dataset.uid);
        if (pendingGlobal.has(uid)) pendingGlobal.delete(uid); else pendingGlobal.add(uid);
        globalTouched.add(uid);
        statusEl.textContent = pendingGlobal.size ? `全局屏蔽 ${pendingGlobal.size} 人（所有群+私聊）` : '';
        renderRight();
      });
    });
  }

  /* ── 群成员加载（2026-11-16 审查修复：请求序号 + 群号快照）──────────────
     此前没有序号 / 会话校验：快速从 A 群切到 B 群，A 的 members 响应晚到会覆盖
     members，却仍在 activeGid=B 下渲染 —— 用户看到「B 群显示 A 群成员」，
     据此勾选屏蔽会**改错对象**（比"没加载出来"危险得多）。
     现在请求发出时记下 seq 与 gid，响应回来先比对，迟到的一律丢弃。 */
  async function loadMembers() {
    const seq = ++loadSeq;
    const gid = activeGid;
    membersReady = false;
    members = [];
    kw = '';
    if (searchEl) searchEl.value = '';
    if (listEl) listEl.innerHTML = '<div class="empty-hint" style="padding:18px">正在拉取群成员…</div>';
    try {
      const d = await api(`/api/groups/${gid}/members`);
      if (seq !== loadSeq || gid !== activeGid) return;   // 迟到响应：丢弃
      // 机器人自己列出来也没意义（自己的消息本来就不走这条管道）
      members = (d.members || []).filter((m) => String(m.userId) !== selfId);
      membersReady = true;
      renderRight();
      const n = (pending[activeGid] || []).length;
      statusEl.textContent = n ? `当前群已屏蔽 ${n} 人` : '';
    } catch (e) {
      if (seq !== loadSeq || gid !== activeGid) return;
      if (listEl) listEl.innerHTML = `<div class="empty-hint" style="padding:18px">拉取失败：${esc(e.message)}（机器人连上后才能拿到群成员列表）</div>`;
    }
  }

  const blCancel = overlay.querySelector('#bl-cancel');
  blCancel.addEventListener('click', () => closeModelModal(overlay));
  overlay.querySelector('#bl-save').addEventListener('click', async () => {
    const saveBtn = overlay.querySelector('#bl-save');
    saveBtn.disabled = true;
    // 2026-11-25 修（P2）：保存期间禁止取消/×/Esc 关闭。原实现本地配置已经落盘，
    //   云端名单还在途；用户此时关窗会看不到"云端更新失败"，且弹窗状态与实际不符。
    overlay.__blockClose = true;
    try { if (blCancel) blCancel.disabled = true; } catch { /* ignore */ }
    statusEl.textContent = '保存中…';
    try {
      // 群级屏蔽仍保存在本机；全局名单改走云端共享接口。
      const localData = await api('/api/config', {
        method: 'POST',
        body: JSON.stringify({ blocklist: { __replace__: pending } })
      });
      state.config = localData.config;
      const cloud = await api('/api/community/blocklist', {
        method: 'POST',
        body: JSON.stringify({ ids: [...pendingGlobal], mode: 'replace' }),
        timeoutMs: 15000
      });
      if (!cloud.ok) throw new Error(cloud.error || '云端名单更新失败');
      if (cloud.warning) qaAlert(`注意：${cloud.warning}`);
      overlay.__blockClose = false;   // 允许 closeModelModal 真正关闭
      closeModelModal(overlay);
    } catch (e) {
      statusEl.textContent = `保存失败：${e.message}`;
      saveBtn.disabled = false;
    } finally {
      overlay.__blockClose = false;
      try { if (blCancel) blCancel.disabled = false; } catch { /* ignore */ }
      // 2026-11-25 修（P2）：保存期间用户按 Esc/× 想关窗，被 __blockClose 挡下后
      // requestClose 记了 __closeRequested。这里保存已收尾，兑现那次关闭请求 ——
      // 避免弹窗卡在"关不掉"的状态（closeModelModal 自带 _closingDone 幂等守卫，
      // 成功分支已主动关过的话这里再调用是安全的空操作）。
      if (overlay.__closeRequested) {
        overlay.__closeRequested = false;
        closeModelModal(overlay);
      }
    }
  });

  renderLeft();
  loadMembers();
}

// ── 意见收集 ──
const FB_DRAFT_KEY = 'qqa-feedback-draft';

/** 读草稿（昵称/正文/图片 dataURL 列表）。 */
function fbLoadDraft() {
  try {
    const d = JSON.parse(localStorage.getItem(FB_DRAFT_KEY) || '{}');
    return {
      nickname: String(d.nickname || ''),
      text: String(d.text || ''),
      images: Array.isArray(d.images) ? d.images.slice(0, 9) : []
    };
  } catch { return { nickname: '', text: '', images: [] }; }
}

/** 2026-12-04（第二批 C6）：是否存在可见的未提交草稿。 */
function fbHasDraft(draft) {
  return !!(draft && (draft.text.trim() || draft.nickname.trim() || draft.images.length));
}

/** 2026-12-04（第二批 C6）：清空草稿并同步清掉表单（供"清空重填"按钮调用）。 */
function fbClearDraft(overlay) {
  try { localStorage.removeItem(FB_DRAFT_KEY); } catch { /* 隐私模式下 localStorage 不可用 */ }
  if (!overlay) return;
  const nick = overlay.querySelector('#fb-nickname');
  const text = overlay.querySelector('#fb-text');
  if (nick) nick.value = '';
  if (text) text.value = '';
  const st = overlay.__fbState;
  if (st && Array.isArray(st.images)) st.images.length = 0;
  // 同步图片缩略图与计数，否则正文清了、图还在界面上，用户以为没清干净
  const imgs = overlay.querySelector('#fb-imgs');
  if (imgs) imgs.innerHTML = '';
  const cnt = overlay.querySelector('#fb-img-count');
  if (cnt) cnt.textContent = '0';
  const note = overlay.querySelector('#fb-draft-note');
  if (note) note.hidden = true;
}

/** 图片压缩：最大边 1200px、JPEG 0.75 —— 够看清，又不会把 localStorage 塞爆。 */
function fbCompressImage(file) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(img.src);
      const max = 1200;
      let { width: w, height: h } = img;
      if (w > max || h > max) {
        const r = Math.min(max / w, max / h);
        w = Math.round(w * r); h = Math.round(h * r);
      }
      const cv = document.createElement('canvas');
      cv.width = w; cv.height = h;
      cv.getContext('2d').drawImage(img, 0, 0, w, h);
      resolve(cv.toDataURL('image/jpeg', 0.75));
    };
    img.onerror = () => { URL.revokeObjectURL(img.src); reject(new Error('图片读取失败')); };
    img.src = URL.createObjectURL(file);
  });
}

function openFeedbackModal() {
  const draft = fbLoadDraft();
  const state2 = { images: draft.images.slice() };   // 弹窗内的图片列表（dataURL）

  const overlay = modelModalShell({
    head: '意见收集',
    closeOnBackdrop: false,   // 编辑型：点外部不关闭，防误触丢内容
    body: `
      <div id="fb-form">
        <!-- 2026-12-04（第二批 C6）：草稿自动回填要"看得见"。原实现静默回填上次
             内容，用户以为「取消」就没了，下次打开两步就能把旧意见重复公开发布。
             这里明确提示并提供一键清空。 -->
        <div id="fb-draft-note" class="forge-error" ${fbHasDraft(draft) ? '' : 'hidden'} style="flex-shrink:0">
          ℹ️ 已恢复上次未提交的内容。<button type="button" class="btn btn-small" id="fb-draft-clear" style="margin-left:8px">清空重填</button>
        </div>
        <div class="hint" style="flex-shrink:0">
          昵称和意见会上传到作者的服务器（kondius.cn/qq-agent/comments 公开展示）。
          内容实时保存在本机，误点弹窗外面也不会丢。
        </div>
        <div class="field"><label>昵称</label>
          <input type="text" id="fb-nickname" maxlength="32" placeholder="怎么称呼你" value="${esc(draft.nickname)}" /></div>
        <div class="field"><label>意见 / 建议</label>
          <textarea id="fb-text" rows="6" maxlength="5000" placeholder="哪里好用、哪里难用、想要什么功能…">${esc(draft.text)}</textarea></div>
        <div class="field"><label>附图（最多 9 张，自动压缩）</label>
          <!-- 原生 <input type=file> 的"选择文件"按钮是系统样式，与 UI 割裂：
               隐藏本体，用统一的 .btn 风格 label 触发 -->
          <!-- 2026-11-16 审查修复：原先 display:none 让键盘用户无法选图。
               改用 visually-hidden（裁到 1px 但保留可聚焦）：原生 file input 聚焦后
               Enter/Space 会打开选图框；下方 CSS 让聚焦态在 label 上显示焦点环。 -->
          <input type="file" id="fb-file" accept="image/*" multiple aria-label="添加附图"
                 style="position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap;border:0" />
          <label for="fb-file" class="btn btn-small" id="fb-file-btn" role="button" tabindex="0" style="cursor:pointer">＋ 添加图片（<span id="fb-img-count">${state2.images.length}</span>/9）</label>
          <div class="fb-imgs" id="fb-imgs"></div>
        </div>
        <div id="fb-hint" class="muted" style="font-size:12px"></div>
      </div>
      <div id="fb-confirm" style="display:none">
        <div class="hint">请确认上传内容：</div>
        <div id="fb-summary" style="white-space:pre-wrap;font-size:13px;max-height:300px;overflow-y:auto"></div>
        <div id="fb-confirm-hint" class="muted" style="font-size:12px;margin-top:8px"></div>
      </div>`,
    foot: `
      <button class="btn" id="fb-cancel">取消</button>
      <button class="btn btn-primary" id="fb-next">下一步</button>
      <button class="btn hidden" id="fb-back">返回修改</button>
      <button class="btn btn-primary hidden" id="fb-submit">确认上传</button>`
  });

  // 退出通用未保存守卫：本弹窗已把昵称/意见/附图实时存进 localStorage（300ms 防抖），
  // 上方提示文案也写了"误点弹窗外面也不会丢"——再弹"丢弃确认"会与承诺矛盾，
  // 且草稿本来就不会丢。交给 _noDirtyGuard 跳过 modelModalShell 的通用守卫。
  overlay._noDirtyGuard = true;

  const $q = (sel) => overlay.querySelector(sel);
  const formEl = $q('#fb-form'), confirmEl = $q('#fb-confirm');
  const nextBtn = $q('#fb-next'), backBtn = $q('#fb-back'), submitBtn = $q('#fb-submit');

  // 2026-12-04（第二批 C6）：暴露 state2 供 fbClearDraft 清空图片列表；
  // 清空按钮直接从 localStorage 移除草稿并复位表单，用户重新填写后再提交。
  overlay.__fbState = state2;
  const draftClear = $q('#fb-draft-clear');
  if (draftClear) draftClear.addEventListener('click', () => fbClearDraft(overlay));

  // ── 草稿实时保存（300ms 防抖）──
  let saveTimer = null;
  const saveDraft = () => {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      try {
        localStorage.setItem(FB_DRAFT_KEY, JSON.stringify({
          nickname: $q('#fb-nickname').value,
          text: $q('#fb-text').value,
          images: state2.images
        }));
      } catch { /* 图片太多塞不下时至少保住文字 */ 
        try {
          localStorage.setItem(FB_DRAFT_KEY, JSON.stringify({
            nickname: $q('#fb-nickname').value, text: $q('#fb-text').value, images: []
          }));
        } catch { /* 放弃 */ }
      }
    }, 300);
  };
  $q('#fb-nickname').addEventListener('input', saveDraft);
  $q('#fb-text').addEventListener('input', saveDraft);

  // ── 图片九宫格 ──
  // 2026-11-19 修（首轮 P3）：state2.images 正常路径来自 canvas.toDataURL
  // （安全 base64），但**草稿恢复**时来自 localStorage，只做 slice(0,9) 未校验
  // 格式 —— 篡改本地存储可让 `src="${d}"` 逃逸属性（内联事件被 CSP 拦、利用
  // 受限，属防御性缺口）。渲染前只放行 data:image/ 与 http(s) 两类，其余丢弃。
  const fbImgSrcOk = (d) => /^data:image\//.test(d) || /^https?:\/\//i.test(d);
  function renderImgs() {
    const cnt = $q('#fb-img-count');
    const imgs = state2.images.filter(fbImgSrcOk);
    if (imgs.length !== state2.images.length) {
      state2.images = imgs;
      saveDraft();
    }
    if (cnt) cnt.textContent = state2.images.length;
    $q('#fb-imgs').innerHTML = state2.images.map((d, i) => `
      <div class="fb-img"><img src="${esc(d)}" alt="附图${i + 1}" />
        <button class="fb-img-del" type="button" data-i="${i}" aria-label="移除这张图片" title="移除">×</button></div>`).join('');
    $q('#fb-imgs').querySelectorAll('.fb-img-del').forEach((el) => {
      el.addEventListener('click', () => {
        state2.images.splice(Number(el.dataset.i), 1);
        renderImgs();
        saveDraft();
      });
    });
  }
  renderImgs();

  // 2026-11-16 审查修复：label 补角色/焦点后，键盘按 Enter/Space 触发原生选图框。
  $q('#fb-file-btn').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ' || e.key === 'Spacebar') {
      e.preventDefault();
      $q('#fb-file').click();
    }
  });

  // 2026-11-16 审查修复：选图并发闸。清空 input.value 后用户可以在上一批
  // **还在压缩**（await 交错）时再选一批，两个 change 循环各自判断
  // `images.length >= 9` —— 都在对方 push 之前通过检查，最终会超过 9 张。
  // 用互斥标志把两批串起来：压缩期间再选图直接提示，不再并行。
  let compressing = false;
  $q('#fb-file').addEventListener('change', async (e) => {
    const hint = $q('#fb-hint');
    const files = [...(e.target.files || [])];
    e.target.value = '';
    if (!files.length) return;
    if (compressing) { hint.textContent = '上一批图片还在处理，稍等一下再选'; return; }
    compressing = true;
    try {
      for (const f of files) {
        if (state2.images.length >= 9) { hint.textContent = '最多 9 张，超出的已忽略'; break; }
        try {
          state2.images.push(await fbCompressImage(f));
        } catch (err) { hint.textContent = String(err.message || err); }
      }
    } finally {
      compressing = false;
    }
    renderImgs();
    saveDraft();
  });

  // ── 步骤切换 ──
  $q('#fb-cancel').addEventListener('click', () => closeModelModal(overlay));
  nextBtn.addEventListener('click', () => {
    const nickname = $q('#fb-nickname').value.trim();
    const text = $q('#fb-text').value.trim();
    if (!nickname) { $q('#fb-hint').textContent = '先填个昵称'; return; }
    if (!text) { $q('#fb-hint').textContent = '意见还没写'; return; }
    saveDraft();
    $q('#fb-summary').textContent =
      `昵称：${nickname}\n\n${text}\n\n附图：${state2.images.length} 张`;
    formEl.style.display = 'none';
    confirmEl.style.display = '';
    nextBtn.classList.add('hidden');
    backBtn.classList.remove('hidden');
    submitBtn.classList.remove('hidden');
  });
  backBtn.addEventListener('click', () => {
    formEl.style.display = '';
    confirmEl.style.display = 'none';
    nextBtn.classList.remove('hidden');
    backBtn.classList.add('hidden');
    submitBtn.classList.add('hidden');
  });

  // ── 上传 ──
  submitBtn.addEventListener('click', async () => {
    const hint = $q('#fb-confirm-hint');
    hint.textContent = '请完成人机验证…';
    submitBtn.disabled = true;
    let captchaVerifyParam;
    try {
      captchaVerifyParam = await window.__qqaCaptcha.verify();
    } catch (e) {
      hint.textContent = `人机验证未通过：${e?.message || e}（内容已保存在本机，可稍后再试）`;
      submitBtn.disabled = false;
      return;
    }
    // 2026-11-23 修（P2）：验证码等待期间用户可能已经关掉弹窗。旧代码继续上传，
    // 还会对已移除的 overlay 调 closeModelModal 并弹“已上传”。关掉就彻底停手。
    if (overlay._closingDone || !overlay.isConnected) return;
    // 2026-11-25 修（P2）：上传期间冻结"返回修改"。请求体在这一刻已经序列化，
    // 用户回退改字/删图不会进请求，成功后草稿却被清掉 —— 静默丢内容。
    const payload = {
      nickname: $q('#fb-nickname').value.trim(),
      text: $q('#fb-text').value.trim(),
      images: Array.isArray(state2.images) ? state2.images.slice() : []
    };
    backBtn.disabled = true;
    const ac = new AbortController();
    overlay.__onClose = () => { try { ac.abort(new Error('窗口已关闭')); } catch { /* ignore */ } };
    hint.textContent = '上传中…';
    try {
      const res = await fetch(`${COMMUNITY_API}/comment`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...payload, captchaVerifyParam }),
        signal: ac.signal
      });
      const data = await res.json().catch(() => ({}));
      // 关窗/取消：请求已中止或结果已无意义。不删草稿、不弹成功。
      if (ac.signal.aborted || overlay._closingDone || !overlay.isConnected) return;
      if (!res.ok || data.ok !== true) throw new Error(data.error || httpStatusText(res.status));
      localStorage.removeItem(FB_DRAFT_KEY);   // 上传成功才清草稿
      overlay.__onClose = null;
      closeModelModal(overlay);
      showUploadToast('意见已上传，感谢反馈！', 'https://kondius.cn/qq-agent/comments');
    } catch (err) {
      if (ac.signal.aborted || overlay._closingDone || !overlay.isConnected) return;
      hint.textContent = `上传失败：${err.message}（内容已保存在本机，可稍后再试）`;
      submitBtn.disabled = false;
      backBtn.disabled = false;
    } finally {
      overlay.__onClose = null;
      if (overlay.isConnected) backBtn.disabled = false;
    }
  });
}

// ── 打开社区版项目主页 ──
// 社区版（洛版）的发布与下载都在 GitHub；kondius.cn/qq-agent 是官方版官网，
// 不能把用户导向那里，否则会下到不配套的官方版安装包。
// Electron 里 window.open 会被 main.js 的 setWindowOpenHandler 转给系统默认浏览器；
// 开发模式（纯浏览器）则正常开新标签页。
function openSite() {
  window.open('https://github.com/Mashiroxun/Chat-Agent', '_blank', 'noopener');
}

// ── 自动检查更新 ──
// 节奏：启动时一次 + 之后每小时一次（version.json 作者手动改，这个频率足够）。
// 有更新 → 弹浮窗引导下载；用户手动关掉浮窗 → 本次启动内不再弹（重启恢复）。
// 但只要检测到新版，设置侧栏「桌面端」右侧就一直挂红点，直到版本追平。
let updateAvailable = false;
let updateToastDismissed = false;   // 本次启动内用户关过更新浮窗

function renderUpdateDot() {
  // 侧栏菜单每次重渲染都会重建（菜单 HTML 里已按 updateAvailable 画了点）；
  // 这里兜底处理"侧栏已渲染完、检测结果刚到"的情况。
  const item = document.querySelector('.settings-menu-item[data-section="app"]');
  if (!item) return;
  let dot = item.querySelector('.update-dot');
  if (updateAvailable && !dot) {
    dot = document.createElement('span');
    dot.className = 'update-dot';
    item.appendChild(dot);
  } else if (!updateAvailable && dot) {
    dot.remove();
  }
  // 桌面端页签的版本文案同步：有新版时"检查线上是否有新版本"→"发现新版本"
  const st = document.getElementById('update-status-text');
  if (st) {
    st.innerHTML = updateAvailable ? '<b style="color:var(--orange)">；发现新版本</b>' : '；检查线上是否有新版本';
  }
}

async function runUpdateCheck({ manual = false } = {}) {
  try {
    // 手动检查带 ?fresh=1：更新源（jsDelivr @main）有约 12 小时 CDN 缓存，
    // 不带这个参数的话，发版后半天内点「检查更新」都只会看到"已是最新"。
    // 自动检查（启动 + 每小时）不带：走缓存更快，也避免频繁回源。
    const data = await api(manual ? '/api/update-check?fresh=1' : '/api/update-check');
    if (!data?.ok) return data;   // 网络/服务器错误原样返回，手动检查要显示原因
    updateLatest = data;
    updateAvailable = !!data.hasUpdate;
    renderUpdateDot();
    // 自动检查弹浮窗；本次启动内被用户关过就不再弹（手动点「检查更新」除外）
    if (updateAvailable && (!updateToastDismissed || manual)) {
      // 2026-12-06（P3）：每小时自动检查时，同一版本的浮窗可能还开着。
      // showUploadToast 会先 remove 旧 toast 再重建（且不调用旧 onClose），
      // 表现就是浮窗每小时闪一下。同版本已存在时直接复用，不重建。
      const latest = String(data.latest ?? '');
      const alreadyShown = !!latest && Array.from(document.querySelectorAll('.upload-toast'))
        .some((el) => el.dataset.updateVersion === latest);
      if (!alreadyShown) {
        const toast = showUploadToast(
          `发现新版本 v${data.latest}（当前 v${data.current}）`,
          data.url,
          { onClose: () => { updateToastDismissed = true; } }
        );
        if (toast && latest) {
          try { toast.dataset.updateVersion = latest; } catch { /* ignore */ }
        }
      }
    }
    return data;
  } catch { return null; }
}
let updateLatest = null;

// ── 金句上传 ──
state.quoteMode = false;
state.quoteSelected = new Set();   // 当前存档会话里勾选的消息 id（m.id）

/** 进入/退出勾选模式时切换顶栏按钮形态。 */
function syncQuoteButtons() {
  const qb = $('#quote-btn'), qc = $('#quote-confirm-btn');
  if (!qb || !qc) return;
  if (state.quoteMode) {
    qb.textContent = '取消';
    qc.classList.remove('hidden');
  } else {
    qb.textContent = '金句上传';
    qc.classList.add('hidden');
  }
}

function enterQuoteMode() {
  state.quoteMode = true;
  state.quoteSelected = new Set();
  // 2026-11-16 审查修复（问题3）：勾选模式与全屏页**互斥**。
  // 全屏页 .bigpage 的层级高于顶栏，一旦它开着，顶栏上唯一能提交的
  // #quote-confirm-btn 既点不到、也 Tab 不到 —— 用户勾完金句走进死路，
  // 只能自己想明白"要先关掉那个全屏页"。
  // 进入勾选模式时先把全屏页收掉（closeBigPage 是 14-chrome.js 的私有函数，
  // 那边已挂到 window 上）；同时 openBigPage 里加了反向守卫，两条流程不会叠加。
  try {
    const bp = document.getElementById('bigpage');
    if (bp && !bp.hidden) window.closeBigPage?.();
  } catch { /* 全屏页模块没加载时忽略 */ }
  syncQuoteButtons();
  switchTab('chats');
  if (state.currentChatKey) {
    // 2026-11-23 修（P2）：原来调 renderChatMessages() 会把分页重置为第一页并
    //   整块重建（scrollTop 归零）。用户刚往下翻了几页找金句，一进勾选模式就
    //   弹回顶部。这里只重建 tbody 并保留 chatMsgLimit / 滚动位置。
    const box = $('#chat-detail');
    const keepTop = box ? box.scrollTop : 0;
    if ($('#chat-msg-body')) {
      updateChatMessagesBody(false);
      if (box) box.scrollTop = keepTop;
    } else {
      renderChatMessages();
    }
  }
}

function exitQuoteMode() {
  if (!state.quoteMode) return;
  state.quoteMode = false;
  state.quoteSelected = new Set();
  syncQuoteButtons();
  if (state.tab === 'chats' && state.currentChatKey) updateChatMessagesBody(true);
}

/** 勾选模式下的确认：二次确认框 + 昵称。 */
function openQuoteConfirmModal() {
  const all = state.chatMessages || [];
  const picked = all.filter((m) => state.quoteSelected.has(m.id))
    .sort((a, b) => (Number(a.ts) || 0) - (Number(b.ts) || 0));   // 按时间正序，读起来才是对话
  if (!picked.length) { showNoticeModal('金句上传', '还没有勾选任何消息。先在存档列表里勾几段对话吧。'); return; }
  const botCount = picked.filter((m) => m.self).length;
  if (!botCount) {
    showNoticeModal('金句上传', '勾选的消息里必须包含至少一条机器人发送的消息 —— 金句墙收的是机器人的发言。');
    return;
  }
  // 2026-12-06（P2）：图片也是上传内容（取到 dataUrl 时是原图），确认页必须说明。
  const mediaCount = picked.reduce((n, m) => n + (Array.isArray(m.media)
    ? m.media.filter((x) => x && (x.url || x.file)).length : 0), 0);

  const key = state.currentChatKey || '';
  const chatName = formatChatTitle(key, chatNameOf(key));
  const lastNickname = localStorage.getItem('qqa-quote-nickname') || '';

  const overlay = modelModalShell({
    head: '确认上传金句',
    body: `
      <div class="hint">将上传 ${picked.length} 条消息（含机器人 ${botCount} 条），
        来自「${esc(chatName)}」，公开展示在 kondius.cn/qq-agent/holyshits。</div>
      ${mediaCount ? `<div class="hint" style="color:var(--orange)">⚠️ 同时会公开上传这 ${mediaCount} 张消息图片（取到本地缓存时是原图），不只是文字。</div>` : ''}
      <div class="field"><label>昵称（收录人）</label>
        <input type="text" id="q-nickname" maxlength="32" placeholder="怎么称呼你" value="${esc(lastNickname)}" /></div>
      <div style="max-height:320px;overflow-y:auto;border:none;border-radius:10px;padding:10px;font-size:12.5px;box-shadow:var(--press-sm)">
        ${picked.map((m) => {
          const nMedia = Array.isArray(m.media) ? m.media.filter((x) => x && (x.url || x.file)).length : 0;
          return `<div style="margin-bottom:8px">
          <span class="muted">${esc(m.self ? '🤖 ' : '')}${esc(m.senderName || '?')}：</span>${esc(clipChars(m.text, 200))}${nMedia ? `<span class="muted">（含 ${nMedia} 张图）</span>` : ''}
        </div>`;
        }).join('')}
      </div>
      <div id="q-hint" class="muted" style="font-size:12px"></div>`,
    foot: `<button class="btn" id="q-cancel">取消</button>
           <button class="btn btn-primary" id="q-submit">确认上传</button>`
  });

  overlay.querySelector('#q-cancel').addEventListener('click', () => closeModelModal(overlay));
  overlay.querySelector('#q-submit').addEventListener('click', async () => {
    const nickname = overlay.querySelector('#q-nickname').value.trim();
    const hint = overlay.querySelector('#q-hint');
    if (!nickname) { hint.textContent = '先填个昵称'; return; }
    overlay.querySelector('#q-submit').disabled = true;
    let uploadAc = null;
    try {
      // ── 先取图：QQ 图床 URL 会过期（老消息全网 400），
      //    让本地后端走 OneBot get_image 从 NapCat 缓存里把原图读出来转 dataURL，
      //      随消息一起上传 —— 服务器不再依赖 URL 时效。
      const mediaItems = [];
      const mediaOwner = [];    // 每个 item 属于哪条消息
      const mediaSlot = [];     // 每个 item 是这条消息里**第几张**（保持原顺序）
      for (const m of picked) {
        let slot = 0;
        for (const x of (Array.isArray(m.media) ? m.media : [])) {
          if (x && (x.url || x.file)) {
            mediaItems.push({ file: x.file || '', url: x.url || '' });
            mediaOwner.push(m);
            mediaSlot.push(slot++);
          }
        }
      }
      // message -> 按媒体下标对齐的数据（失败项留空，不能把后面的图前移）
      const dataUrls = new Map();
      if (mediaItems.length) {
        hint.textContent = `正在从本地缓存取图（${mediaItems.length} 张）…`;
        try {
          const r = await api('/api/media-data', {
            method: 'POST', body: JSON.stringify({ items: mediaItems })
          });
          (r.results || []).forEach((res, i) => {
            if (!res?.dataUrl) return;
            const m = mediaOwner[i];
            if (!m) return;
            if (!dataUrls.has(m)) dataUrls.set(m, []);
            dataUrls.get(m)[mediaSlot[i]] = res.dataUrl;
          });
          hint.textContent = `取到 ${[...dataUrls.values()].flat().length}/${mediaItems.length} 张图，上传中…`;
        } catch { hint.textContent = '取图失败（按无图上传），上传中…'; }
      } else {
        hint.textContent = '上传中…';
      }
      // 2026-11-25 修（P3）：取图后、弹人机验证前再判一次活。用户可能在取图
      //   期间关窗；原实现会对着已关闭的窗口凭空弹滑块，白做一次验证。
      if (overlay._closingDone || !overlay.isConnected) return;
      // ── 人机验证（2026-10-17）：kondius.cn 上传端点强制校验 captchaVerifyParam，
      //    缺失一律 403「请先完成人机验证」。弹滑块通过后把 param 带上。
      hint.textContent = '请完成人机验证…';
      let captchaVerifyParam;
      try {
        captchaVerifyParam = await window.__qqaCaptcha.verify();
      } catch (e) {
        hint.textContent = `人机验证未通过：${e?.message || e}`;
        overlay.querySelector('#q-submit').disabled = false;
        return;
      }
      // 2026-11-23 修（P2）：验证码期间关窗（×/Esc/取消）后不要继续上传。
      if (overlay._closingDone || !overlay.isConnected) return;
      hint.textContent = '上传中…';
      // 2026-11-25 修（P1）：上传请求可中止。关窗后不再让请求跑完并静默提交，
      //   否则用户以为取消了，金句墙却多一条 / 意见草稿被删。
      const ac = new AbortController();
      uploadAc = ac;
      overlay.__onClose = () => { try { ac.abort(new Error('窗口已关闭')); } catch { /* ignore */ } };
      const res = await fetch(`${COMMUNITY_API}/holyshits`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        signal: ac.signal,
        body: JSON.stringify({
          nickname,
          captchaVerifyParam,
          // 不传 chatKey / chatName：金句墙只展示时间和收录人，群信息不出本机
          messages: picked.map((m) => {
            const dus = dataUrls.get(m) || [];
            let slot = 0;
            return {
              ts: m.ts, senderName: m.senderName, text: m.text,
              self: !!m.self,
              media: (Array.isArray(m.media) ? m.media : [])
                .filter((x) => x && (x.url || x.file))
                .map((x) => {
                  const du = dus[slot++];
                  // 2026-11-27 BUGHUNT-Y3 BUG-3：本机媒体 file 常是
                  // C:/Users/.../NapCat/cache/xxx.jpg 这样的绝对路径，原样发往公开
                  // 服务器会泄露用户目录结构与昵称。有 dataUrl 时根本不需要 file；
                  // 没有时只传文件名（basename），绝不传路径。
                  const safeFile = x.file ? String(x.file).split(/[\\/]/).pop() : '';
                  return {
                    kind: 'image',
                    url: x.url || '',
                    file: du ? '' : safeFile,
                    // 取到就带上（服务器直接落盘）；取不到服务器再尝试 URL 下载。
                    // 用**原媒体下标**回填：前一张失败时，后一张不能顶到它的位置。
                    ...(du ? { dataUrl: du } : {})
                  };
                })
            };
          })
        })
      });
      const data = await res.json().catch(() => ({}));
      if (uploadAc?.signal.aborted || overlay._closingDone || !overlay.isConnected) return;
      if (!res.ok || data.ok !== true) throw new Error(data.error || httpStatusText(res.status));
      localStorage.setItem('qqa-quote-nickname', nickname);
      overlay.__onClose = null;
      closeModelModal(overlay);
      exitQuoteMode();
      showUploadToast('金句已收录！', 'https://kondius.cn/qq-agent/holyshits');
    } catch (err) {
      if (uploadAc?.signal.aborted || overlay._closingDone || !overlay.isConnected) return;
      hint.textContent = `上传失败：${err.message}`;
      overlay.querySelector('#q-submit').disabled = false;
    } finally {
      overlay.__onClose = null;
      uploadAc = null;
    }
  });
}

// 顶栏按钮绑定
$('#feedback-btn')?.addEventListener('click', () => openFeedbackModal());
$('#open-site-btn')?.addEventListener('click', () => openSite());
$('#skill-market-btn')?.addEventListener('click', () => window.open('https://www.kondius.cn/qq-agent/skill-market/', '_blank', 'noopener'));
$('#plugin-market-btn')?.addEventListener('click', () => window.open('https://www.kondius.cn/qq-agent/plugin-market/', '_blank', 'noopener'));
$('#persona-plaza-btn')?.addEventListener('click', () => window.open('https://www.kondius.cn/qq-agent/persona-plaza/', '_blank', 'noopener'));
// 官方Q群按钮与群二维码已移除（2026-10-07 打包发布时按用户要求删除：
// 群号与二维码属个人信息，不随包分发）。对应 #qq-group-btn 也已在 index.html 移除。
$('#quote-btn')?.addEventListener('click', () => {
  if (state.quoteMode) exitQuoteMode(); else enterQuoteMode();
});
$('#quote-confirm-btn')?.addEventListener('click', () => openQuoteConfirmModal());

// 会话列表「清空」：清空全部已结束的会话记录（保留运行中/等待中的）
$('#session-clear-btn')?.addEventListener('click', async () => {
  const total = (state.sessions || []).length;
  const running = (state.sessions || []).filter((s) => s.status === 'running' || s.status === 'waiting').length;
  // ⚠️（2026-10-10 r86 修 P2）破坏性 → danger:true
  // ⚠️（2026-10-17 N8）文案修正：原文写"不影响用量统计的历史数据"，
  //    但当时 `data/usage-ledger/` 与 `usage-archived-days.json` 都不存在 ——
  //    那句话在**当时是假的**：会话文件一删，用量页的历史按天数据就只能靠
  //    已生成的日快照活着，没生成快照的日子直接归零。
  //    现在服务端已在 clearFinished() 里补了"删文件前先归档进账本"（见 sessions.js），
  //    按天汇总真的能保住了；但**逐次调用明细**（下钻到模型/时刻）随会话文件一起消失，
  //    所以文案改成如实说明这个残余损失，不再笼统地说"不影响"。
  if (!await qaConfirm({
    danger: true,
    confirmText: '清空已结束',
    message: `确定清空全部已结束的会话记录？\n\n共 ${total} 条，其中 ${running} 条运行中/等待中会保留。\n用量页的按天汇总会保留（删除前先归档进用量账本），但这批会话的逐次调用明细（模型 / 时刻下钻）会一并消失。\n此操作不可恢复。`
  })) return;
  try {
    const r = await api('/api/sessions/clear-finished', { method: 'POST' });
    // ⚠️ 2026-11-20 修（P2）：只在"当前选中的会话确实会被清掉 / 本来没选中"时
    // 才清空选中态。清空在途期间用户可能已经点开一条**运行中**的会话 ——
    // 那条不会被删，选择不该被这次响应覆盖（否则高亮消失、详情停止刷新）。
    const cur = (state.sessions || []).find((s) => s.id === state.currentSessionId);
    const curGone = !cur || (cur.status !== 'running' && cur.status !== 'waiting');
    if (curGone) {
      state.currentSessionId = null;
      state.sessionDetail = null;
      if (typeof lastDetailFp !== 'undefined') lastDetailFp = null;
    }
    // 全屏会话页（15 号）里 #session-detail 装着 #cc-cards 骨架，直写会冲掉它；
    // 紧接着的 loadSessions 会让 15 号自愈重建，这里只处理普通控制台页。
    const detailEl = $('#session-detail');
    if (curGone && detailEl && !detailEl.querySelector('#cc-cards')) {
      detailEl.innerHTML = '<div class="empty-hint">← 选择左侧会话查看完整过程</div>';
    }
    await loadSessions({ quiet: true });
    renderSessionList();
  } catch (e) {
    qaAlert(`清空失败：${e.message}`);
  }
});

// 会话列表「群发」：选若干群/私聊（或全选），发一条同样的消息。
// 走已存在的 /api/chats/:kind_:id/test-send 逐个发送（它会把消息记进存档，
// 与手动测试消息同一口径）；逐个发、逐个报结果，失败不中断后续目标。
let broadcastOpening = false;   // 拉列表期间防连点（异步窗口里弹窗还不存在）
$('#session-broadcast-btn')?.addEventListener('click', async () => {
  // 2026-12-09 晚：这个入口先 await 两个接口才建弹窗，连点会在弹窗出现前
  // 再进一次回调，最后叠出两个遮罩。拉取期间用标志位挡住，建好后由 #bc-targets 兜底。
  if (broadcastOpening || document.querySelector('#bc-targets')) return;
  broadcastOpening = true;
  // 2026-12-10 交互修复：拉取群/好友最长 10s，期间必须给可见加载态。
  // 两个入口（列表头「群发」+ 全屏页快捷操作）都置忙，避免用户以为按钮坏了。
  const broadcastBtn = $('#session-broadcast-btn');
  const broadcastBtnAlt = document.querySelector('[data-cc-act="broadcast"]');
  const setBroadcastBusy = (on) => {
    try { qaBtnBusy(broadcastBtn, on); } catch { /* ignore */ }
    try { qaBtnBusy(broadcastBtnAlt, on); } catch { /* ignore */ }
  };
  setBroadcastBusy(true);
  // 拉取期间用户可能已经关掉「会话选择」页；回来时不能把弹窗凭空盖在主界面上。
  const pageAlive = () => {
    const bp = document.getElementById('bigpage');
    return !!bp && !bp.hidden;
  };
  let groups = [], friends = [];
  try {
    const [g, f] = await Promise.all([
      api('/api/onebot/groups', { timeoutMs: 10000 }),
      api('/api/onebot/friends', { timeoutMs: 10000 })
    ]);
    groups = g.groups || [];
    friends = f.friends || [];
  } catch (e) {
    broadcastOpening = false;
    setBroadcastBusy(false);
    if (pageAlive()) qaAlert(`拉取群/好友列表失败：${e.message}（OneBot 未连接？）`);
    return;
  }
  broadcastOpening = false;
  setBroadcastBusy(false);
  if (!pageAlive()) return;
  if (!groups.length && !friends.length) { qaAlert('没拉到任何群和好友列表'); return; }

  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay';
  // 无障碍（2026-11-16 审查修复）：这个弹窗此前既没有 role/aria-modal，
  // 也没有 Esc、没有焦点陷阱 —— 读屏软件不播报对话框，键盘用户打开后
  // Tab 能跑到背景顶栏，Esc 也关不掉。
  overlay.setAttribute('role', 'dialog');
  overlay.setAttribute('aria-modal', 'true');
  overlay.setAttribute('aria-labelledby', 'bc-title');
  // 2026-12-09 晚：目标行改成和「添加会话 / 白名单选择」同款卡片（头像 + 名称 +
  // 群号/QQ），不再是纯文字 pick-item；真正的勾选值仍在隐藏 checkbox 上。
  const item = (kind, id, name) => {
    const sid = String(id);
    const key = `${kind}:${sid}`;
    const nameStr = String(name || sid);
    const isGroup = kind === 'group';
    let avUrl = '';
    try {
      // 预览模式没有 /api/avatar 后端；私聊头像别去请求，免得 404 触发全局错误提示。
      const isPreview = (typeof state !== 'undefined' && state && state.preview);
      if (typeof qqAvatarUrl === 'function' && !(!isGroup && isPreview)) avUrl = qqAvatarUrl(key, 100);
    } catch { /* 头像只是装饰 */ }
    const fb = (typeof firstGrapheme === 'function') ? firstGrapheme(nameStr, '?') : nameStr.slice(0, 1);
    const av = avUrl
      ? `<span class="bp-av"><img class="av-img" src="${esc(avUrl)}" alt="" loading="lazy" referrerpolicy="no-referrer" /><span class="av-fb" hidden>${esc(fb)}</span></span>`
      : `<span class="bp-av"><span class="av-l">${esc(fb)}</span></span>`;
    return `
      <label class="bp-row bp-add-item pick-card">
        <input type="checkbox" class="pick-ck" value="${esc(key)}" />
        ${av}
        <span class="bp-rl">
          <span class="bp-rt">${esc(nameStr)}</span>
          <span class="bp-ri">${isGroup ? '群号 ' : 'QQ '}${esc(sid)}</span>
        </span>
        <span class="bp-add-mark" aria-hidden="true">✓</span>
      </label>`;
  };
  // 2026-12-09 晚：和「添加会话」统一 —— 不再把群聊 / 私聊混在一张长列表里，
  // 用两个按钮切当前目标类型；两份列表都留在 DOM 里，切 tab 即时显示，
  // 勾选跨类型保留（确认阶段仍按全部已勾选目标发送）。
  const startKind = groups.length ? 'group' : 'private';
  overlay.innerHTML = `
    <div class="modal" style="width:560px">
      <div class="modal-head" id="bc-title">群发消息（勾选目标后发送）</div>
      <div class="seg seg--full" id="bc-kind" role="group" aria-label="目标类型" style="margin-bottom:8px">
        <button type="button" data-bc-kind="group" class="${startKind === 'group' ? 'on' : ''}" aria-pressed="${startKind === 'group'}"${groups.length ? '' : ' disabled'}>群聊（${groups.length}）</button>
        <button type="button" data-bc-kind="private" class="${startKind === 'private' ? 'on' : ''}" aria-pressed="${startKind === 'private'}"${friends.length ? '' : ' disabled'}>私聊（${friends.length}）</button>
      </div>
      <div class="pick-tools" id="bc-bulk">
        <button class="btn btn-small" id="bc-all">全选本类</button>
        <button class="btn btn-small" id="bc-none">全不选</button>
        <span class="muted" id="bc-picked" style="margin-left:auto;align-self:center;font-size:12px">已选 0 个</span>
      </div>
      <div class="modal-list bp-add-pick-list pick-card-list" id="bc-targets">
        <div class="bc-pane" data-pane="group"${startKind === 'group' ? '' : ' hidden'}>
          ${groups.length ? groups.map((g2) => item('group', g2.id, g2.name)).join('') : '<div class="muted" style="padding:8px">没有群列表</div>'}
        </div>
        <div class="bc-pane" data-pane="private"${startKind === 'private' ? '' : ' hidden'}>
          ${friends.length ? friends.map((f2) => item('private', f2.id, f2.name)).join('') : '<div class="muted" style="padding:8px">没有好友列表</div>'}
        </div>
      </div>
      <!-- 发送结果：逐条列出，可滚动 + 可选中复制（2026-11-16 审查修复）。
           此前只显示"完成：N 成功 / M 失败"并在 1.6 秒后自动移除弹窗 ——
           用户知道"有失败"却看不到是哪个群、为什么，想截图/复制时窗口已经没了。 -->
      <div id="bc-results" hidden
           style="max-height:220px;overflow:auto;user-select:text;-webkit-user-select:text;font-size:12.5px;line-height:1.7;margin-top:8px;white-space:pre-wrap"></div>
      <div class="field" style="margin-top:10px" id="bc-text-field"><label for="bc-text">消息内容（必填）</label>
        <textarea id="bc-text" required aria-required="true" aria-describedby="bc-hint" rows="3" placeholder="要发送的内容（所有勾选目标收到同一条）" style="width:100%"></textarea></div>
      <!-- 2026-12-04（P0-1）：不可逆批量外发的确认视图。默认隐藏，点「发送」先出这一层，
           列出真实目标数与消息全文，用户核对后才能真发。 -->
      <div id="bc-confirm" hidden style="margin-top:10px;padding:10px 12px;border:1px solid var(--warn-line, var(--orange));border-radius:8px;background:var(--warn-bg, transparent)">
        <div style="font-weight:600;margin-bottom:6px">⚠️ 即将向 <span id="bc-confirm-count">0</span> 个目标发送同一条消息</div>
        <div id="bc-confirm-targets" class="muted" style="font-size:12px;line-height:1.6;margin-bottom:6px"></div>
        <div class="muted" style="font-size:12px;margin-bottom:4px">消息全文：</div>
        <div id="bc-confirm-text" style="white-space:pre-wrap;user-select:text;-webkit-user-select:text;font-size:12.5px;line-height:1.6;max-height:120px;overflow:auto"></div>
      </div>
      <div id="bc-hint" class="muted" style="font-size:12px;margin-top:4px" role="status" aria-live="polite"></div>
      <div class="modal-foot">
        <button class="btn" id="bc-cancel">取消</button>
        <button class="btn" id="bc-back" hidden>返回修改</button>
        <button class="btn btn-primary" id="bc-send">发送</button>
        <!-- 发送中的中止通道：与「取消」分开，取消在发送期禁用，此钮专门中止后续循环 -->
        <button class="btn btn-danger" id="bc-stop" hidden>停止发送</button>
      </div>
    </div>`;
  // 记住打开它的那颗按钮，关闭时把焦点还回去（键盘用户关闭后不迷失）
  const prevFocus = document.activeElement;
  document.body.appendChild(overlay);
  // 卡片头像加载失败时显示首字，和添加会话 / 白名单选择一致。
  if (typeof bindArchiveAvatarFallback === 'function') {
    try { bindArchiveAvatarFallback(overlay.querySelector('#bc-targets')); } catch { /* 装饰失败不影响勾选 */ }
  }
  // 手搓遮罩必须显式登记焦点陷阱（自动登记虽然也覆盖 .modal-overlay，
  // 但显式登记让"这个弹窗要管焦点"这件事在代码里说得清楚）
  registerFocusTrap(overlay);
  overlay.setAttribute('tabindex', '-1');
  try { overlay.focus({ preventScroll: true }); } catch { /* ignore */ }

  let sending = false;      // 发送中：禁止遮罩点击 / Esc / 取消键关闭
  let stopSend = false;     // 2026-12-04（P0-1）：用户点「停止发送」后置真，循环在下一个目标前跳出
  let sendAbort = null;     // 2026-12-06：当前逐目标请求的 AbortController（停止时真正中止）
  let confirmStage = false; // 确认阶段：已核对范围、尚未真发
  const closeBroadcast = () => {
    if (sending) return;   // 发送期间任何关闭路径都不生效（停止按钮除外）
    document.removeEventListener('keydown', onEsc, true);
    unregisterFocusTrap(overlay);
    overlay.remove();
    if (prevFocus && typeof prevFocus.focus === 'function' && prevFocus.isConnected) {
      try { prevFocus.focus({ preventScroll: true }); } catch { /* ignore */ }
    }
  };
  const onEsc = (e) => {
    if (e.key !== 'Escape') return;
    e.preventDefault(); e.stopPropagation();
    // 2026-12-04：确认阶段 Esc 先退回编辑，不直接丢掉用户填的内容
    if (confirmStage) { exitConfirm(); return; }
    closeBroadcast();
  };
  // Esc 挂 document 捕获阶段：焦点一旦因故跑出弹窗也还能关
  document.addEventListener('keydown', onEsc, true);

  const boxes = () => [...overlay.querySelectorAll('input[type=checkbox]')];
  const bcKindGroup = overlay.querySelector('#bc-kind');
  const bcKindBtns = [...bcKindGroup.querySelectorAll('button[data-bc-kind]')];
  const bcPanes = [...overlay.querySelectorAll('.bc-pane')];
  const bcPicked = overlay.querySelector('#bc-picked');
  const bcTargets = overlay.querySelector('#bc-targets');
  const bcScroll = { group: 0, private: 0 };   // 各 tab 各自记住滚动位置
  const activePane = () => overlay.querySelector('.bc-pane:not([hidden])');
  const activeBoxes = () => [...(activePane()?.querySelectorAll('input[type=checkbox]') || [])];
  const syncPicked = () => {
    overlay.querySelectorAll('.pick-card').forEach((row) => {
      const ck = row.querySelector('.pick-ck');
      row.classList.toggle('on', !!(ck && ck.checked));
    });
    if (bcPicked) bcPicked.textContent = '已选 ' + boxes().filter((b) => b.checked).length + ' 个';
  };
  const setBcKind = (next) => {
    const cur = activePane()?.dataset.pane;
    if (cur && bcTargets) bcScroll[cur] = bcTargets.scrollTop;
    bcKindBtns.forEach((b) => {
      const on = b.dataset.bcKind === next;
      b.classList.toggle('on', on);
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
    bcPanes.forEach((p) => { p.hidden = p.dataset.pane !== next; });
    // 两个 tab 共用外层滚动容器：不恢复各自位置的话，群聊滚到一半切私聊，
    // 私聊会从中间开始，前几行被藏掉。
    if (bcTargets) bcTargets.scrollTop = bcScroll[next] || 0;
  };
  bcKindGroup.addEventListener('click', (e) => {
    const b = e.target.closest && e.target.closest('button[data-bc-kind]');
    if (!b || b.disabled) return;
    setBcKind(b.dataset.bcKind);
  });
  overlay.querySelector('#bc-targets').addEventListener('change', syncPicked);
  syncPicked();
  const rowName = (b) => {
    const row = b.closest('.pick-card, .pick-item');
    const el = row?.querySelector('.bp-rt') || row?.querySelector('span');
    return el ? el.textContent.trim() : b.value;
  };
  const selectedNames = () => boxes().filter((b) => b.checked).map((b) => ({
    key: b.value,
    name: rowName(b)
  }));

  // ── 2026-12-04（P0-1）：确认阶段 ↔ 编辑阶段 ──────────────────────────────
  const confirmBox = overlay.querySelector('#bc-confirm');
  const backBtn = overlay.querySelector('#bc-back');
  const sendBtn = overlay.querySelector('#bc-send');
  const cancelBtn = overlay.querySelector('#bc-cancel');
  const stopBtn = overlay.querySelector('#bc-stop');
  const nameOf = (key) => {
    const b = boxes().find((x) => x.value === key);
    return b ? rowName(b) : key;
  };
  const enterConfirm = (picked, text) => {
    confirmStage = true;
    overlay.querySelector('#bc-confirm-count').textContent = String(picked.length);
    const shown = picked.slice(0, 8).map((k) => nameOf(k));
    const more = picked.length > shown.length ? ` …… 另 ${picked.length - shown.length} 个目标` : '';
    overlay.querySelector('#bc-confirm-targets').textContent = shown.join('、') + more;
    overlay.querySelector('#bc-confirm-text').textContent = text;
    confirmBox.hidden = false;
    backBtn.hidden = false;
    sendBtn.textContent = `确认发给 ${picked.length} 个目标`;
    // 确认阶段隐藏/锁定勾选与正文，避免核对内容与真实发送内容不一致
    overlay.querySelector('#bc-bulk').classList.add('hidden');
    overlay.querySelector('#bc-kind').classList.add('hidden');
    const listBox = overlay.querySelector('#bc-targets');
    if (listBox) listBox.classList.add('hidden');
    const textField = overlay.querySelector('#bc-text-field');
    if (textField) textField.classList.add('hidden');
    try { backBtn.focus({ preventScroll: true }); } catch { /* ignore */ }
  };
  const exitConfirm = () => {
    confirmStage = false;
    confirmBox.hidden = true;
    backBtn.hidden = true;
    sendBtn.textContent = '发送';
    overlay.querySelector('#bc-bulk').classList.remove('hidden');
    overlay.querySelector('#bc-kind').classList.remove('hidden');
    const listBox = overlay.querySelector('#bc-targets');
    if (listBox) listBox.classList.remove('hidden');
    const textField = overlay.querySelector('#bc-text-field');
    if (textField) textField.classList.remove('hidden');
    try { sendBtn.focus({ preventScroll: true }); } catch { /* ignore */ }
  };
  backBtn.addEventListener('click', exitConfirm);
  cancelBtn.addEventListener('click', () => closeBroadcast());
  // 发送中点遮罩**不再**关窗 —— 旧代码点掉之后循环还在继续操作已移除的节点
  overlay.addEventListener('click', (e) => { if (e.target === overlay && !confirmStage) closeBroadcast(); });
  // 「全选本类」只作用于当前 tab；「全不选」清掉群 + 私聊两份列表的勾选。
  overlay.querySelector('#bc-all').addEventListener('click', () => {
    activeBoxes().forEach((b) => { b.checked = true; });
    syncPicked();
  });
  overlay.querySelector('#bc-none').addEventListener('click', () => {
    boxes().forEach((b) => { b.checked = false; });
    syncPicked();
  });

  // 「停止发送」：不在已发出的请求中途预占结果，只在循环下一个目标前生效
  stopBtn.addEventListener('click', () => {
    stopSend = true;
    stopBtn.disabled = true;
    stopBtn.textContent = '正在停止…';
    try { sendAbort?.abort(new Error('用户停止发送')); } catch { /* ignore */ }
    const hint = overlay.querySelector('#bc-hint');
    if (hint) hint.textContent = '正在中止当前请求…（已发出的无法撤回）';
  });

  sendBtn.addEventListener('click', async (ev) => {
    const hint = overlay.querySelector('#bc-hint');
    const textEl = overlay.querySelector('#bc-text');
    // 阶段一：点「发送」只做校验 + 进入确认，不真发
    if (!confirmStage) {
      const picked = boxes().filter((b) => b.checked).map((b) => b.value);
      const text = textEl.value.trim();
      if (!picked.length) { hint.textContent = '先勾选至少一个目标'; return; }
      if (!text) {
        hint.textContent = '消息内容不能为空，请先输入要发送的内容';
        textEl.setAttribute('aria-invalid', 'true');
        textEl.addEventListener('input', () => { textEl.removeAttribute('aria-invalid'); hint.textContent = ''; }, { once: true });
        try { textEl.focus({ preventScroll: false }); } catch { /* ignore */ }
        return;
      }
      enterConfirm(picked, text);
      hint.textContent = '已核对范围？确认后才会真正发送。';
      return;
    }
    // 阶段二：确认后真发
    const picked = selectedNames().map((x) => x.key);
    const text = overlay.querySelector('#bc-text').value.trim();
    if (sending) return;
    sending = true;
    stopSend = false;
    confirmStage = false;
    // 2026-12-12（P2-8）：原来写的是 disabled + aria-busy + 把文案换成「发送中…」，
    // 按钮自适应宽，按钮上的「确认发给 N 个目标」会整段跳一下。改走 01-base.css 的
    // 加载态契约（原文案 + spinner）—— 发送期间用户还能盯着目标数核对。
    // 收尾时按钮被 .hidden（见下方），弹窗关闭走 overlay.remove()，节点直接销毁，
    // 所以不需要（也没有地方）复位。
    qaBtnBusy(sendBtn, true);
    if (cancelBtn) cancelBtn.disabled = true;
    confirmBox.hidden = true;
    backBtn.hidden = true;
    // 亮出唯一的停止通道
    stopBtn.hidden = false;
    stopBtn.disabled = false;
    try { stopBtn.focus({ preventScroll: true }); } catch { /* ignore */ }
    // 2026-11-29（SILENT-5 S4）：循环里两处 `if (!overlay.isConnected) return`
    //   会跳过函数末尾的 sending=false —— sending 永久为真，closeBroadcast 的
    //   `if (sending) return` 让 Esc/遮罩/关闭键全废。用 try/finally 兜住复位。
    try {
    const results = [];
    const ac = new AbortController();
    sendAbort = ac;
    for (const key of picked) {
      // 每轮开头判活 + 判停止：两者都在「下一个目标开始前」生效
      if (!overlay.isConnected) return;
      if (stopSend || ac.signal.aborted) { hint.textContent = `已停止：${results.length}/${picked.length} 已处理（已发出的无法撤回）`; break; }
      const [kind, id] = key.split(':');
      try {
        // 同时保留"用户停止"与 30 秒超时；api() 只会在没有 signal 时自己
        // 装 timeout Signal，所以这里合并两个信号。
        const reqSignal = (typeof AbortSignal.any === 'function')
          ? AbortSignal.any([ac.signal, AbortSignal.timeout(30000)])
          : ac.signal;
        await api(`/api/chats/${kind}_${id}/test-send`, {
          method: 'POST', body: JSON.stringify({ text }), signal: reqSignal
        });
        results.push({ key, ok: true, msg: '' });
      } catch (e) {
        results.push({ key, ok: false, msg: String(e && e.message ? e.message : e) });
        if (ac.signal.aborted) break;
      }
      if (!overlay.isConnected) return;
      hint.textContent = `发送中… ${results.length}/${picked.length}`;
    }
    const okCount = results.filter((r) => r.ok).length;
    const failCount = results.length - okCount;
    const stopNote = (stopSend || ac.signal.aborted) ? '（已手动停止）' : '';
    hint.textContent = `完成：${okCount} 成功 / ${failCount} 失败${stopNote}`;
    // 结果逐条列出（含失败原因），**不自动关闭** —— 用户要能慢慢看 / 截图 / 复制。
    const resultsBox = overlay.querySelector('#bc-results');
    if (resultsBox) {
      resultsBox.innerHTML = results.map((r) =>
        `<div>${r.ok ? '✅' : '❌'} ${esc(r.key)}${r.msg ? `：${esc(r.msg)}` : ''}</div>`).join('');
      resultsBox.hidden = false;
    }
    // 目标勾选列表与输入框已经没用了，收起来给结果腾地方（结果在最上面）
    // ⚠️ 只用 .hidden 类（`display:none !important`）而不用 hidden 属性 ——
    //    `.btn { display:inline-flex }` 这类授权样式会盖掉 UA 的 [hidden]。
    const bulkBox = overlay.querySelector('#bc-bulk');
    if (bulkBox) bulkBox.classList.add('hidden');
    const listBox = overlay.querySelector('#bc-targets');
    if (listBox) listBox.classList.add('hidden');
    const textField = overlay.querySelector('#bc-text-field');
    if (textField) textField.classList.add('hidden');
    // 收尾：发送按钮换成「关闭」，改由用户决定什么时候关
    sendBtn.classList.add('hidden');
    stopBtn.hidden = true;   // 发送已结束，停止通道不再需要
    if (cancelBtn) {
      cancelBtn.disabled = false;
      cancelBtn.textContent = '关闭';
      cancelBtn.classList.add('btn-primary');
      // 发送按钮刚被隐藏，焦点会掉到 body 上（键盘用户当场失去位置）——
      // 明确接到「关闭」上。
      try { cancelBtn.focus({ preventScroll: true }); } catch { /* ignore */ }
    }
    } finally {
      sending = false;
      sendAbort = null;
    }
  });
});
