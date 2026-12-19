// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProposalReviewCard } from "../../src/ui/pages/review/proposal-review-card.js";
import { ProposalConfirmation, resetProposalSelections } from "../../src/ui/components/workspace/proposal-confirmation.js";
import { setOpenSummary } from "../../src/ui/lib/session-store.js";
import { SUMMARY_FIXTURE, installDesktopStub, okBody, resetUiState } from "./helpers.js";
import { proposalDetailFixture, proposalSummaryFixture, writeResultFixture } from "./workbench-fixtures.js";
import { expectNoExternalCalls, installZeroExternalProbe, restoreZeroExternalProbe } from "./zero-external.js";

function detail() {
  const base = proposalDetailFixture();
  return proposalDetailFixture({ record: { targets: [{ ...base.record.targets[0]!, anchor: { oldText: "甲处原文\n中间保持\n乙处原文" }, newText: "甲处改文\n中间保持\n乙处改文" }] }, targetDiffs: [base.targetDiffs[0]!] });
}
beforeEach(() => { resetUiState(); resetProposalSelections(); setOpenSummary(SUMMARY_FIXTURE); installZeroExternalProbe(); });
afterEach(() => {
  try {
    cleanup();
    resetUiState();
    resetProposalSelections();
    expectNoExternalCalls();
  } finally {
    restoreZeroExternalProbe();
  }
});

describe("D25 共用就地确认", () => {
  it("上一详情的迟到细选回执不能覆盖新详情的逐项应用回执", async () => {
    const initial = detail();
    let resolveStale!: (value: ReturnType<typeof okBody>) => void;
    let markStaleStarted!: () => void;
    const staleStarted = new Promise<void>((resolve) => { markStaleStarted = resolve; });
    const oldApi = vi.fn(async (method: string) => {
      if (method === "GET") return okBody(initial);
      markStaleStarted();
      return await new Promise<ReturnType<typeof okBody>>((resolve) => { resolveStale = resolve; });
    });
    installDesktopStub({ apiRequest: oldApi });
    const oldView = render(<ProposalReviewCard proposalId={initial.record.id} />);
    fireEvent.click((await screen.findAllByRole("checkbox", { name: /第\d+处改动/ }))[0]!);
    await staleStarted;
    oldView.unmount();
    resetProposalSelections();

    let archived = false;
    const currentApi = vi.fn(async (method: string, endpoint: string, body?: unknown) => {
      if (method === "GET") return okBody(archived ? { ...initial, record: { ...initial.record, status: "archived", selection: { version: 1, changeIds: [initial.changes[0]!.changeId], at: "2026-10-27T09:30:00.000Z" }, writeResult: writeResultFixture() }, selection: { version: 1, changeIds: [initial.changes[0]!.changeId] }, unappliedChangeIds: [initial.changes[1]!.changeId] } : initial);
      if (endpoint.endsWith("/confirm")) return okBody({ id: initial.record.id, version: 1, changeIds: (body as { changeIds: string[] }).changeIds, selectionToken: "current-token", confirmedRelPaths: [], targets: [] });
      archived = true;
      return okBody({ id: initial.record.id, status: "archived", writeResult: writeResultFixture(), unappliedChangeIds: [initial.changes[1]!.changeId] });
    });
    installDesktopStub({ apiRequest: currentApi });
    render(<ProposalReviewCard proposalId={initial.record.id} />);
    const checks = await screen.findAllByRole("checkbox", { name: /第\d+处改动/ });
    fireEvent.click(checks[0]!);
    fireEvent.click(screen.getByTestId("review-apply"));
    // 全量单 worker 下负载更高：给惰性详情链足够时间，避免把这轮回归误判成回执丢失。
    await screen.findByTestId("proposal-unapplied", undefined, { timeout: 5000 });
    expect(screen.getByTestId("proposal-applied")).toHaveTextContent("已应用 1 处");
    expect(screen.getByTestId("proposal-unapplied")).toHaveTextContent("1 处未应用");
    resolveStale(okBody({ id: initial.record.id, version: 1, changeIds: [], selectionToken: "stale-token", confirmedRelPaths: [], targets: [] }));
    await waitFor(() => expect(screen.getByTestId("proposal-unapplied")).toBeInTheDocument(), { timeout: 5000 });
    expect(screen.getByTestId("proposal-unapplied")).toHaveTextContent("1 处未应用");
  });

  it("在连续原文的准确位置嵌入选择块，前中后上下文各只出现一次", () => {
    const base = proposalDetailFixture();
    const oldText = "文档开头\n甲处原文\n中间保持\n乙处原文\n文档结尾";
    const initial = proposalDetailFixture({ record: { targets: [{ ...base.record.targets[0]!, anchor: { oldText }, newText: oldText.replaceAll("原文", "改文") }] } });
    const onToggle = vi.fn();
    render(<ProposalConfirmation detail={initial} checked={new Set()} onToggle={onToggle} onReplace={vi.fn()} />);
    const article = screen.getByTestId("proposal-inline-document");
    const children = Array.from(article.children);
    expect(children.map((node) => node.getAttribute("data-testid"))).toEqual([
      "proposal-unchanged-context", "proposal-change", "proposal-unchanged-context", "proposal-change", "proposal-unchanged-context",
    ]);
    expect(children[0]).toHaveTextContent("文档开头 甲处");
    expect(children[2]).toHaveTextContent("文 中间保持 乙处");
    expect(children[4]).toHaveTextContent("文 文档结尾");
    for (const text of ["文档开头", "中间保持", "文档结尾"]) expect(article.textContent!.split(text)).toHaveLength(2);
    const blocks = within(article).getAllByTestId("proposal-change");
    for (const block of blocks) { expect(block.querySelector("del")).toHaveTextContent("原"); expect(block.querySelector("ins")).toHaveTextContent("改"); }
    fireEvent.click(within(blocks[1]!).getByRole("checkbox"));
    expect(onToggle).toHaveBeenCalledWith(initial.changes[1]!.changeId);
  });

  it("增删与CRLF偏移保持原始上下文，不用行号或文本搜索代替服务偏移", () => {
    const base = proposalDetailFixture();
    const oldText = "甲旧段\r\n中间保持\r\n乙保留";
    const initial = proposalDetailFixture({ record: { targets: [{ ...base.record.targets[0]!, anchor: { oldText }, newText: "新增\r\n甲\r\n中间保持\r\n乙保留\r\n尾注" }] } });
    render(<ProposalConfirmation detail={initial} checked={new Set()} onToggle={vi.fn()} onReplace={vi.fn()} />);
    const article = screen.getByTestId("proposal-inline-document");
    const reconstructed = Array.from(article.children).map((node) => node.getAttribute("data-testid") === "proposal-change" ? node.querySelector("del")?.textContent ?? "" : node.textContent).join("");
    expect(reconstructed).toBe(oldText);
    expect(within(article).getAllByRole("checkbox")).toHaveLength(initial.changes.length);
    expect(within(article).getAllByTestId("proposal-change").some((node) => node.querySelector("del")?.textContent === "")).toBe(true);
    expect(within(article).getAllByTestId("proposal-change").some((node) => node.querySelector("ins")?.textContent === "")).toBe(true);
  });

  it("review同文件两处只确认一处，新确认令牌写入，未选明确未应用", async () => {
    const initial = detail();
    let archived = false;
    let resolveAppliedDetail!: (value: ReturnType<typeof okBody>) => void;
    let markAppliedDetailStarted!: () => void;
    const appliedDetailStarted = new Promise<void>((resolve) => { markAppliedDetailStarted = resolve; });
    const api = vi.fn(async (method: string, path: string, body?: unknown) => {
      if (method === "GET") {
        if (!archived) return okBody(initial);
        markAppliedDetailStarted();
        return await new Promise<ReturnType<typeof okBody>>((resolve) => { resolveAppliedDetail = resolve; });
      }
      if (path.endsWith("/confirm")) return okBody({ id: initial.record.id, version: 1, changeIds: (body as { changeIds: string[] }).changeIds, selectionToken: "service-token", confirmedRelPaths: [], targets: [] });
      archived = true; return okBody({ id: initial.record.id, status: "archived", writeResult: writeResultFixture(), unappliedChangeIds: [initial.changes[1]!.changeId] });
    });
    installDesktopStub({ apiRequest: api });
    render(<ProposalReviewCard proposalId={initial.record.id} />);
    const checks = await screen.findAllByRole("checkbox", { name: /第\d+处改动/ });
    expect(checks).toHaveLength(2);
    expect(checks.every((check) => !(check as HTMLInputElement).checked)).toBe(true);
    fireEvent.click(checks[0]!);
    fireEvent.click(screen.getByTestId("review-apply"));
    await appliedDetailStarted;
    try {
      await waitFor(() => {
        expect(screen.getByTestId("proposal-applied")).toHaveTextContent("已应用 1 处");
        expect(screen.getByTestId("proposal-unapplied")).toHaveTextContent("1 处未应用");
      });
    } finally {
      resolveAppliedDetail(okBody({ ...initial, record: { ...initial.record, status: "archived", writeResult: writeResultFixture() }, unappliedChangeIds: [initial.changes[1]!.changeId] }));
    }
    await screen.findByTestId("proposal-unapplied");
    expect(api).toHaveBeenCalledWith("POST", `/api/proposals/${initial.record.id}/confirm`, { version: 1, changeIds: [initial.changes[0]!.changeId] });
    expect(api).toHaveBeenCalledWith("POST", `/api/proposals/${initial.record.id}/apply`, { version: 1, selectionToken: "service-token" });
    expect(screen.getByTestId("proposal-unapplied")).toHaveTextContent("1 处未应用");
  });

  it("整份按钮明示提案/版本/文件数/改动数，明确操作后才替换已有细选", async () => {
    const initial = detail();
    installDesktopStub({ apiRequest: vi.fn(async () => okBody(initial)) });
    render(<ProposalReviewCard proposalId={initial.record.id} />);
    const checks = await screen.findAllByRole("checkbox", { name: /第\d+处改动/ });
    fireEvent.click(checks[0]!);
    const displayTitle = screen.getByTestId("proposal-review-title").textContent ?? "";
    expect(displayTitle).not.toContain(initial.record.id);
    fireEvent.click(screen.getByRole("button", { name: "全选提案" }));
    expect(screen.getByRole("dialog", { name: "替换所选" })).toHaveTextContent(`${displayTitle}，v1，1 个文件、2 处改动`);
    expect(checks[1]).not.toBeChecked();
    fireEvent.click(screen.getByRole("button", { name: "确认替换" }));
    await waitFor(() => expect(checks.every((check) => (check as HTMLInputElement).checked)).toBe(true));
  });

  it("服务相同版本selection恢复，临时细选跨卸载保持且新版本重新复核", async () => {
    const initial = detail();
    initial.selection = { version: 1, changeIds: [initial.changes[0]!.changeId] };
    const api = vi.fn(async () => okBody(initial)); installDesktopStub({ apiRequest: api });
    const view = render(<ProposalReviewCard proposalId={initial.record.id} />);
    const checks = await screen.findAllByRole("checkbox", { name: /第\d+处改动/ });
    expect(checks[0]).toBeChecked(); expect(checks[1]).not.toBeChecked();
    fireEvent.click(checks[0]!); view.unmount();
    render(<ProposalReviewCard proposalId={initial.record.id} />);
    expect((await screen.findAllByRole("checkbox", { name: /第\d+处改动/ }))[0]).not.toBeChecked();
  });

  it("同一提案的新版本不沿用旧版本临时细选", async () => {
    const initial = detail();
    let current = initial;
    installDesktopStub({ apiRequest: vi.fn(async () => okBody(current)) });
    const view = render(<ProposalReviewCard proposalId={initial.record.id} />);
    const checks = await screen.findAllByRole("checkbox", { name: /第\d+处改动/ });
    fireEvent.click(checks[0]!); expect(checks[0]).toBeChecked(); view.unmount();
    current = proposalDetailFixture({ record: { ...initial.record, version: 2 } });
    render(<ProposalReviewCard proposalId={initial.record.id} />);
    expect((await screen.findAllByRole("checkbox", { name: /第\d+处改动/ })).every((check) => !(check as HTMLInputElement).checked)).toBe(true);
  });

  it("整份细选弹层：进入即聚焦首个可用控件，Esc 取消不替换并归还触发按钮，明确替换才生效", async () => {
    const initial = detail();
    installDesktopStub({ apiRequest: vi.fn(async () => okBody(initial)) });
    render(<ProposalReviewCard proposalId={initial.record.id} />);
    const checks = await screen.findAllByRole("checkbox", { name: /第\d+处改动/ });
    fireEvent.click(checks[0]!);

    const trigger = screen.getByRole("button", { name: "全选提案" });
    trigger.focus();
    fireEvent.click(trigger);
    const dialog = screen.getByRole("dialog", { name: "替换所选" });
    const replace = within(dialog).getByRole("button", { name: "确认替换" });
    expect(replace).toHaveFocus();

    fireEvent.keyDown(replace, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(checks[1]).not.toBeChecked();
    expect(trigger).toHaveFocus();

    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole("button", { name: "确认替换" }));
    await waitFor(() => expect(checks.every((check) => (check as HTMLInputElement).checked)).toBe(true));
  });
});
