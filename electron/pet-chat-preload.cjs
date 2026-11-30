// 桌宠「直接对话」窗口的受限桥（2026-10-24）。
//
// 只给四类事：读一次快照、发一句（可带文件路径）、选文件、关掉自己（外加跳到开发工单）。
// 没有"选会话"这个口子 —— 这条窗口只连主人自己的会话（private:<机器人自己的QQ号>），
// 从接口层面就不给它往别的群发消息的能力。
// 文件只过**路径**：内容由后端按需读，渲染进程不接触字节，也拿不到任何读写能力。
// 不暴露 ipcRenderer、不暴露 fetch/文件系统/模型凭据。
const { contextBridge, ipcRenderer, webUtils } = require('electron');

function subscribe(channel, callback) {
  if (typeof callback !== 'function') return () => {};
  const listener = (_event, value) => callback(value);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

contextBridge.exposeInMainWorld('qqPetChat', Object.freeze({
  ready: () => ipcRenderer.send('qqa-chat:ready'),
  snapshot: () => ipcRenderer.invoke('qqa-chat:snapshot'),
  send: (text, files = []) => ipcRenderer.invoke('qqa-chat:send', {
    text: String(text || '').slice(0, 2000),
    files: (Array.isArray(files) ? files : []).slice(0, 8).map((f) => ({
      path: String(f?.path || ''),
      name: String(f?.name || ''),
      size: Number(f?.size) || 0
    }))
  }),
  // 加号：主进程弹原生文件选择框（可多选）
  pickFiles: () => ipcRenderer.invoke('qqa-chat:pick-files'),
  // 拖放：把 File 对象换成磁盘路径（只回路径，不给读写能力）。
  // 2026-11-25 修（P2）：webUtils.getPathForFile 是 Renderer-only，必须在 preload
  // 解析。2026-11-26 补漏：解析出路径后还要让主进程登记，否则 qqa-chat:send
  // 的 pickedChatFiles 白名单不认它，拖进来的文件点发送必然失败。
  // 渲染进程拿不到 ipcRenderer，不能自己调登记通道；也不能伪造 File.path
  // （webUtils 对构造器造出来的 File 返回空），所以边界没有被放宽。
  pathForFile: async (file) => {
    try {
      if (!webUtils?.getPathForFile) return { ok: false, error: '当前 Electron 版本不支持拖放取路径' };
      const p = webUtils.getPathForFile(file);
      if (!p) return { ok: false, error: '取不到这个文件的路径' };
      return await ipcRenderer.invoke('qqa-chat:register-dropped-file', p);
    } catch (error) {
      return { ok: false, error: String(error?.message || error) };
    }
  },
  hide: () => ipcRenderer.send('qqa-chat:hide'),
  openDev: () => ipcRenderer.send('qqa-chat:open-dev'),
  onTyping: (callback) => subscribe('qqa-chat:typing', callback),
  onRefresh: (callback) => subscribe('qqa-chat:refresh', callback),
}));
