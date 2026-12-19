// E1 界面 —— 会话内打开结果（内存级单例存储）。
// 打开成功后把摘要交给总览页用（树导航、总表入口、项目名等概览端点没有的数据）；
// 渲染层重载（Ctrl+R）会丢失内存：总览页发现没有摘要时回退拉 overview 端点，
// 端点报 not-open 则自动回打开页——永不白屏。
// 项目记忆：成功打开 / 重载后成功恢复都在这里统一写入最近项目清单（仅渲染层 localStorage）。

import type { OpenProjectSummary } from "./types.js";
import { rememberRecentProject } from "./recent-projects.js";

let currentSummary: OpenProjectSummary | null = null;
const listeners = new Set<() => void>();
export function subscribeOpenSummary(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** 当前已打开项目的摘要；尚未打开（或重载后丢失）为 null。 */
export function getOpenSummary(): OpenProjectSummary | null {
  return currentSummary;
}

/** 记录打开成功后的摘要（打开新项目会覆盖旧的），并把项目写进最近打开清单。 */
export function setOpenSummary(summary: OpenProjectSummary): void {
  currentSummary = summary;
  rememberRecentProject(summary);
  listeners.forEach((listener) => listener());
}

/** 清空摘要（测试隔离用；正常交互里打开新项目直接覆盖即可）。 */
export function resetOpenSummary(): void {
  currentSummary = null;
  listeners.forEach((listener) => listener());
}
