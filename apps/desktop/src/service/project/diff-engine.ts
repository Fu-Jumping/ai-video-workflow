// E4 —— 差异引擎：锚点定位与唯一性、自动区块禁区、新全文生成、行级 diff。
// 全部为纯函数（无 I/O、无副作用），提案工具与将来的界面差异展示共用同一实现。
// 锚点按文件原始内容精确匹配（不做行尾归一化，避免错换）；自动区块识别复用
// CLI 库既有解析（content-tree 的区块标记 + content-assemble 的文件头哈希戳）。
// E5 起共享 sha256Of（基线指纹与写入前后复验的唯一实现，propose 工具与写入执行器同源）。
import { createHash } from "node:crypto";
import path from "node:path";

import { diffLines } from "diff";
import { readGeneratedFileHash } from "cranefilm/lib/content-assemble";
import { parseContentBlocks } from "cranefilm/lib/content-tree";

/** 对 UTF-8 文本算 sha256（64 位小写十六进制；提案基线指纹与写入复验共用）。 */
export function sha256Of(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

/** 锚点在文件中出现一次的完整位置信息。 */
export interface AnchorOccurrence {
  /** 原文起始下标（含）。 */
  start: number;
  /** 原文结束下标（不含）。 */
  end: number;
  /** 起始行号（1 起算）。 */
  line: number;
  /** 锚点起始处所在行的内容（过长截断，供错误回喂展示上下文）。 */
  context: string;
}

/** 锚点/禁区校验错误码。 */
export type AnchorErrorCode =
  | "empty_anchor"
  | "anchor_not_found"
  | "anchor_not_unique"
  | "anchor_in_auto_block"
  | "new_text_in_auto_block";

/** 结构化的锚点校验错误（直接可回喂给模型的形状）。 */
export interface AnchorCheckIssue {
  code: AnchorErrorCode;
  message: string;
  /** 未找到时为空数组；多处出现时列出每处行号与上下文。 */
  occurrences: Array<{ line: number; context: string }>;
  /** 落入自动区块时给出区块名（文件头哈希戳记为「文件级哈希戳」）。 */
  blockName?: string;
}

export type AnchorLocation =
  | { ok: true; occurrence: AnchorOccurrence }
  | { ok: false; issue: AnchorCheckIssue };

/** 单条行级差异。 */
export interface LineDiffEntry {
  kind: "added" | "removed" | "context";
  /** 该段文本（去掉结尾换行符）。 */
  text: string;
  /** 旧文件中的起始行号（1 起算；added 无）。 */
  beforeLine?: number;
  /** 新文件中的起始行号（1 起算；removed 无）。 */
  afterLine?: number;
  /** 该段行数。 */
  count: number;
}

/** 行级 diff 汇总。 */
export interface LineDiffSummary {
  added: number;
  removed: number;
  context: number;
}

/** 自动区块标记样式（新文中出现即视为伪造自动区块）。 */
const AVW_MARKER_PATTERN = /<!--\s*avw:(?:auto|manual):(?:start|end|hash)\b/u;

const CONTEXT_MAX_LENGTH = 80;

/** 求字符串下标所在的行号（1 起算）。 */
function lineNumberAt(content: string, index: number): number {
  let line = 1;
  for (let cursor = 0; cursor < index; cursor += 1) {
    if (content.charCodeAt(cursor) === 10) line += 1;
  }
  return line;
}

/** 求下标所在行的内容（去行尾 \r，过长截断）。 */
function lineAt(content: string, index: number): string {
  const start = content.lastIndexOf("\n", index - 1) + 1;
  let end = content.indexOf("\n", index);
  if (end === -1) end = content.length;
  const text = content.slice(start, end).replace(/\r$/u, "");
  return text.length <= CONTEXT_MAX_LENGTH ? text : `${text.slice(0, CONTEXT_MAX_LENGTH)}…`;
}

function toOccurrence(content: string, start: number, end: number): AnchorOccurrence {
  return { start, end, line: lineNumberAt(content, start), context: lineAt(content, start) };
}

/** 找出 oldText 在文件中的全部出现位置（按出现顺序；重叠出现也逐一计入）。 */
export function findAnchorOccurrences(content: string, oldText: string): AnchorOccurrence[] {
  if (oldText.length === 0) return [];
  const occurrences: AnchorOccurrence[] = [];
  let cursor = 0;
  for (;;) {
    const index = content.indexOf(oldText, cursor);
    if (index === -1) break;
    occurrences.push(toOccurrence(content, index, index + oldText.length));
    cursor = index + 1;
  }
  return occurrences;
}

/** 文件头哈希戳的禁区区间（无戳返回 null）。 */
function headStampRange(content: string): { start: number; end: number; blockName: string } | null {
  if (readGeneratedFileHash(content) === null) return null;
  const newline = content.indexOf("\n");
  return { start: 0, end: newline === -1 ? content.length : newline, blockName: "文件级哈希戳" };
}

/** 收集文件的自动区块禁区区间（auto 区块 + 文件头哈希戳；manual 区块是人工领地不设禁）。 */
export function autoZoneRanges(content: string, relPath: string): Array<{ start: number; end: number; blockName: string }> {
  const zones: Array<{ start: number; end: number; blockName: string }> = [];
  const stamp = headStampRange(content);
  if (stamp !== null) zones.push(stamp);
  const { blocks } = parseContentBlocks(content, relPath);
  for (const block of blocks) {
    if (block.kind === "auto") {
      zones.push({ start: block.start, end: block.end, blockName: block.name });
    }
  }
  return zones.sort((left, right) => left.start - right.start);
}

function rangesIntersect(start: number, end: number, zone: { start: number; end: number }): boolean {
  return start < zone.end && end > zone.start;
}

/**
 * 锚点定位与唯一性 + 禁区校验：
 * - oldText 必须恰好出现一次，否则返回 anchor_not_found / anchor_not_unique（附每处行号与上下文）；
 * - 锚点区间不得落入自动区块（avw:auto 区块与文件头哈希戳）；
 * - newText 不得包含自动区块标记样式（伪造自动区块同样拒绝）。
 * relPath 仅用于区块解析的报错归属，不参与文件定位。
 */
export interface ProposalTextEdit {
  oldText: string;
  newText: string;
  label?: string;
}

export function locateAnchor(
  content: string,
  oldText: string,
  newText: string,
  relPath: string,
  mode: "create" | "edit" = "edit",
): AnchorLocation {
  if (mode === "create") {
    if (AVW_MARKER_PATTERN.test(newText)) {
      return {
        ok: false,
        issue: {
          code: "new_text_in_auto_block",
          message: "新文 newText 包含自动区块标记样式（avw:auto/manual 的 start/end/hash 注释）；自动内容只能由整理流程生成，提案不得伪造。",
          occurrences: [],
        },
      };
    }
    return {
      ok: true,
      occurrence: { start: 0, end: content.length, line: 1, context: lineAt(content, 0) },
    };
  }
  if (oldText.length === 0) {
    return {
      ok: false,
      issue: { code: "empty_anchor", message: "锚点 oldText 不能为空。", occurrences: [] },
    };
  }

  const occurrences = findAnchorOccurrences(content, oldText);
  if (occurrences.length === 0) {
    return {
      ok: false,
      issue: {
        code: "anchor_not_found",
        message: `锚点在 ${relPath} 中未找到；请核对原文（含空格与换行）后重试。`,
        occurrences: [],
      },
    };
  }
  if (occurrences.length > 1) {
    return {
      ok: false,
      issue: {
        code: "anchor_not_unique",
        message: `锚点在 ${relPath} 中出现了 ${occurrences.length} 次（要求恰好一次）；请扩大上下文使其唯一。`,
        occurrences: occurrences.map(({ line, context }) => ({ line, context })),
      },
    };
  }

  if (AVW_MARKER_PATTERN.test(newText)) {
    return {
      ok: false,
      issue: {
        code: "new_text_in_auto_block",
        message: "新文 newText 包含自动区块标记样式（avw:auto/manual 的 start/end/hash 注释）；自动内容只能由整理流程生成，提案不得伪造。",
        occurrences: [],
      },
    };
  }

  const occurrence = occurrences[0] as AnchorOccurrence;
  const hitZone = autoZoneRanges(content, relPath).find((zone) =>
    rangesIntersect(occurrence.start, occurrence.end, zone),
  );
  if (hitZone !== undefined) {
    return {
      ok: false,
      issue: {
        code: "anchor_in_auto_block",
        message: `锚点落入自动区块「${hitZone.blockName}」（该区块由内容树整理自动生成）；请改锚人工区块或自由正文。`,
        occurrences: [],
        blockName: hitZone.blockName,
      },
    };
  }

  return { ok: true, occurrence };
}

/** 同文件多处 edits[] 定位校验（拒绝重叠、缺失、不唯一或落入自动区块）。 */
export function locateTargetEdits(
  content: string,
  edits: readonly ProposalTextEdit[],
  relPath: string,
): AnchorLocation {
  if (edits.length === 0) {
    return { ok: false, issue: { code: "empty_anchor", message: "edits 列表不能为空。", occurrences: [] } };
  }
  const located: AnchorOccurrence[] = [];
  for (const edit of edits) {
    const check = locateAnchor(content, edit.oldText, edit.newText, relPath, "edit");
    if (!check.ok) return check;
    located.push(check.occurrence);
  }
  const sorted = [...located].sort((a, b) => a.start - b.start);
  for (let i = 1; i < sorted.length; i += 1) {
    if (sorted[i]!.start < sorted[i - 1]!.end) {
      return {
        ok: false,
        issue: {
          code: "anchor_not_unique",
          message: `同文件多处 edits 存在重叠区间（第 ${sorted[i - 1]!.line} 行与第 ${sorted[i]!.line} 行）。`,
          occurrences: sorted.map(({ line, context }) => ({ line, context })),
        },
      };
    }
  }
  const first = sorted[0]!;
  const last = sorted[sorted.length - 1]!;
  return {
    ok: true,
    occurrence: {
      start: first.start,
      end: last.end,
      line: first.line,
      context: first.context,
    },
  };
}

/** 把同文件多处非重叠 edits 合成最小连续 span（供锚点与细选复用）。 */
export function buildEnclosingSpanFromEdits(
  content: string,
  edits: readonly ProposalTextEdit[],
  relPath: string,
): { ok: true; anchorOldText: string; newText: string; updatedContent: string } | { ok: false; issue: AnchorCheckIssue } {
  const checked = locateTargetEdits(content, edits, relPath);
  if (!checked.ok) return checked;
  const resolved = edits
    .map((edit) => {
      const occ = findAnchorOccurrences(content, edit.oldText)[0]!;
      return { occ, edit };
    })
    .sort((a, b) => a.occ.start - b.occ.start);
  const minStart = resolved[0]!.occ.start;
  const maxEnd = resolved[resolved.length - 1]!.occ.end;
  const hitZone = autoZoneRanges(content, relPath).find((zone) => rangesIntersect(minStart, maxEnd, zone));
  if (hitZone !== undefined) {
    return {
      ok: false,
      issue: {
        code: "anchor_in_auto_block",
        message: `合并后的连续锚点跨入自动区块「${hitZone.blockName}」（该区块由内容树整理自动生成）；请拆开单独定位或避开自动区块。`,
        occurrences: [],
        blockName: hitZone.blockName,
      },
    };
  }
  const anchorOldText = content.slice(minStart, maxEnd);
  let rebuiltSpan = "";
  let cursor = minStart;
  for (const item of resolved) {
    rebuiltSpan += content.slice(cursor, item.occ.start) + item.edit.newText;
    cursor = item.occ.end;
  }
  rebuiltSpan += content.slice(cursor, maxEnd);
  if (AVW_MARKER_PATTERN.test(rebuiltSpan)) {
    return {
      ok: false,
      issue: {
        code: "new_text_in_auto_block",
        message: "合并后的连续新文包含自动区块标记样式（avw:auto/manual 的 start/end/hash 注释）；自动内容只能由整理流程生成，请拆开单独定位。",
        occurrences: [],
      },
    };
  }
  const updatedContent = content.slice(0, minStart) + rebuiltSpan + content.slice(maxEnd);
  return { ok: true, anchorOldText, newText: rebuiltSpan, updatedContent };
}

/**
 * 由磁盘现状 + 锚点替换生成新全文（纯函数；界面差异展示与提案校验共用）。
 * 前置条件：oldText 恰好出现一次（应先通过 locateAnchor）；create 模式直接返回 newText。
 */
export function buildProposedContent(
  content: string,
  oldText: string,
  newText: string,
  mode: "create" | "edit" = "edit",
): string {
  if (mode === "create") return newText;
  const occurrences = findAnchorOccurrences(content, oldText);
  if (occurrences.length !== 1) {
    throw new Error(`buildProposedContent 前置条件不满足：锚点出现 ${occurrences.length} 次（要求恰好 1 次）。`);
  }
  const { start, end } = occurrences[0] as AnchorOccurrence;
  return content.slice(0, start) + newText + content.slice(end);
}

/** 把一段差异文本拆成行数（与 diff 库的 count 口径一致：按 \n 计）。 */
function countLines(text: string): number {
  if (text.length === 0) return 0;
  let count = 0;
  for (const character of text) {
    if (character === "\n") count += 1;
  }
  return count;
}

/**
 * 行级 diff（用 diff 库的 diffLines，归一化为带行号的条目序列，供端点与测试消费）。
 * identical 输入返回单一 context 条目（或空文件对空文件返回空数组）。
 */
export function computeLineDiff(before: string, after: string): LineDiffEntry[] {
  const entries: LineDiffEntry[] = [];
  let beforeLine = 1;
  let afterLine = 1;
  for (const part of diffLines(before, after)) {
    const count = part.count ?? countLines(part.value);
    const text = part.value.replace(/\n$/u, "");
    if (part.added === true) {
      entries.push({ kind: "added", text, afterLine, count });
      afterLine += count;
    } else if (part.removed === true) {
      entries.push({ kind: "removed", text, beforeLine, count });
      beforeLine += count;
    } else {
      entries.push({ kind: "context", text, beforeLine, afterLine, count });
      beforeLine += count;
      afterLine += count;
    }
  }
  return entries;
}

/** 行级 diff 汇总（增/删/同 行数）。 */
export function summarizeLineDiff(entries: LineDiffEntry[]): LineDiffSummary {
  const summary: LineDiffSummary = { added: 0, removed: 0, context: 0 };
  for (const entry of entries) {
    summary[entry.kind] += entry.count;
  }
  return summary;
}

export type SafeResolvedPath = { ok: true; absolutePath: string } | { ok: false; reason: string };

/**
 * 把提案目标 relPath 安全解析到项目根目录内：
 * 拒绝绝对路径、盘符/UNC 写法与 `..` 逃逸；relPath 指向项目根本身同样拒绝（目标必须是文件）。
 */
export function safeResolveProjectPath(projectRoot: string, relPath: string): SafeResolvedPath {
  const trimmed = relPath.trim();
  if (trimmed.length === 0) return { ok: false, reason: "relPath 不能为空。" };
  if (path.isAbsolute(trimmed) || /^[A-Za-z]:/u.test(trimmed) || trimmed.startsWith("\\\\")) {
    return { ok: false, reason: `relPath 必须是项目内的相对路径（收到：${trimmed}）。` };
  }
  const resolvedRoot = path.resolve(projectRoot);
  const resolved = path.resolve(resolvedRoot, trimmed);
  const compareRoot = process.platform === "win32" ? resolvedRoot.toLowerCase() : resolvedRoot;
  const compareResolved = process.platform === "win32" ? resolved.toLowerCase() : resolved;
  const rootWithSeparator = compareRoot.endsWith(path.sep) ? compareRoot : compareRoot + path.sep;
  if (compareResolved === compareRoot) {
    return { ok: false, reason: "relPath 不能指向项目根目录本身（目标必须是文件）。" };
  }
  if (!compareResolved.startsWith(rootWithSeparator)) {
    return { ok: false, reason: `relPath 逃逸出项目根目录（解析到：${resolved}）。` };
  }
  return { ok: true, absolutePath: resolved };
}
