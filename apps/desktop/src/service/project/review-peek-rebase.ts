import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import {
  SCRIPT_FILE,
  SETTING_CATEGORY_DIRS,
  SETTING_OVERVIEW_REL_PATH,
  STEP4_PROMPT_SHEET_REL_PATH,
  STEP5_PROMPT_SHEET_REL_PATH,
  STEP7_FILES,
  STEP_DIR_BY_NUMBER,
  STORY_KERNEL_FILE,
  TRANSITION_FRAMES_DIR,
} from "cranefilm/lib/constants";
import { canonicalMediaObjectId } from "cranefilm/lib/media-records";
import { stripEntityRefSyntax } from "cranefilm/lib/reference-assets";
import {
  AVW_REVIEW_BASELINE_MANIFEST_REL_PATH,
  readBaselineSnapshotText,
  readReviewBaselineStatus,
} from "cranefilm/lib/review-queue";
import {
  listStep2SettingDocuments,
  parseSettingDocument,
  type Step2SettingDocument,
  type TopLevelSettingKind,
} from "cranefilm/lib/setting-models";
import { parseDispatchSheetSections } from "cranefilm/lib/shot-graph";

import {
  proposalAttachmentRoot,
  proposalVersionsSubdirectory,
  type ProposalRecord,
  type ProposalTarget,
} from "../persist/proposal-store.js";
import { atomicWriteFile } from "./atomic-write.js";
import {
  buildEnclosingSpanFromEdits,
  locateAnchor,
  safeResolveProjectPath,
  sha256Of,
} from "./diff-engine.js";
import { readProjectDocuments } from "./project-documents.js";
import { withProjectWriteLock } from "./project-write-lock.js";
import type { CliProjectDataSource } from "./cli-data-source.js";
import type { ProjectSnapshot, ShotMaterial } from "./read-model.js";
import type { ProjectSession } from "./session.js";

type ReviewResult<T> = { ok: true; data: T } | { ok: false; error: { code: string; message: string } };

/* ------------------------------ 面向创作者脱敏与友好命名 ------------------------------ */

const SETTING_CATEGORY_LABEL: Record<TopLevelSettingKind, string> = {
  character: "角色",
  scene: "场景",
  prop: "道具",
  style: "风格",
};

const STEP2_ENTITY_DOC_RE = /^02_世界设定\/(角色|场景|道具|风格)\/([^/]+)\/([^/]+\.md)$/u;
const STEP4_MEDIA_SHOT_RE = /^04_关键帧生成\/[^/]+\/[^/]+\/((?:镜头|shot)-(\d+[a-z]?)(?:[_-][^/]*)?)(?:\/.*)?$/iu;
const STEP5_MEDIA_SHOT_RE = /^05_视频生成\/[^/]+\/[^/]+\/((?:镜头|shot)-(\d+[a-z]?)(?:[_-][^/]*)?)(?:\/.*)?$/iu;

function stripHashAnchor(relPath: string): string {
  const norm = normalizeSlashes(relPath);
  const idx = norm.indexOf("#");
  return idx >= 0 ? norm.slice(0, idx) : norm;
}

export type PeekSection =
  | {
      kind: "kv";
      title?: string;
      rows: Array<{ key: string; label: string; value: string; touched?: boolean; hint?: string }>;
    }
  | {
      kind: "prose";
      title?: string;
      text: string;
      lines?: Array<{ lineNumber: number; text: string; touched?: boolean }>;
    }
  | {
      kind: "shots";
      title?: string;
      items: Array<{ targetKey: string; displayName: string; summary?: string; touched?: boolean }>;
    }
  | {
      kind: "links";
      title?: string;
      items: Array<{ label: string; targetKey: string; category?: string }>;
    };

export type ReviewPeekViewMode = "disk" | "baseline";

export interface ReviewPeekResult {
  targetKey: string;
  typeLabel: string;
  title: string;
  subtitle?: string;
  summary?: string;
  stepLabel: string;
  touchedHints: string[];
  sections: PeekSection[];
  relatedTargets: Array<{ targetKey: string; label: string; kindLabel?: string }>;
  exists: boolean;
  view?: ReviewPeekViewMode;
  baselineMissing?: boolean;
  content?: string;
}

export interface RebaseTargetOutcome {
  relPath: string;
  displayLabel: string;
  status: "unchanged" | "reanchored" | "already-applied" | "manual-conflict" | "missing-file";
  reason: string;
  conflictSummary?: {
    diskExcerpt: string;
    proposalExcerpt: string;
  };
}

export interface RebaseProposalResult {
  id: string;
  version: number;
  rebasedStatus: "clean" | "partial-conflict" | "manual-review-required" | "already-up-to-date";
  summary: string;
  resolvedCount: number;
  conflictCount: number;
  targets: RebaseTargetOutcome[];
}

export type RebaseTargetStrategy = (input: {
  proposal: ProposalRecord;
  target: ProposalTarget;
  diskContent: string;
}) => Promise<{ ok: true; anchorOldText: string; newText: string } | { ok: false; reason: string } | null>;

function normalizeSlashes(input: string): string {
  return input.replace(/\\/gu, "/").trim();
}

function normalizeRelPathKey(input: string): string {
  const normalized = path.posix.normalize(normalizeSlashes(input)).replace(/^\.\/+/u, "");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function buildIdDisplayMap(snapshot: ProjectSnapshot): Map<string, string> {
  const map = new Map<string, string>();
  for (const scene of snapshot.scenes) {
    const numMatch = scene.sceneId.match(/(\d+)/u);
    const base = numMatch ? `第 ${Number(numMatch[1])} 场` : "场次";
    const safeSceneOverview = scene.overviewName ? sanitizeCreatorText(scene.overviewName) : "";
    map.set(scene.sceneId.toLowerCase(), safeSceneOverview ? `${base} · ${safeSceneOverview}` : base);
    for (const group of scene.groups) {
      const gMatch = group.groupId.match(/(\d+)/u);
      const gBase = gMatch ? `第 ${Number(gMatch[1])} 组` : "镜头组";
      const safeGroupOverview = group.overviewName ? sanitizeCreatorText(group.overviewName) : "";
      map.set(group.groupId.toLowerCase(), safeGroupOverview ? `${gBase} · ${safeGroupOverview}` : gBase);
    }
  }
  for (const shot of snapshot.shots) {
    const sMatch = shot.shotId.match(/(\d+)([a-z]?)$/iu);
    const sBase = sMatch ? `第 ${Number(sMatch[1])}${(sMatch[2] ?? "").toLowerCase()} 镜` : "镜头";
    const safeShotName = shot.displayName ? sanitizeCreatorText(shot.displayName) : "";
    map.set(shot.shotId.toLowerCase(), safeShotName ? `${sBase} · ${safeShotName}` : sBase);
  }
  return map;
}

export function sanitizeCreatorText(raw: string, snapshot?: ProjectSnapshot): string {
  if (!raw) return "";
  const idMap = snapshot ? buildIdDisplayMap(snapshot) : new Map<string, string>();
  let out = stripEntityRefSyntax(raw);
  out = out.replace(/<!--[\s\S]*?-->/gu, "");
  // 移除本机盘符路径与常见 POSIX 绝对路径
  out = out.replace(/[A-Za-z]:\\[^\s"'`<>|]+/gu, "项目文稿");
  out = out.replace(/[A-Za-z]:\/[^\s"'`<>|]+/gu, "项目文稿");
  out = out.replace(/\/(?:Users|home|Volumes|private|var|tmp|etc)\/[^\s"'`<>|]+/gu, "项目文稿");
  // 移除 .proposal.json、内部提案号与 rev- 标识
  out = out.replace(/prop-\d{8}-\d{4}\.proposal\.json/giu, "修改提案");
  out = out.replace(/\bprop-(?:[0-9a-f]{24}|\d{8}-\d{4}|\d+)\b/giu, "当前修订建议");
  out = out.replace(/\brev-[A-Za-z0-9_-]+\b/giu, "修订版本");
  out = out.replace(/\.cranefilm\/sequence\.json/giu, "粗剪顺序表");
  out = out.replace(/\.proposal\.json/giu, "修订提案");
  out = out.replace(/\.md\b/giu, "");
  // 将常见内部编号（含 24 位 hex 与数字索引）替换为项目展示名或友好中文词
  out = out.replace(
    /\b(chr|scn|shot|grp|group|style|storyboard|sta|ang|sty|scene|seg|usage|sub|prop|rev)-([0-9a-f]{24}|\d+[a-z0-9_-]*)\b/giu,
    (full, prefix, suffix) => {
      const mapped = idMap.get(full.toLowerCase());
      if (mapped) return mapped;
      const lower = String(prefix).toLowerCase();
      const numMatch = String(suffix).match(/^(\d+)([a-z]?)$/iu);
      const numLabel = numMatch ? `${Number(numMatch[1])}${(numMatch[2] ?? "").toLowerCase()}` : null;
      if (lower === "shot") return numLabel !== null ? `第 ${numLabel} 镜` : "对应镜头";
      if (lower === "scn" || lower === "scene") return numMatch && !numMatch[2] ? `第 ${Number(numMatch[1])} 场` : "对应场次";
      if (lower === "grp" || lower === "group") return numMatch && !numMatch[2] ? `第 ${Number(numMatch[1])} 组` : "对应镜头组";
      if (lower === "chr") return "角色设定";
      if (lower === "style" || lower === "sty") return "视觉风格";
      if (lower === "sta") return "角色状态";
      if (lower === "ang") return "场景视角";
      if (lower === "storyboard") return "分镜条目";
      if (lower === "seg") return "成片片段";
      if (lower === "prop") return "修改提案";
      if (lower === "rev") return "修订版本";
      return "参考项";
    },
  );
  out = out.replace(/\b[0-9a-f]{24}\b/giu, "参考项");
  return out.replace(/\s{2,}/gu, " ").trim();
}

export function sanitizeCreatorLines(raw: string, snapshot?: ProjectSnapshot): string {
  if (!raw) return "";
  return raw
    .split(/\r?\n/u)
    .map((line) => sanitizeCreatorText(line, snapshot))
    .join("\n")
    .trim();
}

export function friendlyTargetDescriptor(
  relPath: string,
  snapshot?: ProjectSnapshot,
): { stepLabel: string; objectLabel: string; typeLabel: string; targetKey: string } {
  const norm = normalizeSlashes(relPath);
  const baseNorm = stripHashAnchor(norm);
  const baseLower = baseNorm.toLowerCase();
  if (baseLower === ".cranefilm/sequence.json") {
    return { stepLabel: "粗剪合成", objectLabel: "粗剪顺序表", typeLabel: "时间线序列", targetKey: "doc:publish" };
  }
  if (baseLower === ".cranefilm/shot-overrides.json") {
    return { stepLabel: "关键帧与视频生成", objectLabel: "单镜提示词与参数覆盖记录", typeLabel: "覆盖记录", targetKey: "rel:.cranefilm/shot-overrides.json" };
  }
  const hasKnownStepPrefix = /^(?:00_|01_|02_|03_|04_|05_|06_|07_)/u.test(baseNorm);

  if (baseLower.startsWith("07_")) {
    return { stepLabel: "成片交付", objectLabel: "成片与发布文案", typeLabel: "发布准备", targetKey: "doc:publish" };
  }
  if (baseLower.startsWith("01_")) {
    if (baseNorm.includes("故事内核")) {
      return { stepLabel: "概念策划", objectLabel: "故事内核与立意", typeLabel: "核心设定", targetKey: "doc:core" };
    }
    if (baseNorm.includes("剧本")) {
      return { stepLabel: "概念策划", objectLabel: "剧本正文", typeLabel: "剧本文稿", targetKey: "doc:script" };
    }
  }
  if (baseLower.startsWith("02_")) {
    if (baseLower === SETTING_OVERVIEW_REL_PATH.toLowerCase()) {
      return { stepLabel: "核心设定", objectLabel: "世界设定总表", typeLabel: "设定总表", targetKey: `rel:${SETTING_OVERVIEW_REL_PATH}` };
    }
    const entityMatch = baseNorm.match(STEP2_ENTITY_DOC_RE);
    if (entityMatch) {
      const categoryLabel = entityMatch[1]!;
      const entityDir = entityMatch[2]!;
      const fileName = entityMatch[3]!;
      const cleanEntityName = sanitizeCreatorText(entityDir, snapshot) || categoryLabel;
      const isPrimary = fileName.startsWith("00_");
      return {
        stepLabel: "核心设定",
        objectLabel: isPrimary
          ? `${categoryLabel} · ${cleanEntityName}`
          : `${categoryLabel} · ${cleanEntityName}（${sanitizeCreatorText(path.posix.basename(fileName, ".md"), snapshot)}）`,
        typeLabel: `${categoryLabel}档案`,
        targetKey: isPrimary ? `entity:${entityDir}` : `rel:${baseNorm}`,
      };
    }
    if (baseNorm.includes("角色设定")) {
      return { stepLabel: "核心设定", objectLabel: "角色设定", typeLabel: "角色档案", targetKey: "doc:characters" };
    }
    if (baseNorm.includes("场景设定")) {
      return { stepLabel: "核心设定", objectLabel: "场景设定", typeLabel: "场景档案", targetKey: "doc:scenes" };
    }
  }
  if (!hasKnownStepPrefix) {
    if (baseNorm.includes("故事内核")) {
      return { stepLabel: "概念策划", objectLabel: "故事内核与立意", typeLabel: "核心设定", targetKey: "doc:core" };
    }
    if (baseNorm.includes("剧本")) {
      return { stepLabel: "概念策划", objectLabel: "剧本正文", typeLabel: "剧本文稿", targetKey: "doc:script" };
    }
    if (baseNorm.includes("角色设定")) {
      return { stepLabel: "核心设定", objectLabel: "角色设定", typeLabel: "角色档案", targetKey: "doc:characters" };
    }
    if (baseNorm.includes("场景设定")) {
      return { stepLabel: "核心设定", objectLabel: "场景设定", typeLabel: "场景档案", targetKey: "doc:scenes" };
    }
    if (baseNorm.includes("发布")) {
      return { stepLabel: "成片交付", objectLabel: "成片与发布文案", typeLabel: "发布准备", targetKey: "doc:publish" };
    }
  }

  if (snapshot) {
    for (const scene of snapshot.scenes) {
      if (normalizeSlashes(scene.overviewRelPath).toLowerCase() === baseLower) {
        const cleanOverview = scene.overviewName ? sanitizeCreatorText(scene.overviewName, snapshot) : "";
        const label = cleanOverview ? `${friendlyNumLabel(scene.sceneId, "场")} · ${cleanOverview}` : friendlyNumLabel(scene.sceneId, "场");
        return { stepLabel: "分镜拆解", objectLabel: label, typeLabel: "场次总览", targetKey: `scene:${scene.sceneId}` };
      }
      for (const group of scene.groups) {
        if (normalizeSlashes(group.overviewRelPath).toLowerCase() === baseLower) {
          const cleanOverview = group.overviewName ? sanitizeCreatorText(group.overviewName, snapshot) : "";
          const label = cleanOverview ? `${friendlyNumLabel(group.groupId, "组")} · ${cleanOverview}` : friendlyNumLabel(group.groupId, "组");
          return { stepLabel: "分镜拆解", objectLabel: label, typeLabel: "镜头组总览", targetKey: `group:${group.groupId}` };
        }
      }
    }
    const normLower = norm.toLowerCase();
    for (const shot of snapshot.shots) {
      const cleanName = shot.displayName ? sanitizeCreatorText(shot.displayName, snapshot) : "";
      const shotLabel = cleanName
        ? `${friendlyNumLabel(shot.shotId, "镜")} · ${cleanName}`
        : friendlyNumLabel(shot.shotId, "镜");
      if (normalizeSlashes(shot.summaryRelPath).toLowerCase() === baseLower) {
        return { stepLabel: "分镜拆解", objectLabel: shotLabel, typeLabel: "镜头分镜", targetKey: `shot:${shot.shotId}` };
      }
      if (shot.videoPromptFile && normalizeSlashes(shot.videoPromptFile).toLowerCase() === normLower) {
        return { stepLabel: "视频生成", objectLabel: `${shotLabel}（视频提示词）`, typeLabel: "视频提示词", targetKey: `shot:${shot.shotId}` };
      }
      if (shot.imagePromptFiles.some((p) => normalizeSlashes(p).toLowerCase() === normLower)) {
        return { stepLabel: "关键帧生成", objectLabel: `${shotLabel}（图片提示词）`, typeLabel: "关键帧提示词", targetKey: `shot:${shot.shotId}` };
      }
      if (shot.storyboards.some((sb) => normalizeSlashes(sb.relPath).toLowerCase() === baseLower)) {
        return { stepLabel: "分镜拆解", objectLabel: `${shotLabel}（分镜段落）`, typeLabel: "分镜段落", targetKey: `shot:${shot.shotId}` };
      }
    }
  }

  if (baseLower === STEP4_PROMPT_SHEET_REL_PATH.toLowerCase()) {
    const hashIdx = norm.indexOf("#");
    const anchor = hashIdx >= 0 ? norm.slice(hashIdx + 1) : "";
    const shotMatch = anchor.match(/^(shot-\d{1,4}[a-z]?)(?:-(keyframe-\d{1,3}))?$/iu);
    if (shotMatch) {
      const canonicalShot = canonicalMediaObjectId(shotMatch[1]!);
      const matchedShot = snapshot?.shots.find((s) => canonicalMediaObjectId(s.shotId) === canonicalShot);
      const cleanName = matchedShot?.displayName ? sanitizeCreatorText(matchedShot.displayName, snapshot) : "";
      const shotLabel = cleanName ? `${friendlyNumLabel(canonicalShot, "镜")} · ${cleanName}` : friendlyNumLabel(canonicalShot, "镜");
      const kfLabel = shotMatch[2] ? ` · ${friendlyNumLabel(shotMatch[2], "关键帧")}` : "";
      return {
        stepLabel: "关键帧生成",
        objectLabel: `${shotLabel}${kfLabel}（图片提示词）`,
        typeLabel: "关键帧提示词",
        targetKey: `shot:${canonicalShot}`,
      };
    }
    return {
      stepLabel: "关键帧生成",
      objectLabel: "图片发片提示词总单",
      typeLabel: "图片发片提示词总单",
      targetKey: `rel:${STEP4_PROMPT_SHEET_REL_PATH}`,
    };
  }
  if (baseLower === STEP5_PROMPT_SHEET_REL_PATH.toLowerCase()) {
    const hashIdx = norm.indexOf("#");
    const anchor = hashIdx >= 0 ? norm.slice(hashIdx + 1) : "";
    const shotMatch = anchor.match(/^(shot-\d{1,4}[a-z]?)$/iu);
    if (shotMatch) {
      const canonicalShot = canonicalMediaObjectId(shotMatch[1]!);
      const matchedShot = snapshot?.shots.find((s) => canonicalMediaObjectId(s.shotId) === canonicalShot);
      const cleanName = matchedShot?.displayName ? sanitizeCreatorText(matchedShot.displayName, snapshot) : "";
      const shotLabel = cleanName ? `${friendlyNumLabel(canonicalShot, "镜")} · ${cleanName}` : friendlyNumLabel(canonicalShot, "镜");
      return {
        stepLabel: "视频生成",
        objectLabel: `${shotLabel}（视频提示词）`,
        typeLabel: "视频提示词",
        targetKey: `shot:${canonicalShot}`,
      };
    }
    return {
      stepLabel: "视频生成",
      objectLabel: "视频发片提示词总单",
      typeLabel: "视频发片提示词总单",
      targetKey: `rel:${STEP5_PROMPT_SHEET_REL_PATH}`,
    };
  }
  const transitionLower = TRANSITION_FRAMES_DIR.toLowerCase();
  if (baseLower === transitionLower || baseLower.startsWith(`${transitionLower}/`)) {
    return {
      stepLabel: "视频生成",
      objectLabel: "衔接帧素材",
      typeLabel: "衔接帧目录",
      targetKey: `rel:${baseNorm}`,
    };
  }
  const step4MediaMatch = baseNorm.match(STEP4_MEDIA_SHOT_RE);
  if (step4MediaMatch) {
    const rawToken = step4MediaMatch[1]!.split("_", 1)[0] ?? step4MediaMatch[1]!;
    const canonicalShot = canonicalMediaObjectId(rawToken);
    const matchedShot = snapshot?.shots.find((s) => canonicalMediaObjectId(s.shotId) === canonicalShot);
    const cleanName = matchedShot?.displayName ? sanitizeCreatorText(matchedShot.displayName, snapshot) : "";
    const shotLabel = cleanName ? `${friendlyNumLabel(canonicalShot, "镜")} · ${cleanName}` : friendlyNumLabel(canonicalShot, "镜");
    return {
      stepLabel: "关键帧生成",
      objectLabel: `${shotLabel}（关键帧素材）`,
      typeLabel: "关键帧素材目录",
      targetKey: `shot:${canonicalShot}`,
    };
  }
  const step5MediaMatch = baseNorm.match(STEP5_MEDIA_SHOT_RE);
  if (step5MediaMatch) {
    const rawToken = step5MediaMatch[1]!.split("_", 1)[0] ?? step5MediaMatch[1]!;
    const canonicalShot = canonicalMediaObjectId(rawToken);
    const matchedShot = snapshot?.shots.find((s) => canonicalMediaObjectId(s.shotId) === canonicalShot);
    const cleanName = matchedShot?.displayName ? sanitizeCreatorText(matchedShot.displayName, snapshot) : "";
    const shotLabel = cleanName ? `${friendlyNumLabel(canonicalShot, "镜")} · ${cleanName}` : friendlyNumLabel(canonicalShot, "镜");
    return {
      stepLabel: "视频生成",
      objectLabel: `${shotLabel}（视频素材）`,
      typeLabel: "视频素材目录",
      targetKey: `shot:${canonicalShot}`,
    };
  }

  const baseName = path.posix.basename(baseNorm, path.posix.extname(baseNorm));
  const cleanName = sanitizeCreatorText(baseName.replace(/^\d+_/u, ""), snapshot) || "项目文稿";
  const stepLabel = baseNorm.startsWith("01_")
    ? "概念策划"
    : baseNorm.startsWith("02_")
      ? "核心设定"
      : baseNorm.startsWith("03_")
        ? "分镜拆解"
        : baseNorm.startsWith("04_")
          ? "关键帧生成"
          : baseNorm.startsWith("05_")
            ? "视频生成"
            : baseNorm.startsWith("06_")
              ? "粗剪合成"
              : baseNorm.startsWith("07_")
                ? "成片交付"
                : "项目文稿";
  return {
    stepLabel,
    objectLabel: cleanName,
    typeLabel: "项目文稿",
    targetKey: `rel:${norm}`,
  };
}

function friendlyNumLabel(id: string, unit: "场" | "组" | "镜" | "关键帧"): string {
  const m = id.match(/(\d+)([a-z]?)$/iu);
  return m ? `第 ${Number(m[1])}${(m[2] ?? "").toLowerCase()} ${unit}` : unit;
}

const SENSITIVE_FILE_SUFFIX_RE = /\.(?:key|pem|p12|pfx|crt|der|jks|secret|credentials?)$/iu;

function hasParentTraversalSegment(rawTarget: string): boolean {
  const stripped = rawTarget.startsWith("rel:") ? rawTarget.slice("rel:".length).trim() : rawTarget;
  return stripped
    .replace(/\\/gu, "/")
    .split("/")
    .some((seg) => seg === "..");
}

function isBlockedSensitivePath(rawRelPath: string): boolean {
  const norm = normalizeSlashes(rawRelPath);
  if (!norm) return true;
  const segments = norm.split("/").filter(Boolean);
  if (segments.length === 0) return true;
  for (const seg of segments) {
    if (seg === "." || seg === ".." || seg.startsWith(".") || seg.toLowerCase() === "node_modules") {
      return true;
    }
  }
  const leaf = segments[segments.length - 1] ?? "";
  if (/^\.env(?:\..+)?$/iu.test(leaf) || SENSITIVE_FILE_SUFFIX_RE.test(leaf)) {
    return true;
  }
  return false;
}

async function validateSafeProjectReadPath(
  projectRoot: string,
  relPath: string,
): Promise<{ ok: true; absolutePath: string } | { ok: false; blocked: boolean }> {
  if (/^[A-Za-z]:[\\/]/u.test(relPath) || relPath.startsWith("/") || isBlockedSensitivePath(relPath)) {
    return { ok: false, blocked: true };
  }
  const checked = safeResolveProjectPath(projectRoot, relPath);
  if (checked.ok === false) {
    return { ok: false, blocked: true };
  }
  const realRoot = await realpath(projectRoot).catch(() => null);
  if (!realRoot) {
    return { ok: false, blocked: true };
  }
  const segments = normalizeSlashes(relPath).split("/").filter(Boolean);
  let cursor = path.resolve(projectRoot);
  for (let i = 0; i < segments.length; i += 1) {
    cursor = path.join(cursor, segments[i]!);
    const info = await lstat(cursor).catch(() => null);
    if (info === null) {
      return { ok: false, blocked: false };
    }
    if (info.isSymbolicLink()) {
      return { ok: false, blocked: true };
    }
    if (i < segments.length - 1 && !info.isDirectory()) {
      return { ok: false, blocked: true };
    }
  }
  const realTarget = await realpath(checked.absolutePath).catch(() => null);
  if (!realTarget) {
    return { ok: false, blocked: true };
  }
  const cmpRoot = process.platform === "win32" ? path.resolve(realRoot).toLowerCase() : path.resolve(realRoot);
  const cmpTarget = process.platform === "win32" ? path.resolve(realTarget).toLowerCase() : path.resolve(realTarget);
  const relCheck = path.relative(cmpRoot, cmpTarget);
  if (relCheck === ".." || relCheck.startsWith(`..${path.sep}`) || path.isAbsolute(relCheck)) {
    return { ok: false, blocked: true };
  }
  const realRel = normalizeSlashes(path.relative(realRoot, realTarget));
  if (!realRel || realRel.startsWith("../") || realRel === ".." || isBlockedSensitivePath(realRel)) {
    return { ok: false, blocked: true };
  }
  return { ok: true, absolutePath: realTarget };
}

async function readControlledShotOverridesSummary(
  projectRoot: string,
  snapshot: ProjectSnapshot,
  touchedHints: string[],
): Promise<ReviewResult<ReviewPeekResult>> {
  const realRoot = await realpath(projectRoot).catch(() => null);
  if (!realRoot) {
    return { ok: false, error: { code: "invalid-target", message: "项目根目录不可读。" } };
  }
  const avwDir = path.join(realRoot, ".cranefilm");
  const avwStat = await lstat(avwDir).catch(() => null);
  if (avwStat !== null && (avwStat.isSymbolicLink() || !avwStat.isDirectory())) {
    return { ok: false, error: { code: "invalid-target", message: "拒绝通过符号链接访问覆盖记录。" } };
  }
  const targetAbs = path.join(avwDir, "shot-overrides.json");
  const fileStat = await lstat(targetAbs).catch(() => null);
  if (fileStat === null) {
    return {
      ok: true,
      data: {
        targetKey: "rel:.cranefilm/shot-overrides.json",
        typeLabel: "覆盖记录",
        title: "单镜提示词与参数覆盖记录",
        subtitle: "第 4/5 步 · 只读摘要",
        summary: "当前项目尚未保存任何单镜提示词或参数覆盖。",
        stepLabel: "关键帧与视频生成",
        touchedHints,
        exists: false,
        relatedTargets: [{ targetKey: `rel:${STEP4_PROMPT_SHEET_REL_PATH}`, label: "图片发片提示词总单", kindLabel: "关键帧生成" }],
        sections: [{ kind: "prose", title: "记录状态", text: "目前所有镜头都跟随上游默认配置。", lines: [] }],
      },
    };
  }
  if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
    return { ok: false, error: { code: "invalid-target", message: "拒绝通过符号链接或非普通文件访问覆盖记录。" } };
  }
  const realTarget = await realpath(targetAbs).catch(() => null);
  if (!realTarget) {
    return { ok: false, error: { code: "invalid-target", message: "无法解析覆盖记录路径。" } };
  }
  const cmpRoot = process.platform === "win32" ? realRoot.toLowerCase() : realRoot;
  const cmpTarget = process.platform === "win32" ? realTarget.toLowerCase() : realTarget;
  const relCheck = path.relative(cmpRoot, cmpTarget);
  if (relCheck === ".." || relCheck.startsWith(`..${path.sep}`) || path.isAbsolute(relCheck)) {
    return { ok: false, error: { code: "invalid-target", message: "覆盖记录路径越出项目根目录。" } };
  }
  const raw = await readFile(realTarget, "utf8").catch(() => null);
  if (raw === null) {
    return { ok: false, error: { code: "invalid-target", message: "无法读取覆盖记录文件。" } };
  }
  let parsed: Record<string, unknown>;
  try {
    const json: unknown = JSON.parse(raw);
    if (!json || typeof json !== "object" || Array.isArray(json)) {
      throw new Error("格式不是 JSON 对象");
    }
    parsed = json as Record<string, unknown>;
  } catch {
    return {
      ok: true,
      data: {
        targetKey: "rel:.cranefilm/shot-overrides.json",
        typeLabel: "覆盖记录",
        title: "单镜提示词与参数覆盖记录",
        subtitle: "第 4/5 步 · 只读摘要",
        summary: "覆盖记录文件已损坏，暂无法解析摘要。",
        stepLabel: "关键帧与视频生成",
        touchedHints,
        exists: true,
        relatedTargets: [],
        sections: [{ kind: "prose", title: "读取提示", text: "覆盖记录内容不是合法的 JSON 结构，请先恢复备份或核查。", lines: [] }],
      },
    };
  }
  const shotsObj = parsed.shots && typeof parsed.shots === "object" && !Array.isArray(parsed.shots)
    ? (parsed.shots as Record<string, unknown>)
    : {};
  const idMap = buildIdDisplayMap(snapshot);
  const kvRows: Array<{ key: string; label: string; value: string; touched?: boolean }> = [];
  const proseLines: Array<{ lineNumber: number; text: string; touched?: boolean }> = [];
  const shotIds = Object.keys(shotsObj).sort();
  let lineNo = 1;
  for (const shotId of shotIds) {
    const entry = shotsObj[shotId];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const rec = entry as Record<string, unknown>;
    const displayLabel = idMap.get(shotId.toLowerCase()) ?? sanitizeCreatorText(shotId, snapshot);
    const notes: string[] = [];
    if (rec.skipKeyframes === true) notes.push("跳过关键帧");
    if (Array.isArray(rec.keyframes) && rec.keyframes.length > 0) {
      const lockedCount = rec.keyframes.filter(
        (kf) => kf && typeof kf === "object" && (kf as Record<string, unknown>).syncMode === "manual-locked",
      ).length;
      notes.push(`关键帧覆盖 ${rec.keyframes.length} 项${lockedCount > 0 ? `（含 ${lockedCount} 项手工锁定）` : ""}`);
    }
    if (rec.video && typeof rec.video === "object" && !Array.isArray(rec.video)) {
      const vid = rec.video as Record<string, unknown>;
      const vidParts: string[] = [];
      if (vid.syncMode === "manual-locked") vidParts.push("手工锁定");
      if (typeof vid.model === "string" && vid.model) vidParts.push("自定义模型");
      if (vid.styleLimitMode === "override") vidParts.push("自定义风格限制");
      if (Array.isArray(vid.referenceOrder) && vid.referenceOrder.length > 0) vidParts.push(`参考图 ${vid.referenceOrder.length} 张`);
      notes.push(`视频设置${vidParts.length > 0 ? `：${vidParts.join("、")}` : "已覆盖"}`);
    }
    const summaryText = notes.length > 0 ? notes.join("；") : "保留默认设置";
    const touched = lineMatchesTouched(displayLabel, touchedHints) || lineMatchesTouched(summaryText, touchedHints);
    kvRows.push({
      key: `ov-${shotId}`,
      label: displayLabel,
      value: summaryText,
      ...(touched ? { touched: true } : {}),
    });
    proseLines.push({
      lineNumber: lineNo,
      text: `${displayLabel}：${summaryText}`,
      ...(touched ? { touched: true } : {}),
    });
    lineNo += 1;
  }
  return {
    ok: true,
    data: {
      targetKey: "rel:.cranefilm/shot-overrides.json",
      typeLabel: "覆盖记录",
      title: "单镜提示词与参数覆盖记录",
      subtitle: "第 4/5 步 · 只读摘要",
      summary: shotIds.length > 0 ? `共记录 ${shotIds.length} 个镜头的覆盖摘要（已隐藏内部路径与编号）。` : "当前没有单镜覆盖条目。",
      stepLabel: "关键帧与视频生成",
      touchedHints,
      exists: true,
      relatedTargets: [
        { targetKey: `rel:${STEP4_PROMPT_SHEET_REL_PATH}`, label: "图片发片提示词总单", kindLabel: "关键帧生成" },
        { targetKey: `rel:${STEP5_PROMPT_SHEET_REL_PATH}`, label: "视频发片提示词总单", kindLabel: "视频生成" },
      ],
      sections: [
        ...(kvRows.length > 0 ? [{ kind: "kv" as const, title: "覆盖概览", rows: kvRows }] : []),
        {
          kind: "prose" as const,
          title: "条目明细",
          text: proseLines.map((l) => l.text).join("\n") || "暂无覆盖条目。",
          lines: proseLines,
        },
      ],
    },
  };
}

export async function readSafeProjectText(projectRoot: string, relPath: string): Promise<string | null> {
  const checked = await validateSafeProjectReadPath(projectRoot, relPath);
  if (!checked.ok) return null;
  try {
    return await readFile(checked.absolutePath, "utf8");
  } catch {
    return null;
  }
}

interface EntityDocIndexEntry {
  relPathLower: string;
  entityDirLower: string;
  entityIdsLower: Set<string>;
}

function proposalTargetMatchesPeekKey(
  relPath: string,
  targetKey: string,
  snapshot: ProjectSnapshot,
  entityDocs?: ReadonlyArray<EntityDocIndexEntry>,
): boolean {
  const norm = normalizeSlashes(relPath);
  if (targetKey === norm || targetKey === `rel:${norm}`) return true;
  const descKey = friendlyTargetDescriptor(norm, snapshot).targetKey;
  if (descKey === targetKey) return true;
  if (targetKey === "doc:publish") {
    return norm.startsWith("07_") || descKey === "doc:publish";
  }
  if (targetKey === "doc:characters") {
    return descKey === "doc:characters" || stripHashAnchor(norm).startsWith(`02_世界设定/${SETTING_CATEGORY_DIRS.character}/`);
  }
  if (targetKey === "doc:scenes") {
    return descKey === "doc:scenes" || stripHashAnchor(norm).startsWith(`02_世界设定/${SETTING_CATEGORY_DIRS.scene}/`);
  }
  if (targetKey.startsWith("entity:")) {
    const query = targetKey.slice("entity:".length).trim().toLowerCase();
    if (query.length === 0) return false;
    const baseNorm = stripHashAnchor(norm);
    const baseLower = baseNorm.toLowerCase();
    const entityMatch = baseNorm.match(STEP2_ENTITY_DOC_RE);
    if (entityMatch) {
      const dirName = entityMatch[2]!.toLowerCase();
      if (dirName === query) return true;
      if (/^(?:chr|scn|sta|ang|prop|sty)-[0-9a-f]{24}$/u.test(query)) {
        if (entityDocs !== undefined) {
          const doc = entityDocs.find((d) => d.relPathLower === baseLower);
          return doc !== undefined && doc.entityIdsLower.has(query);
        }
        return false;
      }
      return descKey.toLowerCase() === targetKey.toLowerCase();
    }
    return false;
  }
  if (targetKey.startsWith("shot:") && descKey.startsWith("shot:")) {
    const a = targetKey.slice("shot:".length).trim().toLowerCase();
    const b = descKey.slice("shot:".length).trim().toLowerCase();
    if (a === b) return true;
    const am = a.match(/(\d+)([a-z]?)$/u);
    const bm = b.match(/(\d+)([a-z]?)$/u);
    if (am && bm && Number(am[1]) === Number(bm[1]) && (am[2] ?? "") === (bm[2] ?? "")) return true;
  }
  if (targetKey.startsWith("scene:") && descKey.startsWith("scene:")) {
    const am = targetKey.match(/(\d+)$/u);
    const bm = descKey.match(/(\d+)$/u);
    if (am && bm && Number(am[1]) === Number(bm[1])) return true;
  }
  if (targetKey.startsWith("group:") && descKey.startsWith("group:")) {
    const am = targetKey.match(/(\d+)$/u);
    const bm = descKey.match(/(\d+)$/u);
    if (am && bm && Number(am[1]) === Number(bm[1])) return true;
  }
  return false;
}

function extractTouchedHints(
  proposal: ProposalRecord | null,
  snapshot: ProjectSnapshot,
  targetKey?: string,
  entityDocs?: ReadonlyArray<EntityDocIndexEntry>,
): string[] {
  if (!proposal) return [];
  const scopedTargets =
    targetKey && targetKey.trim().length > 0
      ? proposal.targets.filter((t) => proposalTargetMatchesPeekKey(t.relPath, targetKey, snapshot, entityDocs))
      : proposal.targets;
  const rawPhrases = new Set<string>();
  for (const target of scopedTargets) {
    const chunks = [
      target.anchor.oldText,
      target.newText,
      ...(target.edits ?? []).flatMap((e) => [e.oldText, e.newText, e.label ?? ""]),
    ];
    for (const chunk of chunks) {
      for (const rawLine of chunk.split(/\r?\n/u)) {
        const line = rawLine.replace(/^[\s#>*`-]+/u, "").trim();
        if (line.length < 2) continue;
        const colonIdx = line.search(/[：:]/u);
        if (colonIdx > 0 && colonIdx <= 18) {
          rawPhrases.add(line.slice(0, colonIdx).trim());
        }
        if (line.length <= 40) rawPhrases.add(line);
        else rawPhrases.add(line.slice(0, 32));
      }
    }
  }
  const hints: string[] = [];
  for (const p of rawPhrases) {
    const clean = sanitizeCreatorText(p, snapshot);
    if (clean.length >= 2 && !hints.includes(clean)) {
      hints.push(clean);
      if (hints.length >= 16) break;
    }
  }
  return hints;
}

function lineMatchesTouched(text: string, touchedHints: readonly string[]): boolean {
  if (!text || touchedHints.length === 0) return false;
  const clean = text.trim();
  if (!clean) return false;
  return touchedHints.some((hint) => clean === hint || (hint.length >= 4 && clean.includes(hint)));
}

export function parseMarkdownSections(
  markdown: string,
  touchedHints: readonly string[],
  snapshot: ProjectSnapshot,
  maxProseLines = 120,
): { kvRows: Array<{ key: string; label: string; value: string; touched?: boolean }>; proseLines: Array<{ lineNumber: number; text: string; touched?: boolean }> } {
  const lines = markdown.split(/\r?\n/u);
  const kvRows: Array<{ key: string; label: string; value: string; touched?: boolean }> = [];
  const proseLines: Array<{ lineNumber: number; text: string; touched?: boolean }> = [];

  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i] ?? "";
    const trimmed = rawLine.trim();
    const bulletKv = trimmed.match(/^[-*]\s*\**([^：:*\n]{1,20})\**\s*[：:]\s*(.+)$/u);
    if (bulletKv) {
      const label = sanitizeCreatorText(bulletKv[1] ?? "", snapshot);
      const value = sanitizeCreatorText(bulletKv[2] ?? "", snapshot);
      if (label && value) {
        const touched = lineMatchesTouched(label, touchedHints) || lineMatchesTouched(value, touchedHints);
        kvRows.push({ key: `kv-${i + 1}`, label, value, ...(touched ? { touched: true } : {}) });
      }
    }
    const cleanText = sanitizeCreatorText(rawLine, snapshot);
    if (cleanText.length > 0 || proseLines.length > 0) {
      const touched = lineMatchesTouched(cleanText, touchedHints);
      proseLines.push({
        lineNumber: i + 1,
        text: cleanText,
        ...(touched ? { touched: true } : {}),
      });
    }
  }
  if (proseLines.length <= maxProseLines) {
    return { kvRows, proseLines };
  }
  // 若超过展示上限，优先保留命中的行及其前后上下文，避免被截断隐藏
  const head = proseLines.slice(0, maxProseLines);
  const extraTouchedIndices = new Set<number>();
  for (let idx = maxProseLines; idx < proseLines.length; idx += 1) {
    if (proseLines[idx]?.touched) {
      for (let ctx = Math.max(maxProseLines, idx - 1); ctx <= Math.min(proseLines.length - 1, idx + 1); ctx += 1) {
        extraTouchedIndices.add(ctx);
      }
    }
  }
  if (extraTouchedIndices.size === 0) {
    return { kvRows, proseLines: head };
  }
  const extraLines = [...extraTouchedIndices].sort((a, b) => a - b).map((idx) => proseLines[idx]!);
  return { kvRows, proseLines: [...head, ...extraLines] };
}

function findMatchingShot(snapshot: ProjectSnapshot, rawId: string): ShotMaterial | undefined {
  const targetLower = rawId.trim().toLowerCase();
  const numMatch = targetLower.match(/(\d+)([a-z]?)$/iu);
  const num = numMatch ? Number(numMatch[1]) : null;
  const suffix = numMatch ? (numMatch[2] ?? "").toLowerCase() : "";
  return snapshot.shots.find((shot) => {
    if (shot.shotId.toLowerCase() === targetLower) return true;
    if (num !== null) {
      const sNum = shot.shotId.match(/(\d+)([a-z]?)$/iu);
      if (sNum && Number(sNum[1]) === num && (sNum[2] ?? "").toLowerCase() === suffix) return true;
    }
    return false;
  });
}

function buildShotRelatedLinks(shot: ShotMaterial, snapshot: ProjectSnapshot): Array<{ targetKey: string; label: string; kindLabel?: string }> {
  const links: Array<{ targetKey: string; label: string; kindLabel?: string }> = [];
  if (shot.sceneId) {
    const scene = snapshot.scenes.find((s) => s.sceneId === shot.sceneId);
    const cleanOverview = scene?.overviewName ? sanitizeCreatorText(scene.overviewName, snapshot) : "";
    const label = cleanOverview
      ? `${friendlyNumLabel(shot.sceneId, "场")} · ${cleanOverview}`
      : friendlyNumLabel(shot.sceneId, "场");
    links.push({ targetKey: `scene:${shot.sceneId}`, label, kindLabel: "所属场次" });
  }
  links.push({ targetKey: "doc:script", label: "剧本正文", kindLabel: "上游文稿" });
  links.push({ targetKey: "doc:characters", label: "角色设定", kindLabel: "核心设定" });
  return links;
}

async function resolveBaselineCandidateRelPaths(
  projectRoot: string,
  snapshot: ProjectSnapshot,
  target: string,
  explicitPath?: string,
  batchRelPaths?: readonly string[],
): Promise<{ ok: true; relPaths: string[]; primaryRelPath?: string } | { ok: false; message: string }> {
  const checkRel = (raw: string): { ok: true; norm: string } | { ok: false; message: string } => {
    const stripped = stripHashAnchor(raw);
    if (!stripped || /^[A-Za-z]:[\\/]/u.test(stripped) || stripped.startsWith("/") || hasParentTraversalSegment(stripped) || isBlockedSensitivePath(stripped)) {
      return { ok: false, message: "禁止查看隐藏目录、配置密钥或项目目录外的文件。" };
    }
    const safe = safeResolveProjectPath(projectRoot, stripped);
    if (!safe.ok) {
      return { ok: false, message: "不支持访问项目目录以外的路径。" };
    }
    return { ok: true, norm: stripped };
  };

  if (explicitPath !== undefined && explicitPath.trim().length > 0) {
    const checked = checkRel(explicitPath.trim());
    if (!checked.ok) return checked;
    return { ok: true, relPaths: [checked.norm], primaryRelPath: checked.norm };
  }

  if (target.startsWith("rel:")) {
    const rawRel = target.slice("rel:".length).trim();
    const checked = checkRel(rawRel);
    if (!checked.ok) return checked;
    return { ok: true, relPaths: [checked.norm], primaryRelPath: checked.norm };
  }

  if (batchRelPaths && batchRelPaths.length > 0) {
    const safeList: string[] = [];
    for (const rel of batchRelPaths) {
      const checked = checkRel(rel);
      if (checked.ok && !safeList.includes(checked.norm)) {
        safeList.push(checked.norm);
      }
    }
    if (safeList.length > 0) {
      return { ok: true, relPaths: safeList, primaryRelPath: safeList[0] };
    }
  }

  if (target === "doc:core") {
    const rel = normalizeSlashes(snapshot.concept.kernel.relPath || path.posix.join(STEP_DIR_BY_NUMBER[1], STORY_KERNEL_FILE));
    return { ok: true, relPaths: [rel], primaryRelPath: rel };
  }
  if (target === "doc:script") {
    const rel = normalizeSlashes(snapshot.concept.script.relPath || path.posix.join(STEP_DIR_BY_NUMBER[1], SCRIPT_FILE));
    return { ok: true, relPaths: [rel], primaryRelPath: rel };
  }
  if (target === "doc:characters" || target === "doc:scenes") {
    const category: TopLevelSettingKind = target === "doc:characters" ? "character" : "scene";
    const allDocs = await listStep2SettingDocuments(projectRoot).catch((): Step2SettingDocument[] => []);
    const rels = allDocs.filter((d) => d.category === category).map((d) => normalizeSlashes(d.relPath));
    return { ok: true, relPaths: rels, ...(rels[0] ? { primaryRelPath: rels[0] } : {}) };
  }
  if (target === "doc:publish") {
    const publishDir = STEP_DIR_BY_NUMBER[7];
    const rels = (STEP7_FILES as readonly string[]).map((name) => path.posix.join(publishDir, name));
    return { ok: true, relPaths: rels, ...(rels[0] ? { primaryRelPath: rels[0] } : {}) };
  }
  if (target.startsWith("entity:")) {
    const queryLower = target.slice("entity:".length).trim().toLowerCase();
    if (queryLower.length === 0) {
      return { ok: true, relPaths: [] };
    }
    const allDocs = await listStep2SettingDocuments(projectRoot).catch((): Step2SettingDocument[] => []);
    const preferPrimary = (docs: Step2SettingDocument[]): Step2SettingDocument | undefined =>
      docs.find((d) => d.fileName.startsWith("00_")) ?? docs[0];
    // 1) 精确实体或状态/角度变体 ID 匹配
    let matched: Step2SettingDocument | undefined;
    for (const doc of allDocs) {
      const safeContent = await readSafeProjectText(projectRoot, doc.relPath);
      if (safeContent === null) continue;
      const parsed = parseSettingDocument(safeContent, doc.relPath);
      const idHit = parsed.items.some(
        (item) =>
          Boolean(item.id && item.id.toLowerCase() === queryLower) ||
          item.children.some((child) => Boolean(child.id && child.id.toLowerCase() === queryLower)),
      );
      if (idHit) {
        matched = doc;
        break;
      }
    }
    // 2) 精确实体目录名匹配
    if (!matched) {
      matched = preferPrimary(allDocs.filter((d) => d.entityDir.toLowerCase() === queryLower));
    }
    // 3) 子串回退匹配
    if (!matched) {
      matched = preferPrimary(allDocs.filter((d) => d.entityDir.toLowerCase().includes(queryLower)));
    }
    if (matched) {
      const rel = normalizeSlashes(matched.relPath);
      return { ok: true, relPaths: [rel], primaryRelPath: rel };
    }
    return { ok: true, relPaths: [] };
  }
  if (target.startsWith("scene:")) {
    const rawId = target.slice("scene:".length).trim();
    const scene =
      snapshot.scenes.find((s) => s.sceneId.toLowerCase() === rawId.toLowerCase()) ??
      snapshot.scenes.find((s) => {
        const m = rawId.match(/(\d+)$/u);
        const sm = s.sceneId.match(/(\d+)$/u);
        return Boolean(m && sm && Number(m[1]) === Number(sm[1]));
      });
    if (scene) {
      const rel = normalizeSlashes(scene.overviewRelPath);
      return { ok: true, relPaths: [rel], primaryRelPath: rel };
    }
    return { ok: true, relPaths: [] };
  }
  if (target.startsWith("group:")) {
    const rawId = target.slice("group:".length).trim();
    const rawLower = rawId.toLowerCase();
    for (const scene of snapshot.scenes) {
      const grp = scene.groups.find((g) => g.groupId.toLowerCase() === rawLower);
      if (grp) {
        const rel = normalizeSlashes(grp.overviewRelPath);
        return { ok: true, relPaths: [rel], primaryRelPath: rel };
      }
    }
    const rawNumMatch = rawId.match(/(\d+)$/u);
    if (rawNumMatch) {
      for (const scene of snapshot.scenes) {
        const grp = scene.groups.find((g) => {
          const gm = g.groupId.match(/(\d+)$/u);
          return Boolean(gm && Number(gm[1]) === Number(rawNumMatch[1]));
        });
        if (grp) {
          const rel = normalizeSlashes(grp.overviewRelPath);
          return { ok: true, relPaths: [rel], primaryRelPath: rel };
        }
      }
    }
    return { ok: true, relPaths: [] };
  }
  if (target.startsWith("shot:")) {
    const rawId = target.slice("shot:".length).trim();
    const shot = findMatchingShot(snapshot, rawId);
    if (shot) {
      const rels = [
        normalizeSlashes(shot.summaryRelPath),
        ...shot.storyboards.map((sb) => normalizeSlashes(sb.relPath)),
      ];
      return { ok: true, relPaths: [...new Set(rels)], primaryRelPath: rels[0] };
    }
    return { ok: true, relPaths: [] };
  }

  const checked = checkRel(target);
  if (!checked.ok) return checked;
  return { ok: true, relPaths: [checked.norm], primaryRelPath: checked.norm };
}

/* ------------------------------ 公开接口 1：原内容速览 ------------------------------ */

export async function peekReviewTarget(
  session: ProjectSession,
  query: {
    target?: string;
    proposalId?: string;
    path?: string;
    view?: ReviewPeekViewMode;
    batchRelPaths?: readonly string[];
    source?: CliProjectDataSource;
  },
): Promise<ReviewResult<ReviewPeekResult>> {
  const source = query.source ?? session.dataSource;
  if (source === null) {
    return { ok: false, error: { code: "project-not-open", message: "请先打开项目再查看原内容速览。" } };
  }
  const snapshot = source.snapshot;
  const projectRoot = snapshot.projectRoot;
  const canonicalRoot = await realpath(projectRoot).catch(() => path.resolve(projectRoot));

  if (query.view === "baseline") {
    const explicitPath = query.path?.trim();
    const rawTarget = query.target?.trim() || (explicitPath ? `rel:${explicitPath}` : "doc:core");
    if (/^[A-Za-z]:[\\/]/u.test(rawTarget) || rawTarget.startsWith("/") || hasParentTraversalSegment(rawTarget)) {
      return { ok: false, error: { code: "invalid-target", message: "不支持访问项目目录以外的路径。" } };
    }
    const candidates = await resolveBaselineCandidateRelPaths(
      projectRoot,
      snapshot,
      rawTarget,
      explicitPath,
      query.batchRelPaths,
    );
    if (!candidates.ok) {
      return { ok: false, error: { code: "invalid-target", message: candidates.message } };
    }

    const primaryRef = candidates.primaryRelPath ?? (rawTarget.startsWith("rel:") ? rawTarget.slice(4).trim() : rawTarget);
    const descriptor = friendlyTargetDescriptor(primaryRef, snapshot);
    const effectiveTargetKey = query.target?.trim() || descriptor.targetKey;
    const snapshots: Array<{ relPath: string; text: string }> = [];

    for (const rel of candidates.relPaths) {
      const snapText = await readBaselineSnapshotText(canonicalRoot, rel);
      if (snapText !== null) {
        snapshots.push({ relPath: rel, text: snapText });
      }
    }

    if (snapshots.length === 0) {
      let missingSummary = "本文件为本次新建，改前无原稿。";
      const baselineStatus = await readReviewBaselineStatus(canonicalRoot).catch(() => ({
        baselineStatus: "missing" as const,
      }));
      if (baselineStatus.baselineStatus === "missing") {
        missingSummary = "项目尚未建立对照原稿，无法查看改前原稿。";
      } else if (candidates.relPaths.length > 0) {
        try {
          const manifestPath = path.join(projectRoot, ...AVW_REVIEW_BASELINE_MANIFEST_REL_PATH.split("/"));
          const rawManifest = await readFile(manifestPath, "utf8");
          const parsedManifest = JSON.parse(rawManifest) as { files?: Record<string, unknown> };
          const filesMap =
            parsedManifest && typeof parsedManifest.files === "object" && parsedManifest.files !== null
              ? parsedManifest.files
              : {};
          const knownLower = new Set(Object.keys(filesMap).map((key) => normalizeSlashes(key).toLowerCase()));
          if (candidates.relPaths.some((rel) => knownLower.has(normalizeSlashes(rel).toLowerCase()))) {
            missingSummary = "该文稿的改前对照原稿基线快照缺失，无法展示改前原文。";
          }
        } catch {
          // 清单读取异常时保守回退
        }
      }
      return {
        ok: true,
        data: {
          targetKey: effectiveTargetKey,
          typeLabel: descriptor.typeLabel,
          title: descriptor.objectLabel,
          subtitle: descriptor.stepLabel,
          summary: missingSummary,
          stepLabel: descriptor.stepLabel,
          touchedHints: [],
          exists: false,
          view: "baseline",
          baselineMissing: true,
          content: "",
          relatedTargets: [],
          sections: [],
        },
      };
    }

    const sections: PeekSection[] = [];
    const contentChunks: string[] = [];
    const multiFile = snapshots.length > 1;
    for (const snap of snapshots) {
      const parsed = parseMarkdownSections(snap.text, [], snapshot);
      const fileLabel = sanitizeCreatorText(path.posix.basename(snap.relPath, ".md").replace(/^\d+_/u, ""), snapshot) || "改前原稿";
      if (parsed.kvRows.length > 0) {
        sections.push({
          kind: "kv",
          title: multiFile ? `${fileLabel} · 结构要点` : "结构化要点",
          rows: parsed.kvRows,
        });
      }
      sections.push({
        kind: "prose",
        title: multiFile ? `${fileLabel} · 改前原文` : "改前原稿",
        text: parsed.proseLines.map((l) => l.text).join("\n"),
        lines: parsed.proseLines,
      });
      contentChunks.push(sanitizeCreatorLines(snap.text, snapshot));
    }

    return {
      ok: true,
      data: {
        targetKey: effectiveTargetKey,
        typeLabel: descriptor.typeLabel,
        title: descriptor.objectLabel,
        subtitle: descriptor.stepLabel,
        summary: "改动前的对照原稿快照。",
        stepLabel: descriptor.stepLabel,
        touchedHints: [],
        exists: true,
        view: "baseline",
        baselineMissing: false,
        content: contentChunks.join("\n\n---\n\n"),
        relatedTargets: [],
        sections,
      },
    };
  }

  let proposal: ProposalRecord | null = null;
  const requestedProposalId = query.proposalId?.trim();
  if (requestedProposalId && session.proposalStore !== null) {
    if (requestedProposalId.includes("..") || requestedProposalId.includes("/") || requestedProposalId.includes("\\")) {
      return { ok: false, error: { code: "invalid-proposal-id", message: "提案编号格式不正确。" } };
    }
    proposal = await session.proposalStore.get(requestedProposalId);
  }

  const touchedRelPaths = new Set((proposal?.targets ?? []).map((t) => normalizeSlashes(t.relPath)));

  let target = query.target?.trim() ?? "";
  if (!target && query.path?.trim()) {
    target = `rel:${query.path.trim()}`;
  }
  if (!target) {
    if (proposal && proposal.targets.length > 0) {
      target = friendlyTargetDescriptor(proposal.targets[0]!.relPath, snapshot).targetKey;
    } else {
      target = "doc:core";
    }
  }

  // 安全检查：拒绝越权盘符/绝对路径或 .. 遍历
  if (/^[A-Za-z]:[\\/]/u.test(target) || target.startsWith("/") || hasParentTraversalSegment(target)) {
    return { ok: false, error: { code: "invalid-target", message: "不支持访问项目目录以外的路径。" } };
  }

  // U3-03：仅提取匹配当前速览 target 的 proposal.targets，消除跨文件同名字段误高亮
  let entityDocIndex: EntityDocIndexEntry[] | undefined;
  let cachedEntityDocs:
    | Array<{ doc: Step2SettingDocument; safeContent: string; parsed: ReturnType<typeof parseSettingDocument> }>
    | undefined;
  if (target.startsWith("entity:")) {
    const allSettingDocs = await listStep2SettingDocuments(projectRoot).catch((): Step2SettingDocument[] => []);
    cachedEntityDocs = [];
    entityDocIndex = [];
    for (const doc of allSettingDocs) {
      const safeContent = await readSafeProjectText(projectRoot, doc.relPath);
      if (safeContent === null) continue;
      const parsedDoc = parseSettingDocument(safeContent, doc.relPath);
      const entityIdsLower = new Set<string>();
      for (const item of parsedDoc.items) {
        if (item.id) entityIdsLower.add(item.id.toLowerCase());
        for (const child of item.children) {
          if (child.id) entityIdsLower.add(child.id.toLowerCase());
        }
      }
      cachedEntityDocs.push({ doc, safeContent, parsed: parsedDoc });
      entityDocIndex.push({
        relPathLower: normalizeSlashes(doc.relPath).toLowerCase(),
        entityDirLower: doc.entityDir.toLowerCase(),
        entityIdsLower,
      });
    }
  }
  const touchedHints = extractTouchedHints(proposal, snapshot, target, entityDocIndex);

  // doc:core
  if (target === "doc:core") {
    const relPath = snapshot.concept.kernel.relPath || path.posix.join(STEP_DIR_BY_NUMBER[1], STORY_KERNEL_FILE);
    const md = await readSafeProjectText(projectRoot, relPath);
    const parsed = parseMarkdownSections(md ?? (snapshot.logline ? `- 一句话梗概：${snapshot.logline}` : ""), touchedHints, snapshot);
    const relatedTargets = [
      { targetKey: "doc:script", label: "剧本正文", kindLabel: "概念策划" },
      { targetKey: "doc:characters", label: "角色设定", kindLabel: "核心设定" },
      ...snapshot.scenes.slice(0, 4).map((scn) => {
        const cleanOverview = scn.overviewName ? sanitizeCreatorText(scn.overviewName, snapshot) : "";
        return {
          targetKey: `scene:${scn.sceneId}`,
          label: cleanOverview ? `${friendlyNumLabel(scn.sceneId, "场")} · ${cleanOverview}` : friendlyNumLabel(scn.sceneId, "场"),
          kindLabel: "场次",
        };
      }),
    ];
    return {
      ok: true,
      data: {
        targetKey: "doc:core",
        typeLabel: "核心立意",
        title: "故事内核与立意",
        subtitle: "第 1 步 · 概念策划",
        summary: snapshot.logline ? sanitizeCreatorText(snapshot.logline, snapshot) : "项目故事主线、核心冲突与基调设定。",
        stepLabel: "概念策划",
        touchedHints,
        exists: md !== null || Boolean(snapshot.logline),
        relatedTargets,
        sections: [
          ...(parsed.kvRows.length > 0 ? [{ kind: "kv" as const, title: "核心要素", rows: parsed.kvRows }] : []),
          {
            kind: "prose" as const,
            title: "正文摘要",
            text: parsed.proseLines.map((l) => l.text).join("\n"),
            lines: parsed.proseLines,
          },
        ],
      },
    };
  }

  // doc:script
  if (target === "doc:script") {
    const relPath = snapshot.concept.script.relPath || path.posix.join(STEP_DIR_BY_NUMBER[1], SCRIPT_FILE);
    const md = await readSafeProjectText(projectRoot, relPath);
    const parsed = parseMarkdownSections(md ?? "", touchedHints, snapshot);
    const relatedTargets = [
      { targetKey: "doc:core", label: "故事内核与立意", kindLabel: "概念策划" },
      ...snapshot.scenes.slice(0, 4).map((scn) => {
        const cleanOverview = scn.overviewName ? sanitizeCreatorText(scn.overviewName, snapshot) : "";
        return {
          targetKey: `scene:${scn.sceneId}`,
          label: cleanOverview ? `${friendlyNumLabel(scn.sceneId, "场")} · ${cleanOverview}` : friendlyNumLabel(scn.sceneId, "场"),
          kindLabel: "场次",
        };
      }),
    ];
    return {
      ok: true,
      data: {
        targetKey: "doc:script",
        typeLabel: "剧本文稿",
        title: "剧本正文",
        subtitle: "第 1 步 · 概念策划",
        summary: md ? "当前磁盘保存的完整剧本原文。" : "当前项目尚未填写剧本正文。",
        stepLabel: "概念策划",
        touchedHints,
        exists: md !== null,
        relatedTargets,
        sections: [
          ...(parsed.kvRows.length > 0 ? [{ kind: "kv" as const, title: "剧场结构要点", rows: parsed.kvRows }] : []),
          {
            kind: "prose" as const,
            title: "原文对照",
            text: parsed.proseLines.map((l) => l.text).join("\n"),
            lines: parsed.proseLines,
          },
        ],
      },
    };
  }

  // doc:characters / doc:scenes（D64 按类别聚合 02_世界设定/<类别>/<对象名>/ 下的实体文档）
  if (target === "doc:characters" || target === "doc:scenes") {
    const isChar = target === "doc:characters";
    const category: TopLevelSettingKind = isChar ? "character" : "scene";
    const categoryLabel = SETTING_CATEGORY_LABEL[category];
    const allSettingDocs = await listStep2SettingDocuments(projectRoot).catch((): Step2SettingDocument[] => []);
    const categoryDocs = allSettingDocs.filter((doc) => doc.category === category);
    const allKvRows: Array<{ key: string; label: string; value: string; touched?: boolean }> = [];
    const proseSections: PeekSection[] = [];
    for (const doc of categoryDocs) {
      const safeContent = await readSafeProjectText(projectRoot, doc.relPath);
      if (safeContent === null) continue;
      const effectiveHints = proposal ? extractTouchedHints(proposal, snapshot, `rel:${doc.relPath}`) : touchedHints;
      const parsed = parseMarkdownSections(safeContent, effectiveHints, snapshot);
      const docTitle = doc.fileName.startsWith("00_")
        ? (sanitizeCreatorText(doc.entityDir, snapshot) || `${categoryLabel}设定`)
        : (sanitizeCreatorText(`${doc.entityDir} · ${path.posix.basename(doc.fileName, ".md")}`, snapshot) || `${categoryLabel}设定`);
      for (const row of parsed.kvRows) {
        allKvRows.push({ ...row, key: `${doc.relPath}-${row.key}` });
      }
      if (parsed.proseLines.length > 0) {
        proseSections.push({
          kind: "prose" as const,
          title: docTitle,
          text: parsed.proseLines.map((l) => l.text).join("\n"),
          lines: parsed.proseLines,
        });
      }
    }
    const exists = proseSections.length > 0 || categoryDocs.length > 0;
    return {
      ok: true,
      data: {
        targetKey: target,
        typeLabel: isChar ? "角色档案" : "场景档案",
        title: isChar ? "角色设定" : "场景设定",
        subtitle: "第 2 步 · 核心设定",
        summary: exists ? `当前已保存的${categoryLabel}设定档案（共 ${proseSections.length} 项）。` : `暂未建立${categoryLabel}设定档案。`,
        stepLabel: "核心设定",
        touchedHints,
        exists,
        relatedTargets: [
          ...categoryDocs.slice(0, 8).map((doc) => ({
            targetKey: `entity:${doc.entityDir}`,
            label: sanitizeCreatorText(doc.entityDir, snapshot) || doc.entityDir,
            kindLabel: `${categoryLabel}档案`,
          })),
          { targetKey: isChar ? "doc:scenes" : "doc:characters", label: isChar ? "场景设定" : "角色设定", kindLabel: "核心设定" },
          { targetKey: "doc:script", label: "剧本正文", kindLabel: "概念策划" },
        ],
        sections: [
          ...(allKvRows.length > 0 ? [{ kind: "kv" as const, title: "关键属性", rows: allKvRows }] : []),
          ...(proseSections.length > 0
            ? proseSections
            : [{ kind: "prose" as const, title: "设定全文", text: "", lines: [] }]),
        ],
      },
    };
  }

  // doc:publish（A1-14：逐文件分段展示 07_发布物料/*.md，不再合并后被 120 行截断隐藏 02–04 文件改动，并覆盖新增 .md）
  if (target === "doc:publish") {
    const view = await readProjectDocuments(snapshot, "publish").catch(() => ({ documents: [] }));
    const docsByRel = new Map<string, { relPath: string; content: string }>();
    for (const d of view.documents) {
      const norm = normalizeSlashes(d.relPath);
      if (norm.startsWith("07_") || norm.includes("发布")) {
        docsByRel.set(norm, { relPath: norm, content: d.content });
      }
    }
    const publishDirName = STEP_DIR_BY_NUMBER[7];
    const publishDirAbs = path.join(projectRoot, publishDirName);
    const diskEntries = await readdir(publishDirAbs, { withFileTypes: true }).catch(() => []);
    for (const entry of diskEntries) {
      if (!entry.isFile() || !entry.name.toLowerCase().endsWith(".md")) continue;
      const rel = path.posix.join(publishDirName, entry.name);
      if (docsByRel.has(rel)) continue;
      const md = await readSafeProjectText(projectRoot, rel);
      if (md !== null) {
        docsByRel.set(rel, { relPath: rel, content: md });
      }
    }
    const orderedNames = STEP7_FILES as readonly string[];
    const publishDocs = [...docsByRel.values()].sort((a, b) => {
      const aBase = path.posix.basename(a.relPath);
      const bBase = path.posix.basename(b.relPath);
      const ai = orderedNames.indexOf(aBase);
      const bi = orderedNames.indexOf(bBase);
      if (ai !== -1 || bi !== -1) {
        if (ai === -1) return 1;
        if (bi === -1) return -1;
        return ai - bi;
      }
      return a.relPath.localeCompare(b.relPath, "zh-CN");
    });

    const allKvRows: Array<{ key: string; label: string; value: string; touched?: boolean }> = [];
    const proseSections: PeekSection[] = [];
    for (const doc of publishDocs) {
      // 当绑定了具体 proposal 时严格按文件过滤高亮提示；当前文件未变更则保持空提示，避免跨 Step 7 文件误标黄。
      const effectiveHints = proposal ? extractTouchedHints(proposal, snapshot, `rel:${doc.relPath}`) : touchedHints;
      const parsed = parseMarkdownSections(doc.content, effectiveHints, snapshot);
      const baseTitle = sanitizeCreatorText(path.posix.basename(doc.relPath, ".md").replace(/^\d+_/u, ""), snapshot) || "发布文稿";
      for (const row of parsed.kvRows) {
        allKvRows.push({ ...row, key: `${path.posix.basename(doc.relPath)}-${row.key}` });
      }
      if (parsed.proseLines.length > 0) {
        proseSections.push({
          kind: "prose" as const,
          title: baseTitle,
          text: parsed.proseLines.map((l) => l.text).join("\n"),
          lines: parsed.proseLines,
        });
      }
    }

    return {
      ok: true,
      data: {
        targetKey: "doc:publish",
        typeLabel: "发布交付",
        title: "成片与发布文案",
        subtitle: "第 7 步 · 成片交付",
        summary: publishDocs.length > 0 ? "当前平台发布文案与导出准备概况。" : "暂未生成正式发布文稿，待粗剪完成或 AI 生成文案后可在此速览。",
        stepLabel: "成片交付",
        touchedHints,
        exists: publishDocs.length > 0,
        relatedTargets: [
          ...publishDocs.map((doc) => ({
            targetKey: `rel:${doc.relPath}`,
            label: sanitizeCreatorText(path.posix.basename(doc.relPath, ".md").replace(/^\d+_/u, ""), snapshot) || "发布文稿",
            kindLabel: "发布物料",
          })),
          { targetKey: "doc:core", label: "故事内核与立意", kindLabel: "概念策划" },
        ],
        sections: [
          ...(allKvRows.length > 0 ? [{ kind: "kv" as const, title: "发布要素", rows: allKvRows }] : []),
          ...(proseSections.length > 0
            ? proseSections
            : [{ kind: "prose" as const, title: "当前文案原文", text: "", lines: [] }]),
        ],
      },
    };
  }

  // entity:<nameOrId>（D64 跨四类单实体目录及状态/角度变体查找）
  if (target.startsWith("entity:")) {
    const queryEntity = target.slice("entity:".length).trim();
    const queryLower = queryEntity.toLowerCase();
    const parsedDocs = cachedEntityDocs ?? [];

    const parentRelatedTarget = (kind: TopLevelSettingKind): { targetKey: string; label: string; kindLabel: string } => {
      if (kind === "character") return { targetKey: "doc:characters", label: "查看全部角色设定", kindLabel: "核心设定" };
      if (kind === "scene") return { targetKey: "doc:scenes", label: "查看全部场景设定", kindLabel: "核心设定" };
      return { targetKey: `rel:${SETTING_OVERVIEW_REL_PATH}`, label: "查看世界设定总表", kindLabel: "核心设定" };
    };

    const buildEntityResult = (
      kind: TopLevelSettingKind,
      displayTitle: string,
      typeLabel: string,
      sectionMd: string,
      relatedTargets: Array<{ targetKey: string; label: string; kindLabel?: string }>,
    ): ReviewResult<ReviewPeekResult> => {
      const sectionParsed = parseMarkdownSections(sectionMd, touchedHints, snapshot);
      return {
        ok: true,
        data: {
          targetKey: target,
          typeLabel,
          title: sanitizeCreatorText(displayTitle, snapshot) || typeLabel,
          subtitle: "第 2 步 · 核心设定",
          summary: `来自${SETTING_CATEGORY_LABEL[kind]}档案的当前条目原文。`,
          stepLabel: "核心设定",
          touchedHints,
          exists: true,
          relatedTargets,
          sections: [
            ...(sectionParsed.kvRows.length > 0 ? [{ kind: "kv" as const, title: "属性详情", rows: sectionParsed.kvRows }] : []),
            {
              kind: "prose" as const,
              title: "条目正文",
              text: sectionParsed.proseLines.map((l) => l.text).join("\n"),
              lines: sectionParsed.proseLines,
            },
          ],
        },
      };
    };

    // 1) 精确 ID 匹配（主实体 / 状态 / 角度）
    for (const { doc, safeContent, parsed } of parsedDocs) {
      for (const item of parsed.items) {
        if (item.id && item.id.toLowerCase() === queryLower) {
          return buildEntityResult(
            item.kind,
            item.name,
            `${SETTING_CATEGORY_LABEL[item.kind]}设定`,
            safeContent,
            [parentRelatedTarget(item.kind)],
          );
        }
        const matchedChild = item.children.find((child) => child.id && child.id.toLowerCase() === queryLower);
        if (matchedChild) {
          const childKindLabel = matchedChild.kind === "angle" ? "场景角度" : "角色状态";
          return buildEntityResult(
            item.kind,
            `${item.name} · ${matchedChild.name}`,
            childKindLabel,
            matchedChild.raw,
            [
              { targetKey: `entity:${item.id || doc.entityDir}`, label: `查看主档案 · ${item.name}`, kindLabel: `${SETTING_CATEGORY_LABEL[item.kind]}设定` },
              parentRelatedTarget(item.kind),
            ],
          );
        }
      }
    }

    // 2) 精确名称/目录名匹配（主实体 / 状态 / 角度）
    for (const { doc, safeContent, parsed } of parsedDocs) {
      for (const item of parsed.items) {
        if (item.name.toLowerCase() === queryLower || doc.entityDir.toLowerCase() === queryLower) {
          return buildEntityResult(
            item.kind,
            item.name,
            `${SETTING_CATEGORY_LABEL[item.kind]}设定`,
            safeContent,
            [parentRelatedTarget(item.kind)],
          );
        }
        const matchedChild = item.children.find((child) => child.name.toLowerCase() === queryLower);
        if (matchedChild) {
          const childKindLabel = matchedChild.kind === "angle" ? "场景角度" : "角色状态";
          return buildEntityResult(
            item.kind,
            `${item.name} · ${matchedChild.name}`,
            childKindLabel,
            matchedChild.raw,
            [
              { targetKey: `entity:${item.id || doc.entityDir}`, label: `查看主档案 · ${item.name}`, kindLabel: `${SETTING_CATEGORY_LABEL[item.kind]}设定` },
              parentRelatedTarget(item.kind),
            ],
          );
        }
      }
    }

    // 3) 模糊名称/标题匹配
    for (const { doc, safeContent, parsed } of parsedDocs) {
      for (const item of parsed.items) {
        if (item.name.toLowerCase().includes(queryLower) || doc.entityDir.toLowerCase().includes(queryLower)) {
          return buildEntityResult(
            item.kind,
            item.name,
            `${SETTING_CATEGORY_LABEL[item.kind]}设定`,
            safeContent,
            [parentRelatedTarget(item.kind)],
          );
        }
        const matchedChild = item.children.find((child) => child.name.toLowerCase().includes(queryLower));
        if (matchedChild) {
          const childKindLabel = matchedChild.kind === "angle" ? "场景角度" : "角色状态";
          return buildEntityResult(
            item.kind,
            `${item.name} · ${matchedChild.name}`,
            childKindLabel,
            matchedChild.raw,
            [
              { targetKey: `entity:${item.id || doc.entityDir}`, label: `查看主档案 · ${item.name}`, kindLabel: `${SETTING_CATEGORY_LABEL[item.kind]}设定` },
              parentRelatedTarget(item.kind),
            ],
          );
        }
      }
    }

    const fallbackParent = queryLower.startsWith("scn-") || queryLower.startsWith("ang-")
      ? { targetKey: "doc:scenes", label: "查看全部场景设定", kindLabel: "核心设定" }
      : queryLower.startsWith("prop-") || queryLower.startsWith("sty-")
        ? { targetKey: `rel:${SETTING_OVERVIEW_REL_PATH}`, label: "查看世界设定总表", kindLabel: "核心设定" }
        : { targetKey: "doc:characters", label: "查看全部角色设定", kindLabel: "核心设定" };
    return {
      ok: true,
      data: {
        targetKey: target,
        typeLabel: queryLower.startsWith("scn-")
          ? "场景设定"
          : queryLower.startsWith("ang-")
            ? "场景角度"
            : queryLower.startsWith("prop-")
              ? "道具设定"
              : queryLower.startsWith("sty-")
                ? "风格设定"
                : queryLower.startsWith("sta-")
                  ? "角色状态"
                  : "设定档案",
        title: sanitizeCreatorText(queryEntity, snapshot) || "未找到设定",
        subtitle: "第 2 步 · 核心设定",
        summary: "磁盘暂未找到对应的设定档案（可能已被移除或编号尚未入库）。",
        stepLabel: "核心设定",
        touchedHints,
        exists: false,
        relatedTargets: [fallbackParent],
        sections: [{ kind: "prose", title: "内容状态", text: "未在当前设定库中找到对应条目。", lines: [] }],
      },
    };
  }

  // scene:<id>
  if (target.startsWith("scene:")) {
    const rawSceneId = target.slice("scene:".length).trim();
    const scene =
      snapshot.scenes.find((s) => s.sceneId.toLowerCase() === rawSceneId.toLowerCase()) ??
      snapshot.scenes.find((s) => {
        const m = rawSceneId.match(/(\d+)$/u);
        const sm = s.sceneId.match(/(\d+)$/u);
        return Boolean(m && sm && Number(m[1]) === Number(sm[1]));
      });
    if (!scene) {
      return {
        ok: true,
        data: {
          targetKey: `scene:${rawSceneId}`,
          typeLabel: "场次总览",
          title: friendlyNumLabel(rawSceneId, "场"),
          subtitle: "第 3 步 · 分镜拆解",
          summary: "磁盘暂未找到该场次（可能已被移除或尚未整理入内容树）。",
          stepLabel: "分镜拆解",
          touchedHints,
          exists: false,
          relatedTargets: [{ targetKey: "doc:script", label: "剧本正文", kindLabel: "上游文稿" }],
          sections: [{ kind: "prose", title: "内容状态", text: "该场次当前不存在或尚未完成内容树整理。", lines: [] }],
        },
      };
    }
    const md = await readSafeProjectText(projectRoot, scene.overviewRelPath);
    const parsed = parseMarkdownSections(md ?? "", touchedHints, snapshot);
    const childShots = scene.groups.flatMap((grp) =>
      grp.shots.map((gs) => {
        const shotObj = snapshot.shots.find((s) => s.shotId === gs.shotId);
        const cleanShotName = gs.displayName ? sanitizeCreatorText(gs.displayName, snapshot) : "";
        const shotLabel = cleanShotName
          ? `${friendlyNumLabel(gs.shotId, "镜")} · ${cleanShotName}`
          : friendlyNumLabel(gs.shotId, "镜");
        const cleanDuration = shotObj?.targetDuration ? sanitizeCreatorText(shotObj.targetDuration, snapshot) : "";
        const isTouched = Boolean(
          shotObj && (
            touchedRelPaths.has(normalizeSlashes(shotObj.summaryRelPath)) ||
            (shotObj.videoPromptFile && touchedRelPaths.has(normalizeSlashes(shotObj.videoPromptFile))) ||
            shotObj.imagePromptFiles.some((p) => touchedRelPaths.has(normalizeSlashes(p))) ||
            shotObj.storyboards.some((sb) => touchedRelPaths.has(normalizeSlashes(sb.relPath))) ||
            lineMatchesTouched(shotLabel, touchedHints)
          ),
        );
        return {
          targetKey: `shot:${gs.shotId}`,
          displayName: shotLabel,
          ...(cleanDuration ? { summary: `时长 ${cleanDuration}` } : {}),
          ...(isTouched ? { touched: true } : {}),
        };
      }),
    );
    const cleanSceneOverview = scene.overviewName ? sanitizeCreatorText(scene.overviewName, snapshot) : "";
    const sceneTitle = cleanSceneOverview ? `${friendlyNumLabel(scene.sceneId, "场")} · ${cleanSceneOverview}` : friendlyNumLabel(scene.sceneId, "场");
    return {
      ok: true,
      data: {
        targetKey: `scene:${scene.sceneId}`,
        typeLabel: "场次总览",
        title: sceneTitle,
        subtitle: "第 3 步 · 分镜拆解",
        summary: `包含 ${childShots.length} 个镜头的当前场次总览。`,
        stepLabel: "分镜拆解",
        touchedHints,
        exists: true,
        relatedTargets: [
          { targetKey: "doc:script", label: "剧本正文", kindLabel: "上游文稿" },
          { targetKey: "doc:scenes", label: "场景设定", kindLabel: "核心设定" },
        ],
        sections: [
          ...(parsed.kvRows.length > 0 ? [{ kind: "kv" as const, title: "场次信息", rows: parsed.kvRows }] : []),
          ...(childShots.length > 0 ? [{ kind: "shots" as const, title: "下属镜头（点击跳转查看）", items: childShots }] : []),
          ...(parsed.proseLines.length > 0
            ? [{ kind: "prose" as const, title: "场次原文", text: parsed.proseLines.map((l) => l.text).join("\n"), lines: parsed.proseLines }]
            : []),
        ],
      },
    };
  }

  // group:<id>
  if (target.startsWith("group:")) {
    const rawGroupId = target.slice("group:".length).trim();
    const rawGrpNum = rawGroupId.match(/(\d+)$/u);
    let matchedScene: ProjectSnapshot["scenes"][number] | undefined;
    let matchedGrp: ProjectSnapshot["scenes"][number]["groups"][number] | undefined;
    for (const scene of snapshot.scenes) {
      const exact = scene.groups.find((g) => g.groupId.toLowerCase() === rawGroupId.toLowerCase());
      if (exact) {
        matchedScene = scene;
        matchedGrp = exact;
        break;
      }
    }
    if (!matchedGrp && rawGrpNum) {
      for (const scene of snapshot.scenes) {
        const byNum = scene.groups.find((g) => {
          const gm = g.groupId.match(/(\d+)$/u);
          return Boolean(gm && Number(gm[1]) === Number(rawGrpNum[1]));
        });
        if (byNum) {
          matchedScene = scene;
          matchedGrp = byNum;
          break;
        }
      }
    }
    if (matchedScene && matchedGrp) {
      const scene = matchedScene;
      const grp = matchedGrp;
      const md = await readSafeProjectText(projectRoot, grp.overviewRelPath);
      const parsed = parseMarkdownSections(md ?? "", touchedHints, snapshot);
      const cleanGrpOverview = grp.overviewName ? sanitizeCreatorText(grp.overviewName, snapshot) : "";
      const cleanParentSceneOverview = scene.overviewName ? sanitizeCreatorText(scene.overviewName, snapshot) : "";
      const grpTitle = cleanGrpOverview ? `${friendlyNumLabel(grp.groupId, "组")} · ${cleanGrpOverview}` : friendlyNumLabel(grp.groupId, "组");
      return {
        ok: true,
        data: {
          targetKey: `group:${grp.groupId}`,
          typeLabel: "镜头组总览",
          title: grpTitle,
          subtitle: cleanParentSceneOverview ? `${friendlyNumLabel(scene.sceneId, "场")} · ${cleanParentSceneOverview}` : "第 3 步 · 分镜拆解",
          stepLabel: "分镜拆解",
          touchedHints,
          exists: md !== null,
          relatedTargets: [{ targetKey: `scene:${scene.sceneId}`, label: cleanParentSceneOverview || "所属场次", kindLabel: "场次" }],
          sections: [
            ...(parsed.kvRows.length > 0 ? [{ kind: "kv" as const, title: "分组要点", rows: parsed.kvRows }] : []),
            {
              kind: "shots" as const,
              title: "组内镜头",
              items: grp.shots.map((s) => {
                const shotObj = snapshot.shots.find((item) => item.shotId === s.shotId);
                const cleanChildName = s.displayName ? sanitizeCreatorText(s.displayName, snapshot) : "";
                const shotLabel = cleanChildName ? `${friendlyNumLabel(s.shotId, "镜")} · ${cleanChildName}` : friendlyNumLabel(s.shotId, "镜");
                const isTouched = Boolean(
                  shotObj && (
                    touchedRelPaths.has(normalizeSlashes(shotObj.summaryRelPath)) ||
                    (shotObj.videoPromptFile && touchedRelPaths.has(normalizeSlashes(shotObj.videoPromptFile))) ||
                    shotObj.imagePromptFiles.some((p) => touchedRelPaths.has(normalizeSlashes(p))) ||
                    shotObj.storyboards.some((sb) => touchedRelPaths.has(normalizeSlashes(sb.relPath)))
                  ),
                );
                return {
                  targetKey: `shot:${s.shotId}`,
                  displayName: shotLabel,
                  ...(isTouched ? { touched: true } : {}),
                };
              }),
            },
            ...(parsed.proseLines.length > 0
              ? [{ kind: "prose" as const, title: "分组原文", text: parsed.proseLines.map((l) => l.text).join("\n"), lines: parsed.proseLines }]
              : []),
          ],
        },
      };
    }
    return {
      ok: true,
      data: {
        targetKey: `group:${rawGroupId}`,
        typeLabel: "镜头组总览",
        title: friendlyNumLabel(rawGroupId, "组"),
        subtitle: "第 3 步 · 分镜拆解",
        summary: "磁盘暂未找到该镜头组（可能已被移除或尚未整理入内容树）。",
        stepLabel: "分镜拆解",
        touchedHints,
        exists: false,
        relatedTargets: [{ targetKey: "doc:script", label: "剧本正文", kindLabel: "上游文稿" }],
        sections: [{ kind: "prose", title: "内容状态", text: "该镜头组当前不存在或尚未完成内容树整理。", lines: [] }],
      },
    };
  }

  // shot:<id>
  if (target.startsWith("shot:")) {
    const rawShotId = target.slice("shot:".length).trim();
    const shot = findMatchingShot(snapshot, rawShotId);
    if (!shot) {
      return {
        ok: true,
        data: {
          targetKey: `shot:${rawShotId}`,
          typeLabel: "镜头分镜",
          title: friendlyNumLabel(rawShotId, "镜"),
          subtitle: "分镜与提示词",
          summary: "磁盘暂未找到该镜头（可能已被移除或尚未整理入内容树）。",
          stepLabel: "分镜拆解",
          touchedHints,
          exists: false,
          relatedTargets: [{ targetKey: "doc:script", label: "剧本正文", kindLabel: "上游文稿" }],
          sections: [{ kind: "prose", title: "内容状态", text: "该镜头当前不存在或尚未完成内容树整理。", lines: [] }],
        },
      };
    }
    const [summaryMd, step4Sections, step5Sections] = await Promise.all([
      readSafeProjectText(projectRoot, shot.summaryRelPath),
      parseDispatchSheetSections(projectRoot, 4).catch(() => []),
      parseDispatchSheetSections(projectRoot, 5).catch(() => []),
    ]);
    const canonicalTargetShot = canonicalMediaObjectId(shot.shotId);
    const matchedStep4Sections = step4Sections.filter((sec) =>
      (sec.shotId && canonicalMediaObjectId(sec.shotId) === canonicalTargetShot)
      || shot.imagePromptFiles.some((p) => normalizeSlashes(p) === normalizeSlashes(sec.relPath)),
    );
    const matchedStep5Section = step5Sections.find((sec) =>
      (sec.shotId && canonicalMediaObjectId(sec.shotId) === canonicalTargetShot)
      || (shot.videoPromptFile !== null && normalizeSlashes(shot.videoPromptFile) === normalizeSlashes(sec.relPath)),
    );
    const parsed = parseMarkdownSections(summaryMd ?? "", touchedHints, snapshot);
    const cleanShotDisplayName = shot.displayName ? sanitizeCreatorText(shot.displayName, snapshot) : "";
    const shotLabel = cleanShotDisplayName
      ? `${friendlyNumLabel(shot.shotId, "镜")} · ${cleanShotDisplayName}`
      : friendlyNumLabel(shot.shotId, "镜");
    const cleanTargetDuration = shot.targetDuration ? sanitizeCreatorText(shot.targetDuration, snapshot) : "";

    const kvRows = [
      {
        key: "shot-name",
        label: "镜头名称",
        value: shotLabel,
        ...(lineMatchesTouched("镜头名称", touchedHints) || lineMatchesTouched(shotLabel, touchedHints) ? { touched: true } : {}),
      },
      ...(cleanTargetDuration
        ? [
            {
              key: "shot-duration",
              label: "目标时长",
              value: cleanTargetDuration,
              ...(lineMatchesTouched("目标时长", touchedHints) || lineMatchesTouched(cleanTargetDuration, touchedHints)
                ? { touched: true }
                : {}),
            },
          ]
        : []),
      ...(shot.referenceAssets.length > 0
        ? [
            {
              key: "shot-refs",
              label: "引用参考",
              value: shot.referenceAssets
                .map((r) => {
                  const kindLabel =
                    ({
                      "character-triview": "三视图",
                      "scene-image": "场景图",
                      "prop-image": "道具图",
                      "reference-image": "参考图",
                      "transition-frame": "衔接帧",
                      character: "人物",
                      scene: "场景",
                      prop: "道具",
                      style: "风格",
                    } as Record<string, string>)[r.kind] ?? "参考";
                  return sanitizeCreatorText(`${r.name}（${kindLabel}）`, snapshot);
                })
                .join("、"),
            },
          ]
        : []),
      ...parsed.kvRows.filter((row) => row.label !== "目标时长"),
    ];

    const sections: PeekSection[] = [{ kind: "kv", title: "镜头属性", rows: kvRows }];
    if (shot.storyboards.length > 0) {
      const sbText = shot.storyboards
        .map((sb) => sanitizeCreatorText(`第 ${sb.number} 段${sb.shotSize ? `（${sb.shotSize}）` : ""}：${sb.body}`, snapshot))
        .join("\n");
      sections.push({
        kind: "prose",
        title: "分镜画面与动作",
        text: sbText,
        lines: sbText.split("\n").map((line, i) => ({
          lineNumber: i + 1,
          text: line,
          ...(lineMatchesTouched(line, touchedHints) ? { touched: true } : {}),
        })),
      });
    }
    for (const imgSection of matchedStep4Sections) {
      if (!imgSection.content.trim()) continue;
      const cleanImgPrompt = sanitizeCreatorLines(imgSection.content, snapshot);
      const kfMatch = (imgSection.keyframeId ?? "").match(/(\d+[a-z]?)$/iu);
      const secTitle = kfMatch ? `关键帧 ${kfMatch[1]} 图片提示词` : "关键帧图片提示词";
      sections.push({
        kind: "prose",
        title: secTitle,
        text: cleanImgPrompt,
        lines: cleanImgPrompt.split("\n").slice(0, 60).map((line, i) => ({
          lineNumber: i + 1,
          text: line,
          ...(lineMatchesTouched(line, touchedHints) ? { touched: true } : {}),
        })),
      });
    }
    const videoPromptDisk = matchedStep5Section?.content?.trim() ? matchedStep5Section.content : null;
    const promptBody = videoPromptDisk ?? shot.assembledVideoPrompt;
    if (promptBody) {
      const cleanPrompt = sanitizeCreatorLines(promptBody, snapshot);
      sections.push({
        kind: "prose",
        title: "视频提示词正文",
        text: cleanPrompt,
        lines: cleanPrompt.split("\n").slice(0, 60).map((line, i) => ({
          lineNumber: i + 1,
          text: line,
          ...(lineMatchesTouched(line, touchedHints) ? { touched: true } : {}),
        })),
      });
    }
    const hasStep4Prompt = matchedStep4Sections.length > 0 || shot.imagePromptFiles.length > 0;
    // A1-14：即使 04/05 提示词已存在，也保留 00_镜头-*.md 中的手工块与正文（剔除自动生成汇总块防重复）
    if (summaryMd) {
      const summaryWithoutAuto =
        promptBody || hasStep4Prompt
          ? summaryMd.replace(/<!--\s*avw:auto:start\b[\s\S]*?<!--\s*avw:auto:end\b[^>]*-->/gu, "").trim()
          : summaryMd;
      const summaryManualParsed =
        summaryWithoutAuto === summaryMd
          ? parsed
          : parseMarkdownSections(summaryWithoutAuto, touchedHints, snapshot);
      if (summaryManualParsed.proseLines.length > 0) {
        sections.push({
          kind: "prose",
          title: promptBody || hasStep4Prompt ? "镜头说明与手工区块" : "镜头原文",
          text: summaryManualParsed.proseLines.map((l) => l.text).join("\n"),
          lines: summaryManualParsed.proseLines,
        });
      }
    } else if (!promptBody && parsed.proseLines.length > 0 && !hasStep4Prompt) {
      sections.push({
        kind: "prose",
        title: "镜头原文",
        text: parsed.proseLines.map((l) => l.text).join("\n"),
        lines: parsed.proseLines,
      });
    }

    return {
      ok: true,
      data: {
        targetKey: `shot:${shot.shotId}`,
        typeLabel: "镜头分镜",
        title: shotLabel,
        subtitle: shot.sceneId ? `${friendlyNumLabel(shot.sceneId, "场")} · 分镜与提示词` : "分镜与提示词",
        summary: `包含 ${shot.storyboards.length} 个分镜段落。`,
        stepLabel: "分镜拆解",
        touchedHints,
        exists: summaryMd !== null || shot.storyboards.length > 0 || hasStep4Prompt || videoPromptDisk !== null,
        relatedTargets: buildShotRelatedLinks(shot, snapshot),
        sections,
      },
    };
  }

  // rel:<relPath> 或直接相对路径
  const rawRelPath = target.startsWith("rel:") ? target.slice("rel:".length).trim() : target;
  const diskRelPath = stripHashAnchor(rawRelPath);
  if (normalizeSlashes(diskRelPath).toLowerCase() === ".cranefilm/shot-overrides.json") {
    return readControlledShotOverridesSummary(projectRoot, snapshot, touchedHints);
  }
  const readGuard = await validateSafeProjectReadPath(projectRoot, diskRelPath);
  if (!readGuard.ok && readGuard.blocked) {
    return { ok: false, error: { code: "invalid-target", message: "禁止查看隐藏目录、配置密钥或项目目录外的文件。" } };
  }
  const descriptor = friendlyTargetDescriptor(rawRelPath, snapshot);
  const normRawRelPath = normalizeSlashes(rawRelPath);
  // A1-14：显式请求具体 Step 7 文件（rel:07_发布物料/<file>.md）时直接读取单文件原文，不折叠回聚合 doc:publish
  const isExplicitStep7File = target.startsWith("rel:") && diskRelPath.startsWith("07_");
  if (!isExplicitStep7File && descriptor.targetKey !== `rel:${normRawRelPath}` && descriptor.targetKey !== `rel:${diskRelPath}`) {
    return peekReviewTarget(session, {
      target: descriptor.targetKey,
      ...(requestedProposalId ? { proposalId: requestedProposalId } : {}),
    });
  }

  const diskText = await readSafeProjectText(projectRoot, diskRelPath);
  if (diskText === null) {
    return {
      ok: true,
      data: {
        targetKey: `rel:${normalizeSlashes(rawRelPath)}`,
        typeLabel: descriptor.typeLabel,
        title: descriptor.objectLabel,
        subtitle: descriptor.stepLabel,
        summary: "磁盘暂未找到该文稿（可能为待新建文稿或已被移除）。",
        stepLabel: descriptor.stepLabel,
        touchedHints,
        exists: false,
        relatedTargets: [{ targetKey: "doc:core", label: "故事内核与立意", kindLabel: "概念策划" }],
        sections: [{ kind: "prose", title: "内容状态", text: "暂无可展示的磁盘正文。", lines: [] }],
      },
    };
  }

  const parsed = parseMarkdownSections(diskText, touchedHints, snapshot);
    const cleanKvRows = parsed.kvRows;
    return {
      ok: true,
      data: {
        targetKey: `rel:${normalizeSlashes(rawRelPath)}`,
        typeLabel: descriptor.typeLabel,
        title: descriptor.objectLabel,
        subtitle: descriptor.stepLabel,
        summary: "当前磁盘上保存的文稿原文。",
        stepLabel: descriptor.stepLabel,
        touchedHints,
        exists: true,
        relatedTargets: [
          { targetKey: "doc:core", label: "故事内核与立意", kindLabel: "概念策划" },
          { targetKey: "doc:script", label: "剧本正文", kindLabel: "概念策划" },
        ],
        sections: [
          ...(cleanKvRows.length > 0 ? [{ kind: "kv" as const, title: "结构化要点", rows: cleanKvRows }] : []),
          {
            kind: "prose" as const,
            title: "原文段落",
            text: parsed.proseLines.map((l) => l.text).join("\n"),
            lines: parsed.proseLines,
          },
        ],
      },
    };
}

/* ------------------------------ 公开接口 2：冲突按最新内容重算（Rebase） ------------------------------ */

function computeMinimalLineDelta(
  oldText: string,
  newText: string,
): { removedLines: string[]; addedLines: string[]; prefixLineCount: number; suffixLineCount: number } {
  const oldLines = oldText.replace(/\r\n/gu, "\n").split("\n");
  const newLines = newText.replace(/\r\n/gu, "\n").split("\n");
  let prefix = 0;
  while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < oldLines.length - prefix &&
    suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }
  return {
    removedLines: oldLines.slice(prefix, oldLines.length - suffix),
    addedLines: newLines.slice(prefix, newLines.length - suffix),
    prefixLineCount: prefix,
    suffixLineCount: suffix,
  };
}

function findUniqueLineBlock(diskLines: readonly string[], needleLines: readonly string[]): number | null {
  if (needleLines.length === 0) return null;
  const matches: number[] = [];
  for (let i = 0; i <= diskLines.length - needleLines.length; i += 1) {
    let same = true;
    for (let j = 0; j < needleLines.length; j += 1) {
      if (diskLines[i + j] !== needleLines[j]) {
        same = false;
        break;
      }
    }
    if (same) matches.push(i);
  }
  return matches.length === 1 ? matches[0]! : null;
}

function normalizeToEol(text: string, eol: "\r\n" | "\n"): string {
  return text.replace(/\r\n/gu, "\n").replace(/\n/gu, eol);
}

function refreshTargetEdits(
  prevEdits: ProposalTarget["edits"],
  anchorOldText: string,
  newText: string,
  diskEol: "\r\n" | "\n",
  alreadyApplied: boolean,
): ProposalTarget["edits"] {
  if (!prevEdits || prevEdits.length === 0) return undefined;
  if (alreadyApplied) {
    return prevEdits.map((e) => {
      const normalized = normalizeToEol(e.newText, diskEol);
      return { ...e, oldText: normalized, newText: normalized };
    });
  }
  const aligned = prevEdits.map((e) => ({
    ...e,
    oldText: normalizeToEol(e.oldText, diskEol),
    newText: normalizeToEol(e.newText, diskEol),
  }));
  const allMatchAnchor = aligned.every((e) => anchorOldText.includes(e.oldText));
  if (allMatchAnchor) return aligned;
  if (anchorOldText.length > 0) {
    return [{ oldText: anchorOldText, newText }];
  }
  return undefined;
}

function tryDeterministicReanchor(
  target: ProposalTarget,
  diskContent: string,
): {
  status: "reanchored" | "already-applied";
  anchorOldText: string;
  newText: string;
  edits?: ProposalTarget["edits"];
} | null {
  const diskEol: "\r\n" | "\n" = diskContent.includes("\r\n") ? "\r\n" : "\n";

  // 1) 若整段 oldText 仍唯一命中磁盘（文件只是其他无关处改动或换行符变化），同步原换行符并直接继承
  const oldNormalized = normalizeToEol(target.anchor.oldText, diskEol);
  const candPairs: Array<{ oldText: string; newText: string }> = [
    { oldText: target.anchor.oldText, newText: target.newText },
    { oldText: oldNormalized, newText: normalizeToEol(target.newText, diskEol) },
  ];
  for (const pair of candPairs) {
    const exactOld = locateAnchor(diskContent, pair.oldText, pair.newText, target.relPath, "edit");
    if (exactOld.ok) {
      return {
        status: "reanchored",
        anchorOldText: pair.oldText,
        newText: pair.newText,
        edits: refreshTargetEdits(target.edits, pair.oldText, pair.newText, diskEol, false),
      };
    }
  }

  // 2) 仅当 oldText（原形与磁盘换行形）均不在磁盘中、且建议改后的正文唯一命中磁盘时，才同步为已应用
  const oldAbsentFromDisk =
    target.anchor.oldText.length > 0 &&
    !diskContent.includes(target.anchor.oldText) &&
    !diskContent.includes(oldNormalized);
  if (oldAbsentFromDisk) {
    for (const candNew of [target.newText, normalizeToEol(target.newText, diskEol)]) {
      const alreadyNew = locateAnchor(diskContent, candNew, candNew, target.relPath, "edit");
      if (alreadyNew.ok) {
        return {
          status: "already-applied",
          anchorOldText: candNew,
          newText: candNew,
          edits: refreshTargetEdits(target.edits, candNew, candNew, diskEol, true),
        };
      }
    }
  }

  // 3) 若带精细 edits，使用原文件实际换行符调用差异引擎重构最小连续锚点区块
  if (target.edits && target.edits.length > 0) {
    const eolEdits = target.edits.map((e) => ({
      ...e,
      oldText: normalizeToEol(e.oldText, diskEol),
      newText: normalizeToEol(e.newText, diskEol),
    }));
    const enclosing = buildEnclosingSpanFromEdits(diskContent, eolEdits, target.relPath);
    if (enclosing.ok && locateAnchor(diskContent, enclosing.anchorOldText, enclosing.newText, target.relPath, "edit").ok) {
      return {
        status: "reanchored",
        anchorOldText: enclosing.anchorOldText,
        newText: enclosing.newText,
        edits: eolEdits,
      };
    }
  }

  // 4) 行级最小差重锚：若首尾行被其他文字替换导致整块 oldText 不匹配，但真正修改的子行集在最新文稿中仍唯一，且严格保留文件原换行符
  const normalizedDisk = diskContent.replace(/\r\n/gu, "\n");
  const diskLines = normalizedDisk.split("\n");
  const delta = computeMinimalLineDelta(target.anchor.oldText, target.newText);
  if (delta.removedLines.length > 0 && delta.removedLines.some((l) => l.trim().length > 0)) {
    const startLineIdx = findUniqueLineBlock(diskLines, delta.removedLines);
    if (startLineIdx !== null) {
      const ctxStart = Math.max(0, startLineIdx - 1);
      const ctxEnd = Math.min(diskLines.length, startLineIdx + delta.removedLines.length + 1);
      const newAnchorLines = diskLines.slice(ctxStart, ctxEnd);
      const newAnchorOldText = newAnchorLines.join(diskEol);
      const rebuiltLines = [
        ...diskLines.slice(ctxStart, startLineIdx),
        ...delta.addedLines,
        ...diskLines.slice(startLineIdx + delta.removedLines.length, ctxEnd),
      ];
      const candidateNewText = rebuiltLines.join(diskEol);
      if (locateAnchor(diskContent, newAnchorOldText, candidateNewText, target.relPath, "edit").ok) {
        return {
          status: "reanchored",
          anchorOldText: newAnchorOldText,
          newText: candidateNewText,
          edits: refreshTargetEdits(target.edits, newAnchorOldText, candidateNewText, diskEol, false),
        };
      }
    }
  }

  return null;
}

export async function rebaseProposal(
  session: ProjectSession,
  proposalId: string,
  options?: { targetRelPath?: string; customStrategy?: RebaseTargetStrategy },
): Promise<ReviewResult<RebaseProposalResult>> {
  if (session.writeMode === "readonly") {
    return {
      ok: false,
      error: {
        code: "write-mode-readonly",
        message: "当前处于只读保护模式，已禁止重算或改写提案基线。",
      },
    };
  }
  const store = session.proposalStore;
  const source = session.dataSource;
  if (store === null || source === null) {
    return { ok: false, error: { code: "not-open", message: "请先打开项目后再操作。" } };
  }

  const projectRoot = source.snapshot.projectRoot;
  const snapshot = source.snapshot;

  return withProjectWriteLock(projectRoot, async () => {
    const record = await store.get(proposalId);
    if (record === null) {
      return { ok: false, error: { code: "proposal-not-found", message: "未找到对应的修订提案。" } };
    }
    if (record.status !== "pending") {
      return {
        ok: false,
        error: { code: "proposal-not-pending", message: "仅待审中的提案支持按最新内容重算。" },
      };
    }

    const filterRelPath = options?.targetRelPath?.trim() ? normalizeRelPathKey(options.targetRelPath) : null;
    const outcomes: RebaseTargetOutcome[] = [];
    const nextTargets: ProposalTarget[] = [];
    let resolvedCount = 0;
    let conflictCount = 0;
    let mutatedAny = false;
    let matchedAnyTarget = false;
    let skippedHasUnresolvedIssue = false;

    for (const target of record.targets) {
      const desc = friendlyTargetDescriptor(target.relPath, snapshot);
      const targetKey = normalizeRelPathKey(target.relPath);
      if (filterRelPath !== null && targetKey !== filterRelPath) {
        const receiptFailed =
          record.writeResult?.files.some(
            (file) =>
              normalizeRelPathKey(file.relPath) === targetKey &&
              (file.status === "conflict" || file.status === "failed"),
          ) ?? false;
        const skippedDisk = await readSafeProjectText(projectRoot, target.relPath);
        const skippedDrifted =
          target.mode === "create"
            ? skippedDisk !== null
            : skippedDisk === null || sha256Of(skippedDisk) !== target.baselineSha256;
        if (receiptFailed || skippedDrifted) {
          skippedHasUnresolvedIssue = true;
        }
        nextTargets.push(target);
        continue;
      }
      matchedAnyTarget = true;

      if (target.mode === "create") {
        const disk = await readSafeProjectText(projectRoot, target.relPath);
        if (disk === null) {
          outcomes.push({
            relPath: target.relPath,
            displayLabel: desc.objectLabel,
            status: "unchanged",
            reason: "待新建文稿尚不存在，基线有效。",
          });
          nextTargets.push(target);
          continue;
        }
        if (disk.replace(/\r\n/gu, "\n") === target.newText.replace(/\r\n/gu, "\n")) {
          mutatedAny = true;
          resolvedCount += 1;
          outcomes.push({
            relPath: target.relPath,
            displayLabel: desc.objectLabel,
            status: "already-applied",
            reason: "最新磁盘已包含该新建文稿内容，已对齐基线。",
          });
          nextTargets.push(
            disk.length === 0
              ? {
                  ...target,
                  mode: "create",
                  newText: "",
                  anchor: { oldText: "" },
                  baselineSha256: sha256Of(disk),
                  confirmation: { confirmed: false, at: null },
                }
              : {
                  ...target,
                  mode: "edit",
                  newText: disk,
                  anchor: { oldText: disk },
                  baselineSha256: sha256Of(disk),
                  confirmation: { confirmed: false, at: null },
                },
          );
          continue;
        }
        conflictCount += 1;
        outcomes.push({
          relPath: target.relPath,
          displayLabel: desc.objectLabel,
          status: "manual-conflict",
          reason: `「${desc.objectLabel}」在磁盘上已被提前新建，请人工核对后决定是否覆盖或修改。`,
          conflictSummary: {
            diskExcerpt: sanitizeCreatorText(disk.slice(0, 180), snapshot),
            proposalExcerpt: sanitizeCreatorText(target.newText.slice(0, 180), snapshot),
          },
        });
        nextTargets.push(target);
        continue;
      }

      const disk = await readSafeProjectText(projectRoot, target.relPath);
      if (disk === null) {
        conflictCount += 1;
        outcomes.push({
          relPath: target.relPath,
          displayLabel: desc.objectLabel,
          status: "missing-file",
          reason: `「${desc.objectLabel}」对应原稿已不存在，无法按最新内容自动重算。`,
        });
        nextTargets.push(target);
        continue;
      }

      const diskSha256 = sha256Of(disk);
      if (diskSha256 === target.baselineSha256) {
        outcomes.push({
          relPath: target.relPath,
          displayLabel: desc.objectLabel,
          status: "unchanged",
          reason: "原文未发生变化，基线保持最新。",
        });
        nextTargets.push(target);
        continue;
      }

      // 优先尝试确定性安全重锚；仅当注入了自定义策略（如单元测试注入或后续接模型回调）且未命中确定性重锚时调用策略
      let reanchored = tryDeterministicReanchor(target, disk);
      let strategyFailReason: string | null = null;
      if (reanchored === null && options?.customStrategy) {
        const res = await options.customStrategy({ proposal: record, target, diskContent: disk });
        if (res && res.ok) {
          const diskEol: "\r\n" | "\n" = disk.includes("\r\n") ? "\r\n" : "\n";
          reanchored = {
            status: "reanchored",
            anchorOldText: res.anchorOldText,
            newText: res.newText,
            edits: refreshTargetEdits(target.edits, res.anchorOldText, res.newText, diskEol, false),
          };
        } else if (res && !res.ok) {
          strategyFailReason = res.reason;
        }
      }

      if (reanchored !== null) {
        mutatedAny = true;
        resolvedCount += 1;
        outcomes.push({
          relPath: target.relPath,
          displayLabel: desc.objectLabel,
          status: reanchored.status,
          reason:
            reanchored.status === "already-applied"
              ? `「${desc.objectLabel}」的最新磁盘原文已包含本条改动，已同步新基线。`
              : `「${desc.objectLabel}」已结合最新原文自动重算基线，请复核变更细节后采纳。`,
        });
        const { edits: _oldEdits, ...targetWithoutEdits } = target;
        nextTargets.push({
          ...targetWithoutEdits,
          anchor: { oldText: reanchored.anchorOldText },
          newText: reanchored.newText,
          ...(reanchored.edits !== undefined ? { edits: reanchored.edits } : {}),
          baselineSha256: diskSha256,
          confirmation: { confirmed: false, at: null },
        });
      } else {
        conflictCount += 1;
        outcomes.push({
          relPath: target.relPath,
          displayLabel: desc.objectLabel,
          status: "manual-conflict",
          reason:
            (strategyFailReason ? sanitizeCreatorText(strategyFailReason, snapshot) : "") ||
            `「${desc.objectLabel}」的同一段落已被最新文稿修改，系统保留您的最新原文，需要您人工确认或补充批注后重改。`,
          conflictSummary: {
            diskExcerpt: sanitizeCreatorText(disk.slice(0, 180), snapshot),
            proposalExcerpt: sanitizeCreatorText(target.newText.slice(0, 180), snapshot),
          },
        });
        nextTargets.push(target);
      }
    }

    const hasProposalConflict = conflictCount > 0 || skippedHasUnresolvedIssue;
    const canClearConflictOnly =
      record.writeResult?.status === "conflict" &&
      !hasProposalConflict &&
      (filterRelPath === null || matchedAnyTarget);

    if (mutatedAny || canClearConflictOnly) {
      const snapshotPath = path.join(
        proposalAttachmentRoot(projectRoot, record.id, record.status),
        proposalVersionsSubdirectory,
        `v${record.version}.proposal.json`,
      );
      await atomicWriteFile(snapshotPath, `${JSON.stringify(record, null, 2)}\n`, {
        allowedRoot: projectRoot,
      });

      const updated = await store.update(proposalId, (rec) => ({
        ...rec,
        version: rec.version + 1,
        selection: undefined,
        targets: nextTargets,
        writeResult: !hasProposalConflict ? null : rec.writeResult,
        flags: rec.flags.includes("rebased") ? rec.flags : [...rec.flags, "rebased"],
      }));

      const rebasedStatus: RebaseProposalResult["rebasedStatus"] = !hasProposalConflict
        ? "clean"
        : resolvedCount > 0
          ? "partial-conflict"
          : "manual-review-required";
      const summary = !hasProposalConflict
        ? `已按最新文稿完成基线重算（共对齐 ${resolvedCount} 处），冲突已消除，可复核后采纳。`
        : conflictCount > 0
          ? `已重算对齐 ${resolvedCount} 处，仍有 ${conflictCount} 处同一段冲突需要人工复核。`
          : `已重算对齐 ${resolvedCount} 处，其余未本次重算的目标文稿仍存在漂移或冲突，已保留原有冲突状态。`;
      return {
        ok: true,
        data: {
          id: updated.id,
          version: updated.version,
          rebasedStatus,
          summary,
          resolvedCount,
          conflictCount,
          targets: outcomes,
        },
      };
    }

    const rebasedStatus: RebaseProposalResult["rebasedStatus"] = hasProposalConflict
      ? "manual-review-required"
      : "already-up-to-date";
    return {
      ok: true,
      data: {
        id: record.id,
        version: record.version,
        rebasedStatus,
        summary:
          conflictCount > 0
            ? `有 ${conflictCount} 处内容与磁盘最新修改重叠同一段落，无法自动合入，请核对后补充意见重改或手动调整。`
            : skippedHasUnresolvedIssue
              ? "其余未本次重算的目标文稿仍存在漂移或冲突，已保留原有冲突状态，请完整重算或人工核对。"
              : "提案基线与当前最新文稿一致，无需重算。",
        resolvedCount: 0,
        conflictCount,
        targets: outcomes,
      },
    };
  });
}
