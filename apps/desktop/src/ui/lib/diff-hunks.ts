// V1 审核屏块一 —— 行级 diff 的「只看改动段」阅读模型（纯函数，可单测）。
// 服务端详情给的是整文件行级 diff 条目（LineDiffEntry：added/removed/context 三种行块）。
// 拍板八条：阅读默认态只看有改动的段落，每段带少量前后上下文，可展开更多；另有全文模式。
// 这里把行块展平成逐行视图，再按改动区 ±CONTEXT_LINES 行切成「改动段」，段间被折叠的上下文
// 行数记进 gap（界面渲染「展开 N 行上下文」的展开钮）。

import type { LineDiffEntry } from "./workbench-contracts.js";

/** 默认态每个改动区前后带的上下文行数（「少量上下文」的拍板口径落成常量）。 */
export const DIFF_CONTEXT_LINES = 2;

/** 展平后的单行视图。 */
export interface DiffLineView {
  kind: LineDiffEntry["kind"];
  text: string;
  /** 旧行号（1 起算；added 行无）。 */
  beforeLine?: number;
  /** 新行号（1 起算；removed 行无）。 */
  afterLine?: number;
}

/** 把行块展平成逐行（text 按换行拆；行号按块起始行 + 偏移推算）。 */
export function flattenDiffEntries(entries: readonly LineDiffEntry[]): DiffLineView[] {
  const lines: DiffLineView[] = [];
  for (const entry of entries) {
    const parts = entry.text.length === 0 ? [""] : entry.text.split("\n");
    parts.forEach((text, offset) => {
      lines.push({
        kind: entry.kind,
        text,
        ...(entry.beforeLine === undefined ? {} : { beforeLine: entry.beforeLine + offset }),
        ...(entry.afterLine === undefined ? {} : { afterLine: entry.afterLine + offset }),
      });
    });
  }
  return lines;
}

/** 一个「改动段」：改动行与其上下文行；hiddenBefore/hiddenAfter 是被折叠的上下文行数。 */
export interface DiffHunkView {
  lines: DiffLineView[];
  hiddenBefore: number;
  hiddenAfter: number;
}

/** 从展平行里切改动段：每个改动区（added/removed 连续区）带 ±DIFF_CONTEXT_LINES 行上下文；相邻段合并。 */
export function buildDiffHunks(lines: readonly DiffLineView[], contextLines: number = DIFF_CONTEXT_LINES): DiffHunkView[] {
  const changedIndexes = lines.flatMap((line, index) => (line.kind === "context" ? [] : [index]));
  if (changedIndexes.length === 0) return [];
  // 先按改动索引 ± context 生成覆盖区间，再合并相交/相邻（间隔 1 行也并，避免碎段）的区间。
  const ranges: Array<[number, number]> = [];
  for (const index of changedIndexes) {
    const range: [number, number] = [Math.max(0, index - contextLines), Math.min(lines.length - 1, index + contextLines)];
    const previous = ranges[ranges.length - 1];
    if (previous !== undefined && range[0] <= previous[1] + 1) {
      previous[1] = Math.max(previous[1], range[1]);
      continue;
    }
    ranges.push(range);
  }
  return ranges.map(([start, end], index) => ({
    lines: lines.slice(start, end + 1),
    hiddenBefore: index === 0 ? start : start - ranges[index - 1]![1] - 1,
    hiddenAfter: index === ranges.length - 1 ? lines.length - 1 - end : 0,
  }));
}

/** 全文模式的行视图（与改动段同一行形状，界面渲染共用一套 DiffLine 行）。 */
export function fullDiffLines(entries: readonly LineDiffEntry[]): DiffLineView[] {
  return flattenDiffEntries(entries);
}
