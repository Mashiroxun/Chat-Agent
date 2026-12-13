// 开发工单对话框：把 dev-orders 的会话能力包装成一只随手可开的聊天窗。
// 所有数据都经主进程转发（受限 preload），页面不直接访问 HTTP / 文件系统。
const api = window.qqDevChat;
const $ = (id) => document.getElementById(id);

const state = {
  available: true,
  sessions: [],
  selected: '',
  running: '',
  signature: '',
  busy: false,
  sessionSig: '',
  timer: null,
  // 「新工单」草稿态：此期间禁止 2s 轮询把 selected 自动回选到 sessions[0]，
  // 否则用户刚点的「新工单」会在 ≤2s 内被改回旧工单，消息发错对象（R13 P1）。
  draft: false,
  refreshSeq: 0,
  // 最近一次失败的提示与时间：2 秒轮询的成功态不能立刻把它抹掉（2026-11-20 P2）
  error: '',
  errorAt: 0
};

const fmtTime = (ts) => {
  const n = Number(ts);
  if (!Number.isFinite(n) || n <= 0) return '';
  const d = new Date(n);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
};

function setStatus(text, tone = '') {
  $('status').textContent = text;
  const dot = $('dot');
  dot.classList.remove('on', 'busy');
  if (tone) dot.classList.add(tone);
}

/** 失败提示：写进 state 并保留 8 秒，避免被下一轮 2s 轮询的「待命」覆盖。 */
function errorStatus(text) {
  state.error = String(text || '操作失败');
  state.errorAt = Date.now();
  setStatus(state.error);
}

function renderSessions() {
  // 2026-11-23 修（P2）：签名必须包含 state.running —— 后端未关闭工单的
  //   status 恒为 'active'，而“· 开发中”标记依赖 running；不带上它时
  //   工单 A 结束、切到 B，签名不变 → 跳过重绘，标记仍错挂在 A 上。
  const sig = `${String(state.running || '')}|` + state.sessions.map((s) => `${s.id}:${s.status}:${s.title}`).join('|');
  if (sig === state.sessionSig) return;
  state.sessionSig = sig;
  const select = $('session');
  select.innerHTML = '';
  if (!state.sessions.length) {
    const option = document.createElement('option');
    option.value = '';
    option.textContent = '（新工单）';
    select.append(option);
    select.disabled = true;
    $('session-meta').textContent = '';
    return;
  }
  select.disabled = false;
  for (const session of state.sessions) {
    const option = document.createElement('option');
    option.value = session.id;
    const flag = session.status === 'closed' ? ' · 已归档' : (session.id === state.running ? ' · 开发中' : '');
    option.textContent = `#${session.seq ?? '?'} ${Array.from(String(session.title || '未命名')).slice(0, 28).join('')}${flag}`;
    select.append(option);
  }
  select.value = state.selected;
}

function updateStatus() {
  const session = state.sessions.find((s) => s.id === state.selected);
  if (!session) {
    // 草稿态（还没选工单）也可能发送失败：错误优先于"还没有工单"
    if (state.error && Date.now() - state.errorAt < 8000) { setStatus(state.error); return; }
    setStatus(state.sessions.length ? '请选择工单' : '还没有工单');
    return;
  }
  $('session-meta').textContent = session.usage?.totalTokens
    ? `${(session.usage.totalTokens / 1000).toFixed(1)}k tok`
    : '';
  // 失败原因保留 8 秒（错误只写在 #status 上时，≤2s 后的成功轮询会把它盖掉）
  if (state.error && Date.now() - state.errorAt < 8000) { setStatus(state.error); return; }
  if (state.error) state.error = '';
  if (state.running === session.id) { setStatus('开发中…', 'busy'); return; }
  if (session.status === 'closed') { setStatus('已归档'); return; }
  setStatus('待命', 'on');
}

function renderEmpty(title, desc) {
  const list = $('list');
  list.innerHTML = '';
  const box = document.createElement('div');
  box.className = 'empty';
  const t = document.createElement('p');
  t.className = 'empty-title';
  t.textContent = title;
  const d = document.createElement('p');
  d.className = 'empty-desc';
  d.textContent = desc;
  box.append(t, d);
  list.append(box);
}

function lineNode(line) {
  if (!line || typeof line !== 'object') return null;
  const kind = String(line.kind || '');
  if (kind === 'user') {
    const wrap = document.createElement('div');
    wrap.className = 'msg user';
    const who = document.createElement('span');
    who.className = 'who';
    who.textContent = `${line.from || '你'}${line.at ? ` · ${fmtTime(line.at)}` : ''}`;
    const text = document.createElement('span');
    text.textContent = String(line.text || '');
    wrap.append(who, text);
    return wrap;
  }
  if (kind === 'assistant') {
    const wrap = document.createElement('div');
    wrap.className = 'msg assistant';
    wrap.textContent = String(line.text || '');
    return wrap;
  }
  if (kind === 'tool') {
    const wrap = document.createElement('div');
    wrap.className = `tool${line.ok ? '' : ' err'}`;
    const label = String(line.label || line.name || '工具');
    const brief = String(line.brief || '').slice(0, 120);
    wrap.textContent = brief ? `${label} — ${brief}` : label;
    return wrap;
  }
  if (kind === 'notice') {
    const wrap = document.createElement('div');
    wrap.className = 'notice';
    wrap.textContent = String(line.text || '');
    return wrap;
  }
  if (kind === 'delivered') return dividerTag(line.ok ? '已回群' : '回群失败');
  if (kind === 'closed') return dividerTag('会话已归档');
  if (kind === 'run-start' || kind === 'done') return dividerTag('开工');
  return null;
}

function dividerTag(text) {
  const wrap = document.createElement('div');
  wrap.className = 'divider';
  wrap.textContent = text;
  return wrap;
}

function renderLines(lines) {
  const list = $('list');
  const pinned = list.scrollHeight - list.scrollTop - list.clientHeight < 80;
  list.innerHTML = '';
  let rendered = 0;
  for (const line of lines) {
    const node = lineNode(line);
    if (!node) continue;
    list.append(node);
    rendered += 1;
  }
  if (!rendered) {
    renderEmpty('工单已创建', '发一句话给它，开发 agent 就会开始处理。');
    return;
  }
  if (pinned) list.scrollTop = list.scrollHeight;
}

async function refresh() {
  if (!api) return;
  const seq = ++state.refreshSeq;
  let snap;
  try { snap = await api.snapshot(state.selected); }
  catch (error) { if (seq === state.refreshSeq) errorStatus(`读取失败：${error?.message || error}`); return; }
  if (seq !== state.refreshSeq) return;   // 迟到响应：丢弃
  if (!snap || snap.available === false) {
    state.available = false;
    setStatus(snap?.error || '开发工单不可用');
    renderEmpty('「开发工单」插件未启用', '在控制台「插件」页打开 dev-orders 后，这里就能直接对话。');
    return;
  }
  if (snap.ok === false) {
    // 插件内部错误 ≠ 未启用：不能把真实故障渲染成「去打开插件」的误导空态。
    state.available = false;
    setStatus(snap.error || '开发工单读取失败');
    renderEmpty('工单读取失败', snap.error || '插件返回错误，请查看插件日志。');
    return;
  }
  state.available = true;
  state.sessions = Array.isArray(snap.sessions) ? snap.sessions : [];
  state.running = String(snap.running || '');
  // 草稿期（刚点「新工单」）不自动回选，否则消息会发进旧工单。
  if (!state.draft && (!state.selected || !state.sessions.some((s) => s.id === state.selected))) {
    state.selected = state.sessions[0]?.id || '';
  }
  renderSessions();
  if (!state.selected) {
    $('session').value = '';
    if (state.signature !== 'empty') {
      state.signature = 'empty';
      renderEmpty('在这里直接和开发工单对话', '输入需求 → 回车，会开一个新工单并让开发 agent 直接读改项目。');
    }
    updateStatus();
    return;
  }
  const sessionId = state.selected;
  let detail = null, detailOk = false;
  try { detail = await api.detail({ id: sessionId }); detailOk = true; } catch { /* 瞬时失败保留历史 */ }
  // 快速切换工单时旧 detail 响应必须丢弃，否则会把旧会话内容盖到新会话上。
  if (seq !== state.refreshSeq || sessionId !== state.selected) return;
  // 2026-11-24 修（P2）：读取失败时不能把上一个工单的消息留在当前工单下 ——
  //   change handler 只清了 signature，DOM 里仍是旧工单内容，用户会误以为
  //   这些发言属于新选的工单并据此继续下任务。清成明确的占位提示。
  if (!detailOk || !detail || detail.ok === false) {
    state.signature = '';
    renderEmpty('暂时读不到这个工单的对话', '请求失败，稍后会自动重试；请确认是否切换了工单。');
    updateStatus();
    return;
  }
  const lines = Array.isArray(detail.lines) ? detail.lines : [];
  const tail = lines[lines.length - 1];
  const sig = `${state.selected}|${lines.length}|${tail?.text || ''}|${tail?.kind || ''}|${state.running}|${state.sessions.find((s) => s.id === state.selected)?.status || ''}`;
  if (sig !== state.signature) {
    state.signature = sig;
    renderLines(lines);
  }
  updateStatus();
}

async function send() {
  if (state.busy) return;
  const input = $('input');
  const text = input.value.trim();
  if (!text) return;
  // 2026-12-13（U2）：记下发送时的工单与草稿。等待期间用户可能切工单/继续输入，
  // 迟到回执不能清掉另一个工单的草稿，也不能把新写的 second 抹掉。
  const sentFor = state.selected;
  const draftAtSend = input.value;
  state.busy = true;
  $('send').disabled = true;
  setStatus('发送中…', 'busy');
  try {
    const result = sentFor
      ? await api.send({ id: sentFor, text })
      : await api.newSession(text);
    if (!result || result.ok === false) {
      errorStatus(result?.error || '发送失败');
      return;
    }
    const sameSession = state.selected === sentFor;
    if (sameSession && input.value === draftAtSend) {
      input.value = '';
      state.draft = false;   // 已发出消息，退出草稿态
    }
    if (sameSession && result.id && result.id !== state.selected) {
      state.selected = result.id;
      state.sessionSig = '';
      state.signature = '';
    }
    await refresh();
  } catch (error) {
    errorStatus(`发送失败：${error?.message || error}`);
  } finally {
    state.busy = false;
    $('send').disabled = false;
    input.focus();
  }
}

$('send').addEventListener('click', () => void send());
$('input').addEventListener('keydown', (event) => {
  // 229 = IME 提交候选词后的尾随 keydown，isComposing 可能已为 false，不能当发送。
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && event.keyCode !== 229) {
    event.preventDefault();
    void send();
  }
});
$('session').addEventListener('change', (event) => {
  state.selected = String(event.target.value || '');
  state.draft = false;   // 用户手动选了工单，退出草稿态
  state.signature = '';
  void refresh();
});
$('new').addEventListener('click', () => {
  state.selected = '';
  state.draft = true;
  state.signature = '';
  $('session').value = '';
  renderEmpty('新工单', '说一句需求，回车即开工。');
  $('input').focus();
});
$('close').addEventListener('click', () => api?.hide?.());
// 回程：从「开发工单」切回「对话」。两个窗口互斥，主进程负责藏自己、叫起对话窗
// （对话窗还活着就原样显示，连历史都不用重读）。
$('back').addEventListener('click', () => api?.openChat?.());
window.addEventListener('keydown', (event) => { if (event.key === 'Escape') api?.hide?.(); });

api?.ready?.();
api?.onRefresh?.(() => { state.sessionSig = ''; state.signature = ''; void refresh(); });
void refresh();
state.timer = setInterval(() => { if (!document.hidden) void refresh(); }, 2000);
window.addEventListener('pagehide', () => { if (state.timer) clearInterval(state.timer); });
$('input').focus();
