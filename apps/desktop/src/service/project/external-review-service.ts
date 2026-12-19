import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";

import { extractEntityRefs } from "ai-video-workflow/lib/reference-assets";
import {
  acceptReviewFiles,
  detectUnpushedChanges,
  dismissReviewFiles,
  isReviewQueueError,
  listExternalReviewBatches,
  revertReviewFiles,
  REVISION_ANNOTATION_REL_PATH,
  safeResolveProjectPath,
  UNPUSHED_BATCH_ID,
  type AcceptReviewFilesResult,
  type DismissReviewFilesResult,
  type ExternalReviewBatch,
  type ExternalReviewFieldDiff,
  type ExternalReviewFileEntry,
  type ReviewFileDriftDetail,
  type RevertReviewFilesResult,
} from "ai-video-workflow/lib/review-queue";
import { readProjectConfig } from "ai-video-workflow/lib/project-config";

import { atomicWriteFile } from "./atomic-write.js";
import { withProjectWriteLock } from "./project-write-lock.js";
import type { ProjectSnapshot } from "./read-model.js";
import type { StructuredToolResult } from "./read-types.js";
import {
  friendlyTargetDescriptor,
  parseMarkdownSections,
  readSafeProjectText,
  sanitizeCreatorText,
  type PeekSection,
  type ReviewPeekResult,
} from "./review-peek-rebase.js";
import { notOpenError, type ProjectSession } from "./session.js";

export type {
  AcceptReviewFilesResult,
  DismissReviewFilesResult,
  ExternalReviewBatch,
  ExternalReviewFieldDiff,
  ExternalReviewFileEntry,
  ReviewFileDriftDetail,
  RevertReviewFilesResult,
};
export { REVISION_ANNOTATION_REL_PATH, UNPUSHED_BATCH_ID };

export interface ExternalReviewActionError {
  code: string;
  message: string;
  driftedFiles?: ReviewFileDriftDetail[];
}

export type ExternalReviewActionResult<T> =
  | { ok: true; data: T; modelView?: string; creatorView?: string }
  | { ok: false; error: ExternalReviewActionError; modelView?: string; creatorView?: string };

export function externalReviewErrorHttpStatus(code: string): number {
  switch (code) {
    case "path-refused":
    case "non-formal-path":
    case "non-file-target":
    case "review-batch-required":
    case "review-batch-not-found":
    case "review-file-not-in-batch":
      return 400;
    case "review-file-drifted":
    case "review-file-already-resolved":
    case "review-baseline-missing":
    case "review-snapshot-missing":
      return 409;
    default:
      return 200;
  }
}

export interface ExternalReviewQueueView {
  derivedAt: string;
  pendingBatches: ExternalReviewBatch[];
  resolvedBatches: ExternalReviewBatch[];
  pendingCount: number;
}

export interface RevisionAnnotationInput {
  batchId?: string;
  batchTitle?: string;
  relPath: string;
  fieldLabel?: string;
  originalExcerpt?: string;
  instruction: string;
}

export interface RevisionAnnotationReceipt {
  annotationRelPath: string;
  writtenAt: string;
  clipboardText: string;
}

const UNPUSHED_CACHE_TTL_MS = 2000;

interface UnpushedCacheEntry {
  expiresAt: number;
  value: ExternalReviewBatch | null;
}

const unpushedLightCache = new Map<string, UnpushedCacheEntry>();
const unpushedInFlight = new Map<string, Promise<ExternalReviewBatch | null>>();
const cacheGenerationByRoot = new Map<string, number>();
let globalCacheGeneration = 0;

function normalizeCacheRoot(projectRoot: string): string {
  const resolved = path.resolve(projectRoot);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function normalizeCompareRelPath(relPath: string): string {
  const norm = relPath.replace(/\\/gu, "/").trim();
  return process.platform === "win32" ? norm.toLowerCase() : norm;
}

function currentCacheGeneration(rootKey: string): number {
  return (cacheGenerationByRoot.get(rootKey) ?? 0) + globalCacheGeneration;
}

export function invalidateExternalReviewCache(projectRoot?: string): void {
  if (!projectRoot) {
    globalCacheGeneration += 1;
    unpushedLightCache.clear();
    unpushedInFlight.clear();
    return;
  }
  const rootKey = normalizeCacheRoot(projectRoot);
  cacheGenerationByRoot.set(rootKey, (cacheGenerationByRoot.get(rootKey) ?? 0) + 1);
  unpushedLightCache.delete(rootKey);
  for (const key of [...unpushedInFlight.keys()]) {
    if (key.startsWith(`${rootKey}::`)) {
      unpushedInFlight.delete(key);
    }
  }
}

/**
 * 桌面端自身保存正式文稿后同步推进 `.avw/review-baseline/`（A1-02）：
 * - 若 `.avw/review-baseline/manifest.json` 不存在，立刻返回（绝不为未启用外部审阅的项目新建 `.avw/`）；
 * - 跳过当前仍处于显式待审外部推送批次（`batchId !== __unpushed__`）未处理状态的文件，避免覆盖外部 AI 待审基线；
 * - 仅将确实出现在当前 `__unpushed__` 差异中的本次写入文件通过 `acceptReviewFiles` 推入基线（容错不阻断正常保存）；
 * - 始终失效外部审阅缓存。
 */
export async function syncBaselineAfterDesktopWrite(
  projectRoot: string,
  relPaths: readonly string[],
): Promise<void> {
  const resolvedRoot = path.resolve(projectRoot);
  try {
    const manifestAbs = path.join(resolvedRoot, ".avw", "review-baseline", "manifest.json");
    if (!existsSync(manifestAbs)) {
      return;
    }

    const deduped = new Map<string, string>();
    for (const rawRel of relPaths) {
      if (typeof rawRel !== "string") continue;
      const norm = rawRel.replace(/\\/gu, "/").trim().replace(/^\.\/+/u, "");
      if (!norm || norm === ".avw" || norm.startsWith(".avw/")) continue;
      const key = normalizeCompareRelPath(norm);
      if (!deduped.has(key)) {
        deduped.set(key, norm);
      }
    }
    if (deduped.size === 0) {
      return;
    }

    const batches = await listExternalReviewBatches(resolvedRoot).catch(() => []);
    const blockedByExplicitPending = new Set<string>();
    for (const batch of batches) {
      if (batch.status !== "pending" || batch.batchId === UNPUSHED_BATCH_ID) continue;
      for (const file of batch.files) {
        if (file.resolution === undefined) {
          blockedByExplicitPending.add(normalizeCompareRelPath(file.relPath));
        }
      }
    }

    const candidateKeys = new Set<string>();
    for (const key of deduped.keys()) {
      if (!blockedByExplicitPending.has(key)) {
        candidateKeys.add(key);
      }
    }
    if (candidateKeys.size === 0) {
      return;
    }

    const typedDetect = detectUnpushedChanges as (
      root: string,
      opts?: { includeChecks?: boolean },
    ) => ReturnType<typeof detectUnpushedChanges>;
    const unpushed = await typedDetect(resolvedRoot, { includeChecks: false }).catch(() => null);
    if (!unpushed || unpushed.files.length === 0) {
      return;
    }

    const safeRelPaths: string[] = [];
    for (const file of unpushed.files) {
      if (candidateKeys.has(normalizeCompareRelPath(file.relPath))) {
        safeRelPaths.push(file.relPath);
      }
    }
    if (safeRelPaths.length === 0) {
      return;
    }

    try {
      await acceptReviewFiles(resolvedRoot, {
        batchId: UNPUSHED_BATCH_ID,
        relPaths: safeRelPaths,
      });
    } catch {
      // 容错回退：逐文件推进，避免个别文件竞态影响其余已保存文件基线
      for (const relPath of safeRelPaths) {
        await acceptReviewFiles(resolvedRoot, {
          batchId: UNPUSHED_BATCH_ID,
          relPaths: [relPath],
        }).catch(() => undefined);
      }
    }
  } catch {
    // 绝不因基线同步异常打断桌面端正常文稿保存
  } finally {
    invalidateExternalReviewCache(resolvedRoot);
  }
}

async function detectUnpushedCached(
  projectRoot: string,
  options: { includeChecks: boolean },
): Promise<ExternalReviewBatch | null> {
  const rootKey = normalizeCacheRoot(projectRoot);
  const flightKey = `${rootKey}::${options.includeChecks ? "full" : "light"}`;

  if (!options.includeChecks) {
    const cached = unpushedLightCache.get(rootKey);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.value;
    }
    const existingFull = unpushedInFlight.get(`${rootKey}::full`);
    if (existingFull) {
      return existingFull;
    }
  }

  const existing = unpushedInFlight.get(flightKey);
  if (existing) {
    return existing;
  }

  const typedDetect = detectUnpushedChanges as (
    root: string,
    opts?: { includeChecks?: boolean },
  ) => ReturnType<typeof detectUnpushedChanges>;

  const startGeneration = currentCacheGeneration(rootKey);
  const promise = typedDetect(projectRoot, { includeChecks: options.includeChecks })
    .then((result) => {
      if (currentCacheGeneration(rootKey) === startGeneration) {
        unpushedLightCache.set(rootKey, {
          expiresAt: Date.now() + UNPUSHED_CACHE_TTL_MS,
          value: result,
        });
      }
      return result;
    })
    .finally(() => {
      if (unpushedInFlight.get(flightKey) === promise) {
        unpushedInFlight.delete(flightKey);
      }
    });

  unpushedInFlight.set(flightKey, promise);
  return promise;
}

export async function listExternalReviewQueue(
  projectRoot: string,
  options: { includeChecks?: boolean } = {},
): Promise<ExternalReviewQueueView> {
  const includeChecks = options.includeChecks !== false;
  const [batches, unpushed] = await Promise.all([
    listExternalReviewBatches(projectRoot),
    detectUnpushedCached(projectRoot, { includeChecks }),
  ]);
  const pendingPushed = batches.filter((b) => b.status === "pending");
  const resolvedBatches = batches.filter((b) => b.status === "resolved");
  const pendingBatches = unpushed ? [...pendingPushed, unpushed] : pendingPushed;
  return {
    derivedAt: new Date().toISOString(),
    pendingBatches,
    resolvedBatches,
    pendingCount: pendingBatches.length,
  };
}

export async function countPendingExternalReviewBatches(projectRoot: string): Promise<number> {
  const queue = await listExternalReviewQueue(projectRoot, { includeChecks: false });
  return queue.pendingCount;
}

export async function keepExternalReviewItems(
  projectRoot: string,
  input: { batchId: string; relPaths: string[] },
): Promise<ExternalReviewActionResult<AcceptReviewFilesResult>> {
  return withProjectWriteLock(projectRoot, async () => {
    for (const relPath of input.relPaths) {
      const checked = await safeResolveProjectPath(projectRoot, relPath);
      if (!checked.ok) {
        return { ok: false, error: { code: "path-refused", message: checked.reason } };
      }
    }
    try {
      const data = await acceptReviewFiles(projectRoot, input);
      invalidateExternalReviewCache(projectRoot);
      return { ok: true, data };
    } catch (error: unknown) {
      if (isReviewQueueError(error)) {
        return {
          ok: false,
          error: {
            code: error.code,
            message: error.message,
            ...(error.details?.driftedFiles ? { driftedFiles: error.details.driftedFiles } : {}),
          },
        };
      }
      return {
        ok: false,
        error: {
          code: "external-review-keep-failed",
          message: error instanceof Error ? error.message : String(error),
        },
      };
    }
  });
}

export async function revertExternalReviewItems(
  session: ProjectSession,
  input: { batchId: string; relPaths: string[] },
): Promise<ExternalReviewActionResult<RevertReviewFilesResult>> {
  const source = session.dataSource;
  if (source === null) {
    return notOpenError();
  }
  const projectRoot = source.snapshot.projectRoot;
  const outcome = await withProjectWriteLock(projectRoot, async (): Promise<ExternalReviewActionResult<RevertReviewFilesResult>> => {
    for (const relPath of input.relPaths) {
      const checked = await safeResolveProjectPath(projectRoot, relPath);
      if (!checked.ok) {
        return { ok: false, error: { code: "path-refused", message: checked.reason } };
      }
    }
    try {
      const data = await revertReviewFiles(projectRoot, input);
      invalidateExternalReviewCache(projectRoot);
      return { ok: true, data };
    } catch (error: unknown) {
      if (isReviewQueueError(error)) {
        return {
          ok: false,
          error: {
            code: error.code,
            message: error.message,
            ...(error.details?.driftedFiles ? { driftedFiles: error.details.driftedFiles } : {}),
          },
        };
      }
      return {
        ok: false,
        error: {
          code: "external-review-revert-failed",
          message: error instanceof Error ? error.message : String(error),
        },
      };
    }
  });

  if (outcome.ok) {
    await session.refreshProject().catch(() => undefined);
  }
  return outcome;
}

export async function dismissExternalReviewItems(
  session: ProjectSession,
  input: { batchId: string; relPaths?: string[]; reason?: string },
): Promise<ExternalReviewActionResult<DismissReviewFilesResult>> {
  const source = session.dataSource;
  if (source === null) {
    return notOpenError();
  }
  const projectRoot = source.snapshot.projectRoot;
  const outcome = await withProjectWriteLock(
    projectRoot,
    async (): Promise<ExternalReviewActionResult<DismissReviewFilesResult>> => {
      if (input.relPaths !== undefined) {
        for (const relPath of input.relPaths) {
          const checked = await safeResolveProjectPath(projectRoot, relPath);
          if (!checked.ok) {
            return { ok: false, error: { code: "path-refused", message: checked.reason } };
          }
        }
      }
      try {
        const data = await dismissReviewFiles(projectRoot, {
          batchId: input.batchId,
          ...(input.relPaths !== undefined ? { relPaths: input.relPaths } : {}),
          ...(input.reason !== undefined ? { reason: input.reason } : {}),
        });
        invalidateExternalReviewCache(projectRoot);
        return { ok: true, data };
      } catch (error: unknown) {
        if (isReviewQueueError(error)) {
          return {
            ok: false,
            error: {
              code: error.code,
              message: error.message,
              ...(error.details?.driftedFiles ? { driftedFiles: error.details.driftedFiles } : {}),
            },
          };
        }
        return {
          ok: false,
          error: {
            code: "external-review-dismiss-failed",
            message: error instanceof Error ? error.message : String(error),
          },
        };
      }
    },
  );

  if (outcome.ok) {
    await session.refreshProject().catch(() => undefined);
  }
  return outcome;
}

export async function writeRevisionAnnotation(
  projectRoot: string,
  input: RevisionAnnotationInput,
): Promise<StructuredToolResult<RevisionAnnotationReceipt>> {
  const targetSafe = await safeResolveProjectPath(projectRoot, input.relPath);
  if (!targetSafe.ok) {
    return { ok: false, error: { code: "path-refused", message: targetSafe.reason } };
  }
  const annotationSafe = await safeResolveProjectPath(projectRoot, REVISION_ANNOTATION_REL_PATH);
  if (!annotationSafe.ok) {
    return { ok: false, error: { code: "path-refused", message: annotationSafe.reason } };
  }

  return withProjectWriteLock(projectRoot, async () => {
    let existing = "";
    try {
      existing = await readFile(annotationSafe.absolutePath, "utf8");
    } catch (error: unknown) {
      if ((error as { code?: string })?.code !== "ENOENT") {
        return {
          ok: false,
          error: {
            code: "annotation-read-failed",
            message: error instanceof Error ? error.message : String(error),
          },
        };
      }
    }

    const eol = existing.includes("\r\n") ? "\r\n" : "\n";
    const writtenAt = new Date().toISOString();
    const header = [
      "# 待返修批注",
      "",
      "> 本文件由桌面端集中审核工作台「提修改」自动落盘。外部智能体完成修改并运行 `content assemble` 与 `verify` 后，请执行 `ai-video-workflow review push` 推送新批次。",
      "",
    ].join(eol);

    const baseDoc = existing.trim().length > 0 ? existing.replace(/\s+$/u, "") + eol + eol : header;
    const buildAdaptiveCodeFence = (lines: readonly string[]): string[] => {
      if (lines.length === 0) return [];
      const joined = lines.join("\n");
      let maxTicks = 0;
      for (const m of joined.matchAll(/`+/gu)) {
        if (m[0].length > maxTicks) maxTicks = m[0].length;
      }
      const fence = "`".repeat(Math.max(3, maxTicks + 1));
      return [`${fence}text`, ...lines, fence];
    };

    const excerptLines = input.originalExcerpt && input.originalExcerpt.trim().length > 0
      ? input.originalExcerpt
          .replace(/\r\n?/gu, "\n")
          .split("\n")
          .slice(0, 6)
      : [];
    const excerptBlockLines = buildAdaptiveCodeFence(excerptLines);

    const instructionLines = input.instruction
      .replace(/\r\n?/gu, "\n")
      .split("\n")
      .map((line) => line.trimEnd());
    const instructionBlockLines = buildAdaptiveCodeFence(
      instructionLines.some((l) => l.trim().length > 0) ? instructionLines : [input.instruction.trim()],
    );

    const cleanSingleLine = (text: string): string => text.replace(/[\r\n]+/gu, " ").trim();
    // A1-10：来源批次与涉及字段用无内嵌反引号的 inline code 隔离，导演修改要求用自适应代码围栏包裹，
    // 防止导演粘贴本机绝对路径或相对链接后触发 verify 的 absolute-path-link / broken-relative-link。
    const toSafeInlineCode = (text: string): string => `\`${cleanSingleLine(text).replace(/`/gu, "'")}\``;
    const entryLines = [
      `## ${writtenAt} · ${targetSafe.relPosixPath}`,
      "",
      `- **来源批次**：${toSafeInlineCode(input.batchTitle?.trim() || input.batchId?.trim() || "外部推送审阅")}`,
      `- **目标文件**：\`${targetSafe.relPosixPath}\``,
      ...(input.fieldLabel?.trim() ? [`- **涉及字段**：${toSafeInlineCode(input.fieldLabel)}`] : []),
      ...(excerptBlockLines.length > 0 ? ["- **原修改片段**：", "", ...excerptBlockLines] : []),
      "- **导演修改要求**：",
      "",
      ...instructionBlockLines,
      "",
    ].join(eol);

    try {
      await atomicWriteFile(annotationSafe.absolutePath, baseDoc + entryLines, {
        allowedRoot: projectRoot,
      });
    } catch (error: unknown) {
      return {
        ok: false,
        error: {
          code: "annotation-write-failed",
          message: error instanceof Error ? error.message : String(error),
        },
      };
    }

    const { config } = await readProjectConfig(projectRoot).catch(() => ({ config: null, issues: [] }));
    const rawIde = config?.ide ?? "codex";
    const ide = /^[A-Za-z0-9_-]+$/u.test(rawIde) ? rawIde : "codex";
    const sanitizeCliDoubleQuoted = (raw: string, maxLen?: number): string => {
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
    };
    const safeTitleArg = sanitizeCliDoubleQuoted(`返修：${input.fieldLabel?.trim() || targetSafe.relPosixPath}`);
    const safeSummaryArg = sanitizeCliDoubleQuoted(input.instruction, 80);
    const clipboardLines = [
      "请根据以下导演返修意见修改项目正式文稿：",
      `- 目标文件：${targetSafe.relPosixPath}`,
      ...(input.fieldLabel?.trim() ? [`- 涉及字段：${cleanSingleLine(input.fieldLabel)}`] : []),
      ...(input.originalExcerpt?.trim() ? [`- 涉及原内容：${input.originalExcerpt.trim().replace(/\s+/gu, " ").slice(0, 120)}`] : []),
      `- 修改要求：${cleanSingleLine(input.instruction)}`,
      `- 批注留痕文件：${REVISION_ANNOTATION_REL_PATH}`,
      "",
      "修改完成后请依次执行：",
      "1. ai-video-workflow content assemble --project .",
      `2. ai-video-workflow verify --project . --ide ${ide}`,
      `3. ai-video-workflow review push --project . --title "${safeTitleArg}" --summary "${safeSummaryArg}"`,
    ];

    return {
      ok: true,
      data: {
        annotationRelPath: REVISION_ANNOTATION_REL_PATH,
        writtenAt,
        clipboardText: clipboardLines.join("\n"),
      },
    };
  });
}

const GENERIC_DIFF_LABELS = new Set(["文稿正文", "本段", "正文"]);
const REF_TOKEN_RE = /@([^@\s，。、；;：:（）()【】\[\]<>《》"'`]+?)(三视图|场景图|道具图|风格图|参考图|衔接帧)/gu;
const ENTITY_REF_SUFFIX_RE = /^(.*?)(三视图|场景图|道具图|风格图|参考图|衔接帧)$/u;

const ENTITY_PREFIX_KIND_LABELS: Record<string, string[]> = {
  chr: ["人物", "三视图"],
  scn: ["场景", "场景图"],
  prop: ["道具", "道具图"],
  sty: ["风格", "风格图"],
  sta: ["角色状态", "三视图"],
  ang: ["场景视角", "场景图"],
};

function normalizeRelPosix(relPath: string): string {
  return relPath.replace(/\\/gu, "/").trim();
}

function resolveBatchFileTargetKeys(
  relPath: string,
  snapshot: ProjectSnapshot | undefined,
): Set<string> {
  const norm = normalizeRelPosix(relPath);
  const keys = new Set<string>([`rel:${norm}`]);
  const desc = friendlyTargetDescriptor(norm, snapshot);
  keys.add(desc.targetKey);

  // Fallback for newly added / unassembled / deleted shot, group, or scene files
  const segs = norm.split("/");
  const isShotScopedDir =
    norm.startsWith("03_") || norm.startsWith("内容/") || norm.startsWith("04_") || norm.startsWith("05_");
  if (isShotScopedDir) {
    const shotSeg = segs.find((s) => /^(?:镜头|shot)-(\d+[a-z]?)/iu.test(s)) ?? norm;
    const shotMatch = shotSeg.match(/(?:镜头|shot)-(\d+)([a-z]?)/iu);
    if (shotMatch) {
      const padded = shotMatch[1]!.padStart(3, "0") + (shotMatch[2] ?? "").toLowerCase();
      keys.add(`shot:shot-${padded}`);
    } else {
      const groupSeg = segs.find((s) => /^(?:镜头组|group|grp)-(\d+)/iu.test(s));
      if (groupSeg) {
        const grpMatch = groupSeg.match(/(?:镜头组|group|grp)-(\d+)/iu);
        if (grpMatch) {
          const padded = grpMatch[1]!.padStart(3, "0");
          keys.add(`group:group-${padded}`);
          keys.add(`group:grp-${padded}`);
        }
      } else {
        const sceneMatch = norm.match(/(?:场|scn)-(\d+)/iu);
        if (sceneMatch) {
          keys.add(`scene:scn-${sceneMatch[1]!.padStart(3, "0")}`);
        }
      }
    }
  }
  return keys;
}

function addRefAssetDisplayHints(chunk: string, rawHints: Set<string>): void {
  for (const match of chunk.matchAll(REF_TOKEN_RE)) {
    const name = (match[1] ?? "").trim();
    const suffix = match[2] ?? "";
    if (!name) continue;
    rawHints.add(`@${name}${suffix}`);
    rawHints.add(`${name}（${suffix}）`);
    if (suffix === "参考图") {
      rawHints.add(`${name}（场景图）`);
    }
  }
  for (const ref of extractEntityRefs(chunk)) {
    const displayName = ref.displayName.trim();
    if (!displayName) continue;
    const suffixMatch = displayName.match(ENTITY_REF_SUFFIX_RE);
    if (suffixMatch && suffixMatch[1] && suffixMatch[2]) {
      const base = suffixMatch[1].trim();
      const suffix = suffixMatch[2];
      rawHints.add(`${base}（${suffix}）`);
      if (suffix === "参考图") {
        rawHints.add(`${base}（场景图）`);
      }
    } else {
      const kindLabels = ENTITY_PREFIX_KIND_LABELS[ref.prefix] ?? ["参考"];
      for (const kindLabel of kindLabels) {
        rawHints.add(`${displayName}（${kindLabel}）`);
      }
    }
  }
}

function collectBatchTouchedHints(
  batch: ExternalReviewBatch,
  session: ProjectSession,
  targetKey?: string,
): string[] {
  const snapshot = session.dataSource?.snapshot;
  const rawHints = new Set<string>();
  const targetFiles = targetKey
    ? batch.files.filter((file) => resolveBatchFileTargetKeys(file.relPath, snapshot).has(targetKey))
    : batch.files;

  for (const file of targetFiles) {
    for (const fd of file.fieldDiffs) {
      if (fd.fieldLabel.trim().length >= 2) {
        const leaf = fd.fieldLabel.split(" · ").at(-1)?.trim() ?? fd.fieldLabel.trim();
        if (!GENERIC_DIFF_LABELS.has(leaf)) {
          rawHints.add(leaf);
        }
        if (leaf.includes("参考")) {
          rawHints.add("引用参考");
        }
      }
      for (const chunk of [fd.before, fd.after]) {
        addRefAssetDisplayHints(chunk, rawHints);
        for (const rawLine of chunk.split(/\r?\n/u)) {
          const clean = rawLine.replace(/^[\s#>*`-]+/u, "").trim();
          if (clean.length < 2) continue;
          const colonIdx = clean.search(/[：:]/u);
          if (colonIdx > 0 && colonIdx <= 24) {
            const labelPart = clean.slice(0, colonIdx).replace(/[*_`]/gu, "").trim();
            const valuePart = clean.slice(colonIdx + 1).trim();
            if (labelPart.length >= 2) {
              rawHints.add(labelPart);
              if (labelPart.includes("参考")) {
                rawHints.add("引用参考");
              }
            }
            if (valuePart.length >= 2) {
              rawHints.add(valuePart);
            }
          }
          rawHints.add(clean);
        }
      }
    }
  }
  const out: string[] = [];
  for (const raw of rawHints) {
    const clean = sanitizeCreatorText(raw, snapshot);
    if (clean.length >= 2 && !out.includes(clean)) {
      out.push(clean);
    }
  }
  return out;
}

function matchesHint(text: string, hints: readonly string[]): boolean {
  const clean = text.trim();
  if (!clean || hints.length === 0) return false;
  return hints.some((hint) => clean === hint || (hint.length >= 4 && clean.includes(hint)));
}

const ALLOWED_DRAFT_PEEK_TEXT_EXTENSIONS = new Set([".md", ".markdown", ".yaml", ".yml", ".txt", ".json"]);

function isAllowedDraftPeekRelPath(rawRelPath: string): boolean {
  const normalized = normalizeRelPosix(rawRelPath);
  if (!normalized || normalized.startsWith("/") || /^[A-Za-z]:/u.test(normalized)) return false;
  const segments = normalized.split("/").filter(Boolean);
  if (segments.length === 0) return false;
  if (segments.some((seg) => seg === "." || seg === ".." || seg.startsWith("."))) return false;
  const ext = path.posix.extname(segments[segments.length - 1]!).toLowerCase();
  return ALLOWED_DRAFT_PEEK_TEXT_EXTENSIONS.has(ext);
}

export async function applyExternalBatchPeekHighlights(
  session: ProjectSession,
  batchId: string,
  basePeek: ReviewPeekResult,
): Promise<ReviewPeekResult> {
  const snapshot = session.dataSource?.snapshot;
  const projectRoot = snapshot?.projectRoot;
  if (!projectRoot) return basePeek;

  let batch: ExternalReviewBatch | null = null;
  if (batchId === UNPUSHED_BATCH_ID) {
    batch = await detectUnpushedCached(projectRoot, { includeChecks: false }).catch(() => null);
  } else {
    const batches = await listExternalReviewBatches(projectRoot).catch(() => []);
    batch = batches.find((b) => b.batchId === batchId) ?? null;
  }
  if (!batch) return basePeek;

  const hints = collectBatchTouchedHints(batch, session, basePeek.targetKey);
  const touchedFileKeys = new Set<string>();
  const matchingBatchFiles: ExternalReviewFileEntry[] = [];
  for (const file of batch.files) {
    const fileKeys = resolveBatchFileTargetKeys(file.relPath, snapshot);
    for (const k of fileKeys) {
      touchedFileKeys.add(k);
    }
    if (fileKeys.has(basePeek.targetKey)) {
      matchingBatchFiles.push(file);
    }
  }

  // A1-11：若 shot:/scene:/group: 尚未整理入 snapshot（例如新建分镜未跑 content assemble），
  // 但批次里对应文件确实存在于磁盘，则直接安全读取其正文生成速览并高亮。
  let workingPeek = basePeek;
  if (!basePeek.exists && snapshot && matchingBatchFiles.length > 0) {
    const fallbackSections: PeekSection[] = [];
    for (const file of matchingBatchFiles) {
      if (file.changeType === "deleted") continue;
      if (!isAllowedDraftPeekRelPath(file.relPath)) continue;
      const diskText = await readSafeProjectText(projectRoot, file.relPath);
      if (diskText === null) continue;
      const parsed = parseMarkdownSections(diskText, hints, snapshot);
      const fileTitle = sanitizeCreatorText(path.posix.basename(normalizeRelPosix(file.relPath)), snapshot);
      if (parsed.kvRows.length > 0) {
        fallbackSections.push({ kind: "kv", title: `${fileTitle} · 结构要点`, rows: parsed.kvRows });
      }
      if (parsed.proseLines.length > 0) {
        fallbackSections.push({
          kind: "prose",
          title: fileTitle,
          text: parsed.proseLines.map((l) => l.text).join("\n"),
          lines: parsed.proseLines,
        });
      }
    }
    if (fallbackSections.length > 0) {
      workingPeek = {
        ...basePeek,
        exists: true,
        summary: "磁盘已存在对应草稿文稿（尚未完成内容树整理），以下为当前磁盘原文。",
        sections: fallbackSections,
      };
    }
  }

  if (hints.length === 0 && !workingPeek.sections.some((s) => s.kind === "shots")) {
    return workingPeek;
  }

  const sections: PeekSection[] = workingPeek.sections.map((section) => {
    if (section.kind === "kv") {
      return {
        ...section,
        rows: section.rows.map((row) =>
          row.touched || matchesHint(row.label, hints) || matchesHint(row.value, hints)
            ? { ...row, touched: true }
            : row,
        ),
      };
    }
    if (section.kind === "prose" && section.lines) {
      return {
        ...section,
        lines: section.lines.map((line) =>
          line.touched || matchesHint(line.text, hints) ? { ...line, touched: true } : line,
        ),
      };
    }
    if (section.kind === "shots") {
      return {
        ...section,
        items: section.items.map((item) =>
          item.touched || touchedFileKeys.has(item.targetKey) ? { ...item, touched: true } : item,
        ),
      };
    }
    return section;
  });

  return {
    ...workingPeek,
    touchedHints: [...new Set([...workingPeek.touchedHints, ...hints])],
    sections,
  };
}
