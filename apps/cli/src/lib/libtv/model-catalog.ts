/**
 * LibTV（哩布视频平台）全量共享模型能力目录（26 个生图模型 + 39 个生视频模型 = 65 模型）。
 * 由 CLI 与桌面端共用，作为模型参数枚举、参考图上下限、模式支持与互斥规则的唯一真相源。
 */

export type ModelModality = "image" | "video";

export type CatalogModeType =
  | "text2image"
  | "image2image"
  | "text2video"
  | "singleImage2video"
  | "frames2video"
  | "multiFrame2video"
  | "image2video"
  | "mixed2video"
  | "video2video"
  | "videoEdit2video"
  | "videoExtend2video"
  | "audio2video";

export interface ModelPropertyEnumOption {
  value: string | number;
  label: string;
}

export interface ModelPropertyDef {
  key: string;
  label: string;
  component: string;
  originalField?: string;
  default?: unknown;
  enum?: ModelPropertyEnumOption[];
  activeWhen?: Record<string, unknown>;
  lockedWhen?: Record<string, unknown>;
  lockedHint?: string;
  min?: number;
  max?: number;
  step?: number;
  barOnly?: boolean;
  tips?: string;
  placeholder?: string;
}

export interface ModelRuleDef {
  require?: string[];
  whenHas?: string[];
  mode?: string;
  forModeTypes?: string[];
  message?: string;
}

export interface SettingsRuleConflictItem {
  field: string;
  values: Array<string | number>;
}

export interface ModelSettingsRule {
  forModeTypes?: string[];
  inputWhen?: { videoList?: string };
  conflict?: [SettingsRuleConflictItem, SettingsRuleConflictItem];
  when?: Record<string, unknown>;
  disable?: Record<string, Array<string | number>>;
  override?: Record<string, { min?: number; max?: number }>;
  fallback?: Record<string, unknown>;
  message?: string;
}

export interface Mixed2VideoConfig {
  videoMax?: number;
  imageMax?: number;
  imageMaxWithVideo?: number;
  audioMax?: number;
  allowAudioOnly?: boolean;
}

export interface VideoEdit2VideoConfig {
  videoMax?: number;
  imageMaxWithVideo?: number;
}

export interface CatalogModelBase {
  key: string;
  name: string;
  vendor: string;
  modality: ModelModality;
  description: string;
  labels: string[];
  counts: number[];
  fixedCount: boolean;
  supportedModes: string[];
  modeItems?: Record<string, [number, number]>;
  settings: string[] | Record<string, string[]>;
  advancedSettings: string[] | Record<string, string[]>;
  modelSettings?: string[];
  properties: Record<string, ModelPropertyDef>;
  ratios: string[];
  ratioDefault: string;
  resolution: string[];
  resolutionDefault: string;
  quality: string[];
  qualityDefault: string;
  rules?: ModelRuleDef[];
  settingsRules?: ModelSettingsRule[];
}

export interface ImageCatalogModel extends CatalogModelBase {
  modality: "image";
  imageRefMin: number;
  imageRefMax: number;
}

export interface VideoCatalogModel extends CatalogModelBase {
  modality: "video";
  kind: string;
  min?: number;
  max?: number;
  platform: string;
  label: string;
  values?: number[];
  disabledTip?: string;
  mixed2videoConfig?: Mixed2VideoConfig;
  videoEdit2videoConfig?: VideoEdit2VideoConfig;
}

export type CatalogModel = ImageCatalogModel | VideoCatalogModel;

export interface ModelRefCounts {
  imageCount?: number;
  videoCount?: number;
  audioCount?: number;
}

export interface ModelValidationResult {
  valid: boolean;
  reason?: string;
}

export interface ModelRuleEvaluation {
  disabledValues: Record<string, Set<string>>;
  overrides: Record<string, { min?: number; max?: number }>;
  notices: string[];
}

export interface NormalizedProjectModelDefaults {
  aspectRatio?: string;
  defaultImageResolution?: string;
  defaultVideoResolution?: string;
  defaultImageQuality?: string;
  defaultVideoQuality?: string;
  defaultImageBackground?: string;
  defaultVideoEnableSound?: string | boolean;
}

export const DEFAULT_IMAGE_MODEL_KEY = "lib-image-2.6-s";
export const DEFAULT_VIDEO_MODEL_KEY = "star-video2.5";

export const MODE_TYPE_LABELS: Record<string, string> = {
  text2image: "文生图",
  image2image: "图生图",
  text2video: "文生视频",
  singleImage2video: "单图生视频",
  frames2video: "首尾帧",
  multiFrame2video: "多帧生视频",
  image2video: "多图参考",
  mixed2video: "全能参考",
  video2video: "视频参考",
  videoEdit2video: "视频编辑",
  videoExtend2video: "视频续写",
  audio2video: "音频驱动"
};

export const LEGACY_VIDEO_MODEL_MAP: Record<string, string> = {
  "seedance-2.0": "star-video2.5",
  "veo-3": "kling-v4",
  "runway-gen4": "wanx3.0",
  "luma-ray2": "vidu-q4",
  "minimax-hailuo": "MiniMax-Hailuo-H3"
};

export const LIBTV_IMAGE_MODELS: readonly ImageCatalogModel[] = [
  {
    "key": "lib-prism",
    "name": "AutoPic",
    "vendor": "Lib",
    "modality": "image",
    "description": "无需选择模型，智能优化效果，生成高质量图片",
    "labels": [
      "1.0"
    ],
    "counts": [
      1,
      2,
      4
    ],
    "fixedCount": false,
    "supportedModes": [
      "text2image",
      "image2image"
    ],
    "modeItems": {
      "image2image": [
        0,
        7
      ]
    },
    "settings": {
      "text2image": [
        "resolution",
        "ratio"
      ],
      "image2image": [
        "resolution",
        "ratio"
      ]
    },
    "advancedSettings": [
      "search_enabled"
    ],
    "properties": {
      "resolution": {
        "key": "resolution",
        "label": "分辨率",
        "component": "singleButton",
        "originalField": "resolution",
        "default": "2K",
        "enum": [
          {
            "value": "1K",
            "label": "1K"
          },
          {
            "value": "2K",
            "label": "2K"
          },
          {
            "value": "4K",
            "label": "4K"
          }
        ]
      },
      "ratio": {
        "key": "ratio",
        "label": "比例",
        "component": "singleButton",
        "originalField": "ratio",
        "default": "16:9",
        "enum": [
          {
            "value": "auto",
            "label": "自适应"
          },
          {
            "value": "1:1",
            "label": "1:1"
          },
          {
            "value": "9:16",
            "label": "9:16"
          },
          {
            "value": "16:9",
            "label": "16:9"
          },
          {
            "value": "3:4",
            "label": "3:4"
          },
          {
            "value": "4:3",
            "label": "4:3"
          },
          {
            "value": "3:2",
            "label": "3:2"
          },
          {
            "value": "2:3",
            "label": "2:3"
          },
          {
            "value": "4:5",
            "label": "4:5"
          },
          {
            "value": "5:4",
            "label": "5:4"
          },
          {
            "value": "8:1",
            "label": "8:1"
          },
          {
            "value": "1:8",
            "label": "1:8"
          },
          {
            "value": "4:1",
            "label": "4:1"
          },
          {
            "value": "1:4",
            "label": "1:4"
          },
          {
            "value": "21:9",
            "label": "21:9"
          }
        ]
      },
      "search_enabled": {
        "key": "search_enabled",
        "label": "联网搜索",
        "component": "switch",
        "originalField": "search_enabled",
        "default": 0
      }
    },
    "ratios": [
      "auto",
      "1:1",
      "9:16",
      "16:9",
      "3:4",
      "4:3",
      "3:2",
      "2:3",
      "4:5",
      "5:4",
      "8:1",
      "1:8",
      "4:1",
      "1:4",
      "21:9"
    ],
    "ratioDefault": "16:9",
    "resolution": [
      "1K",
      "2K",
      "4K"
    ],
    "resolutionDefault": "2K",
    "quality": [],
    "qualityDefault": "",
    "rules": [
      {
        "require": [
          "prompt",
          "media"
        ],
        "mode": "any"
      }
    ],
    "imageRefMin": 0,
    "imageRefMax": 7
  },
  {
    "key": "lib-image-2.6-a",
    "name": "Lib Image 2.6 Fast",
    "vendor": "lib-image",
    "modality": "image",
    "description": "高效生成与编辑，满足高频创作需求",
    "labels": [
      "上新"
    ],
    "counts": [
      1,
      2,
      4
    ],
    "fixedCount": false,
    "supportedModes": [
      "text2image",
      "image2image"
    ],
    "modeItems": {
      "image2image": [
        0,
        14
      ]
    },
    "settings": [
      "ratio",
      "quality",
      "resolution",
      "frame_size"
    ],
    "advancedSettings": [],
    "properties": {
      "quality": {
        "key": "quality",
        "label": "画质",
        "component": "singleButton",
        "originalField": "quality",
        "default": "medium",
        "enum": [
          {
            "value": "low",
            "label": "低画质"
          },
          {
            "value": "medium",
            "label": "标准画质"
          },
          {
            "value": "high",
            "label": "高画质"
          },
          {
            "value": "xhigh",
            "label": "超高画质"
          },
          {
            "value": "max",
            "label": "极致画质"
          }
        ]
      },
      "resolution": {
        "key": "resolution",
        "label": "清晰度",
        "component": "singleButton",
        "originalField": "resolution",
        "default": "2K",
        "enum": [
          {
            "value": "1K",
            "label": "1K"
          },
          {
            "value": "2K",
            "label": "2K"
          },
          {
            "value": "4K",
            "label": "4K"
          }
        ],
        "activeWhen": {
          "output_format": [
            "jpeg",
            "png",
            "webp",
            "svg"
          ]
        },
        "lockedWhen": {
          "ratio": "auto"
        },
        "lockedHint": "比例为 Auto 时由模型自动决定尺寸"
      },
      "ratio": {
        "key": "ratio",
        "label": "比例",
        "component": "singleButton",
        "originalField": "ratio",
        "default": "16:9",
        "enum": [
          {
            "value": "auto",
            "label": "Auto"
          },
          {
            "value": "1:1",
            "label": "1:1"
          },
          {
            "value": "16:9",
            "label": "16:9"
          },
          {
            "value": "9:16",
            "label": "9:16"
          },
          {
            "value": "3:4",
            "label": "3:4"
          },
          {
            "value": "4:3",
            "label": "4:3"
          },
          {
            "value": "3:2",
            "label": "3:2"
          },
          {
            "value": "2:3",
            "label": "2:3"
          },
          {
            "value": "5:4",
            "label": "5:4"
          },
          {
            "value": "4:5",
            "label": "4:5"
          },
          {
            "value": "2:1",
            "label": "2:1"
          },
          {
            "value": "1:2",
            "label": "1:2"
          },
          {
            "value": "21:9",
            "label": "21:9"
          },
          {
            "value": "9:21",
            "label": "9:21"
          }
        ],
        "activeWhen": {
          "output_format": [
            "jpeg",
            "png",
            "webp",
            "svg"
          ]
        }
      },
      "background": {
        "key": "background",
        "label": "背景",
        "component": "singleButton",
        "originalField": "background",
        "default": "auto",
        "enum": [
          {
            "value": "auto",
            "label": "自动"
          },
          {
            "value": "opaque",
            "label": "保留背景"
          },
          {
            "value": "transparent",
            "label": "透明背景"
          }
        ]
      },
      "output_format": {
        "key": "output_format",
        "label": "输出格式",
        "component": "singleButton",
        "default": "png",
        "enum": [
          {
            "value": "jpeg",
            "label": "JPEG"
          },
          {
            "value": "png",
            "label": "PNG"
          },
          {
            "value": "gif",
            "label": "GIF"
          },
          {
            "value": "webp",
            "label": "WebP"
          }
        ]
      },
      "frame_count": {
        "key": "frame_count",
        "label": "帧数",
        "component": "slider",
        "default": 9,
        "min": 2,
        "max": 16,
        "step": 1,
        "activeWhen": {
          "output_format": "gif"
        }
      },
      "frame_duration_ms": {
        "key": "frame_duration_ms",
        "label": "每帧时长",
        "component": "slider",
        "default": 200,
        "min": 20,
        "max": 2000,
        "step": 10,
        "activeWhen": {
          "output_format": "gif"
        }
      },
      "frame_size": {
        "key": "frame_size",
        "label": "尺寸",
        "component": "singleButton",
        "originalField": "frame_size",
        "default": "512x512",
        "enum": [
          {
            "value": "288x288",
            "label": "288 × 288"
          },
          {
            "value": "384x384",
            "label": "384 × 384"
          },
          {
            "value": "512x288",
            "label": "512 × 288"
          },
          {
            "value": "288x512",
            "label": "288 × 512"
          },
          {
            "value": "512x512",
            "label": "512 × 512"
          },
          {
            "value": "768x768",
            "label": "768 × 768"
          }
        ],
        "activeWhen": {
          "output_format": "gif"
        }
      }
    },
    "ratios": [
      "auto",
      "1:1",
      "16:9",
      "9:16",
      "3:4",
      "4:3",
      "3:2",
      "2:3",
      "5:4",
      "4:5",
      "2:1",
      "1:2",
      "21:9",
      "9:21"
    ],
    "ratioDefault": "16:9",
    "resolution": [
      "1K",
      "2K",
      "4K"
    ],
    "resolutionDefault": "2K",
    "quality": [
      "low",
      "medium",
      "high",
      "xhigh",
      "max"
    ],
    "qualityDefault": "medium",
    "modelSettings": [
      "ratio",
      "quality",
      "resolution",
      "frame_size",
      "output_format",
      "frame_count",
      "frame_duration_ms",
      "background"
    ],
    "settingsRules": [
      {
        "when": {
          "output_format": "gif",
          "frame_size": "768x768"
        },
        "override": {
          "frame_count": {
            "max": 12
          }
        }
      }
    ],
    "rules": [
      {
        "require": [
          "prompt",
          "media"
        ],
        "mode": "any"
      }
    ],
    "imageRefMin": 0,
    "imageRefMax": 14
  },
  {
    "key": "lib-image-2.6-s",
    "name": "Lib Image 2.6 Pro",
    "vendor": "lib-image",
    "modality": "image",
    "description": "注重画面细节与复杂指令理解，适合精细创作",
    "labels": [
      "上新"
    ],
    "counts": [
      1,
      2,
      4
    ],
    "fixedCount": false,
    "supportedModes": [
      "text2image",
      "image2image"
    ],
    "modeItems": {
      "image2image": [
        0,
        14
      ]
    },
    "settings": [
      "ratio",
      "quality",
      "resolution",
      "frame_size"
    ],
    "advancedSettings": [],
    "properties": {
      "quality": {
        "key": "quality",
        "label": "画质",
        "component": "singleButton",
        "originalField": "quality",
        "default": "medium",
        "enum": [
          {
            "value": "low",
            "label": "低画质"
          },
          {
            "value": "medium",
            "label": "标准画质"
          },
          {
            "value": "high",
            "label": "高画质"
          },
          {
            "value": "xhigh",
            "label": "超高画质"
          },
          {
            "value": "max",
            "label": "极致画质"
          }
        ]
      },
      "resolution": {
        "key": "resolution",
        "label": "清晰度",
        "component": "singleButton",
        "originalField": "resolution",
        "default": "2K",
        "enum": [
          {
            "value": "1K",
            "label": "1K"
          },
          {
            "value": "2K",
            "label": "2K"
          },
          {
            "value": "4K",
            "label": "4K"
          }
        ],
        "activeWhen": {
          "output_format": [
            "jpeg",
            "png",
            "webp",
            "svg"
          ]
        },
        "lockedWhen": {
          "ratio": "auto"
        },
        "lockedHint": "比例为自动时，由模型自动决定尺寸"
      },
      "ratio": {
        "key": "ratio",
        "label": "比例",
        "component": "singleButton",
        "originalField": "ratio",
        "default": "16:9",
        "enum": [
          {
            "value": "auto",
            "label": "自动"
          },
          {
            "value": "1:1",
            "label": "1:1"
          },
          {
            "value": "16:9",
            "label": "16:9"
          },
          {
            "value": "9:16",
            "label": "9:16"
          },
          {
            "value": "3:4",
            "label": "3:4"
          },
          {
            "value": "4:3",
            "label": "4:3"
          },
          {
            "value": "3:2",
            "label": "3:2"
          },
          {
            "value": "2:3",
            "label": "2:3"
          },
          {
            "value": "5:4",
            "label": "5:4"
          },
          {
            "value": "4:5",
            "label": "4:5"
          },
          {
            "value": "2:1",
            "label": "2:1"
          },
          {
            "value": "1:2",
            "label": "1:2"
          },
          {
            "value": "21:9",
            "label": "21:9"
          },
          {
            "value": "9:21",
            "label": "9:21"
          }
        ],
        "activeWhen": {
          "output_format": [
            "jpeg",
            "png",
            "webp",
            "svg"
          ]
        }
      },
      "background": {
        "key": "background",
        "label": "背景",
        "component": "singleButton",
        "originalField": "background",
        "default": "auto",
        "enum": [
          {
            "value": "auto",
            "label": "自动"
          },
          {
            "value": "opaque",
            "label": "保留背景"
          },
          {
            "value": "transparent",
            "label": "透明背景"
          }
        ]
      },
      "output_format": {
        "key": "output_format",
        "label": "输出格式",
        "component": "singleButton",
        "default": "png",
        "enum": [
          {
            "value": "jpeg",
            "label": "JPEG"
          },
          {
            "value": "png",
            "label": "PNG"
          },
          {
            "value": "gif",
            "label": "GIF"
          },
          {
            "value": "webp",
            "label": "WebP"
          }
        ]
      },
      "frame_count": {
        "key": "frame_count",
        "label": "帧数",
        "component": "slider",
        "default": 9,
        "min": 2,
        "max": 16,
        "step": 1,
        "activeWhen": {
          "output_format": "gif"
        }
      },
      "frame_duration_ms": {
        "key": "frame_duration_ms",
        "label": "每帧时长",
        "component": "slider",
        "default": 200,
        "min": 20,
        "max": 2000,
        "step": 10,
        "activeWhen": {
          "output_format": "gif"
        }
      },
      "frame_size": {
        "key": "frame_size",
        "label": "尺寸",
        "component": "singleButton",
        "originalField": "frame_size",
        "default": "512x512",
        "enum": [
          {
            "value": "288x288",
            "label": "288 × 288"
          },
          {
            "value": "384x384",
            "label": "384 × 384"
          },
          {
            "value": "512x288",
            "label": "512 × 288"
          },
          {
            "value": "288x512",
            "label": "288 × 512"
          },
          {
            "value": "512x512",
            "label": "512 × 512"
          },
          {
            "value": "768x768",
            "label": "768 × 768"
          }
        ],
        "activeWhen": {
          "output_format": "gif"
        }
      }
    },
    "ratios": [
      "auto",
      "1:1",
      "16:9",
      "9:16",
      "3:4",
      "4:3",
      "3:2",
      "2:3",
      "5:4",
      "4:5",
      "2:1",
      "1:2",
      "21:9",
      "9:21"
    ],
    "ratioDefault": "16:9",
    "resolution": [
      "1K",
      "2K",
      "4K"
    ],
    "resolutionDefault": "2K",
    "quality": [
      "low",
      "medium",
      "high",
      "xhigh",
      "max"
    ],
    "qualityDefault": "medium",
    "modelSettings": [
      "ratio",
      "quality",
      "resolution",
      "frame_size",
      "output_format",
      "frame_count",
      "frame_duration_ms",
      "background"
    ],
    "settingsRules": [
      {
        "when": {
          "output_format": "gif",
          "frame_size": "768x768"
        },
        "override": {
          "frame_count": {
            "max": 12
          }
        }
      }
    ],
    "rules": [
      {
        "require": [
          "prompt",
          "media"
        ],
        "mode": "any"
      }
    ],
    "imageRefMin": 0,
    "imageRefMax": 14
  },
  {
    "key": "kling-image-4.0",
    "name": "Kling Image 4.0",
    "vendor": "Kling",
    "modality": "image",
    "description": "擅长写实图像生成，呈现清晰细节与细腻质感",
    "labels": [
      "上新"
    ],
    "counts": [
      1,
      2,
      4
    ],
    "fixedCount": false,
    "supportedModes": [
      "text2image",
      "image2image"
    ],
    "modeItems": {
      "image2image": [
        0,
        10
      ]
    },
    "settings": [
      "result_type",
      "resolution",
      "ratio"
    ],
    "advancedSettings": [],
    "properties": {
      "result_type": {
        "key": "result_type",
        "label": "生成模式",
        "component": "singleButton",
        "originalField": "result_type",
        "default": "single",
        "enum": [
          {
            "value": "single",
            "label": "单图"
          },
          {
            "value": "series",
            "label": "组图"
          }
        ]
      },
      "ratio": {
        "key": "ratio",
        "label": "比例",
        "component": "singleButton",
        "originalField": "ratio",
        "default": "1:1",
        "enum": [
          {
            "value": "auto",
            "label": "auto"
          },
          {
            "value": "16:9",
            "label": "16:9"
          },
          {
            "value": "9:16",
            "label": "9:16"
          },
          {
            "value": "1:1",
            "label": "1:1"
          },
          {
            "value": "4:3",
            "label": "4:3"
          },
          {
            "value": "3:4",
            "label": "3:4"
          },
          {
            "value": "3:2",
            "label": "3:2"
          },
          {
            "value": "2:3",
            "label": "2:3"
          },
          {
            "value": "21:9",
            "label": "21:9"
          }
        ]
      },
      "resolution": {
        "key": "resolution",
        "label": "分辨率",
        "component": "singleButton",
        "originalField": "resolution",
        "default": "2k",
        "enum": [
          {
            "value": "2k",
            "label": "2K"
          },
          {
            "value": "4k",
            "label": "4K"
          },
          {
            "value": "8k",
            "label": "8K"
          }
        ]
      }
    },
    "ratios": [
      "auto",
      "16:9",
      "9:16",
      "1:1",
      "4:3",
      "3:4",
      "3:2",
      "2:3",
      "21:9"
    ],
    "ratioDefault": "1:1",
    "resolution": [
      "2k",
      "4k",
      "8k"
    ],
    "resolutionDefault": "2k",
    "quality": [],
    "qualityDefault": "",
    "settingsRules": [
      {
        "when": {
          "result_type": "series"
        },
        "disable": {
          "count": [
            1
          ]
        },
        "fallback": {
          "count": 2
        },
        "message": "组图至少生成 2 张"
      }
    ],
    "rules": [
      {
        "mode": "all",
        "require": [
          "prompt"
        ]
      }
    ],
    "imageRefMin": 0,
    "imageRefMax": 10
  },
  {
    "key": "doubao-seedream-5-5",
    "name": "Seedream 5.5",
    "vendor": "Seedream",
    "modality": "image",
    "description": "真实质感生图，支持稳定编辑、文生透明背景",
    "labels": [
      "上新"
    ],
    "counts": [
      1,
      2,
      4
    ],
    "fixedCount": false,
    "supportedModes": [
      "text2image",
      "image2image"
    ],
    "modeItems": {
      "image2image": [
        0,
        10
      ]
    },
    "settings": [
      "quality",
      "ratio",
      "background"
    ],
    "advancedSettings": [],
    "properties": {
      "quality": {
        "key": "quality",
        "label": "分辨率",
        "component": "singleButton",
        "originalField": "quality",
        "default": "2K",
        "enum": [
          {
            "value": "1.5K",
            "label": "1.5K"
          },
          {
            "value": "2K",
            "label": "2K"
          },
          {
            "value": "3K",
            "label": "3K"
          }
        ]
      },
      "ratio": {
        "key": "ratio",
        "label": "比例",
        "component": "singleButton",
        "originalField": "ratio",
        "default": "16:9",
        "enum": [
          {
            "value": "1:1",
            "label": "1:1"
          },
          {
            "value": "9:16",
            "label": "9:16"
          },
          {
            "value": "16:9",
            "label": "16:9"
          },
          {
            "value": "3:4",
            "label": "3:4"
          },
          {
            "value": "4:3",
            "label": "4:3"
          },
          {
            "value": "3:2",
            "label": "3:2"
          },
          {
            "value": "2:3",
            "label": "2:3"
          },
          {
            "value": "21:9",
            "label": "21:9"
          }
        ]
      },
      "background": {
        "key": "background",
        "label": "背景",
        "component": "singleButton",
        "originalField": "background",
        "default": "auto",
        "enum": [
          {
            "value": "auto",
            "label": "自动"
          },
          {
            "value": "opaque",
            "label": "保留背景"
          },
          {
            "value": "transparent",
            "label": "透明背景"
          }
        ]
      }
    },
    "ratios": [
      "1:1",
      "9:16",
      "16:9",
      "3:4",
      "4:3",
      "3:2",
      "2:3",
      "21:9"
    ],
    "ratioDefault": "16:9",
    "resolution": [],
    "resolutionDefault": "",
    "quality": [
      "1.5K",
      "2K",
      "3K"
    ],
    "qualityDefault": "2K",
    "rules": [
      {
        "require": [
          "prompt",
          "media"
        ],
        "mode": "any"
      }
    ],
    "imageRefMin": 0,
    "imageRefMax": 10
  },
  {
    "key": "minimax-h3-image",
    "name": "MiniMax H3 Image",
    "vendor": "minimax",
    "modality": "image",
    "description": "精准理解创意，支持多图参考与图像编辑",
    "labels": [],
    "counts": [
      1,
      2,
      4
    ],
    "fixedCount": false,
    "supportedModes": [
      "text2image",
      "image2image"
    ],
    "modeItems": {
      "image2image": [
        0,
        10
      ]
    },
    "settings": [
      "quality",
      "ratio"
    ],
    "advancedSettings": [],
    "properties": {
      "quality": {
        "key": "quality",
        "label": "分辨率",
        "component": "singleButton",
        "originalField": "quality",
        "default": "2K",
        "enum": [
          {
            "value": "1K",
            "label": "1K"
          },
          {
            "value": "2K",
            "label": "2K"
          },
          {
            "value": "4K",
            "label": "4K"
          }
        ]
      },
      "ratio": {
        "key": "ratio",
        "label": "比例",
        "component": "singleButton",
        "originalField": "ratio",
        "default": "16:9",
        "enum": [
          {
            "value": "1:1",
            "label": "1:1"
          },
          {
            "value": "9:16",
            "label": "9:16"
          },
          {
            "value": "16:9",
            "label": "16:9"
          },
          {
            "value": "3:4",
            "label": "3:4"
          },
          {
            "value": "4:3",
            "label": "4:3"
          },
          {
            "value": "3:2",
            "label": "3:2"
          },
          {
            "value": "2:3",
            "label": "2:3"
          },
          {
            "value": "21:9",
            "label": "21:9"
          }
        ]
      }
    },
    "ratios": [
      "1:1",
      "9:16",
      "16:9",
      "3:4",
      "4:3",
      "3:2",
      "2:3",
      "21:9"
    ],
    "ratioDefault": "16:9",
    "resolution": [],
    "resolutionDefault": "",
    "quality": [
      "1K",
      "2K",
      "4K"
    ],
    "qualityDefault": "2K",
    "rules": [
      {
        "require": [
          "prompt",
          "media"
        ],
        "mode": "any"
      }
    ],
    "imageRefMin": 0,
    "imageRefMax": 10
  },
  {
    "key": "minimax-h3-image-hs",
    "name": "MiniMax H3 Image Highspeed",
    "vendor": "minimax",
    "modality": "image",
    "description": "快速生成图像，高效呈现创意",
    "labels": [],
    "counts": [
      1,
      2,
      4
    ],
    "fixedCount": false,
    "supportedModes": [
      "text2image",
      "image2image"
    ],
    "modeItems": {
      "image2image": [
        0,
        10
      ]
    },
    "settings": [
      "quality",
      "ratio"
    ],
    "advancedSettings": [],
    "properties": {
      "quality": {
        "key": "quality",
        "label": "分辨率",
        "component": "singleButton",
        "originalField": "quality",
        "default": "2K",
        "enum": [
          {
            "value": "1K",
            "label": "1K"
          },
          {
            "value": "2K",
            "label": "2K"
          },
          {
            "value": "4K",
            "label": "4K"
          }
        ]
      },
      "ratio": {
        "key": "ratio",
        "label": "比例",
        "component": "singleButton",
        "originalField": "ratio",
        "default": "16:9",
        "enum": [
          {
            "value": "1:1",
            "label": "1:1"
          },
          {
            "value": "9:16",
            "label": "9:16"
          },
          {
            "value": "16:9",
            "label": "16:9"
          },
          {
            "value": "3:4",
            "label": "3:4"
          },
          {
            "value": "4:3",
            "label": "4:3"
          },
          {
            "value": "3:2",
            "label": "3:2"
          },
          {
            "value": "2:3",
            "label": "2:3"
          },
          {
            "value": "21:9",
            "label": "21:9"
          }
        ]
      }
    },
    "ratios": [
      "1:1",
      "9:16",
      "16:9",
      "3:4",
      "4:3",
      "3:2",
      "2:3",
      "21:9"
    ],
    "ratioDefault": "16:9",
    "resolution": [],
    "resolutionDefault": "",
    "quality": [
      "1K",
      "2K",
      "4K"
    ],
    "qualityDefault": "2K",
    "rules": [
      {
        "require": [
          "prompt",
          "media"
        ],
        "mode": "any"
      }
    ],
    "imageRefMin": 0,
    "imageRefMax": 10
  },
  {
    "key": "mj-niji8",
    "name": "Style Image Niji 8",
    "vendor": "Midjourney",
    "modality": "image",
    "description": "高速高清动漫创作，画风多样，擅长空间构图与多格漫画",
    "labels": [
      "上新"
    ],
    "counts": [
      4
    ],
    "fixedCount": true,
    "supportedModes": [
      "text2image",
      "image2image"
    ],
    "modeItems": {
      "image2image": [
        0,
        20
      ]
    },
    "settings": [
      "quality",
      "ratio",
      "mode",
      "render_speed"
    ],
    "advancedSettings": {
      "text2image": [
        "sref",
        "stylize",
        "chaos",
        "weird"
      ],
      "image2image": [
        "sref",
        "stylize",
        "iw",
        "chaos",
        "weird"
      ]
    },
    "properties": {
      "quality": {
        "key": "quality",
        "label": "画质",
        "component": "singleButton",
        "originalField": "quality",
        "default": "auto",
        "enum": [
          {
            "value": "auto",
            "label": "普通"
          },
          {
            "value": "hd",
            "label": "高清 2K"
          }
        ]
      },
      "ratio": {
        "key": "ratio",
        "label": "比例",
        "component": "singleButton",
        "originalField": "ratio",
        "default": "1:1",
        "enum": [
          {
            "value": "1:1",
            "label": "1:1"
          },
          {
            "value": "9:16",
            "label": "9:16"
          },
          {
            "value": "16:9",
            "label": "16:9"
          },
          {
            "value": "3:4",
            "label": "3:4"
          },
          {
            "value": "4:3",
            "label": "4:3"
          },
          {
            "value": "3:2",
            "label": "3:2"
          },
          {
            "value": "2:3",
            "label": "2:3"
          },
          {
            "value": "4:1",
            "label": "4:1"
          },
          {
            "value": "1:4",
            "label": "1:4"
          },
          {
            "value": "7:1",
            "label": "7:1"
          },
          {
            "value": "1:7",
            "label": "1:7"
          },
          {
            "value": "14:1",
            "label": "14:1"
          },
          {
            "value": "1:14",
            "label": "1:14"
          }
        ]
      },
      "mode": {
        "key": "mode",
        "label": "生成模式",
        "component": "singleButton",
        "originalField": "mode",
        "default": "normal",
        "enum": [
          {
            "value": "normal",
            "label": "标准"
          }
        ],
        "barOnly": true
      },
      "render_speed": {
        "key": "render_speed",
        "label": "渲染速度",
        "component": "singleButton",
        "originalField": "render_speed",
        "default": "fast",
        "enum": [
          {
            "value": "fast",
            "label": "标准"
          },
          {
            "value": "turbo",
            "label": "极速"
          }
        ]
      },
      "sref": {
        "key": "sref",
        "label": "风格参考",
        "component": "input",
        "originalField": "sref",
        "default": "",
        "tips": "支持图片链接、风格代码或 random，最多 20 个风格参考。"
      },
      "stylize": {
        "key": "stylize",
        "label": "风格化程度",
        "component": "slider",
        "originalField": "stylize",
        "default": 100,
        "min": 0,
        "max": 1000,
        "step": 1
      },
      "iw": {
        "key": "iw",
        "label": "参考图权重",
        "component": "slider",
        "originalField": "iw",
        "default": 1,
        "min": 0.5,
        "max": 3,
        "step": 0.1
      },
      "chaos": {
        "key": "chaos",
        "label": "多样性",
        "component": "slider",
        "originalField": "chaos",
        "default": 0,
        "min": 0,
        "max": 100,
        "step": 1
      },
      "weird": {
        "key": "weird",
        "label": "怪异度",
        "component": "slider",
        "originalField": "weird",
        "default": 0,
        "min": 0,
        "max": 3000,
        "step": 1
      }
    },
    "ratios": [
      "1:1",
      "9:16",
      "16:9",
      "3:4",
      "4:3",
      "3:2",
      "2:3",
      "4:1",
      "1:4",
      "7:1",
      "1:7",
      "14:1",
      "1:14"
    ],
    "ratioDefault": "1:1",
    "resolution": [],
    "resolutionDefault": "",
    "quality": [
      "auto",
      "hd"
    ],
    "qualityDefault": "auto",
    "settingsRules": [
      {
        "when": {},
        "disable": {
          "mode": [
            "draft"
          ],
          "count": [
            24
          ]
        },
        "fallback": {
          "mode": "normal",
          "count": 4
        }
      },
      {
        "when": {
          "quality": "hd"
        },
        "disable": {
          "ratio": [
            "7:1",
            "1:7",
            "14:1",
            "1:14"
          ]
        },
        "fallback": {
          "ratio": "1:1"
        }
      },
      {
        "when": {},
        "forModeTypes": [
          "image2image"
        ],
        "override": {
          "iw": {
            "min": 0.5,
            "max": 3
          }
        }
      }
    ],
    "rules": [
      {
        "require": [
          "prompt"
        ],
        "mode": "all"
      }
    ],
    "imageRefMin": 0,
    "imageRefMax": 20
  },
  {
    "key": "lib-image-2.5-s",
    "name": "Lib Image 2.5 Pro",
    "vendor": "lib-image",
    "modality": "image",
    "description": "精准生成与编辑，复杂指令稳定还原",
    "labels": [],
    "counts": [
      1,
      2,
      4
    ],
    "fixedCount": false,
    "supportedModes": [
      "text2image",
      "image2image"
    ],
    "modeItems": {
      "image2image": [
        0,
        14
      ]
    },
    "settings": [
      "quality",
      "resolution",
      "background",
      "ratio"
    ],
    "advancedSettings": [],
    "properties": {
      "quality": {
        "key": "quality",
        "label": "画质",
        "component": "singleButton",
        "originalField": "quality",
        "default": "medium",
        "enum": [
          {
            "value": "low",
            "label": "低画质"
          },
          {
            "value": "medium",
            "label": "标准画质"
          },
          {
            "value": "high",
            "label": "高画质"
          },
          {
            "value": "xhigh",
            "label": "超高画质"
          },
          {
            "value": "max",
            "label": "极致画质"
          }
        ]
      },
      "resolution": {
        "key": "resolution",
        "label": "清晰度",
        "component": "singleButton",
        "originalField": "resolution",
        "default": "2K",
        "enum": [
          {
            "value": "1K",
            "label": "1K"
          },
          {
            "value": "2K",
            "label": "2K"
          },
          {
            "value": "4K",
            "label": "4K"
          }
        ]
      },
      "ratio": {
        "key": "ratio",
        "label": "比例",
        "component": "singleButton",
        "originalField": "ratio",
        "default": "16:9",
        "enum": [
          {
            "value": "1:1",
            "label": "1:1"
          },
          {
            "value": "1:2",
            "label": "1:2"
          },
          {
            "value": "2:1",
            "label": "2:1"
          },
          {
            "value": "9:16",
            "label": "9:16"
          },
          {
            "value": "16:9",
            "label": "16:9"
          },
          {
            "value": "3:4",
            "label": "3:4"
          },
          {
            "value": "4:3",
            "label": "4:3"
          },
          {
            "value": "3:2",
            "label": "3:2"
          },
          {
            "value": "2:3",
            "label": "2:3"
          },
          {
            "value": "5:4",
            "label": "5:4"
          },
          {
            "value": "4:5",
            "label": "4:5"
          },
          {
            "value": "21:9",
            "label": "21:9"
          },
          {
            "value": "9:21",
            "label": "9:21"
          }
        ]
      },
      "background": {
        "key": "background",
        "label": "背景",
        "component": "singleButton",
        "originalField": "background",
        "default": "auto",
        "enum": [
          {
            "value": "auto",
            "label": "自动"
          },
          {
            "value": "opaque",
            "label": "保留背景"
          },
          {
            "value": "transparent",
            "label": "透明背景"
          }
        ]
      }
    },
    "ratios": [
      "1:1",
      "1:2",
      "2:1",
      "9:16",
      "16:9",
      "3:4",
      "4:3",
      "3:2",
      "2:3",
      "5:4",
      "4:5",
      "21:9",
      "9:21"
    ],
    "ratioDefault": "16:9",
    "resolution": [
      "1K",
      "2K",
      "4K"
    ],
    "resolutionDefault": "2K",
    "quality": [
      "low",
      "medium",
      "high",
      "xhigh",
      "max"
    ],
    "qualityDefault": "medium",
    "rules": [
      {
        "require": [
          "prompt",
          "media"
        ],
        "mode": "any"
      }
    ],
    "imageRefMin": 0,
    "imageRefMax": 14
  },
  {
    "key": "lib-image-2.5-f",
    "name": "Lib Image 2.5 Fast",
    "vendor": "lib-image",
    "modality": "image",
    "description": "极速高质量图像生成，兼顾效果与效率",
    "labels": [],
    "counts": [
      1,
      2,
      4
    ],
    "fixedCount": false,
    "supportedModes": [
      "text2image",
      "image2image"
    ],
    "modeItems": {
      "image2image": [
        0,
        14
      ]
    },
    "settings": [
      "quality",
      "resolution",
      "background",
      "ratio"
    ],
    "advancedSettings": [],
    "properties": {
      "quality": {
        "key": "quality",
        "label": "画质",
        "component": "singleButton",
        "originalField": "quality",
        "default": "medium",
        "enum": [
          {
            "value": "low",
            "label": "低画质"
          },
          {
            "value": "medium",
            "label": "标准画质"
          },
          {
            "value": "high",
            "label": "高画质"
          },
          {
            "value": "xhigh",
            "label": "超高画质"
          },
          {
            "value": "max",
            "label": "极致画质"
          }
        ]
      },
      "resolution": {
        "key": "resolution",
        "label": "清晰度",
        "component": "singleButton",
        "originalField": "resolution",
        "default": "2K",
        "enum": [
          {
            "value": "1K",
            "label": "1K"
          },
          {
            "value": "2K",
            "label": "2K"
          },
          {
            "value": "4K",
            "label": "4K"
          }
        ]
      },
      "ratio": {
        "key": "ratio",
        "label": "比例",
        "component": "singleButton",
        "originalField": "ratio",
        "default": "16:9",
        "enum": [
          {
            "value": "1:1",
            "label": "1:1"
          },
          {
            "value": "1:2",
            "label": "1:2"
          },
          {
            "value": "2:1",
            "label": "2:1"
          },
          {
            "value": "9:16",
            "label": "9:16"
          },
          {
            "value": "16:9",
            "label": "16:9"
          },
          {
            "value": "3:4",
            "label": "3:4"
          },
          {
            "value": "4:3",
            "label": "4:3"
          },
          {
            "value": "3:2",
            "label": "3:2"
          },
          {
            "value": "2:3",
            "label": "2:3"
          },
          {
            "value": "5:4",
            "label": "5:4"
          },
          {
            "value": "4:5",
            "label": "4:5"
          },
          {
            "value": "21:9",
            "label": "21:9"
          },
          {
            "value": "9:21",
            "label": "9:21"
          }
        ]
      },
      "background": {
        "key": "background",
        "label": "背景",
        "component": "singleButton",
        "originalField": "background",
        "default": "auto",
        "enum": [
          {
            "value": "auto",
            "label": "自动"
          },
          {
            "value": "opaque",
            "label": "保留背景"
          },
          {
            "value": "transparent",
            "label": "透明背景"
          }
        ]
      }
    },
    "ratios": [
      "1:1",
      "1:2",
      "2:1",
      "9:16",
      "16:9",
      "3:4",
      "4:3",
      "3:2",
      "2:3",
      "5:4",
      "4:5",
      "21:9",
      "9:21"
    ],
    "ratioDefault": "16:9",
    "resolution": [
      "1K",
      "2K",
      "4K"
    ],
    "resolutionDefault": "2K",
    "quality": [
      "low",
      "medium",
      "high",
      "xhigh",
      "max"
    ],
    "qualityDefault": "medium",
    "rules": [
      {
        "require": [
          "prompt",
          "media"
        ],
        "mode": "any"
      }
    ],
    "imageRefMin": 0,
    "imageRefMax": 14
  },
  {
    "key": "lib-image-2",
    "name": "Lib Image",
    "vendor": "lib-image",
    "modality": "image",
    "description": "最新图片模型、长文本能力突出",
    "labels": [],
    "counts": [
      1,
      2,
      4
    ],
    "fixedCount": false,
    "supportedModes": [
      "text2image",
      "image2image"
    ],
    "modeItems": {
      "image2image": [
        0,
        14
      ]
    },
    "settings": [
      "quality",
      "resolution",
      "ratio"
    ],
    "advancedSettings": [],
    "properties": {
      "quality": {
        "key": "quality",
        "label": "画质",
        "component": "singleButton",
        "originalField": "quality",
        "default": "medium",
        "enum": [
          {
            "value": "low",
            "label": "低画质"
          },
          {
            "value": "medium",
            "label": "标准画质"
          },
          {
            "value": "high",
            "label": "高画质"
          }
        ]
      },
      "resolution": {
        "key": "resolution",
        "label": "清晰度",
        "component": "singleButton",
        "originalField": "resolution",
        "default": "2K",
        "enum": [
          {
            "value": "1K",
            "label": "1K"
          },
          {
            "value": "2K",
            "label": "2K"
          },
          {
            "value": "4K",
            "label": "4K"
          }
        ]
      },
      "ratio": {
        "key": "ratio",
        "label": "比例",
        "component": "singleButton",
        "originalField": "ratio",
        "default": "16:9",
        "enum": [
          {
            "value": "1:1",
            "label": "1:1"
          },
          {
            "value": "1:2",
            "label": "1:2"
          },
          {
            "value": "2:1",
            "label": "2:1"
          },
          {
            "value": "9:16",
            "label": "9:16"
          },
          {
            "value": "16:9",
            "label": "16:9"
          },
          {
            "value": "3:4",
            "label": "3:4"
          },
          {
            "value": "4:3",
            "label": "4:3"
          },
          {
            "value": "3:2",
            "label": "3:2"
          },
          {
            "value": "2:3",
            "label": "2:3"
          },
          {
            "value": "5:4",
            "label": "5:4"
          },
          {
            "value": "4:5",
            "label": "4:5"
          },
          {
            "value": "21:9",
            "label": "21:9"
          },
          {
            "value": "9:21",
            "label": "9:21"
          }
        ]
      }
    },
    "ratios": [
      "1:1",
      "1:2",
      "2:1",
      "9:16",
      "16:9",
      "3:4",
      "4:3",
      "3:2",
      "2:3",
      "5:4",
      "4:5",
      "21:9",
      "9:21"
    ],
    "ratioDefault": "16:9",
    "resolution": [
      "1K",
      "2K",
      "4K"
    ],
    "resolutionDefault": "2K",
    "quality": [
      "low",
      "medium",
      "high"
    ],
    "qualityDefault": "medium",
    "rules": [
      {
        "require": [
          "prompt",
          "media"
        ],
        "mode": "any"
      }
    ],
    "imageRefMin": 0,
    "imageRefMax": 14
  },
  {
    "key": "nebula-ultra",
    "name": "General image Pro",
    "vendor": "nebula",
    "modality": "image",
    "description": "最强图片编辑模型，一致性好",
    "labels": [],
    "counts": [
      1,
      2,
      4
    ],
    "fixedCount": false,
    "supportedModes": [
      "text2image",
      "image2image"
    ],
    "modeItems": {
      "image2image": [
        0,
        7
      ]
    },
    "settings": [
      "quality",
      "ratio"
    ],
    "advancedSettings": [
      "searchable"
    ],
    "properties": {
      "quality": {
        "key": "quality",
        "label": "分辨率",
        "component": "singleButton",
        "originalField": "quality",
        "default": "2K",
        "enum": [
          {
            "value": "1K",
            "label": "1K"
          },
          {
            "value": "2K",
            "label": "2K"
          },
          {
            "value": "4K",
            "label": "4K"
          }
        ]
      },
      "ratio": {
        "key": "ratio",
        "label": "比例",
        "component": "singleButton",
        "originalField": "ratio",
        "default": "16:9",
        "enum": [
          {
            "value": "auto",
            "label": "自适应"
          },
          {
            "value": "1:1",
            "label": "1:1"
          },
          {
            "value": "9:16",
            "label": "9:16"
          },
          {
            "value": "16:9",
            "label": "16:9"
          },
          {
            "value": "3:4",
            "label": "3:4"
          },
          {
            "value": "4:3",
            "label": "4:3"
          },
          {
            "value": "3:2",
            "label": "3:2"
          },
          {
            "value": "2:3",
            "label": "2:3"
          },
          {
            "value": "4:5",
            "label": "4:5"
          },
          {
            "value": "5:4",
            "label": "5:4"
          },
          {
            "value": "21:9",
            "label": "21:9"
          }
        ]
      },
      "searchable": {
        "key": "searchable",
        "label": "联网搜索",
        "component": "switch",
        "originalField": "searchable",
        "default": 0
      }
    },
    "ratios": [
      "auto",
      "1:1",
      "9:16",
      "16:9",
      "3:4",
      "4:3",
      "3:2",
      "2:3",
      "4:5",
      "5:4",
      "21:9"
    ],
    "ratioDefault": "16:9",
    "resolution": [],
    "resolutionDefault": "",
    "quality": [
      "1K",
      "2K",
      "4K"
    ],
    "qualityDefault": "2K",
    "rules": [
      {
        "require": [
          "prompt",
          "media"
        ],
        "mode": "any"
      }
    ],
    "imageRefMin": 0,
    "imageRefMax": 7
  },
  {
    "key": "nebula-2.1",
    "name": "General image V2.1",
    "vendor": "nebula",
    "modality": "image",
    "description": "多图参考更一致，文字排版更精准",
    "labels": [],
    "counts": [
      1,
      2,
      4
    ],
    "fixedCount": false,
    "supportedModes": [
      "text2image",
      "image2image"
    ],
    "modeItems": {
      "image2image": [
        0,
        7
      ]
    },
    "settings": {
      "text2image": [
        "quality",
        "ratio"
      ],
      "image2image": [
        "quality",
        "ratio"
      ]
    },
    "advancedSettings": [
      "search_enabled"
    ],
    "properties": {
      "quality": {
        "key": "quality",
        "label": "分辨率",
        "component": "singleButton",
        "originalField": "resolution",
        "default": "2K",
        "enum": [
          {
            "value": "1K",
            "label": "1K"
          },
          {
            "value": "2K",
            "label": "2K"
          },
          {
            "value": "4K",
            "label": "4K"
          }
        ]
      },
      "ratio": {
        "key": "ratio",
        "label": "比例",
        "component": "singleButton",
        "originalField": "ratio",
        "default": "16:9",
        "enum": [
          {
            "value": "auto",
            "label": "自适应"
          },
          {
            "value": "1:1",
            "label": "1:1"
          },
          {
            "value": "9:16",
            "label": "9:16"
          },
          {
            "value": "16:9",
            "label": "16:9"
          },
          {
            "value": "3:4",
            "label": "3:4"
          },
          {
            "value": "4:3",
            "label": "4:3"
          },
          {
            "value": "3:2",
            "label": "3:2"
          },
          {
            "value": "2:3",
            "label": "2:3"
          },
          {
            "value": "4:5",
            "label": "4:5"
          },
          {
            "value": "5:4",
            "label": "5:4"
          },
          {
            "value": "8:1",
            "label": "8:1"
          },
          {
            "value": "1:8",
            "label": "1:8"
          },
          {
            "value": "4:1",
            "label": "4:1"
          },
          {
            "value": "1:4",
            "label": "1:4"
          },
          {
            "value": "21:9",
            "label": "21:9"
          }
        ]
      },
      "search_enabled": {
        "key": "search_enabled",
        "label": "联网搜索",
        "component": "switch",
        "originalField": "search_enabled",
        "default": 0
      }
    },
    "ratios": [
      "auto",
      "1:1",
      "9:16",
      "16:9",
      "3:4",
      "4:3",
      "3:2",
      "2:3",
      "4:5",
      "5:4",
      "8:1",
      "1:8",
      "4:1",
      "1:4",
      "21:9"
    ],
    "ratioDefault": "16:9",
    "resolution": [],
    "resolutionDefault": "",
    "quality": [
      "1K",
      "2K",
      "4K"
    ],
    "qualityDefault": "2K",
    "rules": [
      {
        "require": [
          "prompt",
          "media"
        ],
        "mode": "any"
      }
    ],
    "imageRefMin": 0,
    "imageRefMax": 7
  },
  {
    "key": "nebula-2-flash",
    "name": "General image V2",
    "vendor": "nebula",
    "modality": "image",
    "description": "支持联网搜索、文字准确、速度更快",
    "labels": [],
    "counts": [
      1,
      2,
      4
    ],
    "fixedCount": false,
    "supportedModes": [
      "text2image",
      "image2image"
    ],
    "modeItems": {
      "image2image": [
        0,
        7
      ]
    },
    "settings": {
      "text2image": [
        "quality",
        "ratio"
      ],
      "image2image": [
        "quality",
        "ratio"
      ]
    },
    "advancedSettings": [
      "search_enabled"
    ],
    "properties": {
      "quality": {
        "key": "quality",
        "label": "分辨率",
        "component": "singleButton",
        "originalField": "quality",
        "default": "2K",
        "enum": [
          {
            "value": "1K",
            "label": "1K"
          },
          {
            "value": "2K",
            "label": "2K"
          },
          {
            "value": "4K",
            "label": "4K"
          }
        ]
      },
      "ratio": {
        "key": "ratio",
        "label": "比例",
        "component": "singleButton",
        "originalField": "ratio",
        "default": "16:9",
        "enum": [
          {
            "value": "auto",
            "label": "自适应"
          },
          {
            "value": "1:1",
            "label": "1:1"
          },
          {
            "value": "9:16",
            "label": "9:16"
          },
          {
            "value": "16:9",
            "label": "16:9"
          },
          {
            "value": "3:4",
            "label": "3:4"
          },
          {
            "value": "4:3",
            "label": "4:3"
          },
          {
            "value": "3:2",
            "label": "3:2"
          },
          {
            "value": "2:3",
            "label": "2:3"
          },
          {
            "value": "4:5",
            "label": "4:5"
          },
          {
            "value": "5:4",
            "label": "5:4"
          },
          {
            "value": "8:1",
            "label": "8:1"
          },
          {
            "value": "1:8",
            "label": "1:8"
          },
          {
            "value": "4:1",
            "label": "4:1"
          },
          {
            "value": "1:4",
            "label": "1:4"
          },
          {
            "value": "21:9",
            "label": "21:9"
          }
        ]
      },
      "search_enabled": {
        "key": "search_enabled",
        "label": "联网搜索",
        "component": "switch",
        "originalField": "search_enabled",
        "default": 0
      }
    },
    "ratios": [
      "auto",
      "1:1",
      "9:16",
      "16:9",
      "3:4",
      "4:3",
      "3:2",
      "2:3",
      "4:5",
      "5:4",
      "8:1",
      "1:8",
      "4:1",
      "1:4",
      "21:9"
    ],
    "ratioDefault": "16:9",
    "resolution": [],
    "resolutionDefault": "",
    "quality": [
      "1K",
      "2K",
      "4K"
    ],
    "qualityDefault": "2K",
    "rules": [
      {
        "require": [
          "prompt",
          "media"
        ],
        "mode": "any"
      }
    ],
    "imageRefMin": 0,
    "imageRefMax": 7
  },
  {
    "key": "doubao-seedream-5-0-pro",
    "name": "Seedream 5.0 Pro",
    "vendor": "Seedream",
    "modality": "image",
    "description": "精准交互式编辑，支持原生多语言排版",
    "labels": [],
    "counts": [
      1,
      2,
      4
    ],
    "fixedCount": false,
    "supportedModes": [
      "text2image",
      "image2image"
    ],
    "modeItems": {
      "image2image": [
        0,
        10
      ]
    },
    "settings": [
      "quality",
      "ratio"
    ],
    "advancedSettings": [],
    "properties": {
      "quality": {
        "key": "quality",
        "label": "分辨率",
        "component": "singleButton",
        "originalField": "quality",
        "default": "2K",
        "enum": [
          {
            "value": "1K",
            "label": "1K"
          },
          {
            "value": "2K",
            "label": "2K"
          }
        ]
      },
      "ratio": {
        "key": "ratio",
        "label": "比例",
        "component": "singleButton",
        "originalField": "ratio",
        "default": "16:9",
        "enum": [
          {
            "value": "1:1",
            "label": "1:1"
          },
          {
            "value": "9:16",
            "label": "9:16"
          },
          {
            "value": "16:9",
            "label": "16:9"
          },
          {
            "value": "3:4",
            "label": "3:4"
          },
          {
            "value": "4:3",
            "label": "4:3"
          },
          {
            "value": "3:2",
            "label": "3:2"
          },
          {
            "value": "2:3",
            "label": "2:3"
          },
          {
            "value": "21:9",
            "label": "21:9"
          }
        ]
      }
    },
    "ratios": [
      "1:1",
      "9:16",
      "16:9",
      "3:4",
      "4:3",
      "3:2",
      "2:3",
      "21:9"
    ],
    "ratioDefault": "16:9",
    "resolution": [],
    "resolutionDefault": "",
    "quality": [
      "1K",
      "2K"
    ],
    "qualityDefault": "2K",
    "rules": [
      {
        "require": [
          "prompt",
          "media"
        ],
        "mode": "any"
      }
    ],
    "imageRefMin": 0,
    "imageRefMax": 10
  },
  {
    "key": "flux-3-image",
    "name": "Genesis F.3",
    "vendor": "flux",
    "modality": "image",
    "description": "角色稳定一致，支持局部与图内文字编辑",
    "labels": [],
    "counts": [
      1,
      2,
      4
    ],
    "fixedCount": false,
    "supportedModes": [
      "text2image",
      "image2image"
    ],
    "modeItems": {
      "image2image": [
        0,
        10
      ]
    },
    "settings": [
      "quality",
      "ratio"
    ],
    "advancedSettings": [],
    "properties": {
      "quality": {
        "key": "quality",
        "label": "分辨率",
        "component": "singleButton",
        "originalField": "resolution",
        "default": "2k",
        "enum": [
          {
            "value": "auto",
            "label": "自动"
          },
          {
            "value": "1k",
            "label": "1K"
          },
          {
            "value": "2k",
            "label": "2K"
          },
          {
            "value": "4k",
            "label": "4K"
          }
        ]
      },
      "ratio": {
        "key": "ratio",
        "label": "比例",
        "component": "singleButton",
        "originalField": "ratio",
        "default": "16:9",
        "enum": [
          {
            "value": "1:1",
            "label": "1:1"
          },
          {
            "value": "9:16",
            "label": "9:16"
          },
          {
            "value": "16:9",
            "label": "16:9"
          },
          {
            "value": "3:4",
            "label": "3:4"
          },
          {
            "value": "4:3",
            "label": "4:3"
          },
          {
            "value": "3:2",
            "label": "3:2"
          },
          {
            "value": "2:3",
            "label": "2:3"
          }
        ]
      }
    },
    "ratios": [
      "1:1",
      "9:16",
      "16:9",
      "3:4",
      "4:3",
      "3:2",
      "2:3"
    ],
    "ratioDefault": "16:9",
    "resolution": [],
    "resolutionDefault": "",
    "quality": [
      "auto",
      "1k",
      "2k",
      "4k"
    ],
    "qualityDefault": "2k",
    "rules": [
      {
        "require": [
          "prompt"
        ],
        "mode": "any"
      }
    ],
    "imageRefMin": 0,
    "imageRefMax": 10
  },
  {
    "key": "qwen-image-3",
    "name": "Qwen image 3.0",
    "vendor": "qwen",
    "modality": "image",
    "description": "擅长复杂版面与精准文字的高质量生图模型",
    "labels": [],
    "counts": [
      1,
      2,
      4
    ],
    "fixedCount": false,
    "supportedModes": [
      "image2image"
    ],
    "modeItems": {
      "image2image": [
        1,
        3
      ]
    },
    "settings": [
      "quality",
      "resolution",
      "ratio"
    ],
    "advancedSettings": [],
    "properties": {
      "quality": {
        "key": "quality",
        "label": "图片质量",
        "component": "singleButton",
        "originalField": "quality",
        "default": "std",
        "enum": [
          {
            "value": "std",
            "label": "标准"
          },
          {
            "value": "pro",
            "label": "Pro"
          }
        ]
      },
      "resolution": {
        "key": "resolution",
        "label": "清晰度",
        "component": "singleButton",
        "originalField": "resolution",
        "default": "2K",
        "enum": [
          {
            "value": "1K",
            "label": "1K"
          },
          {
            "value": "2K",
            "label": "2K"
          }
        ]
      },
      "ratio": {
        "key": "ratio",
        "label": "比例",
        "component": "singleButton",
        "originalField": "ratio",
        "default": "16:9",
        "enum": [
          {
            "value": "auto",
            "label": "自适应"
          },
          {
            "value": "1:1",
            "label": "1:1"
          },
          {
            "value": "9:16",
            "label": "9:16"
          },
          {
            "value": "16:9",
            "label": "16:9"
          },
          {
            "value": "3:4",
            "label": "3:4"
          },
          {
            "value": "4:3",
            "label": "4:3"
          },
          {
            "value": "3:2",
            "label": "3:2"
          },
          {
            "value": "2:3",
            "label": "2:3"
          }
        ]
      }
    },
    "ratios": [
      "auto",
      "1:1",
      "9:16",
      "16:9",
      "3:4",
      "4:3",
      "3:2",
      "2:3"
    ],
    "ratioDefault": "16:9",
    "resolution": [
      "1K",
      "2K"
    ],
    "resolutionDefault": "2K",
    "quality": [
      "std",
      "pro"
    ],
    "qualityDefault": "std",
    "rules": [
      {
        "require": [
          "prompt",
          "media"
        ],
        "mode": "any"
      }
    ],
    "imageRefMin": 1,
    "imageRefMax": 3
  },
  {
    "key": "mj-v8.2",
    "name": "Style Image V8.2",
    "vendor": "Midjourney",
    "modality": "image",
    "description": "电影感全面升级，精准还原光影、人物与真实材质",
    "labels": [],
    "counts": [
      4
    ],
    "fixedCount": true,
    "supportedModes": [
      "text2image",
      "image2image"
    ],
    "modeItems": {
      "image2image": [
        0,
        6
      ]
    },
    "settings": [
      "quality",
      "ratio"
    ],
    "advancedSettings": [
      "personalisation",
      "stylize",
      "weird",
      "chaos"
    ],
    "properties": {
      "quality": {
        "key": "quality",
        "label": "分辨率",
        "component": "singleButton",
        "originalField": "quality",
        "default": "auto",
        "enum": [
          {
            "value": "auto",
            "label": "自适应"
          }
        ]
      },
      "ratio": {
        "key": "ratio",
        "label": "比例",
        "component": "singleButton",
        "originalField": "ratio",
        "default": "16:9",
        "enum": [
          {
            "value": "1:1",
            "label": "1:1"
          },
          {
            "value": "9:16",
            "label": "9:16"
          },
          {
            "value": "16:9",
            "label": "16:9"
          },
          {
            "value": "3:4",
            "label": "3:4"
          },
          {
            "value": "4:3",
            "label": "4:3"
          },
          {
            "value": "3:2",
            "label": "3:2"
          },
          {
            "value": "2:3",
            "label": "2:3"
          }
        ]
      },
      "personalisation": {
        "key": "personalisation",
        "label": "个性化风格",
        "component": "input",
        "originalField": "personalisation",
        "default": "",
        "placeholder": "请输入你的个性化风格P值",
        "tips": "同步你的MJ专属风格在 Midjourney 中找到你的P值，复制并粘贴到右侧输入框"
      },
      "stylize": {
        "key": "stylize",
        "label": "风格化程度",
        "component": "slider",
        "originalField": "stylize",
        "default": 100,
        "min": 0,
        "max": 1000,
        "step": 50,
        "tips": "控制画面艺术化程度，越高越具创意。"
      },
      "weird": {
        "key": "weird",
        "label": "怪异度",
        "component": "slider",
        "originalField": "weird",
        "default": 50,
        "min": 0,
        "max": 3000,
        "step": 50,
        "tips": "控制画面非常规程度，越高越脑洞大。"
      },
      "chaos": {
        "key": "chaos",
        "label": "多样性",
        "component": "slider",
        "originalField": "chaos",
        "default": 5,
        "min": 0,
        "max": 100,
        "step": 5,
        "tips": "控制生成差异度，越高生成结果越随机。"
      }
    },
    "ratios": [
      "1:1",
      "9:16",
      "16:9",
      "3:4",
      "4:3",
      "3:2",
      "2:3"
    ],
    "ratioDefault": "16:9",
    "resolution": [],
    "resolutionDefault": "",
    "quality": [
      "auto"
    ],
    "qualityDefault": "auto",
    "rules": [
      {
        "require": [
          "prompt",
          "media"
        ],
        "mode": "any"
      }
    ],
    "imageRefMin": 0,
    "imageRefMax": 6
  },
  {
    "key": "mj-v8.1",
    "name": "Style Image V8.1",
    "vendor": "Midjourney",
    "modality": "image",
    "description": "生图更连贯、细节更丰富、美学水准大幅提升",
    "labels": [],
    "counts": [
      4
    ],
    "fixedCount": true,
    "supportedModes": [
      "text2image",
      "image2image"
    ],
    "modeItems": {
      "image2image": [
        0,
        6
      ]
    },
    "settings": [
      "quality",
      "ratio"
    ],
    "advancedSettings": [
      "personalisation",
      "stylize",
      "weird",
      "chaos"
    ],
    "properties": {
      "quality": {
        "key": "quality",
        "label": "分辨率",
        "component": "singleButton",
        "originalField": "quality",
        "default": "auto",
        "enum": [
          {
            "value": "auto",
            "label": "自适应"
          }
        ]
      },
      "ratio": {
        "key": "ratio",
        "label": "比例",
        "component": "singleButton",
        "originalField": "ratio",
        "default": "16:9",
        "enum": [
          {
            "value": "1:1",
            "label": "1:1"
          },
          {
            "value": "9:16",
            "label": "9:16"
          },
          {
            "value": "16:9",
            "label": "16:9"
          },
          {
            "value": "3:4",
            "label": "3:4"
          },
          {
            "value": "4:3",
            "label": "4:3"
          },
          {
            "value": "3:2",
            "label": "3:2"
          },
          {
            "value": "2:3",
            "label": "2:3"
          }
        ]
      },
      "personalisation": {
        "key": "personalisation",
        "label": "个性化风格",
        "component": "input",
        "originalField": "personalisation",
        "default": "",
        "placeholder": "请输入你的个性化风格P值",
        "tips": "同步你的MJ专属风格在 Midjourney 中找到你的P值，复制并粘贴到右侧输入框"
      },
      "stylize": {
        "key": "stylize",
        "label": "风格化程度",
        "component": "slider",
        "originalField": "stylize",
        "default": 100,
        "min": 0,
        "max": 1000,
        "step": 50,
        "tips": "控制画面艺术化程度，越高越具创意。"
      },
      "weird": {
        "key": "weird",
        "label": "怪异度",
        "component": "slider",
        "originalField": "weird",
        "default": 50,
        "min": 0,
        "max": 3000,
        "step": 50,
        "tips": "控制画面非常规程度，越高越脑洞大。"
      },
      "chaos": {
        "key": "chaos",
        "label": "多样性",
        "component": "slider",
        "originalField": "chaos",
        "default": 5,
        "min": 0,
        "max": 100,
        "step": 5,
        "tips": "控制生成差异度，越高生成结果越随机。"
      }
    },
    "ratios": [
      "1:1",
      "9:16",
      "16:9",
      "3:4",
      "4:3",
      "3:2",
      "2:3"
    ],
    "ratioDefault": "16:9",
    "resolution": [],
    "resolutionDefault": "",
    "quality": [
      "auto"
    ],
    "qualityDefault": "auto",
    "rules": [
      {
        "require": [
          "prompt",
          "media"
        ],
        "mode": "any"
      }
    ],
    "imageRefMin": 0,
    "imageRefMax": 6
  },
  {
    "key": "mj-v7",
    "name": "Style Image V7",
    "vendor": "Midjourney",
    "modality": "image",
    "description": "最佳美学，电影质感，创意能力强",
    "labels": [],
    "counts": [
      4
    ],
    "fixedCount": true,
    "supportedModes": [
      "text2image",
      "image2image"
    ],
    "modeItems": {
      "image2image": [
        0,
        6
      ]
    },
    "settings": [
      "quality",
      "ratio"
    ],
    "advancedSettings": [
      "personalisation",
      "stylize",
      "weird",
      "chaos"
    ],
    "properties": {
      "quality": {
        "key": "quality",
        "label": "分辨率",
        "component": "singleButton",
        "originalField": "quality",
        "default": "auto",
        "enum": [
          {
            "value": "auto",
            "label": "自适应"
          }
        ]
      },
      "ratio": {
        "key": "ratio",
        "label": "比例",
        "component": "singleButton",
        "originalField": "ratio",
        "default": "16:9",
        "enum": [
          {
            "value": "1:1",
            "label": "1:1"
          },
          {
            "value": "9:16",
            "label": "9:16"
          },
          {
            "value": "16:9",
            "label": "16:9"
          },
          {
            "value": "3:4",
            "label": "3:4"
          },
          {
            "value": "4:3",
            "label": "4:3"
          },
          {
            "value": "3:2",
            "label": "3:2"
          },
          {
            "value": "2:3",
            "label": "2:3"
          }
        ]
      },
      "personalisation": {
        "key": "personalisation",
        "label": "个性化风格",
        "component": "input",
        "originalField": "personalisation",
        "default": "",
        "placeholder": "请输入你的个性化风格P值",
        "tips": "同步你的MJ专属风格在 Midjourney 中找到你的P值，复制并粘贴到右侧输入框"
      },
      "stylize": {
        "key": "stylize",
        "label": "风格化程度",
        "component": "slider",
        "originalField": "stylize",
        "default": 100,
        "min": 0,
        "max": 1000,
        "step": 50,
        "tips": "控制画面艺术化程度，越高越具创意。"
      },
      "weird": {
        "key": "weird",
        "label": "怪异度",
        "component": "slider",
        "originalField": "weird",
        "default": 50,
        "min": 0,
        "max": 3000,
        "step": 50,
        "tips": "控制画面非常规程度，越高越脑洞大。"
      },
      "chaos": {
        "key": "chaos",
        "label": "多样性",
        "component": "slider",
        "originalField": "chaos",
        "default": 5,
        "min": 0,
        "max": 100,
        "step": 5,
        "tips": "控制生成差异度，越高生成结果越随机。"
      }
    },
    "ratios": [
      "1:1",
      "9:16",
      "16:9",
      "3:4",
      "4:3",
      "3:2",
      "2:3"
    ],
    "ratioDefault": "16:9",
    "resolution": [],
    "resolutionDefault": "",
    "quality": [
      "auto"
    ],
    "qualityDefault": "auto",
    "rules": [
      {
        "require": [
          "prompt",
          "media"
        ],
        "mode": "any"
      }
    ],
    "imageRefMin": 0,
    "imageRefMax": 6
  },
  {
    "key": "mj-niji7",
    "name": "Style Image Niji 7",
    "vendor": "Midjourney",
    "modality": "image",
    "description": "动漫高审美模型，风格多样",
    "labels": [],
    "counts": [
      4
    ],
    "fixedCount": true,
    "supportedModes": [
      "text2image",
      "image2image"
    ],
    "modeItems": {
      "image2image": [
        0,
        4
      ]
    },
    "settings": [
      "quality",
      "ratio"
    ],
    "advancedSettings": [
      "personalisation",
      "stylize",
      "weird",
      "chaos"
    ],
    "properties": {
      "quality": {
        "key": "quality",
        "label": "分辨率",
        "component": "singleButton",
        "originalField": "quality",
        "default": "auto",
        "enum": [
          {
            "value": "auto",
            "label": "自适应"
          }
        ]
      },
      "ratio": {
        "key": "ratio",
        "label": "比例",
        "component": "singleButton",
        "originalField": "ratio",
        "default": "16:9",
        "enum": [
          {
            "value": "1:1",
            "label": "1:1"
          },
          {
            "value": "9:16",
            "label": "9:16"
          },
          {
            "value": "16:9",
            "label": "16:9"
          },
          {
            "value": "3:4",
            "label": "3:4"
          },
          {
            "value": "4:3",
            "label": "4:3"
          },
          {
            "value": "3:2",
            "label": "3:2"
          },
          {
            "value": "2:3",
            "label": "2:3"
          }
        ]
      },
      "personalisation": {
        "key": "personalisation",
        "label": "个性化风格",
        "component": "input",
        "originalField": "personalisation",
        "default": "",
        "tips": "同步你的MJ专属风格在 Midjourney 中找到你的P值，复制并粘贴到右侧输入框"
      },
      "stylize": {
        "key": "stylize",
        "label": "风格化程度",
        "component": "slider",
        "originalField": "stylize",
        "default": 100,
        "min": 0,
        "max": 1000,
        "step": 50,
        "tips": "控制画面艺术化程度，越高越具创意。"
      },
      "weird": {
        "key": "weird",
        "label": "怪异度",
        "component": "slider",
        "originalField": "weird",
        "default": 100,
        "min": 0,
        "max": 3000,
        "step": 50,
        "tips": "控制画面非常规程度，越高越脑洞大。"
      },
      "chaos": {
        "key": "chaos",
        "label": "多样性",
        "component": "slider",
        "originalField": "chaos",
        "default": 5,
        "min": 0,
        "max": 100,
        "step": 5,
        "tips": "控制生成差异度，越高生成结果越随机。"
      }
    },
    "ratios": [
      "1:1",
      "9:16",
      "16:9",
      "3:4",
      "4:3",
      "3:2",
      "2:3"
    ],
    "ratioDefault": "16:9",
    "resolution": [],
    "resolutionDefault": "",
    "quality": [
      "auto"
    ],
    "qualityDefault": "auto",
    "rules": [
      {
        "require": [
          "prompt",
          "media"
        ],
        "mode": "any"
      }
    ],
    "imageRefMin": 0,
    "imageRefMax": 4
  },
  {
    "key": "jimeng-4.6",
    "name": "Seedream 4.6",
    "vendor": "Seedream",
    "modality": "image",
    "description": "提升人像一致性、平面设计效果",
    "labels": [],
    "counts": [
      1,
      2,
      4
    ],
    "fixedCount": false,
    "supportedModes": [
      "text2image",
      "image2image"
    ],
    "modeItems": {
      "image2image": [
        0,
        6
      ]
    },
    "settings": [
      "quality",
      "ratio"
    ],
    "advancedSettings": [
      "sequential"
    ],
    "properties": {
      "quality": {
        "key": "quality",
        "label": "分辨率",
        "component": "singleButton",
        "originalField": "quality",
        "default": "2K",
        "enum": [
          {
            "value": "2K",
            "label": "2K"
          },
          {
            "value": "4K",
            "label": "4K"
          }
        ]
      },
      "ratio": {
        "key": "ratio",
        "label": "比例",
        "component": "singleButton",
        "originalField": "ratio",
        "default": "16:9",
        "enum": [
          {
            "value": "1:1",
            "label": "1:1"
          },
          {
            "value": "9:16",
            "label": "9:16"
          },
          {
            "value": "16:9",
            "label": "16:9"
          },
          {
            "value": "3:4",
            "label": "3:4"
          },
          {
            "value": "4:3",
            "label": "4:3"
          },
          {
            "value": "3:2",
            "label": "3:2"
          },
          {
            "value": "2:3",
            "label": "2:3"
          },
          {
            "value": "21:9",
            "label": "21:9"
          },
          {
            "value": "9:21",
            "label": "9:21"
          }
        ]
      },
      "sequential": {
        "key": "sequential",
        "label": "组图模式",
        "component": "switch",
        "originalField": "sequential",
        "default": 1,
        "tips": "开启后，模型会根据用户提供的提示词自主判断是否返回组图以及组图包含的图片数量。"
      }
    },
    "ratios": [
      "1:1",
      "9:16",
      "16:9",
      "3:4",
      "4:3",
      "3:2",
      "2:3",
      "21:9",
      "9:21"
    ],
    "ratioDefault": "16:9",
    "resolution": [],
    "resolutionDefault": "",
    "quality": [
      "2K",
      "4K"
    ],
    "qualityDefault": "2K",
    "rules": [
      {
        "require": [
          "prompt",
          "media"
        ],
        "mode": "any"
      }
    ],
    "imageRefMin": 0,
    "imageRefMax": 6
  },
  {
    "key": "z-image",
    "name": "Z-image Turbo",
    "vendor": "zimage",
    "modality": "image",
    "description": "极速生成，适合真实感图片",
    "labels": [],
    "counts": [
      1,
      2,
      4
    ],
    "fixedCount": false,
    "supportedModes": [
      "text2image",
      "image2image"
    ],
    "modeItems": {
      "image2image": [
        0,
        1
      ]
    },
    "settings": [
      "quality",
      "ratio"
    ],
    "advancedSettings": [],
    "properties": {
      "quality": {
        "key": "quality",
        "label": "分辨率",
        "component": "singleButton",
        "originalField": "quality",
        "default": "1K",
        "enum": [
          {
            "value": "1K",
            "label": "1K"
          },
          {
            "value": "2K",
            "label": "2K"
          },
          {
            "value": "4K",
            "label": "4K"
          }
        ]
      },
      "ratio": {
        "key": "ratio",
        "label": "比例",
        "component": "singleButton",
        "originalField": "ratio",
        "default": "16:9",
        "enum": [
          {
            "value": "1:1",
            "label": "1:1"
          },
          {
            "value": "9:16",
            "label": "9:16"
          },
          {
            "value": "16:9",
            "label": "16:9"
          },
          {
            "value": "3:4",
            "label": "3:4"
          },
          {
            "value": "4:3",
            "label": "4:3"
          }
        ]
      }
    },
    "ratios": [
      "1:1",
      "9:16",
      "16:9",
      "3:4",
      "4:3"
    ],
    "ratioDefault": "16:9",
    "resolution": [],
    "resolutionDefault": "",
    "quality": [
      "1K",
      "2K",
      "4K"
    ],
    "qualityDefault": "1K",
    "rules": [
      {
        "require": [
          "prompt",
          "media"
        ],
        "mode": "any"
      }
    ],
    "imageRefMin": 0,
    "imageRefMax": 1
  },
  {
    "key": "qwen",
    "name": "Qwen Image",
    "vendor": "qwen",
    "modality": "image",
    "description": "Qwen 生图模型，文字排版能力强",
    "labels": [],
    "counts": [
      1,
      2,
      4
    ],
    "fixedCount": false,
    "supportedModes": [
      "text2image",
      "image2image"
    ],
    "modeItems": {
      "image2image": [
        0,
        2
      ]
    },
    "settings": [
      "quality",
      "ratio"
    ],
    "advancedSettings": [],
    "properties": {
      "quality": {
        "key": "quality",
        "label": "分辨率",
        "component": "singleButton",
        "originalField": "quality",
        "default": "auto",
        "enum": [
          {
            "value": "auto",
            "label": "自适应"
          }
        ]
      },
      "ratio": {
        "key": "ratio",
        "label": "比例",
        "component": "singleButton",
        "originalField": "ratio",
        "default": "16:9",
        "enum": [
          {
            "value": "1:1",
            "label": "1:1"
          },
          {
            "value": "9:16",
            "label": "9:16"
          },
          {
            "value": "16:9",
            "label": "16:9"
          },
          {
            "value": "3:4",
            "label": "3:4"
          },
          {
            "value": "4:3",
            "label": "4:3"
          },
          {
            "value": "3:2",
            "label": "3:2"
          },
          {
            "value": "2:3",
            "label": "2:3"
          }
        ]
      }
    },
    "ratios": [
      "1:1",
      "9:16",
      "16:9",
      "3:4",
      "4:3",
      "3:2",
      "2:3"
    ],
    "ratioDefault": "16:9",
    "resolution": [],
    "resolutionDefault": "",
    "quality": [
      "auto"
    ],
    "qualityDefault": "auto",
    "rules": [
      {
        "require": [
          "prompt",
          "media"
        ],
        "mode": "any"
      }
    ],
    "imageRefMin": 0,
    "imageRefMax": 2
  },
  {
    "key": "qwen-edit",
    "name": "Qwen Edit",
    "vendor": "qwen",
    "modality": "image",
    "description": "Qwen系编辑模型，精细可控",
    "labels": [],
    "counts": [
      1,
      2,
      4
    ],
    "fixedCount": false,
    "supportedModes": [
      "image2image"
    ],
    "modeItems": {
      "image2image": [
        1,
        2
      ]
    },
    "settings": [
      "quality",
      "ratio"
    ],
    "advancedSettings": [],
    "properties": {
      "quality": {
        "key": "quality",
        "label": "分辨率",
        "component": "singleButton",
        "originalField": "quality",
        "default": "auto",
        "enum": [
          {
            "value": "auto",
            "label": "自适应"
          }
        ]
      },
      "ratio": {
        "key": "ratio",
        "label": "比例",
        "component": "singleButton",
        "originalField": "ratio",
        "default": "16:9",
        "enum": [
          {
            "value": "1:1",
            "label": "1:1"
          },
          {
            "value": "9:16",
            "label": "9:16"
          },
          {
            "value": "16:9",
            "label": "16:9"
          },
          {
            "value": "3:4",
            "label": "3:4"
          },
          {
            "value": "4:3",
            "label": "4:3"
          },
          {
            "value": "3:2",
            "label": "3:2"
          },
          {
            "value": "2:3",
            "label": "2:3"
          }
        ]
      }
    },
    "ratios": [
      "1:1",
      "9:16",
      "16:9",
      "3:4",
      "4:3",
      "3:2",
      "2:3"
    ],
    "ratioDefault": "16:9",
    "resolution": [],
    "resolutionDefault": "",
    "quality": [
      "auto"
    ],
    "qualityDefault": "auto",
    "rules": [
      {
        "require": [
          "prompt",
          "media"
        ],
        "mode": "any"
      }
    ],
    "imageRefMin": 1,
    "imageRefMax": 2
  },
  {
    "key": "seedream-4",
    "name": "Seedream 4.0",
    "vendor": "Seedream",
    "modality": "image",
    "description": "极速高质出图，支持中文文字与海报设计",
    "labels": [],
    "counts": [
      1,
      2,
      4
    ],
    "fixedCount": false,
    "supportedModes": [
      "text2image",
      "image2image"
    ],
    "modeItems": {
      "image2image": [
        0,
        6
      ]
    },
    "settings": [
      "quality",
      "ratio"
    ],
    "advancedSettings": [
      "sequential"
    ],
    "properties": {
      "quality": {
        "key": "quality",
        "label": "分辨率",
        "component": "singleButton",
        "originalField": "quality",
        "default": "2K",
        "enum": [
          {
            "value": "2K",
            "label": "2K"
          },
          {
            "value": "4K",
            "label": "4K"
          }
        ]
      },
      "ratio": {
        "key": "ratio",
        "label": "比例",
        "component": "singleButton",
        "originalField": "ratio",
        "default": "16:9",
        "enum": [
          {
            "value": "1:1",
            "label": "1:1"
          },
          {
            "value": "9:16",
            "label": "9:16"
          },
          {
            "value": "16:9",
            "label": "16:9"
          },
          {
            "value": "3:4",
            "label": "3:4"
          },
          {
            "value": "4:3",
            "label": "4:3"
          },
          {
            "value": "3:2",
            "label": "3:2"
          },
          {
            "value": "2:3",
            "label": "2:3"
          },
          {
            "value": "21:9",
            "label": "21:9"
          }
        ]
      },
      "sequential": {
        "key": "sequential",
        "label": "组图模式",
        "component": "switch",
        "originalField": "sequential",
        "default": 1,
        "tips": "开启后，模型会根据用户提供的提示词自主判断是否返回组图以及组图包含的图片数量。"
      }
    },
    "ratios": [
      "1:1",
      "9:16",
      "16:9",
      "3:4",
      "4:3",
      "3:2",
      "2:3",
      "21:9"
    ],
    "ratioDefault": "16:9",
    "resolution": [],
    "resolutionDefault": "",
    "quality": [
      "2K",
      "4K"
    ],
    "qualityDefault": "2K",
    "rules": [
      {
        "require": [
          "prompt",
          "media"
        ],
        "mode": "any"
      }
    ],
    "imageRefMin": 0,
    "imageRefMax": 6
  }
];

export const LIBTV_VIDEO_MODELS: readonly VideoCatalogModel[] = [
  {
    "key": "star-video2.5-flash",
    "name": "Seedance 2.5 Flash",
    "vendor": "star-video2.5",
    "modality": "video",
    "description": "高性价比视频创作，支持多模态参考与音画同步生成",
    "labels": [],
    "counts": [
      1,
      2,
      4
    ],
    "fixedCount": false,
    "supportedModes": [
      "text2video",
      "singleImage2video",
      "frames2video",
      "image2video",
      "mixed2video",
      "audio2video",
      "videoEdit2video",
      "videoExtend2video"
    ],
    "modeItems": {
      "singleImage2video": [
        1,
        1
      ],
      "frames2video": [
        1,
        2
      ],
      "image2video": [
        1,
        10
      ],
      "mixed2video": [
        1,
        20
      ],
      "audio2video": [
        1,
        5
      ],
      "videoEdit2video": [
        1,
        1
      ],
      "videoExtend2video": [
        1,
        20
      ]
    },
    "settings": {
      "text2video": [
        "ratio",
        "resolution",
        "duration",
        "enableSound",
        "enablePortraitCheck"
      ],
      "singleImage2video": [
        "ratio",
        "resolution",
        "duration",
        "enableSound",
        "enablePortraitCheck"
      ],
      "frames2video": [
        "ratio",
        "resolution",
        "duration",
        "enableSound",
        "enablePortraitCheck"
      ],
      "image2video": [
        "ratio",
        "resolution",
        "duration",
        "enableSound",
        "enablePortraitCheck"
      ],
      "mixed2video": [
        "ratio",
        "resolution",
        "duration",
        "enableSound",
        "enablePortraitCheck"
      ],
      "audio2video": [
        "ratio",
        "resolution",
        "duration",
        "enableSound",
        "enablePortraitCheck"
      ],
      "videoEdit2video": [
        "ratio_auto",
        "resolution",
        "duration_auto",
        "enableSound",
        "enablePortraitCheck"
      ],
      "videoExtend2video": [
        "ratio",
        "resolution",
        "duration",
        "enableSound",
        "enablePortraitCheck"
      ]
    },
    "advancedSettings": [
      "searchEnabled",
      "autoCompliance"
    ],
    "properties": {
      "ratio": {
        "key": "ratio",
        "label": "比例",
        "component": "singleButton",
        "originalField": "ratio",
        "default": "adaptive",
        "enum": [
          {
            "value": "adaptive",
            "label": "Auto"
          },
          {
            "value": "16:9",
            "label": "16:9"
          },
          {
            "value": "9:16",
            "label": "9:16"
          },
          {
            "value": "4:3",
            "label": "4:3"
          },
          {
            "value": "1:1",
            "label": "1:1"
          },
          {
            "value": "3:4",
            "label": "3:4"
          },
          {
            "value": "21:9",
            "label": "21:9"
          }
        ]
      },
      "ratio_auto": {
        "key": "ratio_auto",
        "label": "比例",
        "component": "singleButton",
        "originalField": "ratio",
        "default": "adaptive",
        "enum": [
          {
            "value": "adaptive",
            "label": "Auto"
          }
        ]
      },
      "resolution": {
        "key": "resolution",
        "label": "清晰度",
        "component": "singleButton",
        "originalField": "resolution",
        "default": "720p",
        "enum": [
          {
            "value": "480p",
            "label": "480P"
          },
          {
            "value": "720p",
            "label": "720P"
          }
        ]
      },
      "duration": {
        "key": "duration",
        "label": "视频时长",
        "component": "slider",
        "originalField": "duration",
        "default": 5,
        "min": 4,
        "max": 30,
        "step": 1
      },
      "duration_auto": {
        "key": "duration_auto",
        "label": "视频时长",
        "component": "singleButton",
        "originalField": "duration",
        "default": 0,
        "enum": [
          {
            "value": 0,
            "label": "Auto"
          }
        ]
      },
      "enableSound": {
        "key": "enableSound",
        "label": "生成音频",
        "component": "singleButton",
        "originalField": "enableSound",
        "default": "on",
        "enum": [
          {
            "value": "on",
            "label": "开启"
          },
          {
            "value": "off",
            "label": "关闭"
          }
        ],
        "tips": "为生成的视频添加音频内容"
      },
      "enablePortraitCheck": {
        "key": "enablePortraitCheck",
        "label": "Seedance 真人自动审核",
        "component": "switch",
        "originalField": "enablePortraitCheck",
        "default": 1,
        "tips": "开启后自动校验真人内容，提升生成成功率。关闭后，此节点保持关闭，直到手动开启。"
      },
      "searchEnabled": {
        "key": "searchEnabled",
        "label": "联网搜索",
        "component": "switch",
        "originalField": "search_enabled",
        "default": 1
      },
      "autoCompliance": {
        "key": "autoCompliance",
        "label": "自动校验素材",
        "component": "switch",
        "default": 1,
        "tips": "开启后自动校验素材合规性，提升真人视频生成成功率；非真人生成可关闭，跳过检测节省耗时。"
      }
    },
    "ratios": [
      "adaptive",
      "16:9",
      "9:16",
      "4:3",
      "1:1",
      "3:4",
      "21:9"
    ],
    "ratioDefault": "adaptive",
    "resolution": [
      "480p",
      "720p"
    ],
    "resolutionDefault": "720p",
    "quality": [],
    "qualityDefault": "",
    "mixed2videoConfig": {
      "videoMax": 5,
      "imageMax": 10,
      "audioMax": 5
    },
    "videoEdit2videoConfig": {
      "videoMax": 1,
      "imageMaxWithVideo": 10
    },
    "rules": [
      {
        "require": [
          "prompt",
          "media"
        ],
        "mode": "any"
      },
      {
        "require": [
          "prompt"
        ],
        "forModeTypes": [
          "text2video"
        ]
      }
    ],
    "kind": "range",
    "min": 4,
    "max": 30,
    "platform": "star-video2.5",
    "label": "Seedance 2.5 Flash（4-30s）"
  },
  {
    "key": "star-video2.5",
    "name": "Seedance 2.5",
    "vendor": "star-video2.5",
    "modality": "video",
    "description": "最强视频模型，全能参考，30s音画同步",
    "labels": [],
    "counts": [
      1,
      2,
      4
    ],
    "fixedCount": false,
    "supportedModes": [
      "text2video",
      "singleImage2video",
      "frames2video",
      "image2video",
      "mixed2video",
      "audio2video",
      "videoEdit2video",
      "videoExtend2video"
    ],
    "modeItems": {
      "singleImage2video": [
        1,
        1
      ],
      "frames2video": [
        1,
        2
      ],
      "image2video": [
        1,
        30
      ],
      "mixed2video": [
        1,
        50
      ],
      "audio2video": [
        1,
        10
      ],
      "videoEdit2video": [
        1,
        1
      ],
      "videoExtend2video": [
        1,
        50
      ]
    },
    "settings": {
      "text2video": [
        "ratio",
        "resolution",
        "duration",
        "enableSound",
        "enablePortraitCheck"
      ],
      "singleImage2video": [
        "ratio",
        "resolution",
        "duration",
        "enableSound",
        "enablePortraitCheck"
      ],
      "frames2video": [
        "ratio",
        "resolution",
        "duration",
        "enableSound",
        "enablePortraitCheck"
      ],
      "image2video": [
        "ratio",
        "resolution",
        "duration",
        "enableSound",
        "enablePortraitCheck"
      ],
      "mixed2video": [
        "ratio",
        "resolution",
        "duration",
        "enableSound",
        "enablePortraitCheck"
      ],
      "audio2video": [
        "ratio",
        "resolution",
        "duration",
        "enableSound",
        "enablePortraitCheck"
      ],
      "videoEdit2video": [
        "ratio_auto",
        "resolution",
        "duration_auto",
        "enableSound",
        "enablePortraitCheck"
      ],
      "videoExtend2video": [
        "ratio",
        "resolution",
        "duration",
        "enableSound",
        "enablePortraitCheck"
      ]
    },
    "advancedSettings": [
      "searchEnabled",
      "autoCompliance"
    ],
    "properties": {
      "ratio": {
        "key": "ratio",
        "label": "比例",
        "component": "singleButton",
        "originalField": "ratio",
        "default": "adaptive",
        "enum": [
          {
            "value": "adaptive",
            "label": "Auto"
          },
          {
            "value": "16:9",
            "label": "16:9"
          },
          {
            "value": "9:16",
            "label": "9:16"
          },
          {
            "value": "4:3",
            "label": "4:3"
          },
          {
            "value": "1:1",
            "label": "1:1"
          },
          {
            "value": "3:4",
            "label": "3:4"
          },
          {
            "value": "21:9",
            "label": "21:9"
          }
        ]
      },
      "ratio_auto": {
        "key": "ratio_auto",
        "label": "比例",
        "component": "singleButton",
        "originalField": "ratio",
        "default": "adaptive",
        "enum": [
          {
            "value": "adaptive",
            "label": "Auto"
          }
        ]
      },
      "resolution": {
        "key": "resolution",
        "label": "清晰度",
        "component": "singleButton",
        "originalField": "resolution",
        "default": "720p",
        "enum": [
          {
            "value": "480p",
            "label": "480P"
          },
          {
            "value": "720p",
            "label": "720P"
          },
          {
            "value": "1080p",
            "label": "1080P"
          },
          {
            "value": "4k",
            "label": "4K"
          }
        ]
      },
      "duration": {
        "key": "duration",
        "label": "视频时长",
        "component": "slider",
        "originalField": "duration",
        "default": 5,
        "min": 4,
        "max": 30,
        "step": 1
      },
      "duration_auto": {
        "key": "duration_auto",
        "label": "视频时长",
        "component": "singleButton",
        "originalField": "duration",
        "default": 0,
        "enum": [
          {
            "value": 0,
            "label": "Auto"
          }
        ]
      },
      "enableSound": {
        "key": "enableSound",
        "label": "生成音频",
        "component": "singleButton",
        "originalField": "enableSound",
        "default": "on",
        "enum": [
          {
            "value": "on",
            "label": "开启"
          },
          {
            "value": "off",
            "label": "关闭"
          }
        ],
        "tips": "为生成的视频添加音频内容"
      },
      "enablePortraitCheck": {
        "key": "enablePortraitCheck",
        "label": "真人自动校验",
        "component": "switch",
        "originalField": "enablePortraitCheck",
        "default": 1,
        "tips": "开启后自动校验真人内容，提升生成成功率。关闭后，此节点保持关闭，直到手动开启。"
      },
      "searchEnabled": {
        "key": "searchEnabled",
        "label": "联网搜索",
        "component": "switch",
        "originalField": "search_enabled",
        "default": 1
      },
      "autoCompliance": {
        "key": "autoCompliance",
        "label": "自动校验素材",
        "component": "switch",
        "default": 1,
        "tips": "开启后自动校验素材合规性，提升真人视频生成成功率；非真人生成可关闭，跳过检测节省耗时。"
      }
    },
    "ratios": [
      "adaptive",
      "16:9",
      "9:16",
      "4:3",
      "1:1",
      "3:4",
      "21:9"
    ],
    "ratioDefault": "adaptive",
    "resolution": [
      "480p",
      "720p",
      "1080p",
      "4k"
    ],
    "resolutionDefault": "720p",
    "quality": [],
    "qualityDefault": "",
    "mixed2videoConfig": {
      "videoMax": 10,
      "imageMax": 30,
      "audioMax": 10
    },
    "videoEdit2videoConfig": {
      "videoMax": 1,
      "imageMaxWithVideo": 30
    },
    "rules": [
      {
        "require": [
          "prompt",
          "media"
        ],
        "mode": "any"
      },
      {
        "require": [
          "prompt"
        ],
        "forModeTypes": [
          "text2video"
        ]
      }
    ],
    "kind": "range",
    "min": 4,
    "max": 30,
    "platform": "star-video2.5",
    "label": "Seedance 2.5（4-30s）"
  },
  {
    "key": "star-video2.5-draft",
    "name": "Seedance 2.5（样片模式）",
    "vendor": "star-video2.5",
    "modality": "video",
    "description": "480P 低成本试片，满意后直出高清版本",
    "labels": [],
    "counts": [
      1,
      2,
      4
    ],
    "fixedCount": false,
    "supportedModes": [
      "text2video",
      "singleImage2video",
      "frames2video",
      "image2video",
      "mixed2video",
      "audio2video",
      "videoEdit2video",
      "videoExtend2video"
    ],
    "modeItems": {
      "singleImage2video": [
        1,
        1
      ],
      "frames2video": [
        1,
        2
      ],
      "image2video": [
        1,
        30
      ],
      "mixed2video": [
        1,
        50
      ],
      "audio2video": [
        1,
        10
      ],
      "videoEdit2video": [
        1,
        1
      ],
      "videoExtend2video": [
        1,
        50
      ]
    },
    "settings": {
      "text2video": [
        "ratio",
        "resolution",
        "duration",
        "enableSound",
        "enablePortraitCheck"
      ],
      "singleImage2video": [
        "ratio",
        "resolution",
        "duration",
        "enableSound",
        "enablePortraitCheck"
      ],
      "frames2video": [
        "ratio",
        "resolution",
        "duration",
        "enableSound",
        "enablePortraitCheck"
      ],
      "image2video": [
        "ratio",
        "resolution",
        "duration",
        "enableSound",
        "enablePortraitCheck"
      ],
      "mixed2video": [
        "ratio",
        "resolution",
        "duration",
        "enableSound",
        "enablePortraitCheck"
      ],
      "audio2video": [
        "ratio",
        "resolution",
        "duration",
        "enableSound",
        "enablePortraitCheck"
      ],
      "videoEdit2video": [
        "ratio_auto",
        "resolution",
        "duration_auto",
        "enableSound",
        "enablePortraitCheck"
      ],
      "videoExtend2video": [
        "ratio",
        "resolution",
        "duration",
        "enableSound",
        "enablePortraitCheck"
      ]
    },
    "advancedSettings": [
      "searchEnabled",
      "autoCompliance"
    ],
    "properties": {
      "ratio": {
        "key": "ratio",
        "label": "比例",
        "component": "singleButton",
        "originalField": "ratio",
        "default": "adaptive",
        "enum": [
          {
            "value": "adaptive",
            "label": "Auto"
          },
          {
            "value": "16:9",
            "label": "16:9"
          },
          {
            "value": "9:16",
            "label": "9:16"
          },
          {
            "value": "4:3",
            "label": "4:3"
          },
          {
            "value": "1:1",
            "label": "1:1"
          },
          {
            "value": "3:4",
            "label": "3:4"
          },
          {
            "value": "21:9",
            "label": "21:9"
          }
        ]
      },
      "ratio_auto": {
        "key": "ratio_auto",
        "label": "比例",
        "component": "singleButton",
        "originalField": "ratio",
        "default": "adaptive",
        "enum": [
          {
            "value": "adaptive",
            "label": "Auto"
          }
        ]
      },
      "resolution": {
        "key": "resolution",
        "label": "清晰度",
        "component": "singleButton",
        "originalField": "resolution",
        "default": "480p",
        "enum": [
          {
            "value": "480p",
            "label": "480P"
          }
        ]
      },
      "duration": {
        "key": "duration",
        "label": "视频时长",
        "component": "slider",
        "originalField": "duration",
        "default": 5,
        "min": 4,
        "max": 30,
        "step": 1
      },
      "duration_auto": {
        "key": "duration_auto",
        "label": "视频时长",
        "component": "singleButton",
        "originalField": "duration",
        "default": 0,
        "enum": [
          {
            "value": 0,
            "label": "Auto"
          }
        ]
      },
      "enableSound": {
        "key": "enableSound",
        "label": "生成音频",
        "component": "singleButton",
        "originalField": "enableSound",
        "default": "on",
        "enum": [
          {
            "value": "on",
            "label": "开启"
          },
          {
            "value": "off",
            "label": "关闭"
          }
        ],
        "tips": "为生成的视频添加音频内容"
      },
      "enablePortraitCheck": {
        "key": "enablePortraitCheck",
        "label": "真人自动校验",
        "component": "switch",
        "originalField": "enablePortraitCheck",
        "default": 1,
        "tips": "开启后自动校验真人内容，提升生成成功率。关闭后，此节点保持关闭，直到手动开启。"
      },
      "searchEnabled": {
        "key": "searchEnabled",
        "label": "联网搜索",
        "component": "switch",
        "originalField": "search_enabled",
        "default": 1
      },
      "autoCompliance": {
        "key": "autoCompliance",
        "label": "自动校验素材",
        "component": "switch",
        "default": 1,
        "tips": "开启后自动校验素材合规性，提升真人视频生成成功率；非真人生成可关闭，跳过检测节省耗时。"
      }
    },
    "ratios": [
      "adaptive",
      "16:9",
      "9:16",
      "4:3",
      "1:1",
      "3:4",
      "21:9"
    ],
    "ratioDefault": "adaptive",
    "resolution": [
      "480p"
    ],
    "resolutionDefault": "480p",
    "quality": [],
    "qualityDefault": "",
    "mixed2videoConfig": {
      "videoMax": 10,
      "imageMax": 30,
      "audioMax": 10
    },
    "videoEdit2videoConfig": {
      "videoMax": 1,
      "imageMaxWithVideo": 30
    },
    "rules": [
      {
        "require": [
          "prompt",
          "media"
        ],
        "mode": "any"
      },
      {
        "require": [
          "prompt"
        ],
        "forModeTypes": [
          "text2video"
        ]
      }
    ],
    "kind": "range",
    "min": 4,
    "max": 30,
    "platform": "star-video2.5",
    "label": "Seedance 2.5（样片模式）（4-30s）"
  },
  {
    "key": "star-video2",
    "name": "Seedance 2.0 VIP",
    "vendor": "star-video2",
    "modality": "video",
    "description": "最强视频模型，会员专属通道,15s音画同步",
    "labels": [],
    "counts": [
      1,
      2,
      4
    ],
    "fixedCount": false,
    "supportedModes": [
      "text2video",
      "singleImage2video",
      "frames2video",
      "image2video",
      "mixed2video"
    ],
    "modeItems": {
      "singleImage2video": [
        1,
        1
      ],
      "frames2video": [
        1,
        2
      ],
      "image2video": [
        1,
        9
      ],
      "mixed2video": [
        1,
        15
      ]
    },
    "settings": [
      "ratio",
      "resolution",
      "duration",
      "enableSound",
      "enablePortraitCheck"
    ],
    "advancedSettings": [
      "searchEnabled",
      "autoCompliance"
    ],
    "properties": {
      "ratio": {
        "key": "ratio",
        "label": "比例",
        "component": "singleButton",
        "originalField": "ratio",
        "default": "16:9",
        "enum": [
          {
            "value": "adaptive",
            "label": "Auto"
          },
          {
            "value": "16:9",
            "label": "16:9"
          },
          {
            "value": "9:16",
            "label": "9:16"
          },
          {
            "value": "4:3",
            "label": "4:3"
          },
          {
            "value": "1:1",
            "label": "1:1"
          },
          {
            "value": "3:4",
            "label": "3:4"
          },
          {
            "value": "21:9",
            "label": "21:9"
          }
        ]
      },
      "resolution": {
        "key": "resolution",
        "label": "清晰度",
        "component": "singleButton",
        "originalField": "resolution",
        "default": "720p",
        "enum": [
          {
            "value": "480p",
            "label": "480P"
          },
          {
            "value": "720p",
            "label": "720P"
          },
          {
            "value": "1080p",
            "label": "1080P"
          },
          {
            "value": "4k",
            "label": "4K"
          }
        ]
      },
      "duration": {
        "key": "duration",
        "label": "视频时长",
        "component": "slider",
        "originalField": "duration",
        "default": 5,
        "min": 4,
        "max": 15,
        "step": 1
      },
      "enableSound": {
        "key": "enableSound",
        "label": "生成音频",
        "component": "singleButton",
        "originalField": "enableSound",
        "default": "on",
        "enum": [
          {
            "value": "on",
            "label": "开启"
          },
          {
            "value": "off",
            "label": "关闭"
          }
        ],
        "tips": "为生成的视频添加音频内容"
      },
      "enablePortraitCheck": {
        "key": "enablePortraitCheck",
        "label": "真人自动校验",
        "component": "switch",
        "originalField": "enablePortraitCheck",
        "default": 1,
        "tips": "开启后自动校验真人内容，提升生成成功率。关闭后，此节点保持关闭，直到手动开启。"
      },
      "searchEnabled": {
        "key": "searchEnabled",
        "label": "联网搜索",
        "component": "switch",
        "originalField": "search_enabled",
        "default": 1
      },
      "autoCompliance": {
        "key": "autoCompliance",
        "label": "自动校验素材",
        "component": "switch",
        "default": 1,
        "tips": "开启后自动校验素材合规性，提升真人视频生成成功率；非真人生成可关闭，跳过检测节省耗时。"
      }
    },
    "ratios": [
      "adaptive",
      "16:9",
      "9:16",
      "4:3",
      "1:1",
      "3:4",
      "21:9"
    ],
    "ratioDefault": "16:9",
    "resolution": [
      "480p",
      "720p",
      "1080p",
      "4k"
    ],
    "resolutionDefault": "720p",
    "quality": [],
    "qualityDefault": "",
    "mixed2videoConfig": {
      "videoMax": 3,
      "imageMax": 9,
      "audioMax": 3
    },
    "rules": [
      {
        "require": [
          "prompt",
          "media"
        ],
        "mode": "any"
      },
      {
        "require": [
          "prompt"
        ],
        "forModeTypes": [
          "text2video"
        ]
      },
      {
        "whenHas": [
          "audio"
        ],
        "require": [
          "image",
          "video"
        ],
        "mode": "any",
        "message": "参考音频不能单独使用，请添加图片或视频"
      }
    ],
    "kind": "range",
    "min": 4,
    "max": 15,
    "platform": "star-video2",
    "label": "Seedance 2.0 VIP（4-15s）"
  },
  {
    "key": "magi-2",
    "name": "MAGI-2",
    "vendor": "SandAI",
    "modality": "video",
    "description": "全新顶级模型，稳控多角色，精妙演绎创意分镜",
    "labels": [],
    "counts": [
      1,
      2,
      4
    ],
    "fixedCount": false,
    "supportedModes": [
      "text2video",
      "mixed2video"
    ],
    "modeItems": {
      "text2video": [
        0,
        0
      ],
      "mixed2video": [
        1,
        20
      ]
    },
    "settings": {
      "text2video": [
        "ratio",
        "duration",
        "resolution"
      ],
      "mixed2video": [
        "ratio",
        "duration",
        "resolution"
      ]
    },
    "advancedSettings": [],
    "properties": {
      "ratio": {
        "key": "ratio",
        "label": "比例",
        "component": "singleButton",
        "originalField": "ratio",
        "default": "16:9",
        "enum": [
          {
            "value": "16:9",
            "label": "16:9"
          },
          {
            "value": "4:3",
            "label": "4:3"
          },
          {
            "value": "1:1",
            "label": "1:1"
          },
          {
            "value": "3:4",
            "label": "3:4"
          },
          {
            "value": "9:16",
            "label": "9:16"
          },
          {
            "value": "21:9",
            "label": "21:9"
          }
        ]
      },
      "duration": {
        "key": "duration",
        "label": "时长",
        "component": "slider",
        "originalField": "duration",
        "default": 5,
        "min": 4,
        "max": 30,
        "step": 1
      },
      "resolution": {
        "key": "resolution",
        "label": "分辨率",
        "component": "singleButton",
        "originalField": "resolution",
        "default": "1080p",
        "enum": [
          {
            "value": "1080p",
            "label": "1080P"
          }
        ]
      }
    },
    "ratios": [
      "16:9",
      "4:3",
      "1:1",
      "3:4",
      "9:16",
      "21:9"
    ],
    "ratioDefault": "16:9",
    "resolution": [
      "1080p"
    ],
    "resolutionDefault": "1080p",
    "quality": [],
    "qualityDefault": "",
    "mixed2videoConfig": {
      "imageMax": 10,
      "videoMax": 5,
      "audioMax": 5,
      "allowAudioOnly": true
    },
    "rules": [
      {
        "mode": "all",
        "require": [
          "prompt"
        ]
      }
    ],
    "kind": "range",
    "min": 4,
    "max": 30,
    "platform": "sandai",
    "label": "MAGI-2（4-30s）"
  },
  {
    "key": "wanx3.0",
    "name": "Wan 3.0",
    "vendor": "Wan",
    "modality": "video",
    "description": "全模态参考，支持文档与网页输入，超写实高一致性生成",
    "labels": [],
    "counts": [
      1,
      2,
      4
    ],
    "fixedCount": false,
    "supportedModes": [
      "text2video",
      "frames2video",
      "mixed2video",
      "videoExtend2video"
    ],
    "modeItems": {
      "frames2video": [
        1,
        2
      ],
      "mixed2video": [
        1,
        20
      ],
      "videoExtend2video": [
        1,
        20
      ]
    },
    "settings": {
      "text2video": [
        "ratio",
        "resolution",
        "duration",
        "enableSound"
      ],
      "frames2video": [
        "ratio",
        "resolution",
        "duration",
        "enableSound"
      ],
      "mixed2video": [
        "ratio",
        "resolution",
        "duration",
        "enableSound"
      ],
      "videoExtend2video": [
        "ratio",
        "resolution",
        "duration",
        "enableSound"
      ]
    },
    "advancedSettings": [
      "extendPrompt"
    ],
    "properties": {
      "ratio": {
        "key": "ratio",
        "label": "比例",
        "component": "singleButton",
        "originalField": "ratio",
        "default": "adaptive",
        "enum": [
          {
            "value": "adaptive",
            "label": "自适应"
          },
          {
            "value": "16:9",
            "label": "16:9"
          },
          {
            "value": "9:16",
            "label": "9:16"
          },
          {
            "value": "4:3",
            "label": "4:3"
          },
          {
            "value": "1:1",
            "label": "1:1"
          },
          {
            "value": "3:4",
            "label": "3:4"
          }
        ]
      },
      "duration": {
        "key": "duration",
        "label": "视频时长",
        "component": "slider",
        "originalField": "duration",
        "default": 5,
        "min": 2,
        "max": 30,
        "step": 1
      },
      "resolution": {
        "key": "resolution",
        "label": "清晰度",
        "component": "singleButton",
        "originalField": "resolution",
        "default": "720P",
        "enum": [
          {
            "value": "480P",
            "label": "480P"
          },
          {
            "value": "720P",
            "label": "720P"
          },
          {
            "value": "1080P",
            "label": "1080P"
          }
        ]
      },
      "enableSound": {
        "key": "enableSound",
        "label": "生成音频",
        "component": "singleButton",
        "originalField": "enableSound",
        "default": "on",
        "enum": [
          {
            "value": "on",
            "label": "开启"
          },
          {
            "value": "off",
            "label": "关闭"
          }
        ],
        "tips": "为生成的视频添加音频内容"
      },
      "extendPrompt": {
        "key": "extendPrompt",
        "label": "智能扩写",
        "component": "switch",
        "originalField": "extendPrompt",
        "default": 1,
        "tips": "Wan官方提示词扩写，关闭后生成效果大概率会下降"
      }
    },
    "ratios": [
      "adaptive",
      "16:9",
      "9:16",
      "4:3",
      "1:1",
      "3:4"
    ],
    "ratioDefault": "adaptive",
    "resolution": [
      "480P",
      "720P",
      "1080P"
    ],
    "resolutionDefault": "720P",
    "quality": [],
    "qualityDefault": "",
    "mixed2videoConfig": {
      "videoMax": 5,
      "imageMax": 10,
      "audioMax": 5,
      "allowAudioOnly": true
    },
    "rules": [
      {
        "require": [
          "prompt",
          "media"
        ],
        "mode": "any"
      },
      {
        "require": [
          "prompt"
        ],
        "forModeTypes": [
          "text2video"
        ]
      }
    ],
    "kind": "range",
    "min": 2,
    "max": 30,
    "platform": "wan",
    "label": "Wan 3.0（2-30s）"
  },
  {
    "key": "kling-v4",
    "name": "Kling 4.0",
    "vendor": "Kling",
    "modality": "video",
    "description": "高视听品质，叙事连贯，创意更控制",
    "labels": [],
    "counts": [
      1,
      2,
      4
    ],
    "fixedCount": false,
    "supportedModes": [
      "text2video",
      "multiFrame2video",
      "mixed2video",
      "videoEdit2video"
    ],
    "modeItems": {
      "multiFrame2video": [
        1,
        10
      ],
      "mixed2video": [
        1,
        15
      ],
      "videoEdit2video": [
        1,
        1
      ]
    },
    "settings": {
      "text2video": [
        "ratio",
        "duration",
        "resolution",
        "dynamic_range"
      ],
      "multiFrame2video": [
        "duration",
        "resolution",
        "dynamic_range"
      ],
      "mixed2video": [
        "ratio_auto",
        "duration",
        "resolution",
        "dynamic_range"
      ],
      "videoEdit2video": [
        "ratio_auto",
        "duration",
        "resolution",
        "dynamic_range"
      ]
    },
    "advancedSettings": [],
    "properties": {
      "ratio": {
        "key": "ratio",
        "label": "比例",
        "component": "singleButton",
        "originalField": "ratio",
        "default": "16:9",
        "enum": [
          {
            "value": "21:9",
            "label": "21:9"
          },
          {
            "value": "16:9",
            "label": "16:9"
          },
          {
            "value": "9:16",
            "label": "9:16"
          },
          {
            "value": "1:1",
            "label": "1:1"
          }
        ]
      },
      "ratio_auto": {
        "key": "ratio_auto",
        "label": "比例",
        "component": "singleButton",
        "originalField": "ratio",
        "default": "adaptive",
        "enum": [
          {
            "value": "adaptive",
            "label": "智能"
          },
          {
            "value": "21:9",
            "label": "21:9"
          },
          {
            "value": "16:9",
            "label": "16:9"
          },
          {
            "value": "9:16",
            "label": "9:16"
          },
          {
            "value": "1:1",
            "label": "1:1"
          }
        ]
      },
      "duration": {
        "key": "duration",
        "label": "时长",
        "component": "slider",
        "originalField": "duration",
        "default": 5,
        "min": 3,
        "max": 30,
        "step": 1
      },
      "resolution": {
        "key": "resolution",
        "label": "分辨率",
        "component": "singleButton",
        "originalField": "resolution",
        "default": "720p",
        "enum": [
          {
            "value": "720p",
            "label": "720P"
          },
          {
            "value": "1080p",
            "label": "1080P"
          },
          {
            "value": "4k",
            "label": "4K"
          }
        ]
      },
      "dynamic_range": {
        "key": "dynamic_range",
        "label": "动态范围",
        "component": "singleButton",
        "originalField": "dynamic_range",
        "default": "sdr",
        "enum": [
          {
            "value": "sdr",
            "label": "标准动态"
          },
          {
            "value": "hdr",
            "label": "高动态"
          }
        ]
      }
    },
    "ratios": [
      "21:9",
      "16:9",
      "9:16",
      "1:1"
    ],
    "ratioDefault": "16:9",
    "resolution": [
      "720p",
      "1080p",
      "4k"
    ],
    "resolutionDefault": "720p",
    "quality": [],
    "qualityDefault": "",
    "mixed2videoConfig": {
      "videoMax": 5,
      "imageMax": 10,
      "audioMax": 3,
      "allowAudioOnly": true
    },
    "videoEdit2videoConfig": {
      "videoMax": 1,
      "imageMaxWithVideo": 10
    },
    "settingsRules": [
      {
        "when": {
          "resolution": "720p"
        },
        "disable": {
          "dynamic_range": [
            "hdr"
          ]
        },
        "message": "HDR 仅支持 1080P 和 4K",
        "fallback": {
          "dynamic_range": "sdr"
        }
      }
    ],
    "rules": [
      {
        "require": [
          "prompt",
          "media"
        ],
        "mode": "any"
      },
      {
        "require": [
          "prompt"
        ],
        "forModeTypes": [
          "text2video",
          "mixed2video",
          "videoEdit2video"
        ]
      },
      {
        "require": [
          "image"
        ],
        "forModeTypes": [
          "multiFrame2video"
        ]
      }
    ],
    "kind": "range",
    "min": 3,
    "max": 30,
    "platform": "kling",
    "label": "Kling 4.0（3-30s）"
  },
  {
    "key": "kling-v4-flash",
    "name": "Kling 4.0 Flash",
    "vendor": "Kling",
    "modality": "video",
    "description": "兼顾生成速度与性价比，适合高频创作与快速尝试",
    "labels": [],
    "counts": [
      1,
      2,
      4
    ],
    "fixedCount": false,
    "supportedModes": [
      "text2video",
      "singleImage2video",
      "mixed2video",
      "videoEdit2video"
    ],
    "modeItems": {
      "singleImage2video": [
        1,
        1
      ],
      "mixed2video": [
        1,
        15
      ],
      "videoEdit2video": [
        1,
        1
      ]
    },
    "settings": {
      "text2video": [
        "ratio",
        "duration",
        "resolution"
      ],
      "singleImage2video": [
        "duration",
        "resolution"
      ],
      "mixed2video": [
        "ratio_auto",
        "duration",
        "resolution"
      ],
      "videoEdit2video": [
        "ratio_auto",
        "duration",
        "resolution"
      ]
    },
    "advancedSettings": [],
    "properties": {
      "ratio": {
        "key": "ratio",
        "label": "比例",
        "component": "singleButton",
        "originalField": "ratio",
        "default": "16:9",
        "enum": [
          {
            "value": "21:9",
            "label": "21:9"
          },
          {
            "value": "16:9",
            "label": "16:9"
          },
          {
            "value": "9:16",
            "label": "9:16"
          },
          {
            "value": "1:1",
            "label": "1:1"
          }
        ]
      },
      "ratio_auto": {
        "key": "ratio_auto",
        "label": "比例",
        "component": "singleButton",
        "originalField": "ratio",
        "default": "adaptive",
        "enum": [
          {
            "value": "adaptive",
            "label": "智能"
          },
          {
            "value": "21:9",
            "label": "21:9"
          },
          {
            "value": "16:9",
            "label": "16:9"
          },
          {
            "value": "9:16",
            "label": "9:16"
          },
          {
            "value": "1:1",
            "label": "1:1"
          }
        ]
      },
      "duration": {
        "key": "duration",
        "label": "时长",
        "component": "slider",
        "originalField": "duration",
        "default": 5,
        "min": 3,
        "max": 20,
        "step": 1
      },
      "resolution": {
        "key": "resolution",
        "label": "分辨率",
        "component": "singleButton",
        "originalField": "resolution",
        "default": "720p",
        "enum": [
          {
            "value": "720p",
            "label": "720P"
          }
        ]
      }
    },
    "ratios": [
      "21:9",
      "16:9",
      "9:16",
      "1:1"
    ],
    "ratioDefault": "16:9",
    "resolution": [
      "720p"
    ],
    "resolutionDefault": "720p",
    "quality": [],
    "qualityDefault": "",
    "mixed2videoConfig": {
      "videoMax": 5,
      "imageMax": 10,
      "audioMax": 0
    },
    "videoEdit2videoConfig": {
      "videoMax": 1,
      "imageMaxWithVideo": 10
    },
    "rules": [
      {
        "require": [
          "prompt",
          "media"
        ],
        "mode": "any"
      },
      {
        "require": [
          "prompt"
        ],
        "forModeTypes": [
          "text2video",
          "mixed2video",
          "videoEdit2video"
        ]
      }
    ],
    "kind": "range",
    "min": 3,
    "max": 20,
    "platform": "kling",
    "label": "Kling 4.0 Flash（3-20s）"
  },
  {
    "key": "MiniMax-Hailuo-H3",
    "name": "Minimax H3",
    "vendor": "MiniMax",
    "modality": "video",
    "description": "全模态输入，多参数控制，多场景商用级生成",
    "labels": [],
    "counts": [
      1,
      2,
      4
    ],
    "fixedCount": false,
    "supportedModes": [
      "text2video",
      "singleImage2video",
      "frames2video",
      "mixed2video"
    ],
    "modeItems": {
      "singleImage2video": [
        1,
        1
      ],
      "frames2video": [
        1,
        2
      ],
      "mixed2video": [
        1,
        15
      ]
    },
    "settings": {
      "text2video": [
        "ratio_t2v",
        "resolution",
        "duration"
      ],
      "singleImage2video": [
        "ratio_auto",
        "resolution",
        "duration"
      ],
      "frames2video": [
        "ratio_auto",
        "resolution",
        "duration"
      ],
      "image2video": [
        "ratio",
        "resolution",
        "duration"
      ],
      "mixed2video": [
        "ratio",
        "resolution",
        "duration"
      ]
    },
    "advancedSettings": [],
    "properties": {
      "ratio_auto": {
        "key": "ratio_auto",
        "label": "比例",
        "component": "singleButton",
        "originalField": "ratio",
        "default": "adaptive",
        "enum": [
          {
            "value": "adaptive",
            "label": "自适应"
          }
        ]
      },
      "ratio_t2v": {
        "key": "ratio_t2v",
        "label": "比例",
        "component": "singleButton",
        "originalField": "ratio",
        "default": "16:9",
        "enum": [
          {
            "value": "21:9",
            "label": "21:9"
          },
          {
            "value": "16:9",
            "label": "16:9"
          },
          {
            "value": "9:16",
            "label": "9:16"
          },
          {
            "value": "4:3",
            "label": "4:3"
          },
          {
            "value": "1:1",
            "label": "1:1"
          },
          {
            "value": "3:4",
            "label": "3:4"
          }
        ]
      },
      "ratio": {
        "key": "ratio",
        "label": "比例",
        "component": "singleButton",
        "originalField": "ratio",
        "default": "16:9",
        "enum": [
          {
            "value": "adaptive",
            "label": "自适应"
          },
          {
            "value": "21:9",
            "label": "21:9"
          },
          {
            "value": "16:9",
            "label": "16:9"
          },
          {
            "value": "4:3",
            "label": "4:3"
          },
          {
            "value": "1:1",
            "label": "1:1"
          },
          {
            "value": "3:4",
            "label": "3:4"
          },
          {
            "value": "9:16",
            "label": "9:16"
          }
        ]
      },
      "resolution": {
        "key": "resolution",
        "label": "清晰度",
        "component": "singleButton",
        "originalField": "resolution",
        "default": "768P",
        "enum": [
          {
            "value": "768P",
            "label": "768P"
          },
          {
            "value": "2K",
            "label": "2K"
          }
        ]
      },
      "duration": {
        "key": "duration",
        "label": "视频时长",
        "component": "slider",
        "originalField": "duration",
        "default": 5,
        "min": 5,
        "max": 15,
        "step": 1
      }
    },
    "ratios": [
      "adaptive",
      "21:9",
      "16:9",
      "4:3",
      "1:1",
      "3:4",
      "9:16"
    ],
    "ratioDefault": "16:9",
    "resolution": [
      "768P",
      "2K"
    ],
    "resolutionDefault": "768P",
    "quality": [],
    "qualityDefault": "",
    "mixed2videoConfig": {
      "videoMax": 3,
      "imageMax": 9,
      "audioMax": 3
    },
    "rules": [
      {
        "require": [
          "prompt"
        ]
      },
      {
        "require": [
          "image",
          "video"
        ],
        "mode": "any",
        "forModeTypes": [
          "mixed2video"
        ],
        "whenHas": [
          "audio"
        ],
        "message": "全能参考不可仅输入音频，须至少包含 1 个参考视频或图片"
      }
    ],
    "kind": "range",
    "min": 5,
    "max": 15,
    "platform": "minimax",
    "label": "Minimax H3（5-15s）"
  },
  {
    "key": "minimax-h3-hs",
    "name": "H3-Highspeed",
    "vendor": "MiniMax",
    "modality": "video",
    "description": "兼顾生成质量与速度，支持文生、首尾帧及多模态参考",
    "labels": [
      "首发"
    ],
    "counts": [
      1,
      2,
      4
    ],
    "fixedCount": false,
    "supportedModes": [
      "text2video",
      "singleImage2video",
      "frames2video",
      "mixed2video"
    ],
    "modeItems": {
      "singleImage2video": [
        1,
        1
      ],
      "frames2video": [
        1,
        2
      ],
      "mixed2video": [
        1,
        15
      ]
    },
    "settings": {
      "text2video": [
        "ratio_t2v",
        "resolution",
        "duration"
      ],
      "singleImage2video": [
        "ratio_auto",
        "resolution",
        "duration"
      ],
      "frames2video": [
        "ratio_auto",
        "resolution",
        "duration"
      ],
      "image2video": [
        "ratio",
        "resolution",
        "duration"
      ],
      "mixed2video": [
        "ratio",
        "resolution",
        "duration"
      ]
    },
    "advancedSettings": [],
    "properties": {
      "ratio_auto": {
        "key": "ratio_auto",
        "label": "比例",
        "component": "singleButton",
        "originalField": "ratio",
        "default": "adaptive",
        "enum": [
          {
            "value": "adaptive",
            "label": "自适应"
          }
        ]
      },
      "ratio_t2v": {
        "key": "ratio_t2v",
        "label": "比例",
        "component": "singleButton",
        "originalField": "ratio",
        "default": "16:9",
        "enum": [
          {
            "value": "21:9",
            "label": "21:9"
          },
          {
            "value": "16:9",
            "label": "16:9"
          },
          {
            "value": "9:16",
            "label": "9:16"
          },
          {
            "value": "4:3",
            "label": "4:3"
          },
          {
            "value": "1:1",
            "label": "1:1"
          },
          {
            "value": "3:4",
            "label": "3:4"
          }
        ]
      },
      "ratio": {
        "key": "ratio",
        "label": "比例",
        "component": "singleButton",
        "originalField": "ratio",
        "default": "16:9",
        "enum": [
          {
            "value": "adaptive",
            "label": "自适应"
          },
          {
            "value": "21:9",
            "label": "21:9"
          },
          {
            "value": "16:9",
            "label": "16:9"
          },
          {
            "value": "4:3",
            "label": "4:3"
          },
          {
            "value": "1:1",
            "label": "1:1"
          },
          {
            "value": "3:4",
            "label": "3:4"
          },
          {
            "value": "9:16",
            "label": "9:16"
          }
        ]
      },
      "resolution": {
        "key": "resolution",
        "label": "清晰度",
        "component": "singleButton",
        "originalField": "resolution",
        "default": "768P",
        "enum": [
          {
            "value": "768P",
            "label": "768P"
          }
        ]
      },
      "duration": {
        "key": "duration",
        "label": "视频时长",
        "component": "slider",
        "originalField": "duration",
        "default": 5,
        "min": 4,
        "max": 15,
        "step": 1
      }
    },
    "ratios": [
      "adaptive",
      "21:9",
      "16:9",
      "4:3",
      "1:1",
      "3:4",
      "9:16"
    ],
    "ratioDefault": "16:9",
    "resolution": [
      "768P"
    ],
    "resolutionDefault": "768P",
    "quality": [],
    "qualityDefault": "",
    "mixed2videoConfig": {
      "videoMax": 3,
      "imageMax": 9,
      "audioMax": 3
    },
    "rules": [
      {
        "require": [
          "prompt"
        ]
      },
      {
        "require": [
          "image",
          "video"
        ],
        "mode": "any",
        "forModeTypes": [
          "mixed2video"
        ],
        "whenHas": [
          "audio"
        ],
        "message": "全能参考不可仅输入音频，须至少包含 1 个参考视频或图片"
      }
    ],
    "kind": "range",
    "min": 4,
    "max": 15,
    "platform": "minimax",
    "label": "H3-Highspeed（4-15s）"
  },
  {
    "key": "star-video2-fast",
    "name": "Seedance 2.0 Fast VIP",
    "vendor": "star-video2-fast",
    "modality": "video",
    "description": "最强视频模型快速版，专属通道，15s音画同步",
    "labels": [],
    "counts": [
      1,
      2,
      4
    ],
    "fixedCount": false,
    "supportedModes": [
      "text2video",
      "singleImage2video",
      "frames2video",
      "image2video",
      "mixed2video"
    ],
    "modeItems": {
      "singleImage2video": [
        1,
        1
      ],
      "frames2video": [
        1,
        2
      ],
      "image2video": [
        1,
        9
      ],
      "mixed2video": [
        1,
        15
      ]
    },
    "settings": [
      "ratio",
      "resolution",
      "duration",
      "enableSound",
      "enablePortraitCheck"
    ],
    "advancedSettings": [
      "searchEnabled",
      "autoCompliance"
    ],
    "properties": {
      "ratio": {
        "key": "ratio",
        "label": "比例",
        "component": "singleButton",
        "originalField": "ratio",
        "default": "16:9",
        "enum": [
          {
            "value": "adaptive",
            "label": "Auto"
          },
          {
            "value": "16:9",
            "label": "16:9"
          },
          {
            "value": "9:16",
            "label": "9:16"
          },
          {
            "value": "4:3",
            "label": "4:3"
          },
          {
            "value": "1:1",
            "label": "1:1"
          },
          {
            "value": "3:4",
            "label": "3:4"
          },
          {
            "value": "21:9",
            "label": "21:9"
          }
        ]
      },
      "resolution": {
        "key": "resolution",
        "label": "清晰度",
        "component": "singleButton",
        "originalField": "resolution",
        "default": "720p",
        "enum": [
          {
            "value": "480p",
            "label": "480P"
          },
          {
            "value": "720p",
            "label": "720P"
          }
        ]
      },
      "duration": {
        "key": "duration",
        "label": "视频时长",
        "component": "slider",
        "originalField": "duration",
        "default": 5,
        "min": 4,
        "max": 15,
        "step": 1
      },
      "enableSound": {
        "key": "enableSound",
        "label": "生成音频",
        "component": "singleButton",
        "originalField": "enableSound",
        "default": "on",
        "enum": [
          {
            "value": "on",
            "label": "开启"
          },
          {
            "value": "off",
            "label": "关闭"
          }
        ],
        "tips": "为生成的视频添加音频内容"
      },
      "enablePortraitCheck": {
        "key": "enablePortraitCheck",
        "label": "真人自动校验",
        "component": "switch",
        "originalField": "enablePortraitCheck",
        "default": 1,
        "tips": "开启后自动校验真人内容，提升生成成功率。关闭后，此节点保持关闭，直到手动开启。"
      },
      "searchEnabled": {
        "key": "searchEnabled",
        "label": "联网搜索",
        "component": "switch",
        "originalField": "search_enabled",
        "default": 1
      },
      "autoCompliance": {
        "key": "autoCompliance",
        "label": "自动校验素材",
        "component": "switch",
        "default": 1,
        "tips": "开启后自动校验素材合规性，提升真人视频生成成功率；非真人生成可关闭，跳过检测节省耗时。"
      }
    },
    "ratios": [
      "adaptive",
      "16:9",
      "9:16",
      "4:3",
      "1:1",
      "3:4",
      "21:9"
    ],
    "ratioDefault": "16:9",
    "resolution": [
      "480p",
      "720p"
    ],
    "resolutionDefault": "720p",
    "quality": [],
    "qualityDefault": "",
    "mixed2videoConfig": {
      "videoMax": 3,
      "imageMax": 9,
      "audioMax": 3
    },
    "rules": [
      {
        "require": [
          "prompt",
          "media"
        ],
        "mode": "any"
      },
      {
        "require": [
          "prompt"
        ],
        "forModeTypes": [
          "text2video"
        ]
      },
      {
        "whenHas": [
          "audio"
        ],
        "require": [
          "image",
          "video"
        ],
        "mode": "any",
        "message": "参考音频不能单独使用，请添加图片或视频"
      }
    ],
    "kind": "range",
    "min": 4,
    "max": 15,
    "platform": "star-video2-fast",
    "label": "Seedance 2.0 Fast VIP（4-15s）"
  },
  {
    "key": "wanx3.0-prime",
    "name": "Wan 3.0 Prime",
    "vendor": "Wan",
    "modality": "video",
    "description": "超快速生成，全模态参考，超写实高一致性",
    "labels": [],
    "counts": [
      1,
      2,
      4
    ],
    "fixedCount": false,
    "supportedModes": [
      "text2video",
      "frames2video",
      "mixed2video",
      "videoExtend2video"
    ],
    "modeItems": {
      "frames2video": [
        1,
        2
      ],
      "mixed2video": [
        1,
        20
      ],
      "videoExtend2video": [
        1,
        20
      ]
    },
    "settings": {
      "text2video": [
        "ratio",
        "resolution",
        "duration",
        "enableSound"
      ],
      "frames2video": [
        "ratio",
        "resolution",
        "duration",
        "enableSound"
      ],
      "mixed2video": [
        "ratio",
        "resolution",
        "duration",
        "enableSound"
      ],
      "videoExtend2video": [
        "ratio",
        "resolution",
        "duration",
        "enableSound"
      ]
    },
    "advancedSettings": [
      "extendPrompt"
    ],
    "properties": {
      "ratio": {
        "key": "ratio",
        "label": "比例",
        "component": "singleButton",
        "originalField": "ratio",
        "default": "adaptive",
        "enum": [
          {
            "value": "adaptive",
            "label": "自适应"
          },
          {
            "value": "16:9",
            "label": "16:9"
          },
          {
            "value": "9:16",
            "label": "9:16"
          },
          {
            "value": "4:3",
            "label": "4:3"
          },
          {
            "value": "1:1",
            "label": "1:1"
          },
          {
            "value": "3:4",
            "label": "3:4"
          }
        ]
      },
      "duration": {
        "key": "duration",
        "label": "视频时长",
        "component": "slider",
        "originalField": "duration",
        "default": 5,
        "min": 2,
        "max": 30,
        "step": 1
      },
      "resolution": {
        "key": "resolution",
        "label": "清晰度",
        "component": "singleButton",
        "originalField": "resolution",
        "default": "720P",
        "enum": [
          {
            "value": "480P",
            "label": "480P"
          },
          {
            "value": "720P",
            "label": "720P"
          },
          {
            "value": "1080P",
            "label": "1080P"
          }
        ]
      },
      "enableSound": {
        "key": "enableSound",
        "label": "生成音频",
        "component": "singleButton",
        "originalField": "enableSound",
        "default": "on",
        "enum": [
          {
            "value": "on",
            "label": "开启"
          },
          {
            "value": "off",
            "label": "关闭"
          }
        ],
        "tips": "为生成的视频添加音频内容"
      },
      "extendPrompt": {
        "key": "extendPrompt",
        "label": "智能扩写",
        "component": "switch",
        "originalField": "extendPrompt",
        "default": 1,
        "tips": "Wan官方提示词扩写，关闭后生成效果大概率会下降"
      }
    },
    "ratios": [
      "adaptive",
      "16:9",
      "9:16",
      "4:3",
      "1:1",
      "3:4"
    ],
    "ratioDefault": "adaptive",
    "resolution": [
      "480P",
      "720P",
      "1080P"
    ],
    "resolutionDefault": "720P",
    "quality": [],
    "qualityDefault": "",
    "mixed2videoConfig": {
      "videoMax": 5,
      "imageMax": 10,
      "audioMax": 5,
      "allowAudioOnly": true
    },
    "rules": [
      {
        "require": [
          "prompt",
          "media"
        ],
        "mode": "any"
      },
      {
        "require": [
          "prompt"
        ],
        "forModeTypes": [
          "text2video"
        ]
      }
    ],
    "kind": "range",
    "min": 2,
    "max": 30,
    "platform": "wan",
    "label": "Wan 3.0 Prime（2-30s）"
  },
  {
    "key": "vidu-q4",
    "name": "Vidu Q4 Preview",
    "vendor": "vidu",
    "modality": "video",
    "description": "真实情绪表达，大师级镜头调度，2k/4k分辨率直出",
    "labels": [],
    "counts": [
      1
    ],
    "fixedCount": false,
    "supportedModes": [
      "singleImage2video",
      "mixed2video"
    ],
    "modeItems": {
      "singleImage2video": [
        1,
        1
      ],
      "mixed2video": [
        1,
        15
      ]
    },
    "settings": {
      "singleImage2video": [
        "ratio_auto",
        "resolution",
        "duration",
        "enableSound"
      ],
      "mixed2video": [
        "ratio",
        "resolution",
        "duration",
        "enableSound"
      ]
    },
    "advancedSettings": [],
    "properties": {
      "enableSound": {
        "key": "enableSound",
        "label": "生成音频",
        "component": "singleButton",
        "originalField": "audio",
        "default": "on",
        "enum": [
          {
            "value": "on",
            "label": "开启"
          },
          {
            "value": "off",
            "label": "关闭"
          }
        ],
        "tips": "为生成的视频添加音频内容"
      },
      "ratio": {
        "key": "ratio",
        "label": "比例",
        "component": "singleButton",
        "originalField": "aspect_ratio",
        "default": "16:9",
        "enum": [
          {
            "value": "16:9",
            "label": "16:9"
          },
          {
            "value": "1:1",
            "label": "1:1"
          },
          {
            "value": "3:4",
            "label": "3:4"
          },
          {
            "value": "4:3",
            "label": "4:3"
          },
          {
            "value": "9:16",
            "label": "9:16"
          }
        ]
      },
      "ratio_auto": {
        "key": "ratio_auto",
        "label": "比例",
        "component": "singleButton",
        "originalField": "aspect_ratio",
        "enum": [
          {
            "value": "auto",
            "label": "自适应"
          }
        ]
      },
      "resolution": {
        "key": "resolution",
        "label": "清晰度",
        "component": "singleButton",
        "originalField": "resolution",
        "default": "720p",
        "enum": [
          {
            "value": "540p",
            "label": "540p"
          },
          {
            "value": "720p",
            "label": "720p"
          },
          {
            "value": "1080p",
            "label": "1080p"
          },
          {
            "value": "2k",
            "label": "2k"
          },
          {
            "value": "4k",
            "label": "4k"
          }
        ]
      },
      "duration": {
        "key": "duration",
        "label": "生成时长",
        "component": "slider",
        "originalField": "duration",
        "default": 8,
        "min": 3,
        "max": 16,
        "step": 1
      }
    },
    "ratios": [
      "16:9",
      "1:1",
      "3:4",
      "4:3",
      "9:16"
    ],
    "ratioDefault": "16:9",
    "resolution": [
      "540p",
      "720p",
      "1080p",
      "2k",
      "4k"
    ],
    "resolutionDefault": "720p",
    "quality": [],
    "qualityDefault": "",
    "mixed2videoConfig": {
      "imageMax": 15,
      "videoMax": 0,
      "audioMax": 3
    },
    "rules": [
      {
        "require": [
          "prompt",
          "image"
        ],
        "mode": "all"
      }
    ],
    "kind": "range",
    "min": 3,
    "max": 16,
    "platform": "vidu",
    "label": "Vidu Q4 Preview（3-16s）"
  },
  {
    "key": "MiniMax-Hailuo-H3-Max",
    "name": "Minimax H3 Max",
    "vendor": "MiniMax",
    "modality": "video",
    "description": "后训练极速视频生成，支持文生、图生及首尾帧控制",
    "labels": [],
    "counts": [
      1,
      2,
      4
    ],
    "fixedCount": false,
    "supportedModes": [
      "text2video",
      "singleImage2video",
      "frames2video"
    ],
    "modeItems": {
      "singleImage2video": [
        1,
        1
      ],
      "frames2video": [
        1,
        2
      ]
    },
    "settings": {
      "text2video": [
        "ratio_t2v",
        "resolution",
        "duration"
      ],
      "singleImage2video": [
        "ratio_auto",
        "resolution",
        "duration"
      ],
      "frames2video": [
        "ratio_auto",
        "resolution",
        "duration"
      ]
    },
    "advancedSettings": [],
    "properties": {
      "ratio_auto": {
        "key": "ratio_auto",
        "label": "比例",
        "component": "singleButton",
        "originalField": "ratio",
        "default": "adaptive",
        "enum": [
          {
            "value": "adaptive",
            "label": "自适应"
          }
        ]
      },
      "ratio_t2v": {
        "key": "ratio_t2v",
        "label": "比例",
        "component": "singleButton",
        "originalField": "ratio",
        "default": "16:9",
        "enum": [
          {
            "value": "21:9",
            "label": "21:9"
          },
          {
            "value": "16:9",
            "label": "16:9"
          },
          {
            "value": "4:3",
            "label": "4:3"
          },
          {
            "value": "1:1",
            "label": "1:1"
          },
          {
            "value": "3:4",
            "label": "3:4"
          },
          {
            "value": "9:16",
            "label": "9:16"
          }
        ]
      },
      "ratio": {
        "key": "ratio",
        "label": "比例",
        "component": "singleButton",
        "originalField": "ratio",
        "default": "16:9",
        "enum": [
          {
            "value": "adaptive",
            "label": "自适应"
          },
          {
            "value": "21:9",
            "label": "21:9"
          },
          {
            "value": "16:9",
            "label": "16:9"
          },
          {
            "value": "4:3",
            "label": "4:3"
          },
          {
            "value": "1:1",
            "label": "1:1"
          },
          {
            "value": "3:4",
            "label": "3:4"
          },
          {
            "value": "9:16",
            "label": "9:16"
          }
        ]
      },
      "resolution": {
        "key": "resolution",
        "label": "清晰度",
        "component": "singleButton",
        "originalField": "resolution",
        "default": "480P",
        "enum": [
          {
            "value": "480P",
            "label": "480P"
          },
          {
            "value": "768P",
            "label": "768P"
          }
        ]
      },
      "duration": {
        "key": "duration",
        "label": "视频时长",
        "component": "slider",
        "originalField": "duration",
        "default": 5,
        "min": 5,
        "max": 15,
        "step": 1
      }
    },
    "ratios": [
      "adaptive",
      "21:9",
      "16:9",
      "4:3",
      "1:1",
      "3:4",
      "9:16"
    ],
    "ratioDefault": "16:9",
    "resolution": [
      "480P",
      "768P"
    ],
    "resolutionDefault": "480P",
    "quality": [],
    "qualityDefault": "",
    "rules": [
      {
        "require": [
          "prompt"
        ]
      }
    ],
    "kind": "range",
    "min": 5,
    "max": 15,
    "platform": "minimax",
    "label": "Minimax H3 Max（5-15s）"
  },
  {
    "key": "star-video2-mini",
    "name": "Seedance 2.0 Mini",
    "vendor": "star-video2",
    "modality": "video",
    "description": "最强视频模型mini版，高性价比生成，15s音画同步",
    "labels": [],
    "counts": [
      1,
      2,
      4
    ],
    "fixedCount": false,
    "supportedModes": [
      "text2video",
      "singleImage2video",
      "frames2video",
      "image2video",
      "mixed2video"
    ],
    "modeItems": {
      "singleImage2video": [
        1,
        1
      ],
      "frames2video": [
        1,
        2
      ],
      "image2video": [
        1,
        9
      ],
      "mixed2video": [
        1,
        15
      ]
    },
    "settings": [
      "ratio",
      "resolution",
      "duration",
      "enableSound",
      "enablePortraitCheck"
    ],
    "advancedSettings": [
      "searchEnabled",
      "autoCompliance"
    ],
    "properties": {
      "ratio": {
        "key": "ratio",
        "label": "比例",
        "component": "singleButton",
        "originalField": "ratio",
        "default": "16:9",
        "enum": [
          {
            "value": "adaptive",
            "label": "Auto"
          },
          {
            "value": "16:9",
            "label": "16:9"
          },
          {
            "value": "9:16",
            "label": "9:16"
          },
          {
            "value": "4:3",
            "label": "4:3"
          },
          {
            "value": "1:1",
            "label": "1:1"
          },
          {
            "value": "3:4",
            "label": "3:4"
          },
          {
            "value": "21:9",
            "label": "21:9"
          }
        ]
      },
      "resolution": {
        "key": "resolution",
        "label": "清晰度",
        "component": "singleButton",
        "originalField": "resolution",
        "default": "720p",
        "enum": [
          {
            "value": "480p",
            "label": "480P"
          },
          {
            "value": "720p",
            "label": "720P"
          }
        ]
      },
      "duration": {
        "key": "duration",
        "label": "视频时长",
        "component": "slider",
        "originalField": "duration",
        "default": 5,
        "min": 4,
        "max": 15,
        "step": 1
      },
      "enableSound": {
        "key": "enableSound",
        "label": "生成音频",
        "component": "singleButton",
        "originalField": "enableSound",
        "default": "on",
        "enum": [
          {
            "value": "on",
            "label": "开启"
          },
          {
            "value": "off",
            "label": "关闭"
          }
        ],
        "tips": "为生成的视频添加音频内容"
      },
      "enablePortraitCheck": {
        "key": "enablePortraitCheck",
        "label": "真人自动校验",
        "component": "switch",
        "originalField": "enablePortraitCheck",
        "default": 1,
        "tips": "开启后自动校验真人内容，提升生成成功率。关闭后，此节点保持关闭，直到手动开启。"
      },
      "searchEnabled": {
        "key": "searchEnabled",
        "label": "联网搜索",
        "component": "switch",
        "originalField": "search_enabled",
        "default": 1
      },
      "autoCompliance": {
        "key": "autoCompliance",
        "label": "自动校验素材",
        "component": "switch",
        "default": 1,
        "tips": "开启后自动校验素材合规性，提升真人视频生成成功率；非真人生成可关闭，跳过检测节省耗时。"
      }
    },
    "ratios": [
      "adaptive",
      "16:9",
      "9:16",
      "4:3",
      "1:1",
      "3:4",
      "21:9"
    ],
    "ratioDefault": "16:9",
    "resolution": [
      "480p",
      "720p"
    ],
    "resolutionDefault": "720p",
    "quality": [],
    "qualityDefault": "",
    "mixed2videoConfig": {
      "videoMax": 3,
      "imageMax": 9,
      "audioMax": 3
    },
    "rules": [
      {
        "require": [
          "prompt",
          "media"
        ],
        "mode": "any"
      },
      {
        "require": [
          "prompt"
        ],
        "forModeTypes": [
          "text2video"
        ]
      },
      {
        "whenHas": [
          "audio"
        ],
        "require": [
          "image",
          "video"
        ],
        "mode": "any",
        "message": "参考音频不能单独使用，请添加图片或视频"
      }
    ],
    "kind": "range",
    "min": 4,
    "max": 15,
    "platform": "star-video2",
    "label": "Seedance 2.0 Mini（4-15s）"
  },
  {
    "key": "happy-horse-1.1",
    "name": "Happy Horse 1.1",
    "vendor": "happy-horse",
    "modality": "video",
    "description": "阿里最新视频模型，一致性与视听质量更可控",
    "labels": [],
    "counts": [
      1
    ],
    "fixedCount": false,
    "supportedModes": [
      "text2video",
      "frames2video",
      "videoEdit2video",
      "image2video"
    ],
    "modeItems": {
      "frames2video": [
        1,
        1
      ],
      "videoEdit2video": [
        1,
        5
      ],
      "image2video": [
        1,
        9
      ]
    },
    "settings": {
      "text2video": [
        "ratio",
        "resolution",
        "duration"
      ],
      "frames2video": [
        "resolution",
        "duration"
      ],
      "image2video": [
        "ratio",
        "resolution",
        "duration"
      ],
      "videoEdit2video": [
        "resolution"
      ]
    },
    "advancedSettings": [],
    "properties": {
      "ratio": {
        "key": "ratio",
        "label": "比例",
        "component": "singleButton",
        "originalField": "ratio",
        "default": "16:9",
        "enum": [
          {
            "value": "16:9",
            "label": "16:9"
          },
          {
            "value": "9:16",
            "label": "9:16"
          },
          {
            "value": "1:1",
            "label": "1:1"
          },
          {
            "value": "4:3",
            "label": "4:3"
          },
          {
            "value": "3:4",
            "label": "3:4"
          }
        ]
      },
      "resolution": {
        "key": "resolution",
        "label": "清晰度",
        "component": "singleButton",
        "originalField": "resolution",
        "default": "720P",
        "enum": [
          {
            "value": "720P",
            "label": "720P"
          },
          {
            "value": "1080P",
            "label": "1080P"
          }
        ]
      },
      "duration": {
        "key": "duration",
        "label": "生成时长",
        "component": "slider",
        "originalField": "duration",
        "default": 5,
        "min": 3,
        "max": 15,
        "step": 1
      }
    },
    "ratios": [
      "16:9",
      "9:16",
      "1:1",
      "4:3",
      "3:4"
    ],
    "ratioDefault": "16:9",
    "resolution": [
      "720P",
      "1080P"
    ],
    "resolutionDefault": "720P",
    "quality": [],
    "qualityDefault": "",
    "videoEdit2videoConfig": {
      "videoMax": 1,
      "imageMaxWithVideo": 5
    },
    "rules": [
      {
        "require": [
          "prompt",
          "media"
        ],
        "mode": "any"
      }
    ],
    "kind": "range",
    "min": 3,
    "max": 15,
    "platform": "happy-horse",
    "label": "Happy Horse 1.1（3-15s）"
  },
  {
    "key": "happy-horse-1",
    "name": "Happy Horse 1.0",
    "vendor": "happy-horse",
    "modality": "video",
    "description": "阿里视频模型，支持多参生成",
    "labels": [],
    "counts": [
      1
    ],
    "fixedCount": false,
    "supportedModes": [
      "text2video",
      "frames2video",
      "videoEdit2video",
      "image2video"
    ],
    "modeItems": {
      "frames2video": [
        1,
        1
      ],
      "videoEdit2video": [
        1,
        5
      ],
      "image2video": [
        1,
        9
      ]
    },
    "settings": {
      "text2video": [
        "ratio",
        "resolution",
        "duration"
      ],
      "frames2video": [
        "resolution",
        "duration"
      ],
      "image2video": [
        "ratio",
        "resolution",
        "duration"
      ],
      "videoEdit2video": [
        "resolution"
      ]
    },
    "advancedSettings": [],
    "properties": {
      "ratio": {
        "key": "ratio",
        "label": "比例",
        "component": "singleButton",
        "originalField": "ratio",
        "default": "16:9",
        "enum": [
          {
            "value": "16:9",
            "label": "16:9"
          },
          {
            "value": "9:16",
            "label": "9:16"
          },
          {
            "value": "1:1",
            "label": "1:1"
          },
          {
            "value": "4:3",
            "label": "4:3"
          },
          {
            "value": "3:4",
            "label": "3:4"
          }
        ]
      },
      "resolution": {
        "key": "resolution",
        "label": "清晰度",
        "component": "singleButton",
        "originalField": "resolution",
        "default": "720P",
        "enum": [
          {
            "value": "720P",
            "label": "720P"
          },
          {
            "value": "1080P",
            "label": "1080P"
          }
        ]
      },
      "duration": {
        "key": "duration",
        "label": "生成时长",
        "component": "slider",
        "originalField": "duration",
        "default": 5,
        "min": 3,
        "max": 15,
        "step": 1
      }
    },
    "ratios": [
      "16:9",
      "9:16",
      "1:1",
      "4:3",
      "3:4"
    ],
    "ratioDefault": "16:9",
    "resolution": [
      "720P",
      "1080P"
    ],
    "resolutionDefault": "720P",
    "quality": [],
    "qualityDefault": "",
    "videoEdit2videoConfig": {
      "videoMax": 1,
      "imageMaxWithVideo": 5
    },
    "rules": [
      {
        "require": [
          "prompt",
          "media"
        ],
        "mode": "any"
      }
    ],
    "kind": "range",
    "min": 3,
    "max": 15,
    "platform": "happy-horse",
    "label": "Happy Horse 1.0（3-15s）"
  },
  {
    "key": "kling-v3-omni",
    "name": "Kling O3",
    "vendor": "Kling",
    "modality": "video",
    "description": "视频编辑模型、参考一致性、音画同出、多镜头",
    "labels": [],
    "counts": [
      1
    ],
    "fixedCount": false,
    "supportedModes": [
      "text2video",
      "mixed2video",
      "frames2video",
      "videoEdit2video",
      "audio2video",
      "singleImage2video"
    ],
    "modeItems": {
      "mixed2video": [
        1,
        7
      ],
      "frames2video": [
        1,
        2
      ],
      "videoEdit2video": [
        1,
        5
      ],
      "audio2video": [
        0,
        0
      ],
      "singleImage2video": [
        1,
        1
      ]
    },
    "settings": {
      "text2video": [
        "ratio",
        "enableSound",
        "duration",
        "quality_4k",
        "smartStoryboard"
      ],
      "frames2video": [
        "ratio_auto",
        "enableSound",
        "duration",
        "quality_4k"
      ],
      "singleImage2video": [
        "ratio",
        "enableSound",
        "duration",
        "quality_4k",
        "smartStoryboard"
      ],
      "videoEdit2video": [
        "ratio_auto",
        "duration",
        "quality",
        "enableSound"
      ],
      "mixed2video": [
        "ratio",
        "duration",
        "quality_4k",
        "enableSound",
        "smartStoryboard"
      ],
      "audio2video": [
        "ratio",
        "enableSound",
        "duration",
        "quality_4k"
      ]
    },
    "advancedSettings": [],
    "properties": {
      "ratio": {
        "key": "ratio",
        "label": "比例",
        "component": "singleButton",
        "originalField": "ratio",
        "default": "16:9",
        "enum": [
          {
            "value": "16:9",
            "label": "16:9"
          },
          {
            "value": "1:1",
            "label": "1:1"
          },
          {
            "value": "9:16",
            "label": "9:16"
          }
        ]
      },
      "ratio_auto": {
        "key": "ratio_auto",
        "label": "比例",
        "component": "singleButton",
        "originalField": "ratio",
        "default": " ",
        "enum": [
          {
            "value": " ",
            "label": "智能模式"
          },
          {
            "value": "16:9",
            "label": "16:9"
          },
          {
            "value": "1:1",
            "label": "1:1"
          },
          {
            "value": "9:16",
            "label": "9:16"
          }
        ]
      },
      "duration": {
        "key": "duration",
        "label": "时长",
        "component": "slider",
        "originalField": "duration",
        "default": 5,
        "min": 3,
        "max": 15,
        "step": 1
      },
      "quality": {
        "key": "quality",
        "label": "生成品质",
        "component": "singleButton",
        "originalField": "quality",
        "default": "low",
        "enum": [
          {
            "value": "low",
            "label": "标准"
          },
          {
            "value": "high",
            "label": "高品质"
          }
        ]
      },
      "quality_4k": {
        "key": "quality_4k",
        "label": "生成品质",
        "component": "singleButton",
        "originalField": "quality",
        "default": "low",
        "enum": [
          {
            "value": "low",
            "label": "标准"
          },
          {
            "value": "high",
            "label": "高品质"
          },
          {
            "value": "4k",
            "label": "4K"
          }
        ]
      },
      "enableSound": {
        "key": "enableSound",
        "label": "生成音频",
        "component": "singleButton",
        "originalField": "enableSound",
        "default": "on",
        "enum": [
          {
            "value": "on",
            "label": "开启"
          },
          {
            "value": "off",
            "label": "关闭"
          }
        ],
        "tips": "为生成的视频添加音频内容"
      },
      "smartStoryboard": {
        "key": "smartStoryboard",
        "label": "智能分镜",
        "component": "switch",
        "originalField": "multi_shot",
        "default": false,
        "barOnly": true
      }
    },
    "ratios": [
      "16:9",
      "1:1",
      "9:16"
    ],
    "ratioDefault": "16:9",
    "resolution": [],
    "resolutionDefault": "",
    "quality": [
      "low",
      "high"
    ],
    "qualityDefault": "low",
    "mixed2videoConfig": {
      "videoMax": 1,
      "imageMaxWithVideo": 4
    },
    "videoEdit2videoConfig": {
      "videoMax": 1,
      "imageMaxWithVideo": 4
    },
    "settingsRules": [
      {
        "when": {
          "modeType": "mixed2video"
        },
        "inputWhen": {
          "videoList": "notEmpty"
        },
        "override": {
          "duration": {
            "max": 10
          }
        },
        "message": "全能参考包含视频时视频时长最长10s"
      }
    ],
    "rules": [
      {
        "require": [
          "prompt",
          "media"
        ],
        "mode": "any"
      },
      {
        "require": [
          "prompt"
        ]
      }
    ],
    "kind": "range",
    "min": 3,
    "max": 15,
    "platform": "kling",
    "label": "Kling O3（3-15s）"
  },
  {
    "key": "kling-v3-turbo",
    "name": "Kling 3.0 Turbo",
    "vendor": "Kling",
    "modality": "video",
    "description": "视频生成模型，高质感、支持多镜头",
    "labels": [],
    "counts": [
      1
    ],
    "fixedCount": false,
    "supportedModes": [
      "text2video",
      "audio2video",
      "singleImage2video"
    ],
    "modeItems": {
      "audio2video": [
        0,
        0
      ],
      "singleImage2video": [
        1,
        1
      ]
    },
    "settings": {
      "text2video": [
        "ratio_auto",
        "resolution",
        "duration",
        "enableSound",
        "smartStoryboard"
      ],
      "singleImage2video": [
        "resolution",
        "duration",
        "enableSound",
        "smartStoryboard"
      ],
      "audio2video": [
        "ratio_auto",
        "resolution",
        "duration",
        "enableSound"
      ]
    },
    "advancedSettings": [],
    "properties": {
      "duration": {
        "key": "duration",
        "label": "时长",
        "component": "slider",
        "originalField": "duration",
        "default": 5,
        "min": 3,
        "max": 15,
        "step": 1
      },
      "ratio_auto": {
        "key": "ratio_auto",
        "label": "比例",
        "component": "singleButton",
        "originalField": "ratio",
        "default": "16:9",
        "enum": [
          {
            "value": "16:9",
            "label": "16:9"
          },
          {
            "value": "1:1",
            "label": "1:1"
          },
          {
            "value": "9:16",
            "label": "9:16"
          }
        ]
      },
      "resolution": {
        "key": "resolution",
        "label": "清晰度",
        "component": "singleButton",
        "originalField": "resolution",
        "default": "std",
        "enum": [
          {
            "value": "std",
            "label": "720P"
          },
          {
            "value": "pro",
            "label": "1080P"
          }
        ]
      },
      "enableSound": {
        "key": "enableSound",
        "label": "生成音频",
        "component": "singleButton",
        "originalField": "enableSound",
        "default": "on",
        "enum": [
          {
            "value": "on",
            "label": "开启"
          },
          {
            "value": "off",
            "label": "关闭"
          }
        ],
        "tips": "为生成的视频添加音频内容"
      },
      "smartStoryboard": {
        "key": "smartStoryboard",
        "label": "智能分镜",
        "component": "switch",
        "originalField": "multi_shot",
        "default": false,
        "barOnly": true
      }
    },
    "ratios": [
      "16:9",
      "1:1",
      "9:16"
    ],
    "ratioDefault": "16:9",
    "resolution": [
      "std",
      "pro"
    ],
    "resolutionDefault": "std",
    "quality": [],
    "qualityDefault": "",
    "rules": [
      {
        "require": [
          "prompt",
          "media"
        ],
        "mode": "any"
      },
      {
        "require": [
          "prompt"
        ],
        "forModeTypes": [
          "text2video"
        ]
      }
    ],
    "kind": "range",
    "min": 3,
    "max": 15,
    "platform": "kling",
    "label": "Kling 3.0 Turbo（3-15s）"
  },
  {
    "key": "kling-video-o3",
    "name": "Kling 3.0",
    "vendor": "Kling",
    "modality": "video",
    "description": "视频生成模型，高质感、支持多镜头",
    "labels": [],
    "counts": [
      1
    ],
    "fixedCount": false,
    "supportedModes": [
      "text2video",
      "frames2video",
      "audio2video",
      "singleImage2video"
    ],
    "modeItems": {
      "frames2video": [
        2,
        2
      ],
      "audio2video": [
        0,
        0
      ],
      "singleImage2video": [
        1,
        1
      ]
    },
    "settings": {
      "text2video": [
        "ratio_auto",
        "quality",
        "duration",
        "enableSound",
        "smartStoryboard"
      ],
      "frames2video": [
        "quality",
        "duration",
        "enableSound"
      ],
      "singleImage2video": [
        "quality",
        "duration",
        "enableSound",
        "smartStoryboard"
      ],
      "audio2video": [
        "ratio_auto",
        "quality",
        "duration",
        "enableSound"
      ]
    },
    "advancedSettings": [],
    "properties": {
      "duration": {
        "key": "duration",
        "label": "时长",
        "component": "slider",
        "originalField": "duration",
        "default": 5,
        "min": 5,
        "max": 15,
        "step": 1
      },
      "ratio_auto": {
        "key": "ratio_auto",
        "label": "比例",
        "component": "singleButton",
        "originalField": "ratio",
        "default": " ",
        "enum": [
          {
            "value": " ",
            "label": "智能模式"
          },
          {
            "value": "16:9",
            "label": "16:9"
          },
          {
            "value": "1:1",
            "label": "1:1"
          },
          {
            "value": "9:16",
            "label": "9:16"
          }
        ]
      },
      "quality": {
        "key": "quality",
        "label": "生成品质",
        "component": "singleButton",
        "originalField": "quality",
        "default": "low",
        "enum": [
          {
            "value": "low",
            "label": "标准"
          },
          {
            "value": "high",
            "label": "高品质"
          },
          {
            "value": "4k",
            "label": "4K"
          }
        ]
      },
      "enableSound": {
        "key": "enableSound",
        "label": "生成音频",
        "component": "singleButton",
        "originalField": "enableSound",
        "default": "on",
        "enum": [
          {
            "value": "on",
            "label": "开启"
          },
          {
            "value": "off",
            "label": "关闭"
          }
        ],
        "tips": "为生成的视频添加音频内容"
      },
      "smartStoryboard": {
        "key": "smartStoryboard",
        "label": "智能分镜",
        "component": "switch",
        "originalField": "multi_shot",
        "default": false,
        "barOnly": true
      }
    },
    "ratios": [
      " ",
      "16:9",
      "1:1",
      "9:16"
    ],
    "ratioDefault": " ",
    "resolution": [],
    "resolutionDefault": "",
    "quality": [
      "low",
      "high",
      "4k"
    ],
    "qualityDefault": "low",
    "rules": [
      {
        "require": [
          "prompt",
          "media"
        ],
        "mode": "any"
      },
      {
        "require": [
          "prompt"
        ],
        "forModeTypes": [
          "text2video"
        ]
      }
    ],
    "kind": "range",
    "min": 5,
    "max": 15,
    "platform": "kling",
    "label": "Kling 3.0（5-15s）"
  },
  {
    "key": "wanx2.7-video",
    "name": "Wan 2.7",
    "vendor": "Wan",
    "modality": "video",
    "description": "全能参考，支持修改视频画面、剧情、环境",
    "labels": [],
    "counts": [
      1
    ],
    "fixedCount": false,
    "supportedModes": [
      "text2video",
      "frames2video",
      "video2video",
      "audio2video",
      "mixed2video"
    ],
    "modeItems": {
      "frames2video": [
        1,
        2
      ],
      "video2video": [
        1,
        1
      ],
      "audio2video": [
        0,
        1
      ],
      "mixed2video": [
        1,
        5
      ]
    },
    "settings": {
      "text2video": [
        "ratio",
        "resolution",
        "duration"
      ],
      "frames2video": [
        "ratio_auto",
        "resolution",
        "duration"
      ],
      "video2video": [
        "ratio",
        "resolution",
        "duration",
        "enableSound"
      ],
      "mixed2video": [
        "ratio",
        "resolution",
        "duration"
      ],
      "audio2video": [
        "ratio",
        "resolution",
        "duration",
        "enableSound"
      ]
    },
    "advancedSettings": [],
    "properties": {
      "ratio": {
        "key": "ratio",
        "label": "比例",
        "component": "singleButton",
        "originalField": "ratio",
        "default": "16:9",
        "enum": [
          {
            "value": "16:9",
            "label": "16:9"
          },
          {
            "value": "9:16",
            "label": "9:16"
          },
          {
            "value": "1:1",
            "label": "1:1"
          },
          {
            "value": "4:3",
            "label": "4:3"
          },
          {
            "value": "3:4",
            "label": "3:4"
          }
        ]
      },
      "ratio_auto": {
        "key": "ratio_auto",
        "label": "比例",
        "component": "singleButton",
        "originalField": "ratio",
        "default": "auto",
        "enum": [
          {
            "value": "auto",
            "label": "自适应"
          }
        ]
      },
      "duration": {
        "key": "duration",
        "label": "视频时长",
        "component": "slider",
        "originalField": "duration",
        "default": 5,
        "min": 2,
        "max": 10,
        "step": 1
      },
      "resolution": {
        "key": "resolution",
        "label": "清晰度",
        "component": "singleButton",
        "originalField": "resolution",
        "default": "1080P",
        "enum": [
          {
            "value": "720P",
            "label": "720P"
          },
          {
            "value": "1080P",
            "label": "1080P"
          }
        ]
      },
      "enableSound": {
        "key": "enableSound",
        "label": "生成音频",
        "component": "singleButton",
        "originalField": "enableSound",
        "default": "on",
        "enum": [
          {
            "value": "on",
            "label": "开启"
          },
          {
            "value": "off",
            "label": "关闭"
          }
        ],
        "tips": "为生成的视频添加音频内容"
      }
    },
    "ratios": [
      "16:9",
      "9:16",
      "1:1",
      "4:3",
      "3:4"
    ],
    "ratioDefault": "16:9",
    "resolution": [
      "720P",
      "1080P"
    ],
    "resolutionDefault": "1080P",
    "quality": [],
    "qualityDefault": "",
    "mixed2videoConfig": {
      "videoMax": 1,
      "imageMaxWithVideo": 4
    },
    "rules": [
      {
        "require": [
          "prompt",
          "media"
        ],
        "mode": "any"
      },
      {
        "require": [
          "prompt"
        ],
        "forModeTypes": [
          "text2video"
        ]
      },
      {
        "require": [
          "prompt"
        ],
        "forModeTypes": [
          "video2video",
          "frames2video"
        ]
      }
    ],
    "kind": "range",
    "min": 2,
    "max": 10,
    "platform": "wan",
    "label": "Wan 2.7（2-10s）"
  },
  {
    "key": "kling-video-o1",
    "name": "Kling O1",
    "vendor": "Kling",
    "modality": "video",
    "description": "可灵一代编辑模型、支持多模态输入",
    "labels": [],
    "counts": [
      1
    ],
    "fixedCount": false,
    "supportedModes": [
      "text2video",
      "mixed2video",
      "frames2video",
      "videoEdit2video",
      "audio2video",
      "singleImage2video"
    ],
    "modeItems": {
      "mixed2video": [
        1,
        7
      ],
      "frames2video": [
        1,
        2
      ],
      "videoEdit2video": [
        1,
        5
      ],
      "audio2video": [
        0,
        0
      ],
      "singleImage2video": [
        1,
        1
      ]
    },
    "settings": {
      "text2video": [
        "ratio",
        "quality",
        "duration"
      ],
      "frames2video": [
        "quality",
        "resolution",
        "duration"
      ],
      "singleImage2video": [
        "quality",
        "resolution",
        "duration"
      ],
      "videoEdit2video": [
        "quality",
        "resolution",
        "duration"
      ],
      "mixed2video": [
        "ratio",
        "resolution",
        "duration"
      ],
      "audio2video": [
        "ratio",
        "resolution",
        "duration",
        "quality"
      ]
    },
    "advancedSettings": [],
    "properties": {
      "ratio": {
        "key": "ratio",
        "label": "比例",
        "component": "singleButton",
        "originalField": "ratio",
        "default": "16:9",
        "enum": [
          {
            "value": "16:9",
            "label": "16:9"
          },
          {
            "value": "1:1",
            "label": "1:1"
          },
          {
            "value": "9:16",
            "label": "9:16"
          }
        ]
      },
      "duration": {
        "key": "duration",
        "label": "时长",
        "component": "singleButton",
        "originalField": "duration",
        "default": 5,
        "enum": [
          {
            "value": 5,
            "label": "5s"
          },
          {
            "value": 10,
            "label": "10s"
          }
        ]
      },
      "resolution": {
        "key": "resolution",
        "label": "清晰度",
        "component": "singleButton",
        "originalField": "resolution",
        "default": "auto",
        "enum": [
          {
            "value": "auto",
            "label": "自适应"
          }
        ]
      },
      "quality": {
        "key": "quality",
        "label": "生成品质",
        "component": "singleButton",
        "originalField": "quality",
        "default": "low",
        "enum": [
          {
            "value": "low",
            "label": "标准"
          },
          {
            "value": "high",
            "label": "高品质"
          }
        ]
      }
    },
    "ratios": [
      "16:9",
      "1:1",
      "9:16"
    ],
    "ratioDefault": "16:9",
    "resolution": [
      "auto"
    ],
    "resolutionDefault": "auto",
    "quality": [
      "low",
      "high"
    ],
    "qualityDefault": "low",
    "mixed2videoConfig": {
      "videoMax": 1,
      "imageMaxWithVideo": 4
    },
    "videoEdit2videoConfig": {
      "videoMax": 1,
      "imageMaxWithVideo": 4
    },
    "rules": [
      {
        "require": [
          "prompt",
          "media"
        ],
        "mode": "any"
      },
      {
        "require": [
          "prompt"
        ],
        "forModeTypes": [
          "text2video"
        ]
      }
    ],
    "kind": "discrete",
    "values": [
      5,
      10
    ],
    "platform": "kling",
    "label": "Kling O1（5/10s）"
  },
  {
    "key": "wanxiang-v2-6",
    "name": "Wan 2.6",
    "vendor": "Wan",
    "modality": "video",
    "description": "音画同步，支持多机位镜头，最长可生15秒视频",
    "labels": [],
    "counts": [
      1
    ],
    "fixedCount": false,
    "supportedModes": [
      "text2video",
      "frames2video",
      "video2video"
    ],
    "modeItems": {
      "frames2video": [
        1,
        1
      ],
      "video2video": [
        1,
        1
      ]
    },
    "settings": {
      "text2video": [
        "ratio",
        "resolution",
        "duration",
        "enableSound"
      ],
      "frames2video": [
        "ratio_auto",
        "resolution",
        "duration",
        "enableSound"
      ],
      "video2video": [
        "ratio",
        "resolution",
        "duration",
        "enableSound"
      ]
    },
    "advancedSettings": [
      "multiClip"
    ],
    "properties": {
      "enableSound": {
        "key": "enableSound",
        "label": "生成音频",
        "component": "singleButton",
        "originalField": "enableSound",
        "default": "on",
        "enum": [
          {
            "value": "on",
            "label": "开启"
          },
          {
            "value": "off",
            "label": "关闭"
          }
        ],
        "tips": "为生成的视频添加音频内容"
      },
      "ratio": {
        "key": "ratio",
        "label": "比例",
        "component": "singleButton",
        "originalField": "ratio",
        "default": "16:9",
        "enum": [
          {
            "value": "16:9",
            "label": "16:9"
          },
          {
            "value": "9:16",
            "label": "9:16"
          },
          {
            "value": "1:1",
            "label": "1:1"
          },
          {
            "value": "4:3",
            "label": "4:3"
          },
          {
            "value": "3:4",
            "label": "3:4"
          }
        ]
      },
      "ratio_auto": {
        "key": "ratio_auto",
        "label": "比例",
        "component": "singleButton",
        "originalField": "ratio",
        "default": "auto",
        "enum": [
          {
            "value": "auto",
            "label": "自适应"
          }
        ]
      },
      "duration": {
        "key": "duration",
        "label": "视频时长",
        "component": "singleButton",
        "originalField": "duration",
        "default": 5,
        "enum": [
          {
            "value": 5,
            "label": "5s"
          },
          {
            "value": 10,
            "label": "10s"
          }
        ]
      },
      "resolution": {
        "key": "resolution",
        "label": "清晰度",
        "component": "singleButton",
        "originalField": "resolution",
        "default": "1080P",
        "enum": [
          {
            "value": "720P",
            "label": "720P"
          },
          {
            "value": "1080P",
            "label": "1080P"
          }
        ]
      },
      "multiClip": {
        "key": "multiClip",
        "label": "多镜头",
        "component": "switch",
        "originalField": "multiClip",
        "default": 1,
        "tips": "生成包含多个镜头角度和场景切换的视频，增强视觉叙事效果"
      }
    },
    "ratios": [
      "16:9",
      "9:16",
      "1:1",
      "4:3",
      "3:4"
    ],
    "ratioDefault": "16:9",
    "resolution": [
      "720P",
      "1080P"
    ],
    "resolutionDefault": "1080P",
    "quality": [],
    "qualityDefault": "",
    "rules": [
      {
        "require": [
          "prompt",
          "media"
        ],
        "mode": "any"
      },
      {
        "require": [
          "prompt"
        ],
        "forModeTypes": [
          "text2video"
        ]
      },
      {
        "require": [
          "prompt"
        ],
        "forModeTypes": [
          "video2video",
          "frames2video"
        ]
      }
    ],
    "kind": "discrete",
    "values": [
      5,
      10
    ],
    "platform": "wan",
    "label": "Wan 2.6（5/10s）"
  },
  {
    "key": "MiniMax-Hailuo-2.3-Fast",
    "name": "Hailuo 2.3 Fast",
    "vendor": "MiniMax",
    "modality": "video",
    "description": "善于表达动作、表情、镜头，更快速",
    "labels": [],
    "counts": [
      1
    ],
    "fixedCount": false,
    "supportedModes": [
      "singleImage2video"
    ],
    "modeItems": {
      "singleImage2video": [
        1,
        1
      ]
    },
    "settings": [
      "ratio",
      "resolution",
      "duration"
    ],
    "advancedSettings": [
      "cameraMovement"
    ],
    "properties": {
      "ratio": {
        "key": "ratio",
        "label": "比例",
        "component": "singleButton",
        "originalField": "ratio",
        "default": "auto",
        "enum": [
          {
            "value": "auto",
            "label": "自适应"
          }
        ]
      },
      "resolution": {
        "key": "resolution",
        "label": "清晰度",
        "component": "singleButton",
        "originalField": "resolution",
        "default": "1080P",
        "enum": [
          {
            "value": "768P",
            "label": "768P"
          },
          {
            "value": "1080P",
            "label": "1080P"
          }
        ]
      },
      "duration": {
        "key": "duration",
        "label": "视频时长",
        "component": "singleButton",
        "originalField": "duration",
        "default": 6,
        "enum": [
          {
            "value": 6,
            "label": "6s"
          },
          {
            "value": 10,
            "label": "10s"
          }
        ]
      },
      "cameraMovement": {
        "key": "cameraMovement",
        "label": "运镜指令",
        "component": "chips",
        "enum": [
          {
            "value": "[Zoom in]",
            "label": "拉近"
          },
          {
            "value": "[Zoom out]",
            "label": "拉远"
          },
          {
            "value": "[Pan left]",
            "label": "左摇"
          },
          {
            "value": "[Pan right]",
            "label": "右摇"
          },
          {
            "value": "[Tilt up]",
            "label": "仰摄"
          },
          {
            "value": "[Tilt down]",
            "label": "俯摄"
          },
          {
            "value": "[Push in]",
            "label": "推镜"
          },
          {
            "value": "[Pull out]",
            "label": "拉镜"
          },
          {
            "value": "[Truck left]",
            "label": "左移"
          },
          {
            "value": "[Truck right]",
            "label": "右移"
          },
          {
            "value": "[Pedestal up]",
            "label": "上升"
          },
          {
            "value": "[Pedestal down]",
            "label": "下降"
          },
          {
            "value": "[Shake]",
            "label": "抖动"
          },
          {
            "value": "[Tracking shot]",
            "label": "跟摄"
          },
          {
            "value": "[Static shot]",
            "label": "静止"
          }
        ],
        "tips": "Hailuo 2.3 支持在提示词中使用运镜指令，如 [Zoom in]、[Pan left,Pedestal up] 等，点击按钮快速插入"
      }
    },
    "ratios": [
      "auto"
    ],
    "ratioDefault": "auto",
    "resolution": [
      "768P",
      "1080P"
    ],
    "resolutionDefault": "1080P",
    "quality": [],
    "qualityDefault": "",
    "settingsRules": [
      {
        "conflict": [
          {
            "field": "resolution",
            "values": [
              "1080P"
            ]
          },
          {
            "field": "duration",
            "values": [
              10
            ]
          }
        ],
        "message": "1080P 分辨率下不支持 10s 时长"
      }
    ],
    "rules": [
      {
        "require": [
          "media"
        ],
        "mode": "all"
      }
    ],
    "kind": "discrete",
    "values": [
      6,
      10
    ],
    "platform": "minimax",
    "label": "Hailuo 2.3 Fast（6/10s）"
  },
  {
    "key": "MiniMax-Hailuo-2.3",
    "name": "Hailuo 2.3",
    "vendor": "MiniMax",
    "modality": "video",
    "description": "善于表达动作、表情、镜头，更高质感",
    "labels": [],
    "counts": [
      1
    ],
    "fixedCount": false,
    "supportedModes": [
      "text2video",
      "singleImage2video"
    ],
    "modeItems": {
      "singleImage2video": [
        0,
        1
      ]
    },
    "settings": [
      "ratio",
      "resolution",
      "duration"
    ],
    "advancedSettings": [
      "cameraMovement"
    ],
    "properties": {
      "ratio": {
        "key": "ratio",
        "label": "比例",
        "component": "singleButton",
        "originalField": "ratio",
        "default": "auto",
        "enum": [
          {
            "value": "auto",
            "label": "自适应"
          }
        ]
      },
      "resolution": {
        "key": "resolution",
        "label": "清晰度",
        "component": "singleButton",
        "originalField": "resolution",
        "default": "1080P",
        "enum": [
          {
            "value": "768P",
            "label": "768P"
          },
          {
            "value": "1080P",
            "label": "1080P"
          }
        ]
      },
      "duration": {
        "key": "duration",
        "label": "视频时长",
        "component": "singleButton",
        "originalField": "duration",
        "default": 6,
        "enum": [
          {
            "value": 6,
            "label": "6s"
          },
          {
            "value": 10,
            "label": "10s"
          }
        ]
      },
      "cameraMovement": {
        "key": "cameraMovement",
        "label": "运镜指令",
        "component": "chips",
        "enum": [
          {
            "value": "[Zoom in]",
            "label": "拉近"
          },
          {
            "value": "[Zoom out]",
            "label": "拉远"
          },
          {
            "value": "[Pan left]",
            "label": "左摇"
          },
          {
            "value": "[Pan right]",
            "label": "右摇"
          },
          {
            "value": "[Tilt up]",
            "label": "仰摄"
          },
          {
            "value": "[Tilt down]",
            "label": "俯摄"
          },
          {
            "value": "[Push in]",
            "label": "推镜"
          },
          {
            "value": "[Pull out]",
            "label": "拉镜"
          },
          {
            "value": "[Truck left]",
            "label": "左移"
          },
          {
            "value": "[Truck right]",
            "label": "右移"
          },
          {
            "value": "[Pedestal up]",
            "label": "上升"
          },
          {
            "value": "[Pedestal down]",
            "label": "下降"
          },
          {
            "value": "[Shake]",
            "label": "抖动"
          },
          {
            "value": "[Tracking shot]",
            "label": "跟摄"
          },
          {
            "value": "[Static shot]",
            "label": "静止"
          }
        ],
        "tips": "Hailuo 2.3 支持在提示词中使用运镜指令，如 [Zoom in]、[Pan left,Pedestal up] 等，点击按钮快速插入"
      }
    },
    "ratios": [
      "auto"
    ],
    "ratioDefault": "auto",
    "resolution": [
      "768P",
      "1080P"
    ],
    "resolutionDefault": "1080P",
    "quality": [],
    "qualityDefault": "",
    "settingsRules": [
      {
        "conflict": [
          {
            "field": "resolution",
            "values": [
              "1080P"
            ]
          },
          {
            "field": "duration",
            "values": [
              10
            ]
          }
        ],
        "message": "1080P 分辨率下不支持 10s 时长"
      }
    ],
    "rules": [
      {
        "require": [
          "prompt",
          "media"
        ],
        "mode": "any"
      }
    ],
    "kind": "discrete",
    "values": [
      6,
      10
    ],
    "platform": "minimax",
    "label": "Hailuo 2.3（6/10s）"
  },
  {
    "key": "kling-v2-6",
    "name": "Kling 2.6",
    "vendor": "Kling",
    "modality": "video",
    "description": "视频生成模型、直出音画同步",
    "labels": [],
    "counts": [
      1
    ],
    "fixedCount": false,
    "supportedModes": [
      "text2video",
      "singleImage2video",
      "frames2video"
    ],
    "modeItems": {
      "singleImage2video": [
        1,
        1
      ],
      "frames2video": [
        2,
        2
      ]
    },
    "settings": {
      "text2video": [
        "ratio",
        "quality",
        "duration",
        "enableSound"
      ],
      "singleImage2video": [
        "quality",
        "duration",
        "enableSound"
      ],
      "frames2video": [
        "quality_high",
        "duration"
      ]
    },
    "advancedSettings": [],
    "properties": {
      "ratio": {
        "key": "ratio",
        "label": "比例",
        "component": "singleButton",
        "originalField": "ratio",
        "default": "16:9",
        "enum": [
          {
            "value": "16:9",
            "label": "16:9"
          },
          {
            "value": "1:1",
            "label": "1:1"
          },
          {
            "value": "9:16",
            "label": "9:16"
          }
        ]
      },
      "quality": {
        "key": "quality",
        "label": "生成品质",
        "component": "singleButton",
        "originalField": "quality",
        "default": "high",
        "enum": [
          {
            "value": "low",
            "label": "标准"
          },
          {
            "value": "high",
            "label": "高品质模式"
          }
        ]
      },
      "quality_high": {
        "key": "quality_high",
        "label": "生成品质",
        "component": "singleButton",
        "originalField": "quality",
        "default": "high",
        "enum": [
          {
            "value": "high",
            "label": "高品质"
          }
        ]
      },
      "duration": {
        "key": "duration",
        "label": "视频时长",
        "component": "singleButton",
        "originalField": "duration",
        "default": 5,
        "enum": [
          {
            "value": 5,
            "label": "5s"
          },
          {
            "value": 10,
            "label": "10s"
          }
        ]
      },
      "enableSound": {
        "key": "enableSound",
        "label": "生成音频",
        "component": "singleButton",
        "originalField": "enableSound",
        "default": "on",
        "enum": [
          {
            "value": "on",
            "label": "开启"
          },
          {
            "value": "off",
            "label": "关闭"
          }
        ],
        "tips": "为生成的视频添加音频内容"
      }
    },
    "ratios": [
      "16:9",
      "1:1",
      "9:16"
    ],
    "ratioDefault": "16:9",
    "resolution": [],
    "resolutionDefault": "",
    "quality": [
      "low",
      "high"
    ],
    "qualityDefault": "high",
    "rules": [
      {
        "require": [
          "prompt",
          "media"
        ],
        "mode": "any"
      },
      {
        "require": [
          "prompt"
        ],
        "forModeTypes": [
          "text2video"
        ]
      }
    ],
    "kind": "discrete",
    "values": [
      5,
      10
    ],
    "platform": "kling",
    "label": "Kling 2.6（5/10s）"
  },
  {
    "key": "kling-v3-motion-control",
    "name": "Kling3.0 动作迁移",
    "vendor": "Kling",
    "modality": "video",
    "description": "动作控制模型，需输入1张图片、1条视频",
    "labels": [],
    "counts": [
      1
    ],
    "fixedCount": false,
    "supportedModes": [
      "mixed2video"
    ],
    "modeItems": {
      "mixed2video": [
        2,
        2
      ]
    },
    "settings": [
      "quality"
    ],
    "advancedSettings": [
      "characterOrientation",
      "keepOriginalSound"
    ],
    "properties": {
      "characterOrientation": {
        "key": "characterOrientation",
        "label": "人物朝向",
        "component": "singleSelect",
        "originalField": "characterOrientation",
        "default": "video",
        "enum": [
          {
            "value": "image",
            "label": "与图片一致"
          },
          {
            "value": "video",
            "label": "与视频一致"
          }
        ],
        "tips": "当角色朝向与视频一致时,复杂动作的表现会更好;当其与图像一致时,对镜头运动的支持会更好。"
      },
      "quality": {
        "key": "quality",
        "label": "生成品质",
        "component": "singleButton",
        "originalField": "quality",
        "default": "low",
        "enum": [
          {
            "value": "low",
            "label": "标准"
          },
          {
            "value": "high",
            "label": "高品质模式"
          }
        ]
      },
      "keepOriginalSound": {
        "key": "keepOriginalSound",
        "label": "保留原始音频",
        "component": "switch",
        "originalField": "keepOriginalSound",
        "default": 1,
        "tips": "生成的视频是否保留原始音频。"
      }
    },
    "ratios": [
      "16:9"
    ],
    "ratioDefault": "16:9",
    "resolution": [],
    "resolutionDefault": "",
    "quality": [
      "low",
      "high"
    ],
    "qualityDefault": "low",
    "mixed2videoConfig": {
      "videoMax": 1,
      "imageMaxWithVideo": 1
    },
    "rules": [
      {
        "require": [
          "image",
          "video"
        ],
        "mode": "all",
        "message": "请同时添加参考图片和视频"
      }
    ],
    "disabledTip": "该模型需要连入图片和视频素材",
    "kind": "none",
    "platform": "kling",
    "label": "Kling3.0 动作迁移（自适应时长）"
  },
  {
    "key": "midjourney-video",
    "name": "Style Video",
    "vendor": "midjourney",
    "modality": "video",
    "description": "图生视频效果稳定，画面表现力强",
    "labels": [],
    "counts": [
      1
    ],
    "fixedCount": false,
    "supportedModes": [
      "frames2video"
    ],
    "modeItems": {
      "frames2video": [
        1,
        2
      ]
    },
    "settings": {
      "text2video": [
        "ratio",
        "resolution",
        "duration",
        "motion",
        "raw",
        "loop"
      ],
      "frames2video": [
        "resolution",
        "duration",
        "motion",
        "raw",
        "loop"
      ]
    },
    "advancedSettings": [],
    "properties": {
      "ratio": {
        "key": "ratio",
        "label": "视频比例",
        "component": "singleButton",
        "originalField": "ratio",
        "default": "16:9",
        "enum": [
          {
            "value": "4:3",
            "label": "4:3"
          },
          {
            "value": "16:9",
            "label": "16:9"
          },
          {
            "value": "1:1",
            "label": "1:1"
          },
          {
            "value": "1:2",
            "label": "1:2"
          },
          {
            "value": "2:3",
            "label": "2:3"
          }
        ]
      },
      "resolution": {
        "key": "resolution",
        "label": "清晰度",
        "component": "singleButton",
        "originalField": "resolution",
        "default": "720P",
        "enum": [
          {
            "value": "480P",
            "label": "480P"
          },
          {
            "value": "720P",
            "label": "720P"
          }
        ]
      },
      "duration": {
        "key": "duration",
        "label": "视频时长",
        "component": "singleButton",
        "originalField": "duration",
        "default": 5,
        "enum": [
          {
            "value": 5,
            "label": "5"
          }
        ]
      },
      "motion": {
        "key": "motion",
        "label": "运动强度",
        "component": "singleButton",
        "originalField": "motion",
        "enum": [
          {
            "value": "low",
            "label": "低"
          },
          {
            "value": "high",
            "label": "高"
          }
        ]
      },
      "raw": {
        "key": "raw",
        "label": "Raw模式",
        "component": "switch",
        "originalField": "raw_mj",
        "default": 0
      },
      "loop": {
        "key": "loop",
        "label": "首尾循环模式",
        "component": "switch",
        "originalField": "loop_mj",
        "default": 0,
        "tips": "生成循环视频指以传入的图片作为视频的首尾帧，从而形成循环效果。"
      }
    },
    "ratios": [
      "4:3",
      "16:9",
      "1:1",
      "1:2",
      "2:3"
    ],
    "ratioDefault": "16:9",
    "resolution": [
      "480P",
      "720P"
    ],
    "resolutionDefault": "720P",
    "quality": [],
    "qualityDefault": "",
    "rules": [
      {
        "require": [
          "image"
        ],
        "message": "该模型需要参考图片才能生成视频"
      }
    ],
    "kind": "discrete",
    "values": [
      5
    ],
    "platform": "midjourney",
    "label": "Style Video（5s）"
  },
  {
    "key": "MiniMax-Hailuo-o2",
    "name": "Hailuo 02",
    "vendor": "MiniMax",
    "modality": "video",
    "description": "画质稳定，适合打造运动特效场景",
    "labels": [],
    "counts": [
      1
    ],
    "fixedCount": false,
    "supportedModes": [
      "text2video",
      "singleImage2video",
      "frames2video"
    ],
    "modeItems": {
      "singleImage2video": [
        1,
        1
      ],
      "frames2video": [
        2,
        2
      ]
    },
    "settings": {
      "text2video": [
        "ratio",
        "resolution_txt",
        "duration"
      ],
      "singleImage2video": [
        "ratio",
        "resolution",
        "duration"
      ],
      "frames2video": [
        "ratio",
        "resolution_txt",
        "duration"
      ]
    },
    "advancedSettings": [],
    "properties": {
      "ratio": {
        "key": "ratio",
        "label": "比例",
        "component": "singleButton",
        "originalField": "ratio",
        "default": "auto",
        "enum": [
          {
            "value": "auto",
            "label": "自适应"
          }
        ]
      },
      "resolution_txt": {
        "key": "resolution_txt",
        "label": "清晰度",
        "component": "singleButton",
        "originalField": "resolution",
        "default": "1080P",
        "enum": [
          {
            "value": "768P",
            "label": "768P"
          },
          {
            "value": "1080P",
            "label": "1080P"
          }
        ]
      },
      "resolution": {
        "key": "resolution",
        "label": "清晰度",
        "component": "singleButton",
        "originalField": "resolution",
        "default": "1080P",
        "enum": [
          {
            "value": "512P",
            "label": "512P"
          },
          {
            "value": "768P",
            "label": "768P"
          },
          {
            "value": "1080P",
            "label": "1080P"
          }
        ]
      },
      "duration": {
        "key": "duration",
        "label": "视频时长",
        "component": "singleButton",
        "originalField": "duration",
        "default": 6,
        "enum": [
          {
            "value": 6,
            "label": "6s"
          },
          {
            "value": 10,
            "label": "10s"
          }
        ]
      }
    },
    "ratios": [
      "auto"
    ],
    "ratioDefault": "auto",
    "resolution": [
      "512P",
      "768P",
      "1080P"
    ],
    "resolutionDefault": "1080P",
    "quality": [],
    "qualityDefault": "",
    "settingsRules": [
      {
        "conflict": [
          {
            "field": "resolution_txt",
            "values": [
              "1080P"
            ]
          },
          {
            "field": "duration",
            "values": [
              10
            ]
          }
        ],
        "forModeTypes": [
          "text2video"
        ],
        "message": "1080P 分辨率下不支持 10s 时长"
      },
      {
        "conflict": [
          {
            "field": "resolution",
            "values": [
              "1080P"
            ]
          },
          {
            "field": "duration",
            "values": [
              10
            ]
          }
        ],
        "forModeTypes": [
          "singleImage2video",
          "frames2video"
        ],
        "message": "1080P 分辨率下不支持 10s 时长"
      }
    ],
    "rules": [
      {
        "require": [
          "prompt",
          "media"
        ],
        "mode": "any"
      },
      {
        "require": [
          "prompt"
        ],
        "forModeTypes": [
          "text2video"
        ]
      }
    ],
    "kind": "discrete",
    "values": [
      6,
      10
    ],
    "platform": "minimax",
    "label": "Hailuo 02（6/10s）"
  },
  {
    "key": "viduq2",
    "name": "Vidu Q2",
    "vendor": "vidu",
    "modality": "video",
    "description": "多图主体参考，精确控制效果佳",
    "labels": [],
    "counts": [
      1
    ],
    "fixedCount": false,
    "supportedModes": [
      "text2video",
      "frames2video",
      "image2video"
    ],
    "modeItems": {
      "frames2video": [
        2,
        2
      ],
      "image2video": [
        0,
        7
      ]
    },
    "settings": [
      "ratio",
      "resolution",
      "duration"
    ],
    "advancedSettings": [],
    "properties": {
      "ratio": {
        "key": "ratio",
        "label": "比例",
        "component": "singleButton",
        "originalField": "ratio",
        "default": "16:9",
        "enum": [
          {
            "value": "16:9",
            "label": "16:9"
          },
          {
            "value": "1:1",
            "label": "1:1"
          },
          {
            "value": "3:4",
            "label": "3:4"
          },
          {
            "value": "4:3",
            "label": "4:3"
          },
          {
            "value": "9:16",
            "label": "9:16"
          }
        ]
      },
      "resolution": {
        "key": "resolution",
        "label": "清晰度",
        "component": "singleButton",
        "originalField": "resolution",
        "default": "1080p",
        "enum": [
          {
            "value": "540p",
            "label": "540p"
          },
          {
            "value": "720p",
            "label": "720p"
          },
          {
            "value": "1080p",
            "label": "1080p"
          }
        ]
      },
      "duration": {
        "key": "duration",
        "label": "视频时长",
        "component": "slider",
        "originalField": "duration",
        "default": 8,
        "min": 1,
        "max": 8,
        "step": 1
      }
    },
    "ratios": [
      "16:9",
      "1:1",
      "3:4",
      "4:3",
      "9:16"
    ],
    "ratioDefault": "16:9",
    "resolution": [
      "540p",
      "720p",
      "1080p"
    ],
    "resolutionDefault": "1080p",
    "quality": [],
    "qualityDefault": "",
    "rules": [
      {
        "require": [
          "prompt",
          "media"
        ],
        "mode": "any"
      }
    ],
    "kind": "range",
    "min": 1,
    "max": 8,
    "platform": "vidu",
    "label": "Vidu Q2（1-8s）"
  },
  {
    "key": "viduq2-pro",
    "name": "Vidu Q2 Pro",
    "vendor": "vidu",
    "modality": "video",
    "description": "Vidu Q2 Pro",
    "labels": [],
    "counts": [
      1
    ],
    "fixedCount": false,
    "supportedModes": [
      "text2video",
      "mixed2video",
      "singleImage2video",
      "frames2video"
    ],
    "modeItems": {
      "mixed2video": [
        1,
        7
      ],
      "singleImage2video": [
        1,
        1
      ],
      "frames2video": [
        2,
        2
      ]
    },
    "settings": [
      "ratio",
      "resolution",
      "duration",
      "bgm"
    ],
    "advancedSettings": [],
    "properties": {
      "ratio": {
        "key": "ratio",
        "label": "比例",
        "component": "singleButton",
        "originalField": "ratio",
        "default": "auto",
        "enum": [
          {
            "value": "auto",
            "label": "自适应"
          }
        ]
      },
      "resolution": {
        "key": "resolution",
        "label": "清晰度",
        "component": "singleButton",
        "originalField": "resolution",
        "default": "1080p",
        "enum": [
          {
            "value": "720p",
            "label": "720p"
          },
          {
            "value": "1080p",
            "label": "1080p"
          }
        ]
      },
      "duration": {
        "key": "duration",
        "label": "生成时长",
        "component": "slider",
        "originalField": "duration",
        "default": 8,
        "min": 1,
        "max": 8,
        "step": 1
      },
      "bgm": {
        "key": "bgm",
        "label": "背景音乐",
        "component": "switch",
        "originalField": "bgm",
        "default": 0
      }
    },
    "ratios": [
      "auto"
    ],
    "ratioDefault": "auto",
    "resolution": [
      "720p",
      "1080p"
    ],
    "resolutionDefault": "1080p",
    "quality": [],
    "qualityDefault": "",
    "mixed2videoConfig": {
      "videoMax": 1,
      "imageMaxWithVideo": 4
    },
    "rules": [
      {
        "require": [
          "prompt",
          "media"
        ],
        "mode": "any"
      }
    ],
    "kind": "range",
    "min": 1,
    "max": 8,
    "platform": "vidu",
    "label": "Vidu Q2 Pro（1-8s）"
  },
  {
    "key": "viduq2-turbo",
    "name": "Vidu Q2 Turbo",
    "vendor": "vidu",
    "modality": "video",
    "description": "Vidu Q2 Turbo",
    "labels": [],
    "counts": [
      1
    ],
    "fixedCount": false,
    "supportedModes": [
      "text2video",
      "singleImage2video",
      "frames2video"
    ],
    "modeItems": {
      "singleImage2video": [
        1,
        1
      ],
      "frames2video": [
        2,
        2
      ]
    },
    "settings": [
      "ratio",
      "resolution",
      "duration"
    ],
    "advancedSettings": [],
    "properties": {
      "ratio": {
        "key": "ratio",
        "label": "比例",
        "component": "singleButton",
        "originalField": "ratio",
        "default": "auto",
        "enum": [
          {
            "value": "auto",
            "label": "自适应"
          }
        ]
      },
      "resolution": {
        "key": "resolution",
        "label": "清晰度",
        "component": "singleButton",
        "originalField": "resolution",
        "default": "1080p",
        "enum": [
          {
            "value": "720p",
            "label": "720p"
          },
          {
            "value": "1080p",
            "label": "1080p"
          }
        ]
      },
      "duration": {
        "key": "duration",
        "label": "生成时长",
        "component": "slider",
        "originalField": "duration",
        "default": 8,
        "min": 1,
        "max": 8,
        "step": 1
      }
    },
    "ratios": [
      "auto"
    ],
    "ratioDefault": "auto",
    "resolution": [
      "720p",
      "1080p"
    ],
    "resolutionDefault": "1080p",
    "quality": [],
    "qualityDefault": "",
    "rules": [
      {
        "require": [
          "prompt",
          "media"
        ],
        "mode": "any"
      }
    ],
    "kind": "range",
    "min": 1,
    "max": 8,
    "platform": "vidu",
    "label": "Vidu Q2 Turbo（1-8s）"
  },
  {
    "key": "viduq3-pro",
    "name": "Vidu Q3 Pro",
    "vendor": "vidu",
    "modality": "video",
    "description": "支持主体参考，精确控制效果佳",
    "labels": [],
    "counts": [
      1
    ],
    "fixedCount": false,
    "supportedModes": [
      "text2video",
      "singleImage2video"
    ],
    "modeItems": {
      "singleImage2video": [
        0,
        1
      ]
    },
    "settings": {
      "text2video": [
        "ratio",
        "resolution",
        "duration",
        "enableSound"
      ],
      "singleImage2video": [
        "ratio_auto",
        "resolution",
        "duration",
        "enableSound"
      ]
    },
    "advancedSettings": [
      "style"
    ],
    "properties": {
      "enableSound": {
        "key": "enableSound",
        "label": "生成音频",
        "component": "singleButton",
        "originalField": "enableSound",
        "default": "on",
        "enum": [
          {
            "value": "on",
            "label": "开启"
          },
          {
            "value": "off",
            "label": "关闭"
          }
        ],
        "tips": "为生成的视频添加音频内容"
      },
      "ratio": {
        "key": "ratio",
        "label": "比例",
        "component": "singleButton",
        "originalField": "ratio",
        "default": "16:9",
        "enum": [
          {
            "value": "16:9",
            "label": "16:9"
          },
          {
            "value": "1:1",
            "label": "1:1"
          },
          {
            "value": "3:4",
            "label": "3:4"
          },
          {
            "value": "4:3",
            "label": "4:3"
          },
          {
            "value": "9:16",
            "label": "9:16"
          }
        ]
      },
      "ratio_auto": {
        "key": "ratio_auto",
        "label": "比例",
        "component": "singleButton",
        "originalField": "ratio",
        "enum": [
          {
            "value": "auto",
            "label": "自适应"
          }
        ]
      },
      "resolution": {
        "key": "resolution",
        "label": "清晰度",
        "component": "singleButton",
        "originalField": "resolution",
        "default": "720p",
        "enum": [
          {
            "value": "540p",
            "label": "540p"
          },
          {
            "value": "720p",
            "label": "720p"
          },
          {
            "value": "1080p",
            "label": "1080p"
          }
        ]
      },
      "duration": {
        "key": "duration",
        "label": "生成时长",
        "component": "slider",
        "originalField": "duration",
        "default": 8,
        "min": 1,
        "max": 16,
        "step": 1
      },
      "style": {
        "key": "style",
        "label": "风格",
        "component": "singleSelect",
        "originalField": "style",
        "default": "general",
        "enum": [
          {
            "value": "general",
            "label": "通用"
          },
          {
            "value": "anime",
            "label": "动漫"
          }
        ]
      }
    },
    "ratios": [
      "16:9",
      "1:1",
      "3:4",
      "4:3",
      "9:16"
    ],
    "ratioDefault": "16:9",
    "resolution": [
      "540p",
      "720p",
      "1080p"
    ],
    "resolutionDefault": "720p",
    "quality": [],
    "qualityDefault": "",
    "rules": [
      {
        "require": [
          "prompt",
          "media"
        ],
        "mode": "any"
      },
      {
        "require": [
          "prompt"
        ],
        "forModeTypes": [
          "text2video"
        ]
      }
    ],
    "kind": "range",
    "min": 1,
    "max": 16,
    "platform": "vidu",
    "label": "Vidu Q3 Pro（1-16s）"
  },
  {
    "key": "omnihuman-1.5",
    "name": "OmniHuman 1.5",
    "vendor": "omnihuman",
    "modality": "video",
    "description": "多模态数字人视频生成",
    "labels": [],
    "counts": [
      1
    ],
    "fixedCount": false,
    "supportedModes": [
      "text2video",
      "singleImage2video",
      "audio2video"
    ],
    "modeItems": {
      "singleImage2video": [
        1,
        1
      ],
      "audio2video": [
        1,
        1
      ]
    },
    "settings": [
      "ratio",
      "resolution"
    ],
    "advancedSettings": [
      "fastMode"
    ],
    "properties": {
      "ratio": {
        "key": "ratio",
        "label": "比例",
        "component": "singleButton",
        "originalField": "ratio",
        "default": "auto",
        "enum": [
          {
            "value": "auto",
            "label": "自适应"
          }
        ]
      },
      "resolution": {
        "key": "resolution",
        "label": "清晰度",
        "component": "singleButton",
        "originalField": "resolution",
        "default": "auto",
        "enum": [
          {
            "value": "auto",
            "label": "自适应"
          }
        ]
      },
      "fastMode": {
        "key": "fastMode",
        "label": "快速模式",
        "component": "switch",
        "originalField": "fastMode",
        "default": 0,
        "tips": "加快生成速度，但会降低画面质量"
      }
    },
    "ratios": [
      "auto"
    ],
    "ratioDefault": "auto",
    "resolution": [
      "auto"
    ],
    "resolutionDefault": "auto",
    "quality": [],
    "qualityDefault": "",
    "rules": [
      {
        "require": [
          "image",
          "audio"
        ],
        "mode": "all",
        "message": "请同时添加参考图片和音频"
      }
    ],
    "kind": "none",
    "platform": "omnihuman",
    "label": "OmniHuman 1.5（自适应时长）"
  },
  {
    "key": "kling-v2-5-turbo-pro",
    "name": "Kling 2.5",
    "vendor": "Kling",
    "modality": "video",
    "description": "速度快、效果稳定、性价比高",
    "labels": [],
    "counts": [
      1
    ],
    "fixedCount": false,
    "supportedModes": [
      "text2video",
      "frames2video",
      "singleImage2video"
    ],
    "modeItems": {
      "frames2video": [
        2,
        2
      ],
      "singleImage2video": [
        0,
        1
      ]
    },
    "settings": {
      "text2video": [
        "ratio",
        "quality",
        "duration"
      ],
      "frames2video": [
        "ratio_auto",
        "quality_high",
        "duration"
      ],
      "singleImage2video": [
        "ratio_auto",
        "quality",
        "duration"
      ]
    },
    "advancedSettings": [],
    "properties": {
      "ratio": {
        "key": "ratio",
        "label": "比例",
        "component": "singleButton",
        "originalField": "ratio",
        "default": "16:9",
        "enum": [
          {
            "value": "16:9",
            "label": "16:9"
          },
          {
            "value": "1:1",
            "label": "1:1"
          },
          {
            "value": "9:16",
            "label": "9:16"
          }
        ]
      },
      "ratio_auto": {
        "key": "ratio_auto",
        "label": "比例",
        "component": "singleButton",
        "originalField": "ratio",
        "enum": [
          {
            "value": "auto",
            "label": "自适应"
          }
        ]
      },
      "quality": {
        "key": "quality",
        "label": "生成品质",
        "component": "singleButton",
        "originalField": "quality",
        "default": "high",
        "enum": [
          {
            "value": "low",
            "label": "标准"
          },
          {
            "value": "high",
            "label": "高品质"
          }
        ]
      },
      "quality_high": {
        "key": "quality_high",
        "label": "生成品质",
        "component": "singleButton",
        "originalField": "quality",
        "default": "high",
        "enum": [
          {
            "value": "high",
            "label": "高品质"
          }
        ]
      },
      "duration": {
        "key": "duration",
        "label": "生成时长",
        "component": "singleButton",
        "originalField": "duration",
        "default": 5,
        "enum": [
          {
            "value": 5,
            "label": "5s"
          },
          {
            "value": 10,
            "label": "10s"
          }
        ]
      }
    },
    "ratios": [
      "16:9",
      "1:1",
      "9:16"
    ],
    "ratioDefault": "16:9",
    "resolution": [],
    "resolutionDefault": "",
    "quality": [
      "low",
      "high"
    ],
    "qualityDefault": "high",
    "rules": [
      {
        "require": [
          "prompt",
          "media"
        ],
        "mode": "any"
      },
      {
        "require": [
          "prompt"
        ],
        "forModeTypes": [
          "text2video"
        ]
      }
    ],
    "kind": "discrete",
    "values": [
      5,
      10
    ],
    "platform": "kling",
    "label": "Kling 2.5（5/10s）"
  },
  {
    "key": "wanxiang-plus",
    "name": "Wan 2.2",
    "vendor": "Wan",
    "modality": "video",
    "description": "支持特效、玩法千变万化",
    "labels": [],
    "counts": [
      1
    ],
    "fixedCount": false,
    "supportedModes": [
      "text2video",
      "singleImage2video"
    ],
    "modeItems": {
      "singleImage2video": [
        0,
        1
      ]
    },
    "settings": {
      "text2video": [
        "ratio",
        "resolution",
        "duration"
      ],
      "singleImage2video": [
        "ratio",
        "resolution",
        "duration"
      ]
    },
    "advancedSettings": [],
    "properties": {
      "ratio": {
        "key": "ratio",
        "label": "比例",
        "component": "singleButton",
        "originalField": "ratio",
        "default": "16:9",
        "enum": [
          {
            "value": "16:9",
            "label": "16:9"
          },
          {
            "value": "9:16",
            "label": "9:16"
          }
        ]
      },
      "resolution": {
        "key": "resolution",
        "label": "清晰度",
        "component": "singleButton",
        "originalField": "resolution",
        "default": "720P",
        "enum": [
          {
            "value": "480P",
            "label": "480P"
          },
          {
            "value": "720P",
            "label": "720P"
          }
        ]
      },
      "duration": {
        "key": "duration",
        "label": "生成时长",
        "component": "singleButton",
        "originalField": "duration",
        "default": 5,
        "enum": [
          {
            "value": 5,
            "label": "5s"
          }
        ]
      }
    },
    "ratios": [
      "16:9",
      "9:16"
    ],
    "ratioDefault": "16:9",
    "resolution": [
      "480P",
      "720P"
    ],
    "resolutionDefault": "720P",
    "quality": [],
    "qualityDefault": "",
    "rules": [
      {
        "require": [
          "prompt",
          "media"
        ],
        "mode": "any"
      },
      {
        "require": [
          "prompt"
        ],
        "forModeTypes": [
          "text2video"
        ]
      }
    ],
    "kind": "discrete",
    "values": [
      5
    ],
    "platform": "wan",
    "label": "Wan 2.2（5s）"
  },
  {
    "key": "wanxiang-preview",
    "name": "Wan 2.5",
    "vendor": "Wan",
    "modality": "video",
    "description": "支持特效、直出音画同步",
    "labels": [],
    "counts": [
      1
    ],
    "fixedCount": false,
    "supportedModes": [
      "text2video",
      "audio2video",
      "singleImage2video"
    ],
    "modeItems": {
      "audio2video": [
        0,
        0
      ],
      "singleImage2video": [
        0,
        1
      ]
    },
    "settings": {
      "text2video": [
        "ratio",
        "resolution",
        "duration",
        "enableSound"
      ],
      "singleImage2video": [
        "ratio_auto",
        "resolution",
        "duration",
        "enableSound"
      ],
      "audio2video": [
        "ratio",
        "resolution",
        "duration",
        "enableSound"
      ]
    },
    "advancedSettings": [],
    "properties": {
      "ratio": {
        "key": "ratio",
        "label": "比例",
        "component": "singleButton",
        "originalField": "ratio",
        "default": "16:9",
        "enum": [
          {
            "value": "16:9",
            "label": "16:9"
          },
          {
            "value": "1:1",
            "label": "1:1"
          },
          {
            "value": "9:16",
            "label": "9:16"
          }
        ]
      },
      "ratio_auto": {
        "key": "ratio_auto",
        "label": "比例",
        "component": "singleButton",
        "originalField": "ratio",
        "enum": [
          {
            "value": "auto",
            "label": "自适应"
          }
        ]
      },
      "resolution": {
        "key": "resolution",
        "label": "清晰度",
        "component": "singleButton",
        "originalField": "resolution",
        "default": "1080P",
        "enum": [
          {
            "value": "480P",
            "label": "480P"
          },
          {
            "value": "720P",
            "label": "720P"
          },
          {
            "value": "1080P",
            "label": "1080P"
          }
        ]
      },
      "duration": {
        "key": "duration",
        "label": "生成时长",
        "component": "singleButton",
        "originalField": "duration",
        "default": 5,
        "enum": [
          {
            "value": 5,
            "label": "5s"
          },
          {
            "value": 10,
            "label": "10s"
          }
        ]
      },
      "enableSound": {
        "key": "enableSound",
        "label": "生成音频",
        "component": "singleButton",
        "originalField": "enableSound",
        "default": "on",
        "enum": [
          {
            "value": "on",
            "label": "开启"
          },
          {
            "value": "off",
            "label": "关闭"
          }
        ]
      }
    },
    "ratios": [
      "16:9",
      "1:1",
      "9:16"
    ],
    "ratioDefault": "16:9",
    "resolution": [
      "480P",
      "720P",
      "1080P"
    ],
    "resolutionDefault": "1080P",
    "quality": [],
    "qualityDefault": "",
    "rules": [
      {
        "require": [
          "prompt",
          "media"
        ],
        "mode": "any"
      },
      {
        "require": [
          "prompt"
        ],
        "forModeTypes": [
          "text2video"
        ]
      }
    ],
    "kind": "discrete",
    "values": [
      5,
      10
    ],
    "platform": "wan",
    "label": "Wan 2.5（5/10s）"
  },
  {
    "key": "pixverse-v5.5",
    "name": "Pixverse V5.5",
    "vendor": "Pixverse",
    "modality": "video",
    "description": "支持特效、玩法丰富",
    "labels": [],
    "counts": [
      1
    ],
    "fixedCount": false,
    "supportedModes": [
      "text2video",
      "singleImage2video",
      "frames2video"
    ],
    "modeItems": {
      "singleImage2video": [
        0,
        1
      ],
      "frames2video": [
        2,
        2
      ]
    },
    "settings": {
      "text2video": [
        "ratio",
        "resolution",
        "duration",
        "enableSound"
      ],
      "singleImage2video": [
        "ratio_auto",
        "resolution",
        "duration"
      ],
      "frames2video": [
        "ratio_auto",
        "resolution",
        "duration",
        "enableSound"
      ]
    },
    "advancedSettings": {
      "text2video": [
        "style",
        "multiClip"
      ],
      "singleImage2video": [
        "style",
        "multiClip"
      ],
      "frames2video": [
        "style"
      ]
    },
    "properties": {
      "ratio": {
        "key": "ratio",
        "label": "比例",
        "component": "singleButton",
        "originalField": "ratio",
        "default": "16:9",
        "enum": [
          {
            "value": "16:9",
            "label": "16:9"
          },
          {
            "value": "4:3",
            "label": "4:3"
          },
          {
            "value": "1:1",
            "label": "1:1"
          },
          {
            "value": "3:4",
            "label": "3:4"
          },
          {
            "value": "9:16",
            "label": "9:16"
          }
        ]
      },
      "ratio_auto": {
        "key": "ratio_auto",
        "label": "比例",
        "component": "singleButton",
        "originalField": "ratio",
        "enum": [
          {
            "value": "auto",
            "label": "自适应"
          }
        ]
      },
      "resolution": {
        "key": "resolution",
        "label": "清晰度",
        "component": "singleButton",
        "originalField": "resolution",
        "default": "720P",
        "enum": [
          {
            "value": "540P",
            "label": "540P"
          },
          {
            "value": "720P",
            "label": "720P"
          },
          {
            "value": "1080P",
            "label": "1080P"
          }
        ]
      },
      "duration": {
        "key": "duration",
        "label": "生成时长",
        "component": "singleButton",
        "originalField": "duration",
        "default": 5,
        "enum": [
          {
            "value": 5,
            "label": "5s"
          },
          {
            "value": 8,
            "label": "8s"
          },
          {
            "value": 10,
            "label": "10s"
          }
        ]
      },
      "enableSound": {
        "key": "enableSound",
        "label": "生成音频",
        "component": "singleButton",
        "originalField": "enableSound",
        "default": "on",
        "enum": [
          {
            "value": "on",
            "label": "开启"
          },
          {
            "value": "off",
            "label": "关闭"
          }
        ]
      },
      "style": {
        "key": "style",
        "label": "风格",
        "component": "singleSelect",
        "originalField": "style",
        "default": "general",
        "enum": [
          {
            "value": "general",
            "label": "通用"
          },
          {
            "value": "anime",
            "label": "动漫"
          },
          {
            "value": "3d_animation",
            "label": "3D"
          },
          {
            "value": "clay",
            "label": "粘土"
          },
          {
            "value": "comic",
            "label": "漫画"
          },
          {
            "value": "cyberpunk",
            "label": "赛博朋克"
          }
        ],
        "tips": "选择视频生成风格以获得不同的创意效果"
      },
      "multiClip": {
        "key": "multiClip",
        "label": "多镜头",
        "component": "switch",
        "originalField": "multiClip",
        "default": 1,
        "tips": "生成包含多个镜头角度和场景切换的视频"
      }
    },
    "ratios": [
      "16:9",
      "4:3",
      "1:1",
      "3:4",
      "9:16"
    ],
    "ratioDefault": "16:9",
    "resolution": [
      "540P",
      "720P",
      "1080P"
    ],
    "resolutionDefault": "720P",
    "quality": [],
    "qualityDefault": "",
    "settingsRules": [
      {
        "conflict": [
          {
            "field": "resolution",
            "values": [
              "1080P"
            ]
          },
          {
            "field": "duration",
            "values": [
              10
            ]
          }
        ],
        "message": "1080P 不支持生成 10s 视频"
      }
    ],
    "rules": [
      {
        "require": [
          "prompt"
        ]
      }
    ],
    "kind": "discrete",
    "values": [
      5,
      8,
      10
    ],
    "platform": "pixverse",
    "label": "Pixverse V5.5（5/8/10s）"
  },
  {
    "key": "pixverse-v5",
    "name": "Pixverse V5",
    "vendor": "Pixverse",
    "modality": "video",
    "description": "支持特效、玩法丰富",
    "labels": [],
    "counts": [
      1
    ],
    "fixedCount": false,
    "supportedModes": [
      "text2video",
      "singleImage2video",
      "frames2video"
    ],
    "modeItems": {
      "singleImage2video": [
        0,
        1
      ],
      "frames2video": [
        2,
        2
      ]
    },
    "settings": {
      "text2video": [
        "ratio",
        "resolution",
        "duration"
      ],
      "singleImage2video": [
        "ratio_auto",
        "resolution",
        "duration"
      ],
      "frames2video": [
        "ratio_auto",
        "resolution",
        "duration"
      ]
    },
    "advancedSettings": {
      "text2video": [
        "style",
        "soundEffect"
      ],
      "singleImage2video": [
        "style",
        "soundEffect"
      ],
      "frames2video": [
        "style",
        "soundEffect"
      ]
    },
    "properties": {
      "ratio": {
        "key": "ratio",
        "label": "比例",
        "component": "singleButton",
        "originalField": "ratio",
        "default": "16:9",
        "enum": [
          {
            "value": "16:9",
            "label": "16:9"
          },
          {
            "value": "4:3",
            "label": "4:3"
          },
          {
            "value": "1:1",
            "label": "1:1"
          },
          {
            "value": "3:4",
            "label": "3:4"
          },
          {
            "value": "9:16",
            "label": "9:16"
          }
        ]
      },
      "ratio_auto": {
        "key": "ratio_auto",
        "label": "比例",
        "component": "singleButton",
        "originalField": "ratio",
        "enum": [
          {
            "value": "auto",
            "label": "自适应"
          }
        ]
      },
      "resolution": {
        "key": "resolution",
        "label": "清晰度",
        "component": "singleButton",
        "originalField": "resolution",
        "default": "1080P",
        "enum": [
          {
            "value": "540P",
            "label": "540P"
          },
          {
            "value": "720P",
            "label": "720P"
          },
          {
            "value": "1080P",
            "label": "1080P"
          }
        ]
      },
      "duration": {
        "key": "duration",
        "label": "生成时长",
        "component": "singleButton",
        "originalField": "duration",
        "default": 5,
        "enum": [
          {
            "value": 5,
            "label": "5s"
          },
          {
            "value": 8,
            "label": "8s"
          }
        ]
      },
      "soundEffect": {
        "key": "soundEffect",
        "label": "声音效果",
        "component": "switch",
        "originalField": "soundEffect",
        "default": 1,
        "tips": "为视频生成匹配的声音效果"
      },
      "style": {
        "key": "style",
        "label": "风格",
        "component": "singleSelect",
        "originalField": "style",
        "default": "general",
        "enum": [
          {
            "value": "general",
            "label": "通用"
          },
          {
            "value": "anime",
            "label": "动漫"
          },
          {
            "value": "3d_animation",
            "label": "3D"
          },
          {
            "value": "clay",
            "label": "粘土"
          },
          {
            "value": "comic",
            "label": "漫画"
          },
          {
            "value": "cyberpunk",
            "label": "赛博朋克"
          }
        ],
        "tips": "选择视频生成风格以获得不同的创意效果"
      }
    },
    "ratios": [
      "16:9",
      "4:3",
      "1:1",
      "3:4",
      "9:16"
    ],
    "ratioDefault": "16:9",
    "resolution": [
      "540P",
      "720P",
      "1080P"
    ],
    "resolutionDefault": "1080P",
    "quality": [],
    "qualityDefault": "",
    "rules": [
      {
        "require": [
          "prompt",
          "media"
        ],
        "mode": "any"
      },
      {
        "require": [
          "prompt"
        ],
        "forModeTypes": [
          "text2video"
        ]
      }
    ],
    "kind": "discrete",
    "values": [
      5,
      8
    ],
    "platform": "pixverse",
    "label": "Pixverse V5（5/8s）"
  }
];

export const LIBTV_ALL_MODELS: readonly CatalogModel[] = [...LIBTV_IMAGE_MODELS, ...LIBTV_VIDEO_MODELS];

const IMAGE_MODEL_BY_KEY = new Map<string, ImageCatalogModel>(LIBTV_IMAGE_MODELS.map((m) => [m.key, m]));
const VIDEO_MODEL_BY_KEY = new Map<string, VideoCatalogModel>(LIBTV_VIDEO_MODELS.map((m) => [m.key, m]));

export function resolveLegacyVideoModelKey(key: string): string {
  return LEGACY_VIDEO_MODEL_MAP[key] ?? key;
}

export function findImageModel(key?: string | null): ImageCatalogModel {
  if (key && IMAGE_MODEL_BY_KEY.has(key)) {
    return IMAGE_MODEL_BY_KEY.get(key)!;
  }
  return IMAGE_MODEL_BY_KEY.get(DEFAULT_IMAGE_MODEL_KEY) ?? LIBTV_IMAGE_MODELS[0]!;
}

export function findVideoModel(key?: string | null): VideoCatalogModel {
  const mapped = key ? resolveLegacyVideoModelKey(key) : key;
  if (mapped && VIDEO_MODEL_BY_KEY.has(mapped)) {
    return VIDEO_MODEL_BY_KEY.get(mapped)!;
  }
  return VIDEO_MODEL_BY_KEY.get(DEFAULT_VIDEO_MODEL_KEY) ?? LIBTV_VIDEO_MODELS[0]!;
}

export function findModelByKey(key?: string | null): CatalogModel | undefined {
  if (!key) return undefined;
  const img = IMAGE_MODEL_BY_KEY.get(key);
  if (img) return img;
  const mapped = resolveLegacyVideoModelKey(key);
  return VIDEO_MODEL_BY_KEY.get(mapped);
}

export function getModelDisplayName(key: string): string {
  if (!key) return "";
  const img = IMAGE_MODEL_BY_KEY.get(key);
  if (img) return img.name;
  const mapped = resolveLegacyVideoModelKey(key);
  const vid = VIDEO_MODEL_BY_KEY.get(mapped);
  if (vid) return vid.name;
  return String(key);
}

export function getModeTypeLabel(modeType: string): string {
  return MODE_TYPE_LABELS[modeType] || modeType || "";
}

export function getImageModeType(model: ImageCatalogModel | undefined, refCount = 0): "text2image" | "image2image" {
  if (!model) return "text2image";
  if ((model.imageRefMin || 0) > 0) return "image2image";
  return refCount > 0 ? "image2image" : "text2image";
}

const PREFERRED_VIDEO_MODES = [
  "mixed2video",
  "image2video",
  "frames2video",
  "singleImage2video",
  "multiFrame2video",
  "text2video",
  "video2video",
  "videoEdit2video",
  "videoExtend2video",
  "audio2video"
] as const;

export function getVideoSupportedModes(model: VideoCatalogModel | undefined): string[] {
  if (!model) return ["text2video"];
  return Array.isArray(model.supportedModes) && model.supportedModes.length > 0
    ? model.supportedModes
    : ["text2video"];
}

export function getDefaultVideoMode(model: VideoCatalogModel | undefined, preferredMode: string | null = null): string {
  const supported = getVideoSupportedModes(model);
  if (preferredMode && supported.includes(preferredMode)) {
    return preferredMode;
  }
  for (const candidate of PREFERRED_VIDEO_MODES) {
    if (supported.includes(candidate)) return candidate;
  }
  return supported[0] ?? "text2video";
}

function resolveModeList(bucket: string[] | Record<string, string[]> | undefined, modeType?: string): string[] {
  if (!bucket) return [];
  if (Array.isArray(bucket)) return [...bucket];
  if (typeof bucket === "object") {
    if (modeType && Array.isArray(bucket[modeType])) return [...bucket[modeType]];
    const firstKey = Object.keys(bucket)[0];
    return firstKey && Array.isArray(bucket[firstKey]) ? [...bucket[firstKey]] : [];
  }
  return [];
}

export function getActivePropKeys(
  model: CatalogModel | undefined,
  modeType?: string
): { settingsKeys: string[]; advancedKeys: string[]; allKeys: string[] } {
  if (!model) return { settingsKeys: [], advancedKeys: [], allKeys: [] };
  const settingsKeys = resolveModeList(model.settings, modeType);
  const advancedKeys = resolveModeList(model.advancedSettings, modeType);
  if (Array.isArray(model.modelSettings) && model.modelSettings.length > 0) {
    for (const k of model.modelSettings) {
      if (!settingsKeys.includes(k) && !advancedKeys.includes(k) && model.properties?.[k]) {
        advancedKeys.push(k);
      }
    }
  }
  const seen = new Set<string>();
  const allKeys: string[] = [];
  for (const k of [...settingsKeys, ...advancedKeys]) {
    if (!seen.has(k) && model.properties?.[k]) {
      seen.add(k);
      allKeys.push(k);
    }
  }
  return {
    settingsKeys: settingsKeys.filter((k) => Boolean(model.properties?.[k])),
    advancedKeys: advancedKeys.filter((k) => Boolean(model.properties?.[k])),
    allKeys
  };
}

export function matchesConditionMap(
  condMap: Record<string, unknown> | undefined,
  values: Record<string, unknown> | undefined
): boolean {
  if (!condMap || typeof condMap !== "object") return true;
  for (const [field, expected] of Object.entries(condMap)) {
    const cur = values?.[field];
    if (Array.isArray(expected)) {
      if (!expected.includes(cur)) return false;
    } else if (cur !== expected) {
      return false;
    }
  }
  return true;
}

export function isPropActive(
  propDef: ModelPropertyDef | undefined,
  values: Record<string, unknown> | undefined
): boolean {
  if (!propDef) return false;
  if (!propDef.activeWhen) return true;
  return matchesConditionMap(propDef.activeWhen, values);
}

export function getPropLockInfo(
  propDef: ModelPropertyDef | undefined,
  values: Record<string, unknown> | undefined
): { locked: boolean; hint: string } {
  if (!propDef || !propDef.lockedWhen) return { locked: false, hint: "" };
  const locked = matchesConditionMap(propDef.lockedWhen, values);
  return { locked, hint: locked ? (propDef.lockedHint || "当前组合下该参数已锁定") : "" };
}

export function getPropValueLabel(propDef: ModelPropertyDef | undefined, val: unknown): string {
  if (!propDef) return String(val ?? "");
  if (Array.isArray(propDef.enum)) {
    const hit = propDef.enum.find((o) => String(o.value) === String(val));
    if (hit) return hit.label;
  }
  if (propDef.component === "switch") {
    return isSwitchOn(val) ? "开启" : "关闭";
  }
  return String(val ?? "");
}

export function isSwitchOn(val: unknown): boolean {
  return val === true || val === 1 || val === "1" || val === "on" || val === "true";
}

export function evaluateSettingsRules(
  model: CatalogModel | undefined,
  modeType: string,
  values: Record<string, unknown> | undefined,
  context: { hasVideoRef?: boolean } = {}
): ModelRuleEvaluation {
  const disabledValues: Record<string, Set<string>> = {};
  const overrides: Record<string, { min?: number; max?: number }> = {};
  const notices: string[] = [];
  const rules = Array.isArray(model?.settingsRules) ? model.settingsRules : [];

  const addDisabled = (field: string, vals: Array<string | number> | undefined): void => {
    if (!disabledValues[field]) disabledValues[field] = new Set<string>();
    for (const v of vals ?? []) disabledValues[field].add(String(v));
  };

  for (const rule of rules) {
    if (Array.isArray(rule.forModeTypes) && rule.forModeTypes.length > 0) {
      if (!rule.forModeTypes.includes(modeType)) continue;
    }
    if (rule.inputWhen?.videoList === "notEmpty" && !context.hasVideoRef) {
      continue;
    }

    if (Array.isArray(rule.conflict) && rule.conflict.length === 2) {
      const [a, b] = rule.conflict;
      const valA = values?.[a.field];
      const valB = values?.[b.field];
      const matchA = (a.values || []).some((v) => String(v) === String(valA));
      const matchB = (b.values || []).some((v) => String(v) === String(valB));
      if (matchA) addDisabled(b.field, b.values);
      if (matchB) addDisabled(a.field, a.values);
      if (matchA && matchB && rule.message) notices.push(rule.message);
      continue;
    }

    const condWithMode: Record<string, unknown> = rule.when ? { ...rule.when } : {};
    if (typeof condWithMode.modeType === "string") {
      if (condWithMode.modeType !== modeType) continue;
      delete condWithMode.modeType;
    }
    if (!matchesConditionMap(condWithMode, values)) continue;

    if (rule.disable && typeof rule.disable === "object") {
      for (const [f, vals] of Object.entries(rule.disable)) {
        addDisabled(f, vals);
      }
    }
    if (rule.override && typeof rule.override === "object") {
      for (const [f, ov] of Object.entries(rule.override)) {
        overrides[f] = { ...(overrides[f] ?? {}), ...ov };
      }
    }
    if (rule.message) {
      notices.push(rule.message);
    }
  }

  return { disabledValues, overrides, notices };
}

export function getPrimaryRatioPropKey(model: CatalogModel | undefined, modeType?: string): string | null {
  const { allKeys } = getActivePropKeys(model, modeType);
  for (const k of ["ratio", "ratio_t2v", "ratio_auto"]) {
    if (allKeys.includes(k)) return k;
  }
  return null;
}

export function getPrimaryDurationPropKey(model: CatalogModel | undefined, modeType?: string): string | null {
  const { allKeys } = getActivePropKeys(model, modeType);
  for (const k of ["duration", "duration_10", "duration_auto"]) {
    if (allKeys.includes(k)) return k;
  }
  return null;
}

export function getPrimaryResQualPropKey(model: CatalogModel | undefined, modeType?: string): string | null {
  const { allKeys } = getActivePropKeys(model, modeType);
  for (const k of ["resolution", "resolution_txt", "quality_4k", "quality_high", "quality"]) {
    if (allKeys.includes(k)) return k;
  }
  return null;
}

export function buildNormalizedParams(
  model: CatalogModel | undefined,
  modeType: string,
  rawValues: Record<string, unknown> = {},
  projCfg: NormalizedProjectModelDefaults | null = null,
  context: { hasVideoRef?: boolean } = {}
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!model) return out;
  const { allKeys } = getActivePropKeys(model, modeType);

  for (const key of allKeys) {
    const prop = model.properties?.[key];
    if (!prop) continue;
    let val = rawValues?.[key];
    if (val === undefined && prop.originalField && rawValues?.[prop.originalField] !== undefined) {
      val = rawValues[prop.originalField];
    }
    if (val === undefined && (key === "ratio" || key === "ratio_t2v") && projCfg?.aspectRatio) {
      val = projCfg.aspectRatio;
    }
    if (val === undefined && key === "resolution" && model.modality === "image" && projCfg?.defaultImageResolution) {
      val = projCfg.defaultImageResolution;
    }
    if (val === undefined && (key === "resolution" || key === "resolution_txt") && model.modality === "video" && projCfg?.defaultVideoResolution) {
      val = projCfg.defaultVideoResolution;
    }
    if (val === undefined && key === "quality" && model.modality === "image" && projCfg?.defaultImageQuality) {
      val = projCfg.defaultImageQuality;
    }
    if (val === undefined && (key === "quality" || key === "quality_4k" || key === "quality_high") && model.modality === "video" && projCfg?.defaultVideoQuality) {
      val = projCfg.defaultVideoQuality;
    }
    if (val === undefined && key === "background" && model.modality === "image" && projCfg?.defaultImageBackground) {
      val = projCfg.defaultImageBackground;
    }
    if (val === undefined && key === "enableSound" && model.modality === "video" && projCfg?.defaultVideoEnableSound !== undefined) {
      val = projCfg.defaultVideoEnableSound;
    }

    if (prop.component === "switch") {
      out[key] = val === undefined || val === null || val === "" ? isSwitchOn(prop.default) : isSwitchOn(val);
    } else if (prop.component === "slider") {
      const min = Number(prop.min ?? 0);
      const max = Number(prop.max ?? 100);
      const isMissing =
        val === undefined ||
        val === null ||
        typeof val === "boolean" ||
        (typeof val === "string" && val.trim() === "");
      const num = isMissing ? Number.NaN : Number(val);
      out[key] = Number.isFinite(num) ? Math.max(min, Math.min(max, num)) : Number(prop.default ?? min);
    } else if (Array.isArray(prop.enum) && prop.enum.length > 0) {
      const hit = prop.enum.find((o) => String(o.value) === String(val));
      if (hit) {
        out[key] = hit.value;
      } else {
        const defHit = prop.enum.find((o) => String(o.value) === String(prop.default));
        out[key] = defHit ? defHit.value : prop.enum[0]!.value;
      }
    } else {
      out[key] = val !== undefined && val !== null ? String(val) : String(prop.default ?? "");
    }
  }

  const validCounts = Array.isArray(model.counts) && model.counts.length > 0 ? model.counts : [1];
  const rawCountInput = rawValues?.count;
  const isCountMissing =
    rawCountInput === undefined ||
    rawCountInput === null ||
    typeof rawCountInput === "boolean" ||
    (typeof rawCountInput === "string" && rawCountInput.trim() === "");
  const rawCount = isCountMissing ? Number.NaN : Number(rawCountInput);
  out.count = Number.isInteger(rawCount) && validCounts.includes(rawCount)
    ? rawCount
    : model.fixedCount
      ? validCounts[0]
      : validCounts.includes(2)
        ? 2
        : validCounts[0];

  const rules = Array.isArray(model.settingsRules) ? model.settingsRules : [];
  for (const rule of rules) {
    if (Array.isArray(rule.forModeTypes) && rule.forModeTypes.length > 0 && !rule.forModeTypes.includes(modeType)) {
      continue;
    }
    if (rule.inputWhen?.videoList === "notEmpty" && !context.hasVideoRef) continue;

    if (Array.isArray(rule.conflict) && rule.conflict.length === 2) {
      const [a, b] = rule.conflict;
      const matchA = (a.values || []).some((v) => String(v) === String(out[a.field]));
      const matchB = (b.values || []).some((v) => String(v) === String(out[b.field]));
      if (matchA && matchB) {
        const propB = model.properties?.[b.field];
        if (propB?.enum) {
          const safe = propB.enum.find((o) => !(b.values || []).some((v) => String(v) === String(o.value)));
          if (safe) out[b.field] = safe.value;
        }
      }
      continue;
    }

    const condWithMode: Record<string, unknown> = rule.when ? { ...rule.when } : {};
    if (typeof condWithMode.modeType === "string") {
      if (condWithMode.modeType !== modeType) continue;
      delete condWithMode.modeType;
    }
    if (!matchesConditionMap(condWithMode, out)) continue;

    if (rule.disable && rule.fallback) {
      for (const [f, disVals] of Object.entries(rule.disable)) {
        if ((disVals || []).some((v) => String(v) === String(out[f])) && rule.fallback[f] !== undefined) {
          out[f] = rule.fallback[f];
        }
      }
    }
    if (rule.override) {
      for (const [f, ov] of Object.entries(rule.override)) {
        if (out[f] !== undefined) {
          let num = Number(out[f]);
          if (Number.isFinite(num)) {
            if (ov.min !== undefined) num = Math.max(Number(ov.min), num);
            if (ov.max !== undefined) num = Math.min(Number(ov.max), num);
            out[f] = num;
          }
        }
      }
    }
  }

  return out;
}

export function getVideoDurationSpec(
  model: VideoCatalogModel | undefined,
  modeType: string,
  values: Record<string, unknown> = {},
  context: { hasVideoRef?: boolean } = {}
): {
  key: string | null;
  kind: "none" | "auto" | "discrete" | "range";
  min?: number;
  max?: number;
  step?: number;
  allowed: number[];
  disabled: Set<string>;
  defaultVal: number;
  label: string;
} {
  const durKey = getPrimaryDurationPropKey(model, modeType);
  if (!durKey || !model) {
    return { key: null, kind: "none", allowed: [], disabled: new Set<string>(), defaultVal: 0, label: "模型自适应" };
  }
  const prop = model.properties[durKey];
  if (!prop) {
    return { key: null, kind: "none", allowed: [], disabled: new Set<string>(), defaultVal: 0, label: "模型自适应" };
  }
  const ruleEval = evaluateSettingsRules(model, modeType, values, context);
  const disSet = ruleEval.disabledValues[durKey] ?? new Set<string>();
  const ov = ruleEval.overrides[durKey] ?? {};

  if (prop.enum) {
    const numericVals = prop.enum.map((o) => Number(o.value)).filter((n) => Number.isFinite(n) && n > 0);
    if (numericVals.length === 0) {
      return { key: durKey, kind: "auto", allowed: [], disabled: disSet, defaultVal: 0, label: "Auto" };
    }
    const sorted = [...numericVals].sort((a, b) => a - b);
    return {
      key: durKey,
      kind: "discrete",
      allowed: sorted,
      disabled: disSet,
      defaultVal: Number(prop.default || sorted[0]),
      label: sorted.join("/")
    };
  }

  const min = Number(ov.min ?? prop.min ?? 4);
  const max = Number(ov.max ?? prop.max ?? 15);
  const step = Math.max(1, Number(prop.step ?? 1));
  const allowed: number[] = [];
  for (let d = min; d <= max; d += step) allowed.push(d);
  return {
    key: durKey,
    kind: "range",
    min,
    max,
    step,
    allowed,
    disabled: disSet,
    defaultVal: Math.max(min, Math.min(max, Number(prop.default ?? min))),
    label: min + "-" + max
  };
}

export function getVideoRefLimits(
  model: VideoCatalogModel | undefined,
  modeType: string
): {
  min: number;
  max: number;
  mixed2videoConfig: Mixed2VideoConfig | null;
  videoEdit2videoConfig: VideoEdit2VideoConfig | null;
  summary: string;
} {
  if (!model) {
    return { min: 0, max: 0, mixed2videoConfig: null, videoEdit2videoConfig: null, summary: "无参考素材限制" };
  }
  if (modeType === "text2video") {
    return { min: 0, max: 0, mixed2videoConfig: null, videoEdit2videoConfig: null, summary: "文生视频模式无需上传参考图" };
  }
  const range = model.modeItems?.[modeType];
  const min = Array.isArray(range) ? Number(range[0] || 0) : 0;
  const max = Array.isArray(range) ? Number(range[1] || 0) : 0;
  const parts: string[] = [];
  if (modeType === "mixed2video" && model.mixed2videoConfig) {
    const mc = model.mixed2videoConfig;
    if (mc.imageMax !== undefined) parts.push("图片最多 " + mc.imageMax);
    if (mc.imageMaxWithVideo !== undefined) parts.push("含视频时图最多 " + mc.imageMaxWithVideo);
    if (mc.videoMax !== undefined && mc.videoMax > 0) parts.push("视频最多 " + mc.videoMax);
    if (mc.audioMax !== undefined && mc.audioMax > 0) parts.push("音频最多 " + mc.audioMax);
    if (max > 0) parts.push("总计 " + min + "-" + max);
  } else if (modeType === "videoEdit2video" && model.videoEdit2videoConfig) {
    const ec = model.videoEdit2videoConfig;
    if (ec.videoMax) parts.push("视频最多 " + ec.videoMax);
    if (ec.imageMaxWithVideo) parts.push("参考图最多 " + ec.imageMaxWithVideo);
  } else if (max > 0) {
    parts.push(min === max ? "需 " + max + " 个素材" : min + "-" + max + " 个素材");
  } else if (range && min === 0 && max === 0) {
    parts.push("仅提示词 / 无需额外图片");
  }
  return {
    min,
    max,
    mixed2videoConfig: model.mixed2videoConfig ?? null,
    videoEdit2videoConfig: model.videoEdit2videoConfig ?? null,
    summary: parts.length > 0 ? getModeTypeLabel(modeType) + "：" + parts.join("，") : getModeTypeLabel(modeType)
  };
}

export function describeImageModel(m: ImageCatalogModel | undefined): string {
  if (!m) return "";
  const parts: string[] = [];
  if (m.fixedCount) parts.push("固定4张");
  else parts.push(m.counts.join("/") + "张");

  const resProp = m.properties?.resolution;
  const qualProp = m.properties?.quality;
  if (resProp?.enum?.length) {
    parts.push(resProp.enum.map((o) => o.label).join("/"));
  } else if (qualProp?.enum?.length) {
    parts.push(qualProp.enum.map((o) => o.label).slice(0, 3).join("/"));
  }

  if (m.imageRefMin > 0) parts.push("需" + m.imageRefMin + "-" + m.imageRefMax + "张图");
  else if (m.imageRefMax > 0) parts.push("最多" + m.imageRefMax + "图");

  const extras: string[] = [];
  if (m.properties?.output_format) extras.push("含GIF/透明");
  else if (m.properties?.background) extras.push("透明底");
  if (m.properties?.search_enabled || m.properties?.searchable) extras.push("联网");
  if (m.properties?.sequential) extras.push("组图");
  if (m.properties?.result_type) extras.push("单图/组图");
  if (m.properties?.stylize) extras.push("风格化微调");
  if (extras.length) parts.push(extras.join("·"));
  return parts.join(" · ");
}

export function describeVideoModel(m: VideoCatalogModel | undefined): string {
  if (!m) return "";
  const parts: string[] = [];
  if (m.kind === "range") parts.push(String(m.min) + "-" + String(m.max) + "s");
  else if (m.kind === "discrete" && m.values?.length) parts.push(m.values.join("/") + "s");
  else parts.push("自适应时长");

  const resProp = m.properties?.resolution || m.properties?.resolution_txt || m.properties?.quality_4k || m.properties?.quality;
  if (resProp?.enum?.length) {
    const lbls = resProp.enum.map((o) => o.label);
    parts.push(lbls.length > 3 ? lbls[0] + "-" + lbls[lbls.length - 1] : lbls.join("/"));
  }

  const modes = getVideoSupportedModes(m).filter((x) => x !== "text2video");
  if (modes.length > 0) {
    const shown = modes.slice(0, 2).map(getModeTypeLabel).join("/");
    parts.push(modes.length > 2 ? shown + "等" + getVideoSupportedModes(m).length + "模式" : shown);
  } else {
    parts.push("文生视频");
  }

  if (m.properties?.enableSound) parts.push("含音频");
  if (m.counts.length > 1) parts.push(m.counts.join("/") + "条");
  return parts.join(" · ");
}

/**
 * 统一下单前置参数与参考数量校验器（覆盖全部 65 个图像与视频模型）。
 */
export function validateModelSettings(
  modelKey: string,
  modeType: string | undefined,
  settings: Record<string, unknown>,
  refCounts?: ModelRefCounts
): ModelValidationResult {
  const model = findModelByKey(modelKey);
  if (!model) {
    return { valid: false, reason: "未知模型 " + modelKey };
  }
  return validateModelSettingsForModel(model, modeType, settings, refCounts);
}

/**
 * 针对显式传入的 CatalogModel 执行参数与参考数量校验（便于目录单测与合成规则回归验证）。
 */
export function validateModelSettingsForModel(
  model: CatalogModel,
  modeType: string | undefined,
  settings: Record<string, unknown>,
  refCounts?: ModelRefCounts
): ModelValidationResult {
  const modelKey = model.key;

  if (modeType !== undefined && model.supportedModes.length > 0 && !model.supportedModes.includes(modeType)) {
    return { valid: false, reason: modelKey + " 不支持模式 " + modeType };
  }

  const effectiveMode =
    modeType ??
    (model.modality === "image"
      ? getImageModeType(model, refCounts?.imageCount ?? 0)
      : getDefaultVideoMode(model));

  if (refCounts !== undefined) {
    const imageCount = refCounts.imageCount ?? 0;
    const videoCount = refCounts.videoCount ?? 0;
    const audioCount = refCounts.audioCount ?? 0;
    if (model.modality === "image") {
      if (imageCount < model.imageRefMin) {
        return { valid: false, reason: modelKey + " 至少需要 " + String(model.imageRefMin) + " 张参考图" };
      }
      if (imageCount > model.imageRefMax) {
        return { valid: false, reason: modelKey + " 最多支持 " + String(model.imageRefMax) + " 张参考图" };
      }
    } else {
      const totalItems = imageCount + videoCount + audioCount;
      if (effectiveMode === "text2video" && totalItems > 0) {
        return { valid: false, reason: modelKey + " 的文生视频模式不接受参考素材输入" };
      }
      const modeRange = model.modeItems?.[effectiveMode];
      if (Array.isArray(modeRange)) {
        const minItems = Number(modeRange[0] ?? 0);
        const maxItems = Number(modeRange[1] ?? 0);
        if (totalItems < minItems) {
          return { valid: false, reason: modelKey + " 在 " + getModeTypeLabel(effectiveMode) + " 模式下至少需要 " + String(minItems) + " 个参考素材" };
        }
        if (maxItems > 0 && totalItems > maxItems) {
          return { valid: false, reason: modelKey + " 在 " + getModeTypeLabel(effectiveMode) + " 模式下最多支持 " + String(maxItems) + " 个参考素材" };
        }
        if (maxItems === 0 && totalItems > 0) {
          return { valid: false, reason: modelKey + " 在 " + getModeTypeLabel(effectiveMode) + " 模式下不允许携带参考图片/视频" };
        }
      }
      if (effectiveMode === "mixed2video" && model.mixed2videoConfig) {
        const mc = model.mixed2videoConfig;
        if (mc.videoMax !== undefined && videoCount > mc.videoMax) {
          return { valid: false, reason: modelKey + " 全能参考模式最多支持 " + String(mc.videoMax) + " 个视频参考" };
        }
        const effectiveImageMax =
          videoCount > 0 && mc.imageMaxWithVideo !== undefined ? mc.imageMaxWithVideo : mc.imageMax;
        if (effectiveImageMax !== undefined && imageCount > effectiveImageMax) {
          return { valid: false, reason: modelKey + " 全能参考模式最多支持 " + String(effectiveImageMax) + " 张图片参考" };
        }
        if (mc.audioMax !== undefined && audioCount > mc.audioMax) {
          return { valid: false, reason: modelKey + " 全能参考模式最多支持 " + String(mc.audioMax) + " 个音频参考" };
        }
        if (mc.allowAudioOnly === false && audioCount > 0 && imageCount === 0 && videoCount === 0) {
          return { valid: false, reason: modelKey + " 全能参考模式不能仅传音频参考" };
        }
      }
      if (effectiveMode === "videoEdit2video" && model.videoEdit2videoConfig) {
        const ec = model.videoEdit2videoConfig;
        if (ec.videoMax !== undefined && videoCount > ec.videoMax) {
          return { valid: false, reason: modelKey + " 视频编辑模式最多支持 " + String(ec.videoMax) + " 个视频参考" };
        }
        if (ec.imageMaxWithVideo !== undefined && imageCount > ec.imageMaxWithVideo) {
          return { valid: false, reason: modelKey + " 视频编辑模式最多支持 " + String(ec.imageMaxWithVideo) + " 张参考图" };
        }
      }
      for (const rule of model.rules ?? []) {
        if (Array.isArray(rule.forModeTypes) && rule.forModeTypes.length > 0 && !rule.forModeTypes.includes(effectiveMode)) {
          continue;
        }
        const hasKind = (kind: string): boolean => {
          if (kind === "image") return imageCount > 0;
          if (kind === "video") return videoCount > 0;
          if (kind === "audio") return audioCount > 0;
          return true;
        };
        if (Array.isArray(rule.whenHas) && rule.whenHas.length > 0 && !rule.whenHas.some(hasKind)) {
          continue;
        }
        if (Array.isArray(rule.require) && rule.require.length > 0) {
          const check = rule.mode === "any" ? rule.require.some(hasKind) : rule.require.every(hasKind);
          if (!check) {
            return {
              valid: false,
              reason: rule.message ?? (modelKey + " 缺少必需输入：" + rule.require.join("、"))
            };
          }
        }
      }
    }
  }

  const conditionalImageKeys =
    model.modality === "image"
      ? [
          "frame_size",
          "frame_count",
          "frame_duration_ms",
          "output_format",
          "background",
          "search_enabled",
          "mediaConstraints",
          "result_type",
          "quality",
          "resolution",
          "ratio"
        ]
      : [];

  const activeKeys =
    modeType === undefined && model.modality === "image"
      ? new Set([
          ...resolveModeList(model.settings),
          ...resolveModeList(model.advancedSettings),
          ...(model.modelSettings ?? []),
          ...conditionalImageKeys,
          "count"
        ])
      : new Set([...getActivePropKeys(model, effectiveMode).allKeys, "count"]);

  for (const key of Object.keys(settings)) {
    if (!activeKeys.has(key)) {
      return { valid: false, reason: modelKey + " 不支持参数 " + key };
    }
  }

  for (const [key, value] of Object.entries(settings)) {
    if (key === "count") continue;
    const prop = model.properties[key];
    if (!prop) {
      return { valid: false, reason: modelKey + " 不支持参数 " + key };
    }
    if (Array.isArray(prop.enum) && prop.enum.length > 0 && !prop.enum.some((o) => String(o.value) === String(value))) {
      return { valid: false, reason: modelKey + " 的 " + prop.label + " 不接受 " + String(value) };
    }
    if (prop.min !== undefined || prop.max !== undefined) {
      if (
        value === null ||
        typeof value === "boolean" ||
        (typeof value === "string" && value.trim() === "")
      ) {
        return { valid: false, reason: modelKey + " 的 " + prop.label + " 必须是有效数值" };
      }
      const numeric = Number(value);
      if (
        !Number.isFinite(numeric) ||
        (prop.min !== undefined && numeric < prop.min) ||
        (prop.max !== undefined && numeric > prop.max)
      ) {
        return { valid: false, reason: modelKey + " 的 " + prop.label + " 超出可用范围" };
      }
    }
    if (
      prop.component === "switch" &&
      value !== true &&
      value !== false &&
      value !== 0 &&
      value !== 1 &&
      value !== "0" &&
      value !== "1" &&
      value !== "on" &&
      value !== "off" &&
      value !== "true" &&
      value !== "false"
    ) {
      return { valid: false, reason: modelKey + " 的 " + prop.label + " 只能是开或关" };
    }
  }

  let validatedCount: number | undefined;
  if (settings.count !== undefined) {
    if (
      settings.count === null ||
      typeof settings.count === "boolean" ||
      (typeof settings.count === "string" && settings.count.trim() === "")
    ) {
      return { valid: false, reason: modelKey + " 的输出数量不合法" };
    }
    const numericCount = Number(settings.count);
    if (!Number.isInteger(numericCount) || !model.counts.includes(numericCount)) {
      return { valid: false, reason: modelKey + " 的输出数量不合法" };
    }
    validatedCount = numericCount;
  }
  if (model.key === "kling-image-4.0" && settings.result_type === "series" && (validatedCount ?? 1) < 2) {
    return { valid: false, reason: "Kling 组图模式至少要 2 张" };
  }
  if (model.fixedCount && validatedCount !== undefined && validatedCount !== model.counts[0]) {
    return { valid: false, reason: modelKey + " 固定输出 " + String(model.counts[0]) + " 张，不接受别的张数" };
  }

  const hasVideoRef = (refCounts?.videoCount ?? 0) > 0;
  const ruleEval = evaluateSettingsRules(model, effectiveMode, settings, {
    hasVideoRef
  });
  for (const [field, disabledSet] of Object.entries(ruleEval.disabledValues)) {
    const supplied = settings[field];
    if (supplied !== undefined && disabledSet.has(String(supplied))) {
      return {
        valid: false,
        reason: ruleEval.notices[0] ?? (modelKey + " 在当前组合下不允许参数 " + field + "=" + String(supplied))
      };
    }
  }
  for (const [field, override] of Object.entries(ruleEval.overrides)) {
    const supplied = settings[field];
    if (supplied === undefined) continue;
    if (
      supplied === null ||
      typeof supplied === "boolean" ||
      (typeof supplied === "string" && supplied.trim() === "")
    ) {
      return {
        valid: false,
        reason: ruleEval.notices[0] ?? (modelKey + " 的参数 " + field + " 必须是有效数值")
      };
    }
    const numeric = Number(supplied);
    if (
      !Number.isFinite(numeric) ||
      (override.min !== undefined && numeric < override.min) ||
      (override.max !== undefined && numeric > override.max)
    ) {
      return {
        valid: false,
        reason: ruleEval.notices[0] ?? (modelKey + " 在当前组合下参数 " + field + " 超出可用范围")
      };
    }
  }
  for (const rule of model.settingsRules ?? []) {
    if (Array.isArray(rule.forModeTypes) && rule.forModeTypes.length > 0 && !rule.forModeTypes.includes(effectiveMode)) {
      continue;
    }
    if (rule.inputWhen?.videoList === "notEmpty" && !hasVideoRef) {
      continue;
    }
    if (Array.isArray(rule.conflict) && rule.conflict.length === 2) {
      const [a, b] = rule.conflict;
      const valA = settings[a.field];
      const valB = settings[b.field];
      const matchA = valA !== undefined && a.values.some((v) => String(v) === String(valA));
      const matchB = valB !== undefined && b.values.some((v) => String(v) === String(valB));
      if (matchA && matchB) {
        return { valid: false, reason: rule.message ?? (modelKey + " 参数 " + a.field + " 与 " + b.field + " 互斥") };
      }
    }
  }

  return { valid: true };
}
