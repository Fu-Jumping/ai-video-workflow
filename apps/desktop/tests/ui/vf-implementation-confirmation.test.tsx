// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ProposalReviewCard } from "../../src/ui/pages/review/proposal-review-card.js";
import { ReviewPage } from "../../src/ui/pages/review/review-page.js";
import { ProjectShell } from "../../src/ui/components/project-navigation.js";
import { resetProposalSelections } from "../../src/ui/components/workspace/proposal-confirmation.js";
import { registerNavigationGuard, requestWorkspaceNavigation } from "../../src/ui/lib/router.js";
import { setOpenSummary } from "../../src/ui/lib/session-store.js";
import { errorBody, installDesktopStub, okBody, resetUiState, SUMMARY_FIXTURE } from "./helpers.js";
import { proposalDetailFixture, proposalSummaryFixture, writeResultFixture } from "./workbench-fixtures.js";

beforeEach(() => { resetUiState(); setOpenSummary(SUMMARY_FIXTURE); });
afterEach(() => { cleanup(); resetUiState(); });
function detail() {
  const base = proposalDetailFixture();
  return proposalDetailFixture({ record: { targets: [{ ...base.record.targets[0]!, anchor: { oldText: "甲原文\n保持\n乙原文" }, newText: "甲改文\n保持\n乙改文" }] } });
}

it("明确细选即保存，普通刷新清空内存后仍从服务记录恢复，保存不调用apply", async () => {
  let current = detail();
  const api = vi.fn(async (method: string, path: string, body?: unknown) => {
    if (method === "GET") return okBody(current);
    if (path.endsWith("/confirm")) {
      const input = body as { version: number; changeIds: string[] };
      current = { ...current, selection: input, record: { ...current.record, selection: { ...input, at: "2026-10-30T10:00:00Z" } } };
      return okBody({ ...input, id: current.record.id, selectionToken: "saved", confirmedRelPaths: [], targets: [] });
    }
    throw new Error(`不应调用 ${path}`);
  });
  installDesktopStub({ apiRequest: api });
  const view = render(<ProposalReviewCard proposalId={current.record.id} />);
  fireEvent.click((await screen.findAllByRole("checkbox", { name: /第\d+处改动/ }))[0]!);
  await waitFor(() => expect(current.selection.changeIds).toHaveLength(1));
  view.unmount(); resetProposalSelections();
  render(<ProposalReviewCard proposalId={current.record.id} />);
  const checks = await screen.findAllByRole("checkbox", { name: /第\d+处改动/ });
  expect(checks[0]).toBeChecked(); expect(checks[1]).not.toBeChecked();
  expect(api.mock.calls.some(([, path]) => path.endsWith("/apply"))).toBe(false);
});

it("慢保存期间新细选不被旧详情覆盖，串行保存最终意图", async () => {
  const initial = detail(); let release: (() => void) | undefined;
  const sent: string[][] = [];
  installDesktopStub({ apiRequest: vi.fn(async (method: string, path: string, body?: unknown) => {
    if (method === "GET") return okBody(initial);
    const input = body as { version: number; changeIds: string[] }; sent.push(input.changeIds);
    if (sent.length === 1) await new Promise<void>((resolve) => { release = resolve; });
    return okBody({ ...input, id: initial.record.id, selectionToken: `t${sent.length}`, targets: [], confirmedRelPaths: [] });
  }) });
  const view = render(<ProposalReviewCard proposalId={initial.record.id} />);
  const checks = await screen.findAllByRole("checkbox", { name: /第\d+处改动/ });
  fireEvent.click(checks[0]!);
  await waitFor(() => expect(release).toBeDefined());
  fireEvent.click(checks[1]!); fireEvent.click(checks[0]!);
  await waitFor(() => expect(release).toBeDefined());
  view.unmount(); render(<ProposalReviewCard proposalId={initial.record.id} />);
  const reopened = await screen.findAllByRole("checkbox", { name: /第\d+处改动/ });
  expect(reopened[0]).not.toBeChecked(); expect(reopened[1]).toBeChecked();
  release!();
  await waitFor(() => expect(sent).toHaveLength(2));
  expect(sent[1]).toEqual([initial.changes[1]!.changeId]);
});

it("保存失败显示未保存，离开需处理且不覆盖另一个草稿guard", async () => {
  const initial = detail();
  installDesktopStub({ apiRequest: vi.fn(async (method: string) => method === "GET" ? okBody(initial) : errorBody("write-failed", "选择保存失败")) });
  const draftGuard = vi.fn((proceed: () => void) => proceed());
  const releaseDraft = registerNavigationGuard(draftGuard);
  const proceed = vi.fn();
  render(<ProjectShell current="review"><ProposalReviewCard proposalId={initial.record.id} /></ProjectShell>);
  fireEvent.click((await screen.findAllByRole("checkbox", { name: /第\d+处改动/ }))[0]!);
  await screen.findByText(/选择未保存/);
  requestWorkspaceNavigation(proceed);
  const dialog = await screen.findByRole("dialog", { name: "选择尚未保存" });
  expect(proceed).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "不保存" }));
  await waitFor(() => expect(proceed).toHaveBeenCalledOnce());
  expect(dialog).not.toBeInTheDocument(); expect(draftGuard).toHaveBeenCalledOnce();
  releaseDraft();
});

it("批量先预览每张真实细选与同文件重叠，零选择不写，失败逐张保留且成功回执跨页可见", async () => {
  const first = detail(), second = proposalDetailFixture({ record: { ...first.record, id: "prop-second", version: 2 } });
  first.selection = { version: 1, changeIds: [first.changes[0]!.changeId] };
  second.selection = { version: 2, changeIds: [second.changes[1]!.changeId] };
  const emptyBase = proposalDetailFixture({ record: { ...first.record, id: "prop-empty" } });
  const empty = { ...emptyBase, changes: [] };
  let applied = false;
  const api = vi.fn(async (method: string, path: string) => {
    if (path === "/api/review/queue") return okBody({ derivedAt: "now", shots: [], proposals: [first, second, empty].filter((item) => !applied || item !== first).map((item) => proposalSummaryFixture({ id: item.record.id, version: item.record.version })) });
    if (path.includes("?status=handled")) return okBody({ proposals: applied ? [proposalSummaryFixture({ status: "archived" })] : [] });
    if (method === "GET") return okBody([first, second, empty].find((item) => path.endsWith(item.record.id))!);
    if (path.endsWith("/confirm")) return okBody({ id: path.split("/").at(-2), version: 1, selectionToken: "token", targets: [], confirmedRelPaths: [], changeIds: [] });
    if (path.endsWith("prop-second/apply")) return errorBody("baseline-conflict", "同文件基线冲突");
    applied = true; return okBody({ id: first.record.id, status: "archived", writeResult: writeResultFixture(), unappliedChangeIds: [first.changes[1]!.changeId] });
  });
  installDesktopStub({ apiRequest: api });
  const view = render(<ProjectShell current="review"><ReviewPage /></ProjectShell>);
  // 原型行为：勾选后工具栏才出现批量条
  await screen.findAllByTestId("review-proposal-item");
  for (const item of [first, second, empty]) fireEvent.click(screen.getByTestId(`review-select-${item.record.id}`));
  await screen.findByTestId("review-batch-bar");
  fireEvent.click(screen.getByTestId("review-adopt-primary"));
  const confirmDialog = await screen.findByTestId("review-batch-confirm-dialog");
  expect(confirmDialog).toHaveTextContent("修改存在重叠");
  expect(api.mock.calls.some(([method, path]) => method === "POST" && path.endsWith("/apply"))).toBe(false);
  fireEvent.click(screen.getByTestId("review-batch-confirm-proceed"));
  await screen.findByTestId("review-batch-results");
  expect(screen.getByTestId(`review-batch-result-${first.record.id}`)).toHaveTextContent("已写入");
  expect(screen.getByTestId(`review-batch-result-${second.record.id}`)).toHaveTextContent("同文件基线冲突");
  expect(screen.getByTestId(`review-batch-result-${empty.record.id}`)).toHaveTextContent("未选改动，已跳过");
  expect(api.mock.calls.some(([method, path]) => method === "POST" && path.includes("prop-empty"))).toBe(false);
  view.unmount(); render(<ProjectShell current="images"><p>图片页</p></ProjectShell>);
  expect(screen.getByTestId("completion-receipts")).toHaveTextContent("已完成 1 项");
  expect(screen.getByRole("link", { name: /去提案.*prop-20261027-0001/ })).toHaveAttribute("href", "#/review?proposal=prop-20261027-0001");
});

it("只读历史提案保留写入事实且没有回滚、勾选或写入动作", async () => {
  const initial = proposalDetailFixture({ record: { status: "archived", writeResult: writeResultFixture() } });
  installDesktopStub({ apiRequest: vi.fn(async () => okBody(initial)) });
  render(<ProposalReviewCard proposalId={initial.record.id} readOnly />);
  await screen.findByTestId("proposal-write-result");
  expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();
  expect(screen.queryByTestId("proposal-rollback")).not.toBeInTheDocument();
  expect(screen.queryByTestId("review-apply")).not.toBeInTheDocument();
});
