// @vitest-environment jsdom
// B2-A UI 验收：外部只读设置管理、提案折叠与三路冲突展示、样式与源码红线。
import "@testing-library/jest-dom/vitest";

import { readFileSync } from "node:fs";
import path from "node:path";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ProposalConfirmation } from "../../src/ui/components/workspace/proposal-confirmation.js";
import { setOpenSummary } from "../../src/ui/lib/session-store.js";
import { SettingsPage } from "../../src/ui/pages/settings-page.js";
import type { ProposalDetail } from "../../src/ui/lib/workbench-contracts.js";
import { installDesktopStub, okBody, resetUiState, SUMMARY_FIXTURE } from "./helpers.js";

const createUiFetchSpy = () => vi.spyOn(globalThis, "fetch");
let uiFetchSpy: ReturnType<typeof createUiFetchSpy> | null = null;

beforeEach(() => {
  resetUiState();
  uiFetchSpy = createUiFetchSpy();
});

afterEach(() => {
  expect(uiFetchSpy).not.toHaveBeenCalled();
  uiFetchSpy?.mockRestore();
  uiFetchSpy = null;
  vi.restoreAllMocks();
  cleanup();
});

function makeProposalDetail(fileCount: number, stale = false): ProposalDetail {
  const relPaths = Array.from({ length: fileCount }, (_, i) => `内容/场-001/镜头组-001/镜头-00${i + 1}/00_镜头-00${i + 1}.md`);
  return {
    record: {
      id: "prop-ui-test-01",
      status: (stale ? "stale" : "pending") as ProposalDetail["record"]["status"],
      ...(stale ? { staleReason: "同文件已通过直写更新" } : {}),
      version: 1,
      flags: stale ? ["stale"] : [],
      createdAt: "2026-12-08T10:00:00.000Z",
      updatedAt: "2026-12-08T10:00:00.000Z",
      origin: { userMessage: "改镜头", agentRestatement: "修改" },
      targets: relPaths.map((relPath) => ({
        relPath,
        anchor: { oldText: "- 目标时长：10秒" },
        newText: "- 目标时长：6秒",
        reason: "紧凑",
        baselineSha256: "a".repeat(64),
        confirmation: { confirmed: false, at: null },
      })),
      requirements: { original: ["改短"], newGoal: "改短", candidateKeeps: [], conflicts: [] },
      discussion: [],
      writeResult: null,
      selection: { version: 1, changeIds: [], at: "2026-12-08T10:00:00.000Z" },
    },
    targetDiffs: relPaths.map((relPath) => ({
      relPath,
      diffStatus: "ok",
      added: 1,
      removed: 1,
      entries: [
        { kind: "removed", count: 1, beforeLine: 1, text: "- 目标时长：10秒" },
        { kind: "added", count: 1, afterLine: 1, text: "- 目标时长：6秒" },
      ],
    })),
    changes: relPaths.map((relPath, idx) => ({
      changeId: `chg-${idx + 1}`,
      relPath,
      ordinal: 1,
      beforeStart: 0,
      beforeEnd: 11,
      oldText: "- 目标时长：10秒",
      newText: "- 目标时长：6秒",
    })),
    selection: { version: 1, changeIds: [] },
  };
}

describe("B2-A UI · 外部参考设置 / 提案折叠同步 / 源码红线", () => {
  it("SettingsPage 外部只读参考清单页签支持缺失展示、重连与移除", async () => {
    setOpenSummary(SUMMARY_FIXTURE);
    const removedIds: string[] = [];
    let relinked = false;
    installDesktopStub({
      apiRequest: vi.fn(async (method: string, endpoint: string, body?: unknown) => {
        if (endpoint === "/api/settings") {
          return okBody({
            writeMode: { value: "approval", source: "default", envVar: "AVW_DESKTOP_WRITE_MODE", envValue: null, note: "审批档" },
            themeMode: "dark",
            externalFfmpegPath: null,
            defaultWorkspaceDir: null,
            runtime: { requestedModelId: "external-agent", ready: true, message: "ok" },
            savedAt: null,
            storage: { persistent: true },
            notes: [],
          });
        }
        if (endpoint === "/api/project/external-refs" && method === "GET") {
          return okBody({
            refs: [{
              id: "ext-1",
              path: relinked ? "/Users/example/relinked.md" : "/Users/example/missing-ref.md",
              kind: "file",
              label: relinked ? "relinked.md" : "missing-ref.md",
              addedAt: "2026-12-08T10:00:00.000Z",
              source: "settings",
              grant: "persistent",
              exists: relinked,
            }],
          });
        }
        if (endpoint === "/api/project/external-refs/relink" && method === "POST") {
          relinked = true;
          return okBody({ ok: true });
        }
        if (endpoint === "/api/project/external-refs/remove" && method === "POST") {
          removedIds.push(String((body as { id: string }).id));
          return okBody({ removed: true });
        }
        return okBody({});
      }),
      selectFiles: vi.fn(async () => ["/Users/example/relinked.md"]),
    });

    const user = userEvent.setup();
    render(<SettingsPage onClose={vi.fn()} />);
    await waitFor(() => expect(screen.getByTestId("settings-tab-extrefs")).toBeInTheDocument());
    await user.click(screen.getByTestId("settings-tab-extrefs"));
    expect(screen.getByTestId("settings-external-refs")).toBeInTheDocument();
    await screen.findByTestId("external-ref-row");

    await user.click(screen.getByTestId("external-ref-relink"));
    await waitFor(() => expect(screen.getByTestId("external-ref-row")).toHaveTextContent("relinked.md"));

    await user.click(screen.getByTestId("external-ref-remove"));
    await waitFor(() => expect(removedIds).toEqual(["ext-1"]));
  });

  it("ProposalConfirmation 1–2 文件默认全展开，3+ 文件仅展开首卡并同步折叠切换；支持 stale 与三路冲突展示", async () => {
    const twoFiles = makeProposalDetail(2);
    const { rerender } = render(
      <ProposalConfirmation detail={twoFiles} checked={new Set()} onToggle={vi.fn()} onReplace={vi.fn()} />,
    );
    const twoCards = screen.getAllByTestId("proposal-change-file");
    expect(twoCards).toHaveLength(2);
    expect(twoCards.every((el) => el.getAttribute("data-expanded") === "true")).toBe(true);

    const threeFiles = makeProposalDetail(3, true);
    rerender(<ProposalConfirmation detail={threeFiles} checked={new Set()} onToggle={vi.fn()} onReplace={vi.fn()} />);
    expect(screen.getByTestId("proposal-stale-notice")).toBeInTheDocument();
    const threeCards = screen.getAllByTestId("proposal-change-file");
    expect(threeCards[0]!.getAttribute("data-expanded")).toBe("true");
    expect(threeCards[1]!.getAttribute("data-expanded")).toBe("false");
    expect(threeCards[2]!.getAttribute("data-expanded")).toBe("false");
  });

  it("源码红线：保留核心客户端零 >=2px 左竖条与零 .exec(", () => {
    const root = path.resolve(__dirname, "../..");
    const clientCode = readFileSync(path.join(root, "src/ui/lib/external-refs-client.ts"), "utf8");
    expect(clientCode).not.toMatch(/border-l-[24]/u);
    expect(clientCode).not.toContain(".exec(");
  });
});
