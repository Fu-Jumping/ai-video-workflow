// Step 7 独立发布物料页（#/publish）：
// - 1:1 对齐暗房发布页（09-第7步发布-dark.png）与用户特例 5：
//   1. 左栏平台开关栏（抖音 / 快手独立拆开且快手支持「同抖音」/ 视频号 / 小红书 / B 站 / YouTube）+ 封面摘要；
//   2. 中栏文案编辑区（按平台 / 按物料双视图，AI 拟稿、标题备选、正文、标签、B 站主话题、防泄漏扫描）；
//   3. 右栏恢复实时手机端模拟预览框（主推/备选切换 + 顶部平台胶囊 + 底部四项完成度圆点条）；
//   4. 严禁渲染任何「搜索关键词」输入框，严禁读取顺序表文件；
//   5. 弹窗式封面裁切支持项目内多图挑选、16:9/3:4/4:3/6:7 比例切换、鼠标拖拽锁比例安全框与防偷跑生图授权确认。
import {
  Check,
  Copy,
  Crop,
  Heart,
  Image as ImageIcon,
  Lock,
  MessageCircle,
  PanelLeft,
  PanelRight,
  Pencil,
  Redo2,
  ShieldAlert,
  Smartphone,
  Star,
  Tag,
  Trash2,
  Plus,
  Undo2,
  Upload,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";

import { FocusTrapDialog } from "../../components/focus-trap-dialog.js";
import { UserText } from "../../components/user-text.js";
import { Badge } from "../../components/ui/badge.js";
import { Button } from "../../components/ui/button.js";
import { Input } from "../../components/ui/input.js";
import { ApiError } from "../../lib/api-client.js";
import { getDesktopBridge } from "../../lib/desktop.js";
import { mediaFileUrl } from "../../lib/media-files.js";
import { registerNavigationGuard } from "../../lib/router.js";
import {
  clearHotExitStash,
  computeHotExitBaseHash,
  isPlainObject,
  readHotExitStash,
  registerUnsavedSource,
  saveHotExitStash,
} from "../../lib/hot-exit-stash.js";
import {
  eventMatchesWorkspacePaths,
  ExternalFilesChangedBanner,
  isFocusInEditableControl,
  useExternalWorkspaceSync,
} from "../../components/workspace/external-files-changed-banner.js";
import { ExternalHandoffButton } from "../../components/workspace/external-handoff-button.js";
import { useWriteMode } from "../../lib/shell-status.js";
import { useNarrowViewport } from "../../lib/use-narrow-viewport.js";
import { cn } from "../../lib/utils.js";
import {
  COVER_RATIOS,
  PUBLISH_PLATFORM_IDS,
  PUBLISH_PLATFORM_META,
  createEmptyPublishBundle,
  evaluatePlatformMetrics,
  getSafeZoneGuides,
  type CoverRatio,
  type PublishBundle,
  type PublishPlatformCopy,
  type PublishPlatformId,
} from "../../../service/publish/types.js";
import { scanPublishBundleLeaks, type PublishLeakHit } from "../../../service/publish/leak-scan.js";
import {
  publishClient,
  type CoverCandidateSourceItem,
  type CoverCropExportResult,
} from "../../lib/publish-client.js";

function cleanCandidateText(raw: string): string {
  return raw.replace(/^(?:备选\s*\d*\s*[：:]\s*)/u, "").trim();
}

function isImeComposing(event: { isComposing?: boolean; keyCode?: number; nativeEvent?: { isComposing?: boolean; keyCode?: number } }): boolean {
  return Boolean(
    event.isComposing ||
    event.nativeEvent?.isComposing ||
    event.keyCode === 229 ||
    event.nativeEvent?.keyCode === 229,
  );
}

function hasOpenModalDialog(): boolean {
  return document.querySelector('[role="dialog"][aria-modal="true"], dialog[open]') !== null;
}

const COVER_ENTITY_UUID_PREFIX_RE = /^(chr|scn|sta|ang|prop|sty|style|shot|scene|group|grp|seg)-[0-9a-f]{24}[_-]?/iu;

const COVER_ENTITY_KIND_LABEL: Record<string, string> = {
  chr: "角色",
  scn: "场景",
  scene: "场景",
  sta: "状态",
  ang: "视角",
  prop: "道具",
  sty: "风格",
  style: "风格",
  shot: "镜头",
  group: "镜头组",
  grp: "镜头组",
  seg: "片段",
};

function normalizeRelPathForCompare(relPath: string | null | undefined): string {
  return (relPath ?? "").replace(/\\/gu, "/").replace(/^\.\//u, "").trim();
}

function formatCoverSourceDisplayLabel(src: CoverCandidateSourceItem): string {
  const raw = src.label.trim();
  const match = raw.match(COVER_ENTITY_UUID_PREFIX_RE);
  if (!match) {
    return raw.replace(/[_-]?(?:chr|scn|sta|ang|prop|sty|style)-[0-9a-f]{24}[_-]?/giu, "");
  }
  const prefix = match[1]!.toLowerCase();
  const rest = raw.slice(match[0].length).replace(/^[_-]+/u, "");
  const kindLabel = COVER_ENTITY_KIND_LABEL[prefix] ?? src.group;
  if (!rest || /^\.[a-z0-9]+$/iu.test(rest)) {
    return `${kindLabel}底图`;
  }
  if (/^v\d+(?:[_-]c\d+)?\.[a-z0-9]+$/iu.test(rest)) {
    return `${kindLabel} · ${rest}`;
  }
  return rest;
}

export function formatPlatformCopyBundle(copy: PublishPlatformCopy): string {
  const parts: string[] = [];
  if (copy.title.trim()) parts.push(cleanCandidateText(copy.title));
  if (copy.body.trim()) parts.push(copy.body.trim());
  const allTags: string[] = [];
  if (copy.mainTopic.trim()) allTags.push(`#${copy.mainTopic.trim().replace(/^#+/u, "")}`);
  for (const tag of copy.tags) {
    const clean = tag.trim().replace(/^#+/u, "");
    if (clean) allTags.push(`#${clean}`);
  }
  if (allTags.length > 0) parts.push(allTags.join(" "));
  return parts.join("\n\n");
}

function ratioValue(ratio: CoverRatio): number {
  switch (ratio) {
    case "16:9":
      return 16 / 9;
    case "3:4":
      return 3 / 4;
    case "4:3":
      return 4 / 3;
    case "6:7":
      return 6 / 7;
  }
}

function computeAspectFittedCropRect(
  ratio: CoverRatio,
  imageAspect: number,
): { x: number; y: number; width: number; height: number } {
  const safeAspect = Number.isFinite(imageAspect) && imageAspect > 0 ? imageAspect : 16 / 9;
  const targetAspect = ratioValue(ratio);
  let h = 0.86;
  let w = (h * targetAspect) / safeAspect;
  if (w > 0.92) {
    w = 0.92;
    h = (w * safeAspect) / targetAspect;
  }
  w = Number(Math.max(0.05, Math.min(1, w)).toFixed(3));
  h = Number(Math.max(0.05, Math.min(1, h)).toFixed(3));
  return {
    x: Number(((1 - w) / 2).toFixed(3)),
    y: Number(((1 - h) / 2).toFixed(3)),
    width: w,
    height: h,
  };
}

export function computeContainedImageRect(
  stageW: number,
  stageH: number,
  imgW: number,
  imgH: number,
): { left: number; top: number; width: number; height: number } {
  if (stageW <= 0 || stageH <= 0) return { left: 0, top: 0, width: 1, height: 1 };
  if (imgW <= 0 || imgH <= 0) return { left: 0, top: 0, width: stageW, height: stageH };
  const stageAspect = stageW / stageH;
  const imgAspect = imgW / imgH;
  if (imgAspect > stageAspect) {
    const width = stageW;
    const height = stageW / imgAspect;
    return { left: 0, top: (stageH - height) / 2, width, height };
  }
  const height = stageH;
  const width = stageH * imgAspect;
  return { left: (stageW - width) / 2, top: 0, width, height };
}

interface PublishHistoryState {
  bundle: PublishBundle;
  undoStack: PublishBundle[];
  redoStack: PublishBundle[];
}

type PublishHistoryAction =
  | { type: "reset"; bundle: PublishBundle }
  | { type: "replace"; bundle: PublishBundle }
  | { type: "patch"; updater: (prev: PublishBundle) => PublishBundle }
  | { type: "commit"; updater: (prev: PublishBundle) => PublishBundle }
  | { type: "undo" }
  | { type: "redo" };

function publishHistoryReducer(state: PublishHistoryState, action: PublishHistoryAction): PublishHistoryState {
  switch (action.type) {
    case "reset":
      return { bundle: action.bundle, undoStack: [], redoStack: [] };
    case "replace":
      return { ...state, bundle: action.bundle };
    case "patch": {
      const next = action.updater(state.bundle);
      return next === state.bundle ? state : { ...state, bundle: next };
    }
    case "commit": {
      const next = action.updater(state.bundle);
      if (next === state.bundle) return state;
      return {
        bundle: next,
        undoStack: [...state.undoStack.slice(-39), state.bundle],
        redoStack: [],
      };
    }
    case "undo": {
      if (state.undoStack.length === 0) return state;
      const prev = state.undoStack[state.undoStack.length - 1]!;
      return {
        bundle: prev,
        undoStack: state.undoStack.slice(0, -1),
        redoStack: [...state.redoStack.slice(-39), state.bundle],
      };
    }
    case "redo": {
      if (state.redoStack.length === 0) return state;
      const next = state.redoStack[state.redoStack.length - 1]!;
      return {
        bundle: next,
        undoStack: [...state.undoStack.slice(-39), state.bundle],
        redoStack: state.redoStack.slice(0, -1),
      };
    }
  }
}

function mergeCleanedPublishFields(prev: PublishBundle, snapshot: PublishBundle, cleaned: PublishBundle): PublishBundle {
  const nextPlatforms = { ...prev.platforms };
  for (const platformId of PUBLISH_PLATFORM_IDS) {
    const cur = prev.platforms[platformId];
    const snap = snapshot.platforms[platformId];
    const clean = cleaned.platforms[platformId];
    const patched: PublishPlatformCopy = { ...cur };
    if (cur.title === snap.title && clean.title !== snap.title) patched.title = clean.title;
    if (cur.body === snap.body && clean.body !== snap.body) patched.body = clean.body;
    if (cur.mainTopic === snap.mainTopic && clean.mainTopic !== snap.mainTopic) patched.mainTopic = clean.mainTopic;
    if (
      JSON.stringify(cur.tags) === JSON.stringify(snap.tags)
      && JSON.stringify(clean.tags) !== JSON.stringify(snap.tags)
    ) {
      patched.tags = clean.tags;
    }
    if (
      JSON.stringify(cur.titleCandidates) === JSON.stringify(snap.titleCandidates)
      && JSON.stringify(clean.titleCandidates) !== JSON.stringify(snap.titleCandidates)
    ) {
      patched.titleCandidates = clean.titleCandidates;
    }
    nextPlatforms[platformId] = patched;
  }
  const nextMain = prev.cover.coverTitles.main === snapshot.cover.coverTitles.main
    && cleaned.cover.coverTitles.main !== snapshot.cover.coverTitles.main
    ? cleaned.cover.coverTitles.main
    : prev.cover.coverTitles.main;
  const nextSub = prev.cover.coverTitles.sub === snapshot.cover.coverTitles.sub
    && cleaned.cover.coverTitles.sub !== snapshot.cover.coverTitles.sub
    ? cleaned.cover.coverTitles.sub
    : prev.cover.coverTitles.sub;
  return {
    ...prev,
    platforms: nextPlatforms,
    cover: {
      ...prev.cover,
      coverTitles: {
        ...prev.cover.coverTitles,
        main: nextMain,
        sub: nextSub,
      },
    },
  };
}

interface PublishStashPayload {
  baseSha256?: string;
  bundle: PublishBundle;
}

function isPublishPlatformCopy(value: unknown): value is PublishPlatformCopy {
  if (!isPlainObject(value)) return false;
  return (
    typeof value.title === "string"
    && typeof value.body === "string"
    && Array.isArray(value.titleCandidates)
    && value.titleCandidates.every((item) => typeof item === "string")
    && Array.isArray(value.tags)
    && value.tags.every((item) => typeof item === "string")
  );
}

function isPublishStashPayload(value: unknown): value is PublishStashPayload {
  if (!isPlainObject(value)) return false;
  if (value.baseSha256 !== undefined && typeof value.baseSha256 !== "string") return false;
  if (!isPlainObject(value.bundle)) return false;
  const bundle = value.bundle;
  if (!isPlainObject(bundle.platforms) || !isPlainObject(bundle.cover)) return false;
  for (const id of PUBLISH_PLATFORM_IDS) {
    if (!isPublishPlatformCopy(bundle.platforms[id])) return false;
  }
  return true;
}

export function PublishWorkspace({ projectRoot }: { projectRoot: string }) {
  const writeMode = useWriteMode();
  const isReadOnly = writeMode === "readonly";
  const [historyState, dispatchHistory] = useReducer(publishHistoryReducer, undefined, () => ({
    bundle: createEmptyPublishBundle(),
    undoStack: [],
    redoStack: [],
  }));
  const bundle = historyState.bundle;
  const bundleRef = useRef<PublishBundle>(bundle);
  bundleRef.current = bundle;
  const [savedSnapshot, setSavedSnapshot] = useState<string>("");
  const savedSnapshotRef = useRef<string>(savedSnapshot);
  savedSnapshotRef.current = savedSnapshot;
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saveStatus, setSaveStatus] = useState<"saved" | "dirty" | "saving" | "error">("saved");
  const [saveError, setSaveError] = useState<string | null>(null);
  const [activePlatform, setActivePlatform] = useState<PublishPlatformId>("douyin");
  const [viewMode, setViewMode] = useState<"platform" | "material">("platform");
  const [previewMode, setPreviewMode] = useState<"primary" | "candidate">("primary");
  const narrow = useNarrowViewport(920);
  const [railCollapsed, setRailCollapsed] = useState(false);
  const [previewCollapsed, setPreviewCollapsed] = useState(false);
  const [railDrawerOpen, setRailDrawerOpen] = useState(false);
  const [previewDrawerOpen, setPreviewDrawerOpen] = useState(false);
  const [newTagInput, setNewTagInput] = useState("");
  const [newCandidateInput, setNewCandidateInput] = useState("");
  const [copyStatus, setCopyStatus] = useState<string | null>(null);
  const [serverLeaks, setServerLeaks] = useState<PublishLeakHit[]>([]);
  const [kuaishouSyncConfirmOpen, setKuaishouSyncConfirmOpen] = useState(false);
  const [hydratedStashKey, setHydratedStashKey] = useState<string | null>(null);
  const [stashNotice, setStashNotice] = useState<string | null>(null);
  const [stashedConflict, setStashedConflict] = useState<PublishBundle | null>(null);
  const [quotaWarning, setQuotaWarning] = useState(false);
  const quotaWarnedRef = useRef(false);
  const stashKey = `publish:${projectRoot}`;
  const historyMeta = {
    canUndo: historyState.undoStack.length > 0,
    canRedo: historyState.redoStack.length > 0,
  };

  // 封面安全裁切弹窗与项目选图 + 本地上传 + 鼠标拖拽状态（弹窗内编辑独立草稿，点击导出才提交）
  const [cropOpen, setCropOpen] = useState(false);
  const [cropDraft, setCropDraft] = useState<{
    activeRatio: CoverRatio;
    crops: PublishBundle["cover"]["crops"];
    sourceRel: string | null;
  } | null>(null);
  const cropDraftRef = useRef<{
    activeRatio: CoverRatio;
    crops: PublishBundle["cover"]["crops"];
    sourceRel: string | null;
  } | null>(null);
  cropDraftRef.current = cropDraft;
  const [cropResult, setCropResult] = useState<CoverCropExportResult | null>(null);
  const [cropBusy, setCropBusy] = useState(false);
  const [isDraggingCrop, setIsDraggingCrop] = useState(false);
  const [coverSources, setCoverSources] = useState<CoverCandidateSourceItem[]>([]);
  const [coverSourcesError, setCoverSourcesError] = useState<string | null>(null);
  const [selectedSourceRel, setSelectedSourceRel] = useState<string | null>(null);
  const [coverCacheBust, setCoverCacheBust] = useState<number>(0);
  const [stageSize, setStageSize] = useState<{ width: number; height: number }>({ width: 0, height: 0 });
  const [imgNaturalSize, setImgNaturalSize] = useState<{ width: number; height: number }>({ width: 0, height: 0 });
  const coverFileInputRef = useRef<HTMLInputElement | null>(null);
  const cropImgRef = useRef<HTMLImageElement | null>(null);
  const selectedSourceRef = useRef<string | null>(null);
  selectedSourceRef.current = selectedSourceRel;
  const masterCoverRef = useRef<string | null>(null);
  masterCoverRef.current = bundle.cover.masterCoverRelPath;

  const cropStageRef = useRef<HTMLDivElement | null>(null);
  const dragStateRef = useRef<{
    mode: "move" | "resize";
    startClientX: number;
    startClientY: number;
    origX: number;
    origY: number;
    origW: number;
    origH: number;
    imgW: number;
    imgH: number;
    imgAspect: number;
  } | null>(null);

  const [leaveConfirm, setLeaveConfirm] = useState<{ proceed: () => void } | null>(null);
  const allowLeaveRef = useRef(false);
  const saveSeqRef = useRef(0);
  const reloadSeqRef = useRef(0);
  const editSeqRef = useRef(0);
  const failedSerializedRef = useRef<string | null>(null);
  const cropBusyRef = useRef(false);
  const cleanBusyRef = useRef(false);
  const cropBtnRef = useRef<HTMLButtonElement | null>(null);
  const rootRef = useRef(projectRoot);
  rootRef.current = projectRoot;
  const isReadOnlyRef = useRef(isReadOnly);
  isReadOnlyRef.current = isReadOnly;
  const saveStatusRef = useRef(saveStatus);
  saveStatusRef.current = saveStatus;
  const isDraggingCropRef = useRef(isDraggingCrop);
  isDraggingCropRef.current = isDraggingCrop;
  const externalSyncControlRef = useRef<{
    markUnsavedConflict: () => void;
    markFocusedUpdate: () => void;
  } | null>(null);
  const conflictNoticeActiveRef = useRef(false);

  useEffect(() => {
    setRailDrawerOpen(false);
    setPreviewDrawerOpen(false);
  }, [narrow]);

  useEffect(() => {
    if (!narrow || (!railDrawerOpen && !previewDrawerOpen)) return;
    if (cropOpen || leaveConfirm !== null) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (isImeComposing(event) || hasOpenModalDialog()) return;
      if (event.key === "Escape") {
        setRailDrawerOpen(false);
        setPreviewDrawerOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [narrow, railDrawerOpen, previewDrawerOpen, cropOpen, leaveConfirm]);

  const updateBundleWithHistory = useCallback(
    (updater: (prev: PublishBundle) => PublishBundle) => {
      if (isReadOnly) return;
      editSeqRef.current += 1;
      dispatchHistory({ type: "commit", updater });
    },
    [isReadOnly],
  );

  const handleUndo = useCallback(() => {
    if (isReadOnly) return;
    editSeqRef.current += 1;
    dispatchHistory({ type: "undo" });
  }, [isReadOnly]);

  const handleRedo = useCallback(() => {
    if (isReadOnly) return;
    editSeqRef.current += 1;
    dispatchHistory({ type: "redo" });
  }, [isReadOnly]);

  useEffect(() => {
    if (!copyStatus) return;
    const timer = window.setTimeout(() => setCopyStatus(null), 3000);
    return () => window.clearTimeout(timer);
  }, [copyStatus]);

  useEffect(() => {
    let cancelled = false;
    const activeRoot = projectRoot;
    saveSeqRef.current += 1;
    reloadSeqRef.current += 1;
    failedSerializedRef.current = null;
    cropBusyRef.current = false;
    cleanBusyRef.current = false;
    setLoading(true);
    setLoadError(null);
    dispatchHistory({ type: "reset", bundle: createEmptyPublishBundle() });
    setSavedSnapshot("");
    setCropOpen(false);
    setCropDraft(null);
    setCropResult(null);
    setCropBusy(false);
    setIsDraggingCrop(false);
    setCoverSources([]);
    setCoverSourcesError(null);
    setSelectedSourceRel(null);
    setImgNaturalSize({ width: 0, height: 0 });
    setSaveError(null);
    setSaveStatus("saved");
    setCopyStatus(null);
    setLeaveConfirm(null);
    setKuaishouSyncConfirmOpen(false);
    setHydratedStashKey(null);
    setStashNotice(null);
    setStashedConflict(null);
    setQuotaWarning(false);
    quotaWarnedRef.current = false;
    setNewTagInput("");
    setNewCandidateInput("");
    setServerLeaks([]);
    const activeStashKey = `publish:${activeRoot}`;
    void publishClient
      .getWorkspace()
      .then((res) => {
        if (cancelled || rootRef.current !== activeRoot) return;
        const diskSerialized = JSON.stringify(res.bundle);
        const diskBaseSha = computeHotExitBaseHash(diskSerialized);
        const stashed = !isReadOnlyRef.current ? readHotExitStash(activeStashKey, isPublishStashPayload) : null;
        setSavedSnapshot(diskSerialized);
        setSelectedSourceRel(res.bundle.cover.masterCoverRelPath);
        setServerLeaks(Array.isArray(res.leaks) ? res.leaks : []);
        if (stashed && JSON.stringify(stashed.bundle) !== diskSerialized) {
          if (typeof stashed.baseSha256 === "string" && stashed.baseSha256 !== diskBaseSha) {
            dispatchHistory({ type: "reset", bundle: res.bundle });
            setStashedConflict(stashed.bundle);
            setSaveStatus("saved");
          } else {
            dispatchHistory({ type: "reset", bundle: stashed.bundle });
            setStashNotice("已恢复未保存草稿");
            setSaveStatus("dirty");
          }
        } else {
          dispatchHistory({ type: "reset", bundle: res.bundle });
          setSaveStatus("saved");
          if (stashed) clearHotExitStash(activeStashKey);
        }
        setHydratedStashKey(activeStashKey);
      })
      .catch((error: unknown) => {
        if (cancelled || rootRef.current !== activeRoot) return;
        setLoadError(error instanceof Error ? error.message : "读取发布物料失败");
      })
      .finally(() => {
        if (!cancelled && rootRef.current === activeRoot) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [projectRoot]);

  useEffect(() => {
    if (!cropOpen) return;
    let cancelled = false;
    const activeRoot = rootRef.current;
    setCoverSourcesError(null);
    void publishClient
      .listCoverSources()
      .then((res) => {
        if (cancelled || rootRef.current !== activeRoot) return;
        const list = Array.isArray(res?.sources) ? res.sources : [];
        setCoverSources(list);
        setCoverSourcesError(null);
        if (!selectedSourceRef.current && !masterCoverRef.current && list.length > 0) {
          const fallbackRel = list[0]!.relPath;
          setImgNaturalSize({ width: 0, height: 0 });
          setSelectedSourceRel(fallbackRel);
          setCropDraft((prev) => (prev && !prev.sourceRel ? { ...prev, sourceRel: fallbackRel } : prev));
        }
      })
      .catch((error: unknown) => {
        if (!cancelled && rootRef.current === activeRoot) {
          setCoverSources([]);
          setCoverSourcesError(error instanceof Error ? error.message : "读取项目底图失败");
        }
      });
    return () => {
      cancelled = true;
    };
  }, [cropOpen]);

  const currentSerialized = useMemo(() => JSON.stringify(bundle), [bundle]);
  const latestSerializedRef = useRef(currentSerialized);
  latestSerializedRef.current = currentSerialized;
  const isDirty = !isReadOnly && !loading && savedSnapshot !== "" && currentSerialized !== savedSnapshot;
  const isDirtyRef = useRef(isDirty);
  isDirtyRef.current = isDirty;

  useEffect(() => {
    if (loading || isReadOnly || hydratedStashKey !== stashKey) return;
    if (stashedConflict !== null) return;
    if (isDirty) {
      const ok = saveHotExitStash(
        stashKey,
        { baseSha256: computeHotExitBaseHash(savedSnapshot), bundle },
        { protectPrefix: `publish:${projectRoot}` },
      );
      if (ok) {
        if (quotaWarnedRef.current) {
          quotaWarnedRef.current = false;
          setQuotaWarning(false);
        }
      } else if (!quotaWarnedRef.current) {
        quotaWarnedRef.current = true;
        setQuotaWarning(true);
      }
      return;
    }
    if (savedSnapshot !== "") {
      clearHotExitStash(stashKey);
    }
  }, [bundle, hydratedStashKey, isDirty, isReadOnly, loading, projectRoot, savedSnapshot, stashKey, stashedConflict]);

  useEffect(() => {
    if (!isDirty && saveStatus !== "saving") {
      allowLeaveRef.current = false;
      return;
    }
    const unregisterUnsaved = registerUnsavedSource(`publish:${projectRoot}`);
    const unregisterGuard = registerNavigationGuard((proceed) => {
      if (allowLeaveRef.current || (!isDirty && saveStatus !== "saving")) {
        proceed();
        return;
      }
      setLeaveConfirm({ proceed });
    });
    return () => {
      unregisterUnsaved();
      unregisterGuard();
    };
  }, [isDirty, saveStatus, projectRoot]);

  const refreshPublishSilently = useCallback(async (): Promise<void> => {
    const activeRoot = rootRef.current;
    const editSeqAtStart = editSeqRef.current;
    try {
      const res = await publishClient.getWorkspace();
      if (rootRef.current !== activeRoot) return;
      if (
        isDirtyRef.current
        || saveStatusRef.current === "dirty"
        || saveStatusRef.current === "saving"
        || editSeqRef.current !== editSeqAtStart
      ) {
        externalSyncControlRef.current?.markUnsavedConflict();
        return;
      }
      if (isFocusInEditableControl() || isDraggingCropRef.current || cropBusyRef.current) {
        externalSyncControlRef.current?.markFocusedUpdate();
        return;
      }
      failedSerializedRef.current = null;
      dispatchHistory({ type: "reset", bundle: res.bundle });
      setSavedSnapshot(JSON.stringify(res.bundle));
      setSelectedSourceRel(res.bundle.cover.masterCoverRelPath);
      setServerLeaks(Array.isArray(res.leaks) ? res.leaks : []);
      clearHotExitStash(`publish:${activeRoot}`);
      setStashNotice(null);
      setStashedConflict(null);
      setSaveError(null);
      setSaveStatus("saved");
    } catch {
      // 静默刷新失败保留当前展示
    }
  }, []);

  const discardAndReloadPublish = useCallback(async (): Promise<void> => {
    const activeRoot = rootRef.current;
    saveSeqRef.current += 1;
    const reloadSeq = ++reloadSeqRef.current;
    const editSeqAtStart = ++editSeqRef.current;
    failedSerializedRef.current = null;
    try {
      const res = await publishClient.getWorkspace();
      if (rootRef.current !== activeRoot || reloadSeq !== reloadSeqRef.current || editSeqRef.current !== editSeqAtStart) {
        return;
      }
      dispatchHistory({ type: "reset", bundle: res.bundle });
      setSavedSnapshot(JSON.stringify(res.bundle));
      setSelectedSourceRel(res.bundle.cover.masterCoverRelPath);
      setServerLeaks(Array.isArray(res.leaks) ? res.leaks : []);
      clearHotExitStash(`publish:${activeRoot}`);
      setStashNotice(null);
      setStashedConflict(null);
      setSaveError(null);
      setSaveStatus("saved");
    } catch (error: unknown) {
      if (rootRef.current !== activeRoot || reloadSeq !== reloadSeqRef.current) return;
      setSaveError(error instanceof Error ? error.message : "重新加载发布物料失败");
    }
  }, []);

  const externalSync = useExternalWorkspaceSync({
    projectRoot,
    isDirty: () => isDirtyRef.current || saveStatusRef.current === "dirty",
    isBusy: () => loading || saveStatusRef.current === "saving" || cropBusy || isDraggingCropRef.current,
    matchesEvent: (event) =>
      eventMatchesWorkspacePaths(event, {
        categories: ["config", "media"],
        relPathPrefixes: ["07_发布物料/", "01_概念策划/"],
      }),
    onSilentRefresh: refreshPublishSilently,
    onDiscardAndReload: discardAndReloadPublish,
  });
  externalSyncControlRef.current = {
    markUnsavedConflict: externalSync.markUnsavedConflict,
    markFocusedUpdate: externalSync.markFocusedUpdate,
  };
  conflictNoticeActiveRef.current = externalSync.notice?.mode === "unsaved-conflict";

  const persistBundle = useCallback(async (target: PublishBundle): Promise<boolean> => {
    if (isReadOnly) return false;
    const activeRoot = rootRef.current;
    const seq = ++saveSeqRef.current;
    reloadSeqRef.current += 1;
    const targetSerialized = JSON.stringify(target);
    failedSerializedRef.current = null;
    setSaveStatus("saving");
    setSaveError(null);
    try {
      const saved = await publishClient.saveWorkspace(target);
      if (rootRef.current !== activeRoot || seq !== saveSeqRef.current) return false;
      failedSerializedRef.current = null;
      setSavedSnapshot(JSON.stringify(saved.bundle));
      setServerLeaks(Array.isArray(saved.leaks) ? saved.leaks : []);
      if (latestSerializedRef.current === targetSerialized) {
        dispatchHistory({ type: "replace", bundle: saved.bundle });
        clearHotExitStash(`publish:${activeRoot}`);
        setStashNotice(null);
        setStashedConflict(null);
        setSaveStatus("saved");
      } else {
        setSaveStatus("dirty");
      }
      return true;
    } catch (error: unknown) {
      if (rootRef.current !== activeRoot || seq !== saveSeqRef.current) return false;
      failedSerializedRef.current = targetSerialized;
      setSaveStatus("error");
      setSaveError(error instanceof Error ? error.message : "保存发布物料失败");
      return false;
    }
  }, [isReadOnly]);

  // 防抖自动保存（存在未解决的外部冲突横幅、拖拽裁切框、裁切导出或正在保存时暂停自动落盘；
  // 同一份快照保存失败后保持 error 状态，直到内容再次变动或用户手动保存重试）
  useEffect(() => {
    if (externalSync.notice?.mode === "unsaved-conflict") return;
    if (!isDirty || isReadOnly || isDraggingCrop || cropBusy || saveStatus === "saving") return;
    if (saveStatus === "error" && failedSerializedRef.current === currentSerialized) return;
    failedSerializedRef.current = null;
    setSaveStatus("dirty");
    const timer = window.setTimeout(() => {
      if (conflictNoticeActiveRef.current) return;
      void persistBundle(bundleRef.current);
    }, 650);
    return () => window.clearTimeout(timer);
  }, [bundle, cropBusy, currentSerialized, externalSync.notice?.mode, isDirty, isDraggingCrop, isReadOnly, persistBundle, saveStatus]);

  const visibleCoverSources = useMemo(() => {
    const masterNorm = normalizeRelPathForCompare(bundle.cover.masterCoverRelPath);
    if (!masterNorm) return coverSources;
    return coverSources.filter((src) => normalizeRelPathForCompare(src.relPath) !== masterNorm);
  }, [bundle.cover.masterCoverRelPath, coverSources]);

  const localLeaks: PublishLeakHit[] = useMemo(() => scanPublishBundleLeaks(bundle), [bundle]);
  const leaks: PublishLeakHit[] = useMemo(() => {
    if (serverLeaks.length === 0) return localLeaks;
    const merged: PublishLeakHit[] = [...localLeaks];
    const seen = new Set(localLeaks.map((hit) => `${hit.platformId}\0${hit.field}\0${hit.token}`));
    for (const hit of serverLeaks) {
      const key = `${hit.platformId}\0${hit.field}\0${hit.token}`;
      if (!seen.has(key)) {
        seen.add(key);
        merged.push(hit);
      }
    }
    return merged;
  }, [localLeaks, serverLeaks]);

  const effectiveCopy: PublishPlatformCopy = useMemo(() => {
    if (activePlatform === "kuaishou" && bundle.platforms.kuaishou.sameAsDouyin) {
      return {
        ...bundle.platforms.douyin,
        enabled: bundle.platforms.kuaishou.enabled,
        sameAsDouyin: true,
      };
    }
    return bundle.platforms[activePlatform];
  }, [activePlatform, bundle]);

  const activeMeta = PUBLISH_PLATFORM_META[activePlatform];
  const metrics = useMemo(() => evaluatePlatformMetrics(activePlatform, effectiveCopy), [activePlatform, effectiveCopy]);

  const patchPlatform = (id: PublishPlatformId, patch: Partial<PublishPlatformCopy>) => {
    updateBundleWithHistory((prev) => ({
      ...prev,
      platforms: {
        ...prev.platforms,
        [id]: {
          ...prev.platforms[id],
          ...patch,
        },
      },
    }));
  };

  const handleCopyText = async (text: string, label: string) => {
    const pure = cleanCandidateText(text);
    try {
      if (typeof navigator !== "undefined" && navigator.clipboard !== undefined) {
        await navigator.clipboard.writeText(pure);
        setCopyStatus(`已复制${label}`);
      } else {
        setCopyStatus("无法写入剪贴板，请手动复制");
      }
    } catch {
      setCopyStatus("无法写入剪贴板，请手动复制");
    }
  };

  const handleCleanLeaks = async () => {
    if (isReadOnly || cleanBusyRef.current) return;
    const activeRoot = rootRef.current;
    const snapshot = bundleRef.current;
    cleanBusyRef.current = true;
    try {
      const cleaned = await publishClient.cleanLeaks(snapshot);
      if (rootRef.current !== activeRoot) return;
      setServerLeaks(Array.isArray(cleaned.leaks) ? cleaned.leaks : []);
      updateBundleWithHistory((prev) => mergeCleanedPublishFields(prev, snapshot, cleaned.bundle));
    } catch (error: unknown) {
      if (rootRef.current !== activeRoot) return;
      setSaveError(error instanceof Error ? error.message : "清理失败");
    } finally {
      if (rootRef.current === activeRoot) cleanBusyRef.current = false;
    }
  };

  const applyUploadedCoverResult = (res: { masterCoverRelPath: string; width: number; height: number }) => {
    const nextImageAspect = res.width > 0 && res.height > 0 ? res.width / res.height : 16 / 9;
    setSelectedSourceRel(res.masterCoverRelPath);
    setImgNaturalSize({ width: res.width, height: res.height });
    setCropResult(null);
    setCoverCacheBust((n) => n + 1);
    updateBundleWithHistory((prev) => {
      const nextCrops = { ...prev.cover.crops };
      for (const ratio of COVER_RATIOS) {
        const fitted = computeAspectFittedCropRect(ratio, nextImageAspect);
        nextCrops[ratio] = {
          ...fitted,
          exportedRelPath: null,
          updatedAt: null,
        };
      }
      return {
        ...prev,
        cover: {
          ...prev.cover,
          masterCoverRelPath: res.masterCoverRelPath,
          masterWidth: res.width,
          masterHeight: res.height,
          crops: nextCrops,
        },
      };
    });
    setCopyStatus("已导入封面");
  };

  const handleUploadLocalCover = async () => {
    if (isReadOnly || cropBusyRef.current) return;
    const activeRoot = rootRef.current;
    setSaveError(null);
    const bridge = getDesktopBridge();
    if (typeof bridge.selectFiles !== "function") {
      coverFileInputRef.current?.click();
      return;
    }
    cropBusyRef.current = true;
    setCropBusy(true);
    try {
      const picked = await bridge.selectFiles({
        filters: [{ name: "图片", extensions: ["png", "jpg", "jpeg", "webp"] }],
      });
      if (rootRef.current !== activeRoot) return;
      if (!picked || picked.length === 0) {
        return;
      }
      const res = await publishClient.uploadCover({ sourceFilePath: picked[0]! });
      if (rootRef.current !== activeRoot) return;
      applyUploadedCoverResult(res);
    } catch (error: unknown) {
      if (rootRef.current !== activeRoot) return;
      setSaveError(error instanceof Error ? error.message : "导入失败");
    } finally {
      if (rootRef.current === activeRoot) {
        cropBusyRef.current = false;
        setCropBusy(false);
      }
    }
  };

  const handleUploadCoverFileInput = async (file: File) => {
    if (isReadOnly || cropBusyRef.current) return;
    const activeRoot = rootRef.current;
    cropBusyRef.current = true;
    setCropBusy(true);
    setSaveError(null);
    try {
      const bytesBase64 = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => {
          const raw = String(reader.result ?? "");
          const idx = raw.indexOf(",");
          resolve(idx >= 0 ? raw.slice(idx + 1) : raw);
        };
        reader.onerror = () => reject(new Error("读取封面文件失败"));
        reader.readAsDataURL(file);
      });
      if (rootRef.current !== activeRoot) return;
      const res = await publishClient.uploadCover({ bytesBase64, fileName: file.name });
      if (rootRef.current !== activeRoot) return;
      applyUploadedCoverResult(res);
    } catch (error: unknown) {
      if (rootRef.current !== activeRoot) return;
      setSaveError(error instanceof Error ? error.message : "导入失败");
    } finally {
      if (rootRef.current === activeRoot) {
        cropBusyRef.current = false;
        setCropBusy(false);
      }
    }
  };

  const openCropModal = useCallback(() => {
    const currentCover = bundleRef.current.cover;
    editingCropFieldRef.current = null;
    setCropResult(null);
    setSaveError(null);
    setImgNaturalSize({ width: 0, height: 0 });
    setSelectedSourceRel(currentCover.masterCoverRelPath);
    setCropDraft({
      activeRatio: currentCover.activeRatio,
      crops: {
        "16:9": { ...currentCover.crops["16:9"] },
        "3:4": { ...currentCover.crops["3:4"] },
        "4:3": { ...currentCover.crops["4:3"] },
        "6:7": { ...currentCover.crops["6:7"] },
      },
      sourceRel: currentCover.masterCoverRelPath,
    });
    setCropOpen(true);
  }, []);

  const closeCropModal = useCallback(() => {
    if (cropBusyRef.current) return;
    editingCropFieldRef.current = null;
    setCropOpen(false);
    setCropDraft(null);
    setCropResult(null);
    setSelectedSourceRel(bundleRef.current.cover.masterCoverRelPath);
    setImgNaturalSize({ width: 0, height: 0 });
  }, []);

  const effectiveCropSourceRel =
    cropOpen && cropDraft ? cropDraft.sourceRel : (selectedSourceRel ?? bundle.cover.masterCoverRelPath);
  const matchedSourceMeta = useMemo(
    () => (effectiveCropSourceRel ? coverSources.find((s) => s.relPath === effectiveCropSourceRel) ?? null : null),
    [coverSources, effectiveCropSourceRel],
  );
  const effectiveImageDims = useMemo(() => {
    if (matchedSourceMeta && matchedSourceMeta.width > 0 && matchedSourceMeta.height > 0) {
      return { width: matchedSourceMeta.width, height: matchedSourceMeta.height };
    }
    if (
      effectiveCropSourceRel &&
      effectiveCropSourceRel === bundle.cover.masterCoverRelPath &&
      bundle.cover.masterWidth &&
      bundle.cover.masterHeight
    ) {
      return { width: bundle.cover.masterWidth, height: bundle.cover.masterHeight };
    }
    if (imgNaturalSize.width > 0 && imgNaturalSize.height > 0) {
      return imgNaturalSize;
    }
    return { width: 16, height: 10 };
  }, [bundle.cover.masterCoverRelPath, bundle.cover.masterHeight, bundle.cover.masterWidth, effectiveCropSourceRel, imgNaturalSize, matchedSourceMeta]);

  const hasRealImageDims = Boolean(
    (matchedSourceMeta && matchedSourceMeta.width > 0 && matchedSourceMeta.height > 0) ||
    (effectiveCropSourceRel &&
      effectiveCropSourceRel === bundle.cover.masterCoverRelPath &&
      bundle.cover.masterWidth &&
      bundle.cover.masterHeight) ||
    (imgNaturalSize.width > 0 && imgNaturalSize.height > 0),
  );
  const effectiveImageAspect = effectiveImageDims.width / Math.max(1, effectiveImageDims.height);

  useEffect(() => {
    if (!cropOpen) return;
    const measure = () => {
      const el = cropStageRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        setStageSize({ width: rect.width, height: rect.height });
      }
    };
    measure();
    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined" && cropStageRef.current) {
      observer = new ResizeObserver(measure);
      observer.observe(cropStageRef.current);
    }
    window.addEventListener("resize", measure);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [cropOpen, effectiveCropSourceRel]);

  const imgRect = useMemo(() => {
    if (stageSize.width <= 0 || stageSize.height <= 0) return null;
    return computeContainedImageRect(stageSize.width, stageSize.height, effectiveImageDims.width, effectiveImageDims.height);
  }, [effectiveImageDims.height, effectiveImageDims.width, stageSize.height, stageSize.width]);

  const updateActiveCropRect = useCallback((patch: Partial<{ x: number; y: number; width: number; height: number }>) => {
    if (isReadOnly) return;
    setCropDraft((prev) => {
      if (!prev) return prev;
      const ratio = prev.activeRatio;
      const cur = prev.crops[ratio];
      return {
        ...prev,
        crops: {
          ...prev.crops,
          [ratio]: {
            ...cur,
            ...patch,
          },
        },
      };
    });
  }, [isReadOnly]);

  const MAX_FALLBACK_PNG_BASE64_CHARS = 16_000_000;

  const renderCleanCropFallbackPng = (
    img: HTMLImageElement | null,
    rect: { x: number; y: number; width: number; height: number },
  ): string | null => {
    if (!img || !img.complete || img.naturalWidth <= 0 || img.naturalHeight <= 0) return null;
    const nw = img.naturalWidth;
    const nh = img.naturalHeight;
    const sx = Math.max(0, Math.min(nw - 1, Math.floor(rect.x * nw)));
    const sy = Math.max(0, Math.min(nh - 1, Math.floor(rect.y * nh)));
    const sw = Math.max(1, Math.min(nw - sx, Math.round(rect.width * nw)));
    const sh = Math.max(1, Math.min(nh - sy, Math.round(rect.height * nh)));
    const canvas = document.createElement("canvas");
    canvas.width = sw;
    canvas.height = sh;
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    let dataUrl: string;
    try {
      ctx.drawImage(img, sx, sy, sw, sh, 0, 0, sw, sh);
      dataUrl = canvas.toDataURL("image/png");
    } catch {
      return null;
    }
    const commaIdx = dataUrl.indexOf(",");
    const base64 = commaIdx >= 0 ? dataUrl.slice(commaIdx + 1) : dataUrl;
    if (!base64 || base64.length > MAX_FALLBACK_PNG_BASE64_CHARS) return null;
    return base64;
  };

  const handleExportCrop = async () => {
    if (isReadOnly || cropBusyRef.current) return;
    const activeRoot = rootRef.current;
    const initial = bundleRef.current;
    const draft = cropDraftRef.current;
    const exportedRatio = draft ? draft.activeRatio : initial.cover.activeRatio;
    const exportedRect = draft ? { ...draft.crops[exportedRatio] } : { ...initial.cover.crops[exportedRatio] };
    const exportedSourceRel = draft ? draft.sourceRel : effectiveCropSourceRel;
    const exportedSourceMeta = exportedSourceRel ? coverSources.find((s) => s.relPath === exportedSourceRel) ?? null : null;
    const exportedNaturalSize = { ...imgNaturalSize };
    cropBusyRef.current = true;
    setCropBusy(true);
    setSaveError(null);
    let coverOnlySaving = false;
    try {
      let res: CoverCropExportResult;
      try {
        res = await publishClient.cropCover({
          sourceRelPath: exportedSourceRel,
          ratio: exportedRatio,
          crop: { x: exportedRect.x, y: exportedRect.y, width: exportedRect.width, height: exportedRect.height },
        });
      } catch (firstErr: unknown) {
        if (firstErr instanceof ApiError && firstErr.code === "cover-crop-invalid-image") {
          const fallbackPngBase64 = renderCleanCropFallbackPng(cropImgRef.current, exportedRect);
          if (fallbackPngBase64) {
            res = await publishClient.cropCover({
              sourceRelPath: exportedSourceRel,
              ratio: exportedRatio,
              crop: { x: exportedRect.x, y: exportedRect.y, width: exportedRect.width, height: exportedRect.height },
              croppedPngBase64: fallbackPngBase64,
            });
          } else {
            throw firstErr;
          }
        } else {
          throw firstErr;
        }
      }
      if (rootRef.current !== activeRoot) return;
      const exportedUpdatedAt = new Date().toISOString();
      setCropResult(res);
      setCoverCacheBust((n) => n + 1);
      setSelectedSourceRel(exportedSourceRel ?? bundleRef.current.cover.masterCoverRelPath);
      setCropDraft((prev) =>
        prev
          ? {
              ...prev,
              crops: {
                ...prev.crops,
                [exportedRatio]: {
                  ...exportedRect,
                  exportedRelPath: res.exportedRelPath,
                  exportedWidth: res.exportedWidth,
                  exportedHeight: res.exportedHeight,
                  updatedAt: exportedUpdatedAt,
                },
              },
            }
          : prev,
      );
      const latest = bundleRef.current;
      const nextMasterW =
        exportedSourceMeta?.width ??
        (exportedSourceRel === latest.cover.masterCoverRelPath ? latest.cover.masterWidth : exportedNaturalSize.width || null);
      const nextMasterH =
        exportedSourceMeta?.height ??
        (exportedSourceRel === latest.cover.masterCoverRelPath ? latest.cover.masterHeight : exportedNaturalSize.height || null);
      const nextCover: PublishBundle["cover"] = {
        ...latest.cover,
        activeRatio: exportedRatio,
        masterCoverRelPath: exportedSourceRel ?? latest.cover.masterCoverRelPath,
        ...(nextMasterW ? { masterWidth: nextMasterW } : {}),
        ...(nextMasterH ? { masterHeight: nextMasterH } : {}),
        crops: {
          ...latest.cover.crops,
          [exportedRatio]: {
            ...exportedRect,
            exportedRelPath: res.exportedRelPath,
            exportedWidth: res.exportedWidth,
            exportedHeight: res.exportedHeight,
            updatedAt: exportedUpdatedAt,
          },
        },
      };
      const nextBundle: PublishBundle = { ...latest, cover: nextCover };
      dispatchHistory({ type: "replace", bundle: nextBundle });
      bundleRef.current = nextBundle;
      let parsedSaved: PublishBundle | null = null;
      const currentSavedSnapshot = savedSnapshotRef.current;
      if (currentSavedSnapshot) {
        try {
          parsedSaved = JSON.parse(currentSavedSnapshot) as PublishBundle;
        } catch {
          parsedSaved = null;
        }
      }
      if (parsedSaved !== null && JSON.stringify(parsedSaved.platforms) !== JSON.stringify(nextBundle.platforms)) {
        // 平台文案仍有未保存草稿时，仅将本次封面裁切落盘，保留文案脏态与离开提醒。
        const seq = ++saveSeqRef.current;
        reloadSeqRef.current += 1;
        coverOnlySaving = true;
        setSaveStatus("saving");
        const savedCoverOnly = await publishClient.saveWorkspace({ ...parsedSaved, cover: nextCover });
        if (rootRef.current !== activeRoot || seq !== saveSeqRef.current) return;
        const nextSavedStr = JSON.stringify(savedCoverOnly.bundle);
        setSavedSnapshot(nextSavedStr);
        setSaveStatus(latestSerializedRef.current === nextSavedStr ? "saved" : "dirty");
      } else {
        await persistBundle(nextBundle);
      }
    } catch (error: unknown) {
      if (rootRef.current !== activeRoot) return;
      if (coverOnlySaving) {
        setSaveStatus((prev) => (prev === "saving" ? "dirty" : prev));
      }
      setSaveError(error instanceof Error ? error.message : "导出失败");
    } finally {
      if (rootRef.current === activeRoot) {
        cropBusyRef.current = false;
        setCropBusy(false);
      }
    }
  };

  const addTag = () => {
    if (isReadOnly) return;
    const parts = newTagInput
      .split(/[,，]+/u)
      .map((item) => item.trim().replace(/^#+/u, ""))
      .filter((item) => item.length > 0);
    if (parts.length === 0) return;
    const nextTags = [...effectiveCopy.tags];
    for (const part of parts) {
      if (!nextTags.includes(part)) nextTags.push(part);
    }
    if (nextTags.length !== effectiveCopy.tags.length) {
      patchPlatform(activePlatform, { tags: nextTags });
    }
    setNewTagInput("");
  };

  const addCandidate = () => {
    if (isReadOnly) return;
    const clean = cleanCandidateText(newCandidateInput);
    if (!clean) return;
    patchPlatform(activePlatform, { titleCandidates: [...effectiveCopy.titleCandidates, clean] });
    setNewCandidateInput("");
  };

  const savedActiveRatio = bundle.cover.activeRatio;
  const savedActiveCropRect = bundle.cover.crops[savedActiveRatio];
  const activeCropRatio = cropOpen && cropDraft ? cropDraft.activeRatio : savedActiveRatio;
  const activeCropRect = cropOpen && cropDraft ? cropDraft.crops[cropDraft.activeRatio] : savedActiveCropRect;
  const safeGuides = getSafeZoneGuides(activeCropRatio);
  const kuaishouLocked = activePlatform === "kuaishou" && Boolean(bundle.platforms.kuaishou.sameAsDouyin);

  const [cropDrafts, setCropDrafts] = useState<{ x: string; y: string; width: string; height: string }>(() => ({
    x: String(activeCropRect.x),
    y: String(activeCropRect.y),
    width: String(activeCropRect.width),
    height: String(activeCropRect.height),
  }));
  const editingCropFieldRef = useRef<"x" | "y" | "width" | "height" | null>(null);

  useEffect(() => {
    setCropDrafts((prev) => ({
      x: editingCropFieldRef.current === "x" ? prev.x : String(activeCropRect.x),
      y: editingCropFieldRef.current === "y" ? prev.y : String(activeCropRect.y),
      width: editingCropFieldRef.current === "width" ? prev.width : String(activeCropRect.width),
      height: editingCropFieldRef.current === "height" ? prev.height : String(activeCropRect.height),
    }));
  }, [activeCropRect.x, activeCropRect.y, activeCropRect.width, activeCropRect.height]);

  useEffect(() => {
    if (!cropOpen || !hasRealImageDims || isReadOnly || isDraggingCrop) return;
    const targetAspect = ratioValue(activeCropRatio);
    const actualAspect =
      activeCropRect.height > 0
        ? (activeCropRect.width * effectiveImageAspect) / activeCropRect.height
        : 0;
    const isFullDefault =
      activeCropRect.x === 0 &&
      activeCropRect.y === 0 &&
      activeCropRect.width === 1 &&
      activeCropRect.height === 1;
    if (
      (isFullDefault && Math.abs(effectiveImageAspect - targetAspect) > 0.02) ||
      Math.abs(actualAspect - targetAspect) > 0.02
    ) {
      const fitted = computeAspectFittedCropRect(activeCropRatio, effectiveImageAspect);
      if (
        fitted.x !== activeCropRect.x ||
        fitted.y !== activeCropRect.y ||
        fitted.width !== activeCropRect.width ||
        fitted.height !== activeCropRect.height
      ) {
        updateActiveCropRect(fitted);
      }
    }
  }, [
    cropOpen,
    hasRealImageDims,
    isReadOnly,
    isDraggingCrop,
    activeCropRatio,
    activeCropRect.x,
    activeCropRect.y,
    activeCropRect.width,
    activeCropRect.height,
    effectiveImageAspect,
    updateActiveCropRect,
  ]);

  // 鼠标拖拽锁比例安全框交互（基于 object-contain 真实图框 imgRect 与图像真实宽高比）
  useEffect(() => {
    if (!cropOpen) return;
    const onPointerMove = (event: PointerEvent) => {
      const st = dragStateRef.current;
      if (!st || st.imgW <= 0 || st.imgH <= 0) return;
      const dx = (event.clientX - st.startClientX) / st.imgW;
      const dy = (event.clientY - st.startClientY) / st.imgH;
      if (st.mode === "move") {
        const nextX = Math.max(0, Math.min(1 - st.origW, st.origX + dx));
        const nextY = Math.max(0, Math.min(1 - st.origH, st.origY + dy));
        updateActiveCropRect({
          x: Number(nextX.toFixed(3)),
          y: Number(nextY.toFixed(3)),
        });
      } else {
        const targetAspect = ratioValue(activeCropRatio);
        const rawW = Math.max(0.05, Math.min(1 - st.origX, st.origW + dx));
        let nextH = (rawW * st.imgAspect) / targetAspect;
        let nextW = rawW;
        if (st.origY + nextH > 1) {
          nextH = Math.max(0.05, 1 - st.origY);
          nextW = Math.min(1 - st.origX, (nextH * targetAspect) / st.imgAspect);
        }
        updateActiveCropRect({
          width: Number(Math.max(0.05, nextW).toFixed(3)),
          height: Number(Math.max(0.05, nextH).toFixed(3)),
        });
      }
    };
    const onDragEnd = () => {
      dragStateRef.current = null;
      setIsDraggingCrop(false);
    };
    window.addEventListener("pointermove", onPointerMove);
    window.addEventListener("pointerup", onDragEnd);
    window.addEventListener("pointercancel", onDragEnd);
    window.addEventListener("blur", onDragEnd);
    return () => {
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", onDragEnd);
      window.removeEventListener("pointercancel", onDragEnd);
      window.removeEventListener("blur", onDragEnd);
      dragStateRef.current = null;
      setIsDraggingCrop(false);
    };
  }, [activeCropRatio, cropOpen, updateActiveCropRect]);

  const startDragCrop = (mode: "move" | "resize", event: React.PointerEvent) => {
    if (isReadOnly || cropBusyRef.current) return;
    const stageEl = cropStageRef.current;
    if (!stageEl) return;
    event.preventDefault();
    event.stopPropagation();
    setIsDraggingCrop(true);
    const rect = stageEl.getBoundingClientRect();
    const activeRect =
      rect.width > 0 && rect.height > 0
        ? computeContainedImageRect(rect.width, rect.height, effectiveImageDims.width, effectiveImageDims.height)
        : { left: 0, top: 0, width: Math.max(1, rect.width), height: Math.max(1, rect.height) };
    dragStateRef.current = {
      mode,
      startClientX: event.clientX,
      startClientY: event.clientY,
      origX: activeCropRect.x,
      origY: activeCropRect.y,
      origW: activeCropRect.width,
      origH: activeCropRect.height,
      imgW: Math.max(1, activeRect.width),
      imgH: Math.max(1, activeRect.height),
      imgAspect: effectiveImageAspect,
    };
  };

  if (loading) {
    return (
      <div className="p-6 text-[12px] text-[var(--wb-ink-2)]" data-testid="publish-loading">
        加载中…
      </div>
    );
  }

  if (loadError !== null) {
    return (
      <div className="p-6 text-[12px] text-[var(--wb-danger)]" role="alert" data-testid="publish-load-error">
        读取失败：{loadError}
      </div>
    );
  }

  const coverPreviewPath = savedActiveCropRect.exportedRelPath ?? bundle.cover.masterCoverRelPath;
  const rawCoverTs = (savedActiveCropRect.updatedAt ?? bundle.updatedAt ?? "").replace(/[^A-Za-z0-9._-]/gu, "");
  const coverCacheKey = coverCacheBust > 0 ? `${rawCoverTs || "c"}-${coverCacheBust}` : rawCoverTs || null;
  const previewTitleText =
    previewMode === "candidate" && effectiveCopy.titleCandidates.length > 0
      ? cleanCandidateText(effectiveCopy.titleCandidates[0]!)
      : effectiveCopy.title;
  const isLandscapePlatform = activePlatform === "bilibili" || activePlatform === "youtube";
  const doneTitle = effectiveCopy.title.trim().length > 0;
  const doneBody = effectiveCopy.body.trim().length > 0;
  const doneTags = effectiveCopy.tags.length > 0 || effectiveCopy.mainTopic.trim().length > 0;
  const doneCover = Boolean(coverPreviewPath) || bundle.cover.coverTitles.main.trim().length > 0;

  return (
    <div className="pg-pub" data-testid="publish-workspace">
      {/* 顶部工具条（对齐 09-第7步发布-dark.png） */}
      <header className="ws-toolbar">
        <div className="ws-toolbar-left">
          <button
            type="button"
            className="icon-btn icon-btn--sm"
            data-testid="publish-rail-toggle"
            aria-label="收起或展开平台列表栏"
            aria-pressed={narrow ? railDrawerOpen : !railCollapsed}
            title="收起/展开平台栏"
            onClick={() => {
              if (narrow) {
                setRailDrawerOpen((v) => {
                  const next = !v;
                  if (next) setPreviewDrawerOpen(false);
                  return next;
                });
                return;
              }
              setRailCollapsed((v) => !v);
            }}
          >
            <PanelLeft size={15} />
          </button>
          <span className="toolbar-section-title">发布物料</span>
          <div className="wb-seg-pill" role="group" aria-label="视图模式切换">
            <button
              aria-pressed={viewMode === "platform"}
              onClick={() => setViewMode("platform")}
              type="button"
            >
              按平台
            </button>
            <button
              aria-pressed={viewMode === "material"}
              onClick={() => setViewMode("material")}
              type="button"
            >
              按物料
            </button>
          </div>
          <span
            className={cn(
              "text-[11px] font-medium whitespace-nowrap",
              saveStatus === "error"
                ? "text-[var(--wb-danger)]"
                : saveStatus === "dirty"
                  ? "text-[var(--wb-warn)]"
                  : saveStatus === "saving"
                    ? "text-[var(--wb-accent)]"
                    : "text-[var(--wb-ink-2)]",
            )}
            data-testid="publish-save-status"
          >
            {saveStatus === "saved" ? "已保存" : saveStatus === "saving" ? "保存中…" : saveStatus === "error" ? "保存失败" : "待保存"}
          </span>
          {copyStatus && <span className="text-[11px] text-[var(--wb-ok)] whitespace-nowrap" data-testid="publish-copy-status">{copyStatus}</span>}
        </div>

        <div className="ws-toolbar-right">
          <Button disabled={isReadOnly || !historyMeta.canUndo} onClick={handleUndo} size="sm" title="撤销文案改动" variant="outline">
            <Undo2 size={13} />
            撤销
          </Button>
          <Button disabled={isReadOnly || !historyMeta.canRedo} onClick={handleRedo} size="sm" title="重做文案改动" variant="outline">
            <Redo2 size={13} />
            重做
          </Button>
          <ExternalHandoffButton target="step7" testId="publish-handoff-btn" />
          <Button data-testid="publish-copy-bundle" onClick={() => void handleCopyText(formatPlatformCopyBundle(effectiveCopy), `${activeMeta.label}全部文案`)} size="sm" variant="outline">
            <Copy aria-hidden size={13} />
            复制全部
          </Button>
          <Button data-testid="publish-save-now" disabled={isReadOnly || saveStatus === "saving" || cropBusy} onClick={() => void persistBundle(bundle)} size="sm" variant="default">
            <Check aria-hidden size={13} />
            保存
          </Button>
          <button
            type="button"
            className="icon-btn icon-btn--sm"
            data-testid="publish-preview-toggle"
            aria-label="收起或展开手机端预览栏"
            aria-pressed={narrow ? previewDrawerOpen : !previewCollapsed}
            title="收起/展开预览栏"
            onClick={() => {
              if (narrow) {
                setPreviewDrawerOpen((v) => {
                  const next = !v;
                  if (next) setRailDrawerOpen(false);
                  return next;
                });
                return;
              }
              setPreviewCollapsed((v) => !v);
            }}
          >
            <PanelRight size={15} />
          </button>
        </div>
      </header>

      <ExternalFilesChangedBanner
        notice={externalSync.notice}
        onKeepLocal={externalSync.dismissNotice}
        onRefresh={externalSync.applyRefresh}
        onDiscardAndReload={externalSync.discardAndReload}
      />

      {stashNotice && (
        <div
          className="flex items-center justify-between gap-2 border-b border-[var(--wb-hairline)] bg-[var(--wb-surface-2)] px-4 py-1.5 text-[12px] text-[var(--wb-ink-2)]"
          data-testid="publish-stash-notice"
          role="status"
        >
          <span>{stashNotice}</span>
        </div>
      )}

      {quotaWarning && (
        <div
          className="flex items-center justify-between gap-2 border-b border-[var(--wb-hairline)] bg-[var(--wb-surface-2)] px-4 py-1.5 text-[12px] text-[var(--wb-warn)]"
          data-testid="publish-stash-quota-warning"
          role="status"
        >
          <span>本地暂存空间已满，请尽快保存</span>
        </div>
      )}

      {stashedConflict && (
        <div
          className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--wb-hairline)] bg-[var(--wb-surface-2)] px-4 py-2 text-[12px] text-[var(--wb-warn)]"
          data-testid="publish-stash-conflict-banner"
          role="status"
        >
          <span>磁盘文件已更新，检测到旧未保存草稿</span>
          <div className="flex items-center gap-2">
            <Button
              data-testid="publish-stash-keep-disk"
              onClick={() => {
                clearHotExitStash(stashKey);
                setStashedConflict(null);
              }}
              size="sm"
              variant="outline"
            >
              保留新版
            </Button>
            <Button
              data-testid="publish-stash-restore-draft"
              onClick={() => {
                dispatchHistory({ type: "reset", bundle: stashedConflict });
                setStashedConflict(null);
                setStashNotice("已恢复未保存草稿");
                setSaveStatus("dirty");
              }}
              size="sm"
              variant="default"
            >
              恢复草稿
            </Button>
            <Button
              data-testid="publish-stash-discard-draft"
              onClick={() => {
                clearHotExitStash(stashKey);
                setStashedConflict(null);
              }}
              size="sm"
              variant="outline"
            >
              丢弃草稿
            </Button>
          </div>
        </div>
      )}

      <div className="pub-body">
        {narrow && (railDrawerOpen || previewDrawerOpen) && (
          <button
            type="button"
            className="m3-drawer-backdrop is-open"
            data-testid="publish-backdrop"
            aria-label="关闭抽屉"
            onClick={() => {
              setRailDrawerOpen(false);
              setPreviewDrawerOpen(false);
            }}
          />
        )}
        {/* 左栏平台开关栏 + 封面摘要入口 */}
        <aside
          aria-label="发布平台选择"
          className={cn("pub-rail", !narrow && railCollapsed && "is-collapsed-desktop", narrow && railDrawerOpen && "is-drawer-open")}
          data-testid="publish-rail"
        >
          <div className="prod-pane-head">
            <span className="text-[12px] font-semibold">发布平台</span>
            <div className="flex items-center gap-1.5">
              <span className="text-[11px] text-[var(--wb-ink-3)]">{PUBLISH_PLATFORM_IDS.filter((id) => bundle.platforms[id].enabled).length} 启用</span>
              {narrow && (
                <button type="button" className="btn btn-icon-sm" aria-label="收起平台列表栏" onClick={() => setRailDrawerOpen(false)}>
                  <X size={13} />
                </button>
              )}
            </div>
          </div>

          <ul className="pub-rail-list" data-testid="publish-platform-list">
            {PUBLISH_PLATFORM_IDS.map((id) => {
              const meta = PUBLISH_PLATFORM_META[id];
              const copy = bundle.platforms[id];
              const selected = activePlatform === id;
              const effectiveRailCopy = id === "kuaishou" && copy.sameAsDouyin ? bundle.platforms.douyin : copy;
              const m = evaluatePlatformMetrics(id, effectiveRailCopy);
              const hasErr = m.notices.some((n) => n.level === "error");
              const hasWarn = m.notices.some((n) => n.level === "warning");
              const dotCls = hasErr ? "is-error" : hasWarn ? "is-warn" : effectiveRailCopy.title.trim() && effectiveRailCopy.body.trim() ? "is-ready" : "";
              return (
                <li
                  key={id}
                  className={`pub-plat-item ${copy.enabled ? "" : "is-disabled"}`}
                  data-testid={`publish-platform-row-${id}`}
                  onClick={() => {
                    setActivePlatform(id);
                    setViewMode("platform");
                    if (narrow) setRailDrawerOpen(false);
                  }}
                >
                  <input
                    aria-label={`启用${meta.label}`}
                    checked={copy.enabled}
                    data-testid={`publish-toggle-${id}`}
                    disabled={isReadOnly}
                    onChange={(e) => patchPlatform(id, { enabled: e.target.checked })}
                    onClick={(e) => e.stopPropagation()}
                    type="checkbox"
                  />
                  <span className={`pub-plat-dot ${dotCls}`} />
                  <Button
                    className={cn(
                      "flex-1 justify-start h-7 px-2",
                      selected && "border-[var(--wb-accent)] bg-[color-mix(in_oklab,var(--wb-accent)_12%,var(--wb-panel-2))]",
                    )}
                    data-testid={`publish-select-${id}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      setActivePlatform(id);
                      setViewMode("platform");
                      if (narrow) setRailDrawerOpen(false);
                    }}
                    size="sm"
                    variant={selected ? "secondary" : "outline"}
                  >
                    {meta.label}
                  </Button>
                  {hasErr && <Badge variant="destructive" data-testid={`publish-badge-err-${id}`}>超限</Badge>}
                  {!hasErr && hasWarn && <Badge variant="outline" data-testid={`publish-badge-warn-${id}`}>提示</Badge>}
                </li>
              );
            })}
          </ul>

          {/* 左侧封面摘要卡 */}
          <div className="pub-cover-summary">
            <div className="pub-section-head">
              <span className="text-[11px] font-semibold">封面</span>
              <span className="text-[11px] font-mono text-[var(--wb-ink-3)]">{savedActiveRatio}</span>
            </div>
            <div className="pub-cover-thumb">
              {coverPreviewPath ? (
                <img alt="当前主封面" src={mediaFileUrl(coverPreviewPath, projectRoot, { cacheKey: coverCacheKey })} />
              ) : (
                <span>未选封面</span>
              )}
            </div>
            <input
              ref={coverFileInputRef}
              type="file"
              accept="image/png,image/jpeg,image/webp"
              hidden
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) void handleUploadCoverFileInput(f);
                e.target.value = "";
              }}
            />
            <Button data-testid="publish-upload-cover" disabled={isReadOnly || cropBusy} onClick={() => void handleUploadLocalCover()} size="sm" variant="outline">
              <Upload aria-hidden size={13} />
              导入封面
            </Button>
            <Button data-testid="publish-open-crop-modal" onClick={openCropModal} ref={cropBtnRef} size="sm" variant="default">
              <Crop aria-hidden size={13} />
              裁切封面
            </Button>
          </div>
        </aside>

        {/* 中栏发布文案编辑区（严禁任何「搜索关键词」输入框） */}
        <main className="pub-editor">
          {isReadOnly && (
            <div
              className="flex items-center gap-2 rounded-md border border-[var(--diff-warn-border)] bg-[var(--diff-warn-bg)] px-3 py-1.5 text-[12px] text-[var(--diff-warn-ink)]"
              data-testid="publish-readonly-banner"
              role="status"
            >
              <Lock aria-hidden className="shrink-0" size={13} />
              <span>只读模式：仅可查看与复制</span>
            </div>
          )}

          {saveError && (
            <p className="text-[12px] text-[var(--wb-danger)] rounded border border-[var(--wb-danger)]/40 px-3 py-2" role="alert" data-testid="publish-save-error">
              {saveError}
            </p>
          )}

          {/* 内部编号泄漏扫描预警栏 */}
          {leaks.length > 0 && (
            <div className="rounded-md border border-[var(--wb-warn)]/40 bg-[var(--diff-warn-bg)] px-3 py-2" data-testid="publish-leak-banner">
              <div className="flex items-center gap-2">
                <ShieldAlert aria-hidden className="text-[var(--wb-warn)] shrink-0" size={15} />
                <div className="min-w-0 flex-1">
                  <p className="text-[12px] font-medium">检测到 {leaks.length} 处敏感信息或内部编号</p>
                  <p className="text-[11px] text-[var(--wb-ink-2)]">
                    {leaks.slice(0, 3).map((l) => l.token).join("、")}
                    {leaks.length > 3 ? ` 等共 ${leaks.length} 处` : ""}
                  </p>
                </div>
                <Button data-testid="publish-clean-leaks" disabled={isReadOnly} onClick={() => void handleCleanLeaks()} size="sm" variant="outline">
                  清理
                </Button>
              </div>
            </div>
          )}

          {viewMode === "material" ? (
            <section className="space-y-3" data-testid="publish-material-compare">
              <p className="text-[12px] font-semibold">全平台对比</p>
              <div className="grid grid-cols-1 gap-2.5 md:grid-cols-2">
                {PUBLISH_PLATFORM_IDS.map((id) => {
                  const meta = PUBLISH_PLATFORM_META[id];
                  const pCopy = id === "kuaishou" && bundle.platforms.kuaishou.sameAsDouyin
                    ? bundle.platforms.douyin
                    : bundle.platforms[id];
                  return (
                    <div key={id} className="rounded-md border border-[var(--wb-hairline)] p-2.5 space-y-1">
                      <div className="pub-section-head">
                        <span className="text-[12px] font-semibold">{meta.label}</span>
                        <Button
                          onClick={() => {
                            setActivePlatform(id);
                            setViewMode("platform");
                          }}
                          size="sm"
                          variant="outline"
                        >
                          <Pencil aria-hidden size={12} />
                          编辑
                        </Button>
                      </div>
                      <p className="text-[12px] font-medium">{pCopy.title ? <UserText>{pCopy.title}</UserText> : "无标题"}</p>
                      <p className="text-[11px] text-[var(--wb-ink-2)] line-clamp-3">{pCopy.body ? <UserText>{pCopy.body}</UserText> : "无正文"}</p>
                      <p className="text-[11px] text-[var(--wb-ink-3)]">
                        {pCopy.tags.length > 0 ? <UserText>{pCopy.tags.map((t) => `#${t.replace(/^#+/u, "")}`).join(" ")}</UserText> : "无标签"}
                      </p>
                    </div>
                  );
                })}
              </div>
            </section>
          ) : (
            <>
              {/* 快手独立开关：同抖音 */}
              {activePlatform === "kuaishou" && (
                <div className="prod-field-group" data-testid="kuaishou-sync-bar">
                  <label className="flex items-center gap-2 text-[12px] font-medium" htmlFor="kuaishou-same-as-douyin">
                    <input
                      checked={Boolean(bundle.platforms.kuaishou.sameAsDouyin)}
                      data-testid="kuaishou-same-as-douyin"
                      disabled={isReadOnly}
                      id="kuaishou-same-as-douyin"
                      onChange={(e) => {
                        const checked = e.target.checked;
                        if (checked) {
                          const ks = bundle.platforms.kuaishou;
                          const hasIndependentCopy =
                            ks.title.trim().length > 0
                            || ks.body.trim().length > 0
                            || ks.titleCandidates.some((c) => c.trim().length > 0)
                            || ks.tags.some((t) => t.trim().length > 0);
                          if (hasIndependentCopy) {
                            setKuaishouSyncConfirmOpen(true);
                            return;
                          }
                        }
                        patchPlatform("kuaishou", { sameAsDouyin: checked });
                      }}
                      type="checkbox"
                    />
                    <span>同抖音</span>
                  </label>
                </div>
              )}

              {/* 平台专属规则计数与警告区 */}
              {metrics.notices.length > 0 && (
                <ul className="space-y-1" data-testid="publish-metrics-notices">
                  {metrics.notices.map((notice) => (
                    <li
                      key={`${notice.code}-${notice.field}`}
                      className={`rounded border px-3 py-1.5 text-[11.5px] ${
                        notice.level === "error"
                          ? "border-[var(--wb-danger)]/50 text-[var(--wb-danger)]"
                          : "border-[var(--wb-warn)]/45 text-[var(--wb-warn)]"
                      }`}
                      data-level={notice.level}
                    >
                      {notice.message}
                    </li>
                  ))}
                </ul>
              )}

              {/* 主标题与备选标题条 */}
              <section className="prod-field-group">
                <div className="pub-section-head">
                  <div className="flex items-center gap-2">
                    <label className="pub-section-label" htmlFor="publish-title-input">主标题</label>
                    <span className="pub-counter" data-testid="publish-title-counter">
                      {activePlatform === "youtube"
                        ? `${metrics.titleChars} / 100 字符`
                        : activePlatform === "bilibili"
                          ? `${metrics.titleChars} / 80 字`
                          : `${metrics.titleChars} 字`}
                    </span>
                  </div>
                  <Button data-testid="publish-copy-title" onClick={() => void handleCopyText(effectiveCopy.title, "主标题")} size="sm" variant="outline">
                    <Copy aria-hidden size={12} />
                    复制标题
                  </Button>
                </div>
                <Input
                  data-testid="publish-title-input"
                  disabled={isReadOnly || kuaishouLocked}
                  id="publish-title-input"
                  onChange={(e) => patchPlatform(activePlatform, { title: e.target.value })}
                  placeholder="主标题"
                  value={effectiveCopy.title}
                />

                <div className="space-y-1.5 pt-1">
                  <p className="text-[11px] text-[var(--wb-ink-2)]">备选标题</p>
                  <div className="pub-alt-strip">
                    {effectiveCopy.titleCandidates.map((cand, idx) => (
                      <div key={`${cand}-${idx}`} className="pub-tag-pill" data-testid={`publish-candidate-${idx}`}>
                        <UserText>{cleanCandidateText(cand)}</UserText>
                        <Button data-testid={`publish-copy-candidate-${idx}`} onClick={() => void handleCopyText(cand, "备选标题")} size="sm" variant="outline">
                          <Copy aria-hidden size={11} />
                          复制
                        </Button>
                        {!kuaishouLocked && !isReadOnly && (
                          <Button
                            aria-label={`删除备选 ${idx + 1}`}
                            onClick={() => patchPlatform(activePlatform, { titleCandidates: effectiveCopy.titleCandidates.filter((_, i) => i !== idx) })}
                            size="icon"
                            variant="ghost"
                          >
                            <Trash2 size={11} />
                          </Button>
                        )}
                      </div>
                    ))}
                  </div>
                  {!kuaishouLocked && (
                    <div className="flex items-center gap-2">
                      <Input
                        aria-label="新增备选标题"
                        data-testid="publish-candidate-add-input"
                        disabled={isReadOnly}
                        onChange={(e) => setNewCandidateInput(e.target.value)}
                        placeholder="输入备选标题"
                        value={newCandidateInput}
                      />
                      <Button data-testid="publish-candidate-add-btn" disabled={isReadOnly} onClick={addCandidate} size="sm" variant="outline">
                        添加
                      </Button>
                    </div>
                  )}
                </div>
              </section>

              {/* 简介/正文 */}
              <section className="prod-field-group">
                <div className="pub-section-head">
                  <div className="flex items-center gap-2">
                    <label className="pub-section-label" htmlFor="publish-body-input">正文简介</label>
                    <span className="pub-counter" data-testid="publish-body-counter">
                      {activePlatform === "youtube"
                        ? `${metrics.bodyUtf8Bytes} / 5000 UTF-8 字节`
                        : activePlatform === "bilibili"
                          ? `${metrics.bodyChars} / 2000 字`
                          : `${metrics.bodyChars} 字`}
                    </span>
                  </div>
                  <Button data-testid="publish-copy-body" onClick={() => void handleCopyText(effectiveCopy.body, "正文")} size="sm" variant="outline">
                    复制正文
                  </Button>
                </div>
                <textarea
                  className="wb-textarea min-h-36"
                  data-testid="publish-body-input"
                  disabled={isReadOnly || kuaishouLocked}
                  id="publish-body-input"
                  onChange={(e) => patchPlatform(activePlatform, { body: e.target.value })}
                  placeholder="正文简介"
                  value={effectiveCopy.body}
                />
              </section>

              {/* 底部左右双区：左侧话题标签（无搜索关键词框） + 右侧封面大字 */}
              <div className="pub-bottom-split">
                <section className="prod-field-group">
                  {activeMeta.supportsMainTopic && (
                    <div className="space-y-1 pb-2">
                      <div className="pub-section-head">
                        <label className="pub-section-label" htmlFor="publish-bili-maintopic">主话题</label>
                        <span className="pub-counter" data-testid="publish-bili-maintopic-counter">
                          {metrics.mainTopicCount} / 1
                        </span>
                      </div>
                      <Input
                        data-testid="publish-bili-maintopic"
                        disabled={isReadOnly}
                        id="publish-bili-maintopic"
                        onChange={(e) => patchPlatform("bilibili", { mainTopic: e.target.value })}
                        placeholder="输入 1 个主话题"
                        value={effectiveCopy.mainTopic}
                      />
                    </div>
                  )}

                  <div className="pub-section-head">
                    <div className="flex items-center gap-1.5">
                      <Tag aria-hidden size={13} className="text-[var(--wb-ink-2)]" />
                      <span className="pub-section-label">{activePlatform === "youtube" ? "#话题标签" : "标签"}</span>
                      <span className="pub-counter" data-testid="publish-tags-counter">
                        {activePlatform === "bilibili"
                          ? `${metrics.tagCount} / 10`
                          : activePlatform === "youtube"
                            ? `总 #话题 ${metrics.youtubeTotalHashtags} / 60`
                            : `${metrics.tagCount} 个`}
                      </span>
                    </div>
                    <Button
                      data-testid="publish-copy-tags"
                      onClick={() => void handleCopyText(effectiveCopy.tags.map((t) => `#${t.replace(/^#+/u, "")}`).join(" "), "标签")}
                      size="sm"
                      variant="outline"
                    >
                      复制标签
                    </Button>
                  </div>

                  <div className="pub-tag-list" data-testid="publish-tags-list">
                    {effectiveCopy.tags.map((tag, idx) => (
                      <span key={`${tag}-${idx}`} className="pub-tag-pill">
                        <UserText>#{tag.replace(/^#+/u, "")}</UserText>
                        {!kuaishouLocked && !isReadOnly && (
                          <button
                            aria-label={`移除标签 ${tag}`}
                            className="icon-btn icon-btn--sm"
                            onClick={() => patchPlatform(activePlatform, { tags: effectiveCopy.tags.filter((_, i) => i !== idx) })}
                            type="button"
                          >
                            <X size={11} aria-hidden />
                          </button>
                        )}
                      </span>
                    ))}
                  </div>

                  {!kuaishouLocked && (
                    <div className="flex items-center gap-1.5 pt-1">
                      <Input
                        aria-label="新增话题标签"
                        data-testid="publish-tag-add-input"
                        disabled={isReadOnly}
                        onChange={(e) => setNewTagInput(e.target.value)}
                        onKeyDown={(e) => {
                          if (isImeComposing(e)) return;
                          if (e.key === "Enter") {
                            e.preventDefault();
                            addTag();
                          }
                        }}
                        placeholder="回车添加标签"
                        value={newTagInput}
                      />
                      <Button data-testid="publish-tag-add-btn" disabled={isReadOnly} onClick={addTag} size="sm" variant="outline">
                        <Plus aria-hidden size={13} />
                        添加
                      </Button>
                    </div>
                  )}
                </section>

                <section className="prod-field-group" data-testid="publish-cover-section">
                  <div className="pub-section-head">
                    <div className="flex items-center gap-1.5">
                      <ImageIcon aria-hidden size={13} className="text-[var(--wb-ink-2)]" />
                      <span className="pub-section-label">封面文字</span>
                    </div>
                  </div>
                  <label className="text-[11px] text-[var(--wb-ink-2)]" htmlFor="cover-title-main">主标</label>
                  <Input
                    data-testid="cover-title-main"
                    disabled={isReadOnly}
                    id="cover-title-main"
                    onChange={(e) =>
                      updateBundleWithHistory((p) => ({ ...p, cover: { ...p.cover, coverTitles: { ...p.cover.coverTitles, main: e.target.value } } }))
                    }
                    value={bundle.cover.coverTitles.main}
                  />
                  <label className="text-[11px] text-[var(--wb-ink-2)]" htmlFor="cover-title-sub">副标</label>
                  <Input
                    data-testid="cover-title-sub"
                    disabled={isReadOnly}
                    id="cover-title-sub"
                    onChange={(e) =>
                      updateBundleWithHistory((p) => ({ ...p, cover: { ...p.cover, coverTitles: { ...p.cover.coverTitles, sub: e.target.value } } }))
                    }
                    value={bundle.cover.coverTitles.sub}
                  />
                  {bundle.cover.masterCoverRelPath && (
                    <UserText as="p" className="text-[11px] text-[var(--wb-ink-2)] truncate" data-testid="cover-master-info" title={bundle.cover.masterCoverRelPath}>
                      {bundle.cover.masterCoverRelPath.split("/").pop() ?? bundle.cover.masterCoverRelPath}（{bundle.cover.masterWidth ?? "?"}×{bundle.cover.masterHeight ?? "?"}）
                    </UserText>
                  )}
                </section>
              </div>
            </>
          )}
        </main>

        {/* 右栏实时手机端预览框（按 09-第7步发布-dark.png 与用户特例 5 恢复） */}
        <aside
          aria-label="手机端预览"
          className={cn("pub-preview-pane", !narrow && previewCollapsed && "is-collapsed-desktop", narrow && previewDrawerOpen && "is-drawer-open")}
          data-testid="publish-phone-preview"
        >
          <div className="prod-pane-head">
            <div className="flex items-center gap-1.5">
              <Smartphone size={13} className="text-[var(--wb-accent)]" />
              <span className="text-[12px] font-semibold">预览 · {activeMeta.label}</span>
            </div>
            <div className="flex items-center gap-1.5">
              <div aria-label="预览模式切换" className="wb-seg-pill" role="group">
                <button aria-pressed={previewMode === "primary"} onClick={() => setPreviewMode("primary")} type="button">主推</button>
                <button aria-pressed={previewMode === "candidate"} onClick={() => setPreviewMode("candidate")} type="button">备选</button>
              </div>
              {narrow && (
                <button type="button" className="btn btn-icon-sm" aria-label="收起手机端预览栏" onClick={() => setPreviewDrawerOpen(false)}>
                  <X size={13} />
                </button>
              )}
            </div>
          </div>

          <div className="pub-preview-body">
            <div className={`pub-phone-shell ${isLandscapePlatform ? "is-landscape" : ""}`}>
              {coverPreviewPath && (
                <img alt="封面预览底图" className="pub-phone-cover-bg" src={mediaFileUrl(coverPreviewPath, projectRoot, { cacheKey: coverCacheKey })} />
              )}
              <div className="pub-phone-scrim">
                <div className="flex items-center justify-end text-[11px] opacity-85">
                  <span>{savedActiveRatio}</span>
                </div>

                <div className="pub-phone-center-cover">
                  <p className="text-[14px] font-bold tracking-wide">{bundle.cover.coverTitles.main ? <UserText>{bundle.cover.coverTitles.main}</UserText> : "封面主标"}</p>
                  {bundle.cover.coverTitles.sub && (
                    <UserText as="p" className="text-[11px] opacity-85 mt-0.5">{bundle.cover.coverTitles.sub}</UserText>
                  )}
                </div>

                <div className="flex items-end justify-between gap-2">
                  <div className="pub-phone-meta flex-1 min-w-0">
                    <p className="text-[11.5px] font-semibold leading-snug line-clamp-2">{previewTitleText ? <UserText>{previewTitleText}</UserText> : "主标题"}</p>
                    <p className="text-[11px] opacity-80 line-clamp-2">{effectiveCopy.body ? <UserText>{effectiveCopy.body}</UserText> : "正文简介"}</p>
                    {effectiveCopy.tags.length > 0 && (
                      <UserText as="p" className="text-[11px] text-cyan-300 truncate">
                        {effectiveCopy.tags.slice(0, 4).map((t) => `#${t.replace(/^#+/u, "")}`).join(" ")}
                      </UserText>
                    )}
                  </div>
                  <div className="flex flex-col items-center gap-2 pb-1 text-[11px] opacity-85 shrink-0">
                    <Heart size={14} />
                    <MessageCircle size={14} />
                    <Star size={14} />
                  </div>
                </div>
              </div>
            </div>
          </div>

          <div className="pub-preview-dots" data-testid="publish-completion-dots">
            <span className={`pub-dot-item ${doneTitle ? "is-done" : ""}`}><span className="dot" />标题</span>
            <span className={`pub-dot-item ${doneBody ? "is-done" : ""}`}><span className="dot" />正文</span>
            <span className={`pub-dot-item ${doneTags ? "is-done" : ""}`}><span className="dot" />标签</span>
            <span className={`pub-dot-item ${doneCover ? "is-done" : ""}`}><span className="dot" />封面</span>
          </div>
        </aside>
      </div>

      {/* 弹窗式封面安全裁切（项目选图 + PNG/JPEG/WebP + 鼠标拖拽锁比例安全框 + 叠加引导线不进导出像素） */}
      {cropOpen && (
        <div
          className="wb-modal-backdrop"
          onMouseDown={(e) => {
            if (!cropBusy && e.target === e.currentTarget) closeCropModal();
          }}
        >
          <FocusTrapDialog
            className="wb-dialog pub-crop-modal p-5"
            label="裁切封面"
            onClose={() => { if (!cropBusy) closeCropModal(); }}
            returnFocusRef={cropBtnRef}
            testId="publish-crop-modal"
          >
          <div className="space-y-4">
            <div className="flex flex-wrap items-center gap-2">
              <p className="text-[14px] font-semibold">裁切封面</p>
              <div className="ml-auto flex flex-wrap gap-1.5">
                {COVER_RATIOS.map((ratio) => (
                  <Button
                    data-testid={`crop-ratio-${ratio}`}
                    disabled={isReadOnly || cropBusy}
                    key={ratio}
                    onClick={() => {
                      if (isReadOnly || cropBusyRef.current) return;
                      setCropResult(null);
                      setCropDraft((p) => {
                        if (!p) return p;
                        const existing = p.crops[ratio];
                        const isFullDefault =
                          existing.x === 0 && existing.y === 0 && existing.width === 1 && existing.height === 1;
                        const existingActualAspect =
                          existing.height > 0 ? (existing.width * effectiveImageAspect) / existing.height : 0;
                        const needsRefit =
                          isFullDefault ||
                          (hasRealImageDims && Math.abs(existingActualAspect - ratioValue(ratio)) > 0.02);
                        const nextRect = needsRefit
                          ? { ...existing, ...computeAspectFittedCropRect(ratio, effectiveImageAspect) }
                          : existing;
                        return {
                          ...p,
                          activeRatio: ratio,
                          crops: {
                            ...p.crops,
                            [ratio]: nextRect,
                          },
                        };
                      });
                    }}
                    size="sm"
                    variant={activeCropRatio === ratio ? "default" : "outline"}
                  >
                    {ratio}
                  </Button>
                ))}
              </div>
            </div>

            <div className="pub-crop-layout">
              {/* 左：项目已有图片选择器 */}
              <div className="pub-crop-sources" data-testid="crop-source-picker">
                <p className="text-[11px] font-semibold text-[var(--wb-ink-2)]">项目底图</p>
                {bundle.cover.masterCoverRelPath && (
                  <button
                    className={`pub-crop-source-btn ${effectiveCropSourceRel === bundle.cover.masterCoverRelPath ? "is-active" : ""}`}
                    disabled={cropBusy}
                    onClick={() => {
                      if (cropBusyRef.current) return;
                      if (effectiveCropSourceRel !== bundle.cover.masterCoverRelPath) {
                        setImgNaturalSize({ width: 0, height: 0 });
                        setCropResult(null);
                      }
                      setSelectedSourceRel(bundle.cover.masterCoverRelPath);
                      setCropDraft((p) => (p ? { ...p, sourceRel: bundle.cover.masterCoverRelPath } : p));
                    }}
                    type="button"
                  >
                    <span className="text-[11px] truncate">当前封面（{bundle.cover.masterWidth ?? "?"}×{bundle.cover.masterHeight ?? "?"}）</span>
                  </button>
                )}
                {coverSourcesError && (
                  <p className="text-[11px] text-[var(--wb-danger)]" data-testid="crop-sources-error" role="alert">
                    读取失败：{coverSourcesError}
                  </p>
                )}
                {visibleCoverSources.length === 0 && !bundle.cover.masterCoverRelPath && !coverSourcesError ? (
                  <p className="text-[11px] text-[var(--wb-ink-3)]">暂无项目底图</p>
                ) : (
                  visibleCoverSources.map((src) => {
                    const displayLabel = formatCoverSourceDisplayLabel(src);
                    return (
                      <button
                        className={`pub-crop-source-btn ${effectiveCropSourceRel === src.relPath ? "is-active" : ""}`}
                        data-testid={`crop-source-${src.label}`}
                        disabled={cropBusy}
                        key={src.relPath}
                        onClick={() => {
                          if (cropBusyRef.current) return;
                          if (effectiveCropSourceRel !== src.relPath) {
                            setImgNaturalSize({ width: 0, height: 0 });
                            setCropResult(null);
                          }
                          setSelectedSourceRel(src.relPath);
                          setCropDraft((p) => (p ? { ...p, sourceRel: src.relPath } : p));
                        }}
                        title={src.label}
                        type="button"
                      >
                        <div className="min-w-0 flex-1">
                          <UserText as="p" className="text-[11px] font-medium truncate" title={src.label}>{displayLabel}</UserText>
                          <p className="text-[11px] text-[var(--wb-ink-3)]">{src.group} · {src.format.toUpperCase()} {src.width}×{src.height}</p>
                        </div>
                      </button>
                    );
                  })
                )}
              </div>

              {/* 右：鼠标拖拽锁比例安全框舞台 */}
              <div className="space-y-3">
                <div className="pub-crop-stage" data-testid="crop-stage-preview" ref={cropStageRef}>
                  {effectiveCropSourceRel ? (
                    <img
                      alt="主封面预览"
                      className="h-full w-full object-contain pointer-events-none"
                      crossOrigin="anonymous"
                      onLoad={(e) => {
                        const nw = e.currentTarget.naturalWidth;
                        const nh = e.currentTarget.naturalHeight;
                        if (nw > 0 && nh > 0) setImgNaturalSize({ width: nw, height: nh });
                      }}
                      ref={cropImgRef}
                      src={mediaFileUrl(effectiveCropSourceRel, projectRoot, { cacheKey: coverCacheKey })}
                      style={{ imageOrientation: "none" }}
                    />
                  ) : (
                    <div className="flex h-full items-center justify-center px-4 text-center">
                      <p className="text-[12px] text-white/80">暂无封面</p>
                    </div>
                  )}

                  {/* 鼠标拖拽锁比例裁切框 */}
                  {effectiveCropSourceRel !== null && (
                  <div
                    className="pub-crop-box"
                    data-testid="crop-drag-box"
                    onPointerDown={(e) => startDragCrop("move", e)}
                    style={
                      imgRect !== null && stageSize.width > 0 && stageSize.height > 0
                        ? {
                            left: `${((imgRect.left + activeCropRect.x * imgRect.width) / stageSize.width) * 100}%`,
                            top: `${((imgRect.top + activeCropRect.y * imgRect.height) / stageSize.height) * 100}%`,
                            width: `${((activeCropRect.width * imgRect.width) / stageSize.width) * 100}%`,
                            height: `${((activeCropRect.height * imgRect.height) / stageSize.height) * 100}%`,
                          }
                        : {
                            left: `${activeCropRect.x * 100}%`,
                            top: `${activeCropRect.y * 100}%`,
                            width: `${activeCropRect.width * 100}%`,
                            height: `${activeCropRect.height * 100}%`,
                          }
                    }
                  >
                    {/* 纯叠加安全线（不进入任何导出字节） */}
                    {safeGuides.map((guide) => (
                      <div
                        aria-hidden
                        className="pointer-events-none absolute border border-dashed border-amber-400/75 bg-amber-500/10"
                        data-overlay-only="true"
                        key={guide.label}
                        style={{
                          top: `${guide.topPct}%`,
                          height: `${guide.bottomPct - guide.topPct}%`,
                          left: `${guide.leftPct}%`,
                          width: `${guide.rightPct - guide.leftPct}%`,
                        }}
                      >
                        <span className="bg-black/65 px-1 text-[11px] text-amber-300">{guide.label}</span>
                      </div>
                    ))}
                    <div
                      aria-label="等比例缩放裁切框"
                      className="pub-crop-handle"
                      data-testid="crop-resize-handle"
                      onPointerDown={(e) => startDragCrop("resize", e)}
                    />
                  </div>
                  )}
                </div>

                <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                  <label className="text-[11px]">
                    起点 X
                    <Input
                      data-testid="crop-x-input"
                      disabled={isReadOnly || cropBusy}
                      max={Number(Math.max(0, 1 - activeCropRect.width).toFixed(3))}
                      min={0}
                      onBlur={(e) => {
                        editingCropFieldRef.current = null;
                        const raw = e.target.value.trim();
                        const parsed = Number(raw);
                        const clamped =
                          raw !== "" && Number.isFinite(parsed)
                            ? Number(Math.max(0, Math.min(1 - activeCropRect.width, parsed)).toFixed(3))
                            : activeCropRect.x;
                        updateActiveCropRect({ x: clamped });
                        setCropDrafts((prev) => ({ ...prev, x: String(clamped) }));
                      }}
                      onChange={(e) => {
                        const rawStr = e.target.value;
                        setCropDrafts((prev) => ({ ...prev, x: rawStr }));
                        if (rawStr.trim() === "") return;
                        const raw = Number(rawStr);
                        if (!Number.isFinite(raw) || raw < 0) return;
                        updateActiveCropRect({ x: Number(Math.max(0, Math.min(1 - activeCropRect.width, raw)).toFixed(3)) });
                      }}
                      onFocus={() => {
                        editingCropFieldRef.current = "x";
                      }}
                      step={0.05}
                      type="number"
                      value={cropDrafts.x}
                    />
                  </label>
                  <label className="text-[11px]">
                    起点 Y
                    <Input
                      data-testid="crop-y-input"
                      disabled={isReadOnly || cropBusy}
                      max={Number(Math.max(0, 1 - activeCropRect.height).toFixed(3))}
                      min={0}
                      onBlur={(e) => {
                        editingCropFieldRef.current = null;
                        const raw = e.target.value.trim();
                        const parsed = Number(raw);
                        const clamped =
                          raw !== "" && Number.isFinite(parsed)
                            ? Number(Math.max(0, Math.min(1 - activeCropRect.height, parsed)).toFixed(3))
                            : activeCropRect.y;
                        updateActiveCropRect({ y: clamped });
                        setCropDrafts((prev) => ({ ...prev, y: String(clamped) }));
                      }}
                      onChange={(e) => {
                        const rawStr = e.target.value;
                        setCropDrafts((prev) => ({ ...prev, y: rawStr }));
                        if (rawStr.trim() === "") return;
                        const raw = Number(rawStr);
                        if (!Number.isFinite(raw) || raw < 0) return;
                        updateActiveCropRect({ y: Number(Math.max(0, Math.min(1 - activeCropRect.height, raw)).toFixed(3)) });
                      }}
                      onFocus={() => {
                        editingCropFieldRef.current = "y";
                      }}
                      step={0.05}
                      type="number"
                      value={cropDrafts.y}
                    />
                  </label>
                  <label className="text-[11px]">
                    宽度比例
                    <Input
                      data-testid="crop-width-input"
                      disabled={isReadOnly || cropBusy}
                      max={Number(Math.max(0.05, 1 - activeCropRect.x).toFixed(3))}
                      min={0.05}
                      onBlur={(e) => {
                        editingCropFieldRef.current = null;
                        const raw = e.target.value.trim();
                        const parsed = Number(raw);
                        const targetAspect = ratioValue(activeCropRatio);
                        const maxW = Math.max(0.05, 1 - activeCropRect.x);
                        const maxH = Math.max(0.05, 1 - activeCropRect.y);
                        let nextW = raw !== "" && Number.isFinite(parsed) ? Math.max(0.05, Math.min(maxW, parsed)) : activeCropRect.width;
                        let nextH = (nextW * effectiveImageAspect) / targetAspect;
                        if (nextH > maxH) {
                          nextH = maxH;
                          nextW = Math.max(0.05, Math.min(maxW, (nextH * targetAspect) / effectiveImageAspect));
                        }
                        const roundedW = Number(nextW.toFixed(3));
                        const roundedH = Number(Math.max(0.05, nextH).toFixed(3));
                        updateActiveCropRect({ width: roundedW, height: roundedH });
                        setCropDrafts((prev) => ({ ...prev, width: String(roundedW), height: String(roundedH) }));
                      }}
                      onChange={(e) => {
                        const rawStr = e.target.value;
                        setCropDrafts((prev) => ({ ...prev, width: rawStr }));
                        if (rawStr.trim() === "") return;
                        const raw = Number(rawStr);
                        if (!Number.isFinite(raw) || raw < 0.05) return;
                        const targetAspect = ratioValue(activeCropRatio);
                        const maxW = Math.max(0.05, 1 - activeCropRect.x);
                        const maxH = Math.max(0.05, 1 - activeCropRect.y);
                        let nextW = Math.max(0.05, Math.min(maxW, raw));
                        let nextH = (nextW * effectiveImageAspect) / targetAspect;
                        if (nextH > maxH) {
                          nextH = maxH;
                          nextW = Math.max(0.05, Math.min(maxW, (nextH * targetAspect) / effectiveImageAspect));
                        }
                        updateActiveCropRect({
                          width: Number(nextW.toFixed(3)),
                          height: Number(Math.max(0.05, nextH).toFixed(3)),
                        });
                      }}
                      onFocus={() => {
                        editingCropFieldRef.current = "width";
                      }}
                      step={0.05}
                      type="number"
                      value={cropDrafts.width}
                    />
                  </label>
                  <label className="text-[11px]">
                    高度比例
                    <Input
                      data-testid="crop-height-input"
                      disabled={isReadOnly || cropBusy}
                      max={Number(Math.max(0.05, 1 - activeCropRect.y).toFixed(3))}
                      min={0.05}
                      onBlur={(e) => {
                        editingCropFieldRef.current = null;
                        const raw = e.target.value.trim();
                        const parsed = Number(raw);
                        const targetAspect = ratioValue(activeCropRatio);
                        const maxW = Math.max(0.05, 1 - activeCropRect.x);
                        const maxH = Math.max(0.05, 1 - activeCropRect.y);
                        let nextH = raw !== "" && Number.isFinite(parsed) ? Math.max(0.05, Math.min(maxH, parsed)) : activeCropRect.height;
                        let nextW = (nextH * targetAspect) / effectiveImageAspect;
                        if (nextW > maxW) {
                          nextW = maxW;
                          nextH = Math.max(0.05, Math.min(maxH, (nextW * effectiveImageAspect) / targetAspect));
                        }
                        const roundedW = Number(Math.max(0.05, nextW).toFixed(3));
                        const roundedH = Number(nextH.toFixed(3));
                        updateActiveCropRect({ width: roundedW, height: roundedH });
                        setCropDrafts((prev) => ({ ...prev, width: String(roundedW), height: String(roundedH) }));
                      }}
                      onChange={(e) => {
                        const rawStr = e.target.value;
                        setCropDrafts((prev) => ({ ...prev, height: rawStr }));
                        if (rawStr.trim() === "") return;
                        const raw = Number(rawStr);
                        if (!Number.isFinite(raw) || raw < 0.05) return;
                        const targetAspect = ratioValue(activeCropRatio);
                        const maxW = Math.max(0.05, 1 - activeCropRect.x);
                        const maxH = Math.max(0.05, 1 - activeCropRect.y);
                        let nextH = Math.max(0.05, Math.min(maxH, raw));
                        let nextW = (nextH * targetAspect) / effectiveImageAspect;
                        if (nextW > maxW) {
                          nextW = maxW;
                          nextH = Math.max(0.05, Math.min(maxH, (nextW * effectiveImageAspect) / targetAspect));
                        }
                        updateActiveCropRect({
                          width: Number(Math.max(0.05, nextW).toFixed(3)),
                          height: Number(nextH.toFixed(3)),
                        });
                      }}
                      onFocus={() => {
                        editingCropFieldRef.current = "height";
                      }}
                      step={0.05}
                      type="number"
                      value={cropDrafts.height}
                    />
                  </label>
                </div>
              </div>
            </div>

            {cropResult && (
              <div className="space-y-1 text-[12px]" data-testid="crop-export-result">
                <p>已导出：{cropResult.exportedRelPath}（{cropResult.exportedWidth}×{cropResult.exportedHeight}）</p>
                {cropResult.lowResolutionWarning && (
                  <p className="text-[var(--wb-warn)]" data-testid="crop-low-res-warning">{cropResult.lowResolutionMessage}</p>
                )}
              </div>
            )}

            {saveError && (
              <p className="text-[12px] text-[var(--wb-danger)] rounded border border-[var(--wb-danger)]/40 px-3 py-1.5" role="alert" data-testid="crop-modal-error">
                {saveError}
              </p>
            )}

            <div className="flex justify-end gap-2">
              <Button disabled={cropBusy} onClick={() => { if (!cropBusy) closeCropModal(); }} size="sm" variant="outline">
                <X aria-hidden size={13} />
                关闭
              </Button>
              <Button data-testid="crop-export-btn" disabled={isReadOnly || cropBusy || !effectiveCropSourceRel} onClick={() => void handleExportCrop()} size="sm" variant="default">
                {cropBusy ? "导出中…" : "导出"}
              </Button>
            </div>
          </div>
          </FocusTrapDialog>
        </div>
      )}

      {leaveConfirm !== null && (
        <div
          className="wb-modal-backdrop"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) setLeaveConfirm(null);
          }}
        >
          <FocusTrapDialog
            className="wb-dialog w-full max-w-md p-5"
            label="未保存的发布物料"
            onClose={() => setLeaveConfirm(null)}
            testId="publish-leave-dialog"
          >
          <div className="space-y-3">
            <h2 className="text-[14px] font-semibold">有未保存改动</h2>
            <p className="text-[12px] text-[var(--wb-ink-2)]">离开前是否保存当前改动？</p>
            {saveStatus === "saving" && (
              <p className="text-[11.5px] text-[var(--wb-warn)]" role="status" data-testid="publish-leave-saving-warning">
                正在保存中，选择「不保存」将停止更新本地状态，但已发出的保存请求可能已写入磁盘。
              </p>
            )}
            {saveError && (
              <p role="alert" className="text-[12px] text-[var(--wb-danger)]" data-testid="publish-leave-error">
                {saveError}
              </p>
            )}
            <div className="flex flex-wrap justify-end gap-2">
              <Button data-testid="publish-leave-stay" onClick={() => setLeaveConfirm(null)} size="sm" variant="outline">
                留在此页
              </Button>
              <Button
                data-testid="publish-leave-discard"
                onClick={() => {
                  allowLeaveRef.current = true;
                  saveSeqRef.current += 1;
                  reloadSeqRef.current += 1;
                  editSeqRef.current += 1;
                  if (savedSnapshotRef.current) {
                    dispatchHistory({ type: "reset", bundle: JSON.parse(savedSnapshotRef.current) as PublishBundle });
                  }
                  clearHotExitStash(`publish:${rootRef.current}`);
                  setStashNotice(null);
                  setStashedConflict(null);
                  failedSerializedRef.current = null;
                  setSaveError(null);
                  setSaveStatus("saved");
                  const proceed = leaveConfirm.proceed;
                  setLeaveConfirm(null);
                  proceed();
                }}
                size="sm"
                variant="destructive"
              >
                不保存
              </Button>
              <Button
                data-testid="publish-leave-save"
                disabled={isReadOnly || saveStatus === "saving" || cropBusy}
                onClick={() => {
                  void persistBundle(bundleRef.current).then((ok) => {
                    if (!ok) return;
                    allowLeaveRef.current = true;
                    const proceed = leaveConfirm.proceed;
                    setLeaveConfirm(null);
                    proceed();
                  });
                }}
                size="sm"
                variant="default"
              >
                保存离开
              </Button>
            </div>
          </div>
          </FocusTrapDialog>
        </div>
      )}

      {kuaishouSyncConfirmOpen && (
        <div
          className="wb-modal-backdrop"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) setKuaishouSyncConfirmOpen(false);
          }}
        >
          <FocusTrapDialog
            className="wb-dialog"
            label="同抖音"
            onClose={() => setKuaishouSyncConfirmOpen(false)}
            testId="kuaishou-sync-confirm-dialog"
          >
            <div className="space-y-3">
              <h2 className="text-[14px] font-semibold">同抖音</h2>
              <p className="text-[12px] text-[var(--wb-ink-2)]">
                启用「同抖音」后，快手现有独立标题、正文与标签将被抖音文案覆盖，确定继续吗？
              </p>
              <div className="flex flex-wrap justify-end gap-2">
                <Button
                  data-testid="kuaishou-sync-cancel"
                  onClick={() => setKuaishouSyncConfirmOpen(false)}
                  size="sm"
                  variant="outline"
                >
                  取消
                </Button>
                <Button
                  data-testid="kuaishou-sync-confirm"
                  onClick={() => {
                    setKuaishouSyncConfirmOpen(false);
                    patchPlatform("kuaishou", { sameAsDouyin: true });
                  }}
                  size="sm"
                  variant="default"
                >
                  确认
                </Button>
              </div>
            </div>
          </FocusTrapDialog>
        </div>
      )}
    </div>
  );
}
