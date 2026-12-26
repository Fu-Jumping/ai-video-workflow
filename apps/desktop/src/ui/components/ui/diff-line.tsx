// 行内 diff 行（DESIGN.md·Script Editor & Inline Diff System）。
// 三段网格：48px 等宽行号 gutter（右对齐、tabular-nums、右侧 1px #F0F0F0 细线）
// + 24px 正负标记槽 + 行正文。added/removed 各带背景、左侧 2px 色条与 +/- 标记。
import type { ComponentProps, ReactNode } from "react";

import { cn } from "../../lib/utils.js";
import { USER_TEXT_ATTR } from "../user-text.js";

export type DiffLineKind = "added" | "removed" | "context";

export interface DiffLineProps {
  /** 行型：added=新增（绿系）/ removed=删除（红系删除线）/ context=上下文行。 */
  kind: DiffLineKind;
  /** 行号（等宽 tabular；原型还支持 "24b" 这类插入行号）。 */
  lineNo: string;
  /** 正负标记文案；缺省 added="+"、removed="-"、context 空白。 */
  marker?: string;
  /** 行正文上的附加类（如加粗强调插入句）。 */
  contentClassName?: string;
  children?: ReactNode;
}

const KIND_STYLE: Record<DiffLineKind, { row: string; marker: string; content: string; defaultMarker: string }> = {
  added: {
    row: "border-l border-diff-added bg-diff-added-bg",
    marker: "text-diff-added",
    content: "",
    defaultMarker: "+",
  },
  removed: {
    row: "border-l border-diff-removed bg-diff-removed-bg",
    marker: "text-diff-removed",
    content: "text-diff-removed line-through decoration-diff-removed/70",
    defaultMarker: "-",
  },
  context: {
    row: "border-l border-transparent",
    marker: "",
    content: "",
    defaultMarker: "",
  },
};

/** 一行行内 diff。行号列与标记槽固定宽，正文弹性；等宽字 + tabular 数字防抖动。 */
export function DiffLine({ kind, lineNo, marker, contentClassName, children, className, ...props }: DiffLineProps & ComponentProps<"div">) {
  const style = KIND_STYLE[kind];
  return (
    <div
      data-slot="diff-line"
      data-kind={kind}
      className={cn("grid grid-cols-[48px_24px_1fr] font-mono text-code-md text-on-surface", style.row, className)}
      {...props}
    >
      <span className="border-gutter-rule text-ink-muted tabular-nums border-r pr-2 text-right text-code-sm leading-5">{lineNo}</span>
      <span aria-hidden className={cn("text-center leading-5 select-none", style.marker)}>{marker ?? style.defaultMarker}</span>
      <span className={cn("min-w-0 leading-5 break-words whitespace-pre-wrap", style.content, contentClassName)} {...USER_TEXT_ATTR}>{children}</span>
    </div>
  );
}
