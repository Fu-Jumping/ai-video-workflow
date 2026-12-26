import { useLayoutEffect, useMemo, useRef, useState } from "react";

import { DiffLine } from "../ui/diff-line.js";
import { MarkdownView } from "../ui/markdown-view.js";
import { USER_TEXT_ATTR, UserText } from "../user-text.js";
import { flattenDiffEntries } from "../../lib/diff-hunks.js";
import { markdownOutline } from "../../lib/markdown-outline.js";
import type { LineDiffEntry } from "../../lib/workbench-contracts.js";

// 只保存当前桌面进程的阅读位置，项目/步骤/对象完整 key 由调用方提供。
const MAX_READING_POSITIONS = 200;
const readingPositions = new Map<string, number>();
let readingPositionsEpoch = 0;

function rememberReadingPosition(key: string, scrollTop: number): void {
  if (readingPositions.has(key)) {
    readingPositions.delete(key);
  } else if (readingPositions.size >= MAX_READING_POSITIONS) {
    const oldestKey = readingPositions.keys().next().value;
    if (oldestKey !== undefined) readingPositions.delete(oldestKey);
  }
  readingPositions.set(key, scrollTop);
}

/** 切换或关闭项目时清空跨项目阅读滚动位置缓存。 */
export function clearReadingPositions(): void {
  readingPositions.clear();
  readingPositionsEpoch += 1;
}

export interface DocumentReaderProps {
  documentKey: string;
  content: string;
  title?: string;
  focusLine?: number;
}

/** 接收完整正文，不裁剪、不把未改动内容替换成提要。
 *  右侧（宽屏时左侧）挂一条「文章目录」：按 ATX 标题抽大纲，点击按源行号定位，
 *  滚动时高亮当前小节；标题少于两处时不渲染目录，免得只有一条的「目录」白占宽度。 */
export function DocumentReader({ documentKey, content, title, focusLine }: DocumentReaderProps) {
  const container = useRef<HTMLDivElement>(null);
  const lastDocumentKeyRef = useRef<string | null>(null);
  const appliedFocusKeyRef = useRef<string | null>(null);
  const outline = useMemo(() => markdownOutline(content), [content]);
  const [activeLine, setActiveLine] = useState<number | null>(null);

  /** 当前小节：最后一个已经滚过顶部（含 24px 余量）的标题。标题按文档顺序排列，跨界即停。 */
  const syncActive = (element: HTMLElement): void => {
    const top = element.getBoundingClientRect().top;
    let current: number | null = null;
    for (const node of element.querySelectorAll<HTMLElement>("article :is(h1, h2, h3, h4, h5, h6)")) {
      const line = Number(node.getAttribute("data-document-line"));
      if (!Number.isFinite(line)) continue;
      if (node.getBoundingClientRect().top - top > 24) break;
      current = line;
    }
    setActiveLine((previous) => (previous === current ? previous : current));
  };

  useLayoutEffect(() => {
    const element = container.current;
    if (element === null) return;
    const effectEpoch = readingPositionsEpoch;
    if (lastDocumentKeyRef.current !== documentKey) {
      lastDocumentKeyRef.current = documentKey;
      appliedFocusKeyRef.current = null;
      element.scrollTop = readingPositions.get(documentKey) ?? 0;
    }
    let pulseTimer: ReturnType<typeof setTimeout> | null = null;
    let pulsedNode: HTMLElement | null = null;
    if (focusLine === undefined) {
      appliedFocusKeyRef.current = null;
    } else {
      const focusKey = `${documentKey}:${focusLine}`;
      if (appliedFocusKeyRef.current !== focusKey) {
        // Markdown 锚点只落在块级起始行，块内行/空行无精确锚点：回退到不大于目标行的最近锚点，目标在首锚点之前时取首锚点。
        let target = element.querySelector<HTMLElement>(`[data-document-line="${focusLine}"]`);
        if (target === null) {
          let bestLine = -Infinity;
          let firstLine = Infinity;
          let first: HTMLElement | null = null;
          for (const node of element.querySelectorAll<HTMLElement>("[data-document-line]")) {
            const line = Number(node.getAttribute("data-document-line"));
            if (!Number.isFinite(line)) continue;
            if (line < firstLine) { firstLine = line; first = node; }
            if (line <= focusLine && line > bestLine) { bestLine = line; target = node; }
          }
          if (target === null) target = first;
        }
        if (target !== null) {
          appliedFocusKeyRef.current = focusKey;
          target.scrollIntoView?.({ block: "center" });
          target.classList.add("avw-target-pulse");
          pulsedNode = target;
          pulseTimer = setTimeout(() => {
            pulsedNode?.classList.remove("avw-target-pulse");
          }, 2200);
        }
      }
    }
    syncActive(element);
    return () => {
      if (pulseTimer !== null) clearTimeout(pulseTimer);
      pulsedNode?.classList.remove("avw-target-pulse");
      if (effectEpoch === readingPositionsEpoch) {
        rememberReadingPosition(documentKey, element.scrollTop);
      }
    };
  }, [documentKey, focusLine, content]);

  /** 点目录：按源行号找块，只在阅读器自己这一层滚动（不惊动外层工作区）。 */
  const jump = (line: number): void => {
    const element = container.current;
    if (element === null) return;
    const target = element.querySelector<HTMLElement>(`[data-document-line="${line}"]`);
    if (target === null) return;
    const offset = element.scrollTop + target.getBoundingClientRect().top - element.getBoundingClientRect().top - 8;
    element.scrollTop = Math.max(0, offset);
    setActiveLine(line);
  };

  return (
    <div className="document-layout">
      {outline.length > 1 && (
        <nav className="document-toc" aria-label="文章目录" data-testid="document-toc">
          <p className="document-toc__title">目录</p>
          <ul className="document-toc__list">
            {outline.map((entry) => (
              <li key={entry.line}>
                <button
                  type="button"
                  className="document-toc__link"
                  data-level={entry.level}
                  data-active={activeLine === entry.line ? "true" : "false"}
                  title={entry.text}
                  {...USER_TEXT_ATTR}
                  onClick={() => jump(entry.line)}
                >
                  {entry.text}
                </button>
              </li>
            ))}
          </ul>
        </nav>
      )}
      <div ref={container} role="region" aria-label={`${title ?? "文档正文"}阅读区`} tabIndex={0} className="document-reader" data-testid="document-reader" onScroll={(event) => { rememberReadingPosition(documentKey, event.currentTarget.scrollTop); syncActive(event.currentTarget); }}>
        <article className="document-prose" aria-label={title ?? "文档正文"}>
          {title && <UserText as="h2" className="text-headline-sm mb-5">{title}</UserText>}
          <MarkdownView content={content} lineNumbers />
        </article>
      </div>
    </div>
  );
}

/** 与全文共享同一行数组，遗漏区间只出现一次，展开时真补入对应原文。 */
export function DocumentDiffReader({ entries, fullMode }: { entries: readonly LineDiffEntry[]; fullMode: boolean }) {
  const lines = useMemo(() => flattenDiffEntries(entries), [entries]);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const root = useRef<HTMLDivElement>(null);
  const pendingAnchor = useRef<{ index: number; top: number; scrollElement: HTMLElement | null; scrollTop: number } | null>(null);
  useLayoutEffect(() => { setExpanded(new Set()); }, [entries]);

  useLayoutEffect(() => {
    const anchor = pendingAnchor.current;
    pendingAnchor.current = null;
    if (anchor === null) return;
    const element = root.current?.querySelector<HTMLElement>(`[data-diff-index="${anchor.index}"]`);
    if (element !== null && element !== undefined && anchor.scrollElement !== null) {
      anchor.scrollElement.scrollTop = anchor.scrollTop + element.getBoundingClientRect().top - anchor.top;
    }
  }, [expanded]);

  const visible = useMemo(() => {
    const result = new Set<number>();
    lines.forEach((line, index) => {
      if (line.kind === "context") return;
      for (let at = Math.max(0, index - 2); at <= Math.min(lines.length - 1, index + 2); at += 1) result.add(at);
    });
    return result;
  }, [lines]);
  if (lines.length === 0) return null;

  const reveal = (start: number, end: number): void => {
    const anchorIndex = end < lines.length ? end : start - 1;
    const anchor = root.current?.querySelector<HTMLElement>(`[data-diff-index="${anchorIndex}"]`);
    let scrollElement = root.current?.parentElement ?? null;
    while (scrollElement !== null && !/auto|scroll/u.test(getComputedStyle(scrollElement).overflowY)) scrollElement = scrollElement.parentElement;
    if (anchor !== undefined && anchor !== null) {
      pendingAnchor.current = { index: anchorIndex, top: anchor.getBoundingClientRect().top, scrollElement, scrollTop: scrollElement?.scrollTop ?? 0 };
    }
    setExpanded((previous) => new Set(previous).add(`${start}:${end}`));
  };

  const rows = [];
  let index = 0;
  while (index < lines.length) {
    if (!fullMode && !visible.has(index)) {
      const start = index;
      while (index < lines.length && !visible.has(index)) index += 1;
      const end = index;
      if (!expanded.has(`${start}:${end}`)) {
        rows.push(<button key={`gap-${start}`} type="button" className="document-context-gap" data-testid={`diff-gap-${start}`} onClick={() => reveal(start, end)}>展开 {end - start} 行</button>);
        continue;
      }
      index = start;
      while (index < end) { rows.push(renderLine(index)); index += 1; }
      continue;
    }
    rows.push(renderLine(index));
    index += 1;
  }

  function renderLine(at: number) {
    const line = lines[at]!;
    return <DiffLine key={at} data-diff-index={at} kind={line.kind} lineNo={String(line.kind === "added" ? line.afterLine ?? "" : line.beforeLine ?? "")} contentClassName="document-diff-text">{line.text}</DiffLine>;
  }

  return <div ref={root} className="document-diff-reader" data-testid={fullMode ? "diff-full" : "diff-hunks"}>{rows}</div>;
}
