// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MediaFailure, type MediaFailureKind } from "../../src/ui/pages/delivery/media-failure.js";
import { expectNoExternalCalls, installZeroExternalProbe, restoreZeroExternalProbe } from "./zero-external.js";

// 零外呼：媒体失败条只做本地动作（折叠/定位/回审核）。
beforeEach(() => { installZeroExternalProbe(); });
afterEach(() => {
  try {
    cleanup();
    expectNoExternalCalls();
  } finally {
    restoreZeroExternalProbe();
  }
});

it.each<[MediaFailureKind, string]>([["missing", "文件缺失"], ["unreadable", "格式不可读"], ["review-rejected", "素材未通过审核"], ["duration-unknown", "时长未知"], ["thumbnail-failed", "缩略图失败"], ["playback-failed", "播放失败"]])("%s 提供重试、定位及折叠技术明细", (kind, title) => {
  const retry = vi.fn(); const locate = vi.fn();
  render(<MediaFailure kind={kind} technical="诊断样本" onRetry={retry} onLocate={locate} />);
  expect(screen.getByRole("status")).toHaveTextContent(title);
  fireEvent.click(screen.getByRole("button", { name: "重试读取" }));
  fireEvent.click(screen.getByRole("button", { name: "定位镜头" }));
  expect(retry).toHaveBeenCalledOnce(); expect(locate).toHaveBeenCalledOnce();
  expect(screen.getByText("媒体明细").closest("details")).not.toHaveAttribute("open");
});
