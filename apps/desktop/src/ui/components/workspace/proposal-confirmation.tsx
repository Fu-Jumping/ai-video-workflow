import { useEffect, useState, useSyncExternalStore } from "react";
import { desktopClient } from "../../lib/api-client.js";
import { getOpenSummary } from "../../lib/session-store.js";
import { groupTargetsByShot } from "../../lib/proposal-grouping.js";
import type { ProposalDetail } from "../../lib/workbench-contracts.js";
import { Button } from "../ui/button.js";
import { recordCompletion } from "../../lib/completion-store.js";
import { Checkbox } from "../ui/checkbox.js";
import { FocusTrapDialog } from "../focus-trap-dialog.js";

import { currentProposalSelection, getSelectionSnapshot, readSelection, replaceProposalSelection, resetProposalSelections, saveProposalSelection, subscribeSelections } from "./proposal-selection-store.js";
export { currentProposalSelection, resetProposalSelections };
export interface ProposalConfirmationReceipt {
  proposalId: string;
  version: number;
  selectedChangeIds: readonly string[];
  unappliedChangeIds: readonly string[];
}
export function useProposalSelection(detail: ProposalDetail | null) {
  const state = useSyncExternalStore(subscribeSelections, () => detail ? getSelectionSnapshot(detail) : null);
  useEffect(() => {
    if (detail) readSelection(detail);
  }, [detail]);
  const replace = (ids: readonly string[]): void => { if (detail) replaceProposalSelection(detail, ids); };
  const toggle = (id: string): void => { const ids = new Set(state?.ids ?? []); if (ids.has(id)) ids.delete(id); else ids.add(id); replace([...ids]); };
  return { checked: state?.ids ?? new Set<string>(), replace, toggle };
}
/**
 * 细选保存状态：统一用词（确认 / 写入 / 待审核），
 * 出错时先给下一步，原始错误收进折叠的「技术明细」，不进主视图。
 */
export function ProposalSelectionStatus({ detail }: { detail: ProposalDetail }) {
  const state = useSyncExternalStore(subscribeSelections, () => getSelectionSnapshot(detail));
  useEffect(() => {
    readSelection(detail);
  }, [detail]);
  if (detail.record.status !== "pending") return null;
  const error = state.error;
  return <>
    <p className="text-body-sm" role={error ? "alert" : "status"}>
      {error ? <>选择未保存，请重试。<Button size="sm" variant="outline" onClick={() => void saveProposalSelection(detail).catch(() => undefined)}>重试保存</Button></> : state.saving || state.revision !== state.savedRevision ? "保存中…" : state.revision > 0 || detail.record.selection ? "已保存选择，未改原文" : "勾选要采用的改动"}
      {detail.record.version > 1 && <span> · v{detail.record.version}，请复核</span>}
    </p>
    {error !== null && <details className="text-body-sm" data-testid="proposal-selection-error-detail">
      <summary>技术明细</summary>
      <p className="break-all">{error}</p>
    </details>}
  </>;
}

/** 唯一确认业务：实际 changeId → 当前版本确认 → 使用服务令牌写入。 */
export async function applySelectedProposal(detail: ProposalDetail, changeIds: readonly string[]) {
  if (changeIds.length === 0) throw new Error("请先选择改动");
  await saveProposalSelection(detail);
  const confirmation = await desktopClient.confirmProposal(detail.record.id, { version: detail.record.version, changeIds: [...changeIds] });
  if (!confirmation.selectionToken) throw new Error("请刷新提案后重试");
  const projectRoot = getOpenSummary()?.projectRoot;
  const result = await desktopClient.applyProposal(detail.record.id, { version: detail.record.version, selectionToken: confirmation.selectionToken });
  if (result.writeResult?.status === "written") recordCompletion({ kind: "proposal", id: detail.record.id, ok: true, text: `已写入 ${result.writeResult.files.filter((file) => file.status === "written").length} 份，${result.unappliedChangeIds?.length ?? 0} 处未应用` }, projectRoot);
  return { ...result, confirmedChangeIds: confirmation.changeIds };
}

/** 两处 UI 共用：在真实连续上下文中逐处选择，整份动作先说明范围再明确替换；支持 1–2 展开 / 3+ 折叠双向联动、stale 与 3 路冲突展示。 */
export function ProposalConfirmation({
  detail,
  checked,
  onToggle,
  onReplace,
  readOnly = false,
  receipt = null,
  expandedFiles,
  onToggleFileExpand,
}: {
  detail: ProposalDetail;
  checked: ReadonlySet<string>;
  onToggle: (id: string) => void;
  onReplace: (ids: readonly string[]) => void;
  readOnly?: boolean;
  receipt?: ProposalConfirmationReceipt | null;
  expandedFiles?: ReadonlySet<string>;
  onToggleFileExpand?: (relPath: string) => void;
}) {
  const [whole, setWhole] = useState<{ label: string; ids: string[]; files: number; count: number } | null>(null);
  const changes = detail.changes;
  const currentReceipt = receipt?.proposalId === detail.record.id && receipt.version === detail.record.version ? receipt : null;
  const filePaths = [...new Set(changes.map((change) => change.relPath))];
  const fileKey = filePaths.join("\0");
  const [localExpanded, setLocalExpanded] = useState<ReadonlySet<string>>(() =>
    new Set(filePaths.length <= 2 ? filePaths : filePaths.slice(0, 1)),
  );
  useEffect(() => {
    setLocalExpanded(new Set(filePaths.length <= 2 ? filePaths : filePaths.slice(0, 1)));
  }, [detail.record.id, fileKey]);
  useEffect(() => {
    setWhole(null);
  }, [detail.record.id, detail.record.version]);
  const activeExpanded = expandedFiles ?? localExpanded;
  const toggleFile = (relPath: string): void => {
    if (onToggleFileExpand) {
      onToggleFileExpand(relPath);
      return;
    }
    setLocalExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(relPath)) next.delete(relPath);
      else next.add(relPath);
      return next;
    });
  };
  const chooseScope = (label: string, paths: readonly string[]): void => {
    const inside = changes.filter((change) => paths.includes(change.relPath));
    const outside = changes.filter((change) => !paths.includes(change.relPath) && checked.has(change.changeId));
    setWhole({ label, ids: [...outside, ...inside].map((change) => change.changeId), files: paths.length, count: inside.length });
  };
  const staleRecord = detail.record as { status?: string; staleReason?: string };
  const isStale = staleRecord.status === "stale";
  const conflictFiles = [
    ...new Set([
      ...(detail.record.writeResult?.files.filter((f) => f.status === "conflict").map((f) => f.relPath) ?? []),
      ...detail.targetDiffs.filter((d) => d.diffStatus !== "ok" && d.diffStatus !== "file-missing").map((d) => d.relPath),
    ]),
  ];
  return <section className="space-y-3" data-testid="proposal-confirmation">
    {isStale && (
      <div className="rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-body-sm" data-testid="proposal-stale-notice" role="status">
        {staleRecord.staleReason ?? "原文已变动，提案已过期"}
      </div>
    )}
    {conflictFiles.length > 0 && (
      <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-body-sm space-y-1" data-testid="proposal-three-way-conflict" role="alert">
        <p className="font-medium">内容冲突</p>
        {conflictFiles.map((relPath) => (
          <p key={relPath} className="text-ink-secondary">
            {relPath}：原文已变动，请核对后再修改
          </p>
        ))}
      </div>
    )}
    {!readOnly && !isStale && <ProposalSelectionStatus detail={detail} />}
    {!readOnly && !isStale && <div className="flex flex-wrap gap-2"><Button size="sm" variant="outline" onClick={() => chooseScope(`提案 ${detail.record.id}`, filePaths)}>全选提案</Button>
      {groupTargetsByShot(detail.targetDiffs, getOpenSummary()).map((group) => {
        const paths = group.diffs.map((diff) => diff.relPath);
        const ids = changes.filter((change) => paths.includes(change.relPath)).map((change) => change.changeId);
        const all = ids.length > 0 && ids.every((id) => checked.has(id));
        return <Button key={group.key} size="sm" variant="outline" data-testid={`proposal-group-check-${group.key}`} onClick={() => all ? onReplace([...checked].filter((id) => !ids.includes(id))) : chooseScope(`镜头组 ${group.label}（提案 ${detail.record.id}）`, paths)}>{all ? "取消本组" : "全选本组"} · {group.label}</Button>;
      })}
    </div>}
    {whole && <FocusTrapDialog label="替换所选" onClose={() => setWhole(null)} className="border rounded-md p-3">
      <p>{whole.label}，v{detail.record.version}，{whole.files} 个文件、{whole.count} 处改动。将替换该范围内已有选择，范围外保留。</p>
      <div className="flex gap-2 mt-2"><Button size="sm" onClick={() => { onReplace(whole.ids); setWhole(null); }}>确认替换</Button><Button size="sm" variant="outline" onClick={() => setWhole(null)}>取消</Button></div>
    </FocusTrapDialog>}
    {filePaths.map((path) => {
      const fileChanges = changes.filter((change) => change.relPath === path).sort((left, right) => left.beforeStart - right.beforeStart);
      const target = detail.record.targets.find((item) => item.relPath === path);
      const anchor = target?.anchor.oldText ?? "";
      const context = [];
      let cursor = 0;
      for (const [index, change] of fileChanges.entries()) {
        if (change.beforeStart > cursor) context.push(<span key={`before-${change.changeId}`} data-testid="proposal-unchanged-context">{anchor.slice(cursor, change.beforeStart)}</span>);
        context.push(<span key={change.changeId} data-testid="proposal-change" className="proposal-inline-change">
          <label className="proposal-inline-choice">
            {!readOnly && !isStale && <Checkbox checked={checked.has(change.changeId)} onChange={() => onToggle(change.changeId)} aria-label={`选择 ${path} 第${index + 1}处改动`} />}
            <span>第 {index + 1} 处</span>
          </label>
          <span className="proposal-inline-before"><span className="sr-only">原文：</span><del>{change.oldText}</del>{change.oldText === "" && <span>新增</span>}</span>
          <span className="proposal-inline-after"><span className="sr-only">改为：</span><ins>{change.newText}</ins>{change.newText === "" && <span>删除</span>}</span>
        </span>);
        cursor = change.beforeEnd;
      }
      if (cursor < anchor.length) context.push(<span key="after" data-testid="proposal-unchanged-context">{anchor.slice(cursor)}</span>);
      const fileExpanded = filePaths.length <= 2 || activeExpanded.has(path);
      return <div key={path} className="border rounded-md p-3 space-y-3" data-testid="proposal-change-file" data-expanded={fileExpanded ? "true" : "false"}>
        <div className="flex flex-wrap gap-2 items-center">
          <code className="text-code-sm break-all">{path}</code>
          {(target as { mode?: string } | undefined)?.mode === "create" && <span className="rounded border border-[var(--wb-border)] px-1.5 py-0.5 text-label-xs">新建文件</span>}
          {filePaths.length >= 3 && (
            <Button size="sm" variant="outline" onClick={() => toggleFile(path)} data-testid="proposal-file-accordion-toggle">
              {fileExpanded ? "收起" : "展开"}
            </Button>
          )}
          {!readOnly && !isStale && <Button size="sm" variant="outline" onClick={() => chooseScope(`文件 ${path}（提案 ${detail.record.id}）`, [path])}>全选本文件（{fileChanges.length}）</Button>}
        </div>
        {fileExpanded && (
          <>
            {target?.reason && <p className="text-body-sm text-ink-secondary">{target.reason}</p>}
            <article className="proposal-inline-document" aria-label={`${path} 修改位置上下文`} data-testid="proposal-inline-document">{context}</article>
          </>
        )}
      </div>;
    })}
    {changes.length === 0 && <p className="text-body-sm text-ink-secondary">暂无改动</p>}
    {(currentReceipt !== null || detail.record.writeResult?.status === "written") && <p className="text-body-sm" data-testid="proposal-applied">已应用 {currentReceipt !== null ? currentReceipt.selectedChangeIds.length : detail.record.writeResult!.autoApplied === true ? changes.length : detail.selection.version === detail.record.version ? detail.selection.changeIds.filter((id) => changes.some((change) => change.changeId === id)).length : 0} 处</p>}
    {((currentReceipt?.unappliedChangeIds.length ?? detail.unappliedChangeIds?.length ?? 0) > 0 || currentReceipt !== null) && <p className="text-body-sm" data-testid="proposal-unapplied">{currentReceipt?.unappliedChangeIds.length ?? detail.unappliedChangeIds?.length ?? 0} 处未应用，如需采用请另起提案</p>}
  </section>;
}
