// E1 界面 —— 渲染层入口：挂载 React 根。
// 字体双轨自托管（Engineered Canvas Typography）：Geist Sans 走 UI，JetBrains Mono 走等宽；
// fontsource 的 @font-face 由 Vite 抽成同源资产，配合 index.html CSP 的 font-src 'self'。
import { createRoot } from "react-dom/client";

import "@fontsource/geist-sans/400.css";
import "@fontsource/geist-sans/500.css";
import "@fontsource/geist-sans/600.css";
import "@fontsource-variable/jetbrains-mono/index.css";

import "./app.css";
import { App } from "./app.js";
import { ErrorBoundary } from "./components/ui/error-boundary.js";
import { resetProposalSelections } from "./components/workspace/proposal-selection-store.js";
import { applyDocumentLocale, getLocaleMode } from "./lib/i18n.js";
import { navigate } from "./lib/router.js";

// 仅开发演示：dev server 下带 ?demo=1 打开时装内存桥桩（夹具数据），供浏览器截图验收。
const demoReady =
  import.meta.env.DEV && new URLSearchParams(window.location.search).has("demo")
    ? import("./demo.js").then((module) => module.installDemoBridge())
    : Promise.resolve();

const container = document.getElementById("root");
if (container === null) {
  throw new Error("挂载点 #root 不存在：请检查 src/ui/index.html。");
}
// 渲染首帧前立即同步 <html lang> / data-locale / dir，避免异步设置未返回时短暂停留在默认 zh-CN。
applyDocumentLocale(getLocaleMode());
void demoReady.then(() => {
  createRoot(container).render(
    <ErrorBoundary
      onGoHome={() => {
        resetProposalSelections();
        navigate("open", {}, { skipGuards: true });
      }}
    >
      <App />
    </ErrorBoundary>,
  );
});
