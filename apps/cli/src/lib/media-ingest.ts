/**
 * 外部素材收编（media ingest）。
 *
 * 用户在别的网页平台手动下载的文件，按稳定编号与当前短标题归档到对应步骤的 _媒体/，
 * 同时写主记录与生成批次记录。四态契约不变：工具只写平台状态与下载状态，
 * 审核状态固定「未审」、选用固定「否」，绝不替人做判断。
 *
 * 已落盘文件一律原地不动；这里只新增文件，不移动、不重命名历史文件。
 */
import fs from "fs-extra";
import path from "node:path";

import { CliUserError } from "./cli-errors.js";
import {
  buildLibTvMediaLocations,
  humanKeyframePurpose,
  keyframeMediaIdentity,
  referenceMediaIdentity,
  videoMediaIdentity
} from "./libtv/media-bridge.js";
import {
  deriveProcessMediaDirectory,
  describeMediaFile,
  existingMediaVersions,
  formatMediaCandidate,
  formatMediaVersion,
  mediaBatchRecordPath,
  mediaFileStem,
  mediaIdentityCanonicalKey,
  mediaOutputDirectory,
  mediaRecordPath,
  nextMediaVersion,
  parseMediaBatchRecord,
  parseMediaIdentityKey,
  readMediaRecord,
  renderMediaBatchRecord,
  writeMediaRecord,
  type MediaBatchRecord,
  type MediaCandidateRecord,
  type MediaIdentity,
  type MediaRecord
} from "./media-records.js";

const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);
const VIDEO_EXTENSIONS = new Set([".mp4", ".mov", ".webm"]);
const ALL_EXTENSIONS = new Set([...IMAGE_EXTENSIONS, ...VIDEO_EXTENSIONS]);

export interface MediaIngestItem {
  target: string;
  identity: MediaIdentity;
  sourcePath: string;
  version: number;
  candidate: number;
  fileName: string;
  /** 归档文件在项目内的相对路径（POSIX）。 */
  relativePath: string;
  /** 归档文件的绝对路径。dry-run 时只是预期路径，文件并不存在。 */
  archivePath: string;
  recordPath: string;
  batchPath: string;
  bytes?: number;
  sha256?: string;
}

export interface MediaIngestResult {
  dryRun: boolean;
  items: MediaIngestItem[];
  skipped: string[];
}

export interface IngestMediaFilesArgs {
  projectRoot: string;
  /** 人读或稳定编号目标，如 镜头-001/关键帧-01、镜头-001、@阿岚三视图、keyframe:镜头-001/关键帧-01。 */
  targets: string[];
  /** 本地源文件；单目标时可以有 2~3 个小批量。 */
  files: string[];
  dryRun?: boolean;
  note?: string;
}

function pad(numberText: string, width: number): string {
  return String(Number.parseInt(numberText, 10)).padStart(width, "0");
}

/**
 * 解析人读目标；镜头类目标从内容树推导当前场/组目录与短标题，
 * 让新文件写入当前口径的 _媒体/，旧文件仍由记录里的冻结目录定位。
 */
export async function resolveMediaIngestTarget(projectRoot: string, target: string): Promise<MediaIdentity> {
  const trimmed = target.trim();
  if (!trimmed) throw new CliUserError("目标不能为空；用 --target 指定对象，如 镜头-001/关键帧-01。");

  const locations = await buildLibTvMediaLocations(projectRoot);
  const keyframeMatch = /^(?:镜头|shot)-(\d+)\/(?:关键帧|keyframe)[-_\s]*(\d+)$/iu.exec(trimmed);
  if (keyframeMatch) {
    const keyframeId = "keyframe-" + pad(keyframeMatch[2]!, 2);
    return keyframeMediaIdentity("shot-" + pad(keyframeMatch[1]!, 3), keyframeId, locations);
  }
  const videoMatch = /^(?:镜头|shot)-(\d+)$/iu.exec(trimmed);
  if (videoMatch) {
    return videoMediaIdentity("shot-" + pad(videoMatch[1]!, 3), locations);
  }
  if (trimmed.startsWith("@")) {
    if (trimmed.endsWith("三视图")) return referenceMediaIdentity(trimmed.slice(0, -3), "character-triview");
    if (trimmed.endsWith("场景图")) return referenceMediaIdentity(trimmed.slice(0, -3), "scene-image");
    throw new CliUserError(
      "无法识别参考素材目标「" + trimmed + "」；支持 @名称三视图、@名称场景图，或 类别:对象编号/用途。"
    );
  }

  const parsed = parseMediaIdentityKey(trimmed);
  if (parsed) {
    const shotMatch = /^(?:镜头|shot)-(\d+)$/iu.exec(parsed.objectId);
    if (shotMatch && (parsed.category === "keyframe" || parsed.category === "video")) {
      const shotId = "shot-" + pad(shotMatch[1]!, 3);
      if (parsed.category === "keyframe") {
        return {
          ...keyframeMediaIdentity(shotId, humanKeyframePurpose("keyframe-" + pad(parsed.purpose.replace(/\D/gu, ""), 2)), locations),
          purpose: parsed.purpose
        };
      }
      return videoMediaIdentity(shotId, locations);
    }
    return { ...parsed, mediaDir: deriveProcessMediaDirectory({ category: parsed.category }) };
  }

  throw new CliUserError(
    "无法识别目标「" + trimmed + "」；支持 镜头-001/关键帧-01、镜头-001、@名称三视图、类别:对象编号/用途。"
  );
}

function groupedTargets(targets: string[], files: string[]): Array<{ target: string; files: string[] }> {
  if (files.length === 0) {
    throw new CliUserError("没有源文件；用 --file 指定本地图片或视频，可重复传入。");
  }
  if (targets.length === 1) {
    return [{ target: targets[0]!, files }];
  }
  if (targets.length === files.length) {
    return targets.map((target, index) => ({ target, files: [files[index]!] }));
  }
  throw new CliUserError(
    "目标数（" + targets.length + "）与文件数（" + files.length + "）不匹配：要么只给一个目标配多个文件，要么两者一一对应。"
  );
}

function safeArchivePath(projectRoot: string, relative: string): string {
  const root = path.resolve(projectRoot);
  const absolute = path.resolve(root, ...relative.split("/").filter(Boolean));
  if (absolute !== root && !absolute.startsWith(root + path.sep)) {
    throw new CliUserError("归档路径越出项目目录：" + relative);
  }
  return absolute;
}

/** 记录里只留项目相对路径或文件名，绝不写机器绝对路径（verify 会拦绝对路径）。 */
function sourceLabel(projectRoot: string, sourcePath: string): string {
  const relative = path.relative(projectRoot, sourcePath);
  if (relative && !relative.startsWith("..") && !path.isAbsolute(relative)) {
    return relative.split(path.sep).join("/");
  }
  return path.basename(sourcePath);
}

function assertExtension(filePath: string, isVideo: boolean): void {
  const extension = path.extname(filePath).toLowerCase();
  if (!ALL_EXTENSIONS.has(extension)) {
    throw new CliUserError("不支持的媒体扩展名「" + extension + "」：" + filePath);
  }
  if (isVideo && !VIDEO_EXTENSIONS.has(extension)) {
    throw new CliUserError("镜头视频需要视频文件（" + [...VIDEO_EXTENSIONS].join(" / ") + "）：" + filePath);
  }
  if (!isVideo && !IMAGE_EXTENSIONS.has(extension)) {
    throw new CliUserError("关键帧与参考图需要图片文件（" + [...IMAGE_EXTENSIONS].join(" / ") + "）：" + filePath);
  }
}

/** 老候选在身份改指新目录前先冻结旧目录，避免改名后失联。 */
function migrateExistingCandidates(existing: MediaRecord | undefined): MediaCandidateRecord[] {
  const previousDir = existing?.identity.mediaDir;
  return (existing?.candidates ?? []).map((candidate) => ({
    ...candidate,
    ...(candidate.mediaDir || !previousDir ? {} : { mediaDir: previousDir })
  }));
}

async function writeImportedRecord(
  projectRoot: string,
  identity: MediaIdentity,
  existing: MediaRecord | undefined,
  items: MediaIngestItem[],
  note: string | undefined
): Promise<void> {
  const now = new Date().toISOString();
  const candidates: MediaCandidateRecord[] = [
    ...migrateExistingCandidates(existing),
    ...items.map((item) => ({
      version: item.version,
      candidate: item.candidate,
      fileName: item.fileName,
      platformStatus: "completed" as const,
      downloadStatus: "downloaded" as const,
      // 审核与选用只由人确认；导入工具绝不写「已审可用」或「是」。
      reviewStatus: "unreviewed" as const,
      selected: false,
      ...(item.bytes !== undefined ? { bytes: item.bytes } : {}),
      ...(item.sha256 ? { sha256: item.sha256 } : {}),
      mediaDir: path.posix.dirname(item.relativePath),
      note: note
        ? "本地导入：" + sourceLabel(projectRoot, item.sourcePath) + "；" + note
        : "本地导入：" + sourceLabel(projectRoot, item.sourcePath)
    }))
  ];

  const record: MediaRecord = {
    identity: {
      ...identity,
      mediaDir: identity.mediaDir ?? existing?.identity.mediaDir,
      shortTitle: identity.shortTitle ?? existing?.identity.shortTitle
    },
    displayName: existing?.displayName ?? identity.objectId + (identity.purpose === "视频" ? "" : "_" + identity.purpose),
    // 导入进来的记录以「导入」为来源；旧候选的文件与编号保持不变。
    source: "imported",
    ...(existing?.currentSelection ? { currentSelection: existing.currentSelection } : {}),
    candidates,
    ...(existing?.notes ? { notes: existing.notes } : {}),
    createdAt: existing?.createdAt ?? now,
    updatedAt: now
  };
  await writeMediaRecord(projectRoot, record);

  const version = items[0]!.version;
  const batchPath = safeArchivePath(projectRoot, mediaBatchRecordPath(record.identity, version));
  const sources: MediaBatchRecord["sources"] = items.map((item) => ({
    kind: "本地导入文件",
    path: sourceLabel(projectRoot, item.sourcePath)
  }));
  const newCandidates = items.map((item) => ({
    candidate: item.candidate,
    fileName: item.fileName,
    complete: true,
    note: "手动下载的本地素材"
  }));

  let batch: MediaBatchRecord = {
    identity: record.identity,
    version,
    mode: "import",
    prompt: "（本地文件导入，没有提示词提交）",
    references: [],
    platform: "本地导入",
    model: "本地文件",
    aspect: "未知",
    duration: "未知",
    submittedAt: now,
    taskId: "local-import",
    expectedCount: items.length,
    actualCount: items.length,
    candidates: newCandidates,
    sources,
    createdAt: existing?.createdAt ?? now
  };
  if (await fs.pathExists(batchPath)) {
    const raw = await fs.readFile(batchPath, "utf8");
    const previous = parseMediaBatchRecord(raw);
    const promptMatch = /```text\n([\s\S]*?)\n```/u.exec(raw);
    if (previous) {
      batch = {
        ...previous,
        prompt: promptMatch?.[1] ?? "（本地文件导入，没有提示词提交）",
        candidates: [...previous.candidates, ...newCandidates],
        sources: [...previous.sources, ...sources],
        actualCount: (previous.actualCount ?? 0) + items.length,
        createdAt: previous.createdAt || batch.createdAt
      };
    }
  }
  await fs.ensureDir(path.dirname(batchPath));
  await fs.writeFile(batchPath, renderMediaBatchRecord(batch), "utf8");
}

/** 把本地文件收编进项目；dry-run 时不创建目录、不复制文件、不写记录。 */
export async function ingestMediaFiles(args: IngestMediaFilesArgs): Promise<MediaIngestResult> {
  const projectRoot = path.resolve(args.projectRoot);
  const groups = groupedTargets(args.targets, args.files);
  const dryRun = args.dryRun === true;
  const items: MediaIngestItem[] = [];
  const skipped: string[] = [];

  for (const group of groups) {
    const identity = await resolveMediaIngestTarget(projectRoot, group.target);
    const existing = await readMediaRecord(projectRoot, identity);
    const version = nextMediaVersion(await existingMediaVersions(projectRoot, identity));
    const targetDir = mediaOutputDirectory(identity);
    const targetDirAbs = safeArchivePath(projectRoot, targetDir);
    // 候选号按主干占号，不能只看完整文件名：同一轮里 a.png 与 a.jpg 不是两个候选。
    const usedStems = new Set(
      (await fs.pathExists(targetDirAbs) ? await fs.readdir(targetDirAbs) : []).map(
        (entry) => entry.slice(0, entry.length - path.extname(entry).length)
      )
    );
    const groupItems: MediaIngestItem[] = [];

    for (const file of group.files) {
      const sourcePath = path.resolve(file);
      if (!(await fs.pathExists(sourcePath))) {
        throw new CliUserError("源文件不存在：" + file);
      }
      if (!(await fs.stat(sourcePath)).isFile()) {
        throw new CliUserError("源文件不是文件：" + file);
      }
      assertExtension(sourcePath, identity.category === "video");

      let candidate = 1;
      let stem = "";
      for (;;) {
        stem = mediaFileStem(identity, version, candidate);
        if (!usedStems.has(stem)) break;
        candidate += 1;
      }
      usedStems.add(stem);
      const fileName = stem + path.extname(sourcePath).toLowerCase();

      const relativePath = targetDir + "/" + fileName;
      const archivePath = safeArchivePath(projectRoot, relativePath);
      if (!dryRun) {
        await fs.ensureDir(targetDirAbs);
        await fs.copyFile(sourcePath, archivePath);
      }
      const described = dryRun ? undefined : await describeMediaFile(archivePath);
      const item: MediaIngestItem = {
        target: group.target,
        identity,
        sourcePath,
        version,
        candidate,
        fileName,
        relativePath,
        archivePath,
        recordPath: mediaRecordPath(identity),
        batchPath: safeArchivePath(projectRoot, mediaBatchRecordPath(identity, version)),
        ...(described ? { bytes: described.bytes, sha256: described.sha256 } : {})
      };
      items.push(item);
      groupItems.push(item);
    }

    if (!dryRun) {
      await writeImportedRecord(projectRoot, identity, existing, groupItems, args.note);
    }
  }

  return { dryRun, items, skipped };
}

export function renderMediaIngestSummary(result: MediaIngestResult): string {
  const lines = [
    result.dryRun ? "媒体收编预览（未写入任何文件）：" : "媒体收编完成："
  ];
  if (result.items.length === 0) {
    lines.push("- 没有可收编的文件。");
    return lines.join("\n");
  }
  for (const item of result.items) {
    lines.push(
      "- " +
        item.target +
        " → " +
        item.relativePath +
        "（" +
        formatMediaVersion(item.version) +
        formatMediaCandidate(item.candidate) +
        (item.bytes !== undefined ? "，" + item.bytes + " 字节" : "") +
        (item.sha256 ? "，sha256 " + item.sha256.slice(0, 12) + "…" : "") +
        "）"
    );
  }
  const recordPaths = [...new Set(result.items.map((item) => item.recordPath.split(/[\\/]/u).pop() ?? item.recordPath))];
  const batchPaths = [...new Set(result.items.map((item) => item.batchPath.split(/[\\/]/u).pop() ?? item.batchPath))];
  lines.push("- 素材记录：" + recordPaths.join("、"));
  lines.push("- 生成批次：" + batchPaths.join("、"));
  lines.push("- 来源记为「导入」，平台状态「平台已完成」、下载状态「已下载」；审核仍为「未审」、选用仍为「否」。");
  lines.push("- 下一步：到 05_素材审阅 看新候选，人工确认审核与选用后再重新整理内容树。");
  if (result.dryRun) {
    lines.push("- 这是预览：没有复制文件，也没有写素材记录。");
  }
  return lines.join("\n");
}

/** 供与人读身份键核对：导入目标落到的规范身份。 */
export function ingestIdentityKey(identity: MediaIdentity): string {
  return mediaIdentityCanonicalKey(identity);
}
