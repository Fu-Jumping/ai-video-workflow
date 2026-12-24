// E0 壳 —— 入口引导。
// 必须在加载应用模块前改写 process.argv[1]：捆绑产物与 src/service 的模块直跑块共用同一文件，
// 其 isMainModule 判定（argv[1] 与 import.meta.url 同文件）会误触发第二个本地服务实例
// （实测双端口 54496/54497）。先使其失配，再动态加载真正的应用模块。
import { pathToFileURL } from "node:url";

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.argv[1] = "(cranefilm-desktop-electron-entry)";
}

await import("./app.js");
