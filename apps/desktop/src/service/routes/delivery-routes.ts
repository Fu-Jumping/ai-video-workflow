import { createHash, randomUUID } from "node:crypto";
import { lstat, readFile, readdir, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { buildContentTree, sceneIdFromDirectory, shotIdFromDirectory } from "cranefilm/lib/content-tree";
import { extractEdlEntries, step6EdlRelPath } from "cranefilm/lib/jianying-edl";
import { DEFAULT_IMAGE_MODEL_KEY } from "cranefilm/lib/libtv/model-catalog";
import { estimateGenerationCredits } from "cranefilm/lib/libtv/model-pricing";
import { resolveSafeProjectRelativePath } from "cranefilm/lib/media-records";
import { effectiveRoughCutEnabled, readProjectConfig } from "cranefilm/lib/project-config";
import type { EdlEntry } from "cranefilm/lib/types";
import { resolveAvwSafePath } from "../persist/avw-paths.js";
import { atomicWriteFile } from "../project/atomic-write.js";
import {
  deleteProjectAudioAssetToTrash,
  importProjectAudioAsset,
  listProjectAudioAssets,
  type AudioLibraryErrorCode,
} from "../project/audio-library.js";
import { withProjectWriteLock } from "../project/project-write-lock.js";
import { UNC_OR_DEVICE_PATH_PREFIX_PATTERN, verifyNoSymlinkInsideRoot } from "../references/safe-media-ref.js";
import { mediaReviewInputSchema } from "../project/media-review.js";
import { mediaSelectInputSchema } from "../project/media-select.js";
import {
  audioTracksExtensionSchema,
  sequenceSubtitleInputSchema,
  sequenceUsageInputSchema,
  type SequencePutInput,
} from "../project/sequence-store.js";
import { notOpenError } from "../project/session.js";
import { buildStaticPreview } from "../project/static-preview.js";
import { validateFfmpegExecutablePathSyntax } from "../export/ffmpeg-runner.js";
import { runExportPreflight } from "../export/preflight.js";
import { exportInputSchema } from "../tasks/export.js";
import {
  readParsedJsonBody,
  withLargeUploadSlot,
  writeInvalidInput,
  writeJson,
  writeReadonlyBlocked,
  type RouteContext,
} from "./types.js";
import {
  PUBLISH_PLATFORM_IDS,
  evaluatePlatformMetrics,
  type PlatformMetrics,
  type PublishBundle,
  type PublishPlatformId,
} from "../publish/types.js";
import {
  COVER_ASSETS_DIR_NAME,
  PUBLISH_DIR_NAME,
  collectStep1To3SummaryContext,
  draftPublishBundleFromStep1To3,
  readPublishWorkspace,
  writePublishWorkspace,
} from "../publish/store.js";
import { cleanPublishBundleLeaks, scanPublishBundleLeaks } from "../publish/leak-scan.js";
import {
  CoverCropError,
  exportCroppedCover,
  generateDedicatedMasterCover,
  listCoverCandidateImages,
  parseImageDimensions,
} from "../publish/cover-crop.js";

const DELIVERY_EXACT_METHODS: Record<string, readonly string[]> = {
  "/api/sequence": ["GET", "HEAD", "PUT"],
  "/api/sequence/audio/assets": ["GET", "HEAD", "DELETE"],
  "/api/sequence/audio/import": ["POST"],
  "/api/sequence/audio/assets/delete": ["POST"],
  "/api/static-preview": ["GET", "HEAD"],
  "/api/delivery/edl-checklist": ["GET", "HEAD"],
  "/api/delivery/edl-checklist/toggle": ["POST"],
  "/api/export": ["POST"],
  "/api/export/preflight": ["POST"],
  "/api/publish": ["GET", "HEAD", "PUT"],
  "/api/publish/draft": ["POST"],
  "/api/publish/scan-leaks": ["POST"],
  "/api/publish/clean-leaks": ["POST"],
  "/api/publish/cover/crop": ["POST"],
  "/api/publish/cover/generate": ["POST"],
  "/api/publish/cover/upload": ["POST"],
  "/api/publish/cover/sources": ["GET", "HEAD"],
};

const EDL_CHECKLIST_FILE_NAME = "edl-checklist.json";

interface EdlChecklistStored {
  schemaVersion: 1;
  updatedAt: string;
  checked: Record<string, { checked: boolean; updatedAt: string }>;
}

function buildEdlItemId(entry: EdlEntry, occurrenceIndex: number): string {
  const seed = `${entry.shotId}::${entry.category}::${entry.sourcePath}::${entry.description}::${occurrenceIndex}`;
  return `edl-${createHash("sha256").update(seed, "utf8").digest("hex").slice(0, 16)}`;
}

async function readEdlChecklistStore(
  projectRoot: string,
): Promise<{ status: "missing" | "ok" | "corrupt"; data: EdlChecklistStored }> {
  const filePath = resolveAvwSafePath(projectRoot, EDL_CHECKLIST_FILE_NAME);
  let raw: string;
  try {
    raw = await readFile(filePath, "utf8");
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
      return { status: "missing", data: { schemaVersion: 1, updatedAt: "", checked: {} } };
    }
    return { status: "corrupt", data: { schemaVersion: 1, updatedAt: "", checked: {} } };
  }
  try {
    const parsed = JSON.parse(raw) as Partial<EdlChecklistStored>;
    if (
      parsed &&
      typeof parsed === "object" &&
      !Array.isArray(parsed) &&
      parsed.checked &&
      typeof parsed.checked === "object" &&
      !Array.isArray(parsed.checked)
    ) {
      return {
        status: "ok",
        data: {
          schemaVersion: 1,
          updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : "",
          checked: parsed.checked,
        },
      };
    }
  } catch {
    // fall through to corrupt
  }
  return { status: "corrupt", data: { schemaVersion: 1, updatedAt: "", checked: {} } };
}

interface ParsedEdlEntry extends EdlEntry {
  mdChecked?: boolean;
}

function parseEdlMarkdownFallback(markdown: string, relPath: string): ParsedEdlEntry[] {
  // 先解析「## 后期剪辑明细表」以补充 watchOrder / sceneId / sourcePath
  const tableRowsByKey = new Map<string, { watchOrder: number; sceneId: string; shotId: string; sourcePath: string }>();
  let section: "none" | "table" | "checklist" = "none";
  for (const rawLine of markdown.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (/^##\s+后期剪辑明细表/u.test(line)) {
      section = "table";
      continue;
    }
    if (/^##\s+剪映核对清单/u.test(line)) {
      section = "checklist";
      continue;
    }
    if (/^##\s+/u.test(line)) {
      section = "none";
      continue;
    }
    if (section === "table" && line.startsWith("|") && !line.includes("---")) {
      const cells = line.split("|").slice(1, -1).map((c) => c.trim());
      if (cells.length >= 6 && cells[0] !== "观看顺序") {
        const watchOrder = Number.parseInt(cells[0] ?? "", 10);
        const sceneCell = cells[1] ?? "";
        const shotCell = cells[2] ?? "";
        const catCell = cells[3] ?? "";
        const descCell = cells[4] ?? "";
        const srcCell = cells[5] ?? "";
        const sceneId = sceneIdFromDirectory(sceneCell) ?? (/^scene-/iu.test(sceneCell) ? sceneCell.toLowerCase() : "scene-001");
        const shotId =
          shotCell === "—" || shotCell === "-" || shotCell === ""
            ? "—"
            : (shotIdFromDirectory(shotCell) ?? (/^shot-/iu.test(shotCell) ? shotCell.toLowerCase() : "—"));
        const linkMatch = srcCell.match(/\[[^\]]*\]\(([^)]+)\)/u);
        const sourcePath = linkMatch ? linkMatch[1]!.trim() : relPath;
        tableRowsByKey.set(`${shotId}::${catCell}::${descCell}`, {
          watchOrder: Number.isFinite(watchOrder) && watchOrder > 0 ? watchOrder : 0,
          sceneId,
          shotId,
          sourcePath,
        });
      }
    }
  }

  const entries: ParsedEdlEntry[] = [];
  let inChecklist = false;
  let idx = 0;
  for (const rawLine of markdown.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (/^##\s+剪映核对清单/u.test(line)) {
      inChecklist = true;
      continue;
    }
    if (inChecklist && /^##\s+/u.test(line)) {
      break;
    }
    if (!inChecklist) continue;
    const match = line.match(/^[-*]\s*\[([ xX])\]\s*【([^】]+)】([^：:]+)[：:]\s*(.+)$/u);
    if (!match) continue;
    const mdChecked = match[1]!.toLowerCase() === "x";
    const cat = match[2]!.trim();
    const target = match[3]!.trim();
    const description = match[4]!.trim();
    if (!description) continue;
    idx += 1;
    const validCategories: ReadonlyArray<EdlEntry["category"]> = [
      "转场/叠化",
      "黑场/渐亮/切黑",
      "日期/字幕/片名",
      "片段拼贴复用",
      "后期包装",
    ];
    const category = (validCategories as readonly string[]).includes(cat)
      ? (cat as EdlEntry["category"])
      : "后期包装";

    let shotId = "—";
    let sceneId = "scene-001";
    if (target.startsWith("场-") || /^scene-/iu.test(target)) {
      shotId = "—";
      sceneId = sceneIdFromDirectory(target) ?? (/^scene-/iu.test(target) ? target.toLowerCase() : "scene-001");
    } else if (target.startsWith("镜头-") || /^shot-/iu.test(target)) {
      shotId = shotIdFromDirectory(target) ?? target.replace(/^镜头-/u, "shot-").toLowerCase();
    }

    const tableMeta = tableRowsByKey.get(`${shotId}::${category}::${description}`);
    entries.push({
      watchOrder: tableMeta?.watchOrder || idx,
      shotId,
      sceneId: tableMeta?.sceneId ?? sceneId,
      category,
      description,
      sourcePath: tableMeta?.sourcePath ?? relPath,
      mdChecked,
    });
  }
  return entries;
}

export function deliveryMethods(pathname: string): readonly string[] | undefined {
  return DELIVERY_EXACT_METHODS[pathname];
}

const fingerprintGuardSchema = z.union([z.string().regex(/^[0-9a-f]{64}$/u), z.null()]).optional();

const legacySegmentBodyItem = z
  .object({
    shotId: z.string().min(1, "shotId 不能为空"),
    storyboardIds: z.array(z.string().min(1, "storyboardIds 内不能有空元素")).max(50),
    trimStartSeconds: z.number().min(0, "trimStartSeconds 不能为负").optional(),
    trimEndSeconds: z.number().min(0, "trimEndSeconds 不能为负").optional(),
  })
  .strict();

const sequencePutBodySchema = z.union([
  z
    .object({
      schemaVersion: z.literal(2).optional(),
      usages: z.array(sequenceUsageInputSchema).max(500),
      subtitles: z.array(sequenceSubtitleInputSchema).max(2000).optional(),
      audioTracksExtension: audioTracksExtensionSchema.optional(),
      expectedSequenceFingerprint: fingerprintGuardSchema,
      resetCorrupt: z.boolean().optional(),
    })
    .strict(),
  z
    .object({
      segments: z.array(legacySegmentBodyItem).max(500),
      expectedSequenceFingerprint: fingerprintGuardSchema,
      resetCorrupt: z.boolean().optional(),
    })
    .strict(),
]);

const AUDIO_IMPORT_MAX_BODY_BYTES = 140 * 1024 * 1024;

const audioImportRequestSchema = z
  .object({
    sourcePath: z.string().min(1).max(1000).optional(),
    fileName: z.string().min(1).max(260).optional(),
    contentBase64: z.string().min(1).optional(),
  })
  .strict()
  .refine(
    (val) => Boolean(val.sourcePath) || (Boolean(val.fileName) && Boolean(val.contentBase64)),
    { message: "请提供本地音频文件路径（sourcePath）或上传内容（fileName 与 contentBase64）。" },
  );

const audioDeleteBodySchema = z
  .object({
    relativePath: z.string().min(1).max(400),
  })
  .strict();

function audioLibraryHttpStatus(code: AudioLibraryErrorCode): number {
  switch (code) {
    case "invalid-input":
    case "audio-path-unsafe":
    case "audio-extension-unsupported":
    case "audio-magic-invalid":
    case "audio-empty":
      return 400;
    case "audio-too-large":
      return 413;
    case "audio-not-found":
      return 404;
    case "write-mode-readonly":
    case "audio-source-unreadable":
    case "audio-delete-failed":
      return 200;
  }
}

const preflightInputSchema = z
  .object({
    routes: z.array(z.enum(["cross-platform", "ffmpeg-mp4", "jianying-draft"])).min(1).max(3).optional(),
    ffmpegPath: z
      .union([
        z.null(),
        z
          .string()
          .min(1)
          .max(500)
          .superRefine((value, ctx) => {
            const checked = validateFfmpegExecutablePathSyntax(value);
            if (!checked.ok) {
              ctx.addIssue({
                code: z.ZodIssueCode.custom,
                message: checked.message ?? "外部 FFmpeg 路径不合法",
              });
            }
          }),
      ])
      .optional(),
    skipFfmpegBinaryCheck: z.boolean().optional(),
    missingStrategy: z.enum(["still-placeholder", "skip-missing"]).optional(),
    burnSubtitles: z.boolean().optional(),
  })
  .strict();

const platformCopySchema = z
  .object({
    enabled: z.boolean(),
    title: z.string().max(1000),
    titleCandidates: z.array(z.string().max(1000)).max(20),
    body: z.string().max(20000),
    mainTopic: z.string().max(500),
    tags: z.array(z.string().max(200)).max(120),
    sameAsDouyin: z.boolean().optional(),
  })
  .strict();

const coverRatioSchema = z.enum(["16:9", "3:4", "4:3", "6:7"]);

const cropRectSchema = z
  .object({
    x: z.number().min(0).max(1),
    y: z.number().min(0).max(1),
    width: z.number().positive().max(1),
    height: z.number().positive().max(1),
    exportedRelPath: z.string().nullable(),
    exportedWidth: z.number().int().positive().optional(),
    exportedHeight: z.number().int().positive().optional(),
    updatedAt: z.string().nullable(),
  })
  .strict();

const publishBundleSchema = z
  .object({
    schemaVersion: z.literal(1).optional(),
    updatedAt: z.string().nullable().optional(),
    platforms: z
      .object({
        douyin: platformCopySchema,
        kuaishou: platformCopySchema,
        channels: platformCopySchema,
        xiaohongshu: platformCopySchema,
        bilibili: platformCopySchema,
        youtube: platformCopySchema,
      })
      .strict(),
    cover: z
      .object({
        masterCoverRelPath: z.string().nullable(),
        masterWidth: z.number().int().nullable(),
        masterHeight: z.number().int().nullable(),
        activeRatio: coverRatioSchema,
        crops: z
          .object({
            "16:9": cropRectSchema,
            "3:4": cropRectSchema,
            "4:3": cropRectSchema,
            "6:7": cropRectSchema,
          })
          .strict(),
        coverTitles: z
          .object({
            main: z.string().max(200),
            sub: z.string().max(200),
          })
          .strict(),
      })
      .strict(),
  })
  .strict();

const coverCropRequestSchema = z
  .object({
    sourceRelPath: z.string().min(1).max(500).nullable().optional(),
    ratio: coverRatioSchema,
    crop: z
      .object({
        x: z.number().min(0).max(1),
        y: z.number().min(0).max(1),
        width: z.number().positive().max(1),
        height: z.number().positive().max(1),
      })
      .strict(),
    croppedPngBase64: z.string().min(1).max(16_000_000).optional(),
  })
  .strict();

const coverGenerateRequestSchema = z
  .object({
    orientation: z.enum(["16:9", "3:4"]),
    authorized: z.boolean().optional(),
    authorizedBy: z.string().min(1).max(120).optional(),
    quoteId: z.string().min(1).max(120).optional(),
    approvedCreditCeiling: z.number().int().min(0).optional(),
    prompt: z.string().min(1).max(2000).optional(),
    model: z.string().min(1).max(120).optional(),
  })
  .strict();

interface CoverQuoteRecord {
  quoteId: string;
  projectRootKey: string;
  orientation: "16:9" | "3:4";
  modelKey: string;
  explicitPrompt: string | null;
  promptText: string;
  payloadSha256: string;
  estimatedCredits: number;
  expiresAt: number;
  consumed: boolean;
}

const COVER_QUOTE_TTL_MS = 15 * 60 * 1000;
const MAX_COVER_QUOTES_PER_SESSION = 200;
const coverQuotesBySession = new WeakMap<object, Map<string, CoverQuoteRecord>>();

function getSessionCoverQuotes(session: object): Map<string, CoverQuoteRecord> {
  let map = coverQuotesBySession.get(session);
  if (map === undefined) {
    map = new Map<string, CoverQuoteRecord>();
    coverQuotesBySession.set(session, map);
  }
  return map;
}

function normalizeCoverProjectRootKey(projectRoot: string): string {
  const resolved = path.resolve(projectRoot);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function computeCoverQuotePayloadSha256(input: {
  projectRootKey: string;
  orientation: "16:9" | "3:4";
  modelKey: string;
  explicitPrompt: string | null;
  promptText: string;
}): string {
  return createHash("sha256")
    .update(JSON.stringify(input), "utf8")
    .digest("hex");
}

const publishDraftRequestSchema = z
  .object({
    mode: z.enum(["auto", "offline"]).optional(),
    model: z
      .object({
        providerId: z.string().min(1),
        modelId: z.string().min(1),
      })
      .strict()
      .optional(),
  })
  .strict();

function buildMetricsMap(bundle: PublishBundle): Record<PublishPlatformId, PlatformMetrics> {
  const result = {} as Record<PublishPlatformId, PlatformMetrics>;
  for (const id of PUBLISH_PLATFORM_IDS) {
    const copy =
      id === "kuaishou" && bundle.platforms.kuaishou.sameAsDouyin
        ? { ...bundle.platforms.douyin, enabled: bundle.platforms.kuaishou.enabled, sameAsDouyin: true }
        : bundle.platforms[id];
    result[id] = evaluatePlatformMetrics(id, copy);
  }
  return result;
}

export async function handleDeliveryRoutes(ctx: RouteContext): Promise<boolean> {
  const { req, res, url, pathname, session } = ctx;

  if (pathname === "/api/media/assets") {
    const assetsShotId = url.searchParams.get("shotId") ?? "";
    if (assetsShotId.length === 0) {
      writeInvalidInput(res, "shotId 查询参数不能为空。");
      return true;
    }
    writeJson(res, 200, await session.mediaAssets(assetsShotId));
    return true;
  }

  if (pathname === "/api/media/review") {
    const read = await readParsedJsonBody(req, res);
    if (read.ok === false) return true;
    const parsed = mediaReviewInputSchema.safeParse(read.body);
    if (!parsed.success) {
      writeInvalidInput(res, `入参不符合要求：${parsed.error.issues.map((issue) => issue.message).join("；")}`);
      return true;
    }
    writeJson(res, 200, await session.mediaReview(parsed.data));
    return true;
  }

  if (pathname === "/api/media/select") {
    const read = await readParsedJsonBody(req, res);
    if (read.ok === false) return true;
    const parsed = mediaSelectInputSchema.safeParse(read.body);
    if (!parsed.success) {
      writeInvalidInput(res, `入参不符合要求：${parsed.error.issues.map((issue) => issue.message).join("；")}`);
      return true;
    }
    writeJson(res, 200, await session.mediaSelect(parsed.data));
    return true;
  }

  if (pathname === "/api/sequence" && (req.method === "GET" || req.method === "HEAD")) {
    writeJson(res, 200, await session.getSequence());
    return true;
  }

  if (pathname === "/api/sequence" && req.method === "PUT") {
    const read = await readParsedJsonBody(req, res);
    if (read.ok === false) return true;
    const parsed = sequencePutBodySchema.safeParse(read.body);
    if (!parsed.success) {
      writeInvalidInput(res, `入参不符合要求：${parsed.error.issues.map((issue) => issue.message).join("；")}`);
      return true;
    }
    const { expectedSequenceFingerprint, resetCorrupt, ...rawInput } = parsed.data;
    const guard =
      expectedSequenceFingerprint === undefined && resetCorrupt !== true
        ? undefined
        : ({
            ...(expectedSequenceFingerprint !== undefined ? { expectedFingerprint: expectedSequenceFingerprint } : {}),
            ...(resetCorrupt === true ? { resetCorrupt: true } : {}),
          } as { expectedFingerprint: string | null });
    writeJson(res, 200, await session.putSequence(rawInput as SequencePutInput, guard));
    return true;
  }

  if (pathname === "/api/sequence/audio/assets" && (req.method === "GET" || req.method === "HEAD")) {
    const source = session.dataSource;
    if (source === null) {
      writeJson(res, 200, notOpenError());
      return true;
    }
    const configuredFfmpeg = session.settings.externalFfmpegPath();
    const listed = await listProjectAudioAssets(
      source.snapshot.projectRoot,
      configuredFfmpeg === null ? {} : { ffmpegPath: configuredFfmpeg },
    );
    if (!listed.ok) {
      writeJson(res, audioLibraryHttpStatus(listed.error.code), listed);
      return true;
    }
    writeJson(res, 200, listed);
    return true;
  }

  if (pathname === "/api/sequence/audio/import" && req.method === "POST") {
    const source = session.dataSource;
    if (source === null) {
      req.resume();
      writeJson(res, 200, notOpenError());
      return true;
    }
    if (session.writeMode === "readonly") {
      req.resume();
      writeReadonlyBlocked(res);
      return true;
    }
    await withLargeUploadSlot(req, res, async () => {
      const read = await readParsedJsonBody(req, res, false, AUDIO_IMPORT_MAX_BODY_BYTES);
      if (!read.ok) return;
      const parsed = audioImportRequestSchema.safeParse(read.body);
      if (!parsed.success) {
        writeInvalidInput(res, `导入音频入参不合规：${parsed.error.issues.map((i) => i.message).join("；")}`);
        return;
      }
      const configuredFfmpeg = session.settings.externalFfmpegPath();
      const imported = await importProjectAudioAsset(
        source.snapshot.projectRoot,
        {
          ...(parsed.data.sourcePath === undefined ? {} : { sourcePath: parsed.data.sourcePath }),
          ...(parsed.data.fileName === undefined ? {} : { fileName: parsed.data.fileName }),
          ...(parsed.data.contentBase64 === undefined ? {} : { contentBase64: parsed.data.contentBase64 }),
          ...(configuredFfmpeg === null ? {} : { ffmpegPath: configuredFfmpeg }),
        },
        { writeMode: session.writeMode },
      );
      if (!imported.ok) {
        writeJson(res, audioLibraryHttpStatus(imported.error.code), imported);
        return;
      }
      writeJson(res, 200, imported);
    });
    return true;
  }

  if (
    (pathname === "/api/sequence/audio/assets" && req.method === "DELETE") ||
    (pathname === "/api/sequence/audio/assets/delete" && req.method === "POST")
  ) {
    const read = await readParsedJsonBody(req, res, true);
    if (!read.ok) return true;
    const rawBody = read.body;
    let relativePath: string | null = null;
    if (rawBody !== null && typeof rawBody === "object" && !Array.isArray(rawBody) && Object.keys(rawBody).length > 0) {
      const parsed = audioDeleteBodySchema.safeParse(rawBody);
      if (!parsed.success) {
        writeInvalidInput(res, "删除音频入参不合规，仅接受 relativePath 字段。");
        return true;
      }
      relativePath = parsed.data.relativePath;
    } else if (req.method === "DELETE") {
      const queryRel = url.searchParams.get("relativePath");
      if (queryRel !== null && queryRel.length > 0 && queryRel.length <= 400) {
        relativePath = queryRel;
      }
    }
    if (relativePath === null) {
      writeInvalidInput(res, "删除音频必须提供 relativePath。");
      return true;
    }
    const source = session.dataSource;
    if (source === null) {
      writeJson(res, 200, notOpenError());
      return true;
    }
    if (session.writeMode === "readonly") {
      writeReadonlyBlocked(res);
      return true;
    }
    const deleted = await deleteProjectAudioAssetToTrash(source.snapshot.projectRoot, relativePath, {
      writeMode: session.writeMode,
      ...(ctx.trashItem === undefined ? {} : { trashItem: ctx.trashItem }),
    });
    if (!deleted.ok) {
      writeJson(res, audioLibraryHttpStatus(deleted.error.code), deleted);
      return true;
    }
    writeJson(res, 200, deleted);
    return true;
  }

  if (pathname === "/api/static-preview") {
    const source = session.dataSource;
    if (source === null) {
      writeJson(res, 200, notOpenError());
      return true;
    }
    const requested = url.searchParams.get("source") ?? "confirmed";
    if (
      requested !== "confirmed" ||
      url.searchParams.getAll("source").length > 1 ||
      [...url.searchParams.keys()].some((key) => key !== "source")
    ) {
      writeInvalidInput(res, "静态预览只接受已保存的正式顺序表（source=confirmed）。");
      return true;
    }
    writeJson(res, 200, await buildStaticPreview(source.snapshot.projectRoot, "confirmed"));
    return true;
  }

  if (pathname === "/api/delivery/edl-checklist" && (req.method === "GET" || req.method === "HEAD")) {
    const source = session.dataSource;
    if (source === null) {
      writeJson(res, 200, notOpenError());
      return true;
    }
    const projectRoot = source.snapshot.projectRoot;
    const [configRes, storedState] = await Promise.all([
      readProjectConfig(projectRoot).catch(() => ({ config: null, issues: [] })),
      readEdlChecklistStore(projectRoot),
    ]);
    const stored = storedState.data;
    const roughCutEnabled = effectiveRoughCutEnabled(configRes.config);
    const edlRelPath = step6EdlRelPath();
    const edlAbsPath = path.join(projectRoot, ...edlRelPath.split("/"));
    let edlMarkdown = "";
    let edlFileExists = false;
    try {
      const edlCheck = await verifyNoSymlinkInsideRoot(projectRoot, edlAbsPath, { expect: "file" });
      if (edlCheck.ok && edlCheck.realPath !== undefined) {
        edlMarkdown = await readFile(edlCheck.realPath, "utf8");
        edlFileExists = true;
      }
    } catch {
      edlFileExists = false;
    }
    let extracted: EdlEntry[] = [];
    try {
      const tree = await buildContentTree(projectRoot);
      extracted = await extractEdlEntries(projectRoot, tree);
    } catch {
      extracted = [];
    }
    const mdEntries = edlFileExists && edlMarkdown.length > 0 ? parseEdlMarkdownFallback(edlMarkdown, edlRelPath) : [];
    const extractedByExactKey = new Map<string, EdlEntry>(
      extracted.map((e) => [`${e.shotId}::${e.category}::${e.description}`, e]),
    );
    let entries: ParsedEdlEntry[];
    if (mdEntries.length > 0) {
      const mergedMd = mdEntries.map((md) => {
        const matched = extractedByExactKey.get(`${md.shotId}::${md.category}::${md.description}`);
        return matched ? { ...matched, mdChecked: md.mdChecked } : md;
      });
      const mdBucketCounts = new Map<string, number>();
      for (const md of mergedMd) {
        const bk = `${md.shotId}::${md.category}`;
        mdBucketCounts.set(bk, (mdBucketCounts.get(bk) ?? 0) + 1);
      }
      const extraFromTree: ParsedEdlEntry[] = [];
      const seenTreeBuckets = new Map<string, number>();
      for (const ex of extracted) {
        const bk = `${ex.shotId}::${ex.category}`;
        const idxInBucket = (seenTreeBuckets.get(bk) ?? 0) + 1;
        seenTreeBuckets.set(bk, idxInBucket);
        if (idxInBucket > (mdBucketCounts.get(bk) ?? 0)) {
          extraFromTree.push(ex);
        }
      }
      entries = [...mergedMd, ...extraFromTree];
    } else {
      entries = extracted;
    }
    const seen = new Map<string, number>();
    const items = entries.map((entry) => {
      const baseKey = `${entry.shotId}::${entry.category}::${entry.sourcePath}::${entry.description}`;
      const occ = (seen.get(baseKey) ?? 0) + 1;
      seen.set(baseKey, occ);
      const id = buildEdlItemId(entry, occ);
      const state = stored.checked[id];
      const checked = state !== undefined ? state.checked === true : entry.mdChecked === true;
      return {
        id,
        watchOrder: entry.watchOrder,
        shotId: entry.shotId,
        sceneId: entry.sceneId,
        category: entry.category,
        description: entry.description,
        sourcePath: entry.sourcePath,
        checked,
        checkedAt: state?.updatedAt ?? null,
      };
    });
    writeJson(res, 200, {
      ok: true,
      data: {
        roughCutEnabled,
        edlRelPath,
        edlFileExists,
        updatedAt: stored.updatedAt || null,
        totalCount: items.length,
        checkedCount: items.filter((item) => item.checked).length,
        ...(storedState.status === "corrupt"
          ? { warning: "剪映核对清单状态文件已损坏，本次按未勾选状态读取；下次勾选将先备份损坏文件后重建。" }
          : {}),
        items,
      },
    });
    return true;
  }

  if (pathname === "/api/delivery/edl-checklist/toggle") {
    const read = await readParsedJsonBody(req, res);
    if (!read.ok) return true;
    const parsed = z
      .object({
        itemId: z.string().min(1).max(120),
        checked: z.boolean(),
      })
      .strict()
      .safeParse(read.body);
    if (!parsed.success) {
      writeInvalidInput(res, "剪映清单勾选参数不合法。");
      return true;
    }
    const source = session.dataSource;
    if (source === null) {
      writeJson(res, 200, notOpenError());
      return true;
    }
    if (session.writeMode === "readonly") {
      writeReadonlyBlocked(res);
      return true;
    }
    const projectRoot = source.snapshot.projectRoot;
    const now = new Date().toISOString();
    const updated = await withProjectWriteLock(projectRoot, async () => {
      const currentState = await readEdlChecklistStore(projectRoot);
      const filePath = resolveAvwSafePath(projectRoot, EDL_CHECKLIST_FILE_NAME);
      let corruptWarning: string | undefined;
      if (currentState.status === "corrupt") {
        const corruptBytes = await readFile(filePath).catch(() => null);
        if (corruptBytes !== null) {
          const backupPath = `${filePath}.corrupt-${Date.now()}.bak`;
          await atomicWriteFile(backupPath, corruptBytes, { allowedRoot: projectRoot });
          corruptWarning = `原剪映清单状态文件已损坏，已备份至 ${path.basename(backupPath)} 并重建。`;
        } else {
          corruptWarning = "原剪映清单状态文件已损坏，已重建。";
        }
      }
      const next: EdlChecklistStored = {
        schemaVersion: 1,
        updatedAt: now,
        checked: {
          ...currentState.data.checked,
          [parsed.data.itemId]: { checked: parsed.data.checked, updatedAt: now },
        },
      };
      await atomicWriteFile(filePath, `${JSON.stringify(next, null, 2)}\n`, { allowedRoot: projectRoot });
      return { next, corruptWarning };
    });
    writeJson(res, 200, {
      ok: true,
      data: {
        itemId: parsed.data.itemId,
        checked: parsed.data.checked,
        updatedAt: updated.next.updatedAt,
        ...(updated.corruptWarning !== undefined ? { warning: updated.corruptWarning } : {}),
      },
    });
    return true;
  }

  if (pathname === "/api/export/preflight") {
    const read = await readParsedJsonBody(req, res, true);
    if (!read.ok) return true;
    const parsed = preflightInputSchema.safeParse(read.body);
    if (!parsed.success) {
      writeInvalidInput(res, `导出预检参数不合规：${parsed.error.issues.map((i) => i.message).join("；")}`);
      return true;
    }
    const source = session.dataSource;
    if (source === null) {
      writeJson(res, 200, notOpenError());
      return true;
    }
    const configuredFfmpeg = session.settings.externalFfmpegPath();
    const preflightInput =
      parsed.data.ffmpegPath === undefined && configuredFfmpeg !== null
        ? { ...parsed.data, ffmpegPath: configuredFfmpeg }
        : parsed.data;
    const report = await runExportPreflight(source.snapshot.projectRoot, preflightInput);
    writeJson(res, 200, { ok: true, data: report });
    return true;
  }

  if (pathname === "/api/export") {
    const read = await readParsedJsonBody(req, res, true);
    if (!read.ok) return true;
    const parsed = exportInputSchema.safeParse(read.body);
    if (!parsed.success) {
      writeInvalidInput(res, "导出参数不合规，仅接受受支持的路线、策略与确认版本指纹。");
      return true;
    }
    if (session.tasks === null) {
      writeJson(res, 200, notOpenError());
      return true;
    }
    if (session.writeMode === "readonly") {
      writeReadonlyBlocked(res);
      return true;
    }
    const configuredFfmpeg = session.settings.externalFfmpegPath();
    const exportInput =
      parsed.data.ffmpegPath === undefined && configuredFfmpeg !== null
        ? { ...parsed.data, ffmpegPath: configuredFfmpeg }
        : parsed.data;
    writeJson(res, 200, await session.tasks.triggerExport(exportInput));
    return true;
  }

  if (pathname === "/api/publish" && (req.method === "GET" || req.method === "HEAD")) {
    const source = session.dataSource;
    if (source === null) {
      writeJson(res, 200, notOpenError());
      return true;
    }
    const bundle = await readPublishWorkspace(source.snapshot.projectRoot);
    writeJson(res, 200, {
      ok: true,
      data: {
        bundle,
        leaks: scanPublishBundleLeaks(bundle),
        metrics: buildMetricsMap(bundle),
      },
    });
    return true;
  }

  if (pathname === "/api/publish" && req.method === "PUT") {
    const read = await readParsedJsonBody(req, res);
    if (!read.ok) return true;
    const parsed = publishBundleSchema.safeParse(read.body);
    if (!parsed.success) {
      writeInvalidInput(res, `发布物料结构不合规：${parsed.error.issues.map((i) => i.message).join("；")}`);
      return true;
    }
    const source = session.dataSource;
    if (source === null) {
      writeJson(res, 200, notOpenError());
      return true;
    }
    if (session.writeMode === "readonly") {
      writeReadonlyBlocked(res);
      return true;
    }
    const normalized: PublishBundle = {
      schemaVersion: 1,
      updatedAt: parsed.data.updatedAt ?? null,
      platforms: parsed.data.platforms,
      cover: parsed.data.cover,
    };
    const saved = await writePublishWorkspace(source.snapshot.projectRoot, normalized);
    writeJson(res, 200, {
      ok: true,
      data: {
        bundle: saved,
        leaks: scanPublishBundleLeaks(saved),
        metrics: buildMetricsMap(saved),
      },
    });
    return true;
  }

  if (pathname === "/api/publish/draft") {
    const read = await readParsedJsonBody(req, res, true);
    if (!read.ok) return true;
    const parsed = publishDraftRequestSchema.safeParse(read.body ?? {});
    if (!parsed.success) {
      writeInvalidInput(res, "发布文案起草入参不合规。");
      return true;
    }
    const source = session.dataSource;
    if (source === null) {
      writeJson(res, 200, notOpenError());
      return true;
    }

    const projectRoot = source.snapshot.projectRoot;
    const drafted = await draftPublishBundleFromStep1To3(projectRoot);
    const draftSource = "offline-fallback" as const;
    const modelLabel = "离线抽提（Step 1–3）";
    const fallbackReason: string | null = null;

    writeJson(res, 200, {
      ok: true,
      data: {
        bundle: drafted,
        leaks: scanPublishBundleLeaks(drafted),
        metrics: buildMetricsMap(drafted),
        draftSource,
        modelLabel,
        fallbackReason,
      },
    });
    return true;
  }

  if (pathname === "/api/publish/scan-leaks" || pathname === "/api/publish/clean-leaks") {
    const read = await readParsedJsonBody(req, res);
    if (!read.ok) return true;
    const parsed = z.object({ bundle: publishBundleSchema }).strict().safeParse(read.body);
    if (!parsed.success) {
      writeInvalidInput(res, "发布文案检查入参不合规。");
      return true;
    }
    const normalized: PublishBundle = {
      schemaVersion: 1,
      updatedAt: parsed.data.bundle.updatedAt ?? null,
      platforms: parsed.data.bundle.platforms,
      cover: parsed.data.bundle.cover,
    };
    if (pathname === "/api/publish/scan-leaks") {
      writeJson(res, 200, {
        ok: true,
        data: { leaks: scanPublishBundleLeaks(normalized), metrics: buildMetricsMap(normalized) },
      });
      return true;
    }
    const cleaned = cleanPublishBundleLeaks(normalized);
    writeJson(res, 200, {
      ok: true,
      data: { bundle: cleaned, leaks: scanPublishBundleLeaks(cleaned), metrics: buildMetricsMap(cleaned) },
    });
    return true;
  }

  if (pathname === "/api/publish/cover/crop") {
    await withLargeUploadSlot(req, res, async () => {
      const read = await readParsedJsonBody(req, res, false, 18 * 1024 * 1024);
      if (!read.ok) return;
      const parsed = coverCropRequestSchema.safeParse(read.body);
      if (!parsed.success) {
        writeInvalidInput(res, `封面裁切参数不合规：${parsed.error.issues.map((i) => i.message).join("；")}`);
        return;
      }
      const source = session.dataSource;
      if (source === null) {
        writeJson(res, 200, notOpenError());
        return;
      }
      if (session.writeMode === "readonly") {
        writeReadonlyBlocked(res);
        return;
      }
      try {
        const result = await exportCroppedCover({
          projectRoot: source.snapshot.projectRoot,
          sourceRelPath: parsed.data.sourceRelPath,
          ratio: parsed.data.ratio,
          crop: parsed.data.crop,
          ...(parsed.data.croppedPngBase64 !== undefined ? { croppedPngBase64: parsed.data.croppedPngBase64 } : {}),
        });
        writeJson(res, 200, { ok: true, data: result });
      } catch (error: unknown) {
        if (error instanceof CoverCropError) {
          writeJson(res, 200, { ok: false, error: { code: error.code, message: error.message } });
        } else {
          writeJson(res, 200, {
            ok: false,
            error: { code: "cover-crop-failed", message: error instanceof Error ? error.message : "封面裁切导出失败。" },
          });
        }
      }
    });
    return true;
  }

  if (pathname === "/api/publish/cover/sources") {
    const source = session.dataSource;
    if (source === null) {
      writeJson(res, 200, notOpenError());
      return true;
    }
    const sources = await listCoverCandidateImages(source.snapshot.projectRoot);
    writeJson(res, 200, { ok: true, data: { sources } });
    return true;
  }

  if (pathname === "/api/publish/cover/upload") {
    await withLargeUploadSlot(req, res, async () => {
      const read = await readParsedJsonBody(req, res, false, 22 * 1024 * 1024);
      if (!read.ok) return;
      const parsed = z
        .object({
          sourceFilePath: z.string().min(1).max(600).optional(),
          bytesBase64: z.string().min(1).max(20_000_000).optional(),
          fileName: z.string().min(1).max(200).optional(),
        })
        .strict()
        .refine((v) => Boolean(v.sourceFilePath) || Boolean(v.bytesBase64), {
          message: "必须提供本地文件路径或图片内容。",
        })
        .safeParse(read.body);
      if (!parsed.success) {
        writeInvalidInput(res, "本地封面上传参数不合法。");
        return;
      }
      const source = session.dataSource;
      if (source === null) {
        writeJson(res, 200, notOpenError());
        return;
      }
      if (session.writeMode === "readonly") {
        writeReadonlyBlocked(res);
        return;
      }
      const projectRoot = source.snapshot.projectRoot;
      const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/u;
      if (parsed.data.fileName !== undefined && CONTROL_CHAR_PATTERN.test(parsed.data.fileName)) {
        writeInvalidInput(res, "本地封面上传参数不合法。");
        return;
      }
      let rawBytes: Buffer;
      let originalName = parsed.data.fileName ?? "cover.png";
      if (parsed.data.sourceFilePath) {
        const rawSourcePath = parsed.data.sourceFilePath.trim();
        if (
          !rawSourcePath
          || CONTROL_CHAR_PATTERN.test(rawSourcePath)
          || UNC_OR_DEVICE_PATH_PREFIX_PATTERN.test(rawSourcePath)
        ) {
          writeInvalidInput(res, "所选本地封面路径无效或位于受保护目录内。");
          return;
        }
        const candidatePath = path.resolve(rawSourcePath);
        if (UNC_OR_DEVICE_PATH_PREFIX_PATTERN.test(candidatePath)) {
          writeInvalidInput(res, "所选本地封面路径无效或位于受保护目录内。");
          return;
        }
        const candidateLstat = await lstat(candidatePath).catch(() => null);
        if (!candidateLstat || candidateLstat.isSymbolicLink() || !candidateLstat.isFile()) {
          writeInvalidInput(res, "所选本地封面路径无效或位于受保护目录内。");
          return;
        }
        const realProjectRoot = await realpath(path.resolve(projectRoot)).catch(() => path.resolve(projectRoot));
        const realAvwRoot = await realpath(path.join(realProjectRoot, ".cranefilm")).catch(() => path.join(realProjectRoot, ".cranefilm"));
        const realGitRoot = await realpath(path.join(realProjectRoot, ".git")).catch(() => path.join(realProjectRoot, ".git"));
        const resolvedReal = await realpath(candidatePath).catch(() => null);
        if (resolvedReal && UNC_OR_DEVICE_PATH_PREFIX_PATTERN.test(resolvedReal)) {
          writeInvalidInput(res, "所选本地封面路径无效或位于受保护目录内。");
          return;
        }
        const norm = (p: string) => (process.platform === "win32" ? p.toLowerCase() : p);
        const isInsideOrSame = (parent: string, child: string) => {
          const rel = path.relative(norm(parent), norm(child));
          return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
        };
        const hasHiddenSegmentInProject =
          resolvedReal !== null &&
          isInsideOrSame(realProjectRoot, resolvedReal) &&
          path.relative(norm(realProjectRoot), norm(resolvedReal))
            .split(path.sep)
            .some((seg) => seg.startsWith("."));
        if (
          !resolvedReal ||
          isInsideOrSame(realAvwRoot, resolvedReal) ||
          isInsideOrSame(realGitRoot, resolvedReal) ||
          hasHiddenSegmentInProject ||
          path.basename(resolvedReal).startsWith(".")
        ) {
          writeInvalidInput(res, "所选本地封面路径无效或位于受保护目录内。");
          return;
        }
        const st = await stat(resolvedReal).catch(() => null);
        if (!st || !st.isFile() || st.size <= 0 || st.size > 16 * 1024 * 1024) {
          writeInvalidInput(res, "所选封面文件不存在、不是常规文件或超过 16MB 限制。");
          return;
        }
        rawBytes = await readFile(resolvedReal);
        originalName = path.basename(resolvedReal);
      } else {
        rawBytes = Buffer.from(parsed.data.bytesBase64!, "base64");
        if (rawBytes.length <= 0 || rawBytes.length > 16 * 1024 * 1024) {
          writeInvalidInput(res, "本地封面文件大小超过 16MB 限制或内容为空。");
          return;
        }
      }
      const dims = parseImageDimensions(rawBytes);
      if (dims.format === "unknown" || dims.width <= 0 || dims.height <= 0) {
        writeJson(res, 200, {
          ok: false,
          error: { code: "cover-crop-invalid-image", message: "仅支持未损坏的 PNG、JPEG 或 WebP 图片作为封面。" },
        });
        return;
      }
      const coverFormat = dims.format;
      const ext = coverFormat === "jpeg" ? ".jpg" : coverFormat === "webp" ? ".webp" : ".png";
      const safeStem = path.basename(originalName, path.extname(originalName))
        .replace(/[^a-zA-Z0-9_\-\u4e00-\u9fa5]+/gu, "_")
        .replace(/^_+|_+$/gu, "")
        .slice(0, 40) || "cover";
      const outFileName = `master-${safeStem}-${Date.now().toString(36)}${ext}`;
      const coverRelDir = path.posix.join(PUBLISH_DIR_NAME, COVER_ASSETS_DIR_NAME);
      const coverAbsDir = path.join(projectRoot, PUBLISH_DIR_NAME, COVER_ASSETS_DIR_NAME);
      const coverDirCheck = await verifyNoSymlinkInsideRoot(projectRoot, coverAbsDir, { allowMissing: true, expect: "dir" });
      if (!coverDirCheck.ok) {
        writeInvalidInput(res, "发布封面目录包含符号链接或越界，已拒绝写入。");
        return;
      }
      const masterCoverRelPath = path.posix.join(coverRelDir, outFileName);
      await withProjectWriteLock(projectRoot, async () => {
        await atomicWriteFile(path.join(coverAbsDir, outFileName), rawBytes, {
          allowedRoot: projectRoot,
          mediaKind: coverFormat,
        });
      });
      writeJson(res, 200, {
        ok: true,
        data: {
          masterCoverRelPath,
          width: dims.width,
          height: dims.height,
          format: dims.format,
        },
      });
    });
    return true;
  }

  if (pathname === "/api/publish/cover/generate") {
    const read = await readParsedJsonBody(req, res);
    if (!read.ok) return true;
    const parsed = coverGenerateRequestSchema.safeParse(read.body);
    if (!parsed.success) {
      writeInvalidInput(res, "专生主封面比例仅支持 16:9 或 3:4。");
      return true;
    }
    const source = session.dataSource;
    if (source === null) {
      writeJson(res, 200, notOpenError());
      return true;
    }
    if (session.writeMode === "readonly") {
      writeReadonlyBlocked(res);
      return true;
    }
    const projectRoot = source.snapshot.projectRoot;
    const extPlatformStatus = session.tasks?.getExtensionPlatformStatus?.();
    if (
      extPlatformStatus?.effectivePlatform === "dreamina"
      || (extPlatformStatus?.extensionEnabled === true && extPlatformStatus.activePlatform === "dreamina")
    ) {
      writeJson(res, 200, {
        ok: false,
        error: {
          code: "cover-dreamina-quote-required",
          message: "当前已启用即梦（Dreamina）生成平台，禁止降级为本地模拟封面；请先通过即梦报价确认弹窗（报价并确认积分上限）后再生成主封面。",
        },
      });
      return true;
    }
    if (
      extPlatformStatus?.extensionEnabled === true
      && extPlatformStatus.activePlatform === "libtv"
      && !extPlatformStatus.libtvReady
    ) {
      writeJson(res, 200, {
        ok: false,
        error: {
          code: "generation-platform-not-ready",
          message: "当前已启用 LibTV 生成平台，但尚未就绪（请先完善凭据与接口地址），已禁止降级为本地模拟封面。",
        },
      });
      return true;
    }
    const effectivePlatform =
      extPlatformStatus?.effectivePlatform ?? session.tasks?.getPlatformStatus().effectivePlatform;
    if (effectivePlatform === "libtv" && session.tasks !== null) {
      const modelKey = parsed.data.model?.trim() || DEFAULT_IMAGE_MODEL_KEY;
      let estimate: ReturnType<typeof estimateGenerationCredits>;
      try {
        estimate = estimateGenerationCredits({
          modelKey,
          modality: "image",
          count: 1,
          settings: { aspect: parsed.data.orientation },
        });
      } catch (error: unknown) {
        writeInvalidInput(
          res,
          `主封面生成模型参数不合法：${error instanceof Error ? error.message : String(error)}`,
        );
        return true;
      }
      const estimatedCredits = estimate.credits ?? 20;
      const projectRootKey = normalizeCoverProjectRootKey(projectRoot);
      const explicitPrompt = parsed.data.prompt?.trim() ?? null;
      const sessionQuotes = getSessionCoverQuotes(session);

      if (parsed.data.authorized !== true) {
        const nowMs = Date.now();
        for (const [key, existing] of sessionQuotes.entries()) {
          if (existing.consumed || existing.expiresAt <= nowMs) {
            sessionQuotes.delete(key);
          }
        }
        while (sessionQuotes.size >= MAX_COVER_QUOTES_PER_SESSION) {
          const oldestKey = sessionQuotes.keys().next().value;
          if (oldestKey === undefined) break;
          sessionQuotes.delete(oldestKey);
        }

        const promptText =
          explicitPrompt && explicitPrompt.length > 0
            ? explicitPrompt
            : await (async () => {
                const ctx = await collectStep1To3SummaryContext(projectRoot);
                return `电影感短片主视觉封面海报，${parsed.data.orientation} 构图，主体突出，预留标题留白区。剧情主旨：${ctx.headline}。${ctx.logline}`;
              })();
        const quoteId = `covq_${randomUUID().replace(/-/gu, "")}`;
        const expiresAt = nowMs + COVER_QUOTE_TTL_MS;
        const payloadSha256 = computeCoverQuotePayloadSha256({
          projectRootKey,
          orientation: parsed.data.orientation,
          modelKey,
          explicitPrompt,
          promptText,
        });
        sessionQuotes.set(quoteId, {
          quoteId,
          projectRootKey,
          orientation: parsed.data.orientation,
          modelKey,
          explicitPrompt,
          promptText,
          payloadSha256,
          estimatedCredits,
          expiresAt,
          consumed: false,
        });
        writeJson(res, 200, {
          ok: true,
          data: {
            requiresAuthorization: true,
            quoteId,
            expiresAt: new Date(expiresAt).toISOString(),
            platform: "libtv",
            modelKey,
            estimatedCredits,
            masterCoverRelPath: null,
            width: 0,
            height: 0,
            activeRatio: parsed.data.orientation,
            message: `当前已启用真实生图平台（LibTV），生成「${parsed.data.orientation}」主封面预计消耗约 ${estimatedCredits} 积分，请先确认授权。`,
          },
        });
        return true;
      }

      const authorizedBy = parsed.data.authorizedBy?.trim() ?? "";
      if (authorizedBy.length === 0) {
        writeJson(res, 400, {
          ok: false,
          error: {
            code: "cover-authorization-required",
            message: "真实平台生成主封面必须填写授权人标识。",
          },
        });
        return true;
      }
      const quoteId = parsed.data.quoteId?.trim() ?? "";
      if (quoteId.length === 0) {
        writeJson(res, 400, {
          ok: false,
          error: {
            code: "cover-quote-required",
            message: "真实平台生成主封面必须先获取服务端报价凭证（quoteId）并确认授权。",
          },
        });
        return true;
      }
      const approvedCreditCeiling = parsed.data.approvedCreditCeiling;
      if (approvedCreditCeiling === undefined) {
        writeJson(res, 400, {
          ok: false,
          error: {
            code: "cover-credit-ceiling-required",
            message: "真实平台生成主封面必须确认积分上限（approvedCreditCeiling）。",
          },
        });
        return true;
      }

      const quoteRecord = sessionQuotes.get(quoteId);
      if (quoteRecord === undefined) {
        writeJson(res, 409, {
          ok: false,
          error: {
            code: "cover-quote-invalid",
            message: "主封面报价凭证不存在或已失效，请重新获取报价。",
          },
        });
        return true;
      }
      if (quoteRecord.consumed) {
        writeJson(res, 409, {
          ok: false,
          error: {
            code: "cover-quote-replayed",
            message: "该主封面报价凭证已被使用，请重新获取报价。",
          },
        });
        return true;
      }
      if (Date.now() > quoteRecord.expiresAt) {
        sessionQuotes.delete(quoteId);
        writeJson(res, 409, {
          ok: false,
          error: {
            code: "cover-quote-expired",
            message: "主封面报价凭证已过期，请重新获取报价。",
          },
        });
        return true;
      }
      const expectedPayloadSha256 = computeCoverQuotePayloadSha256({
        projectRootKey,
        orientation: parsed.data.orientation,
        modelKey,
        explicitPrompt,
        promptText: quoteRecord.promptText,
      });
      if (
        quoteRecord.projectRootKey !== projectRootKey
        || quoteRecord.orientation !== parsed.data.orientation
        || quoteRecord.modelKey !== modelKey
        || quoteRecord.explicitPrompt !== explicitPrompt
        || quoteRecord.payloadSha256 !== expectedPayloadSha256
      ) {
        writeJson(res, 409, {
          ok: false,
          error: {
            code: "cover-quote-mismatch",
            message: "主封面生成参数与报价凭证不一致，请重新获取报价。",
          },
        });
        return true;
      }
      if (approvedCreditCeiling < quoteRecord.estimatedCredits) {
        writeJson(res, 400, {
          ok: false,
          error: {
            code: "cover-credit-ceiling-too-low",
            message: "确认的积分上限低于本次预估消耗，请重新确认后再生成。",
          },
        });
        return true;
      }

      // 同步原子消费报价凭证，确保并发双提交与重放绝不会重复下发真实付费任务。
      quoteRecord.consumed = true;

      try {
        const promptText = quoteRecord.promptText;
        const coverRelDir = path.posix.join(PUBLISH_DIR_NAME, COVER_ASSETS_DIR_NAME);
        const objectId = quoteRecord.orientation === "16:9" ? "master-16x9" : "master-3x4";
        const prepared = await session.tasks.prepareGenerationBatch({
          items: [{
            objectId,
            category: "keyframe",
            purpose: "发布主封面",
            prompt: promptText,
            count: 1,
            platform: "libtv",
            model: quoteRecord.modelKey,
            aspect: quoteRecord.orientation,
            skipKeyframeGate: true,
            targetOutputDir: coverRelDir,
          }],
        });
        if (!prepared.ok) {
          writeJson(res, 200, { ok: false, error: prepared.error });
          return true;
        }
        const authorized = await session.tasks.authorizeGenerationBatch({
          authorized: true,
          authorizedBy,
          snapshot: prepared.data,
          initiator: "creator",
        });
        if (!authorized.ok) {
          writeJson(res, 200, { ok: false, error: authorized.error });
          return true;
        }
        const taskId = authorized.data.tasks[0]?.id;
        let clientClosed = false;
        const onClientClose = (): void => {
          if (!res.writableEnded) clientClosed = true;
        };
        res.once("close", onClientClose);
        let settledTask = taskId ? session.tasks.getTask(taskId) : null;
        try {
          if (taskId && settledTask && settledTask.state !== "finished") {
            const deadline = Date.now() + 180_000;
            while (Date.now() < deadline && !clientClosed && !res.destroyed) {
              await new Promise<void>((resolve) => setTimeout(resolve, 50));
              settledTask = session.tasks.getTask(taskId);
              if (!settledTask || settledTask.state === "finished") break;
            }
          }
        } finally {
          res.off("close", onClientClose);
        }
        if (clientClosed || res.destroyed || res.writableEnded) return true;
        if (!settledTask || settledTask.state !== "finished" || settledTask.result?.ok !== true) {
          const errMessage =
            settledTask?.result && !settledTask.result.ok
              ? settledTask.result.error.message
              : "真实主封面生成任务未完成，请前往生成记录查看详情。";
          writeJson(res, 200, {
            ok: false,
            error: {
              code: "cover-crop-failed",
              message: errMessage,
            },
          });
          return true;
        }
        const coverAbsDir = path.join(projectRoot, PUBLISH_DIR_NAME, COVER_ASSETS_DIR_NAME);
        const dirCheck = await verifyNoSymlinkInsideRoot(projectRoot, coverAbsDir, { expect: "dir" });
        const entries = dirCheck.ok ? await readdir(coverAbsDir).catch(() => []) : [];
        const matched = entries
          .filter(
            (name) =>
              !name.startsWith(".")
              && (name.startsWith(`${objectId}_`) || name.startsWith(`${objectId}-`) || name.startsWith(`${objectId}.`))
              && /\.(?:png|jpg|jpeg|webp)$/iu.test(name),
          )
          .sort()
          .at(-1);
        const resultData = settledTask.result.data as { outputRelativePath?: string; relativePath?: string } | undefined;
        const outputRelPath =
          resultData?.outputRelativePath?.replace(/\\/gu, "/")
          ?? resultData?.relativePath?.replace(/\\/gu, "/")
          ?? (matched ? path.posix.join(coverRelDir, matched) : null);
        if (!outputRelPath) {
          writeJson(res, 200, {
            ok: false,
            error: { code: "cover-crop-failed", message: "未在发布封面目录找到已生成的主封面文件。" },
          });
          return true;
        }
        const safeOutputAbs = resolveSafeProjectRelativePath(projectRoot, outputRelPath);
        if (safeOutputAbs === null) {
          writeJson(res, 200, {
            ok: false,
            error: { code: "cover-crop-path-escaped", message: "生成的主封面路径越界，已拒绝读取。" },
          });
          return true;
        }
        const outCheck = await verifyNoSymlinkInsideRoot(projectRoot, safeOutputAbs, { expect: "file" });
        if (!outCheck.ok || outCheck.realPath === undefined) {
          writeJson(res, 200, {
            ok: false,
            error: { code: "cover-crop-path-escaped", message: "生成的主封面文件不存在或为符号链接，已拒绝读取。" },
          });
          return true;
        }
        const rawBytes = await readFile(outCheck.realPath);
        const dims = parseImageDimensions(rawBytes);
        writeJson(res, 200, {
          ok: true,
          data: {
            requiresAuthorization: false,
            platform: "libtv",
            modelKey,
            estimatedCredits,
            masterCoverRelPath: outputRelPath,
            width: dims.width,
            height: dims.height,
            activeRatio: parsed.data.orientation,
          },
        });
      } catch (error: unknown) {
        writeJson(res, 200, {
          ok: false,
          error: {
            code: "cover-crop-failed",
            message: error instanceof Error ? error.message : "真实主封面生成失败。",
          },
        });
      }
      return true;
    }

    try {
      const result = await generateDedicatedMasterCover({
        projectRoot,
        orientation: parsed.data.orientation,
      });
      writeJson(res, 200, {
        ok: true,
        data: {
          ...result,
          requiresAuthorization: false,
          platform: "mock",
          estimatedCredits: 0,
        },
      });
    } catch (error: unknown) {
      if (error instanceof CoverCropError) {
        writeJson(res, 200, { ok: false, error: { code: error.code, message: error.message } });
      } else {
        writeJson(res, 200, {
          ok: false,
          error: { code: "cover-crop-failed", message: error instanceof Error ? error.message : "生成主封面失败。" },
        });
      }
    }
    return true;
  }

  return false;
}
