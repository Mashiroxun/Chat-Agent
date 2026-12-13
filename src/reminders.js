// 提醒（闹钟/计时）持久化存储。
// 文件：data/reminders.json
// 每条：{ id, chatKey, text, dueAt, createdAt, createdBy, fired }
//
// 设计：模型通过 set_reminder 工具设定 → 这里落盘 → ReminderScheduler 到点触发。
// 落盘是为了重启不丢：进程重启后调度器会重新加载所有未触发的提醒。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DATA_DIR } from './config.js';
import { atomicWriteJson } from './atomic-write.js';

const REMINDER_FILE = path.join(DATA_DIR, 'reminders.json');

function load() {
  const raw = (() => {
    try { return fs.readFileSync(REMINDER_FILE, 'utf8'); } catch (error) {
      if (error?.code === 'ENOENT') return null;
      // 读不了（EBUSY/EPERM）：不能当“没有文件”，否则下一次 add/markFired 会把
      // 内存里的空列表写回去，把用户所有提醒删掉。抛给 ReminderStore 构造方暴露。
      throw error;
    }
  })();
  if (raw === null) return [];
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    // 2026-11-28 修（P2）：坏 JSON / 全 NUL 时旧实现静默返回 []，随后任一写操作
    //   用空列表覆盖磁盘 —— 所有待触发提醒永久消失。先隔离再当新文件。
    try {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      fs.renameSync(REMINDER_FILE, `${REMINDER_FILE}.corrupt-${stamp}`);
      console.error(`[reminders] 提醒文件解析失败，已隔离为 .corrupt-${stamp}：${error?.message ?? error}`);
    } catch (renameError) {
      // 隔离失败说明原文件还被占用：绝不能回空列表继续写盘。
      throw new Error(`提醒文件损坏且无法备份（${renameError?.message ?? renameError}），为避免覆盖已暂停读写`);
    }
    return [];
  }
  if (parsed && Array.isArray(parsed.reminders)) {
    // 2026-12-06（P3）：数组形状合法不代表条目合法。`[null]` 会让 due() 的
    // `r.fired` 抛 TypeError，调度循环每 20 秒失败一次，所有提醒静默停摆。
    const valid = parsed.reminders.filter((r) => r && typeof r === 'object' && !Array.isArray(r));
    if (valid.length !== parsed.reminders.length) {
      console.error(`[reminders] 忽略 ${parsed.reminders.length - valid.length} 条非法提醒记录（非对象）`);
    }
    return valid;
  }
  // 形状不对（例如被写成数组/字符串）同样按损坏处理。
  try {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    fs.renameSync(REMINDER_FILE, `${REMINDER_FILE}.corrupt-${stamp}`);
    console.error(`[reminders] 提醒文件结构异常（缺少 reminders 数组），已隔离为 .corrupt-${stamp}`);
  } catch (renameError) {
    throw new Error(`提醒文件结构异常且无法备份（${renameError?.message ?? renameError}），为避免覆盖已暂停读写`);
  }
  return [];
}

function save(reminders) {
  // 统一走 atomic-write：原来这里手写 tmp + rename，Windows 上被占用时直接抛错。
  // 统一实现会短退避重试，失败返回 false —— 必须让调用方看见，不能再静默吞掉。
  return atomicWriteJson(REMINDER_FILE, { reminders }, 1);
}

function saveOrThrow(reminders, what) {
  if (!save(reminders)) {
    // 内存态已经改了，这里只负责把失败显式暴露给工具/调度器；不回滚内存态 ——
    // markFired 若回滚会让提醒每 20 秒重复发送。最坏是重启后重复一次，日志可见。
    console.error(`[reminders] ${what} 未能写入磁盘，重启后该变更可能丢失`);
    throw new Error(`${what} 未能写入磁盘，请稍后重试`);
  }
}

export class ReminderStore {
  constructor() {
    // 文件读不出来时不崩启动，但必须禁止任何写回 —— 否则内存里的空列表会把
    // 磁盘上还没读到的提醒全部覆盖掉。
    this.writeBlocked = false;
    try {
      this.reminders = load();
    } catch (error) {
      this.reminders = [];
      this.writeBlocked = true;
      console.error('[reminders] 提醒文件不可读，本次会话暂停写入以免覆盖：', error?.message ?? error);
    }
  }

  #assertWritable() {
    if (this.writeBlocked) throw new Error('提醒文件不可读，本次会话已暂停写入；请重启或手动检查 reminders.json');
  }

  /** 新增一条提醒。返回该提醒。 */
  add({ chatKey, text, dueAt, createdBy = '' }) {
    this.#assertWritable();
    // ⚠️ dueAt 必须是**有限的**时间戳（2026-10-07 修）。
    //   原写 `Number(dueAt)` 不校验：传进来非法值（空串/坏日期）会变成 NaN，
    //   而 due() 的筛选用 `r.dueAt <= now` —— NaN 的比较恒为 false，
    //   于是这条提醒**永远不触发**，却一直留在 reminders.json 里，
    //   prune() 只管已 fired 的，也不会清它 → 永久残留条目。
    const ts = Number(dueAt);
    if (!Number.isFinite(ts)) {
      throw new Error('提醒时间不合法（dueAt 必须是时间戳）');
    }
    const entry = {
      id: `r_${Date.now().toString(36)}${crypto.randomBytes(3).toString('hex')}`,
      chatKey: String(chatKey),
      text: String(text ?? '').trim(),
      dueAt: ts,
      createdAt: Date.now(),
      createdBy: String(createdBy ?? ''),
      fired: false
    };
    this.reminders.push(entry);
    try {
      saveOrThrow(this.reminders, '新增提醒');
    } catch (error) {
      // 2026-11-26 外部审查（P3）：新增失败时内存里不能留这条“幽灵提醒”。
      //   markFired 不能回滚（会每 20 秒重复发送），但 add 还没触发过，回滚是安全的。
      this.reminders = this.reminders.filter((r) => r.id !== entry.id);
      throw error;
    }
    return entry;
  }

  /** 列出某会话未触发的提醒（按到期时间升序）。 */
  pending(chatKey = null) {
    return this.reminders
      .filter((r) => !r.fired && (!chatKey || r.chatKey === chatKey))
      .sort((a, b) => a.dueAt - b.dueAt);
  }

  /** 取所有到点且未触发的提醒。 */
  due(now = Date.now()) {
    return this.reminders.filter((r) => !r.fired && r.dueAt <= now);
  }

  /** 标记一条提醒已触发（落盘）。 */
  markFired(id, reason = '') {
    this.#assertWritable();
    const r = this.reminders.find((x) => x.id === id);
    if (!r) return false;
    r.fired = true;
    r.firedAt = Date.now();
    // 2026-11-29（S2-8）：记下"为什么算触发" —— 白名单外被丢弃的提醒原本与正常
    //   触发无法区分，用户以为发过了。带上原因后 UI/排障能分清。
    if (reason) r.firedReason = String(reason);
    saveOrThrow(this.reminders, '提醒触发状态');
    return true;
  }

  /** 取消一条提醒（按 id）。返回是否取消成功。 */
  cancel(id) {
    this.#assertWritable();
    const prev = this.reminders;
    const next = this.reminders.filter((x) => x.id !== id);
    if (next.length === prev.length) return false;
    this.reminders = next;
    try {
      saveOrThrow(this.reminders, '取消提醒');
    } catch (error) {
      // 2026-11-26 终审（P3）：与 add 对齐 —— 写盘失败必须回滚内存。
      //   旧实现先删内存再写盘，写盘抛错后调用方看到“取消失败”，但本进程内
      //   再查已经是“没找到”；重启后从磁盘加载，这条提醒又活了。
      this.reminders = prev;
      throw error;
    }
    return true;
  }

  /** 清理已触发很久的旧提醒（保留最近 200 条已触发的，防文件无限增长）。 */
  prune() {
    if (this.writeBlocked) return;
    const fired = this.reminders.filter((r) => r.fired).sort((a, b) => (b.firedAt || 0) - (a.firedAt || 0));
    const pending = this.reminders.filter((r) => !r.fired);
    if (fired.length > 200) {
      this.reminders = [...pending, ...fired.slice(0, 200)];
      // prune 是后台清理，失败不该打断主链路；错误已由 save() 内的 atomic-write 记录。
      save(this.reminders);
    }
  }
}
