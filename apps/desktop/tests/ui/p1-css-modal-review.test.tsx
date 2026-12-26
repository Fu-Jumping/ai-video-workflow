// @vitest-environment jsdom
// Wave D1b (S2-12a) P1 regression suite: U-087 (.app-surface + ModalPortal inside LocaleBridge),
// U-092 (Review Center annotations sync + annotated red line), and U-093 (Tailwind v4 @layer components).
// Strictly local offline tests; zero network calls; zero paid calls.
import "@testing-library/jest-dom/vitest";

import { readFileSync } from "node:fs";
import path from "node:path";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { LocaleBridge } from "../../src/ui/components/locale-bridge.js";
import { AVW_MODAL_ROOT_ID, ModalPortal } from "../../src/ui/components/modal-portal.js";
import { resetLocaleForTests, setLocaleMode } from "../../src/ui/lib/i18n.js";
import type {
  ExternalReviewBatchView,
  RevisionAnnotationItem,
} from "../../src/ui/lib/review-peek-client.js";
import { setOpenSummary } from "../../src/ui/lib/session-store.js";
import { SHELL_STATUS_REFRESH_EVENT } from "../../src/ui/lib/shell-status.js";
import { ReviewPage } from "../../src/ui/pages/review/review-page.js";
import {
  installDesktopStub,
  okBody,
  resetUiState,
  routingApiRequest,
  SUMMARY_FIXTURE,
  type ApiRoute,
} from "./helpers.js";
import { expectNoExternalCalls, installZeroExternalProbe, restoreZeroExternalProbe } from "./zero-external.js";

const DESKTOP_ROOT = path.resolve(import.meta.dirname, "..", "..");

function countBracesBalanced(css: string): { open: number; close: number; minDepth: number } {
  const withoutComments = css.replace(/\/\*[\s\S]*?\*\//gu, "");
  let depth = 0;
  let minDepth = 0;
  let open = 0;
  let close = 0;
  for (const ch of withoutComments) {
    if (ch === "{") {
      open += 1;
      depth += 1;
    } else if (ch === "}") {
      close += 1;
      depth -= 1;
      if (depth < minDepth) minDepth = depth;
    }
  }
  return { open, close, minDepth };
}

function makeAnnotation(overrides: Partial<RevisionAnnotationItem> = {}): RevisionAnnotationItem {
  return {
    id: "ANN-101",
    status: "open",
    createdAt: "2026-12-25T09:00:00.000Z",
    updatedAt: "2026-12-25T09:00:00.000Z",
    relPath: "03_分镜与镜头/场-001/镜头组-001/镜头-001/00_镜头-001.md",
    fieldKey: "duration",
    fieldLabel: "目标时长",
    instruction: "把时长改成 6 秒",
    clipboardText: 'cranefilm review push --project . --resolves ANN-101 --title "返修" --summary "改 6 秒"',
    ...overrides,
  };
}

function makeBatch(overrides: Partial<ExternalReviewBatchView> = {}): ExternalReviewBatchView {
  return {
    schemaVersion: 1,
    batchId: "batch-d1b-001",
    source: "external-push",
    status: "pending",
    createdAt: "2026-12-25T09:10:00.000Z",
    title: "调整镜头 001 时长",
    summary: "按导演返修意见调整目标时长",
    resolvedAnnotationIds: ["ANN-101"],
    resolvedAnnotations: [
      {
        id: "ANN-101",
        relPath: "03_分镜与镜头/场-001/镜头组-001/镜头-001/00_镜头-001.md",
        fieldLabel: "目标时长",
        instruction: "把时长改成 6 秒",
      },
    ],
    checks: {
      verifyIssueCount: 0,
      verifyIssues: [],
      lintWarningCount: 0,
      lintWarnings: [],
      staleCount: 0,
      staleItems: [],
    },
    files: [
      {
        relPath: "03_分镜与镜头/场-001/镜头组-001/镜头-001/00_镜头-001.md",
        changeType: "modified",
        baselineSha256: "a".repeat(64),
        currentSha256: "b".repeat(64),
        fieldDiffs: [
          {
            fieldKey: "duration",
            fieldLabel: "目标时长",
            before: "10秒",
            after: "6秒",
          },
        ],
        lineDiffSummary: { added: 1, removed: 1 },
      },
    ],
    ...overrides,
  };
}

beforeEach(() => {
  installZeroExternalProbe();
  resetUiState();
  resetLocaleForTests();
  window.location.hash = "#/review";
});

afterEach(() => {
  try {
    vi.restoreAllMocks();
    cleanup();
    resetUiState();
    resetLocaleForTests();
    expectNoExternalCalls();
  } finally {
    restoreZeroExternalProbe();
  }
});

describe("Wave D1b: U-087 (.app-surface stacking + LocaleBridge-scoped ModalPortal)", () => {
  it("removes container containment from .app-surface while keeping sidebar z-index invariant intact", () => {
    const shellCss = readFileSync(path.join(DESKTOP_ROOT, "src/ui/design/shell.css"), "utf8");
    const surfaceBlock = shellCss.match(/\.app-surface\s*\{[^}]*\}/u)?.[0];
    expect(surfaceBlock).toBeDefined();
    const surfaceWithoutComments = surfaceBlock!.replace(/\/\*[\s\S]*?\*\//gu, "");
    expect(surfaceWithoutComments).not.toMatch(/\bcontainer(?:-type)?\s*:/u);
    expect(surfaceWithoutComments).not.toMatch(/\bcontain\s*:/u);
    expect(shellCss).toMatch(/\.app-sidebar:has\(\.locale-picker__trigger\[aria-expanded="true"\]\)\s*\{\s*z-index:\s*55;/s);
  });

  it("portals into #avw-modal-root inside LocaleBridge (preserving live translation) and falls back inline when absent", async () => {
    // 1. Without #avw-modal-root: falls back inline inside container
    const isolated = render(
      <div data-testid="isolated-parent">
        <ModalPortal>
          <div data-testid="inline-modal">取消</div>
        </ModalPortal>
      </div>,
    );
    expect(isolated.container.querySelector('[data-testid="inline-modal"]')).not.toBeNull();
    isolated.unmount();

    // 2. With #avw-modal-root inside LocaleBridge: escapes .review-shell AND translates under en locale
    setLocaleMode("en");
    const { container } = render(
      <LocaleBridge>
        <div className="review-shell" data-testid="isolated-review-shell">
          <ModalPortal>
            <div data-testid="portaled-modal">
              <button type="button">取消</button>
            </div>
          </ModalPortal>
        </div>
        <div id={AVW_MODAL_ROOT_ID} data-avw-modal-root="" />
      </LocaleBridge>,
    );

    const modalRoot = container.querySelector(`[data-avw-modal-root]`);
    const reviewShell = screen.getByTestId("isolated-review-shell");
    await waitFor(() => {
      const portaled = screen.getByTestId("portaled-modal");
      expect(modalRoot?.contains(portaled)).toBe(true);
      expect(reviewShell.contains(portaled)).toBe(false);
    });
    await waitFor(() => {
      expect(screen.getByTestId("portaled-modal")).toHaveTextContent("Cancel");
    });
  });

  it("mounts #avw-modal-root inside LocaleBridge in app.tsx and portals ProposalReviewCard modal", () => {
    const appTsx = readFileSync(path.join(DESKTOP_ROOT, "src/ui/app.tsx"), "utf8");
    expect(appTsx).toContain("AVW_MODAL_ROOT_ID");
    expect(appTsx).toContain("data-avw-modal-root");
    const portalIdx = appTsx.indexOf("data-avw-modal-root");
    const closeBridgeIdx = appTsx.lastIndexOf("</LocaleBridge>");
    expect(portalIdx).toBeGreaterThan(-1);
    expect(portalIdx).toBeLessThan(closeBridgeIdx);

    const proposalCardTsx = readFileSync(path.join(DESKTOP_ROOT, "src/ui/pages/review/proposal-review-card.tsx"), "utf8");
    expect(proposalCardTsx).toContain("<ModalPortal>");
    expect(proposalCardTsx).toContain("</ModalPortal>");
  });
});

describe("Wave D1b: U-092 (Review Center annotations sync + annotated regression red line)", () => {
  it("syncs annotations on window focus, More menu refresh, external keep, and refreshes shell status on toggle while keeping annotated local-only", async () => {
    const user = userEvent.setup();
    let nowMs = 1_700_000_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => nowMs);

    let records: RevisionAnnotationItem[] = [makeAnnotation({ id: "ANN-101", status: "open" })];
    let pendingBatches: ExternalReviewBatchView[] = [makeBatch()];

    const routes: ApiRoute[] = [
      { method: "GET", path: "/api/review/queue", respond: () => okBody({ derivedAt: "now", proposals: [], shots: [] }) },
      { method: "GET", path: "/api/proposals?status=handled", respond: () => okBody({ proposals: [] }) },
      {
        method: "GET",
        path: "/api/review/external/queue",
        respond: () =>
          okBody({
            derivedAt: "now",
            pendingBatches,
            resolvedBatches: [],
            pendingCount: pendingBatches.length,
          }),
      },
      {
        method: "GET",
        path: new RegExp("^/api/review/peek"),
        respond: () =>
          okBody({
            targetKey: "shot:shot-001",
            typeLabel: "镜头",
            title: "镜头 001",
            stepLabel: "分镜",
            touchedHints: [],
            exists: true,
            relatedTargets: [],
            sections: [],
          }),
      },
      {
        method: "GET",
        path: new RegExp("^/api/review/external/annotations"),
        respond: () => {
          const openItems = records.filter((r) => r.status === "open");
          const resolvedItems = records.filter((r) => r.status === "resolved");
          return okBody({
            annotations: openItems,
            openCount: openItems.length,
            resolvedCount: resolvedItems.length,
            totalCount: records.length,
            hasLegacyNotes: false,
            updatedAt: "2026-12-25T09:10:00.000Z",
            annotationsRelPath: ".cranefilm/review-annotations.json",
            markdownRelPath: "文档/智能体工作区/待返修批注.md",
          });
        },
      },
      {
        method: "POST",
        path: "/api/review/external/annotations/status",
        respond: (_m, _p, body) => {
          const payload = body as { annotationId: string; status: "open" | "resolved" };
          records = records.map((r) => (r.id === payload.annotationId ? { ...r, status: payload.status } : r));
          const target = records.find((r) => r.id === payload.annotationId)!;
          return okBody({
            record: target,
            openCount: records.filter((r) => r.status === "open").length,
            resolvedCount: records.filter((r) => r.status === "resolved").length,
            hasLegacyNotes: false,
          });
        },
      },
      {
        method: "POST",
        path: "/api/review/external/annotate",
        respond: (_m, _p, body) => {
          const payload = body as { relPath: string; instruction: string };
          const created = makeAnnotation({
            id: "ANN-102",
            status: "open",
            relPath: payload.relPath,
            instruction: payload.instruction,
          });
          records = [...records, created];
          return okBody({
            annotationId: created.id,
            status: created.status,
            record: created,
            annotationRelPath: "文档/智能体工作区/待返修批注.md",
            writtenAt: created.createdAt,
            clipboardText: created.clipboardText,
          });
        },
      },
      {
        method: "POST",
        path: "/api/review/external/keep",
        respond: (_m, _p, body) => {
          const payload = body as { batchId?: string; relPaths: string[] };
          pendingBatches = [];
          records = records.map((r) => ({ ...r, status: "resolved" }));
          return okBody({
            acceptedRelPaths: payload.relPaths,
            resolvedBatchIds: payload.batchId ? [payload.batchId] : [],
          });
        },
      },
    ];

    const shellRefreshSpy = vi.fn();
    window.addEventListener(SHELL_STATUS_REFRESH_EVENT, shellRefreshSpy);

    try {
      setOpenSummary(SUMMARY_FIXTURE);
      const api = routingApiRequest(routes);
      installDesktopStub({ apiRequest: api });
      render(<ReviewPage />);

      expect(await screen.findByTestId("review-annotation-item-ANN-101")).toBeInTheDocument();

      const countAnnGets = () =>
        api.mock.calls.filter(
          (call) => call[0] === "GET" && String(call[1]).startsWith("/api/review/external/annotations"),
        ).length;

      // 1. Window focus (past throttle) refreshes both external queue and annotations
      const annBeforeFocus = countAnnGets();
      const queueBeforeFocus = api.calls("GET", "/api/review/external/queue");
      nowMs += 5_000;
      act(() => {
        fireEvent(window, new Event("focus"));
      });
      await waitFor(() => expect(countAnnGets()).toBe(annBeforeFocus + 1));
      await waitFor(() => expect(api.calls("GET", "/api/review/external/queue")).toBe(queueBeforeFocus + 1));

      // 2. More menu "刷新列表" refreshes both queue and annotations
      const annBeforeManual = countAnnGets();
      await user.click(screen.getByTestId("review-more-menu"));
      await user.click(screen.getByRole("menuitem", { name: "刷新列表" }));
      await waitFor(() => expect(countAnnGets()).toBe(annBeforeManual + 1));

      // 3. Submitting an annotation (action === "annotated") stays strictly local-incremental (ZERO queue refetch)
      const queueBeforeAnnotate = api.calls("GET", "/api/review/external/queue");
      const annBeforeAnnotate = countAnnGets();
      await user.type(screen.getByTestId("external-annotate-input"), "镜头节奏再紧凑一点");
      await user.click(screen.getByTestId("external-annotate-submit"));
      expect(await screen.findByTestId("review-annotation-item-ANN-102")).toBeInTheDocument();
      expect(api.calls("GET", "/api/review/external/queue")).toBe(queueBeforeAnnotate);
      expect(countAnnGets()).toBe(annBeforeAnnotate);

      // 4. Toggling annotation status refreshes shell status without refetching external queue
      const shellCallsBeforeToggle = shellRefreshSpy.mock.calls.length;
      const queueBeforeToggle = api.calls("GET", "/api/review/external/queue");
      await user.click(screen.getByTestId("review-annotation-resolve-ANN-101"));
      await waitFor(() => expect(shellRefreshSpy.mock.calls.length).toBeGreaterThan(shellCallsBeforeToggle));
      expect(api.calls("GET", "/api/review/external/queue")).toBe(queueBeforeToggle);

      // 5. Completing external "kept" action triggers annotations reload
      const annBeforeKeep = countAnnGets();
      await user.click(screen.getByTestId("external-batch-keep"));
      await waitFor(() => expect(countAnnGets()).toBe(annBeforeKeep + 1));
    } finally {
      window.removeEventListener(SHELL_STATUS_REFRESH_EVENT, shellRefreshSpy);
    }
  });
});

describe("Wave D1b: U-093 (Tailwind v4 @layer components / @layer base cascade invariants)", () => {
  it("layers all 9 design/v5 CSS imports and custom component rules in app.css while keeping tokens.css @theme top-level and main.tsx entry order first", () => {
    const mainTsx = readFileSync(path.join(DESKTOP_ROOT, "src/ui/main.tsx"), "utf8");
    const appCss = readFileSync(path.join(DESKTOP_ROOT, "src/ui/app.css"), "utf8");
    const tokensCss = readFileSync(path.join(DESKTOP_ROOT, "src/ui/design/tokens.css"), "utf8");

    // main.tsx must import ./app.css BEFORE ./app.js so Tailwind's @layer order precedes all page-level CSS imports
    const appCssImportIdx = mainTsx.indexOf('import "./app.css"');
    const appComponentImportIdx = mainTsx.indexOf('import { App } from "./app.js"');
    expect(appCssImportIdx).toBeGreaterThan(-1);
    expect(appComponentImportIdx).toBeGreaterThan(-1);
    expect(appCssImportIdx).toBeLessThan(appComponentImportIdx);

    // app.css declares canonical layer order BEFORE @import "tailwindcss"
    const layerDeclIdx = appCss.indexOf("@layer theme, base, components, utilities;");
    const tailwindImportIdx = appCss.indexOf('@import "tailwindcss";');
    expect(layerDeclIdx).toBeGreaterThan(-1);
    expect(tailwindImportIdx).toBeGreaterThan(-1);
    expect(layerDeclIdx).toBeLessThan(tailwindImportIdx);
    expect(appCss).toContain('@import "./design/tokens.css";');

    const expectedLayeredImports = [
      "./design/shell.css",
      "./design/v5/components.css",
      "./design/v5/views-shared.css",
      "./design/v5/views-hubs.css",
      "./design/v5/views-settings.css",
      "./design/v5/views-steps13.css",
      "./design/v5/views-steps45.css",
      "./design/v5/views-delivery.css",
      "./design/v5/generation-extension.css",
    ];
    for (const rel of expectedLayeredImports) {
      expect(appCss).toContain(`@import "${rel}" layer(components);`);
    }
    expect(appCss).toMatch(/@layer components\s*\{[\s\S]*\.wb-modal-backdrop/u);
    const appBraces = countBracesBalanced(appCss);
    expect(appBraces.open).toBe(appBraces.close);
    expect(appBraces.minDepth).toBe(0);

    // tokens.css wraps :root / [data-theme] / base typography in @layer base while keeping @theme / @utility top-level
    expect(tokensCss).toMatch(/@layer base\s*\{\s*:root\s*\{/u);
    expect(tokensCss).toMatch(/@theme inline\s*\{/u);
    expect(tokensCss).toMatch(/@utility text-body-sm\s*\{/u);
    const tokensBraces = countBracesBalanced(tokensCss);
    expect(tokensBraces.open).toBe(tokensBraces.close);
    expect(tokensBraces.minDepth).toBe(0);
  });

  it("wraps all 4 TSX-imported component CSS files inside @layer components with balanced braces", () => {
    const componentCssFiles = [
      "src/ui/pages/collab-center-pane.css",
      "src/ui/pages/generation-darkroom.css",
      "src/ui/pages/project-config-roughcut.css",
      "src/ui/pages/review/review-external.css",
    ];

    for (const rel of componentCssFiles) {
      const css = readFileSync(path.join(DESKTOP_ROOT, rel), "utf8");
      const stripped = css.replace(/\/\*[\s\S]*?\*\//gu, "").trim();
      expect(stripped.startsWith("@layer components {"), `${rel} must start with @layer components {`).toBe(true);
      expect(stripped.endsWith("}"), `${rel} must close @layer components block`).toBe(true);
      const braces = countBracesBalanced(css);
      expect(braces.open, `${rel} balanced braces`).toBe(braces.close);
      expect(braces.minDepth, `${rel} non-negative brace depth`).toBe(0);
    }
  });
});
