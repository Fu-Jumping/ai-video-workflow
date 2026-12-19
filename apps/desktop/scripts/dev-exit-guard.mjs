// electron-vite 6 的 dev 在构建失败时只打印错误、doBuild 的 promise 永不落定，Node 排空事件循环后以 0 退出。
// 健康的 dev 会话由 Electron 子进程 close 时显式 process.exit 结束，不会触发 beforeExit。
process.on("beforeExit", (code) => {
  if (code === 0 && !process.env.ELECTRON_RENDERER_URL) process.exitCode = 1;
});