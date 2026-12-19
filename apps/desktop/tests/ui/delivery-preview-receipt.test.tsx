// @vitest-environment jsdom
// V4′/V5 交付终段 —— 提案回执分层：
// 主视图只说人话，来源文件／投影字段／错误码／逐文件原因／回执与未应用 id 收在可展开的技术明细里。
import "@testing-library/jest-dom/vitest";

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ProposalReviewCard } from "../../src/ui/pages/review/proposal-review-card.js";
import { setOpenSummary } from "../../src/ui/lib/session-store.js";
import type { ProposalDetail } from "../../src/ui/lib/workbench-contracts.js";
import { errorBody, installDesktopStub, okBody, resetUiState, routingApiRequest, SUMMARY_FIXTURE } from "./helpers.js";
import { proposalDetailFixture, proposalSummaryFixture, writeResultFixture } from "./workbench-fixtures.js";
import { expectNoExternalCalls, installZeroExternalProbe, restoreZeroExternalProbe } from "./zero-external.js";

const PROPOSAL_ID = "prop-20261027-0001";

/** 去掉可展开的技术明细后的主视图文本（判定「原始码只进技术明细」）。 */
function mainTextWithoutTechnical(root: HTMLElement): string {
  const clone = root.cloneNode(true) as HTMLElement;
  for (const node of Array.from(clone.querySelectorAll("details"))) node.remove();
  return clone.textContent ?? "";
}

/** 依序出包的详情响应：包耗尽后停在最后一包。 */
function detailsSequence(details: ProposalDetail[]): () => { status: number; body: unknown } {
  const queue = [...details];
  return () => okBody(queue.length > 1 ? queue.shift()! : queue[0]!);
}

function proposalIndex(refresh = vi.fn(async () => undefined)) {
  return { pending: [proposalSummaryFixture()], handled: [], loading: false, error: null, refresh };
}

beforeEach(() => {
  installZeroExternalProbe();
  resetUiState();
  setOpenSummary(SUMMARY_FIXTURE);
});

afterEach(() => {
  try {
    cleanup();
    resetUiState();
    expectNoExternalCalls();
  } finally {
    restoreZeroExternalProbe();
  }
});

describe("提案回执 · 审核卡与技术明细分层", () => {
  it("写入失败回执：主视图只说人话，逐文件原因、回执 id 与未应用 id 收进技术明细", async () => {
    const detail = proposalDetailFixture({
      record: {
        status: "archived",
        flags: ["write-failed"],
        writeResult: writeResultFixture({
          status: "failed",
          files: [{ relPath: "内容/场-001/镜头组-001/镜头-001/00_镜头-001.md", status: "failed", reason: "写入错误码 EACCES：目标文件被占用。" }],
        }),
      },
    });
    detail.unappliedChangeIds = ["change-未应用-1"];
    installDesktopStub({ apiRequest: vi.fn(async () => okBody(detail)) });
    render(<ProposalReviewCard proposalId={PROPOSAL_ID} />);

    const receipt = await screen.findByTestId("proposal-write-result");
    expect(receipt).toHaveAttribute("data-status", "failed");
    expect(receipt).toHaveTextContent("写入失败");
    const technical = screen.getByTestId("proposal-write-technical");
    expect(technical).not.toHaveAttribute("open");
    expect(mainTextWithoutTechnical(receipt)).not.toContain("EACCES");
    expect(mainTextWithoutTechnical(receipt)).not.toContain("change-未应用-1");

    fireEvent.click(screen.getByTestId("proposal-write-view-technical"));
    expect(technical).toHaveAttribute("open");
    expect(technical).toHaveTextContent("写入错误码 EACCES：目标文件被占用。");
    expect(technical).toHaveTextContent("change-未应用-1");
    expect(screen.getByTestId("proposal-technical-details")).toHaveTextContent(PROPOSAL_ID);
  });

  it("写入报错：错误码只进技术明细，主视图给下一步，且不自动重试", async () => {
    const detail = proposalDetailFixture();
    const api = routingApiRequest([
      { method: "GET", path: `/api/proposals/${PROPOSAL_ID}`, respond: () => okBody(detail) },
      { method: "POST", path: `/api/proposals/${PROPOSAL_ID}/confirm`, respond: () => okBody({ id: PROPOSAL_ID, version: 1, changeIds: [detail.changes[0]!.changeId], selectionToken: "token", confirmedRelPaths: [], targets: [] }) },
      { method: "POST", path: `/api/proposals/${PROPOSAL_ID}/apply`, respond: () => errorBody("write-failed", "写入执行失败：目标文件被占用。") },
    ]);
    installDesktopStub({ apiRequest: api });
    render(<ProposalReviewCard proposalId={PROPOSAL_ID} />);

    fireEvent.click((await screen.findAllByRole("checkbox", { name: /第\d+处改动/ }))[0]!);
    fireEvent.click(screen.getByTestId("review-apply"));
    const banner = await screen.findByTestId("proposal-review-op-error");
    expect(mainTextWithoutTechnical(banner)).not.toContain("write-failed");
    const technical = screen.getByTestId("proposal-op-technical");
    expect(technical).not.toHaveAttribute("open");
    fireEvent.click(screen.getByTestId("proposal-op-view-technical"));
    expect(technical).toHaveAttribute("open");
    expect(technical).toHaveTextContent("write-failed");
    expect(screen.getByTestId("proposal-op-next")).toBeInTheDocument();
    await waitFor(() => expect(api.calls("POST", `/api/proposals/${PROPOSAL_ID}/apply`)).toBe(1));
    // 下一步里可以重试写入，但只有用户点了才发请求。
    expect(screen.getByTestId("proposal-op-retry")).toHaveTextContent("重试");
    expect(api.calls("POST", `/api/proposals/${PROPOSAL_ID}/apply`)).toBe(1);
  });
});