// V5-P1 集中审核中枢（1:1 复刻原型 pg-review 三栏）：
// 1. 顶部 ws-toolbar：左「队列栏开关 / 全选 / 批量条」，右「自动 pill / 刷新 / 更多 / 检查栏 / 采用主按钮」；
// 2. 左栏 queue-rail：anchor-tabs（待审 / 已处理）+ filter-chips（分类计数）+ queue-item（图标 + 标题 + 步骤与改动量）；
// 3. 中区 review-stage：stage-head / stage-body（字段级业务语义差异）/ stage-foot（拒绝 · 批注 · 确认采用）；
// 4. 右栏 peek-pane：原内容速览，被本条提案修改的字段用柔和琥珀金框 + 「● 本条拟改」徽章标亮。
// 业务行为（队列读取、批量写入与拒绝、重算基线、撤回、批注重改、速览跳转与返回栈）全部保持原状。
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import {
  Archive,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ClipboardCopy,
  MoreHorizontal,
  PanelLeft,
  PanelRight,
  RefreshCw,
  RotateCcw,
  X,
} from "lucide-react";

import { FocusTrapDialog } from "../../components/focus-trap-dialog.js";
import { IconCast, IconScript, IconSend, IconShotList, IconSparkles } from "../../components/icons.js";
import { UserText } from "../../components/user-text.js";
import {
  isFocusInEditableControl,
  normalizeProjectRootForCompare,
  PROJECT_FILES_CHANGED_EVENT,
} from "../../components/workspace/external-files-changed-banner.js";
import { applySelectedProposal, currentProposalSelection } from "../../components/workspace/proposal-confirmation.js";
import { ApiError, desktopClient } from "../../lib/api-client.js";
import { recordCompletion } from "../../lib/completion-store.js";
import type { ProjectFilesChangedEvent } from "../../lib/desktop.js";
import { errorGuidance } from "../../lib/error-guidance.js";
import { hasOpenModalDialog, isImeComposing } from "../../lib/keyboard-guards.js";
import {
  categoriesForProposalDetail,
  friendlyObjectLabelFromRelPath,
  friendlyStepNameFromRelPath,
  guessPeekTargetFromRelPath,
  reviewPeekClient,
  sanitizeForCreatorView,
  type ExternalReviewBatchView,
  type ReviewCategoryFilter,
  type ReviewPeekResult,
  type ReviewPeekViewMode,
  type RevisionAnnotationItem,
} from "../../lib/review-peek-client.js";
import { navigate, onRouteChange, resolveRoute } from "../../lib/router.js";
import { getOpenSummary, subscribeOpenSummary } from "../../lib/session-store.js";
import { refreshShellStatus, useWriteMode } from "../../lib/shell-status.js";
import { useNarrowViewport } from "../../lib/use-narrow-viewport.js";
import { cn } from "../../lib/utils.js";
import type { ProposalDetail, ProposalSummaryItem } from "../../lib/workbench-contracts.js";
import { copyTextSafely, ExternalReviewCard, type ExternalToolbarState } from "./external-review-card.js";
import { isTechnicalFingerprintLabel, isTechnicalFingerprintLine } from "./field-diff.js";
import { ProposalReviewCard, type ProposalHandledInfo, type ProposalToolbarState } from "./proposal-review-card.js";
import "./review-external.css";

const AUTO_NEXT_STORAGE_KEY = "avw.review.autoNext";
const FOCUS_REFRESH_THROTTLE_MS = 1500;
const MAX_RESOLVED_PAGE_LIMIT = 200;

const CATEGORY_OPTIONS: Array<{ key: ReviewCategoryFilter; label: string }> = [
  { key: "all", label: "全部" },
  { key: "script", label: "剧本" },
  { key: "setting", label: "设定" },
  { key: "storyboard", label: "分镜" },
  { key: "prompt", label: "提示词" },
  { key: "publish", label: "发布" },
];

const CATEGORY_ICON: Record<string, ReactNode> = {
  script: <IconScript size={13} />,
  setting: <IconCast size={13} />,
  storyboard: <IconShotList size={13} />,
  prompt: <IconSparkles size={13} />,
  publish: <IconSend size={13} />,
};

type BatchPlanItem = { id: string; detail?: ProposalDetail; ids: string[]; files: string[]; error?: string };

interface PeekHistoryEntry {
  target: string;
  relPath?: string;
  proposalId?: string;
  batchId?: string;
  label: string;
}

type QueueEntry =
  | { kind: "external"; key: string; batch: ExternalReviewBatchView }
  | { kind: "proposal"; key: string; item: ProposalSummaryItem };

function proposalKey(id: string): string {
  return `proposal:${id}`;
}

function externalKey(batchId: string): string {
  return `external:${batchId}`;
}

function formatShotSlate(primary: string, secondary?: string): string {
  const fromKey = primary.match(/0*(\d+)([a-z])?$/iu);
  if (fromKey) return `#${fromKey[1]!.padStart(2, "0")}${(fromKey[2] ?? "").toLowerCase()}`;
  const fromLabel = (secondary ?? primary).match(/第\s*0*(\d+)([a-z])?\s*镜/iu);
  if (fromLabel) return `#${fromLabel[1]!.padStart(2, "0")}${(fromLabel[2] ?? "").toLowerCase()}`;
  return "镜";
}

function readAutoNextDefault(): boolean {
  try {
    return window.localStorage.getItem(AUTO_NEXT_STORAGE_KEY) !== "0";
  } catch {
    return true;
  }
}

function writeAutoNext(value: boolean): void {
  try {
    window.localStorage.setItem(AUTO_NEXT_STORAGE_KEY, value ? "1" : "0");
  } catch {
    /* 仅偏好存储 */
  }
}

function hasForeignModalDialog(ownContainer: HTMLElement | null): boolean {
  if (typeof document === "undefined") return false;
  const dialogs = document.querySelectorAll("dialog[open], [role='dialog'][aria-modal='true']");
  for (const dialog of dialogs) {
    if (ownContainer && ownContainer.contains(dialog)) continue;
    return true;
  }
  return false;
}

function toErrorView(error: ApiError): { code: string; title: string; message: string; advice: string } {
  const guidance = errorGuidance(error.code);
  return { code: error.code, title: guidance.title, message: error.message, advice: guidance.advice };
}

function ReviewUnavailable() {
  return (
    <section className="pg-review" aria-label="集中审核工作台" data-testid="review-unavailable">
      <div className="review-shell">
        <section className="review-stage">
          <div className="stage-empty">
            <div className="stage-empty-badge">
              <Check size={20} />
            </div>
            <h2 className="stage-empty-title">未打开项目</h2>
            <p className="stage-empty-desc">
              打开项目后即可查看待审改动
            </p>
            <button type="button" className="btn btn-primary" onClick={() => navigate("open")} data-testid="review-go-open">
              打开项目
            </button>
          </div>
        </section>
      </div>
    </section>
  );
}

export function ReviewPage() {
  const summary = useSyncExternalStore(subscribeOpenSummary, getOpenSummary);
  const projectRoot = summary?.projectRoot ?? "";
  const [route, setRoute] = useState(() => resolveRoute());
  const writeMode = useWriteMode();
  const isGlobalReadonly = writeMode === "readonly";
  const [pendingProposals, setPendingProposals] = useState<ProposalSummaryItem[]>([]);
  const [handledProposals, setHandledProposals] = useState<ProposalSummaryItem[]>([]);
  const [externalPendingBatches, setExternalPendingBatches] = useState<ExternalReviewBatchView[]>([]);
  const [externalResolvedBatches, setExternalResolvedBatches] = useState<ExternalReviewBatchView[]>([]);
  const [externalBaselineStatus, setExternalBaselineStatus] = useState<"ready" | "missing" | null>(null);
  const [baselineInitBusy, setBaselineInitBusy] = useState(false);
  const [baselineInitError, setBaselineInitError] = useState<string | null>(null);
  const [externalResolvedTotalCount, setExternalResolvedTotalCount] = useState<number | null>(null);
  const [externalResolvedHasMore, setExternalResolvedHasMore] = useState(false);
  const [externalArchivedCount, setExternalArchivedCount] = useState(0);
  const [loadingMoreResolved, setLoadingMoreResolved] = useState(false);
  const [archivingResolved, setArchivingResolved] = useState(false);
  const [handledActionNotice, setHandledActionNotice] = useState<string | null>(null);
  const [handledActionError, setHandledActionError] = useState<string | null>(null);
  const [relPathsByProposal, setRelPathsByProposal] = useState<Record<string, string[]>>({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<{ code: string; title: string; message: string; advice: string } | null>(null);

  // 模块 2A：结构化返修工单面板（独立本地状态，更新不重拉 /api/review/external/queue）
  const [annotationsAvailable, setAnnotationsAvailable] = useState(false);
  const [annotations, setAnnotations] = useState<RevisionAnnotationItem[]>([]);
  const [annotationsOpenCount, setAnnotationsOpenCount] = useState(0);
  const [annotationsResolvedCount, setAnnotationsResolvedCount] = useState(0);
  const [annotationsHasLegacyNotes, setAnnotationsHasLegacyNotes] = useState(false);
  const [annotationsError, setAnnotationsError] = useState<string | null>(null);
  const [showResolvedAnnotations, setShowResolvedAnnotations] = useState(false);
  const [annotationsExpanded, setAnnotationsExpanded] = useState<boolean | null>(null);
  const [annotationBusyId, setAnnotationBusyId] = useState<string | null>(null);
  const annotationBusyIdRef = useRef<string | null>(null);
  const [annotationActionError, setAnnotationActionError] = useState<string | null>(null);
  const [copiedAnnotationId, setCopiedAnnotationId] = useState<string | null>(null);
  const annotationsSeqRef = useRef(0);
  const annotationMutationSeqRef = useRef(0);
  const annotationsIdsRef = useRef<Set<string>>(new Set());
  const showResolvedAnnotationsRef = useRef(false);
  showResolvedAnnotationsRef.current = showResolvedAnnotations;
  const pendingProposalsRef = useRef<ProposalSummaryItem[]>([]);
  pendingProposalsRef.current = pendingProposals;
  const handledProposalsRef = useRef<ProposalSummaryItem[]>([]);
  handledProposalsRef.current = handledProposals;
  const externalPendingBatchesRef = useRef<ExternalReviewBatchView[]>([]);
  externalPendingBatchesRef.current = externalPendingBatches;
  const externalResolvedBatchesRef = useRef<ExternalReviewBatchView[]>([]);
  externalResolvedBatchesRef.current = externalResolvedBatches;

  const isQueueDrawerMode = useNarrowViewport(920);
  const isPeekDrawerMode = useNarrowViewport(1120);
  const [queueCollapsed, setQueueCollapsed] = useState(false);
  const [peekCollapsed, setPeekCollapsed] = useState(false);
  const [queueDrawerOpen, setQueueDrawerOpen] = useState(false);
  const [peekDrawerOpen, setPeekDrawerOpen] = useState(false);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const [showTechFingerprint, setShowTechFingerprint] = useState(false);
  const moreMenuRef = useRef<HTMLDivElement | null>(null);
  const moreMenuBtnRef = useRef<HTMLButtonElement | null>(null);
  const queueRailRef = useRef<HTMLElement | null>(null);
  const peekPaneRef = useRef<HTMLElement | null>(null);
  const queueToggleBtnRef = useRef<HTMLButtonElement | null>(null);
  const peekToggleBtnRef = useRef<HTMLButtonElement | null>(null);
  const queueCloseBtnRef = useRef<HTMLButtonElement | null>(null);
  const peekCloseBtnRef = useRef<HTMLButtonElement | null>(null);
  const mountedRef = useRef(true);
  const loadSeqRef = useRef(0);
  const resolvedSeqRef = useRef(0);
  const loadMoreSeqRef = useRef(0);
  const archiveSeqRef = useRef(0);
  const baselineInitSeqRef = useRef(0);
  const loadingRef = useRef(true);
  const batchBusyRef = useRef<string | null>(null);
  const lastFocusRefreshAtRef = useRef(0);
  const selectedProposalIdRef = useRef<string | null>(null);
  const prevProjectRootRef = useRef(projectRoot);
  const [queueTab, setQueueTab] = useState<"pending" | "handled">("pending");
  const [categoryFilter, setCategoryFilter] = useState<ReviewCategoryFilter>("all");
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [autoNext, setAutoNext] = useState<boolean>(readAutoNextDefault);

  // 工具条「采用勾选 / 保留本批」主按钮 ↔ 中区卡片的联动
  const [adoptSignal, setAdoptSignal] = useState(0);
  const [adoptExternalSignal, setAdoptExternalSignal] = useState(0);
  const [toolbarState, setToolbarState] = useState<ProposalToolbarState | null>(null);
  const [externalToolbarState, setExternalToolbarState] = useState<ExternalToolbarState | null>(null);

  // 多选批量
  const [checkedIds, setCheckedIds] = useState<Set<string>>(() => new Set());
  const [batchBusy, setBatchBusy] = useState<string | null>(null);
  const [batchProgress, setBatchProgress] = useState<string | null>(null);
  const [batchResults, setBatchResults] = useState<Array<{ id: string; label: string; ok: boolean; text: string }> | null>(null);
  const [batchConfirm, setBatchConfirm] = useState<{ overlapFiles: string[]; plan: BatchPlanItem[] } | null>(null);

  // 右栏「原内容速览」状态与历史返回栈（外部批次支持改后现稿 / 改前原稿双视角，默认 disk）
  const [peekRequest, setPeekRequest] = useState<{
    target: string;
    relPath?: string;
    proposalId?: string;
    batchId?: string;
  } | null>(null);
  const [externalPeekView, setExternalPeekView] = useState<ReviewPeekViewMode>("disk");
  const [peekNonce, setPeekNonce] = useState(0);
  const [peekHistory, setPeekHistory] = useState<PeekHistoryEntry[]>([]);
  const [peekData, setPeekData] = useState<ReviewPeekResult | null>(null);
  const [peekLoading, setPeekLoading] = useState(false);
  const [peekError, setPeekError] = useState<string | null>(null);
  const [stayOnHandledKey, setStayOnHandledKey] = useState<string | null>(null);

  const routeFocusApplied = useRef<string>("");
  const lastAutoPeekKey = useRef<string>("");
  const loadedResolvedCountRef = useRef(20);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => onRouteChange((next) => setRoute(next)), []);

  useEffect(() => {
    setQueueDrawerOpen(false);
  }, [isQueueDrawerMode]);

  useEffect(() => {
    setPeekDrawerOpen(false);
  }, [isPeekDrawerMode]);

  useEffect(() => {
    const queueOpen = isQueueDrawerMode && queueDrawerOpen;
    const peekOpen = isPeekDrawerMode && peekDrawerOpen;
    if (!queueOpen && !peekOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (isImeComposing(event)) return;
      const ownContainer = queueOpen ? queueRailRef.current : peekPaneRef.current;
      if (hasForeignModalDialog(ownContainer)) return;
      if (event.key !== "Escape" || moreMenuOpen) return;
      setQueueDrawerOpen(false);
      setPeekDrawerOpen(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isQueueDrawerMode, queueDrawerOpen, isPeekDrawerMode, peekDrawerOpen, moreMenuOpen]);

  useEffect(() => {
    if (!moreMenuOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (moreMenuRef.current && target instanceof Node && !moreMenuRef.current.contains(target)) {
        setMoreMenuOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (isImeComposing(event) || hasOpenModalDialog()) return;
      if (event.key === "Escape") {
        setMoreMenuOpen(false);
        moreMenuBtnRef.current?.focus();
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [moreMenuOpen]);

  const loadAnnotations = useCallback(async (includeResolvedOverride?: boolean): Promise<void> => {
    const seq = ++annotationsSeqRef.current;
    const startedRoot = getOpenSummary()?.projectRoot;
    if (!startedRoot) return;
    const includeResolved = includeResolvedOverride ?? showResolvedAnnotationsRef.current;
    try {
      const data = await reviewPeekClient.listAnnotations({ includeResolved });
      if (!mountedRef.current || seq !== annotationsSeqRef.current || getOpenSummary()?.projectRoot !== startedRoot) return;
      annotationsIdsRef.current = new Set(data.annotations.map((cur) => cur.id));
      setAnnotationsAvailable(true);
      setAnnotations(data.annotations);
      setAnnotationsOpenCount(data.openCount);
      setAnnotationsResolvedCount(data.resolvedCount);
      setAnnotationsHasLegacyNotes(data.hasLegacyNotes);
      setAnnotationsError(null);
    } catch (err: unknown) {
      if (!mountedRef.current || seq !== annotationsSeqRef.current || getOpenSummary()?.projectRoot !== startedRoot) return;
      if (
        err instanceof ApiError &&
        (err.code === "service-unreachable" || err.code === "bridge-unavailable" || err.code === "not-open")
      ) {
        setAnnotationsAvailable(false);
        setAnnotationsError(null);
        return;
      }
      setAnnotationsAvailable(true);
      setAnnotationsError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  const handleToggleAnnotationStatus = useCallback(
    async (item: RevisionAnnotationItem): Promise<void> => {
      if (isGlobalReadonly || annotationBusyId !== null) return;
      const startedRoot = getOpenSummary()?.projectRoot;
      if (!startedRoot) return;
      const seq = ++annotationsSeqRef.current;
      const mutationSeq = ++annotationMutationSeqRef.current;
      const nextStatus = item.status === "open" ? "resolved" : "open";
      annotationBusyIdRef.current = item.id;
      setAnnotationBusyId(item.id);
      setAnnotationActionError(null);
      try {
        const res = await reviewPeekClient.setAnnotationStatus({
          annotationId: item.id,
          status: nextStatus,
        });
        if (!mountedRef.current || seq !== annotationsSeqRef.current || getOpenSummary()?.projectRoot !== startedRoot) return;
        setAnnotationsOpenCount(res.openCount);
        setAnnotationsResolvedCount(res.resolvedCount);
        setAnnotationsHasLegacyNotes(res.hasLegacyNotes);
        setAnnotationsExpanded((prev) => prev ?? true);
        setAnnotations((prev) => {
          const updated = prev.some((cur) => cur.id === res.record.id)
            ? prev.map((cur) => (cur.id === res.record.id ? res.record : cur))
            : [res.record, ...prev];
          const nextList = !showResolvedAnnotationsRef.current
            ? updated.filter((cur) => cur.status === "open")
            : updated;
          annotationsIdsRef.current = new Set(nextList.map((cur) => cur.id));
          return nextList;
        });
        refreshShellStatus();
      } catch (err: unknown) {
        if (!mountedRef.current || seq !== annotationsSeqRef.current || getOpenSummary()?.projectRoot !== startedRoot) return;
        setAnnotationActionError(err instanceof Error ? err.message : String(err));
      } finally {
        if (mountedRef.current && mutationSeq === annotationMutationSeqRef.current && getOpenSummary()?.projectRoot === startedRoot) {
          annotationBusyIdRef.current = null;
          setAnnotationBusyId(null);
        }
      }
    },
    [isGlobalReadonly, annotationBusyId],
  );

  const loadAll = useCallback(async (preserveSelection = true, silent = false): Promise<void> => {
    const seq = ++loadSeqRef.current;
    resolvedSeqRef.current += 1;
    const startedRoot = getOpenSummary()?.projectRoot;
    if (!silent) {
      loadingRef.current = true;
      setLoading(true);
      setError(null);
    }
    try {
      const requestedResolvedLimit = loadedResolvedCountRef.current;
      const [queueSettled, handledSettled, externalSettled] = await Promise.allSettled([
        desktopClient.reviewQueue(),
        desktopClient.listProposals("handled"),
        requestedResolvedLimit > 20
          ? reviewPeekClient.getExternalQueue({ resolvedLimit: Math.min(MAX_RESOLVED_PAGE_LIMIT, requestedResolvedLimit) })
          : reviewPeekClient.getExternalQueue(),
      ]);
      if (!mountedRef.current || seq !== loadSeqRef.current || getOpenSummary()?.projectRoot !== startedRoot) return;

      let firstError: unknown = null;
      const pending = queueSettled.status === "fulfilled"
        ? (queueSettled.value?.proposals ?? [])
        : pendingProposalsRef.current;
      if (queueSettled.status === "fulfilled") {
        pendingProposalsRef.current = pending;
        setPendingProposals(pending);
      } else {
        firstError ??= queueSettled.reason;
      }

      const handled = handledSettled.status === "fulfilled"
        ? (handledSettled.value?.proposals ?? [])
        : handledProposalsRef.current;
      if (handledSettled.status === "fulfilled") {
        handledProposalsRef.current = handled;
        setHandledProposals(handled);
      } else {
        firstError ??= handledSettled.reason;
      }

      const extPending = externalSettled.status === "fulfilled"
        ? (externalSettled.value?.pendingBatches ?? [])
        : externalPendingBatchesRef.current;
      const extResolved = externalSettled.status === "fulfilled"
        ? (externalSettled.value?.resolvedBatches ?? [])
        : externalResolvedBatchesRef.current;
      if (externalSettled.status === "fulfilled") {
        const extValue = externalSettled.value;
        externalPendingBatchesRef.current = extPending;
        externalResolvedBatchesRef.current = extResolved;
        setExternalPendingBatches(extPending);
        setExternalResolvedBatches(extResolved);
        if (requestedResolvedLimit > 20) {
          loadedResolvedCountRef.current = Math.max(20, Math.min(MAX_RESOLVED_PAGE_LIMIT, extResolved.length));
        }
        setExternalBaselineStatus(extValue?.baselineStatus ?? null);
        setExternalResolvedTotalCount(
          typeof extValue?.resolvedTotalCount === "number" ? extValue.resolvedTotalCount : null,
        );
        setExternalResolvedHasMore(Boolean(extValue?.resolvedHasMore));
        setExternalArchivedCount(typeof extValue?.archivedCount === "number" ? extValue.archivedCount : 0);
      } else {
        firstError ??= externalSettled.reason;
      }

      if (firstError === null) {
        setError(null);
      } else if (!silent) {
        setError(
          firstError instanceof ApiError
            ? toErrorView(firstError)
            : {
                code: "unexpected-response",
                title: "读取队列失败",
                message: firstError instanceof Error ? firstError.message : String(firstError),
                advice: "请刷新重试",
              },
        );
      }

      // 后台预拉取队列条目的目标文件清单，保证未点开时分类筛选精确归类
      const allIds = [
        ...(queueSettled.status === "fulfilled" ? pending : []),
        ...(handledSettled.status === "fulfilled" ? handled : []),
      ].map((p) => p.id);
      if (allIds.length > 0) {
        void Promise.allSettled(
          allIds.slice(0, 20).map(async (id) => {
            const detail = await desktopClient.proposalDetail(id);
            return [id, detail.targetDiffs.map((td) => td.relPath)] as const;
          }),
        ).then((settled) => {
          if (!mountedRef.current || seq !== loadSeqRef.current || getOpenSummary()?.projectRoot !== startedRoot) return;
          const map: Record<string, string[]> = {};
          for (const entry of settled) {
            if (entry.status === "fulfilled") {
              const [id, paths] = entry.value;
              if (paths.length > 0) map[id] = paths;
            }
          }
          if (Object.keys(map).length > 0) {
            setRelPathsByProposal((prev) => ({ ...prev, ...map }));
          }
        });
      }
      if (queueSettled.status === "fulfilled") {
        setCheckedIds((prev) => {
          const alive = new Set(pending.map((p) => p.id));
          const next = new Set<string>();
          for (const id of prev) if (alive.has(id)) next.add(id);
          return next;
        });
      }
      setSelectedKey((prev) => {
        const alivePendingKeys = [
          ...extPending.map((b) => externalKey(b.batchId)),
          ...pending.map((p) => proposalKey(p.id)),
        ];
        const aliveHandledKeys = [
          ...extResolved.map((b) => externalKey(b.batchId)),
          ...handled.map((p) => proposalKey(p.id)),
        ];
        if (preserveSelection && prev && (alivePendingKeys.includes(prev) || aliveHandledKeys.includes(prev))) {
          return prev;
        }
        const initialRoute = resolveRoute();
        if (initialRoute.params.batch && extPending.some((b) => b.batchId === initialRoute.params.batch)) {
          return externalKey(initialRoute.params.batch);
        }
        if (initialRoute.params.proposal && pending.some((p) => p.id === initialRoute.params.proposal)) {
          return proposalKey(initialRoute.params.proposal);
        }
        return alivePendingKeys[0] ?? aliveHandledKeys[0] ?? null;
      });
    } catch (err: unknown) {
      if (!mountedRef.current || seq !== loadSeqRef.current) return;
      if (!silent) {
        setError(
          err instanceof ApiError
            ? toErrorView(err)
            : { code: "unexpected-response", title: "读取队列失败", message: String(err), advice: "请刷新重试" },
        );
      }
    } finally {
      if (!silent && mountedRef.current && seq === loadSeqRef.current && getOpenSummary()?.projectRoot === startedRoot) {
        loadingRef.current = false;
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    if (prevProjectRootRef.current === projectRoot) return;
    prevProjectRootRef.current = projectRoot;
    loadSeqRef.current += 1;
    resolvedSeqRef.current += 1;
    loadMoreSeqRef.current += 1;
    archiveSeqRef.current += 1;
    baselineInitSeqRef.current += 1;
    annotationMutationSeqRef.current += 1;
    batchBusyRef.current = null;
    setBatchBusy(null);
    setBatchProgress(null);
    setBatchResults(null);
    setBatchConfirm(null);
    setCheckedIds(new Set());
    setToolbarState(null);
    setExternalToolbarState(null);
    pendingProposalsRef.current = [];
    handledProposalsRef.current = [];
    externalPendingBatchesRef.current = [];
    externalResolvedBatchesRef.current = [];
    setPendingProposals([]);
    setHandledProposals([]);
    setExternalPendingBatches([]);
    setExternalResolvedBatches([]);
    setExternalBaselineStatus(null);
    setBaselineInitBusy(false);
    setBaselineInitError(null);
    setExternalResolvedTotalCount(null);
    setExternalResolvedHasMore(false);
    setExternalArchivedCount(0);
    loadedResolvedCountRef.current = 20;
    setLoadingMoreResolved(false);
    setArchivingResolved(false);
    setHandledActionNotice(null);
    setHandledActionError(null);
    setRelPathsByProposal({});
    setPeekRequest(null);
    setExternalPeekView("disk");
    setPeekData(null);
    setPeekHistory([]);
    setPeekError(null);
    setPeekLoading(false);
    lastAutoPeekKey.current = "";
    routeFocusApplied.current = "";
    setSelectedKey(null);
    setStayOnHandledKey(null);
    setCategoryFilter("all");
    setError(null);
    annotationsSeqRef.current += 1;
    annotationsIdsRef.current = new Set();
    setAnnotationsAvailable(false);
    setAnnotations([]);
    setAnnotationsOpenCount(0);
    setAnnotationsResolvedCount(0);
    setAnnotationsHasLegacyNotes(false);
    setAnnotationsError(null);
    setAnnotationActionError(null);
    annotationBusyIdRef.current = null;
    setAnnotationBusyId(null);
    setCopiedAnnotationId(null);
    setShowResolvedAnnotations(false);
    setAnnotationsExpanded(null);
    if (projectRoot) {
      loadingRef.current = true;
      setLoading(true);
      void loadAll(false);
      void loadAnnotations(false);
    } else {
      loadingRef.current = false;
      setLoading(false);
    }
  }, [projectRoot, loadAll, loadAnnotations]);

  useEffect(() => {
    if (getOpenSummary() === null) {
      loadingRef.current = false;
      setLoading(false);
      return;
    }
    void loadAll(false);
    void loadAnnotations(false);
  }, [loadAll, loadAnnotations]);

  // 窗口切回/重新可见时轻节流静默刷新队列与返修工单，创作者在外部 AI 推送批次后切回即见最新条目
  useEffect(() => {
    const triggerFocusRefresh = () => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      if (getOpenSummary() === null || loadingRef.current || batchBusyRef.current !== null) return;
      const now = Date.now();
      if (now - lastFocusRefreshAtRef.current < FOCUS_REFRESH_THROTTLE_MS) return;
      lastFocusRefreshAtRef.current = now;
      void loadAll(true, true);
      if (annotationBusyIdRef.current === null) {
        void loadAnnotations();
      }
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") triggerFocusRefresh();
    };
    window.addEventListener("focus", triggerFocusRefresh);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      window.removeEventListener("focus", triggerFocusRefresh);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [loadAll, loadAnnotations]);

  // 模块 2D & 2A：外部文件变更推送时在非加载/非批处理/非输入批注态静默刷新队列与返修工单，保留当前选中项。
  useEffect(() => {
    const onProjectFilesChanged = (rawEvent: Event): void => {
      const detail = (rawEvent as CustomEvent<ProjectFilesChangedEvent | undefined>).detail;
      const openRoot = getOpenSummary()?.projectRoot;
      if (!detail || !openRoot || !detail.projectRoot) return;
      if (normalizeProjectRootForCompare(detail.projectRoot) !== normalizeProjectRootForCompare(openRoot)) return;
      const queueRelevant = detail.categories.some(
        (cat) =>
          cat === "review-queue" ||
          cat === "baseline" ||
          cat === "content" ||
          cat === "config",
      );
      const annotationsRelevant =
        detail.categories.includes("annotations") || detail.categories.includes("review-queue");
      if (!queueRelevant && !annotationsRelevant) return;
      if (loadingRef.current || batchBusyRef.current !== null || isFocusInEditableControl()) return;
      if (queueRelevant) {
        void loadAll(true, true);
      }
      if (annotationsRelevant && annotationBusyIdRef.current === null) {
        void loadAnnotations();
      }
    };
    window.addEventListener(PROJECT_FILES_CHANGED_EVENT, onProjectFilesChanged);
    return () => {
      window.removeEventListener(PROJECT_FILES_CHANGED_EVENT, onProjectFilesChanged);
    };
  }, [loadAll, loadAnnotations]);

  // 路由深链：?proposal= 或 ?batch= 定位指定条目
  useEffect(() => {
    if (loading) return;
    const proposalParam = route.params.proposal;
    if (proposalParam) {
      const sig = `proposal:${proposalParam}`;
      if (routeFocusApplied.current !== sig) {
        if (pendingProposals.some((p) => p.id === proposalParam)) {
          setCategoryFilter("all");
          setQueueTab("pending");
          setSelectedKey(proposalKey(proposalParam));
          routeFocusApplied.current = sig;
        } else if (handledProposals.some((p) => p.id === proposalParam)) {
          setCategoryFilter("all");
          setQueueTab("handled");
          setSelectedKey(proposalKey(proposalParam));
          routeFocusApplied.current = sig;
        }
      }
    }
    const batchParam = route.params.batch;
    if (batchParam) {
      const sig = `batch:${batchParam}`;
      if (routeFocusApplied.current !== sig) {
        if (externalPendingBatches.some((b) => b.batchId === batchParam)) {
          setCategoryFilter("all");
          setQueueTab("pending");
          setSelectedKey(externalKey(batchParam));
          routeFocusApplied.current = sig;
        } else if (externalResolvedBatches.some((b) => b.batchId === batchParam)) {
          setCategoryFilter("all");
          setQueueTab("handled");
          setSelectedKey(externalKey(batchParam));
          routeFocusApplied.current = sig;
        }
      }
    }
  }, [loading, route.params.proposal, route.params.batch, pendingProposals, handledProposals, externalPendingBatches, externalResolvedBatches]);

  const handleInitBaseline = useCallback(async (): Promise<void> => {
    if (isGlobalReadonly || baselineInitBusy) return;
    const startedRoot = getOpenSummary()?.projectRoot;
    if (!startedRoot) return;
    const seq = ++baselineInitSeqRef.current;
    setBaselineInitBusy(true);
    setBaselineInitError(null);
    try {
      await reviewPeekClient.initBaselineExternal();
      if (!mountedRef.current || seq !== baselineInitSeqRef.current || getOpenSummary()?.projectRoot !== startedRoot) return;
      refreshShellStatus();
      await loadAll(true);
    } catch (err: unknown) {
      if (!mountedRef.current || seq !== baselineInitSeqRef.current || getOpenSummary()?.projectRoot !== startedRoot) return;
      setBaselineInitError(err instanceof Error ? err.message : String(err));
    } finally {
      if (mountedRef.current && seq === baselineInitSeqRef.current && getOpenSummary()?.projectRoot === startedRoot) {
        setBaselineInitBusy(false);
      }
    }
  }, [isGlobalReadonly, baselineInitBusy, loadAll]);

  const handleLoadMoreResolved = useCallback(async (): Promise<void> => {
    if (loadingMoreResolved || !externalResolvedHasMore) return;
    const startedRoot = getOpenSummary()?.projectRoot;
    if (!startedRoot) return;
    const offset = externalResolvedBatches.length;
    if (offset >= MAX_RESOLVED_PAGE_LIMIT) return;
    const pageLimit = Math.min(20, MAX_RESOLVED_PAGE_LIMIT - offset);
    const resolvedSeq = resolvedSeqRef.current;
    const loadMoreSeq = ++loadMoreSeqRef.current;
    setLoadingMoreResolved(true);
    setHandledActionError(null);
    try {
      const page = await reviewPeekClient.getExternalQueue({
        resolvedLimit: pageLimit,
        resolvedOffset: offset,
      });
      if (
        !mountedRef.current
        || resolvedSeq !== resolvedSeqRef.current
        || getOpenSummary()?.projectRoot !== startedRoot
      ) {
        return;
      }
      const pageItems = page.resolvedBatches ?? [];
      loadedResolvedCountRef.current = Math.max(
        loadedResolvedCountRef.current,
        20,
        Math.min(MAX_RESOLVED_PAGE_LIMIT, offset + pageItems.length),
      );
      setExternalResolvedBatches((prev) => {
        const seen = new Set(prev.map((b) => b.batchId));
        const extra = pageItems.filter((b) => !seen.has(b.batchId));
        const merged = [...prev, ...extra].slice(0, MAX_RESOLVED_PAGE_LIMIT);
        externalResolvedBatchesRef.current = merged;
        loadedResolvedCountRef.current = Math.max(20, Math.min(MAX_RESOLVED_PAGE_LIMIT, merged.length));
        return merged;
      });
      if (typeof page.resolvedTotalCount === "number") {
        setExternalResolvedTotalCount(page.resolvedTotalCount);
      }
      setExternalResolvedHasMore(Boolean(page.resolvedHasMore));
      if (typeof page.archivedCount === "number") {
        setExternalArchivedCount(page.archivedCount);
      }
    } catch (err: unknown) {
      if (
        !mountedRef.current
        || resolvedSeq !== resolvedSeqRef.current
        || getOpenSummary()?.projectRoot !== startedRoot
      ) {
        return;
      }
      setHandledActionError(err instanceof Error ? err.message : String(err));
    } finally {
      if (mountedRef.current && loadMoreSeq === loadMoreSeqRef.current && getOpenSummary()?.projectRoot === startedRoot) {
        setLoadingMoreResolved(false);
      }
    }
  }, [loadingMoreResolved, externalResolvedHasMore, externalResolvedBatches.length]);

  const handleArchiveOldResolved = useCallback(async (): Promise<void> => {
    if (isGlobalReadonly || archivingResolved) return;
    const startedRoot = getOpenSummary()?.projectRoot;
    if (!startedRoot) return;
    const seq = ++archiveSeqRef.current;
    resolvedSeqRef.current += 1;
    setArchivingResolved(true);
    setHandledActionNotice(null);
    setHandledActionError(null);
    try {
      const res = await reviewPeekClient.archiveExternal({ keepRecent: 20 });
      if (!mountedRef.current || seq !== archiveSeqRef.current || getOpenSummary()?.projectRoot !== startedRoot) return;
      resolvedSeqRef.current += 1;
      loadMoreSeqRef.current += 1;
      setLoadingMoreResolved(false);
      setHandledActionNotice(
        res.archivedCount > 0
          ? `已归档 ${res.archivedCount} 条历史记录`
          : "当前暂无可归档的旧记录",
      );
      loadedResolvedCountRef.current = 20;
      await loadAll(true);
    } catch (err: unknown) {
      if (!mountedRef.current || seq !== archiveSeqRef.current || getOpenSummary()?.projectRoot !== startedRoot) return;
      setHandledActionError(err instanceof Error ? err.message : String(err));
    } finally {
      if (mountedRef.current && seq === archiveSeqRef.current && getOpenSummary()?.projectRoot === startedRoot) {
        setArchivingResolved(false);
      }
    }
  }, [isGlobalReadonly, archivingResolved, loadAll]);

  // 拉取右栏「原内容速览」
  const effectivePeekView: ReviewPeekViewMode | undefined = peekRequest?.batchId ? externalPeekView : undefined;
  useEffect(() => {
    if (peekRequest === null || summary === null) {
      setPeekData(null);
      return;
    }
    let cancelled = false;
    setPeekLoading(true);
    setPeekError(null);
    void reviewPeekClient
      .peek({
        target: peekRequest.target,
        ...(peekRequest.batchId && peekRequest.relPath ? { path: peekRequest.relPath } : {}),
        ...(peekRequest.proposalId ? { proposalId: peekRequest.proposalId } : {}),
        ...(peekRequest.batchId ? { batchId: peekRequest.batchId } : {}),
        ...(effectivePeekView ? { view: effectivePeekView } : {}),
      })
      .then((res) => {
        if (!cancelled) setPeekData(res);
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setPeekData(null);
          setPeekError(err instanceof Error ? err.message : "无法读取原文");
        }
      })
      .finally(() => {
        if (!cancelled) setPeekLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [peekRequest, effectivePeekView, peekNonce, summary]);

  const openPeekTarget = useCallback(
    (targetKey: string, proposalId?: string, pushHistory = true, batchId?: string, relPath?: string) => {
      if (isPeekDrawerMode) {
        setQueueDrawerOpen(false);
        setPeekDrawerOpen(true);
      } else {
        setPeekCollapsed(false);
      }
      if (pushHistory && peekRequest !== null && (peekRequest.target !== targetKey || peekRequest.relPath !== relPath)) {
        setPeekHistory((prev) => [
          ...prev.slice(-14),
          {
            target: peekRequest.target,
            ...(peekRequest.relPath ? { relPath: peekRequest.relPath } : {}),
            ...(peekRequest.proposalId ? { proposalId: peekRequest.proposalId } : {}),
            ...(peekRequest.batchId ? { batchId: peekRequest.batchId } : {}),
            label: peekData?.title || "上一条内容",
          },
        ]);
      }
      setPeekRequest({
        target: targetKey,
        ...(relPath ? { relPath } : {}),
        ...(proposalId ? { proposalId } : {}),
        ...(batchId ? { batchId } : {}),
      });
    },
    [isPeekDrawerMode, peekRequest, peekData?.title],
  );

  const goBackPeek = useCallback(() => {
    setPeekHistory((prev) => {
      if (prev.length === 0) return prev;
      const last = prev[prev.length - 1]!;
      setPeekRequest({
        target: last.target,
        ...(last.relPath ? { relPath: last.relPath } : {}),
        ...(last.proposalId ? { proposalId: last.proposalId } : {}),
        ...(last.batchId ? { batchId: last.batchId } : {}),
      });
      return prev.slice(0, -1);
    });
  }, []);

  const handleDetailLoaded = useCallback((detail: ProposalDetail) => {
    const relPaths = detail.targetDiffs.map((td) => td.relPath);
    setRelPathsByProposal((prev) => ({ ...prev, [detail.record.id]: relPaths }));
    if (selectedProposalIdRef.current !== null && selectedProposalIdRef.current !== detail.record.id) {
      return;
    }
    const autoKey = `${detail.record.id}:${detail.record.version}`;
    if (lastAutoPeekKey.current !== autoKey) {
      lastAutoPeekKey.current = autoKey;
      const firstRel = relPaths[0];
      const nextTarget = firstRel ? guessPeekTargetFromRelPath(firstRel) : "doc:core";
      setPeekHistory([]);
      setPeekRequest({ target: nextTarget, proposalId: detail.record.id });
    }
  }, []);

  const activeEntries = useMemo<QueueEntry[]>(() => {
    const extList = queueTab === "pending" ? externalPendingBatches : externalResolvedBatches;
    const propList = queueTab === "pending" ? pendingProposals : handledProposals;
    return [
      ...extList.map((batch): QueueEntry => ({ kind: "external", key: externalKey(batch.batchId), batch })),
      ...propList.map((item): QueueEntry => ({ kind: "proposal", key: proposalKey(item.id), item })),
    ];
  }, [queueTab, externalPendingBatches, externalResolvedBatches, pendingProposals, handledProposals]);

  const categoriesForEntry = useCallback(
    (entry: QueueEntry): Set<Exclude<ReviewCategoryFilter, "all">> => {
      if (entry.kind === "external") {
        return categoriesForProposalDetail(
          entry.batch.files.map((f) => f.relPath),
          `${entry.batch.title} ${entry.batch.summary}`,
        );
      }
      const relPaths = relPathsByProposal[entry.item.id] ?? [];
      return categoriesForProposalDetail(relPaths, entry.item.newGoal, (entry.item.shotIds ?? []).length > 0);
    },
    [relPathsByProposal],
  );

  const filteredList = useMemo(() => {
    if (categoryFilter === "all") return activeEntries;
    return activeEntries.filter((entry) => categoriesForEntry(entry).has(categoryFilter));
  }, [activeEntries, categoryFilter, categoriesForEntry]);

  // 分类计数（用于 filter-chips 的数字，与原型一致）
  const categoryCounts = useMemo(() => {
    const counts = new Map<ReviewCategoryFilter, number>([["all", activeEntries.length]]);
    for (const opt of CATEGORY_OPTIONS) {
      if (opt.key === "all") continue;
      let n = 0;
      for (const entry of activeEntries) {
        if (categoriesForEntry(entry).has(opt.key)) n += 1;
      }
      counts.set(opt.key, n);
    }
    return counts;
  }, [activeEntries, categoriesForEntry]);

  const heldResolvedEntry = useMemo<QueueEntry | null>(() => {
    if (!stayOnHandledKey || selectedKey !== stayOnHandledKey || queueTab !== "pending") {
      return null;
    }
    const ext = externalResolvedBatches.find((b) => externalKey(b.batchId) === stayOnHandledKey);
    if (ext) return { kind: "external", key: externalKey(ext.batchId), batch: ext };
    const prop = handledProposals.find((p) => proposalKey(p.id) === stayOnHandledKey);
    if (prop) return { kind: "proposal", key: proposalKey(prop.id), item: prop };
    return null;
  }, [stayOnHandledKey, selectedKey, queueTab, externalResolvedBatches, handledProposals]);

  useEffect(() => {
    if (heldResolvedEntry !== null) return;
    if (filteredList.length === 0) {
      if (selectedKey !== null) setSelectedKey(null);
      return;
    }
    if (!selectedKey || !filteredList.some((entry) => entry.key === selectedKey)) {
      setSelectedKey(filteredList[0]!.key);
    }
  }, [filteredList, selectedKey, heldResolvedEntry]);

  const selectedEntry = filteredList.find((entry) => entry.key === selectedKey) ?? heldResolvedEntry ?? filteredList[0] ?? null;
  selectedProposalIdRef.current = selectedEntry?.kind === "proposal" ? selectedEntry.item.id : null;

  useEffect(() => {
    if (!loading && selectedEntry === null) {
      lastAutoPeekKey.current = "";
      setPeekHistory([]);
      setPeekRequest(null);
      setPeekData(null);
      setPeekError(null);
      setToolbarState(null);
      setExternalToolbarState(null);
    }
  }, [loading, selectedEntry]);

  // 选中外部推送批次时，自动同步右侧双视角速览（默认改后现稿 disk）并高亮被改字段
  useEffect(() => {
    if (selectedEntry?.kind !== "external") return;
    const batch = selectedEntry.batch;
    const autoKey = `external:${batch.batchId}:${batch.files.map((f) => f.currentSha256 ?? "").join(",")}`;
    if (lastAutoPeekKey.current !== autoKey) {
      lastAutoPeekKey.current = autoKey;
      const firstRel = batch.files[0]?.relPath;
      const nextTarget = firstRel ? guessPeekTargetFromRelPath(firstRel) : "doc:core";
      setExternalPeekView("disk");
      setPeekHistory([]);
      setPeekRequest({
        target: nextTarget,
        ...(firstRel ? { relPath: firstRel } : {}),
        batchId: batch.batchId,
      });
    }
  }, [selectedEntry]);

  const handleProposalHandled = useCallback(
    (info: ProposalHandledInfo) => {
      refreshShellStatus();
      setPeekNonce((n) => n + 1);
      if (info.outcome === "other") {
        void loadAll(true);
        return;
      }
      const currentKey = proposalKey(info.id);
      if (autoNext && queueTab === "pending") {
        const remaining = filteredList.filter((entry) => entry.key !== currentKey);
        const curIdx = filteredList.findIndex((entry) => entry.key === currentKey);
        const nextEntry =
          (curIdx >= 0 ? filteredList[curIdx + 1] : undefined)
          ?? remaining[0]
          ?? null;
        setSelectedKey(nextEntry ? nextEntry.key : null);
        selectedProposalIdRef.current = nextEntry?.kind === "proposal" ? nextEntry.item.id : null;
        setStayOnHandledKey(null);
        setAdoptSignal(0);
      } else if (queueTab === "pending") {
        setStayOnHandledKey(currentKey);
      }
      void loadAll(true);
    },
    [autoNext, queueTab, filteredList, loadAll],
  );

  const handleExternalUpdated = useCallback(
    (
      action: "kept" | "reverted" | "dismissed" | "annotated" | "partially-kept" | "realigned",
      info?: {
        batchId: string;
        batchResolved: boolean;
        annotation?: RevisionAnnotationItem;
        reopenedAnnotationIds?: string[];
      },
    ) => {
      refreshShellStatus();
      if (action === "annotated") {
        // 严守回归红线：提交批注只本地增量更新工单列表，绝不额外 refetch /api/review/external/queue
        if (info?.annotation) {
          const created = info.annotation;
          // 失效尚未返回的旧 loadAnnotations 响应，避免旧快照覆盖刚写入的工单与计数
          annotationsSeqRef.current += 1;
          setAnnotationsAvailable(true);
          setAnnotationsError(null);
          if (!annotationsIdsRef.current.has(created.id)) {
            const nextIds = new Set(annotationsIdsRef.current);
            nextIds.add(created.id);
            annotationsIdsRef.current = nextIds;
            setAnnotations((prev) => (prev.some((cur) => cur.id === created.id) ? prev : [...prev, created]));
            if (created.status === "open") {
              setAnnotationsOpenCount((count) => count + 1);
            } else {
              setAnnotationsResolvedCount((count) => count + 1);
            }
          }
        }
        return;
      }
      setPeekNonce((n) => n + 1);
      if (queueTab === "pending" && info?.batchResolved) {
        const currentKey = externalKey(info.batchId);
        if (autoNext) {
          const remaining = filteredList.filter((entry) => entry.key !== currentKey);
          const curIdx = filteredList.findIndex((entry) => entry.key === currentKey);
          const nextEntry =
            (curIdx >= 0 ? filteredList[curIdx + 1] : undefined)
            ?? remaining[0]
            ?? null;
          setSelectedKey(nextEntry ? nextEntry.key : null);
          setStayOnHandledKey(null);
          setAdoptExternalSignal(0);
        } else {
          setStayOnHandledKey(currentKey);
        }
      }
      void loadAll(true);
      void loadAnnotations();
    },
    [autoNext, queueTab, filteredList, loadAll, loadAnnotations],
  );

  const toggleChecked = useCallback((id: string) => {
    setCheckedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const visiblePendingIds = useMemo(
    () =>
      queueTab === "pending"
        ? filteredList.filter((e): e is Extract<QueueEntry, { kind: "proposal" }> => e.kind === "proposal").map((e) => e.item.id)
        : [],
    [queueTab, filteredList],
  );
  const allVisibleSelected = visiblePendingIds.length > 0 && visiblePendingIds.every((id) => checkedIds.has(id));

  const runBatchApplyPlan = useCallback(
    async (plan: BatchPlanItem[]) => {
      if (batchBusyRef.current !== null) return;
      const startedRoot = getOpenSummary()?.projectRoot;
      batchBusyRef.current = "apply";
      setBatchConfirm(null);
      setBatchBusy("apply");
      try {
        const results: Array<{ id: string; label: string; ok: boolean; text: string }> = [];
        for (let i = 0; i < plan.length; i += 1) {
          if (!mountedRef.current || getOpenSummary()?.projectRoot !== startedRoot) return;
          const entry = plan[i]!;
          const title = sanitizeForCreatorView(entry.detail?.record.requirements.newGoal ?? "文稿建议");
          setBatchProgress(`写入 ${i + 1} / ${plan.length}…`);
          if (entry.error || !entry.detail) {
            results.push({ id: entry.id, label: title, ok: false, text: entry.error ?? "读取详情失败" });
            continue;
          }
          if (entry.ids.length === 0) {
            results.push({ id: entry.id, label: title, ok: false, text: "未选改动，已跳过" });
            continue;
          }
          try {
            const applied = await applySelectedProposal(entry.detail, entry.ids);
            if (!mountedRef.current || getOpenSummary()?.projectRoot !== startedRoot) return;
            const count = applied.writeResult?.files.filter((f) => f.status === "written").length ?? entry.files.length;
            recordCompletion({ kind: "proposal", id: entry.id, ok: true, text: `已写入 ${count} 份` });
            results.push({ id: entry.id, label: title, ok: true, text: `已写入 ${count} 份` });
          } catch (err: unknown) {
            if (!mountedRef.current || getOpenSummary()?.projectRoot !== startedRoot) return;
            results.push({ id: entry.id, label: title, ok: false, text: err instanceof Error ? sanitizeForCreatorView(err.message) : "写入失败" });
          }
        }
        if (!mountedRef.current || getOpenSummary()?.projectRoot !== startedRoot) return;
        setBatchResults(results);
        setCheckedIds(new Set());
        refreshShellStatus();
        setPeekNonce((n) => n + 1);
        await loadAll(true);
      } finally {
        if (mountedRef.current && getOpenSummary()?.projectRoot === startedRoot && batchBusyRef.current === "apply") {
          batchBusyRef.current = null;
          setBatchBusy(null);
          setBatchProgress(null);
        }
      }
    },
    [loadAll],
  );

  const prepareBatchApply = useCallback(async () => {
    if (isGlobalReadonly) return;
    const ids = [...checkedIds];
    if (ids.length === 0 || batchBusyRef.current !== null) return;
    const startedRoot = getOpenSummary()?.projectRoot;
    batchBusyRef.current = "preflight";
    setBatchBusy("preflight");
    setBatchResults(null);
    const plan: BatchPlanItem[] = [];
    const fileCounts = new Map<string, number>();

    try {
      for (const id of ids) {
        if (!mountedRef.current || getOpenSummary()?.projectRoot !== startedRoot) return;
        try {
          const detail = await desktopClient.proposalDetail(id);
          if (!mountedRef.current || getOpenSummary()?.projectRoot !== startedRoot) return;
          const selected = currentProposalSelection(detail);
          const selIds = selected.length > 0 ? selected : detail.changes.map((c) => c.changeId);
          const files = [...new Set(detail.changes.filter((c) => selIds.includes(c.changeId)).map((c) => c.relPath))];
          for (const f of files) fileCounts.set(f, (fileCounts.get(f) ?? 0) + 1);
          plan.push({ id, detail, ids: selIds, files });
        } catch (err: unknown) {
          if (!mountedRef.current || getOpenSummary()?.projectRoot !== startedRoot) return;
          plan.push({ id, ids: [], files: [], error: err instanceof Error ? err.message : "读取详情失败" });
        }
      }
    } finally {
      if (mountedRef.current && getOpenSummary()?.projectRoot === startedRoot && batchBusyRef.current === "preflight") {
        batchBusyRef.current = null;
        setBatchBusy(null);
      }
    }

    if (!mountedRef.current || getOpenSummary()?.projectRoot !== startedRoot) return;
    const overlapFiles = [...fileCounts.entries()].filter(([, n]) => n > 1).map(([f]) => friendlyObjectLabelFromRelPath(f));
    if (overlapFiles.length > 0) {
      setBatchConfirm({ overlapFiles, plan });
      return;
    }
    await runBatchApplyPlan(plan);
  }, [checkedIds, isGlobalReadonly, runBatchApplyPlan]);

  const batchReject = useCallback(async () => {
    if (isGlobalReadonly) return;
    const ids = [...checkedIds];
    if (ids.length === 0 || batchBusyRef.current !== null) return;
    const startedRoot = getOpenSummary()?.projectRoot;
    batchBusyRef.current = "reject";
    setBatchBusy("reject");
    setBatchResults(null);
    try {
      const results: Array<{ id: string; label: string; ok: boolean; text: string }> = [];
      for (let i = 0; i < ids.length; i += 1) {
        if (!mountedRef.current || getOpenSummary()?.projectRoot !== startedRoot) return;
        const id = ids[i]!;
        const item = pendingProposals.find((p) => p.id === id);
        const label = sanitizeForCreatorView(item?.newGoal ?? "文稿建议");
        setBatchProgress(`拒绝 ${i + 1} / ${ids.length}…`);
        try {
          await desktopClient.rejectProposal(id);
          if (!mountedRef.current || getOpenSummary()?.projectRoot !== startedRoot) return;
          results.push({ id, label, ok: true, text: "已拒绝" });
        } catch (err: unknown) {
          if (!mountedRef.current || getOpenSummary()?.projectRoot !== startedRoot) return;
          results.push({ id, label, ok: false, text: err instanceof Error ? sanitizeForCreatorView(err.message) : "拒绝失败" });
        }
      }
      if (!mountedRef.current || getOpenSummary()?.projectRoot !== startedRoot) return;
      setBatchResults(results);
      setCheckedIds(new Set());
      refreshShellStatus();
      await loadAll(true);
    } finally {
      if (mountedRef.current && getOpenSummary()?.projectRoot === startedRoot && batchBusyRef.current === "reject") {
        batchBusyRef.current = null;
        setBatchBusy(null);
        setBatchProgress(null);
      }
    }
  }, [checkedIds, isGlobalReadonly, pendingProposals, loadAll]);

  if (summary === null) return <ReviewUnavailable />;

  const shotParam = route.params.shot;
  const totalPendingCount = pendingProposals.length + externalPendingBatches.length;
  const externalResolvedCountDisplay = externalResolvedTotalCount ?? externalResolvedBatches.length;
  const totalHandledCount = handledProposals.length + externalResolvedCountDisplay;
  const remainingResolvedCount = Math.max(0, externalResolvedCountDisplay - externalResolvedBatches.length);
  const showBaselineMissingGuide =
    externalBaselineStatus === "missing" &&
    externalPendingBatches.length === 0 &&
    !loading &&
    error === null;
  const isShotRedirectEmpty = Boolean(shotParam) && !loading && error === null && totalPendingCount === 0;

  const categoryOf = (entry: QueueEntry): ReviewCategoryFilter => {
    const cats = categoriesForEntry(entry);
    for (const opt of CATEGORY_OPTIONS) {
      if (opt.key !== "all" && cats.has(opt.key)) return opt.key;
    }
    return "script";
  };

  const batchMode = queueTab === "pending" && checkedIds.size > 0;
  const showSelectAll = !(
    queueTab === "pending" &&
    visiblePendingIds.length === 0 &&
    externalPendingBatches.length > 0
  );
  const isExternalSelected = selectedEntry?.kind === "external";
  const adoptLabel = batchMode ? `采用 (${checkedIds.size})` : isExternalSelected ? "全部保留" : "采用";
  const adoptDisabled = isGlobalReadonly
    ? true
    : batchMode
      ? batchBusy !== null
      : queueTab !== "pending" || selectedEntry === null
        ? true
        : isExternalSelected
          ? selectedEntry.batch.status === "resolved" || selectedEntry.batch.files.every((f) => f.resolution !== undefined) || Boolean(externalToolbarState?.busy)
          : toolbarState === null || !toolbarState.canApply;

  const adoptPrimary = () => {
    if (adoptDisabled || isGlobalReadonly) return;
    if (batchMode) {
      void prepareBatchApply();
      return;
    }
    if (isExternalSelected) {
      setAdoptExternalSignal((n) => n + 1);
      return;
    }
    setAdoptSignal((n) => n + 1);
  };

  const peekHeadIcon = (() => {
    const target = peekRequest?.target ?? "";
    if (target.startsWith("shot:")) {
      return <span className="shot-slate shot-slate--sm">{formatShotSlate(target.slice(5), peekData?.title)}</span>;
    }
    if (target.startsWith("entity:")) {
      return (
        <span className="doc-tile">
          <IconCast size={14} />
        </span>
      );
    }
    if (target.startsWith("group:")) {
      return (
        <span className="doc-tile">
          <IconShotList size={14} />
        </span>
      );
    }
    return (
      <span className="doc-tile">
        <IconScript size={14} />
      </span>
    );
  })();

  const touchedTag = isExternalSelected ? (
    <span className="peek-touched-tag" data-testid="review-peek-touched-tag">
      {externalPeekView === "baseline" ? "改前原句" : "当前改动"}
    </span>
  ) : (
    <span className="peek-touched-tag">本条拟改</span>
  );

  const queueVisible = isQueueDrawerMode ? queueDrawerOpen : !queueCollapsed;
  const peekVisible = isPeekDrawerMode ? peekDrawerOpen : !peekCollapsed;

  return (
    <section className="pg-review" aria-label="集中审核工作台" data-testid="review-page">
      <div className="ws-toolbar">
        <div className="ws-toolbar-left">
          <button
            ref={queueToggleBtnRef}
            type="button"
            className="btn btn-icon"
            aria-pressed={queueVisible}
            aria-label="展开或收起队列栏"
            title="展开或收起队列栏"
            onClick={() => {
              if (isQueueDrawerMode) {
                setQueueDrawerOpen((v) => {
                  const next = !v;
                  if (next && isPeekDrawerMode) setPeekDrawerOpen(false);
                  return next;
                });
              } else {
                setQueueCollapsed((v) => !v);
              }
            }}
            data-testid="review-toggle-queue"
          >
            <PanelLeft size={15} />
          </button>
          {showSelectAll && (
            <button
              type="button"
              className="btn btn-sm btn-soft"
              disabled={isGlobalReadonly || visiblePendingIds.length === 0}
              title={
                isGlobalReadonly
                  ? "只读模式不可勾选"
                  : visiblePendingIds.length === 0
                    ? "无可勾选项"
                    : undefined
              }
              onClick={() => {
                if (allVisibleSelected) setCheckedIds(new Set());
                else setCheckedIds(new Set(visiblePendingIds));
              }}
              data-testid="review-select-all"
            >
              {allVisibleSelected ? "取消全选" : "全选"}
            </button>
          )}
          {batchMode && (
            <div className="batch-bar" data-testid="review-batch-bar">
              <span className="batch-count" data-testid="review-pending-count">
                已选 {checkedIds.size}
              </span>
              <button
                type="button"
                className="btn btn-sm btn-danger-soft"
                disabled={isGlobalReadonly || batchBusy !== null}
                onClick={() => void batchReject()}
                data-testid="review-batch-reject"
              >
                拒绝
              </button>
              <button
                type="button"
                className="btn btn-sm btn-ghost"
                disabled={batchBusy !== null}
                onClick={() => setCheckedIds(new Set())}
                data-testid="review-batch-clear"
              >
                取消
              </button>
            </div>
          )}
        </div>
        <div className="ws-toolbar-right">
          <button
            type="button"
            className="toggle-pill"
            aria-pressed={autoNext}
            title="处理后自动下一条"
            onClick={() => {
              const next = !autoNext;
              setAutoNext(next);
              writeAutoNext(next);
              if (next) setStayOnHandledKey(null);
            }}
            data-testid="review-auto-next"
          >
            <span className="toggle-dot" aria-hidden="true" />
            <span>自动</span>
          </button>
          <button
            type="button"
            className="btn btn-icon"
            aria-label="刷新"
            title="刷新"
            disabled={loading}
            onClick={() => {
              setStayOnHandledKey(null);
              if (peekRequest !== null) setPeekNonce((n) => n + 1);
              void loadAll(true);
              void loadAnnotations();
            }}
            data-testid="review-refresh"
          >
            <RefreshCw size={15} />
          </button>
          <div className="ws-more" ref={moreMenuRef}>
            <button
              ref={moreMenuBtnRef}
              type="button"
              className="btn btn-icon"
              aria-label="更多"
              title="更多"
              aria-haspopup="menu"
              aria-expanded={moreMenuOpen}
              data-testid="review-more-menu"
              onClick={() => setMoreMenuOpen((v) => !v)}
            >
              <MoreHorizontal size={15} />
            </button>
            <div className="popover-menu popover-menu--wide" role="menu" aria-label="审核更多操作" hidden={!moreMenuOpen}>
              <button
                type="button"
                className="menu-item"
                role="menuitem"
                onClick={() => {
                  setMoreMenuOpen(false);
                  setStayOnHandledKey(null);
                  if (peekRequest !== null) setPeekNonce((n) => n + 1);
                  void loadAll(true);
                  void loadAnnotations();
                }}
              >
                <span>刷新列表</span>
              </button>
              <button
                type="button"
                className="menu-item"
                role="menuitem"
                aria-pressed={showTechFingerprint}
                data-testid="review-toggle-fingerprint"
                onClick={() => {
                  setShowTechFingerprint((v) => !v);
                  setMoreMenuOpen(false);
                }}
              >
                <span>显示正文指纹</span>
                <span className="menu-item__meta">{showTechFingerprint ? "开" : "关"}</span>
              </button>
            </div>
          </div>
          <button
            ref={peekToggleBtnRef}
            type="button"
            className="btn btn-icon"
            aria-pressed={peekVisible}
            aria-label="检查栏"
            title="检查栏"
            onClick={() => {
              if (isPeekDrawerMode) {
                setPeekDrawerOpen((v) => {
                  const next = !v;
                  if (next && isQueueDrawerMode) setQueueDrawerOpen(false);
                  return next;
                });
              } else {
                setPeekCollapsed((v) => !v);
              }
            }}
            data-testid="review-toggle-peek"
          >
            <PanelRight size={15} />
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={adoptDisabled}
            onClick={adoptPrimary}
            title={
              batchMode
                ? "采用已选提案"
                : isExternalSelected
                  ? "保留本批未处理改动"
                  : `采用已选 ${toolbarState?.checkedCount ?? 0} 处`
            }
            data-testid="review-adopt-primary"
          >
            <Check size={14} />
            <span data-testid="review-adopt-label">{adoptLabel}</span>
          </button>
        </div>
      </div>

      {annotationsAvailable && (
        <section
          className="ann-panel"
          aria-label="待返修工单"
          data-testid="review-annotations-panel"
        >
          {(() => {
            const isExpanded =
              annotationsExpanded ?? (annotationsOpenCount > 0 || showResolvedAnnotations || annotationsError !== null);
            return (
              <>
                <div className="ann-panel-bar">
                  <button
                    type="button"
                    className="ext-btn-outlined ann-panel-toggle"
                    aria-expanded={isExpanded}
                    onClick={() => setAnnotationsExpanded(!isExpanded)}
                    data-testid="review-annotations-toggle"
                  >
                    {isExpanded ? <ChevronDown size={13} aria-hidden="true" /> : <ChevronRight size={13} aria-hidden="true" />}
                    <span>待返修工单</span>
                    <span
                      className={cn("ann-count-badge", annotationsOpenCount > 0 && "ann-count-badge--active")}
                      data-testid="review-annotations-open-count"
                    >
                      {annotationsOpenCount}
                    </span>
                  </button>
                  <div className="ann-panel-controls">
                    <button
                      type="button"
                      className="ext-btn-outlined"
                      aria-pressed={showResolvedAnnotations}
                      onClick={() => {
                        const next = !showResolvedAnnotations;
                        setShowResolvedAnnotations(next);
                        if (next && !isExpanded) setAnnotationsExpanded(true);
                        void loadAnnotations(next);
                      }}
                      data-testid="review-annotations-toggle-resolved"
                    >
                      <CheckCircle2 size={12} aria-hidden="true" />
                      <span>
                        {showResolvedAnnotations
                          ? "隐藏已解决"
                          : annotationsResolvedCount > 0
                            ? `显示已解决 (${annotationsResolvedCount})`
                            : "显示已解决"}
                      </span>
                    </button>
                  </div>
                </div>

                {isExpanded && (
                  <div className="ann-panel-body" data-testid="review-annotations-body">
                    {annotationsError && (
                      <div className="ann-notice ann-notice--error" data-testid="review-annotations-error" role="alert">
                        <span>{sanitizeForCreatorView(annotationsError)}</span>
                      </div>
                    )}
                    {annotationActionError && (
                      <div className="ann-notice ann-notice--error" data-testid="review-annotations-action-error" role="alert">
                        <span>{sanitizeForCreatorView(annotationActionError)}</span>
                      </div>
                    )}
                    {annotationsHasLegacyNotes && (
                      <div className="ann-notice ann-notice--legacy" data-testid="review-annotations-legacy-hint">
                        <span>历史手写批注已保留在「待返修批注.md」文末。</span>
                      </div>
                    )}
                    {annotations.length === 0 ? (
                      <div className="ann-empty" data-testid="review-annotations-empty">
                        {showResolvedAnnotations ? "暂无返修工单" : "暂无未解决工单"}
                      </div>
                    ) : (
                      <ul className="ann-list" data-testid="review-annotations-list">
                        {annotations.map((item) => {
                          const targetLabel = friendlyObjectLabelFromRelPath(item.relPath);
                          const fieldLabel = item.fieldLabel ? sanitizeForCreatorView(item.fieldLabel) : "";
                          const busy = annotationBusyId === item.id;
                          return (
                            <li
                              key={item.id}
                              className={cn("ann-item", item.status === "resolved" && "ann-item--resolved")}
                              data-testid={`review-annotation-item-${item.id}`}
                            >
                              <div className="ann-item-main">
                                <span className="ann-id-badge" data-testid={`review-annotation-id-${item.id}`}>
                                  {item.id}
                                </span>
                                <span
                                  className={cn(
                                    "ann-status-pill",
                                    item.status === "open" ? "ann-status-pill--open" : "ann-status-pill--resolved",
                                  )}
                                  data-testid={`review-annotation-status-${item.id}`}
                                >
                                  {item.status === "open" ? "未解决" : "已解决"}
                                </span>
                                <UserText as="span" className="ann-target">
                                  {fieldLabel ? `${targetLabel} · ${fieldLabel}` : targetLabel}
                                </UserText>
                                <UserText as="span" className="ann-instruction">{sanitizeForCreatorView(item.instruction)}</UserText>
                              </div>
                              <div className="ann-item-actions">
                                <button
                                  type="button"
                                  className="ext-btn-outlined"
                                  onClick={() => {
                                    const startedRoot = getOpenSummary()?.projectRoot;
                                    void copyTextSafely(item.clipboardText).then((ok) => {
                                      if (!mountedRef.current || getOpenSummary()?.projectRoot !== startedRoot) return;
                                      if (ok) {
                                        setCopiedAnnotationId(item.id);
                                        setAnnotationActionError(null);
                                      } else {
                                        setCopiedAnnotationId(null);
                                        setAnnotationActionError("复制失败，请手动选中复制");
                                      }
                                    });
                                  }}
                                  data-testid={`review-annotation-copy-${item.id}`}
                                >
                                  <ClipboardCopy size={12} aria-hidden="true" />
                                  <span>{copiedAnnotationId === item.id ? "已复制" : "复制返修指令"}</span>
                                </button>
                                {item.status === "open" ? (
                                  <button
                                    type="button"
                                    className="ext-btn-outlined ext-btn-outlined--keep"
                                    disabled={isGlobalReadonly || annotationBusyId !== null}
                                    onClick={() => void handleToggleAnnotationStatus(item)}
                                    data-testid={`review-annotation-resolve-${item.id}`}
                                  >
                                    <Check size={12} aria-hidden="true" />
                                    <span>{busy ? "处理中…" : "标为已解决"}</span>
                                  </button>
                                ) : (
                                  <button
                                    type="button"
                                    className="ext-btn-outlined"
                                    disabled={isGlobalReadonly || annotationBusyId !== null}
                                    onClick={() => void handleToggleAnnotationStatus(item)}
                                    data-testid={`review-annotation-reopen-${item.id}`}
                                  >
                                    <RotateCcw size={12} aria-hidden="true" />
                                    <span>{busy ? "处理中…" : "重新打开"}</span>
                                  </button>
                                )}
                              </div>
                            </li>
                          );
                        })}
                      </ul>
                    )}
                  </div>
                )}
              </>
            );
          })()}
        </section>
      )}

      <div className="review-shell">
        <div
          className={cn("rail-backdrop", isQueueDrawerMode && queueDrawerOpen && "is-open")}
          onClick={() => setQueueDrawerOpen(false)}
          data-testid="review-rail-backdrop"
        />
        <div
          className={cn("peek-backdrop", isPeekDrawerMode && peekDrawerOpen && "is-open")}
          onClick={() => setPeekDrawerOpen(false)}
          data-testid="review-peek-backdrop"
        />

        {/* 1. 左栏：审核队列 */}
        <aside
          ref={queueRailRef}
          className={cn(
            "queue-rail",
            !isQueueDrawerMode && queueCollapsed && "is-collapsed-desktop",
            isQueueDrawerMode && queueDrawerOpen && "is-drawer-open",
          )}
          aria-label="审核队列"
          data-testid="review-queue-rail"
        >
          {(() => {
            const queueContent = (
              <>
          <div className="queue-top">
            {isQueueDrawerMode && (
              <div className="queue-drawer-head">
                <span className="queue-drawer-title">审核队列</span>
                <button
                  ref={queueCloseBtnRef}
                  type="button"
                  className="btn btn-icon-sm"
                  aria-label="关闭队列栏"
                  title="关闭队列栏"
                  onClick={() => setQueueDrawerOpen(false)}
                  data-testid="review-queue-drawer-close"
                >
                  <X size={14} aria-hidden />
                </button>
              </div>
            )}
            <div className="rail-head anchor-tabs anchor-tabs--queue" role="tablist" aria-label="队列状态">
              <button
                type="button"
                className="anchor-tab"
                role="tab"
                aria-selected={queueTab === "pending"}
                onClick={() => {
                  setStayOnHandledKey(null);
                  setQueueTab("pending");
                }}
                data-testid="review-queue-tab-pending"
              >
                <span>待审</span>
                <span className="anchor-tab-num">{totalPendingCount}</span>
              </button>
              <button
                type="button"
                className="anchor-tab"
                role="tab"
                aria-selected={queueTab === "handled"}
                onClick={() => {
                  setStayOnHandledKey(null);
                  setQueueTab("handled");
                }}
                data-testid="review-queue-tab-handled"
              >
                <span>已处理</span>
                <span className="anchor-tab-num">{totalHandledCount}</span>
              </button>
            </div>
            <div className="rail-filter-bar filter-chips" role="tablist" aria-label="按类别筛选">
              {CATEGORY_OPTIONS.map((opt) => {
                const count = categoryCounts.get(opt.key) ?? 0;
                if (opt.key !== "all" && count === 0 && categoryFilter !== opt.key) return null;
                return (
                  <button
                    key={opt.key}
                    type="button"
                    className="chip-tab"
                    role="tab"
                    aria-selected={categoryFilter === opt.key}
                    onClick={() => {
                      setStayOnHandledKey(null);
                      setCategoryFilter(opt.key);
                    }}
                    data-testid={`review-cat-${opt.key}`}
                  >
                    {opt.label} {count}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="queue-list" data-testid="review-queue-list">
            {queueTab === "handled" && (externalResolvedCountDisplay > 0 || externalArchivedCount > 0) && (
              <div className="handled-meta-bar" data-testid="review-handled-meta">
                <div className="handled-meta-row">
                  <span className="handled-meta-text" data-testid="review-handled-summary">
                    已处理 {externalResolvedCountDisplay} 条
                    {externalArchivedCount > 0 ? ` · 已归档 ${externalArchivedCount} 条` : ""}
                  </span>
                  {externalResolvedCountDisplay > 20 && !isGlobalReadonly && (
                    <button
                      type="button"
                      className="ext-btn-outlined"
                      disabled={archivingResolved}
                      onClick={() => void handleArchiveOldResolved()}
                      title="保留最新 20 条，将其余旧记录移入按月归档目录"
                      data-testid="review-archive-old-btn"
                    >
                      <Archive size={12} aria-hidden="true" />
                      <span>{archivingResolved ? "归档中…" : "归档旧记录"}</span>
                    </button>
                  )}
                </div>
                {handledActionNotice && (
                  <div className="handled-meta-notice" data-testid="review-handled-notice" role="status">
                    {handledActionNotice}
                  </div>
                )}
                {handledActionError && (
                  <div className="handled-meta-error" data-testid="review-handled-error" role="alert">
                    {sanitizeForCreatorView(handledActionError)}
                  </div>
                )}
              </div>
            )}
            {filteredList.length === 0 ? (
              <div className="queue-empty" data-testid="review-queue-empty">
                {loading
                  ? "加载中…"
                  : categoryFilter !== "all"
                    ? "当前分类暂无"
                    : queueTab === "pending"
                      ? "暂无待审"
                      : "暂无记录"}
              </div>
            ) : (
              filteredList.map((entry) => {
                const isSelected = selectedEntry?.key === entry.key;
                const cat = categoryOf(entry);
                if (entry.kind === "external") {
                  const batch = entry.batch;
                  const sanitizedBatchTitle = sanitizeForCreatorView(batch.title);
                  const firstRel = batch.files[0]?.relPath;
                  const stepLabel = firstRel ? friendlyStepNameFromRelPath(firstRel) : "外部推送";
                  const isCatchall = batch.source === "unpushed-catchall";
                  const hasIssues = batch.checks.verifyIssueCount > 0 || batch.checks.staleCount > 0;
                  return (
                    <div
                      key={entry.key}
                      className="queue-item"
                      data-active={isSelected ? "true" : "false"}
                      data-testid="review-external-item"
                    >
                      <button
                        type="button"
                        className="queue-item-btn"
                        aria-pressed={isSelected}
                        onClick={() => {
                          setStayOnHandledKey(null);
                          setSelectedKey(entry.key);
                          if (isQueueDrawerMode) setQueueDrawerOpen(false);
                        }}
                        data-testid={`review-external-toggle-${batch.batchId}`}
                      >
                        <div className="queue-item-top">
                          <span className="queue-kind-icon" aria-hidden="true">
                            {CATEGORY_ICON[cat] ?? <IconScript size={13} />}
                          </span>
                          {sanitizedBatchTitle ? (
                            <UserText as="span" className="queue-item-title">{sanitizedBatchTitle}</UserText>
                          ) : (
                            <span className="queue-item-title">外部修改批次</span>
                          )}
                        </div>
                        <div className="queue-item-sub">
                          <span className="loc-chips">
                            <span className="loc-chip">{stepLabel}</span>
                            <span className="loc-chip loc-chip--scene">{isCatchall ? "未推送" : "外部"}</span>
                          </span>
                          {queueTab === "handled" ? (
                            <span className="q-metric q-metric--done">已处理</span>
                          ) : (
                            <span className="q-metrics">
                              <span className="q-metric">{batch.files.length} 文件</span>
                              {hasIssues && <span className="queue-item-stat queue-item-stat--warn">待核对</span>}
                            </span>
                          )}
                        </div>
                      </button>
                    </div>
                  );
                }

                const item = entry.item;
                const sanitizedGoalTitle = sanitizeForCreatorView(item.newGoal);
                const cleanTitle = sanitizedGoalTitle || "文稿修改建议";
                const relPaths = relPathsByProposal[item.id] ?? [];
                const stepLabel = relPaths[0] ? friendlyStepNameFromRelPath(relPaths[0]) : "文稿修改";
                const conflict = item.flags.includes("write-conflict");
                return (
                  <div
                    key={entry.key}
                    className="queue-item"
                    data-active={isSelected ? "true" : "false"}
                    data-testid="review-proposal-item"
                  >
                    {queueTab === "pending" && (
                      <input
                        type="checkbox"
                        className="queue-check"
                        checked={checkedIds.has(item.id)}
                        disabled={isGlobalReadonly}
                        onChange={() => toggleChecked(item.id)}
                        aria-label={`选择 ${cleanTitle}`}
                        data-testid={`review-select-${item.id}`}
                      />
                    )}
                    <button
                      type="button"
                      className="queue-item-btn"
                      aria-pressed={isSelected}
                      onClick={() => {
                        setStayOnHandledKey(null);
                        setSelectedKey(entry.key);
                        if (isQueueDrawerMode) setQueueDrawerOpen(false);
                      }}
                      data-testid={`review-proposal-toggle-${item.id}`}
                    >
                      <div className="queue-item-top">
                        <span className="queue-kind-icon" aria-hidden="true">
                          {CATEGORY_ICON[cat] ?? <IconScript size={13} />}
                        </span>
                        {sanitizedGoalTitle ? (
                          <UserText as="span" className="queue-item-title">{sanitizedGoalTitle}</UserText>
                        ) : (
                          <span className="queue-item-title">文稿修改建议</span>
                        )}
                      </div>
                      <div className="queue-item-sub">
                        <span className="loc-chips">
                          <span className="loc-chip">{stepLabel}</span>
                        </span>
                        {conflict ? (
                          <span className="queue-item-stat queue-item-stat--warn">有冲突</span>
                        ) : queueTab === "handled" ? (
                          item.writeResultStatus === "written" ? (
                            item.rolledBack ? (
                              <span className="q-metric q-metric--del">已撤回</span>
                            ) : (
                              <span className="q-metric q-metric--done">已采用</span>
                            )
                          ) : item.status === "archived" ? (
                            <span className="q-metric q-metric--reject">已拒绝</span>
                          ) : (
                            <span className="q-metric q-metric--done">已采用</span>
                          )
                        ) : (
                          <span className="q-metrics">
                            <span className="q-metric" title={`原位修改 ${item.targetCount} 项`}>
                              ✎{item.targetCount}
                            </span>
                            {item.flags.includes("rebased") && <span className="q-metric">已重算</span>}
                            {item.status === "stale" && <span className="q-metric q-metric--del">已过期</span>}
                          </span>
                        )}
                      </div>
                    </button>
                  </div>
                );
              })
            )}
            {queueTab === "handled" && externalResolvedHasMore && externalResolvedBatches.length < MAX_RESOLVED_PAGE_LIMIT && (
              <div className="handled-load-more-wrap">
                <button
                  type="button"
                  className="ext-btn-outlined handled-load-more-btn"
                  disabled={loadingMoreResolved}
                  onClick={() => void handleLoadMoreResolved()}
                  data-testid="review-load-more-resolved"
                >
                  <ChevronDown size={13} aria-hidden="true" />
                  <span>
                    {loadingMoreResolved
                      ? "加载中…"
                      : `加载更多历史记录（剩余 ${remainingResolvedCount} 条）`}
                  </span>
                </button>
              </div>
            )}
          </div>
              </>
            );
            return isQueueDrawerMode && queueDrawerOpen ? (
              <FocusTrapDialog
                label="审核队列"
                onClose={() => setQueueDrawerOpen(false)}
                returnFocusRef={queueToggleBtnRef}
                className="contents"
              >
                {queueContent}
              </FocusTrapDialog>
            ) : queueContent;
          })()}
        </aside>

        {/* 2. 中区：结构化改动画布 */}
        <section className="review-stage" aria-label="改动审核区" data-testid="review-stage">
          {isGlobalReadonly && (
            <div className="diff-card stage-banner" data-testid="review-readonly-banner" role="status">
              <div className="diff-card-bar">
                <strong>只读模式：仅可查看，不可修改</strong>
              </div>
            </div>
          )}

          {batchProgress && (
            <div className="diff-card stage-banner" data-testid="review-batch-progress" role="status">
              <div className="diff-card-bar">
                <span>{batchProgress}</span>
              </div>
            </div>
          )}

          {batchResults !== null && (
            <div className="diff-card stage-banner" data-testid="review-batch-results">
              <div className="diff-card-bar">
                <strong>批量处理结果</strong>
                <button type="button" className="btn btn-icon-sm" aria-label="关闭批量结果" onClick={() => setBatchResults(null)}>
                  <X size={13} aria-hidden />
                </button>
              </div>
              <div className="stage-fields">
                {batchResults.map((res) => (
                  <p key={res.id} className="ws-muted" data-testid={`review-batch-result-${res.id}`}>
                    {res.ok ? "✓ " : "✕ "}
                    {res.label}：{res.text}
                  </p>
                ))}
              </div>
            </div>
          )}

          {error !== null && (
            <div className="diff-card" data-testid="review-error">
              <div className="diff-card-bar">
                <strong>{error.title}</strong>
                <button type="button" className="btn btn-sm btn-soft" onClick={() => void loadAll(true)}>
                  重试
                </button>
              </div>
              <div className="stage-fields">
                <p className="ws-muted">{sanitizeForCreatorView(error.message)}</p>
              </div>
            </div>
          )}

          {showBaselineMissingGuide && (
            <div className="diff-card stage-banner baseline-guide-card" data-testid="review-baseline-missing-banner" role="status">
              <div className="diff-card-bar">
                <div className="baseline-guide-copy">
                  <strong>尚未建立对照原稿</strong>
                  <span className="ws-muted">
                    建立对照原稿后，外部 AI 的每次改稿都会自动生成差异对比并支持一键撤销。
                  </span>
                </div>
                <button
                  type="button"
                  className="btn btn-sm btn-primary"
                  disabled={isGlobalReadonly || baselineInitBusy}
                  title={isGlobalReadonly ? "只读模式不可建立对照原稿" : "以当前磁盘正式文稿建立审阅对照原稿"}
                  onClick={() => void handleInitBaseline()}
                  data-testid="review-baseline-init-btn"
                >
                  <CheckCircle2 size={13} aria-hidden="true" />
                  <span>{baselineInitBusy ? "建立中…" : "立即建立对照原稿"}</span>
                </button>
              </div>
              {baselineInitError && (
                <div className="stage-fields">
                  <p className="ws-muted" data-testid="review-baseline-init-error" role="alert">
                    {sanitizeForCreatorView(baselineInitError)}
                  </p>
                </div>
              )}
            </div>
          )}

          {shotParam && totalPendingCount > 0 && (
            <div className="diff-card" data-testid="review-shot-notice">
              <div className="diff-card-bar">
                <span>画面选片请前往暗房</span>
                <button
                  type="button"
                  className="btn btn-sm btn-soft"
                  onClick={() => navigate("generation")}
                  data-testid="review-go-generation"
                >
                  去暗房
                </button>
              </div>
            </div>
          )}

          {isShotRedirectEmpty ? (
            <div className="stage-empty" data-testid="review-shot-redirect-empty">
              <div className="stage-empty-badge">
                <Check size={20} />
              </div>
              <h2 className="stage-empty-title">暂无待审文稿</h2>
              <p className="stage-empty-desc">
                画面候选请前往暗房选片
              </p>
              <div className="flex flex-wrap items-center justify-center gap-2">
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={() => navigate("generation")}
                  data-testid="review-go-generation"
                >
                  去暗房
                </button>
                {totalHandledCount > 0 && (
                  <button
                    type="button"
                    className="btn btn-soft"
                    onClick={() => {
                      setQueueTab("handled");
                      navigate("review");
                    }}
                  >
                    已处理（{totalHandledCount}）
                  </button>
                )}
              </div>
            </div>
          ) : selectedEntry?.kind === "external" ? (
            <ExternalReviewCard
              key={`${projectRoot ?? ""}::${selectedEntry.batch.batchId}`}
              batch={selectedEntry.batch}
              readOnly={queueTab === "handled" || selectedEntry.batch.status === "resolved" || isGlobalReadonly}
              writeModeReadOnly={isGlobalReadonly}
              adoptSignal={adoptExternalSignal}
              showTechFingerprint={showTechFingerprint}
              onToolbarState={setExternalToolbarState}
              onPeekTarget={(target, bId, relPath) => openPeekTarget(target, undefined, true, bId, relPath)}
              onBatchUpdated={handleExternalUpdated}
            />
          ) : selectedEntry?.kind === "proposal" ? (
            <ProposalReviewCard
              key={`${projectRoot ?? ""}::${selectedEntry.item.id}`}
              proposalId={selectedEntry.item.id}
              readOnly={queueTab === "handled" || isGlobalReadonly}
              writeModeReadOnly={isGlobalReadonly}
              allowRollback={queueTab === "handled" && !isGlobalReadonly}
              adoptSignal={adoptSignal}
              showTechFingerprint={showTechFingerprint}
              onToolbarState={setToolbarState}
              onHandled={handleProposalHandled}
              onIndexOutdated={() => {
                setPeekNonce((n) => n + 1);
                void loadAll(true);
              }}
              onPeekTarget={(target, propId) => openPeekTarget(target, propId)}
              onDetailLoaded={handleDetailLoaded}
            />
          ) : loading ? (
            <div className="stage-empty" data-testid="review-loading-stage">
              <div className="stage-empty-badge">
                <RefreshCw size={20} />
              </div>
              <h2 className="stage-empty-title">加载中…</h2>
            </div>
          ) : error !== null ? null : (
            <div className="stage-empty" data-testid="review-empty-stage">
              <div className="stage-empty-badge">
                <Check size={20} />
              </div>
              <h2 className="stage-empty-title">
                {activeEntries.length > 0 && categoryFilter !== "all"
                  ? "当前分类暂无"
                  : queueTab === "pending"
                    ? "暂无待审"
                    : "暂无记录"}
              </h2>
              {activeEntries.length > 0 && categoryFilter !== "all" ? (
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={() => setCategoryFilter("all")}
                  data-testid="review-reset-category"
                >
                  查看全部
                </button>
              ) : queueTab === "pending" && totalHandledCount > 0 ? (
                <button type="button" className="btn btn-soft" onClick={() => setQueueTab("handled")}>
                  已处理（{totalHandledCount}）
                </button>
              ) : null}
            </div>
          )}
        </section>

        {/* 3. 右栏：原内容速览（被本条提案修改的字段黄框标亮） */}
        <aside
          ref={peekPaneRef}
          hidden={isPeekDrawerMode && !peekDrawerOpen}
          className={cn(
            "peek-pane",
            !isPeekDrawerMode && peekCollapsed && "is-collapsed-desktop",
            isPeekDrawerMode && peekDrawerOpen && "is-drawer-open",
          )}
          aria-label="原内容速览"
          data-testid="review-peek-pane"
        >
          {(() => {
            const peekContent = (
              <>
          <div className="peek-head">
            <div className="peek-head-left">
              <button
                type="button"
                className="btn btn-icon-sm"
                hidden={peekHistory.length === 0}
                aria-label="返回上一个预览对象"
                title="返回上一个"
                onClick={goBackPeek}
                data-testid="review-peek-back"
              >
                <ChevronLeft size={14} />
              </button>
              <span className="peek-head-icon" aria-hidden="true">
                {peekHeadIcon}
              </span>
              <div className="peek-head-meta">
                <span className="peek-head-kicker">{peekData?.typeLabel ?? "原内容"}</span>
                <span className="peek-title" data-testid="review-peek-title">
                  {peekData?.title ?? "原内容速览"}
                </span>
              </div>
            </div>
            {isExternalSelected && (
              <div className="peek-view-toggle" role="group" aria-label="速览视角切换" data-testid="review-peek-view-toggle">
                <button
                  type="button"
                  className={cn("peek-view-btn", externalPeekView === "disk" && "is-active")}
                  aria-pressed={externalPeekView === "disk"}
                  onClick={() => setExternalPeekView("disk")}
                  data-testid="review-peek-view-disk"
                >
                  改后现稿
                </button>
                <button
                  type="button"
                  className={cn("peek-view-btn", externalPeekView === "baseline" && "is-active")}
                  aria-pressed={externalPeekView === "baseline"}
                  onClick={() => setExternalPeekView("baseline")}
                  data-testid="review-peek-view-baseline"
                >
                  改前原稿
                </button>
              </div>
            )}
            {isPeekDrawerMode && (
              <button
                ref={peekCloseBtnRef}
                type="button"
                className="btn btn-icon-sm"
                aria-label="关闭原内容速览"
                title="关闭原内容速览"
                onClick={() => setPeekDrawerOpen(false)}
                data-testid="review-peek-drawer-close"
              >
                <X size={14} aria-hidden />
              </button>
            )}
          </div>

          <div className="peek-body" data-testid="review-peek-body">
            {peekLoading ? (
              <div className="peek-prose-block" data-testid="review-peek-loading">
                加载中…
              </div>
            ) : peekError ? (
              <div className="peek-prose-block" data-testid="review-peek-error">
                {sanitizeForCreatorView(peekError)}
              </div>
            ) : peekData === null ? (
              <div className="peek-prose-block" data-testid="review-peek-empty">
                选择条目后对照原文
              </div>
            ) : isExternalSelected && externalPeekView === "baseline" && peekData.baselineMissing ? (
              <div className="peek-prose-block peek-baseline-empty" data-testid="review-peek-baseline-missing">
                {peekData.summary?.trim() || "本文件为本次新建，改前无原稿"}
              </div>
            ) : (
              <>
                {peekData.summary && <div className="peek-prose-block">{peekData.summary}</div>}
                {isExternalSelected && externalPeekView === "disk" && !peekData.exists && (
                  <div className="peek-deleted-guide" data-testid="review-peek-deleted-guide">
                    <span>该文稿当前已从磁盘移除，可切换查看改前对照原稿。</span>
                    <button
                      type="button"
                      className="ext-btn-outlined"
                      onClick={() => setExternalPeekView("baseline")}
                      data-testid="review-peek-switch-baseline-btn"
                    >
                      <RotateCcw size={12} aria-hidden="true" />
                      <span>查看改前原稿</span>
                    </button>
                  </div>
                )}

                {(peekData.sections ?? []).map((section, secIdx) => {
                  if (section.kind === "kv") {
                    const visibleRows = showTechFingerprint
                      ? section.rows
                      : section.rows.filter((row) => !isTechnicalFingerprintLabel(row.label));
                    if (visibleRows.length === 0) return null;
                    return (
                      <div key={secIdx} className="peek-section">
                        <div className="peek-section-label">
                          <span>{section.title ?? "字段"}</span>
                        </div>
                        <div className="peek-kv-list">
                          {visibleRows.map((row) => {
                            const touched = Boolean(row.touched);
                            return (
                              <div
                                key={row.key}
                                className={`peek-kv-item${touched ? " is-touched" : ""}`}
                                data-touched={touched ? "true" : "false"}
                              >
                                <span className="peek-kv-k">{row.label}</span>
                                <span className="peek-kv-v">
                                  {touched && <div className="peek-kv-head">{touchedTag}</div>}
                                  <span>{row.value}</span>
                                </span>
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    );
                  }
                  if (section.kind === "prose") {
                    const rawLines = section.lines ?? [];
                    const lines = showTechFingerprint
                      ? rawLines
                      : rawLines.filter((line) => !isTechnicalFingerprintLine(line.text));
                    const filteredText = showTechFingerprint
                      ? section.text
                      : section.text
                          .split("\n")
                          .filter((line) => !isTechnicalFingerprintLine(line))
                          .join("\n")
                          .trim();
                    if (rawLines.length > 0 && lines.length === 0) return null;
                    return (
                      <div key={secIdx} className="peek-section">
                        <div className="peek-section-label">
                          <span>{section.title ?? "原文"}</span>
                        </div>
                        {lines.length > 0 ? (
                          lines.map((line) => (
                            <div
                              key={line.lineNumber}
                              className={`peek-prose-block${line.touched ? " is-touched" : ""}`}
                              data-touched={line.touched ? "true" : "false"}
                            >
                              {line.touched && <div className="peek-prose-head">{touchedTag}</div>}
                              <div>{line.text || "\u00a0"}</div>
                            </div>
                          ))
                        ) : (
                          <div className="peek-prose-block">{filteredText || "暂无内容"}</div>
                        )}
                      </div>
                    );
                  }
                  if (section.kind === "shots") {
                    return (
                      <div key={secIdx} className="peek-section">
                        <div className="peek-section-label">
                          <span>{section.title ?? "镜头清单"}</span>
                        </div>
                        {section.items.map((shot) => {
                          const touched = Boolean(shot.touched);
                          return (
                            <button
                              key={shot.targetKey}
                              type="button"
                              className={`peek-shot-row${touched ? " is-touched" : ""}`}
                              data-touched={touched ? "true" : "false"}
                              onClick={() =>
                                openPeekTarget(
                                  shot.targetKey,
                                  selectedEntry?.kind === "proposal" ? selectedEntry.item.id : undefined,
                                  true,
                                  selectedEntry?.kind === "external" ? selectedEntry.batch.batchId : undefined,
                                )
                              }
                              data-testid={`review-peek-shot-${shot.targetKey}`}
                            >
                              <span className="shot-slate shot-slate--sm">{formatShotSlate(shot.targetKey, shot.displayName)}</span>
                              <span className="peek-shot-main">
                                {touched && <span className="peek-kv-head">{touchedTag}</span>}
                                <strong>{shot.displayName}</strong>
                                <span className="peek-shot-summary">{shot.summary ?? "查看原文"}</span>
                              </span>
                            </button>
                          );
                        })}
                      </div>
                    );
                  }
                  if (section.kind === "links") {
                    return (
                      <div key={secIdx} className="peek-section">
                        <div className="peek-section-label">
                          <span>{section.title ?? "关联内容"}</span>
                        </div>
                        <div className="peek-chips-wrap">
                          {section.items.map((lnk) => (
                            <button
                              key={`${lnk.targetKey}-${lnk.label}`}
                              type="button"
                              className="peek-btn"
                              data-peek-key={lnk.targetKey}
                              onClick={() =>
                                openPeekTarget(
                                  lnk.targetKey,
                                  selectedEntry?.kind === "proposal" ? selectedEntry.item.id : undefined,
                                  true,
                                  selectedEntry?.kind === "external" ? selectedEntry.batch.batchId : undefined,
                                )
                              }
                              data-testid={`review-peek-link-${lnk.targetKey}`}
                            >
                              <span>{lnk.label}</span>
                            </button>
                          ))}
                        </div>
                      </div>
                    );
                  }
                  return null;
                })}

                {(peekData.relatedTargets ?? []).length > 0 && (
                  <div className="peek-section" data-testid="review-peek-related">
                    <div className="peek-section-label">
                      <span>关联内容</span>
                    </div>
                    <div className="peek-chips-wrap">
                      {(peekData.relatedTargets ?? []).map((rel) => (
                        <button
                          key={rel.targetKey}
                          type="button"
                          className="peek-btn"
                          data-peek-key={rel.targetKey}
                          onClick={() =>
                            openPeekTarget(
                              rel.targetKey,
                              selectedEntry?.kind === "proposal" ? selectedEntry.item.id : undefined,
                              true,
                              selectedEntry?.kind === "external" ? selectedEntry.batch.batchId : undefined,
                            )
                          }
                          data-testid={`review-peek-rel-${rel.targetKey}`}
                        >
                          <span>{rel.label}</span>
                        </button>
                      ))}
                    </div>
                  </div>
                )}
              </>
            )}
          </div>
              </>
            );
            return isPeekDrawerMode && peekDrawerOpen ? (
              <FocusTrapDialog
                label="原内容速览"
                onClose={() => setPeekDrawerOpen(false)}
                returnFocusRef={peekToggleBtnRef}
                className="contents"
              >
                {peekContent}
              </FocusTrapDialog>
            ) : peekContent;
          })()}
        </aside>
      </div>
      {batchConfirm !== null && (
        <div
          className="wb-modal-backdrop"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) setBatchConfirm(null);
          }}
          role="presentation"
        >
          <FocusTrapDialog
            label="修改存在重叠"
            onClose={() => setBatchConfirm(null)}
            className="wb-dialog"
            testId="review-batch-confirm-dialog"
          >
            <div className="wb-dialog-head">
              <h2 className="wb-dialog-title">修改存在重叠</h2>
              <button
                type="button"
                className="btn btn-icon-sm"
                aria-label="关闭确认弹窗"
                onClick={() => setBatchConfirm(null)}
              >
                <X size={13} aria-hidden />
              </button>
            </div>
            <div className="wb-dialog-body">
              <p className="ws-muted">
                多项涉及同一内容（{batchConfirm.overlapFiles.join("、")}），顺序写入可能触发冲突。
              </p>
            </div>
            <div className="wb-dialog-foot">
              <button
                type="button"
                className="btn btn-sm btn-soft"
                onClick={() => setBatchConfirm(null)}
                data-testid="review-batch-confirm-cancel"
              >
                取消
              </button>
              <button
                type="button"
                className="btn btn-sm btn-primary"
                disabled={batchBusy !== null}
                onClick={() => void runBatchApplyPlan(batchConfirm.plan)}
                data-testid="review-batch-confirm-proceed"
              >
                继续写入
              </button>
            </div>
          </FocusTrapDialog>
        </div>
      )}
    </section>
  );
}
