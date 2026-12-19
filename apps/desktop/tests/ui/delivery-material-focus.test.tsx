// @vitest-environment jsdom
// B 分组自测（V4/V5 交付）：六类媒体失败与下一步、弹层焦点闭环（进入 / Tab 循环 / Esc 归还 / 外部 focusin 拉回）、
// 窄窗口下按钮仍可点，以及零外呼。
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useState } from "react";
import { FocusTrapDialog } from "../../src/ui/components/focus-trap-dialog.js";
import { MediaFailure, type MediaFailureKind } from "../../src/ui/pages/delivery/media-failure.js";
import { expectNoExternalCalls, installZeroExternalProbe, restoreZeroExternalProbe } from "./zero-external.js";

const KINDS: Array<[MediaFailureKind, string]> = [
  ["missing", "文件缺失"],
  ["unreadable", "格式不可读"],
  ["review-rejected", "素材未通过审核"],
  ["duration-unknown", "时长未知"],
  ["thumbnail-failed", "缩略图失败"],
  ["playback-failed", "播放失败"],
];

const scrollIntoView = vi.fn();

beforeEach(() => {
  installZeroExternalProbe();
  scrollIntoView.mockClear();
  Element.prototype.scrollIntoView = scrollIntoView as unknown as Element["scrollIntoView"];
  window.history.replaceState({}, "", "/");
});

afterEach(() => {
  try {
    cleanup();
    window.history.replaceState({}, "", "/");
    Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: 1024 });
    expectNoExternalCalls();
  } finally {
    restoreZeroExternalProbe();
  }
});

/* ================= 六类媒体失败 ================= */

it.each(KINDS)("%s 保持独立分类，标题、下一步与两个固定操作都在，技术明细默认收起", (kind, title) => {
  const retry = vi.fn(); const locate = vi.fn();
  render(<MediaFailure kind={kind} technical="诊断样本（技术细节）" onRetry={retry} onLocate={locate} />);
  const failure = screen.getByTestId("media-failure");
  expect(failure).toHaveAttribute("data-kind", kind);
  expect(failure).toHaveTextContent(title);
  for (const [, other] of KINDS) if (other !== title) expect(failure).not.toHaveTextContent(other);
  const nextStep = within(failure).getByTestId("media-failure-next-step");
  expect(nextStep).toHaveTextContent("下一步：");
  expect(nextStep).not.toHaveTextContent("诊断样本");
  const retryButton = within(failure).getByRole("button", { name: "重试读取" });
  const locateButton = within(failure).getByRole("button", { name: "定位镜头" });
  fireEvent.click(retryButton); fireEvent.click(locateButton);
  expect(retry).toHaveBeenCalledOnce(); expect(locate).toHaveBeenCalledOnce();
  const detail = within(failure).getByTestId("media-failure-detail");
  expect(detail.tagName).toBe("DETAILS");
  expect(detail).not.toHaveAttribute("open");
  expect(within(detail).getByText("媒体明细")).toBeInTheDocument();
  expect(detail).toHaveTextContent("诊断样本");
  expectNoExternalCalls();
});

it("素材未通过审核另有「回到素材审核」，只做只读跳转不改变任何事实", async () => {
  window.history.replaceState({}, "", "/");
  render(<MediaFailure kind="review-rejected" onRetry={vi.fn()} onLocate={vi.fn()} />);
  const back = screen.getByRole("button", { name: "去审核" });
  expect(back).toBeEnabled();
  fireEvent.click(back);
  await waitFor(() => expect(window.location.hash).toBe("#/review"));
  expectNoExternalCalls();
});

it("其余五类不提供回到素材审核，避免把审核事实和媒体读取混在一起", () => {
  for (const [kind] of KINDS) {
    if (kind === "review-rejected") continue;
    const view = render(<MediaFailure kind={kind} onRetry={vi.fn()} onLocate={vi.fn()} />);
    expect(screen.queryByRole("button", { name: "去审核" })).not.toBeInTheDocument();
    view.unmount();
  }
});

/* ================= 弹层焦点闭环 ================= */

function FocusHarness({ onClosed }: { onClosed: () => void }) {
  const [open, setOpen] = useState(false);
  return <>
    <button onClick={() => setOpen(true)}>打开材料</button>
    <button>外部入口</button>
    {open && <FocusTrapDialog label="确认替换细选" onClose={() => { onClosed(); setOpen(false); }}>
      <button>取消</button>
      <button>确认</button>
    </FocusTrapDialog>}
  </>;
}

it("弹层焦点闭环：进入首个控件、Tab 与 Shift+Tab 循环、外部 focusin 被拉回、Esc 关闭并归还焦点", () => {
  const closed = vi.fn();
  render(<FocusHarness onClosed={closed} />);
  const trigger = screen.getByRole("button", { name: "打开材料" });
  trigger.focus();
  fireEvent.click(trigger);
  const cancel = screen.getByRole("button", { name: "取消" });
  const confirm = screen.getByRole("button", { name: "确认" });
  expect(cancel).toHaveFocus(); // 焦点进入
  confirm.focus(); fireEvent.keyDown(confirm, { key: "Tab" });
  expect(cancel).toHaveFocus(); // Tab 从头循环
  fireEvent.keyDown(cancel, { key: "Tab", shiftKey: true });
  expect(confirm).toHaveFocus(); // Shift+Tab 从尾循环
  screen.getByRole("button", { name: "外部入口" }).focus();
  expect(cancel).toHaveFocus(); // 外部焦点被拉回弹层
  fireEvent.keyDown(cancel, { key: "Escape" });
  expect(closed).toHaveBeenCalledOnce();
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  expect(trigger).toHaveFocus(); // 关闭后回到触发按钮
  expectNoExternalCalls();
});

/* ================= 窄窗口 ================= */

it("窄窗口改宽度并触发 resize 后，确认、返回、重试按钮仍存在且可用", () => {
  Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: 420 });
  render(<>
    <FocusTrapDialog label="窄窗口确认" onClose={() => undefined}>
      <button>确认</button>
      <button>返回</button>
    </FocusTrapDialog>
    <MediaFailure kind="review-rejected" technical="诊断样本" onRetry={vi.fn()} onLocate={vi.fn()} />
  </>);
  fireEvent(window, new Event("resize"));
  for (const name of ["确认", "返回", "重试读取"]) {
    const button = screen.getByRole("button", { name });
    expect(button).toBeInTheDocument();
    expect(button).toBeEnabled();
    expect(button).not.toHaveAttribute("hidden");
    expect(button).toBeVisible(); // jsdom 无布局：只证明未被内联 display:none 与 hidden 属性隐藏
  }
  expectNoExternalCalls();
});
