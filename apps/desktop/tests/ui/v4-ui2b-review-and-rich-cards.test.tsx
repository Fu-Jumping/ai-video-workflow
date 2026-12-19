// @vitest-environment jsdom
// UI-2B 前端全量验收测试：
// 1. 集中审核三栏工作台：移出选片（?shot= 空态引导）、左栏双模+分类+批量、中区脱敏分组+重算+批注重改+已采用撤回、右栏速览+历史返回栈
import "@testing-library/jest-dom/vitest";

import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setOpenSummary } from "../../src/ui/lib/session-store.js";
import { ReviewPage } from "../../src/ui/pages/review/review-page.js";
import { installDesktopStub, okBody, resetUiState, routingApiRequest, SUMMARY_FIXTURE } from "./helpers.js";
import { proposalDetailFixture, proposalSummaryFixture } from "./workbench-fixtures.js";

const PROJECT = "E:/夹具/ui2b-project";
const PROP_1 = "prop-20261209-0001";
const PROP_2 = "prop-20261209-0002";

const createUiFetchSpy = () => vi.spyOn(globalThis, "fetch");
let fetchSpy: ReturnType<typeof createUiFetchSpy> | null = null;

beforeEach(() => {
  resetUiState();
  window.location.hash = "#/review";
  fetchSpy = createUiFetchSpy();
});

afterEach(() => {
  expect(fetchSpy).not.toHaveBeenCalled();
  fetchSpy?.mockRestore();
  fetchSpy = null;
  vi.restoreAllMocks();
  cleanup();
});

describe("UI-2B · 纯文稿「集中审核」三栏工作台", () => {
  it("?shot= 空态彻底移除选片并引导前往「暗房选片」(#/generation)", async () => {
    setOpenSummary(SUMMARY_FIXTURE);
    window.location.hash = "#/review?shot=shot-002";
    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/review/queue", respond: () => okBody({ derivedAt: "now", proposals: [], shots: [] }) },
        { method: "GET", path: "/api/proposals?status=handled", respond: () => okBody({ proposals: [] }) },
        {
          method: "GET",
          path: "/api/review/external/queue",
          respond: () => okBody({ derivedAt: "now", pendingBatches: [], resolvedBatches: [], pendingCount: 0 }),
        },
      ]),
    });

    const user = userEvent.setup();
    render(<ReviewPage />);

    const empty = await screen.findByTestId("review-shot-redirect-empty");
    expect(empty).toBeInTheDocument();

    await user.click(screen.getByTestId("review-go-generation"));
    expect(window.location.hash).toBe("#/generation");
  });

  it("三栏工作台：双模+分类过滤+脱敏主视图+冲突重算+一键批注并重改+右栏速览与返回栈+已采用安全撤回", async () => {
    setOpenSummary(SUMMARY_FIXTURE);
    const rebaseCalls: string[] = [];
    const commentCalls: string[] = [];
    const iterateCalls: string[] = [];
    const rollbackCalls: string[] = [];
    const peekRequests: string[] = [];

    const pendingSummary = proposalSummaryFixture({
      id: PROP_1,
      newGoal: "调整开场节奏并同步故事基调",
      flags: ["write-conflict"],
      targetCount: 2,
      shotIds: ["shot-001"],
    });
    const handledSummary = proposalSummaryFixture({
      id: PROP_2,
      status: "archived",
      newGoal: "优化角色外观描述",
      flags: ["written"],
      targetCount: 1,
    });

    const conflictDetail = proposalDetailFixture({
      record: {
        ...proposalDetailFixture().record,
        id: PROP_1,
        version: 1,
        flags: ["write-conflict"],
        targets: [
          {
            relPath: "内容/场-001/镜头组-001/镜头-001/00_镜头-001.md",
            anchor: { oldText: "- 目标时长：10秒" },
            newText: "- 目标时长：6秒",
            reason: "紧凑开场",
            baselineSha256: "a".repeat(64),
            confirmation: { confirmed: false, at: null },
          },
          {
            relPath: "01_概念策划/剧本正文.md",
            anchor: { oldText: "雨夜推门进入。" },
            newText: "暴雨夜推门而入。",
            reason: "强化氛围",
            baselineSha256: "b".repeat(64),
            confirmation: { confirmed: false, at: null },
          },
        ],
        requirements: { original: ["改紧开场"], newGoal: "调整开场节奏并同步故事基调", candidateKeeps: [], conflicts: [] },
        writeResult: null,
        selection: { version: 1, changeIds: [], at: "2026-12-09T10:00:00.000Z" },
      },
      targetDiffs: [
        {
          relPath: "内容/场-001/镜头组-001/镜头-001/00_镜头-001.md",
          diffStatus: "ok",
          added: 1,
          removed: 1,
          entries: [
            { kind: "removed", count: 1, beforeLine: 5, text: "- 目标时长：10秒" },
            { kind: "added", count: 1, afterLine: 5, text: "- 目标时长：6秒" },
          ],
        },
        {
          relPath: "01_概念策划/剧本正文.md",
          diffStatus: "ok",
          added: 1,
          removed: 1,
          entries: [
            { kind: "removed", count: 1, beforeLine: 3, text: "雨夜推门进入。" },
            { kind: "added", count: 1, afterLine: 3, text: "暴雨夜推门而入。" },
          ],
        },
      ],
    });

    const handledDetail = proposalDetailFixture({
      record: {
        ...proposalDetailFixture().record,
        id: PROP_2,
        status: "archived",
        flags: ["written"],
        targets: [
          {
            relPath: "02_世界设定/角色设定.md",
            anchor: { oldText: "风衣" },
            newText: "深灰防水风衣",
            reason: "抗雨夜反光",
            baselineSha256: "c".repeat(64),
            confirmation: { confirmed: true, at: "2026-12-09T10:00:00.000Z" },
          },
        ],
        requirements: { original: ["改风衣"], newGoal: "优化角色外观描述", candidateKeeps: [], conflicts: [] },
        writeResult: {
          at: "2026-12-09T10:00:00.000Z",
          mode: "content-tree",
          status: "written",
          files: [{ relPath: "02_世界设定/角色设定.md", status: "written" }],
          rolledBack: null,
        },
      },
      targetDiffs: [{ relPath: "02_世界设定/角色设定.md", diffStatus: "ok", added: 1, removed: 1, entries: [] }],
    });

    installDesktopStub({
      apiRequest: vi.fn(async (method: string, endpoint: string, body?: unknown) => {
        if (endpoint === "/api/review/queue") return okBody({ derivedAt: "now", proposals: [pendingSummary], shots: [] });
        if (endpoint === "/api/proposals?status=handled") return okBody({ proposals: [handledSummary] });
        if (endpoint === `/api/proposals/${PROP_1}`) return okBody(conflictDetail);
        if (endpoint === `/api/proposals/${PROP_2}`) return okBody(handledDetail);
        if (endpoint === `/api/proposals/${PROP_1}/rebase` && method === "POST") {
          rebaseCalls.push(PROP_1);
          return okBody({
            id: PROP_1,
            version: 2,
            rebasedStatus: "clean",
            summary: "已按最新文稿完成基线重算（共对齐 1 处），冲突已消除。",
            resolvedCount: 1,
            conflictCount: 0,
            targets: [],
          });
        }
        if (endpoint === `/api/proposals/${PROP_1}/comments` && method === "POST") {
          commentCalls.push(String((body as { text: string }).text));
          return okBody({ id: PROP_1, discussionCount: 1 });
        }
        if (endpoint === `/api/proposals/${PROP_1}/iterate` && method === "POST") {
          iterateCalls.push(PROP_1);
          return okBody({ id: PROP_1, version: 2, revisedRelPaths: ["01_概念策划/剧本正文.md"], inheritedRelPaths: [] });
        }
        if (endpoint === `/api/proposals/${PROP_1}` || endpoint.startsWith(`/api/proposals/${PROP_1}?from=`)) {
          return okBody({ ...conflictDetail, record: { ...conflictDetail.record, version: 2 }, versionCompare: { from: 1, to: 2, targets: [] } });
        }
        if (endpoint === `/api/proposals/${PROP_2}/rollback` && method === "POST") {
          rollbackCalls.push(PROP_2);
          return okBody({ id: PROP_2, rolledBack: { at: "now", files: ["02_世界设定/角色设定.md"], verified: true } });
        }
        if (endpoint.startsWith("/api/review/peek")) {
          peekRequests.push(endpoint);
          if (endpoint.includes("target=doc%3Ascript")) {
            return okBody({
              targetKey: "doc:script",
              typeLabel: "剧本文稿",
              title: "剧本正文",
              stepLabel: "概念策划",
              touchedHints: ["暴雨夜推门而入"],
              exists: true,
              sections: [{ kind: "prose", title: "原文对照", text: "雨夜推门进入。", lines: [{ lineNumber: 1, text: "雨夜推门进入。", touched: true }] }],
              relatedTargets: [],
            });
          }
          return okBody({
            targetKey: "shot:shot-001",
            typeLabel: "镜头分镜",
            title: "第 1 镜 · 雨夜推门",
            stepLabel: "分镜拆解",
            touchedHints: ["目标时长"],
            exists: true,
            sections: [
              { kind: "kv", title: "镜头属性", rows: [{ key: "d", label: "目标时长", value: "10秒", touched: true }] },
            ],
            relatedTargets: [{ targetKey: "doc:script", label: "剧本正文" }],
          });
        }
        return okBody({});
      }),
    });

    const user = userEvent.setup();
    render(<ReviewPage />);

    // 中区呈现友好标题与分组，折叠技术明细外绝不裸露 .md 或 prop- 编号
    await screen.findByTestId("proposal-review-card");
    const stage = screen.getByTestId("review-stage");
    const techDetails = screen.getByTestId("proposal-technical-details");
    const visibleWithoutTech = stage.textContent!.replace(techDetails.textContent!, "");
    expect(visibleWithoutTech).not.toContain(".md");
    expect(visibleWithoutTech).not.toContain(PROP_1);
    expect(visibleWithoutTech).not.toContain("shot-001");

    // 顶部冲突条 + 点击「按最新内容重算」
    expect(screen.getByTestId("proposal-conflict-banner")).toBeInTheDocument();
    await user.click(screen.getByTestId("proposal-rebase-btn"));
    await waitFor(() => expect(rebaseCalls).toEqual([PROP_1]));
    expect(screen.getByTestId("proposal-rebase-result")).toHaveTextContent("已按最新文稿完成基线重算");

    // 底部一键「批注并重改」：一次点击同时提交评论 + 迭代
    await user.type(screen.getByTestId("review-comment-input"), "暴雨节奏再加快");
    await user.click(screen.getByTestId("review-comment-iterate-btn"));
    await waitFor(() => expect(commentCalls).toEqual(["暴雨节奏再加快"]));
    expect(iterateCalls).toEqual([PROP_1]);

    // 右栏自动加载原内容速览，点击关联跳转并验证「返回上一条」历史栈
    await waitFor(() => expect(screen.getByTestId("review-peek-title")).toHaveTextContent("第 1 镜 · 雨夜推门"));
    await user.click(screen.getByTestId("review-peek-rel-doc:script"));
    await waitFor(() => expect(screen.getByTestId("review-peek-title")).toHaveTextContent("剧本正文"));
    expect(screen.getByTestId("review-peek-back")).toBeInTheDocument();
    await user.click(screen.getByTestId("review-peek-back"));
    await waitFor(() => expect(screen.getByTestId("review-peek-title")).toHaveTextContent("第 1 镜 · 雨夜推门"));

    // 左栏分类筛选（原型：0 计数的分类 chip 不渲染）& 切到「已处理」并安全撤回已采用提案
    expect(screen.queryByTestId("review-cat-publish")).not.toBeInTheDocument();
    await user.click(screen.getByTestId("review-cat-script"));
    expect(screen.getAllByTestId("review-proposal-item")).toHaveLength(1);
    await user.click(screen.getByTestId("review-cat-all"));
    await user.click(screen.getByTestId("review-queue-tab-handled"));
    await waitFor(() => expect(screen.getByTestId("review-rollback")).toBeInTheDocument());
    await user.click(screen.getByTestId("review-rollback"));
    await waitFor(() => expect(rollbackCalls).toEqual([PROP_2]));
    void PROJECT;
    void peekRequests;
  });
});
