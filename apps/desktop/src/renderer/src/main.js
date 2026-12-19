// E0 调试页逻辑 —— 原生 JS，无框架、无组件库；经 window.desktop（contextBridge）访问主进程。
"use strict";

/** @param {string} id @returns {HTMLElement} */
const $ = (id) => /** @type {HTMLElement} */ (document.getElementById(id));

/** @param {string} text @param {"info"|"err"|"dim"} [tone] */
function line(text, tone = "info") {
  const output = $("output");
  const div = document.createElement("div");
  if (tone !== "info") div.className = tone === "err" ? "err" : "dim";
  div.textContent = text;
  output.appendChild(div);
  output.scrollTop = output.scrollHeight;
}

async function refreshStatus() {
  if (!window.desktop) {
    line("未检测到 window.desktop：本页须经 Electron 壳（预加载脚本）打开，直接用浏览器打开不可用。", "err");
    return;
  }
  try {
    const status = await window.desktop.getStatus();
    $("service-mode").textContent = status.serviceMode ?? "（未知）";
    $("port").textContent = String(status.servicePort);
    $("health").textContent = status.health?.ok
      ? `正常（${status.health.service}）`
      : `异常：${status.health?.error ?? "未知"}`;
    $("model").textContent = status.modelReady
      ? status.requestedModelId
      : `${status.requestedModelId}（不可用：${status.modelMessage}）`;
    $("token-source").textContent =
      status.tokenSource === "env" ? "环境变量注入（值不显示）" : "内部随机生成（值不显示）";
    line(`✔ 状态已刷新：端口 ${status.servicePort}（${status.modelMessage}）`, "dim");
  } catch (error) {
    line(`获取状态失败：${String(error)}`, "err");
  }
}

window.addEventListener("DOMContentLoaded", () => {
  void refreshStatus();
  $("refresh").addEventListener("click", () => void refreshStatus());
});
