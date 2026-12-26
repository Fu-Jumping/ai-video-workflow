import { createHash } from "node:crypto";

import {
  CONTENT_ROOT_DIRECTORY,
  CONTENT_SHOT_OVERVIEW_FILE,
  CONTENT_STORYBOARD_OVERVIEW_FILE,
  SCENE_OVERVIEW_FILE,
  SETTING_OVERVIEW_REL_PATH,
  SHOT_GROUP_OVERVIEW_FILE,
  STEP4_PROMPT_SHEET_REL_PATH,
  STEP5_PROMPT_SHEET_REL_PATH
} from "./constants.js";
import {
  groupOverviewSkeleton,
  inspectAutoBlockDrift,
  readGeneratedFileHash,
  sceneOverviewSkeleton,
  shotOverviewSkeleton,
  storyboardOverviewSkeleton,
  stripGeneratedFileHash
} from "./content-assemble.js";
import {
  parseContentBlocks,
  sceneIdFromDirectory,
  shotGroupIdFromDirectory
} from "./content-tree.js";
import { step6EdlRelPath } from "./jianying-edl.js";

export type AutoSummaryTier = 1 | 2;

export interface AutoSummaryFileClassification {
  tier: AutoSummaryTier;
  label: string;
}

const TIER1_LABELS_BY_LOWER = new Map<string, string>([
  [SETTING_OVERVIEW_REL_PATH.toLowerCase(), "世界设定总表"],
  [STEP4_PROMPT_SHEET_REL_PATH.toLowerCase(), "图片发片提示词总单"],
  [STEP5_PROMPT_SHEET_REL_PATH.toLowerCase(), "视频发片提示词总单"],
  [step6EdlRelPath().toLowerCase(), "剪映后期剪辑清单"]
]);

const TIER2_ROOT_LABELS_BY_LOWER = new Map<string, string>([
  [`${CONTENT_ROOT_DIRECTORY}/${CONTENT_SHOT_OVERVIEW_FILE}`.toLowerCase(), "镜头总表"],
  [`${CONTENT_ROOT_DIRECTORY}/${CONTENT_STORYBOARD_OVERVIEW_FILE}`.toLowerCase(), "分镜总表"]
]);

const CONTENT_ROOT_LOWER = CONTENT_ROOT_DIRECTORY.toLowerCase();
const SCENE_OVERVIEW_LOWER = SCENE_OVERVIEW_FILE.toLowerCase();
const SHOT_GROUP_OVERVIEW_LOWER = SHOT_GROUP_OVERVIEW_FILE.toLowerCase();

function normalizeAutoSummaryRelPath(relPath: string): string {
  const withoutAnchor = relPath.includes("#") ? relPath.slice(0, relPath.indexOf("#")) : relPath;
  return withoutAnchor
    .trim()
    .replace(/\\/gu, "/")
    .replace(/\/+/gu, "/")
    .replace(/^\.\//u, "");
}

function normalizeLfNoBom(text: string): string {
  const withoutBom = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  return withoutBom.replace(/\r\n/gu, "\n").replace(/\r/gu, "\n");
}

function stripTrailingNewlines(text: string): string {
  return normalizeLfNoBom(text).replace(/\n+$/u, "");
}

function sha256Text(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

/**
 * 识别 `content assemble` 维护的自动汇总总单：
 * - Tier 1（4 份整文件总单）：`02_世界设定/00_设定总表.md`、`04_关键帧生成/00_图片发片提示词总单.md`、
 *   `05_视频生成/00_视频发片提示词总单.md`、`06_执行计划/03_剪映后期剪辑清单.md`。
 * - Tier 2（4 类目录级混合总表）：`03_分镜与镜头/00_镜头总表.md`、`03_分镜与镜头/01_分镜总表.md`、
 *   `03_分镜与镜头/场-星/00_场总览.md`、`03_分镜与镜头/场-星/镜头组-星/00_镜头组总览.md`。
 * - 硬红线：`00_镜头-*.md`、`分镜-*.md` 及更深层子目录文件绝不归入自动汇总总单（一律返回 `null`）。
 */
export function classifyAutoSummaryFile(relPath: string): AutoSummaryFileClassification | null {
  const norm = normalizeAutoSummaryRelPath(relPath);
  if (!norm) return null;
  const lower = norm.toLowerCase();

  const tier1Label = TIER1_LABELS_BY_LOWER.get(lower);
  if (tier1Label !== undefined) {
    return { tier: 1, label: tier1Label };
  }

  const tier2RootLabel = TIER2_ROOT_LABELS_BY_LOWER.get(lower);
  if (tier2RootLabel !== undefined) {
    return { tier: 2, label: tier2RootLabel };
  }

  const segments = norm.split("/").filter((seg) => seg.length > 0);
  if (segments.length === 3) {
    if (
      segments[0]!.toLowerCase() === CONTENT_ROOT_LOWER &&
      sceneIdFromDirectory(segments[1]!) !== null &&
      segments[2]!.toLowerCase() === SCENE_OVERVIEW_LOWER
    ) {
      return { tier: 2, label: "场次总览" };
    }
  } else if (segments.length === 4) {
    if (
      segments[0]!.toLowerCase() === CONTENT_ROOT_LOWER &&
      sceneIdFromDirectory(segments[1]!) !== null &&
      shotGroupIdFromDirectory(segments[2]!) !== null &&
      segments[3]!.toLowerCase() === SHOT_GROUP_OVERVIEW_LOWER
    ) {
      return { tier: 2, label: "镜头组总览" };
    }
  }

  return null;
}

export type ExtractManualTextResult =
  | { ok: true; manualText: string }
  | { ok: false; reason: string };

/**
 * 提取 Tier 2 混合总表中「自动区块之外」的全部人工手写正文（统一 LF 归一化），
 * 同时校验区块标记完整性与可选的自动区哈希一致性。
 */
export function extractManualTextOutsideAutoBlocks(
  rawText: string,
  relPath: string,
  options: { requireCleanAutoHash?: boolean } = {}
): ExtractManualTextResult {
  const norm = normalizeLfNoBom(rawText);
  const parsed = parseContentBlocks(norm, relPath);
  if (parsed.issues.length > 0) {
    return {
      ok: false,
      reason: parsed.issues.map((issue) => issue.message).join("；")
    };
  }
  const autoBlocks = parsed.blocks.filter((block) => block.kind === "auto");
  if (autoBlocks.length === 0) {
    return {
      ok: false,
      reason: `「${relPath}」缺少自动汇总区块标记，可能已被手工重写。`
    };
  }
  if (options.requireCleanAutoHash !== false) {
    for (const block of autoBlocks) {
      const drift = inspectAutoBlockDrift(block.body);
      if (drift !== "clean") {
        return {
          ok: false,
          reason:
            drift === "drifted"
              ? `「${relPath}」的自动区块「${block.name}」已被手工修改，已拒绝覆盖。`
              : `「${relPath}」的自动区块「${block.name}」缺少防篡改校验哈希，已拒绝覆盖。`
        };
      }
    }
  }

  const pieces: string[] = [];
  let cursor = 0;
  for (const block of autoBlocks) {
    pieces.push(norm.slice(cursor, block.start));
    pieces.push(`<<AVW_AUTO_BLOCK:${block.name}>>`);
    cursor = block.end;
  }
  pieces.push(norm.slice(cursor));
  return { ok: true, manualText: pieces.join("") };
}

const SHOT_OVERVIEW_REL_LOWER = `${CONTENT_ROOT_DIRECTORY}/${CONTENT_SHOT_OVERVIEW_FILE}`.toLowerCase();
const STORYBOARD_OVERVIEW_REL_LOWER = `${CONTENT_ROOT_DIRECTORY}/${CONTENT_STORYBOARD_OVERVIEW_FILE}`.toLowerCase();

function defaultTier2SkeletonForRelPath(relPath: string): string | null {
  const norm = normalizeAutoSummaryRelPath(relPath);
  const lower = norm.toLowerCase();
  if (lower === SHOT_OVERVIEW_REL_LOWER) {
    return shotOverviewSkeleton();
  }
  if (lower === STORYBOARD_OVERVIEW_REL_LOWER) {
    return storyboardOverviewSkeleton();
  }
  const segments = norm.split("/").filter((seg) => seg.length > 0);
  if (segments.length === 3 && segments[2]!.toLowerCase() === SCENE_OVERVIEW_LOWER) {
    const sceneId = sceneIdFromDirectory(segments[1]!);
    return sceneId ? sceneOverviewSkeleton(sceneId) : null;
  }
  if (segments.length === 4 && segments[3]!.toLowerCase() === SHOT_GROUP_OVERVIEW_LOWER) {
    const groupId = shotGroupIdFromDirectory(segments[2]!);
    return groupId ? groupOverviewSkeleton(groupId) : null;
  }
  return null;
}

export type AutoSummarySafetyCheckResult =
  | { ok: true }
  | { ok: false; reason: string };

/**
 * 对单个 Tier 1 / Tier 2 自动汇总总单执行 fail-closed 安全核验：
 * - Tier 1：磁盘文件存在时，必须带有合法的 `<!-- avw:auto:hash=... -->` 且与正文哈希完全一致；
 * - Tier 2：磁盘文件存在时，必须 `parseContentBlocks` 无损坏 + `inspectAutoBlockDrift === "clean"`，
 *   且自动区块之外的人工手写正文（LF 归一化后）与基线快照逐字节一致；若无基线快照则仅当与官方默认骨架完全一致时放行。
 */
export function verifyAutoSummaryFileSafety(input: {
  relPath: string;
  tier: AutoSummaryTier;
  diskText: string | null;
  baselineText: string | null;
  hasBaselineEntry: boolean;
}): AutoSummarySafetyCheckResult {
  const { relPath, tier, diskText, baselineText, hasBaselineEntry } = input;

  if (tier === 1) {
    if (diskText === null) {
      if (!hasBaselineEntry) {
        return { ok: true };
      }
      if (baselineText === null) {
        return {
          ok: false,
          reason: `「${relPath}」文件已缺失且改前基线快照缺失，无法确认原稿是否包含手工修改，请使用撤销恢复原稿而非自动重拼。`
        };
      }
      const baselineRecorded = readGeneratedFileHash(baselineText);
      if (baselineRecorded === null) {
        return {
          ok: false,
          reason: `「${relPath}」文件已缺失且改前基线缺少自动生成哈希标记，疑似包含手工修改，请使用撤销恢复原稿而非自动重拼。`
        };
      }
      const baselineStripped = stripTrailingNewlines(stripGeneratedFileHash(baselineText));
      if (sha256Text(baselineStripped) !== baselineRecorded) {
        return {
          ok: false,
          reason: `「${relPath}」文件已缺失且改前基线正文哈希校验失败，疑似包含手工修改，请使用撤销恢复原稿而非自动重拼。`
        };
      }
      return { ok: true };
    }
    const recorded = readGeneratedFileHash(diskText);
    if (recorded === null) {
      return {
        ok: false,
        reason: `「${relPath}」缺少自动生成哈希标记，疑似被手工修改，已拒绝覆盖。`
      };
    }
    const stripped = stripTrailingNewlines(stripGeneratedFileHash(diskText));
    if (sha256Text(stripped) !== recorded) {
      return {
        ok: false,
        reason: `「${relPath}」自动生成正文校验失败（生成后被手工修改），已拒绝覆盖。`
      };
    }
    return { ok: true };
  }

  // Tier 2 混合总表
  if (diskText === null) {
    if (!hasBaselineEntry) {
      return { ok: true };
    }
    if (baselineText === null) {
      return {
        ok: false,
        reason: `「${relPath}」文件已缺失且改前基线快照缺失，无法确认是否包含人工手写内容，请使用撤销恢复原稿而非自动重拼。`
      };
    }
    const baselineManual = extractManualTextOutsideAutoBlocks(baselineText, relPath, {
      requireCleanAutoHash: false
    });
    const skeleton = defaultTier2SkeletonForRelPath(relPath);
    if (baselineManual.ok && skeleton !== null) {
      const skeletonManual = extractManualTextOutsideAutoBlocks(skeleton, relPath, {
        requireCleanAutoHash: false
      });
      if (skeletonManual.ok && baselineManual.manualText === skeletonManual.manualText) {
        return { ok: true };
      }
    }
    return {
      ok: false,
      reason: `「${relPath}」文件已缺失且基线包含人工手写内容，请使用撤销恢复原稿而非自动重拼。`
    };
  }

  const diskManual = extractManualTextOutsideAutoBlocks(diskText, relPath, {
    requireCleanAutoHash: true
  });
  if (!diskManual.ok) {
    return { ok: false, reason: diskManual.reason };
  }

  if (baselineText !== null) {
    const baselineManual = extractManualTextOutsideAutoBlocks(baselineText, relPath, {
      requireCleanAutoHash: false
    });
    if (!baselineManual.ok) {
      return {
        ok: false,
        reason: `「${relPath}」的改前基线快照区块标记受损，为防覆盖人工手写区已拒绝重拼。`
      };
    }
    if (diskManual.manualText !== baselineManual.manualText) {
      return {
        ok: false,
        reason: `「${relPath}」的人工手写区相对改前基线已被修改，已拒绝自动重拼以保护手写内容。`
      };
    }
    return { ok: true };
  }

  if (hasBaselineEntry) {
    return {
      ok: false,
      reason: `「${relPath}」缺少改前基线快照，无法确认人工手写区是否被改过，已拒绝重拼。`
    };
  }

  // 无基线的新增 Tier 2 文件：仅当人工区与官方默认骨架完全一致时放行，否则 fail-closed 保护手写内容
  const skeleton = defaultTier2SkeletonForRelPath(relPath);
  if (skeleton !== null) {
    const skeletonManual = extractManualTextOutsideAutoBlocks(skeleton, relPath, {
      requireCleanAutoHash: false
    });
    if (skeletonManual.ok && diskManual.manualText === skeletonManual.manualText) {
      return { ok: true };
    }
  }
  return {
    ok: false,
    reason: `「${relPath}」为新建目录总表且包含非默认人工内容（无基线对照），已拒绝自动重拼。`
  };
}
