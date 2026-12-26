import fs from "fs-extra";
import fsp from "node:fs/promises";
import path from "node:path";

import { assertNoSymlinkInsideRoot, compareCodePoints, isSameOrInsidePath, writeTextAtomic } from "./fs-utils.js";
import { readProjectConfig } from "./project-config.js";
import { withProjectFileLock } from "./project-file-lock.js";

export const AVW_REVIEW_ANNOTATIONS_REL_PATH = ".cranefilm/review-annotations.json";
export const REVISION_ANNOTATION_REL_PATH = "文档/智能体工作区/待返修批注.md";
export const ANNOTATIONS_MANAGED_START = "<!-- avw:annotations:start -->";
export const ANNOTATIONS_MANAGED_END = "<!-- avw:annotations:end -->";
export const LEGACY_NOTES_HEADING = "## 历史自由格式批注（升级前留痕）";

const ANNOTATION_ID_PATTERN = /^ANN-\d{3,}$/u;
const MAX_RECENT_RESOLVED_IN_PROJECTION = 20;

export type ReviewAnnotationStatus = "open" | "resolved";

export interface ReviewAnnotationRecord {
  id: string;
  status: ReviewAnnotationStatus;
  createdAt: string;
  updatedAt: string;
  batchId?: string;
  batchTitle?: string;
  relPath: string;
  fieldKey?: string;
  fieldLabel?: string;
  originalExcerpt?: string;
  instruction: string;
  resolvedAt?: string;
  resolvedByBatchId?: string;
  resolvedBy?: "push" | "manual";
  resolutionNote?: string;
  reopenedAt?: string;
  reopenCount?: number;
}

export interface ReviewAnnotationsFile {
  schemaVersion: 1;
  nextSeq: number;
  updatedAt: string;
  annotations: ReviewAnnotationRecord[];
}

export type ReviewAnnotationErrorCode =
  | "review-annotations-corrupt"
  | "review-annotation-not-found"
  | "review-annotation-invalid-input"
  | "path-refused";

export class ReviewAnnotationError extends Error {
  readonly code: ReviewAnnotationErrorCode;
  readonly httpStatus: 400 | 404 | 500;

  constructor(code: ReviewAnnotationErrorCode, httpStatus: 400 | 404 | 500, message: string) {
    super(message);
    this.name = "ReviewAnnotationError";
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

export function isReviewAnnotationError(error: unknown): error is ReviewAnnotationError {
  if (error instanceof ReviewAnnotationError) return true;
  if (!error || typeof error !== "object") return false;
  const candidate = error as { name?: unknown; code?: unknown; httpStatus?: unknown; message?: unknown };
  return (
    candidate.name === "ReviewAnnotationError" &&
    typeof candidate.code === "string" &&
    (candidate.httpStatus === 400 || candidate.httpStatus === 404 || candidate.httpStatus === 500) &&
    typeof candidate.message === "string"
  );
}

export type ReadReviewAnnotationsResult =
  | {
      ok: true;
      data: ReviewAnnotationsFile;
      hasLegacyNotes: boolean;
      annotationsRelPath: string;
      markdownRelPath: string;
    }
  | {
      ok: false;
      error: {
        code: "review-annotations-corrupt";
        message: string;
      };
      hasLegacyNotes: boolean;
      annotationsRelPath: string;
      markdownRelPath: string;
    };

export type ListReviewAnnotationsResult =
  | {
      ok: true;
      annotations: ReviewAnnotationRecord[];
      openCount: number;
      resolvedCount: number;
      totalCount: number;
      hasLegacyNotes: boolean;
      updatedAt: string;
      annotationsRelPath: string;
      markdownRelPath: string;
    }
  | {
      ok: false;
      error: {
        code: "review-annotations-corrupt";
        message: string;
      };
      hasLegacyNotes: boolean;
      annotationsRelPath: string;
      markdownRelPath: string;
    };

export interface CreateReviewAnnotationInput {
  batchId?: string;
  batchTitle?: string;
  relPath: string;
  fieldKey?: string;
  fieldLabel?: string;
  originalExcerpt?: string;
  instruction: string;
}

export interface CreateReviewAnnotationResult {
  record: ReviewAnnotationRecord;
  annotationId: string;
  status: ReviewAnnotationStatus;
  annotationRelPath: string;
  annotationsRelPath: string;
  writtenAt: string;
  clipboardText: string;
  openCount: number;
  resolvedCount: number;
  hasLegacyNotes: boolean;
}

export interface UpdateReviewAnnotationStatusInput {
  annotationId: string;
  status: ReviewAnnotationStatus;
  resolvedBy?: "push" | "manual";
  resolvedByBatchId?: string;
  resolutionNote?: string;
}

export interface UpdateReviewAnnotationStatusResult {
  record: ReviewAnnotationRecord;
  openCount: number;
  resolvedCount: number;
  hasLegacyNotes: boolean;
}

export interface ResolveAnnotationsForPushPlan {
  resolvedAnnotationIds: string[];
  warnings: string[];
  nextData: ReviewAnnotationsFile | null;
}

export interface ResolveAnnotationsForPushResult {
  resolvedAnnotationIds: string[];
  warnings: string[];
}

export interface ReopenAnnotationsForRevertedBatchResult {
  reopenedAnnotationIds: string[];
}

function emptyAnnotationsFile(): ReviewAnnotationsFile {
  return {
    schemaVersion: 1,
    nextSeq: 1,
    updatedAt: "",
    annotations: []
  };
}

function annotationsJsonAbsPath(projectRoot: string): string {
  return path.join(projectRoot, ".cranefilm", "review-annotations.json");
}

function annotationsMarkdownAbsPath(projectRoot: string): string {
  return path.join(projectRoot, "文档", "智能体工作区", "待返修批注.md");
}

function formatAnnotationId(seq: number): string {
  return `ANN-${String(seq).padStart(3, "0")}`;
}

function parseAnnotationSeq(id: string): number {
  const matched = id.match(/^ANN-(\d{3,})$/u);
  if (!matched?.[1]) return 0;
  const parsed = Number.parseInt(matched[1], 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0;
}

function normalizePosix(value: string): string {
  return value.replace(/\\/gu, "/").replace(/\/+/gu, "/").replace(/^\.\//u, "");
}

async function normalizeAndValidateRelPath(projectRoot: string, rawRelPath: string): Promise<string> {
  const trimmed = typeof rawRelPath === "string" ? rawRelPath.trim() : "";
  if (trimmed.length === 0) {
    throw new ReviewAnnotationError("path-refused", 400, "relPath 不能为空。");
  }
  if (trimmed.includes("\0")) {
    throw new ReviewAnnotationError("path-refused", 400, "relPath 包含非法空字节。");
  }
  if (path.isAbsolute(trimmed) || /^[A-Za-z]:/u.test(trimmed) || trimmed.startsWith("/") || trimmed.startsWith("\\")) {
    throw new ReviewAnnotationError("path-refused", 400, `relPath 必须是项目内的相对路径（收到：${trimmed}）。`);
  }

  const normalizedPosix = normalizePosix(trimmed);
  const segments = normalizedPosix.split("/").filter((seg) => seg.length > 0);
  if (segments.length === 0 || segments.some((seg) => seg === "." || seg === "..")) {
    throw new ReviewAnnotationError("path-refused", 400, `relPath 包含非法路径段：${trimmed}`);
  }

  const resolvedRoot = path.resolve(projectRoot);
  const resolvedTarget = path.resolve(resolvedRoot, ...segments);
  if (resolvedTarget === resolvedRoot || !isSameOrInsidePath(resolvedRoot, resolvedTarget)) {
    throw new ReviewAnnotationError("path-refused", 400, `relPath 逃逸出项目根目录：${trimmed}`);
  }

  if (await fs.pathExists(resolvedRoot)) {
    const realRoot = await fs.realpath(resolvedRoot);
    let cursor = resolvedRoot;
    let deepestExisting = resolvedRoot;
    for (let i = 0; i < segments.length; i += 1) {
      cursor = path.join(cursor, segments[i]!);
      try {
        const stat = await fs.lstat(cursor);
        if (stat.isSymbolicLink()) {
          const linkReal = await fs.realpath(cursor).catch(() => null);
          if (!linkReal || !isSameOrInsidePath(realRoot, linkReal)) {
            throw new ReviewAnnotationError("path-refused", 400, `路径包含越界符号链接：${trimmed}`);
          }
        }
        if (i < segments.length - 1) {
          deepestExisting = cursor;
        }
      } catch (error: unknown) {
        if (isReviewAnnotationError(error)) {
          throw error;
        }
        if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
          break;
        }
        throw error;
      }
    }
    const realDeepest = await fs.realpath(deepestExisting).catch(() => null);
    if (!realDeepest || !isSameOrInsidePath(realRoot, realDeepest)) {
      throw new ReviewAnnotationError("path-refused", 400, `路径解析后越出项目根目录：${trimmed}`);
    }
  }

  return segments.join("/");
}

async function assertSafeAnnotationWriteTarget(resolvedRoot: string, targetAbs: string, label: string): Promise<void> {
  await assertNoSymlinkInsideRoot(resolvedRoot, targetAbs, label);
  const stat = await fsp.lstat(targetAbs).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return null;
    throw error;
  });
  if (stat !== null) {
    if (stat.isSymbolicLink() || stat.isDirectory()) {
      throw new ReviewAnnotationError("path-refused", 400, `${label} 不是普通文件，已拒绝写入。`);
    }
  }
}

/**
 * 预先校验返修工单事实源 JSON 与投影 Markdown 写入目标均为项目内安全的非符号链接普通文件/待创建路径。
 */
export async function assertSafeAnnotationWriteTargetsUnlocked(projectRoot: string): Promise<void> {
  const resolvedRoot = path.resolve(projectRoot);
  await assertSafeAnnotationWriteTarget(resolvedRoot, annotationsJsonAbsPath(resolvedRoot), "返修工单事实源");
  await assertSafeAnnotationWriteTarget(resolvedRoot, annotationsMarkdownAbsPath(resolvedRoot), "待返修批注文档");
}

function cleanSingleLine(text: string): string {
  return text.replace(/[\r\n]+/gu, " ").trim();
}

/**
 * A1-10：将行内元信息安全转义为无内嵌反引号的 inline code，防止绝对路径或相对链接误触发 verify。
 */
export function toSafeInlineCode(text: string): string {
  return `\`${cleanSingleLine(text).replace(/`/gu, "'")}\``;
}

/**
 * A1-10：根据正文内最长连续反引号长度自适应升级围栏宽度，防止嵌套代码块破坏 Markdown 隔离。
 */
export function buildAdaptiveCodeFence(lines: readonly string[]): string[] {
  if (lines.length === 0) return [];
  const joined = lines.join("\n");
  let maxTicks = 0;
  for (const matched of joined.matchAll(/`+/gu)) {
    if (matched[0].length > maxTicks) {
      maxTicks = matched[0].length;
    }
  }
  const fence = "`".repeat(Math.max(3, maxTicks + 1));
  return [`${fence}text`, ...lines, fence];
}

function sanitizeCliDoubleQuoted(raw: string, maxLen?: number): string {
  let cleaned = raw
    .replace(/[\r\n\t\x00-\x1f\x7f]+/gu, " ")
    .replace(/["`]/gu, "'")
    .replace(/\$/gu, "")
    .replace(/\\/gu, "/")
    .replace(/\s{2,}/gu, " ")
    .trim();
  if (maxLen !== undefined && cleaned.length > maxLen) {
    cleaned = cleaned.slice(0, maxLen).trim();
  }
  return cleaned;
}

/**
 * 规范化工单编号入参：支持重复传参、逗号（中英文）分隔、去空白、转大写并校验 `^ANN-\d{3,}$`。
 */
export function normalizeAnnotationIds(
  raw: string | readonly string[] | undefined
): { validIds: string[]; invalidIds: string[] } {
  const validIds: string[] = [];
  const invalidIds: string[] = [];
  const seenValid = new Set<string>();
  const seenInvalid = new Set<string>();
  const rawList = raw === undefined ? [] : typeof raw === "string" ? [raw] : raw;

  for (const entry of rawList) {
    if (typeof entry !== "string") continue;
    for (const part of entry.split(/[,，]/u)) {
      const trimmed = part.trim();
      if (trimmed.length === 0) continue;
      const upper = trimmed.toUpperCase();
      if (ANNOTATION_ID_PATTERN.test(upper)) {
        if (!seenValid.has(upper)) {
          seenValid.add(upper);
          validIds.push(upper);
        }
      } else if (!seenInvalid.has(trimmed)) {
        seenInvalid.add(trimmed);
        invalidIds.push(trimmed);
      }
    }
  }

  return { validIds, invalidIds };
}

function isValidAnnotationRecord(candidate: unknown): candidate is ReviewAnnotationRecord {
  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
    return false;
  }
  const rec = candidate as Record<string, unknown>;
  if (typeof rec.id !== "string" || !ANNOTATION_ID_PATTERN.test(rec.id)) return false;
  if (rec.status !== "open" && rec.status !== "resolved") return false;
  if (typeof rec.createdAt !== "string" || typeof rec.updatedAt !== "string") return false;
  if (typeof rec.relPath !== "string" || rec.relPath.trim().length === 0) return false;
  if (typeof rec.instruction !== "string") return false;

  const optionalStrings = [
    "batchId",
    "batchTitle",
    "fieldKey",
    "fieldLabel",
    "originalExcerpt",
    "resolvedAt",
    "resolvedByBatchId",
    "resolutionNote",
    "reopenedAt"
  ] as const;
  for (const key of optionalStrings) {
    if (rec[key] !== undefined && typeof rec[key] !== "string") {
      return false;
    }
  }
  if (rec.resolvedBy !== undefined && rec.resolvedBy !== "push" && rec.resolvedBy !== "manual") {
    return false;
  }
  if (
    rec.reopenCount !== undefined &&
    (typeof rec.reopenCount !== "number" || !Number.isSafeInteger(rec.reopenCount) || rec.reopenCount < 0)
  ) {
    return false;
  }
  return true;
}

function parseAnnotationsFileStrict(rawText: string): ReviewAnnotationsFile | { error: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (error: unknown) {
    return {
      error: `返修工单文件 ${AVW_REVIEW_ANNOTATIONS_REL_PATH} JSON 解析失败：${error instanceof Error ? error.message : String(error)}`
    };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { error: `返修工单文件 ${AVW_REVIEW_ANNOTATIONS_REL_PATH} 根结构必须是对象。` };
  }
  const candidate = parsed as Record<string, unknown>;
  if (candidate.schemaVersion !== 1) {
    return { error: `返修工单文件 ${AVW_REVIEW_ANNOTATIONS_REL_PATH} 的 schemaVersion 无效（仅支持 1）。` };
  }
  if (typeof candidate.nextSeq !== "number" || !Number.isSafeInteger(candidate.nextSeq) || candidate.nextSeq < 1) {
    return { error: `返修工单文件 ${AVW_REVIEW_ANNOTATIONS_REL_PATH} 的 nextSeq 必须是正整数。` };
  }
  if (typeof candidate.updatedAt !== "string") {
    return { error: `返修工单文件 ${AVW_REVIEW_ANNOTATIONS_REL_PATH} 的 updatedAt 必须是字符串。` };
  }
  if (!Array.isArray(candidate.annotations)) {
    return { error: `返修工单文件 ${AVW_REVIEW_ANNOTATIONS_REL_PATH} 的 annotations 必须是数组。` };
  }
  const seenIds = new Set<string>();
  for (let idx = 0; idx < candidate.annotations.length; idx += 1) {
    const entry = candidate.annotations[idx];
    if (!isValidAnnotationRecord(entry)) {
      return { error: `返修工单文件 ${AVW_REVIEW_ANNOTATIONS_REL_PATH} 第 ${idx + 1} 条记录格式无效。` };
    }
    if (seenIds.has(entry.id)) {
      return { error: `返修工单文件 ${AVW_REVIEW_ANNOTATIONS_REL_PATH} 存在重复工单编号：${entry.id}。` };
    }
    seenIds.add(entry.id);
  }
  return {
    schemaVersion: 1,
    nextSeq: candidate.nextSeq,
    updatedAt: candidate.updatedAt,
    annotations: candidate.annotations as ReviewAnnotationRecord[]
  };
}

const DEFAULT_MANAGED_HEADER_LINES: readonly string[] = [
  "# 待返修批注",
  "",
  "> 本文件由系统根据 `.cranefilm/review-annotations.json` 自动投影生成。请勿手工修改受管区域内的结构化工单；受管区末尾之后的历史或补充手写内容会被无损保留。",
  "> 外部智能体完成修改并运行 `content assemble` 与 `verify` 后，请执行 `cranefilm review push --resolves <工单号>`（或 MCP `review_push` 传入 `resolves`）自动核销对应返修工单。"
];

const DEFAULT_MANAGED_HEADER_TEXT = DEFAULT_MANAGED_HEADER_LINES.join("\n").trim();

interface MarkdownFenceState {
  char: "`" | "~";
  len: number;
}

function findTopLevelManagedBoundaryLines(lines: readonly string[]): {
  startLineIdx: number;
  endLineIdx: number;
} {
  let fence: MarkdownFenceState | null = null;
  let startLineIdx = -1;
  let endLineIdx = -1;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    const fenceMatch = line.match(/^[ ]{0,3}(`{3,}|~{3,})(.*)$/u);
    if (fenceMatch) {
      const marker = fenceMatch[1]!;
      const char = marker[0] as "`" | "~";
      const len = marker.length;
      const rest = fenceMatch[2] ?? "";
      if (fence === null) {
        if (!(char === "`" && rest.includes("`"))) {
          fence = { char, len };
        }
      } else if (char === fence.char && len >= fence.len && rest.trim().length === 0) {
        fence = null;
      }
      continue;
    }

    if (fence !== null) {
      continue;
    }

    const trimmed = line.trim();
    if (startLineIdx < 0) {
      if (trimmed === ANNOTATIONS_MANAGED_START) {
        startLineIdx = i;
      }
    } else if (trimmed === ANNOTATIONS_MANAGED_END) {
      endLineIdx = i;
      break;
    }
  }

  return { startLineIdx, endLineIdx };
}

function wrapAsLegacyNotes(rawNormalizedText: string): string {
  const trimmed = rawNormalizedText.trim();
  if (trimmed.length === 0) return "";
  return trimmed.startsWith(LEGACY_NOTES_HEADING) ? trimmed : `${LEGACY_NOTES_HEADING}\n\n${trimmed}`;
}

function extractCustomPrefixNotes(prefixRaw: string): string {
  const trimmed = prefixRaw.trim();
  if (trimmed.length === 0 || trimmed === DEFAULT_MANAGED_HEADER_TEXT) {
    return "";
  }
  if (trimmed.startsWith(DEFAULT_MANAGED_HEADER_TEXT)) {
    return trimmed.slice(DEFAULT_MANAGED_HEADER_TEXT.length).trim();
  }
  return trimmed;
}

function combinePreservedPrefixAndTail(customPrefix: string, tail: string): string {
  if (customPrefix.length === 0) {
    return tail;
  }
  if (tail.length === 0) {
    return wrapAsLegacyNotes(customPrefix);
  }
  if (tail.startsWith(LEGACY_NOTES_HEADING)) {
    const tailBody = tail.slice(LEGACY_NOTES_HEADING.length).trim();
    return tailBody.length > 0
      ? `${LEGACY_NOTES_HEADING}\n\n${customPrefix}\n\n${tailBody}`
      : `${LEGACY_NOTES_HEADING}\n\n${customPrefix}`;
  }
  if (customPrefix.startsWith(LEGACY_NOTES_HEADING)) {
    return `${customPrefix}\n\n${tail}`;
  }
  return `${LEGACY_NOTES_HEADING}\n\n${customPrefix}\n\n${tail}`;
}

function inspectMarkdownLegacyState(
  rawMarkdown: string | null,
  options: { hasAnnotationsJson?: boolean } = {}
): {
  hasLegacyNotes: boolean;
  preservedTail: string;
  eol: "\r\n" | "\n";
} {
  if (rawMarkdown === null) {
    return { hasLegacyNotes: false, preservedTail: "", eol: "\n" };
  }
  const eol: "\r\n" | "\n" = rawMarkdown.includes("\r\n") ? "\r\n" : "\n";
  if (rawMarkdown.trim().length === 0) {
    return { hasLegacyNotes: false, preservedTail: "", eol };
  }

  const normalized = rawMarkdown.replace(/\r\n?/gu, "\n");
  // 若 .cranefilm/review-annotations.json 尚不存在（首次升级迁移），无论原 待返修批注.md 写了什么都整篇无损保入 preservedTail
  if (options.hasAnnotationsJson === false) {
    const wrapped = wrapAsLegacyNotes(normalized);
    return { hasLegacyNotes: true, preservedTail: wrapped, eol };
  }

  const lines = normalized.split("\n");
  const { startLineIdx, endLineIdx } = findTopLevelManagedBoundaryLines(lines);
  if (startLineIdx < 0 || endLineIdx < 0) {
    const wrapped = wrapAsLegacyNotes(normalized);
    return { hasLegacyNotes: true, preservedTail: wrapped, eol };
  }

  const prefixText = lines.slice(0, startLineIdx).join("\n");
  const customPrefix = extractCustomPrefixNotes(prefixText);
  const tail = lines.slice(endLineIdx + 1).join("\n").trim();
  const preservedTail = combinePreservedPrefixAndTail(customPrefix, tail);
  return {
    hasLegacyNotes: preservedTail.length > 0,
    preservedTail,
    eol
  };
}

async function readExistingMarkdownSafely(resolvedRoot: string): Promise<string | null> {
  const mdAbs = annotationsMarkdownAbsPath(resolvedRoot);
  try {
    await assertNoSymlinkInsideRoot(resolvedRoot, mdAbs, "待返修批注文档");
  } catch {
    return null;
  }
  const stat = await fsp.lstat(mdAbs).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return null;
    throw error;
  });
  if (!stat || stat.isSymbolicLink() || !stat.isFile()) {
    return null;
  }
  return fsp.readFile(mdAbs, "utf8");
}

/**
 * 严格只读读取 `.cranefilm/review-annotations.json` 与历史自由格式批注状态（零磁盘写入）。
 * 若 JSON 损坏，返回结构化错误码 `review-annotations-corrupt`，绝不覆盖损坏文件。
 */
export async function readReviewAnnotations(projectRoot: string): Promise<ReadReviewAnnotationsResult> {
  const resolvedRoot = path.resolve(projectRoot);
  const existingMd = await readExistingMarkdownSafely(resolvedRoot);
  const jsonAbs = annotationsJsonAbsPath(resolvedRoot);

  try {
    await assertNoSymlinkInsideRoot(resolvedRoot, jsonAbs, "返修工单事实源");
  } catch (error: unknown) {
    const { hasLegacyNotes } = inspectMarkdownLegacyState(existingMd, { hasAnnotationsJson: false });
    return {
      ok: false,
      error: {
        code: "review-annotations-corrupt",
        message: error instanceof Error ? error.message : String(error)
      },
      hasLegacyNotes,
      annotationsRelPath: AVW_REVIEW_ANNOTATIONS_REL_PATH,
      markdownRelPath: REVISION_ANNOTATION_REL_PATH
    };
  }

  const stat = await fsp.lstat(jsonAbs).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return null;
    throw error;
  });
  const hasAnnotationsJson = stat !== null && !stat.isSymbolicLink() && stat.isFile();
  const { hasLegacyNotes } = inspectMarkdownLegacyState(existingMd, { hasAnnotationsJson });

  if (stat === null) {
    return {
      ok: true,
      data: emptyAnnotationsFile(),
      hasLegacyNotes,
      annotationsRelPath: AVW_REVIEW_ANNOTATIONS_REL_PATH,
      markdownRelPath: REVISION_ANNOTATION_REL_PATH
    };
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    return {
      ok: false,
      error: {
        code: "review-annotations-corrupt",
        message: `${AVW_REVIEW_ANNOTATIONS_REL_PATH} 不是普通文件。`
      },
      hasLegacyNotes,
      annotationsRelPath: AVW_REVIEW_ANNOTATIONS_REL_PATH,
      markdownRelPath: REVISION_ANNOTATION_REL_PATH
    };
  }

  const rawText = await fsp.readFile(jsonAbs, "utf8");
  const parsed = parseAnnotationsFileStrict(rawText);
  if ("error" in parsed) {
    return {
      ok: false,
      error: {
        code: "review-annotations-corrupt",
        message: parsed.error
      },
      hasLegacyNotes,
      annotationsRelPath: AVW_REVIEW_ANNOTATIONS_REL_PATH,
      markdownRelPath: REVISION_ANNOTATION_REL_PATH
    };
  }

  return {
    ok: true,
    data: parsed,
    hasLegacyNotes,
    annotationsRelPath: AVW_REVIEW_ANNOTATIONS_REL_PATH,
    markdownRelPath: REVISION_ANNOTATION_REL_PATH
  };
}

function sortOpenAnnotations(records: readonly ReviewAnnotationRecord[]): ReviewAnnotationRecord[] {
  return [...records].sort((left, right) => {
    const seqDiff = parseAnnotationSeq(left.id) - parseAnnotationSeq(right.id);
    if (seqDiff !== 0) return seqDiff;
    return compareCodePoints(left.createdAt, right.createdAt);
  });
}

function sortResolvedAnnotationsNewestFirst(records: readonly ReviewAnnotationRecord[]): ReviewAnnotationRecord[] {
  return [...records].sort((left, right) => {
    const timeDiff = compareCodePoints(right.resolvedAt ?? right.updatedAt, left.resolvedAt ?? left.updatedAt);
    if (timeDiff !== 0) return timeDiff;
    return parseAnnotationSeq(right.id) - parseAnnotationSeq(left.id);
  });
}

/**
 * 严格只读列出返修工单（默认仅返回未解决 `open` 工单，`includeResolved: true` 包含已解决工单）。
 */
export async function listReviewAnnotations(
  projectRoot: string,
  options: { includeResolved?: boolean } = {}
): Promise<ListReviewAnnotationsResult> {
  const read = await readReviewAnnotations(projectRoot);
  if (!read.ok) {
    return read;
  }
  const openItems = sortOpenAnnotations(read.data.annotations.filter((item) => item.status === "open"));
  const resolvedItems = sortResolvedAnnotationsNewestFirst(
    read.data.annotations.filter((item) => item.status === "resolved")
  );
  const annotations = options.includeResolved === true ? [...openItems, ...resolvedItems] : openItems;
  return {
    ok: true,
    annotations,
    openCount: openItems.length,
    resolvedCount: resolvedItems.length,
    totalCount: read.data.annotations.length,
    hasLegacyNotes: read.hasLegacyNotes,
    updatedAt: read.data.updatedAt,
    annotationsRelPath: read.annotationsRelPath,
    markdownRelPath: read.markdownRelPath
  };
}

function renderAnnotationEntryLines(record: ReviewAnnotationRecord): string[] {
  const lines: string[] = [
    `### ${record.id} · ${toSafeInlineCode(record.relPath)}`,
    "",
    `- **状态**：${record.status === "open" ? "未解决" : "已解决"}`,
    `- **创建时间**：${toSafeInlineCode(record.createdAt)}`,
    `- **来源批次**：${toSafeInlineCode(record.batchTitle?.trim() || record.batchId?.trim() || "外部推送审阅")}`,
    `- **目标文件**：${toSafeInlineCode(record.relPath)}`
  ];
  if (record.fieldLabel?.trim()) {
    lines.push(`- **涉及字段**：${toSafeInlineCode(record.fieldLabel)}`);
  }
  if (record.fieldKey?.trim()) {
    lines.push(`- **字段键名**：${toSafeInlineCode(record.fieldKey)}`);
  }
  if (record.originalExcerpt && record.originalExcerpt.trim().length > 0) {
    const excerptLines = record.originalExcerpt.replace(/\r\n?/gu, "\n").split("\n").slice(0, 6);
    const fencedExcerpt = buildAdaptiveCodeFence(excerptLines);
    if (fencedExcerpt.length > 0) {
      lines.push("- **原修改片段**：", "", ...fencedExcerpt);
    }
  }

  const rawInstructionLines = record.instruction
    .replace(/\r\n?/gu, "\n")
    .split("\n")
    .map((line) => line.trimEnd());
  const fencedInstruction = buildAdaptiveCodeFence(
    rawInstructionLines.some((line) => line.trim().length > 0) ? rawInstructionLines : [record.instruction.trim()]
  );
  lines.push("- **导演修改要求**：", "", ...fencedInstruction);

  if (record.reopenCount && record.reopenCount > 0) {
    const reopenTimeText = record.reopenedAt ? `（最近重开：${toSafeInlineCode(record.reopenedAt)}）` : "";
    lines.push(`- **重开记录**：已重新打开 ${record.reopenCount} 次${reopenTimeText}`);
  }

  if (record.status === "resolved") {
    const methodLabel =
      record.resolvedBy === "push"
        ? record.resolvedByBatchId
          ? `推审核销（批次 ${toSafeInlineCode(record.resolvedByBatchId)}）`
          : "推审核销"
        : "手工标为已解决";
    lines.push(`- **处理方式**：${methodLabel}`);
    if (record.resolvedAt) {
      lines.push(`- **解决时间**：${toSafeInlineCode(record.resolvedAt)}`);
    }
    if (record.resolutionNote?.trim()) {
      const noteLines = record.resolutionNote
        .replace(/\r\n?/gu, "\n")
        .split("\n")
        .map((line) => line.trimEnd());
      if (noteLines.length === 1) {
        lines.push(`- **处理备注**：${toSafeInlineCode(noteLines[0]!)}`);
      } else {
        lines.push("- **处理备注**：", "", ...buildAdaptiveCodeFence(noteLines));
      }
    }
  }

  lines.push("");
  return lines;
}

function buildProjectedAnnotationsMarkdown(
  data: ReviewAnnotationsFile,
  existingRawMarkdown: string | null,
  options: { hasAnnotationsJson?: boolean } = {}
): { markdown: string; hasLegacyNotes: boolean } {
  const { hasLegacyNotes, preservedTail, eol } = inspectMarkdownLegacyState(existingRawMarkdown, options);
  const openItems = sortOpenAnnotations(data.annotations.filter((item) => item.status === "open"));
  const resolvedItems = sortResolvedAnnotationsNewestFirst(
    data.annotations.filter((item) => item.status === "resolved")
  );
  const recentResolved = resolvedItems.slice(0, MAX_RECENT_RESOLVED_IN_PROJECTION);

  const lines: string[] = [
    ...DEFAULT_MANAGED_HEADER_LINES,
    "",
    ANNOTATIONS_MANAGED_START,
    `> 未解决：${openItems.length} 条 ｜ 已解决：${resolvedItems.length} 条`,
    "",
    `## 未解决返修工单（${openItems.length}）`,
    ""
  ];

  if (openItems.length === 0) {
    lines.push("（当前无未解决返修工单）", "");
  } else {
    for (const item of openItems) {
      lines.push(...renderAnnotationEntryLines(item));
    }
  }

  lines.push(`## 最近已解决工单（${resolvedItems.length}）`, "");
  if (recentResolved.length === 0) {
    lines.push("（暂无已解决工单）", "");
  } else {
    for (const item of recentResolved) {
      lines.push(...renderAnnotationEntryLines(item));
    }
    if (resolvedItems.length > recentResolved.length) {
      lines.push(
        `> 其余 ${resolvedItems.length - recentResolved.length} 条较早解决记录请运行 \`cranefilm review annotations --project . --all\` 查看。`,
        ""
      );
    }
  }

  lines.push(ANNOTATIONS_MANAGED_END);

  if (preservedTail.length > 0) {
    lines.push("", ...preservedTail.split("\n"));
  }

  const normalizedContent = `${lines.join("\n").replace(/\n+$/u, "")}\n`;
  const finalMarkdown = eol === "\r\n" ? normalizedContent.replace(/\n/gu, "\r\n") : normalizedContent;
  return { markdown: finalMarkdown, hasLegacyNotes };
}

/**
 * 在调用方已持有 Level 1 (`project-write`) → Level 2 (`review-queue`) 锁时，
 * 原子写入 `.cranefilm/review-annotations.json` 并重投影 `文档/智能体工作区/待返修批注.md`。
 */
export async function commitReviewAnnotationsUnlocked(
  projectRoot: string,
  data: ReviewAnnotationsFile
): Promise<{ hasLegacyNotes: boolean }> {
  const resolvedRoot = path.resolve(projectRoot);
  const jsonAbs = annotationsJsonAbsPath(resolvedRoot);
  const mdAbs = annotationsMarkdownAbsPath(resolvedRoot);

  await assertSafeAnnotationWriteTargetsUnlocked(resolvedRoot);

  const existingJsonStat = await fsp.lstat(jsonAbs).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return null;
    throw error;
  });
  const hasAnnotationsJson = existingJsonStat !== null && !existingJsonStat.isSymbolicLink() && existingJsonStat.isFile();
  const priorJsonRaw = hasAnnotationsJson ? await fsp.readFile(jsonAbs, "utf8") : null;
  const existingMd = await readExistingMarkdownSafely(resolvedRoot);
  const { markdown, hasLegacyNotes } = buildProjectedAnnotationsMarkdown(data, existingMd, { hasAnnotationsJson });

  await writeTextAtomic(jsonAbs, `${JSON.stringify(data, null, 2)}\n`);
  try {
    await writeTextAtomic(mdAbs, markdown);
  } catch (error) {
    try {
      if (priorJsonRaw !== null) {
        await writeTextAtomic(jsonAbs, priorJsonRaw);
      } else {
        await fsp.unlink(jsonAbs);
      }
    } catch {
      // Ignore rollback errors so the original markdown projection write error propagates.
    }
    throw error;
  }
  return { hasLegacyNotes };
}

/**
 * 格式化可供剪贴板复制给外部 AI 的返修指令文本（明确告知 CLI `--resolves` 与 MCP `review_push({ resolves })`）。
 */
export function formatAnnotationClipboardText(
  record: ReviewAnnotationRecord,
  options: { ide?: string } = {}
): string {
  const rawIde = options.ide ?? "codex";
  const ide = /^[A-Za-z0-9_-]+$/u.test(rawIde) ? rawIde : "codex";
  const rawTitleArg = sanitizeCliDoubleQuoted(`返修：${record.fieldLabel?.trim() || record.relPath}`);
  const safeTitleArg = rawTitleArg && !/^['"\s/]+$/u.test(rawTitleArg) ? rawTitleArg : "返修";
  const rawSummaryArg = sanitizeCliDoubleQuoted(record.instruction, 80);
  const safeSummaryArg = rawSummaryArg && !/^['"\s/]+$/u.test(rawSummaryArg) ? rawSummaryArg : "按导演批注修订";

  const lines = [
    "请根据以下导演返修意见修改项目正式文稿：",
    `- 工单编号：${record.id}`,
    `- 目标文件：${record.relPath}`,
    ...(record.fieldLabel?.trim() ? [`- 涉及字段：${cleanSingleLine(record.fieldLabel)}`] : []),
    ...(record.originalExcerpt?.trim()
      ? [`- 涉及原内容：${record.originalExcerpt.trim().replace(/\s+/gu, " ").slice(0, 120)}`]
      : []),
    `- 修改要求：${cleanSingleLine(record.instruction)}`,
    `- 批注留痕文件：${REVISION_ANNOTATION_REL_PATH}`,
    "",
    "修改完成后请依次执行：",
    "1. cranefilm content assemble --project .",
    `2. cranefilm verify --project . --ide ${ide}`,
    `3. cranefilm review push --project . --resolves ${record.id} --title "${safeTitleArg}" --summary "${safeSummaryArg}"`,
    `4. 若通过 MCP 推送审核，请调用 review_push 并传入 resolves: ["${record.id}"] 自动核销本返修工单。`
  ];
  return lines.join("\n");
}

async function resolveProjectIdeSafe(projectRoot: string): Promise<string> {
  const { config } = await readProjectConfig(projectRoot).catch(() => ({ config: null, issues: [] }));
  const rawIde = config?.ide ?? "codex";
  return /^[A-Za-z0-9_-]+$/u.test(rawIde) ? rawIde : "codex";
}

/**
 * 创建一条新的结构化返修工单（单调递增 `ANN-001`），原子落盘 `.cranefilm/review-annotations.json`
 * 并同步重投影 `文档/智能体工作区/待返修批注.md`。严格遵循 Level 1 → Level 2 锁序。
 */
export async function createReviewAnnotation(
  projectRoot: string,
  input: CreateReviewAnnotationInput
): Promise<CreateReviewAnnotationResult> {
  const resolvedRoot = path.resolve(projectRoot);
  const relPosixPath = await normalizeAndValidateRelPath(resolvedRoot, input.relPath);
  const trimmedInstruction = typeof input.instruction === "string" ? input.instruction.replace(/\r\n?/gu, "\n").trim() : "";
  if (trimmedInstruction.length === 0) {
    throw new ReviewAnnotationError("review-annotation-invalid-input", 400, "修改意见（instruction）不能为空。");
  }

  return withProjectFileLock(
    resolvedRoot,
    "project-write",
    () =>
      withProjectFileLock(
        resolvedRoot,
        "review-queue",
        async () => {
          const read = await readReviewAnnotations(resolvedRoot);
          if (!read.ok) {
            throw new ReviewAnnotationError("review-annotations-corrupt", 500, read.error.message);
          }

          const current = read.data;
          let maxExistingSeq = 0;
          for (const rec of current.annotations) {
            const seq = parseAnnotationSeq(rec.id);
            if (seq > maxExistingSeq) maxExistingSeq = seq;
          }
          const nextSeq = Math.max(current.nextSeq, maxExistingSeq + 1);
          const id = formatAnnotationId(nextSeq);
          const now = new Date().toISOString();

          const batchId = input.batchId?.trim();
          const batchTitle = input.batchTitle?.trim();
          const fieldKey = input.fieldKey?.trim();
          const fieldLabel = input.fieldLabel?.trim();
          const originalExcerpt =
            input.originalExcerpt && input.originalExcerpt.trim().length > 0
              ? input.originalExcerpt.replace(/\r\n?/gu, "\n")
              : undefined;

          const record: ReviewAnnotationRecord = {
            id,
            status: "open",
            createdAt: now,
            updatedAt: now,
            ...(batchId ? { batchId } : {}),
            ...(batchTitle ? { batchTitle } : {}),
            relPath: relPosixPath,
            ...(fieldKey ? { fieldKey } : {}),
            ...(fieldLabel ? { fieldLabel } : {}),
            ...(originalExcerpt !== undefined ? { originalExcerpt } : {}),
            instruction: trimmedInstruction
          };

          const nextData: ReviewAnnotationsFile = {
            schemaVersion: 1,
            nextSeq: nextSeq + 1,
            updatedAt: now,
            annotations: [...current.annotations, record]
          };

          const { hasLegacyNotes } = await commitReviewAnnotationsUnlocked(resolvedRoot, nextData);
          const ide = await resolveProjectIdeSafe(resolvedRoot);
          const clipboardText = formatAnnotationClipboardText(record, { ide });
          const openCount = nextData.annotations.filter((item) => item.status === "open").length;
          const resolvedCount = nextData.annotations.length - openCount;

          return {
            record,
            annotationId: record.id,
            status: record.status,
            annotationRelPath: REVISION_ANNOTATION_REL_PATH,
            annotationsRelPath: AVW_REVIEW_ANNOTATIONS_REL_PATH,
            writtenAt: now,
            clipboardText,
            openCount,
            resolvedCount,
            hasLegacyNotes
          };
        },
        { createAvwIfMissing: true }
      ),
    { createAvwIfMissing: true }
  );
}

/**
 * 更新指定返修工单状态（`"open"` ↔ `"resolved"`），并同步重投影 `文档/智能体工作区/待返修批注.md`。
 * 严格遵循 Level 1 → Level 2 锁序。
 */
export async function updateReviewAnnotationStatus(
  projectRoot: string,
  input: UpdateReviewAnnotationStatusInput
): Promise<UpdateReviewAnnotationStatusResult> {
  const resolvedRoot = path.resolve(projectRoot);
  const normalizedId = typeof input.annotationId === "string" ? input.annotationId.trim().toUpperCase() : "";
  if (!ANNOTATION_ID_PATTERN.test(normalizedId)) {
    throw new ReviewAnnotationError(
      "review-annotation-invalid-input",
      400,
      `无效的返修工单编号：${input.annotationId}（应为 ANN-001 格式）。`
    );
  }
  if (input.status !== "open" && input.status !== "resolved") {
    throw new ReviewAnnotationError(
      "review-annotation-invalid-input",
      400,
      `无效的工单状态：${String(input.status)}（仅支持 open 或 resolved）。`
    );
  }

  return withProjectFileLock(
    resolvedRoot,
    "project-write",
    () =>
      withProjectFileLock(
        resolvedRoot,
        "review-queue",
        async () => {
          const read = await readReviewAnnotations(resolvedRoot);
          if (!read.ok) {
            throw new ReviewAnnotationError("review-annotations-corrupt", 500, read.error.message);
          }

          const idx = read.data.annotations.findIndex((item) => item.id === normalizedId);
          if (idx < 0) {
            throw new ReviewAnnotationError(
              "review-annotation-not-found",
              404,
              `未找到返修工单：${normalizedId}`
            );
          }

          const existing = read.data.annotations[idx]!;
          const now = new Date().toISOString();
          let updatedRecord: ReviewAnnotationRecord;

          if (input.status === "resolved") {
            const batchId = input.resolvedByBatchId?.trim();
            const note = input.resolutionNote?.trim();
            const base: ReviewAnnotationRecord = { ...existing };
            delete base.resolvedByBatchId;
            delete base.resolutionNote;
            updatedRecord = {
              ...base,
              status: "resolved",
              updatedAt: now,
              resolvedAt: now,
              resolvedBy: input.resolvedBy ?? "manual",
              ...(batchId ? { resolvedByBatchId: batchId } : {}),
              ...(note ? { resolutionNote: note } : {})
            };
          } else {
            const base: ReviewAnnotationRecord = { ...existing };
            delete base.resolvedAt;
            delete base.resolvedBy;
            delete base.resolvedByBatchId;
            delete base.resolutionNote;
            const shouldIncrementReopen = existing.status === "resolved";
            updatedRecord = {
              ...base,
              status: "open",
              updatedAt: now,
              ...(shouldIncrementReopen
                ? {
                    reopenedAt: now,
                    reopenCount: (existing.reopenCount ?? 0) + 1
                  }
                : {})
            };
          }

          const nextAnnotations = [...read.data.annotations];
          nextAnnotations[idx] = updatedRecord;
          const nextData: ReviewAnnotationsFile = {
            ...read.data,
            updatedAt: now,
            annotations: nextAnnotations
          };

          const { hasLegacyNotes } = await commitReviewAnnotationsUnlocked(resolvedRoot, nextData);
          const openCount = nextData.annotations.filter((item) => item.status === "open").length;
          const resolvedCount = nextData.annotations.length - openCount;

          return {
            record: updatedRecord,
            openCount,
            resolvedCount,
            hasLegacyNotes
          };
        },
        { createAvwIfMissing: true }
      ),
    { createAvwIfMissing: true }
  );
}

/**
 * 内部无锁规划函数（供已持有 Level 1 → Level 2 锁的 `pushReviewBatch` 复用）：
 * 只读解析待核销的工单编号并计算新状态与告警，绝不提前写盘。
 */
export async function planResolveAnnotationsForPushUnlocked(
  projectRoot: string,
  batchId: string,
  rawIds: string | readonly string[],
  now = new Date().toISOString()
): Promise<ResolveAnnotationsForPushPlan> {
  const resolvedRoot = path.resolve(projectRoot);
  const { validIds, invalidIds } = normalizeAnnotationIds(rawIds);
  const warnings: string[] = [];

  for (const bad of invalidIds) {
    warnings.push(`返修工单编号「${bad}」格式无效（应为 ANN-001 格式），已跳过。`);
  }

  if (validIds.length === 0) {
    return { resolvedAnnotationIds: [], warnings, nextData: null };
  }

  const read = await readReviewAnnotations(resolvedRoot);
  if (!read.ok) {
    throw new ReviewAnnotationError("review-annotations-corrupt", 500, read.error.message);
  }

  const indexById = new Map<string, number>();
  read.data.annotations.forEach((item, index) => {
    indexById.set(item.id, index);
  });

  const nextAnnotations = [...read.data.annotations];
  const resolvedAnnotationIds: string[] = [];

  for (const id of validIds) {
    const idx = indexById.get(id);
    if (idx === undefined) {
      warnings.push(`未找到返修工单「${id}」，已跳过核销。`);
      continue;
    }
    const existing = nextAnnotations[idx]!;
    if (existing.status === "resolved") {
      warnings.push(`返修工单「${id}」此前已处于已解决状态，无需重复核销。`);
      continue;
    }
    const nextRecord: ReviewAnnotationRecord = {
      ...existing,
      status: "resolved",
      updatedAt: now,
      resolvedAt: now,
      resolvedBy: "push",
      resolvedByBatchId: batchId
    };
    delete nextRecord.resolutionNote;
    nextAnnotations[idx] = nextRecord;
    resolvedAnnotationIds.push(id);
  }

  if (resolvedAnnotationIds.length === 0) {
    return { resolvedAnnotationIds: [], warnings, nextData: null };
  }

  return {
    resolvedAnnotationIds,
    warnings,
    nextData: {
      ...read.data,
      updatedAt: now,
      annotations: nextAnnotations
    }
  };
}

/**
 * 推审批量核销工单（简洁两态）：匹配的 `open` 工单标记为 `resolved`（`resolvedBy: "push"`），
 * 未知/格式错误/已解决编号仅写入 `warnings` 不阻断推审。严格遵循 Level 1 → Level 2 锁序。
 */
export async function resolveAnnotationsForPush(
  projectRoot: string,
  batchId: string,
  rawIds: string | readonly string[]
): Promise<ResolveAnnotationsForPushResult> {
  const resolvedRoot = path.resolve(projectRoot);
  return withProjectFileLock(
    resolvedRoot,
    "project-write",
    () =>
      withProjectFileLock(
        resolvedRoot,
        "review-queue",
        async () => {
          const plan = await planResolveAnnotationsForPushUnlocked(resolvedRoot, batchId, rawIds);
          if (plan.nextData !== null) {
            await commitReviewAnnotationsUnlocked(resolvedRoot, plan.nextData);
          }
          return {
            resolvedAnnotationIds: plan.resolvedAnnotationIds,
            warnings: plan.warnings
          };
        },
        { createAvwIfMissing: true }
      ),
    { createAvwIfMissing: true }
  );
}

export interface ReopenAnnotationsForRevertedBatchOptions {
  /** 若提供，则仅重开目标路径落入该集合内的工单（用于单文件撤销/忽略）；省略时重开该批次核销的全部工单。 */
  relPaths?: ReadonlySet<string>;
}

/**
 * 批次整批或局部撤销/忽略后的自动重开联动：将符合条件的 `resolvedByBatchId === batchId && status === "resolved"` 工单
 * 重新打开为 `"open"`（写 `reopenedAt`、`reopenCount + 1`，清理 `resolvedAt`/`resolvedBy`/`resolvedByBatchId`），
 * 并重投影 `文档/智能体工作区/待返修批注.md`。严格遵循 Level 1 → Level 2 锁序。
 */
export async function reopenAnnotationsForRevertedBatch(
  projectRoot: string,
  batchId: string,
  options: ReopenAnnotationsForRevertedBatchOptions = {}
): Promise<ReopenAnnotationsForRevertedBatchResult> {
  const resolvedRoot = path.resolve(projectRoot);
  const normalizedBatchId = typeof batchId === "string" ? batchId.trim() : "";
  if (normalizedBatchId.length === 0) {
    return { reopenedAnnotationIds: [] };
  }
  const caseInsensitiveOs = process.platform === "win32" || process.platform === "darwin";
  const normalizeRelKey = (rel: string): string => {
    const posix = rel.replace(/\\/gu, "/").replace(/^\.\//u, "");
    return caseInsensitiveOs ? posix.toLowerCase() : posix;
  };
  const relPathKeys =
    options.relPaths !== undefined
      ? new Set([...options.relPaths].map(normalizeRelKey))
      : null;
  if (relPathKeys !== null && relPathKeys.size === 0) {
    return { reopenedAnnotationIds: [] };
  }

  return withProjectFileLock(
    resolvedRoot,
    "project-write",
    () =>
      withProjectFileLock(
        resolvedRoot,
        "review-queue",
        async () => {
          const read = await readReviewAnnotations(resolvedRoot);
          if (!read.ok) {
            throw new ReviewAnnotationError("review-annotations-corrupt", 500, read.error.message);
          }
          if (read.data.annotations.length === 0) {
            return { reopenedAnnotationIds: [] };
          }

          const now = new Date().toISOString();
          const reopenedAnnotationIds: string[] = [];
          const nextAnnotations = read.data.annotations.map((rec) => {
            if (rec.status !== "resolved" || rec.resolvedByBatchId !== normalizedBatchId) {
              return rec;
            }
            if (relPathKeys !== null && !relPathKeys.has(normalizeRelKey(rec.relPath))) {
              return rec;
            }
            reopenedAnnotationIds.push(rec.id);
            const nextRec: ReviewAnnotationRecord = { ...rec };
            delete nextRec.resolvedAt;
            delete nextRec.resolvedBy;
            delete nextRec.resolvedByBatchId;
            delete nextRec.resolutionNote;
            return {
              ...nextRec,
              status: "open" as const,
              updatedAt: now,
              reopenedAt: now,
              reopenCount: (rec.reopenCount ?? 0) + 1
            };
          });

          if (reopenedAnnotationIds.length === 0) {
            return { reopenedAnnotationIds: [] };
          }

          const nextData: ReviewAnnotationsFile = {
            ...read.data,
            updatedAt: now,
            annotations: nextAnnotations
          };
          await commitReviewAnnotationsUnlocked(resolvedRoot, nextData);
          return { reopenedAnnotationIds };
        },
        { createAvwIfMissing: false }
      ),
    { createAvwIfMissing: false }
  );
}
