import fs from "fs-extra";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  PROJECT_CONFIG_DEFAULTS,
  effectiveRoughCutEnabled,
  readProjectConfig,
  setLibtvTargetOverride,
  setProjectPrimaryIde,
  validateProjectConfigData
} from "../src/lib/project-config.js";
import { PROJECT_WRITE_LOCK_REL_PATH, withProjectFileLock } from "../src/lib/project-file-lock.js";
import { parseYaml, stringifyYaml } from "../src/lib/yaml.js";

const tempDirs: string[] = [];

async function makeTempProject(config: Record<string, unknown>): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "avw-project-config-"));
  tempDirs.push(dir);
  await fs.writeFile(path.join(dir, "project.config.yaml"), stringifyYaml(config), "utf8");
  return dir;
}

function baseConfig(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    formatVersion: 1,
    minAppVersion: "0.1.0",
    pack: "official-ai-video",
    ide: "codex",
    platforms: {
      image: { default: "gpt-image-2" },
      video: { default: "seedance" }
    },
    workflow: {
      research_step: { enabled: false },
      enhanced_flow: { enabled: true }
    },
    content: { format_version: 1 },
    ...extra
  };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await fs.remove(dir);
    }
  }
});

describe("project-config 扩展字段与向后兼容校验", () => {
  it("旧版不含新增可选字段的 project.config.yaml 仍完全通过读取与校验", async () => {
    const dir = await makeTempProject(baseConfig({ aspect_ratio: "16:9", fps: 24 }));
    const res = await readProjectConfig(dir);
    expect(res.issues).toEqual([]);
    expect(res.config).not.toBeNull();
    expect(res.config?.style_mode).toBeUndefined();
    expect(res.config?.turnaround_keep_white_bg).toBeUndefined();
    expect(PROJECT_CONFIG_DEFAULTS).toEqual({
      aspect_ratio: "16:9",
      fps: 24,
      style_mode: "text",
      turnaround_keep_white_bg: true,
      video_no_music: true,
      video_no_subtitle: true,
      video_keep_ambient: true,
      video_include_seg_duration: false
    });
  });

  it("完整读取并校验 6 项新增全局项目配置字段", async () => {
    const dir = await makeTempProject(
      baseConfig({
        aspect_ratio: "9:16",
        fps: 30,
        image_avoid_words: "水印、畸形手指",
        video_style_limit: "国风写实电影质感",
        style_mode: "reference",
        turnaround_keep_white_bg: false,
        video_no_music: true,
        video_no_subtitle: false,
        video_keep_ambient: true,
        video_include_seg_duration: true,
        libtv: {
          image_model: "mj-v8.2",
          video_model: "seedance-2.0"
        }
      })
    );

    const res = await readProjectConfig(dir);
    expect(res.issues).toEqual([]);
    expect(res.config?.style_mode).toBe("reference");
    expect(res.config?.turnaround_keep_white_bg).toBe(false);
    expect(res.config?.video_no_music).toBe(true);
    expect(res.config?.video_no_subtitle).toBe(false);
    expect(res.config?.video_keep_ambient).toBe(true);
    expect(res.config?.video_include_seg_duration).toBe(true);
    expect(res.config?.image_avoid_words).toBe("水印、畸形手指");
    expect(res.config?.video_style_limit).toBe("国风写实电影质感");
  });

  it("拒绝非法 style_mode 或非布尔视频开关", () => {
    const badStyle = validateProjectConfigData(baseConfig({ style_mode: "invalid-mode" }));
    expect(badStyle.config).toBeNull();
    expect(badStyle.issues.some((item) => item.message.includes("style_mode"))).toBe(true);

    const badFlag = validateProjectConfigData(baseConfig({ video_no_music: "yes" }));
    expect(badFlag.config).toBeNull();
    expect(badFlag.issues.some((item) => item.message.includes("video_no_music"))).toBe(true);
  });

  it("写入 libtv.targets 覆盖时完整保留 6 项新增项目配置字段", async () => {
    const dir = await makeTempProject(
      baseConfig({
        style_mode: "reference",
        turnaround_keep_white_bg: false,
        video_no_music: false,
        video_no_subtitle: true,
        video_keep_ambient: false,
        video_include_seg_duration: true
      })
    );
    const updated = await setLibtvTargetOverride(dir, "base:chr-1", { model: "lib-image-2" });
    expect(updated.issues).toEqual([]);
    expect(updated.config?.style_mode).toBe("reference");
    expect(updated.config?.turnaround_keep_white_bg).toBe(false);
    expect(updated.config?.video_no_music).toBe(false);
    expect(updated.config?.video_no_subtitle).toBe(true);
    expect(updated.config?.video_keep_ambient).toBe(false);
    expect(updated.config?.video_include_seg_duration).toBe(true);
    expect(updated.config?.libtv?.targets?.["base:chr-1"]?.model).toBe("lib-image-2");
  });

  it("workflow.rough_cut.enabled 默认关闭（false），显式配置 true/false 均完整校验并保留", async () => {
    const defaultValidated = validateProjectConfigData(baseConfig());
    expect(defaultValidated.issues).toEqual([]);
    expect(effectiveRoughCutEnabled(defaultValidated.config)).toBe(false);
    expect(effectiveRoughCutEnabled(null)).toBe(false);

    const enabledDir = await makeTempProject(
      baseConfig({
        workflow: {
          research_step: { enabled: false },
          enhanced_flow: { enabled: true },
          rough_cut: { enabled: true }
        }
      })
    );
    const enabledRes = await readProjectConfig(enabledDir);
    expect(enabledRes.issues).toEqual([]);
    expect(effectiveRoughCutEnabled(enabledRes.config)).toBe(true);

    const badRoughCut = validateProjectConfigData(
      baseConfig({
        workflow: {
          research_step: { enabled: false },
          enhanced_flow: { enabled: true },
          rough_cut: { enabled: "yes" }
        }
      })
    );
    expect(badRoughCut.config).toBeNull();
    expect(badRoughCut.issues.some((item) => item.message.includes("rough_cut"))).toBe(true);
  });

  it("U-026: setLibtvTargetOverride 与 setProjectPrimaryIde 保留未知用户字段并遵循跨进程 project-write 锁", async () => {
    const dir = await makeTempProject(
      baseConfig({
        custom_user_note: "keep-top-level",
        team_meta: { owner: "director-demo", budget_tag: "pilot" }
      })
    );

    const targetRes = await setLibtvTargetOverride(dir, "shot-001:video", { model: "star-video2.5" });
    expect(targetRes.issues).toEqual([]);
    const afterTargetRaw = parseYaml<Record<string, unknown>>(
      await fs.readFile(path.join(dir, "project.config.yaml"), "utf8")
    );
    expect(afterTargetRaw.custom_user_note).toBe("keep-top-level");
    expect(afterTargetRaw.team_meta).toEqual({ owner: "director-demo", budget_tag: "pilot" });

    const ideRes = await setProjectPrimaryIde(dir, "cursor");
    expect(ideRes.issues).toEqual([]);
    expect(ideRes.updated).toBe(true);
    const afterIdeRaw = parseYaml<Record<string, unknown>>(
      await fs.readFile(path.join(dir, "project.config.yaml"), "utf8")
    );
    expect(afterIdeRaw.ide).toBe("cursor");
    expect(afterIdeRaw.custom_user_note).toBe("keep-top-level");
    expect(afterIdeRaw.team_meta).toEqual({ owner: "director-demo", budget_tag: "pilot" });

    // 同级重入持锁调用（如 syncProjectIdes 内部调用）不死锁且无残留 .write.lock
    const reentrantRes = await withProjectFileLock(dir, "project-write", () =>
      setProjectPrimaryIde(dir, "claude-code")
    );
    expect(reentrantRes.issues).toEqual([]);
    expect(reentrantRes.updated).toBe(true);
    expect(await fs.pathExists(path.join(dir, PROJECT_WRITE_LOCK_REL_PATH))).toBe(false);
  });
});
