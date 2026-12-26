import { sanitizeMediaFileNameBase } from "../src/lib/libtv/download.js";
import { validateSafeDirectoryName } from "../src/lib/name-validation.js";
import { validateEntityDirectoryName } from "../src/lib/setting-models-core.js";
import { describe, expect, test } from "vitest";

import { workflowVaultPath } from "../src/lib/obsidian/markdown.js";
import {
  contentScenePagePath,
  contentStoryboardPagePath,
  contentTreeDirectory,
  contentTreeIndexPath,
  agentHandoffPath,
  mediaReviewPagePath,
  notesIndexLink,
  notesIndexPath,
  projectHomePath,
  productionBoardPath,
  reviewMapCanvasPath,
  reviewOverviewPath,
  shotBasePath,
  shotGroupPagePath,
  shotPipelineCanvasPath,
  shotReviewCanvasPath,
  singleShotPagePath,
  stageReviewDirectory,
  stageReviewHubPath,
  stageReviewPath,
  workflowBasePath,
  workflowCanvasPath,
  userNotesDirectory,
  reviewToolsDirectory
} from "../src/lib/obsidian/routes.js";

describe("Obsidian viewing-layer route contract", () => {
  test("projects research and story sources under the stage-review root", () => {
    expect(
      workflowVaultPath({
        sourcePath: "00_前期研究/研究总览.md",
        sourceKind: "research",
        step: 0,
        title: "研究总览"
      })
    ).toBe("01_阶段审核/00_前期研究/研究总览.md");
    expect(
      workflowVaultPath({
        sourcePath: "01_概念策划/故事内核.md",
        sourceKind: "concept",
        step: 1,
        title: "故事内核"
      })
    ).toBe("01_阶段审核/01_概念策划/故事内核.md");
  });

  test("projects shot-aligned sources under their stage and group directories", () => {
    expect(
      workflowVaultPath({
        sourcePath: "03_分镜与镜头/镜头组-001/镜头-001.md",
        sourceKind: "storyboard",
        step: 3,
        title: "镜头 001",
        shotGroupId: "group-001",
        shotId: "shot-001"
      })
    ).toBe("01_阶段审核/03_分镜与镜头/镜头组-001/镜头-001.md");
    expect(
      workflowVaultPath({
        sourcePath: "04_关键帧生成/镜头组-001/镜头-001-关键帧-01.md",
        sourceKind: "image-prompt",
        step: 4,
        title: "镜头 001 关键帧 01",
        shotGroupId: "group-001",
        shotId: "shot-001"
      })
    ).toBe("01_阶段审核/04_关键帧生成/镜头组-001/镜头 001 关键帧 01 - 图片提示词.md");
    expect(
      workflowVaultPath({
        sourcePath: "05_视频生成/镜头组-001/镜头-001.md",
        sourceKind: "video-prompt",
        step: 5,
        title: "镜头 001",
        shotGroupId: "group-001",
        shotId: "shot-001"
      })
    ).toBe("01_阶段审核/05_视频生成/镜头组-001/镜头 001 - 视频提示词.md");
  });

  test("exposes stage, shot, canvas, notes, and global tool routes", () => {
    expect(stageReviewDirectory).toBe("01_阶段审核");
    expect(stageReviewPath(3)).toBe("01_阶段审核/03_分镜与镜头");
    expect(stageReviewHubPath(3)).toBe("01_阶段审核/03_分镜与镜头/00_阶段审核.md");
    expect(singleShotPagePath("shot-001")).toBe("02_按镜头联查/单镜头/shot-001.md");
    expect(shotGroupPagePath("group-001")).toBe("02_按镜头联查/镜头组/group-001.md");
    expect(shotReviewCanvasPath("shot-001")).toBe("02_按镜头联查/逐镜头审阅画布/shot-001.canvas");
    expect(notesIndexPath).toBe("04_个人笔记/说明.md");
    expect(notesIndexLink).toBe("04_个人笔记/说明");
    expect(projectHomePath).toBe("00_开始审阅/00_项目首页.md");
    expect(reviewOverviewPath).toBe("00_开始审阅/01_审阅总览.md");
    expect(productionBoardPath).toBe("03_审阅工具/00_制作看板.md");
    expect(agentHandoffPath).toBe("03_审阅工具/01_智能体交接.md");
    expect(workflowBasePath).toBe("03_审阅工具/数据看板/流程文件.base");
    expect(shotBasePath).toBe("03_审阅工具/数据看板/镜头.base");
    expect(reviewMapCanvasPath).toBe("03_审阅工具/全局画布/审阅地图.canvas");
    expect(workflowCanvasPath).toBe("03_审阅工具/全局画布/流程图.canvas");
    expect(shotPipelineCanvasPath).toBe("03_审阅工具/全局画布/镜头流水线.canvas");
    expect(reviewToolsDirectory).toBe("03_审阅工具");
    expect(userNotesDirectory).toBe("04_个人笔记");
  });

  test("never emits the retired top-level viewing-layer roots", () => {
    const routes = [
      workflowVaultPath({ sourcePath: "01_概念策划/故事内核.md", sourceKind: "concept", step: 1, title: "故事内核" }),
      stageReviewPath(1),
      stageReviewHubPath(1),
      singleShotPagePath("shot-001"),
      shotGroupPagePath("group-001"),
      shotReviewCanvasPath("shot-001"),
      notesIndexPath,
      projectHomePath,
      reviewOverviewPath,
      productionBoardPath,
      agentHandoffPath,
      workflowBasePath,
      shotBasePath,
      reviewMapCanvasPath,
      workflowCanvasPath,
      shotPipelineCanvasPath
    ];
    for (const route of routes) {
      expect(route).not.toMatch(/^(流程|镜头|镜头组|画布|数据表|模板|笔记)(?:\/|$)/u);
      expect(route).not.toContain("\\");
    }
  });
});

describe("Obsidian content-tree viewing-layer routes", () => {
  test("keeps the content tree inside the shot-lookup root", () => {
    expect(contentTreeDirectory).toBe("02_按镜头联查/内容树");
    expect(contentTreeIndexPath).toBe("02_按镜头联查/00_内容树.md");
    expect(contentScenePagePath("scene-001")).toBe("02_按镜头联查/内容树/场/scene-001.md");
    expect(contentStoryboardPagePath("shot-001", "storyboard-01")).toBe(
      "02_按镜头联查/内容树/分镜/shot-001/storyboard-01.md"
    );
  });

  test("gives every storyboard of the same number its own page", () => {
    // 每个镜头都有自己的 storyboard-01，平铺会互相覆盖，所以按镜头分目录。
    const first = contentStoryboardPagePath("shot-001", "storyboard-01");
    const second = contentStoryboardPagePath("shot-002", "storyboard-01");
    expect(first).not.toBe(second);
  });

  test("content-tree routes are vault-relative and carry no absolute path", () => {
    const routes = [
      contentTreeDirectory,
      contentTreeIndexPath,
      contentScenePagePath("scene-001"),
      contentStoryboardPagePath("shot-001", "storyboard-01")
    ];
    for (const route of routes) {
      expect(route).not.toContain("\\");
      expect(route).not.toMatch(/[A-Za-z]:/);
      expect(route).not.toMatch(/^(?:file|vscode):/);
      expect(route.startsWith("/")).toBe(false);
    }
  });
});

describe("CF1 #6: Windows reserved device name checks", () => {
  test("sanitizes or rejects COM0, LPT0, and trailing spaces before dots across CLI helpers", () => {
    expect(mediaReviewPagePath("keyframe", "COM0", "CON .md")).toMatch(/\/_COM0-[0-9a-f]{8}\/_CON -[0-9a-f]{8}\.md\.md$/u);
    expect(mediaReviewPagePath("keyframe", "LPT0.png", "ok")).toMatch(/\/_LPT0-[0-9a-f]{8}\.png\/ok\.md$/u);
    expect(mediaReviewPagePath("keyframe", "CONFIG", "COM10")).toBe("05_素材审阅/关键帧/CONFIG/COM10.md");

    expect(validateEntityDirectoryName("COM0").ok).toBe(false);
    expect(validateEntityDirectoryName("LPT0.png").ok).toBe(false);
    expect(validateEntityDirectoryName("CON .md").ok).toBe(false);
    expect(validateEntityDirectoryName("CONFIG").ok).toBe(true);
    expect(validateEntityDirectoryName("COM10").ok).toBe(true);

    expect(() => validateSafeDirectoryName("COM0", "Project name")).toThrow(/reserved name/i);
    expect(() => validateSafeDirectoryName("LPT0.txt", "Project name")).toThrow(/reserved name/i);
    expect(validateSafeDirectoryName("COM10", "Project name")).toBe("COM10");

    expect(sanitizeMediaFileNameBase("COM0.png")).toBe("media");
    expect(sanitizeMediaFileNameBase("LPT0")).toBe("media");
    expect(sanitizeMediaFileNameBase("CON .png")).toBe("media");
    expect(sanitizeMediaFileNameBase("CONFIG.png")).toBe("CONFIG.png");
    expect(sanitizeMediaFileNameBase("COM10.png")).toBe("COM10.png");
  });

  test("U-045: mediaReviewPagePath isolates reference media categories deterministically", () => {
    expect(mediaReviewPagePath("character", "共享-001", "主图")).toBe("05_素材审阅/参考素材/角色/共享-001/主图.md");
    expect(mediaReviewPagePath("scene", "共享-001", "主图")).toBe("05_素材审阅/参考素材/场景/共享-001/主图.md");
    expect(mediaReviewPagePath("prop", "共享-001", "主图")).toBe("05_素材审阅/参考素材/道具/共享-001/主图.md");
    expect(mediaReviewPagePath("style", "共享-001", "主图")).toBe("05_素材审阅/参考素材/风格/共享-001/主图.md");
    expect(mediaReviewPagePath("transition", "共享-001", "主图")).toBe("05_素材审阅/参考素材/衔接帧/共享-001/主图.md");
  });
});

