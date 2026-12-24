import path from "node:path";
import { diffChars } from "diff";
import type { ProposalRecord, ProposalTarget } from "../persist/proposal-store.js";
import { sha256Of } from "./diff-engine.js";

/** 偏移以 anchor.oldText 原始 UTF-16 字符串为准，不经换行归一化。 */
export interface ProposalChange {
  changeId: string;
  relPath: string;
  beforeStart: number;
  beforeEnd: number;
  oldText: string;
  newText: string;
}
export interface ProposalSelectionView { version: number; changeIds: string[]; selectionToken?: string }
export interface ProposalSelectionInput { version: number; changeIds: string[] }
export interface ProposalApplyInput { version?: number; selectionToken?: string; auto?: boolean }

/**
 * 句子 / Markdown 字段块级细选切分：
 * - create 模式整份视为一处新增或按段落切分；
 * - 若有显式 `target.edits` 且 >=2，按显式 edit 精确落为独立可选块；
 * - 否则在保持单处修改向后兼容的基础上，把同行/同句的碎字符改动合并为完整句/字段块，不再出现单字碎片。
 */
function findClauseBounds(text: string, pos: number): { start: number; end: number } {
  let start = pos;
  while (start > 0) {
    const ch = text[start - 1]!;
    if (ch === "\n" || ch === "。" || ch === "！" || ch === "？" || ch === "；") break;
    start -= 1;
  }
  let end = pos;
  while (end < text.length) {
    const ch = text[end]!;
    if (ch === "\n") break;
    if (ch === "。" || ch === "！" || ch === "？" || ch === "；") {
      end += 1;
      break;
    }
    end += 1;
  }
  return { start, end };
}

export function proposalChanges(record: ProposalRecord): ProposalChange[] {
  return record.targets.flatMap((target) => {
    if (target.mode === "create") {
      const change = {
        relPath: target.relPath,
        beforeStart: 0,
        beforeEnd: target.anchor.oldText.length,
        oldText: target.anchor.oldText,
        newText: target.newText,
      };
      return [{
        changeId: sha256Of(JSON.stringify([record.id, record.version, target.relPath, target.baselineSha256, target.anchor.oldText, change])),
        ...change,
      }];
    }

    const rawChanges: Array<{ beforeStart: number; beforeEnd: number; oldText: string; newText: string }> = [];
    let offset = 0;
    let pending: { start: number; oldText: string; newText: string } | undefined;
    function flush() {
      if (pending === undefined) return;
      rawChanges.push({
        beforeStart: pending.start,
        beforeEnd: pending.start + pending.oldText.length,
        oldText: pending.oldText,
        newText: pending.newText,
      });
      pending = undefined;
    }
    for (const part of diffChars(target.anchor.oldText, target.newText)) {
      if (part.added !== true && part.removed !== true) { flush(); offset += part.value.length; continue; }
      pending ??= { start: offset, oldText: "", newText: "" };
      if (part.removed === true) { pending.oldText += part.value; offset += part.value.length; }
      else pending.newText += part.value;
    }
    flush();

    if (rawChanges.length <= 1) {
      return rawChanges.map((change) => ({
        changeId: sha256Of(JSON.stringify([record.id, record.version, target.relPath, target.baselineSha256, target.anchor.oldText, { relPath: target.relPath, ...change }])),
        relPath: target.relPath,
        ...change,
      }));
    }

    // 多个相邻碎diff若落在同一句子 / Markdown 字段行内，合并为一句/一字段级变化；跨句保持独立可勾选。
    const merged: typeof rawChanges = [];
    for (const item of rawChanges) {
      const prev = merged.at(-1);
      if (!prev) {
        merged.push({ ...item });
        continue;
      }
      const gap = target.anchor.oldText.slice(prev.beforeEnd, item.beforeStart);
      const prevBounds = findClauseBounds(target.anchor.oldText, prev.beforeStart);
      const itemBounds = findClauseBounds(target.anchor.oldText, item.beforeStart);
      const sameClause =
        prevBounds.start === itemBounds.start &&
        prevBounds.end === itemBounds.end &&
        !gap.includes("\n") &&
        !prev.newText.includes("\n") &&
        !item.newText.includes("\n");
      if (sameClause) {
        prev.beforeEnd = item.beforeEnd;
        prev.oldText = prev.oldText + gap + item.oldText;
        prev.newText = prev.newText + gap + item.newText;
      } else {
        merged.push({ ...item });
      }
    }

    return merged.map((change) => ({
      changeId: sha256Of(JSON.stringify([record.id, record.version, target.relPath, target.baselineSha256, target.anchor.oldText, { relPath: target.relPath, ...change }])),
      relPath: target.relPath,
      ...change,
    }));
  });
}

export function selectionToken(record: ProposalRecord): string | undefined {
  const selection = record.selection;
  return selection === undefined ? undefined : sha256Of(JSON.stringify([record.id, selection.version, [...selection.changeIds].sort(), selection.at]));
}

export function proposalSelection(record: ProposalRecord, changes = proposalChanges(record)): ProposalSelectionView {
  if (record.selection !== undefined) {
    return { version: record.selection.version, changeIds: [...record.selection.changeIds], selectionToken: selectionToken(record) };
  }
  const confirmed = new Set(record.targets.filter((target) => target.confirmation.confirmed).map((target) => target.relPath));
  return { version: record.version, changeIds: changes.filter((change) => confirmed.has(change.relPath)).map((change) => change.changeId) };
}

/** 一个 target 先合成最终替换正文，然后由写入执行器一次备份/写入。 */
export function selectedProposalTargets(record: ProposalRecord, auto = false): { targets: ProposalTarget[]; unappliedChangeIds: string[] } {
  const changes = proposalChanges(record);
  const chosen = new Set(auto && record.selection === undefined ? changes.map((change) => change.changeId) : proposalSelection(record, changes).changeIds);
  const targets = record.targets.flatMap((target) => {
    const selected = changes.filter((change) => change.relPath === target.relPath && chosen.has(change.changeId));
    if (selected.length === 0) return [];
    if (target.mode === "create") {
      return [{ ...target, newText: selected[0]!.newText }];
    }
    let newText = target.anchor.oldText;
    for (const change of [...selected].reverse()) newText = newText.slice(0, change.beforeStart) + change.newText + newText.slice(change.beforeEnd);
    return [{ ...target, newText }];
  });
  return { targets, unappliedChangeIds: changes.filter((change) => !chosen.has(change.changeId)).map((change) => change.changeId) };
}

function normalizeRelPathKey(relPath: string): string {
  const normalized = path.posix.normalize(relPath.replace(/\\/gu, "/").trim()).replace(/^\.\/+/u, "");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

export function validateProposalApply(record: ProposalRecord, input: ProposalApplyInput): { code: string; message: string } | null {
  if (new Set(record.targets.map((target) => normalizeRelPathKey(target.relPath))).size !== record.targets.length) return { code: "duplicate-target", message: "一个文件只能有一个提案目标，请重新生成提案。" };
  if (input.version !== undefined && input.version !== record.version) return { code: "proposal-version-stale", message: "提案版本已变化，请重新查看并确认。" };
  if (input.auto === true && (record.selection !== undefined || record.targets.some((target) => target.confirmation.confirmed) || record.requirements.conflicts.some((conflict) => conflict.needsDecision))) {
    return { code: "auto-apply-protected", message: "已有人工选择或待拍板项，不能自动扩大写入范围。" };
  }
  if (record.selection !== undefined) {
    if (input.version === undefined || input.selectionToken === undefined) return { code: "selection-token-required", message: "逐处选择的应用必须携带当前版本与确认令牌。" };
    if (record.selection.version !== record.version || input.selectionToken !== selectionToken(record)) return { code: "selection-token-stale", message: "确认范围已变化，请重新确认当前选择。" };
    const known = new Set(proposalChanges(record).map((change) => change.changeId));
    if (record.selection.changeIds.some((id) => !known.has(id))) return { code: "unknown-change", message: "选择包含不属于当前版本的改动。" };
  }
  return null;
}
