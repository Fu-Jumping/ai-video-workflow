import { describe, expect, it } from "vitest";

import {
  extractSettingFieldLabelParts,
  findPrimarySettingField,
  isValidSettingFieldLabel,
  matchesSettingFieldLabel,
  parseSettingDocument,
  parseSettingFieldLine,
} from "../src/lib/setting-models.js";

describe("V6-R1B F-P0-04 setting-models 括号深度感知键值切分与主字段匹配", () => {
  it("parseSettingFieldLine 仅在括号深度为 0 时切分中英文冒号，保留括号内说明冒号", () => {
    expect(parseSettingFieldLine("- 随身物件（示例：折扇）：竹骨折扇")).toEqual({
      label: "随身物件（示例：折扇）",
      value: "竹骨折扇",
    });
    expect(parseSettingFieldLine("- 随身物件(示例: 折扇): 竹骨折扇")).toEqual({
      label: "随身物件(示例: 折扇)",
      value: "竹骨折扇",
    });
    expect(parseSettingFieldLine("- 服装（日常（春：薄衫））：青灰布衫")).toEqual({
      label: "服装（日常（春：薄衫））",
      value: "青灰布衫",
    });
    expect(parseSettingFieldLine("- 服装（日常（春季））与配饰：深青长衫配折扇")).toEqual({
      label: "服装（日常（春季））与配饰",
      value: "深青长衫配折扇",
    });
    expect(parseSettingFieldLine("- 说话方式（口音）：温和：语速偏慢")).toEqual({
      label: "说话方式（口音）",
      value: "温和：语速偏慢",
    });
    expect(parseSettingFieldLine("- 基础外观提示词（中文）：")).toEqual({
      label: "基础外观提示词（中文）",
      value: "",
    });
    // 缩进子列表、无冒号行、未闭合括号行不得误识别为顶层字段
    expect(parseSettingFieldLine("  - 子项说明：不应当作顶层字段")).toBeNull();
    expect(parseSettingFieldLine("- 纯说明行无冒号")).toBeNull();
    expect(parseSettingFieldLine("- 纯说明行（预留槽位：待出图）")).toBeNull();
    expect(parseSettingFieldLine("- 说话方式（未闭合提示说明：语速慢，句子短。")).toEqual({
      label: "说话方式（未闭合提示说明",
      value: "语速慢，句子短。",
    });
    expect(parseSettingFieldLine("- ：空键名")).toBeNull();
  });

  it("parseSettingDocument 完整解析含括号内冒号字段，且不误吞缩进子列表", () => {
    const md = [
      "# 角色设定",
      "",
      "## 老陈",
      "- ID：chr-111111111111111111111111",
      "- 核心身份与概述（简版）：古董店老掌柜",
      "- 随身物件（示例：折扇）：竹骨折扇",
      "- 多装束参考映射（一图一标记，按需填写）：",
      "  - `` `@老陈_日常装束三视图` `` → `_媒体/角色-001.png`（预留槽位：待出图）",
      "- 基础外观提示词（中文）：旧外观提示词",
      "",
    ].join("\n");

    const parsed = parseSettingDocument(md, "02_世界设定/角色设定.md");
    expect(parsed.issues).toEqual([]);
    expect(parsed.items).toHaveLength(1);
    const fields = parsed.items[0]!.fields;
    expect(fields.find((f) => f.label === "随身物件（示例：折扇）")?.value).toBe("竹骨折扇");
    expect(fields.find((f) => f.label === "核心身份与概述（简版）")?.value).toBe("古董店老掌柜");
    expect(fields.find((f) => f.label === "基础外观提示词（中文）")?.value).toBe("旧外观提示词");
    expect(fields.some((f) => f.label.includes("老陈_日常装束三视图"))).toBe(false);
  });

  it("isValidSettingFieldLabel 允许配对括号内冒号，拒绝顶层冒号与未闭合括号", () => {
    expect(isValidSettingFieldLabel("随身物件（示例：折扇）")).toBe(true);
    expect(isValidSettingFieldLabel("随身物件(示例: 折扇)")).toBe(true);
    expect(isValidSettingFieldLabel("基础外观提示词（中文）")).toBe(true);
    expect(isValidSettingFieldLabel("服装（日常（春季））与配饰")).toBe(true);
    expect(isValidSettingFieldLabel("外观特征")).toBe(true);

    expect(isValidSettingFieldLabel("非法：顶层中文冒号")).toBe(false);
    expect(isValidSettingFieldLabel("非法: 顶层英文冒号")).toBe(false);
    expect(isValidSettingFieldLabel("非法（未闭合括号")).toBe(false);
    expect(isValidSettingFieldLabel("非法（未闭合：含冒号")).toBe(false);
    expect(isValidSettingFieldLabel("说话方式（未闭合提示说明")).toBe(false);
    expect(isValidSettingFieldLabel("")).toBe(false);
    expect(isValidSettingFieldLabel("   ")).toBe(false);
  });

  it("extractSettingFieldLabelParts 正确拆分嵌套括号、多组括号与尾缀文本且不残留孤立括号", () => {
    expect(extractSettingFieldLabelParts("服装（日常（春季））与配饰")).toEqual({
      stem: "服装与配饰",
      hints: ["日常（春季）"],
    });
    expect(extractSettingFieldLabelParts("服装（日常）与配饰（冬季）")).toEqual({
      stem: "服装与配饰",
      hints: ["日常", "冬季"],
    });
    expect(extractSettingFieldLabelParts("基础外观提示词（中文（写实））")).toEqual({
      stem: "基础外观提示词",
      hints: ["中文（写实）"],
    });
    expect(extractSettingFieldLabelParts("随身物件（示例：折扇）")).toEqual({
      stem: "随身物件",
      hints: ["示例：折扇"],
    });
    expect(extractSettingFieldLabelParts("（纯括号字段）")).toEqual({
      stem: "（纯括号字段）",
      hints: [],
    });
    expect(extractSettingFieldLabelParts("服装（未闭合（内层）")).toEqual({
      stem: "服装",
      hints: ["未闭合（内层）"],
    });
    expect(extractSettingFieldLabelParts("说话方式（未闭合提示说明")).toEqual({
      stem: "说话方式",
      hints: ["未闭合提示说明"],
    });
  });

  it("findPrimarySettingField 与 matchesSettingFieldLabel 统一命中带括号键名且忽略括号内干扰词", () => {
    const promptCandidates = ["基础外观提示词", "基础场景提示词", "提示词"];
    const overviewCandidates = ["核心身份与概述", "核心身份", "空间概述", "空间位置", "概述"];

    expect(matchesSettingFieldLabel("基础外观提示词（中文）", promptCandidates)).toBe(true);
    expect(matchesSettingFieldLabel("核心身份与概述（简版）", overviewCandidates)).toBe(true);
    // 括号说明中出现“提示词/概述”不应误判为提示词或概述字段
    expect(matchesSettingFieldLabel("画面禁忌（透传至提示词）", promptCandidates)).toBe(false);
    expect(matchesSettingFieldLabel("随身物件（概述：折扇）", overviewCandidates)).toBe(false);

    const promptFields = [
      { label: "画面禁忌（透传至提示词）", value: "禁止水印" },
      { label: "基础外观提示词（中文）", value: "旧外观提示词" },
    ];
    expect(findPrimarySettingField(promptFields, promptCandidates)?.label).toBe("基础外观提示词（中文）");

    // 即使为空值也保留原带括号键名，确保写回不额外造无括号重复行
    const emptyPromptFields = [{ label: "基础外观提示词（中文）", value: "" }];
    expect(findPrimarySettingField(emptyPromptFields, promptCandidates)?.label).toBe("基础外观提示词（中文）");

    // 多概述字段并存时仅锁定优先命中的那一条
    const sceneFields = [
      { label: "空间概述", value: "临河两层木屋茶馆" },
      { label: "空间位置", value: "老街东口青石桥旁" },
    ];
    expect(findPrimarySettingField(sceneFields, overviewCandidates)?.label).toBe("空间概述");
  });
});
