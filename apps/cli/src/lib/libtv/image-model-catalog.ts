import {
  LIBTV_IMAGE_MODELS,
  type ImageCatalogModel,
  type ModelPropertyDef,
  validateModelSettings
} from "./model-catalog.js";

/**
 * 生图模型目录视图（从 model-catalog.ts 的 26 个图像模型派生，保持桌面端与 CLI 接口兼容）。
 */
export interface ImageModelProperty {
  displayName: string;
  default: unknown;
  enum: string[];
  enumLabels: Array<{ value: string; displayName: string }>;
  originalField: string;
  component: string;
  min: number | null;
  max: number | null;
}

export interface ImageModelInfo {
  key: string;
  name: string;
  count: number[];
  ratios: string[];
  quality: string[];
  qualityDefault: string;
  resolution: string[];
  resolutionDefault: string;
  ratioDefault: string;
  settings: string[];
  advancedSettings: string[];
  imageRefMin: number;
  imageRefMax: number;
  fixedCount: boolean;
  properties: Record<string, ImageModelProperty>;
  modeSettings: Record<string, string[]>;
  rules: Array<{ require: string[]; mode: string; forModeTypes: string[] }>;
}

function toImageModelProperty(prop: ModelPropertyDef): ImageModelProperty {
  const enumEntries = prop.enum ?? [];
  return {
    displayName: prop.label,
    default: prop.default ?? null,
    enum: enumEntries.map((item) => String(item.value)),
    enumLabels: enumEntries.map((item) => ({ value: String(item.value), displayName: item.label })),
    originalField: prop.originalField ?? prop.key,
    component: prop.component,
    min: prop.min ?? null,
    max: prop.max ?? null
  };
}

function toImageModelInfo(model: ImageCatalogModel): ImageModelInfo {
  const properties: Record<string, ImageModelProperty> = {};
  for (const [key, prop] of Object.entries(model.properties)) {
    properties[key] = toImageModelProperty(prop);
  }
  // 保持与既有设置工作台计数控件兼容：当模型支持数量选择时补充 count 属性描述。
  if (properties.count === undefined) {
    properties.count = {
      displayName: "count",
      default: null,
      enum: [],
      enumLabels: [],
      originalField: "count",
      component: "input",
      min: null,
      max: null
    };
  }
  const settings = Array.isArray(model.settings)
    ? [...model.settings]
    : [...(model.settings.text2image ?? Object.values(model.settings)[0] ?? [])];
  const advancedSettings = Array.isArray(model.advancedSettings)
    ? [...model.advancedSettings]
    : [...(model.advancedSettings.text2image ?? Object.values(model.advancedSettings)[0] ?? [])];
  const modeSettings = Array.isArray(model.settings) ? {} : { ...model.settings };

  return {
    key: model.key,
    name: model.name,
    count: [...model.counts],
    ratios: [...model.ratios],
    quality: [...model.quality],
    qualityDefault: model.qualityDefault,
    resolution: [...model.resolution],
    resolutionDefault: model.resolutionDefault,
    ratioDefault: model.ratioDefault,
    settings,
    advancedSettings,
    imageRefMin: model.imageRefMin,
    imageRefMax: model.imageRefMax,
    fixedCount: model.fixedCount,
    properties,
    modeSettings,
    rules: (model.rules ?? []).map((rule) => ({
      require: [...(rule.require ?? [])],
      mode: rule.mode ?? "any",
      forModeTypes: [...(rule.forModeTypes ?? [])]
    }))
  };
}

export const IMAGE_MODEL_CATALOG: ImageModelInfo[] = LIBTV_IMAGE_MODELS.map(toImageModelInfo);

export function imageModelByKey(key: string): ImageModelInfo | undefined {
  return IMAGE_MODEL_CATALOG.find((model) => model.key === key);
}

/** 服务端复验：切模型后不接受旧模型的字段、超出 schema 的取值或超出参考图数量上限。 */
export function validateImageModelSettings(
  modelKey: string,
  settings: Record<string, unknown>,
  options?: { imageRefCount?: number }
): { valid: boolean; reason?: string } {
  const model = imageModelByKey(modelKey);
  if (model === undefined) {
    return { valid: false, reason: `未知图片模型 ${modelKey}` };
  }
  return validateModelSettings(
    modelKey,
    undefined,
    settings,
    options?.imageRefCount !== undefined ? { imageCount: options.imageRefCount } : undefined
  );
}
