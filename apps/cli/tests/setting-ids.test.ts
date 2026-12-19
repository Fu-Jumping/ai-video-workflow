import { describe, expect, it } from "vitest";

import { IMAGE_MODEL_CATALOG, validateImageModelSettings } from "../src/lib/libtv/image-model-catalog.js";
import { parseSettingMediaIdentity, settingMediaIdentityKey } from "../src/lib/setting-media.js";
import { parseSettingDocument, verifySettingIds } from "../src/lib/setting-models.js";

const CHARACTER = [
  "# 角色设定",
  "## 沈安",
  "- ID：chr-aaaaaaaaaaaaaaaaaaaaaaaa",
  "- 核心身份：修伞匠",
  "### 状态：工作",
  "- ID：sta-aaaaaaaaaaaaaaaaaaaaaaaa",
  "- 外观特征：浅灰短衫",
  "",
].join("\n");

describe("Step 2 稳定 ID", () => {
  it("按正式 ID 寻址，改名不改 ID", () => {
    const first = parseSettingDocument(CHARACTER, "02_世界设定/角色设定.md");
    const renamed = parseSettingDocument(CHARACTER.replace("## 沈安", "## 顾三"), "02_世界设定/角色设定.md");
    expect(first.issues).toEqual([]);
    expect(first.items[0]?.id).toBe("chr-aaaaaaaaaaaaaaaaaaaaaaaa");
    expect(renamed.items[0]?.id).toBe(first.items[0]?.id);
    expect(renamed.items[0]?.children[0]?.id).toBe("sta-aaaaaaaaaaaaaaaaaaaaaaaa");
  });

  it("缺 ID、非法 ID、重复 ID 均报错，不做名称回退", () => {
    const missing = CHARACTER.replace("- ID：chr-aaaaaaaaaaaaaaaaaaaaaaaa\n", "");
    const issues = verifySettingIds([{ relPath: "02_世界设定/角色设定.md", content: missing }]);
    expect(issues.some((issue) => issue.code === "missing-setting-id")).toBe(true);
    const invalid = CHARACTER.replace("chr-aaaaaaaaaaaaaaaaaaaaaaaa", "沈安");
    expect(verifySettingIds([{ relPath: "02_世界设定/角色设定.md", content: invalid }]).some((issue) => issue.code === "invalid-setting-id")).toBe(true);
    const duplicate = `${CHARACTER}\n${CHARACTER}`;
    expect(verifySettingIds([{ relPath: "02_世界设定/角色设定.md", content: duplicate }]).some((issue) => issue.code === "duplicate-setting-id")).toBe(true);
  });

  it("26 项模型目录保留显示名、提交字段与条件规则", () => {
    expect(IMAGE_MODEL_CATALOG).toHaveLength(26);
    const autopic = IMAGE_MODEL_CATALOG.find((model) => model.key === "lib-prism")!;
    const seedream = IMAGE_MODEL_CATALOG.find((model) => model.key === "doubao-seedream-5-5")!;
    const kling = IMAGE_MODEL_CATALOG.find((model) => model.key === "kling-image-4.0")!;
    const lib26 = IMAGE_MODEL_CATALOG.find((model) => model.key === "lib-image-2.6-s")!;
    const mj = IMAGE_MODEL_CATALOG.find((model) => model.key === "mj-v8.2")!;
    expect(autopic.properties.search_enabled.displayName).toBeTruthy();
    expect(autopic.modeSettings.text2image).toContain("ratio");
    expect(seedream.properties.background.originalField).toBeTruthy();
    expect(kling.properties.result_type.originalField).toBeTruthy();
    expect(kling.count).toContain(4);
    expect(lib26.settings).toContain("frame_size");
    expect(mj.fixedCount).toBe(true);
    // AutoPic 联网开关、Seedream 背景、Kling 组图、Lib Image 2.6 条件字段、MJ 固定四张。
    expect(validateImageModelSettings("lib-prism", { search_enabled: true, ratio: "16:9" }).valid).toBe(true);
    expect(validateImageModelSettings("lib-prism", { search_enabled: "maybe" }).valid).toBe(false);
    expect(validateImageModelSettings("doubao-seedream-5-5", { background: "transparent" }).valid).toBe(true);
    expect(validateImageModelSettings("doubao-seedream-5-5", { background: "半透明" }).valid).toBe(false);
    expect(validateImageModelSettings("kling-image-4.0", { result_type: "series", count: 4 }).valid).toBe(true);
    expect(validateImageModelSettings("kling-image-4.0", { result_type: "series", count: 1 }).valid).toBe(false);
    expect(validateImageModelSettings("lib-image-2.6-s", { frame_size: "512x512", frame_count: 9, frame_duration_ms: 200 }).valid).toBe(true);
    expect(validateImageModelSettings("lib-image-2.6-s", { frame_count: 99 }).valid).toBe(false);
    expect(validateImageModelSettings("mj-v8.2", { stylize: 100, ratio: "16:9" }).valid).toBe(true);
    expect(validateImageModelSettings("mj-v8.2", { ratio: "16:9", count: 2 }).valid).toBe(false);
    expect(validateImageModelSettings("lib-image-2", { background: "opaque" }).valid).toBe(false);
    expect(validateImageModelSettings("kling-image-4.0", { result_type: "single", count: 4 }).valid).toBe(true);
    expect(validateImageModelSettings("kling-image-4.0", { result_type: "series", count: 1 }).valid).toBe(false);
    expect(validateImageModelSettings("lib-image-2.6-s", { frame_size: "512x512", output_format: "png" }).valid).toBe(true);
    expect(validateImageModelSettings("lib-image-2.6-s", { frame_size: "999x999" }).valid).toBe(false);
    expect(validateImageModelSettings("lib-image-2.6-s", { search_enabled: true }).valid).toBe(false);
  });

  it("基底/状态/角度素材身份只按稳定 ID 寻址", () => {
    const character = "chr-aaaaaaaaaaaaaaaaaaaaaaaa";
    const state = "sta-aaaaaaaaaaaaaaaaaaaaaaaa";
    const angle = "ang-aaaaaaaaaaaaaaaaaaaaaaaa";
    expect(settingMediaIdentityKey("foundation", character)).toBe(`character:${character}/foundation`);
    expect(settingMediaIdentityKey("state", state)).toBe(`character:${state}/state`);
    expect(settingMediaIdentityKey("angle", angle)).toBe(`scene:${angle}/angle`);
    expect(parseSettingMediaIdentity(`character:${state}/state`)).toEqual({ kind: "state", stableId: state });
    expect(parseSettingMediaIdentity("character:甲/foundation")).toBeNull();
    expect(settingMediaIdentityKey("foundation", "甲")).toBeNull();
  });

  it("场景角度用 ang- 前缀，跨文件查重", () => {
    const scene = [
      "# 场景设定",
      "## 早市街口",
      "- ID：scn-aaaaaaaaaaaaaaaaaaaaaaaa",
      "### 角度：入口",
      "- ID：ang-aaaaaaaaaaaaaaaaaaaaaaaa",
      "",
    ].join("\n");
    expect(verifySettingIds([{ relPath: "02_世界设定/场景设定.md", content: scene }])).toEqual([]);
    expect(verifySettingIds([
      { relPath: "02_世界设定/角色设定.md", content: CHARACTER },
      { relPath: "02_世界设定/场景设定.md", content: scene },
    ])).toEqual([]);
  });
});
