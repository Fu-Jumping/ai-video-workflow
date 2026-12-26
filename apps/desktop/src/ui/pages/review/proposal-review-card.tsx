// UI-2B 集中审核中区画布卡：按场次/步骤对象分组呈现、隐藏内部编号与路径、
// 顶部冲突警示 + 「按最新内容重算」、细粒度逐项勾选 + 行内红绿 diff、
// 底部一键「批注并重改」整合与已采用提案安全撤回。
import { GitCompare, PanelRight, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";

import { Checkbox } from "../../components/ui/checkbox.js";
import { buildFieldChanges, FieldDiffView, isTechnicalFingerprintLabel } from "./field-diff.js";
import {
  applySelectedProposal,
  ProposalSelectionStatus,
  useProposalSelection,
  type ProposalConfirmationReceipt,
} from "../../components/workspace/proposal-confirmation.js";
import { FocusTrapDialog } from "../../components/focus-trap-dialog.js";
import { ModalPortal } from "../../components/modal-portal.js";
import { UserText } from "../../components/user-text.js";
import { ApiError, desktopClient } from "../../lib/api-client.js";
import { recordCompletion } from "../../lib/completion-store.js";
import { errorGuidance } from "../../lib/error-guidance.js";
import { useLocale } from "../../lib/i18n.js";
import { isImeComposing } from "../../lib/keyboard-guards.js";
import {
  friendlyObjectLabelFromRelPath,
  friendlyStepNameFromRelPath,
  groupProposalChangesByScene,
  guessPeekTargetFromRelPath,
  reviewPeekClient,
  sanitizeForCreatorView,
  type RebaseProposalResult,
} from "../../lib/review-peek-client.js";
import { getOpenSummary } from "../../lib/session-store.js";
import { useWriteMode } from "../../lib/shell-status.js";
import type {
  ProposalDetail,
  ProposalTargetDiff,
  ProposalVersionCompare,
} from "../../lib/workbench-contracts.js";
import { PROPOSAL_REJECTED_NOTICE } from "../../lib/workbench-contracts.js";
import { shortTime } from "../../lib/task-format.js";

export interface ProposalHandledInfo {
  id: string;
  outcome: "written" | "archived" | "other";
}

function toErrorView(error: ApiError): { code: string; title: string; message: string; advice: string } {
  const guidance = errorGuidance(error.code);
  return { code: error.code, title: guidance.title, message: error.message, advice: guidance.advice };
}

const BLOCKING_DIFF_STATUSES = new Set<ProposalTargetDiff["diffStatus"]>([
  "anchor_not_found",
  "anchor_not_unique",
  "anchor_in_auto_block",
  "new_text_in_auto_block",
  "file-missing",
  "read-failed",
  "path-refused",
]);

function isBlockingDiffStatus(status: ProposalTargetDiff["diffStatus"]): boolean {
  return BLOCKING_DIFF_STATUSES.has(status);
}

function friendlyDiffStatus(diff: ProposalTargetDiff): { label: string; tone: "ok" | "warn" | "danger" } {
  switch (diff.diffStatus) {
    case "ok":
      return { label: "已对齐", tone: "ok" };
    case "anchor_not_found":
      return { label: "原句未匹配", tone: "danger" };
    case "anchor_not_unique":
      return { label: "匹配位置不唯一", tone: "warn" };
    case "anchor_in_auto_block":
    case "new_text_in_auto_block":
      return { label: "涉及自动汇总区", tone: "danger" };
    case "file-missing":
      return { label: "文稿暂不存在", tone: "warn" };
    case "read-failed":
    case "path-refused":
      return { label: "无法读取文稿", tone: "danger" };
    default:
      return { label: "待核对", tone: "warn" };
  }
}

/** 供外层工具条「采用勾选」主按钮读取的勾选态摘要（V5-P1：与原型 ws-toolbar 主按钮联动）。 */
export interface ProposalToolbarState {
  canApply: boolean;
  checkedCount: number;
  totalCount: number;
  conflict: boolean;
  busy: boolean;
}

export interface ProposalReviewCardProps {
  proposalId: string;
  readOnly?: boolean;
  writeModeReadOnly?: boolean;
  allowRollback?: boolean;
  onHandled?: (info: ProposalHandledInfo) => void;
  onIndexOutdated?: () => void;
  onPeekTarget?: (targetKey: string, proposalId?: string) => void;
  onDetailLoaded?: (detail: ProposalDetail) => void;
  /** 递增即触发一次「采用勾选」，由外层 ws-toolbar 的主按钮驱动。 */
  adoptSignal?: number;
  onToolbarState?: (state: ProposalToolbarState) => void;
  showTechFingerprint?: boolean;
}

export function ProposalReviewCard({
  proposalId,
  readOnly = false,
  writeModeReadOnly = false,
  allowRollback = false,
  onHandled,
  onIndexOutdated,
  onPeekTarget,
  onDetailLoaded,
  adoptSignal,
  onToolbarState,
  showTechFingerprint = false,
}: ProposalReviewCardProps) {
  const effectiveLocale = useLocale();
  const globalWriteMode = useWriteMode();
  const isGlobalReadonly = writeModeReadOnly || globalWriteMode === "readonly";
  const effectiveReadOnly = readOnly || isGlobalReadonly;
  const effectiveAllowRollback = allowRollback && !isGlobalReadonly;
  const [detail, setDetail] = useState<ProposalDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(true);
  const [detailError, setDetailError] = useState<{ code: string; title: string; message: string; advice: string } | null>(null);
  const { checked, toggle: rawToggleCheck, replace: rawReplaceSelection } = useProposalSelection(detail);
  const [, setSelectionTick] = useState(0);
  // React 19 中 useSyncExternalStore 在 detail 从 null → data 的首帧用 Passive effect 更新 getSnapshot；
  // 紧接着勾选/全选时补一次局部 tick，确保同帧立即可见新勾选态，不落入被动 effect 尚未刷新的空窗。
  const toggleCheck = (id: string): void => {
    rawToggleCheck(id);
    setSelectionTick((n) => n + 1);
  };
  const replaceSelection = (ids: readonly string[]): void => {
    rawReplaceSelection(ids);
    setSelectionTick((n) => n + 1);
  };
  const [fullMode, setFullMode] = useState(false);
  const [opBusy, setOpBusy] = useState<string | null>(null);
  const [opError, setOpError] = useState<{ code: string; title: string; message: string; advice: string } | null>(null);
  const [opNotice, setOpNotice] = useState<string | null>(null);
  const [applyReceipt, setApplyReceipt] = useState<ProposalConfirmationReceipt | null>(null);
  const [compare, setCompare] = useState<ProposalVersionCompare | null>(null);
  const [compareBusy, setCompareBusy] = useState(false);
  const [rebaseOutcome, setRebaseOutcome] = useState<RebaseProposalResult | null>(null);
  const [commentDraft, setCommentDraft] = useState("");
  const [commentTarget, setCommentTarget] = useState<{ relPath: string; label: string } | null>(null);
  const [wholeConfirm, setWholeConfirm] = useState<{ label: string; ids: string[]; files: number; count: number } | null>(null);
  const [expandedFiles, setExpandedFiles] = useState<Set<string>>(new Set());
  const groupRefs = useRef<Map<string, HTMLElement>>(new Map());
  const opErrorTechnicalRef = useRef<HTMLDetailsElement | null>(null);
  const writeTechnicalRef = useRef<HTMLDetailsElement | null>(null);
  const mountedRef = useRef(true);
  const proposalIdRef = useRef(proposalId);
  proposalIdRef.current = proposalId;
  const loadSeqRef = useRef(0);
  const compareSeqRef = useRef(0);
  const opBusyRef = useRef<string | null>(null);
  const opSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const toggleExpandedFile = useCallback((relPath: string) => {
    setExpandedFiles((prev) => {
      const next = new Set(prev);
      if (next.has(relPath)) next.delete(relPath);
      else next.add(relPath);
      return next;
    });
  }, []);

  const loadDetail = useCallback(async (id: string, background = false): Promise<void> => {
    const seq = ++loadSeqRef.current;
    const startedRoot = getOpenSummary()?.projectRoot ?? null;
    if (!background) setDetailLoading(true);
    setDetailError(null);
    setCompare(null);
    try {
      const data = await desktopClient.proposalDetail(id);
      if (!mountedRef.current || seq !== loadSeqRef.current || (getOpenSummary()?.projectRoot ?? null) !== startedRoot) return;
      setDetail(data);
      onDetailLoaded?.(data);
      const paths = [...new Set(data.targetDiffs.map((d) => d.relPath))];
      setExpandedFiles(new Set(paths));
      setApplyReceipt((current) =>
        current?.proposalId === id && data.record.writeResult?.status === "written" ? null : current,
      );
    } catch (loadError: unknown) {
      if (!mountedRef.current || seq !== loadSeqRef.current || (getOpenSummary()?.projectRoot ?? null) !== startedRoot) return;
      setDetail(null);
      setDetailError(
        loadError instanceof ApiError
          ? toErrorView(loadError)
          : { code: "unexpected-response", title: "加载失败", message: String(loadError), advice: "请重试。" },
      );
    } finally {
      if (mountedRef.current && seq === loadSeqRef.current && (getOpenSummary()?.projectRoot ?? null) === startedRoot) {
        setDetailLoading(false);
      }
    }
  }, [onDetailLoaded]);

  useEffect(() => {
    opSeqRef.current += 1;
    compareSeqRef.current += 1;
    opBusyRef.current = null;
    setOpBusy(null);
    setCompareBusy(false);
    setWholeConfirm(null);
    setRebaseOutcome(null);
    setCommentDraft("");
    setCommentTarget(null);
    setOpError(null);
    setOpNotice(null);
    void loadDetail(proposalId);
  }, [proposalId, loadDetail]);

  const groups = useMemo(() => (detail ? groupProposalChangesByScene(detail) : []), [detail]);

  const visibleChangeIdSet = useMemo(() => {
    if (!detail) return new Set<string>();
    if (showTechFingerprint) return new Set(detail.changes.map((c) => c.changeId));
    const visible = new Set<string>();
    const seenChangeIds = new Set<string>();
    for (const td of detail.targetDiffs) {
      const fileChanges = detail.changes.filter((c) => c.relPath === td.relPath);
      if (fileChanges.length === 0) continue;
      for (const c of fileChanges) seenChangeIds.add(c.changeId);
      const anchors = detail.record.targets
        .filter((t) => t.relPath === td.relPath)
        .map((t) => ({ relPath: t.relPath, oldText: t.anchor.oldText, newText: t.newText }));
      for (const fc of buildFieldChanges(fileChanges, td.entries ?? [], anchors)) {
        if (!isTechnicalFingerprintLabel(fc.label)) {
          visible.add(fc.changeId);
        }
      }
    }
    const unseenByRelPath = new Map<string, typeof detail.changes>();
    for (const c of detail.changes) {
      if (seenChangeIds.has(c.changeId)) continue;
      const bucket = unseenByRelPath.get(c.relPath);
      if (bucket) bucket.push(c);
      else unseenByRelPath.set(c.relPath, [c]);
    }
    for (const [relPath, unseenChanges] of unseenByRelPath) {
      const anchors = detail.record.targets
        .filter((t) => t.relPath === relPath)
        .map((t) => ({ relPath: t.relPath, oldText: t.anchor.oldText, newText: t.newText }));
      for (const fc of buildFieldChanges(unseenChanges, undefined, anchors)) {
        if (!isTechnicalFingerprintLabel(fc.label)) {
          visible.add(fc.changeId);
        }
      }
    }
    return visible;
  }, [detail, showTechFingerprint]);

  const applyNow = async (): Promise<void> => {
    if (effectiveReadOnly || detail === null || opBusyRef.current !== null) return;
    const selectedIds = detail.changes
      .filter((c) => visibleChangeIdSet.has(c.changeId) && checked.has(c.changeId))
      .map((c) => c.changeId);
    if (selectedIds.length === 0) return;
    const startedRoot = getOpenSummary()?.projectRoot ?? null;
    const seq = ++opSeqRef.current;
    const isSameContext = () =>
      mountedRef.current && seq === opSeqRef.current && (getOpenSummary()?.projectRoot ?? null) === startedRoot;
    opBusyRef.current = "apply";
    setOpBusy("apply");
    setOpError(null);
    setOpNotice(null);
    const id = detail.record.id;
    try {
      try {
        const applied = await applySelectedProposal(detail, selectedIds);
        if (!isSameContext()) return;
        const files = applied.writeResult?.files.filter((file) => file.status === "written").length ?? selectedIds.length;
        recordCompletion({ kind: "proposal", id: detail.record.id, ok: true, text: `已写入 ${files} 份` });
        const unapplied = applied.unappliedChangeIds ?? [];
        setApplyReceipt({
          proposalId: detail.record.id,
          version: detail.record.version,
          selectedChangeIds: applied.confirmedChangeIds,
          unappliedChangeIds: unapplied,
        });
        setOpNotice(
          unapplied.length === 0
            ? `已写入 ${files} 处`
            : `已写入 ${files} 处，${unapplied.length} 处未应用`,
        );
        if (applied.status === "archived") {
          onHandled?.({ id, outcome: "written" });
        }
      } catch (applyError: unknown) {
        if (!isSameContext()) return;
        recordCompletion({
          kind: "proposal",
          id: detail.record.id,
          ok: false,
          text: applyError instanceof Error ? applyError.message : "写入未能完成，请重试。",
        });
        setOpError(
          applyError instanceof ApiError
            ? toErrorView(applyError)
            : { code: "unexpected-response", title: "写入失败", message: String(applyError), advice: "请核对磁盘变化或重算基线后重试。" },
        );
      }
      if (!isSameContext()) return;
      await loadDetail(id, true);
      if (!isSameContext()) return;
      onIndexOutdated?.();
    } finally {
      if (seq === opSeqRef.current) {
        opBusyRef.current = null;
        if (mountedRef.current) setOpBusy(null);
      }
    }
  };

  const rejectNow = async (): Promise<void> => {
    if (effectiveReadOnly || detail === null || opBusyRef.current !== null) return;
    const startedRoot = getOpenSummary()?.projectRoot ?? null;
    const seq = ++opSeqRef.current;
    const isSameContext = () =>
      mountedRef.current && seq === opSeqRef.current && (getOpenSummary()?.projectRoot ?? null) === startedRoot;
    opBusyRef.current = "reject";
    setOpBusy("reject");
    setOpError(null);
    const id = detail.record.id;
    try {
      try {
        await desktopClient.rejectProposal(id);
        if (!isSameContext()) return;
        recordCompletion({ kind: "proposal", id: detail.record.id, ok: true, text: "已拒绝该修改建议，正式文稿未修改" });
        setOpNotice(`已拒绝：${PROPOSAL_REJECTED_NOTICE}`);
        onHandled?.({ id, outcome: "archived" });
      } catch (rejectError: unknown) {
        if (!isSameContext()) return;
        setOpError(
          rejectError instanceof ApiError
            ? toErrorView(rejectError)
            : { code: "unexpected-response", title: "拒绝失败", message: String(rejectError), advice: "请重试。" },
        );
      }
      if (!isSameContext()) return;
      await loadDetail(id, true);
      if (!isSameContext()) return;
      onIndexOutdated?.();
    } finally {
      if (seq === opSeqRef.current) {
        opBusyRef.current = null;
        if (mountedRef.current) setOpBusy(null);
      }
    }
  };

  const rebaseNow = async (): Promise<void> => {
    if (effectiveReadOnly || detail === null || opBusyRef.current !== null) return;
    const startedRoot = getOpenSummary()?.projectRoot ?? null;
    const seq = ++opSeqRef.current;
    const isSameContext = () =>
      mountedRef.current && seq === opSeqRef.current && (getOpenSummary()?.projectRoot ?? null) === startedRoot;
    opBusyRef.current = "rebase";
    setOpBusy("rebase");
    setOpError(null);
    setOpNotice(null);
    const id = detail.record.id;
    try {
      const res = await reviewPeekClient.rebaseProposal(id);
      if (!isSameContext()) return;
      setRebaseOutcome(res);
      setOpNotice(res.summary);
      await loadDetail(id, true);
      if (!isSameContext()) return;
      onIndexOutdated?.();
    } catch (rebaseErr: unknown) {
      if (!isSameContext()) return;
      setOpError(
        rebaseErr instanceof ApiError
          ? toErrorView(rebaseErr)
          : { code: "unexpected-response", title: "基线重算失败", message: String(rebaseErr), advice: "请检查最新原文后再试。" },
      );
    } finally {
      if (seq === opSeqRef.current) {
        opBusyRef.current = null;
        if (mountedRef.current) setOpBusy(null);
      }
    }
  };

  /** 一键「批注并重改」：把填写的意见提交并立即触发重算新版本（若输入为空且已有未消耗批注则直接重改）。 */
  const commentAndIterateNow = async (): Promise<void> => {
    if (effectiveReadOnly || detail === null || opBusyRef.current !== null) return;
    const trimmed = commentDraft.trim();
    const existingDiscussion = detail.record.discussion;
    if (trimmed.length === 0 && existingDiscussion.length === 0) return;
    const startedRoot = getOpenSummary()?.projectRoot ?? null;
    const seq = ++opSeqRef.current;
    const isSameContext = () =>
      mountedRef.current && seq === opSeqRef.current && (getOpenSummary()?.projectRoot ?? null) === startedRoot;
    opBusyRef.current = "iterate";
    setOpBusy("iterate");
    setOpError(null);
    setOpNotice(null);
    const id = detail.record.id;
    try {
      if (trimmed.length > 0) {
        await desktopClient.commentProposal(id, trimmed, commentTarget?.relPath);
        if (!isSameContext()) return;
        setCommentDraft("");
        setCommentTarget(null);
      }
      const iterated = await desktopClient.iterateProposal(id);
      if (!isSameContext()) return;
      setRebaseOutcome(null);
      setOpNotice(
        `已生成 v${iterated.version}（重算 ${iterated.revisedRelPaths.length} · 继承 ${iterated.inheritedRelPaths.length}）`,
      );
      await loadDetail(id, true);
      if (!isSameContext()) return;
      onIndexOutdated?.();
      const cmpSeq = ++compareSeqRef.current;
      setCompareBusy(true);
      try {
        const compared = await desktopClient.proposalDetail(id, iterated.version - 1);
        if (isSameContext() && cmpSeq === compareSeqRef.current) {
          setCompare(compared.versionCompare ?? null);
        }
      } catch {
        if (isSameContext() && cmpSeq === compareSeqRef.current) setCompare(null);
      } finally {
        if (isSameContext() && cmpSeq === compareSeqRef.current) setCompareBusy(false);
      }
      if (!isSameContext()) return;
      onHandled?.({ id, outcome: "other" });
    } catch (iterErr: unknown) {
      if (!isSameContext()) return;
      setOpError(
        iterErr instanceof ApiError
          ? toErrorView(iterErr)
          : { code: "unexpected-response", title: "批注并重改失败", message: String(iterErr), advice: "请重试。" },
      );
      await loadDetail(id);
    } finally {
      if (seq === opSeqRef.current) {
        opBusyRef.current = null;
        if (mountedRef.current) setOpBusy(null);
      }
    }
  };

  const rollbackNow = async (): Promise<void> => {
    const currentWriteResult = detail?.record.writeResult;
    if (
      isGlobalReadonly
      || (!effectiveAllowRollback && effectiveReadOnly)
      || detail === null
      || currentWriteResult?.status !== "written"
      || Boolean(currentWriteResult.rolledBack)
      || opBusyRef.current !== null
    ) {
      return;
    }
    const startedRoot = getOpenSummary()?.projectRoot ?? null;
    const seq = ++opSeqRef.current;
    const isSameContext = () =>
      mountedRef.current && seq === opSeqRef.current && (getOpenSummary()?.projectRoot ?? null) === startedRoot;
    opBusyRef.current = "rollback";
    setOpBusy("rollback");
    setOpError(null);
    const id = detail.record.id;
    try {
      try {
        const result = await desktopClient.rollbackProposal(id);
        if (!isSameContext()) return;
        const rolled = result.rolledBack;
        setOpNotice(
          rolled !== null && rolled !== undefined
            ? `已撤回（恢复 ${rolled.files.length} 份）`
            : "已撤回",
        );
      } catch (rollbackError: unknown) {
        if (!isSameContext()) return;
        setOpError(
          rollbackError instanceof ApiError
            ? toErrorView(rollbackError)
            : { code: "unexpected-response", title: "撤回失败", message: String(rollbackError), advice: "文稿后续又被修改过时请核对后手工调整。" },
        );
      }
      if (!isSameContext()) return;
      await loadDetail(id);
      if (!isSameContext()) return;
      onIndexOutdated?.();
    } finally {
      if (seq === opSeqRef.current) {
        opBusyRef.current = null;
        if (mountedRef.current) setOpBusy(null);
      }
    }
  };

  const openCompare = async (): Promise<void> => {
    if (detail === null || compareBusy || detail.record.version <= 1) return;
    const startedRoot = getOpenSummary()?.projectRoot ?? null;
    const startedProposalId = detail.record.id;
    const seq = ++compareSeqRef.current;
    const isSameCompareContext = (): boolean =>
      mountedRef.current
      && seq === compareSeqRef.current
      && (getOpenSummary()?.projectRoot ?? null) === startedRoot
      && proposalIdRef.current === startedProposalId;
    setCompareBusy(true);
    setOpError(null);
    try {
      const compared = await desktopClient.proposalDetail(startedProposalId, detail.record.version - 1);
      if (!isSameCompareContext()) return;
      setCompare(compared.versionCompare ?? null);
      if (compared.versionCompare === undefined) {
        setOpNotice("无上一版快照");
      }
    } catch (compareErr: unknown) {
      if (!isSameCompareContext()) return;
      setOpError(
        compareErr instanceof ApiError
          ? toErrorView(compareErr)
          : { code: "unexpected-response", title: "版本对比失败", message: String(compareErr), advice: "请重试。" },
      );
    } finally {
      if (isSameCompareContext()) setCompareBusy(false);
    }
  };

  // 外层 ws-toolbar「采用勾选」主按钮：只在信号递增时触发一次，避免重复写入。
  const applyRef = useRef(applyNow);
  applyRef.current = applyNow;
  const lastAdoptSignal = useRef(adoptSignal ?? 0);
  useEffect(() => {
    if (adoptSignal === undefined) return;
    if (adoptSignal > lastAdoptSignal.current) {
      lastAdoptSignal.current = adoptSignal;
      if (!effectiveReadOnly) {
        void applyRef.current();
      }
    }
  }, [adoptSignal, effectiveReadOnly]);

  // 把勾选摘要回传给外层工具条（同一提案内状态变化才推送，避免无谓重渲染）。
  const visibleTotalCount = visibleChangeIdSet.size;
  const visibleCheckedCount = useMemo(
    () => (detail ? detail.changes.filter((c) => visibleChangeIdSet.has(c.changeId) && checked.has(c.changeId)).length : 0),
    [detail, visibleChangeIdSet, checked],
  );
  const conflictNow = Boolean(
    detail
    && detail.record.status === "pending"
    && !effectiveReadOnly
    && (detail.record.writeResult?.status === "conflict"
      || detail.record.flags.includes("write-conflict")
      || detail.targetDiffs.some((td) => isBlockingDiffStatus(td.diffStatus))),
  );
  const busyNow = opBusy !== null;
  const toolbarSignature = `${visibleCheckedCount}:${visibleTotalCount}:${conflictNow ? 1 : 0}:${busyNow ? 1 : 0}`;
  const lastToolbarSignature = useRef("");
  useEffect(() => {
    if (!onToolbarState) return;
    if (lastToolbarSignature.current === toolbarSignature) return;
    lastToolbarSignature.current = toolbarSignature;
    onToolbarState({
      canApply: visibleCheckedCount > 0 && visibleTotalCount > 0 && !busyNow && !conflictNow,
      checkedCount: visibleCheckedCount,
      totalCount: visibleTotalCount,
      conflict: conflictNow,
      busy: busyNow,
    });
  }, [toolbarSignature, onToolbarState, visibleCheckedCount, visibleTotalCount, conflictNow, busyNow]);

  if (detailLoading) {
    return (
      <div className="stage-body" data-testid="proposal-review-card-loading">
        <div className="stage-column">
          <p className="ws-muted">加载中…</p>
        </div>
      </div>
    );
  }

  if (detailError !== null || detail === null) {
    return (
      <div className="stage-body" data-testid="proposal-review-card-error">
        <div className="stage-column">
          <div className="diff-card" data-testid="proposal-review-error">
            <div className="diff-card-bar">
              <strong>{detailError?.title ?? "加载失败"}</strong>
              <button type="button" className="btn btn-sm btn-soft" onClick={() => void loadDetail(proposalId)}>
                重试
              </button>
            </div>
            <div className="stage-fields">
              <p className="ws-muted">{detailError?.message ?? "无法读取修改提案详情。"}</p>
            </div>
          </div>
        </div>
      </div>
    );
  }

  const writeResult = detail.record.writeResult;
  const discussion = detail.record.discussion;
  const isPending = detail.record.status === "pending" && !effectiveReadOnly;
  const primaryTarget = detail.targetDiffs[0];
  const primaryPeekTarget = primaryTarget ? guessPeekTargetFromRelPath(primaryTarget.relPath) : "doc:core";
  const stepBadge = primaryTarget ? friendlyStepNameFromRelPath(primaryTarget.relPath) : "文稿修改";
  const displayTitle = sanitizeForCreatorView(detail.record.title ?? detail.record.requirements.newGoal) || "文稿修改建议";
  const hasConflict =
    isPending
    && (writeResult?.status === "conflict"
      || detail.record.flags.includes("write-conflict")
      || detail.targetDiffs.some((td) => isBlockingDiffStatus(td.diffStatus)));
  const canRollback = (!effectiveReadOnly || effectiveAllowRollback) && writeResult?.status === "written" && !writeResult.rolledBack;
  const checkPercent = visibleTotalCount === 0 ? 0 : Math.round((visibleCheckedCount / visibleTotalCount) * 100);

  const banner = ((): ReactNode => {
    if (opError !== null) {
      return (
        <div className="diff-card" data-testid="proposal-review-op-error">
          <div className="diff-card-bar">
            <strong>{opError.title}</strong>
            <div className="flex items-center gap-1.5" data-testid="proposal-op-next">
              {isPending && visibleCheckedCount > 0 && (
                <button type="button" className="btn btn-sm btn-soft" disabled={opBusy !== null} onClick={() => void applyNow()} data-testid="proposal-op-retry">
                  重试
                </button>
              )}
              <button
                type="button"
                className="btn btn-sm btn-ghost"
                onClick={() => {
                  if (opErrorTechnicalRef.current !== null) opErrorTechnicalRef.current.open = true;
                }}
                data-testid="proposal-op-view-technical"
              >
                技术明细
              </button>
            </div>
          </div>
          <div className="stage-fields">
            <p className="ws-muted">{sanitizeForCreatorView(opError.message)}</p>
            <p className="ws-subtle">做法：{opError.advice}</p>
            <details className="ws-subtle" data-testid="proposal-op-technical" ref={opErrorTechnicalRef}>
              <summary className="cursor-pointer">技术明细</summary>
              <p>错误码：{opError.code}</p>
              <p>原始信息：{opError.message}</p>
            </details>
          </div>
        </div>
      );
    }
    if (opNotice !== null) {
      return (
        <div className="diff-card" data-testid="proposal-review-op-notice">
          <div className="diff-card-bar">
            <span>{sanitizeForCreatorView(opNotice)}</span>
            <button
              type="button"
              className="btn btn-icon-sm"
              aria-label="关闭提示"
              onClick={() => {
                setOpError(null);
                setOpNotice(null);
              }}
            >
              <X size={13} aria-hidden />
            </button>
          </div>
        </div>
      );
    }
    return null;
  })();

  return (
    <>
      <header className="stage-head">
        <div className="stage-head-inner">
          <div className="stage-head-left">
            <div className="stage-title-row">
              <UserText as="h1" className="stage-title" data-testid="proposal-review-title" title={displayTitle}>
                {displayTitle}
              </UserText>
              <span className="stage-version">第 {detail.record.version} 版</span>
              {detail.record.flags.includes("rebased") && <span className="stage-chosen">已重算</span>}
              {detail.record.status === "stale" && <span className="stage-chosen stage-chosen--reject">已过期</span>}
              {detail.record.status === "archived" && (
                <span className={`stage-chosen${writeResult?.status === "written" && !writeResult.rolledBack ? "" : " stage-chosen--reject"}`}>
                  {writeResult?.status === "written" ? (writeResult.rolledBack ? "已撤回" : "已采用") : "已处理"}
                </span>
              )}
            </div>
          </div>
          <div className="stage-head-right">
            <div className="seg-control" role="tablist" aria-label="阅读模式">
              <button
                type="button"
                className="seg-btn"
                role="tab"
                aria-selected={!fullMode}
                onClick={() => setFullMode(false)}
                data-testid="review-diff-only-mode"
              >
                改动
              </button>
              <button
                type="button"
                className="seg-btn"
                role="tab"
                aria-selected={fullMode}
                onClick={() => setFullMode(true)}
                data-testid="review-diff-mode"
              >
                全文
              </button>
            </div>
            {onPeekTarget && (
              <button
                type="button"
                className="icon-btn icon-btn--sm"
                title="在右栏查看当前原文"
                aria-label="原内容速览"
                data-testid="review-peek-open-primary"
                onClick={() => onPeekTarget(primaryPeekTarget, detail.record.id)}
              >
                <PanelRight size={13} aria-hidden />
              </button>
            )}
            {detail.record.version > 1 && (
              <button
                type="button"
                className="icon-btn icon-btn--sm"
                title="与上一版对比"
                aria-label="与上一版对比"
                disabled={compareBusy || compare !== null}
                data-testid="review-compare-toggle"
                onClick={() => void openCompare()}
              >
                <GitCompare size={13} aria-hidden />
              </button>
            )}
            {canRollback && (
              <button
                type="button"
                className="btn btn-sm btn-danger-soft"
                disabled={opBusy !== null}
                title="撤回已写入的修改"
                data-testid="review-rollback"
                onClick={() => void rollbackNow()}
              >
                撤回
              </button>
            )}
          </div>
        </div>
      </header>

      <div className="stage-body" data-testid="proposal-review-card">
        <div className="stage-column">
          <div className="stage-loc stage-loc--body" data-testid="review-stage-loc">
            <span className="loc-chip">{stepBadge}</span>
            {[...new Set(detail.targetDiffs.map((td) => friendlyObjectLabelFromRelPath(td.relPath)))].map((label) => (
              <span key={label} className="loc-chip loc-chip--scene">
                {label}
              </span>
            ))}
          </div>
          {hasConflict && (() => {
            const hasReadOrPathError = detail.targetDiffs.some(
              (td) => td.diffStatus === "read-failed" || td.diffStatus === "path-refused",
            );
            const hasAutoBlock = detail.targetDiffs.some(
              (td) => td.diffStatus === "anchor_in_auto_block" || td.diffStatus === "new_text_in_auto_block",
            );
            const bannerTitle = hasReadOrPathError
              ? "无法读取文稿"
              : hasAutoBlock
                ? "涉及自动汇总区"
                : "原文已更新";
            const bannerDesc = hasReadOrPathError
              ? "部分目标文稿无法安全读取或路径受限，已暂停写入，请核对后重算对齐"
              : hasAutoBlock
                ? "改动涉及自动汇总区块，直接写入可能破坏自动生成内容，建议重算对齐"
                : "直接写入可能覆盖本地修改，建议重算对齐";
            return (
              <div className="diff-card" data-testid="proposal-conflict-banner">
                <div className="diff-card-bar">
                  <div className="conflict-banner-left">
                    <strong>{bannerTitle}</strong>
                    <span className="ws-subtle">{bannerDesc}</span>
                  </div>
                  <button
                    type="button"
                    className="btn btn-sm btn-soft"
                    disabled={opBusy !== null}
                    onClick={() => void rebaseNow()}
                    data-testid="proposal-rebase-btn"
                  >
                    {opBusy === "rebase" ? "重算中…" : "重算对齐"}
                  </button>
                </div>
              </div>
            );
          })()}

          {rebaseOutcome !== null && (
            <div
              className="diff-card"
              data-testid="proposal-rebase-result"
            >
              <div className="diff-card-bar">
                <span>{sanitizeForCreatorView(rebaseOutcome.summary)}</span>
                <span className={`op-badge ${rebaseOutcome.rebasedStatus === "partial-conflict" || rebaseOutcome.rebasedStatus === "manual-review-required" ? "op-badge--delete" : "op-badge--add"}`}>
                  {rebaseOutcome.rebasedStatus === "clean" || rebaseOutcome.rebasedStatus === "already-up-to-date" ? "已对齐" : "需人工核对"}
                </span>
              </div>
              {rebaseOutcome.targets.some((t) => t.status === "manual-conflict" || t.status === "missing-file") && (
                <div className="stage-fields">
                  {rebaseOutcome.targets
                    .filter((t) => t.status === "manual-conflict" || t.status === "missing-file")
                    .map((t) => (
                      <p key={t.relPath} className="ws-muted">
                        · <strong>{sanitizeForCreatorView(t.displayLabel)}</strong>：{sanitizeForCreatorView(t.reason)}
                      </p>
                    ))}
                </div>
              )}
            </div>
          )}

          {banner}

          {detail.record.staleReason && (
            <div className="diff-card" data-testid="proposal-stale-notice">
              <div className="diff-card-bar">
                <span>该建议已失效：{sanitizeForCreatorView(detail.record.staleReason)}</span>
              </div>
            </div>
          )}

          {writeResult !== null && (
            <div className="diff-card" data-testid="proposal-write-result" data-status={writeResult.status}>
              <div className="diff-card-bar">
                <div className="conflict-banner-left">
                  <strong>
                    {writeResult.status === "written"
                      ? writeResult.rolledBack
                        ? "已撤回"
                        : "已写入"
                      : writeResult.status === "conflict"
                        ? "写入冲突，未覆盖文件"
                        : "写入失败"}
                  </strong>
                  <span className="ws-subtle" data-testid="proposal-write-summary">
                    {writeResult.status === "written"
                      ? writeResult.rolledBack
                        ? `已撤回（恢复 ${writeResult.rolledBack.files.length} 份）`
                        : `已写入 ${writeResult.files.filter((file) => file.status === "written").length} 份，${(applyReceipt?.unappliedChangeIds ?? detail.unappliedChangeIds ?? []).length} 处未应用`
                      : writeResult.status === "conflict"
                        ? "未改动原文，请重算或核对后再试"
                        : "未改动原文，详情见技术明细"}
                  </span>
                </div>
                <div className="flex items-center gap-1.5">
                  {writeResult.status === "written" && canRollback && (
                    <button
                      type="button"
                      className="btn btn-sm btn-danger-soft"
                      onClick={() => void rollbackNow()}
                      disabled={opBusy !== null}
                      title="撤回已写入的修改"
                      data-testid="proposal-rollback"
                    >
                      {opBusy === "rollback" ? "撤回中…" : "撤回"}
                    </button>
                  )}
                  {writeResult.status !== "written" && isPending && visibleCheckedCount > 0 && (
                    <button
                      type="button"
                      className="btn btn-sm btn-soft"
                      disabled={opBusy !== null}
                      onClick={() => void applyNow()}
                      data-testid="proposal-write-retry"
                    >
                      重试
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn btn-sm btn-ghost"
                    onClick={() => {
                      if (writeTechnicalRef.current !== null) writeTechnicalRef.current.open = true;
                    }}
                    data-testid="proposal-write-view-technical"
                  >
                    技术明细
                  </button>
                </div>
              </div>
              <div className="stage-fields">
                {writeResult.rolledBack && <span className="op-badge op-badge--delete">已撤回</span>}
                <details className="ws-subtle" data-testid="proposal-write-technical" ref={writeTechnicalRef}>
                  <summary className="cursor-pointer">技术明细</summary>
                  <p data-testid="proposal-write-technical-receipt">
                    回执：v{detail.record.version} · {shortTime(writeResult.at, effectiveLocale)} · {writeResult.mode} · {writeResult.status}
                  </p>
                  {(applyReceipt?.unappliedChangeIds ?? detail.unappliedChangeIds ?? []).length > 0 && (
                    <p data-testid="proposal-write-technical-unapplied">
                      未应用改动：{(applyReceipt?.unappliedChangeIds ?? detail.unappliedChangeIds ?? []).join("、")}
                    </p>
                  )}
                  {writeResult.files.map((file) => (
                    <p key={file.relPath}>
                      {friendlyObjectLabelFromRelPath(file.relPath)}（{file.status}）
                      {file.reason ? `：${sanitizeForCreatorView(file.reason)}` : ""}
                    </p>
                  ))}
                </details>
              </div>
            </div>
          )}

          {compare !== null && (
            <div className="diff-card" data-testid="proposal-compare">
              <div className="diff-card-bar">
                <strong>
                  版本对比（v{compare.from} → v{compare.to}）
                </strong>
                <button type="button" className="btn btn-sm btn-ghost" onClick={() => setCompare(null)}>
                  关闭
                </button>
              </div>
              <div className="stage-fields">
                {compare.targets.filter((t) => t.change !== "unchanged").length === 0 ? (
                  <p className="ws-muted">两版一致</p>
                ) : (
                  compare.targets
                    .filter((t) => t.change !== "unchanged")
                    .map((t) => (
                      <div key={t.relPath} data-testid="proposal-compare-entry">
                        <div className="diff-card-label">
                          <span>{friendlyObjectLabelFromRelPath(t.relPath)}</span>
                          <span className="op-badge">
                            {t.change === "added" ? "新增" : t.change === "removed" ? "移除" : "重算"}
                          </span>
                        </div>
                        {t.entries && t.entries.length > 0 && (
                          <FieldDiffView entries={t.entries} showTechFingerprint={showTechFingerprint} />
                        )}
                      </div>
                    ))
                )}
              </div>
            </div>
          )}

          {groups.length > 1 && (
            <div className="mass-nav-bar" data-testid="proposal-scene-jumps">
              <div className="mass-nav-jumps">
                {groups.map((grp) => (
                  <button
                    key={grp.groupKey}
                    type="button"
                    className="mass-jump-chip"
                    onClick={() => {
                      groupRefs.current.get(grp.groupKey)?.scrollIntoView?.({ behavior: "smooth", block: "start" });
                      onPeekTarget?.(grp.targetKey, detail.record.id);
                    }}
                  >
                    <span className="mass-jump-num">{grp.relPaths.length}</span>
                    <span>{grp.groupLabel}</span>
                  </button>
                ))}
              </div>
            </div>
          )}

          {groups.map((grp) => {
            const groupDiffs = grp.relPaths
              .map((relPath) => detail.targetDiffs.find((td) => td.relPath === relPath))
              .filter((d): d is ProposalTargetDiff => d !== undefined);
            const groupChangeIds = detail.changes
              .filter((c) => grp.relPaths.includes(c.relPath) && visibleChangeIdSet.has(c.changeId))
              .map((c) => c.changeId);
            const allGroupChecked = groupChangeIds.length > 0 && groupChangeIds.every((id) => checked.has(id));
            return (
              <section
                key={grp.groupKey}
                ref={(el) => {
                  if (el) groupRefs.current.set(grp.groupKey, el);
                  else groupRefs.current.delete(grp.groupKey);
                }}
                className="diff-card"
                data-testid="proposal-group"
                data-group-key={grp.groupKey}
              >
                <div className="diff-card-bar">
                  <div className="flex flex-wrap items-center gap-2">
                    <strong>{grp.groupLabel}</strong>
                    <span className="ws-subtle">
                      {grp.relPaths.length > 1
                        ? `${grp.relPaths.length} 对象 · ${groupChangeIds.length} 处`
                        : `${groupChangeIds.length} 处`}
                    </span>
                  </div>
                  <div className="flex items-center gap-1.5">
                    {onPeekTarget && (
                      <button
                        type="button"
                        className="btn btn-sm btn-ghost"
                        onClick={() => onPeekTarget(grp.targetKey, detail.record.id)}
                        data-testid={`review-group-peek-${grp.groupKey}`}
                      >
                        原内容
                      </button>
                    )}
                    {isPending && groupChangeIds.length > 0 && (
                      <button
                        type="button"
                        className="btn btn-sm btn-ghost"
                        data-testid="review-group-toggle"
                        onClick={() => {
                          const next = new Set(checked);
                          if (allGroupChecked) for (const cid of groupChangeIds) next.delete(cid);
                          else for (const cid of groupChangeIds) next.add(cid);
                          replaceSelection([...next]);
                        }}
                      >
                        {allGroupChecked ? "取消本组" : "全选本组"}
                      </button>
                    )}
                  </div>
                </div>

                {groupDiffs.map((diff) => {
                  const objLabel = friendlyObjectLabelFromRelPath(diff.relPath);
                  const stepLabel = friendlyStepNameFromRelPath(diff.relPath);
                  const statusMeta = friendlyDiffStatus(diff);
                  const fileChanges = detail.changes.filter((c) => c.relPath === diff.relPath);
                  const visibleFileChanges = fileChanges.filter((c) => visibleChangeIdSet.has(c.changeId));
                  const fileChecked = visibleFileChanges.filter((c) => checked.has(c.changeId)).length;
                  const targetRec = detail.record.targets.find((t) => t.relPath === diff.relPath);
                  return (
                    <div
                      key={diff.relPath}
                      className="diff-block-wrap"
                      data-testid="proposal-change-file"
                      data-expanded="true"
                    >
                      <div className="diff-card-bar">
                        <div className="diff-card-label">
                          <UserText as="span" className="obj-main-title">{objLabel}</UserText>
                          <span className="loc-chips">
                            <span className="loc-chip">{stepLabel}</span>
                          </span>
                          <span
                            className={`op-badge ${statusMeta.tone === "ok" ? "op-badge--add" : statusMeta.tone === "danger" ? "op-badge--delete" : "op-badge--reorder"}`}
                            title={statusMeta.label}
                          >
                            {statusMeta.tone === "ok" ? "\u2713" : statusMeta.tone === "danger" ? "!" : "?"}
                          </span>
                          {isPending && (
                            <button
                              type="button"
                              className="btn btn-sm btn-ghost"
                              onClick={() => setCommentTarget({ relPath: diff.relPath, label: objLabel })}
                              data-testid="review-file-comment"
                            >
                              提意见
                            </button>
                          )}
                        </div>
                        <div className="scene-tree-bar-right">
                          {onPeekTarget && (
                            <button
                              type="button"
                              className="peek-btn"
                              title="在右侧速览该对象的当前已存档内容"
                              onClick={() => onPeekTarget(guessPeekTargetFromRelPath(diff.relPath), detail.record.id)}
                            >
                              <span>原内容</span>
                            </button>
                          )}
                          {visibleFileChanges.length > 0 && (
                            <span className="diff-card-count" title={`本对象已勾选 ${fileChecked} / ${visibleFileChanges.length} 处改动`}>
                              {fileChecked} / {visibleFileChanges.length}
                            </span>
                          )}
                        </div>
                      </div>

                      {targetRec?.reason && (
                        <p className="ws-muted diff-card-reason">缘由：<UserText>{sanitizeForCreatorView(targetRec.reason)}</UserText></p>
                      )}

                      {diff.message && <p className="ws-muted diff-card-reason">{sanitizeForCreatorView(diff.message)}</p>}

                      <FieldDiffView
                        changes={fileChanges}
                        checked={checked}
                        onToggle={effectiveReadOnly ? undefined : toggleCheck}
                        readOnly={!isPending}
                        fullMode={fullMode}
                        showTechFingerprint={showTechFingerprint}
                        entries={diff.entries ?? []}
                        anchors={detail.record.targets
                          .filter((t) => t.relPath === diff.relPath)
                          .map((t) => ({ relPath: t.relPath, oldText: t.anchor.oldText, newText: t.newText }))}
                      />
                    </div>
                  );
                })}
              </section>
            );
          })}

          {(detail.record.requirements.original.length > 0 || detail.record.requirements.conflicts.length > 0) && (
            <details className="diff-card" data-testid="proposal-technical-details">
              <summary className="diff-card-bar cursor-pointer">
                修改依据（{detail.record.requirements.original.length} 条原意 · {detail.record.requirements.conflicts.length} 项留意）
              </summary>
              <div className="stage-fields ws-subtle">
                {detail.record.requirements.original.map((item, idx) => (
                  <p key={idx}>· 原意：<UserText>{sanitizeForCreatorView(item)}</UserText></p>
                ))}
                {detail.record.requirements.candidateKeeps.map((keep, idx) => (
                  <p key={`keep-${idx}`}>· 保持不变：<UserText>{sanitizeForCreatorView(keep)}</UserText></p>
                ))}
                {detail.record.requirements.conflicts.map((conf, idx) => (
                  <p key={`conf-${idx}`}>· 需留意：<UserText>{sanitizeForCreatorView(conf.description)}</UserText></p>
                ))}
                <p>提案标识：<UserText>{detail.record.id}</UserText> · 版本 v{detail.record.version}</p>
                {detail.targetDiffs.map((td) => (
                  <p key={td.relPath}>目标文档：<UserText>{td.relPath}</UserText>（{td.diffStatus}）</p>
                ))}
              </div>
            </details>
          )}

          {wholeConfirm && (
            <ModalPortal>
              <div
                className="wb-modal-backdrop"
                onMouseDown={(event) => {
                  if (event.target === event.currentTarget) setWholeConfirm(null);
                }}
                role="presentation"
              >
                <FocusTrapDialog label="替换所选" onClose={() => setWholeConfirm(null)} className="wb-dialog">
                  <div className="wb-dialog-head">
                    <h2 className="wb-dialog-title">替换所选</h2>
                  </div>
                  <div className="wb-dialog-body">
                    <p>
                      {wholeConfirm.label}，v{detail.record.version}，{wholeConfirm.files} 个文件、{wholeConfirm.count} 处改动。
                      将替换该范围内已有选择，范围外保留。
                    </p>
                  </div>
                  <div className="wb-dialog-foot">
                    <button
                      type="button"
                      className="btn btn-sm btn-primary"
                      onClick={() => {
                        replaceSelection(wholeConfirm.ids);
                        setWholeConfirm(null);
                      }}
                    >
                      确认替换
                    </button>
                    <button type="button" className="btn btn-sm btn-soft" onClick={() => setWholeConfirm(null)}>
                      取消
                    </button>
                  </div>
                </FocusTrapDialog>
              </div>
            </ModalPortal>
          )}
        </div>
      </div>

      <footer className="stage-foot" data-testid="review-stage-foot">
        <div className="stage-foot-inner">
          {discussion.length > 0 && (
            <ul className="discussion-box" data-testid="review-discussion">
              {discussion.map((entry, index) => (
                <li key={index} className="discussion-item">
                  <span className="discussion-time">{shortTime(entry.at, effectiveLocale)}</span>
                  {entry.targetRelPath && <UserText as="span" className="ctx-tag">{friendlyObjectLabelFromRelPath(entry.targetRelPath)}</UserText>}
                  <UserText>{sanitizeForCreatorView(entry.text)}</UserText>
                </li>
              ))}
            </ul>
          )}

          {!writeResult?.rolledBack && ((applyReceipt?.proposalId === detail.record.id && applyReceipt.version === detail.record.version) || writeResult?.status === "written") && (
            <p className="ws-subtle" data-testid="proposal-applied">
              已应用{" "}
              {applyReceipt?.proposalId === detail.record.id && applyReceipt.version === detail.record.version
                ? applyReceipt.selectedChangeIds.length
                : writeResult?.autoApplied === true
                  ? detail.changes.length
                  : detail.selection.version === detail.record.version
                    ? detail.selection.changeIds.filter((id) => detail.changes.some((change) => change.changeId === id)).length
                    : 0}{" "}
              处
            </p>
          )}

          <ProposalSelectionStatus detail={detail} />

          {isPending && (
            <>
              <div className="comment-drawer" data-testid="review-comment-drawer">
                {commentTarget !== null && (
                  <div className="stage-foot-row">
                    <span className="stage-foot-info">
                      针对：{commentTarget.label}
                      <button type="button" className="btn btn-sm btn-ghost" onClick={() => setCommentTarget(null)}>
                        整份
                      </button>
                    </span>
                  </div>
                )}
                <div className="comment-row">
                  <input
                    className="comment-input"
                    value={commentDraft}
                    onChange={(e) => setCommentDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key !== "Enter" || e.shiftKey || isImeComposing(e)) return;
                      if (opBusy !== null || (commentDraft.trim().length === 0 && discussion.length === 0)) return;
                      e.preventDefault();
                      void commentAndIterateNow();
                    }}
                    placeholder={commentTarget === null ? "输入修改意见…" : `针对「${commentTarget.label}」提意见…`}
                    aria-label="修改意见"
                    data-testid="review-comment-input"
                  />
                </div>
              </div>

              <div className="stage-foot-row" data-testid="review-actions">
                <span className="stage-foot-info">
                  <span className="check-meter" aria-hidden="true">
                    <span className="check-meter__fill" style={{ width: `${checkPercent}%` }} />
                  </span>
                  <span>
                    已选 {visibleCheckedCount} / {visibleTotalCount}
                  </span>
                  {visibleTotalCount > 0 && (
                    <button
                      type="button"
                      className="btn btn-sm btn-ghost"
                      data-testid="review-whole-select"
                      onClick={() => {
                        const visibleChanges = detail.changes.filter((c) => visibleChangeIdSet.has(c.changeId));
                        const filePaths = [...new Set(visibleChanges.map((c) => c.relPath))];
                        setWholeConfirm({
                          label: displayTitle,
                          ids: visibleChanges.map((c) => c.changeId),
                          files: filePaths.length,
                          count: visibleChanges.length,
                        });
                      }}
                    >
                      全选提案
                    </button>
                  )}
                </span>
                <div className="stage-foot-actions">
                  <button
                    type="button"
                    className="btn btn-sm btn-danger-soft"
                    disabled={opBusy !== null}
                    onClick={() => void rejectNow()}
                    data-testid="review-reject"
                  >
                    {opBusy === "reject" ? "处理中…" : "拒绝"}
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm btn-soft"
                    disabled={opBusy !== null || (commentDraft.trim().length === 0 && discussion.length === 0)}
                    onClick={() => void commentAndIterateNow()}
                    data-testid="review-comment-iterate-btn"
                  >
                    {opBusy === "iterate" ? "重改中…" : "批注"}
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm btn-confirm"
                    disabled={opBusy !== null || visibleCheckedCount === 0 || hasConflict}
                    onClick={() => void applyNow()}
                    title={hasConflict ? "存在冲突，请先按最新内容重算基线" : "采用勾选的改动"}
                    data-testid="review-apply"
                  >
                    {opBusy === "apply" ? "写入中…" : "采用"}
                  </button>
                </div>
              </div>
            </>
          )}

          {!isPending && (
            <div className="stage-foot-row">
              <span className="stage-foot-info">
                {isGlobalReadonly && detail.record.status === "pending"
                  ? "只读模式，不可修改"
                  : canRollback
                    ? "已采用，可撤回"
                    : writeResult?.rolledBack
                      ? "已撤回"
                      : "已处理"}
              </span>
            </div>
          )}

          {((applyReceipt?.proposalId === detail.record.id && applyReceipt.version === detail.record.version) || (detail.unappliedChangeIds?.length ?? 0) > 0) && (
            <p className="ws-subtle" data-testid="proposal-unapplied">
              {(applyReceipt?.proposalId === detail.record.id && applyReceipt.version === detail.record.version
                ? applyReceipt.unappliedChangeIds.length
                : detail.unappliedChangeIds?.length ?? 0)}{" "}
              处未应用，如需采用请另起提案
            </p>
          )}
        </div>
      </footer>
    </>
  );
}
