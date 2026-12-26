import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  ArrowUpRight,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Columns2,
  Download,
  ExternalLink,
  Film,
  FolderInput,
  FolderOpen,
  Image as ImageIcon,
  Layers,
  Maximize2,
  MoreHorizontal,
  PanelLeft,
  PanelRight,
  Pause,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Settings,
  SkipBack,
  SkipForward,
  Upload,
  X,
} from "lucide-react";

import { FocusTrapDialog } from "../components/focus-trap-dialog.js";
import { GenerationExtensionSlot } from "../components/extensions/generation-extension-slot.js";
import { UserText } from "../components/user-text.js";
import {
  eventMatchesWorkspacePaths,
  isFocusInEditableControl,
  normalizeProjectRootForCompare,
  PROJECT_FILES_CHANGED_EVENT,
} from "../components/workspace/external-files-changed-banner.js";
import { ExternalHandoffButton } from "../components/workspace/external-handoff-button.js";
import { ApiError, desktopClient } from "../lib/api-client.js";
import {
  consumeGenerationHandoff,
  darkroomClient,
  readHashQueryParams,
  type GenerationHandoffHint,
  type PickingQueueEntry,
} from "../lib/darkroom-client.js";
import {
  batchItemObjectLabel,
  generationCategoryLabel,
  humanizeObjectId,
  isRealPlatformId,
  isRealPlatformTask,
  ledgerSummaryText,
  platformDisplayLabel,
  readableTaskStatus,
  resolveLedgerActualTotal,
  resolveLedgerEstimatedTotal,
  resolveLedgerRowEstimated,
  resolveLedgerSummaryEstimated,
} from "../lib/generation-display.js";
import { getDesktopBridge, type ProjectFilesChangedEvent } from "../lib/desktop.js";
import { hasOpenModalDialog, isImeComposing } from "../lib/keyboard-guards.js";
import { mediaFileUrl } from "../lib/media-files.js";
import { setSettingEntityHandoff } from "../lib/overview-generation-client.js";
import { referencesClient } from "../lib/references-client.js";
import { navigate } from "../lib/router.js";
import { getOpenSummary, subscribeOpenSummary } from "../lib/session-store.js";
import { refreshShellStatus, useWriteMode } from "../lib/shell-status.js";
import type { LedgerRow, LedgerSummary, LedgerView, TaskView } from "../lib/types.js";
import { useNarrowViewport } from "../lib/use-narrow-viewport.js";
import { canonicalShotIdOf, shotKeyOf } from "../lib/shot-label.js";
import { generationClient } from "../lib/use-task-center.js";
import { useSyncExternalStore } from "react";
import "./generation-darkroom.css";

function countOpenModalDialogs(): number {
  return document.querySelectorAll('[role="dialog"][aria-modal="true"], dialog[open]').length;
}

function readablePurposeLabel(purpose: string): string {
  switch (purpose) {
    case "foundation":
      return "基础定妆图";
    case "state":
      return "状态变体图";
    case "scene-foundation":
      return "场景基础图";
    case "angle":
      return "场景视角图";
    case "prop":
      return "道具定妆图";
    case "style":
      return "风格参考图";
    case "video":
      return "镜头视频";
    default: {
      const kf = purpose.match(/^keyframe-(\d+)$/iu);
      return kf ? `关键帧 ${kf[1]}` : purpose;
    }
  }
}

function isCandidateRejected(cand: { humanState: string; reviewStatusLabel: string }): boolean {
  return cand.humanState === "rejected" || cand.reviewStatusLabel.includes("不采用");
}

function resolveLedgerModeNoteText(ledger: LedgerView): string {
  if (ledger.costKind === "real") {
    return "以平台实扣为准";
  }
  if (ledger.costKind === "estimated") {
    return "按表估算，以平台实扣为准";
  }
  if (ledger.costKind === "mixed") {
    return "含实扣与模拟记录";
  }
  return "本地模拟（不扣费）";
}

function resolveTaskPlatformLabel(task: TaskView): string {
  const plat = task.platformReceipt?.platform ?? task.targetPlatform ?? task.generation?.item.platform;
  if (plat === "dreamina") return "即梦";
  if (isRealPlatformTask(task, plat === "libtv" ? "libtv" : "mock")) return "LibTV";
  return "本地模拟";
}

/** 带有回执或幂等键的真实付费平台中断任务允许在暗房重查远端状态并续传下载，防止沦为孤儿任务。 */
function isRecoverableInterruptedPaidTask(task: TaskView): boolean {
  const isInterrupted =
    task.lifecycleState === "interrupted" || Boolean(task.flags?.includes("interrupted"));
  if (!isInterrupted) return false;
  if (!isRealPlatformTask(task, "mock")) return false;
  return Boolean(
    task.platformReceipt?.platformTaskId
    || task.idempotencyKey
    || task.generation?.idempotencyKey,
  );
}

type TaskRetryActionKind = "none" | "retry-mock" | "retry-libtv-confirm" | "requote-dreamina";

function classifyTaskRetryAction(task: TaskView): TaskRetryActionKind {
  if (task.state !== "finished" || task.lifecycleState !== "failed") return "none";
  if (task.retriedByTaskId) return "none";
  if (task.flags?.includes("cancelled") || task.flags?.includes("abandoned")) return "none";
  if (task.failureClass === "local-save-failed" || task.failureClass === "remote-unknown") return "none";
  if (task.platformReceipt) {
    if (task.failureClass !== "remote-failed") return "none";
    const errCode = task.result && !task.result.ok ? task.result.error?.code : undefined;
    if (errCode && errCode !== "generation-payment-failed" && errCode !== "generation-remote-failed") {
      return "none";
    }
  }
  const platform = (
    task.platformReceipt?.platform
    ?? task.targetPlatform
    ?? task.generation?.item?.platform
    ?? ""
  ).trim().toLowerCase();
  if (platform === "dreamina") {
    return "requote-dreamina";
  }
  if (platform === "libtv" || (platform.length > 0 && platform !== "mock")) {
    return "retry-libtv-confirm";
  }
  return "retry-mock";
}

function formatRetryTaskParamsSummary(task: TaskView): string {
  const item = task.generation?.item;
  if (!item) return "默认";
  const parts: string[] = [];
  if (item.modeType) parts.push(item.modeType);
  if (item.aspect) parts.push(item.aspect);
  if (item.resolution) parts.push(item.resolution);
  if (item.duration) parts.push(item.duration);
  return parts.length > 0 ? parts.join(" · ") : "默认";
}

const SETTING_TASK_CATEGORIES = new Set(["character", "scene", "prop", "style", "setting"]);

function resolveTaskOriginStep(task: TaskView): { label: string; navigate: () => void } {
  const item = task.generation?.item;
  const category = item?.category;
  const objectId = item?.objectId;
  if (category === "keyframe" && objectId !== "library-freeform") {
    return {
      label: "去第 4 步",
      navigate: () => navigate("images", objectId ? { shot: objectId } : undefined),
    };
  }
  if (category === "video" && objectId !== "library-freeform") {
    return {
      label: "去第 5 步",
      navigate: () => navigate("videos", objectId ? { shot: objectId } : undefined),
    };
  }
  if (category && SETTING_TASK_CATEGORIES.has(category)) {
    return {
      label: "去第 2 步",
      navigate: () => {
        if (objectId) setSettingEntityHandoff(objectId);
        navigate("settings");
      },
    };
  }
  return {
    label: "去素材库",
    navigate: () => navigate("library"),
  };
}

function navigateToTaskOriginStep(task: TaskView): void {
  resolveTaskOriginStep(task).navigate();
}

type LeftMode = "pick" | "tasks";
type PickFilter = "all" | "setting" | "keyframe" | "video" | "selected";
type TaskFilter = "all" | "active" | "failed" | "finished";
type InspectorTab = "detail" | "ledger";
type LedgerScope = "rows" | "byShot" | "byType";

const FIVE_STAGE_LABELS = [
  { key: "authorize", label: "1. 授权", aliases: ["authorize", "prepare"] },
  { key: "submit-platform", label: "2. 提交", aliases: ["submit-platform", "submit"] },
  { key: "await-platform", label: "3. 生成", aliases: ["await-platform", "generate", "poll", "remote"] },
  { key: "download", label: "4. 下载", aliases: ["download"] },
  { key: "archive", label: "5. 归档", aliases: ["archive", "complete"] },
] as const;

type StageVisualStatus = "pending" | "running" | "done" | "failed" | "paused" | "uncertain";

function buildFiveStageProgress(task: TaskView): Array<{ key: string; label: string; status: StageVisualStatus; text: string }> {
  const stageMap = new Map((task.stages ?? []).map((s) => [s.name, s.status]));
  const isSucceeded = task.lifecycleState === "succeeded" || (task.state === "finished" && task.result?.ok === true);
  const isCancelled = task.flags?.includes("cancelled") || task.flags?.includes("abandoned") || task.lifecycleState === "cancelled" || task.lifecycleState === "abandoned";
  const isPaused = task.lifecycleState === "paused-for-auth" || task.lifecycleState === "paused-stale";
  const isUncertain = task.lifecycleState === "submission-uncertain";
  const isFailed = !isSucceeded && !isCancelled && !isPaused && !isUncertain && (task.lifecycleState === "failed" || (task.state === "finished" && task.result?.ok === false));
  const isNonRunningEnd = isFailed || isCancelled || task.state === "finished";

  const resolved: Array<{ key: string; label: string; status: StageVisualStatus; text: string }> = [];
  for (let idx = 0; idx < FIVE_STAGE_LABELS.length; idx += 1) {
    const def = FIVE_STAGE_LABELS[idx]!;
    let explicitStatus: "pending" | "running" | "done" | "failed" | undefined;
    for (const alias of def.aliases) {
      const hit = stageMap.get(alias);
      if (hit !== undefined) {
        explicitStatus = hit;
        break;
      }
    }

    let status: StageVisualStatus;
    if (explicitStatus !== undefined) {
      if (explicitStatus === "running") {
        // 暂停/失联/已结束或失败终态绝不能残留显示「进行中」
        if (isPaused) status = "paused";
        else if (isUncertain) status = "uncertain";
        else if (isSucceeded) status = "done";
        else if (isCancelled || isNonRunningEnd) status = isFailed || (!isSucceeded && !isCancelled) ? "failed" : "pending";
        else status = "running";
      } else {
        // 严格依据后端阶段自身 status（不借 platformReceipt 错标下游 download/submit 失败）
        status = explicitStatus;
      }
    } else if (isSucceeded) {
      status = "done";
    } else if (idx === 0) {
      status = "done";
    } else if (idx === 1 && isFailed && !task.platformReceipt && task.failureClass !== "local-save-failed") {
      status = "failed";
    } else if (idx === 3 && task.failureClass === "local-save-failed") {
      status = "failed";
    } else if (idx === 1 && isPaused) {
      status = "paused";
    } else if (idx === 2 && isUncertain) {
      status = "uncertain";
    } else {
      status = "pending";
    }

    const text = status === "done"
      ? "完成"
      : status === "running"
        ? "进行中"
        : status === "paused"
          ? "已暂停"
          : status === "uncertain"
            ? "待确认"
            : status === "failed"
              ? "异常"
              : "等待";
    resolved.push({ key: def.key, label: def.label, status, text });
  }
  return resolved;
}

function taskMatchesFilter(task: TaskView, filter: TaskFilter): boolean {
  if (filter === "all") return true;
  if (filter === "active") {
    return task.state === "queued"
      || task.state === "running"
      || task.lifecycleState === "paused-for-auth"
      || task.lifecycleState === "paused-stale"
      || task.lifecycleState === "submission-uncertain";
  }
  if (filter === "failed") {
    return task.lifecycleState === "failed"
      || (task.state === "finished" && task.result?.ok === false && !task.flags?.includes("cancelled") && !task.flags?.includes("abandoned"));
  }
  return task.state === "finished";
}

function taskStatusBadge(task: TaskView): { text: string; tone: "ok" | "warn" | "danger" | "running" } {
  const readable = readableTaskStatus(task);
  if (task.lifecycleState === "succeeded" || (task.state === "finished" && task.result?.ok === true)) {
    return { text: readable.label, tone: "ok" };
  }
  if (
    task.lifecycleState === "paused-for-auth"
    || task.lifecycleState === "paused-stale"
    || task.lifecycleState === "submission-uncertain"
    || task.flags?.includes("abandoned")
    || task.flags?.includes("cancelled")
  ) {
    return { text: readable.label, tone: "warn" };
  }
  if (task.state === "running" || task.state === "queued") {
    return { text: readable.label, tone: "running" };
  }
  return { text: readable.label, tone: "danger" };
}

function isPendingPickItem(item: PickingQueueEntry): boolean {
  return !item.allReady || item.upstreamChanged || item.needsPick;
}

function isSelectedPickItem(item: PickingQueueEntry): boolean {
  return (item.allReady || (item.hasSelection && !item.needsPick)) && !item.upstreamChanged;
}

function resolvePickHandoffEntry(
  queueItems: PickingQueueEntry[],
  hint: GenerationHandoffHint,
): PickingQueueEntry | null {
  if (queueItems.length === 0) return null;
  if (hint.entryKey) {
    const exactEntry = queueItems.find((item) => item.entryKey === hint.entryKey);
    if (exactEntry) return exactEntry;
  }
  const targetId = hint.settingId ?? hint.shotId;
  if (!targetId) return null;
  const normTarget = canonicalShotIdOf(targetId).toLowerCase();
  const matchesId = (item: PickingQueueEntry) => {
    const candidates = [item.shotId, item.objectId, item.settingId].filter((v): v is string => typeof v === "string" && v.length > 0);
    return candidates.some((id) => id === targetId || canonicalShotIdOf(id).toLowerCase() === normTarget);
  };
  const catFilter = hint.category;
  if (catFilter && catFilter !== "all" && catFilter !== "selected") {
    const exactCatHit = queueItems.find((item) => matchesId(item) && item.kindGroup === catFilter);
    if (exactCatHit) return exactCatHit;
  }
  return queueItems.find(matchesId) ?? null;
}

function isActionableGenerationTask(task: TaskView): boolean {
  return task.lifecycleState === "failed"
    || task.lifecycleState === "paused-for-auth"
    || task.lifecycleState === "paused-stale"
    || task.lifecycleState === "submission-uncertain"
    || (task.state === "finished" && task.result?.ok === false)
    || task.state === "running"
    || task.state === "queued";
}

function resolveTaskHandoffMatch(
  genTasks: TaskView[],
  hint: GenerationHandoffHint,
): TaskView | null {
  if (genTasks.length === 0) return null;
  if (hint.taskId) {
    const exactTask = genTasks.find((t) => t.id === hint.taskId);
    if (exactTask) return exactTask;
  }
  const targetId = hint.settingId ?? hint.shotId;
  if (!targetId) return null;
  const normTarget = canonicalShotIdOf(targetId).toLowerCase();
  const matchesObj = (task: TaskView) => {
    const rawObj = String(task.generation?.item?.objectId ?? "").trim();
    if (rawObj.length === 0) return false;
    return rawObj === targetId || canonicalShotIdOf(rawObj).toLowerCase() === normTarget;
  };
  return genTasks.find((t) => matchesObj(t) && isActionableGenerationTask(t))
    ?? genTasks.find(matchesObj)
    ?? null;
}

function resolveCandidateSrc(relativePath: string | undefined, projectRoot: string): string | null {
  if (!relativePath) return null;
  return mediaFileUrl(relativePath, projectRoot || undefined);
}

export function GenerationPage() {
  const summary = useSyncExternalStore(subscribeOpenSummary, getOpenSummary);
  const projectRoot = summary?.projectRoot ?? "";
  const rootRef = useRef(projectRoot);
  rootRef.current = projectRoot;
  const writeMode = useWriteMode();
  const isReadOnly = writeMode === "readonly";
  const summaryShots = useMemo(
    () => (summary === null ? [] : summary.scenes.flatMap((scene) => scene.groups.flatMap((group) => group.shots))),
    [summary],
  );

  const [leftMode, setLeftMode] = useState<LeftMode>("pick");
  const [pickFilter, setPickFilter] = useState<PickFilter>("all");
  const pickFilterRef = useRef<PickFilter>(pickFilter);
  pickFilterRef.current = pickFilter;
  const [taskFilter, setTaskFilter] = useState<TaskFilter>("all");
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>("detail");
  const [ledgerScope, setLedgerScope] = useState<LedgerScope>("rows");
  const [ledgerTypeFilter, setLedgerTypeFilter] = useState<"all" | "setting" | "keyframe" | "video">("all");
  const [compareMode, setCompareMode] = useState(false);
  const [showRejected, setShowRejected] = useState(false);
  // V5-P1：左栏 / 右栏折叠开关（原型 ws-toolbar 两端图标）。
  const isRailDrawerMode = useNarrowViewport(920);
  const isInspectorDrawerMode = useNarrowViewport(1120);
  const [railOpen, setRailOpen] = useState(true);
  const [inspectorOpen, setInspectorOpen] = useState(true);
  const [railDrawerOpen, setRailDrawerOpen] = useState(false);
  const [inspectorDrawerOpen, setInspectorDrawerOpen] = useState(false);
  const [collapsedPickGroups, setCollapsedPickGroups] = useState<Set<string>>(() => new Set());
  const [compareVideoSync, setCompareVideoSync] = useState(true);
  const [videoTimeSec, setVideoTimeSec] = useState(0);
  const [videoDurationSec, setVideoDurationSec] = useState(5);

  const [pickingItems, setPickingItems] = useState<PickingQueueEntry[]>([]);
  const [tasks, setTasks] = useState<TaskView[]>([]);
  const [ledger, setLedger] = useState<LedgerView | null>(null);
  const [ledgerLoading, setLedgerLoading] = useState(false);
  const [ledgerError, setLedgerError] = useState<string | null>(null);

  const [selectedEntryKey, setSelectedEntryKey] = useState<string | null>(null);
  const [selectedCandIndex, setSelectedCandIndex] = useState<number>(0);
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [videoPlaying, setVideoPlaying] = useState(false);

  const [loading, setLoading] = useState(true);
  const [actionBusy, setActionBusy] = useState(false);
  const [bannerError, setBannerError] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [bannerNotice, setBannerNotice] = useState<string | null>(null);
  const [exportedCsvPreview, setExportedCsvPreview] = useState<{ fileName: string; content: string } | null>(null);

  const [lightboxOpen, setLightboxOpen] = useState(false);

  const [defectDraftInput, setDefectDraftInput] = useState("");
  const [ingestOpen, setIngestOpen] = useState(false);
  const [ingestMode, setIngestMode] = useState<"batch" | "files">("batch");
  const [ingestDirPath, setIngestDirPath] = useState("");
  const [ingestCategory, setIngestCategory] = useState<"auto" | "character" | "scene" | "prop" | "style" | "transition">("auto");
  const [ingestEnableVariants, setIngestEnableVariants] = useState(true);
  const [ingestTarget, setIngestTarget] = useState("");
  const [ingestFilesList, setIngestFilesList] = useState<string[]>([]);
  const [ingestManualPathInput, setIngestManualPathInput] = useState("");
  const [ingestPlatform, setIngestPlatform] = useState("");
  const [ingestModel, setIngestModel] = useState("");
  const [ingestPrompt, setIngestPrompt] = useState("");
  const [ingestNote, setIngestNote] = useState("");
  const [ingestSkipDuplicates, setIngestSkipDuplicates] = useState(false);
  const [ingestError, setIngestError] = useState<string | null>(null);
  const [pendingRetryTask, setPendingRetryTask] = useState<TaskView | null>(null);

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const compareVideoRefs = useRef<Map<string, HTMLVideoElement>>(new Map());
  const pendingHandoffRef = useRef<GenerationHandoffHint | null>(null);
  const prevRootRef = useRef(projectRoot);
  const leftModeRef = useRef<LeftMode>(leftMode);
  leftModeRef.current = leftMode;
  const ingestOpenRef = useRef(ingestOpen);
  ingestOpenRef.current = ingestOpen;
  const lightboxOpenRef = useRef(lightboxOpen);
  lightboxOpenRef.current = lightboxOpen;
  const pendingRetryTaskRef = useRef<TaskView | null>(pendingRetryTask);
  pendingRetryTaskRef.current = pendingRetryTask;
  const loadSeqRef = useRef(0);
  const actionBusyRef = useRef(false);
  const silentRefreshInFlightRef = useRef<Promise<void> | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (prevRootRef.current === projectRoot) return;
    prevRootRef.current = projectRoot;
    pendingHandoffRef.current = null;
    leftModeRef.current = "pick";
    loadSeqRef.current += 1;
    actionBusyRef.current = false;
    silentRefreshInFlightRef.current = null;
    setLeftMode("pick");
    setPickFilter("all");
    setTaskFilter("all");
    setActionBusy(false);
    setVideoPlaying(false);
    setVideoTimeSec(0);
    setPickingItems([]);
    setTasks([]);
    setLedger(null);
    setLedgerError(null);
    setCompareMode(false);
    setShowRejected(false);
    setCollapsedPickGroups(new Set());
    setLightboxOpen(false);
    setIngestOpen(false);
    setPendingRetryTask(null);
    setIngestFilesList([]);
    setIngestDirPath("");
    setIngestCategory("auto");
    setIngestTarget("");
    setIngestManualPathInput("");
    setIngestPlatform("");
    setIngestModel("");
    setIngestPrompt("");
    setIngestNote("");
    setIngestSkipDuplicates(false);
    setIngestError(null);
    setDefectDraftInput("");
    setRailDrawerOpen(false);
    setInspectorDrawerOpen(false);
    setExportedCsvPreview(null);
    setSelectedEntryKey(null);
    setSelectedTaskId(null);
    setBannerError(null);
    setLoadError(null);
    setBannerNotice(null);
  }, [projectRoot]);

  const ensureHandoffEntryVisible = useCallback((hitEntry: PickingQueueEntry) => {
    const allRejected = hitEntry.candidates.length > 0 && hitEntry.candidates.every(isCandidateRejected);
    if (allRejected) {
      setShowRejected(true);
    }
    if (!isPendingPickItem(hitEntry) && isSelectedPickItem(hitEntry)) {
      setPickFilter("selected");
      return;
    }
    const currentFilter = pickFilterRef.current;
    if (currentFilter !== "all" && currentFilter !== hitEntry.kindGroup) {
      setPickFilter("all");
    }
  }, []);

  const loadWorkspaceData = useCallback(async (silent = false, options?: { coalesce?: boolean }) => {
    const shouldCoalesce = silent && Boolean(options?.coalesce);
    if (shouldCoalesce && silentRefreshInFlightRef.current) {
      return silentRefreshInFlightRef.current;
    }
    const run = (async () => {
      const activeRoot = rootRef.current;
      const seq = ++loadSeqRef.current;
      if (!silent) {
        setLoading(true);
        setLedgerLoading(true);
        setBannerError(null);
        setLoadError(null);
        setLedgerError(null);
      }
      const ledgerPromise = generationClient.ledger().then(
        (value) => {
          if (!mountedRef.current || seq !== loadSeqRef.current || rootRef.current !== activeRoot) return;
          setLedger(value);
          setLedgerError(null);
          setLedgerLoading(false);
        },
        (err: unknown) => {
          if (!mountedRef.current || seq !== loadSeqRef.current || rootRef.current !== activeRoot) return;
          setLedger(null);
          setLedgerError(err instanceof Error ? err.message : String(err));
          setLedgerLoading(false);
        },
      );
      try {
        const [queueOutcome, tasksOutcome] = await Promise.allSettled([
          darkroomClient.getGenerationPickingQueue(),
          referencesClient.listTasks(),
        ]);

        if (!mountedRef.current || seq !== loadSeqRef.current || rootRef.current !== activeRoot) return;
        const queueRejected = queueOutcome.status === "rejected" ? queueOutcome.reason : null;
        const tasksRejected = tasksOutcome.status === "rejected" ? tasksOutcome.reason : null;
        if (
          (queueRejected instanceof ApiError && queueRejected.code === "not-open")
          || (tasksRejected instanceof ApiError && tasksRejected.code === "not-open")
        ) {
          navigate("open");
          return;
        }

        const pendingHint = pendingHandoffRef.current;
        const effectiveHandoffTab = pendingHint?.tab ?? leftModeRef.current;
        let handoffPickKey: string | null = null;
        let handoffTaskId: string | null = null;
        const loadErrors: string[] = [];

        if (queueOutcome.status === "fulfilled") {
          const queueItems = queueOutcome.value?.items ?? [];
          setPickingItems(queueItems);
          if (pendingHint && effectiveHandoffTab !== "tasks") {
            const hitEntry = resolvePickHandoffEntry(queueItems, pendingHint);
            if (hitEntry !== null) {
              handoffPickKey = hitEntry.entryKey;
              ensureHandoffEntryVisible(hitEntry);
              pendingHint.entryKey = undefined;
              pendingHint.shotId = undefined;
              pendingHint.settingId = undefined;
            }
          }
          setSelectedEntryKey((prev) => {
            if (handoffPickKey !== null) return handoffPickKey;
            if (prev && queueItems.some((item) => item.entryKey === prev)) return prev;
            return queueItems[0]?.entryKey ?? null;
          });
        } else {
          loadErrors.push(`选片队列读取失败：${queueRejected instanceof Error ? queueRejected.message : String(queueRejected)}`);
        }

        if (tasksOutcome.status === "fulfilled") {
          const tasksRes = tasksOutcome.value;
          const genTasks = (Array.isArray(tasksRes) ? tasksRes : (tasksRes.tasks ?? []))
            .filter((t) => t.type === "generation")
            .sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0));
          setTasks(genTasks);
          if (pendingHint && effectiveHandoffTab === "tasks") {
            const hitTask = resolveTaskHandoffMatch(genTasks, pendingHint);
            if (hitTask !== null) {
              handoffTaskId = hitTask.id;
              pendingHint.taskId = undefined;
              pendingHint.entryKey = undefined;
              pendingHint.shotId = undefined;
              pendingHint.settingId = undefined;
            }
          }
          setSelectedTaskId((prev) => {
            if (handoffTaskId !== null) return handoffTaskId;
            if (prev && genTasks.some((t) => t.id === prev)) return prev;
            return genTasks[0]?.id ?? null;
          });
        } else {
          loadErrors.push(`任务列表读取失败：${tasksRejected instanceof Error ? tasksRejected.message : String(tasksRejected)}`);
        }

        if (loadErrors.length > 0) {
          setLoadError(loadErrors.join("；"));
        } else {
          setLoadError(null);
        }
      } catch (caught: unknown) {
        if (!mountedRef.current || seq !== loadSeqRef.current || rootRef.current !== activeRoot) return;
        if (caught instanceof ApiError && caught.code === "not-open") {
          navigate("open");
          return;
        }
        setLoadError(caught instanceof Error ? caught.message : String(caught));
      } finally {
        if (mountedRef.current && seq === loadSeqRef.current && rootRef.current === activeRoot) setLoading(false);
      }
      await ledgerPromise;
    })();
    if (shouldCoalesce) {
      silentRefreshInFlightRef.current = run;
      void run.finally(() => {
        if (silentRefreshInFlightRef.current === run) {
          silentRefreshInFlightRef.current = null;
        }
      });
    }
    return run;
  }, [ensureHandoffEntryVisible]);

  // Read transient handoff or hash params on mount and store across async loads
  useEffect(() => {
    const handoff = consumeGenerationHandoff();
    const query = readHashQueryParams();
    const qTab = handoff?.tab ?? (query.get("tab") === "tasks" ? "tasks" : query.get("tab") === "pick" ? "pick" : undefined);
    const rawCat = handoff?.category ?? (query.get("category") as PickFilter | null) ?? undefined;
    const qCategory = rawCat && ["all", "setting", "keyframe", "video", "selected"].includes(rawCat) ? rawCat : undefined;
    const qShot = handoff?.shotId ?? query.get("shot") ?? undefined;
    const qSetting = handoff?.settingId ?? query.get("setting") ?? undefined;
    const qTaskId = handoff?.taskId ?? query.get("taskId") ?? undefined;
    const qEntryKey = handoff?.entryKey ?? query.get("entryKey") ?? undefined;
    if (qTab || qCategory || qShot || qSetting || qTaskId || qEntryKey) {
      pendingHandoffRef.current = {
        ...(qTab ? { tab: qTab } : {}),
        ...(qCategory ? { category: qCategory } : {}),
        ...(qShot ? { shotId: qShot } : {}),
        ...(qSetting ? { settingId: qSetting } : {}),
        ...(qTaskId ? { taskId: qTaskId } : {}),
        ...(qEntryKey ? { entryKey: qEntryKey } : {}),
      };
    }
    if (qTab) setLeftMode(qTab);
    if (qCategory) setPickFilter(qCategory);
    void loadWorkspaceData(false);
  }, [loadWorkspaceData, projectRoot]);

  // Apply persisted handoff once pickingItems or tasks finish loading asynchronously
  useEffect(() => {
    const hint = pendingHandoffRef.current;
    if (!hint) return;
    const targetTab = hint.tab ?? leftMode;
    if (targetTab === "tasks") {
      if (hint.taskId || hint.settingId || hint.shotId) {
        const hitTask = resolveTaskHandoffMatch(tasks, hint);
        if (hitTask !== null) {
          setSelectedTaskId(hitTask.id);
          hint.taskId = undefined;
          hint.entryKey = undefined;
          hint.shotId = undefined;
          hint.settingId = undefined;
        }
      }
      return;
    }
    if (hint.entryKey || hint.settingId || hint.shotId) {
      const hitEntry = resolvePickHandoffEntry(pickingItems, hint);
      if (hitEntry !== null) {
        ensureHandoffEntryVisible(hitEntry);
        setSelectedEntryKey(hitEntry.entryKey);
        hint.entryKey = undefined;
        hint.shotId = undefined;
        hint.settingId = undefined;
      }
    }
  }, [pickingItems, tasks, leftMode, ensureHandoffEntryVisible]);

  // Poll lightweight /api/tasks via chained setTimeout while generation tasks are running
  const hasRunningTasks = useMemo(
    () => tasks.some((t) => t.state === "queued" || t.state === "running"),
    [tasks],
  );
  const activeTaskIdsRef = useRef<string[]>([]);
  activeTaskIdsRef.current = useMemo(
    () => tasks.filter((t) => t.state === "queued" || t.state === "running").map((t) => t.id),
    [tasks],
  );
  useEffect(() => {
    if (!hasRunningTasks) return;
    let cancelled = false;
    let timerId: ReturnType<typeof setTimeout> | null = null;
    let pollInFlight = false;

    const scheduleNext = () => {
      if (cancelled) return;
      timerId = setTimeout(() => {
        void tick();
      }, 1500);
    };

    const tick = async () => {
      if (cancelled) return;
      if (typeof document !== "undefined" && document.visibilityState === "hidden") {
        scheduleNext();
        return;
      }
      if (pollInFlight) {
        scheduleNext();
        return;
      }
      pollInFlight = true;
      const activeRoot = rootRef.current;
      const seqSnapshot = loadSeqRef.current;
      try {
        const res = await referencesClient.listTasks();
        if (cancelled || rootRef.current !== activeRoot || seqSnapshot !== loadSeqRef.current) return;
        const genTasks = (Array.isArray(res) ? res : (res.tasks ?? []))
          .filter((t) => t.type === "generation")
          .sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0));
        const prevActiveIds = activeTaskIdsRef.current;
        const stillActiveIds = new Set(
          genTasks.filter((t) => t.state === "queued" || t.state === "running").map((t) => t.id),
        );
        const anyFinished = prevActiveIds.some((id) => !stillActiveIds.has(id));
        setTasks(genTasks);
        if (anyFinished) {
          void loadWorkspaceData(true);
          void refreshShellStatus();
        }
      } catch (caught: unknown) {
        if (!cancelled && rootRef.current === activeRoot && caught instanceof ApiError && caught.code === "not-open") {
          navigate("open");
          return;
        }
      } finally {
        pollInFlight = false;
        if (!cancelled) {
          scheduleNext();
        }
      }
    };

    scheduleNext();
    return () => {
      cancelled = true;
      if (timerId !== null) clearTimeout(timerId);
    };
  }, [hasRunningTasks, loadWorkspaceData]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onProjectFilesChanged = (rawEvent: Event): void => {
      const detail = (rawEvent as CustomEvent<ProjectFilesChangedEvent | undefined>).detail;
      const currentRoot = rootRef.current;
      if (!detail || !currentRoot || !detail.projectRoot) return;
      if (normalizeProjectRootForCompare(detail.projectRoot) !== normalizeProjectRootForCompare(currentRoot)) {
        return;
      }
      if (
        !eventMatchesWorkspacePaths(detail, {
          categories: ["media"],
          exactRelPaths: [".cranefilm/dreamina-bindings.json"],
        })
      ) {
        return;
      }
      if (
        ingestOpenRef.current ||
        lightboxOpenRef.current ||
        pendingRetryTaskRef.current !== null ||
        actionBusyRef.current ||
        hasOpenModalDialog() ||
        isFocusInEditableControl()
      ) {
        return;
      }
      void loadWorkspaceData(true, { coalesce: true });
    };
    window.addEventListener(PROJECT_FILES_CHANGED_EVENT, onProjectFilesChanged);
    return () => {
      window.removeEventListener(PROJECT_FILES_CHANGED_EVENT, onProjectFilesChanged);
    };
  }, [loadWorkspaceData]);

  const objectLabelLookup = useMemo(() => {
    const map = new Map<string, string>();
    for (const s of summaryShots) {
      const label = s.displayName?.trim() || shotKeyOf(s.shotId);
      map.set(s.shotId, label);
      map.set(s.shotId.toLowerCase(), label);
    }
    for (const entry of pickingItems) {
      const label = entry.displayName?.trim() || entry.objectLabel?.trim();
      if (label) {
        map.set(entry.objectId, label);
        map.set(entry.objectId.toLowerCase(), label);
      }
    }
    return map;
  }, [summaryShots, pickingItems]);

  const totalRejectedCandidates = useMemo(
    () => pickingItems.reduce((sum, entry) => sum + entry.candidates.filter(isCandidateRejected).length, 0),
    [pickingItems],
  );

  const visiblePickingBase = useMemo(
    () =>
      showRejected
        ? pickingItems
        : pickingItems.filter(
            (item) => item.candidates.length === 0 || item.candidates.some((cand) => !isCandidateRejected(cand)),
          ),
    [pickingItems, showRejected],
  );

  const filteredPickingItems = useMemo(() => {
    if (pickFilter === "all") return visiblePickingBase.filter(isPendingPickItem);
    if (pickFilter === "selected") {
      return visiblePickingBase.filter(isSelectedPickItem);
    }
    return visiblePickingBase.filter((item) => item.kindGroup === pickFilter && isPendingPickItem(item));
  }, [visiblePickingBase, pickFilter]);

  const selectedEntry = useMemo(
    () => filteredPickingItems.find((item) => item.entryKey === selectedEntryKey)
      ?? filteredPickingItems[0]
      ?? null,
    [filteredPickingItems, selectedEntryKey],
  );

  const visibleCandidates = useMemo(() => {
    if (!selectedEntry) return [];
    if (showRejected) return selectedEntry.candidates;
    return selectedEntry.candidates.filter((cand) => !isCandidateRejected(cand));
  }, [selectedEntry, showRejected]);

  useEffect(() => {
    if (!selectedEntry) {
      setSelectedCandIndex(0);
      return;
    }
    const primaryIdx = visibleCandidates.findIndex((c) => c.primary || c.selected);
    setSelectedCandIndex(primaryIdx >= 0 ? primaryIdx : 0);
    setVideoDurationSec(selectedEntry.durationSec && selectedEntry.durationSec > 0 ? selectedEntry.durationSec : 5);
  }, [selectedEntry?.entryKey, showRejected]);

  const activeCandidate = visibleCandidates[selectedCandIndex] ?? visibleCandidates[0] ?? null;
  const activeCandKey = activeCandidate ? `${activeCandidate.version}-${activeCandidate.candidate}` : null;
  const activeCandidateKey = selectedEntry && activeCandidate ? `${selectedEntry.entryKey}::${activeCandKey}` : null;
  const activeCandidateKeyRef = useRef<string | null>(activeCandidateKey);
  activeCandidateKeyRef.current = activeCandidateKey;

  const pauseStageVideos = useCallback(() => {
    try {
      videoRef.current?.pause?.();
    } catch {
      // ignore headless media pause errors
    }
    for (const el of compareVideoRefs.current.values()) {
      try {
        el.pause?.();
      } catch {
        // ignore headless media pause errors
      }
    }
    setVideoPlaying(false);
  }, []);

  useEffect(() => {
    pauseStageVideos();
    setVideoTimeSec(0);
  }, [selectedEntry?.entryKey, activeCandKey, showRejected, compareMode, pauseStageVideos]);

  useEffect(() => {
    setDefectDraftInput("");
  }, [selectedEntry?.entryKey, activeCandKey, showRejected]);

  useEffect(() => {
    if (visibleCandidates.length === 0) {
      if (selectedCandIndex !== 0) setSelectedCandIndex(0);
    } else if (selectedCandIndex >= visibleCandidates.length) {
      setSelectedCandIndex(visibleCandidates.length - 1);
    }
  }, [visibleCandidates.length, selectedCandIndex]);

  const filteredTasks = useMemo(
    () => tasks.filter((task) => taskMatchesFilter(task, taskFilter)),
    [tasks, taskFilter],
  );

  const selectedTask = useMemo(
    () => filteredTasks.find((t) => t.id === selectedTaskId)
      ?? filteredTasks[0]
      ?? null,
    [filteredTasks, selectedTaskId],
  );

  const openLightbox = useCallback(() => {
    pauseStageVideos();
    setLightboxOpen(true);
  }, [pauseStageVideos]);

  // 自动清理僵尸灯箱态（淘汰/切走最后候选或离开选片模式后自动关闭，不阻塞 Escape 与意外重弹）
  useEffect(() => {
    if (lightboxOpen && (!selectedEntry || !activeCandidate || leftMode !== "pick")) {
      setLightboxOpen(false);
    }
  }, [lightboxOpen, selectedEntry, activeCandidate, leftMode]);

  useEffect(() => {
    if (lightboxOpen) {
      pauseStageVideos();
    }
  }, [lightboxOpen, pauseStageVideos]);

  // 灯箱键盘切图（Escape 由 FocusTrapDialog 统一托管，含 IME 与嵌套模态栈保护；仅对直接派发至 window 的旧调用方在单层模态且非合成态时做兼容）
  useEffect(() => {
    if (!lightboxOpen || leftMode !== "pick" || !selectedEntry || visibleCandidates.length === 0) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (isImeComposing(event)) return;
      if (event.key === "Escape") {
        if (!event.defaultPrevented && !(event.target instanceof Node) && countOpenModalDialogs() <= 1) {
          setLightboxOpen(false);
        }
        return;
      }
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
      if (countOpenModalDialogs() > 1) return;
      if (visibleCandidates.length <= 1) return;
      const target = event.target as HTMLElement | null;
      const tag = target?.tagName?.toUpperCase();
      if (tag === "VIDEO" || tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target?.isContentEditable) {
        return;
      }
      if (event.key === "ArrowLeft") {
        setSelectedCandIndex((idx) => (idx <= 0 ? visibleCandidates.length - 1 : idx - 1));
      } else if (event.key === "ArrowRight") {
        setSelectedCandIndex((idx) => (idx >= visibleCandidates.length - 1 ? 0 : idx + 1));
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [lightboxOpen, leftMode, selectedEntry, visibleCandidates.length]);

  useEffect(() => {
    setRailDrawerOpen(false);
  }, [isRailDrawerMode]);

  useEffect(() => {
    setInspectorDrawerOpen(false);
  }, [isInspectorDrawerMode]);

  useEffect(() => {
    const railActive = isRailDrawerMode && railDrawerOpen;
    const inspectorActive = isInspectorDrawerMode && inspectorDrawerOpen;
    if (!railActive && !inspectorActive) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (isImeComposing(event) || hasOpenModalDialog()) return;
      if (event.key !== "Escape" || lightboxOpen || ingestOpen) return;
      setRailDrawerOpen(false);
      setInspectorDrawerOpen(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isRailDrawerMode, railDrawerOpen, isInspectorDrawerMode, inspectorDrawerOpen, ingestOpen, lightboxOpen]);

  // Pick & 4-State Review actions
  const handleSelectCandidate = async (
    entry: PickingQueueEntry,
    cand: { version: number; candidate: number },
  ) => {
    if (isReadOnly || actionBusyRef.current) return;
    const startedRoot = rootRef.current;
    actionBusyRef.current = true;
    setActionBusy(true);
    setBannerError(null);
    setBannerNotice(null);
    try {
      await darkroomClient.selectMedia({
        ...(entry.settingId ? { settingId: entry.settingId } : { shotId: entry.shotId ?? entry.objectId }),
        identityKey: entry.identityKey,
        version: cand.version,
        candidate: cand.candidate,
      });
      if (!mountedRef.current || rootRef.current !== startedRoot) return;
      setBannerNotice(`已选用 ${entry.objectLabel} · v${cand.version}-${cand.candidate}`);
      await loadWorkspaceData(true);
      if (!mountedRef.current || rootRef.current !== startedRoot) return;
      void refreshShellStatus();
    } catch (caught: unknown) {
      if (!mountedRef.current || rootRef.current !== startedRoot) return;
      setBannerError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      if (mountedRef.current && rootRef.current === startedRoot) {
        actionBusyRef.current = false;
        setActionBusy(false);
      }
    }
  };

  const handleToggleVariant = async (
    entry: PickingQueueEntry,
    fileName: string,
    nextEnabled: boolean,
    subtag?: string,
  ) => {
    if (isReadOnly || actionBusyRef.current) return;
    const startedRoot = rootRef.current;
    actionBusyRef.current = true;
    setActionBusy(true);
    setBannerError(null);
    setBannerNotice(null);
    try {
      await darkroomClient.toggleMediaVariant({
        identityKey: entry.identityKey,
        fileName,
        enabled: nextEnabled,
        ...(subtag ? { subtag } : {}),
      });
      if (!mountedRef.current || rootRef.current !== startedRoot) return;
      setBannerNotice(`${subtag ?? fileName} 已${nextEnabled ? "启用" : "停用"}`);
      await loadWorkspaceData(true);
      if (!mountedRef.current || rootRef.current !== startedRoot) return;
      void refreshShellStatus();
    } catch (caught: unknown) {
      if (!mountedRef.current || rootRef.current !== startedRoot) return;
      setBannerError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      if (mountedRef.current && rootRef.current === startedRoot) {
        actionBusyRef.current = false;
        setActionBusy(false);
      }
    }
  };

  const handleSaveCandidateDefects = async (
    entry: PickingQueueEntry,
    cand: { version: number; candidate: number },
    nextDefects: string[],
  ): Promise<boolean> => {
    if (isReadOnly || actionBusyRef.current) return false;
    const startedRoot = rootRef.current;
    actionBusyRef.current = true;
    setActionBusy(true);
    setBannerError(null);
    setBannerNotice(null);
    const dedupedDefects = [...new Set(nextDefects.map((d) => d.trim()).filter((d) => d.length > 0))];
    try {
      const res = await darkroomClient.updateMediaDefects({
        identityKey: entry.identityKey,
        version: cand.version,
        candidate: cand.candidate,
        knownDefects: dedupedDefects,
      });
      if (!mountedRef.current || rootRef.current !== startedRoot) return false;
      setBannerNotice(
        res.knownDefects.length > 0
          ? `已标记 ${res.knownDefects.length} 项瑕疵`
          : "已清空瑕疵标记",
      );
      await loadWorkspaceData(true);
      if (!mountedRef.current || rootRef.current !== startedRoot) return false;
      return true;
    } catch (caught: unknown) {
      if (!mountedRef.current || rootRef.current !== startedRoot) return false;
      setBannerError(caught instanceof Error ? caught.message : String(caught));
      return false;
    } finally {
      if (mountedRef.current && rootRef.current === startedRoot) {
        actionBusyRef.current = false;
        setActionBusy(false);
      }
    }
  };

  const handleAddCustomDefect = async (
    entry: PickingQueueEntry,
    cand: { version: number; candidate: number; knownDefects?: string[] },
  ): Promise<void> => {
    const text = defectDraftInput.trim();
    if (!text || isReadOnly || actionBusyRef.current) return;
    const existing = cand.knownDefects ?? [];
    if (existing.includes(text)) {
      setDefectDraftInput("");
      setBannerNotice("该瑕疵标签已存在");
      return;
    }
    const startedTargetKey = `${entry.entryKey}::${cand.version}-${cand.candidate}`;
    const ok = await handleSaveCandidateDefects(entry, cand, [...existing, text]);
    if (ok && mountedRef.current && activeCandidateKeyRef.current === startedTargetKey) {
      setDefectDraftInput("");
    }
  };

  const handleOpenIngest = () => {
    if (isReadOnly) return;
    setIngestTarget(selectedEntry ? selectedEntry.identityKey : "");
    setIngestFilesList([]);
    setIngestManualPathInput("");
    setIngestPlatform("");
    setIngestModel("");
    setIngestPrompt("");
    setIngestNote("");
    setIngestSkipDuplicates(false);
    setIngestError(null);
    setIngestOpen(true);
  };

  const handlePickIngestDirectory = async () => {
    const startedRoot = rootRef.current;
    setIngestError(null);
    try {
      const picked = await getDesktopBridge().selectDirectory?.();
      if (!mountedRef.current || rootRef.current !== startedRoot) return;
      if (picked && picked.trim().length > 0) setIngestDirPath(picked.trim());
    } catch {
      if (!mountedRef.current || rootRef.current !== startedRoot) return;
      const msg = "无法打开选择器，请手动输入路径";
      setIngestError(msg);
      setBannerError(msg);
    }
  };

  const handlePickIngestFiles = async () => {
    const startedRoot = rootRef.current;
    setIngestError(null);
    try {
      const picked = await getDesktopBridge().selectFiles?.();
      if (!mountedRef.current || rootRef.current !== startedRoot) return;
      if (picked && picked.length > 0) setIngestFilesList(picked);
    } catch {
      if (!mountedRef.current || rootRef.current !== startedRoot) return;
      const msg = "无法打开选择器，请手动输入路径";
      setIngestError(msg);
      setBannerError(msg);
    }
  };

  const handleAddManualIngestPath = () => {
    const trimmed = ingestManualPathInput.trim();
    if (!trimmed) return;
    setIngestFilesList((prev) => (prev.includes(trimmed) ? prev : [...prev, trimmed]));
    setIngestManualPathInput("");
  };

  const effectiveIngestFiles = useMemo(() => {
    const manual = ingestManualPathInput.trim();
    if (!manual || ingestFilesList.includes(manual)) return ingestFilesList;
    return [...ingestFilesList, manual];
  }, [ingestFilesList, ingestManualPathInput]);

  const handleSubmitIngest = async () => {
    if (isReadOnly || actionBusyRef.current) return;
    const startedRoot = rootRef.current;
    actionBusyRef.current = true;
    setActionBusy(true);
    setIngestError(null);
    setBannerError(null);
    setBannerNotice(null);
    try {
      const trimmedPlatform = ingestPlatform.trim();
      const trimmedModel = ingestModel.trim();
      const trimmedPrompt = ingestPrompt.trim();
      const trimmedNote = ingestNote.trim();
      const optionalProvenance = {
        ...(trimmedPlatform ? { platform: trimmedPlatform } : {}),
        ...(trimmedModel ? { model: trimmedModel } : {}),
        ...(trimmedPrompt ? { prompt: trimmedPrompt } : {}),
        ...(trimmedNote ? { note: trimmedNote } : {}),
      };
      if (ingestMode === "batch") {
        const res = await darkroomClient.ingestMedia({
          mode: "batch",
          sourceDir: ingestDirPath.trim(),
          category: ingestCategory,
          enable: ingestEnableVariants,
          ...(ingestSkipDuplicates ? { skipDuplicates: true } : {}),
          ...optionalProvenance,
        });
        if (!mountedRef.current || rootRef.current !== startedRoot) return;
        setIngestOpen(false);
        setIngestPlatform("");
        setIngestModel("");
        setIngestPrompt("");
        setIngestNote("");
        setIngestSkipDuplicates(false);
        setBannerNotice(
          `已导入 ${res.importedCount} 个素材${res.duplicateCount > 0 ? `，重复 ${res.duplicateCount} 个` : ""}${res.skippedDuplicateCount && res.skippedDuplicateCount > 0 ? `，去重跳过 ${res.skippedDuplicateCount} 个` : ""}`,
        );
      } else {
        const res = await darkroomClient.ingestMedia({
          mode: "files",
          targets: [ingestTarget.trim()],
          files: effectiveIngestFiles,
          ...optionalProvenance,
        });
        if (!mountedRef.current || rootRef.current !== startedRoot) return;
        setIngestOpen(false);
        setIngestFilesList([]);
        setIngestManualPathInput("");
        setIngestPlatform("");
        setIngestModel("");
        setIngestPrompt("");
        setIngestNote("");
        setBannerNotice(`已导入 ${res.importedCount} 个素材至「${ingestTarget.trim()}」`);
      }
      await loadWorkspaceData(true);
      if (!mountedRef.current || rootRef.current !== startedRoot) return;
      void refreshShellStatus();
    } catch (caught: unknown) {
      if (!mountedRef.current || rootRef.current !== startedRoot) return;
      const msg = caught instanceof Error ? caught.message : String(caught);
      setIngestError(msg);
      setBannerError(msg);
    } finally {
      if (mountedRef.current && rootRef.current === startedRoot) {
        actionBusyRef.current = false;
        setActionBusy(false);
      }
    }
  };

  const handleReviewDecision = async (
    entry: PickingQueueEntry,
    cand: { version: number; candidate: number },
    decision: "accepted" | "needs-recheck" | "rejected",
  ) => {
    if (isReadOnly || actionBusyRef.current) return;
    const startedRoot = rootRef.current;
    actionBusyRef.current = true;
    setActionBusy(true);
    setBannerError(null);
    setBannerNotice(null);
    try {
      await darkroomClient.reviewMedia({
        ...(entry.settingId ? { settingId: entry.settingId } : { shotId: entry.shotId ?? entry.objectId }),
        identityKey: entry.identityKey,
        version: cand.version,
        candidate: cand.candidate,
        decision,
      });
      if (!mountedRef.current || rootRef.current !== startedRoot) return;
      const label = decision === "accepted" ? "已通过" : decision === "needs-recheck" ? "需重看" : "已淘汰";
      setBannerNotice(`${entry.objectLabel} · ${label}`);
      await loadWorkspaceData(true);
      if (!mountedRef.current || rootRef.current !== startedRoot) return;
      void refreshShellStatus();
    } catch (caught: unknown) {
      if (!mountedRef.current || rootRef.current !== startedRoot) return;
      setBannerError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      if (mountedRef.current && rootRef.current === startedRoot) {
        actionBusyRef.current = false;
        setActionBusy(false);
      }
    }
  };

  // Video Transport controls (single-stage + compare-grid synchronized scrubbing/playback)
  const getActiveVideoTargets = (): HTMLVideoElement[] => {
    if (compareMode) {
      const activeEl = activeCandKey ? compareVideoRefs.current.get(activeCandKey) ?? null : null;
      const all = [...compareVideoRefs.current.values()].filter((el) => el !== null);
      if (!compareVideoSync) {
        return activeEl ? [activeEl] : all.slice(0, 1);
      }
      if (activeEl) {
        return [activeEl, ...all.filter((el) => el !== activeEl)];
      }
      return all;
    }
    return videoRef.current ? [videoRef.current] : [];
  };

  const handleVideoToggle = () => {
    const targets = getActiveVideoTargets();
    if (targets.length === 0) return;
    const anyPlaying = targets.some((el) => !el.paused && !el.ended);
    const shouldPlay = !anyPlaying;
    if (!shouldPlay) {
      for (const el of targets) {
        el.pause?.();
        if (compareMode && !compareVideoSync) break;
      }
      setVideoPlaying(false);
      return;
    }
    const toggleCandKey = activeCandidateKeyRef.current;
    const toggleCompareMode = compareMode;
    const allEnded = targets.every((el) => el.ended);
    setVideoPlaying(true);
    for (let i = 0; i < targets.length; i += 1) {
      const el = targets[i]!;
      if (allEnded) {
        try {
          el.currentTime = 0;
        } catch {
          // ignore unseekable state
        }
      }
      try {
        const result = el.play?.();
        if (result && typeof result.then === "function") {
          void result.catch(() => {
            if (mountedRef.current && activeCandidateKeyRef.current === toggleCandKey) {
              const live = getActiveVideoTargets();
              if (live.every((v) => v.paused || v.ended)) {
                setVideoPlaying(false);
              }
            }
          });
        }
      } catch {
        const live = getActiveVideoTargets();
        if (live.every((v) => v.paused || v.ended)) {
          setVideoPlaying(false);
        }
      }
      if (toggleCompareMode && !compareVideoSync) break;
    }
  };

  const handleVideoSeek = (rawTime: number) => {
    const targets = getActiveVideoTargets();
    const maxDur = targets.reduce((acc, el) => (
      Number.isFinite(el.duration) && el.duration > 0 ? Math.max(acc, el.duration) : acc
    ), videoDurationSec || 5);
    const clamped = Math.max(0, Math.min(maxDur, rawTime));
    setVideoTimeSec(clamped);
    for (const el of targets) {
      el.currentTime = clamped;
      if (compareMode && !compareVideoSync) break;
    }
  };

  const handleVideoStepFrame = (deltaFrames: number) => {
    const targets = getActiveVideoTargets();
    if (targets.length === 0) return;
    const frameSec = 1 / 24;
    const baseTime = targets[0]!.currentTime || videoTimeSec || 0;
    for (const el of targets) {
      el.pause?.();
      if (compareMode && !compareVideoSync) break;
    }
    setVideoPlaying(false);
    handleVideoSeek(baseTime + deltaFrames * frameSec);
  };

  useEffect(() => {
    setPendingRetryTask((prev) => {
      if (prev === null) return null;
      const latest = tasks.find((t) => t.id === prev.id);
      if (!latest || classifyTaskRetryAction(latest) !== "retry-libtv-confirm") {
        return null;
      }
      return latest;
    });
  }, [tasks]);

  // Task Recovery & Continuations actions
  const handleTaskAction = async (
    taskId: string,
    kind: "redownload" | "recheck" | "retry" | "cancel",
    retryOptions?: { confirmed?: boolean; authorizedBy?: string },
  ) => {
    if (isReadOnly || actionBusyRef.current) return;
    const startedRoot = rootRef.current;
    actionBusyRef.current = true;
    setActionBusy(true);
    setBannerError(null);
    setBannerNotice(null);
    try {
      if (kind === "redownload") {
        await referencesClient.redownloadTask(taskId);
        if (!mountedRef.current || rootRef.current !== startedRoot) return;
        setBannerNotice("已开始免费重下");
      } else if (kind === "recheck") {
        await referencesClient.recheckRemoteTask(taskId);
        if (!mountedRef.current || rootRef.current !== startedRoot) return;
        setBannerNotice("已重查远端状态");
      } else if (kind === "retry") {
        await referencesClient.retryFailedTask(taskId, retryOptions);
        if (!mountedRef.current || rootRef.current !== startedRoot) return;
        setBannerNotice("已重新排队");
      } else {
        await desktopClient.cancelTask(taskId);
        if (!mountedRef.current || rootRef.current !== startedRoot) return;
        setBannerNotice("已停止本端跟踪");
      }
      await loadWorkspaceData(true);
      if (!mountedRef.current || rootRef.current !== startedRoot) return;
      void refreshShellStatus();
    } catch (caught: unknown) {
      if (!mountedRef.current || rootRef.current !== startedRoot) return;
      setBannerError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      if (mountedRef.current && rootRef.current === startedRoot) {
        actionBusyRef.current = false;
        setActionBusy(false);
      }
    }
  };

  const handleRetryTaskClick = (task: TaskView) => {
    if (isReadOnly || actionBusyRef.current) return;
    const actionKind = classifyTaskRetryAction(task);
    if (actionKind === "retry-libtv-confirm") {
      setPendingRetryTask(task);
      return;
    }
    if (actionKind === "retry-mock") {
      void handleTaskAction(task.id, "retry");
    }
  };

  const handleConfirmPaidRetry = async () => {
    const target = pendingRetryTaskRef.current;
    if (target === null || isReadOnly || actionBusyRef.current) return;
    const startedRoot = rootRef.current;
    await handleTaskAction(target.id, "retry", {
      confirmed: true,
      authorizedBy: "暗房失败重试确认",
    });
    if (mountedRef.current && rootRef.current === startedRoot) {
      setPendingRetryTask(null);
    }
  };

  const handleExportLedgerCsv = async () => {
    if (actionBusyRef.current) return;
    const startedRoot = rootRef.current;
    actionBusyRef.current = true;
    setActionBusy(true);
    setBannerError(null);
    try {
      const exported = await generationClient.exportLedger();
      if (!mountedRef.current || rootRef.current !== startedRoot) return;
      setExportedCsvPreview({ fileName: exported.fileName, content: exported.content });
      setBannerNotice(`已导出 ${exported.fileName}`);
      if (typeof URL !== "undefined" && typeof URL.createObjectURL === "function") {
        const blob = new Blob([exported.content], { type: exported.mimeType || "text/csv;charset=utf-8" });
        const href = URL.createObjectURL(blob);
        const link = document.createElement("a");
        link.href = href;
        link.download = exported.fileName;
        link.click();
        setTimeout(() => {
          URL.revokeObjectURL(href);
        }, 1000);
      }
    } catch (caught: unknown) {
      if (!mountedRef.current || rootRef.current !== startedRoot) return;
      setBannerError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      if (mountedRef.current && rootRef.current === startedRoot) {
        actionBusyRef.current = false;
        setActionBusy(false);
      }
    }
  };

  const filteredLedgerRows: LedgerRow[] = useMemo(() => {
    const rows = ledger?.rows ?? [];
    if (ledgerTypeFilter === "all") return rows;
    if (ledgerTypeFilter === "setting") {
      return rows.filter((r) => ["character", "scene", "prop", "style"].includes(r.category));
    }
    return rows.filter((r) => r.category === ledgerTypeFilter);
  }, [ledger, ledgerTypeFilter]);

  const unpickedCount = useMemo(
    () => visiblePickingBase.filter(isPendingPickItem).length,
    [visiblePickingBase],
  );
  const selectedCount = useMemo(
    () => visiblePickingBase.filter(isSelectedPickItem).length,
    [visiblePickingBase],
  );

  const stageFiveSteps = selectedTask ? buildFiveStageProgress(selectedTask) : [];

  const activeMediaUrl = resolveCandidateSrc(activeCandidate?.relativePath, projectRoot);

  // V5-P1：顶栏「上一组 / 下一组」在当前视图的可见对象间移动选中项。
  const stepTargets = useMemo(
    () =>
      leftMode === "pick"
        ? filteredPickingItems.map((item) => item.entryKey)
        : filteredTasks.map((task) => task.id),
    [leftMode, filteredPickingItems, filteredTasks],
  );
  const stepCurrentIndex = useMemo(() => {
    const current = leftMode === "pick" ? selectedEntryKey : selectedTaskId;
    const idx = current === null ? -1 : stepTargets.indexOf(current);
    return idx < 0 ? 0 : idx;
  }, [leftMode, selectedEntryKey, selectedTaskId, stepTargets]);
  const stepIndexLabel = stepTargets.length === 0 ? "0/0" : `${stepCurrentIndex + 1}/${stepTargets.length}`;
  const stepSelection = useCallback(
    (delta: number) => {
      if (stepTargets.length === 0) return;
      const next = stepTargets[Math.min(stepTargets.length - 1, Math.max(0, stepCurrentIndex + delta))];
      if (next === undefined) return;
      if (leftMode === "pick") setSelectedEntryKey(next);
      else setSelectedTaskId(next);
    },
    [leftMode, stepCurrentIndex, stepTargets],
  );

  const railVisible = isRailDrawerMode ? railDrawerOpen : railOpen;
  const inspectorVisible = isInspectorDrawerMode ? inspectorDrawerOpen : inspectorOpen;

  return (
    <section className="pg-gen" data-testid="generation-page">
      {/* 顶部紧凑工具栏：左栏开关 + 当前视图 + 上下组；右侧排版 / 已淘汰 / 刷新 / 右栏 / 更多 / 批量生成 */}
      <header className="ws-toolbar">
        <div className="ws-toolbar-left">
          <button
            type="button"
            className="btn btn-icon"
            data-testid="gen-rail-toggle"
            aria-pressed={railVisible}
            aria-label="左栏"
            title="左栏"
            onClick={() => {
              if (isRailDrawerMode) {
                setRailDrawerOpen((prev) => {
                  const next = !prev;
                  if (next && isInspectorDrawerMode) setInspectorDrawerOpen(false);
                  return next;
                });
              } else {
                setRailOpen((prev) => !prev);
              }
            }}
          >
            <PanelLeft size={15} />
          </button>
          <div className="toolbar-section-title">
            <span>暗房选片</span>
          </div>
          <div className="nav-step-cluster" aria-label="上下组对象">
            <button
              type="button"
              className="btn btn-icon-sm"
              aria-label="上一组对象"
              title="上一组"
              onClick={() => stepSelection(-1)}
            >
              <ChevronUp size={14} />
            </button>
            <span className="nav-step-index">{stepIndexLabel}</span>
            <button
              type="button"
              className="btn btn-icon-sm"
              aria-label="下一组对象"
              title="下一组"
              onClick={() => stepSelection(1)}
            >
              <ChevronDown size={14} />
            </button>
          </div>
          {bannerNotice && (
            <span className="rail-badge is-ok" role="status" data-testid="gen-notice" title={bannerNotice}>
              {bannerNotice}
            </span>
          )}
          {(bannerError ?? loadError) && (
            <span className="rail-badge is-danger" role="alert" data-testid="gen-error" title={bannerError ?? loadError ?? undefined}>
              {bannerError ?? loadError}
            </span>
          )}
        </div>

        <div className="ws-toolbar-right">
          {leftMode === "pick" && (
            <div className="pick-toolbar-extras">
              <div className="nav-step-cluster" aria-label="画布排版">
                <button
                  type="button"
                  className="btn btn-icon-sm"
                  aria-pressed={!compareMode}
                  aria-label="上大下排审片台"
                  title="上大下排"
                  onClick={() => {
                    if (compareMode) {
                      pauseStageVideos();
                      setCompareMode(false);
                    }
                  }}
                >
                  <Layers size={14} />
                </button>
                <button
                  type="button"
                  className="btn btn-icon-sm"
                  aria-pressed={compareMode}
                  aria-label="多版均分并排"
                  title="均分并排"
                  data-testid="gen-compare-toggle"
                  onClick={() => {
                    pauseStageVideos();
                    setCompareMode((v) => !v);
                  }}
                >
                  <Columns2 size={14} />
                </button>
              </div>
              <label className="modern-switch-label" title="显示已淘汰版本">
                <input
                  type="checkbox"
                  className="modern-switch"
                  data-testid="gen-toggle-rejected"
                  checked={showRejected}
                  onChange={(e) => setShowRejected(e.target.checked)}
                />
                <span>已淘汰</span>
              </label>
            </div>
          )}

          <ExternalHandoffButton target="darkroom" testId="darkroom-handoff-btn" />
          <button
            type="button"
            className="btn btn-sm btn-soft"
            data-testid="gen-ingest-open"
            title="导入外部素材"
            disabled={isReadOnly}
            onClick={handleOpenIngest}
          >
            <FolderInput size={14} />
            导入素材
          </button>
          <button
            type="button"
            className="btn btn-icon"
            data-testid="gen-refresh"
            aria-label="刷新"
            title="刷新"
            onClick={() => void loadWorkspaceData(false)}
          >
            <RefreshCw size={15} />
          </button>
          <button
            type="button"
            className="btn btn-icon"
            data-testid="gen-inspector-toggle"
            aria-pressed={inspectorVisible}
            aria-label="右栏"
            title="右侧详情与账本"
            onClick={() => {
              if (isInspectorDrawerMode) {
                setInspectorDrawerOpen((prev) => {
                  const next = !prev;
                  if (next && isRailDrawerMode) setRailDrawerOpen(false);
                  return next;
                });
              } else {
                setInspectorOpen((prev) => !prev);
              }
            }}
          >
            <PanelRight size={15} />
          </button>
          <button
            type="button"
            className="btn btn-icon"
            aria-label="项目配置"
            title="项目配置"
            onClick={() => navigate("project-config")}
          >
            <Settings size={15} />
          </button>
          {selectedEntry !== null && selectedEntry.objectId.trim().length > 0 && (
            <GenerationExtensionSlot
              slotId="darkroom-batch"
              modality={selectedEntry.mediaType === "video" ? "video" : "image"}
              category={
                selectedEntry.category !== "transition"
                  ? selectedEntry.category
                  : selectedEntry.mediaType === "video"
                    ? "video"
                    : "keyframe"
              }
              targetId={selectedEntry.objectId}
              {...(selectedEntry.purpose ? { purpose: selectedEntry.purpose } : {})}
              title={`${selectedEntry.objectLabel}${selectedEntry.purposeLabel ? ` · ${selectedEntry.purposeLabel}` : ""}`}
              {...(selectedEntry.prompt ? { prompt: selectedEntry.prompt } : {})}
              {...(selectedEntry.model ? { modelKey: selectedEntry.model } : {})}
              {...(selectedEntry.aspect ? { aspect: selectedEntry.aspect } : {})}
              {...(selectedEntry.durationSec !== undefined ? { duration: selectedEntry.durationSec } : {})}
              {...(selectedEntry.references.length > 0
                ? {
                    references: selectedEntry.references
                      .filter(
                        (ref): ref is { label: string; path: string; version?: string } =>
                          typeof ref.path === "string" && ref.path.trim().length > 0,
                      )
                      .map((ref) => ({
                        path: ref.path,
                        ...(ref.label ? { label: ref.label } : {}),
                        ...(ref.version ? { version: ref.version } : {}),
                      })),
                  }
                : {})}
              onDispatched={() => {
                void loadWorkspaceData(true);
                void refreshShellStatus();
              }}
            />
          )}
        </div>
      </header>

      {isReadOnly && (
        <div
          className="upstream-banner"
          role="status"
          data-testid="gen-readonly-banner"
          style={{ flexShrink: 0, borderRadius: "var(--radius-panel)" }}
        >
          <span>
            <AlertTriangle size={14} style={{ display: "inline", marginRight: 6, verticalAlign: "text-bottom" }} />
            只读模式：仅可查看与导出
          </span>
        </div>
      )}

      {/* 三栏工作台 */}
      <div className="split-body">
        <div
          className={`rail-backdrop${isRailDrawerMode && railDrawerOpen ? " is-open" : ""}`}
          onClick={() => setRailDrawerOpen(false)}
          data-testid="gen-rail-backdrop"
        />
        <div
          className={`inspector-backdrop${isInspectorDrawerMode && inspectorDrawerOpen ? " is-open" : ""}`}
          onClick={() => setInspectorDrawerOpen(false)}
          data-testid="gen-inspector-backdrop"
        />
        {/* 左栏双模树：待选片(N) / 任务(N) */}
        <aside
          className={`gen-rail${!isRailDrawerMode && !railOpen ? " is-collapsed-desktop" : ""}${isRailDrawerMode && railDrawerOpen ? " is-drawer-open" : ""}`}
          aria-label="选片与任务导航"
        >
          <div className="rail-head">
            <div className="anchor-tabs anchor-tabs--rail" role="tablist" aria-label="暗房模式切换">
              <button
                type="button"
                role="tab"
                aria-selected={leftMode === "pick"}
                className={`anchor-tab ${leftMode === "pick" ? "is-active" : ""}`}
                data-testid="gen-mode-pick"
                onClick={() => setLeftMode("pick")}
              >
                <span>待选</span>
                <span className="anchor-tab-num">{unpickedCount}</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={leftMode === "tasks"}
                className={`anchor-tab ${leftMode === "tasks" ? "is-active" : ""}`}
                data-testid="gen-mode-tasks"
                onClick={() => setLeftMode("tasks")}
              >
                <span>任务</span>
                <span className="anchor-tab-num">{tasks.length}</span>
              </button>
            </div>
          </div>

          <div className="gen-rail-scroll" data-testid="gen-rail-list">
            {leftMode === "pick" ? (
              <div className="rail-scope-row">
                <button
                  type="button"
                  className="rail-nav-btn"
                  aria-current={pickFilter === "all"}
                  data-testid="gen-pick-filter-all"
                  onClick={() => setPickFilter("all")}
                >
                  <span className="rail-nav-left"><span>全部待选</span></span>
                  <span className="rail-nav-count">{unpickedCount}</span>
                </button>
                <button
                  type="button"
                  className="rail-nav-btn"
                  aria-current={pickFilter === "selected"}
                  data-testid="gen-pick-filter-selected"
                  onClick={() => setPickFilter("selected")}
                >
                  <span className="rail-nav-left"><span>已选</span></span>
                  <span className="rail-nav-count">{selectedCount}</span>
                </button>
              </div>
            ) : (
              <div className="rail-scope-row">
                {(
                  [
                    ["all", "全部任务"],
                    ["active", "进行中"],
                    ["failed", "失败"],
                    ["finished", "已完结"],
                  ] as const
                ).map(([key, label]) => (
                  <button
                    key={key}
                    type="button"
                    className="rail-nav-btn"
                    aria-current={taskFilter === key}
                    data-testid={`gen-task-filter-${key}`}
                    onClick={() => setTaskFilter(key)}
                  >
                    <span className="rail-nav-left"><span>{label}</span></span>
                  </button>
                ))}
              </div>
            )}

            {loading && pickingItems.length === 0 && tasks.length === 0 ? (
              <p className="rail-empty-note">加载中…</p>
            ) : leftMode === "pick" ? (
              filteredPickingItems.length === 0 ? (
                <div className="rail-empty-note">
                  <span>暂无素材</span>
                </div>
              ) : pickFilter === "selected" ? (
                <div className="rail-folder">
                  <div className="rail-tree-children">
                    {filteredPickingItems.map((item) => {
                      const selected = selectedEntry?.entryKey === item.entryKey;
                      const tone = item.upstreamChanged ? "is-warn" : item.allReady ? "is-ok" : "";
                      const stateLabel = item.upstreamChanged ? "需重看" : item.allReady ? "已过" : "待挑";
                      return (
                        <button
                          key={item.entryKey}
                          type="button"
                          className={`rail-tree-item ${selected ? "is-focused" : ""}`}
                          data-testid={`gen-pick-item-${item.entryKey}`}
                          onClick={() => {
                            setSelectedEntryKey(item.entryKey);
                            if (isRailDrawerMode) setRailDrawerOpen(false);
                          }}
                        >
                          <UserText as="span" className="rail-obj-title">{item.objectLabel}</UserText>
                          <span className={`status-dot ${tone ? `status-dot--${tone.replace("is-", "")}` : ""}`} title={stateLabel} />
                        </button>
                      );
                    })}
                  </div>
                </div>
              ) : (
                (
                  [
                    { key: "setting", label: "世界设定" },
                    { key: "keyframe", label: "分镜关键帧" },
                    { key: "video", label: "镜头视频" },
                  ] as const
                )
                  .filter((group) => pickFilter === "all" || pickFilter === group.key)
                  .map((group) => {
                    const groupItems = filteredPickingItems.filter((item) => item.kindGroup === group.key);
                    const collapsed = collapsedPickGroups.has(group.key);
                    return (
                      <div
                        key={group.key}
                        className={`rail-folder${collapsed ? " is-collapsed" : ""}`}
                        data-testid={`gen-pick-group-${group.key}`}
                      >
                        <div className="rail-folder-head">
                          <button
                            type="button"
                            className="rail-chevron"
                            aria-label={`${collapsed ? "展开" : "收起"}${group.label}`}
                            title={`${collapsed ? "展开" : "收起"}${group.label}`}
                            aria-expanded={!collapsed}
                            data-testid={`gen-pick-group-toggle-${group.key}`}
                            onClick={() => {
                              setCollapsedPickGroups((prev) => {
                                const next = new Set(prev);
                                if (next.has(group.key)) next.delete(group.key);
                                else next.add(group.key);
                                return next;
                              });
                            }}
                          >
                            {collapsed ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
                          </button>
                          <button
                            type="button"
                            className="rail-folder-btn"
                            aria-current={pickFilter === group.key}
                            onClick={() => setPickFilter(pickFilter === group.key ? "all" : (group.key as PickFilter))}
                          >
                            <span className="rail-nav-left"><span>{group.label}</span></span>
                            <span className="rail-nav-count">{groupItems.length}</span>
                          </button>
                        </div>
                        {!collapsed && groupItems.length > 0 && (
                          <div className="rail-tree-children">
                            {groupItems.map((item) => {
                              const selected = selectedEntry?.entryKey === item.entryKey;
                              const tone = item.upstreamChanged ? "is-warn" : item.allReady ? "is-ok" : "";
                              const stateLabel = item.upstreamChanged ? "需重看" : item.allReady ? "已过" : "待挑";
                              const thumb = item.mediaType === "video"
                                ? null
                                : (
                                    item.candidates.find(
                                      (cand) =>
                                        cand.fileFound
                                        && (showRejected || !isCandidateRejected(cand))
                                        && (cand.primary || cand.selected),
                                    )
                                    ?? item.candidates.find(
                                      (cand) => cand.fileFound && (showRejected || !isCandidateRejected(cand)),
                                    )
                                    ?? null
                                  );
                              const thumbUrl = thumb ? resolveCandidateSrc(thumb.relativePath, projectRoot) : null;
                              return (
                                <button
                                  key={item.entryKey}
                                  type="button"
                                  className={`rail-tree-item ${selected ? "is-focused" : ""}`}
                                  data-testid={`gen-pick-item-${item.entryKey}`}
                                  onClick={() => {
                                    setSelectedEntryKey(item.entryKey);
                                    if (isRailDrawerMode) setRailDrawerOpen(false);
                                  }}
                                >
                                  <span className="rail-mini-art">
                                    {item.mediaType === "video" ? (
                                      <Film size={13} aria-hidden />
                                    ) : thumbUrl ? (
                                      <img src={thumbUrl} alt="" />
                                    ) : null}
                                  </span>
                                  <span className="rail-obj-no">{item.shotId ? item.shotId.replace(/^shot-/, "") : ""}</span>
                                  <UserText as="span" className="rail-obj-title">{item.objectLabel}</UserText>
                                  <span
                                    className={`status-dot ${tone ? `status-dot--${tone.replace("is-", "")}` : ""}`}
                                    title={stateLabel}
                                  />
                                </button>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    );
                  })
              )
            ) : filteredTasks.length === 0 ? (
              <div className="rail-empty-note">
                <span>暂无记录</span>
              </div>
            ) : (
              <div className="rail-folder">
                <div className="rail-tree-children">
                  {filteredTasks.map((task) => {
                    const selected = selectedTask?.id === task.id;
                    const badge = taskStatusBadge(task);
                    const itemObj = task.generation?.item;
                    return (
                      <button
                        key={task.id}
                        type="button"
                        className={`rail-tree-item ${selected ? "is-focused" : ""}`}
                        data-testid={`gen-task-item-${task.id}`}
                        onClick={() => {
                          setSelectedTaskId(task.id);
                          if (isRailDrawerMode) setRailDrawerOpen(false);
                        }}
                      >
                        <span className="rail-obj-title">
                          {itemObj ? (
                            <>
                              <span>{generationCategoryLabel(itemObj.category)}</span>
                              {" · "}
                              <UserText>{batchItemObjectLabel(itemObj, objectLabelLookup)}</UserText>
                            </>
                          ) : (
                            "任务记录"
                          )}
                        </span>
                        <span className={`rail-badge is-${badge.tone}`}>{badge.text}</span>
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
        </aside>

        {/* 中区暗房监视器 */}
        <main className="gen-workspace" aria-label="暗房监视器主舞台">
          {leftMode === "pick" ? (
            selectedEntry === null ? (
              <div className="hero-stage" style={{ overflowY: "auto" }}>
                <div className="hero-placeholder">
                  <ImageIcon size={24} />
                  <strong>暂无待选素材</strong>
                </div>
              </div>
            ) : (
              <>
                <div className="stage-head">
                  <div className="stage-head-left">
                    {selectedEntry.shotId ? (
                      <span className="shot-slate">
                        <Film size={13} />
                        <span>{selectedEntry.shotId.replace(/^shot-/, "")}</span>
                      </span>
                    ) : (
                      <span className="doc-tile">
                        {selectedEntry.mediaType === "video" ? <Film size={14} /> : <ImageIcon size={14} />}
                      </span>
                    )}
                    <div className="stage-title-col">
                      <UserText as="div" className="stage-title" data-testid="gen-stage-title">{selectedEntry.objectLabel}</UserText>
                      <div className="stage-sub">
                        <span className="stage-sub-item">{selectedEntry.categoryLabel}</span>
                        {activeCandidate && (
                          <span className="stage-sub-item">
                            v{activeCandidate.version} · 候选 {activeCandidate.candidate} · {activeCandidate.reviewStatusLabel}
                          </span>
                        )}
                        {activeCandidate?.source && (
                          <span className="rail-badge" data-testid="gen-stage-source-badge">
                            {activeCandidate.source === "imported" ? "外部导入" : "项目生成"}
                          </span>
                        )}
                        {(activeCandidate?.platform || activeCandidate?.model) && (
                          <span className="stage-sub-item" data-testid="gen-stage-tool">
                            {[activeCandidate.platform, activeCandidate.model].filter(Boolean).join(" · ")}
                          </span>
                        )}
                        {activeCandidate?.note && (
                          <UserText as="span" className="stage-sub-item" data-testid="gen-stage-note" title={activeCandidate.note}>
                            {activeCandidate.note}
                          </UserText>
                        )}
                        <span className="stage-sub-item">{visibleCandidates.length} 版可选</span>
                      </div>
                    </div>
                  </div>
                  <div className="stage-head-right">
                    <button
                      type="button"
                      className="btn btn-sm btn-soft"
                      data-testid="gen-open-lightbox"
                      disabled={activeCandidate === null}
                      onClick={openLightbox}
                    >
                      <Maximize2 size={14} />
                      全屏
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm btn-soft"
                      onClick={() => {
                        if (selectedEntry.jumpRoute === "settings") {
                          const targetSettingId = selectedEntry.settingId ?? selectedEntry.objectId;
                          if (targetSettingId) setSettingEntityHandoff(targetSettingId);
                          navigate("settings");
                        } else {
                          navigate(selectedEntry.jumpRoute, selectedEntry.shotId ? { shot: selectedEntry.shotId } : undefined);
                        }
                      }}
                    >
                      <ExternalLink size={14} />
                      {selectedEntry.jumpRoute === "settings" ? "第 2 步" : selectedEntry.jumpRoute === "images" ? "第 4 步" : "第 5 步"}
                    </button>
                  </div>
                </div>

                {selectedEntry.upstreamChanged && (
                  <div className="upstream-banner" data-testid="gen-upstream-banner" role="status">
                    <span>
                      <AlertTriangle size={14} style={{ display: "inline", marginRight: 6, verticalAlign: "text-bottom" }} />
                      {selectedEntry.upstreamReason || "上游参考或文案已变化，请确认是否继续选用当前候选版本。"}
                    </span>
                  </div>
                )}

                {selectedEntry.activeVariants && selectedEntry.activeVariants.length > 0 && (
                  <div className="darkroom-variants-bar" data-testid="gen-active-variants">
                    <span className="darkroom-variants-title">多视角</span>
                    {selectedEntry.activeVariants.map((variant) => (
                      <button
                        key={variant.fileName}
                        type="button"
                        aria-pressed={variant.enabled}
                        title={variant.enabled ? "点击停用" : "点击启用"}
                        disabled={isReadOnly || actionBusy}
                        data-testid={`gen-variant-toggle-${variant.fileName}`}
                        className={`darkroom-variant-pill ${variant.enabled ? "is-enabled" : ""}`}
                        onClick={() => void handleToggleVariant(selectedEntry, variant.fileName, !variant.enabled, variant.subtag)}
                      >
                        <Check size={12} style={{ opacity: variant.enabled ? 1 : 0.25 }} />
                        <span>{variant.subtag ?? variant.fileName}</span>
                      </button>
                    ))}
                  </div>
                )}

                <div className="hero-stage">
                  {compareMode ? (
                    visibleCandidates.length === 0 ? (
                      <div className="hero-placeholder">
                        <strong>已隐藏 {selectedEntry.candidates.length} 个淘汰版</strong>
                        <button type="button" className="btn btn-soft btn-sm" onClick={() => setShowRejected(true)}>
                          显示已淘汰
                        </button>
                      </div>
                    ) : (
                    <div className="cand-grid" data-testid="gen-compare-grid">
                      {visibleCandidates.map((cand, idx) => {
                        const url = resolveCandidateSrc(cand.relativePath, projectRoot);
                        const candKey = `${cand.version}-${cand.candidate}`;
                        return (
                          <div
                            key={candKey}
                            className={`cand-grid-card ${cand.selected || cand.primary ? "is-selected" : ""}`}
                            data-testid={`gen-compare-card-${cand.version}-${cand.candidate}`}
                          >
                            {cand.fileFound && url ? (
                              selectedEntry.mediaType === "video" ? (
                                <video
                                  ref={(node) => {
                                    if (node) compareVideoRefs.current.set(candKey, node);
                                    else compareVideoRefs.current.delete(candKey);
                                  }}
                                  src={url}
                                  controls
                                  className="cand-grid-thumb"
                                  onLoadedMetadata={(event) => {
                                    if (idx === selectedCandIndex) {
                                      const dur = event.currentTarget.duration;
                                      if (Number.isFinite(dur) && dur > 0) setVideoDurationSec(dur);
                                    }
                                  }}
                                  onTimeUpdate={(event) => {
                                    if (idx === selectedCandIndex) {
                                      setVideoTimeSec(event.currentTarget.currentTime);
                                    }
                                  }}
                                  onPlay={() => {
                                    if (idx === selectedCandIndex || compareVideoSync) {
                                      setVideoPlaying(true);
                                    }
                                  }}
                                  onPause={() => {
                                    if (compareVideoSync) {
                                      const live = getActiveVideoTargets();
                                      if (live.length === 0 || live.every((el) => el.paused || el.ended)) {
                                        setVideoPlaying(false);
                                      }
                                    } else if (idx === selectedCandIndex) {
                                      setVideoPlaying(false);
                                    }
                                  }}
                                  onEnded={() => {
                                    if (compareVideoSync) {
                                      const live = getActiveVideoTargets();
                                      if (live.length === 0 || live.every((el) => el.paused || el.ended)) {
                                        setVideoPlaying(false);
                                      }
                                    } else if (idx === selectedCandIndex) {
                                      setVideoPlaying(false);
                                    }
                                  }}
                                />
                              ) : (
                                <img src={url} alt={cand.fileName} className="cand-grid-thumb" />
                              )
                            ) : (
                              <div className="cand-grid-thumb" style={{ display: "grid", placeItems: "center", fontSize: 11 }}>
                                文件未就绪
                              </div>
                            )}
                            <div className="filmstrip-caption">
                              <strong>v{cand.version}·c{cand.candidate}</strong>
                              <span>{cand.reviewStatusLabel}</span>
                              {cand.source && (
                                <span className="rail-badge" data-testid={`gen-compare-source-${cand.version}-${cand.candidate}`}>
                                  {cand.source === "imported" ? "外部导入" : "项目生成"}
                                </span>
                              )}
                              {(cand.platform || cand.model) && (
                                <span className="rail-item-sub">
                                  {[cand.platform, cand.model].filter(Boolean).join(" · ")}
                                </span>
                              )}
                              {cand.note && (
                                <span className="rail-item-sub" title={cand.note}>
                                  {cand.note}
                                </span>
                              )}
                              {cand.knownDefects && cand.knownDefects.length > 0 && (
                                <span className="rail-badge is-warn">瑕疵 {cand.knownDefects.length}</span>
                              )}
                            </div>
                            <div className="cand-grid-actions">
                              <button
                                type="button"
                                className="btn btn-primary btn-sm"
                                data-testid={`gen-compare-select-${cand.version}-${cand.candidate}`}
                                disabled={isReadOnly || actionBusy || !cand.fileFound}
                                onClick={() => void handleSelectCandidate(selectedEntry, cand)}
                              >
                                选用
                              </button>
                              <button
                                type="button"
                                className="btn btn-ok btn-sm"
                                data-testid={`gen-compare-accept-${cand.version}-${cand.candidate}`}
                                disabled={isReadOnly || actionBusy || !cand.fileFound}
                                onClick={() => void handleReviewDecision(selectedEntry, cand, "accepted")}
                              >
                                通过
                              </button>
                              <button
                                type="button"
                                className="btn btn-warn btn-sm"
                                data-testid={`gen-compare-recheck-${cand.version}-${cand.candidate}`}
                                disabled={isReadOnly || actionBusy || !cand.fileFound}
                                onClick={() => void handleReviewDecision(selectedEntry, cand, "needs-recheck")}
                              >
                                重看
                              </button>
                              <button
                                type="button"
                                className="btn btn-danger btn-sm"
                                data-testid={`gen-compare-reject-${cand.version}-${cand.candidate}`}
                                disabled={isReadOnly || actionBusy}
                                onClick={() => void handleReviewDecision(selectedEntry, cand, "rejected")}
                              >
                                淘汰
                              </button>
                              <button
                                type="button"
                                className="btn btn-icon-sm"
                                aria-label="全屏查看"
                                title="全屏查看"
                                onClick={() => {
                                  setSelectedCandIndex(idx);
                                  openLightbox();
                                }}
                              >
                                <Maximize2 size={12} />
                              </button>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                    )
                  ) : activeCandidate === null ? (
                    <div className="hero-placeholder">
                      <strong>{selectedEntry.candidates.length > 0 ? `已隐藏 ${selectedEntry.candidates.length} 个淘汰版` : "无可用候选"}</strong>
                      {selectedEntry.candidates.length > 0 && (
                        <button type="button" className="btn btn-soft btn-sm" onClick={() => setShowRejected(true)}>
                          显示已淘汰
                        </button>
                      )}
                    </div>
                  ) : (
                    <div className="hero-monitor-shell">
                      <div
                        className={`hero-monitor${activeCandidate?.selected || activeCandidate?.primary ? " hero-monitor--selected" : ""}`}
                        data-hero-card={activeCandidate ? `${activeCandidate.version}-${activeCandidate.candidate}` : undefined}
                      >
                        {activeCandidate.fileFound && activeMediaUrl ? (
                          <button
                            type="button"
                            className="cand-frame-btn"
                            title="全屏细看"
                            onClick={openLightbox}
                          >
                            <div className="hero-frame-art">
                              {selectedEntry.mediaType === "video" ? (
                                <video
                                  ref={videoRef}
                                  src={activeMediaUrl}
                                  className="hero-media-video"
                                  data-testid="gen-hero-video"
                                  onLoadedMetadata={(event) => {
                                    const dur = event.currentTarget.duration;
                                    if (Number.isFinite(dur) && dur > 0) setVideoDurationSec(dur);
                                  }}
                                  onTimeUpdate={(event) => setVideoTimeSec(event.currentTarget.currentTime)}
                                  onPlay={() => setVideoPlaying(true)}
                                  onPause={() => setVideoPlaying(false)}
                                  onEnded={() => setVideoPlaying(false)}
                                />
                              ) : (
                                <img
                                  src={activeMediaUrl}
                                  alt={`${selectedEntry.objectLabel} v${activeCandidate.version} c${activeCandidate.candidate}`}
                                  className="hero-media-img"
                                  data-testid="gen-hero-image"
                                />
                              )}
                            </div>
                          </button>
                        ) : (
                          <div className="hero-frame-art">
                            <div className="hero-placeholder" data-testid="gen-hero-missing">
                              <AlertTriangle size={22} />
                              <strong>文件未就绪</strong>
                              <span>可在「任务」中免费重下</span>
                              <details className="v3-tech-details" style={{ marginTop: 4 }}>
                                <summary>文件名</summary>
                                <span>{activeCandidate.fileName}</span>
                              </details>
                            </div>
                          </div>
                        )}
                        <span className="cand-corner-tag">
                          v{activeCandidate.version}·{activeCandidate.candidate}
                        </span>
                        <div className="cand-corner-actions">
                          <button
                            type="button"
                            className="cand-glass-icon"
                            title="全屏细看"
                            aria-label="全屏细看"
                            onClick={openLightbox}
                          >
                            <Maximize2 size={13} />
                          </button>
                        </div>
                      </div>
                    </div>
                  )}
                </div>

                {/* 视频播控与四态选片审核栏 */}
                <div className="stage-transport">
                  {selectedEntry.mediaType === "video" && (
                    <div className="transport-group">
                      <button
                        type="button"
                        className="btn btn-sm"
                        data-testid="gen-video-play-toggle"
                        disabled={!activeCandidate?.fileFound}
                        onClick={handleVideoToggle}
                      >
                        {videoPlaying ? <Pause size={13} /> : <Play size={13} />}
                        {videoPlaying ? "暂停" : "播放"}
                      </button>
                      <button
                        type="button"
                        className="btn btn-sm"
                        data-testid="gen-video-prev-frame"
                        disabled={!activeCandidate?.fileFound}
                        onClick={() => handleVideoStepFrame(-1)}
                      >
                        <SkipBack size={13} />
                        -1 帧
                      </button>
                      <button
                        type="button"
                        className="btn btn-sm"
                        data-testid="gen-video-next-frame"
                        disabled={!activeCandidate?.fileFound}
                        onClick={() => handleVideoStepFrame(1)}
                      >
                        <SkipForward size={13} />
                        +1 帧
                      </button>
                      <div className="video-scrubber-row">
                        <input
                          type="range"
                          min={0}
                          max={videoDurationSec}
                          step={1 / 24}
                          value={videoTimeSec}
                          aria-label="视频时间进度"
                          data-testid="gen-video-range"
                          className="video-scrubber-range"
                          disabled={!activeCandidate?.fileFound}
                          onChange={(e) => handleVideoSeek(Number(e.target.value))}
                        />
                        <span className="rail-item-sub" style={{ fontVariantNumeric: "tabular-nums" }}>
                          {videoTimeSec.toFixed(1)}s / {videoDurationSec.toFixed(1)}s
                        </span>
                      </div>
                      {(compareMode || visibleCandidates.length > 1) && (
                        <button
                          type="button"
                          className={`btn btn-sm ${compareVideoSync ? "btn-soft" : ""}`}
                          data-testid="gen-video-sync-toggle"
                          onClick={() => setCompareVideoSync((prev) => !prev)}
                        >
                          {compareVideoSync ? "同步" : "独立"}
                        </button>
                      )}
                    </div>
                  )}

                  {activeCandidate && (
                    <div className="transport-group" data-testid="gen-pick-actions" style={{ marginInlineStart: "auto" }}>
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        data-testid="gen-pick-select"
                        disabled={isReadOnly || actionBusy || !activeCandidate.fileFound}
                        onClick={() => void handleSelectCandidate(selectedEntry, activeCandidate)}
                      >
                        <Check size={13} />
                        选用
                      </button>
                      <button
                        type="button"
                        className="btn btn-ok btn-sm"
                        data-testid="gen-review-accepted"
                        disabled={isReadOnly || actionBusy || !activeCandidate.fileFound}
                        onClick={() => void handleReviewDecision(selectedEntry, activeCandidate, "accepted")}
                      >
                        通过
                      </button>
                      <button
                        type="button"
                        className="btn btn-warn btn-sm"
                        data-testid="gen-review-recheck"
                        disabled={isReadOnly || actionBusy || !activeCandidate.fileFound}
                        onClick={() => void handleReviewDecision(selectedEntry, activeCandidate, "needs-recheck")}
                      >
                        重看
                      </button>
                      <button
                        type="button"
                        className="btn btn-danger btn-sm"
                        data-testid="gen-review-rejected"
                        disabled={isReadOnly || actionBusy}
                        onClick={() => void handleReviewDecision(selectedEntry, activeCandidate, "rejected")}
                      >
                        淘汰
                      </button>
                    </div>
                  )}
                </div>

                {/* 底部胶片条：全部候选并排对照 */}
                <section className="filmstrip-dock" data-testid="gen-filmstrip" aria-label="全部候选并排对照">
                  <div
                    className={`filmstrip-grid${visibleCandidates.length === 2 ? " filmstrip-grid--two" : visibleCandidates.length >= 4 ? " filmstrip-grid--four" : ""}`}
                  >
                    {visibleCandidates.map((cand, idx) => {
                      const thumbUrl = resolveCandidateSrc(cand.relativePath, projectRoot);
                      const isActive = idx === selectedCandIndex;
                      const isSel = cand.selected || cand.primary;
                      return (
                        <article
                          key={`${cand.version}-${cand.candidate}`}
                          className={`cand-tile${isSel ? " cand-tile--selected" : ""}${isActive ? " cand-tile--focused" : ""}`}
                          data-testid={`gen-filmstrip-${cand.version}-${cand.candidate}`}
                        >
                          <div className="cand-frame-wrap">
                            <button
                              type="button"
                              className="cand-frame-btn"
                              title="预览"
                              onClick={() => setSelectedCandIndex(idx)}
                            >
                              <div className="cand-frame-art">
                                {cand.fileFound && thumbUrl && selectedEntry.mediaType === "image" ? (
                                  <img src={thumbUrl} alt={cand.fileName} className="filmstrip-thumb" />
                                ) : (
                                  <div className="filmstrip-thumb">
                                    {selectedEntry.mediaType === "video" ? <Film size={16} /> : "未就绪"}
                                  </div>
                                )}
                              </div>
                            </button>
                            <span className="cand-corner-tag">
                              v{cand.version}·{cand.candidate}
                            </span>
                          </div>
                          <div className="cand-bar">
                            <span className={cand.selected ? "cand-state-text cand-state-text--selected" : "cand-state-text"}>
                              {cand.selected ? "已选用" : cand.reviewStatusLabel}
                              {cand.knownDefects && cand.knownDefects.length > 0 ? ` · 瑕疵${cand.knownDefects.length}` : ""}
                            </span>
                            {cand.source && (
                              <span className="rail-badge" data-testid={`gen-filmstrip-source-${cand.version}-${cand.candidate}`}>
                                {cand.source === "imported" ? "外部导入" : "项目生成"}
                              </span>
                            )}
                            <button
                              type="button"
                              className="btn btn-sm btn-soft"
                              onClick={() => setSelectedCandIndex(idx)}
                            >
                              {isActive ? "当前" : "预览"}
                            </button>
                          </div>
                          {(cand.platform || cand.model || cand.note) && (
                            <div
                              className="rail-item-sub"
                              style={{ padding: "0 8px 6px", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}
                              title={[cand.platform, cand.model, cand.note].filter(Boolean).join(" · ")}
                            >
                              {[cand.platform, cand.model, cand.note].filter(Boolean).join(" · ")}
                            </div>
                          )}
                        </article>
                      );
                    })}
                  </div>
                </section>
              </>
            )
          ) : (
            /* 任务模式中区：待续做清单 + 5 段式实时进度轨 + 失败恢复 */
            <div className="tasks-shell">
              {selectedTask === null ? (
                <div className="hero-placeholder">
                  <Layers size={24} />
                  <strong>暂无任务</strong>
                </div>
              ) : (
                <section className="task-hero-card" data-testid="gen-task-detail">
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, flexWrap: "wrap" }}>
                    <div>
                      <h2 className="stage-title">
                        {selectedTask.generation?.item
                          ? `${generationCategoryLabel(selectedTask.generation.item.category)} · ${batchItemObjectLabel(selectedTask.generation.item, objectLabelLookup)} · ${readablePurposeLabel(selectedTask.generation.item.purpose)}`
                          : "任务详情"}
                      </h2>
                      <p className="rail-item-sub" style={{ marginTop: 4 }}>
                        模型：{selectedTask.generation?.item.model ?? "默认"} · {resolveTaskPlatformLabel(selectedTask)}
                        {selectedTask.progressHint ? ` · ${selectedTask.progressHint}` : ""}
                      </p>
                    </div>
                    <span className={`rail-badge is-${taskStatusBadge(selectedTask).tone}`}>
                      {taskStatusBadge(selectedTask).text}
                    </span>
                  </div>

                  {/* 5 段式进度轨 */}
                  <div className="stage-rail" data-testid="gen-task-stage-rail">
                    {stageFiveSteps.map((step) => (
                      <div key={step.key} className={`stage-node is-${step.status}`}>
                        <span className="stage-node-label">{step.label}</span>
                        <span className="stage-node-state">{step.text}</span>
                      </div>
                    ))}
                  </div>

                  {selectedTask.result?.ok === false && (
                    <div className="upstream-banner" style={{ borderRadius: "var(--radius-control)" }}>
                      <span>{selectedTask.result.error.message}</span>
                    </div>
                  )}

                  <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }} data-testid="gen-task-recovery-actions">
                    {(selectedTask.failureClass === "local-save-failed" || selectedTask.result?.ok === false && selectedTask.result.error.failureClass === "local-save-failed") && (
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        data-testid="gen-task-redownload"
                        disabled={isReadOnly || actionBusy}
                        onClick={() => void handleTaskAction(selectedTask.id, "redownload")}
                      >
                        <Download size={13} />
                        免费重下
                      </button>
                    )}

                    {(selectedTask.failureClass === "remote-unknown"
                      || selectedTask.lifecycleState === "submission-uncertain"
                      || isRecoverableInterruptedPaidTask(selectedTask)) && (
                      <button
                        type="button"
                        className="btn btn-soft btn-sm"
                        data-testid="gen-task-recheck"
                        disabled={isReadOnly || actionBusy}
                        onClick={() => void handleTaskAction(selectedTask.id, "recheck")}
                      >
                        <Search size={13} />
                        {isRecoverableInterruptedPaidTask(selectedTask) ? "重查续下" : "重查状态"}
                      </button>
                    )}

                    {(classifyTaskRetryAction(selectedTask) === "retry-mock"
                      || classifyTaskRetryAction(selectedTask) === "retry-libtv-confirm") && (
                      <button
                        type="button"
                        className="btn btn-warn btn-sm"
                        data-testid="gen-task-retry"
                        disabled={isReadOnly || actionBusy}
                        onClick={() => handleRetryTaskClick(selectedTask)}
                      >
                        <RotateCcw size={13} />
                        重试
                      </button>
                    )}

                    {classifyTaskRetryAction(selectedTask) === "requote-dreamina" && (
                      <button
                        type="button"
                        className="btn btn-warn btn-sm"
                        data-testid="gen-task-requote"
                        disabled={actionBusy}
                        onClick={() => navigateToTaskOriginStep(selectedTask)}
                      >
                        <RotateCcw size={13} />
                        重新生成
                      </button>
                    )}

                    {selectedTask.lifecycleState === "paused-for-auth" && (
                      <button
                        type="button"
                        className="btn btn-soft btn-sm"
                        data-testid="gen-task-open-app-settings"
                        onClick={() => navigate("app-settings")}
                      >
                        <Settings size={13} />
                        平台设置
                      </button>
                    )}

                    {(selectedTask.state === "queued" || selectedTask.state === "running") && (
                      <button
                        type="button"
                        className="btn btn-danger btn-sm"
                        data-testid="gen-task-cancel"
                        disabled={isReadOnly || actionBusy}
                        onClick={() => void handleTaskAction(selectedTask.id, "cancel")}
                      >
                        <X size={13} />
                        {selectedTask.platformReceipt ? "停止跟踪" : "取消排队"}
                      </button>
                    )}
                  </div>
                  <details className="v3-tech-details" data-testid="gen-task-tech-details">
                    <summary>任务信息</summary>
                    <p className="rail-item-sub" style={{ whiteSpace: "normal", marginTop: 4 }}>
                      任务编号：{selectedTask.id}
                      {selectedTask.generation?.item ? ` · 内部对象：${selectedTask.generation.item.objectId}` : ""}
                      {selectedTask.generation ? ` · 批次：${selectedTask.generation.batchId}` : ""}
                    </p>
                  </details>
                </section>
              )}
            </div>
          )}
        </main>

        {/* 右栏双页签：详情 / 账本 */}
        <aside
          className={`gen-inspector${!isInspectorDrawerMode && !inspectorOpen ? " is-collapsed-desktop is-collapsed" : ""}${isInspectorDrawerMode && inspectorDrawerOpen ? " is-drawer-open" : ""}`}
          aria-label="素材详情与账本"
        >
          <div className="inspector-head">
            <div className="anchor-tabs anchor-tabs--insp" role="tablist" aria-label="右侧信息切换">
              <button
                type="button"
                role="tab"
                aria-selected={inspectorTab === "detail"}
                className={`anchor-tab ${inspectorTab === "detail" ? "is-active" : ""}`}
                data-testid="gen-inspector-tab-detail"
                onClick={() => setInspectorTab("detail")}
              >
                详情
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={inspectorTab === "ledger"}
                className={`anchor-tab ${inspectorTab === "ledger" ? "is-active" : ""}`}
                data-testid="gen-inspector-tab-ledger"
                onClick={() => setInspectorTab("ledger")}
              >
                账本
              </button>
            </div>
          </div>

          {ledger !== null && inspectorTab === "ledger" && (
            <div
              data-testid="ledger-dual-totals"
              style={{
                padding: "8px 10px",
                borderBottom: "1px solid var(--wb-hairline)",
                background: "var(--wb-panel-2)",
                display: "flex",
                flexDirection: "column",
                gap: 6,
                flexShrink: 0,
              }}
            >
              <div className="ledger-compare-grid">
                <div className="detail-kv" data-testid="gen-ledger-estimated-col">
                  <div className="detail-k">按表估算</div>
                  <div className="detail-v" data-testid="ledger-estimated-total">
                    {resolveLedgerEstimatedTotal(ledger)} 点
                  </div>
                </div>
                <div className="detail-kv" data-testid="gen-ledger-actual-col">
                  <div className="detail-k">平台实扣</div>
                  <div className="detail-v" data-testid="ledger-actual-total">
                    {ledger.costKind === "simulated"
                      ? "0 点（模拟）"
                      : `${resolveLedgerActualTotal(ledger)} 点`}
                  </div>
                </div>
              </div>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
                <span className="rail-item-sub" data-testid="ledger-mode-note" style={{ whiteSpace: "normal", flex: 1 }}>
                  {resolveLedgerModeNoteText(ledger)}
                </span>
                <button
                  type="button"
                  className="btn btn-sm"
                  data-testid="gen-ledger-export"
                  disabled={actionBusy}
                  onClick={() => void handleExportLedgerCsv()}
                >
                  <Download size={12} />
                  导出 CSV
                </button>
              </div>
            </div>
          )}

          {inspectorTab === "detail" ? (
            <>
              <div className="inspector-body" data-testid="gen-detail-panel">
                {leftMode === "pick" && selectedEntry ? (
                  <>
                    <div className="insp-sec">
                      <div className="insp-sec-title">对象</div>
                      <div className="insp-kv">
                        <span className="insp-k">名称</span>
                        <span className="insp-v">{selectedEntry.objectLabel}</span>
                        <span className="insp-k">类型</span>
                        <span className="insp-v">{selectedEntry.categoryLabel}</span>
                        {activeCandidate?.source && (
                          <>
                            <span className="insp-k">来源</span>
                            <span className="insp-v" data-testid="gen-detail-source">
                              {activeCandidate.source === "imported" ? "外部导入" : "项目生成"}
                            </span>
                          </>
                        )}
                        {activeCandidate?.platform && (
                          <>
                            <span className="insp-k">平台</span>
                            <span className="insp-v" data-testid="gen-detail-platform">
                              {activeCandidate.platform}
                            </span>
                          </>
                        )}
                        <span className="insp-k">模型</span>
                        <span className="insp-v" data-testid="gen-detail-model">
                          {activeCandidate?.model || selectedEntry.model || "默认模型"}
                        </span>
                        {activeCandidate?.note && (
                          <>
                            <span className="insp-k">备注</span>
                            <UserText as="span" className="insp-v" data-testid="gen-detail-note">
                              {activeCandidate.note}
                            </UserText>
                          </>
                        )}
                        <span className="insp-k">规格</span>
                        <span className="insp-v">
                          {selectedEntry.aspect ?? "16:9"}
                          {selectedEntry.mediaType === "video" ? ` / ${selectedEntry.durationSec ?? 5}s` : ""}
                        </span>
                        <span className="insp-k">候选</span>
                        <span className="insp-v">{selectedEntry.candidates.length} 版</span>
                      </div>
                    </div>

                    <div className="insp-sec">
                      <div className="insp-sec-title">参考</div>
                      {selectedEntry.references.length === 0 ? (
                        <div className="insp-empty-refs">无</div>
                      ) : (
                        <div className="insp-ref-list">
                          {selectedEntry.references.map((ref, idx) => (
                            <div key={idx} className="insp-ref-row">
                              <span>
                                <span>{`图 ${idx + 1}`}</span>
                                {" · "}
                                <UserText>{ref.label}</UserText>
                              </span>
                              {ref.version && <span className="rail-item-sub">{ref.version}</span>}
                            </div>
                          ))}
                        </div>
                      )}
                    </div>

                    <div className="insp-sec">
                      <div className="insp-sec-title">提示词</div>
                      <div className="insp-prompt-box">
                        {activeCandidate?.prompt || selectedEntry.prompt ? (
                          <UserText>{activeCandidate?.prompt || selectedEntry.prompt}</UserText>
                        ) : (
                          "无"
                        )}
                      </div>
                    </div>

                    {activeCandidate && (
                      <div className="insp-sec">
                        <div className="insp-sec-title">瑕疵</div>
                        <div className="darkroom-defects-box" data-testid="gen-defects-editor">
                          <div className="darkroom-defect-list" data-testid="gen-candidate-defects">
                            {(activeCandidate.knownDefects ?? []).length === 0 ? (
                              <span className="insp-empty-refs">无</span>
                            ) : (
                              (activeCandidate.knownDefects ?? []).map((defect, idx) => (
                                <span key={`${defect}-${idx}`} className="darkroom-defect-chip">
                                  <UserText>{defect}</UserText>
                                  <button
                                    type="button"
                                    aria-label={`移除瑕疵 ${defect}`}
                                    title={`移除瑕疵 ${defect}`}
                                    data-testid={`gen-defect-remove-${idx}`}
                                    disabled={isReadOnly || actionBusy}
                                    onClick={() => {
                                      const next = (activeCandidate.knownDefects ?? []).filter((_, i) => i !== idx);
                                      void handleSaveCandidateDefects(selectedEntry, activeCandidate, next);
                                    }}
                                  >
                                    <X size={11} />
                                  </button>
                                </span>
                              ))
                            )}
                          </div>

                          <div className="darkroom-defect-presets">
                            {["手部畸形", "服饰穿帮", "面部走样", "画面模糊", "多余物体"].map((preset) => {
                              const currentList = activeCandidate.knownDefects ?? [];
                              const hasPreset = currentList.includes(preset);
                              return (
                                <button
                                  key={preset}
                                  type="button"
                                  disabled={isReadOnly || actionBusy}
                                  className={`filter-chip ${hasPreset ? "is-active" : ""}`}
                                  onClick={() => {
                                    const next = hasPreset
                                      ? currentList.filter((d) => d !== preset)
                                      : [...currentList, preset];
                                    void handleSaveCandidateDefects(selectedEntry, activeCandidate, next);
                                  }}
                                >
                                  {preset}
                                </button>
                              );
                            })}
                          </div>

                          <div className="darkroom-defect-form">
                            <input
                              type="text"
                              className="field-input"
                              data-testid="gen-defect-input"
                              placeholder="自定义瑕疵…"
                              disabled={isReadOnly}
                              value={defectDraftInput}
                              onChange={(e) => setDefectDraftInput(e.target.value)}
                              onKeyDown={(e) => {
                                if (isImeComposing(e)) return;
                                if (e.key === "Enter" && !isReadOnly && !actionBusyRef.current && !actionBusy && defectDraftInput.trim()) {
                                  e.preventDefault();
                                  void handleAddCustomDefect(selectedEntry, activeCandidate);
                                }
                              }}
                            />
                            <button
                              type="button"
                              className="btn btn-sm btn-soft"
                              data-testid="gen-defect-add"
                              disabled={isReadOnly || actionBusy || defectDraftInput.trim().length === 0}
                              onClick={() => {
                                void handleAddCustomDefect(selectedEntry, activeCandidate);
                              }}
                            >
                              <Plus size={12} />
                              添加
                            </button>
                            {(activeCandidate.knownDefects ?? []).length > 0 && (
                              <button
                                type="button"
                                className="btn btn-sm"
                                data-testid="gen-defect-clear"
                                disabled={isReadOnly || actionBusy}
                                onClick={() => void handleSaveCandidateDefects(selectedEntry, activeCandidate, [])}
                              >
                                清空
                              </button>
                            )}
                          </div>
                        </div>
                      </div>
                    )}
                  </>
                ) : leftMode === "tasks" && selectedTask ? (
                  <>
                    <div className="insp-sec">
                      <div className="insp-sec-title">任务</div>
                      <div className="insp-kv">
                        <span className="insp-k">名称</span>
                        <span className="insp-v">
                          {selectedTask.generation?.item
                            ? `${generationCategoryLabel(selectedTask.generation.item.category)} · ${batchItemObjectLabel(selectedTask.generation.item, objectLabelLookup)}`
                            : "任务记录"}
                        </span>
                        <span className="insp-k">状态</span>
                        <span className="insp-v">{taskStatusBadge(selectedTask).text}</span>
                        <span className="insp-k">模型</span>
                        <span className="insp-v">{selectedTask.generation?.item.model ?? "默认"}</span>
                        <span className="insp-k">估算</span>
                        <span className="insp-v">{selectedTask.generation?.estimatedAmount ?? 0} 点</span>
                        <span className="insp-k">实扣</span>
                        <span className="insp-v">
                          {selectedTask.actualCredits !== undefined
                            ? `${selectedTask.actualCredits} 点`
                            : isRealPlatformTask(selectedTask, selectedTask.generation?.item.platform ?? "mock")
                              ? "待回报"
                              : "0 点（模拟）"}
                        </span>
                      </div>
                    </div>

                    <div className="insp-sec">
                      <div className="insp-sec-title">参考</div>
                      {selectedTask.generation && selectedTask.generation.item.references.length > 0 ? (
                        <>
                          <div className="insp-ref-list">
                            {selectedTask.generation.item.references.map((ref, idx) => {
                              const shortName = (ref as { label?: string }).label || ref.path.split(/[\\/]/u).pop() || ref.path;
                              return (
                                <div key={idx} className="insp-ref-row">
                                  <span>{idx + 1}. {shortName}（v{ref.version}）</span>
                                </div>
                              );
                            })}
                          </div>
                          <details className="v3-tech-details" data-testid="gen-task-refs-tech-details" style={{ marginTop: 6 }}>
                            <summary>参考路径</summary>
                            <div className="rail-item-sub" style={{ whiteSpace: "normal", marginTop: 4 }}>
                              {selectedTask.generation.item.references.map((ref, idx) => (
                                <p key={idx}>{idx + 1}. {ref.path} · v{ref.version} · {ref.sha256}</p>
                              ))}
                            </div>
                          </details>
                        </>
                      ) : (
                        <div className="insp-empty-refs">无</div>
                      )}
                    </div>

                    <div className="insp-sec">
                      <div className="insp-sec-title">提示词</div>
                      <div className="insp-prompt-box">
                        {selectedTask.generation?.item.prompt ? <UserText>{selectedTask.generation.item.prompt}</UserText> : "无"}
                      </div>
                    </div>
                  </>
                ) : (
                  <div className="insp-empty-refs">未选择条目</div>
                )}
              </div>

              {(leftMode === "pick" && selectedEntry) || (leftMode === "tasks" && selectedTask) ? (
                <div className="inspector-foot" data-testid="gen-detail-foot">
                  <div className="insp-foot-actions">
                    {leftMode === "pick" && selectedEntry ? (
                      selectedEntry.kindGroup === "setting" ? (
                        <button
                          type="button"
                          className="btn btn-soft"
                          data-testid="gen-detail-jump-step"
                          onClick={() => {
                            const targetSettingId = selectedEntry.settingId ?? selectedEntry.objectId;
                            if (targetSettingId) setSettingEntityHandoff(targetSettingId);
                            navigate("settings");
                          }}
                        >
                          <ArrowUpRight size={14} />
                          <span>去第 2 步</span>
                        </button>
                      ) : selectedEntry.kindGroup === "keyframe" ? (
                        <button
                          type="button"
                          className="btn btn-soft"
                          data-testid="gen-detail-jump-step"
                          onClick={() => navigate("images", selectedEntry.shotId ? { shot: selectedEntry.shotId } : undefined)}
                        >
                          <ArrowUpRight size={14} />
                          <span>去第 4 步</span>
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="btn btn-soft"
                          data-testid="gen-detail-jump-step"
                          onClick={() => navigate("videos", selectedEntry.shotId ? { shot: selectedEntry.shotId } : undefined)}
                        >
                          <ArrowUpRight size={14} />
                          <span>去第 5 步</span>
                        </button>
                      )
                    ) : selectedTask ? (
                      <button
                        type="button"
                        className="btn btn-soft"
                        data-testid="gen-detail-jump-step"
                        onClick={() => navigateToTaskOriginStep(selectedTask)}
                      >
                        <ArrowUpRight size={14} />
                        <span>{resolveTaskOriginStep(selectedTask).label}</span>
                      </button>
                    ) : null}
                    {leftMode === "tasks"
                      && selectedTask
                      && (classifyTaskRetryAction(selectedTask) === "retry-mock"
                        || classifyTaskRetryAction(selectedTask) === "retry-libtv-confirm") && (
                      <button
                        type="button"
                        className="btn btn-soft"
                        data-testid="gen-detail-retry"
                        disabled={isReadOnly || actionBusy}
                        onClick={() => handleRetryTaskClick(selectedTask)}
                      >
                        <RotateCcw size={14} />
                        <span>重试</span>
                      </button>
                    )}
                    {leftMode === "tasks" && selectedTask && classifyTaskRetryAction(selectedTask) === "requote-dreamina" && (
                      <button
                        type="button"
                        className="btn btn-soft"
                        data-testid="gen-detail-requote"
                        disabled={actionBusy}
                        onClick={() => navigateToTaskOriginStep(selectedTask)}
                      >
                        <RotateCcw size={14} />
                        <span>重新生成</span>
                      </button>
                    )}
                  </div>
                </div>
              ) : null}
            </>
          ) : (
            /* 账本 Tab：唯一汇总在顶部 ledger-dual-totals，此处展示摘要、筛选与明细列表 */
            <div className="inspector-body" data-testid="gen-ledger-panel">
              {ledgerError !== null ? (
                <div className="ledger-error-box">
                  <p className="rail-item-sub" style={{ color: "var(--wb-danger)", whiteSpace: "normal" }}>读取失败：{ledgerError}</p>
                  <button type="button" className="btn btn-sm" onClick={() => void loadWorkspaceData(false)}>
                    重试
                  </button>
                </div>
              ) : ledger === null ? (
                <p className="rail-item-sub">{ledgerLoading ? "加载中…" : "暂无记录"}</p>
              ) : (
                <>
                  <p className="rail-item-sub" data-testid="gen-ledger-summary-text">
                    {ledgerSummaryText(
                      ledger.summary,
                      ledger.costKind,
                      ledger.costKind === "real"
                        ? "dreamina"
                        : ledger.costKind === "estimated" || ledger.costKind === "mixed"
                          ? "libtv"
                          : "mock",
                    )}
                  </p>

                  <div className="filter-chips">
                    {(
                      [
                        ["rows", "明细"],
                        ["byShot", "按对象"],
                        ["byType", "按类别"],
                      ] as const
                    ).map(([scope, label]) => (
                      <button
                        key={scope}
                        type="button"
                        className={`filter-chip ${ledgerScope === scope ? "is-active" : ""}`}
                        onClick={() => setLedgerScope(scope)}
                      >
                        {label}
                      </button>
                    ))}
                  </div>

                  {ledgerScope === "rows" && (
                    <div className="filter-chips">
                      {(
                        [
                          ["all", "全部"],
                          ["setting", "设定"],
                          ["keyframe", "关键帧"],
                          ["video", "视频"],
                        ] as const
                      ).map(([k, label]) => (
                        <button
                          key={k}
                          type="button"
                          className={`filter-chip ${ledgerTypeFilter === k ? "is-active" : ""}`}
                          onClick={() => setLedgerTypeFilter(k)}
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                  )}

                  {exportedCsvPreview && (
                    <div className="ledger-row-item" data-testid="gen-ledger-csv-receipt">
                      <div className="ledger-row-line">
                        <strong>已导出：{exportedCsvPreview.fileName}</strong>
                        <button
                          type="button"
                          className="btn btn-icon-sm"
                          aria-label="关闭导出提示"
                          title="关闭导出提示"
                          onClick={() => setExportedCsvPreview(null)}
                        >
                          <X size={12} />
                        </button>
                      </div>
                    </div>
                  )}

                  <div className="ledger-row-list">
                    {ledgerScope === "rows" ? (
                      filteredLedgerRows.length === 0 ? (
                        <p className="rail-item-sub">暂无记录</p>
                      ) : (
                        filteredLedgerRows.map((row) => {
                          const rowIsReal = isRealPlatformId(row.platform) || row.costKind === "real" || row.costKind === "estimated";
                          return (
                            <div key={row.taskId} className="ledger-row-item" data-testid={`gen-ledger-row-${row.taskId}`}>
                              <div className="ledger-row-line">
                                <strong>{humanizeObjectId(row.objectId, row.category, objectLabelLookup)}</strong>
                                <span className="rail-item-sub">{platformDisplayLabel(row.platform)}</span>
                              </div>
                              <div className="ledger-row-line" style={{ color: "var(--wb-ink-2)" }}>
                                <span>估算 {resolveLedgerRowEstimated(row)} 点</span>
                                <span>
                                  实扣 {rowIsReal
                                    ? (row.actualCredits !== undefined ? `${row.actualCredits} 点` : "未知")
                                    : "0（模拟）"}
                                </span>
                              </div>
                            </div>
                          );
                        })
                      )
                    ) : ledgerScope === "byShot" ? (
                      Object.entries(ledger.byShot).length === 0 ? (
                        <p className="rail-item-sub">暂无记录</p>
                      ) : (
                        (Object.entries(ledger.byShot) as Array<[string, LedgerSummary]>).map(([shotKey, sum]) => (
                          <div key={shotKey} className="ledger-row-item">
                            <div className="ledger-row-line">
                              <strong>{humanizeObjectId(shotKey, undefined, objectLabelLookup)}</strong>
                              <span>{sum.count} 次</span>
                            </div>
                            <div className="ledger-row-line" style={{ color: "var(--wb-ink-2)" }}>
                              <span>估算 {resolveLedgerSummaryEstimated(sum, ledger.costKind)} 点</span>
                              <span>实扣 {sum.realActualCreditsTotal ?? sum.actualCreditsTotal ?? sum.actualCredits ?? 0} 点</span>
                            </div>
                          </div>
                        ))
                      )
                    ) : (
                      Object.entries(ledger.byType).length === 0 ? (
                        <p className="rail-item-sub">暂无记录</p>
                      ) : (
                        (Object.entries(ledger.byType) as Array<[string, LedgerSummary]>).map(([catKey, sum]) => (
                          <div key={catKey} className="ledger-row-item">
                            <div className="ledger-row-line">
                              <strong>{generationCategoryLabel(catKey)}</strong>
                              <span>{sum.count} 次</span>
                            </div>
                            <div className="ledger-row-line" style={{ color: "var(--wb-ink-2)" }}>
                              <span>估算 {resolveLedgerSummaryEstimated(sum, ledger.costKind)} 点</span>
                              <span>实扣 {sum.realActualCreditsTotal ?? sum.actualCreditsTotal ?? sum.actualCredits ?? 0} 点</span>
                            </div>
                          </div>
                        ))
                      )
                    )}
                  </div>
                  {(ledger.rows.length > 0 || Object.keys(ledger.byShot).length > 0) && (
                    <details className="v3-tech-details" data-testid="gen-ledger-tech-details">
                      <summary>原始明细</summary>
                      <div className="rail-item-sub" style={{ whiteSpace: "normal", marginTop: 4 }}>
                        {Object.keys(ledger.byShot).length > 0 && (
                          <p>对象标识：{Object.keys(ledger.byShot).join("、")}</p>
                        )}
                        {ledger.rows.map((row) => (
                          <p key={row.taskId}>{row.objectId} · {row.taskId}</p>
                        ))}
                      </div>
                    </details>
                  )}
                </>
              )}
            </div>
          )}
        </aside>
      </div>

      {/* 导入素材弹窗 */}
      {ingestOpen && (
        <FocusTrapDialog
          label="导入素材"
          className="wb-modal-backdrop"
          onClose={() => {
            if (!actionBusy) setIngestOpen(false);
          }}
          onMouseDown={(event) => {
            if (event.target === event.currentTarget && !actionBusy) setIngestOpen(false);
          }}
        >
          <div className="wb-dialog darkroom-ingest-modal" data-testid="gen-ingest-dialog">
            <div className="wb-dialog-head">
              <strong className="wb-dialog-title">导入素材</strong>
              <button
                type="button"
                className="btn btn-icon-sm"
                aria-label="关闭"
                title="关闭"
                disabled={actionBusy}
                onClick={() => setIngestOpen(false)}
              >
                <X size={14} />
              </button>
            </div>

            <div className="wb-dialog-body">
              <div className="wb-seg-pill" role="tablist" aria-label="导入方式">
                <button
                  type="button"
                  role="tab"
                  disabled={actionBusy}
                  className={ingestMode === "batch" ? "is-active" : undefined}
                  aria-selected={ingestMode === "batch"}
                  onClick={() => setIngestMode("batch")}
                >
                  按目录
                </button>
                <button
                  type="button"
                  role="tab"
                  disabled={actionBusy}
                  className={ingestMode === "files" ? "is-active" : undefined}
                  aria-selected={ingestMode === "files"}
                  onClick={() => setIngestMode("files")}
                >
                  按文件
                </button>
              </div>

              {ingestError && (
                <p role="alert" data-testid="gen-ingest-error" className="text-xs text-[var(--wb-danger)]">
                  {ingestError}
                </p>
              )}

              {ingestMode === "batch" ? (
              <div className="space-y-2.5 text-xs">
                <div className="darkroom-ingest-row">
                  <button
                    type="button"
                    className="btn btn-sm btn-soft"
                    disabled={actionBusy}
                    data-testid="gen-ingest-pick-dir"
                    onClick={() => void handlePickIngestDirectory()}
                  >
                    <FolderOpen size={13} />
                    选目录
                  </button>
                  <input
                    type="text"
                    className="field-input"
                    data-testid="gen-ingest-dir-input"
                    placeholder="选择目录路径"
                    value={ingestDirPath}
                    onChange={(e) => setIngestDirPath(e.target.value)}
                  />
                </div>
                <div className="darkroom-ingest-row">
                  <label className="text-[var(--wb-ink-2)] shrink-0" htmlFor="gen-ingest-category">分类</label>
                  <select
                    id="gen-ingest-category"
                    className="field-select"
                    data-testid="gen-ingest-category"
                    value={ingestCategory}
                    onChange={(e) => setIngestCategory(e.target.value as typeof ingestCategory)}
                  >
                    <option value="auto">自动识别</option>
                    <option value="character">角色三视图</option>
                    <option value="scene">场景参考图</option>
                    <option value="prop">道具图</option>
                    <option value="style">风格</option>
                    <option value="transition">衔接帧</option>
                  </select>
                </div>
                <label className="flex items-center gap-2 text-[var(--wb-ink-2)]">
                  <input
                    type="checkbox"
                    checked={ingestEnableVariants}
                    data-testid="gen-ingest-enable"
                    onChange={(e) => setIngestEnableVariants(e.target.checked)}
                  />
                  <span>同时启用多视角</span>
                </label>
              </div>
            ) : (
              <div className="space-y-2.5 text-xs">
                <div className="darkroom-ingest-row">
                  <input
                    type="text"
                    className="field-input"
                    data-testid="gen-ingest-target-input"
                    placeholder="镜头-001/关键帧-01"
                    value={ingestTarget}
                    onChange={(e) => setIngestTarget(e.target.value)}
                  />
                </div>
                <div className="darkroom-ingest-row">
                  <input
                    type="text"
                    className="field-input"
                    data-testid="gen-ingest-file-path-input"
                    placeholder="输入文件路径，回车添加"
                    value={ingestManualPathInput}
                    onChange={(e) => setIngestManualPathInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (isImeComposing(e)) return;
                      if (e.key === "Enter" && ingestManualPathInput.trim()) {
                        e.preventDefault();
                        handleAddManualIngestPath();
                      }
                    }}
                  />
                  <button
                    type="button"
                    className="btn btn-sm btn-soft"
                    data-testid="gen-ingest-add-file-path"
                    disabled={actionBusy || ingestManualPathInput.trim().length === 0}
                    onClick={handleAddManualIngestPath}
                  >
                    <Plus size={13} />
                    添加
                  </button>
                </div>
                <div className="darkroom-ingest-row">
                  <button
                    type="button"
                    className="btn btn-sm btn-soft"
                    disabled={actionBusy}
                    data-testid="gen-ingest-pick-files"
                    onClick={() => void handlePickIngestFiles()}
                  >
                    <Upload size={13} />
                    选文件
                  </button>
                  <span className="text-[var(--wb-ink-2)]">
                    {effectiveIngestFiles.length > 0 ? `已选 ${effectiveIngestFiles.length} 个` : "未选文件"}
                  </span>
                </div>
              </div>
            )}

              <details className="v3-tech-details text-xs" data-testid="gen-ingest-provenance-details">
                <summary>记录来源信息（可选）</summary>
                <div className="space-y-2 pt-2">
                  <div className="darkroom-ingest-row">
                    <input
                      type="text"
                      className="field-input"
                      data-testid="gen-ingest-platform-input"
                      placeholder="平台（如 即梦 / Midjourney）"
                      value={ingestPlatform}
                      onChange={(e) => setIngestPlatform(e.target.value)}
                    />
                    <input
                      type="text"
                      className="field-input"
                      data-testid="gen-ingest-model-input"
                      placeholder="模型（如 Seedream / v6.1）"
                      value={ingestModel}
                      onChange={(e) => setIngestModel(e.target.value)}
                    />
                  </div>
                  <textarea
                    className="field-input"
                    rows={2}
                    data-testid="gen-ingest-prompt-input"
                    placeholder="提示词"
                    value={ingestPrompt}
                    onChange={(e) => setIngestPrompt(e.target.value)}
                  />
                  <input
                    type="text"
                    className="field-input"
                    data-testid="gen-ingest-note-input"
                    placeholder="备注"
                    value={ingestNote}
                    onChange={(e) => setIngestNote(e.target.value)}
                  />
                  {ingestMode === "batch" && (
                    <label className="flex items-center gap-2 text-[var(--wb-ink-2)]">
                      <input
                        type="checkbox"
                        checked={ingestSkipDuplicates}
                        data-testid="gen-ingest-skip-duplicates"
                        onChange={(e) => setIngestSkipDuplicates(e.target.checked)}
                      />
                      <span>跳过重复素材</span>
                    </label>
                  )}
                </div>
              </details>
            </div>

            <div className="wb-dialog-foot">
              <button type="button" className="btn btn-sm" disabled={actionBusy} onClick={() => setIngestOpen(false)}>
                取消
              </button>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                data-testid="gen-ingest-submit"
                disabled={
                  isReadOnly
                  || actionBusy
                  || (ingestMode === "batch"
                    ? ingestDirPath.trim().length === 0
                    : ingestTarget.trim().length === 0 || effectiveIngestFiles.length === 0)
                }
                onClick={() => void handleSubmitIngest()}
              >
                {actionBusy ? "导入中…" : "导入"}
              </button>
            </div>
          </div>
        </FocusTrapDialog>
      )}

      {/* 真实付费平台（LibTV）失败任务二次确认弹窗 */}
      {pendingRetryTask !== null && (
        <FocusTrapDialog
          label="确认重新提交付费生成"
          className="wb-modal-backdrop"
          onClose={() => {
            if (!actionBusy) setPendingRetryTask(null);
          }}
          onMouseDown={(event) => {
            if (event.target === event.currentTarget && !actionBusy) setPendingRetryTask(null);
          }}
        >
          <div className="wb-dialog darkroom-ingest-modal" data-testid="gen-retry-confirm-dialog">
            <div className="wb-dialog-head">
              <strong className="wb-dialog-title">确认重新提交付费生成</strong>
              <button
                type="button"
                className="btn btn-icon-sm"
                aria-label="关闭"
                title="关闭"
                disabled={actionBusy}
                onClick={() => setPendingRetryTask(null)}
              >
                <X size={14} />
              </button>
            </div>

            <div className="wb-dialog-body space-y-3">
              <div className="flex items-start gap-2 rounded border border-[var(--wb-warn)]/45 bg-[var(--diff-warn-bg)] px-3 py-2 text-xs text-[var(--wb-ink-1)]">
                <AlertTriangle size={14} className="shrink-0 mt-0.5 text-[var(--wb-warn)]" />
                <span>
                  该失败任务归属真实付费平台，重新提交可能再次扣除平台积分，请核对参数后确认。
                </span>
              </div>

              <div className="insp-kv">
                <span className="insp-k">平台</span>
                <span className="insp-v" data-testid="gen-retry-confirm-platform">
                  {resolveTaskPlatformLabel(pendingRetryTask)}
                </span>
                <span className="insp-k">对象</span>
                <span className="insp-v">
                  {pendingRetryTask.generation?.item
                    ? `${generationCategoryLabel(pendingRetryTask.generation.item.category)} · ${batchItemObjectLabel(pendingRetryTask.generation.item, objectLabelLookup)}`
                    : pendingRetryTask.id}
                </span>
                <span className="insp-k">模型</span>
                <span className="insp-v" data-testid="gen-retry-confirm-model">
                  {pendingRetryTask.generation?.item.model ?? "默认"}
                </span>
                <span className="insp-k">参数</span>
                <span className="insp-v" data-testid="gen-retry-confirm-params">
                  {formatRetryTaskParamsSummary(pendingRetryTask)}
                </span>
                <span className="insp-k">参考</span>
                <span className="insp-v">
                  {`${pendingRetryTask.generation?.item.references.length ?? 0} 张`}
                </span>
                <span className="insp-k">预估点数</span>
                <span className="insp-v" data-testid="gen-retry-confirm-credits">
                  {`${pendingRetryTask.generation?.estimatedAmount ?? 0} 点（按表估算，实际以平台扣费为准）`}
                </span>
              </div>
            </div>

            <div className="wb-dialog-foot">
              <button
                type="button"
                className="btn btn-sm"
                data-testid="gen-retry-confirm-cancel"
                disabled={actionBusy}
                onClick={() => setPendingRetryTask(null)}
              >
                取消
              </button>
              <button
                type="button"
                className="btn btn-warn btn-sm"
                data-testid="gen-retry-confirm-submit"
                disabled={isReadOnly || actionBusy}
                onClick={() => void handleConfirmPaidRetry()}
              >
                {actionBusy ? "提交中…" : "确认扣费并重试"}
              </button>
            </div>
          </div>
        </FocusTrapDialog>
      )}

      {/* 全屏暗房灯箱弹窗（ArrowLeft / ArrowRight 切图，Escape 关闭） */}
      {lightboxOpen && leftMode === "pick" && selectedEntry && activeCandidate && (
        <FocusTrapDialog
          label="全屏预览"
          className="wb-modal-backdrop"
          onClose={() => setLightboxOpen(false)}
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) setLightboxOpen(false);
          }}
        >
          <div className="wb-dialog--wave2a wb-dialog--lightbox" data-testid="gen-lightbox">
            <div className="wb-dialog-head">
              <strong className="wb-dialog-title">
                {selectedEntry.objectLabel} · v{activeCandidate.version} 候选 {activeCandidate.candidate}
              </strong>
              <button
                type="button"
                className="btn btn-icon-sm"
                aria-label="关闭"
                title="关闭"
                data-testid="gen-lightbox-close"
                onClick={() => setLightboxOpen(false)}
              >
                <X size={14} />
              </button>
            </div>
            <div className="lightbox-stage">
              {activeCandidate.fileFound && activeMediaUrl ? (
                selectedEntry.mediaType === "video" ? (
                  <video src={activeMediaUrl} controls className="lightbox-media" />
                ) : (
                  <img src={activeMediaUrl} alt={activeCandidate.fileName} className="lightbox-media" />
                )
              ) : (
                <p className="rail-item-sub">文件未就绪</p>
              )}
            </div>
            <div className="lightbox-prompt" data-testid="gen-lightbox-prompt">
              {activeCandidate.prompt || selectedEntry.prompt || "无提示词"}
            </div>
            <div className="wb-dialog-foot">
              <button
                type="button"
                className="btn btn-sm"
                data-testid="gen-lightbox-prev"
                disabled={visibleCandidates.length <= 1}
                onClick={() => setSelectedCandIndex((idx) => (idx <= 0 ? visibleCandidates.length - 1 : idx - 1))}
              >
                <ArrowLeft size={14} />
                上一张
              </button>
              <button
                type="button"
                className="btn btn-sm"
                data-testid="gen-lightbox-next"
                disabled={visibleCandidates.length <= 1}
                onClick={() => setSelectedCandIndex((idx) => (idx >= visibleCandidates.length - 1 ? 0 : idx + 1))}
              >
                下一张
                <ArrowRight size={14} />
              </button>
              <button
                type="button"
                className="btn btn-warn btn-sm"
                data-testid="gen-lightbox-recheck"
                disabled={isReadOnly || actionBusy || !activeCandidate.fileFound}
                onClick={() => void handleReviewDecision(selectedEntry, activeCandidate, "needs-recheck")}
              >
                重看
              </button>
              <button
                type="button"
                className="btn btn-danger btn-sm"
                data-testid="gen-lightbox-rejected"
                disabled={isReadOnly || actionBusy}
                onClick={() => void handleReviewDecision(selectedEntry, activeCandidate, "rejected")}
              >
                淘汰
              </button>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                data-testid="gen-lightbox-select"
                disabled={isReadOnly || actionBusy || !activeCandidate.fileFound}
                onClick={() => void handleSelectCandidate(selectedEntry, activeCandidate)}
              >
                选用
              </button>
            </div>
          </div>
        </FocusTrapDialog>
      )}
    </section>
  );
}
