// D —— UI 测试共享的零外呼探针（零外呼守卫的断言面）：
// 所有请求必须经 window.desktop 桥桩；真实 fetch / XMLHttpRequest / WebSocket /
// EventSource / window.open 一旦被调用即算违约。组件测试统一在 beforeEach 装上、
// 在 afterEach 断言并还原；集成测试另有本机回环（127.0.0.1 / localhost）白名单守卫。
import { expect, vi, type Mock } from "vitest";

export interface ZeroExternalProbe {
  fetch: Mock;
  xhr: Mock;
  socket: Mock;
  events: Mock;
  open: Mock;
}

let originalWindowOpen: typeof window.open | null = null;
let active: ZeroExternalProbe | null = null;

/** 装上探针：返回各桩以便用例内直接断言（一般交给 expectNoExternalCalls 即可）。 */
export function installZeroExternalProbe(): ZeroExternalProbe {
  if (active !== null) throw new Error("零外呼探针已经安装，请先 restoreZeroExternalProbe");
  const probe: ZeroExternalProbe = {
    fetch: vi.fn(),
    xhr: vi.fn(),
    socket: vi.fn(),
    events: vi.fn(),
    open: vi.fn(),
  };
  vi.stubGlobal("fetch", probe.fetch);
  vi.stubGlobal("XMLHttpRequest", probe.xhr);
  vi.stubGlobal("WebSocket", probe.socket);
  vi.stubGlobal("EventSource", probe.events);
  originalWindowOpen = window.open;
  window.open = probe.open as unknown as typeof window.open;
  active = probe;
  return probe;
}

/** 断言本次用例没有任何真实外呼（桥桩之外一律不允许）。 */
export function expectNoExternalCalls(): void {
  if (active === null) throw new Error("零外呼探针未安装");
  expect(active.fetch).not.toHaveBeenCalled();
  expect(active.xhr).not.toHaveBeenCalled();
  expect(active.socket).not.toHaveBeenCalled();
  expect(active.events).not.toHaveBeenCalled();
  expect(active.open).not.toHaveBeenCalled();
}

/** 还原全局与 window.open（放在 afterEach 的 finally 里，失败用例也不漏还原）。 */
export function restoreZeroExternalProbe(): void {
  if (originalWindowOpen !== null) window.open = originalWindowOpen;
  originalWindowOpen = null;
  active = null;
  vi.unstubAllGlobals();
}
