// UI 收尾轮 —— 截图装置的 preload：把 window.desktop 桥接到主进程（apiRequest/selectDirectory
// 经 ipcRenderer 转发，与真实桥同纪律；getStatus/聊天能力为静默桩——截图链路不涉聊天流）。
const { ipcRenderer } = require("electron");

window.desktop = {
  apiRequest: (method, path, body) => ipcRenderer.invoke("harness-api", method, path, body),
  selectDirectory: () => ipcRenderer.invoke("harness-select-dir"),
  getStatus: async () => ({ health: { ok: true } }),
  runMockLoop: async () => undefined,
  onLoopEvent: () => () => undefined,
  chatStart: async () => ({ kind: "stream" }),
  onChatEvent: () => () => undefined,
  chatAbort: async () => false,
};
