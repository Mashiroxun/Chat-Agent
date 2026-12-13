// 桌宠对话附件准入（2026-12-04）。
//
// 背景：主进程只允许发送"用户亲自用 + 选过"的文件（pickedChatFiles，30 分钟过期）。
// 旧实现是 `incoming.filter(isPickedFile)`：一批里混有 1 个过期文件、1 个新选文件时，
// 过期那个被静默丢掉，而剩下的非空让整次发送仍算成功 —— 渲染层随后清空全部附件，
// 用户不知道有个文件根本没发出去。
//
// 这里把"通过 / 被拒"分开返回，调用方对任何被拒项都明确报错，不再静默丢。
// 纯函数、不依赖 electron，便于单测。
export function partitionPickedFiles(files, isPicked) {
  const list = Array.isArray(files) ? files : [];
  const ok = [];
  const rejected = [];
  for (const f of list) {
    if (!f || !f.path) continue;
    if (typeof isPicked === 'function' && isPicked(f.path)) ok.push(f);
    else rejected.push(f);
  }
  return { files: ok, rejected };
}
