import fs from "fs-extra";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";

import type { LibTvBackend } from "../src/lib/libtv/backend.js";
import {
  DEFAULT_IMAGE_MODEL_KEY,
  DEFAULT_VIDEO_MODEL_KEY,
  LIBTV_ALL_MODELS,
  LIBTV_IMAGE_MODELS,
  LIBTV_VIDEO_MODELS,
  buildNormalizedParams,
  findModelByKey,
  resolveLegacyVideoModelKey,
  validateModelSettings
} from "../src/lib/libtv/model-catalog.js";
import { orderContractPath, verifyLibtvOrder, writeOrderContracts } from "../src/lib/libtv/order.js";
import {
  MODEL_PRICING_TABLE,
  MODEL_PRICING_UPDATED_AT,
  estimateGenerationCredits,
  getModelPricing
} from "../src/lib/libtv/model-pricing.js";

const tempRoots: string[] = [];

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((dir) => fs.remove(dir)));
});

describe("65 模型统一能力目录（C-17）", () => {
  test("全量包含 26 个图像模型与 39 个视频模型，键名唯一且默认模型正确", () => {
    expect(LIBTV_IMAGE_MODELS).toHaveLength(26);
    expect(LIBTV_VIDEO_MODELS).toHaveLength(39);
    expect(LIBTV_ALL_MODELS).toHaveLength(65);
    expect(DEFAULT_IMAGE_MODEL_KEY).toBe("lib-image-2.6-s");
    expect(DEFAULT_VIDEO_MODEL_KEY).toBe("star-video2.5");

    const keys = new Set(LIBTV_ALL_MODELS.map((model) => model.key));
    expect(keys.size).toBe(65);
    expect(findModelByKey("lib-image-2.6-s")?.modality).toBe("image");
    expect(findModelByKey("star-video2.5")?.modality).toBe("video");
  });

  test("补齐 mj-niji8、修正 kling-v3-turbo 默认档位与比例，并对齐 kling-v4 模式参数", () => {
    const niji8 = findModelByKey("mj-niji8");
    expect(niji8).toBeDefined();
    expect(niji8?.modality).toBe("image");
    expect(niji8?.fixedCount).toBe(true);
    expect(niji8?.counts).toEqual([4]);

    const klingV3Turbo = findModelByKey("kling-v3-turbo");
    expect(klingV3Turbo?.modality).toBe("video");
    expect(klingV3Turbo?.resolutionDefault).toBe("std");
    expect(klingV3Turbo?.resolution).toContain("std");
    expect(klingV3Turbo?.ratioDefault).toBe("16:9");
    expect(klingV3Turbo?.ratios).toContain("16:9");

    const klingV4 = findModelByKey("kling-v4");
    expect(klingV4?.modality).toBe("video");
    expect(klingV4?.supportedModes).toEqual(["text2video", "multiFrame2video", "mixed2video", "videoEdit2video"]);
    if (klingV4 && !Array.isArray(klingV4.settings)) {
      for (const mode of klingV4.supportedModes) {
        expect(Array.isArray(klingV4.settings[mode])).toBe(true);
      }
    }
  });

  test("validateModelSettings 拦截非法枚举、超范围数值、参考图数量、whenHas 与互斥规则", () => {
    expect(validateModelSettings("kling-image-4.0", "text2image", { result_type: "series", count: 1 }).valid).toBe(false);
    expect(validateModelSettings("kling-image-4.0", "text2image", { result_type: "series", count: 2 }).valid).toBe(true);
    expect(validateModelSettings("mj-niji8", "text2image", { count: 2 }).valid).toBe(false);
    expect(validateModelSettings("mj-niji8", "text2image", { count: 4 }).valid).toBe(true);

    // 图像参考上下限（imageRefMin / imageRefMax）：qwen-edit 仅允许 1~2 张参考图。
    expect(validateModelSettings("qwen-edit", "image2image", {}, { imageCount: 0 }).valid).toBe(false);
    expect(validateModelSettings("qwen-edit", "image2image", {}, { imageCount: 3 }).valid).toBe(false);
    expect(validateModelSettings("qwen-edit", "image2image", {}, { imageCount: 1 }).valid).toBe(true);
    expect(validateModelSettings("qwen-edit", "image2image", {}, { imageCount: 2 }).valid).toBe(true);

    // 全能参考配置（mixed2videoConfig）：videoMax / imageMaxWithVideo / audioMax 明确拒绝与放行。
    expect(validateModelSettings("kling-v3-omni", "mixed2video", {}, { videoCount: 2, imageCount: 0 }).valid).toBe(false);
    expect(validateModelSettings("kling-v3-omni", "mixed2video", {}, { videoCount: 1, imageCount: 5 }).valid).toBe(false);
    expect(validateModelSettings("kling-v3-omni", "mixed2video", {}, { videoCount: 1, imageCount: 4 }).valid).toBe(true);
    expect(validateModelSettings("star-video2.5-flash", "mixed2video", {}, { audioCount: 6 }).valid).toBe(false);

    // 视频编辑配置（videoEdit2videoConfig）：videoMax / imageMaxWithVideo 明确拒绝与放行。
    expect(validateModelSettings("kling-v3-omni", "videoEdit2video", {}, { videoCount: 2, imageCount: 0 }).valid).toBe(false);
    expect(validateModelSettings("kling-v3-omni", "videoEdit2video", {}, { videoCount: 0, imageCount: 5 }).valid).toBe(false);
    expect(validateModelSettings("kling-v3-omni", "videoEdit2video", {}, { videoCount: 1, imageCount: 4 }).valid).toBe(true);

    // whenHas 条件必需输入规则：有音频参考但缺少图片/视频时必须拒绝，补齐图片后放行。
    expect(validateModelSettings("star-video2", "mixed2video", {}, { imageCount: 0, videoCount: 0, audioCount: 1 })).toEqual({
      valid: false,
      reason: "参考音频不能单独使用，请添加图片或视频"
    });
    expect(validateModelSettings("star-video2", "mixed2video", {}, { imageCount: 1, videoCount: 0, audioCount: 1 }).valid).toBe(true);

    const whenHasModels = LIBTV_VIDEO_MODELS.filter((model) =>
      (model.rules ?? []).some((rule) => Array.isArray(rule.whenHas) && rule.whenHas.length > 0 && Array.isArray(rule.require))
    );
    expect(whenHasModels.length).toBeGreaterThan(0);
    for (const model of whenHasModels) {
      const rule = (model.rules ?? []).find(
        (candidate) => Array.isArray(candidate.whenHas) && candidate.whenHas.length > 0 && Array.isArray(candidate.require)
      )!;
      const modeType = rule.forModeTypes?.[0] ?? (model.supportedModes.includes("mixed2video") ? "mixed2video" : model.supportedModes[0]);
      const rejected = validateModelSettings(
        model.key,
        modeType,
        {},
        {
          imageCount: rule.whenHas!.includes("image") ? 1 : 0,
          videoCount: rule.whenHas!.includes("video") ? 1 : 0,
          audioCount: rule.whenHas!.includes("audio") ? 1 : 0
        }
      );
      expect(rejected.valid).toBe(false);

      const passMode = model.supportedModes.includes("mixed2video") ? "mixed2video" : modeType;
      const accepted = validateModelSettings(
        model.key,
        passMode,
        {},
        {
          imageCount: rule.require!.includes("image") ? 1 : 0,
          videoCount: !rule.require!.includes("image") && rule.require!.includes("video") ? 1 : 0,
          audioCount: rule.whenHas!.includes("audio") ? 1 : 0
        }
      );
      expect(accepted.valid).toBe(true);
    }

    // 带 conflict 互斥规则的模型：同时命中冲突字段取值时拒绝，避开冲突值时放行。
    const conflictModel = LIBTV_ALL_MODELS.find((model) =>
      (model.settingsRules ?? []).some((rule) => Array.isArray(rule.conflict) && rule.conflict.length === 2)
    );
    expect(conflictModel).toBeDefined();
    if (conflictModel) {
      const conflictRule = conflictModel.settingsRules!.find((rule) => Array.isArray(rule.conflict) && rule.conflict.length === 2)!;
      const [a, b] = conflictRule.conflict!;
      const modeType = conflictRule.forModeTypes?.[0];
      const rejected = validateModelSettings(
        conflictModel.key,
        modeType,
        { [a.field]: a.values[0], [b.field]: b.values[0] }
      );
      expect(rejected.valid).toBe(false);

      const safeEnum = conflictModel.properties[b.field]?.enum?.find(
        (option) => !b.values.some((v) => String(v) === String(option.value))
      );
      if (safeEnum) {
        const accepted = validateModelSettings(
          conflictModel.key,
          modeType,
          { [a.field]: a.values[0], [b.field]: safeEnum.value }
        );
        expect(accepted.valid).toBe(true);
      }
    }

    const normalized = buildNormalizedParams(findModelByKey("lib-image-2.6-s"), "text2image", { ratio: "16:9", resolution: "2K" });
    expect(normalized.ratio).toBe("16:9");
  });

  test("order 合同写入与校验使用纯内存 LibTvBackend 桩同时覆盖关键帧({{Image N}})与视频({{Mixed N}})及占位符越界拒绝", async () => {
    const projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), "avw-order-contract-"));
    tempRoots.push(projectRoot);
    await fs.writeFile(
      path.join(projectRoot, "project.config.yaml"),
      [
        "formatVersion: 1",
        'minAppVersion: "0.1.0"',
        "pack: official-ai-video",
        "ide: codex",
        "platforms:",
        "  image:",
        "    default: gpt-image-2",
        "  video:",
        "    default: seedance",
        "workflow:",
        "  enhanced_flow:",
        "    enabled: true",
        "content:",
        "  format_version: 1"
      ].join("\n"),
      "utf8"
    );
    await fs.ensureDir(path.join(projectRoot, ".libtv"));
    await fs.writeJson(path.join(projectRoot, ".libtv", "project.json"), { projectUuid: "mock-order-project" });
    const kfRelPath = "03_分镜与镜头/场-001/镜头组-001/镜头-001/分镜-01.md";
    const shotRelPath = "03_分镜与镜头/场-001/镜头组-001/镜头-001/00_镜头-001.md";
    await fs.outputFile(
      path.join(projectRoot, "03_分镜与镜头", "场-001", "00_场总览.md"),
      "# 场-001\n",
      "utf8"
    );
    await fs.outputFile(
      path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "00_镜头组总览.md"),
      "# 镜头组-001\n",
      "utf8"
    );
    await fs.outputFile(
      path.join(projectRoot, ...shotRelPath.split("/")),
      "# 镜头-001\n\n- 观看顺序：1\n- 目标时长：15 秒\n",
      "utf8"
    );
    await fs.outputFile(
      path.join(projectRoot, ...kfRelPath.split("/")),
      [
        "# 分镜-01",
        "",
        "## 一、本段正文（画面与动作）",
        "",
        "- **景别**：中景",
        "",
        "## 二、关键帧",
        "",
        "#### 关键帧 01",
        "",
        "- 对应分镜：分镜 1",
        "- 关键时刻：主角站在集市",
        "",
        "```text",
        "参考 @主角三视图、@集市场景图 绘制关键帧。",
        "```",
        "",
        "## 三、视频提示词片段",
        "",
        "```text",
        "镜头1：中景，参考 @主角三视图 与 @集市场景图。",
        "```",
        ""
      ].join("\n"),
      "utf8"
    );

    const makeBackend = (opts: {
      keyframePrompt: string;
      videoPrompt: string;
      imageListOrder?: string[];
      mixedListOrder?: string[];
    }): LibTvBackend =>
      ({
        getProjectDetail: async () => ({
          projectUuid: "mock-order-project",
          nodes: [
            { id: "n-char", name: "@主角三视图", type: "image", data: {} },
            { id: "n-scene", name: "@集市场景图", type: "image", data: {} },
            { id: "n-kf1-img", name: "镜头-001 关键帧 01", type: "image", data: {} },
            {
              id: "node-kf-001",
              name: "group-001 shot-001 keyframe-01",
              type: "image",
              data: {
                params: {
                  modeType: "image2image",
                  imageListOrder: opts.imageListOrder ?? ["n-char", "n-scene"],
                  prompt: opts.keyframePrompt
                }
              }
            },
            {
              id: "node-vid-001",
              name: "group-001 shot-001 视频",
              type: "video",
              data: {
                params: {
                  modeType: "mixed2video",
                  mixedListOrder: opts.mixedListOrder ?? ["n-char", "n-scene", "n-kf1-img"],
                  prompt: opts.videoPrompt
                }
              }
            }
          ],
          edges: []
        })
      }) as unknown as LibTvBackend;

    const cleanBackend = makeBackend({
      keyframePrompt: "根据 {{Image 1}} 角色造型与 {{Image 2}} 环境绘制关键帧",
      videoPrompt: "保持 {{Mixed 1}} 主体外观、{{Mixed 2}} 场景，并以 {{Mixed 3}} 作为首帧运镜"
    });

    const contractFile = await writeOrderContracts(projectRoot, cleanBackend);
    expect(contractFile).toBe(orderContractPath(projectRoot));
    const saved = await fs.readJson(contractFile) as {
      contracts: Record<string, { referenceKind: string; orderSource: string; orderHash: string; expected: string[] }>;
    };
    expect(saved.contracts["group-001 shot-001 keyframe-01"]).toMatchObject({
      referenceKind: "Image",
      orderSource: "imageListOrder",
      expected: ["@主角三视图", "@集市场景图"]
    });
    expect(saved.contracts["group-001 shot-001 keyframe-01"]!.orderHash).toMatch(/^[0-9a-f]{64}$/u);
    expect(saved.contracts["group-001 shot-001 视频"]).toMatchObject({
      referenceKind: "Mixed",
      orderSource: "mixedListOrder",
      expected: ["@主角三视图", "@集市场景图", "镜头-001 关键帧 01"]
    });
    expect(saved.contracts["group-001 shot-001 视频"]!.orderHash).toMatch(/^[0-9a-f]{64}$/u);

    expect(await verifyLibtvOrder(projectRoot, cleanBackend)).toEqual([]);

    // 关键帧 {{Image 3}} 越界与视频 {{Mixed 4}} 越界（含数量不一致）均须被拒绝：
    const outOfRangeBackend = makeBackend({
      keyframePrompt: "使用 {{Image 1}} 与越界占位 {{Image 3}}",
      videoPrompt: "仅越界占位 {{Mixed 4}}"
    });
    const outOfRangeIssues = await verifyLibtvOrder(projectRoot, outOfRangeBackend);
    expect(outOfRangeIssues.filter((issue) => issue.code === "order-placeholder-out-of-range").map((issue) => issue.path).sort()).toEqual([
      shotRelPath,
      kfRelPath
    ]);
    expect(outOfRangeIssues.some((issue) => issue.code === "order-placeholder-count-mismatch")).toBe(true);

    // 远端顺序列表被篡改后触发 order-contract-hash-mismatch：
    const tamperedOrderBackend = makeBackend({
      keyframePrompt: "根据 {{Image 1}} 与 {{Image 2}} 绘制",
      videoPrompt: "保持 {{Mixed 1}}、{{Mixed 2}} 与 {{Mixed 3}}",
      imageListOrder: ["n-scene", "n-char"],
      mixedListOrder: ["n-kf1-img", "n-char", "n-scene"]
    });
    const hashIssues = await verifyLibtvOrder(projectRoot, tamperedOrderBackend);
    expect(hashIssues.filter((issue) => issue.code === "order-contract-hash-mismatch").map((issue) => issue.path).sort()).toEqual([
      shotRelPath,
      kfRelPath
    ]);
  });

  test("65 模型固定点数单价表与能力目录键名一一对应且可离线估算点数", () => {
    const catalogKeys = LIBTV_ALL_MODELS.map((model) => model.key).sort();
    const pricingKeys = Object.keys(MODEL_PRICING_TABLE).sort();
    expect(pricingKeys).toEqual(catalogKeys);
    expect(pricingKeys).toHaveLength(65);

    for (const key of catalogKeys) {
      const entry = MODEL_PRICING_TABLE[key]!;
      expect(entry.isEstimate).toBe(true);
      expect(entry.updatedAt).toBe(MODEL_PRICING_UPDATED_AT);
      expect(entry.baseCredits).toBeGreaterThan(0);
    }

    const imgEst = estimateGenerationCredits({
      modelKey: "lib-image-2.6-s",
      count: 2,
      settings: { resolution: "2K", quality: "high" }
    });
    expect(imgEst.isEstimate).toBe(true);
    expect(imgEst.credits).toBeGreaterThan(0);
    expect(imgEst.breakdown).toContain("预估");

    const vidEst = estimateGenerationCredits({
      modelKey: "star-video2.5",
      durationSeconds: 5,
      settings: { resolution: "1080p", enableSound: "on" }
    });
    expect(vidEst.isEstimate).toBe(true);
    expect(vidEst.credits).toBeGreaterThan(0);

    const mjVidEst = estimateGenerationCredits({
      modelKey: "midjourney-video",
      count: 1
    });
    expect(mjVidEst.credits).toBe(40);

    expect(resolveLegacyVideoModelKey("seedance-2.0")).toBe("star-video2.5");
    expect(getModelPricing("seedance-2.0")?.modelKey).toBe("star-video2.5");
    expect(() => estimateGenerationCredits({ modelKey: "unknown-model-xyz" })).toThrow("未找到模型单价配置");
  });
});
