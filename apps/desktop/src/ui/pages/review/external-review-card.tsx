import { useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, Archive, Check, CheckCircle2, CheckSquare, ClipboardCopy, Eye, MessageSquarePlus, RefreshCw, RotateCcw } from "lucide-react";

import { ApiError, type ApiErrorDriftedFile } from "../../lib/api-client.js";
import { UserText } from "../../components/user-text.js";
import { useLocale } from "../../lib/i18n.js";
import { isImeComposing } from "../../lib/keyboard-guards.js";
import {
  friendlyObjectLabelFromRelPath,
  friendlyStepNameFromRelPath,
  guessPeekTargetFromRelPath,
  reviewPeekClient,
  sanitizeForCreatorView,
  type ExternalReviewBatchView,
  type ExternalReviewFieldDiff,
  type ExternalReviewFileEntry,
  type ExternalReviewFileView,
  type RevisionAnnotationItem,
} from "../../lib/review-peek-client.js";
import { getOpenSummary } from "../../lib/session-store.js";
import { useWriteMode } from "../../lib/shell-status.js";
import { shortTime } from "../../lib/task-format.js";
import { FieldDiffView, isTechnicalFingerprintLabel, type FieldDiffItemMeta } from "./field-diff.js";

export interface ExternalToolbarState {
  busy: boolean;
  canKeepAll: boolean;
}

export interface ExternalReviewCardProps {
  batch: ExternalReviewBatchView;
  readOnly?: boolean;
  writeModeReadOnly?: boolean;
  adoptSignal?: number;
  onToolbarState?: (state: ExternalToolbarState) => void;
  onPeekTarget?: (targetKey: string, batchId?: string, relPath?: string) => void;
  onBatchUpdated?: (
    action: "kept" | "reverted" | "dismissed" | "annotated" | "partially-kept" | "realigned",
    info?: {
      batchId: string;
      batchResolved: boolean;
      annotation?: RevisionAnnotationItem;
      reopenedAnnotationIds?: string[];
    },
  ) => void;
  showTechFingerprint?: boolean;
}

export async function copyTextSafely(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== "undefined" && navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // 退回 DOM 复制方案
  }
  let textarea: HTMLTextAreaElement | null = null;
  try {
    textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.setAttribute("readonly", "");
    textarea.style.position = "fixed";
    textarea.style.opacity = "0";
    document.body.appendChild(textarea);
    textarea.select();
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    if (textarea && textarea.parentNode) {
      textarea.parentNode.removeChild(textarea);
    }
  }
}

function changeTypeLabel(changeType: ExternalReviewFileEntry["changeType"]): { text: string; cls: string } {
  if (changeType === "added") return { text: "新增", cls: "op-badge op-badge--add" };
  if (changeType === "deleted") return { text: "移除", cls: "op-badge op-badge--delete" };
  return { text: "修订", cls: "op-badge op-badge--reorder" };
}

function formatLockedShotLabel(shotId: string): string {
  const matched = shotId.match(/^shot-0*(\d+)([a-z]?)$/iu);
  if (matched?.[1]) {
    return `第 ${Number(matched[1])}${(matched[2] ?? "").toLowerCase()} 镜`;
  }
  return sanitizeForCreatorView(shotId);
}

function formatLockedPartsLabel(lockedKeyframeIds: string[], videoPromptLocked: boolean): string {
  const parts: string[] = [];
  if (lockedKeyframeIds.length > 0) {
    const kfNums = lockedKeyframeIds.map((id) => {
      const matched = id.match(/^keyframe-0*(\d+)([a-z]?)$/iu);
      return matched?.[1] ? `${Number(matched[1])}${(matched[2] ?? "").toLowerCase()}` : sanitizeForCreatorView(id);
    });
    parts.push(`关键帧 ${kfNums.join("、")}`);
  }
  if (videoPromptLocked) {
    parts.push("视频");
  }
  return parts.join("、") || "提示词";
}

interface ExternalOpErrorState {
  title: string;
  message: string;
  code?: string;
  relPaths?: string[];
  driftedFiles?: ApiErrorDriftedFile[];
  autoSummaryRealignable?: boolean;
  driftedAutoSummaryPaths?: string[];
  manualDriftRelPaths?: string[];
}

function formatExternalReviewActionError(
  err: unknown,
  relPaths?: string[],
): ExternalOpErrorState {
  if (err instanceof ApiError) {
    if (err.code === "write-mode-readonly") {
      return {
        code: err.code,
        title: "只读模式不可修改",
        message: err.message || "请在设置切换写入模式后再试",
      };
    }
    if (err.code === "review-baseline-missing") {
      return {
        code: err.code,
        title: "缺少审阅基线",
        message: err.message || "请刷新队列或核对本地文件",
      };
    }
    if (err.code === "review-snapshot-missing") {
      return {
        code: err.code,
        title: "缺少原文件快照，无法撤销",
        message: err.message || "为防误删已停止，请手动核对",
      };
    }
    if (err.code === "review-file-drifted") {
      const driftedFiles = err.driftedFiles;
      const driftedPaths =
        driftedFiles && driftedFiles.length > 0
          ? driftedFiles.map((item) => item.relPath)
          : relPaths;
      const driftedAutoSummaryPaths =
        err.driftedAutoSummaryPaths && err.driftedAutoSummaryPaths.length > 0
          ? err.driftedAutoSummaryPaths
          : driftedFiles
            ? driftedFiles
                .filter((item) => item.autoSummaryTier === 1 || item.autoSummaryTier === 2)
                .map((item) => item.relPath)
            : [];
      const autoSummaryRealignable =
        err.autoSummaryRealignable === true ||
        (driftedFiles !== undefined &&
          driftedFiles.length > 0 &&
          driftedAutoSummaryPaths.length === driftedFiles.length);
      return {
        code: err.code,
        ...(driftedPaths && driftedPaths.length > 0 ? { relPaths: driftedPaths } : {}),
        ...(driftedFiles && driftedFiles.length > 0 ? { driftedFiles } : {}),
        ...(autoSummaryRealignable ? { autoSummaryRealignable: true } : {}),
        ...(driftedAutoSummaryPaths.length > 0 ? { driftedAutoSummaryPaths } : {}),
        title: autoSummaryRealignable ? "自动汇总总单存在更新冲突" : "文稿已变动，存在冲突",
        message:
          err.message ||
          (autoSummaryRealignable
            ? "冲突文稿均为自动汇总总单，可一键按最新源文件重新拼装并刷新对比。"
            : "本地文件已被再次修改，请刷新队列核对或归档过期项"),
      };
    }
    if (err.code === "content-summary-manual-drift") {
      const manualPaths = err.manualDriftRelPaths;
      return {
        code: err.code,
        ...(manualPaths && manualPaths.length > 0 ? { manualDriftRelPaths: manualPaths, relPaths: manualPaths } : {}),
        title: "自动总单含人工修改，已拒绝覆盖",
        message: err.message || "检测到总单人工手写区或自动区已被手工改动，为防误覆盖已中止重拼。",
      };
    }
    if (err.code === "review-auto-summary-unsupported") {
      return {
        code: err.code,
        title: "不支持自动重拼该文稿",
        message: err.message || "仅自动汇总总单支持一键重拼，主分镜镜头与人工正文禁止自动覆盖。",
      };
    }
    if (err.code === "review-file-already-resolved") {
      return {
        code: err.code,
        title: "已处理",
        message: err.message || "请刷新队列查看最新状态",
      };
    }
    if (err.code === "review-partial-merge-conflict") {
      return {
        code: err.code,
        ...(relPaths && relPaths.length > 0 ? { relPaths } : {}),
        title: "字段局部合并存在冲突",
        message: err.message || "本次勾选未通过安全一致性校验，已中止写盘且未改动原文件，请改用整份保留或撤销",
      };
    }
    if (err.code === "review-partial-not-capable") {
      return {
        code: err.code,
        title: "当前文稿不支持按字段局部保留",
        message: err.message || "请直接对该文稿执行整份保留或撤销",
      };
    }
    if (err.code === "review-partial-invalid-selection") {
      return {
        code: err.code,
        title: "勾选范围无效",
        message: err.message || "请刷新队列后重新选择可编辑字段",
      };
    }
    if (
      err.code === "non-formal-path" ||
      err.code === "non-file-target" ||
      err.code === "path-refused" ||
      err.code === "review-batch-required" ||
      err.code === "review-file-not-in-batch" ||
      err.code === "review-batch-not-found"
    ) {
      return {
        code: err.code,
        title: "操作已被拦截",
        message: err.message,
      };
    }
    return { code: err.code, title: "操作未完成", message: err.message };
  }
  return { title: "操作未完成", message: String(err) };
}

function resolveEditableFieldKeys(file: ExternalReviewFileView): string[] {
  if (file.partialCapable !== true) return [];
  if (Array.isArray(file.editableFieldKeys) && file.editableFieldKeys.length > 0) {
    return file.editableFieldKeys;
  }
  const autoSet = new Set(file.autoBlockFieldKeys ?? []);
  return file.fieldDiffs
    .filter((fd) => !autoSet.has(fd.fieldKey) && !isTechnicalFingerprintLabel(fd.fieldLabel))
    .map((fd) => fd.fieldKey);
}

function buildDefaultSelectionByFile(files: readonly ExternalReviewFileView[]): Record<string, Set<string>> {
  const next: Record<string, Set<string>> = {};
  for (const file of files) {
    if (file.resolution !== undefined || file.partialCapable !== true) continue;
    const keys = resolveEditableFieldKeys(file);
    if (keys.length > 1) {
      next[file.relPath] = new Set(keys);
    }
  }
  return next;
}

function buildEditableSigByFile(files: readonly ExternalReviewFileView[]): Record<string, string> {
  const sigs: Record<string, string> = {};
  for (const file of files) {
    if (file.resolution !== undefined || file.partialCapable !== true) continue;
    const keys = resolveEditableFieldKeys(file);
    if (keys.length > 1) {
      sigs[file.relPath] = `${file.currentSha256 ?? ""}::${keys.join("|")}`;
    }
  }
  return sigs;
}

export function ExternalReviewCard({
  batch,
  readOnly = false,
  writeModeReadOnly = false,
  adoptSignal,
  onToolbarState,
  onPeekTarget,
  onBatchUpdated,
  showTechFingerprint = false,
}: ExternalReviewCardProps) {
  const effectiveLocale = useLocale();
  const globalWriteMode = useWriteMode();
  const isGlobalReadonly = writeModeReadOnly || globalWriteMode === "readonly";
  const effectiveReadOnly = readOnly || isGlobalReadonly;
  const [expandedCheck, setExpandedCheck] = useState<"verify" | "lint" | "freshness" | "locked" | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [opError, setOpError] = useState<ExternalOpErrorState | null>(null);
  const [opNotice, setOpNotice] = useState<string | null>(null);
  const isCatchall = batch.source === "unpushed-catchall" || batch.batchId === "__unpushed__";

  const unresolvedFiles = useMemo(
    () => batch.files.filter((file) => file.resolution === undefined),
    [batch.files],
  );
  const isPending = batch.status === "pending" && !effectiveReadOnly && unresolvedFiles.length > 0;
  const zeroDiffEditableKeysByFile = useMemo(() => {
    const map: Record<string, Set<string>> = {};
    for (const file of batch.files) {
      if (effectiveReadOnly || file.resolution !== undefined || batch.status === "resolved" || file.partialCapable !== true) {
        continue;
      }
      const keys = resolveEditableFieldKeys(file);
      if (keys.length > 1) {
        map[file.relPath] = new Set(keys);
      }
    }
    return map;
  }, [batch.files, batch.status, effectiveReadOnly]);

  const [annotateRelPath, setAnnotateRelPath] = useState<string>(
    unresolvedFiles[0]?.relPath ?? batch.files[0]?.relPath ?? "",
  );
  const [annotateFieldOptionKey, setAnnotateFieldOptionKey] = useState<string>("");
  const [instruction, setInstruction] = useState<string>("");
  const [lastClipboardText, setLastClipboardText] = useState<string | null>(null);
  const [copySuccess, setCopySuccess] = useState<boolean>(false);
  // 按文件独立维护局部勾选态（以 relPath 为键，绝不跨文件共用扁平 fieldKey）
  const [selectedFieldsByFile, setSelectedFieldsByFile] = useState<Record<string, Set<string>>>(() =>
    buildDefaultSelectionByFile(batch.files),
  );
  const fileEditableSigRef = useRef<Record<string, string>>(buildEditableSigByFile(batch.files));

  const inputRef = useRef<HTMLInputElement | null>(null);
  const mountedRef = useRef(true);
  const batchIdRef = useRef(batch.batchId);
  batchIdRef.current = batch.batchId;
  const busyRef = useRef<string | null>(null);
  const opSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    opSeqRef.current += 1;
    busyRef.current = null;
    setBusyAction(null);
    setExpandedCheck(null);
    setOpError(null);
    setOpNotice(null);
    setInstruction("");
    setLastClipboardText(null);
    setCopySuccess(false);
    const firstPath = batch.files.find((f) => f.resolution === undefined)?.relPath ?? batch.files[0]?.relPath ?? "";
    setAnnotateRelPath(firstPath);
    setAnnotateFieldOptionKey("");
    setSelectedFieldsByFile(buildDefaultSelectionByFile(batch.files));
    fileEditableSigRef.current = buildEditableSigByFile(batch.files);
    // 仅在切换批次时重置卡片内提示与兜底复制状态，避免刷新列表后闪灭反馈
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [batch.batchId]);

  useEffect(() => {
    const nextSigs = buildEditableSigByFile(batch.files);
    const prevSigs = fileEditableSigRef.current;
    fileEditableSigRef.current = nextSigs;
    setSelectedFieldsByFile((prev) => {
      let mutated = false;
      const next: Record<string, Set<string>> = {};
      for (const file of batch.files) {
        if (file.resolution !== undefined || file.partialCapable !== true) continue;
        const keys = resolveEditableFieldKeys(file);
        if (keys.length <= 1) continue;
        const sig = nextSigs[file.relPath];
        const prevSelected = prev[file.relPath];
        if (prevSelected && prevSigs[file.relPath] === sig) {
          next[file.relPath] = prevSelected;
        } else {
          next[file.relPath] = new Set(keys);
          mutated = true;
        }
      }
      if (!mutated && Object.keys(prev).length === Object.keys(next).length) {
        return prev;
      }
      return next;
    });
  }, [batch.files]);

  useEffect(() => {
    const stillUnresolved = batch.files.some(
      (f) => f.relPath === annotateRelPath && f.resolution === undefined,
    );
    if (stillUnresolved) return;
    const nextPath = batch.files.find((f) => f.resolution === undefined)?.relPath ?? batch.files[0]?.relPath ?? "";
    if (nextPath && nextPath !== annotateRelPath) {
      setAnnotateRelPath(nextPath);
      setAnnotateFieldOptionKey("");
    }
  }, [batch.files, annotateRelPath]);

  const targetFile = useMemo(
    () =>
      unresolvedFiles.find((f) => f.relPath === annotateRelPath) ??
      unresolvedFiles[0] ??
      batch.files.find((f) => f.relPath === annotateRelPath) ??
      batch.files[0] ??
      null,
    [batch.files, unresolvedFiles, annotateRelPath],
  );
  const visibleAnnotateFields = useMemo(
    () =>
      targetFile
        ? targetFile.fieldDiffs
            .map((fd, origIdx) => ({ optionKey: `${origIdx}:${fd.fieldKey}`, fd }))
            .filter(({ fd }) => showTechFingerprint || !isTechnicalFingerprintLabel(fd.fieldLabel))
        : [],
    [targetFile, showTechFingerprint],
  );
  const selectedAnnotateField = useMemo(
    () => visibleAnnotateFields.find((item) => item.optionKey === annotateFieldOptionKey)?.fd ?? null,
    [visibleAnnotateFields, annotateFieldOptionKey],
  );

  useEffect(() => {
    if (annotateFieldOptionKey && !visibleAnnotateFields.some((item) => item.optionKey === annotateFieldOptionKey)) {
      setAnnotateFieldOptionKey("");
    }
  }, [annotateFieldOptionKey, visibleAnnotateFields]);

  const handleKeepFiles = async (relPaths: string[]): Promise<void> => {
    if (effectiveReadOnly || relPaths.length === 0 || busyRef.current !== null) return;
    const startedRoot = getOpenSummary()?.projectRoot ?? null;
    const startedBatchId = batch.batchId;
    const seq = ++opSeqRef.current;
    const isSameContext = () =>
      mountedRef.current
      && seq === opSeqRef.current
      && batchIdRef.current === startedBatchId
      && (getOpenSummary()?.projectRoot ?? null) === startedRoot;
    busyRef.current = "keep";
    setBusyAction("keep");
    setOpError(null);
    setOpNotice(null);
    try {
      const res = await reviewPeekClient.keepExternal({ batchId: startedBatchId, relPaths });
      if (!isSameContext()) return;
      setOpNotice(`已保留 ${res.acceptedRelPaths.length} 份`);
      onBatchUpdated?.("kept", {
        batchId: startedBatchId,
        batchResolved: res.resolvedBatchIds.includes(startedBatchId),
      });
    } catch (err: unknown) {
      if (!isSameContext()) return;
      setOpError(formatExternalReviewActionError(err, relPaths));
    } finally {
      if (seq === opSeqRef.current) {
        busyRef.current = null;
        if (mountedRef.current) setBusyAction(null);
      }
    }
  };

  const handleRevertFiles = async (relPaths: string[]): Promise<void> => {
    if (effectiveReadOnly || relPaths.length === 0 || busyRef.current !== null) return;
    const startedRoot = getOpenSummary()?.projectRoot ?? null;
    const startedBatchId = batch.batchId;
    const seq = ++opSeqRef.current;
    const isSameContext = () =>
      mountedRef.current
      && seq === opSeqRef.current
      && batchIdRef.current === startedBatchId
      && (getOpenSummary()?.projectRoot ?? null) === startedRoot;
    busyRef.current = "revert";
    setBusyAction("revert");
    setOpError(null);
    setOpNotice(null);
    try {
      const res = await reviewPeekClient.revertExternal({ batchId: startedBatchId, relPaths });
      if (!isSameContext()) return;
      const reopenedPart =
        res.reopenedAnnotationIds && res.reopenedAnnotationIds.length > 0
          ? `，已自动重开工单 ${res.reopenedAnnotationIds.join("、")}`
          : "";
      setOpNotice(
        res.reassembled
          ? `已撤销 ${res.revertedRelPaths.length} 份并已刷新关联${reopenedPart}`
          : `已撤销 ${res.revertedRelPaths.length} 份${reopenedPart}`,
      );
      onBatchUpdated?.("reverted", {
        batchId: startedBatchId,
        batchResolved: res.resolvedBatchIds.includes(startedBatchId),
        ...(res.reopenedAnnotationIds && res.reopenedAnnotationIds.length > 0
          ? { reopenedAnnotationIds: res.reopenedAnnotationIds }
          : {}),
      });
    } catch (err: unknown) {
      if (!isSameContext()) return;
      setOpError(formatExternalReviewActionError(err, relPaths));
    } finally {
      if (seq === opSeqRef.current) {
        busyRef.current = null;
        if (mountedRef.current) setBusyAction(null);
      }
    }
  };

  const handlePartialApplyFile = async (
    file: ExternalReviewFileView,
    keepFieldKeys: string[],
    revertFieldKeys: string[],
  ): Promise<void> => {
    if (effectiveReadOnly || keepFieldKeys.length === 0 || revertFieldKeys.length === 0 || busyRef.current !== null) {
      return;
    }
    const startedRoot = getOpenSummary()?.projectRoot ?? null;
    const startedBatchId = batch.batchId;
    const seq = ++opSeqRef.current;
    const isSameContext = () =>
      mountedRef.current
      && seq === opSeqRef.current
      && batchIdRef.current === startedBatchId
      && (getOpenSummary()?.projectRoot ?? null) === startedRoot;
    busyRef.current = "partial";
    setBusyAction("partial");
    setOpError(null);
    setOpNotice(null);
    try {
      const res = await reviewPeekClient.applyPartialExternal({
        batchId: startedBatchId,
        relPath: file.relPath,
        keepFieldKeys,
        revertFieldKeys,
        expectedBaselineSha256: file.baselineSha256,
        expectedDiskSha256: file.currentSha256,
      });
      if (!isSameContext()) return;
      setSelectedFieldsByFile((prev) => {
        if (!(file.relPath in prev)) return prev;
        const next = { ...prev };
        delete next[file.relPath];
        return next;
      });
      setOpNotice(
        res.reassembled
          ? `已局部保留（留 ${res.keptFieldKeys.length} / 撤 ${res.revertedFieldKeys.length}）并已刷新关联`
          : `已局部保留（留 ${res.keptFieldKeys.length} / 撤 ${res.revertedFieldKeys.length}）`,
      );
      onBatchUpdated?.("partially-kept", {
        batchId: startedBatchId,
        batchResolved: res.resolvedBatchIds.includes(startedBatchId),
      });
    } catch (err: unknown) {
      if (!isSameContext()) return;
      setOpError(formatExternalReviewActionError(err, [file.relPath]));
    } finally {
      if (seq === opSeqRef.current) {
        busyRef.current = null;
        if (mountedRef.current) setBusyAction(null);
      }
    }
  };

  const toggleFileFieldSelection = (
    relPath: string,
    fieldKey: string,
    editableKeys: readonly string[],
  ): void => {
    setSelectedFieldsByFile((prev) => {
      const current = prev[relPath] ? new Set(prev[relPath]) : new Set(editableKeys);
      if (current.has(fieldKey)) current.delete(fieldKey);
      else current.add(fieldKey);
      return { ...prev, [relPath]: current };
    });
  };

  const selectAllFileFields = (relPath: string, editableKeys: readonly string[]): void => {
    setSelectedFieldsByFile((prev) => ({
      ...prev,
      [relPath]: new Set(editableKeys),
    }));
  };

  const focusAnnotateForField = (file: ExternalReviewFileView, fd: ExternalReviewFieldDiff): void => {
    setAnnotateRelPath(file.relPath);
    const origIdx = file.fieldDiffs.findIndex((item) => item.fieldKey === fd.fieldKey);
    setAnnotateFieldOptionKey(origIdx >= 0 ? `${origIdx}:${fd.fieldKey}` : "");
    inputRef.current?.focus();
  };

  const handleRealignAutoSummary = async (relPaths?: string[]): Promise<void> => {
    if (effectiveReadOnly || busyRef.current !== null) return;
    const startedRoot = getOpenSummary()?.projectRoot ?? null;
    const startedBatchId = batch.batchId;
    const seq = ++opSeqRef.current;
    const isSameContext = () =>
      mountedRef.current
      && seq === opSeqRef.current
      && batchIdRef.current === startedBatchId
      && (getOpenSummary()?.projectRoot ?? null) === startedRoot;
    busyRef.current = "realign";
    setBusyAction("realign");
    setOpError(null);
    setOpNotice(null);
    try {
      const res = await reviewPeekClient.realignAutoExternal({
        batchId: startedBatchId,
        ...(relPaths && relPaths.length > 0 ? { relPaths } : {}),
      });
      if (!isSameContext()) return;
      const samePart =
        res.matchesBaselineRelPaths.length > 0
          ? `（其中 ${res.matchesBaselineRelPaths.length} 份与当前基准完全一致）`
          : "";
      setOpNotice(`已重拼 ${res.realignedRelPaths.length} 份总单并刷新对比${samePart}，核对后请点击「保留」确认`);
      onBatchUpdated?.("realigned", {
        batchId: startedBatchId,
        batchResolved: false,
      });
    } catch (err: unknown) {
      if (!isSameContext()) return;
      setOpError(formatExternalReviewActionError(err, relPaths));
    } finally {
      if (seq === opSeqRef.current) {
        busyRef.current = null;
        if (mountedRef.current) setBusyAction(null);
      }
    }
  };

  const handleDismissFiles = async (relPaths?: string[], reason?: string): Promise<void> => {
    if (effectiveReadOnly || isCatchall || busyRef.current !== null) return;
    if (relPaths !== undefined && relPaths.length === 0) return;
    const startedRoot = getOpenSummary()?.projectRoot ?? null;
    const startedBatchId = batch.batchId;
    const seq = ++opSeqRef.current;
    const isSameContext = () =>
      mountedRef.current
      && seq === opSeqRef.current
      && batchIdRef.current === startedBatchId
      && (getOpenSummary()?.projectRoot ?? null) === startedRoot;
    busyRef.current = "dismiss";
    setBusyAction("dismiss");
    setOpError(null);
    setOpNotice(null);
    try {
      const res = await reviewPeekClient.dismissExternal({
        batchId: startedBatchId,
        ...(relPaths !== undefined ? { relPaths } : {}),
        ...(reason !== undefined ? { reason } : {}),
      });
      if (!isSameContext()) return;
      setOpNotice(`已归档 ${res.dismissedRelPaths.length} 份`);
      onBatchUpdated?.("dismissed", {
        batchId: startedBatchId,
        batchResolved: res.batchResolved,
      });
    } catch (err: unknown) {
      if (!isSameContext()) return;
      setOpError(formatExternalReviewActionError(err, relPaths));
    } finally {
      if (seq === opSeqRef.current) {
        busyRef.current = null;
        if (mountedRef.current) setBusyAction(null);
      }
    }
  };

  const handleAnnotateSubmit = async (): Promise<void> => {
    const trimmed = instruction.trim();
    if (effectiveReadOnly || !trimmed || !targetFile || busyRef.current !== null) return;
    const startedRoot = getOpenSummary()?.projectRoot ?? null;
    const startedBatchId = batch.batchId;
    const startedBatchTitle = batch.title;
    const startedRelPath = targetFile.relPath;
    const seq = ++opSeqRef.current;
    const isSameContext = () =>
      mountedRef.current
      && seq === opSeqRef.current
      && batchIdRef.current === startedBatchId
      && (getOpenSummary()?.projectRoot ?? null) === startedRoot;
    busyRef.current = "annotate";
    setBusyAction("annotate");
    setOpError(null);
    setOpNotice(null);
    try {
      const selectedFieldKey = selectedAnnotateField?.fieldKey ?? "";
      const selectedLabel = selectedAnnotateField?.fieldLabel ?? "";
      const selectedExcerpt = selectedAnnotateField
        ? selectedAnnotateField.after || selectedAnnotateField.before || ""
        : "";
      const res = await reviewPeekClient.annotateExternal({
        batchId: startedBatchId,
        batchTitle: startedBatchTitle,
        relPath: startedRelPath,
        ...(selectedFieldKey ? { fieldKey: selectedFieldKey } : {}),
        ...(selectedLabel ? { fieldLabel: selectedLabel } : {}),
        ...(selectedExcerpt ? { originalExcerpt: selectedExcerpt } : {}),
        instruction: trimmed,
      });
      if (!isSameContext()) return;
      const copied = await copyTextSafely(res.clipboardText);
      if (!isSameContext()) return;
      setLastClipboardText(res.clipboardText);
      setCopySuccess(copied);
      setInstruction("");
      const idPrefix = res.annotationId ? `已建工单 ${res.annotationId}，` : "";
      setOpNotice(
        copied
          ? `${idPrefix}已写入 待返修批注.md，已复制指令`
          : `${idPrefix}已写入 待返修批注.md，请点击下方复制`,
      );
      const createdAnnotation: RevisionAnnotationItem | undefined = res.record
        ? { ...res.record, clipboardText: res.clipboardText }
        : undefined;
      onBatchUpdated?.("annotated", {
        batchId: startedBatchId,
        batchResolved: false,
        ...(createdAnnotation ? { annotation: createdAnnotation } : {}),
      });
    } catch (err: unknown) {
      if (!isSameContext()) return;
      setOpError(formatExternalReviewActionError(err));
    } finally {
      if (seq === opSeqRef.current) {
        busyRef.current = null;
        if (mountedRef.current) setBusyAction(null);
      }
    }
  };

  const keepAllRef = useRef(() => handleKeepFiles(unresolvedFiles.map((f) => f.relPath)));
  keepAllRef.current = () => handleKeepFiles(unresolvedFiles.map((f) => f.relPath));
  const lastAdoptSignal = useRef(adoptSignal ?? 0);
  useEffect(() => {
    if (adoptSignal === undefined) return;
    if (adoptSignal > lastAdoptSignal.current) {
      lastAdoptSignal.current = adoptSignal;
      if (isPending) {
        void keepAllRef.current();
      }
    }
  }, [adoptSignal, isPending]);

  const busyNow = busyAction !== null;
  const canKeepAll = isPending && !busyNow && unresolvedFiles.length > 0;
  const toolbarSig = `${busyNow ? 1 : 0}:${canKeepAll ? 1 : 0}`;
  const lastToolbarSigRef = useRef("");
  useEffect(() => {
    if (!onToolbarState) return;
    if (lastToolbarSigRef.current === toolbarSig) return;
    lastToolbarSigRef.current = toolbarSig;
    onToolbarState({ busy: busyNow, canKeepAll });
  }, [onToolbarState, toolbarSig, busyNow, canKeepAll]);

  const primaryRelPath = batch.files[0]?.relPath;
  const primaryPeekTarget = primaryRelPath ? guessPeekTargetFromRelPath(primaryRelPath) : "doc:core";
  const lockedConflictCount = batch.checks.lockedOverrideConflictCount ?? 0;
  const lockedConflicts = batch.checks.lockedOverrideConflicts ?? [];
  const resolvedAnnotationIds = batch.resolvedAnnotationIds ?? [];
  const resolvedAnnotations = batch.resolvedAnnotations ?? [];
  const resolvedAnnotationTooltip = useMemo(() => {
    if (resolvedAnnotations.length > 0) {
      return resolvedAnnotations
        .map((item) => {
          const loc = item.fieldLabel
            ? `${friendlyObjectLabelFromRelPath(item.relPath)} · ${sanitizeForCreatorView(item.fieldLabel)}`
            : friendlyObjectLabelFromRelPath(item.relPath);
          return `${item.id}（${loc}）：${sanitizeForCreatorView(item.instruction)}`;
        })
        .join("\n");
    }
    return `本批推审已核销工单：${resolvedAnnotationIds.join("、")}`;
  }, [resolvedAnnotations, resolvedAnnotationIds]);

  return (
    <>
      <header className="stage-head">
        <div className="stage-head-inner">
          <div className="stage-head-left">
            <div className="stage-title-row">
              <UserText as="h1" className="stage-title" data-testid="external-review-title" title={batch.title}>
                {sanitizeForCreatorView(batch.title)}
              </UserText>
              <span
                className={`ext-source-badge ${isCatchall ? "ext-source-badge--catchall" : "ext-source-badge--push"}`}
                data-testid="external-review-source-badge"
              >
                {isCatchall ? "未推送" : "外部推送"}
              </span>
              <span className="stage-version">{shortTime(batch.createdAt, effectiveLocale)}</span>
              {batch.status === "resolved" && <span className="stage-chosen">已处理</span>}
            </div>
            {resolvedAnnotationIds.length > 0 && (
              <div className="ext-resolved-anns-row" data-testid="external-resolved-annotations">
                <span
                  className="ext-resolved-ann-pill"
                  title={resolvedAnnotationTooltip}
                  data-testid="external-resolved-annotations-pill"
                >
                  <CheckCircle2 size={12} aria-hidden="true" />
                  <span>本批解决：{resolvedAnnotationIds.join("、")}</span>
                </span>
              </div>
            )}
          </div>
          <div className="stage-head-right">
            {onPeekTarget && (
              <button
                type="button"
                className="ext-btn-outlined"
                title="在右栏查看当前原文"
                aria-label="原内容速览"
                data-testid="external-peek-open-primary"
                onClick={() => onPeekTarget(primaryPeekTarget, batch.batchId, primaryRelPath)}
              >
                <Eye size={13} />
                <span>原稿</span>
              </button>
            )}
          </div>
        </div>
      </header>

      <div className="stage-body" data-testid="external-review-card">
        <div className="stage-column">
          {/* AI 意图说明与体检徽章 */}
          <div className="ext-summary-card" data-testid="external-review-summary">
            <UserText as="p" className="ext-summary-text">{sanitizeForCreatorView(batch.summary)}</UserText>
            {batch.groupNote && (
              <p className="ext-group-note">分组说明：<UserText>{sanitizeForCreatorView(batch.groupNote)}</UserText></p>
            )}
            <div className="ext-checks-bar" data-testid="external-checks-bar">
              <button
                type="button"
                className={`ext-check-pill ${batch.checks.verifyIssueCount === 0 ? "ext-check-pill--ok" : "ext-check-pill--danger"}`}
                aria-expanded={expandedCheck === "verify"}
                onClick={() => setExpandedCheck((prev) => (prev === "verify" ? null : "verify"))}
                data-testid="external-check-verify"
              >
                {batch.checks.verifyIssueCount === 0 ? (
                  <CheckCircle2 size={13} aria-hidden="true" />
                ) : (
                  <AlertTriangle size={13} aria-hidden="true" />
                )}
                <span>
                  {batch.checks.verifyIssueCount === 0
                    ? "结构正常"
                    : `结构问题 ${batch.checks.verifyIssueCount}`}
                </span>
              </button>
              <button
                type="button"
                className={`ext-check-pill ${batch.checks.lintWarningCount === 0 ? "ext-check-pill--ok" : "ext-check-pill--warn"}`}
                aria-expanded={expandedCheck === "lint"}
                onClick={() => setExpandedCheck((prev) => (prev === "lint" ? null : "lint"))}
                data-testid="external-check-lint"
              >
                {batch.checks.lintWarningCount === 0 ? (
                  <CheckCircle2 size={13} aria-hidden="true" />
                ) : (
                  <AlertTriangle size={13} aria-hidden="true" />
                )}
                <span>
                  {batch.checks.lintWarningCount === 0
                    ? "提示词正常"
                    : `提示词建议 ${batch.checks.lintWarningCount}`}
                </span>
              </button>
              <button
                type="button"
                className={`ext-check-pill ${batch.checks.staleCount === 0 ? "ext-check-pill--ok" : "ext-check-pill--warn"}`}
                aria-expanded={expandedCheck === "freshness"}
                onClick={() => setExpandedCheck((prev) => (prev === "freshness" ? null : "freshness"))}
                data-testid="external-check-freshness"
              >
                {batch.checks.staleCount === 0 ? (
                  <CheckCircle2 size={13} aria-hidden="true" />
                ) : (
                  <AlertTriangle size={13} aria-hidden="true" />
                )}
                <span>
                  {batch.checks.staleCount === 0
                    ? "已同步"
                    : `待同步 ${batch.checks.staleCount}`}
                </span>
              </button>
              {lockedConflictCount > 0 && (
                <button
                  type="button"
                  className="ext-check-pill ext-check-pill--warn"
                  aria-expanded={expandedCheck === "locked"}
                  onClick={() => setExpandedCheck((prev) => (prev === "locked" ? null : "locked"))}
                  data-testid="external-check-locked"
                >
                  <AlertTriangle size={13} aria-hidden="true" />
                  <span>{`锁定冲突 ${lockedConflictCount}`}</span>
                </button>
              )}
            </div>

            {expandedCheck === "verify" && (
              <div className="ext-check-details" data-testid="external-check-details-verify">
                {batch.checks.verifyIssues.length === 0 ? (
                  <span>无结构问题</span>
                ) : (
                  batch.checks.verifyIssues.map((issue, idx) => (
                    <span key={`${issue.code}-${idx}`}>
                      · {sanitizeForCreatorView(issue.message)}
                      {issue.path ? `（${friendlyObjectLabelFromRelPath(issue.path)}）` : ""}
                    </span>
                  ))
                )}
              </div>
            )}
            {expandedCheck === "lint" && (
              <div className="ext-check-details" data-testid="external-check-details-lint">
                {batch.checks.lintWarnings.length === 0 ? (
                  <span>无提示词提醒</span>
                ) : (
                  batch.checks.lintWarnings.map((warn, idx) => (
                    <span key={`${warn.code}-${idx}`}>
                      · {sanitizeForCreatorView(warn.message)}
                      {warn.path ? `（${friendlyObjectLabelFromRelPath(warn.path)}）` : ""}
                    </span>
                  ))
                )}
              </div>
            )}
            {expandedCheck === "freshness" && (
              <div className="ext-check-details" data-testid="external-check-details-freshness">
                {batch.checks.staleItems.length === 0 ? (
                  <span>全部已同步</span>
                ) : (
                  batch.checks.staleItems.map((item, idx) => (
                    <span key={`${item.relPath}-${idx}`}>
                      · {friendlyObjectLabelFromRelPath(item.relPath)}：{sanitizeForCreatorView(item.reason)}
                    </span>
                  ))
                )}
              </div>
            )}
            {expandedCheck === "locked" && lockedConflictCount > 0 && (
              <div className="ext-check-details" data-testid="external-check-details-locked">
                {lockedConflicts.length === 0 ? (
                  <span>本批改动涉及已在桌面端手工锁定的镜头提示词，请前往提示词工作台核对合并或解锁。</span>
                ) : (
                  lockedConflicts.map((item, idx) => (
                    <span key={`${item.shotId}-${idx}`}>
                      · {formatLockedShotLabel(item.shotId)}（{formatLockedPartsLabel(item.lockedKeyframeIds, item.videoPromptLocked)}）已在桌面端手工锁定，本次分镜改动不会自动覆盖发片词，请前往提示词工作台核对合并或解锁
                    </span>
                  ))
                )}
              </div>
            )}
          </div>

          {opError && (
            <div className="diff-card" data-testid="external-review-op-error">
              <div className="diff-card-bar">
                <strong>{opError.title}</strong>
                {opError.code === "review-file-drifted" && !effectiveReadOnly && (
                  <div className="ext-file-actions">
                    {opError.autoSummaryRealignable && (
                      <button
                        type="button"
                        className="ext-btn-outlined ext-btn-outlined--annotate"
                        disabled={busyAction !== null}
                        onClick={() => void handleRealignAutoSummary(opError.driftedAutoSummaryPaths)}
                        title="按当前最新源文件安全重拼自动汇总总单并刷新对比（不提前推进基准）"
                        data-testid="external-drift-realign-btn"
                      >
                        <RefreshCw size={12} />
                        <span>{busyAction === "realign" ? "重拼中…" : "一键重新拼装总单并刷新对比"}</span>
                      </button>
                    )}
                    {!isCatchall && (
                      <button
                        type="button"
                        className="ext-btn-outlined"
                        disabled={busyAction !== null}
                        onClick={() =>
                          void handleDismissFiles(
                            opError.relPaths && opError.relPaths.length > 0 ? opError.relPaths : undefined,
                            "文稿已发生后续变动，归档过期条目",
                          )
                        }
                        title="不改动当前本地文稿，将漂移过期条目归档为已忽略"
                        data-testid="external-drift-dismiss-btn"
                      >
                        <Archive size={12} />
                        <span>{busyAction === "dismiss" ? "归档中…" : "归档过期项"}</span>
                      </button>
                    )}
                  </div>
                )}
              </div>
              <div className="stage-fields">
                <p className="ws-muted">{sanitizeForCreatorView(opError.message)}</p>
              </div>
            </div>
          )}

          {opNotice && (
            <div className="ext-annotate-feedback" data-testid="external-review-op-notice">
              <span>{opNotice}</span>
              {lastClipboardText && (
                <button
                  type="button"
                  className="ext-btn-outlined"
                  onClick={() => {
                    void copyTextSafely(lastClipboardText).then((ok) => setCopySuccess(ok));
                  }}
                  data-testid="external-copy-again"
                >
                  <ClipboardCopy size={12} />
                  <span>{copySuccess ? "已复制" : "复制指令"}</span>
                </button>
              )}
            </div>
          )}

          {/* 逐文件字段级差异卡片 */}
          {batch.files.map((file) => {
            const objLabel = friendlyObjectLabelFromRelPath(file.relPath);
            const stepLabel = friendlyStepNameFromRelPath(file.relPath);
            const typeBadge = changeTypeLabel(file.changeType);
            const fileResolved = file.resolution !== undefined || batch.status === "resolved";
            const editableKeys = resolveEditableFieldKeys(file);
            const autoBlockKeys = file.autoBlockFieldKeys ?? [];
            const autoBlockSet = new Set(autoBlockKeys);
            const canPartialEdit = !effectiveReadOnly && !fileResolved && file.partialCapable === true && editableKeys.length > 1;
            const selectedSet = canPartialEdit ? (selectedFieldsByFile[file.relPath] ?? new Set(editableKeys)) : undefined;
            const keepKeys = canPartialEdit && selectedSet ? editableKeys.filter((k) => selectedSet.has(k)) : [];
            const revertKeys = canPartialEdit && selectedSet ? editableKeys.filter((k) => !selectedSet.has(k)) : [];
            const isMixedSelection = canPartialEdit && keepKeys.length > 0 && revertKeys.length > 0;
            const isAllUnchecked = canPartialEdit && keepKeys.length === 0 && revertKeys.length > 0;
            const fieldMetaByKey: Record<string, FieldDiffItemMeta> | undefined =
              autoBlockKeys.length > 0
                ? Object.fromEntries(autoBlockKeys.map((key) => [key, { inAutoBlock: true }]))
                : undefined;

            return (
              <section
                key={file.relPath}
                className="ext-file-card"
                data-testid="external-review-file"
                data-rel-path={file.relPath}
              >
                <div className="ext-file-bar">
                  <div className="ext-file-meta">
                    <UserText as="span" className="obj-main-title">{objLabel}</UserText>
                    <span className="loc-chip">{stepLabel}</span>
                    <span className={typeBadge.cls}>{typeBadge.text}</span>
                    <span className="q-metrics">
                      <span className="q-metric q-metric--add">+{file.lineDiffSummary.added}</span>
                      <span className="q-metric q-metric--del">-{file.lineDiffSummary.removed}</span>
                    </span>
                    {file.resolution === "kept" && (
                      <span className="ext-resolved-pill ext-resolved-pill--kept">已保留</span>
                    )}
                    {file.resolution === "partially-kept" && (
                      <span
                        className="ext-resolved-pill ext-resolved-pill--partial"
                        data-testid={`external-file-partial-badge-${file.relPath}`}
                      >
                        {file.partialDetail
                          ? `已局部保留（留 ${file.partialDetail.keptFieldKeys.length} / 撤 ${file.partialDetail.revertedFieldKeys.length}）`
                          : "已局部保留"}
                      </span>
                    )}
                    {file.resolution === "reverted" && (
                      <span className="ext-resolved-pill ext-resolved-pill--reverted">已撤销</span>
                    )}
                    {file.resolution === "dismissed" && (
                      <span className="ext-resolved-pill ext-resolved-pill--dismissed">已忽略</span>
                    )}
                    {file.resolution === "superseded" && (
                      <span className="ext-resolved-pill ext-resolved-pill--superseded">已被新批替代</span>
                    )}
                  </div>
                  <div className="ext-file-actions">
                    {onPeekTarget && (
                      <button
                        type="button"
                        className="ext-btn-outlined"
                        onClick={() => onPeekTarget(guessPeekTargetFromRelPath(file.relPath), batch.batchId, file.relPath)}
                        data-testid={`external-file-peek-${file.relPath}`}
                      >
                        <Eye size={12} />
                        <span>原内容</span>
                      </button>
                    )}
                    {!effectiveReadOnly && !fileResolved && (
                      <>
                        <button
                          type="button"
                          className="ext-btn-outlined ext-btn-outlined--annotate"
                          disabled={busyAction !== null}
                          onClick={() => {
                            setAnnotateRelPath(file.relPath);
                            const firstIdx = file.fieldDiffs.findIndex(
                              (f) => showTechFingerprint || !isTechnicalFingerprintLabel(f.fieldLabel),
                            );
                            setAnnotateFieldOptionKey(
                              firstIdx >= 0 ? `${firstIdx}:${file.fieldDiffs[firstIdx]!.fieldKey}` : "",
                            );
                            inputRef.current?.focus();
                          }}
                          data-testid={`external-file-annotate-${file.relPath}`}
                        >
                          <MessageSquarePlus size={12} />
                          <span>提修改</span>
                        </button>
                        {!isCatchall && (
                          <button
                            type="button"
                            className="ext-btn-outlined"
                            disabled={busyAction !== null}
                            onClick={() => void handleDismissFiles([file.relPath], "创作者手动忽略")}
                            title="不改动本地文稿，将该条目归档为已忽略"
                            data-testid={`external-file-dismiss-${file.relPath}`}
                          >
                            <Archive size={12} />
                            <span>忽略</span>
                          </button>
                        )}
                        {(isMixedSelection || isAllUnchecked) && (
                          <button
                            type="button"
                            className="ext-btn-outlined"
                            disabled={busyAction !== null}
                            onClick={() => selectAllFileFields(file.relPath, editableKeys)}
                            title="恢复勾选本文件全部可编辑改动"
                            data-testid={`external-file-select-all-${file.relPath}`}
                          >
                            <CheckSquare size={12} />
                            <span>全选</span>
                          </button>
                        )}
                        <button
                          type="button"
                          className="ext-btn-outlined ext-btn-outlined--revert"
                          disabled={busyAction !== null}
                          onClick={() => void handleRevertFiles([file.relPath])}
                          data-testid={`external-file-revert-${file.relPath}`}
                        >
                          <RotateCcw size={12} />
                          <span>撤销</span>
                        </button>
                        {isMixedSelection ? (
                          <button
                            type="button"
                            className="ext-btn-outlined ext-btn-outlined--partial-apply"
                            disabled={busyAction !== null}
                            onClick={() => void handlePartialApplyFile(file, keepKeys, revertKeys)}
                            data-testid={`external-file-partial-apply-${file.relPath}`}
                          >
                            <Check size={12} />
                            <span>
                              {busyAction === "partial"
                                ? "应用中…"
                                : `应用勾选（保留 ${keepKeys.length} 处 / 撤回 ${revertKeys.length} 处）`}
                            </span>
                          </button>
                        ) : !isAllUnchecked ? (
                          <button
                            type="button"
                            className="ext-btn-outlined ext-btn-outlined--keep"
                            disabled={busyAction !== null}
                            onClick={() => void handleKeepFiles([file.relPath])}
                            data-testid={`external-file-keep-${file.relPath}`}
                          >
                            <Check size={12} />
                            <span>保留</span>
                          </button>
                        ) : null}
                      </>
                    )}
                  </div>
                </div>
                <div className="ext-file-body">
                  {!fileResolved && file.partialCapable === false && file.partialBlockedReason && (
                    <div
                      className="ext-partial-blocked-hint"
                      data-testid={`external-file-partial-blocked-${file.relPath}`}
                    >
                      {file.partialBlockedReason}
                    </div>
                  )}
                  {!fileResolved && isAllUnchecked && (
                    <div
                      className="ext-partial-unchecked-hint"
                      data-testid={`external-file-all-unchecked-hint-${file.relPath}`}
                    >
                      已取消全部勾选，可直接点击「撤销」恢复原稿，或点击「全选」重新勾选。
                    </div>
                  )}
                  <FieldDiffView
                    fieldDiffs={file.fieldDiffs}
                    readOnly={effectiveReadOnly || fileResolved}
                    {...(canPartialEdit && selectedSet
                      ? {
                          checked: selectedSet,
                          onToggle: (fieldKey: string) => toggleFileFieldSelection(file.relPath, fieldKey, editableKeys),
                          ...(autoBlockSet.size > 0 ? { disabledKeys: autoBlockSet } : {}),
                        }
                      : {})}
                    {...(fieldMetaByKey ? { fieldMetaByKey } : {})}
                    {...(!effectiveReadOnly && !fileResolved
                      ? { onAnnotateField: (fd: ExternalReviewFieldDiff) => focusAnnotateForField(file, fd) }
                      : {})}
                    showTechFingerprint={showTechFingerprint}
                    {...(canPartialEdit && zeroDiffEditableKeysByFile[file.relPath]
                      ? { showZeroDiffEditableKeys: zeroDiffEditableKeysByFile[file.relPath] }
                      : {})}
                  />
                </div>
              </section>
            );
          })}
        </div>
      </div>

      <footer className="stage-foot" data-testid="external-review-foot">
        <div className="stage-foot-inner">
          {isPending ? (
            <>
              <div className="ext-annotate-drawer" data-testid="external-annotate-drawer">
                <div className="ext-annotate-controls">
                  <select
                    className="ext-annotate-select"
                    value={targetFile?.relPath ?? ""}
                    onChange={(e) => {
                      const nextPath = e.target.value;
                      setAnnotateRelPath(nextPath);
                      setAnnotateFieldOptionKey("");
                    }}
                    aria-label="选择需要返修的文稿"
                    data-testid="external-annotate-file-select"
                  >
                    {unresolvedFiles.map((f) => (
                      <option key={f.relPath} value={f.relPath}>
                        {friendlyObjectLabelFromRelPath(f.relPath)}
                      </option>
                    ))}
                  </select>
                  {visibleAnnotateFields.length > 0 && (
                    <select
                      className="ext-annotate-select"
                      value={selectedAnnotateField ? annotateFieldOptionKey : ""}
                      onChange={(e) => {
                        setAnnotateFieldOptionKey(e.target.value);
                      }}
                      aria-label="选择需要返修的字段"
                      data-testid="external-annotate-field-select"
                    >
                      <option value="">整份文稿</option>
                      {visibleAnnotateFields.map(({ optionKey, fd }) => (
                        <option key={optionKey} value={optionKey}>
                          {fd.fieldLabel}
                        </option>
                      ))}
                    </select>
                  )}
                </div>
                <div className="comment-row">
                  <input
                    ref={inputRef}
                    className="comment-input"
                    value={instruction}
                    onChange={(e) => setInstruction(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key !== "Enter" || e.shiftKey || isImeComposing(e)) return;
                      if (busyAction !== null || instruction.trim().length === 0 || !targetFile) return;
                      e.preventDefault();
                      void handleAnnotateSubmit();
                    }}
                    placeholder="输入修改意见…"
                    aria-label="修改意见"
                    data-testid="external-annotate-input"
                  />
                  <button
                    type="button"
                    className="ext-btn-outlined ext-btn-outlined--annotate"
                    disabled={busyAction !== null || instruction.trim().length === 0 || !targetFile}
                    onClick={() => void handleAnnotateSubmit()}
                    title="保存批注并复制修改指令"
                    data-testid="external-annotate-submit"
                  >
                    <MessageSquarePlus size={13} />
                    <span>{busyAction === "annotate" ? "提交中…" : "提修改"}</span>
                  </button>
                </div>
              </div>

              <div className="stage-foot-row" data-testid="external-review-actions">
                <span className="stage-foot-info">
                  {unresolvedFiles.length === batch.files.length
                    ? `${unresolvedFiles.length} 份待处理`
                    : `${unresolvedFiles.length} / ${batch.files.length} 份待处理`}
                </span>
                <div className="stage-foot-actions">
                  {!isCatchall && (
                    <button
                      type="button"
                      className="ext-btn-outlined"
                      disabled={busyAction !== null || unresolvedFiles.length === 0}
                      onClick={() => void handleDismissFiles(undefined, "创作者手动忽略并归档本批")}
                      title="不改动本地文稿，将本批待审项归档为已忽略"
                      data-testid="external-dismiss-btn"
                    >
                      <Archive size={13} />
                      <span>{busyAction === "dismiss" ? "归档中…" : "忽略归档"}</span>
                    </button>
                  )}
                  <button
                    type="button"
                    className="ext-btn-outlined ext-btn-outlined--revert"
                    disabled={busyAction !== null || unresolvedFiles.length === 0}
                    onClick={() => void handleRevertFiles(unresolvedFiles.map((f) => f.relPath))}
                    data-testid="external-batch-revert"
                  >
                    <RotateCcw size={13} />
                    <span>{busyAction === "revert" ? "撤销中…" : "全部撤销"}</span>
                  </button>
                  <button
                    type="button"
                    className="ext-btn-outlined ext-btn-outlined--keep"
                    disabled={busyAction !== null || unresolvedFiles.length === 0}
                    onClick={() => void handleKeepFiles(unresolvedFiles.map((f) => f.relPath))}
                    data-testid="external-batch-keep"
                  >
                    <Check size={13} />
                    <span>{busyAction === "keep" ? "处理中…" : "全部保留"}</span>
                  </button>
                </div>
              </div>
            </>
          ) : isGlobalReadonly && batch.status === "pending" && unresolvedFiles.length > 0 ? (
            <div className="stage-foot-row" data-testid="external-review-readonly-foot">
              <span className="stage-foot-info">只读模式，不可修改</span>
            </div>
          ) : (
            <div className="stage-foot-row">
              <span className="stage-foot-info">本批已处理</span>
            </div>
          )}
        </div>
      </footer>
    </>
  );
}
