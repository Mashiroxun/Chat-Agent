// 详尽日志系统：分级 + 落盘 + 内存环形缓冲（供 UI 查看）。
//
// 设计目标：
//   - 分级：debug / info / warn / error，可配置最低落盘级别
//   - 落盘：data/logs/qq-agent-YYYY-MM-DD.log，按天滚动，自动清理旧文件
//   - 内存缓冲：最近 N 条留在内存，UI「日志」页签实时查看（SSE 推送）
//   - 不丢 console：所有日志同时仍走原 console（开发期习惯不变）
//
// 用法：
//   import { logger } from './logger.js';
//   logger.info('模块', '消息', 可选额外对象);
//   logger.setLevel('debug');
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DATA_DIR } from './config.js';

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };
const MAX_MEMORY = 500;          // 内存里保留最近多少条（UI 查看）
const KEEP_DAYS = 7;             // 日志文件保留天数

function logsDir() {
  return path.join(DATA_DIR, 'logs');
}

/* r92（R78-4）：目录只确保一次。原实现在每条日志的落盘分支里都调一次
   fs.mkdirSync(logsDir(), {recursive:true}) —— 那是一次真实 syscall，而日志是
   热路径（启动期一次能刷几百条）。目录一旦建好就不会消失，缓存一个布尔即可。 */
let logsDirReady = false;
function ensureLogsDir() {
  if (logsDirReady) return;
  try {
    fs.mkdirSync(logsDir(), { recursive: true });
    logsDirReady = true;
  } catch { /* 建不出来就让下面的 appendFileSync 自己失败一次 */ }
}

function pad2(n) {
  return n < 10 ? `0${n}` : String(n);
}

function todayFile() {
  const d = new Date();
  const name = `qq-agent-${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}.log`;
  return path.join(logsDir(), name);
}

// ── 脱敏层（M3，2026-10-17）──────────────────────────────────────────────
//
// 为什么必须放在**日志的唯一出口**：插件拿到的 `api.log / api.warn / api.error`
// 最终都汇到这里落盘 + 推 SSE，而插件完全可以把任意内容写进日志
// （典型：`api.error(err)` 里带上完整请求 URL、响应体、配置对象）。
// `safe-fetch.js` 的错误文案本身就含 hostname 与完整 URL，query 里常带 token；
// 模型/插件也可能把整个 settings 打出来 —— 那是把 `data/logs/*.log` 变成凭据外泄通道。
//
// 主链路 `llm.js` 只记 key 的 sha1 指纹 + 字符数、**不落 key 正文**，这块本来是对的；
// 缺口只在 logger 这一层没有兜底，所以补在这里：**先脱敏再进内存/SSE/磁盘**，
// 三处共用同一份已脱敏文本，不会出现"SSE 里没有但文件里有"。
//
// 取舍：宁可多打几个 `***`（脱敏过头只是少几条排查线索），也绝不放过一次真实泄漏。
// 因此匹配规则刻意宽松 —— 值只要 ≥8 个字符就吃掉，不试图判断"这看起来像不像真 key"。
const REDACT_RULES = [
  // 2026-12-06（P2）：URL authority 里的 user:pass@host。前面的 key=value 规则
  // 认不出 http://user:pass@proxy 这种形态；这里先把 userinfo 整体替换。
  [/\b([a-z][a-z0-9+.-]*:\/\/)([^\s\/?#@]+)@/gi, '$1***@'],
  // 常见厂商密钥前缀（OpenAI sk-、GitHub gh[pousr]_、AWS AKIA/ASIA、Slack xox）
  [/\bsk-[A-Za-z0-9_-]{16,}/g, 'sk-***'],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}/g, 'gh***_***'],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, 'AKIA***'],
  [/\bxox[baprs]-[A-Za-z0-9-]{10,}/g, 'xox***-***'],
  // `Bearer <token>` 形态（Authorization 头最常见的写法）
  [/\b(bearer)\s+[A-Za-z0-9._~+/-]{12,}=*/gi, '$1 ***'],
  // key / token / password / cookie 等键名后跟的值（JSON、URL query、日志文本三种形态都覆盖）
  // 2026-12-06：值不再要求 ≥8 字符 —— 短密码同样必须脱敏。
  [/((?:api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|id[_-]?token|auth[_-]?token|authorization|token|secret|client[_-]?secret|password|passwd|pwd|cookie|sessdata|psk|credential)\s*["']?\s*[:=]\s*["']?)([^\s"',;}\]]{1,})/gi, '$1***'],
  // URL query 里的敏感参数（?access_token=… / &key=… / &sign=…）
  [/([?&](?:access_token|refresh_token|id_token|api[_-]?key|apikey|key|token|secret|password|passwd|signature|sig|sign|credential)=)([^&\s"'#]{1,})/gi, '$1***'],
  // 2026-11-27 BUGHUNT-T1 BUG-2：个人标识类（用户红线：日志不得带 QQ 号/昵称/手机号/邮箱/用户目录）。
  // 用稳定假 ID 而非纯删除，保留"同一 ID 跨日志可关联"的排障能力。
  [/\b1[3-9]\d{9}\b/g, '[手机号]'],
  [/[\w.+-]+@[\w-]+\.[\w.-]+/g, '[邮箱]'],
  [/\b([1-9]\d{4,11})\b/g, (_m, id) => `uid_${crypto.createHash('sha1').update(String(id)).digest('hex').slice(0, 8)}`],
  [/(?:[A-Za-z]:\\Users\\[^\\\s]+|\/Users\/[^\/\s]+)/g, '[用户目录]']
];

// 热路径快速返回：上面每条规则都要求文本里出现 `[:=]` 或某个密钥前缀，
// 没有这些特征就一定匹配不到 —— 省掉逐条 replace 的整串扫描。
// （日志是热路径，启动期一次能刷几百条，见文件头 r92 注释的同类取舍。）
// 2026-11-27 补：裸数字 QQ 号/手机号、邮箱、用户目录不含 [:=]，若不加特征会被
// 快速返回跳过（BUG-2 探针实测的根因之一）。\d{5,} 覆盖 QQ/群号，@ 覆盖邮箱。
const REDACT_HINT = /[:=]|sk-|bearer|gh[pousr]_|AKIA|ASIA|xox|@|Users[\\\/]|\d{5,}/i;

export function redact(text) {   // 2026-11-27：导出供 early-boot fallbackLog 复用（BUG-3）
  if (!text) return text;
  const s = String(text);
  if (!REDACT_HINT.test(s)) return s;
  let out = s;
  for (const [re, rep] of REDACT_RULES) {
    try { out = out.replace(re, rep); } catch { /* 单条规则异常不影响其它规则 */ }
  }
  return out;
}

class Logger {
  constructor() {
    this.level = LEVELS.info;         // 默认 info 及以上落盘
    this.memory = [];                 // 环形缓冲 [{ts, level, module, text}]
    this.listeners = new Set();       // onLog 监听（SSE 推送）
    this.mirrorConsole = true;        // 是否同时走 console
    this.writing = false;             // 重入标记：监听器若再打日志，直接丢弃（防递归爆炸）
  }

  setLevel(level) {
    // 2026-12-12 修（D4A-1，P2）：普通对象 LEVELS['constructor'] / '__proto__' /
    // 'toString' 会命中原型链、值非 null —— 旧写法把 this.level 赋成函数/对象，
    // 落盘判据 `lv >= this.level` 恒 false，磁盘日志被静默全关，而 getLevel() 兜底
    // 回 'info'、接口仍报 ok:true。只认自有键，且值必须是数字。
    if (Object.hasOwn(LEVELS, level) && Number.isInteger(LEVELS[level])) {
      this.level = LEVELS[level];
    }
  }

  getLevel() {
    return Object.keys(LEVELS).find((k) => LEVELS[k] === this.level) || 'info';
  }

  /** 订阅新日志（返回退订函数）。 */
  onLog(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /** 内存里最近的日志（UI 首次加载用）。 */
  recent(limit = 200) {
    return this.memory.slice(-Math.max(1, Number(limit) || 200));
  }

  #write(level, module, args) {
    /* 重入防护：onLog 监听器里如果再调 logger.*（例如把日志转发回 logger），
       会形成 #write → 监听器 → #write 的无限递归，每条递归都给文本包一层
       模块前缀 —— 曾经一次事故把单日日志写到 15GB（97.7% 都是重复前缀）。
       重入的调用直接丢弃：外层那条日志已经包含了全部信息。 */
    if (this.writing) return;
    this.writing = true;
    try {
      this.#writeInner(level, module, args);
    } finally {
      this.writing = false;
    }
  }

  #writeInner(level, module, args) {
    const lv = LEVELS[level] ?? LEVELS.info;
    // ⚠️ 脱敏放在**唯一出口**（2026-10-17 修 M3）：下面内存环形缓冲 / console 镜像 /
    //   落盘三处共用这份已脱敏文本，不会出现"SSE 里脱敏了但文件里没有"的漏口。
    //   详见 redact() 的注释 —— 插件日志是凭据外泄通道（错误文案含完整 URL、query 带 token）。
    const text = redact(args.map((a) => {
      if (a instanceof Error) return `${a.message}\n${a.stack || ''}`;
      if (typeof a === 'object' && a !== null) {
        try { return JSON.stringify(a); } catch { return String(a); }
      }
      return String(a);
    }).join(' '));
    const entry = { ts: Date.now(), level, module: String(module || 'app'), text };

    // 内存环形缓冲（UI 查看 + SSE 推送）
    this.memory.push(entry);
    if (this.memory.length > MAX_MEMORY) this.memory.splice(0, this.memory.length - MAX_MEMORY);
    for (const fn of [...this.listeners]) {
      try { fn(entry); } catch { /* ignore */ }
    }

    // console 镜像（开发期）
    if (this.mirrorConsole) {
      const line = `[${entry.module}] ${text}`;
      if (level === 'error') console.error(line);
      else if (level === 'warn') console.warn(line);
      else console.log(line);
    }

    // 落盘（达到最低级别才写）
    if (lv >= this.level) {
      try {
        // r92（R78-4）：目录只确保一次 + 时间戳手工拼。
        // 原实现在每条日志的落盘分支里都调一次 fs.mkdirSync（真实 syscall，
        // 启动期一次刷几百条全记在主进程账上）；toLocaleTimeString('zh-CN',…)
        // 每次调用都新建一个 Intl.DateTimeFormat（贵对象构造，比字符串拼接慢
        // 一到两个数量级）。输出与原实现完全一致（本地时区 24 小时制零填充）。
        ensureLogsDir();
        const d = new Date(entry.ts);
        const time = `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
        const line = `${time} [${level.toUpperCase().padEnd(5)}] [${entry.module}] ${text}\n`;
        // 单条上限：异常对象/大 payload 序列化后可能上 MB，截断保护磁盘
        const capped = line.length > 64 * 1024 ? line.slice(0, 64 * 1024) + '…（过长已截断）\n' : line;
        fs.appendFileSync(todayFile(), capped, 'utf8');
      } catch { /* 写盘失败不影响运行 */ }
    }
  }

  debug(module, ...args) { this.#write('debug', module, args); }
  info(module, ...args) { this.#write('info', module, args); }
  warn(module, ...args) { this.#write('warn', module, args); }
  error(module, ...args) { this.#write('error', module, args); }

  /**
   * 启动定时清理（默认每小时一次）。
   * 2026-11-26 修（P2）：原来 prune() 只在 app.js 启动时调用一次（全项目唯一调用点），
   * 而机器人常连跑数周不重启 —— 于是 KEEP_DAYS=7 形同虚设，当天日志超过 256MB
   * 后的截断保护也再也不会执行（曾经出过单文件 15GB 的事故）。
   * unref 保证这个定时器不阻止进程退出；重复调用不会叠加。
   */
  startAutoPrune(intervalMs = 3600000) {
    if (this._autoPruneTimer) return;
    const ms = Math.max(60000, Number(intervalMs) || 3600000);
    this._autoPruneTimer = setInterval(() => { this.prune(); }, ms);
    try { this._autoPruneTimer.unref?.(); } catch { /* 某些运行时不支持 */ }
  }

  /** 清理超过 KEEP_DAYS 的旧日志文件；同时给单个日志文件设上限（防爆盘）。 */
  prune() {
    try {
      const dir = logsDir();
      if (!fs.existsSync(dir)) return;
      const cutoff = Date.now() - KEEP_DAYS * 86400000;
      for (const f of fs.readdirSync(dir)) {
        if (!f.endsWith('.log')) continue;
        try {
          const fp = path.join(dir, f);
          const st = fs.statSync(fp);
          if (st.mtimeMs < cutoff) { fs.unlinkSync(fp); continue; }
          /* 单文件超过 256MB 即视为异常（正常一天 < 10MB）：
             截断保留尾部最近的内容，并留一行说明。
             曾经递归事故把单文件写到 15GB，97.7% 是重复前缀。 */
          if (st.size > 256 * 1024 * 1024) {
            const keep = 16 * 1024 * 1024;
            const fd = fs.openSync(fp, 'r');
            const buf = Buffer.alloc(keep);
            fs.readSync(fd, buf, 0, keep, st.size - keep);
            fs.closeSync(fd);
            // 2026-11-28 修（审查 P3）：读取起点可能落在多字节 UTF-8 字符/行的
            // 中间 —— 直接 toString 头部会出现乱码 + 一条残行。跳过首个不完整行
            // （从首个换行之后开始取）；若 16MB 里连一个换行都没有才原样保留。
            let text = buf.toString('utf8');
            const nl = text.indexOf('\n');
            if (nl >= 0 && nl < text.length - 1) text = text.slice(nl + 1);
            const head = `（日志异常膨胀，已截断：原 ${(st.size / 1024 / 1024 / 1024).toFixed(2)}GB，保留尾部 16MB）\n`;
            fs.writeFileSync(fp, head + text, 'utf8');
          }
        } catch { /* ignore */ }
      }
    } catch { /* ignore */ }
  }
}

// 日志出口（0.4.9.3）：可整体替换（启动组合 runtime.logger）。
// 用 let + live binding —— 全项目 29 个文件都是 `import { logger }` 直用，
// 没有一处缓存引用（改前已 grep 确认），所以替换后它们自动看到新实例。
export let logger = new Logger();

/**
 * 替换日志出口。传 null 恢复默认。
 * 接口必须提供 debug / info / warn / error 四个方法（其余可选）；
 * 形状不对时忽略并记一条警告，避免把日志系统换成一个会抛错的空壳。
 * @param {null | { debug: Function, info: Function, warn: Function, error: Function }} instance
 */
export function setLogger(instance) {
  if (!instance) { logger = new Logger(); return; }
  const missing = ['debug', 'info', 'warn', 'error'].filter((k) => typeof instance[k] !== 'function');
  if (missing.length) {
    // 此时新实例还没生效，用当前 logger 报错
    logger.warn('logger', `runtime.logger 缺少方法 ${missing.join('/')}，已忽略`);
    return;
  }
  logger = instance;
}
