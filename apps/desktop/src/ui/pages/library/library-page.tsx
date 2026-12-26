// 项目内「素材库 + 自由创作台」（#/library）：
// - 5 筛选页签（全部 / 外部原图 / 自生素材 / 未引用 / 原图缺失）；
// - 拖拽/粘贴/本地选择导入（SHA-256 自动去重 + dHash 相似提示）；
// - 缺失原图高亮与目录批量重连、安全回收站清理孤图；
// - 局部裁切、设为定妆（0 额度）、指派关键帧/镜头；
// - 项目内自由创作台（生图 + 无声生视频，65 模型目录 + 切换降级拦截 + 有序槽位重排联动占位符）。
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { ArchiveRestore, ArrowRight, Copy, FileText, FolderInput, FolderOpen, FolderSearch, Images, Pencil, RefreshCw, RotateCcw, Trash2, Upload, X } from "lucide-react";
import { GenerationExtensionSlot } from "../../components/extensions/generation-extension-slot.js";
import { FocusTrapDialog } from "../../components/focus-trap-dialog.js";
import { SurfaceHeader, Zone } from "../../components/surface.js";
import { UserText } from "../../components/user-text.js";
import {
  eventMatchesWorkspacePaths,
  isFocusInEditableControl,
  normalizeProjectRootForCompare,
  PROJECT_FILES_CHANGED_EVENT,
} from "../../components/workspace/external-files-changed-banner.js";
import { ApiError } from "../../lib/api-client.js";
import { getDesktopBridge, type ProjectFilesChangedEvent } from "../../lib/desktop.js";
import { useLocale } from "../../lib/i18n.js";
import { hasOpenModalDialog } from "../../lib/keyboard-guards.js";
import { mediaFileUrl } from "../../lib/media-files.js";
import { copyTextToClipboard, promptClient } from "../../lib/prompt-client.js";
import { navigate } from "../../lib/router.js";
import { getOpenSummary, subscribeOpenSummary } from "../../lib/session-store.js";
import { refreshShellStatus, useWriteMode } from "../../lib/shell-status.js";
import { step2SettingsClient } from "../../lib/step2-settings-client.js";
import { formatTimestampLocalized } from "../../../shared/i18n/formatter.js";
import {
  referencesClient,
  type OrphanReferenceFile,
  type ReferenceDocumentViewItem,
  type ReferenceFilterTab,
  type ReferenceViewItem,
  type SafeTrashEntry,
  type SafeTrashEntryKind,
} from "../../lib/references-client.js";
import {
  CropDialog,
  LightboxCompare,
  type LightboxImageItem,
} from "../../components/references/index.js";

const FILTER_TABS: ReadonlyArray<{ id: ReferenceFilterTab; label: string }> = [
  { id: "all", label: "全部" },
  { id: "external", label: "外部原图" },
  { id: "freeform_gen", label: "自生素材" },
  { id: "unreferenced", label: "未引用" },
  { id: "missing", label: "原图缺失" },
];

const EMPTY_FILTER_COPY: Record<ReferenceFilterTab, string> = {
  all: "拖入或粘贴图片",
  external: "暂无外部原图",
  freeform_gen: "暂无自生素材",
  unreferenced: "暂无未引用素材",
  missing: "暂无缺失原图",
};

type SettingKind = "foundation" | "state" | "angle" | "scene-foundation" | "prop" | "style";

interface SettingSelectOption {
  stableId: string;
  kind: SettingKind;
  label: string;
}

interface ShotSelectOption {
  shotId: string;
  label: string;
}

interface MetaEditTarget {
  id: string;
  displayName: string;
  title: string;
  sourceNote: string;
  sourcePlatform: string;
  sourceModel: string;
  sourcePrompt: string;
  sourceUrl: string;
  tagsText: string;
}

const REFERENCE_DOC_EXTENSIONS = [
  "md",
  "txt",
  "pdf",
  "docx",
  "doc",
  "xlsx",
  "xls",
  "pptx",
  "ppt",
  "csv",
  "json",
  "rtf",
  "html",
  "htm",
  "epub",
];

function mapCategoryToSettingKind(category: string): SettingKind {
  if (category === "scene") return "scene-foundation";
  if (category === "prop") return "prop";
  if (category === "style") return "style";
  if (category === "state") return "state";
  if (category === "angle") return "angle";
  return "foundation";
}

const MAX_REFERENCE_FILE_BYTES = 32 * 1024 * 1024;
const SUPPORTED_IMAGE_MIME_SET = new Set(["image/png", "image/jpeg", "image/jpg", "image/webp"]);
const SUPPORTED_IMAGE_EXT_RE = /\.(png|jpe?g|webp)$/iu;

function isSupportedImageFile(file: File): boolean {
  const mime = (file.type || "").trim().toLowerCase();
  if (mime.length > 0 && !SUPPORTED_IMAGE_MIME_SET.has(mime)) {
    return false;
  }
  const hasExt = /\.[a-z0-9]+$/iu.test(file.name);
  if (mime.length === 0 || hasExt) {
    return SUPPORTED_IMAGE_EXT_RE.test(file.name);
  }
  return SUPPORTED_IMAGE_MIME_SET.has(mime);
}

function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const raw = String(reader.result ?? "");
      const idx = raw.indexOf(",");
      resolve(idx >= 0 ? raw.slice(idx + 1) : raw);
    };
    reader.onerror = () => reject(new Error("读取图片字节失败"));
    reader.readAsDataURL(file);
  });
}

const EMPTY_COUNTS: Record<ReferenceFilterTab, number> = {
  all: 0,
  external: 0,
  freeform_gen: 0,
  unreferenced: 0,
  missing: 0,
};

const TRASH_KIND_LABELS: Record<SafeTrashEntryKind, string> = {
  "crop-cache": "裁切缓存",
  reference: "参考图",
  media: "媒体",
  other: "其他",
};

function formatTrashBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function LibraryPage() {
  const summary = useSyncExternalStore(subscribeOpenSummary, getOpenSummary, getOpenSummary);
  const projectRoot = summary?.projectRoot ?? null;
  const writeMode = useWriteMode();
  const isReadOnly = writeMode === "readonly";
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const rootRef = useRef(projectRoot);
  rootRef.current = projectRoot;
  const prevRootRef = useRef(projectRoot);
  const loadSeqRef = useRef(0);
  const mountedRef = useRef(true);
  const effectiveLocale = useLocale();
  const missingPollCountsRef = useRef<Map<string, number>>(new Map());

  const [filter, setFilter] = useState<ReferenceFilterTab>("all");
  const filterRef = useRef(filter);
  filterRef.current = filter;
  const pendingFilterResetRef = useRef(false);
  const [items, setItems] = useState<ReferenceViewItem[]>([]);
  const [documents, setDocuments] = useState<ReferenceDocumentViewItem[]>([]);
  const [counts, setCounts] = useState<Record<ReferenceFilterTab, number>>(EMPTY_COUNTS);
  const [orphans, setOrphans] = useState<OrphanReferenceFile[]>([]);
  const [loading, setLoading] = useState(true);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [dialogError, setDialogError] = useState<string | null>(null);

  // 弹窗/抽屉子态
  const [cropTarget, setCropTarget] = useState<ReferenceViewItem | null>(null);
  const [lightbox, setLightbox] = useState<{ title: string; items: LightboxImageItem[] } | null>(null);
  const [metaEditTarget, setMetaEditTarget] = useState<MetaEditTarget | null>(null);
  const [cleanDialogOpen, setCleanDialogOpen] = useState(false);
  const [trashDialogOpen, setTrashDialogOpen] = useState(false);
  const [trashItems, setTrashItems] = useState<SafeTrashEntry[]>([]);
  const [trashTotalCount, setTrashTotalCount] = useState(0);
  const [trashTotalBytes, setTrashTotalBytes] = useState(0);
  const [trashLoading, setTrashLoading] = useState(false);
  const [trashBusy, setTrashBusy] = useState(false);
  const [trashError, setTrashError] = useState<string | null>(null);
  const [trashNotice, setTrashNotice] = useState<string | null>(null);
  const [trashConfirmDeleteId, setTrashConfirmDeleteId] = useState<string | null>(null);
  const [trashConfirmEmpty, setTrashConfirmEmpty] = useState(false);
  const [trashConflictEntryId, setTrashConflictEntryId] = useState<string | null>(null);
  const trashSeqRef = useRef(0);
  const trashActionLockRef = useRef(false);
  const [relinkFolderOpen, setRelinkFolderOpen] = useState(false);
  const [relinkFolderPath, setRelinkFolderPath] = useState("");
  const [ingestBarOpen, setIngestBarOpen] = useState(false);
  const [ingestDirPath, setIngestDirPath] = useState("");
  const [ingestCategory, setIngestCategory] = useState<"auto" | "character" | "scene" | "prop" | "style" | "transition">("auto");
  const [ingestPlatform, setIngestPlatform] = useState("");
  const [ingestModel, setIngestModel] = useState("");
  const [ingestPrompt, setIngestPrompt] = useState("");
  const [ingestNote, setIngestNote] = useState("");
  const [ingestSkipDuplicates, setIngestSkipDuplicates] = useState(false);
  const [recentBatchIngest, setRecentBatchIngest] = useState<{
    importedCount: number;
    items: Array<{ target: string; category: string; subtag?: string; relativePath: string }>;
  } | null>(null);
  const [pendingFreeformTaskIds, setPendingFreeformTaskIds] = useState<string[]>([]);
  const [assignTarget, setAssignTarget] = useState<ReferenceViewItem | null>(null);
  const [assignCropId, setAssignCropId] = useState("");
  const [assignMode, setAssignMode] = useState<"setting" | "keyframe" | "shot">("setting");
  const [assignSettingKind, setAssignSettingKind] = useState<SettingKind>("foundation");
  const [assignStableId, setAssignStableId] = useState("");
  const assignStableIdRef = useRef(assignStableId);
  assignStableIdRef.current = assignStableId;
  const [assignShotId, setAssignShotId] = useState("");
  const [settingOptions, setSettingOptions] = useState<SettingSelectOption[]>([]);
  const [shotOptions, setShotOptions] = useState<ShotSelectOption[]>([]);
  const [busyAction, setBusyAction] = useState(false);
  const actionLockRef = useRef(false);
  const importFilesRef = useRef<(files: FileList | File[]) => Promise<void>>(async () => undefined);

  const resetIngestBarForm = useCallback((): void => {
    setIngestDirPath("");
    setIngestCategory("auto");
    setIngestPlatform("");
    setIngestModel("");
    setIngestPrompt("");
    setIngestNote("");
    setIngestSkipDuplicates(false);
  }, []);

  const closeIngestBar = useCallback((): void => {
    setIngestBarOpen(false);
    resetIngestBarForm();
  }, [resetIngestBarForm]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const loadLibrary = useCallback(async (tab: ReferenceFilterTab, options?: { silent?: boolean }) => {
    const seq = ++loadSeqRef.current;
    const startedRoot = rootRef.current;
    if (!options?.silent) {
      setLoading(true);
      setError(null);
    }
    try {
      const res = await referencesClient.list(tab);
      if (!mountedRef.current || seq !== loadSeqRef.current || rootRef.current !== startedRoot) return;
      setItems(res.items);
      setDocuments(Array.isArray(res.documents) ? res.documents : []);
      setCounts(res.counts);
      setOrphans(res.orphans);
    } catch (err: unknown) {
      if (!mountedRef.current || seq !== loadSeqRef.current || rootRef.current !== startedRoot) return;
      if (!options?.silent) {
        setError(err instanceof Error ? err.message : "参考库加载失败。");
      }
    } finally {
      if (mountedRef.current && seq === loadSeqRef.current && rootRef.current === startedRoot) {
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    if (prevRootRef.current === projectRoot) return;
    prevRootRef.current = projectRoot;
    loadSeqRef.current += 1;
    actionLockRef.current = false;
    missingPollCountsRef.current.clear();
    setItems([]);
    setDocuments([]);
    setCounts(EMPTY_COUNTS);
    setOrphans([]);
    setRelinkFolderPath("");
    resetIngestBarForm();
    setSettingOptions([]);
    setShotOptions([]);
    setAssignStableId("");
    setAssignSettingKind("foundation");
    setAssignShotId("");
    setRecentBatchIngest(null);
    setPendingFreeformTaskIds([]);
    setCleanDialogOpen(false);
    trashSeqRef.current += 1;
    trashActionLockRef.current = false;
    setTrashDialogOpen(false);
    setTrashItems([]);
    setTrashTotalCount(0);
    setTrashTotalBytes(0);
    setTrashLoading(false);
    setTrashBusy(false);
    setTrashError(null);
    setTrashNotice(null);
    setTrashConfirmDeleteId(null);
    setTrashConfirmEmpty(false);
    setTrashConflictEntryId(null);
    setAssignTarget(null);
    setAssignCropId("");
    setCropTarget(null);
    setLightbox(null);
    setMetaEditTarget(null);
    setRelinkFolderOpen(false);
    setIngestBarOpen(false);
    setBusyAction(false);
    setDialogError(null);
    setError(null);
    setNotice(null);
    if (filterRef.current !== "all") {
      pendingFilterResetRef.current = true;
      setFilter("all");
    }
  }, [projectRoot, resetIngestBarForm]);

  useEffect(() => {
    if (pendingFilterResetRef.current) {
      if (filter !== "all") return;
      pendingFilterResetRef.current = false;
    }
    if (projectRoot === null) {
      loadSeqRef.current += 1;
      setItems([]);
      setDocuments([]);
      setCounts(EMPTY_COUNTS);
      setOrphans([]);
      setLoading(false);
      return;
    }
    void loadLibrary(filter);
  }, [filter, projectRoot, loadLibrary]);

  useEffect(() => {
    if (pendingFreeformTaskIds.length === 0) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const startedRoot = rootRef.current;

    const pollPendingTasks = async () => {
      try {
        const res = await referencesClient.listTasks();
        if (cancelled || rootRef.current !== startedRoot) return;
        const taskList = Array.isArray(res?.tasks) ? res.tasks : [];
        const stillRunning: string[] = [];
        let succeededCount = 0;
        let cancelledCount = 0;
        let droppedMissingCount = 0;
        const failedMessages: string[] = [];

        for (const id of pendingFreeformTaskIds) {
          const matched = taskList.find((t) => t.id === id);
          if (matched === undefined) {
            const misses = (missingPollCountsRef.current.get(id) ?? 0) + 1;
            missingPollCountsRef.current.set(id, misses);
            if (misses < 5) {
              stillRunning.push(id);
            } else {
              missingPollCountsRef.current.delete(id);
              droppedMissingCount += 1;
            }
            continue;
          }
          missingPollCountsRef.current.delete(id);
          if (matched.state === "queued" || matched.state === "running") {
            stillRunning.push(id);
            continue;
          }
          const isCancelled =
            Boolean(matched.flags?.includes("cancelled"))
            || Boolean(matched.flags?.includes("abandoned"))
            || matched.lifecycleState === "cancelled"
            || matched.lifecycleState === "abandoned";
          if (isCancelled) {
            cancelledCount += 1;
            continue;
          }
          const isFailed =
            matched.result?.ok === false
            || matched.lifecycleState === "failed"
            || Boolean(matched.flags?.includes("interrupted"))
            || matched.lifecycleState === "interrupted";
          if (isFailed) {
            const errMsg =
              matched.result && !matched.result.ok
                ? matched.result.error.message
                : matched.progressHint || "生成任务未成功完成。";
            failedMessages.push(errMsg);
            continue;
          }
          succeededCount += 1;
        }

        if (stillRunning.length < pendingFreeformTaskIds.length) {
          await loadLibrary(filterRef.current, { silent: true });
          if (!mountedRef.current || cancelled || rootRef.current !== startedRoot) return;
          refreshShellStatus();
          if (failedMessages.length > 0) {
            setError(`生成失败：${failedMessages[0]}`);
          } else if (succeededCount > 0 && stillRunning.length === 0) {
            setNotice("草稿已生成");
          } else if (cancelledCount > 0 && stillRunning.length === 0) {
            setNotice("已取消生成");
          } else if (droppedMissingCount > 0 && stillRunning.length === 0) {
            setNotice("任务已停止跟踪");
          }
          const polledIds = new Set(pendingFreeformTaskIds);
          const stillRunningSet = new Set(stillRunning);
          setPendingFreeformTaskIds((prev) =>
            prev.filter((id) => !polledIds.has(id) || stillRunningSet.has(id)),
          );
          return;
        }
        if (mountedRef.current && !cancelled && rootRef.current === startedRoot && stillRunning.length > 0) {
          timer = setTimeout(() => void pollPendingTasks(), 1200);
        }
      } catch (err: unknown) {
        if (err instanceof ApiError && err.code === "not-open") {
          cancelled = true;
          if (mountedRef.current && rootRef.current === startedRoot) {
            setPendingFreeformTaskIds([]);
            navigate("open");
          }
          return;
        }
        if (!cancelled && rootRef.current === startedRoot) {
          timer = setTimeout(() => void pollPendingTasks(), 2000);
        }
      }
    };

    timer = setTimeout(() => void pollPendingTasks(), 800);
    return () => {
      cancelled = true;
      if (timer !== null) clearTimeout(timer);
    };
  }, [pendingFreeformTaskIds, filter, loadLibrary]);

  useEffect(() => {
    let cancelled = false;
    const startedRoot = projectRoot;
    if (startedRoot === null) return;
    void step2SettingsClient
      .fetchWorkspace()
      .then((res) => {
        if (cancelled || !mountedRef.current || rootRef.current !== startedRoot || !res.supported || !res.view) return;
        const opts: SettingSelectOption[] = [];
        for (const grp of res.view.groups) {
          for (const ent of grp.entities) {
            opts.push({
              stableId: ent.entityId,
              kind: mapCategoryToSettingKind(ent.category),
              label: `${grp.label} · ${ent.name}`,
            });
            for (const variant of ent.variants ?? []) {
              opts.push({
                stableId: variant.entityId,
                kind: variant.category,
                label: `${grp.label} · ${ent.name} / ${variant.name}`,
              });
            }
          }
        }
        setSettingOptions(opts);
        if (opts.length > 0 && assignStableIdRef.current.trim().length === 0) {
          setAssignStableId(opts[0]!.stableId);
          setAssignSettingKind(opts[0]!.kind);
        }
      })
      .catch(() => undefined);

    void promptClient
      .getStep4()
      .then((step4) => {
        if (cancelled || !mountedRef.current || rootRef.current !== startedRoot || !Array.isArray(step4?.shots)) return;
        const shots: ShotSelectOption[] = step4.shots.map((s) => ({
          shotId: s.shotId,
          label: `${s.sceneName ? `${s.sceneName} / ` : ""}${s.displayName}`,
        }));
        setShotOptions(shots);
        if (shots.length > 0) {
          setAssignShotId((cur) => (shots.some((o) => o.shotId === cur) ? cur : shots[0]!.shotId));
        }
      })
      .catch(() => {
        if (cancelled || !mountedRef.current || rootRef.current !== startedRoot) return;
        const fallbackShots: ShotSelectOption[] = [];
        for (const sc of summary?.scenes ?? []) {
          for (const grp of sc.groups) {
            for (const sh of grp.shots) {
              fallbackShots.push({ shotId: sh.shotId, label: sh.displayName ?? sh.shotId });
            }
          }
        }
        if (fallbackShots.length > 0) {
          setShotOptions(fallbackShots);
          setAssignShotId((cur) => (fallbackShots.some((o) => o.shotId === cur) ? cur : fallbackShots[0]!.shotId));
        }
      });

    return () => {
      cancelled = true;
    };
  }, [projectRoot, summary]);

  const importFiles = async (files: FileList | File[]): Promise<void> => {
    if (isReadOnly || actionLockRef.current) return;
    const startedRoot = rootRef.current;
    actionLockRef.current = true;
    setBusyAction(true);
    setError(null);
    setNotice(null);
    let added = 0;
    let deduped = 0;
    let simWarn = "";
    let caughtError: string | null = null;
    try {
      const bridge = getDesktopBridge();
      for (const file of Array.from(files)) {
        if (!isSupportedImageFile(file)) {
          caughtError = `不支持的文件格式：${file.name}（仅支持 PNG、JPG、WebP）`;
          continue;
        }
        if (file.size <= 0 || file.size > MAX_REFERENCE_FILE_BYTES) {
          caughtError = `文件大小无效或超过 32MB 上限：${file.name}`;
          continue;
        }
        const nativePath = typeof bridge.getPathForFile === "function" ? bridge.getPathForFile(file) : null;
        const trimmedNativePath = typeof nativePath === "string" ? nativePath.trim() : "";
        const res = trimmedNativePath.length > 0
          ? await referencesClient.importAsset({
              sourceFilePath: trimmedNativePath,
              origin: "external",
            })
          : await (async () => {
              const base64 = await readFileAsBase64(file);
              if (!mountedRef.current || rootRef.current !== startedRoot) return null;
              return referencesClient.importAsset({
                bytesBase64: base64,
                fileName: file.name,
                origin: "external",
              });
            })();
        if (res === null) return;
        if (!mountedRef.current || rootRef.current !== startedRoot) return;
        if (res.deduplicated) deduped += 1;
        else added += 1;
        if (!simWarn && res.similarHits.length > 0) {
          simWarn = `发现结构相近参考图：${res.similarHits[0]!.fileName}`;
        }
      }
    } catch (err: unknown) {
      caughtError = err instanceof Error ? err.message : "导入失败";
    } finally {
      if (mountedRef.current && rootRef.current === startedRoot) {
        if (added > 0 || deduped > 0) {
          await loadLibrary(filterRef.current);
        }
        if (mountedRef.current && rootRef.current === startedRoot) {
          if (caughtError !== null) {
            setError(caughtError);
          }
          if (added > 0 || deduped > 0) {
            setNotice(`已导入 ${added} 张${deduped > 0 ? `，重复跳过 ${deduped} 张` : ""}${simWarn ? `（${simWarn}）` : ""}`);
          }
          actionLockRef.current = false;
          setBusyAction(false);
        }
      }
    }
  };

  importFilesRef.current = importFiles;

  useEffect(() => {
    const onWindowPaste = (e: ClipboardEvent): void => {
      if (isReadOnly || hasOpenModalDialog()) return;
      const active = document.activeElement;
      if (
        active instanceof HTMLElement
        && (active.isContentEditable || active.tagName === "INPUT" || active.tagName === "TEXTAREA" || active.tagName === "SELECT")
      ) {
        return;
      }
      const files = e.clipboardData?.files;
      if (files && files.length > 0) {
        void importFilesRef.current(files);
      }
    };
    window.addEventListener("paste", onWindowPaste);
    return () => window.removeEventListener("paste", onWindowPaste);
  }, [isReadOnly]);

  const handleNativeSelect = async (): Promise<void> => {
    if (isReadOnly || actionLockRef.current) return;
    const bridge = getDesktopBridge();
    if (typeof bridge.selectFiles !== "function") {
      fileInputRef.current?.click();
      return;
    }
    const startedRoot = rootRef.current;
    actionLockRef.current = true;
    setBusyAction(true);
    setError(null);
    setNotice(null);
    let added = 0;
    let deduped = 0;
    let simWarn = "";
    let caughtError: string | null = null;
    try {
      let picked: string[] | null | undefined;
      try {
        picked = await bridge.selectFiles({
          filters: [{ name: "图片", extensions: ["png", "jpg", "jpeg", "webp"] }],
        });
      } catch {
        if (mountedRef.current && rootRef.current === startedRoot) {
          actionLockRef.current = false;
          setBusyAction(false);
          fileInputRef.current?.click();
        }
        return;
      }
      if (!mountedRef.current || rootRef.current !== startedRoot) return;
      if (!picked || picked.length === 0) {
        return;
      }
      for (const sourceFilePath of picked) {
        if (!mountedRef.current || rootRef.current !== startedRoot) return;
        const res = await referencesClient.importAsset({ sourceFilePath, origin: "external" });
        if (!mountedRef.current || rootRef.current !== startedRoot) return;
        if (res.deduplicated) deduped += 1;
        else added += 1;
        if (!simWarn && res.similarHits.length > 0) {
          simWarn = `发现结构相近参考图：${res.similarHits[0]!.fileName}`;
        }
      }
    } catch (err: unknown) {
      caughtError = err instanceof Error ? err.message : "导入失败";
    } finally {
      if (mountedRef.current && rootRef.current === startedRoot) {
        if (added > 0 || deduped > 0) {
          await loadLibrary(filterRef.current);
        }
        if (mountedRef.current && rootRef.current === startedRoot) {
          if (caughtError !== null) {
            setError(caughtError);
          }
          if (added > 0 || deduped > 0) {
            setNotice(`已导入 ${added} 张${deduped > 0 ? `，重复跳过 ${deduped} 张` : ""}${simWarn ? `（${simWarn}）` : ""}`);
          }
          actionLockRef.current = false;
          setBusyAction(false);
        }
      }
    }
  };

  const handleBatchRelink = async (): Promise<void> => {
    if (isReadOnly || !relinkFolderPath.trim() || actionLockRef.current) return;
    const startedRoot = rootRef.current;
    actionLockRef.current = true;
    setBusyAction(true);
    setError(null);
    try {
      const res = await referencesClient.relinkBatch(relinkFolderPath.trim());
      if (!mountedRef.current || rootRef.current !== startedRoot) return;
      setRelinkFolderOpen(false);
      setNotice(`已重连 ${res.relinkedCount} 张${res.stillMissingIds.length > 0 ? `，未匹配 ${res.stillMissingIds.length} 张` : ""}`);
      await loadLibrary(filterRef.current);
    } catch (err: unknown) {
      if (!mountedRef.current || rootRef.current !== startedRoot) return;
      setError(err instanceof Error ? err.message : "重连失败");
    } finally {
      if (mountedRef.current && rootRef.current === startedRoot) {
        actionLockRef.current = false;
        setBusyAction(false);
      }
    }
  };

  const handleBatchIngest = async (): Promise<void> => {
    if (isReadOnly || !ingestDirPath.trim() || actionLockRef.current) return;
    const startedRoot = rootRef.current;
    actionLockRef.current = true;
    setBusyAction(true);
    setError(null);
    setNotice(null);
    try {
      const trimmedPlatform = ingestPlatform.trim();
      const trimmedModel = ingestModel.trim();
      const trimmedPrompt = ingestPrompt.trim();
      const trimmedNote = ingestNote.trim();
      const res = await referencesClient.ingestMedia({
        mode: "batch",
        sourceDir: ingestDirPath.trim(),
        category: ingestCategory,
        enable: true,
        ...(ingestSkipDuplicates ? { skipDuplicates: true } : {}),
        ...(trimmedPlatform ? { platform: trimmedPlatform } : {}),
        ...(trimmedModel ? { model: trimmedModel } : {}),
        ...(trimmedPrompt ? { prompt: trimmedPrompt } : {}),
        ...(trimmedNote ? { note: trimmedNote } : {}),
      });
      if (!mountedRef.current || rootRef.current !== startedRoot) return;
      const rawWithItems = res as unknown as {
        items?: Array<{ target: string; category: string; subtag?: string; relativePath: string }>;
      };
      const ingestedItems = Array.isArray(rawWithItems.items) ? rawWithItems.items : [];
      closeIngestBar();
      setRecentBatchIngest(
        res.importedCount > 0 || ingestedItems.length > 0
          ? { importedCount: res.importedCount, items: ingestedItems }
          : null,
      );
      setNotice(
        `已导入 ${res.importedCount} 个素材至暗房${res.duplicateCount > 0 ? `，重复 ${res.duplicateCount} 个` : ""}${res.skippedDuplicateCount && res.skippedDuplicateCount > 0 ? `，去重跳过 ${res.skippedDuplicateCount} 个` : ""}`,
      );
      await loadLibrary(filterRef.current);
      if (!mountedRef.current || rootRef.current !== startedRoot) return;
      refreshShellStatus();
    } catch (err: unknown) {
      if (!mountedRef.current || rootRef.current !== startedRoot) return;
      setError(err instanceof Error ? err.message : "批量导入失败");
    } finally {
      if (mountedRef.current && rootRef.current === startedRoot) {
        actionLockRef.current = false;
        setBusyAction(false);
      }
    }
  };

  const loadTrash = useCallback(async (): Promise<void> => {
    const seq = ++trashSeqRef.current;
    const startedRoot = rootRef.current;
    setTrashLoading(true);
    setTrashError(null);
    try {
      const res = await referencesClient.listTrash();
      if (!mountedRef.current || seq !== trashSeqRef.current || rootRef.current !== startedRoot) return;
      const list = Array.isArray(res?.items) ? res.items : [];
      setTrashItems(list);
      setTrashTotalCount(typeof res?.totalCount === "number" ? res.totalCount : list.length);
      setTrashTotalBytes(typeof res?.totalBytes === "number" ? res.totalBytes : 0);
    } catch (err: unknown) {
      if (!mountedRef.current || seq !== trashSeqRef.current || rootRef.current !== startedRoot) return;
      setTrashError(err instanceof Error ? err.message : "读取回收站失败");
    } finally {
      if (mountedRef.current && seq === trashSeqRef.current && rootRef.current === startedRoot) {
        setTrashLoading(false);
      }
    }
  }, []);

  const openTrashDialog = (): void => {
    setTrashError(null);
    setTrashNotice(null);
    setTrashConfirmDeleteId(null);
    setTrashConfirmEmpty(false);
    setTrashConflictEntryId(null);
    setTrashDialogOpen(true);
    void loadTrash();
  };

  const closeTrashDialog = (): void => {
    if (trashBusy) return;
    trashSeqRef.current += 1;
    setTrashDialogOpen(false);
    setTrashError(null);
    setTrashNotice(null);
    setTrashConfirmDeleteId(null);
    setTrashConfirmEmpty(false);
    setTrashConflictEntryId(null);
  };

  const handleRestoreTrash = async (entry: SafeTrashEntry, overwrite = false): Promise<void> => {
    if (isReadOnly || trashActionLockRef.current) return;
    const startedRoot = rootRef.current;
    trashActionLockRef.current = true;
    setTrashBusy(true);
    setTrashError(null);
    setTrashNotice(null);
    setTrashConfirmDeleteId(null);
    setTrashConfirmEmpty(false);
    try {
      await referencesClient.restoreTrash({
        entryId: entry.id,
        ...(overwrite ? { overwrite: true } : {}),
      });
      if (!mountedRef.current || rootRef.current !== startedRoot) return;
      setTrashConflictEntryId(null);
      setTrashNotice("已恢复文件");
      await loadTrash();
      if (!mountedRef.current || rootRef.current !== startedRoot) return;
      await loadLibrary(filterRef.current, { silent: true });
      if (!mountedRef.current || rootRef.current !== startedRoot) return;
      refreshShellStatus();
    } catch (err: unknown) {
      if (!mountedRef.current || rootRef.current !== startedRoot) return;
      if (err instanceof ApiError && err.code === "trash-restore-target-exists") {
        setTrashConflictEntryId(entry.id);
      } else {
        setTrashConflictEntryId(null);
      }
      setTrashError(err instanceof Error ? err.message : "恢复回收站文件失败");
    } finally {
      if (mountedRef.current && rootRef.current === startedRoot) {
        trashActionLockRef.current = false;
        setTrashBusy(false);
      }
    }
  };

  const handlePruneTrashEntry = async (entryId: string): Promise<void> => {
    if (isReadOnly || trashActionLockRef.current) return;
    const startedRoot = rootRef.current;
    trashActionLockRef.current = true;
    setTrashBusy(true);
    setTrashError(null);
    setTrashNotice(null);
    setTrashConflictEntryId(null);
    try {
      await referencesClient.pruneTrash({ confirmed: true, entryId });
      if (!mountedRef.current || rootRef.current !== startedRoot) return;
      setTrashConfirmDeleteId(null);
      setTrashNotice("已彻底删除");
      await loadTrash();
    } catch (err: unknown) {
      if (!mountedRef.current || rootRef.current !== startedRoot) return;
      setTrashError(err instanceof Error ? err.message : "清理回收站文件失败");
    } finally {
      if (mountedRef.current && rootRef.current === startedRoot) {
        trashActionLockRef.current = false;
        setTrashBusy(false);
      }
    }
  };

  const handleEmptyTrash = async (): Promise<void> => {
    if (isReadOnly || trashActionLockRef.current) return;
    const startedRoot = rootRef.current;
    trashActionLockRef.current = true;
    setTrashBusy(true);
    setTrashError(null);
    setTrashNotice(null);
    setTrashConfirmDeleteId(null);
    setTrashConflictEntryId(null);
    try {
      await referencesClient.pruneTrash({ confirmed: true, all: true });
      if (!mountedRef.current || rootRef.current !== startedRoot) return;
      setTrashConfirmEmpty(false);
      setTrashNotice("已清空回收站");
      await loadTrash();
    } catch (err: unknown) {
      if (!mountedRef.current || rootRef.current !== startedRoot) return;
      setTrashError(err instanceof Error ? err.message : "清理回收站文件失败");
    } finally {
      if (mountedRef.current && rootRef.current === startedRoot) {
        trashActionLockRef.current = false;
        setTrashBusy(false);
      }
    }
  };

  const handleCleanOrphans = async (): Promise<void> => {
    if (isReadOnly || actionLockRef.current) return;
    const startedRoot = rootRef.current;
    actionLockRef.current = true;
    setBusyAction(true);
    setDialogError(null);
    try {
      const res = await referencesClient.cleanOrphans({ confirmed: true });
      if (!mountedRef.current || rootRef.current !== startedRoot) return;
      setCleanDialogOpen(false);
      setDialogError(null);
      setNotice(`已移入回收站 ${res.trashed.length} 个文件`);
      await loadLibrary(filterRef.current);
    } catch (err: unknown) {
      if (!mountedRef.current || rootRef.current !== startedRoot) return;
      setDialogError(err instanceof Error ? err.message : "清理失败");
    } finally {
      if (mountedRef.current && rootRef.current === startedRoot) {
        actionLockRef.current = false;
        setBusyAction(false);
      }
    }
  };

  const assignTargetMissing =
    assignMode === "setting" ? assignStableId.trim().length === 0 : assignShotId.trim().length === 0;

  const handleAssignSubmit = async (): Promise<void> => {
    if (isReadOnly || !assignTarget || assignTargetMissing || actionLockRef.current) return;
    const startedRoot = rootRef.current;
    actionLockRef.current = true;
    setBusyAction(true);
    setDialogError(null);
    try {
      const selectedCropId =
        assignCropId && assignTarget.crops.some((c) => c.id === assignCropId)
          ? assignCropId
          : undefined;
      if (assignMode === "setting") {
        const matchedOption = settingOptions.find((o) => o.stableId === assignStableId.trim());
        await referencesClient.assign({
          referenceId: assignTarget.id,
          ...(selectedCropId ? { cropId: selectedCropId } : {}),
          targetType: "setting",
          kind: matchedOption ? matchedOption.kind : assignSettingKind,
          stableId: assignStableId.trim(),
        });
        if (!mountedRef.current || rootRef.current !== startedRoot) return;
        setNotice("已设为定妆图");
      } else if (assignMode === "keyframe") {
        await referencesClient.assign({
          referenceId: assignTarget.id,
          ...(selectedCropId ? { cropId: selectedCropId } : {}),
          targetType: "keyframe",
          shotId: assignShotId.trim(),
        });
        if (!mountedRef.current || rootRef.current !== startedRoot) return;
        setNotice("已设为关键帧参考");
      } else {
        await referencesClient.assign({
          referenceId: assignTarget.id,
          ...(selectedCropId ? { cropId: selectedCropId } : {}),
          targetType: "shot",
          targetId: assignShotId.trim(),
        });
        if (!mountedRef.current || rootRef.current !== startedRoot) return;
        setNotice("已关联到镜头");
      }
      setAssignTarget(null);
      setAssignCropId("");
      setDialogError(null);
      await loadLibrary(filterRef.current);
    } catch (err: unknown) {
      if (!mountedRef.current || rootRef.current !== startedRoot) return;
      setDialogError(err instanceof Error ? err.message : "指派参考图失败。");
    } finally {
      if (mountedRef.current && rootRef.current === startedRoot) {
        actionLockRef.current = false;
        setBusyAction(false);
      }
    }
  };

  const openMetaEditor = (
    target: Pick<
      ReferenceViewItem | ReferenceDocumentViewItem,
      "id" | "fileName" | "title" | "sourceNote" | "sourcePlatform" | "sourceModel" | "sourcePrompt" | "sourceUrl" | "tags"
    >,
  ): void => {
    setDialogError(null);
    setMetaEditTarget({
      id: target.id,
      displayName: target.title?.trim() || target.fileName,
      title: target.title ?? "",
      sourceNote: target.sourceNote ?? "",
      sourcePlatform: target.sourcePlatform ?? "",
      sourceModel: target.sourceModel ?? "",
      sourcePrompt: target.sourcePrompt ?? "",
      sourceUrl: target.sourceUrl ?? "",
      tagsText: Array.isArray(target.tags) ? target.tags.join(", ") : "",
    });
  };

  const handleSaveMeta = async (): Promise<void> => {
    if (isReadOnly || !metaEditTarget || actionLockRef.current) return;
    const startedRoot = rootRef.current;
    actionLockRef.current = true;
    setBusyAction(true);
    setDialogError(null);
    try {
      const tags = metaEditTarget.tagsText
        .split(/[,，]/u)
        .map((t) => t.trim())
        .filter((t) => t.length > 0);
      await referencesClient.updateMeta(metaEditTarget.id, {
        title: metaEditTarget.title.trim(),
        sourceNote: metaEditTarget.sourceNote.trim(),
        sourcePlatform: metaEditTarget.sourcePlatform.trim(),
        sourceModel: metaEditTarget.sourceModel.trim(),
        sourcePrompt: metaEditTarget.sourcePrompt.trim(),
        sourceUrl: metaEditTarget.sourceUrl.trim(),
        tags,
      });
      if (!mountedRef.current || rootRef.current !== startedRoot) return;
      setMetaEditTarget(null);
      setDialogError(null);
      setNotice("已保存来源信息");
      await loadLibrary(filterRef.current);
    } catch (err: unknown) {
      if (!mountedRef.current || rootRef.current !== startedRoot) return;
      setDialogError(err instanceof Error ? err.message : "保存来源信息失败。");
    } finally {
      if (mountedRef.current && rootRef.current === startedRoot) {
        actionLockRef.current = false;
        setBusyAction(false);
      }
    }
  };

  const handleImportDocuments = async (): Promise<void> => {
    if (isReadOnly || actionLockRef.current) return;
    const bridge = getDesktopBridge();
    if (typeof bridge.selectFiles !== "function") {
      setError("当前窗口不支持本地文件选择");
      return;
    }
    const startedRoot = rootRef.current;
    actionLockRef.current = true;
    setBusyAction(true);
    setError(null);
    setNotice(null);
    try {
      const picked = await bridge.selectFiles({
        filters: [{ name: "参考文档", extensions: REFERENCE_DOC_EXTENSIONS }],
      });
      if (!mountedRef.current || rootRef.current !== startedRoot) return;
      if (!picked || picked.length === 0) return;
      const res = await referencesClient.importDoc({ filePaths: picked });
      if (!mountedRef.current || rootRef.current !== startedRoot) return;
      await loadLibrary(filterRef.current);
      if (!mountedRef.current || rootRef.current !== startedRoot) return;
      const warnSuffix = res.warnings.length > 0 ? `（${res.warnings[0]}）` : "";
      setNotice(
        `已收编 ${res.imported} 份文档${res.deduplicated > 0 ? `，重复复用 ${res.deduplicated} 份` : ""}${warnSuffix}`,
      );
    } catch (err: unknown) {
      if (!mountedRef.current || rootRef.current !== startedRoot) return;
      setError(err instanceof Error ? err.message : "导入参考文档失败");
    } finally {
      if (mountedRef.current && rootRef.current === startedRoot) {
        actionLockRef.current = false;
        setBusyAction(false);
      }
    }
  };

  const handleCopyRelativePath = async (relativePath: string): Promise<void> => {
    const ok = await copyTextToClipboard(relativePath);
    if (!mountedRef.current) return;
    if (ok) {
      setError(null);
      setNotice("已复制相对路径");
    } else {
      setNotice(null);
      setError("复制相对路径失败，请手动复制。");
    }
  };

  const hasPrimaryOverride =
    cleanDialogOpen || trashDialogOpen || assignTarget !== null || cropTarget !== null || lightbox !== null || metaEditTarget !== null;

  const hasOpenOverlayRef = useRef(false);
  hasOpenOverlayRef.current = hasPrimaryOverride || relinkFolderOpen || ingestBarOpen;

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
          exactRelPaths: [".cranefilm/references.json"],
          relPathPrefixes: ["assets/library/", "00_前期研究/_资料库/"],
        })
      ) {
        return;
      }
      if (
        hasOpenOverlayRef.current ||
        actionLockRef.current ||
        hasOpenModalDialog() ||
        isFocusInEditableControl()
      ) {
        return;
      }
      void loadLibrary(filterRef.current, { silent: true });
    };
    window.addEventListener(PROJECT_FILES_CHANGED_EVENT, onProjectFilesChanged);
    return () => {
      window.removeEventListener(PROJECT_FILES_CHANGED_EVENT, onProjectFilesChanged);
    };
  }, [loadLibrary]);

  return (
    <div
      data-testid="library-page"
      onDragOver={(e) => e.preventDefault()}
      onDrop={(e) => {
        e.preventDefault();
        if (!isReadOnly && e.dataTransfer.files.length > 0) void importFiles(e.dataTransfer.files);
      }}
      className="pg-library p-3"
    >
      <SurfaceHeader
        icon={<Images className="h-4 w-4 text-[var(--wb-accent)]" aria-hidden />}
        title="素材库"
        meta={counts.missing > 0 ? <span className="text-[11px] font-medium text-[var(--wb-warn)]">{`缺失 ${counts.missing}`}</span> : undefined}
        actions={
          <div className="flex flex-wrap justify-end gap-2">
            <input
              ref={fileInputRef}
              type="file"
              accept="image/png,image/jpeg,image/webp"
              multiple
              hidden
              onChange={(e) => {
                if (e.target.files && e.target.files.length > 0) {
                  void importFiles(e.target.files);
                  e.target.value = "";
                }
              }}
            />
            <button
              type="button"
              data-testid="library-media-ingest"
              disabled={isReadOnly}
              title="批量导入目录"
              aria-label="批量导入"
              onClick={() => {
                if (ingestBarOpen) {
                  closeIngestBar();
                } else {
                  setIngestBarOpen(true);
                }
              }}
              className="wb-btn-chip"
            >
              <FolderInput className="h-3.5 w-3.5" aria-hidden />
              <span>批量导入</span>
            </button>
            <button
              type="button"
              disabled={isReadOnly}
              title="重连原图"
              aria-label="重连原图"
              onClick={() => setRelinkFolderOpen((v) => !v)}
              className="wb-btn-chip"
            >
              <FolderSearch className="h-3.5 w-3.5" aria-hidden />
              <span>重连</span>
            </button>
            <button
              type="button"
              disabled={isReadOnly}
              title="清理孤立文件"
              aria-label="清理孤立文件"
              onClick={() => {
                setDialogError(null);
                setCleanDialogOpen(true);
              }}
              className="wb-btn-chip"
            >
              <Trash2 className="h-3.5 w-3.5" aria-hidden />
              <span>清理</span>
            </button>
            <button
              type="button"
              data-testid="library-trash-btn"
              title="回收站"
              aria-label="回收站"
              onClick={openTrashDialog}
              className="wb-btn-chip"
            >
              <ArchiveRestore className="h-3.5 w-3.5" aria-hidden />
              <span>回收站</span>
            </button>
            <button
              type="button"
              disabled={isReadOnly || busyAction}
              title="导入参考图片"
              aria-label="导入参考图片"
              onClick={() => void handleNativeSelect()}
              className={!hasPrimaryOverride ? "wb-btn-chip is-primary" : "wb-btn-chip"}
            >
              <Upload className="h-3.5 w-3.5" aria-hidden />
              <span>导入</span>
            </button>
            <GenerationExtensionSlot
              slotId="library-freeform"
              modality="image"
              category="keyframe"
              targetId="library-freeform"
              purpose="自由创作"
              title="自由创作"
              {...({ targetOutputDir: "assets/library/drafts" } as object)}
              onDispatched={(receipt) => {
                setNotice("已提交生成");
                if (receipt.taskId) {
                  setPendingFreeformTaskIds((prev) =>
                    prev.includes(receipt.taskId!) ? prev : [...prev, receipt.taskId!],
                  );
                }
                void loadLibrary(filterRef.current);
                refreshShellStatus();
              }}
            />
          </div>
        }
      />

      {isReadOnly ? (
        <p
          role="status"
          data-testid="library-readonly-banner"
          className="rounded-[var(--radius-control)] border border-[var(--wb-warn)] bg-[var(--wb-warn-wash)] px-3 py-2 text-[12px] text-[var(--wb-warn)]"
        >
          只读模式：仅可查看，不可修改
        </p>
      ) : null}
      {notice ? (
        <p role="status" className="rounded-[var(--radius-control)] border border-[var(--wb-hairline-strong)] bg-[var(--wb-panel)] px-3 py-2 text-[12px] text-[var(--wb-ink)]">
          {notice}
        </p>
      ) : null}
      {error ? (
        <p role="alert" className="rounded-[var(--radius-control)] border border-[var(--wb-danger)] bg-[var(--wb-panel)] px-3 py-2 text-[12px] text-[var(--wb-danger)]">
          {error}
        </p>
      ) : null}

      {recentBatchIngest ? (
        <div
          data-testid="library-ingest-receipt"
          className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--radius-control)] border border-[var(--wb-hairline-strong)] bg-[var(--wb-panel-2)] px-3 py-2 text-[12px]"
        >
          <div className="flex flex-wrap items-center gap-2 min-w-0">
            <span className="font-medium text-[var(--wb-ink)]">
              {`已导入 ${recentBatchIngest.importedCount} 项`}
            </span>
            {recentBatchIngest.items.slice(0, 4).map((it) => (
              <span key={it.relativePath} className="text-[11px] text-[var(--wb-ink-2)]">
                {it.subtag || it.target}
              </span>
            ))}
          </div>
          <button
            type="button"
            data-testid="library-goto-darkroom"
            title="前往暗房选片"
            onClick={() => navigate("generation")}
            className="wb-btn-chip"
          >
            <span>去暗房</span>
            <ArrowRight className="h-3.5 w-3.5" aria-hidden />
          </button>
        </div>
      ) : null}

      {ingestBarOpen ? (
        <div className="library-relink-bar flex-col items-stretch gap-2 text-[12px]" data-testid="library-ingest-bar">
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              data-testid="library-ingest-select-dir"
              disabled={isReadOnly || busyAction}
              title="选择本地目录"
              onClick={() => {
                const startedRoot = rootRef.current;
                void (async () => {
                  try {
                    const picked = await getDesktopBridge().selectDirectory?.();
                    if (!mountedRef.current || rootRef.current !== startedRoot) return;
                    if (picked && picked.trim().length > 0) setIngestDirPath(picked.trim());
                  } catch {
                    if (!mountedRef.current || rootRef.current !== startedRoot) return;
                    setError("无法打开选择器，请手动输入路径");
                  }
                })();
              }}
              className="wb-btn-chip"
            >
              <FolderOpen className="h-3.5 w-3.5" aria-hidden />
              <span>选目录</span>
            </button>
            <input
              type="text"
              data-testid="library-ingest-dir-input"
              value={ingestDirPath}
              onChange={(e) => setIngestDirPath(e.target.value)}
              placeholder="选择目录路径"
              className="wb-input min-w-0 flex-1"
            />
            <select
              aria-label="批量导入分类"
              className="wb-select h-7 text-[11.5px]"
              data-testid="library-ingest-category"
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
            <div className="flex justify-end gap-2">
              <button
                type="button"
                data-testid="library-ingest-cancel"
                onClick={closeIngestBar}
                className="wb-btn-chip"
              >
                取消
              </button>
              <button
                type="button"
                data-testid="library-ingest-submit"
                disabled={isReadOnly || busyAction || !ingestDirPath.trim()}
                onClick={() => void handleBatchIngest()}
                className="wb-btn-chip is-primary"
              >
                导入
              </button>
            </div>
          </div>
          <details className="w-full text-[11.5px]" data-testid="library-ingest-provenance-details">
            <summary className="cursor-pointer select-none text-[var(--wb-ink-2)]">记录来源信息（可选）</summary>
            <div className="mt-2 grid grid-cols-1 gap-2 sm:grid-cols-2">
              <input
                type="text"
                data-testid="library-ingest-platform-input"
                value={ingestPlatform}
                onChange={(e) => setIngestPlatform(e.target.value)}
                placeholder="平台（如 即梦 / Midjourney）"
                className="wb-input"
              />
              <input
                type="text"
                data-testid="library-ingest-model-input"
                value={ingestModel}
                onChange={(e) => setIngestModel(e.target.value)}
                placeholder="模型（如 Seedream / v6.1）"
                className="wb-input"
              />
              <textarea
                rows={2}
                data-testid="library-ingest-prompt-input"
                value={ingestPrompt}
                onChange={(e) => setIngestPrompt(e.target.value)}
                placeholder="提示词"
                className="wb-input sm:col-span-2"
              />
              <input
                type="text"
                data-testid="library-ingest-note-input"
                value={ingestNote}
                onChange={(e) => setIngestNote(e.target.value)}
                placeholder="备注"
                className="wb-input"
              />
              <label className="flex items-center gap-2 text-[var(--wb-ink-2)]">
                <input
                  type="checkbox"
                  checked={ingestSkipDuplicates}
                  data-testid="library-ingest-skip-duplicates"
                  onChange={(e) => setIngestSkipDuplicates(e.target.checked)}
                />
                <span>跳过重复素材</span>
              </label>
            </div>
          </details>
        </div>
      ) : null}

      {relinkFolderOpen ? (
        <div className="library-relink-bar text-[12px]">
          <button
            type="button"
            data-testid="library-select-relink-dir"
            disabled={isReadOnly || busyAction}
            title="选择本地目录"
            onClick={() => {
              const startedRoot = rootRef.current;
              void (async () => {
                try {
                  const picked = await getDesktopBridge().selectDirectory?.();
                  if (!mountedRef.current || rootRef.current !== startedRoot) return;
                  if (picked && picked.trim().length > 0) setRelinkFolderPath(picked.trim());
                } catch {
                  if (!mountedRef.current || rootRef.current !== startedRoot) return;
                  setError("无法打开选择器，请手动输入路径");
                }
              })();
            }}
            className="wb-btn-chip"
          >
            <FolderOpen className="h-3.5 w-3.5" aria-hidden />
            <span>选目录</span>
          </button>
          <input
            type="text"
            value={relinkFolderPath}
            onChange={(e) => setRelinkFolderPath(e.target.value)}
            placeholder="选择或输入目录路径"
            className="wb-input min-w-0 flex-1"
          />
          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setRelinkFolderOpen(false)}
              className="wb-btn-chip"
            >
              取消
            </button>
            <button
              type="button"
              disabled={isReadOnly || busyAction || !relinkFolderPath.trim()}
              onClick={() => void handleBatchRelink()}
              className="wb-btn-chip is-primary"
            >
              匹配
            </button>
          </div>
        </div>
      ) : null}

      <div className="library-body">
        <div className="library-pane">
          <div className="library-pane-scroll">
            <Zone
              title="参考素材"
              aside={
                <div className="wb-seg-pill" role="tablist" aria-label="素材筛选">
                  {FILTER_TABS.map((tab) => {
                    const active = filter === tab.id;
                    return (
                      <button
                        key={tab.id}
                        type="button"
                        role="tab"
                        aria-selected={active}
                        onClick={() => setFilter(tab.id)}
                      >
                        {`${tab.label}(${counts[tab.id]})`}
                      </button>
                    );
                  })}
                </div>
              }
            >
              {loading ? (
                <p className="py-6 text-center text-[12px] text-[var(--wb-ink-2)]">加载中…</p>
              ) : items.length === 0 ? (
                <div className="rounded-[var(--radius-control)] border border-dashed border-[var(--wb-hairline-strong)] bg-[var(--wb-panel-2)] p-6 text-center text-[12px] text-[var(--wb-ink-2)]">
                  {EMPTY_FILTER_COPY[filter]}
                </div>
              ) : (
                <div className="library-grid" data-testid="reference-library-grid">
                  {items.map((item) => {
                    const src = mediaFileUrl(item.relativePath, projectRoot);
                    const latestCrop = item.crops.at(-1);
                    const cropSrc = latestCrop ? mediaFileUrl(latestCrop.relativePath, projectRoot) : "";

                    return (
                      <article
                        key={item.id}
                        data-testid={`reference-card-${item.id}`}
                        data-missing={item.missingOnDisk ? "true" : "false"}
                        className={`library-card ${
                          item.missingOnDisk
                            ? "border-[var(--wb-warn)] bg-[var(--wb-panel-2)]"
                            : ""
                        }`}
                      >
                        {src && !item.missingOnDisk ? (
                          <button
                            type="button"
                            onClick={() =>
                              setLightbox({
                                title: item.creatorView.title,
                                items: [
                                  {
                                    label: item.mediaKind === "video" ? "视频" : "原图",
                                    src,
                                    mediaKind: item.mediaKind === "video" ? "video" : "image",
                                  },
                                  ...(cropSrc ? [{ label: "局部裁切", src: cropSrc, mediaKind: "image" as const }] : []),
                                ],
                              })
                            }
                            aria-label={`查看大图 ${item.fileName}`}
                            className="library-card-thumb"
                          >
                            {item.mediaKind === "video" ? (
                              <span>视频</span>
                            ) : (
                              <img src={src} alt={item.creatorView.title} />
                            )}
                          </button>
                        ) : (
                          <div className="library-card-thumb text-[var(--wb-warn)]">
                            缺失
                          </div>
                        )}
                        <div className="min-w-0 flex-1 space-y-1">
                          <UserText as="div" className="truncate text-[12px] font-medium text-[var(--wb-ink)]">{item.creatorView.title}</UserText>
                          <p className="truncate text-[11px] text-[var(--wb-ink-3)]">
                            {[item.creatorView.originLabel, item.creatorView.intentLabel, item.creatorView.usageSummary]
                              .filter(Boolean)
                              .join(" · ")}
                          </p>
                          {item.sourcePlatform || item.sourceModel || item.sourceNote ? (
                            <UserText
                              as="p"
                              data-testid={`reference-source-meta-${item.id}`}
                              className="truncate text-[11px] text-[var(--wb-ink-2)]"
                            >
                              {[item.sourcePlatform, item.sourceModel, item.sourceNote].filter(Boolean).join(" · ")}
                            </UserText>
                          ) : null}
                          {item.creatorView.noticeText ? (
                            <p className="text-[11px] text-[var(--wb-warn)]">{item.creatorView.noticeText}</p>
                          ) : null}
                        </div>

                        <div className="flex flex-wrap justify-end gap-1">
                          <button
                            type="button"
                            data-testid={`reference-meta-btn-${item.id}`}
                            disabled={busyAction}
                            title="来源信息"
                            aria-label={`编辑来源 ${item.fileName}`}
                            onClick={() => openMetaEditor(item)}
                            className="wb-btn-chip"
                          >
                            <Pencil className="h-3 w-3" aria-hidden />
                            <span>来源</span>
                          </button>
                          {item.mediaKind === "image" && !item.missingOnDisk ? (
                            <>
                              <button
                                type="button"
                                disabled={isReadOnly || busyAction}
                                title="局部裁切"
                                onClick={() => setCropTarget(item)}
                                className="wb-btn-chip"
                              >
                                裁切
                              </button>
                              <button
                                type="button"
                                disabled={isReadOnly || busyAction}
                                title="指派参考图用途"
                                onClick={() => {
                                  setDialogError(null);
                                  setAssignTarget(item);
                                  setAssignCropId("");
                                  setAssignMode("setting");
                                }}
                                className="wb-btn-chip"
                              >
                                指派
                              </button>
                            </>
                          ) : null}
                        </div>
                      </article>
                    );
                  })}
                </div>
              )}
            </Zone>

            <div data-testid="library-docs-zone">
              <Zone
                title="参考文档"
                aside={
                  <button
                    type="button"
                    data-testid="library-import-doc"
                    disabled={isReadOnly || busyAction}
                    title="导入参考文档"
                    aria-label="导入参考文档"
                    onClick={() => void handleImportDocuments()}
                    className="wb-btn-chip"
                  >
                    <FileText className="h-3.5 w-3.5" aria-hidden />
                    <span>导入参考文档</span>
                  </button>
                }
              >
                {documents.length === 0 ? (
                  <div className="rounded-[var(--radius-control)] border border-dashed border-[var(--wb-hairline-strong)] bg-[var(--wb-panel-2)] p-4 text-center text-[12px] text-[var(--wb-ink-2)]">
                    暂无参考文档
                  </div>
                ) : (
                  <div className="flex flex-col gap-2" data-testid="reference-docs-list">
                    {documents.map((doc) => (
                      <article
                        key={doc.id}
                        data-testid={`reference-doc-${doc.id}`}
                        className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--radius-control)] border border-[var(--wb-hairline)] bg-[var(--wb-panel-2)] px-3 py-2 text-[12px]"
                      >
                        <div className="min-w-0 flex-1 space-y-0.5">
                          <div className="flex flex-wrap items-center gap-2 min-w-0">
                            {doc.sourceId ? (
                              <span className="rounded border border-[var(--wb-hairline-strong)] bg-[var(--wb-panel)] px-1.5 py-0.5 font-mono text-[11px] text-[var(--wb-ink-2)]">
                                {doc.sourceId}
                              </span>
                            ) : null}
                            <UserText as="span" className="truncate font-medium text-[var(--wb-ink)]">{doc.title || doc.fileName}</UserText>
                            {doc.missingOnDisk ? (
                              <span className="text-[11px] text-[var(--wb-warn)]">原件缺失</span>
                            ) : null}
                          </div>
                          <UserText as="p" className="truncate font-mono text-[11px] text-[var(--wb-ink-3)]">{doc.relativePath}</UserText>
                          {doc.sourceNote || doc.sourcePlatform ? (
                            <UserText as="p" className="truncate text-[11px] text-[var(--wb-ink-2)]">
                              {[doc.sourcePlatform, doc.sourceNote].filter(Boolean).join(" · ")}
                            </UserText>
                          ) : null}
                        </div>
                        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                          <button
                            type="button"
                            data-testid={`reference-doc-copy-${doc.id}`}
                            aria-label={`复制路径 ${doc.title || doc.fileName}`}
                            title="复制相对路径"
                            onClick={() => void handleCopyRelativePath(doc.relativePath)}
                            className="wb-btn-chip"
                          >
                            <Copy className="h-3 w-3" aria-hidden />
                            <span>复制路径</span>
                          </button>
                          <button
                            type="button"
                            data-testid={`reference-doc-meta-${doc.id}`}
                            disabled={busyAction}
                            aria-label={`编辑文档来源 ${doc.title || doc.fileName}`}
                            title="来源信息"
                            onClick={() => openMetaEditor(doc)}
                            className="wb-btn-chip"
                          >
                            <Pencil className="h-3 w-3" aria-hidden />
                            <span>来源</span>
                          </button>
                        </div>
                      </article>
                    ))}
                  </div>
                )}
              </Zone>
            </div>
          </div>
        </div>
      </div>

      {metaEditTarget ? (
        <FocusTrapDialog
          label="来源信息"
          className="wb-modal-backdrop"
          onClose={() => {
            if (!busyAction) {
              setDialogError(null);
              setMetaEditTarget(null);
            }
          }}
          onMouseDown={(event) => {
            if (event.target === event.currentTarget && !busyAction) {
              setDialogError(null);
              setMetaEditTarget(null);
            }
          }}
        >
          <div data-testid="ref-meta-dialog" className="wb-dialog w-full max-w-md text-[12px] text-[var(--wb-ink)]">
            <div className="shrink-0 border-b border-[var(--wb-hairline)] px-4 py-3">
              <UserText as="h2" className="text-[14px] font-semibold">{metaEditTarget.displayName}</UserText>
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
              <div className="flex flex-col gap-2">
                <label className="flex flex-col gap-1">
                  <span className="text-[11px] text-[var(--wb-ink-2)]">标题</span>
                  <input
                    type="text"
                    data-testid="ref-meta-title"
                    disabled={isReadOnly || busyAction}
                    value={metaEditTarget.title}
                    onChange={(e) => setMetaEditTarget((cur) => (cur ? { ...cur, title: e.target.value } : cur))}
                    className="wb-input"
                  />
                </label>
                <div className="grid grid-cols-2 gap-2">
                  <label className="flex flex-col gap-1">
                    <span className="text-[11px] text-[var(--wb-ink-2)]">来源平台</span>
                    <input
                      type="text"
                      data-testid="ref-meta-platform"
                      disabled={isReadOnly || busyAction}
                      value={metaEditTarget.sourcePlatform}
                      onChange={(e) => setMetaEditTarget((cur) => (cur ? { ...cur, sourcePlatform: e.target.value } : cur))}
                      placeholder="如 Midjourney / 即梦"
                      className="wb-input"
                    />
                  </label>
                  <label className="flex flex-col gap-1">
                    <span className="text-[11px] text-[var(--wb-ink-2)]">来源模型</span>
                    <input
                      type="text"
                      data-testid="ref-meta-model"
                      disabled={isReadOnly || busyAction}
                      value={metaEditTarget.sourceModel}
                      onChange={(e) => setMetaEditTarget((cur) => (cur ? { ...cur, sourceModel: e.target.value } : cur))}
                      placeholder="如 MJ v8.2"
                      className="wb-input"
                    />
                  </label>
                </div>
                <label className="flex flex-col gap-1">
                  <span className="text-[11px] text-[var(--wb-ink-2)]">来源说明</span>
                  <input
                    type="text"
                    data-testid="ref-meta-note"
                    disabled={isReadOnly || busyAction}
                    value={metaEditTarget.sourceNote}
                    onChange={(e) => setMetaEditTarget((cur) => (cur ? { ...cur, sourceNote: e.target.value } : cur))}
                    className="wb-input"
                  />
                </label>
                <label className="flex flex-col gap-1">
                  <span className="text-[11px] text-[var(--wb-ink-2)]">来源提示词</span>
                  <textarea
                    rows={3}
                    data-testid="ref-meta-prompt"
                    disabled={isReadOnly || busyAction}
                    value={metaEditTarget.sourcePrompt}
                    onChange={(e) => setMetaEditTarget((cur) => (cur ? { ...cur, sourcePrompt: e.target.value } : cur))}
                    className="wb-textarea"
                  />
                </label>
                <label className="flex flex-col gap-1">
                  <span className="text-[11px] text-[var(--wb-ink-2)]">来源网址</span>
                  <input
                    type="url"
                    data-testid="ref-meta-url"
                    disabled={isReadOnly || busyAction}
                    value={metaEditTarget.sourceUrl}
                    onChange={(e) => setMetaEditTarget((cur) => (cur ? { ...cur, sourceUrl: e.target.value } : cur))}
                    placeholder="https://..."
                    className="wb-input"
                  />
                </label>
                <label className="flex flex-col gap-1">
                  <span className="text-[11px] text-[var(--wb-ink-2)]">标签（逗号分隔）</span>
                  <input
                    type="text"
                    data-testid="ref-meta-tags"
                    disabled={isReadOnly || busyAction}
                    value={metaEditTarget.tagsText}
                    onChange={(e) => setMetaEditTarget((cur) => (cur ? { ...cur, tagsText: e.target.value } : cur))}
                    className="wb-input"
                  />
                </label>
              </div>
              {dialogError ? (
                <p
                  role="alert"
                  className="mt-3 rounded-[var(--radius-control)] border border-[var(--wb-danger)] bg-[var(--wb-danger-wash)] px-2.5 py-1.5 text-[12px] text-[var(--wb-danger)]"
                >
                  {dialogError}
                </p>
              ) : null}
            </div>
            <div className="flex shrink-0 flex-wrap justify-end gap-2 border-t border-[var(--wb-hairline)] px-4 py-3">
              <button
                type="button"
                disabled={busyAction}
                onClick={() => {
                  setDialogError(null);
                  setMetaEditTarget(null);
                }}
                className="wb-btn-chip"
              >
                取消
              </button>
              <button
                type="button"
                data-testid="ref-meta-save"
                disabled={isReadOnly || busyAction}
                onClick={() => void handleSaveMeta()}
                className="wb-btn-chip is-primary"
              >
                保存
              </button>
            </div>
          </div>
        </FocusTrapDialog>
      ) : null}

      {cropTarget ? (
        <CropDialog
          item={cropTarget}
          projectRoot={projectRoot}
          onClose={() => setCropTarget(null)}
          onCropped={() => {
            setNotice("已保存裁切");
            void loadLibrary(filter);
          }}
        />
      ) : null}

      {lightbox ? (
        <LightboxCompare title={lightbox.title} items={lightbox.items} onClose={() => setLightbox(null)} />
      ) : null}

      {cleanDialogOpen ? (
        <FocusTrapDialog
          label="清理孤图"
          className="wb-modal-backdrop"
          onClose={() => {
            if (!busyAction) {
              setDialogError(null);
              setCleanDialogOpen(false);
            }
          }}
          onMouseDown={(event) => {
            if (event.target === event.currentTarget && !busyAction) {
              setDialogError(null);
              setCleanDialogOpen(false);
            }
          }}
        >
          <div className="wb-dialog w-full max-w-md text-xs text-[var(--wb-ink)]">
            <div className="shrink-0 border-b border-[var(--wb-hairline)] px-4 py-3">
              <h2 className="text-sm font-semibold">清理孤图</h2>
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
              <p className="text-[var(--wb-ink-2)]" data-testid="library-clean-orphans-summary">
                {orphans.length === 0 ? "当前暂无未登记文件" : `将 ${orphans.length} 个未登记文件移入回收站。`}
              </p>
              {dialogError ? (
                <p
                  role="alert"
                  className="mt-3 rounded-[var(--radius-control)] border border-[var(--wb-danger)] bg-[var(--wb-danger-wash)] px-2.5 py-1.5 text-[12px] text-[var(--wb-danger)]"
                >
                  {dialogError}
                </p>
              ) : null}
            </div>
            <div className="flex shrink-0 flex-wrap justify-end gap-2 border-t border-[var(--wb-hairline)] px-4 py-3">
              <button
                type="button"
                disabled={busyAction}
                onClick={() => {
                  setDialogError(null);
                  setCleanDialogOpen(false);
                }}
                className="wb-btn-chip"
              >
                取消
              </button>
              <button
                type="button"
                data-testid="library-clean-orphans-confirm"
                disabled={isReadOnly || busyAction || orphans.length === 0}
                onClick={() => void handleCleanOrphans()}
                className="wb-btn-chip is-primary"
              >
                清理
              </button>
            </div>
          </div>
        </FocusTrapDialog>
      ) : null}

      {assignTarget ? (
        <FocusTrapDialog
          label="指派用途"
          className="wb-modal-backdrop"
          onClose={() => {
            if (!busyAction) {
              setDialogError(null);
              setAssignTarget(null);
              setAssignCropId("");
            }
          }}
          onMouseDown={(event) => {
            if (event.target === event.currentTarget && !busyAction) {
              setDialogError(null);
              setAssignTarget(null);
              setAssignCropId("");
            }
          }}
        >
          <div className="wb-dialog w-full max-w-md text-[12px] text-[var(--wb-ink)]">
            <div className="shrink-0 border-b border-[var(--wb-hairline)] px-4 py-3">
              <h2 className="text-[14px] font-semibold">{assignTarget.creatorView.title || "参考素材"}</h2>
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
              <div className="flex flex-col gap-2.5">
              {assignTarget.crops.length > 0 ? (
                <label className="flex flex-col gap-1">
                  <span className="text-[11px] text-[var(--wb-ink-2)]">图片版本</span>
                  <select
                    data-testid="assign-version-select"
                    value={assignCropId}
                    onChange={(e) => setAssignCropId(e.target.value)}
                    className="wb-select"
                  >
                    <option value="">原图</option>
                    {assignTarget.crops.map((crop, idx) => (
                      <option key={crop.id} value={crop.id}>
                        {`裁切 ${idx + 1}（${crop.rect.width}×${crop.rect.height}）`}
                      </option>
                    ))}
                  </select>
                </label>
              ) : null}
              <label className="flex flex-col gap-1">
                <span className="text-[11px] text-[var(--wb-ink-2)]">目标位置</span>
                <select
                  value={assignMode}
                  onChange={(e) => {
                    setDialogError(null);
                    setAssignMode(e.target.value as "setting" | "keyframe" | "shot");
                  }}
                  className="wb-select"
                >
                  <option value="setting">第 2 步 · 设为定妆</option>
                  <option value="keyframe">第 4 步 · 关键帧</option>
                  <option value="shot">第 5 步 · 镜头参考</option>
                </select>
              </label>

              {assignMode === "setting" ? (
                settingOptions.length > 0 ? (
                  <label className="flex flex-col gap-1">
                    <span className="text-[11px] text-[var(--wb-ink-2)]">设定实体</span>
                    <select
                      data-testid="assign-setting-select"
                      value={assignStableId}
                      onChange={(e) => {
                        const val = e.target.value;
                        const matched = settingOptions.find((o) => o.stableId === val);
                        setAssignStableId(val);
                        if (matched) setAssignSettingKind(matched.kind);
                      }}
                      className="wb-select"
                    >
                      {settingOptions.map((opt) => (
                        <option key={`${opt.kind}:${opt.stableId}`} value={opt.stableId}>
                          {opt.label}
                        </option>
                      ))}
                    </select>
                  </label>
                ) : (
                  <>
                    <label className="flex flex-col gap-1">
                      <span className="text-[11px] text-[var(--wb-ink-2)]">设定类别</span>
                      <select
                        value={assignSettingKind}
                        onChange={(e) => setAssignSettingKind(e.target.value as SettingKind)}
                        className="wb-select"
                      >
                        <option value="foundation">人物基底</option>
                        <option value="state">人物状态</option>
                        <option value="angle">场景角度</option>
                        <option value="scene-foundation">场景基底</option>
                        <option value="prop">核心道具</option>
                        <option value="style">整体画风</option>
                      </select>
                    </label>
                    <label className="flex flex-col gap-1">
                      <span className="text-[11px] text-[var(--wb-ink-2)]">设定实体</span>
                      <input
                        type="text"
                        value={assignStableId}
                        placeholder="输入设定名称或编号"
                        onChange={(e) => setAssignStableId(e.target.value)}
                        className="wb-input"
                      />
                    </label>
                  </>
                )
              ) : shotOptions.length > 0 ? (
                <label className="flex flex-col gap-1">
                  <span className="text-[11px] text-[var(--wb-ink-2)]">选择分镜镜头</span>
                  <select
                    data-testid="assign-shot-select"
                    value={assignShotId}
                    onChange={(e) => setAssignShotId(e.target.value)}
                    className="wb-select"
                  >
                    {shotOptions.map((opt) => (
                      <option key={opt.shotId} value={opt.shotId}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </label>
              ) : (
                <label className="flex flex-col gap-1">
                  <span className="text-[11px] text-[var(--wb-ink-2)]">镜头</span>
                  <input
                    type="text"
                    value={assignShotId}
                    placeholder="输入镜头名称或编号"
                    onChange={(e) => setAssignShotId(e.target.value)}
                    className="wb-input"
                  />
                </label>
              )}
              </div>
              {dialogError ? (
                <p
                  role="alert"
                  className="mt-3 rounded-[var(--radius-control)] border border-[var(--wb-danger)] bg-[var(--wb-danger-wash)] px-2.5 py-1.5 text-[12px] text-[var(--wb-danger)]"
                >
                  {dialogError}
                </p>
              ) : null}
            </div>
            <div className="flex shrink-0 flex-wrap justify-end gap-2 border-t border-[var(--wb-hairline)] px-4 py-3">
              <button
                type="button"
                disabled={busyAction}
                onClick={() => {
                  setDialogError(null);
                  setAssignTarget(null);
                  setAssignCropId("");
                }}
                className="wb-btn-chip"
              >
                取消
              </button>
              <button
                type="button"
                disabled={isReadOnly || busyAction || assignTargetMissing}
                onClick={() => void handleAssignSubmit()}
                className="wb-btn-chip is-primary"
              >
                确定
              </button>
            </div>
          </div>
        </FocusTrapDialog>
      ) : null}

      {trashDialogOpen ? (
        <FocusTrapDialog
          label="回收站"
          testId="library-trash-dialog"
          className="wb-modal-backdrop"
          onClose={closeTrashDialog}
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) closeTrashDialog();
          }}
        >
          <div className="wb-dialog w-full max-w-2xl text-[12px] text-[var(--wb-ink)]">
            <div className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--wb-hairline)] px-4 py-3">
              <div className="flex items-center gap-2">
                <h2 className="text-[14px] font-semibold">回收站</h2>
                {trashTotalCount > 0 ? (
                  <span className="text-[11px] text-[var(--wb-ink-2)]" data-testid="library-trash-summary">
                    {`${trashTotalCount} 项 · ${formatTrashBytes(trashTotalBytes)}`}
                  </span>
                ) : null}
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={trashLoading || trashBusy}
                  onClick={() => void loadTrash()}
                  className="wb-btn-chip"
                  data-testid="library-trash-refresh"
                >
                  <RefreshCw className="h-3.5 w-3.5" aria-hidden />
                  <span>刷新</span>
                </button>
                <button
                  type="button"
                  disabled={trashBusy}
                  aria-label="关闭"
                  onClick={closeTrashDialog}
                  className="wb-btn-chip"
                  data-testid="library-trash-close-x"
                >
                  <X className="h-3.5 w-3.5" aria-hidden />
                </button>
              </div>
            </div>

            <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
              {trashNotice ? (
                <p
                  role="status"
                  data-testid="library-trash-notice"
                  className="mb-3 rounded-[var(--radius-control)] border border-[var(--wb-accent)] bg-[var(--wb-surface-2)] px-2.5 py-1.5 text-[12px] text-[var(--wb-ink)]"
                >
                  {trashNotice}
                </p>
              ) : null}
              {trashError ? (
                <div
                  role="alert"
                  data-testid="library-trash-error"
                  className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-[var(--radius-control)] border border-[var(--wb-danger)] bg-[var(--wb-danger-wash)] px-2.5 py-1.5 text-[12px] text-[var(--wb-danger)]"
                >
                  <span>{trashError}</span>
                  {trashConflictEntryId ? (
                    <button
                      type="button"
                      disabled={isReadOnly || trashBusy}
                      data-testid="library-trash-overwrite-confirm"
                      onClick={() => {
                        const target = trashItems.find((item) => item.id === trashConflictEntryId);
                        if (target) void handleRestoreTrash(target, true);
                      }}
                      className="wb-btn-chip"
                    >
                      <RotateCcw className="h-3.5 w-3.5" aria-hidden />
                      <span>覆盖恢复</span>
                    </button>
                  ) : null}
                </div>
              ) : null}

              {trashLoading ? (
                <p className="py-6 text-center text-[var(--wb-ink-2)]" data-testid="library-trash-loading">
                  加载中…
                </p>
              ) : trashItems.length === 0 ? (
                <p className="py-6 text-center text-[var(--wb-ink-2)]" data-testid="library-trash-empty-state">
                  回收站为空
                </p>
              ) : (
                <ul className="flex flex-col gap-2" data-testid="library-trash-list">
                  {trashItems.map((entry) => {
                    const confirmingDelete = trashConfirmDeleteId === entry.id;
                    return (
                      <li
                        key={entry.id}
                        data-testid={`trash-item-${entry.id}`}
                        className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--radius-control)] border border-[var(--wb-hairline)] bg-[var(--wb-surface-2)] px-3 py-2"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <UserText as="span" className="truncate font-medium text-[var(--wb-ink)]">
                              {entry.originalName}
                            </UserText>
                            <span className="rounded border border-[var(--wb-hairline)] px-1.5 py-0.5 text-[11px] text-[var(--wb-ink-2)]">
                              {TRASH_KIND_LABELS[entry.kind]}
                            </span>
                            <span className="text-[11px] text-[var(--wb-ink-2)]">
                              {formatTrashBytes(entry.sizeBytes)}
                            </span>
                            <span className="text-[11px] text-[var(--wb-ink-2)]">
                              {formatTimestampLocalized(entry.trashedAt, effectiveLocale)}
                            </span>
                          </div>
                          {entry.originalRelPath ? (
                            <UserText as="div" className="mt-0.5 truncate text-[11px] text-[var(--wb-ink-2)]">
                              {entry.originalRelPath}
                            </UserText>
                          ) : null}
                        </div>

                        <div className="flex shrink-0 items-center gap-1.5">
                          <button
                            type="button"
                            disabled={isReadOnly || trashBusy}
                            data-testid={`trash-restore-${entry.id}`}
                            onClick={() => void handleRestoreTrash(entry, false)}
                            className="wb-btn-chip"
                          >
                            <RotateCcw className="h-3.5 w-3.5" aria-hidden />
                            <span>恢复</span>
                          </button>
                          {confirmingDelete ? (
                            <>
                              <button
                                type="button"
                                disabled={isReadOnly || trashBusy}
                                data-testid={`trash-delete-confirm-${entry.id}`}
                                onClick={() => void handlePruneTrashEntry(entry.id)}
                                className="wb-btn-chip is-primary"
                              >
                                <Trash2 className="h-3.5 w-3.5" aria-hidden />
                                <span>确认删除</span>
                              </button>
                              <button
                                type="button"
                                disabled={trashBusy}
                                onClick={() => setTrashConfirmDeleteId(null)}
                                className="wb-btn-chip"
                              >
                                取消
                              </button>
                            </>
                          ) : (
                            <button
                              type="button"
                              disabled={isReadOnly || trashBusy}
                              data-testid={`trash-delete-${entry.id}`}
                              onClick={() => {
                                setTrashConfirmEmpty(false);
                                setTrashConfirmDeleteId(entry.id);
                              }}
                              className="wb-btn-chip"
                            >
                              <Trash2 className="h-3.5 w-3.5" aria-hidden />
                              <span>彻底删除</span>
                            </button>
                          )}
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>

            <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-[var(--wb-hairline)] px-4 py-3">
              <div className="flex flex-wrap items-center gap-2">
                {trashConfirmEmpty ? (
                  <>
                    <button
                      type="button"
                      disabled={isReadOnly || trashBusy || trashItems.length === 0}
                      data-testid="library-trash-empty-confirm"
                      onClick={() => void handleEmptyTrash()}
                      className="wb-btn-chip is-primary"
                    >
                      <Trash2 className="h-3.5 w-3.5" aria-hidden />
                      <span>确认清空</span>
                    </button>
                    <button
                      type="button"
                      disabled={trashBusy}
                      onClick={() => setTrashConfirmEmpty(false)}
                      className="wb-btn-chip"
                    >
                      取消
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    disabled={isReadOnly || trashBusy || trashItems.length === 0}
                    data-testid="library-trash-empty-btn"
                    onClick={() => {
                      setTrashConfirmDeleteId(null);
                      setTrashConfirmEmpty(true);
                    }}
                    className="wb-btn-chip"
                  >
                    <Trash2 className="h-3.5 w-3.5" aria-hidden />
                    <span>清空回收站</span>
                  </button>
                )}
              </div>
              <button
                type="button"
                disabled={trashBusy}
                onClick={closeTrashDialog}
                className="wb-btn-chip"
                data-testid="library-trash-close"
              >
                关闭
              </button>
            </div>
          </div>
        </FocusTrapDialog>
      ) : null}
    </div>
  );
}
