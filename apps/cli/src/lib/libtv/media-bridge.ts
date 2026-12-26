import fs from "fs-extra";
import path from "node:path";

import { CliUserError } from "../cli-errors.js";
import { CONTENT_ROOT_DIRECTORY } from "../constants.js";
import { assertNoSymlinkInsideRoot, writeTextAtomic } from "../fs-utils.js";
import { withProjectFileLock } from "../project-file-lock.js";
import {
  deriveProcessMediaDirectory,
  describeMediaFile,
  existingMediaVersions,
  generationBatchesDirectory,
  mediaBatchRecordPath,
  mediaFileStem,
  mediaOutputDirectory,
  mediaRecordPath,
  nextMediaVersion,
  parseMediaFileName,
  readMediaRecord,
  renderMediaBatchRecord,
  writeMediaRecord,
  type MediaBatchRecord,
  type MediaCandidateRecord,
  type MediaCategory,
  type MediaFailureClass,
  type MediaIdentity,
  type MediaRecord
} from "../media-records.js";
import type { LibTvAssetKind } from "./types.js";
import {
  firstHeading,
  resolveShotSummaryFileName,
  sceneIdFromDirectory,
  shotGroupIdFromDirectory,
  shotIdFromDirectory,
  shortTitleFromTitle
} from "../content-tree.js";

/**
 * LibTV 落盘 → 素材记录 桥接。
 *
 * 四态分离：工具只写平台状态、下载状态与失败类型；审核状态保持「未审」，选用保持「否」。
 * 每一次落盘结果（成功 / 无地址 / 本地保存失败 / 远端失败 / 远端未知）都写主记录与批次记录。
 */

export interface LibTvMediaLocation {
  sceneDirectory: string;
  groupDirectory: string;
  shotDirectory?: string;
  shortTitle?: string;
}

export interface LibTvMediaLocations {
  shots: Map<string, LibTvMediaLocation>;
  groups: Map<string, LibTvMediaLocation>;
  /** 按 `${sceneId}/${groupId}` 复合键索引，避免跨场同号镜头组互相覆盖。 */
  groupsBySceneAndId?: Map<string, LibTvMediaLocation>;
}

/** 从 03_分镜与镜头/ 建立 shot/group → 场目录、组目录、镜头目录、镜头短标题 的映射。 */
export async function buildLibTvMediaLocations(projectRoot: string): Promise<LibTvMediaLocations> {
  const result: LibTvMediaLocations = {
    shots: new Map(),
    groups: new Map(),
    groupsBySceneAndId: new Map()
  };
  const contentRoot = path.join(projectRoot, CONTENT_ROOT_DIRECTORY);
  if (!(await fs.pathExists(contentRoot))) return result;

  for (const sceneDirectory of await fs.readdir(contentRoot, { withFileTypes: true })) {
    if (!sceneDirectory.isDirectory()) continue;
    const sceneId = sceneIdFromDirectory(sceneDirectory.name);
    if (!sceneId) continue;
    const sceneDirAbs = path.join(contentRoot, sceneDirectory.name);
    for (const groupEntry of await fs.readdir(sceneDirAbs, { withFileTypes: true })) {
      if (!groupEntry.isDirectory()) continue;
      const groupId = shotGroupIdFromDirectory(groupEntry.name);
      if (!groupId) continue;
      const groupDirAbs = path.join(sceneDirAbs, groupEntry.name);
      const groupLocation: LibTvMediaLocation = {
        sceneDirectory: sceneDirectory.name,
        groupDirectory: groupEntry.name
      };
      result.groupsBySceneAndId!.set(`${sceneId}/${groupId}`, groupLocation);
      if (!result.groups.has(groupId)) {
        result.groups.set(groupId, groupLocation);
      }
      for (const shotEntry of await fs.readdir(groupDirAbs, { withFileTypes: true })) {
        if (shotEntry.isDirectory()) {
          const shotId = shotIdFromDirectory(shotEntry.name);
          if (!shotId) continue;
          const shotDirAbs = path.join(groupDirAbs, shotEntry.name);
          const shotMdFiles = (await fs.readdir(shotDirAbs, { withFileTypes: true }))
            .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith(".md"))
            .map((entry) => entry.name);
          const resolvedSummary = resolveShotSummaryFileName(shotEntry.name, shotId, shotMdFiles);
          const shotOverview = path.join(shotDirAbs, resolvedSummary.fileName);
          let shortTitle: string | undefined;
          if (resolvedSummary.exists) {
            shortTitle = shortTitleFromTitle(firstHeading(await fs.readFile(shotOverview, "utf8"))) ?? undefined;
          }
          result.shots.set(shotId, { ...groupLocation, shotDirectory: shotEntry.name, shortTitle });
        } else if (shotEntry.isFile() && shotEntry.name.toLowerCase().endsWith(".md")) {
          const singleMatch = shotEntry.name.match(/^镜头[-_ ]?(\d{1,4})([a-z])?(?:[_-][^\r\n]+)?\.md$/iu);
          if (!singleMatch) continue;
          const shotId = `shot-${String(Number(singleMatch[1])).padStart(3, "0")}${(singleMatch[2] ?? "").toLowerCase()}`;
          if (result.shots.has(shotId)) continue;
          const singleAbs = path.join(groupDirAbs, shotEntry.name);
          const shortTitle = shortTitleFromTitle(firstHeading(await fs.readFile(singleAbs, "utf8"))) ?? undefined;
          result.shots.set(shotId, {
            ...groupLocation,
            shotDirectory: shotEntry.name.replace(/\.md$/iu, ""),
            shortTitle
          });
        }
      }
    }
  }
  return result;
}

export function humanShotId(shotId: string): string {
  return shotId.replace(/^shot-/u, "镜头-");
}

export function humanKeyframePurpose(keyframeId: string): string {
  const digits = keyframeId.replace(/^keyframe-/u, "");
  return "关键帧-" + digits.padStart(2, "0");
}

export function keyframeMediaIdentity(
  shotId: string,
  keyframeId: string,
  locations: LibTvMediaLocations
): MediaIdentity {
  const location = locations.shots.get(shotId);
  return {
    category: "keyframe",
    objectId: humanShotId(shotId),
    purpose: humanKeyframePurpose(keyframeId),
    shortTitle: location?.shortTitle,
    mediaDir: deriveProcessMediaDirectory({
      category: "keyframe",
      sceneDirectory: location?.sceneDirectory,
      groupDirectory: location?.groupDirectory,
      shotDirectory: location?.shotDirectory
    })
  };
}

export function videoMediaIdentity(shotId: string, locations: LibTvMediaLocations): MediaIdentity {
  const location = locations.shots.get(shotId);
  return {
    category: "video",
    objectId: humanShotId(shotId),
    purpose: "视频",
    shortTitle: location?.shortTitle,
    mediaDir: deriveProcessMediaDirectory({
      category: "video",
      sceneDirectory: location?.sceneDirectory,
      groupDirectory: location?.groupDirectory,
      shotDirectory: location?.shotDirectory
    })
  };
}

export function referenceMediaIdentity(
  token: string,
  kind: LibTvAssetKind,
  entityDirectory?: string
): MediaIdentity {
  const category: MediaCategory =
    kind === "character-triview"
      ? "character"
      : kind === "scene-image"
        ? "scene"
        : kind === "prop-image"
          ? "prop"
          : kind === "style-image"
            ? "style"
            : "transition";
  const purpose =
    kind === "character-triview"
      ? "三视图"
      : kind === "scene-image"
        ? "场景图"
        : kind === "prop-image"
          ? "道具图"
          : kind === "style-image"
            ? "风格图"
            : "衔接帧";
  const rawClean = token.replace(/^@/u, "");
  const stripped =
    rawClean.length > purpose.length && rawClean.endsWith(purpose)
      ? rawClean.slice(0, -purpose.length).replace(/_+$/u, "")
      : rawClean;
  const objectId = stripped || rawClean;
  return {
    category,
    objectId,
    purpose,
    mediaDir: deriveProcessMediaDirectory({
      category,
      ...(entityDirectory ? { entityDirectory } : {})
    })
  };
}

export type LibTvRecordOutcome = "saved" | "no-url" | "local-save-failed" | "remote-failed" | "remote-unknown";

export interface RecordLibtvOutcomeArgs {
  identity: MediaIdentity;
  displayName: string;
  prompt: string;
  outcome: LibTvRecordOutcome;
  filePath?: string;
  taskId?: string;
  model?: string;
  sourcePath?: string;
  note?: string;
  failureClass?: MediaFailureClass;
}

function extensionFor(category: MediaCategory): string {
  return category === "video" ? ".mp4" : ".png";
}

function outcomeStates(outcome: LibTvRecordOutcome): {
  platformStatus: MediaCandidateRecord["platformStatus"];
  downloadStatus: MediaCandidateRecord["downloadStatus"];
  failureClass?: MediaFailureClass;
} {
  if (outcome === "saved") {
    return { platformStatus: "completed", downloadStatus: "downloaded" };
  }
  if (outcome === "no-url") {
    return { platformStatus: "completed", downloadStatus: "not-downloaded" };
  }
  if (outcome === "local-save-failed") {
    return { platformStatus: "completed", downloadStatus: "failed", failureClass: "local-save-failed" };
  }
  if (outcome === "remote-failed") {
    return { platformStatus: "failed", downloadStatus: "not-downloaded", failureClass: "remote-failed" };
  }
  return { platformStatus: "unknown", downloadStatus: "not-downloaded", failureClass: "remote-unknown" };
}

/** 写（或更新）素材主记录 + 生成批次记录。返回写好的主记录，便于上层审计。 */
export async function recordLibtvOutcome(projectRoot: string, args: RecordLibtvOutcomeArgs): Promise<MediaRecord> {
  return withProjectFileLock(projectRoot, "project-write", async () => {
    const now = new Date().toISOString();
    const existing = await readMediaRecord(projectRoot, args.identity);
    const versions = await existingMediaVersions(projectRoot, args.identity);
    const reusable = args.taskId
      ? existing?.candidates.find((candidate) => candidate.taskId === args.taskId)
      : undefined;
    const parsedFile = args.filePath ? parseMediaFileName(path.basename(args.filePath)) : undefined;
    const version = reusable?.version ?? parsedFile?.version ?? nextMediaVersion(versions);
    const candidateNumber = reusable?.candidate ?? parsedFile?.candidate ?? 1;

    const fileName = args.filePath
      ? path.basename(args.filePath)
      : mediaFileStem(args.identity, version, candidateNumber) + extensionFor(args.identity.category);
    const states = outcomeStates(args.outcome);
    const fileInfo = args.filePath && args.outcome === "saved" ? await describeMediaFile(args.filePath) : undefined;

    // 候选落盘目录随候选一起冻结；短标题或镜头组改名后，旧候选仍按这里原地定位。
    const projectRootAbs = path.resolve(projectRoot);
    const projectRootReal = await fs.realpath(projectRootAbs).catch(() => projectRootAbs);
    let savedDir: string | undefined;
    if (args.filePath) {
      const fileAbs = path.resolve(args.filePath);
      const fileReal = await fs.realpath(fileAbs).catch(() => fileAbs);
      const normRoot = process.platform === "win32" ? projectRootReal.toLowerCase() : projectRootReal;
      const normFile = process.platform === "win32" ? fileReal.toLowerCase() : fileReal;
      const rootPrefix = normRoot.endsWith(path.sep) ? normRoot : normRoot + path.sep;
      if (normFile.startsWith(rootPrefix)) {
        savedDir = path.relative(projectRootReal, path.dirname(fileReal)).split(path.sep).join("/");
      }
    }
    const frozenMediaDir = savedDir ?? reusable?.mediaDir ?? args.identity.mediaDir;

    const nextCandidate: MediaCandidateRecord = {
      version,
      candidate: candidateNumber,
      fileName,
      platformStatus: states.platformStatus,
      downloadStatus: states.downloadStatus,
      // 审核与选用永远保留人工值；工具写入时只能是默认未审 / 未选用。
      reviewStatus: reusable?.reviewStatus ?? "unreviewed",
      selected: reusable?.selected ?? false,
      ...(args.taskId ? { taskId: args.taskId } : {}),
      ...(fileInfo ? { bytes: fileInfo.bytes, sha256: fileInfo.sha256 } : {}),
      ...(states.failureClass ? { failureClass: states.failureClass } : {}),
      ...(frozenMediaDir ? { mediaDir: frozenMediaDir } : {}),
      ...(args.note ? { note: args.note } : {})
    };

    // 老记录没有候选级目录：在身份改指新目录之前，先把旧目录冻结到每条旧候选上。
    const previousDir = existing?.identity.mediaDir;
    const candidates = existing
      ? existing.candidates.map((item) => ({
          ...item,
          ...(item.mediaDir || !previousDir ? {} : { mediaDir: previousDir })
        }))
      : [];
    const at = candidates.findIndex(
      (item) => item.version === version && item.candidate === candidateNumber
    );
    if (at >= 0) candidates[at] = nextCandidate;
    else candidates.push(nextCandidate);

    const record: MediaRecord = {
      identity: {
        ...args.identity,
        mediaDir: args.identity.mediaDir ?? existing?.identity.mediaDir,
        shortTitle: args.identity.shortTitle ?? existing?.identity.shortTitle
      },
      displayName: existing?.displayName ?? args.displayName,
      source: existing?.source ?? "generated",
      ...(existing?.currentSelection ? { currentSelection: existing.currentSelection } : {}),
      ...(existing?.active_variants ? { active_variants: existing.active_variants } : {}),
      ...(existing?.totalCredits !== undefined ? { totalCredits: existing.totalCredits } : {}),
      candidates,
      ...(existing?.notes ? { notes: existing.notes } : {}),
      createdAt: existing?.createdAt ?? now,
      updatedAt: now
    };
    await writeMediaRecord(projectRoot, record);

    const batch: MediaBatchRecord = {
      identity: record.identity,
      version,
      mode: "generate",
      prompt: args.prompt,
      references: [],
      ...(args.model ? { model: args.model } : {}),
      ...(args.taskId ? { taskId: args.taskId } : {}),
      expectedCount: 1,
      actualCount: nextCandidate.downloadStatus === "downloaded" ? 1 : 0,
      candidates: [
        {
          candidate: candidateNumber,
          fileName,
          complete: nextCandidate.downloadStatus === "downloaded",
          ...(args.note ? { note: args.note } : {})
        }
      ],
      sources: [
        { kind: "镜头源文件", path: args.sourcePath ?? "未知" },
        { kind: "生成模型口径", path: "project.config.yaml" }
      ],
      createdAt: now
    };
    const batchesRoot = path.resolve(projectRoot, generationBatchesDirectory);
    const batchPath = path.resolve(projectRoot, ...mediaBatchRecordPath(record.identity, version).split("/"));
    const normBatchesRoot = process.platform === "win32" ? batchesRoot.toLowerCase() : batchesRoot;
    const normBatchPath = process.platform === "win32" ? batchPath.toLowerCase() : batchPath;
    const relBatch = path.relative(normBatchesRoot, normBatchPath);
    if (!relBatch || relBatch === ".." || relBatch.startsWith(`..${path.sep}`) || path.isAbsolute(relBatch)) {
      throw new CliUserError("生成批次记录路径越出允许目录：" + batchPath);
    }
    await assertNoSymlinkInsideRoot(projectRoot, batchPath, "生成批次记录路径");
    await fs.ensureDir(path.dirname(batchPath));
    await assertNoSymlinkInsideRoot(projectRoot, batchPath, "生成批次记录路径");
    await writeTextAtomic(batchPath, renderMediaBatchRecord(batch));

    return record;
  });
}

/** 给上层用的记录路径（便于日志审计）。 */
export function libtvMediaRecordPath(identity: MediaIdentity): string {
  return mediaRecordPath(identity);
}

/** 落盘目标：目录走 D64 就近落盘口径，文件名带人读短标题与版本／候选号。 */
export async function resolveLibtvMediaTarget(
  projectRoot: string,
  identity: MediaIdentity,
  taskId?: string
): Promise<{ version: number; candidate: number; outputDir: string; fileNameBase: string }> {
  const existing = await readMediaRecord(projectRoot, identity);
  const reusable = taskId ? existing?.candidates.find((item) => item.taskId === taskId) : undefined;
  const version = reusable?.version ?? nextMediaVersion(await existingMediaVersions(projectRoot, identity));
  const candidate = reusable?.candidate ?? 1;
  return {
    version,
    candidate,
    outputDir: path.join(projectRoot, ...mediaOutputDirectory(identity).split("/")),
    fileNameBase: mediaFileStem(identity, version, candidate)
  };
}
