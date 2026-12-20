import fs from "fs-extra";
import path from "node:path";
import {
  DEFAULT_LIBTV_IMAGE_MODEL,
  DEFAULT_LIBTV_VIDEO_MODEL,
  SETTING_OVERVIEW_FILE,
  SETTING_OVERVIEW_REL_PATH,
  TRANSITION_FRAMES_DIR,
  effectiveKeyframeMode
} from "../constants.js";
import { buildContentTree, unwrapFencedBlock, type ContentTreeStoryboard } from "../content-tree.js";
import {
  buildCanvasExecutionCard,
  loadMaterialIndex,
  shotKeyframeIds,
  shotReferenceAssets
} from "../content-assemble.js";
import { mediaIdentityCanonicalKey, parseMediaFileName } from "../media-records.js";
import {
  declaredReferenceAssetTokens,
  extractBoundReferenceAssetsWithEntityRefs,
  extractDeclaredTokenFileLinks,
  extractReferenceAssets,
  type ReferenceAssetKind,
  type ReferenceAssetToken
} from "../reference-assets.js";
import { listStep2SettingDocuments } from "../setting-models.js";
import { readProjectConfig } from "../project-config.js";
import { resolveLegacyVideoModelKey } from "./model-catalog.js";
import type { KeyframeMode } from "../types.js";
import type { LibTvAssetKind, LibTvAssetRef, LibTvKeyframeRef, LibTvVideoRef } from "./types.js";

/**
 * 统一判断单个镜头在生成/校验视频前是否必须具备已审通过的关键帧（D63）：
 * - 单镜存在计划关键帧时（含 skip 模式单镜补帧），必须审核通过；
 * - 否则仅在旧的非内容树 all 模式下要求；内容树 all / on_demand / skip 的 0 帧镜头均放行。
 */
export function shotRequiresApprovedKeyframe(
  shotHasPlannedKeyframes: boolean,
  keyframeMode: KeyframeMode,
  contentTreeMode: boolean
): boolean {
  if (shotHasPlannedKeyframes) {
    return true;
  }
  return keyframeMode === "all" && !contentTreeMode;
}

function toLibTvAssetKind(kind: ReferenceAssetKind): LibTvAssetKind {
  if (kind === "character-triview" || kind === "scene-image" || kind === "prop-image" || kind === "transition-frame") {
    return kind;
  }
  return "scene-image";
}

const ANCHOR_DIRS = [
  (root: string) => path.join(root, "assets", "anchors"),
  (root: string) => path.join(root, "_assets", "anchors")
];

const IMAGE_EXTENSIONS = [".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp"];

function findByToken(root: string, token: string, kind: LibTvAssetRef["kind"]): string | undefined {
  const safeName = token.replace(/^@/, "").replace(/[\/:*?"<>|]/g, "_");
  const subDir =
    kind === "character-triview"
      ? "characters"
      : kind === "scene-image"
        ? "scenes"
        : kind === "transition-frame"
          ? "transitions"
          : "props";
  for (const anchorRoot of ANCHOR_DIRS) {
    const base = anchorRoot(root);
    for (const ext of IMAGE_EXTENSIONS) {
      const candidate = path.join(base, subDir, `${safeName}${ext}`);
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    }
  }
  if (kind === "transition-frame") {
    const transitionDir = path.join(root, ...TRANSITION_FRAMES_DIR.split("/"));
    if (fs.existsSync(transitionDir)) {
      for (const ext of IMAGE_EXTENSIONS) {
        const direct = path.join(transitionDir, `${safeName}${ext}`);
        if (fs.existsSync(direct)) {
          return direct;
        }
      }
      const baseName = safeName.endsWith("衔接帧") ? safeName.slice(0, -3).replace(/_+$/u, "") : safeName;
      const entries = fs.readdirSync(transitionDir).sort();
      for (let idx = entries.length - 1; idx >= 0; idx -= 1) {
        const entry = entries[idx]!;
        const ext = path.extname(entry).toLowerCase();
        if (!IMAGE_EXTENSIONS.includes(ext)) continue;
        const parsed = parseMediaFileName(entry);
        if (parsed && parsed.objectId === baseName && (!parsed.purpose || parsed.purpose.endsWith("衔接帧"))) {
          return path.join(transitionDir, entry);
        }
      }
    }
  }
  return undefined;
}

const DEFAULT_IMAGE_MODEL_MAP: Record<string, string> = {
  midjourney: "mj-v8.2",
  "gpt-image-2": DEFAULT_LIBTV_IMAGE_MODEL,
  openai: DEFAULT_LIBTV_IMAGE_MODEL
};

const DEFAULT_VIDEO_MODEL_MAP: Record<string, string> = {
  seedance: DEFAULT_LIBTV_VIDEO_MODEL,
  minimax: "MiniMax-Hailuo-H3",
  veo: "kling-v4",
  runway: "wanx3.0",
  luma: "vidu-q4"
};

export async function resolveLibtvImageModel(projectRoot: string): Promise<string | undefined> {
  const { config } = await readProjectConfig(projectRoot);
  if (config?.libtv?.image_model) return config.libtv.image_model;
  const platform = config?.platforms.image.default;
  return platform ? (DEFAULT_IMAGE_MODEL_MAP[platform] ?? DEFAULT_LIBTV_IMAGE_MODEL) : undefined;
}

export async function resolveLibtvVideoModel(projectRoot: string): Promise<string | undefined> {
  const { config } = await readProjectConfig(projectRoot);
  if (config?.libtv?.video_model) return resolveLegacyVideoModelKey(config.libtv.video_model);
  const platform = config?.platforms.video.default;
  return platform ? (DEFAULT_VIDEO_MODEL_MAP[platform] ?? DEFAULT_LIBTV_VIDEO_MODEL) : undefined;
}

function normalizeAssetMatchKey(value: string): string {
  return value.replace(/^@/u, "").replace(/[_\-\s]+/gu, "").toLowerCase();
}

function stripMediaVersionSuffix(stem: string): string {
  return stem.replace(/_v\d{1,4}_c\d{1,3}$/iu, "");
}

function pickLatestIfUnambiguous(entityFolder: string, candidates: string[]): string | undefined {
  if (candidates.length === 0) return undefined;
  const groups = new Set(
    candidates.map((file) =>
      normalizeAssetMatchKey(stripMediaVersionSuffix(path.basename(file, path.extname(file))))
    )
  );
  if (groups.size !== 1) return undefined;
  const sorted = [...candidates].sort();
  return path.join(entityFolder, sorted[sorted.length - 1]!);
}

function purposeLooksPrimary(purpose: string, kindSuffix: string): boolean {
  const norm = normalizeAssetMatchKey(purpose);
  if (!norm) return true;
  if (kindSuffix && norm.includes(normalizeAssetMatchKey(kindSuffix))) return true;
  return /^(?:主图|基础|定妆|默认|全景|正面|常规|标准)(?:三视图|场景图|道具图|风格图)?$/u.test(norm);
}

function findEntityFolderImage(
  projectRoot: string,
  docRelPath: string,
  token: ReferenceAssetToken
): string | undefined {
  const segments = docRelPath.replace(/\\/gu, "/").split("/");
  // 仅在 02_世界设定/<类别>/<对象名>/<文件>.md 的实体目录下扫描同层图片。
  if (segments.length < 4) return undefined;
  const entityFolder = path.dirname(path.join(projectRoot, ...segments));
  if (!fs.existsSync(entityFolder)) return undefined;
  const images = fs
    .readdirSync(entityFolder, { withFileTypes: true })
    .filter((entry) => entry.isFile() && IMAGE_EXTENSIONS.includes(path.extname(entry.name).toLowerCase()))
    .map((entry) => entry.name)
    .sort();
  if (images.length === 0) return undefined;

  const safeTokenName = token.token.replace(/^@/u, "").replace(/[\/:*?"<>|]/g, "_");
  const fullTokenKey = normalizeAssetMatchKey(safeTokenName);
  const nameKey = normalizeAssetMatchKey(token.name);
  const kindSuffix =
    token.kind === "character-triview"
      ? "三视图"
      : token.kind === "scene-image"
        ? "场景图"
        : token.kind === "prop-image"
          ? "道具图"
          : token.kind === "style-image"
            ? "风格图"
            : "";
  const underscoreIndex = token.name.indexOf("_");
  const variantPart = underscoreIndex >= 0 ? token.name.slice(underscoreIndex + 1).trim() : "";
  const variantKey = variantPart ? normalizeAssetMatchKey(variantPart) : "";

  // 1) 精确主干匹配（去掉版本号后缀）。
  const exactMatches = images.filter((file) => {
    const stemBase = stripMediaVersionSuffix(path.basename(file, path.extname(file)));
    const stemKey = normalizeAssetMatchKey(stemBase);
    return stemKey === fullTokenKey || stemKey === nameKey;
  });
  const exactPicked = pickLatestIfUnambiguous(entityFolder, exactMatches);
  if (exactPicked) return exactPicked;

  // 2) 结构化媒体文件名匹配（对象名 + 用途/变体）。
  const structuredMatches = images.filter((file) => {
    const parsed = parseMediaFileName(file);
    if (!parsed) return false;
    const objKey = normalizeAssetMatchKey(parsed.objectId);
    const purpose = parsed.purpose ?? "";
    const purposeKey = normalizeAssetMatchKey(purpose);
    if (variantKey) {
      return (objKey === nameKey || objKey === normalizeAssetMatchKey(token.name.slice(0, underscoreIndex))) &&
        purposeKey.includes(variantKey);
    }
    return objKey === nameKey && purposeLooksPrimary(purpose, kindSuffix);
  });
  const structuredPicked = pickLatestIfUnambiguous(entityFolder, structuredMatches);
  if (structuredPicked) return structuredPicked;

  // 3) 变体标记：只允许包含对应变体关键词且唯一的候选，宁可缺失也不误选别的变体。
  if (variantKey) {
    const variantMatches = images.filter((file) => {
      const stemBase = stripMediaVersionSuffix(path.basename(file, path.extname(file)));
      return normalizeAssetMatchKey(stemBase).includes(variantKey);
    });
    return pickLatestIfUnambiguous(entityFolder, variantMatches);
  }

  // 4) 基础标记：单图且未标为其他变体时可直接采用；多图仅在主图/类型词唯一命中时采用。
  if (images.length === 1) {
    const onlyFile = images[0]!;
    const parsed = parseMediaFileName(onlyFile);
    if (!parsed || purposeLooksPrimary(parsed.purpose ?? "", kindSuffix)) {
      return path.join(entityFolder, onlyFile);
    }
    return undefined;
  }

  const primaryMatches = images.filter((file) => {
    const stemBase = stripMediaVersionSuffix(path.basename(file, path.extname(file)));
    const stemKey = normalizeAssetMatchKey(stemBase);
    if (kindSuffix && stemKey.includes(normalizeAssetMatchKey(kindSuffix))) return true;
    return /(?:主图|基础|定妆|默认|全景)/u.test(stemBase);
  });
  return pickLatestIfUnambiguous(entityFolder, primaryMatches);
}

interface ShotOverrideKeyframe {
  id?: string;
  manualPrompt?: string;
  model?: string;
  params?: Record<string, unknown>;
}

interface ShotOverrideVideo {
  manualPrompt?: string;
  model?: string;
  params?: Record<string, unknown>;
}

interface ShotOverrideEntry {
  skipKeyframes?: boolean;
  deletedKeyframeIds?: string[];
  keyframes?: ShotOverrideKeyframe[];
  video?: ShotOverrideVideo;
}

async function readOptionalShotOverrides(projectRoot: string): Promise<Record<string, ShotOverrideEntry>> {
  const overridesPath = path.join(projectRoot, ".avw", "shot-overrides.json");
  if (!(await fs.pathExists(overridesPath))) {
    return {};
  }
  try {
    const raw = JSON.parse(await fs.readFile(overridesPath, "utf8")) as unknown;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    const shots = (raw as { shots?: unknown }).shots;
    if (!shots || typeof shots !== "object" || Array.isArray(shots)) return {};
    return shots as Record<string, ShotOverrideEntry>;
  } catch {
    return {};
  }
}

export async function discoverAnchorAssets(projectRoot: string): Promise<LibTvAssetRef[]> {
  const refsByToken = new Map<string, LibTvAssetRef>();
  const registerRef = (ref: LibTvAssetRef): void => {
    const existing = refsByToken.get(ref.token);
    if (!existing) {
      refsByToken.set(ref.token, ref);
      return;
    }
    if (!existing.localPath && ref.localPath) {
      existing.localPath = ref.localPath;
    }
  };

  const settingDocs = await listStep2SettingDocuments(projectRoot);
  for (const doc of settingDocs) {
    const normalizedRel = doc.relPath.replace(/\\/gu, "/");
    if (normalizedRel === SETTING_OVERVIEW_REL_PATH || doc.fileName === SETTING_OVERVIEW_FILE) {
      continue;
    }
    const linkedFiles = extractDeclaredTokenFileLinks(doc.content, normalizedRel);
    for (const token of declaredReferenceAssetTokens(doc.content, { relPath: normalizedRel })) {
      const libtvKind = toLibTvAssetKind(token.kind);
      let localPath = findByToken(projectRoot, token.token, libtvKind);
      if (!localPath) {
        const mediaRel = linkedFiles.get(token.token);
        if (mediaRel) {
          const candidate = path.join(projectRoot, ...mediaRel.split("/"));
          if (fs.existsSync(candidate)) {
            localPath = candidate;
          }
        }
      }
      if (!localPath) {
        localPath = findEntityFolderImage(projectRoot, normalizedRel, token);
      }
      registerRef({
        token: token.token,
        name: token.name,
        kind: libtvKind,
        localPath
      });
    }
  }

  const transitionDirPath = path.join(projectRoot, ...TRANSITION_FRAMES_DIR.split("/"));
  if (await fs.pathExists(transitionDirPath)) {
    const entries = (await fs.readdir(transitionDirPath, { withFileTypes: true }))
      .filter((entry) => entry.isFile())
      .map((entry) => entry.name)
      .sort();

    for (const file of entries.filter((name) => name.endsWith(".md"))) {
      const filePath = path.join(transitionDirPath, file);
      const content = await fs.readFile(filePath, "utf8");
      const rel = path.posix.join(TRANSITION_FRAMES_DIR, file);
      const linkedFiles = extractDeclaredTokenFileLinks(content, rel);
      const discovered = [
        ...declaredReferenceAssetTokens(content),
        ...extractReferenceAssets(content, { step: 5 }).filter((item) => item.kind === "transition-frame")
      ];
      for (const token of discovered) {
        const libtvKind = toLibTvAssetKind(token.kind);
        let localPath = findByToken(projectRoot, token.token, libtvKind);
        if (!localPath) {
          const mediaRel = linkedFiles.get(token.token);
          if (mediaRel) {
            const candidate = path.join(projectRoot, ...mediaRel.split("/"));
            if (fs.existsSync(candidate)) {
              localPath = candidate;
            }
          }
        }
        registerRef({
          token: token.token,
          name: token.name,
          kind: libtvKind,
          localPath
        });
      }
    }

    for (const imageFile of entries) {
      const ext = path.extname(imageFile).toLowerCase();
      if (!IMAGE_EXTENSIONS.includes(ext)) continue;
      const absPath = path.join(transitionDirPath, imageFile);
      const parsed = parseMediaFileName(imageFile);
      let name: string;
      if (parsed) {
        name = parsed.objectId;
      } else {
        const stem = path.basename(imageFile, path.extname(imageFile)).replace(/^@/u, "");
        name = stem.endsWith("衔接帧") ? stem.slice(0, -3).replace(/_+$/u, "") || stem : stem;
      }
      const token = `@${name}衔接帧`;
      registerRef({
        token,
        name,
        kind: "transition-frame",
        localPath: absPath
      });
    }
  }

  return [...refsByToken.values()].sort((a, b) => a.token.localeCompare(b.token, "zh-CN"));
}

function isPlaceholderKeyframePromptText(prompt: string | null | undefined): boolean {
  if (!prompt) return true;
  const trimmed = unwrapFencedBlock(prompt).trim();
  if (trimmed.length === 0) return true;
  return /^(?:（?本段关键帧(?:图片)?(?:可复制)?提示词尚未写）?|（?尚未写）?)$/u.test(trimmed);
}

function extractStoryboardReferenceAssets(storyboard: ContentTreeStoryboard): ReferenceAssetToken[] {
  const promptSources: string[] = [unwrapFencedBlock(storyboard.document.videoPromptSegment)];
  for (const keyframe of storyboard.document.keyframes) {
    if (!isPlaceholderKeyframePromptText(keyframe.prompt)) {
      promptSources.push(unwrapFencedBlock(keyframe.prompt));
    }
    if (!isPlaceholderKeyframePromptText(keyframe.copyablePrompt)) {
      promptSources.push(unwrapFencedBlock(keyframe.copyablePrompt));
    }
  }
  const directTokens = extractBoundReferenceAssetsWithEntityRefs(promptSources.join("\n\n"), {
    step: 4,
    excludeSections: true
  });
  if (directTokens.length > 0) return directTokens;
  return extractBoundReferenceAssetsWithEntityRefs(storyboard.document.bodySection, {
    step: 4,
    excludeSections: true
  });
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function keyframeNumberSuffix(keyframeId: string): string {
  return keyframeId.replace(/^keyframe-/u, "");
}

function isDeletedKeyframeSlot(shotId: string, token: string, deletedIds: ReadonlySet<string>): boolean {
  if (deletedIds.size === 0) return false;
  const shotPrefix = shotId.replace(/^shot-/u, "镜头-");
  for (const deletedId of deletedIds) {
    if (token === `${shotPrefix} 关键帧 ${keyframeNumberSuffix(deletedId)}`) {
      return true;
    }
  }
  return false;
}

export async function buildKeyframeRefs(projectRoot: string): Promise<LibTvKeyframeRef[]> {
  const [tree, overrides, defaultModelKey, configResult] = await Promise.all([
    buildContentTree(projectRoot),
    readOptionalShotOverrides(projectRoot),
    resolveLibtvImageModel(projectRoot),
    readProjectConfig(projectRoot)
  ]);
  const keyframeMode = effectiveKeyframeMode(configResult.config);
  const imageSettings = configResult.config?.libtv?.image_settings;
  const refs: LibTvKeyframeRef[] = [];

  for (const shot of tree.shots) {
    const shotOverride = overrides[shot.shotId];
    if (shotOverride?.skipKeyframes === true) continue;
    const deletedIds = new Set(
      Array.isArray(shotOverride?.deletedKeyframeIds)
        ? shotOverride.deletedKeyframeIds.filter((item): item is string => typeof item === "string")
        : []
    );
    const overrideKeyframes = new Map<string, ShotOverrideKeyframe>();
    if (Array.isArray(shotOverride?.keyframes)) {
      for (const item of shotOverride.keyframes) {
        if (item && typeof item.id === "string" && item.id.trim().length > 0) {
          overrideKeyframes.set(item.id.trim(), item);
        }
      }
    }

    const declaredCount = shot.storyboards.reduce(
      (sum, storyboard) =>
        sum + storyboard.document.keyframes.filter((kf) => !deletedIds.has(kf.id)).length,
      0
    );
    const addedCount = [...overrideKeyframes.keys()].filter(
      (id) => !deletedIds.has(id) && !shot.storyboards.some((sb) => sb.document.keyframes.some((kf) => kf.id === id))
    ).length;
    if (keyframeMode === "skip" && declaredCount === 0 && addedCount === 0) {
      continue;
    }

    const seenKeyframeIds = new Set<string>();
    for (const storyboard of shot.storyboards) {
      const fallbackTokens = extractStoryboardReferenceAssets(storyboard);
      for (const keyframe of storyboard.document.keyframes) {
        if (deletedIds.has(keyframe.id)) continue;
        seenKeyframeIds.add(keyframe.id);
        const kfOverride = overrideKeyframes.get(keyframe.id);
        const manualPrompt = typeof kfOverride?.manualPrompt === "string" ? kfOverride.manualPrompt.trim() : "";
        const prompt = manualPrompt || (keyframe.copyablePrompt ?? keyframe.prompt ?? "").trim();
        const tokens = manualPrompt
          ? extractBoundReferenceAssetsWithEntityRefs(manualPrompt, { step: 4, excludeSections: true })
          : fallbackTokens;
        refs.push({
          groupId: shot.groupId,
          shotId: shot.shotId,
          keyframeId: keyframe.id,
          sourcePath: storyboard.relPath,
          prompt,
          referenceTokens: tokens.map((token) => token.token),
          modelKey: typeof kfOverride?.model === "string" && kfOverride.model.trim() ? kfOverride.model.trim() : defaultModelKey,
          params: isPlainRecord(kfOverride?.params) ? kfOverride.params : imageSettings,
          status: "planned"
        });
      }
    }

    const fallbackShotTokens = shotReferenceAssets(shot);
    for (const [kfId, kfOverride] of overrideKeyframes.entries()) {
      if (seenKeyframeIds.has(kfId) || deletedIds.has(kfId)) continue;
      const manualPrompt = typeof kfOverride.manualPrompt === "string" ? kfOverride.manualPrompt.trim() : "";
      if (!manualPrompt) continue;
      const tokens = extractBoundReferenceAssetsWithEntityRefs(manualPrompt, { step: 4, excludeSections: true });
      refs.push({
        groupId: shot.groupId,
        shotId: shot.shotId,
        keyframeId: kfId,
        sourcePath: shot.relPath,
        prompt: manualPrompt,
        referenceTokens: (tokens.length > 0 ? tokens : fallbackShotTokens).map((token) => token.token),
        modelKey: typeof kfOverride.model === "string" && kfOverride.model.trim() ? kfOverride.model.trim() : defaultModelKey,
        params: isPlainRecord(kfOverride.params) ? kfOverride.params : imageSettings,
        status: "planned"
      });
    }
  }

  return refs.sort((a, b) => a.groupId.localeCompare(b.groupId) || a.shotId.localeCompare(b.shotId) || a.keyframeId.localeCompare(b.keyframeId));
}

export async function buildVideoRefs(projectRoot: string): Promise<LibTvVideoRef[]> {
  const [tree, overrides, materialIndex, defaultModelKey, configResult] = await Promise.all([
    buildContentTree(projectRoot),
    readOptionalShotOverrides(projectRoot),
    loadMaterialIndex(projectRoot),
    resolveLibtvVideoModel(projectRoot),
    readProjectConfig(projectRoot)
  ]);
  const videoSettings = configResult.config?.libtv?.video_settings;
  const refs: LibTvVideoRef[] = [];

  for (const shot of tree.shots) {
    const shotOverride = overrides[shot.shotId];
    const videoOverride = shotOverride?.video;
    const skipKeyframes = shotOverride?.skipKeyframes === true;
    const deletedIds = new Set(
      Array.isArray(shotOverride?.deletedKeyframeIds)
        ? shotOverride.deletedKeyframeIds.filter((item): item is string => typeof item === "string")
        : []
    );
    const manualPrompt = typeof videoOverride?.manualPrompt === "string" ? videoOverride.manualPrompt.trim() : "";
    const prompt = manualPrompt || (shot.assembly?.text ?? "").trim();
    const tokens = shotReferenceAssets(shot);
    const activeKeyframeIds = skipKeyframes
      ? []
      : shotKeyframeIds(shot).filter((id) => !deletedIds.has(id));
    const keyframePaths = activeKeyframeIds.map((keyframeId) => {
      const canonicalKey = mediaIdentityCanonicalKey({
        category: "keyframe",
        objectId: shot.shotId,
        purpose: keyframeId
      });
      return materialIndex.previewPaths.get(canonicalKey) ?? keyframeId;
    });
    const card = buildCanvasExecutionCard(shot, materialIndex);
    const parsedOrderTokens = card.uploadSlots
      .filter((slot) => {
        if (!slot.isKeyframe) return true;
        if (skipKeyframes) return false;
        return !isDeletedKeyframeSlot(shot.shotId, slot.token, deletedIds);
      })
      .map((slot) => slot.token);
    const orderTokens = parsedOrderTokens.length > 0 ? parsedOrderTokens : undefined;
    const modelKey =
      typeof videoOverride?.model === "string" && videoOverride.model.trim()
        ? resolveLegacyVideoModelKey(videoOverride.model.trim())
        : defaultModelKey;
    refs.push({
      groupId: shot.groupId,
      shotId: shot.shotId,
      sourcePath: shot.relPath,
      prompt,
      referenceTokens: tokens.map((token) => token.token),
      keyframePaths,
      modelKey,
      orderTokens,
      params: isPlainRecord(videoOverride?.params) ? videoOverride.params : videoSettings,
      status: "planned"
    });
  }

  return refs.sort((a, b) => a.groupId.localeCompare(b.groupId) || a.shotId.localeCompare(b.shotId));
}

export async function buildLibTvPlan(projectRoot: string): Promise<{ anchors: LibTvAssetRef[]; keyframes: LibTvKeyframeRef[]; videos: LibTvVideoRef[]; groups: string[] }> {
  const [anchors, keyframes, videos] = await Promise.all([
    discoverAnchorAssets(projectRoot),
    buildKeyframeRefs(projectRoot),
    buildVideoRefs(projectRoot)
  ]);
  const groups = [...new Set([...keyframes.map((item) => item.groupId), ...videos.map((item) => item.groupId)])].sort();
  return { anchors, keyframes, videos, groups };
}
