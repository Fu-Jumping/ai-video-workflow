import { readGeneratedFileHash } from "./content-assemble.js";
import { parseContentBlocks } from "./content-tree.js";
import type { VerificationIssue } from "./types.js";

export const MAX_PARTIAL_REVIEW_TEXT_BYTES = 1024 * 1024;

export type ExternalReviewChangeType = "added" | "modified" | "deleted";

export interface ExternalReviewFieldDiff {
  fieldKey: string;
  fieldLabel: string;
  before: string;
  after: string;
}

export interface ExternalReviewPartialDetail {
  keptFieldKeys: string[];
  revertedFieldKeys: string[];
}

export interface ParsedMarkdownField {
  fieldKey: string;
  fieldLabel: string;
  value: string;
}

export type MarkdownFieldKind = "heading" | "kv" | "prose";

export interface MarkdownFieldSpan {
  key: string;
  label: string;
  startLine: number;
  endLine: number;
  rawLines: string[];
  normalizedValue: string;
  kind: MarkdownFieldKind;
  sectionPath: string;
  headingLineIdx: number;
  headingOrdinal: number;
  inAutoBlock: boolean;
  straddlesBlockMarker: boolean;
  rawBaseKey: string;
}

export interface AutoBlockLineRange {
  name: string;
  startLine: number;
  endLine: number;
  body: string;
}

export interface StructuralHeadingLine {
  lineIdx: number;
  level: 2 | 3 | 4;
  text: string;
  ordinal: number;
}

export interface ParsedMarkdownDocument {
  relPath: string;
  hasBom: boolean;
  eol: "\r\n" | "\n";
  hasEol: boolean;
  hasTrailingNewline: boolean;
  lines: string[];
  spans: MarkdownFieldSpan[];
  spanByKey: ReadonlyMap<string, MarkdownFieldSpan>;
  autoBlockRanges: readonly AutoBlockLineRange[];
  blockIssues: VerificationIssue[];
  hasUnclosedFence: boolean;
  hasExtendedFence: boolean;
  structuralHeadings: readonly StructuralHeadingLine[];
  structuralSignature: string[];
}

export interface FilePartialCapability {
  partialCapable: boolean;
  partialBlockedReason?: string;
  editableFieldKeys: string[];
  nonEditableFieldKeys: string[];
  autoBlockFieldKeys: string[];
}

export interface PartialFieldMergeSelection {
  keepFieldKeys: readonly string[];
  revertFieldKeys: readonly string[];
}

export type PartialFieldMergeErrorCode =
  | "review-partial-not-capable"
  | "review-partial-invalid-selection"
  | "review-partial-merge-conflict";

export type PartialFieldMergeResult =
  | {
      ok: true;
      mode: "partial" | "keep-all" | "revert-all";
      mergedText: string;
      keptFieldKeys: string[];
      revertedFieldKeys: string[];
    }
  | {
      ok: false;
      code: PartialFieldMergeErrorCode;
      message: string;
    };

const KV_LINE_RE = /^(?!<!--)(?:[-*]\s+|\d+[.、]\s+)?\*{0,2}([^*\n：:]{1,28}?)\*{0,2}(\s*)([：:])(\s*)(.*)$/u;
const URL_SCHEME_KEY_RE = /^[a-z][a-z0-9+.-]*$/iu;
const URL_OPAQUE_SCHEMES = new Set(["mailto", "tel", "urn", "data"]);
const TIMESTAMP_LEADING_RE = /^\d{1,2}$/u;
const TIMESTAMP_TRAILING_RE = /^\d{2}(?::\d{2})?(?:[.,]\d+)?(?:\s|$|[-–—~～])/u;

function isUrlOrTimestampKv(
  keyName: string,
  preSpace: string,
  sep: string,
  postSpace: string,
  inlineValue: string
): boolean {
  if (sep !== ":" || preSpace.length > 0 || postSpace.length > 0) {
    return false;
  }
  if (URL_SCHEME_KEY_RE.test(keyName)) {
    if (inlineValue.startsWith("//") || URL_OPAQUE_SCHEMES.has(keyName.toLowerCase())) {
      return true;
    }
  }
  if (TIMESTAMP_LEADING_RE.test(keyName) && TIMESTAMP_TRAILING_RE.test(inlineValue)) {
    return true;
  }
  return false;
}
const AUTO_HASH_COMMENT_RE = /^<!--\s*avw:[\s\S]*-->$/u;
const NUMBERED_SECTION_HEADING_RE = /^(?:[一二三四五六七八九十百]+|\d+)[、.．]\s*/u;
const DEGENERATE_FIELD_KEYS = new Set(["document", "format:encoding-eol", "binary-file", "large-file"]);
const BLOCK_BOUNDARY_MARKER_RE = /^<!--\s*avw:(?:auto|manual):(?:start|end)\s+name=([^>\r\n]+?)\s*-->(?:\s*<!--\s*avw:(?:auto|manual):end\s+name=([^>\r\n]+?)\s*-->)?\s*$/u;

export function isTechnicalFingerprintLabel(label: string): boolean {
  const trimmed = label.trim();
  return trimmed === "正文指纹" || trimmed.endsWith(" · 正文指纹");
}

function normalizeTextForDiffInternal(text: string): string {
  const withoutBom = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  return withoutBom.replace(/\r\n/gu, "\n").replace(/\r/gu, "\n");
}

function describeEncodingAndEolInternal(text: string): string {
  const hasBom = text.charCodeAt(0) === 0xfeff;
  const hasCrlf = text.includes("\r\n");
  const hasLf = /(?:^|[^\r])\n/u.test(text);
  const eol = hasCrlf && hasLf ? "混合 (CRLF/LF)" : hasCrlf ? "CRLF" : hasLf ? "LF" : "单行";
  return `${hasBom ? "UTF-8 BOM" : "UTF-8 无 BOM"} · ${eol}`;
}

interface RawFormatSplit {
  hasBom: boolean;
  eol: "\r\n" | "\n";
  hasEol: boolean;
  hasTrailingNewline: boolean;
  lines: string[];
  lfText: string;
}

function splitPreservingFormat(rawText: string): RawFormatSplit {
  const hasBom = rawText.charCodeAt(0) === 0xfeff;
  const body = hasBom ? rawText.slice(1) : rawText;
  const hasCrlf = body.includes("\r\n");
  const hasBareLf = /(?:^|[^\r])\n/u.test(body);
  const hasBareCr = /\r(?!\n)/u.test(body);
  const hasEol = hasCrlf || hasBareLf || hasBareCr;
  const eol: "\r\n" | "\n" = hasCrlf ? "\r\n" : "\n";

  const lfText = body.replace(/\r\n/gu, "\n").replace(/\r/gu, "\n");
  const hasTrailingNewline = lfText.endsWith("\n");
  let lines: string[];
  if (lfText.length === 0) {
    lines = [];
  } else if (hasTrailingNewline) {
    const trimmedOne = lfText.slice(0, -1);
    lines = trimmedOne.length === 0 ? [] : trimmedOne.split("\n");
  } else {
    lines = lfText.split("\n");
  }

  return { hasBom, eol, hasEol, hasTrailingNewline, lines, lfText };
}

function serializePreservingFormat(
  lines: readonly string[],
  format: { hasBom: boolean; eol: "\r\n" | "\n"; hasTrailingNewline: boolean }
): string {
  const prefix = format.hasBom ? "\uFEFF" : "";
  if (lines.length === 0) {
    return format.hasTrailingNewline ? `${prefix}${format.eol}` : prefix;
  }
  return `${prefix}${lines.join(format.eol)}${format.hasTrailingNewline ? format.eol : ""}`;
}

interface CommonMarkFenceState {
  char: "`" | "~";
  len: number;
}

interface CommonMarkFenceStep {
  state: CommonMarkFenceState | null;
  isFenceLine: boolean;
  char?: "`" | "~";
  len?: number;
}

function stepCommonMarkFence(state: CommonMarkFenceState | null, line: string): CommonMarkFenceStep {
  const matched = line.match(/^[ ]{0,3}(`{3,}|~{3,})(.*)$/u);
  if (!matched) {
    return { state, isFenceLine: false };
  }
  const marker = matched[1]!;
  const char = marker[0] as "`" | "~";
  const len = marker.length;
  const rest = matched[2] ?? "";
  if (!state) {
    if (char === "`" && rest.includes("`")) {
      return { state, isFenceLine: false };
    }
    return { state: { char, len }, isFenceLine: true, char, len };
  }
  if (char === state.char && len >= state.len && rest.trim().length === 0) {
    return { state: null, isFenceLine: true, char, len };
  }
  return { state, isFenceLine: false, char, len };
}

function detectUnclosedCommonMarkFence(lines: readonly string[]): boolean {
  let state: CommonMarkFenceState | null = null;
  for (const line of lines) {
    state = stepCommonMarkFence(state, line).state;
  }
  return state !== null;
}

function detectExtendedCommonMarkFence(lines: readonly string[]): boolean {
  let state: CommonMarkFenceState | null = null;
  for (const line of lines) {
    const step = stepCommonMarkFence(state, line);
    if (!state) {
      if (step.isFenceLine && (step.char === "~" || (step.len ?? 0) >= 4)) {
        return true;
      }
    } else if (step.char === "`" && (step.len ?? 0) >= 4) {
      return true;
    }
    state = step.state;
  }
  return false;
}

function mapCharOffsetToLine(lineStarts: readonly number[], offset: number): number {
  if (lineStarts.length === 0) return 0;
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (lineStarts[mid]! <= offset) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  return lo;
}

/**
 * 保行号解析 Markdown 业务字段与自动区块范围：
 * - 完整保留原文件 BOM、EOL（`\r\n` vs `\n`）与末尾换行状态；
 * - 使用 `parseContentBlocks` 识别 `<!-- avw:auto:start ... --> ... <!-- avw:auto:end -->` 区间，标记 `inAutoBlock`；
 * - 生成的字段键与标签 100% 保持 A1-09 既有 `extractMarkdownFields` 语义等价。
 */
export function extractMarkdownFieldSpans(rawText: string, relPath = ""): ParsedMarkdownDocument {
  const fmt = splitPreservingFormat(rawText);
  const { lines, lfText } = fmt;

  // 在 LF 规范文本上运行 parseContentBlocks，确保字符偏移与 lines 行号一一对应
  const parsedBlocks = parseContentBlocks(lfText, relPath);
  const lineStarts: number[] = [];
  let cursor = 0;
  for (let i = 0; i < lines.length; i += 1) {
    lineStarts.push(cursor);
    cursor += lines[i]!.length + 1;
  }

  const autoBlockRanges: AutoBlockLineRange[] = [];
  const autoLineSet = new Set<number>();
  const autoInteriorLineSet = new Set<number>();

  for (const block of parsedBlocks.blocks) {
    if (block.kind !== "auto") continue;
    const startLine = mapCharOffsetToLine(lineStarts, block.start);
    const endLine = mapCharOffsetToLine(lineStarts, Math.max(block.start, block.end - 1));
    autoBlockRanges.push({
      name: block.name,
      startLine,
      endLine,
      body: block.body
    });
    for (let l = startLine; l <= endLine && l < lines.length; l += 1) {
      autoLineSet.add(l);
      if (l > startLine && l < endLine) {
        autoInteriorLineSet.add(l);
      }
    }
  }

  interface DraftSpan {
    key: string;
    rawBaseKey: string;
    baseLabel: string;
    fullLabel: string;
    h2: string;
    preferFullLabel: boolean;
    normalizedValue: string;
    kind: MarkdownFieldKind;
    startLine: number;
    endLine: number;
    rawLines: string[];
    sectionPath: string;
    headingLineIdx: number;
    headingOrdinal: number;
    inAutoBlock: boolean;
    straddlesBlockMarker: boolean;
  }

  const draftSpans: DraftSpan[] = [];
  const seenKeys = new Map<string, number>();
  const structuralHeadings: StructuralHeadingLine[] = [];
  const inFenceAtLine: boolean[] = new Array(lines.length).fill(false);

  let h1Title = "";
  let h2 = "";
  let h3 = "";
  let h4 = "";
  let currentHeadingLineIdx = -1;
  let currentHeadingOrdinal = -1;
  let fenceState: CommonMarkFenceState | null = null;
  let proseEntries: Array<{ lineIdx: number; text: string }> = [];

  const currentSectionPath = (): string => [h2, h3, h4].filter(Boolean).join(" / ");
  const currentSectionLeaf = (): string => h4 || h3 || h2 || h1Title || "正文";

  const spanOverlapsAutoBlock = (startLine: number, endLine: number): boolean => {
    for (let l = startLine; l <= endLine; l += 1) {
      if (autoLineSet.has(l)) return true;
    }
    return false;
  };

  const pushSpan = (
    rawKey: string,
    baseLabel: string,
    fullLabel: string,
    sectionH2: string,
    preferFullLabel: boolean,
    rawValue: string,
    meta: {
      kind: MarkdownFieldKind;
      startLine: number;
      endLine: number;
      sectionPath: string;
      headingLineIdx: number;
      headingOrdinal: number;
      straddlesBlockMarker: boolean;
    }
  ): void => {
    const trimmed = rawValue.trim();
    if (!trimmed) return;
    const count = (seenKeys.get(rawKey) ?? 0) + 1;
    seenKeys.set(rawKey, count);
    const key = count === 1 ? rawKey : `${rawKey}#${count}`;
    draftSpans.push({
      key,
      rawBaseKey: rawKey,
      baseLabel,
      fullLabel,
      h2: sectionH2,
      preferFullLabel,
      normalizedValue: trimmed,
      kind: meta.kind,
      startLine: meta.startLine,
      endLine: meta.endLine,
      rawLines: lines.slice(meta.startLine, meta.endLine + 1),
      sectionPath: meta.sectionPath,
      headingLineIdx: meta.headingLineIdx,
      headingOrdinal: meta.headingOrdinal,
      inAutoBlock: spanOverlapsAutoBlock(meta.startLine, meta.endLine),
      straddlesBlockMarker: meta.straddlesBlockMarker
    });
  };

  const flushProse = (): void => {
    if (proseEntries.length === 0) return;
    const entries = proseEntries;
    proseEntries = [];
    const joined = entries
      .map((entry) => entry.text)
      .filter((line) => !AUTO_HASH_COMMENT_RE.test(line.trim()))
      .join("\n")
      .trim();
    if (!joined) return;

    let firstIdx = -1;
    let lastIdx = -1;
    for (let idx = 0; idx < entries.length; idx += 1) {
      const trimmed = entries[idx]!.text.trim();
      if (trimmed.length > 0 && !AUTO_HASH_COMMENT_RE.test(trimmed)) {
        if (firstIdx === -1) firstIdx = idx;
        lastIdx = idx;
      }
    }
    if (firstIdx === -1 || lastIdx === -1) return;

    const startLine = entries[firstIdx]!.lineIdx;
    const endLine = entries[lastIdx]!.lineIdx;
    let straddlesBlockMarker = false;
    for (let l = startLine; l <= endLine; l += 1) {
      if (!inFenceAtLine[l] && AUTO_HASH_COMMENT_RE.test((lines[l] ?? "").trim())) {
        straddlesBlockMarker = true;
        break;
      }
    }

    const sectionPath = currentSectionPath();
    const leaf = currentSectionLeaf();
    const hierarchical = [h2, h3, h4].filter(Boolean).join(" · ") || leaf;
    const preferFull = Boolean(h2 && (h3 || h4) && !NUMBERED_SECTION_HEADING_RE.test(h2));
    pushSpan(
      sectionPath ? `section:${sectionPath}` : "section:root",
      leaf,
      hierarchical,
      h2,
      preferFull,
      joined,
      {
        kind: "prose",
        startLine,
        endLine,
        sectionPath,
        headingLineIdx: currentHeadingLineIdx,
        headingOrdinal: currentHeadingOrdinal,
        straddlesBlockMarker
      }
    );
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    const trimmed = line.trim();

    const wasInFence = fenceState !== null;
    const fenceStep = stepCommonMarkFence(fenceState, line);
    fenceState = fenceStep.state;

    if (fenceStep.isFenceLine) {
      inFenceAtLine[i] = true;
      proseEntries.push({ lineIdx: i, text: line });
      continue;
    }

    inFenceAtLine[i] = wasInFence;

    if (!wasInFence) {
      const h1Match = trimmed.match(/^#\s+(.+)$/u);
      if (h1Match) {
        flushProse();
        h1Title = h1Match[1]!.trim();
        pushSpan("heading:h1", "文档标题", "文档标题", "", false, h1Title, {
          kind: "heading",
          startLine: i,
          endLine: i,
          sectionPath: currentSectionPath(),
          headingLineIdx: currentHeadingLineIdx,
          headingOrdinal: currentHeadingOrdinal,
          straddlesBlockMarker: false
        });
        continue;
      }
      const h2Match = trimmed.match(/^##\s+(.+)$/u);
      if (h2Match) {
        flushProse();
        h2 = h2Match[1]!.trim();
        h3 = "";
        h4 = "";
        if (!autoInteriorLineSet.has(i)) {
          currentHeadingLineIdx = i;
          currentHeadingOrdinal = structuralHeadings.length;
          structuralHeadings.push({ lineIdx: i, level: 2, text: trimmed, ordinal: currentHeadingOrdinal });
        }
        continue;
      }
      const h3Match = trimmed.match(/^###\s+(.+)$/u);
      if (h3Match) {
        flushProse();
        h3 = h3Match[1]!.trim();
        h4 = "";
        if (!autoInteriorLineSet.has(i)) {
          currentHeadingLineIdx = i;
          currentHeadingOrdinal = structuralHeadings.length;
          structuralHeadings.push({ lineIdx: i, level: 3, text: trimmed, ordinal: currentHeadingOrdinal });
        }
        continue;
      }
      const h4Match = trimmed.match(/^####\s+(.+)$/u);
      if (h4Match) {
        flushProse();
        h4 = h4Match[1]!.trim();
        if (!autoInteriorLineSet.has(i)) {
          currentHeadingLineIdx = i;
          currentHeadingOrdinal = structuralHeadings.length;
          structuralHeadings.push({ lineIdx: i, level: 4, text: trimmed, ordinal: currentHeadingOrdinal });
        }
        continue;
      }

      if (AUTO_HASH_COMMENT_RE.test(trimmed)) {
        continue;
      }

      const kvMatch =
        !trimmed.startsWith(">") && !trimmed.startsWith("|") && !trimmed.startsWith("<!--")
          ? trimmed.match(KV_LINE_RE)
          : null;
      if (kvMatch) {
        const keyName = kvMatch[1]!.replace(/[*_`]/gu, "").trim();
        const preSpace = kvMatch[2] ?? "";
        const sep = kvMatch[3] ?? "";
        const postSpace = kvMatch[4] ?? "";
        const inlineValue = kvMatch[5]!.trim();
        if (
          keyName.length > 0 &&
          keyName.length <= 24 &&
          !/[，。！？；]/u.test(keyName) &&
          !isUrlOrTimestampKv(keyName, preSpace, sep, postSpace, inlineValue)
        ) {
          flushProse();
          const startLine = i;
          const subBullets: string[] = [];
          while (i + 1 < lines.length) {
            const nextLine = lines[i + 1] ?? "";
            if (/^\s{2,}[-*]\s+\S/u.test(nextLine)) {
              subBullets.push(nextLine.trim());
              i += 1;
              inFenceAtLine[i] = false;
            } else {
              break;
            }
          }
          const endLine = i;
          const combinedValue = [inlineValue, ...subBullets].filter(Boolean).join("\n");
          const secPath = currentSectionPath();
          const baseLabel = h3 || h4 ? `${h4 || h3} · ${keyName}` : keyName;
          const fullParts = [h2, h3, h4, keyName].filter(Boolean);
          const fullLabel = fullParts.join(" · ");
          const preferFull = Boolean(h2 && !NUMBERED_SECTION_HEADING_RE.test(h2));
          const rawKey = secPath ? `kv:${secPath}::${keyName}` : `kv:${keyName}`;
          pushSpan(rawKey, baseLabel, fullLabel, h2, preferFull, combinedValue || "（空）", {
            kind: "kv",
            startLine,
            endLine,
            sectionPath: secPath,
            headingLineIdx: currentHeadingLineIdx,
            headingOrdinal: currentHeadingOrdinal,
            straddlesBlockMarker: false
          });
          continue;
        }
      }
    }

    proseEntries.push({ lineIdx: i, text: line });
  }
  flushProse();

  const baseLabelH2Set = new Map<string, Set<string>>();
  for (const item of draftSpans) {
    const set = baseLabelH2Set.get(item.baseLabel) ?? new Set<string>();
    set.add(item.h2);
    baseLabelH2Set.set(item.baseLabel, set);
  }

  const spans: MarkdownFieldSpan[] = draftSpans.map((item) => {
    const collidesAcrossH2 = (baseLabelH2Set.get(item.baseLabel)?.size ?? 0) > 1;
    const label = item.h2 && (item.preferFullLabel || collidesAcrossH2) ? item.fullLabel : item.baseLabel;
    return {
      key: item.key,
      label,
      startLine: item.startLine,
      endLine: item.endLine,
      rawLines: item.rawLines,
      normalizedValue: item.normalizedValue,
      kind: item.kind,
      sectionPath: item.sectionPath,
      headingLineIdx: item.headingLineIdx,
      headingOrdinal: item.headingOrdinal,
      inAutoBlock: item.inAutoBlock,
      straddlesBlockMarker: item.straddlesBlockMarker,
      rawBaseKey: item.rawBaseKey
    };
  });

  const spanByKey = new Map<string, MarkdownFieldSpan>();
  const mappedLineSet = new Set<number>();
  for (const span of spans) {
    spanByKey.set(span.key, span);
    for (let l = span.startLine; l <= span.endLine; l += 1) {
      mappedLineSet.add(l);
    }
  }

  // 构建文档结构骨架签名（标题层级 + 区块起止标记 + 自动区外机器注释 + 未映射非空结构行）
  const structuralHeadingLineSet = new Set(structuralHeadings.map((h) => h.lineIdx));
  const structuralSignature: string[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = (lines[i] ?? "").trim();
    if (trimmed.length === 0) continue;
    if (!inFenceAtLine[i] && BLOCK_BOUNDARY_MARKER_RE.test(trimmed)) {
      structuralSignature.push(`marker:${trimmed}`);
      continue;
    }
    if (autoInteriorLineSet.has(i)) {
      continue;
    }
    if (structuralHeadingLineSet.has(i)) {
      structuralSignature.push(`heading:${trimmed}`);
      continue;
    }
    if (!inFenceAtLine[i] && AUTO_HASH_COMMENT_RE.test(trimmed)) {
      structuralSignature.push(`avw-comment:${trimmed}`);
      continue;
    }
    if (!mappedLineSet.has(i)) {
      structuralSignature.push(`unmapped:${trimmed}`);
    }
  }

  const hasUnclosedFence = fenceState !== null || detectUnclosedCommonMarkFence(lines);
  const hasExtendedFence = detectExtendedCommonMarkFence(lines);

  return {
    relPath,
    hasBom: fmt.hasBom,
    eol: fmt.eol,
    hasEol: fmt.hasEol,
    hasTrailingNewline: fmt.hasTrailingNewline,
    lines,
    spans,
    spanByKey,
    autoBlockRanges,
    blockIssues: parsedBlocks.issues,
    hasUnclosedFence,
    hasExtendedFence,
    structuralHeadings,
    structuralSignature
  };
}

/**
 * 委托给 `extractMarkdownFieldSpans`，100% 保持既有 A1-09 字段键与裁剪值语义等价。
 */
export function extractMarkdownFields(markdown: string): ParsedMarkdownField[] {
  const doc = extractMarkdownFieldSpans(markdown, "");
  return doc.spans.map((span) => ({
    fieldKey: span.key,
    fieldLabel: span.label,
    value: span.normalizedValue
  }));
}

export function diffMarkdownFields(beforeText: string | null, afterText: string | null): ExternalReviewFieldDiff[] {
  const normBefore = beforeText !== null ? normalizeTextForDiffInternal(beforeText) : null;
  const normAfter = afterText !== null ? normalizeTextForDiffInternal(afterText) : null;
  const beforeFields = normBefore !== null ? extractMarkdownFields(normBefore) : [];
  const afterFields = normAfter !== null ? extractMarkdownFields(normAfter) : [];

  const beforeMap = new Map(beforeFields.map((f) => [f.fieldKey, f]));
  const afterMap = new Map(afterFields.map((f) => [f.fieldKey, f]));
  const diffs: ExternalReviewFieldDiff[] = [];

  for (const afterField of afterFields) {
    const beforeField = beforeMap.get(afterField.fieldKey);
    if (!beforeField) {
      diffs.push({
        fieldKey: afterField.fieldKey,
        fieldLabel: afterField.fieldLabel,
        before: "",
        after: afterField.value
      });
    } else if (beforeField.value !== afterField.value) {
      diffs.push({
        fieldKey: afterField.fieldKey,
        fieldLabel: afterField.fieldLabel,
        before: beforeField.value,
        after: afterField.value
      });
    }
  }

  for (const beforeField of beforeFields) {
    if (!afterMap.has(beforeField.fieldKey)) {
      diffs.push({
        fieldKey: beforeField.fieldKey,
        fieldLabel: beforeField.fieldLabel,
        before: beforeField.value,
        after: ""
      });
    }
  }

  if (diffs.length === 0) {
    if ((normBefore ?? "") !== (normAfter ?? "")) {
      diffs.push({
        fieldKey: "document",
        fieldLabel: "文稿正文",
        before: (normBefore ?? "").trim(),
        after: (normAfter ?? "").trim()
      });
    } else if (beforeText !== null && afterText !== null && beforeText !== afterText) {
      diffs.push({
        fieldKey: "format:encoding-eol",
        fieldLabel: "文件编码与换行格式",
        before: describeEncodingAndEolInternal(beforeText),
        after: describeEncodingAndEolInternal(afterText)
      });
    }
  }

  return diffs;
}

export const computeFileFieldDiffs = diffMarkdownFields;

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function hasDuplicateRawKeyCountShift(beforeDoc: ParsedMarkdownDocument, afterDoc: ParsedMarkdownDocument): boolean {
  const beforeCounts = new Map<string, number>();
  const afterCounts = new Map<string, number>();
  for (const span of beforeDoc.spans) {
    beforeCounts.set(span.rawBaseKey, (beforeCounts.get(span.rawBaseKey) ?? 0) + 1);
  }
  for (const span of afterDoc.spans) {
    afterCounts.set(span.rawBaseKey, (afterCounts.get(span.rawBaseKey) ?? 0) + 1);
  }
  const allBaseKeys = new Set([...beforeCounts.keys(), ...afterCounts.keys()]);
  for (const baseKey of allBaseKeys) {
    const c0 = beforeCounts.get(baseKey) ?? 0;
    const c1 = afterCounts.get(baseKey) ?? 0;
    if ((c0 > 1 || c1 > 1) && c0 !== c1) {
      return true;
    }
  }
  return false;
}

interface ResolvedInsertAnchor {
  insertAt: number;
  v0Order: number;
  linesToInsert: string[];
}

function isLineInsideAutoBlock(doc: ParsedMarkdownDocument, lineIdx: number): boolean {
  return doc.autoBlockRanges.some((range) => lineIdx >= range.startLine && lineIdx <= range.endLine);
}

function resolveDeletedFieldInsertAnchor(
  beforeDoc: ParsedMarkdownDocument,
  afterDoc: ParsedMarkdownDocument,
  deletedSpan: MarkdownFieldSpan
): { ok: true; anchor: ResolvedInsertAnchor } | { ok: false; reason: string } {
  // 标题 h1 缺失时恢复到文件首行
  if (deletedSpan.key === "heading:h1") {
    return {
      ok: true,
      anchor: {
        insertAt: 0,
        v0Order: deletedSpan.startLine,
        linesToInsert: [...deletedSpan.rawLines]
      }
    };
  }

  const sectionSpansBefore = beforeDoc.spans.filter(
    (s) => s.headingOrdinal === deletedSpan.headingOrdinal && !s.inAutoBlock
  );
  const myIndex = sectionSpansBefore.findIndex((s) => s.key === deletedSpan.key);
  if (myIndex < 0) {
    return { ok: false, reason: `未在原稿定位到已删除字段「${deletedSpan.label}」的上下文。` };
  }

  let prevSiblingAfter: MarkdownFieldSpan | null = null;
  for (let i = myIndex - 1; i >= 0; i -= 1) {
    const candidate = afterDoc.spanByKey.get(sectionSpansBefore[i]!.key);
    if (candidate && candidate.headingOrdinal === deletedSpan.headingOrdinal && !candidate.inAutoBlock) {
      prevSiblingAfter = candidate;
      break;
    }
  }

  let nextSiblingAfter: MarkdownFieldSpan | null = null;
  for (let i = myIndex + 1; i < sectionSpansBefore.length; i += 1) {
    const candidate = afterDoc.spanByKey.get(sectionSpansBefore[i]!.key);
    if (candidate && candidate.headingOrdinal === deletedSpan.headingOrdinal && !candidate.inAutoBlock) {
      nextSiblingAfter = candidate;
      break;
    }
  }

  if (prevSiblingAfter && nextSiblingAfter && prevSiblingAfter.endLine >= nextSiblingAfter.startLine) {
    return {
      ok: false,
      reason: `字段「${deletedSpan.label}」的相邻字段顺序已发生变化，无法确定唯一恢复位置。`
    };
  }

  let insertAt: number | null = null;
  if (prevSiblingAfter) {
    insertAt = prevSiblingAfter.endLine + 1;
  } else if (nextSiblingAfter) {
    insertAt = nextSiblingAfter.startLine;
  } else if (deletedSpan.headingOrdinal >= 0) {
    const afterHeading = afterDoc.structuralHeadings[deletedSpan.headingOrdinal];
    if (!afterHeading) {
      return { ok: false, reason: `字段「${deletedSpan.label}」所属小节标题在改后文稿中不存在。` };
    }
    insertAt = afterHeading.lineIdx + 1;
    if (insertAt < afterDoc.lines.length && (afterDoc.lines[insertAt] ?? "").trim() === "") {
      insertAt += 1;
    }
  }

  if (insertAt === null) {
    return {
      ok: false,
      reason: `无法为已删除字段「${deletedSpan.label}」找到唯一锚点。`
    };
  }

  // 禁止将恢复内容插入到任何自动区块内部
  if (
    afterDoc.autoBlockRanges.some(
      (range) => insertAt! > range.startLine && insertAt! <= range.endLine
    )
  ) {
    return {
      ok: false,
      reason: `已删除字段「${deletedSpan.label}」的恢复锚点落入自动区块内部，已拒绝写入。`
    };
  }

  return {
    ok: true,
    anchor: {
      insertAt,
      v0Order: deletedSpan.startLine,
      linesToInsert: [...deletedSpan.rawLines]
    }
  };
}

/**
 * 判定单份改动文稿是否可安全按字段局部保留/撤回；不满足 7 类条件之一时透明降级为整文件审核。
 */
export function assessFilePartialCapability(
  beforeText: string,
  afterText: string,
  relPath: string,
  changeType: ExternalReviewChangeType
): FilePartialCapability {
  // 1) 新增 / 删除文件
  if (changeType !== "modified") {
    return {
      partialCapable: false,
      partialBlockedReason:
        changeType === "added"
          ? "新增文稿不支持按字段局部保留，请直接整份保留或撤销。"
          : "已移除文稿不支持按字段局部保留，请直接整份保留或撤销。",
      editableFieldKeys: [],
      nonEditableFieldKeys: [],
      autoBlockFieldKeys: []
    };
  }

  // 2) 非 .md 文件
  if (!/\.md$/iu.test(relPath.trim())) {
    return {
      partialCapable: false,
      partialBlockedReason: "非 Markdown 配置文件不支持按字段局部保留，请直接整份保留或撤销。",
      editableFieldKeys: [],
      nonEditableFieldKeys: [],
      autoBlockFieldKeys: []
    };
  }

  // 3) 二进制或超 1MB
  if (
    beforeText.includes("\0") ||
    afterText.includes("\0") ||
    Buffer.byteLength(beforeText, "utf8") > MAX_PARTIAL_REVIEW_TEXT_BYTES ||
    Buffer.byteLength(afterText, "utf8") > MAX_PARTIAL_REVIEW_TEXT_BYTES
  ) {
    return {
      partialCapable: false,
      partialBlockedReason: "二进制内容或超过 1MB 的大文件不支持按字段局部保留，请直接整份保留或撤销。",
      editableFieldKeys: [],
      nonEditableFieldKeys: [],
      autoBlockFieldKeys: []
    };
  }

  // 4) 整文件自动生成汇总总单
  if (readGeneratedFileHash(beforeText) !== null || readGeneratedFileHash(afterText) !== null) {
    return {
      partialCapable: false,
      partialBlockedReason: "整份自动生成的汇总总单不支持按字段局部保留，请直接整份保留或撤销。",
      editableFieldKeys: [],
      nonEditableFieldKeys: [],
      autoBlockFieldKeys: []
    };
  }

  const beforeDoc = extractMarkdownFieldSpans(beforeText, relPath);
  const afterDoc = extractMarkdownFieldSpans(afterText, relPath);

  // 6) 未闭合/损坏的自动区块标记或未闭合代码块围栏
  if (beforeDoc.blockIssues.length > 0 || afterDoc.blockIssues.length > 0) {
    return {
      partialCapable: false,
      partialBlockedReason: "文稿中的自动区块标记未闭合或已损坏，已降级为整份审核以防破坏结构。",
      editableFieldKeys: [],
      nonEditableFieldKeys: [],
      autoBlockFieldKeys: []
    };
  }
  if (beforeDoc.hasUnclosedFence || afterDoc.hasUnclosedFence) {
    return {
      partialCapable: false,
      partialBlockedReason: "文稿存在未闭合的代码块围栏，已降级为整份审核以防误切正文。",
      editableFieldKeys: [],
      nonEditableFieldKeys: [],
      autoBlockFieldKeys: []
    };
  }
  if (beforeDoc.hasExtendedFence || afterDoc.hasExtendedFence) {
    return {
      partialCapable: false,
      partialBlockedReason: "文稿包含波浪号（~~~）或四反引号及以上扩展代码块围栏，已降级为整份审核以防误切正文。",
      editableFieldKeys: [],
      nonEditableFieldKeys: [],
      autoBlockFieldKeys: []
    };
  }

  // 5) 退化对比或可编辑变更字段数 <= 1
  const diffs = diffMarkdownFields(beforeText, afterText);
  if (diffs.length === 0) {
    return {
      partialCapable: false,
      partialBlockedReason: "未检测到可拆分的字段改动，请直接整份处理。",
      editableFieldKeys: [],
      nonEditableFieldKeys: [],
      autoBlockFieldKeys: []
    };
  }
  if (diffs.some((d) => DEGENERATE_FIELD_KEYS.has(d.fieldKey))) {
    const isFormatOnly = diffs.length === 1 && diffs[0]?.fieldKey === "format:encoding-eol";
    return {
      partialCapable: false,
      partialBlockedReason: isFormatOnly
        ? "当前仅为文件编码或换行格式变化，请直接整份保留或撤销。"
        : "当前改动为整文级变化，不支持按字段局部保留，请直接整份保留或撤销。",
      editableFieldKeys: [],
      nonEditableFieldKeys: diffs.map((d) => d.fieldKey),
      autoBlockFieldKeys: []
    };
  }

  const editableFieldKeys: string[] = [];
  const nonEditableFieldKeys: string[] = [];
  const autoBlockFieldKeys: string[] = [];
  let hasStraddlingChangedSpan = false;

  for (const diff of diffs) {
    const beforeSpan = beforeDoc.spanByKey.get(diff.fieldKey);
    const afterSpan = afterDoc.spanByKey.get(diff.fieldKey);
    const inAuto = Boolean(beforeSpan?.inAutoBlock || afterSpan?.inAutoBlock);
    if (inAuto) {
      autoBlockFieldKeys.push(diff.fieldKey);
      nonEditableFieldKeys.push(diff.fieldKey);
      continue;
    }
    if (beforeSpan?.straddlesBlockMarker || afterSpan?.straddlesBlockMarker) {
      hasStraddlingChangedSpan = true;
      nonEditableFieldKeys.push(diff.fieldKey);
      continue;
    }
    if (isTechnicalFingerprintLabel(diff.fieldLabel)) {
      nonEditableFieldKeys.push(diff.fieldKey);
      continue;
    }
    editableFieldKeys.push(diff.fieldKey);
  }

  if (hasStraddlingChangedSpan) {
    return {
      partialCapable: false,
      partialBlockedReason: "文稿存在跨越区块标记的正文变动，已降级为整份审核以防破坏标记结构。",
      editableFieldKeys: [],
      nonEditableFieldKeys: diffs.map((d) => d.fieldKey),
      autoBlockFieldKeys
    };
  }

  // 7) 骨架漂移：结构标题层级、区块标记、未映射非空结构行或重复段落序号发生漂移
  if (
    !sameStringArray(beforeDoc.structuralSignature, afterDoc.structuralSignature) ||
    hasDuplicateRawKeyCountShift(beforeDoc, afterDoc)
  ) {
    return {
      partialCapable: false,
      partialBlockedReason: "文稿标题层级、区块标记或段落结构已发生变化（骨架漂移），已降级为整份审核。",
      editableFieldKeys: [],
      nonEditableFieldKeys: diffs.map((d) => d.fieldKey),
      autoBlockFieldKeys
    };
  }

  if (editableFieldKeys.length <= 1) {
    return {
      partialCapable: false,
      partialBlockedReason:
        editableFieldKeys.length === 0
          ? "当前仅含自动区块或技术指纹变化，不支持按字段局部保留，请直接整份保留或撤销。"
          : "当前仅有一处可编辑字段改动，无需局部拆分，请直接整份保留或撤销。",
      editableFieldKeys,
      nonEditableFieldKeys,
      autoBlockFieldKeys
    };
  }

  return {
    partialCapable: true,
    editableFieldKeys,
    nonEditableFieldKeys,
    autoBlockFieldKeys
  };
}

type MergeSpanOp =
  | {
      kind: "replace";
      fieldKey: string;
      startLine: number;
      endLine: number;
      replacementLines: string[];
    }
  | {
      kind: "delete";
      fieldKey: string;
      startLine: number;
      endLine: number;
      replacementLines: [];
    }
  | {
      kind: "insert";
      fieldKey: string;
      insertAt: number;
      v0Order: number;
      replacementLines: string[];
    };

/**
 * 4 道护栏字段级局部合并引擎（纯内存，零磁盘写入）：
 * - 护栏 1：分区完整性与禁区保护（互斥、覆盖全部可编辑字段，严禁撤回自动区或隐藏技术指纹）；
 * - 护栏 2：严格行段不重叠与锚点唯一性校验；
 * - 护栏 3：保 BOM / EOL / 末尾换行的逆序安全拼接；
 * - 护栏 4：落盘前内存往返 diff 自证（确认保留/撤回/未改/自动区零意外漂移）。
 */
export function computePartialFieldMerge(
  beforeText: string,
  afterText: string,
  relPath: string,
  selection: PartialFieldMergeSelection
): PartialFieldMergeResult {
  const capability = assessFilePartialCapability(beforeText, afterText, relPath, "modified");
  const keepKeys = [...new Set(selection.keepFieldKeys.map((k) => k.trim()).filter((k) => k.length > 0))];
  const revertKeys = [...new Set(selection.revertFieldKeys.map((k) => k.trim()).filter((k) => k.length > 0))];

  const keepSet = new Set(keepKeys);
  const revertSet = new Set(revertKeys);
  const editableSet = new Set(capability.editableFieldKeys);
  const nonEditableSet = new Set(capability.nonEditableFieldKeys);
  const autoBlockSet = new Set(capability.autoBlockFieldKeys);

  // 护栏 1：互斥校验与禁区保护
  for (const key of keepSet) {
    if (revertSet.has(key)) {
      return {
        ok: false,
        code: "review-partial-invalid-selection",
        message: `字段「${key}」不能同时出现在保留列表与撤回列表中。`
      };
    }
  }
  for (const key of revertSet) {
    if (autoBlockSet.has(key) || nonEditableSet.has(key)) {
      return {
        ok: false,
        code: "review-partial-invalid-selection",
        message: `字段「${key}」属于自动区块或只读技术字段，禁止撤回。`
      };
    }
  }
  for (const key of keepSet) {
    if (autoBlockSet.has(key) || nonEditableSet.has(key)) {
      return {
        ok: false,
        code: "review-partial-invalid-selection",
        message: `字段「${key}」属于自动区块或只读技术字段，无需手动选择。`
      };
    }
  }

  // 检查是否覆盖全部可编辑字段（在降级为单字段时仍允许全留/全撤路由，否则校验 partialCapable）
  if (editableSet.size === 0) {
    return {
      ok: false,
      code: "review-partial-not-capable",
      message: capability.partialBlockedReason ?? "当前文稿不支持按字段局部保留，请直接整份保留或撤销。"
    };
  }

  for (const key of keepSet) {
    if (!editableSet.has(key)) {
      return {
        ok: false,
        code: "review-partial-invalid-selection",
        message: `保留列表中包含未知或不可编辑字段：${key}。`
      };
    }
  }
  for (const key of revertSet) {
    if (!editableSet.has(key)) {
      return {
        ok: false,
        code: "review-partial-invalid-selection",
        message: `撤回列表中包含未知或不可编辑字段：${key}。`
      };
    }
  }

  const missingKeys = capability.editableFieldKeys.filter((k) => !keepSet.has(k) && !revertSet.has(k));
  if (missingKeys.length > 0) {
    return {
      ok: false,
      code: "review-partial-invalid-selection",
      message: `勾选分区不完整，缺少可编辑字段：${missingKeys.join("、")}。`
    };
  }

  if (revertKeys.length === 0) {
    return {
      ok: true,
      mode: "keep-all",
      mergedText: afterText,
      keptFieldKeys: keepKeys,
      revertedFieldKeys: []
    };
  }
  if (keepKeys.length === 0) {
    return {
      ok: true,
      mode: "revert-all",
      mergedText: beforeText,
      keptFieldKeys: [],
      revertedFieldKeys: revertKeys
    };
  }

  if (!capability.partialCapable) {
    return {
      ok: false,
      code: "review-partial-not-capable",
      message: capability.partialBlockedReason ?? "当前文稿不支持按字段局部保留，请直接整份保留或撤销。"
    };
  }

  // 护栏 2：严格行段不重叠校验与精确锚点定位
  const beforeDoc = extractMarkdownFieldSpans(beforeText, relPath);
  const afterDoc = extractMarkdownFieldSpans(afterText, relPath);

  const rangeOps: Array<Extract<MergeSpanOp, { kind: "replace" | "delete" }>> = [];
  const insertOps: Array<Extract<MergeSpanOp, { kind: "insert" }>> = [];

  for (const key of revertKeys) {
    const beforeSpan = beforeDoc.spanByKey.get(key);
    const afterSpan = afterDoc.spanByKey.get(key);
    if (beforeSpan && afterSpan) {
      if (
        beforeSpan.inAutoBlock ||
        afterSpan.inAutoBlock ||
        beforeSpan.straddlesBlockMarker ||
        afterSpan.straddlesBlockMarker
      ) {
        return {
          ok: false,
          code: "review-partial-merge-conflict",
          message: `字段「${afterSpan.label}」触及自动区块或区块标记，已中止合并。`
        };
      }
      rangeOps.push({
        kind: "replace",
        fieldKey: key,
        startLine: afterSpan.startLine,
        endLine: afterSpan.endLine,
        replacementLines: [...beforeSpan.rawLines]
      });
    } else if (!beforeSpan && afterSpan) {
      if (afterSpan.inAutoBlock || afterSpan.straddlesBlockMarker) {
        return {
          ok: false,
          code: "review-partial-merge-conflict",
          message: `新增字段「${afterSpan.label}」触及自动区块或区块标记，已中止合并。`
        };
      }
      rangeOps.push({
        kind: "delete",
        fieldKey: key,
        startLine: afterSpan.startLine,
        endLine: afterSpan.endLine,
        replacementLines: []
      });
    } else if (beforeSpan && !afterSpan) {
      if (beforeSpan.inAutoBlock || beforeSpan.straddlesBlockMarker) {
        return {
          ok: false,
          code: "review-partial-merge-conflict",
          message: `已删除字段「${beforeSpan.label}」触及自动区块或区块标记，已中止合并。`
        };
      }
      const anchored = resolveDeletedFieldInsertAnchor(beforeDoc, afterDoc, beforeSpan);
      if (!anchored.ok) {
        return {
          ok: false,
          code: "review-partial-merge-conflict",
          message: anchored.reason
        };
      }
      insertOps.push({
        kind: "insert",
        fieldKey: key,
        insertAt: anchored.anchor.insertAt,
        v0Order: anchored.anchor.v0Order,
        replacementLines: anchored.anchor.linesToInsert
      });
    } else {
      return {
        ok: false,
        code: "review-partial-merge-conflict",
        message: `字段「${key}」在改前与改后文稿中均未定位到行段，已中止合并。`
      };
    }
  }

  rangeOps.sort((a, b) => a.startLine - b.startLine);
  for (let i = 0; i < rangeOps.length; i += 1) {
    const op = rangeOps[i]!;
    if (op.startLine < 0 || op.endLine < op.startLine || op.endLine >= afterDoc.lines.length) {
      return {
        ok: false,
        code: "review-partial-merge-conflict",
        message: `字段「${op.fieldKey}」行段范围越界，已中止合并。`
      };
    }
    for (let l = op.startLine; l <= op.endLine; l += 1) {
      if (isLineInsideAutoBlock(afterDoc, l)) {
        return {
          ok: false,
          code: "review-partial-merge-conflict",
          message: `字段「${op.fieldKey}」行段与自动区块重叠，已中止合并。`
        };
      }
    }
    if (i > 0) {
      const prev = rangeOps[i - 1]!;
      if (prev.endLine >= op.startLine) {
        return {
          ok: false,
          code: "review-partial-merge-conflict",
          message: `字段「${prev.fieldKey}」与「${op.fieldKey}」行段存在重叠，已中止合并。`
        };
      }
    }
  }

  for (const ins of insertOps) {
    if (ins.insertAt < 0 || ins.insertAt > afterDoc.lines.length) {
      return {
        ok: false,
        code: "review-partial-merge-conflict",
        message: `字段「${ins.fieldKey}」恢复锚点越界，已中止合并。`
      };
    }
    // 禁止插入点落入任何修改/删除行段内部
    if (rangeOps.some((op) => ins.insertAt > op.startLine && ins.insertAt <= op.endLine)) {
      return {
        ok: false,
        code: "review-partial-merge-conflict",
        message: `字段「${ins.fieldKey}」恢复锚点与待替换行段冲突，已中止合并。`
      };
    }
  }

  // 护栏 3：保格式逆序拼接（同一位置先执行 replace/delete 再执行 insert，且同一 insertAt 按原稿顺序保持相对位置）
  const workingLines = [...afterDoc.lines];

  const groupedInserts = new Map<number, Array<Extract<MergeSpanOp, { kind: "insert" }>>>();
  for (const ins of insertOps) {
    const list = groupedInserts.get(ins.insertAt) ?? [];
    list.push(ins);
    groupedInserts.set(ins.insertAt, list);
  }
  for (const list of groupedInserts.values()) {
    list.sort((a, b) => a.v0Order - b.v0Order);
  }

  type ScheduledEdit =
    | { pos: number; priority: 0; op: Extract<MergeSpanOp, { kind: "replace" | "delete" }> }
    | { pos: number; priority: 1; ops: Array<Extract<MergeSpanOp, { kind: "insert" }>> };

  const scheduled: ScheduledEdit[] = [
    ...rangeOps.map((op) => ({ pos: op.startLine, priority: 0 as const, op })),
    ...[...groupedInserts.entries()].map(([pos, ops]) => ({ pos, priority: 1 as const, ops }))
  ];

  // 从高行号向低行号逆序应用；同一起点时先处理 replace/delete（priority 0），再在其前方 insert（priority 1）
  scheduled.sort((a, b) => {
    if (b.pos !== a.pos) return b.pos - a.pos;
    return a.priority - b.priority;
  });

  for (const item of scheduled) {
    if (item.priority === 0) {
      const { op } = item;
      const deleteCount = op.endLine - op.startLine + 1;
      workingLines.splice(op.startLine, deleteCount, ...op.replacementLines);
      if (
        op.kind === "delete" &&
        op.startLine > 0 &&
        op.startLine < workingLines.length &&
        workingLines[op.startLine - 1] === "" &&
        workingLines[op.startLine] === ""
      ) {
        workingLines.splice(op.startLine, 1);
      }
    } else {
      const linesToInsert: string[] = [];
      for (const ins of item.ops) {
        linesToInsert.push(...ins.replacementLines);
      }
      workingLines.splice(item.pos, 0, ...linesToInsert);
    }
  }

  const mergedText = serializePreservingFormat(workingLines, {
    hasBom: beforeDoc.hasBom,
    eol: beforeDoc.hasEol ? beforeDoc.eol : afterDoc.hasEol ? afterDoc.eol : "\n",
    hasTrailingNewline: beforeDoc.hasTrailingNewline
  });

  // 护栏 4：落盘前内存往返自证（Round-Trip Verification）
  const mergedDoc = extractMarkdownFieldSpans(mergedText, relPath);
  if (mergedDoc.blockIssues.length > 0 || mergedDoc.hasUnclosedFence || mergedDoc.hasExtendedFence) {
    return {
      ok: false,
      code: "review-partial-merge-conflict",
      message: "合并后的文稿区块标记或代码围栏校验未通过，已中止写盘，请改用整份保留或撤销。"
    };
  }

  // 自动区块必须与改后文稿 100% 逐块一致，杜绝误改自动区块或损坏哈希
  if (mergedDoc.autoBlockRanges.length !== afterDoc.autoBlockRanges.length) {
    return {
      ok: false,
      code: "review-partial-merge-conflict",
      message: "合并结果中的自动区块数量发生意外变化，已中止写盘，请改用整份保留或撤销。"
    };
  }
  for (let i = 0; i < afterDoc.autoBlockRanges.length; i += 1) {
    const expectedBlock = afterDoc.autoBlockRanges[i]!;
    const actualBlock = mergedDoc.autoBlockRanges[i]!;
    if (actualBlock.name !== expectedBlock.name || actualBlock.body !== expectedBlock.body) {
      return {
        ok: false,
        code: "review-partial-merge-conflict",
        message: `自动区块「${expectedBlock.name}」在合并过程中发生意外漂移，已中止写盘。`
      };
    }
  }

  const diffsFromBefore = diffMarkdownFields(beforeText, mergedText);
  const diffsToAfter = diffMarkdownFields(mergedText, afterText);

  if (
    diffsFromBefore.some((d) => DEGENERATE_FIELD_KEYS.has(d.fieldKey)) ||
    diffsToAfter.some((d) => DEGENERATE_FIELD_KEYS.has(d.fieldKey))
  ) {
    return {
      ok: false,
      code: "review-partial-merge-conflict",
      message: "合并结果的往返差异退化为整文变化，已中止写盘，请改用整份保留或撤销。"
    };
  }

  const beforeFieldValue = new Map(beforeDoc.spans.map((s) => [s.key, s.normalizedValue]));
  const afterFieldValue = new Map(afterDoc.spans.map((s) => [s.key, s.normalizedValue]));
  const mergedFieldValue = new Map(mergedDoc.spans.map((s) => [s.key, s.normalizedValue]));

  // 断言 1：保留字段在 mergedText 中必须与 afterText 一致
  for (const key of keepSet) {
    if (mergedFieldValue.get(key) !== afterFieldValue.get(key)) {
      return {
        ok: false,
        code: "review-partial-merge-conflict",
        message: `保留字段「${key}」往返校验不一致，已中止写盘，请改用整份保留或撤销。`
      };
    }
  }

  // 断言 2：撤回字段在 mergedText 中必须与 beforeText 一致
  for (const key of revertSet) {
    if (mergedFieldValue.get(key) !== beforeFieldValue.get(key)) {
      return {
        ok: false,
        code: "review-partial-merge-conflict",
        message: `撤回字段「${key}」往返校验不一致，已中止写盘，请改用整份保留或撤销。`
      };
    }
  }

  // 断言 3：before -> merged 的差异集合只允许包含 keepFieldKeys 与未触碰的 nonEditableFieldKeys
  for (const diff of diffsFromBefore) {
    if (keepSet.has(diff.fieldKey)) continue;
    if (nonEditableSet.has(diff.fieldKey) && mergedFieldValue.get(diff.fieldKey) === afterFieldValue.get(diff.fieldKey)) {
      continue;
    }
    return {
      ok: false,
      code: "review-partial-merge-conflict",
      message: `往返校验发现非预期变动字段「${diff.fieldLabel}」，已中止写盘，请改用整份保留或撤销。`
    };
  }

  // 断言 4：merged -> after 的差异集合必须严格等于 revertFieldKeys（零意外漂移）
  const revertedActualKeys = new Set(diffsToAfter.map((d) => d.fieldKey));
  if (revertedActualKeys.size !== revertSet.size) {
    return {
      ok: false,
      code: "review-partial-merge-conflict",
      message: "往返校验发现撤回字段集合不完全一致，已中止写盘，请改用整份保留或撤销。"
    };
  }
  for (const key of revertSet) {
    if (!revertedActualKeys.has(key)) {
      return {
        ok: false,
        code: "review-partial-merge-conflict",
        message: `撤回字段「${key}」未能在往返校验中确认还原，已中止写盘，请改用整份保留或撤销。`
      };
    }
  }

  // 断言 5：所有未变更字段与禁区字段均与改前/改后保持精确一致
  const allKnownKeys = new Set([...beforeFieldValue.keys(), ...afterFieldValue.keys(), ...mergedFieldValue.keys()]);
  for (const key of allKnownKeys) {
    if (editableSet.has(key)) continue;
    const expected = afterFieldValue.get(key);
    const actual = mergedFieldValue.get(key);
    if (actual !== expected) {
      return {
        ok: false,
        code: "review-partial-merge-conflict",
        message: `非编辑字段「${key}」发生意外漂移，已中止写盘，请改用整份保留或撤销。`
      };
    }
  }

  return {
    ok: true,
    mode: "partial",
    mergedText,
    keptFieldKeys: keepKeys,
    revertedFieldKeys: revertKeys
  };
}
