// @vitest-environment jsdom
// Wave D2b (S2-14) Phase 1a P1 回归测试：
// - U-095: <UserText> / USER_TEXT_ATTR 在 LocaleBridge 非中文模式下保护用户创作文本（含与 UI 词典同名的中文词、title 提示、字幕与审核差异正文）；
// - U-096 (Electron): electron/app.ts 全部 IPC 报错接入 getMainStrings().serviceNotStartedTitle，覆盖全部 6 语言无硬编码简体残留；
// - U-097: formatShortTimeLocalized / shortTime 多语言格式化，以及 OverviewPage、ExternalReviewCard、ProposalReviewCard、SequencePage 在线切语言时实时重排时间戳。
import "@testing-library/jest-dom/vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { getMainProcessStrings } from "../../electron/i18n-main.js";
import { formatShortTimeLocalized } from "../../src/shared/i18n/formatter.js";
import { getIntlLocale, type ResolvedLocale } from "../../src/shared/i18n/locales.js";
import { LocaleBridge } from "../../src/ui/components/locale-bridge.js";
import { USER_TEXT_ATTR, UserText } from "../../src/ui/components/user-text.js";
import { resetLocaleForTests, setLocaleMode } from "../../src/ui/lib/i18n.js";
import type { ExternalReviewBatchView } from "../../src/ui/lib/review-peek-client.js";
import { setOpenSummary } from "../../src/ui/lib/session-store.js";
import { formatTimestamp, shortTime } from "../../src/ui/lib/task-format.js";
import { AbVideoPlayer } from "../../src/ui/pages/delivery/ab-video-player.js";
import { OverviewPage } from "../../src/ui/pages/overview-page.js";
import { ExternalReviewCard } from "../../src/ui/pages/review/external-review-card.js";
import { ProposalReviewCard } from "../../src/ui/pages/review/proposal-review-card.js";
import { SequencePage } from "../../src/ui/pages/sequence-page.js";
import { SUMMARY_FIXTURE, installDesktopStub, okBody, resetUiState, routingApiRequest } from "./helpers.js";
import { proposalDetailFixture, writeResultFixture } from "./workbench-fixtures.js";
import { expectNoExternalCalls, installZeroExternalProbe, restoreZeroExternalProbe } from "./zero-external.js";

const SAMPLE_ISO = "2026-05-01T14:30:00.000Z";
const SHA_A = "a".repeat(64);
const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const ELECTRON_APP_PATH = path.resolve(THIS_DIR, "../../electron/app.ts");

function makeOverviewDashboard(overrides: Record<string, unknown> = {}) {
  return {
    projectName: "新建茶馆",
    logline: "保存老街记忆",
    sceneCount: 1,
    shotCount: 1,
    totalDurationSec: 5,
    keyframes: { ready: 1, total: 1 },
    videos: { ready: 1, total: 1 },
    workflowProfile: "standard",
    keyframeMode: "all",
    maxShotSeconds: 30,
    nextAction: { route: "production", label: "去第 6 步" },
    todos: [],
    scenes: [
      {
        sceneId: "scene-001",
        number: 1,
        title: "雨夜茶馆",
        readyUnits: 2,
        totalUnits: 2,
        readyPct: 100,
        shots: [
          {
            shotId: "shot-001",
            number: 1,
            shotNumberLabel: "01",
            name: "保存",
            durationSec: 5,
            kf: "ok",
            vid: "ok",
            todoCount: 0,
          },
        ],
      },
    ],
    promptLintSummary: { errorCount: 0, warningCount: 0, items: [] },
    freshnessSummary: { staleCount: 0, items: [] },
    steps: [
      { index: 1, key: "planning", title: "策划", route: "planning", status: "done", statusText: "已完成" },
      { index: 2, key: "settings", title: "设定", route: "settings", status: "done", statusText: "已完成" },
      { index: 3, key: "storyboard", title: "分镜", route: "storyboard", status: "done", statusText: "已完成" },
      { index: 4, key: "images", title: "图片", route: "images", status: "done", statusText: "已完成" },
      { index: 5, key: "videos", title: "视频", route: "videos", status: "done", statusText: "已完成" },
      { index: 6, key: "production", title: "成片", route: "production", status: "active", statusText: "进行中" },
      { index: 7, key: "publish", title: "发布", route: "publish", status: "idle", statusText: "未开始" },
    ],
    ...overrides,
  };
}

function makeHealthPayload(checkedAt = SAMPLE_ISO) {
  return {
    checkedAt,
    writeMode: "approval",
    autoFixedCount: 0,
    remainingIssueCount: 0,
    status: "ok",
    summaryText: "项目结构正常",
    details: { issues: [], autoFixedItems: [], warnings: [] },
  };
}

function makeExternalBatch(overrides: Partial<ExternalReviewBatchView> = {}): ExternalReviewBatchView {
  return {
    schemaVersion: 1,
    batchId: "batch-i18n-1",
    title: "保存",
    summary: "新建",
    source: "external-push",
    createdAt: SAMPLE_ISO,
    status: "pending",
    checks: {
      verifyIssueCount: 0,
      lintWarningCount: 0,
      staleCount: 0,
      verifyIssues: [],
      lintWarnings: [],
      staleItems: [],
    },
    files: [
      {
        relPath: "03_分镜与镜头/场-001/镜头组-001/镜头-001/00_镜头概述.md",
        changeType: "modified",
        baselineSha256: SHA_A,
        currentSha256: SHA_A,
        lineDiffSummary: { added: 1, removed: 1 },
        fieldDiffs: [
          {
            fieldKey: "action",
            fieldLabel: "画面动作",
            before: "关闭",
            after: "保存",
          },
        ],
      },
    ],
    ...overrides,
  };
}

function makeSeqUsage(id: string, shotId: string) {
  return {
    order: 1,
    usageId: id,
    shotId,
    shotKey: `场-001/镜头组-001/${shotId}`,
    sceneId: "scene-001",
    groupId: "group-001",
    shotExists: true,
    storyboardIds: [],
    storyboardNames: [],
    clipType: "video" as const,
    draftRelativePath: null,
    trimStartSeconds: 0,
    trimEndSeconds: 4,
    availableDurationSnapshot: 4,
    audioEnabled: true,
    audioVolume: 1,
    fitModeOverride: null,
    note: null,
    stillImage: { status: "missing" as const, fileName: null, absolutePath: null, selectionStatus: "missing" as const },
    selection: {
      status: "accepted" as const,
      identity: { category: "video" as const, objectId: shotId, purpose: "视频" },
      fileName: `${shotId}.mp4`,
      version: 1,
      candidate: 1,
      reviewStatus: "accepted" as const,
      fileExists: true,
      durationSeconds: 4,
      absolutePath: `${SUMMARY_FIXTURE.projectRoot}/outputs/video/${shotId}.mp4`,
      effectiveSeconds: 4,
    },
    recalculation: null,
    recalculationBlocked: false,
  };
}

function makeSeqView(usages: Array<ReturnType<typeof makeSeqUsage>>, updatedAt: string | null = SAMPLE_ISO) {
  return {
    fileExists: usages.length > 0,
    version: 1,
    schemaVersion: 2,
    fps: 24,
    aspectRatio: "16:9",
    sequenceFingerprint: usages.length > 0 ? "f".repeat(64) : null,
    updatedAt,
    segments: usages,
    usages,
    subtitles: [],
    obsoleteSubtitles: [],
    audioTracksExtension: { tracks: [] },
    recalculationAlerts: [],
  };
}

beforeEach(() => {
  resetLocaleForTests();
  resetUiState();
  installZeroExternalProbe();
});

afterEach(() => {
  try {
    expectNoExternalCalls();
  } finally {
    restoreZeroExternalProbe();
    cleanup();
    resetLocaleForTests();
    resetUiState();
    vi.restoreAllMocks();
  }
});

describe("Wave D2b S2-14 Phase 1a — i18n hardening (U-095 / U-096 / U-097)", () => {
  it("U-095: <UserText> and USER_TEXT_ATTR protect user text and title attributes while sibling chrome translates", async () => {
    setLocaleMode("en");
    render(
      <LocaleBridge>
        <div>
          <span data-testid="chrome-save">保存</span>
          <span data-testid="chrome-new" title="保存">
            新建
          </span>
          <UserText data-testid="user-save" title="保存">
            保存
          </UserText>
          <UserText as="h2" data-testid="user-project">
            新建茶馆
          </UserText>
          <span data-testid="user-attr" title="关闭" {...USER_TEXT_ATTR}>
            关闭
          </span>
        </div>
      </LocaleBridge>,
    );

    await waitFor(() => expect(screen.getByTestId("chrome-save")).toHaveTextContent("Save"));
    expect(screen.getByTestId("chrome-new")).toHaveTextContent("New");
    expect(screen.getByTestId("chrome-new")).toHaveAttribute("title", "Save");

    expect(screen.getByTestId("user-save")).toHaveTextContent("保存");
    expect(screen.getByTestId("user-save")).toHaveAttribute("title", "保存");
    expect(screen.getByTestId("user-save")).toHaveAttribute("data-i18n-skip", "true");
    expect(screen.getByTestId("user-project")).toHaveTextContent("新建茶馆");
    expect(screen.getByTestId("user-attr")).toHaveTextContent("关闭");
    expect(screen.getByTestId("user-attr")).toHaveAttribute("title", "关闭");
  });

  it("U-095: OverviewPage, AbVideoPlayer, and ExternalReviewCard preserve user-authored Chinese under English LocaleBridge", async () => {
    setLocaleMode("en");
    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/settings/write-mode", respond: () => okBody({ mode: "approval" }) },
        { method: "GET", path: "/api/project/overview-dashboard", respond: () => okBody(makeOverviewDashboard()) },
        { method: "POST", path: "/api/project/auto-health-check", respond: () => okBody(makeHealthPayload()) },
      ]),
    });

    const overview = render(
      <LocaleBridge>
        <OverviewPage />
      </LocaleBridge>,
    );

    await waitFor(() => expect(screen.getByTestId("overview-project-name")).toHaveTextContent("新建茶馆"));
    expect(screen.getByTestId("overview-logline")).toHaveTextContent("保存老街记忆");
    const sceneRow = screen.getByTestId("overview-scene-scene-001");
    expect(sceneRow.querySelector(".scene-name")).toHaveTextContent("雨夜茶馆");
    const shotBtn = screen.getByTestId("overview-shot-shot-001").querySelector<HTMLButtonElement>(".shot-main-btn");
    expect(shotBtn).not.toBeNull();
    expect(shotBtn).toHaveAttribute("title", "保存");
    expect(shotBtn?.querySelector(".shot-name")).toHaveTextContent("保存");
    // Surrounding chrome translates to English
    await waitFor(() => expect(screen.getByTestId("overview-kpi-shots").querySelector(".kpi-lbl")).toHaveTextContent("Shots"));
    overview.unmount();

    // AbVideoPlayer subtitle overlay preserves user subtitles verbatim
    const player = render(
      <LocaleBridge>
        <AbVideoPlayer
          projectRoot={SUMMARY_FIXTURE.projectRoot}
          segments={[makeSeqUsage("u1", "shot-001")]}
          subtitles={[
            {
              id: "sub-1",
              anchorUsageId: "u1",
              offsetStart: 0,
              offsetEnd: 3,
              primaryText: "保存",
              secondaryText: "新建茶馆",
              speaker: "",
              absStart: null,
              absEnd: null,
              resolvedAbsStart: 0,
              resolvedAbsEnd: 3,
            },
          ]}
        />
      </LocaleBridge>,
    );
    const overlay = screen.getByTestId("player-subtitle-overlay");
    expect(overlay).toHaveAttribute("data-i18n-skip", "true");
    expect(overlay).toHaveTextContent("保存");
    expect(overlay).toHaveTextContent("新建茶馆");
    await waitFor(() => expect(screen.getByTestId("ab-video-player")).toHaveTextContent("Sequence Preview"));
    player.unmount();

    // ExternalReviewCard title, summary, and diff values stay verbatim while badges translate
    const ext = render(
      <LocaleBridge>
        <ExternalReviewCard batch={makeExternalBatch()} />
      </LocaleBridge>,
    );
    const titleEl = screen.getByTestId("external-review-title");
    expect(titleEl).toHaveTextContent("保存");
    expect(titleEl).toHaveAttribute("title", "保存");
    expect(screen.getByTestId("external-review-summary").querySelector(".ext-summary-text")).toHaveTextContent("新建");
    const diffView = screen.getByTestId("field-diff-view");
    expect(diffView.querySelector(".kv-val--old")).toHaveTextContent("关闭");
    expect(diffView.querySelector(".kv-val--new")).toHaveTextContent("保存");
    await waitFor(() => expect(screen.getByTestId("external-review-source-badge")).toHaveTextContent("External Push"));
    ext.unmount();
  });

  it("U-096: Electron main IPC handlers localize serviceNotStartedTitle across all 6 locales with zero hardcoded zh-CN literal", () => {
    const appSource = readFileSync(ELECTRON_APP_PATH, "utf8");
    expect(appSource).not.toContain('"本地服务未启动"');
    const occurrences = appSource.match(/getMainStrings\(\)\.serviceNotStartedTitle/gu) ?? [];
    expect(occurrences.length).toBeGreaterThanOrEqual(2);

    const locales: readonly ResolvedLocale[] = ["zh-CN", "zh-TW", "en", "ja", "fr", "es"];
    for (const loc of locales) {
      const text = getMainProcessStrings(loc).serviceNotStartedTitle;
      expect(text.trim().length).toBeGreaterThan(0);
      if (loc !== "zh-CN") {
        expect(text).not.toBe("本地服务未启动");
      }
    }
  });

  it("U-097: formatShortTimeLocalized and shortTime format across locales and fall back safely on invalid ISO", () => {
    const locales: readonly ResolvedLocale[] = ["zh-CN", "zh-TW", "en", "ja", "fr", "es"];
    const date = new Date(SAMPLE_ISO);

    for (const loc of locales) {
      const expected = new Intl.DateTimeFormat(getIntlLocale(loc), {
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
      }).format(date);
      expect(formatShortTimeLocalized(SAMPLE_ISO, loc)).toBe(expected);
      expect(shortTime(SAMPLE_ISO, loc)).toBe(expected);
    }

    // 1-arg backwards compatibility tracks live effective locale
    setLocaleMode("en");
    const enShort = shortTime(SAMPLE_ISO);
    expect(enShort).toBe(formatShortTimeLocalized(SAMPLE_ISO, "en"));
    setLocaleMode("fr");
    const frShort = shortTime(SAMPLE_ISO);
    expect(frShort).toBe(formatShortTimeLocalized(SAMPLE_ISO, "fr"));
    expect(enShort).not.toBe(frShort);

    expect(formatShortTimeLocalized("not-a-date", "en")).toBe("not-a-date");
    expect(shortTime("not-a-date", "fr")).toBe("not-a-date");
  });

  it("U-097: OverviewPage, ExternalReviewCard, ProposalReviewCard, and SequencePage reformat timestamps live on locale switch", async () => {
    // 1) OverviewPage health dialog metadata
    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/settings/write-mode", respond: () => okBody({ mode: "approval" }) },
        { method: "GET", path: "/api/project/overview-dashboard", respond: () => okBody(makeOverviewDashboard()) },
        { method: "POST", path: "/api/project/auto-health-check", respond: () => okBody(makeHealthPayload(SAMPLE_ISO)) },
      ]),
    });

    const overview = render(
      <LocaleBridge>
        <OverviewPage />
      </LocaleBridge>,
    );
    const healthBadge = await screen.findByTestId("overview-health-badge");
    fireEvent.click(healthBadge);
    const meta = await screen.findByTestId("overview-health-meta");
    expect(meta.textContent).toContain(formatTimestamp(SAMPLE_ISO, "zh-CN"));

    act(() => setLocaleMode("en"));
    await waitFor(() => expect(screen.getByTestId("overview-health-meta").textContent).toContain(formatTimestamp(SAMPLE_ISO, "en")));
    act(() => setLocaleMode("fr"));
    await waitFor(() => expect(screen.getByTestId("overview-health-meta").textContent).toContain(formatTimestamp(SAMPLE_ISO, "fr")));
    overview.unmount();

    // 2) ExternalReviewCard createdAt timestamp
    setLocaleMode("zh-CN");
    const ext = render(
      <LocaleBridge>
        <ExternalReviewCard batch={makeExternalBatch({ createdAt: SAMPLE_ISO })} />
      </LocaleBridge>,
    );
    const extTimeEl = () => document.querySelector(".stage-version");
    expect(extTimeEl()?.textContent).toBe(shortTime(SAMPLE_ISO, "zh-CN"));
    act(() => setLocaleMode("en"));
    await waitFor(() => expect(extTimeEl()?.textContent).toBe(shortTime(SAMPLE_ISO, "en")));
    act(() => setLocaleMode("fr"));
    await waitFor(() => expect(extTimeEl()?.textContent).toBe(shortTime(SAMPLE_ISO, "fr")));
    ext.unmount();

    // 3) ProposalReviewCard writeResult.at + discussion entry.at timestamps
    setLocaleMode("zh-CN");
    const proposalDetail = proposalDetailFixture({
      record: {
        id: "p-time",
        status: "archived",
        writeResult: writeResultFixture({ at: SAMPLE_ISO }),
        discussion: [{ at: SAMPLE_ISO, text: "保留原句" }],
      },
    });
    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/settings/write-mode", respond: () => okBody({ mode: "approval" }) },
        { method: "GET", path: "/api/proposals/p-time", respond: () => okBody(proposalDetail) },
      ]),
    });
    const prop = render(
      <LocaleBridge>
        <ProposalReviewCard proposalId="p-time" />
      </LocaleBridge>,
    );
    const receipt = await screen.findByTestId("proposal-write-technical-receipt");
    const discussionTime = () => document.querySelector(".discussion-time");
    expect(receipt.textContent).toContain(shortTime(SAMPLE_ISO, "zh-CN"));
    expect(discussionTime()?.textContent).toBe(shortTime(SAMPLE_ISO, "zh-CN"));

    act(() => setLocaleMode("en"));
    await waitFor(() => {
      expect(screen.getByTestId("proposal-write-technical-receipt").textContent).toContain(shortTime(SAMPLE_ISO, "en"));
      expect(discussionTime()?.textContent).toBe(shortTime(SAMPLE_ISO, "en"));
    });
    act(() => setLocaleMode("fr"));
    await waitFor(() => {
      expect(screen.getByTestId("proposal-write-technical-receipt").textContent).toContain(shortTime(SAMPLE_ISO, "fr"));
      expect(discussionTime()?.textContent).toBe(shortTime(SAMPLE_ISO, "fr"));
    });
    prop.unmount();

    // 4) SequencePage savedNotice re-formats dynamically when locale changes after save
    setLocaleMode("zh-CN");
    setOpenSummary(SUMMARY_FIXTURE);
    const initialUsage = makeSeqUsage("u1", "shot-001");
    const savedUsages = [initialUsage, makeSeqUsage("u2", "shot-002")];
    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/settings/write-mode", respond: () => okBody({ mode: "approval" }) },
        { method: "GET", path: "/api/project/config", respond: () => okBody({ roughCutEnabled: true, aspectRatio: "16:9", fps: 24 }) },
        {
          method: "GET",
          path: "/api/delivery/edl-checklist",
          respond: () => okBody({ roughCutEnabled: true, edlRelPath: "x.md", edlFileExists: false, updatedAt: null, totalCount: 0, checkedCount: 0, items: [] }),
        },
        { method: "GET", path: "/api/sequence", respond: () => okBody(makeSeqView([initialUsage], SAMPLE_ISO)) },
        { method: "PUT", path: "/api/sequence", respond: () => okBody(makeSeqView(savedUsages, SAMPLE_ISO)) },
        { method: "GET", path: "/api/sequence/audio/assets", respond: () => okBody({ assets: [] }) },
        { method: "GET", path: "/api/project/recheck", respond: () => okBody({ derivedAt: "now", shots: [] }) },
        { method: "GET", path: /^\/api\/project\/references/u, respond: () => okBody({ items: [] }) },
        {
          method: "POST",
          path: "/api/export/preflight",
          respond: () =>
            okBody({
              canProceed: true,
              sequenceFingerprint: "f".repeat(64),
              totalUsages: 2,
              missingCount: 0,
              unreviewedCount: 0,
              needsRecheckCount: 0,
              placeholderStillCount: 0,
              intentionalStillCount: 0,
              needsMissingStrategyChoice: false,
              blockers: [],
              warnings: [],
              summary: { readyVideoCount: 2, stillCount: 0, totalDurationSeconds: 8, aspectRatio: "16:9", fps: 24 },
            }),
        },
      ]),
    });

    const seq = render(
      <LocaleBridge>
        <SequencePage initialRoughCutEnabled />
      </LocaleBridge>,
    );
    const addBtn = await screen.findByTestId("tree-add-shot-002");
    fireEvent.click(addBtn);
    const saveBtn = screen.getByTestId("sequence-save");
    await waitFor(() => expect(saveBtn).not.toBeDisabled());
    fireEvent.click(saveBtn);

    const savedNoticeEl = await screen.findByTestId("sequence-saved-notice");
    expect(savedNoticeEl.textContent).toContain(formatTimestamp(SAMPLE_ISO, "zh-CN"));

    act(() => setLocaleMode("en"));
    await waitFor(() =>
      expect(screen.getByTestId("sequence-saved-notice").textContent).toContain(formatTimestamp(SAMPLE_ISO, "en")),
    );
    act(() => setLocaleMode("fr"));
    await waitFor(() =>
      expect(screen.getByTestId("sequence-saved-notice").textContent).toContain(formatTimestamp(SAMPLE_ISO, "fr")),
    );
    seq.unmount();
  });
});
