// 全局「项目配置」服务端读写服务：
// - 读取 project.config.yaml 规范化视图 + 扫描 .avw/shot-overrides.json 单镜改写统计 + 单价表更新日期；
// - 写操作全程受 withProjectWriteLock + atomicWriteFile 保护，并复用 65 模型目录与 CLI Schema 校验；
// - 支持保存时按需清理单镜覆盖项，以及按维度（image-avoid / video-style / models / all）一键重置单镜改写。
import { readFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { assembleContentTree } from "ai-video-workflow/lib/content-assemble";
import { buildContentTree } from "ai-video-workflow/lib/content-tree";
import {
  DEFAULT_IMAGE_MODEL_KEY,
  DEFAULT_VIDEO_MODEL_KEY,
  findModelByKey,
  resolveLegacyVideoModelKey,
  validateModelSettings,
} from "ai-video-workflow/lib/libtv/model-catalog";
import { MODEL_PRICING_UPDATED_AT } from "ai-video-workflow/lib/libtv/model-pricing";
import {
  DEFAULT_MAX_SHOT_SECONDS,
  SUPPORTED_IDES,
  effectiveKeyframeMode,
  effectiveMaxShotSeconds,
  effectiveWorkflowProfile,
} from "ai-video-workflow/lib/constants";
import type { Ide, KeyframeMode, WorkflowProfile } from "ai-video-workflow/lib/types";
import {
  PROJECT_CONFIG_DEFAULTS,
  effectiveRoughCutEnabled,
  readProjectConfig,
  validateProjectConfigData,
  type ExtendedProjectConfig,
  type ProjectStyleMode,
} from "ai-video-workflow/lib/project-config";
import { parseYaml, stringifyYaml } from "ai-video-workflow/lib/yaml";

import { resolveAvwSafePath } from "../persist/avw-paths.js";
import { atomicWriteFile } from "./atomic-write.js";
import { syncBaselineAfterDesktopWrite } from "./external-review-service.js";
import { applyCascadeImpactUnlocked } from "./cascade-engine.js";
import { filterAssembledTouchedPaths } from "./keyframe-source-sync.js";
import { videoDurationCapability } from "./model-duration.js";
import { withProjectWriteLock } from "./project-write-lock.js";
import type { ShotOverridesStore } from "./prompt-workspace.js";

const SHOT_OVERRIDES_FILE_NAME = "shot-overrides.json";

export type ProjectConfigResetScope = "image-avoid" | "video-style" | "models" | "all";

export interface ProjectConfigOverridesSummary {
  totalShots: number;
  imageModelOverrides: number;
  videoModelOverrides: number;
  imageAvoidOverrides: number;
  videoStyleOverrides: number;
}

export interface ProjectConfigView {
  ide: Ide;
  aspectRatio: string;
  fps: number;
  researchStepEnabled: boolean;
  enhancedFlowEnabled: boolean;
  roughCutEnabled: boolean;
  workflowProfile: WorkflowProfile;
  keyframeMode: KeyframeMode;
  imageModel: string;
  videoModel: string;
  imageSettings: Record<string, unknown>;
  videoSettings: Record<string, unknown>;
  maxShotSeconds?: number;
  styleMode: ProjectStyleMode;
  turnaroundKeepWhiteBg: boolean;
  imageAvoidWords: string;
  videoStyleLimit: string;
  videoNoMusic: boolean;
  videoNoSubtitle: boolean;
  videoKeepAmbient: boolean;
  videoIncludeSegDuration: boolean;
  pricingUpdatedAt: string;
  overrides: ProjectConfigOverridesSummary;
}

export const projectConfigUpdateSchema = z
  .object({
    ide: z.enum(SUPPORTED_IDES as [Ide, ...Ide[]]).optional(),
    aspectRatio: z.string().trim().regex(/^[1-9]\d*:[1-9]\d*$/u, "画幅比例格式需为 宽:高（例如 16:9）").optional(),
    fps: z.number().finite().positive("帧率必须大于 0").max(240, "帧率不能超过 240").optional(),
    researchStepEnabled: z.boolean().optional(),
    roughCutEnabled: z.boolean().optional(),
    workflowProfile: z.enum(["standard", "agile"]).optional(),
    keyframeMode: z.enum(["all", "on_demand", "skip"]).optional(),
    imageModel: z.string().trim().min(1).max(120).optional(),
    videoModel: z.string().trim().min(1).max(120).optional(),
    imageSettings: z.record(z.string(), z.unknown()).optional(),
    videoSettings: z.record(z.string(), z.unknown()).optional(),
    styleMode: z.enum(["text", "reference"]).optional(),
    turnaroundKeepWhiteBg: z.boolean().optional(),
    imageAvoidWords: z.string().max(2000).optional(),
    videoStyleLimit: z.string().max(2000).optional(),
    videoNoMusic: z.boolean().optional(),
    videoNoSubtitle: z.boolean().optional(),
    videoKeepAmbient: z.boolean().optional(),
    videoIncludeSegDuration: z.boolean().optional(),
    overwriteCustomizedShots: z.boolean().optional(),
    overwriteScope: z.enum(["image-avoid", "video-style", "models", "all"]).optional(),
  })
  .strict();

export type ProjectConfigUpdateInput = z.infer<typeof projectConfigUpdateSchema>;

export const projectConfigResetOverridesSchema = z
  .object({
    scope: z.enum(["image-avoid", "video-style", "models", "all"]),
  })
  .strict();

export class ProjectConfigServiceError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "ProjectConfigServiceError";
  }
}

function normalizeTextListField(value: string | string[] | undefined): string {
  if (typeof value === "string") return value.trim();
  if (Array.isArray(value)) {
    return value
      .map((item) => item.trim())
      .filter((item) => item.length > 0)
      .join("、");
  }
  return "";
}

function stableJsonSerialize(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => stableJsonSerialize(item)).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJsonSerialize(v)}`).join(",")}}`;
}

function deepEqualJson(a: unknown, b: unknown): boolean {
  return stableJsonSerialize(a) === stableJsonSerialize(b);
}

async function readShotOverridesRaw(projectRoot: string): Promise<{ path: string; store: ShotOverridesStore; exists: boolean }> {
  const filePath = resolveAvwSafePath(projectRoot, SHOT_OVERRIDES_FILE_NAME);
  let raw: string;
  try {
    raw = await readFile(filePath, "utf8");
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
      return {
        path: filePath,
        exists: false,
        store: { version: 1, updatedAt: new Date().toISOString(), shots: {} },
      };
    }
    throw new ProjectConfigServiceError(
      "shot-overrides-read-failed",
      `读取单镜改写文件 .avw/${SHOT_OVERRIDES_FILE_NAME} 失败：${error instanceof Error ? error.message : String(error)}`,
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch (error: unknown) {
    throw new ProjectConfigServiceError(
      "shot-overrides-corrupt",
      `单镜改写文件 .avw/${SHOT_OVERRIDES_FILE_NAME} JSON 已损坏，拒绝静默忽略或覆盖：${error instanceof Error ? error.message : String(error)}`,
    );
  }

  if (
    parsed !== null
    && typeof parsed === "object"
    && !Array.isArray(parsed)
    && (parsed as { shots?: unknown }).shots !== null
    && typeof (parsed as { shots?: unknown }).shots === "object"
    && !Array.isArray((parsed as { shots?: unknown }).shots)
  ) {
    const record = parsed as ShotOverridesStore;
    return {
      path: filePath,
      exists: true,
      store: {
        version: 1,
        updatedAt: typeof record.updatedAt === "string" ? record.updatedAt : new Date().toISOString(),
        shots: { ...record.shots },
      },
    };
  }

  throw new ProjectConfigServiceError(
    "shot-overrides-corrupt",
    `单镜改写文件 .avw/${SHOT_OVERRIDES_FILE_NAME} 结构异常（缺少有效的 shots 对象），拒绝静默忽略或覆盖。`,
  );
}

function summarizeShotOverrides(store: ShotOverridesStore, treeShotCount: number): ProjectConfigOverridesSummary {
  const entries = Object.values(store.shots);
  let imageModelOverrides = 0;
  let videoModelOverrides = 0;
  let imageAvoidOverrides = 0;
  let videoStyleOverrides = 0;

  for (const entry of entries) {
    if (Array.isArray(entry.keyframes)) {
      const hasImageModel = entry.keyframes.some(
        (kf) =>
          (typeof kf.model === "string" && kf.model.trim().length > 0)
          || (typeof kf.platform === "string" && kf.platform.trim().length > 0)
          || (kf.params !== undefined && Object.keys(kf.params).length > 0),
      );
      if (hasImageModel) imageModelOverrides += 1;

      const hasImageAvoid = entry.keyframes.some(
        (kf) =>
          kf.avoidMode === "override"
          || (kf.avoidMode !== "inherit"
            && ((Array.isArray(kf.avoidTerms) && kf.avoidTerms.length > 0)
              || (Array.isArray(kf.avoidTermsEn) && kf.avoidTermsEn.length > 0))),
      );
      if (hasImageAvoid) imageAvoidOverrides += 1;
    }

    if (entry.video !== undefined) {
      const hasVideoModel =
        (typeof entry.video.model === "string" && entry.video.model.trim().length > 0)
        || (typeof entry.video.modeType === "string" && entry.video.modeType.trim().length > 0)
        || (entry.video.params !== undefined && Object.keys(entry.video.params).length > 0);
      if (hasVideoModel) videoModelOverrides += 1;

      const hasVideoStyle =
        entry.video.styleLimitMode === "override"
        || (entry.video.styleLimitMode !== "inherit"
          && typeof entry.video.styleLimit === "string"
          && entry.video.styleLimit.trim().length > 0)
        || entry.video.soundConstraints !== undefined
        || entry.video.includeSegmentDuration !== undefined;
      if (hasVideoStyle) videoStyleOverrides += 1;
    }
  }

  return {
    totalShots: treeShotCount > 0 ? treeShotCount : entries.length,
    imageModelOverrides,
    videoModelOverrides,
    imageAvoidOverrides,
    videoStyleOverrides,
  };
}

function applyOverrideClears(
  store: ShotOverridesStore,
  targets: {
    imageModels: boolean;
    videoModels: boolean;
    imageAvoid: boolean;
    videoStyle: boolean;
  },
): boolean {
  let mutated = false;
  for (const entry of Object.values(store.shots)) {
    if (Array.isArray(entry.keyframes)) {
      for (const kf of entry.keyframes) {
        if (targets.imageModels) {
          if (kf.model !== undefined) {
            delete kf.model;
            mutated = true;
          }
          if (kf.platform !== undefined) {
            delete kf.platform;
            mutated = true;
          }
          if (kf.params !== undefined) {
            delete kf.params;
            mutated = true;
          }
        }
        if (targets.imageAvoid) {
          if (kf.avoidMode !== undefined) {
            delete kf.avoidMode;
            mutated = true;
          }
          if (kf.avoidTerms !== undefined) {
            delete kf.avoidTerms;
            mutated = true;
          }
          if (kf.avoidTermsEn !== undefined) {
            delete kf.avoidTermsEn;
            mutated = true;
          }
        }
      }
    }
    if (entry.video !== undefined) {
      if (targets.videoModels) {
        if (entry.video.model !== undefined) {
          delete entry.video.model;
          mutated = true;
        }
        if (entry.video.modeType !== undefined) {
          delete entry.video.modeType;
          mutated = true;
        }
        if (entry.video.params !== undefined) {
          delete entry.video.params;
          mutated = true;
        }
      }
      if (targets.videoStyle) {
        if (entry.video.styleLimitMode !== undefined) {
          delete entry.video.styleLimitMode;
          mutated = true;
        }
        if (entry.video.styleLimit !== undefined) {
          delete entry.video.styleLimit;
          mutated = true;
        }
        if (entry.video.soundConstraints !== undefined) {
          delete entry.video.soundConstraints;
          mutated = true;
        }
        if (entry.video.includeSegmentDuration !== undefined) {
          delete entry.video.includeSegmentDuration;
          mutated = true;
        }
      }
    }
  }
  return mutated;
}

function buildConfigView(config: ExtendedProjectConfig, overrides: ProjectConfigOverridesSummary): ProjectConfigView {
  const resolvedVideo = config.libtv?.video_model
    ? resolveLegacyVideoModelKey(config.libtv.video_model)
    : DEFAULT_VIDEO_MODEL_KEY;
  const videoCap = videoDurationCapability(resolvedVideo);
  const capMax = videoCap.kind === "range"
    ? videoCap.max
    : videoCap.kind === "discrete" && videoCap.values.length > 0
      ? Math.max(...videoCap.values)
      : null;
  const explicitMax = config.platforms?.video?.max_shot_seconds;
  const maxShotSeconds = explicitMax !== undefined
    ? Math.max(1, capMax !== null ? Math.min(capMax, explicitMax) : explicitMax)
    : (capMax ?? effectiveMaxShotSeconds(config));
  return {
    ide: config.ide,
    aspectRatio: config.aspect_ratio?.trim() || PROJECT_CONFIG_DEFAULTS.aspect_ratio,
    fps: typeof config.fps === "number" && Number.isFinite(config.fps) && config.fps > 0
      ? config.fps
      : PROJECT_CONFIG_DEFAULTS.fps,
    researchStepEnabled: config.workflow.research_step?.enabled ?? false,
    enhancedFlowEnabled: config.workflow.enhanced_flow.enabled,
    roughCutEnabled: effectiveRoughCutEnabled(config),
    workflowProfile: effectiveWorkflowProfile(config),
    keyframeMode: effectiveKeyframeMode(config),
    imageModel: config.libtv?.image_model?.trim() || DEFAULT_IMAGE_MODEL_KEY,
    videoModel: resolvedVideo,
    imageSettings: config.libtv?.image_settings ?? {},
    videoSettings: config.libtv?.video_settings ?? {},
    maxShotSeconds,
    styleMode: config.style_mode ?? PROJECT_CONFIG_DEFAULTS.style_mode,
    turnaroundKeepWhiteBg: config.turnaround_keep_white_bg ?? PROJECT_CONFIG_DEFAULTS.turnaround_keep_white_bg,
    imageAvoidWords: normalizeTextListField(config.image_avoid_words),
    videoStyleLimit: normalizeTextListField(config.video_style_limit),
    videoNoMusic: config.video_no_music ?? PROJECT_CONFIG_DEFAULTS.video_no_music,
    videoNoSubtitle: config.video_no_subtitle ?? PROJECT_CONFIG_DEFAULTS.video_no_subtitle,
    videoKeepAmbient: config.video_keep_ambient ?? PROJECT_CONFIG_DEFAULTS.video_keep_ambient,
    videoIncludeSegDuration: config.video_include_seg_duration ?? PROJECT_CONFIG_DEFAULTS.video_include_seg_duration,
    pricingUpdatedAt: MODEL_PRICING_UPDATED_AT,
    overrides,
  };
}

async function countProjectShots(projectRoot: string): Promise<number> {
  try {
    const tree = await buildContentTree(projectRoot);
    return tree.shots.length;
  } catch {
    return 0;
  }
}

export async function readProjectConfigView(projectRoot: string): Promise<ProjectConfigView> {
  const result = await readProjectConfig(projectRoot);
  if (result.config === null) {
    throw new ProjectConfigServiceError(
      "project-config-invalid",
      result.issues.map((issue) => issue.message).join("；") || "读取 project.config.yaml 失败。",
    );
  }
  const [{ store }, treeShotCount] = await Promise.all([
    readShotOverridesRaw(projectRoot),
    countProjectShots(projectRoot),
  ]);
  return buildConfigView(result.config, summarizeShotOverrides(store, treeShotCount));
}

export async function updateProjectConfig(
  projectRoot: string,
  input: ProjectConfigUpdateInput,
): Promise<ProjectConfigView> {
  // 先校验模型合法性与可选设置，不合法直接拒绝不落盘。
  let resolvedImageModel: string | undefined;
  if (input.imageModel !== undefined) {
    const imgModel = findModelByKey(input.imageModel);
    if (imgModel === undefined) {
      throw new ProjectConfigServiceError("unknown-image-model", `未收录的生图模型：${input.imageModel}（请从 26 款图片模型中选择）。`);
    }
    if (imgModel.modality !== "image") {
      throw new ProjectConfigServiceError("invalid-image-model", `模型「${imgModel.name}」为视频模型，不能作为默认生图模型。`);
    }
    resolvedImageModel = imgModel.key;
  }

  let resolvedVideoModel: string | undefined;
  if (input.videoModel !== undefined) {
    const mapped = resolveLegacyVideoModelKey(input.videoModel);
    const vidModel = findModelByKey(mapped);
    if (vidModel === undefined) {
      throw new ProjectConfigServiceError("unknown-video-model", `未收录的视频模型：${input.videoModel}（请从 39 款视频模型中选择）。`);
    }
    if (vidModel.modality !== "video") {
      throw new ProjectConfigServiceError("invalid-video-model", `模型「${vidModel.name}」为图片模型，不能作为默认视频模型。`);
    }
    resolvedVideoModel = vidModel.key;
  }

  return withProjectWriteLock(projectRoot, async () => {
    const configPath = path.join(projectRoot, "project.config.yaml");
    let rawParsed: unknown;
    try {
      rawParsed = parseYaml<unknown>(await readFile(configPath, "utf8"));
    } catch (error: unknown) {
      throw new ProjectConfigServiceError(
        "project-config-read-failed",
        error instanceof Error ? error.message : String(error),
      );
    }
    if (rawParsed === null || typeof rawParsed !== "object" || Array.isArray(rawParsed)) {
      throw new ProjectConfigServiceError("project-config-invalid", "project.config.yaml 根节点必须是对象。");
    }
    const raw = structuredClone(rawParsed) as Record<string, unknown>;
    const existing = validateProjectConfigData(raw);
    if (existing.config === null) {
      throw new ProjectConfigServiceError(
        "project-config-invalid",
        existing.issues.map((issue) => issue.message).join("；"),
      );
    }
    const prevView = buildConfigView(existing.config, {
      totalShots: 0,
      imageModelOverrides: 0,
      videoModelOverrides: 0,
      imageAvoidOverrides: 0,
      videoStyleOverrides: 0,
    });

    const effectiveImageModel = resolvedImageModel ?? prevView.imageModel;
    const effectiveVideoModel = resolvedVideoModel ?? prevView.videoModel;

    if (input.imageSettings !== undefined && Object.keys(input.imageSettings).length > 0) {
      const checked = validateModelSettings(effectiveImageModel, undefined, input.imageSettings);
      if (!checked.valid) {
        throw new ProjectConfigServiceError("invalid-image-settings", checked.reason ?? "默认生图模型参数不合法。");
      }
    }
    if (input.videoSettings !== undefined && Object.keys(input.videoSettings).length > 0) {
      const checked = validateModelSettings(effectiveVideoModel, undefined, input.videoSettings);
      if (!checked.valid) {
        throw new ProjectConfigServiceError("invalid-video-settings", checked.reason ?? "默认视频模型参数不合法。");
      }
    }

    if (input.ide !== undefined) raw.ide = input.ide;
    if (input.aspectRatio !== undefined) raw.aspect_ratio = input.aspectRatio;
    if (input.fps !== undefined) raw.fps = input.fps;
    if (input.styleMode !== undefined) raw.style_mode = input.styleMode;
    if (input.turnaroundKeepWhiteBg !== undefined) raw.turnaround_keep_white_bg = input.turnaroundKeepWhiteBg;
    if (input.imageAvoidWords !== undefined) {
      const trimmed = input.imageAvoidWords.trim();
      if (trimmed.length === 0) delete raw.image_avoid_words;
      else raw.image_avoid_words = trimmed;
    }
    if (input.videoStyleLimit !== undefined) {
      const trimmed = input.videoStyleLimit.trim();
      if (trimmed.length === 0) delete raw.video_style_limit;
      else raw.video_style_limit = trimmed;
    }
    if (input.videoNoMusic !== undefined) raw.video_no_music = input.videoNoMusic;
    if (input.videoNoSubtitle !== undefined) raw.video_no_subtitle = input.videoNoSubtitle;
    if (input.videoKeepAmbient !== undefined) raw.video_keep_ambient = input.videoKeepAmbient;
    if (input.videoIncludeSegDuration !== undefined) raw.video_include_seg_duration = input.videoIncludeSegDuration;

    if (
      input.researchStepEnabled !== undefined
      || input.roughCutEnabled !== undefined
      || input.workflowProfile !== undefined
      || input.keyframeMode !== undefined
    ) {
      const wf = (raw.workflow !== null && typeof raw.workflow === "object" && !Array.isArray(raw.workflow)
        ? raw.workflow
        : {}) as Record<string, unknown>;
      if (input.researchStepEnabled !== undefined) {
        wf.research_step = { enabled: input.researchStepEnabled };
      }
      if (input.roughCutEnabled !== undefined) {
        wf.rough_cut = { enabled: input.roughCutEnabled };
      }
      if (input.workflowProfile !== undefined) {
        wf.profile = input.workflowProfile;
      }
      if (input.keyframeMode !== undefined) {
        wf.keyframe_mode = input.keyframeMode;
      }
      raw.workflow = wf;
    }

    const imageModelChanged = resolvedImageModel !== undefined && resolvedImageModel !== prevView.imageModel;
    const videoModelChanged = resolvedVideoModel !== undefined && resolvedVideoModel !== prevView.videoModel;
    const imageSettingsChanged =
      input.imageSettings !== undefined && !deepEqualJson(input.imageSettings, prevView.imageSettings);
    const videoSettingsChanged =
      input.videoSettings !== undefined && !deepEqualJson(input.videoSettings, prevView.videoSettings);

    if (
      resolvedImageModel !== undefined
      || resolvedVideoModel !== undefined
      || input.imageSettings !== undefined
      || input.videoSettings !== undefined
    ) {
      const libtv = (raw.libtv !== null && typeof raw.libtv === "object" && !Array.isArray(raw.libtv)
        ? raw.libtv
        : {}) as Record<string, unknown>;
      if (resolvedImageModel !== undefined) libtv.image_model = resolvedImageModel;
      if (resolvedVideoModel !== undefined) libtv.video_model = resolvedVideoModel;
      if (input.imageSettings !== undefined) {
        libtv.image_settings = input.imageSettings;
      } else if (imageModelChanged && Object.keys(prevView.imageSettings).length > 0) {
        const compat = validateModelSettings(effectiveImageModel, undefined, prevView.imageSettings);
        if (!compat.valid) {
          delete libtv.image_settings;
        }
      }
      if (input.videoSettings !== undefined) {
        libtv.video_settings = input.videoSettings;
      } else if (videoModelChanged && Object.keys(prevView.videoSettings).length > 0) {
        const compat = validateModelSettings(effectiveVideoModel, undefined, prevView.videoSettings);
        if (!compat.valid) {
          delete libtv.video_settings;
        }
      }
      raw.libtv = libtv;
    }

    if (videoModelChanged && raw.platforms !== null && typeof raw.platforms === "object" && !Array.isArray(raw.platforms)) {
      const platforms = raw.platforms as Record<string, unknown>;
      if (platforms.video !== null && typeof platforms.video === "object" && !Array.isArray(platforms.video)) {
        const videoPlatform = { ...(platforms.video as Record<string, unknown>) };
        const currentMax = videoPlatform.max_shot_seconds;
        const prevCap = videoDurationCapability(prevView.videoModel);
        const prevCapMax = prevCap.kind === "range"
          ? prevCap.max
          : prevCap.kind === "discrete" && prevCap.values.length > 0
            ? Math.max(...prevCap.values)
            : null;
        if (
          typeof currentMax === "number"
          && (currentMax === DEFAULT_MAX_SHOT_SECONDS || (prevCapMax !== null && currentMax === prevCapMax))
        ) {
          delete videoPlatform.max_shot_seconds;
          platforms.video = videoPlatform;
          raw.platforms = platforms;
        }
      }
    }

    const validated = validateProjectConfigData(raw);
    if (validated.config === null) {
      throw new ProjectConfigServiceError(
        "project-config-invalid",
        validated.issues.map((issue) => issue.message).join("；"),
      );
    }

    // 先读并校验单镜改写文件，避免损坏文件在落盘 yaml 后才报错导致半成功状态。
    const loadedOverrides = await readShotOverridesRaw(projectRoot);

    await atomicWriteFile(configPath, stringifyYaml(validated.config), { allowedRoot: projectRoot });
    await syncBaselineAfterDesktopWrite(projectRoot, ["project.config.yaml"]);

    let overridesCleared = false;
    let clearedImageOverrides = false;
    let clearedVideoOverrides = false;
    if (input.overwriteCustomizedShots === true && loadedOverrides.exists) {
      const scope = input.overwriteScope;
      const clearTargets = scope !== undefined
        ? {
            imageModels: scope === "models" || scope === "all",
            videoModels: scope === "models" || scope === "all",
            imageAvoid: scope === "image-avoid" || scope === "all",
            videoStyle: scope === "video-style" || scope === "all",
          }
        : {
            imageModels: imageModelChanged || imageSettingsChanged,
            videoModels: videoModelChanged || videoSettingsChanged,
            imageAvoid:
              input.imageAvoidWords !== undefined
              && input.imageAvoidWords.trim() !== prevView.imageAvoidWords,
            videoStyle:
              (input.videoStyleLimit !== undefined && input.videoStyleLimit.trim() !== prevView.videoStyleLimit)
              || (input.videoNoMusic !== undefined && input.videoNoMusic !== prevView.videoNoMusic)
              || (input.videoNoSubtitle !== undefined && input.videoNoSubtitle !== prevView.videoNoSubtitle)
              || (input.videoKeepAmbient !== undefined && input.videoKeepAmbient !== prevView.videoKeepAmbient)
              || (input.videoIncludeSegDuration !== undefined && input.videoIncludeSegDuration !== prevView.videoIncludeSegDuration),
          };
      if (applyOverrideClears(loadedOverrides.store, clearTargets)) {
        overridesCleared = true;
        clearedImageOverrides = clearTargets.imageModels || clearTargets.imageAvoid;
        clearedVideoOverrides = clearTargets.videoModels || clearTargets.videoStyle;
        loadedOverrides.store.updatedAt = new Date().toISOString();
        await atomicWriteFile(
          loadedOverrides.path,
          `${JSON.stringify(loadedOverrides.store, null, 2)}\n`,
          { allowedRoot: projectRoot },
        );
      }
    }

    const tree = await buildContentTree(projectRoot).catch(() => null);
    const treeShotIds = tree?.shots.map((s) => s.shotId) ?? [];
    const nextView = buildConfigView(validated.config, summarizeShotOverrides(loadedOverrides.store, treeShotIds.length));

    const globalAllChanged = nextView.aspectRatio !== prevView.aspectRatio || nextView.styleMode !== prevView.styleMode;
    const imageDefaultsChanged =
      nextView.turnaroundKeepWhiteBg !== prevView.turnaroundKeepWhiteBg
      || nextView.imageAvoidWords !== prevView.imageAvoidWords
      || imageModelChanged
      || imageSettingsChanged;
    const videoDefaultsChanged =
      nextView.videoStyleLimit !== prevView.videoStyleLimit
      || nextView.videoNoMusic !== prevView.videoNoMusic
      || nextView.videoNoSubtitle !== prevView.videoNoSubtitle
      || nextView.videoKeepAmbient !== prevView.videoKeepAmbient
      || nextView.videoIncludeSegDuration !== prevView.videoIncludeSegDuration
      || videoModelChanged
      || videoSettingsChanged;

    const effectiveImageChanged = imageDefaultsChanged || clearedImageOverrides;
    const effectiveVideoChanged = videoDefaultsChanged || clearedVideoOverrides;

    // D3-12: 即使全片默认值本身未变，只要清理了单镜覆盖（overridesCleared=true）也要按清理维度触发联动波及。
    if ((globalAllChanged || effectiveImageChanged || effectiveVideoChanged || overridesCleared) && treeShotIds.length > 0) {
      const impactScope =
        globalAllChanged
        || (effectiveImageChanged && effectiveVideoChanged)
        || (!effectiveImageChanged && !effectiveVideoChanged)
          ? "all"
          : effectiveImageChanged
            ? "step4"
            : "step5";
      await applyCascadeImpactUnlocked(projectRoot, {
        changeKind: "global-config",
        allShotIds: treeShotIds,
        scope: impactScope,
        reason:
          overridesCleared && !globalAllChanged && !imageDefaultsChanged && !videoDefaultsChanged
            ? "已清理单镜覆盖并恢复跟随全片默认配置"
            : "全片默认项目配置已更新",
      });
    }

    try {
      const assembled = await assembleContentTree(projectRoot, { force: false });
      const filtered = filterAssembledTouchedPaths({
        modifiedSourceRelPaths: [],
        deletedDerivedRelPaths: [],
        assembleResult: assembled,
      });
      for (const failure of filtered.writeFailures) {
        console.warn(`[project-config-service] summary write failure (${failure.relPath}): ${failure.message}`);
      }
      if (filtered.touchedRelPaths.length > 0) {
        await syncBaselineAfterDesktopWrite(projectRoot, filtered.touchedRelPaths);
      }
    } catch (error: unknown) {
      console.warn(
        `[project-config-service] assembleContentTree failed for ${projectRoot}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    return nextView;
  });
}

export async function resetProjectConfigOverrides(
  projectRoot: string,
  scope: ProjectConfigResetScope,
): Promise<ProjectConfigView> {
  return withProjectWriteLock(projectRoot, async () => {
    const configResult = await readProjectConfig(projectRoot);
    if (configResult.config === null) {
      throw new ProjectConfigServiceError(
        "project-config-invalid",
        configResult.issues.map((issue) => issue.message).join("；") || "读取 project.config.yaml 失败。",
      );
    }
    const loaded = await readShotOverridesRaw(projectRoot);
    if (loaded.exists) {
      const targets = {
        imageModels: scope === "models" || scope === "all",
        videoModels: scope === "models" || scope === "all",
        imageAvoid: scope === "image-avoid" || scope === "all",
        videoStyle: scope === "video-style" || scope === "all",
      };
      if (applyOverrideClears(loaded.store, targets)) {
        loaded.store.updatedAt = new Date().toISOString();
        await atomicWriteFile(
          loaded.path,
          `${JSON.stringify(loaded.store, null, 2)}\n`,
          { allowedRoot: projectRoot },
        );
      }
    }
    try {
      const assembled = await assembleContentTree(projectRoot, { force: false });
      const filtered = filterAssembledTouchedPaths({
        modifiedSourceRelPaths: [],
        deletedDerivedRelPaths: [],
        assembleResult: assembled,
      });
      for (const failure of filtered.writeFailures) {
        console.warn(`[project-config-service] reset summary write failure (${failure.relPath}): ${failure.message}`);
      }
      if (filtered.touchedRelPaths.length > 0) {
        await syncBaselineAfterDesktopWrite(projectRoot, filtered.touchedRelPaths);
      }
    } catch (error: unknown) {
      console.warn(
        `[project-config-service] reset assembleContentTree failed for ${projectRoot}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const tree = await buildContentTree(projectRoot).catch(() => null);
    const treeShotIds = tree?.shots.map((s) => s.shotId) ?? [];
    if (treeShotIds.length > 0) {
      await applyCascadeImpactUnlocked(projectRoot, {
        changeKind: "global-config",
        allShotIds: treeShotIds,
        scope: scope === "image-avoid" ? "step4" : scope === "video-style" ? "step5" : "all",
        reason: "已按维度恢复全片默认配置并清理单镜覆盖",
      });
    }
    return buildConfigView(configResult.config, summarizeShotOverrides(loaded.store, treeShotIds.length));
  });
}
