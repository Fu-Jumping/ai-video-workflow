// electron-vite 6 的 dev 在构建失败时只打印错误、doBuild 的 promise 永不落定，Node 排空事件循环后以 0 退出。
// 健康的 dev 会话由 Electron 子进程 close 时显式 process.exit 结束，不会触发 beforeExit。
// 启动前先清除父进程可能残留的 ELECTRON_RENDERER_URL，防止未真正拉起 dev server 却绕过退出守卫（U-205）。
delete process.env.ELECTRON_RENDERER_URL;

process.on("beforeExit", (code) => {
  if (code === 0 && !process.env.ELECTRON_RENDERER_URL) process.exitCode = 1;
});
