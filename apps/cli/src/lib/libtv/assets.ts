import fs from "fs-extra";
import path from "node:path";
import {
  DEFAULT_LIBTV_IMAGE_MODEL,
  DEFAULT_LIBTV_VIDEO_MODEL,
  STEP_DIR_BY_NUMBER,
  TRANSITION_FRAMES_DIR
} from "../constants.js";
import { buildShotGraph, listStepMarkdownFiles } from "../shot-graph.js";
import { parseMediaFileName } from "../media-records.js";
import {
  declaredReferenceAssetTokens,
  extractDeclaredTokenFileLinks,
  extractReferenceAssets,
  type ReferenceAssetKind
} from "../reference-assets.js";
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

  const step2DirPath = path.join(projectRoot, STEP_DIR_BY_NUMBER[2]);
  if (await fs.pathExists(step2DirPath)) {
    const files = (await fs.readdir(step2DirPath)).filter((name) => name.endsWith(".md")).sort();
    for (const file of files) {
      const filePath = path.join(step2DirPath, file);
      const content = await fs.readFile(filePath, "utf8");
      const step2Rel = path.posix.join(STEP_DIR_BY_NUMBER[2], file);
      const linkedFiles = extractDeclaredTokenFileLinks(content, step2Rel);
      for (const token of declaredReferenceAssetTokens(content)) {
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

function extractCopyablePrompt(content: string): string {
  const headingMatch = content.match(/^##\s*可复制提示词\s*$/mu);
  if (!headingMatch) return "";
  const after = content.slice((headingMatch.index ?? 0) + headingMatch[0].length);
  const lines = after.split(/\r?\n/u);
  const sectionLines: string[] = [];
  let fenceChar: string | null = null;
  let fenceLen = 0;
  let firstBlockLines: string[] | null = null;
  let currentBlockLines: string[] | null = null;

  for (const line of lines) {
    if (fenceChar === null) {
      if (/^##\s/u.test(line)) {
        break;
      }
      const openMatch = line.match(/^\s{0,3}(`{3,}|~{3,})[^\r\n]*$/u);
      if (openMatch) {
        fenceChar = openMatch[1]![0]!;
        fenceLen = openMatch[1]!.length;
        if (firstBlockLines === null) {
          currentBlockLines = [];
        }
        sectionLines.push(line);
        continue;
      }
      sectionLines.push(line);
      continue;
    }

    const closeMatch = line.match(/^\s{0,3}(`{3,}|~{3,})\s*$/u);
    if (closeMatch && closeMatch[1]![0] === fenceChar && closeMatch[1]!.length >= fenceLen) {
      if (currentBlockLines !== null) {
        firstBlockLines = currentBlockLines;
        currentBlockLines = null;
      }
      fenceChar = null;
      fenceLen = 0;
      sectionLines.push(line);
      continue;
    }
    if (currentBlockLines !== null) {
      currentBlockLines.push(line);
    }
    sectionLines.push(line);
  }

  if (firstBlockLines !== null) {
    return firstBlockLines.join("\n").trim();
  }
  return sectionLines.join("\n").trim();
}

function parseKeyframeId(fileName: string): string | undefined {
  const match = fileName.match(/(?:关键帧|keyframe)[-_ ]?(\d+)/iu);
  return match ? `keyframe-${Number.parseInt(match[1], 10).toString().padStart(2, "0")}` : undefined;
}

function parseShotId(fileName: string): string | undefined {
  const match = fileName.match(/(?:镜头|shot)[-_ ]?(\d+)([a-z]?)/iu);
  return match
    ? `shot-${Number.parseInt(match[1], 10).toString().padStart(3, "0")}${(match[2] ?? "").toLowerCase()}`
    : undefined;
}

function parseGroupId(relPath: string): string | undefined {
  const match = relPath.match(/镜头组[-_ ]?(\d+)/iu);
  return match ? `group-${Number.parseInt(match[1], 10).toString().padStart(3, "0")}` : undefined;
}

export async function buildKeyframeRefs(projectRoot: string): Promise<LibTvKeyframeRef[]> {
  const files = await listStepMarkdownFiles(projectRoot, 4);
  const modelKey = await resolveLibtvImageModel(projectRoot);
  const { config } = await readProjectConfig(projectRoot);
  const imageSettings = config?.libtv?.image_settings;
  const refs: LibTvKeyframeRef[] = [];
  for (const file of files) {
    const keyframeId = parseKeyframeId(file.fileName);
    const shotId = parseShotId(file.fileName);
    const groupId = parseGroupId(file.relPath);
    if (!keyframeId || !shotId || !groupId) continue;
    const tokens = extractReferenceAssets(file.content);
    refs.push({
      groupId,
      shotId,
      keyframeId,
      sourcePath: file.relPath,
      prompt: extractCopyablePrompt(file.content),
      referenceTokens: tokens.map((token) => token.token),
      modelKey,
      params: imageSettings,
      status: "planned"
    });
  }
  return refs.sort((a, b) => a.groupId.localeCompare(b.groupId) || a.shotId.localeCompare(b.shotId) || a.keyframeId.localeCompare(b.keyframeId));
}

export async function buildVideoRefs(projectRoot: string): Promise<LibTvVideoRef[]> {
  const files = await listStepMarkdownFiles(projectRoot, 5);
  const modelKey = await resolveLibtvVideoModel(projectRoot);
  const { config } = await readProjectConfig(projectRoot);
  const videoSettings = config?.libtv?.video_settings;
  const refs: LibTvVideoRef[] = [];
  for (const file of files) {
    const shotId = parseShotId(file.fileName);
    const groupId = parseGroupId(file.relPath);
    if (!shotId || !groupId) continue;
    const tokens = extractReferenceAssets(file.content);
    const keyframePaths = [...file.content.matchAll(/关键帧文件[^：:]*[：:]\s*`([^`]+)`/gu)].map((match) => match[1] ?? "");
    // 05 执行文件把「素材上传顺序」写成表格行（| 素材上传顺序 | A、B、C |），
    // 旧模板写的是列表行（- 素材上传顺序：A、B、C）。两种写法都要认，否则内容树项目的
    // 引用顺序校验会因为取不到 orderTokens 而静默失效。
    const orderMatch = file.content.match(/素材上传顺序\s*(?:\||[：:])\s*([^\n|]+)/u);
    const parsedOrderTokens = orderMatch
      ? orderMatch[1]
          .split(/[、,，]/u)
          .map((item) => item.trim())
          .filter((item) => item.length > 0 && !/^(?:无|暂无|无额外参考素材|无参考素材|只上传本镜关键帧|-|—)$/u.test(item))
      : [];
    const orderTokens = parsedOrderTokens.length > 0 ? parsedOrderTokens : undefined;
    refs.push({
      groupId,
      shotId,
      sourcePath: file.relPath,
      prompt: extractCopyablePrompt(file.content),
      referenceTokens: tokens.map((token) => token.token),
      keyframePaths,
      modelKey,
      orderTokens,
      params: videoSettings,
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
