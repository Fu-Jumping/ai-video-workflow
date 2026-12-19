/**
 * 视频模型时长能力：直接查询 CLI 共享 65 模型目录（不写死 6 模型列表）。
 * 创作时长仍以 Step 3 分镜源文件为准；切换模型只调整下单参数，绝不反向篡改第 3 步分镜时长。
 */
import {
  DEFAULT_VIDEO_MODEL_KEY,
  LIBTV_VIDEO_MODELS,
  findVideoModel,
  getVideoDurationSpec,
  resolveLegacyVideoModelKey,
} from "ai-video-workflow/lib/libtv/model-catalog";

export type VideoDurationCapability =
  | { kind: "discrete"; values: number[] }
  | { kind: "range"; min: number; max: number }
  | { kind: "unknown" };

export const DEFAULT_VIDEO_MODEL = DEFAULT_VIDEO_MODEL_KEY;

export interface VideoModelOption {
  value: string;
  label: string;
  capability: VideoDurationCapability;
}

function durationSpecToCapability(modelKey: string): VideoDurationCapability {
  const model = findVideoModel(modelKey);
  const spec = getVideoDurationSpec(model, model.supportedModes[0] ?? "text2video");
  if (spec.kind === "range" && typeof spec.min === "number" && typeof spec.max === "number") {
    return { kind: "range", min: spec.min, max: spec.max };
  }
  if (spec.kind === "discrete" && spec.allowed.length > 0) {
    return { kind: "discrete", values: [...spec.allowed] };
  }
  return { kind: "unknown" };
}

function allowedText(capability: VideoDurationCapability): string {
  if (capability.kind === "discrete") return `${capability.values.join(" / ")} 秒`;
  if (capability.kind === "range") return `${capability.min}—${capability.max} 秒`;
  return "模型自适应 / 无固定限制";
}

export const VIDEO_MODEL_OPTIONS: readonly VideoModelOption[] = LIBTV_VIDEO_MODELS.map((model) => {
  const capability = durationSpecToCapability(model.key);
  return {
    value: model.key,
    label: `${model.name}（${allowedText(capability)}）`,
    capability,
  };
});

const CATALOG_KEY_SET = new Set<string>(LIBTV_VIDEO_MODELS.map((model) => model.key));

export function videoDurationCapability(
  model: string,
  capabilities?: Record<string, VideoDurationCapability>,
): VideoDurationCapability {
  if (capabilities !== undefined) {
    return capabilities[model] ?? { kind: "unknown" };
  }
  const resolved = resolveLegacyVideoModelKey(model);
  if (!CATALOG_KEY_SET.has(resolved)) {
    return { kind: "unknown" };
  }
  return durationSpecToCapability(resolved);
}

export interface VideoDurationCheck {
  supported: boolean;
  model: string;
  resolvedModel: string;
  seconds: number;
  capability: VideoDurationCapability;
  nearestSupportedSeconds?: number;
  message: string;
}

function nearestSeconds(seconds: number, capability: VideoDurationCapability): number | undefined {
  if (capability.kind === "range") {
    return Math.max(capability.min, Math.min(capability.max, Math.round(seconds)));
  }
  if (capability.kind === "discrete" && capability.values.length > 0) {
    return capability.values.reduce((best, curr) =>
      Math.abs(curr - seconds) < Math.abs(best - seconds) ? curr : best,
    );
  }
  return undefined;
}

export function checkVideoDuration(
  model: string,
  seconds: number,
  capabilities?: Record<string, VideoDurationCapability>,
): VideoDurationCheck {
  const resolvedModel = capabilities !== undefined ? model : resolveLegacyVideoModelKey(model);
  const capability = videoDurationCapability(model, capabilities);
  const supported = capability.kind === "discrete"
    ? capability.values.includes(seconds)
    : capability.kind === "range"
      ? seconds >= capability.min && seconds <= capability.max
      : false;
  const nearest = supported ? seconds : nearestSeconds(seconds, capability);
  return {
    supported,
    model,
    resolvedModel,
    seconds,
    capability,
    ...(nearest === undefined ? {} : { nearestSupportedSeconds: nearest }),
    message: supported
      ? `所选模型支持 ${seconds} 秒。`
      : `所选模型「${model}」不支持 ${seconds} 秒（可用：${allowedText(capability)}）。第 3 步分镜时长不会被改动；请在下单参数中选择相近时长或更换模型。`,
  };
}
