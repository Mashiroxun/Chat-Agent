// 协议端「接入向导」：把"登录控制台 → 挑 QQ → 注入"串成一次点击。
//
// ── 它解决的是什么（2026-10-27，R126）────────────────────────────────────
// 用户装好 SnowLuma 之后，真正要做的动作是：启动它 → 打开 5099 控制台 → 登录
// （密码在启动日志里，得自己翻）→ 在进程表里找到机器人那个 QQ → 点「注入」。
// 五步里有四步是"找东西"，任何一步找不到就卡住，而卡住时的表现都是
// "机器人不上线"，看不出差在哪。
//
// 本模块把这些步骤收成状态机：每一步都能说出"现在缺什么、下一步点哪"，
// 能自动判定的就自动判定（只有一个 QQ 时直接注入），需要人做主的才停下来问
// （多个 QQ 选哪个、密码是多少、要不要同意条款）。
//
// ── 边界（与 protocol-webui.js 顶部那份一致，别越线）─────────────────────
//   · 只调它自己的 WebUI API，等价于用户在它的界面上点；
//   · 不写它的任何文件（不碰 config/webui.json、不碰 onebot_*.json）；
//   · 不代签协议（record-consent 永不调用）、不代改密码（change-password 永不调用）；
//   · 密码只存在用户本地配置里，不进日志、不进 /api 响应（只回 hasPassword 布尔）。

import { LOGIN_KIND, extractInitialCredentials } from './protocol-webui.js';
import { withinWindow } from './elapsed.js';
// 多开时 WebUI 端口按 profile 偏移（见 profile.js webuiPort）：原先这里写死 5099，
// 会让 #2 误以为「控制台已就绪」（其实那是 #1 的），随后登录打到 #1 的协议端。
import { webuiPort } from './profile.js';

/** 向导阶段。UI 只认这些字符串，加新阶段要同步 03-connection.js。 */
export const STAGE = {
  NO_DIR: 'no-dir',             // 还没指定 SnowLuma 目录
  STOPPED: 'stopped',           // 协议端没在跑
  BOOTING: 'booting',           // 刚启动，控制台端口还没开
  NEED_PASSWORD: 'need-password', // 需要控制台密码（首次 / 改过密码后）
  LOCKED: 'locked',             // 试太多次被临时锁
  NEED_TOTP: 'need-totp',       // 控制台开了两步验证
  CONSENT: 'consent',           // 需要用户本人在控制台同意协议
  MUST_CHANGE: 'must-change',   // 需要用户本人在控制台改初始密码
  NO_QQ: 'no-qq',               // 没有可注入的 QQ 进程
  PICK: 'pick',                 // 多个 QQ，需要选一个
  WRONG_TARGET: 'wrong-target', // 注入的是别的号
  CAN_INJECT: 'can-inject',     // 能确定目标，可以一键注入
  READY: 'ready',               // 目标已注入，OneBot 应该起来了
  ERROR: 'error'
};

const PW_MASK = '******';

export function createProtocolOnboard({
  getConfig = () => ({}),
  updateConfig = (x) => x,
  launcher = null,
  client = null,
  isPortOpen = null,
  emit = () => {},
  log = () => {},
  waitMs = 2500
} = {}) {
  /** 最近一次登录拿到的 token（进程内缓存，不落盘） */
  let token = '';
  let tokenAt = 0;
  /** 最近一次失败原因，供 UI 显示 */
  let lastError = '';
  /** 上一次登录用的密码来源：config / log / input */
  let passwordSource = '';
  /**
   * 登录失败退避（2026-10-27）。
   *
   * 为什么必须有：SnowLuma 连续 5 次密码错误会锁 15 分钟。而 status() 是会被
   * UI 反复调用的（页面刷新、用户点"重新检测"），如果每次都拿存着的错密码去试，
   * 用户什么都没干就被锁死了 —— 表现是"刚才还能填，现在连密码框都说被锁"。
   * 所以失败后进入退避窗口，窗口内直接返回上次的结论，不再真的发登录请求。
   */
  let loginBlockedUntil = 0;
  // 2026-11-27 修（P2）：退避改存"起始时刻 + 时长"，判据用 withinWindow。
  // 原实现存绝对截止时刻 + `Date.now() < until`，时钟回拨后截止时刻落在未来、
  // 恒真 → 登录退避永不过期，向导永久停在"密码错误"。
  let loginBlockedAt = 0;
  let loginBlockedMs = 0;
  let loginFailKind = '';
  let loginFailMessage = '';

  function cfg() {
    return (getConfig() || {}).protocol || {};
  }

  function savedPassword() {
    return String(cfg().webui?.password || '');
  }

  /** 记住密码（用户自己填的，存在本地配置里；不写日志）。 */
  function savePassword(pw) {
    const v = String(pw || '');
    updateConfig({ protocol: { webui: { password: v } } });
    return v;
  }

  async function controlPortOpen() {
    if (typeof isPortOpen !== 'function') return null;
    try { return await isPortOpen('127.0.0.1', webuiPort(), 800); } catch { return null; }
  }

  /** 登录：优先用刚输入的密码 → 配置里存的 → 启动日志里的初始凭据。 */
  // 2026-11-19 修（第十二轮 P3）：force=true 时跳过 30 秒退避窗口 —— 仅用于用户
  //   显式提交了新密码的场景（connect 传非空 password）。status() 的空密码轮询仍受
  //   退避保护，不增加尝试次数消耗。
  async function ensureToken(inputPassword = '', force = false) {
    // 2026-12-06（P2）：显式提交了新密码时，不能被 10 分钟 token 缓存挡在前面。
    //   用户改密/退出后输入新密码，旧 token 往往已失效；旧实现直接拿缓存 token
    //   去请求 process 列表，得到 401 就返回 NEED_PASSWORD，新密码根本没验证、
    //   也没保存。仅当没有显式密码时才复用缓存。
    const hasExplicitPassword = force && String(inputPassword ?? '').trim().length > 0;
    if (!hasExplicitPassword && token && withinWindow(tokenAt, 10 * 60_000)) return { ok: true, token };

    // 退避窗口内不再真的发登录请求（见 loginBlockedUntil 的注释）。
    // 但用户刚显式输对了新密码时必须立即验证，不能被上一次错误的退避挡 30 秒。
    if (!force && loginBlockedMs > 0 && withinWindow(loginBlockedAt, loginBlockedMs)) {
      return { ok: false, kind: loginFailKind, message: loginFailMessage, backoff: true };
    }

    // 2026-11-25 修（P2）：三个来源的密码常常完全相同（用户粘贴的就是已保存的；
    // 首次登录后日志密码又被存进 config）。旧实现不去重，同一个错密码会被连续
    // 提交 2~3 次，每次都消耗 SnowLuma 的尝试次数（5 次锁 15 分钟）——用户什么
    // 多余操作都没做就被锁。按密码值去重，每个候选只试一次。
    const candidates = [];
    const seenPw = new Set();
    const addCandidate = (pw, from) => {
      if (!pw || seenPw.has(pw)) return;
      seenPw.add(pw);
      candidates.push({ pw, from });
    };
    addCandidate(inputPassword, 'input');
    addCandidate(savedPassword(), 'config');
    // 初始凭据只在该次启动的日志里出现，改过密码后就没有了
    const fromLog = extractInitialCredentials(launcher?.logs?.(400) || []);
    addCandidate(fromLog?.password, 'log');

    if (!candidates.length) return { ok: false, kind: STAGE.NEED_PASSWORD };

    const backoff = (kind, message) => {
      loginFailKind = kind;
      loginFailMessage = message || '';
      // 只有真的消耗了尝试次数的失败才退避；"要同意/要改密码/要动态码"不消耗
      // 2026-11-27：同步维护截止时刻（兼容旧读法）与新的起始时刻+时长（时钟回拨安全）
      if (kind === STAGE.NEED_PASSWORD) { loginBlockedAt = Date.now(); loginBlockedMs = 30_000; loginBlockedUntil = loginBlockedAt + loginBlockedMs; }
      else if (kind === STAGE.LOCKED) { loginBlockedAt = Date.now(); loginBlockedMs = 15 * 60_000; loginBlockedUntil = loginBlockedAt + loginBlockedMs; }
      else { loginBlockedAt = 0; loginBlockedMs = 0; loginBlockedUntil = 0; }
      return { ok: false, kind, message };
    };

    let last = { ok: false, kind: STAGE.NEED_PASSWORD };
    for (const c of candidates) {
      const r = await client.login(c.pw);
      if (r.ok) {
        token = r.token;
        tokenAt = Date.now();
        lastError = '';
        loginBlockedAt = 0; loginBlockedMs = 0; loginBlockedUntil = 0;
        passwordSource = c.from;
        // 用日志里的初始密码登进去了 → 说明配置里那份（可能来自旧机器/手误）
        // 不是当前密码。只要来源是 log 且与已存值不同，就以本次验证成功的密码为准。
        if (c.from === 'log' && savedPassword() !== c.pw) savePassword(c.pw);
        if (c.from === 'input') savePassword(c.pw);
        if (r.mustChangePassword) return { ok: false, kind: STAGE.MUST_CHANGE };
        return { ok: true, token };
      }
      last = r;
      lastError = r.message || '';
      // 被锁 / 要动态码 / 要同意 —— 换密码重试没有意义，直接停
      if (r.kind === LOGIN_KIND.LOCKED || r.kind === LOGIN_KIND.NEEDS_TOTP || r.kind === LOGIN_KIND.CONSENT) break;
    }

    if (last.kind === LOGIN_KIND.LOCKED) return backoff(STAGE.LOCKED, last.message);
    if (last.kind === LOGIN_KIND.NEEDS_TOTP) return backoff(STAGE.NEED_TOTP, last.message);
    if (last.kind === LOGIN_KIND.CONSENT) return backoff(STAGE.CONSENT, last.message);
    if (last.kind === LOGIN_KIND.MUST_CHANGE) return backoff(STAGE.MUST_CHANGE, last.message);
    if (last.kind === LOGIN_KIND.UNREACHABLE) return { ok: false, kind: STAGE.BOOTING, message: last.message };
    return backoff(STAGE.NEED_PASSWORD, last.message || '控制台密码不对');
  }

  /** 目标 QQ：优先用上次协议端配置里那个号（config/onebot_<uin>.json 的 uin）。 */
  function preferredUin() {
    const u = String(cfg().lastUin || '').trim();
    return u;
  }

  /**
   * 纯函数：根据进程表决定下一步。
   * 抽出来是为了能单测 —— 这段判断决定了"会不会把个人号注入成机器人"。
   */
  function decideStage(processes, preferred) {
    const list = Array.isArray(processes) ? processes : [];
    if (!list.length) return { stage: STAGE.NO_QQ };
    const injected = list.filter((p) => p.injected);
    const pref = String(preferred || '');

    if (pref) {
      const target = list.find((p) => p.uin === pref);
      if (target?.injected) return { stage: STAGE.READY, pid: target.pid, uin: target.uin, nickname: target.nickname };
      if (injected.length) {
        // 注入了别的号（多半是个人号）—— 这是最容易出事的状态：机器人会用错号发言
        return {
          stage: STAGE.WRONG_TARGET,
          pid: target?.pid || 0,
          uin: pref,
          injectedUins: injected.map((p) => p.uin).filter(Boolean)
        };
      }
      if (target) return { stage: STAGE.CAN_INJECT, pid: target.pid, uin: target.uin, nickname: target.nickname };
      // 2026-11-19 修（第十二轮 P2）：配置了 lastUin 但目标不在进程表（机器人换号/退出），
      //   原代码穿透整个 if(pref) 块落到下方 list.length===1 分支，把桌上唯一的
      //   个人号判成 CAN_INJECT → 机器人用主人个人号发言。既有 pref 就绝不自动注入别的号。
      return { stage: STAGE.PICK, candidates: list, reason: 'target-missing', expectedUin: pref };
    }

    if (injected.length) {
      return {
        stage: STAGE.READY,
        pid: injected[0].pid,
        uin: injected[0].uin,
        nickname: injected[0].nickname,
        unknown: !pref
      };
    }
    // 没配置过机器人号（新装）：只有一个 QQ 时可以直接注入，多个必须让用户选
    if (list.length === 1) {
      return { stage: STAGE.CAN_INJECT, pid: list[0].pid, uin: list[0].uin, nickname: list[0].nickname };
    }
    return { stage: STAGE.PICK, candidates: list };
  }

  /**
   * 轻量状态快照：不登录、不请求控制台，只用本地已知信息拼一个 status。
   *
   * 为什么需要：connect() 失败时如果回头再调一次 status()，会**重新走一遍登录**
   * —— 密码错的场景下等于每次失败多消耗一次尝试（SnowLuma 5 次就锁 15 分钟），
   * 而且 UI 拿到的还是同一句话。失败路径一律用这个。
   */
  function snapshot(stage, message = '') {
    const proc = launcher?.status?.() || { running: false, dir: '' };
    return {
      stage,
      running: Boolean(proc.running),
      pid: proc.pid || null,
      dir: String(proc.dir || proc.configuredDir || ''),
      hasPassword: Boolean(savedPassword()),
      passwordSource,
      message,
      processes: [],
      target: null,
      lastError: message,
      // 控制台端口：多开时前端拼「复制控制台地址」要用它，写死 5099 会复制出
      // 主实例的地址。见 profile.js webuiPort。
      webuiPort: webuiPort()
    };
  }

  /** 探测当前阶段（不产生副作用，可被 UI 每几秒轮询）。 */
  async function status() {
    const proc = launcher?.status?.() || { running: false, dir: '' };
    const dir = String(proc.dir || proc.configuredDir || '').trim();
    const hasPassword = Boolean(savedPassword());
    const base = {
      stage: STAGE.STOPPED,
      running: Boolean(proc.running),
      pid: proc.pid || null,
      dir,
      hasPassword,
      passwordSource,
      message: '',
      processes: [],
      target: null,
      lastError,
      // 同 snapshot：控制台端口随 profile 偏移，前端别写死 5099
      webuiPort: webuiPort()
    };

    if (!dir) return { ...base, stage: STAGE.NO_DIR };
    if (!proc.running && !(await controlPortOpen())) return { ...base, stage: STAGE.STOPPED };

    const reachable = await controlPortOpen();
    if (!reachable) return { ...base, stage: STAGE.BOOTING };

    const auth = await ensureToken('');
    if (!auth.ok) return { ...base, stage: auth.kind, message: auth.message || '' };

    const list = await client.processes(auth.token);
    if (!list.ok) {
      if (list.kind === 'unauthorized') {
        token = '';   // token 过期 → 下一轮重新登录
        return { ...base, stage: STAGE.NEED_PASSWORD, message: '登录状态过期，请重新填一次密码' };
      }
      return { ...base, stage: list.kind === LOGIN_KIND.CONSENT ? STAGE.CONSENT
        : list.kind === LOGIN_KIND.MUST_CHANGE ? STAGE.MUST_CHANGE
          : STAGE.ERROR, message: list.message || '' };
    }

    const decided = decideStage(list.list, preferredUin());
    return {
      ...base,
      ...decided,
      stage: decided.stage,
      processes: list.list,
      target: decided.pid ? list.list.find((p) => p.pid === decided.pid) || null : null,
      message: ''
    };
  }

  /**
   * 执行接入：注入目标（必要时先把错的号卸掉）。
   * @param {{password?:string, totp?:string, pid?:number}} opts
   */
  async function connect({ password = '', pid = 0 } = {}) {
    // ⚠️ 2026-11-18 修（P2）：密码必须在**验证成功之后**才落盘。原来先存后验，
    //   用户打错一个字符 → 原来那份正确的密码被覆盖 → 之后 status() 拿错密码
    //   反复重试，5 次后 SnowLuma 锁 15 分钟，用户以为"软件坏了"。
    const auth = await ensureToken(password, Boolean(password));
    if (!auth.ok) {
      // 失败路径用 snapshot：再走一次 status() 会重复登录（见 snapshot 的注释）
      return { ok: false, stage: auth.kind, message: auth.message || '', status: snapshot(auth.kind, auth.message || '') };
    }
    // ⚠️ 2026-11-22 修（P1）：这里不能再无条件 savePassword(password)。
    //   ensureToken 在“输入密码验证成功”时已经保存（见 `c.from === 'input'`）；
    //   如果输入密码是错的、但配置里的旧密码登录成功，这里会把错误密码写回，
    //   10 分钟 token 过期后状态轮询开始用错密码，最终触发 SnowLuma 锁定。
    if (password) { loginBlockedAt = 0; loginBlockedMs = 0; loginBlockedUntil = 0; }

    const list = await client.processes(auth.token);
    if (!list.ok) {
      const stage = list.kind === 'unauthorized' ? STAGE.NEED_PASSWORD
        : list.kind === LOGIN_KIND.CONSENT ? STAGE.CONSENT
          : list.kind === LOGIN_KIND.MUST_CHANGE ? STAGE.MUST_CHANGE
            : STAGE.ERROR;
      return { ok: false, stage, message: list.message || '读不到 QQ 进程表', status: snapshot(stage, list.message || '读不到 QQ 进程表') };
    }

    const pref = preferredUin();
    const decided = decideStage(list.list, pref);
    // ⚠️ 2026-11-18 修（P2）：客户端传的 pid 必须真的在进程表里。decideStage 特意为
    //   "注入了别的号（多半是个人号）"给出 WRONG_TARGET，而这里原来直接采信 pid ——
    //   传一个过期/任意 pid 就能把用户的个人 QQ 注入成机器人。
    const requestedPid = Number(pid) || 0;
    const pidExists = requestedPid && list.list.some((p) => Number(p.pid) === requestedPid);
    if (requestedPid && !pidExists) {
      const msg = '所选 QQ 进程已不在（可能已退出或重启），请刷新列表后重新选择';
      return { ok: false, stage: STAGE.PICK, message: msg, status: { ...snapshot(STAGE.PICK, msg), processes: list.list } };
    }
    const targetPid = requestedPid || decided.pid || 0;
    // 2026-11-19 修（第十二轮 P2）：自动注入路径（客户端没指定 pid）在 pref 非空时，
    //   decided 的目标 uin 必须就是 lastUin，否则拒绝 —— 与 decideStage 的
    //   "target-missing → PICK" 形成双保险，杜绝陈旧 lastUin 导致注入个人号。
    if (!requestedPid && pref && decided.uin && String(decided.uin) !== String(pref)) {
      const msg = '配置的机器人 QQ 当前不在线，请重新选择要注入的号（避免误用个人号）';
      return { ok: false, stage: STAGE.PICK, message: msg, status: { ...snapshot(STAGE.PICK, msg), processes: list.list } };
    }

    if (!targetPid) {
      const msg = decided.stage === STAGE.PICK
        ? '有多个 QQ 在线，先在列表里选一个'
        : '还没有可注入的 QQ：先在这台电脑上登录机器人 QQ';
      return { ok: false, stage: decided.stage, message: msg, status: { ...snapshot(decided.stage, msg), processes: list.list } };
    }

    // 注入前先把"别的号"卸掉：同时注入两个号会让两个 OneBot 实例抢 3001，
    // 表现是"时好时坏"，比不注入更难查。
    for (const p of list.list) {
      if (p.injected && p.pid !== targetPid) {
        log(`[protocol] 先卸载另一个已注入的号（pid=${p.pid} uin=${p.uin || '?'}）`);
        // 2026-11-24 修（第五轮 P3）：unload 结果原先不检查也无日志，失败（该 QQ 恰在
        //   退出/瞬时网络错误）后继续 load 会双注入抢 3001 —— 本模块注释自认
        //   「时好时坏，比不注入更难查」。改为失败即中止注入并带原因返回。
        const u = await client.unload(auth.token, p.pid);
        if (!u?.ok) {
          // 2026-11-24 复审改：unload 失败有两种情形——目标进程恰在卸载窗口内退出
          //   （无害，旧代码此场景注入成功）与真没卸掉（双注入抢 3001，必须中止）。
          //   重拉进程表区分：该 pid 已不在表中视为已退出，继续注入；仍在则中止。
          const relist = await client.processes(auth.token).catch(() => null);
          const stillInjected = Array.isArray(relist?.list)
            && relist.list.some((p2) => Number(p2.pid) === Number(p.pid) && p2.injected);
          if (stillInjected) {
            const msg = `卸载另一个已注入的号（pid=${p.pid} uin=${p.uin || '?'}）失败：${u?.message || '未知原因'}。为避免双注入抢 3001 端口，本次注入已中止，请稍后重试。`;
            log(`[protocol] ${msg}`);
            const s = await status();
            return { ok: false, stage: s.stage, message: msg, status: s };
          }
          log(`[protocol] 卸载另一个号（pid=${p.pid}）返回失败，但该进程已不在表中，视为已退出，继续注入`);
        }
      }
    }

    const r = await client.load(auth.token, targetPid);
    if (!r.ok) {
      const s = await status();
      return { ok: false, stage: s.stage, message: r.message || '注入失败', status: s };
    }

    const target = list.list.find((p) => p.pid === targetPid);
    // 记住这个号：下次就能直接判定"注入的是不是机器人号"
    if (target?.uin) updateConfig({ protocol: { lastUin: target.uin } });
    log(`[protocol] 已注入 QQ ${target?.uin || '?'}（pid=${targetPid}）`);

    const s = await status();
    return { ok: true, stage: s.stage, status: s, target: target || null };
  }

  /** 清掉内存里的 token（用户点了"退出登录"或换了密码）。 */
  function forgetToken() {
    token = '';
    tokenAt = 0;
  }

  return {
    status, connect, forgetToken, savePassword, savedPassword: () => PW_MASK,
    hasPassword: () => Boolean(savedPassword()),
    decideStage
  };
}
