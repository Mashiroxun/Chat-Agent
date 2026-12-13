// Profile identity is deliberately limited to a numeric instance id.
const rawProfile = String(process.env.QQ_AGENT_PROFILE ?? '').trim();

export const PROFILE_ID = /^\d+$/.test(rawProfile) ? rawProfile : '';

export function isSecondary() {
  return PROFILE_ID !== '';
}

export function profileSuffix() {
  return isSecondary() ? `-${PROFILE_ID}` : '';
}

export function dataDirName() {
  return `data${profileSuffix()}`;
}

export function portOffset() {
  // 每个实例偏移 PROFILE_ID * 100：#2 → +200、#3 → +300。
  // 恒 100 的旧实现会让 #2 和 #3 的 HTTP/OneBot 端口互撞。
  return isSecondary() ? Number(PROFILE_ID) * 100 : 0;
}

/**
 * 协议端 WebUI（SnowLuma 控制台）端口。
 *
 * 为什么必须跟着 profile 一起偏移（2026-12-10）：多开时每个实例各配一份协议端，
 * 但 WebUI 端口原先处处写死 5099 —— #2 的「一键接入」会登录到 #1 的协议端，
 * 而 protocol-onboard 注入前有一条「先把别的号卸掉」的既有逻辑（否则两个 OneBot
 * 抢 3001），于是 #2 点一次接入就把 #1 正在用的机器人踢下线。
 * 这里让端口跟着 offset 走：宁可 #2 连不上（提示用户去协议端改端口），
 * 也不能误操作另一个实例。主实例 offset=0，仍是 5099，行为不变。
 */
export function webuiPort() {
  return 5099 + portOffset();
}

export function describeInstance() {
  return isSecondary() ? `QQ Agent #${PROFILE_ID}` : 'QQ Agent';
}
