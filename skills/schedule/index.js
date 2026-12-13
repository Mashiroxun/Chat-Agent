// 日程表 —— 自己添加日程，到点自动在群里提醒。
//
// ── "到时间自动提醒"是怎么做到的 ───────────────────────────────────────
//   核心里已经有一套提醒调度器（src/reminders.js + Orchestrator.startReminderLoop）：
//     ctx.reminders.add({ chatKey, text, dueAt })  → 落盘 data/reminders.json
//     → 每 20 秒扫一次到点的 → sender.sendTextBatch 发到原会话 → 成功后才标记完成
//   好处：进程重启不丢、发送失败下一轮自动重试、和机器人发言共享限频/去重/切分。
//   所以本插件**一行定时器都不用写**就能到点推送 —— 添加日程时顺手往核心塞一条。
//
//   唯一需要自己轮询的是**重复日程**：核心的提醒是一次性的，触发完就没了，
//   而且没有任何回调通知"我刚发过了"。所以本插件起一个 30 秒的 tick 负责
//   "把重复日程推进到下一次，并给下一次再塞一条核心提醒"。
//   注意：这个 tick 只做推进，**不自己发消息**，发送始终由核心完成 ——
//   这样就不会出现"核心发一遍、我又发一遍"的双份提醒。
//   就算 tick 没起来（比如刚重启还没人用过日程），核心里那条提醒照样会准时发，
//   只是不会自动续上下一次而已，属于优雅降级。
//
// ── 时间怎么解析 ────────────────────────────────────────────────────────
//   交给模型算时间戳不靠谱（它不知道现在几点、也容易算错时区），
//   所以本插件自己解析中文时间：明天/后天/下周三/9月24日/下午三点半/2026-09-24 15:00。
//   解析不了就明确报错，让模型改传 ISO。
//
// ── 数据 ────────────────────────────────────────────────────────────────
//   <DATA_DIR>/skills/schedule/schedules.json（多实例安全，DATA_DIR 复用核心导出）。
//
// ⚠️ 全程只读核心模块，不写任何已有文件。

import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from '../../src/config.js';

let cfg = () => ({});
let log = () => {};

const dataFile = () => path.join(DATA_DIR, 'skills', 'schedule', 'schedules.json');

/** 工具 ctx 里才拿得到的东西，第一次调用工具时存下来给后台轮询用。 */
const captured = { reminders: null, sender: null, chatKey: '' };
const fallbackSent = new Map();   // 兜底发送成功但尚未落盘的 key -> 已推进状态
/** 写盘长期失败时也不能让防重表无界增长；超出后丢最旧（下一次可能重发，但磁盘已坏）。 */
const FALLBACK_SENT_MAX = 500;
let tickInFlight = null;
let timer = null;
let firstTimer = null;   // 首跑定时器（deactivate 时一并清）

/** 当前会话标识。日程按会话隔离，缺失就不读/不写——不能退化成全局。 */
function ownerKeyOf(ctx) {
  return String(ctx?.chatKey || '').trim();
}

// ── 时间解析（纯函数） ────────────────────────────────────────────────────

const CN = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
const WEEK = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 日: 0, 天: 0, 末: 6 };

/** 全角转半角 + 压空格。 */
export function normText(s) {
  return String(s ?? '')
    .replace(/[！-～]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
    .replace(/　/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** 中文数字 → 阿拉伯数字（够用范围：1-39，覆盖小时/分钟/日期）。 */
export function cnNum(s) {
  const t = String(s ?? '').trim();
  if (!t) return NaN;
  if (/^\d{1,2}$/.test(t)) return Number(t);
  if (t === '十') return 10;
  const tens = t.match(/^([二三四]?)十([一二三四五六七八九])?$/);
  if (tens) return (tens[1] ? CN[tens[1]] : 1) * 10 + (tens[2] ? CN[tens[2]] : 0);
  if (Object.prototype.hasOwnProperty.call(CN, t)) return CN[t];
  return NaN;
}

/** 从文本里抠出"几点几分"。认 15:00、三点半、下午3点20、十点。 */
export function parseClock(text) {
  const t = normText(text);
  const iso = t.match(/(\d{1,2})\s*[:：]\s*(\d{2})(?:\s*[:：]\s*\d{2})?/);
  if (iso) {
    const h = Number(iso[1]);
    const m = Number(iso[2]);
    // 写了冒号就是 24 小时制：07:00 就是早上七点，不能再按"三点=下午"那套加成 19:00
    if (h <= 23 && m <= 59) return { h, m, is24: true };
    // 2026-12-13（S1）：25:00 / 9:75 不能默默落回默认 09:00，必须明确拒绝。
    return { invalid: true, error: `时间「${iso[0]}」不合法：小时需在 0~23、分钟需在 0~59。` };
  }
  const cn = t.match(/(\d{1,2}|[一二两三四五六七八九十]{1,3})\s*[点时]\s*(半|一刻|(\d{1,2}|[一二三四五六七八九十]{1,3})\s*分?)?/);
  if (cn) {
    const raw = cnNum(cn[1]);
    // 2026-11-24 修（P3）："今晚24点 / 晚上24点"是次日零点的口语写法。
    //   原来这里要求 h<=23，"24点"被拒 → clock=null → 落到默认 19:00。
    //   归一为 0 点，is24=true 防止 applyMeridian 再按"小数字算下午"猜测。
    if (Number.isFinite(raw) && raw <= 24) {
      const h = raw === 24 ? 0 : raw;
      let m = 0;
      if (cn[2] === '半') m = 30;
      else if (cn[2] === '一刻') m = 15;
      else if (cn[3]) m = cnNum(cn[3]);
      if (!Number.isFinite(m) || m > 59) {
        return { invalid: true, error: `时间「${cn[0]}」不合法：分钟需在 0~59。` };
      }
      return { h, m, is24: raw === 24 };
    }
    return { invalid: true, error: `时间「${cn[0]}」不合法：小时需在 0~24。` };
  }
  return null;
}

/**
 * 处理上午/下午这类修饰语，以及"三点"这种没说明上午下午的。
 * is24（写成 07:00 这种）时不做"小数字算下午"的猜测。
 */
export function applyMeridian(h, m, text, policy = 'pm', is24 = false) {
  const t = normText(text);
  let hh = h;
  if (/凌晨|清晨|早上|早晨|上午|明早|明晨/.test(t)) {
    if (hh === 12) hh = 0;
  } else if (/中午|晌午|正午/.test(t)) {
    // 2026-11-24 修（P3）："中午1点"是下午 13:00，不是 12:00。
    if (hh >= 1 && hh < 12) hh += 12;
  } else if (/晚上|夜里|夜晚|半夜|今晚|明晚/.test(t)) {
    // ⚠️ 2026-11-23 修（P2）：晚上/半夜 12 点 = 次日 00:00，不是中午 12:00。
    //   原来这里 `hh < 12` 不成立就原样保留 12，于是“今晚12点关灯”被排到中午。
    // 2026-11-24 修（P2）：0 点同属"夜里"语义，不能当 1~11 点 +12 变成中午 12:00；
    //   "今晚0点""明晚0点"应归到 00:00，由步骤③.5 顺延到次日。
    if (hh === 0 || hh === 12) hh = 0;
    else if (hh < 12) hh += 12;
  } else if (/下午|傍晚/.test(t)) {
    // 下午 12 点仍是中午 12:00（与“晚上 12 点”区分开）
    if (hh < 12) hh += 12;
  } else if (!is24 && policy === 'pm' && hh >= 1 && hh <= 7) {
    hh += 12;                                       // "三点开会" 默认按下午三点
  }
  return { h: Math.min(23, Math.max(0, hh)), m: Math.min(59, Math.max(0, m)) };
}

/**
 * "3小时后""半小时后""10分钟后" → 毫秒偏移；认不出来返回 0。
 * 只管小时/分钟：按天偏移要留给 parseDay，否则「3天后 09:00」里的 09:00 会被吃掉。
 */
export function parseOffset(text) {
  const t = normText(text);
  // 2026-11-27 BUGHUNT-X2 BUG-1：此前只匹配"(非数字)半…小时"，
  // "一个半小时/两个半小时"里的"半"前面是"个"，会命中 30 分钟（应为 90/150）。
  // 先处理"N 个半小时"，再处理单独的"半小时"。
  const halfHour = t.match(/(\d{1,3}|[一二三四五六七八九十两]{1,3})\s*个?\s*半\s*个?\s*小时/);
  if (halfHour) {
    const n = cnNum(halfHour[1]);
    if (Number.isFinite(n) && n > 0) return (n * 60 + 30) * 60000;
  }
  if (/(?:^|[^\d])半\s*个?\s*小时/.test(t)) return 30 * 60000;
  const h = t.match(/(\d{1,3}(?:\.\d+)?|[一二两三四五六七八九十]{1,3})\s*(?:个小时|小时|钟头|h)\s*[后後]?/i);
  if (h) {
    // "1.5小时后" 不能只取小数点后的 5（R13 P2）；cnNum 不认小数，单独走 Number。
    const n = /^\d+(?:\.\d+)?$/.test(h[1]) ? Number(h[1]) : cnNum(h[1]);
    if (Number.isFinite(n)) {
      // 2026-12-13（S2）：支持"两小时三十分钟后"这类多段单位累加。
      // 旧实现命中小时就直接 return，后面的 30 分钟被丢掉。
      const mi2 = t.match(/(\d{1,3}|[一二两三四五六七八九十]{1,3})\s*分钟\s*[后後]?/);
      const mins = mi2 ? cnNum(mi2[1]) : 0;
      return n * 3600000 + (Number.isFinite(mins) ? mins * 60000 : 0);
    }
  }
  const mi = t.match(/(\d{1,3}|[一二两三四五六七八九十]{1,3})\s*分钟\s*[后後]?/);
  if (mi) {
    const n = cnNum(mi[1]);
    if (Number.isFinite(n)) return n * 60000;
  }
  return 0;
}

/**
 * 抠出日期。返回 { date(当天 00:00), fromWeekday, next }。
 * fromWeekday=来自"周三"这类说法；next=带"下"字（下周三）。
 * 认 明天/后天/下周三/9月24日/2026-09-24。
 */
export function parseDay(text, now = Date.now()) {
  const t = normText(text);
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  const none = { date: d, fromWeekday: false, next: false };

  // 2026-11-24 修（P2）：日期回读校验。setFullYear/setMonth 会把不存在的日期
  //   （非闰年 2 月 29 日、4 月 31 日）静默溢出到别的月份，随后顺推又推到明年，
  //   用户看到"已添加"却设错。这里统一回读，溢出则标 invalidDate 交给 parseWhen 报错。
  const bad = (label) => ({ ...none, invalidDate: label });
  const full = t.match(/(\d{4})\s*[-/.年]\s*(\d{1,2})\s*[-/.月]\s*(\d{1,2})\s*[日号]?/);
  if (full) {
    const y = Number(full[1]); const mo = Number(full[2]); const da = Number(full[3]);
    const probe = new Date(y, mo - 1, da);
    if (probe.getFullYear() !== y || probe.getMonth() !== mo - 1 || probe.getDate() !== da) return bad(full[0]);
    d.setFullYear(y, mo - 1, da);
    return { date: d, fromWeekday: false, next: false };
  }
  const md = t.match(/(?:^|[^\d:])(\d{1,2})\s*[-/.月]\s*(\d{1,2})\s*[日号]?/);
  if (md) {
    const mo = Number(md[1]);
    const da = Number(md[2]);
    if (mo >= 1 && mo <= 12 && da >= 1 && da <= 31) {
      const probe = new Date(d.getFullYear(), mo - 1, da);
      if (probe.getMonth() !== mo - 1 || probe.getDate() !== da) {
        // 2026-11-25 修（历轮暂缓项复核）：没写年份的"2月29日"按当前年 probe 会
        //   失败（2027 年报"日期不存在"，而用户本意常是下一个闰年 2028）。
        //   既有测试明确要求非闰年 2/29 返回不可解析，故不改判据、只在文案里
        //   提示写年份（给出下一个闰年），既不破坏测试又让用户能一次改对。
        if (mo === 2 && da === 29) {
          const thisYear = d.getFullYear();
          for (let k = 1; k <= 8; k += 1) {
            const y = thisYear + k;
            if (new Date(y, 1, 29).getDate() === 29) {
              return { ...bad(md[0]), leapHint: y };
            }
          }
        }
        return bad(md[0]);
      }
      d.setMonth(mo - 1, da);
      const today = new Date(now).setHours(0, 0, 0, 0);
      if (d.getTime() < today) {
        // 2/29 等日期在“今年已过”后直接 +1 年可能溢出到 3/1；逐年找下一个真实存在的日期。
        let nextYear = d.getFullYear() + 1;
        let found = false;
        for (let k = 0; k < 8; k += 1) {
          const candidate = new Date(nextYear + k, mo - 1, da);
          if (candidate.getMonth() === mo - 1 && candidate.getDate() === da) {
            nextYear += k;
            found = true;
            break;
          }
        }
        if (!found) return bad(md[0]);
        d.setFullYear(nextYear, mo - 1, da);
      }
      return { date: d, fromWeekday: false, next: false };
    }
  }

  if (/大后天/.test(t)) d.setDate(d.getDate() + 3);
  else if (/后天/.test(t)) d.setDate(d.getDate() + 2);
  // 2026-11-23 修（P2）：明晚/明早/明晨也是“明天”，旧实现只认“明天/明日”。
  //   于是“明早7点”日期停在今天、还被 applyMeridian 当成下午 7 点。
  else if (/明日|明天|明晚|明早|明晨/.test(t)) d.setDate(d.getDate() + 1);
  else if (/今天|今日|今晚|今早|今夜|今晨/.test(t)) { /* 就是今天 */ }
  else {
    // 2026-11-27 BUGHUNT-X2 BUG-2：此前只认"天/日"，"一周后/两周后/3周后"
    // 落到今天（且 past=false，无过期提示）。补认周单位，按 7 天换算。
    const rel = t.match(/(\d{1,3}|[一二三四五六七八九十两]{1,3})\s*(天|日|周|星期|礼拜)\s*[后後]/);
    if (rel) {
      const n = cnNum(rel[1]);
      const mult = /周|星期|礼拜/.test(rel[2]) ? 7 : 1;
      if (Number.isFinite(n)) { d.setDate(d.getDate() + n * mult); return { date: d, fromWeekday: false, next: false }; }
    }
    // 2026-11-28 修（P2）：`周` 后面紧跟的数字可能只是时钟（“每周 20:00”），
    //   旧正则把 2 当成周二，于是“每周 20:00”被排到周二。
    //   1-7 后面若还是数字/冒号/“点”，说明是时间，不是星期。
    const wm = t.match(/(上|下)?\s*(?:个)?\s*(?:周|星期|礼拜)\s*([一二三四五六日天末]|[1-7](?![\d:：点]))/);
    if (wm) {
      const target = /[1-7]/.test(wm[2]) ? Number(wm[2]) % 7 : WEEK[wm[2]];
      const dir = wm[1] || '';
      // 2026-11-26 外部审查（P2）：旧实现先归到“今天或之后的下一次出现”，再无条件 +7。
      //   当目标星期早于今天时，那次出现**已经在下周**，再 +7 就跳到下下周：
      //   周二说“下周一”被排到 13 天后（应为 6 天后）。
      //   正确语义：先找“下周一”这个锚点，再加目标星期在本周内的偏移。
      let diff;
      if (dir === '下') {
        const toNextMonday = ((8 - d.getDay()) % 7) || 7;   // 周一→7，周二→6，周日→1
        const offset = target === 0 ? 6 : target - 1;       // 周一=0 … 周日=6
        diff = toNextMonday + offset;
      } else if (dir === '上') {
        // “上周三”是上一个自然周的周三，不是“本周已过的周三”。
        const mondayOffset = (d.getDay() + 6) % 7;
        const targetOffset = target === 0 ? 6 : target - 1;
        diff = targetOffset - mondayOffset - 7;
      } else {
        diff = target - d.getDay();
        if (diff < 0) diff += 7;
      }
      d.setDate(d.getDate() + diff);
      return {
        date: d,
        fromWeekday: true,
        next: dir === '下',
        pastWeekday: dir === '上'
      };
    }
  }
  return none;
}

/** 认重复规则：每天 / 每个工作日 / 每周一 / 每月 5 号 / 每隔 3 天。 */
export function parseRepeat(text) {
  const t = normText(text);
  if (/每\s*个?\s*工作日|工作日|(?:周|星期)一到(?:周|星期)五/.test(t)) return { type: 'weekdays' };
  // 2026-11-28 修（P2）：“每周 20:00”里的 2 是时钟不是周二；
  //   同时补上“每两周 / 每隔一周”这类按周计的间隔（旧实现落到一次性且时间已过）。
  const iw = t.match(/每\s*(隔)?\s*(\d{1,3}|[一二三四五六七八九十两]{1,3})\s*(?:个)?\s*(?:周|星期|礼拜)/);
  if (iw) {
    const n = cnNum(iw[2]);
    if (Number.isFinite(n) && n > 0) {
      return { type: 'interval', days: (iw[1] ? n + 1 : n) * 7 };
    }
  }
  const wm = t.match(/每\s*(?:个)?\s*(?:周|星期|礼拜)\s*([一二三四五六日天末]|[1-7](?![\d:：点]))/);
  if (wm) return { type: 'weekly', weekday: /[1-7]/.test(wm[1]) ? Number(wm[1]) % 7 : WEEK[wm[1]] };
  if (/每\s*(?:个)?\s*(?:周|星期|礼拜)/.test(t)) return { type: 'weekly' };        // 星期几由起始日期决定
  const mm = t.match(/每\s*(?:个?月|月)\s*(\d{1,2}|[一二三四五六七八九十]{1,3})\s*[号日]/);
  if (mm) {
    const day = cnNum(mm[1]);
    // 2026-12-13（S1）：32 号不存在，不能悄悄推进成 31 号。
    if (Number.isFinite(day) && day >= 1 && day <= 31) return { type: 'monthly', day };
    if (Number.isFinite(day)) return { type: 'invalid', error: '每月日期必须是 1~31 号。' };
  }
  const im = t.match(/每\s*(隔)?\s*(\d{1,3}|[一二三四五六七八九十两]{1,3})\s*天/);
  if (im) {
    const n = cnNum(im[2]);
    if (Number.isFinite(n) && n > 0) {
      // 2026-12-06（回归复查）：「每隔一天」是固定说法 = 隔一天一次（2 天）。
      // 旧实现把「隔」当可选前缀，排成了每天；「每隔 3 天」仍按口语的“每 3 天”
      // 处理（不改成 4 天，避免把常见说法整体推后一天）。
      return { type: 'interval', days: im[1] && n === 1 ? 2 : n };
    }
  }
  if (/每天|每日|天天/.test(t)) return { type: 'daily' };
  return null;
}

/** 由某次发生时间推出下一次。 */
export function nextAfter(at, repeat, now = Date.now()) {
  const d = new Date(at);
  const type = repeat?.type;
  if (type === 'daily' || type === 'interval') {
    d.setDate(d.getDate() + Math.max(1, Number(repeat.days) || 1));
  } else if (type === 'weekly') {
    const target = Number.isFinite(repeat.weekday) ? repeat.weekday : d.getDay();
    d.setDate(d.getDate() + 1);
    let guard = 0;
    while (d.getDay() !== target && guard < 10) { d.setDate(d.getDate() + 1); guard += 1; }
  } else if (type === 'weekdays') {
    d.setDate(d.getDate() + 1);
    let guard = 0;
    while ((d.getDay() === 0 || d.getDay() === 6) && guard < 10) { d.setDate(d.getDate() + 1); guard += 1; }
  } else if (type === 'monthly') {
    const day = Math.min(31, Math.max(1, Number(repeat.day) || d.getDate()));
    d.setDate(1);
    d.setMonth(d.getMonth() + 1);
    // 2026-12-13（S1）：短月份没有 29/30/31 号时不能悄悄压到月末。
    // 例如“每月31号”在 2 月应跳到 3 月 31 日，而不是 2 月 28 日。
    let guard = 0;
    while (guard < 24) {
      const last = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
      if (day <= last) { d.setDate(day); break; }
      d.setMonth(d.getMonth() + 1);
      guard += 1;
    }
  } else {
    d.setDate(d.getDate() + 1);
  }
  return d.getTime();
}

/**
 * 从 at 推进到 repeat 规则下的第一个未来时间。
 * 不能只循环固定 500 次：1970 年起的每日日程需要推进约 2 万次，500 次后仍是过去，
 * 会 seed 一条过期提醒并被核心立即发出。日/周间隔按整步跳，周/月规则再逐次校正。
 */
export function advanceToFuture(at, repeat, now = Date.now()) {
  let t = Number(at);
  if (!Number.isFinite(t) || !repeat) return t;
  if (repeat.type === 'daily' || repeat.type === 'interval') {
    const step = Math.max(1, Math.trunc(Number(repeat.days) || 1));
    if (t <= now) {
      const d = new Date(t);
      const behindDays = Math.max(0, Math.ceil((now - t) / 86400000));
      const jumps = Math.max(1, Math.ceil(behindDays / step));
      d.setDate(d.getDate() + jumps * step);
      t = d.getTime();
    }
    // 夏令时/边界会让一次粗跳仍差几小时；最多补 1000 次。
    let guard = 0;
    while (t <= now && guard < 1000) { t = nextAfter(t, repeat, now); guard += 1; }
    return t;
  }
  let guard = 0;
  while (t <= now && guard < 200000) { t = nextAfter(t, repeat, now); guard += 1; }
  return t;
}

/**
 * 把起始时间对到重复规则上，并保证它落在未来。
 * 「每月 5 号 10:00」光看时间是看不出 5 号在哪的（句子里没有日期），
 * 得按规则对齐；对齐后要是已经过去了，就顺推到下一次。
 */
export function alignFirst(at, repeat, now = Date.now()) {
  let t = Number(at);
  if (!Number.isFinite(t) || !repeat) return t;
  const d = new Date(t);
  if (repeat.type === 'weekly' && Number.isFinite(repeat.weekday)) {
    let guard = 0;
    while (d.getDay() !== repeat.weekday && guard < 10) { d.setDate(d.getDate() + 1); guard += 1; }
    t = d.getTime();
  } else if (repeat.type === 'monthly' && Number.isFinite(repeat.day)) {
    // 2026-12-13（S1）：只落在真正有这一天的月份；短月份跳过，不压到月末。
    const day = Math.min(31, Math.max(1, repeat.day));
    d.setDate(1);
    let guard = 0;
    while (guard < 24) {
      const last = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
      if (day <= last) { d.setDate(day); break; }
      d.setMonth(d.getMonth() + 1);
      guard += 1;
    }
    t = d.getTime();
  } else if (repeat.type === 'weekdays') {
    let guard = 0;
    while ((d.getDay() === 0 || d.getDay() === 6) && guard < 10) { d.setDate(d.getDate() + 1); guard += 1; }
    t = d.getTime();
  }
  return advanceToFuture(t, repeat, now);
}

/** 总入口：一句话 → 时间戳 + 重复规则。 */
export function parseWhen(input, opts = {}) {
  const now = Number(opts.now) || Date.now();
  const s = opts.settings ?? {};
  const t = normText(input);
  if (!t) return { ok: false, error: '没给时间' };

  const repeat = parseRepeat(t);
  if (repeat?.type === 'invalid') return { ok: false, error: repeat.error };

  // ① "3小时后""10分钟后""3天后" 这类直接是偏移量
  const offset = parseOffset(t);
  if (offset > 0) {
    const at = alignFirst(now + offset, repeat, now);
    return { ok: true, at, repeat, hasClock: true, past: false, offset };
  }

  // ② 日期 + 时刻
  const day = parseDay(t, now);
  if (day.invalidDate) return {
    ok: false,
    // 2026-11-25：2月29日附带下一个闰年提示，避免用户反复踩"日期不存在"。
    error: `没有 ${day.invalidDate} 这一天（日期不存在或该年不是闰年），换个日期试试。`
      + (day.leapHint ? `想设闰日请写明年份，如 ${day.leapHint}-02-29。` : '')
  };
  if (day.pastWeekday && !repeat) {
    return { ok: false, error: '「上周…」已经过去，不能作为未来日程；请说具体日期，或改成「这周… / 下周…」。' };
  }
  const clock = parseClock(t);
  if (clock?.invalid) return { ok: false, error: clock.error };
  const hasDateWord = /(今天|今日|今晚|明天|明日|明晚|明早|明晨|后天|大后天|\d{4}|周|星期|礼拜|天后|日後)/.test(t)
    || Boolean(t.match(/(?:^|[^\d:])(\d{1,2})\s*[-/.月]\s*(\d{1,2})/));
  const hasTimeWord = Boolean(clock)
    || /\d{1,2}\s*[:：]\s*\d{2}/.test(t)
    || /(上午|下午|早上|晚上|中午|凌晨|傍晚|夜里|点半|点整)/.test(t);

  if (!hasDateWord && !hasTimeWord) {
    return { ok: false, error: `没认出时间：${t}。可以写「明天下午三点」「9月24日 15:00」「每周一 09:30」这类，或直接给 ISO 时间「2026-09-24T15:00:00」。` };
  }

  let h;
  let mi;
  if (clock) {
    const a = applyMeridian(clock.h, clock.m, t, s.ambiguousHour || 'pm', clock.is24);
    h = a.h;
    mi = a.m;
  } else {
    // 只有「下午 / 晚上」这类时段词、没给具体时刻：按语义取默认时刻，
    // 不能一律用 defaultHour=9 —— 「明天下午开会」会被排到早上 9 点（R13 P2）。
    const def = Number(s.defaultHour ?? 9);
    if (/晚上|夜里|夜晚|今晚|明晚|半夜/.test(t)) h = Math.max(def, 19);
    else if (/下午|傍晚/.test(t)) h = Math.max(def, 14);
    else if (/中午|晌午|正午/.test(t)) h = Math.max(def, 12);
    else if (/凌晨|清晨/.test(t)) h = Math.min(def, 6);
    else h = def;
    mi = Number(s.defaultMinute ?? 0);
  }

  const at0 = new Date(day.date);
  at0.setHours(h, mi, 0, 0);
  if (!Number.isFinite(at0.getTime())) return { ok: false, error: '算出来的时间不合法' };
  let at = at0.getTime();

  // ③.5 "晚上 / 半夜的零点"= 次日 00:00。中文里"今晚12点""今晚0点""今晚24点"
  //     都指今天入夜之后跨过去的那一天零点，必须顺延一天，否则落在当天零点
  //     （不是已过去就是与"今晚"语义矛盾）。applyMeridian 已把这些写法统一成 h=0。
  //     2026-11-24 修（P2）：原实现有两个错——
  //       ① 只看 clock.h===12 且排除"明晚"，导致"今晚0点"不推进、"明晚12点"
  //          与"今晚12点"撞到同一天；
  //       ② 只要 h 归到 0 且带"晚上"语义就应推进，与"明/后"前缀无关（parseDay
  //          已按前缀推进了基准日，这里再 +1 正是"入夜跨日"的语义）。
  //     判据用 applyMeridian 归一后的 h===0 且原句含"晚上"语义，不再看原 clock.h。
  if (h === 0 && /晚上|夜里|夜晚|半夜|今晚|明晚|明夜/.test(t)) {
    at = new Date(at).setDate(new Date(at).getDate() + 1);
  }

  // ③ "周三 09:00" 而今天就是周三且 09:00 已过 → 按下周三算
  if (day.fromWeekday && !day.next && !day.pastWeekday && at <= now) at = new Date(at).setDate(new Date(at).getDate() + 7);

  // ④ "三点开会"而今天三点已过 → 明天三点
  if (!hasDateWord && s.rollToTomorrow !== false && at <= now) {
    at = new Date(at).setDate(new Date(at).getDate() + 1);
  }

  // ⑤ 对到重复规则上（每月 5 号 / 每周一 这类）
  at = alignFirst(at, repeat, now);

  return { ok: true, at, repeat, hasClock: Boolean(clock), past: at <= now };
}

/** 人类可读时间：9月24日 15:00（明天）。 */
export function formatAt(ms, now = Date.now()) {
  const d = new Date(ms);
  if (!Number.isFinite(ms)) return '时间未定';
  const date = `${d.getMonth() + 1}月${d.getDate()}日`;
  const time = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  const base = `${date} ${time}`;
  const day0 = new Date(now); day0.setHours(0, 0, 0, 0);
  const diff = Math.round((new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime() - day0.getTime()) / 86400000);
  const rel = diff === 0 ? '今天' : diff === 1 ? '明天' : diff === 2 ? '后天' : diff === -1 ? '昨天' : '';
  return rel ? `${base}（${rel}）` : base;
}

export function describeRepeat(repeat) {
  if (!repeat) return '';
  const names = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
  switch (repeat.type) {
    case 'daily': return '每天';
    case 'weekdays': return '每个工作日';
    case 'weekly': return Number.isFinite(repeat.weekday) ? `每${names[repeat.weekday]}` : '每周';
    case 'monthly': return `每月 ${repeat.day} 号`;
    case 'interval': return `每隔 ${repeat.days} 天`;
    default: return '重复';
  }
}

/** 提醒文案：核心会在前面加「⏰ 提醒：」。 */
export function renderReminderText(item, tpl = '{title}{note}') {
  const note = item?.note ? `（${item.note}）` : '';
  // 2026-11-24 修（P2）：标题 / 备注由模型按用户话语写入，原先直接作 replace 的
  //   replacement 字符串 —— 里面的 $& / $' / $` 会被当成替换模式，且链式 replace
  //   会让标题里的 "{note}" 被二次展开。改为：先一次性分词替换成不会碰撞的哨兵，
  //   最后再把哨兵换回原值（函数式 replacement，用户输入永远不被解释）。
  const values = { title: String(item?.title ?? ''), note, time: formatAt(item?.repeat ? item.nextAt ?? item.at : item.at) };
  const slots = [];
  // 哨兵用"索引 + 随机前缀"，保证不会与用户输入碰撞；收集后再逐个换回，
  // 全程用函数式 replacement，用户输入里的 $& / $' / {note} 都保持字面量。
  let n = 0;
  let out = String(tpl ?? '{title}{note}').replace(/\{(title|note|time)\}/g, (_, k) => {
    slots.push(values[k] ?? '');
    return `\u0000QQA_REM_SLOT_${n++}\u0000`;
  });
  // 倒序回填：先填高索引，避免先填入的用户内容里恰好含低索引哨兵而被二次替换。
  for (let i = slots.length - 1; i >= 0; i -= 1) {
    out = out.split(`\u0000QQA_REM_SLOT_${i}\u0000`).join(slots[i]);
  }
  return out;
}

// ── 存储 ──────────────────────────────────────────────────────────────────
// ⚠️（2026-10-14 修 M9）本模块原先没做原子写，写盘中断会留下半个 JSON；读取失败时
//   又静默回落空数据，两者叠加会静默丢日程。写入现已改为 tmp+rename。
//   2026-12 进一步修读取：
//     · ENOENT（首次使用）→ 空数据；
//     · JSON 解析/结构错误 → 先备份 .corrupt-<ts>，再回落空数据；
//     · IO 错误（EBUSY/EPERM/EACCES/EMFILE…）→ 抛错并保留原文件，禁止后续覆盖。
//   备份失败同样抛错，宁可本次不能用，也不能让下一次保存把可抢救的数据覆盖掉。

function quarantineCorrupt(file, reason) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  try {
    fs.renameSync(file, `${file}.corrupt-${stamp}`);
    log(`日程文件无法解析（${reason}），已备份为 schedules.json.corrupt-${stamp}，本次以空数据启动`);
  } catch (backupError) {
    // 改名失败时绝不能回空数据继续写：下一次 saveData 会把原文件覆盖成新内容。
    const detail = backupError?.message ?? backupError;
    log(`日程文件损坏且无法备份（${detail}），已暂停读写，原文件保留`);
    throw new Error(`日程文件损坏且无法备份（${detail}），已暂停读写；请手动检查 schedules.json`);
  }
}

export function loadData(file = dataFile()) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') {
      /* 第一次用，没有文件很正常 */
      return { version: 1, items: [] };
    }
    // 读不出来（EBUSY/EPERM/EACCES/EMFILE…）不等于文件损坏。绝不能改名或回落空数据，
    // 否则下一次保存会用空数组覆盖掉用户仍完好的日程文件。
    log(`日程读取失败（${error?.code || error?.message || error}），原文件保留，本次不读写`);
    throw error;
  }

  let raw;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    quarantineCorrupt(file, error?.message ?? error);
    return { version: 1, items: [] };
  }
  if (!raw || !Array.isArray(raw.items)) {
    // 文件存在但结构不对：同样按坏文件处理（不能让一次异常覆盖掉可抢救的数据）
    quarantineCorrupt(file, 'schedules.json 结构异常');
    return { version: 1, items: [] };
  }
  return raw;
}

export function saveData(data, file = dataFile()) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    // tmp + rename 原子替换：要么是旧的完整文件，要么是新的完整文件，绝无半个 JSON
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(data, null, 1)}\n`, 'utf8');
    fs.renameSync(tmp, file);
    return true;
  } catch (error) {
    log(`日程写入失败：${error?.message ?? error}`);
    try { fs.rmSync(`${file}.${process.pid}.tmp`, { force: true }); } catch { /* ignore */ }
    return false;
  }
}

function newId() {
  return `s_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
}

/** 往核心提醒系统塞一条（真正负责"到点发消息"的是它）。 */
export function seedReminder(reminders, item, settings = cfg()) {
  if (!reminders?.add || !item?.chatKey) return '';
  try {
    const entry = reminders.add({
      chatKey: item.chatKey,
      text: renderReminderText(item, settings.reminderText),
      dueAt: item.repeat ? (item.nextAt || item.at) : item.at,
      createdBy: String(item.createdBy ?? '')
    });
    return entry?.id ?? '';
  } catch (error) {
    log(`写入核心提醒失败：${error?.message ?? error}`);
    return '';
  }
}

// ── 后台轮询：只推进重复日程，不自己发消息 ────────────────────────────────

/**
 * 一轮检查。核心提醒系统可用时只做"把重复日程推进到下一次并补一条提醒"；
 * 拿不到核心提醒系统（老版本/被裁掉）时才自己用 sender 发，保证功能不塌。
 *
 * 同一进程内并发调用（setInterval 与首跑/测试）必须复用同一个 Promise：
 * 兜底发送要 await 网络，慢于 tickInterval 时若重入，会读到同一个 dueAt 再发一遍。
 */
export function tick(opts = {}) {
  if (tickInFlight) return tickInFlight;
  tickInFlight = tickInner(opts).finally(() => { tickInFlight = null; });
  return tickInFlight;
}

async function tickInner(opts = {}) {
  const now = opts.now ?? Date.now();
  const s = opts.settings ?? cfg();
  const reminders = opts.reminders ?? captured.reminders;
  const sender = opts.sender ?? captured.sender;
  const data = opts.data ?? loadData();
  const stale = Math.max(0, Number(s.staleMs) || 7200000);
  const keepMs = Math.max(0, Number(s.keepDays) || 30) * 86400000;
  let changed = false;
  let advanced = 0;
  let sent = 0;
  let pruned = 0;
  const pendingSeeds = [];

  for (const it of data.items) {
    if (it.enabled === false || it.done) continue;
    const dueAt = Number(it.repeat ? (it.nextAt || it.at) : it.at);
    if (!Number.isFinite(dueAt) || now < dueAt) continue;      // 还没到点

    if (reminders?.add) {
      if (!it.repeat) {
        // ⚠️ 2026-11-18 修（P2）：一次性日程交给核心提醒后这里直接 continue ——
        //   核心发完不会回调，"完成"永远没人写：条目永久留在 schedules.json，
        //   schedule_list 仍把它当"未到时间"，findItem 也把它算作有效。
        //   保守收敛：过期超过 24 小时的一次性日程直接标记完成（此时核心早已处理过）。
        if (now - dueAt > 24 * 3600 * 1000) {
          it.done = true;
          it.firedAt = it.firedAt || dueAt;
          changed = true;
        }
        continue;                     // 一次性的早塞进核心了，交给它发
      }
      // 2026-11-27 BUGHUNT-X2 BUG-3：正常推进时要撤销旧 core 提醒，避免旧提醒成孤儿；
      // 但旧提醒仍 pending 且未超 stale 时先跳过，等核心发完再推进。
      // 2026-11-28：tick 先跑不能抢撤尚未触发的提醒。
      const prevCoreIdOld = it.coreReminderId;
      let prevCoreWasPending = false;
      if (prevCoreIdOld && reminders.cancel) {
        let stillPending = false;
        try {
          const pend = typeof reminders.pending === 'function' ? reminders.pending() : null;
          stillPending = Array.isArray(pend) && pend.some((r) => r && r.id === prevCoreIdOld);
        } catch { /* 查不到就按旧行为处理 */ }
        if (stillPending && now - dueAt < stale) continue;   // 这一轮还没发，别推进
        try {
          const removed = reminders.cancel(prevCoreIdOld);
          // 只有“原本 pending、确实撤掉”的旧提醒才允许在写盘失败时重新 seed；
          // 已经触发过的旧提醒重新 seed 会补发一条重复提醒。
          prevCoreWasPending = stillPending && removed === true;
        } catch (error) {
          // ReminderStore.cancel 写盘失败会回滚内存并抛错 —— 旧提醒仍然有效。
          // 此时推进并 seed 新提醒会让旧提醒和新提醒同时存在，造成重复发送。
          log(`撤销旧提醒失败，本轮不推进（${error?.message ?? error}）`);
          continue;
        }
      }
      const prevNextAt = it.nextAt;
      const prevCoreId = it.coreReminderId;
      it.nextAt = advanceToFuture(dueAt, it.repeat, now);
      const newId = seedReminder(reminders, it, s);
      // 2026-11-26 终审：核心提醒写入失败时**不要推进** —— 否则磁盘上 nextAt 已经
      //   跳到下一次，这一轮的提醒却根本没进 ReminderStore（这一轮永久丢失）。
      //   保持原 nextAt，下一轮 tick 会重试。
      if (!newId) {
        it.nextAt = prevNextAt;
        it.coreReminderId = prevCoreId;
        continue;
      }
      it.coreReminderId = newId;
      // 记下本轮推进，写盘失败时要撤销新提醒并回滚内存（见下方 saveData 分支）。
      pendingSeeds.push({ item: it, prevNextAt, prevCoreId, newId, prevCoreWasPending });
      advanced += 1;
      changed = true;
    } else if (sender?.sendTextBatch) {
      // 兜底：没有核心提醒系统，自己发。
      // 发送成功但写盘失败时，磁盘仍是旧状态；用 fallbackSent 记住“这条已发过”，
      // 下一轮只补写推进结果，不再重复发送。
      const fallbackKey = `${it.id}|${dueAt}`;
      const alreadySent = fallbackSent.get(fallbackKey);
      if (alreadySent) {
        it.firedAt = alreadySent.firedAt;
        it.firedCount = alreadySent.firedCount;
        if (alreadySent.repeat) it.nextAt = alreadySent.nextAt;
        else it.done = true;
        changed = true;
        continue;
      }
      try {
        await sender.sendTextBatch(it.chatKey, [`⏰ 提醒：${renderReminderText(it, s.reminderText)}`]);
        it.firedAt = now;
        it.firedCount = (it.firedCount ?? 0) + 1;
        sent += 1;
        changed = true;
        if (it.repeat) {
          it.nextAt = advanceToFuture(dueAt, it.repeat, now);
        } else {
          it.done = true;
        }
        fallbackSent.set(fallbackKey, {
          firedAt: it.firedAt,
          firedCount: it.firedCount,
          repeat: Boolean(it.repeat),
          nextAt: it.nextAt
        });
        while (fallbackSent.size > FALLBACK_SENT_MAX) {
          const oldest = fallbackSent.keys().next().value;
          if (oldest === undefined) break;
          fallbackSent.delete(oldest);
        }
      } catch (error) {
        log(`兜底发送日程提醒失败：${error?.message ?? error}`);
      }
    }
  }

  const removedIds = new Set();
  if (keepMs > 0) {
    const before = data.items.length;
    data.items = data.items.filter((it) => {
      const drop = !it.repeat && it.done && it.firedAt && now - it.firedAt > keepMs;
      if (drop) removedIds.add(it.id);
      return !drop;
    });
    pruned = before - data.items.length;
    if (pruned) changed = true;
  }

  if (changed && !opts.data) {
    // 2026-11-19 修（第十三轮 P3）：上方兜底分支的 await sendTextBatch 会让出事件循环，
    //   期间 schedule_add/del 可能同步 load→push→save 落盘；若直接用旧 data 覆盖，
    //   并发增删的日程被静默回滚（lost update）。写盘前重读磁盘，按 id 把 tick 改动
    //   的字段合并进最新快照；被并发删掉的条目不再写回。
    const latest = loadData();
    const byId = new Map(data.items.map((it) => [it.id, it]));
    const merged = {
      ...latest,
      items: latest.items.map((it) => {
        const mine = byId.get(it.id);
        return mine ? {
          ...it,
          nextAt: mine.nextAt, done: mine.done, firedAt: mine.firedAt,
          firedCount: mine.firedCount, coreReminderId: mine.coreReminderId
        } : it;
      })
    };
    // prune 删除的条目：从合并结果里同步剔除。
    // ⚠️ 2026-11-22 修（P2）：旧实现从**已经被过滤过的** data.items 里重算 removed，
    //   结果恒为空 —— 历史日程永远删不掉，而且每次 tick 都 changed=true 重写一遍。
    if (removedIds.size) {
      merged.items = merged.items.filter((it) => !removedIds.has(it.id));
    }
    if (!saveData(merged)) {
      // 2026-11-26 终审（P2）：写盘失败时本轮已 seed 的新提醒必须撤掉，
      //   并把内存里的推进回滚 —— 磁盘仍是旧 nextAt，下一轮 tick 会再次推进并
      //   再 seed 一条，旧提醒又没人取消，结果是同一条日程堆出多份提醒。
      for (const p of pendingSeeds) {
        try { reminders?.cancel?.(p.newId); } catch { /* 已经没了 */ }
        p.item.nextAt = p.prevNextAt;
        // 只有原本在 pending、确实被 cancel 掉的旧提醒才需要挂回去；
        // 已触发/不存在的旧 ID 重新 seed 会补发重复提醒。
        p.item.coreReminderId = p.prevCoreWasPending
          ? (seedReminder(reminders, p.item, s) || '')
          : p.prevCoreId;
      }
      log('日程写盘失败：本轮推进已回滚，下一轮重试');
      return { advanced: 0, sent, pruned: 0, changed: false, saveFailed: true };
    }
    // 本轮兜底发送状态已随 merged 落盘，可以忘掉防重记录。
    fallbackSent.clear();
  }
  return { advanced, sent, pruned, changed };
}

/** 起后台轮询。只有拿到过 ctx（里面有 reminders/sender）才有意义。 */
function startTicker() {
  if (timer) return;
  const ms = Math.max(5000, Number(cfg().tickMs) || 30000);
  timer = setInterval(() => {
    tick().catch((error) => log(`日程轮询出错：${error?.message ?? error}`));
  }, ms);
  timer.unref?.();
  // 2026-11-18 修（P2）：首跑定时器原来没保存引用，deactivate() 只清 interval ——
  // 禁用/热重载后还会多跑一次 tick()。
  firstTimer = setTimeout(() => {
    tick().catch((error) => log(`日程轮询出错：${error?.message ?? error}`));
  }, 1500);
  firstTimer.unref?.();
  log(`日程轮询已启动：每 ${Math.round(ms / 1000)} 秒检查重复日程`);
}

/** 第一次拿到工具 ctx 时启动轮询（ctx 里才有 reminders / sender）。 */
function ensureTicker(ctx) {
  if (ctx?.reminders) captured.reminders = ctx.reminders;
  if (ctx?.sender) captured.sender = ctx.sender;
  if (ctx?.chatKey) captured.chatKey = ctx.chatKey;
  startTicker();
}

// ── 工具用到的查询 ────────────────────────────────────────────────────────

/** 按 id / 关键词 / 序号找一条日程。 */
export function findItem(items, query, now = Date.now()) {
  const q = String(query ?? '').trim();
  if (!q) return { match: null, candidates: [] };
  const alive = items.filter((it) => !it.done && it.enabled !== false);
  // ⚠️ 2026-11-22 修（P2）：旧实现先做 `id.endsWith(q)` 再做数字序号 —— 日程 id
  //   是 `s_` + base36，可能正好以 "1" 结尾，用户照列表说「删第 1 个」时会被
  //   随机 id 抢走，删掉另一条。现在：完整 id > 纯数字序号 > 非数字后缀。
  const exact = alive.find((it) => it.id === q);
  if (exact) return { match: exact, candidates: [exact] };

  if (/^\d+$/.test(q)) {
    const idx = Number(q);
    if (Number.isFinite(idx) && idx >= 1) {
      // 序号按用户「看到的列表」口径解：schedule_list 默认 future + 20 条截断，
      // 全量 alive 排序后的第 N 条可能根本不在列表里 → 删错条目（R13 P2）。
      const visible = listSchedules(items, { now, scope: 'future', limit: 20 });
      if (idx <= visible.length) return { match: visible[idx - 1], candidates: [visible[idx - 1]] };
    }
    return { match: null, candidates: [] };
  }

  const suffix = alive.find((it) => it.id.endsWith(q));
  if (suffix) return { match: suffix, candidates: [suffix] };

  const hits = alive.filter((it) => String(it.title ?? '').includes(q) || String(it.note ?? '').includes(q));
  if (hits.length === 1) return { match: hits[0], candidates: hits };
  return { match: null, candidates: hits };
}

/** 列出日程（默认只看还没过的）。 */
export function listSchedules(items, opts = {}) {
  const now = opts.now ?? Date.now();
  const scope = opts.scope ?? 'future';
  const limit = Math.max(1, Number(opts.limit) || 20);
  const due = (it) => (it.repeat ? (it.nextAt || it.at) : it.at);
  let list = items.filter((it) => it.enabled !== false && !it.done);
  if (scope === 'future') list = list.filter((it) => due(it) >= now);
  else if (scope === 'today') list = list.filter((it) => {
    const d = new Date(due(it));
    const t = new Date(now);
    return d.getFullYear() === t.getFullYear() && d.getMonth() === t.getMonth() && d.getDate() === t.getDate();
  });
  else if (scope === 'week') list = list.filter((it) => due(it) >= now && due(it) <= now + 7 * 86400000);
  list.sort((a, b) => due(a) - due(b));
  return list.slice(0, limit);
}

/** 渲染成给模型/群友看的文字。 */
export function renderList(items, now = Date.now()) {
  if (!items.length) return '当前没有待办日程。';
  return items.map((it, i) => {
    const when = formatAt(it.repeat ? (it.nextAt || it.at) : it.at, now);
    const rep = describeRepeat(it.repeat);
    const note = it.note ? ` · ${it.note}` : '';
    return `${i + 1}. ${it.title} — ${when}${rep ? ` · ${rep}` : ''}${note}  [${it.id}]`;
  }).join('\n');
}

// ── Skill 生命周期 ────────────────────────────────────────────────────────

export function setup(api) {
  cfg = api.config;
  log = api.log;

  api.registerTool({
    id: 'schedule_add',
    name: '添加日程',
    description: '添加一个日程/提醒，到时间机器人会自动在当前群提醒。支持一次性（明天下午三点开会）和重复（每周一 09:30 晨会、每月 5 号交房租）。',
    category: 'utility',
    icon: '📅',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: '日程标题，例如「项目例会」「交房租」' },
        at: { type: 'string', description: '时间。中文或 ISO 都行：明天下午三点 / 9月24日 15:00 / 每周一 09:30 / 2026-09-24T15:00:00' },
        repeat: { type: 'string', description: '可省略。at 里已经写了「每天」「每周一」这类就不用填；单独填时写 daily / weekly / monthly / weekdays' },
        note: { type: 'string', description: '可省略。备注，会跟提醒一起发出去' }
      },
      required: ['title', 'at']
    },
    async execute(ctx, args) {
      try {
        ensureTicker(ctx);
        const ownerKey = ownerKeyOf(ctx);
        if (!ownerKey) {
          return { content: '缺少会话标识，没法把日程绑到当前群/私聊。请在会话里再试一次。', isError: true };
        }
        const s = cfg();
        const title = String(args?.title ?? '').trim();
        if (!title) return { content: '得先说日程叫什么。', isError: true };

        const raw = String(args?.at ?? '').trim();
        const parsed = parseWhen(raw || String(args?.repeat ?? ''), { now: Date.now(), settings: s });
        if (!parsed.ok) return { content: parsed.error, isError: true };
        let repeat = parsed.repeat;
        if (!repeat && args?.repeat) {
          // 2026-11-23 修（P2）：模型可能把“每周一/每周/每月5号”直接填进 repeat，
          //   旧代码 `{ type: String(args.repeat).toLowerCase() }` 把它变成未知 type，
          //   nextAfter 落到 default 分支 → 每天都提醒。先按同一套中文规则归一，
          //   再接受英文白名单；实在认不出就报错，别静默退化成“每天”。
          const rawRepeat = String(args.repeat).trim();
          repeat = parseRepeat(rawRepeat);
          if (!repeat) {
            const lower = rawRepeat.toLowerCase();
            if (['daily', 'weekly', 'monthly', 'weekdays'].includes(lower)) repeat = { type: lower };
          }
          if (!repeat) {
            return {
              content: `没认出重复规则「${rawRepeat}」。请写 daily / weekly / monthly / weekdays，或直接在时间那句里写「每天」「每周一」「每月5号」这类。`,
              isError: true
            };
          }
        }

        const now = Date.now();
        const item = {
          id: newId(),
          title,
          note: String(args?.note ?? '').trim(),
          chatKey: ownerKey,
          createdBy: String(ctx.selfId ?? ''),
          createdAt: now,
          at: parsed.at,
          repeat: repeat ?? null,
          nextAt: parsed.at,
          coreReminderId: '',
          firedAt: 0,
          firedCount: 0,
          enabled: true
        };
        const data = loadData();
        data.items.push(item);
        item.coreReminderId = seedReminder(captured.reminders, item, s);
        // 2026-11-26 外部审查（P3）：seedReminder 失败会返回空串，旧实现仍落盘并回复
        //   “到点我会提醒” —— 实际核心提醒没写进去，一次性日程到点又直接 continue，
        //   永远不会发。核心提醒可用但没拿到 id，就按失败处理，不保存日程。
        if (captured.reminders?.add && !item.coreReminderId) {
          return { content: '日程没有保存：写入核心提醒失败（磁盘不可写或被占用）。请稍后重试。', isError: true };
        }
        // 2026-11-19 修（第十三轮 P2）：saveData 失败返回 false 不抛，原代码丢弃返回值——
        //   核心提醒已 seed 生效但日程未落盘，重启后「幽灵提醒」照发、日程表里却没有。
        //   写失败就撤销刚 seed 的提醒并如实报错，保证两侧一致。
        if (!saveData(data)) {
          let cancelled = !item.coreReminderId || !captured.reminders?.cancel;
          if (item.coreReminderId && captured.reminders?.cancel) {
            try { cancelled = captured.reminders.cancel(item.coreReminderId); } catch (error) {
              log(`写盘失败后撤销提醒也失败（${error?.message ?? error}）`);
              cancelled = false;
            }
          }
          return {
            content: cancelled
              ? '日程写入失败（磁盘不可写或文件被占用），已撤销该提醒，请稍后重试'
              : '日程写入失败，撤销提醒也失败；可能留下一条幽灵提醒，请重启后检查日程列表',
            isError: true
          };
        }

        const when = formatAt(item.at, now);
        const rep = describeRepeat(item.repeat);
        const tail = parsed.past ? '（这个时间点已经过了，会马上提醒一次）' : '';
        log(`新增日程：${title} @ ${when}${rep ? ` [${rep}]` : ''}`);
        return { content: `已添加日程：${title} — ${when}${rep ? `，${rep}` : ''}${item.note ? `，备注：${item.note}` : ''}${tail}\n编号 ${item.id}。到点我会在群里提醒，不用你再问。` };
      } catch (error) {
        return { content: `添加日程失败：${error?.message ?? error}`, isError: true };
      }
    }
  });

  api.registerTool({
    id: 'schedule_list',
    name: '查看日程',
    description: '列出已经添加的日程。默认只看还没到时间的，也可以看今天/本周/全部。',
    category: 'utility',
    icon: '📋',
    parameters: {
      type: 'object',
      properties: {
        scope: { type: 'string', description: 'future=还没到的（默认）／today=今天的／week=未来七天／all=全部' }
      }
    },
    async execute(ctx, args) {
      try {
        ensureTicker(ctx);
        const ownerKey = ownerKeyOf(ctx);
        if (!ownerKey) return { content: '缺少会话标识，没法查看当前群的日程。', isError: true };
        const s = cfg();
        const scope = String(args?.scope ?? 'future').toLowerCase();
        // 2026-11-26 外部审查（P2）：日程按 chatKey 隔离。旧实现读全表，B 群能看到
        //   并删除 A 群的日程（隐私泄露 + 误删别人的提醒）。缺 chatKey 一律不读。
        const mine = loadData().items.filter((it) => String(it.chatKey || '') === ownerKey);
        const items = listSchedules(mine, { scope: ['today', 'week', 'all'].includes(scope) ? scope : 'future', limit: s.listLimit ?? 20 });
        return { content: renderList(items) };
      } catch (error) {
        return { content: `查看日程失败：${error?.message ?? error}`, isError: true };
      }
    }
  });

  api.registerTool({
    id: 'schedule_del',
    name: '删除日程',
    description: '删掉一条日程。可以按编号删，也可以按标题关键词删（比如「删掉明天的会议」传「会议」）。同时会撤掉还没发出的提醒。',
    category: 'utility',
    icon: '🗑️',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '日程编号（如 s_ab12x）、标题关键词，或列表里的序号（1/2/3）' }
      },
      required: ['query']
    },
    async execute(ctx, args) {
      try {
        ensureTicker(ctx);
        const ownerKey = ownerKeyOf(ctx);
        if (!ownerKey) return { content: '缺少会话标识，没法删除当前群的日程。', isError: true };
        const data = loadData();
        // 2026-11-26 外部审查（P2）：只允许查/删本会话的日程。
        const mine = data.items.filter((it) => String(it.chatKey || '') === ownerKey);
        const { match, candidates } = findItem(mine, args?.query);
        if (!match) {
          if (candidates.length > 1) {
            return { content: `有 ${candidates.length} 条都匹配「${args?.query}」，说清楚要删哪条：\n${renderList(candidates)}`, isError: true };
          }
          return { content: `没找到匹配「${args?.query}」的日程。可以用 schedule_list 先看看有哪些。`, isError: true };
        }
        data.items = data.items.filter((it) => it.id !== match.id);
        // 2026-11-19 修（第十三轮 P2）：写盘失败必须回滚整个删除。
        // 2026-11-26 终审（P2）改成**先落盘、再撤提醒**：
        //   旧顺序「先 cancel → 再 saveData」在写盘失败时只能重新 seed，而新提醒 id
        //   写不回磁盘 —— 下一次删除从磁盘读到旧 id，cancel(旧 id) 是 no-op，
        //   于是留下「日程已删、提醒照发」的幽灵提醒。
        //   先写日程：失败时提醒根本没动，日程与提醒都保持原样，最简单也最一致。
        if (!saveData(data)) {
          data.items.push(match);
          return { content: '日程删除失败（磁盘不可写或文件被占用），该日程与提醒都保持原样，请稍后重试', isError: true };
        }
        // 日程已落盘删除，再撤提醒。cancel 写盘失败时它自己会回滚内存（ReminderStore），
        // 把日程也恢复回去即可回到一致状态，不会留下幽灵提醒。
        if (match.coreReminderId && captured.reminders?.cancel) {
          try {
            captured.reminders.cancel(match.coreReminderId);
          } catch (error) {
            data.items.push(match);
            if (saveData(data)) {
              return { content: `日程删除失败：撤销提醒时磁盘不可写（${error?.message ?? error}），已恢复该日程，请稍后重试`, isError: true };
            }
            return { content: `日程删除失败：撤销提醒时磁盘不可写（${error?.message ?? error}），且日程状态未能恢复，请重启后检查日程列表`, isError: true };
          }
        }
        log(`删除日程：${match.title}（${match.id}）`);
        return { content: `已删除日程：${match.title}（${formatAt(match.repeat ? match.nextAt : match.at)}）。` };
      } catch (error) {
        return { content: `删除日程失败：${error?.message ?? error}`, isError: true };
      }
    }
  });
}

/**
 * 动态提示词片段：提醒模型按系统给的时间解析日程。
 *
 * ⚠️ 2026-09-24：不再注入「现在是 YYYY-MM-DD 周X HH:MM」这个分钟级时间戳。
 *   原因（实测）：这段会被 src/prompt.js 拼进【系统提示】末尾，而请求的缓存前缀顺序是
 *   [工具 schema][系统提示][用户提示] —— 一个分钟级时间戳放在系统提示 98% 深处，
 *   每次跨分钟都会把它后面的整个用户提示（历史块+记忆+本次唤醒）踢出前缀缓存：
 *   实测首轮命中率从 ~97% 掉到 ~26%，且活跃群里几乎每分钟必断一次。
 *   核心已经在用户提示最末尾提供等价的分钟级【当前时间】（src/prompt.js，粒度已压到分钟），
 *   这里只保留"以它为基准"的指令文本，不再重复时间本身。
 */
export function promptSections(ctx) {
  return [{
    id: 'schedule-now',
    title: '当前时间',
    priority: 40,
    content: '解析日程时间时，以提示词最末尾给出的【当前时间】为基准（「下周三」「明天下午三点」都按它换算，不要自己猜）。'
  }];
}

/**
 * 热重载失败时核心会补一次 activate（plugin-loader.js:375），
 * 这时把后台轮询接回去；平时由工具 ctx 触发启动，这里就是个兜底。
 */
export function activate(ctx = {}) {
  // 启动/热重载时核心会把 reminders/sender 放进 context。旧实现没有参数，
  // captured 一直是 null，只有用户调用过 schedule 工具才会起 ticker ——
  // 重启后没人调工具，重复日程发完这一次就再也不会续期。
  if (ctx?.reminders) captured.reminders = ctx.reminders;
  if (ctx?.sender) captured.sender = ctx.sender;
  if (ctx?.chatKey) captured.chatKey = ctx.chatKey;
  if (!timer && (captured.reminders || captured.sender)) startTicker();
}

/** 禁用插件 / 热重载时收干净，别留定时器。 */
export function deactivate() {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
  if (firstTimer) {
    clearTimeout(firstTimer);
    firstTimer = null;
  }
  fallbackSent.clear();
}

export function available() { return true; }

export const internals = {
  normText, cnNum, parseClock, applyMeridian, parseOffset, parseDay, parseRepeat,
  alignFirst, nextAfter, advanceToFuture, parseWhen, formatAt, describeRepeat, renderReminderText,
  loadData, saveData, seedReminder, tick, findItem, listSchedules, renderList,
  dataFile, captured
};
