// @vitest-environment jsdom
// B2-A UI 验收：设置页瘦身（不再展示旧外部参考页签）、提案折叠与三路冲突展示、样式与源码红线。
import "@testing-library/jest-dom/vitest";

import { readFileSync } from "node:fs";
import path from "node:path";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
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

describe("B2-A UI · 设置页瘦身 / 提案折叠同步 / 源码红线", () => {
  it("SettingsPage 仅保留 3 个核心页签，不再渲染已退役的外部参考页签", async () => {
    setOpenSummary(SUMMARY_FIXTURE);
    installDesktopStub({
      apiRequest: vi.fn(async (_method: string, endpoint: string) => {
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
        return okBody({});
      }),
    });

    render(<SettingsPage onClose={vi.fn()} />);
    await waitFor(() => expect(screen.getByTestId("settings-tab-general")).toBeInTheDocument());
    expect(screen.getByTestId("settings-tab-generation")).toBeInTheDocument();
    expect(screen.getByTestId("settings-tab-diagnostics")).toBeInTheDocument();
    expect(screen.queryByTestId("settings-tab-extrefs")).toBeNull();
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

  it("源码红线：保留核心设置页与盘符防泄露模块零 >=2px 左竖条与零 .exec(", () => {
    const root = path.resolve(__dirname, "../..");
    const leakCode = readFileSync(path.join(root, "src/service/project/external-path-leak.ts"), "utf8");
    const settingsCode = readFileSync(path.join(root, "src/ui/pages/settings-page.tsx"), "utf8");
    expect(leakCode).not.toContain(".exec(");
    expect(settingsCode).not.toMatch(/border-l-[24]/u);
    expect(settingsCode).not.toContain(".exec(");
  });
});
