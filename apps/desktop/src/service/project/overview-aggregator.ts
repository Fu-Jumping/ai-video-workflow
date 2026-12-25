import { copyFile, mkdir, readdir, readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";

import { assembleContentTree } from "cranefilm/lib/content-assemble";
import {
  CONTENT_ROOT_DIRECTORY,
  DEFAULT_PACK,
  SETTING_OVERVIEW_REL_PATH,
  STEP4_PROMPT_SHEET_REL_PATH,
  STEP5_PROMPT_SHEET_REL_PATH,
  STEP_DIR_BY_NUMBER,
  effectiveKeyframeMode,
  effectiveMaxShotSeconds,
  effectiveWorkflowProfile,
} from "cranefilm/lib/constants";
import { parseDispatchSheetSections } from "cranefilm/lib/shot-graph";
import { buildContentTree, shotCreativeDuration, type ContentTreeShot } from "cranefilm/lib/content-tree";
import { checkProjectFreshness, DEFAULT_FRESHNESS_THRESHOLD_SECONDS } from "cranefilm/lib/doctor";
import { canonicalMediaObjectId, canonicalMediaPurpose, videoPurpose } from "cranefilm/lib/media-records";
import { readProjectConfig } from "cranefilm/lib/project-config";
import { lintProjectPrompts } from "cranefilm/lib/prompt-linter";
import { verifyProject } from "cranefilm/lib/verify";
import type { KeyframeMode, VerificationIssue, WorkflowProfile } from "cranefilm/lib/types";

import { readPublishWorkspace } from "../publish/store.js";
import { listExternalReviewQueue, syncBaselineAfterDesktopWrite, UNPUSHED_BATCH_ID } from "./external-review-service.js";
import { DEFAULT_VIDEO_MODEL, videoDurationCapability } from "./model-duration.js";
import type { MediaAssetView, ProjectSnapshot } from "./read-model.js";
import { readStep4Workspace, readStep5Workspace } from "./prompt-workspace.js";
import { withProjectWriteLock } from "./project-write-lock.js";
import { buildSequenceTableView } from "./sequence-store.js";
import { notOpenError, type ProjectSession } from "./session.js";
import { scanStep2SettingsCatalog } from "./setting-rename.js";
import { pendingStructureRechecks } from "./structure-recheck.js";
import type { StructuredToolResult } from "./read-types.js";
import { loadMaterialIndex } from "cranefilm/lib/content-assemble";

export type OverviewStepRoute =
  | "planning"
  | "settings"
  | "storyboard"
  | "images"
  | "videos"
  | "production"
  | "publish";

export type OverviewStepStatus = "done" | "active" | "idle" | "skipped";
export type OverviewMediaLamp = "ok" | "pending" | "sync" | "todo" | "skipped";
export type OverviewTodoKind = "proposal" | "media" | "sync";

export interface OverviewStepNode {
  index: number;
  key: OverviewStepRoute;
  title: string;
  status: OverviewStepStatus;
  statusText: string;
  route: OverviewStepRoute;
}

export interface OverviewTodoItem {
  id: string;
  kind: OverviewTodoKind;
  title: string;
  summary: string;
  locateLabel?: string;
  sceneId?: string;
  shotId?: string;
  settingId?: string;
  route: string;
  params?: Record<string, string>;
  severity: "high" | "normal";
}

export interface OverviewShotNode {
  shotId: string;
  number: number;
  shotNumberLabel?: string;
  name: string;
  durationSec: number;
  kf: OverviewMediaLamp;
  vid: OverviewMediaLamp;
  todoCount: number;
}

export interface OverviewSceneNode {
  sceneId: string;
  number: number;
  title: string;
  readyUnits: number;
  totalUnits: number;
  readyPct: number;
  shots: OverviewShotNode[];
}

export interface OverviewPromptLintItem {
  severity: "error" | "warning";
  code: string;
  message: string;
  relPath?: string;
  shotId?: string;
  targetLabel?: string;
  route: string;
  params?: Record<string, string>;
}

export interface OverviewPromptLintSummary {
  errorCount: number;
  warningCount: number;
  items: OverviewPromptLintItem[];
}

export interface OverviewFreshnessItem {
  relPath: string;
  upstreamRelPath: string;
  reason: string;
  shotId?: string;
  targetLabel?: string;
  route: string;
  params?: Record<string, string>;
}

export interface OverviewFreshnessSummary {
  staleCount: number;
  items: OverviewFreshnessItem[];
}

export interface OverviewDashboardData {
  projectName: string;
  logline: string;
  sceneCount: number;
  shotCount: number;
  totalDurationSec: number;
  keyframes: { ready: number; total: number };
  videos: { ready: number; total: number };
  steps: OverviewStepNode[];
  nextAction: { route: string; label: string; params?: Record<string, string> };
  todos: OverviewTodoItem[];
  scenes: OverviewSceneNode[];
  workflowProfile?: WorkflowProfile;
  keyframeMode?: KeyframeMode;
  maxShotSeconds?: number;
  promptLintSummary?: OverviewPromptLintSummary;
  freshnessSummary?: OverviewFreshnessSummary;
}

export interface AutoHealthCheckDetailIssue {
  code: string;
  severity: string;
  message: string;
  path?: string;
}

export interface AutoHealthCheckResult {
  checkedAt: string;
  writeMode: string;
  autoFixedCount: number;
  remainingIssueCount: number;
  status: "ok" | "fixed" | "attention";
  summaryText: string;
  details: {
    issues: AutoHealthCheckDetailIssue[];
    autoFixedItems: string[];
    warnings: string[];
    snapshotRelPath?: string;
  };
}

const RAW_ID_PATTERN = /(?<![A-Za-z0-9_-])(?:(?:chr|sta|ang|scn|prop|sty|rev)-(?=[0-9a-zA-Z_-]*\d)[0-9a-zA-Z_-]+|(?:chr|sta|ang|scn|prop|sty|rev)-[0-9a-f]{6,}|(?:shot|scene|group)-\d+[a-z]?)/giu;
const MD_PATH_PATTERN = /[^\s"'<>()]+\.md/giu;
const SAFE_INDEX_FIX_CODES = new Set([
  "missing-table-row",
  "missing-content-index",
  "content-index-missing",
  "content-tree-incomplete",
  "content-index-stale",
  "missing-overview-table",
  "content-summary-stale",
  "content-execution-stale",
]);
const SAFE_AUTO_INDEX_PATHS = new Set([
  `${CONTENT_ROOT_DIRECTORY}/00_镜头总表.md`,
  `${CONTENT_ROOT_DIRECTORY}/01_分镜总表.md`,
  SETTING_OVERVIEW_REL_PATH,
  STEP4_PROMPT_SHEET_REL_PATH,
  STEP5_PROMPT_SHEET_REL_PATH,
]);

function isSafeInternalIndexPath(relPath: string): boolean {
  const normalized = relPath.replaceAll("\\", "/");
  if (SAFE_AUTO_INDEX_PATHS.has(normalized)) return true;
  if (normalized.startsWith(`${CONTENT_ROOT_DIRECTORY}/`) && (normalized.endsWith("/00_场总览.md") || normalized.endsWith("/00_镜头组总览.md"))) {
    return true;
  }
  return false;
}

function sanitizeHumanText(
  raw: string,
  shotLabelMap: Map<string, string>,
  entityLabelMap?: Map<string, string>,
  sceneLabelMap?: Map<string, string>,
): string {
  let text = raw
    .replace(/\b(?:cranefilm|avw)\s+[a-z0-9-]+(?:\s+--?[A-Za-z0-9-]+(?:\s+(?:"[^"]*"|'[^']*'|\S+))?)*/giu, "工作流更新命令")
    .replace(/--[A-Za-z0-9-]+(?:\s+(?:"[^"]*"|'[^']*'))?/gu, "")
    .replace(/[A-Za-z]:\\[^\s"'<>()]+/gu, "项目目录")
    .replace(/[A-Za-z]:\/[^\s"'<>()]+/gu, "项目目录")
    .replace(MD_PATH_PATTERN, "相关文档");
  text = text.replace(RAW_ID_PATTERN, (token) => {
    const lower = token.toLowerCase();
    if (lower.startsWith("shot-")) {
      return shotLabelMap.get(lower) ?? shotLabelMap.get(canonicalMediaObjectId(lower)) ?? "对应镜头";
    }
    if (lower.startsWith("scene-")) {
      return sceneLabelMap?.get(lower) ?? "对应场次";
    }
    if (lower.startsWith("group-")) {
      return "对应镜头组";
    }
    if (lower.startsWith("rev-")) {
      return "修改提案";
    }
    return entityLabelMap?.get(lower) ?? entityLabelMap?.get(canonicalMediaObjectId(lower)) ?? "对应设定";
  });
  return text.replace(/\s+/gu, " ").trim();
}

function parseDurationSeconds(raw: string | undefined): number {
  if (raw === undefined) return 0;
  const matched = raw.trim().match(/(\d+(?:\.\d+)?)/u);
  if (matched === null || matched[1] === undefined) return 0;
  const parsed = Number.parseFloat(matched[1]);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function parseOrderNumber(id: string, fallbackIndex: number): number {
  const matched = id.match(/(\d+)/u);
  if (matched !== null && matched[1] !== undefined) {
    const num = Number.parseInt(matched[1], 10);
    if (Number.isFinite(num) && num > 0) return num;
  }
  return fallbackIndex + 1;
}

function formatShotNumberLabel(shotId: string, fallbackIndex: number): string {
  const matched = shotId.match(/(\d+)([a-z])?$/iu);
  if (matched !== null && matched[1] !== undefined) {
    const num = Number.parseInt(matched[1], 10);
    if (Number.isFinite(num) && num > 0) {
      return `${num}${(matched[2] ?? "").toLowerCase()}`;
    }
  }
  return String(fallbackIndex + 1);
}

function extractShotIdFromRelPath(relPath: string | undefined): string | undefined {
  if (!relPath) return undefined;
  const normalized = relPath.replaceAll("\\", "/");
  const cnMatch = normalized.match(/镜头-(\d{1,4})([a-z])?/iu);
  if (cnMatch?.[1]) {
    const padded = cnMatch[1].padStart(3, "0");
    return `shot-${padded}${(cnMatch[2] ?? "").toLowerCase()}`;
  }
  const enMatch = normalized.match(/shot-(\d{1,4})([a-z])?/iu);
  if (enMatch?.[1]) {
    const padded = enMatch[1].padStart(3, "0");
    return `shot-${padded}${(enMatch[2] ?? "").toLowerCase()}`;
  }
  return undefined;
}

function resolveDiagnosticNavigation(
  relPath: string | undefined,
  shotLabelMap: Map<string, string>,
): { route: string; params?: Record<string, string>; shotId?: string; targetLabel: string } {
  const normalized = (relPath ?? "").replaceAll("\\", "/");
  const rawShotId = extractShotIdFromRelPath(normalized);
  const canonicalShot = rawShotId ? canonicalMediaObjectId(rawShotId) : undefined;
  const shotLabel = canonicalShot ? (shotLabelMap.get(canonicalShot) ?? shotLabelMap.get(rawShotId!.toLowerCase())) : undefined;

  if (normalized.startsWith(STEP_DIR_BY_NUMBER[4]) || normalized.includes(`/${STEP_DIR_BY_NUMBER[4]}`)) {
    return {
      route: "images",
      ...(canonicalShot ? { shotId: canonicalShot, params: { shot: canonicalShot } } : {}),
      targetLabel: shotLabel ? `第 4 步关键帧 · ${shotLabel}` : "第 4 步关键帧生成",
    };
  }
  if (normalized.startsWith(STEP_DIR_BY_NUMBER[5]) || normalized.includes(`/${STEP_DIR_BY_NUMBER[5]}`)) {
    return {
      route: "videos",
      ...(canonicalShot ? { shotId: canonicalShot, params: { shot: canonicalShot } } : {}),
      targetLabel: shotLabel ? `第 5 步视频生成 · ${shotLabel}` : "第 5 步视频生成",
    };
  }
  if (normalized.startsWith(CONTENT_ROOT_DIRECTORY)) {
    return {
      route: "storyboard",
      ...(canonicalShot ? { shotId: canonicalShot, params: { shot: canonicalShot } } : {}),
      targetLabel: shotLabel ? `第 3 步分镜 · ${shotLabel}` : "第 3 步分镜与镜头",
    };
  }
  if (normalized.startsWith("02_世界设定")) {
    return {
      route: "settings",
      targetLabel: "第 2 步世界设定",
    };
  }
  if (normalized.startsWith("01_概念策划") || normalized.startsWith("00_前期研究")) {
    return {
      route: "planning",
      targetLabel: "第 1 步策划与剧本",
    };
  }
  if (normalized.startsWith("06_执行计划") || normalized.startsWith("06_成片导出")) {
    return { route: "production", targetLabel: "第 6 步成片制作与导出" };
  }
  if (normalized.startsWith("07_发布物料")) {
    return { route: "publish", targetLabel: "第 7 步发布物料" };
  }
  if (normalized.startsWith("_views/obsidian")) {
    return { route: "overview", targetLabel: "项目阅读视图" };
  }
  return {
    route: canonicalShot ? "storyboard" : "overview",
    ...(canonicalShot ? { shotId: canonicalShot, params: { shot: canonicalShot } } : {}),
    targetLabel: shotLabel ?? "当前项目",
  };
}

function lampFromAssets(
  assets: MediaAssetView[],
  hasRunningTask: boolean,
  hasUpstreamConflict: boolean,
  hasStructureRecheck: boolean,
): OverviewMediaLamp {
  if (hasStructureRecheck || hasUpstreamConflict || assets.some((item) => item.humanState === "needs-recheck" || item.markedNeedsRecheck)) {
    return "sync";
  }
  const primary = assets.find((item) => item.primary || item.selected);
  if (primary !== undefined && primary.fileFound && primary.humanState === "accepted") {
    return "ok";
  }
  if (hasRunningTask || assets.some((item) => item.fileFound && item.reviewStatusLabel !== "不采用")) {
    return "pending";
  }
  return "todo";
}

function mapShotSceneLookup(snapshot: ProjectSnapshot): Map<string, { sceneId: string; sceneTitle: string }> {
  const result = new Map<string, { sceneId: string; sceneTitle: string }>();
  snapshot.scenes.forEach((scene, index) => {
    const title = scene.overviewName?.trim() || `第 ${parseOrderNumber(scene.sceneId, index)} 场`;
    for (const group of scene.groups) {
      for (const shot of group.shots) {
        result.set(canonicalMediaObjectId(shot.shotId), { sceneId: scene.sceneId, sceneTitle: title });
      }
    }
  });
  for (const shot of snapshot.shots) {
    const cid = canonicalMediaObjectId(shot.shotId);
    if (!result.has(cid) && shot.sceneId !== undefined) {
      const matchedScene = snapshot.scenes.find((s) => s.sceneId === shot.sceneId);
      const title = matchedScene?.overviewName?.trim() || `第 1 场`;
      result.set(cid, { sceneId: shot.sceneId, sceneTitle: title });
    }
  }
  return result;
}

async function computeShotDurations(
  projectRoot: string,
  snapshot: ProjectSnapshot,
): Promise<Map<string, number>> {
  const durations = new Map<string, number>();
  let treeShots: ContentTreeShot[] = [];
  if (snapshot.contentRootExists) {
    try {
      const tree = await buildContentTree(projectRoot);
      treeShots = tree.shots;
    } catch {
      treeShots = [];
    }
  }
  const treeShotById = new Map(treeShots.map((item) => [canonicalMediaObjectId(item.shotId), item]));
  for (const shot of snapshot.shots) {
    const cid = canonicalMediaObjectId(shot.shotId);
    let sec = 0;
    const treeShot = treeShotById.get(cid);
    if (treeShot !== undefined) {
      const creative = shotCreativeDuration(
        treeShot.document,
        treeShot.storyboards.map((item) => item.document),
      );
      if (creative.seconds !== null && creative.seconds > 0) sec = creative.seconds;
    }
    if (sec <= 0) sec = parseDurationSeconds(shot.targetDuration);
    durations.set(cid, sec);
  }
  return durations;
}

async function hasNonEmptyFileInDir(dirPath: string, depth: number): Promise<boolean> {
  if (depth < 0) return false;
  try {
    const entries = await readdir(dirPath, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const fullPath = path.join(dirPath, entry.name);
      if (entry.isFile()) {
        const fileStat = await stat(fullPath).catch(() => null);
        if (fileStat !== null && fileStat.size > 0) return true;
      } else if (entry.isDirectory()) {
        if (await hasNonEmptyFileInDir(fullPath, depth - 1)) return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

async function hasStep6ExportArtifacts(projectRoot: string): Promise<boolean> {
  if (await hasNonEmptyFileInDir(path.join(projectRoot, "导出"), 3)) {
    return true;
  }
  const dir = path.join(projectRoot, "06_执行计划");
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const lower = entry.name.toLowerCase();
      const isExportArtifact = entry.name === "00_粗剪顺序表.md"
        || /\.(mp4|mov|mkv|webm|fcpxml|xml|edl)$/u.test(lower);
      if (!isExportArtifact) continue;
      const fileStat = await stat(path.join(dir, entry.name)).catch(() => null);
      if (fileStat !== null && fileStat.size > 0) return true;
    }
    return false;
  } catch {
    return false;
  }
}

function isUneditedScriptTemplate(content: string | null): boolean {
  if (content === null) return false;
  const trimmed = content.trim();
  if (trimmed.length === 0) return true;
  if (!/^#\s*剧本模板(?=$|\s)/mu.test(trimmed)) return false;
  return /<这一场发生什么|##\s*第\s*1\s*场\s*<场名>/u.test(trimmed)
    && !/^##\s*第\s*\d+\s*场\s+(?!<场名>)[^<\r\n]+$/mu.test(trimmed);
}

function isUneditedKernelTemplate(content: string | null): boolean {
  if (content === null) return false;
  const trimmed = content.trim();
  if (trimmed.length === 0) return true;
  if (!/^#\s*故事内核模板(?=$|\s)/mu.test(trimmed)) return false;
  const filledBullets = trimmed.split(/\r?\n/u).filter((line) => {
    const match = line.match(/^\s*[-*]\s*[^：:\r\n]+[：:]\s*(.+)$/u);
    if (!match) return false;
    const val = match[1]!.trim();
    return val.length > 0
      && !/^如\s*`/u.test(val)
      && !/^（.+）$/u.test(val);
  });
  return filledBullets.length === 0;
}

export async function buildOverviewDashboard(session: ProjectSession): Promise<StructuredToolResult<OverviewDashboardData>> {
  const source = session.dataSource;
  if (source === null) return notOpenError();

  await source.rebuild().catch(() => undefined);
  const snapshot = source.snapshot;
  const { projectRoot } = snapshot;

  const projectConfigRead = await readProjectConfig(projectRoot).catch(() => null);
  const projectConfig = projectConfigRead?.config ?? null;
  const workflowProfile = effectiveWorkflowProfile(projectConfig);
  const keyframeMode = effectiveKeyframeMode(projectConfig);
  const videoCapability = videoDurationCapability(projectConfig?.libtv?.video_model ?? DEFAULT_VIDEO_MODEL);
  const capabilityMax =
    videoCapability.kind === "range"
      ? videoCapability.max
      : videoCapability.kind === "discrete" && videoCapability.values.length > 0
        ? Math.max(...videoCapability.values)
        : null;
  const explicitMax = projectConfig?.platforms?.video?.max_shot_seconds;
  const maxShotSeconds = explicitMax !== undefined
    ? Math.max(1, capabilityMax !== null ? Math.min(capabilityMax, effectiveMaxShotSeconds(projectConfig)) : effectiveMaxShotSeconds(projectConfig))
    : capabilityMax ?? effectiveMaxShotSeconds(projectConfig);

  const [reviewQueueRes, externalReviewQueue, step4Res, step5Res, step4DispatchSections, step5DispatchSections, settingsCatalog, shotDurations, sequenceView, publishBundle, hasExportArtifacts, promptLintRes, freshnessRes, scriptContent, kernelContent] =
    await Promise.all([
      session.reviewQueue().catch(() => null),
      listExternalReviewQueue(projectRoot, { includeChecks: false }).catch(() => null),
      readStep4Workspace(projectRoot).catch(() => null),
      readStep5Workspace(projectRoot).catch(() => null),
      parseDispatchSheetSections(projectRoot, 4).catch(() => []),
      parseDispatchSheetSections(projectRoot, 5).catch(() => []),
      scanStep2SettingsCatalog(projectRoot).catch(() => ({ documents: [], entities: [], byId: new Map() })),
      computeShotDurations(projectRoot, snapshot),
      buildSequenceTableView(projectRoot).catch(() => null),
      readPublishWorkspace(projectRoot).catch(() => null),
      hasStep6ExportArtifacts(projectRoot),
      lintProjectPrompts({ projectRoot, config: projectConfig }).catch(() => ({ issues: [], warnings: [] })),
      checkProjectFreshness(projectRoot, { thresholdSeconds: DEFAULT_FRESHNESS_THRESHOLD_SECONDS }).catch(() => ({
        ok: true,
        checkedAt: new Date().toISOString(),
        thresholdSeconds: DEFAULT_FRESHNESS_THRESHOLD_SECONDS,
        staleItems: [],
        issues: [],
      })),
      snapshot.concept.script.exists
        ? readFile(path.join(projectRoot, snapshot.concept.script.relPath), "utf8").catch(() => null)
        : Promise.resolve(null),
      snapshot.concept.kernel.exists
        ? readFile(path.join(projectRoot, snapshot.concept.kernel.relPath), "utf8").catch(() => null)
        : Promise.resolve(null),
    ]);

  const materialIndex = await loadMaterialIndex(projectRoot).catch(() => null);
  const structurePending = materialIndex !== null
    ? await pendingStructureRechecks(projectRoot, materialIndex).catch(() => new Map())
    : new Map();

  const tasks = session.tasks?.listTasks() ?? [];
  const activeGenTasks = tasks.filter(
    (task) => task.type === "generation" && (task.state === "queued" || task.state === "running"),
  );
  const failedGenTasks = tasks.filter(
    (task) => task.type === "generation"
      && (task.lifecycleState === "failed" || (task.state === "finished" && task.result?.ok === false))
      && !task.flags?.includes("cancelled")
      && !task.flags?.includes("abandoned"),
  );

  const shotLabelMap = new Map<string, string>();
  snapshot.shots.forEach((shot, index) => {
    const numLabel = formatShotNumberLabel(shot.shotId, index);
    const label = shot.displayName?.trim() || `第 ${numLabel} 镜`;
    shotLabelMap.set(canonicalMediaObjectId(shot.shotId), label);
    shotLabelMap.set(shot.shotId.toLowerCase(), label);
  });

  const entityLabelMap = new Map<string, string>();
  for (const entity of settingsCatalog.entities) {
    const label = entity.parentName ? `${entity.parentName} · ${entity.name}` : entity.name;
    entityLabelMap.set(entity.entityId.toLowerCase(), label);
    entityLabelMap.set(canonicalMediaObjectId(entity.entityId).toLowerCase(), label);
  }

  const sceneLabelMap = new Map<string, string>();
  snapshot.scenes.forEach((scene, index) => {
    sceneLabelMap.set(scene.sceneId.toLowerCase(), scene.overviewName?.trim() || `第 ${index + 1} 场`);
  });

  const sceneLookup = mapShotSceneLookup(snapshot);
  const step4ShotMap = new Map((step4Res?.shots ?? []).map((item) => [canonicalMediaObjectId(item.shotId), item]));
  const step5ShotMap = new Map((step5Res?.shots ?? []).map((item) => [canonicalMediaObjectId(item.shotId), item]));

  const assetsByShotCategory = new Map<string, MediaAssetView[]>();
  for (const asset of snapshot.media.assets) {
    if (asset.relatedShotId === undefined) continue;
    const isVideo = asset.purpose === videoPurpose || asset.identityKey.startsWith("video:");
    const bucketKey = `${canonicalMediaObjectId(asset.relatedShotId)}:${isVideo ? "video" : "keyframe"}`;
    const list = assetsByShotCategory.get(bucketKey) ?? [];
    list.push(asset);
    assetsByShotCategory.set(bucketKey, list);
  }

  let kfReadyTotal = 0;
  let kfSlotTotal = 0;
  let vidReadyTotal = 0;
  const vidSlotTotal = snapshot.shots.length;
  let totalDurationSec = 0;

  const shotMetricsById = new Map<string, { kf: OverviewMediaLamp; vid: OverviewMediaLamp; todoCount: number; durationSec: number }>();

  for (const shot of snapshot.shots) {
    const cid = canonicalMediaObjectId(shot.shotId);
    const sec = shotDurations.get(cid) ?? 0;
    totalDurationSec += sec;

    const kfAssets = assetsByShotCategory.get(`${cid}:keyframe`) ?? [];
    const vidAssets = assetsByShotCategory.get(`${cid}:video`) ?? [];

    const step4Shot = step4ShotMap.get(cid);
    const step5Shot = step5ShotMap.get(cid);
    const expectedKfIds = step4Shot !== undefined && step4Shot.keyframes.length > 0
      ? step4Shot.keyframes.map((item) => item.id)
      : [...new Set(shot.storyboards.flatMap((sb) => sb.keyframeIds))];

    const kfByPurpose = new Map<string, MediaAssetView[]>();
    for (const asset of kfAssets) {
      const purposeKey = canonicalMediaPurpose("keyframe", asset.purpose);
      const list = kfByPurpose.get(purposeKey) ?? [];
      list.push(asset);
      kfByPurpose.set(purposeKey, list);
    }

    const shotKfSkipped =
      step4Shot?.keyframeSkipped === true
      || (expectedKfIds.length === 0 && (keyframeMode === "skip" || keyframeMode === "on_demand"));
    const slotIds = shotKfSkipped
      ? []
      : expectedKfIds.length > 0
        ? expectedKfIds
        : kfByPurpose.size > 0
          ? [...kfByPurpose.keys()]
          : ["keyframe-01"];
    kfSlotTotal += slotIds.length;
    for (const kfId of slotIds) {
      const slotAssets = kfByPurpose.get(canonicalMediaPurpose("keyframe", kfId)) ?? [];
      const primary = slotAssets.find((item) => item.primary || item.selected);
      if (primary !== undefined && primary.fileFound && primary.humanState === "accepted" && !primary.markedNeedsRecheck) {
        kfReadyTotal += 1;
      }
    }

    const vidPrimary = vidAssets.find((item) => item.primary || item.selected);
    if (vidPrimary !== undefined && vidPrimary.fileFound && vidPrimary.humanState === "accepted" && !vidPrimary.markedNeedsRecheck) {
      vidReadyTotal += 1;
    }

    const hasKfRunning = activeGenTasks.some((t) => t.generation?.item?.category === "keyframe" && canonicalMediaObjectId(String(t.generation?.item?.objectId ?? "")) === cid);
    const hasVidRunning = activeGenTasks.some((t) => t.generation?.item?.category === "video" && canonicalMediaObjectId(String(t.generation?.item?.objectId ?? "")) === cid);
    const hasKfUpstreamConflict = step4Shot?.keyframes.some((item) => item.syncState === "manual-upstream-changed") ?? false;
    const hasVidUpstreamConflict = step5Shot?.syncState === "manual-upstream-changed";
    const hasStructurePending = (structurePending.get(cid)?.length ?? 0) > 0;

    let kfLamp: OverviewMediaLamp;
    if (shotKfSkipped) {
      kfLamp = "skipped";
    } else {
      const slotLamps = slotIds.map((kfId) =>
        lampFromAssets(kfByPurpose.get(canonicalMediaPurpose("keyframe", kfId)) ?? [], hasKfRunning, hasKfUpstreamConflict, hasStructurePending),
      );
      if (slotLamps.some((lamp) => lamp === "sync")) kfLamp = "sync";
      else if (slotLamps.length > 0 && slotLamps.every((lamp) => lamp === "ok")) kfLamp = "ok";
      else if (slotLamps.some((lamp) => lamp === "pending") || hasKfRunning) kfLamp = "pending";
      else kfLamp = "todo";
    }
    const vidLamp = lampFromAssets(vidAssets, hasVidRunning, hasVidUpstreamConflict, hasStructurePending);
    const todoCount = (kfLamp === "ok" || kfLamp === "skipped" ? 0 : 1) + (vidLamp === "ok" ? 0 : 1);

    shotMetricsById.set(cid, { kf: kfLamp, vid: vidLamp, todoCount, durationSec: sec });
  }

  // Fallback for video/keyframe records when shots list is empty but media records exist.
  if (snapshot.shots.length === 0 && snapshot.media.assets.length > 0) {
    const kfKeys = new Set(snapshot.media.assets.filter((item) => item.identityKey.startsWith("keyframe:")).map((item) => item.identityKey));
    kfSlotTotal = kfKeys.size;
    kfReadyTotal = [...kfKeys].filter((k) => snapshot.media.assets.some((a) => a.identityKey === k && (a.primary || a.selected) && a.fileFound && a.humanState === "accepted")).length;
  }

  // Categorized Todos (proposal / media / sync)
  const todos: OverviewTodoItem[] = [];
  const reviewQueueData = reviewQueueRes?.ok ? reviewQueueRes.data : null;

  if (reviewQueueData !== null) {
    for (const proposal of reviewQueueData.proposals) {
      const targetShotId = proposal.shotIds?.[0];
      const mappedScene = targetShotId ? sceneLookup.get(canonicalMediaObjectId(targetShotId)) : undefined;
      const cleanGoal = sanitizeHumanText(proposal.newGoal || "有一份修改提案待确认", shotLabelMap, entityLabelMap, sceneLabelMap);
      todos.push({
        id: `proposal:${proposal.id}`,
        kind: "proposal",
        title: "待确认修改提案",
        summary: `${cleanGoal}（影响 ${proposal.targetCount} 处内容）`,
        ...(mappedScene ? { locateLabel: mappedScene.sceneTitle, sceneId: mappedScene.sceneId } : {}),
        ...(targetShotId ? { shotId: canonicalMediaObjectId(targetShotId) } : {}),
        route: "review",
        params: { proposal: proposal.id },
        severity: "high",
      });
    }
  } else {
    snapshot.pendingProposalSummaries.forEach((proposal, idx) => {
      todos.push({
        id: `proposal:summary-${idx}`,
        kind: "proposal",
        title: "待确认修改提案",
        summary: sanitizeHumanText(proposal.summary || "待审核修订内容", shotLabelMap, entityLabelMap, sceneLabelMap),
        route: "review",
        params: { proposal: proposal.id },
        severity: "high",
      });
    });
  }

  const externalPendingBatches = externalReviewQueue?.pendingBatches ?? [];
  for (const batch of externalPendingBatches) {
    todos.push({
      id: `external:${batch.batchId}`,
      kind: "proposal",
      title: batch.batchId === UNPUSHED_BATCH_ID ? "外部改稿待审核" : "外部批次待审核",
      summary: sanitizeHumanText(
        `${batch.summary || "检测到外部修改，请核对差异并确认"}（影响 ${batch.files.length} 处内容）`,
        shotLabelMap,
        entityLabelMap,
        sceneLabelMap,
      ),
      route: "review",
      params: { batch: batch.batchId },
      severity: "high",
    });
  }

  // Sync todos: recheck / upstream prompt conflict / setting unlinked refs
  for (const shot of snapshot.shots) {
    const cid = canonicalMediaObjectId(shot.shotId);
    const shotTitle = shotLabelMap.get(cid) ?? "镜头";
    const sceneInfo = sceneLookup.get(cid);
    const step4Shot = step4ShotMap.get(cid);
    const step5Shot = step5ShotMap.get(cid);

    const kfNeedsRecheck = (assetsByShotCategory.get(`${cid}:keyframe`) ?? []).some(
      (item) => item.humanState === "needs-recheck" || item.markedNeedsRecheck,
    );
    const vidNeedsRecheck = (assetsByShotCategory.get(`${cid}:video`) ?? []).some(
      (item) => item.humanState === "needs-recheck" || item.markedNeedsRecheck,
    );

    if (kfNeedsRecheck || vidNeedsRecheck) {
      todos.push({
        id: `sync:recheck:${cid}`,
        kind: "sync",
        title: "镜头画面需要重看核对",
        summary: `${shotTitle} · 上游剧情或参考变动，建议到选片台重新核对`,
        locateLabel: `${sceneInfo?.sceneTitle ? `${sceneInfo.sceneTitle} · ` : ""}${shotTitle}`,
        ...(sceneInfo ? { sceneId: sceneInfo.sceneId } : {}),
        shotId: cid,
        route: "generation",
        params: { tab: "pick", shot: cid },
        severity: "high",
      });
    }

    const hasStep4Conflict = step4Shot?.keyframes.some((item) => item.syncState === "manual-upstream-changed") ?? false;
    if (hasStep4Conflict) {
      todos.push({
        id: `sync:prompt-kf:${cid}`,
        kind: "sync",
        title: "关键帧提示词需要同步",
        summary: `${shotTitle} · 分镜正文已有更新，建议合并或确认关键帧提示词`,
        locateLabel: `${sceneInfo?.sceneTitle ? `${sceneInfo.sceneTitle} · ` : ""}${shotTitle}`,
        ...(sceneInfo ? { sceneId: sceneInfo.sceneId } : {}),
        shotId: cid,
        route: "images",
        params: { shot: cid },
        severity: "normal",
      });
    }

    if (step5Shot?.syncState === "manual-upstream-changed") {
      todos.push({
        id: `sync:prompt-vid:${cid}`,
        kind: "sync",
        title: "视频提示词需要同步",
        summary: `${shotTitle} · 关键帧或分镜变动，建议检查视频提示词`,
        locateLabel: `${sceneInfo?.sceneTitle ? `${sceneInfo.sceneTitle} · ` : ""}${shotTitle}`,
        ...(sceneInfo ? { sceneId: sceneInfo.sceneId } : {}),
        shotId: cid,
        route: "videos",
        params: { shot: cid },
        severity: "normal",
      });
    }
  }

  // Setting & transition items needing recheck
  for (const asset of snapshot.media.assets) {
    if (asset.relatedShotId !== undefined) continue;
    if (asset.humanState === "needs-recheck" || asset.markedNeedsRecheck) {
      const isTransition = asset.category === "transition" || asset.identityKey.startsWith("transition:");
      if (isTransition) {
        todos.push({
          id: `sync:transition:${asset.identityKey}`,
          kind: "sync",
          title: "衔接帧需要重看",
          summary: `${sanitizeHumanText(asset.displayName || "视频衔接帧", shotLabelMap, entityLabelMap, sceneLabelMap)} · 关联分镜或提示词已更新，建议确认衔接帧`,
          route: "generation",
          params: { tab: "pick", entryKey: asset.identityKey },
          severity: "normal",
        });
        continue;
      }
      const settingCid = canonicalMediaObjectId(asset.objectId);
      const settingEntity = settingsCatalog.byId.get(asset.objectId) ?? settingsCatalog.byId.get(settingCid);
      const resolvedLabel = settingEntity
        ? (settingEntity.parentName ? `${settingEntity.parentName} · ${settingEntity.name}` : settingEntity.name)
        : asset.displayName || "设定素材";
      todos.push({
        id: `sync:setting:${asset.identityKey}`,
        kind: "sync",
        title: "设定参考图需要重看",
        summary: `${sanitizeHumanText(resolvedLabel, shotLabelMap, entityLabelMap, sceneLabelMap)} · 设定描述已更新，建议确认参考图`,
        ...(settingCid ? { settingId: settingCid } : {}),
        route: "generation",
        params: { tab: "pick", category: "setting", entryKey: asset.identityKey },
        severity: "normal",
      });
    }
  }

  // Media todos: failed tasks + unreviewed candidates waiting for pick + missing keyframes/videos
  for (const failed of failedGenTasks) {
    const rawObjectId = String(failed.generation?.item?.objectId ?? "").trim();
    const cid = rawObjectId.length > 0 ? canonicalMediaObjectId(rawObjectId) : "";
    const settingEntity = settingsCatalog.byId.get(rawObjectId) ?? settingsCatalog.byId.get(cid);
    const failedCategory = String(failed.generation?.item?.category ?? "");
    const isSettingFailure = settingEntity !== undefined || ["character", "scene", "prop", "style"].includes(failedCategory);
    const settingLabel = settingEntity
      ? (settingEntity.parentName ? `${settingEntity.parentName} · ${settingEntity.name}` : settingEntity.name)
      : undefined;
    const objectName = settingLabel
      ?? (cid ? shotLabelMap.get(cid) : undefined)
      ?? sanitizeHumanText(rawObjectId || "生成任务", shotLabelMap, entityLabelMap, sceneLabelMap);
    const sceneInfo = cid ? sceneLookup.get(cid) : undefined;
    const targetRefField = cid.length > 0
      ? (isSettingFailure ? { settingId: cid } : { shotId: cid })
      : {};
    todos.push({
      id: `media:failed:${failed.id}`,
      kind: "media",
      title: "生成任务需要恢复",
      summary: `${objectName} · 生成未完成，可进入任务页免费重试或查状态`,
      ...(sceneInfo ? { locateLabel: `${sceneInfo.sceneTitle} · ${objectName}`, sceneId: sceneInfo.sceneId } : {}),
      ...targetRefField,
      route: "generation",
      params: { tab: "tasks", taskId: failed.id },
      severity: "high",
    });
  }

  // Candidates waiting for picking across setting + transition + shots
  const acceptedIdentities = new Set(
    snapshot.media.assets
      .filter((a) => a.fileFound && a.humanState === "accepted")
      .map((a) => a.identityKey),
  );
  const unpickedSettingCount = snapshot.media.assets.filter(
    (item) =>
      item.relatedShotId === undefined
      && item.category !== "transition"
      && !item.identityKey.startsWith("transition:")
      && item.fileFound
      && (item.humanState === "waiting" || (item.reviewStatusLabel === "未审" && !acceptedIdentities.has(item.identityKey))),
  ).length;
  if (unpickedSettingCount > 0) {
    todos.push({
      id: "media:pick:settings",
      kind: "media",
      title: "设定参考图待挑片",
      summary: `共有 ${unpickedSettingCount} 张设定候选图等待选用或审核`,
      route: "generation",
      params: { tab: "pick", category: "setting" },
      severity: "normal",
    });
  }
  const unpickedTransitionCount = snapshot.media.assets.filter(
    (item) =>
      item.relatedShotId === undefined
      && (item.category === "transition" || item.identityKey.startsWith("transition:"))
      && item.fileFound
      && (item.humanState === "waiting" || (item.reviewStatusLabel === "未审" && !acceptedIdentities.has(item.identityKey))),
  ).length;
  if (unpickedTransitionCount > 0) {
    todos.push({
      id: "media:pick:transitions",
      kind: "media",
      title: "衔接帧待挑片",
      summary: `共有 ${unpickedTransitionCount} 张视频衔接帧等待选用或审核`,
      route: "generation",
      params: { tab: "pick" },
      severity: "normal",
    });
  }

  for (const shot of snapshot.shots) {
    const cid = canonicalMediaObjectId(shot.shotId);
    const shotTitle = shotLabelMap.get(cid) ?? "镜头";
    const sceneInfo = sceneLookup.get(cid);
    const metrics = shotMetricsById.get(cid);
    const kfAssets = assetsByShotCategory.get(`${cid}:keyframe`) ?? [];
    const vidAssets = assetsByShotCategory.get(`${cid}:video`) ?? [];

    const unpickedKf = kfAssets.filter((item) => item.fileFound && item.humanState === "waiting").length;
    const unpickedVid = vidAssets.filter((item) => item.fileFound && item.humanState === "waiting").length;

    if (unpickedKf > 0 || unpickedVid > 0) {
      const parts: string[] = [];
      if (unpickedKf > 0) parts.push(`${unpickedKf} 张关键帧`);
      if (unpickedVid > 0) parts.push(`${unpickedVid} 段视频`);
      todos.push({
        id: `media:pick:${cid}`,
        kind: "media",
        title: "已生成素材待选片",
        summary: `${shotTitle} · 有 ${parts.join("、")}等待选用`,
        locateLabel: `${sceneInfo?.sceneTitle ? `${sceneInfo.sceneTitle} · ` : ""}${shotTitle}`,
        ...(sceneInfo ? { sceneId: sceneInfo.sceneId } : {}),
        shotId: cid,
        route: "generation",
        params: { tab: "pick", shot: cid },
        severity: "normal",
      });
    } else {
      if (metrics?.kf === "todo") {
        todos.push({
          id: `media:missing-kf:${cid}`,
          kind: "media",
          title: "缺少关键帧画面",
          summary: `${shotTitle} · 尚未生成或选定关键帧`,
          locateLabel: `${sceneInfo?.sceneTitle ? `${sceneInfo.sceneTitle} · ` : ""}${shotTitle}`,
          ...(sceneInfo ? { sceneId: sceneInfo.sceneId } : {}),
          shotId: cid,
          route: "images",
          params: { shot: cid },
          severity: "normal",
        });
      }
      if (metrics?.vid === "todo") {
        todos.push({
          id: `media:missing-vid:${cid}`,
          kind: "media",
          title: "缺少镜头视频",
          summary: `${shotTitle} · 尚未生成或选定视频成片`,
          locateLabel: `${sceneInfo?.sceneTitle ? `${sceneInfo.sceneTitle} · ` : ""}${shotTitle}`,
          ...(sceneInfo ? { sceneId: sceneInfo.sceneId } : {}),
          shotId: cid,
          route: "videos",
          params: { shot: cid },
          severity: "normal",
        });
      }
    }
  }

  // Strict 7-step progress chain (NO step 8!)
  const hasScript = snapshot.concept.script.exists && !isUneditedScriptTemplate(scriptContent);
  const hasKernel = snapshot.concept.kernel.exists && !isUneditedKernelTemplate(kernelContent);
  const hasLogline = snapshot.logline.trim().length > 0;
  const step1Status: OverviewStepStatus = hasScript && hasLogline
    ? "done"
    : hasKernel || hasScript || hasLogline || snapshot.shots.length > 0
      ? "active"
      : "idle";
  const step1Text = step1Status === "done" ? "已完成" : step1Status === "active" ? "待完善" : "未开始";

  const settingEntities = settingsCatalog.entities.filter(
    (entity) => entity.category === "character" || entity.category === "scene" || entity.category === "prop" || entity.category === "style",
  );
  const readySettingIds = new Set(
    snapshot.media.assets
      .filter((item) => item.relatedShotId === undefined && (item.primary || item.selected) && item.fileFound && item.humanState === "accepted")
      .map((item) => canonicalMediaObjectId(item.objectId)),
  );
  const settingTotalCount = settingEntities.length;
  const settingReadyCount = settingEntities.filter((entity) => readySettingIds.has(entity.entityId)).length;
  const hasRealSettings = settingTotalCount > 0;
  const step2Status: OverviewStepStatus = settingTotalCount > 0 && settingReadyCount >= settingTotalCount
    ? "done"
    : hasRealSettings
      ? "active"
      : "idle";
  const step2Text = settingTotalCount > 0
    ? `${settingReadyCount}/${settingTotalCount} 定妆`
    : "未开始";

  const step3Status: OverviewStepStatus = snapshot.shots.length > 0 && snapshot.shots.every((s) => s.storyboards.length > 0)
    ? "done"
    : snapshot.shots.length > 0 || snapshot.scenes.length > 0
      ? "active"
      : "idle";
  const step3Text = snapshot.shots.length > 0
    ? `${snapshot.scenes.length}场 ${snapshot.shots.length}镜`
    : "未开始";

  const imagePromptCount = Math.max(
    snapshot.shots.reduce((sum, s) => sum + s.imagePromptFiles.length, 0),
    step4DispatchSections.length,
  );
  const allShotsKfSkipped =
    snapshot.shots.length > 0
    && snapshot.shots.every((s) => shotMetricsById.get(canonicalMediaObjectId(s.shotId))?.kf === "skipped");
  const step4SkippedOrOptional =
    kfSlotTotal === 0
    && snapshot.shots.length > 0
    && (keyframeMode === "skip" || keyframeMode === "on_demand" || allShotsKfSkipped);
  const step4Status: OverviewStepStatus = step4SkippedOrOptional
    ? "skipped"
    : kfSlotTotal > 0 && kfReadyTotal >= kfSlotTotal
      ? "done"
      : kfReadyTotal > 0 || imagePromptCount > 0 || (step4Res?.shots.some((s) => s.keyframes.length > 0) ?? false)
        ? "active"
        : "idle";
  const step4Text = kfSlotTotal > 0
    ? `${kfReadyTotal}/${kfSlotTotal}`
    : keyframeMode === "skip" || (allShotsKfSkipped && keyframeMode === "all")
      ? "已跳过"
      : keyframeMode === "on_demand"
        ? "按需（0 帧）"
        : "待编写";

  const videoPromptCount = Math.max(
    snapshot.shots.filter((s) => s.videoPromptFile !== null).length,
    step5DispatchSections.length,
  );
  const step5Status: OverviewStepStatus = vidSlotTotal > 0 && vidReadyTotal >= vidSlotTotal
    ? "done"
    : vidReadyTotal > 0 || videoPromptCount > 0 || (step5Res?.shots.length ?? 0) > 0
      ? "active"
      : "idle";
  const step5Text = vidSlotTotal > 0 ? `${vidReadyTotal}/${vidSlotTotal}` : "待编写";

  const hasExportSucceededTask = tasks.some(
    (t) => t.type === "export" && (t.lifecycleState === "succeeded" || (t.state === "finished" && t.result?.ok === true)),
  );
  const sequenceUsagesCount = sequenceView?.ok ? sequenceView.view.usages.length : 0;
  const hasSequenceUsages = sequenceUsagesCount > 0;
  const step6Status: OverviewStepStatus = hasExportSucceededTask
    ? "done"
    : hasSequenceUsages || hasExportArtifacts
      ? "active"
      : "idle";
  const step6Text = hasExportSucceededTask
    ? "已导出"
    : hasSequenceUsages
      ? `${sequenceUsagesCount} 片段`
      : hasExportArtifacts
        ? "粗剪就绪"
        : "未开始";

  const enabledPlatforms = publishBundle !== null
    ? Object.values(publishBundle.platforms).filter((item) => item.enabled)
    : [];
  const filledPlatforms = enabledPlatforms.filter((item) => item.title.trim().length > 0 && item.body.trim().length > 0);
  const hasPublishSaved = Boolean(publishBundle?.updatedAt);
  const step7Status: OverviewStepStatus = enabledPlatforms.length > 0 && filledPlatforms.length >= enabledPlatforms.length && hasPublishSaved
    ? "done"
    : filledPlatforms.length > 0 || hasPublishSaved
      ? "active"
      : "idle";
  const step7Text = filledPlatforms.length > 0 ? `${filledPlatforms.length} 平台就绪` : "未开始";

  const steps: OverviewStepNode[] = [
    { index: 1, key: "planning", title: "策划与剧本", status: step1Status, statusText: step1Text, route: "planning" },
    { index: 2, key: "settings", title: "世界设定", status: step2Status, statusText: step2Text, route: "settings" },
    { index: 3, key: "storyboard", title: "分镜与镜头", status: step3Status, statusText: step3Text, route: "storyboard" },
    { index: 4, key: "images", title: "关键帧生成", status: step4Status, statusText: step4Text, route: "images" },
    { index: 5, key: "videos", title: "视频生成", status: step5Status, statusText: step5Text, route: "videos" },
    { index: 6, key: "production", title: "成片制作与导出", status: step6Status, statusText: step6Text, route: "production" },
    { index: 7, key: "publish", title: "发布物料", status: step7Status, statusText: step7Text, route: "publish" },
  ];

  // Smart Next Action
  const hasExternalReviews = externalPendingBatches.length > 0;
  const hasProposals = todos.some((item) => item.kind === "proposal");
  const hasUnpickedCandidates = todos.some((item) => item.id.startsWith("media:pick:") || item.kind === "sync");
  let nextAction: OverviewDashboardData["nextAction"];
  if (hasExternalReviews) {
    nextAction = { route: "review", label: "审核外部改稿" };
  } else if (step1Status !== "done") {
    nextAction = { route: "planning", label: "完善策划与剧本" };
  } else if (snapshot.shots.length === 0) {
    nextAction = { route: "storyboard", label: "创建分镜脚本" };
  } else if (hasProposals) {
    nextAction = { route: "review", label: "确认修改提案" };
  } else if (hasUnpickedCandidates) {
    nextAction = { route: "generation", label: "去暗房选片", params: { tab: "pick" } };
  } else if (kfSlotTotal > 0 && kfReadyTotal < kfSlotTotal) {
    nextAction = { route: "images", label: "生成关键帧画面" };
  } else if (vidSlotTotal > 0 && vidReadyTotal < vidSlotTotal) {
    nextAction = { route: "videos", label: "生成镜头视频" };
  } else if (step6Status !== "done") {
    nextAction = { route: "production", label: "去成片剪辑与导出" };
  } else {
    nextAction = { route: "publish", label: "去准备发布物料" };
  }

  // Scene hierarchy tree
  const assignedShotIds = new Set<string>();
  const scenes: OverviewSceneNode[] = snapshot.scenes.map((scene, sIdx) => {
    const shotNodes: OverviewShotNode[] = [];
    let readyUnits = 0;
    let totalUnits = 0;
    let shotSeq = 0;
    for (const group of scene.groups) {
      for (const shot of group.shots) {
        const cid = canonicalMediaObjectId(shot.shotId);
        assignedShotIds.add(cid);
        const m = shotMetricsById.get(cid) ?? { kf: "todo" as const, vid: "todo" as const, todoCount: 2, durationSec: 0 };
        const kfSkipped = m.kf === "skipped";
        const kfDone = m.kf === "ok" ? 1 : 0;
        const vidDone = m.vid === "ok" ? 1 : 0;
        readyUnits += (kfSkipped ? 0 : kfDone) + vidDone;
        totalUnits += kfSkipped ? 1 : 2;
        shotNodes.push({
          shotId: cid,
          number: parseOrderNumber(shot.shotId, shotSeq),
          shotNumberLabel: formatShotNumberLabel(shot.shotId, shotSeq),
          name: shot.displayName?.trim() || shotLabelMap.get(cid) || `镜头 ${shotSeq + 1}`,
          durationSec: m.durationSec,
          kf: m.kf,
          vid: m.vid,
          todoCount: m.todoCount + (shot.pendingCount > 0 && m.todoCount === 0 ? shot.pendingCount : 0),
        });
        shotSeq += 1;
      }
    }
    return {
      sceneId: scene.sceneId,
      number: parseOrderNumber(scene.sceneId, sIdx),
      title: scene.overviewName?.trim() || `第 ${sIdx + 1} 场`,
      readyUnits,
      totalUnits,
      readyPct: totalUnits > 0 ? Math.round((readyUnits / totalUnits) * 100) : 0,
      shots: shotNodes,
    };
  });

  const orphanShots = snapshot.shots.filter((s) => !assignedShotIds.has(canonicalMediaObjectId(s.shotId)));
  if (orphanShots.length > 0) {
    let readyUnits = 0;
    let totalUnits = 0;
    const shotNodes: OverviewShotNode[] = orphanShots.map((shot, idx) => {
      const cid = canonicalMediaObjectId(shot.shotId);
      const m = shotMetricsById.get(cid) ?? { kf: "todo" as const, vid: "todo" as const, todoCount: 2, durationSec: 0 };
      const kfSkipped = m.kf === "skipped";
      readyUnits += (kfSkipped ? 0 : (m.kf === "ok" ? 1 : 0)) + (m.vid === "ok" ? 1 : 0);
      totalUnits += kfSkipped ? 1 : 2;
      return {
        shotId: cid,
        number: parseOrderNumber(shot.shotId, idx),
        shotNumberLabel: formatShotNumberLabel(shot.shotId, idx),
        name: shot.displayName?.trim() || `镜头 ${idx + 1}`,
        durationSec: m.durationSec,
        kf: m.kf,
        vid: m.vid,
        todoCount: m.todoCount,
      };
    });
    scenes.push({
      sceneId: "scene-unassigned",
      number: scenes.length + 1,
      title: scenes.length === 0 ? "全片镜头" : "未归场次镜头",
      readyUnits,
      totalUnits,
      readyPct: totalUnits > 0 ? Math.round((readyUnits / totalUnits) * 100) : 0,
      shots: shotNodes,
    });
  }

  const promptLintItems: OverviewPromptLintItem[] = [
    ...promptLintRes.issues.map((issue) => ({ severity: "error" as const, issue })),
    ...promptLintRes.warnings.map((issue) => ({ severity: "warning" as const, issue })),
  ].map(({ severity, issue }) => {
    const nav = resolveDiagnosticNavigation(issue.path, shotLabelMap);
    return {
      severity,
      code: issue.code,
      message: sanitizeHumanText(issue.message, shotLabelMap, entityLabelMap, sceneLabelMap),
      ...(issue.path ? { relPath: issue.path.replaceAll("\\", "/") } : {}),
      ...(nav.shotId ? { shotId: nav.shotId } : {}),
      targetLabel: nav.targetLabel,
      route: nav.route,
      ...(nav.params ? { params: nav.params } : {}),
    };
  });

  const freshnessItems: OverviewFreshnessItem[] = freshnessRes.staleItems.map((stale) => {
    const downstreamRel = stale.downstreamPath.replaceAll("\\", "/");
    const upstreamRel = stale.upstreamPath.replaceAll("\\", "/");
    const nav = resolveDiagnosticNavigation(downstreamRel, shotLabelMap);
    const upstreamNav = resolveDiagnosticNavigation(upstreamRel, shotLabelMap);
    const cleanStaleReason = sanitizeHumanText(stale.reason, shotLabelMap, entityLabelMap, sceneLabelMap);
    let advice = "建议核对并同步更新，使其与最新上游内容保持一致。";
    if (downstreamRel.startsWith("_views/obsidian")) {
      advice = "建议重新整理阅读视图，使其与最新剧本和设定保持一致。";
    } else if (downstreamRel.startsWith(`${CONTENT_ROOT_DIRECTORY}/`)) {
      advice = "建议先核对对应镜头分镜并同步更新第 4/5 步提示词。";
    } else if (downstreamRel.startsWith("01_概念策划/00_决策记录")) {
      advice = "建议核对并补充决策记录，确保关键剧本改动已留痕。";
    } else if (downstreamRel.startsWith("01_概念策划/故事内核")) {
      advice = "建议核对并同步更新故事内核，使其与最新剧本保持一致。";
    } else if (downstreamRel.startsWith("00_前期研究/")) {
      advice = "建议核对前期研究简报是否需要与最新剧本结论同步。";
    } else if (downstreamRel.startsWith("对外合作/")) {
      advice = "建议核对对外合作说明与最新设定、剧本是否一致。";
    }
    const reasonClean = sanitizeHumanText(
      `${nav.targetLabel} 落后于上游「${upstreamNav.targetLabel}」（${cleanStaleReason}），${advice}`,
      shotLabelMap,
      entityLabelMap,
      sceneLabelMap,
    );
    return {
      relPath: downstreamRel,
      upstreamRelPath: upstreamRel,
      reason: reasonClean,
      ...(nav.shotId ? { shotId: nav.shotId } : {}),
      targetLabel: nav.targetLabel,
      route: nav.route,
      ...(nav.params ? { params: nav.params } : {}),
    };
  });

  return {
    ok: true,
    data: {
      projectName: snapshot.projectName,
      logline: snapshot.logline,
      sceneCount: scenes.length,
      shotCount: snapshot.shots.length,
      totalDurationSec: Math.round(totalDurationSec * 10) / 10,
      keyframes: { ready: kfReadyTotal, total: kfSlotTotal },
      videos: { ready: vidReadyTotal, total: vidSlotTotal },
      steps,
      nextAction,
      todos,
      scenes,
      workflowProfile,
      keyframeMode,
      maxShotSeconds,
      promptLintSummary: {
        errorCount: promptLintRes.issues.length,
        warningCount: promptLintRes.warnings.length,
        items: promptLintItems,
      },
      freshnessSummary: {
        staleCount: freshnessItems.length,
        items: freshnessItems,
      },
    },
  };
}

function humanHealthIssueMessage(issue: VerificationIssue): string {
  const cleanMsg = issue.message.replace(MD_PATH_PATTERN, "相关文档").replace(RAW_ID_PATTERN, "对应项目项");
  return cleanMsg;
}

export async function runAutoHealthCheck(session: ProjectSession): Promise<StructuredToolResult<AutoHealthCheckResult>> {
  const source = session.dataSource;
  if (source === null) return notOpenError();

  const { projectRoot, mode, contentRootExists } = source.snapshot;
  const checkedAt = new Date().toISOString();
  const projectConfigRead = await readProjectConfig(projectRoot).catch(() => null);
  const projectIde = projectConfigRead?.config?.ide ?? "codex";
  const canonicalRoot = await realpath(projectRoot).catch(() => path.resolve(projectRoot));
  let verification = await verifyProject({
    projectRoot: canonicalRoot,
    ide: projectIde,
    pack: DEFAULT_PACK,
    strict: false,
  });

  const autoFixedItems: string[] = [];
  let snapshotRelPath: string | undefined;

  const hasSafeFixCandidates = verification.issues.some((issue) => SAFE_INDEX_FIX_CODES.has(issue.code));
  const hasManualDrift = verification.issues.some((issue) => issue.code === "content-summary-manual-drift");

  if (session.writeMode !== "readonly" && mode === "content-tree" && contentRootExists && hasSafeFixCandidates && !hasManualDrift) {
    let didApply = false;
    await withProjectWriteLock(projectRoot, async () => {
      const dryRun = await assembleContentTree(projectRoot, { dryRun: true }).catch(() => null);
      const actionableChanges = (dryRun?.changes ?? []).filter((change) => change.kind !== "unchanged");
      if (dryRun === null || actionableChanges.length === 0) return;
      if (!actionableChanges.every((change) => isSafeInternalIndexPath(change.relPath))) return;
      const stamp = checkedAt.replace(/[:.]/gu, "-");
      const backupRel = path.posix.join(".cranefilm", "snapshots", `auto-health-${stamp}`);
      const backupAbs = path.join(projectRoot, backupRel);
      await mkdir(backupAbs, { recursive: true });
      for (const change of actionableChanges) {
        const srcAbs = path.join(projectRoot, change.relPath);
        const destAbs = path.join(backupAbs, change.relPath);
        try {
          await stat(srcAbs);
          await mkdir(path.dirname(destAbs), { recursive: true });
          await copyFile(srcAbs, destAbs);
        } catch {
          // File did not exist yet; backup directory preserves state cleanly.
        }
      }
      const applied = await assembleContentTree(projectRoot, { backupDir: backupRel }).catch(() => null);
      if (applied !== null && applied.writeFailures.length === 0) {
        didApply = true;
        snapshotRelPath = backupRel;
        const changedRelPaths = applied.changes
          .filter((item) => item.kind !== "unchanged")
          .map((item) => item.relPath);
        if (changedRelPaths.length > 0) {
          await syncBaselineAfterDesktopWrite(projectRoot, changedRelPaths);
        }
        for (const relPath of changedRelPaths) {
          autoFixedItems.push(`补齐索引汇总（${path.posix.basename(relPath)}）`);
        }
      }
    });
    if (didApply) {
      await source.rebuild().catch(() => undefined);
      verification = await verifyProject({
        projectRoot: canonicalRoot,
        ide: projectIde,
        pack: DEFAULT_PACK,
        strict: false,
      });
    }
  }

  const remainingIssues = verification.issues.map((issue) => ({
    code: issue.code,
    severity: issue.code.startsWith("missing-") ? "warning" : "issue",
    message: humanHealthIssueMessage(issue),
    ...(issue.path ? { path: issue.path } : {}),
  }));

  const autoFixedCount = autoFixedItems.length;
  const remainingIssueCount = remainingIssues.length;
  const status: AutoHealthCheckResult["status"] = remainingIssueCount > 0
    ? "attention"
    : autoFixedCount > 0
      ? "fixed"
      : "ok";

  const summaryText = status === "ok"
    ? "项目结构正常"
    : status === "fixed"
      ? `已自动补齐 ${autoFixedCount} 项内部索引`
      : autoFixedCount > 0
        ? `已补齐 ${autoFixedCount} 项索引，另有 ${remainingIssueCount} 项待核查`
        : `${remainingIssueCount} 项需要留意`;

  return {
    ok: true,
    data: {
      checkedAt,
      writeMode: session.writeMode,
      autoFixedCount,
      remainingIssueCount,
      status,
      summaryText,
      details: {
        issues: remainingIssues,
        autoFixedItems,
        warnings: [...source.snapshot.warnings],
        ...(snapshotRelPath !== undefined ? { snapshotRelPath } : {}),
      },
    },
  };
}
