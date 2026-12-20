// V6-R4B Step 4/5 服务端 P1 专项回归测试：
// 覆盖 F-P1-09（候选磁盘实时 stat+SHA256 核验与 relativePath realpath 遏制）、
// F-P1-14（maxShotSeconds 解除 15s 锁与硬编码回落）、
// F-P1-15（on_demand/skip sync-auto 不写幽灵文件、清空关键帧覆写不误阻 Step 5 门禁）、
// F-P1-17（衔接帧全局词边界正则匹配双镜插镜与 end 尾缀）、
// 以及 F-P0-03（$ 特殊替换序列写入不回归）。
import { createHash } from "node:crypto";
import { mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";
import { assembleContentTree } from "ai-video-workflow/lib/content-assemble";
import { createProject } from "ai-video-workflow/lib/init";
import { describeMediaFile, mediaOutputDirectory, writeMediaRecord, type MediaIdentity } from "ai-video-workflow/lib/media-records";
import { parseYaml, stringifyYaml } from "ai-video-workflow/lib/yaml";

import {
  addStep4Keyframe,
  deleteStep4Keyframe,
  readStep4Workspace,
  readStep5Workspace,
  saveStep4Prompt,
  saveStep5Prompt,
  syncAutoPromptFiles,
} from "../src/service/project/prompt-workspace.js";
import { VIDEO_MODEL_OPTIONS } from "../src/service/project/model-duration.js";
import { buildValidMockPngBuffer } from "../src/service/tasks/mock-platform.js";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn().catch(() => undefined);
  }
});

async function createTempProject(
  prefix: string,
  options: {
    keyframeMode?: "all" | "on_demand" | "skip";
    shots?: Array<{ dirName: string; title: string; withKeyframe?: boolean; durationSec?: number }>;
    videoModel?: string;
    maxShotSeconds?: number;
  } = {},
): Promise<string> {
  const sandbox = path.join(tmpdir(), `${prefix}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`);
  await mkdir(sandbox, { recursive: true });
  cleanups.push(async () => rm(sandbox, { recursive: true, force: true }));

  const projectRoot = await createProject({
    targetRoot: sandbox,
    projectName: "r4b-test",
    pack: "official-ai-video",
    ide: "codex",
    imagePlatform: "openai",
    videoPlatform: "seedance",
  });

  const cfgPath = path.join(projectRoot, "project.config.yaml");
  const cfg = parseYaml(await readFile(cfgPath, "utf8")) as Record<string, unknown>;
  const workflow = (cfg.workflow ?? {}) as Record<string, unknown>;
  if (options.keyframeMode) {
    workflow.keyframe_mode = options.keyframeMode;
    if (options.keyframeMode !== "all") workflow.profile = "agile";
  }
  cfg.workflow = workflow;
  const platforms = (cfg.platforms ?? {}) as Record<string, unknown>;
  const videoPlat = ((platforms.video ?? {}) as Record<string, unknown>);
  if (options.maxShotSeconds !== undefined) {
    videoPlat.max_shot_seconds = options.maxShotSeconds;
  }
  platforms.video = videoPlat;
  cfg.platforms = platforms;
  const libtv = (cfg.libtv ?? {}) as Record<string, unknown>;
  if (options.videoModel !== undefined) {
    libtv.video_model = options.videoModel;
  }
  cfg.libtv = libtv;
  await writeFile(cfgPath, stringifyYaml(cfg), "utf8");

  const sceneDir = path.join(projectRoot, "03_分镜与镜头", "场-001_雨夜");
  const groupDir = path.join(sceneDir, "镜头组-001_巷口");
  await mkdir(groupDir, { recursive: true });
  await writeFile(path.join(sceneDir, "00_场总览.md"), "# 第 1 场：雨夜\n", "utf8");
  await writeFile(path.join(groupDir, "00_镜头组总览.md"), "# 镜头组 001：巷口\n", "utf8");

  const shots = options.shots ?? [{ dirName: "镜头-001_开场", title: "推门入巷", withKeyframe: true, durationSec: 6 }];
  for (const shot of shots) {
    const shotDir = path.join(groupDir, shot.dirName);
    await mkdir(shotDir, { recursive: true });
    const numMatch = shot.dirName.match(/镜头-(\d{1,4}[a-z]?)/iu);
    const rawNum = numMatch?.[1] ?? "001";
    const dur = shot.durationSec ?? 6;
    await writeFile(
      path.join(shotDir, `00_${shot.dirName}.md`),
      [
        `# 镜头-${rawNum}：${shot.title}`,
        "",
        "## 整镜介绍",
        "",
        `镜头 ${rawNum} 介绍。`,
        "",
        `- 目标时长：${dur} 秒`,
        "",
      ].join("\n"),
      "utf8",
    );
    await writeFile(
      path.join(shotDir, "分镜-01.md"),
      [
        "# 分镜 01",
        "",
        `- 时长：${dur} 秒`,
        "- 景别：中景",
        "- 机位：平视",
        "- 运动方式：推镜",
        "- 画面运动：镜头缓慢推进",
        "- 声音：雨声",
        "",
        "## 一、本段画面与动作",
        "",
        `主角在巷口站定，${shot.title}。`,
        "",
        ...(shot.withKeyframe
          ? [
              "## 二、本段关键帧",
              "",
              "#### 关键帧 01",
              "",
              "- 对应分镜：分镜 1",
              "- 关键时刻：推门瞬间",
              "",
              "```text",
              "Medium shot in rainy alley, warm lantern glow.",
              "```",
              "",
            ]
          : []),
      ].join("\n"),
      "utf8",
    );
  }

  await assembleContentTree(projectRoot, { force: true, skipBackup: true });
  return projectRoot;
}

describe("V6-R4B Step 4/5 服务端 P1 修复与 P0 回归防护", () => {
  it("F-P1-09：候选必须经磁盘实时 stat + SHA256 与 relativePath realpath 遏制，缺失或哈希漂移绝不放行 accepted 与 Step 5 门禁", async () => {
    const projectRoot = await createTempProject("avw-r4b-fp109");
    const pngA = buildValidMockPngBuffer(8, 8, [10, 20, 30, 255]);
    const pngB = buildValidMockPngBuffer(8, 8, [200, 50, 50, 255]);

    // 1. 正常自定义 relativePath（D58 领养路径）：必须按 relativePath 解析并亮绿通过门禁
    const customRel = "assets/library/references/adopted-kf.png";
    const customAbs = path.join(projectRoot, customRel);
    await mkdir(path.dirname(customAbs), { recursive: true });
    await writeFile(customAbs, pngA);
    const descA = await describeMediaFile(customAbs);
    expect(descA).toBeDefined();

    const kfIdentity: MediaIdentity = { category: "keyframe", objectId: "shot-001", purpose: "keyframe-01" };
    const nowIso = new Date().toISOString();
    await writeMediaRecord(projectRoot, {
      identity: kfIdentity,
      displayName: "镜头-001 关键帧 01",
      source: "imported",
      currentSelection: "adopted-kf.png",
      candidates: [
        {
          version: 1,
          candidate: 1,
          fileName: "adopted-kf.png",
          relativePath: customRel,
          platformStatus: "completed",
          downloadStatus: "downloaded",
          reviewStatus: "accepted",
          selected: true,
          bytes: descA!.bytes,
          sha256: descA!.sha256,
        },
      ],
      createdAt: nowIso,
      updatedAt: nowIso,
    });

    const ws4Valid = await readStep4Workspace(projectRoot);
    const candValid = ws4Valid.shots[0]!.keyframes[0]!.candidates[0]!;
    expect(candValid.relativePath).toBe(customRel);
    expect(candValid.fileFound).toBe(true);
    expect(candValid.humanState).toBe("accepted");
    const ws5Valid = await readStep5Workspace(projectRoot);
    expect(ws5Valid.shots[0]!.keyframeGate.passed).toBe(true);

    // 2. 磁盘文件内容被篡改（SHA256 漂移）：绝不可再判 accepted 或放行 Step 5 门禁
    await writeFile(customAbs, pngB);
    const ws4Drifted = await readStep4Workspace(projectRoot);
    const candDrifted = ws4Drifted.shots[0]!.keyframes[0]!.candidates[0]!;
    expect(candDrifted.fileFound).toBe(true);
    expect(candDrifted.humanState).toBe("needs-recheck");
    expect(candDrifted.humanState).not.toBe("accepted");
    const ws5Drifted = await readStep5Workspace(projectRoot);
    expect(ws5Drifted.shots[0]!.keyframeGate.passed).toBe(false);
    expect(ws5Drifted.shots[0]!.keyframeGate.unreviewedKeyframeIds).toContain("keyframe-01");

    // 3. 磁盘文件被删除：fileFound 必须为 false，humanState 为 not-ready，Step 5 门禁拦截
    await rm(customAbs, { force: true });
    const ws4Missing = await readStep4Workspace(projectRoot);
    const candMissing = ws4Missing.shots[0]!.keyframes[0]!.candidates[0]!;
    expect(candMissing.fileFound).toBe(false);
    expect(candMissing.humanState).toBe("not-ready");
    const ws5Missing = await readStep5Workspace(projectRoot);
    expect(ws5Missing.shots[0]!.keyframeGate.passed).toBe(false);

    // 4. relativePath 路径穿越 / 符号链接逃逸项目根目录：即使默认 outputs/ 放了同 hash 文件也必须拒绝
    const outsideDir = path.join(tmpdir(), `avw-r4b-outside-${Date.now()}`);
    await mkdir(outsideDir, { recursive: true });
    cleanups.push(async () => rm(outsideDir, { recursive: true, force: true }));
    const outsideFile = path.join(outsideDir, "escape.png");
    await writeFile(outsideFile, pngA);
    const defaultDir = path.join(projectRoot, mediaOutputDirectory(kfIdentity));
    await mkdir(defaultDir, { recursive: true });
    await writeFile(path.join(defaultDir, "adopted-kf.png"), pngA);

    const symlinkPath = path.join(projectRoot, "assets", "library", "references", "symlink-escape.png");
    await symlink(outsideFile, symlinkPath, "file");

    for (const unsafeRel of ["../../outside.png", "assets/library/references/symlink-escape.png"]) {
      await writeMediaRecord(projectRoot, {
        identity: kfIdentity,
        displayName: "镜头-001 关键帧 01",
        source: "imported",
        currentSelection: "adopted-kf.png",
        candidates: [
          {
            version: 1,
            candidate: 1,
            fileName: "adopted-kf.png",
            relativePath: unsafeRel,
            platformStatus: "completed",
            downloadStatus: "downloaded",
            reviewStatus: "accepted",
            selected: true,
            bytes: descA!.bytes,
            sha256: descA!.sha256,
          },
        ],
        createdAt: nowIso,
        updatedAt: nowIso,
      });
      const ws4Unsafe = await readStep4Workspace(projectRoot);
      expect(ws4Unsafe.shots[0]!.keyframes[0]!.candidates[0]!.fileFound).toBe(false);
      expect(ws4Unsafe.shots[0]!.keyframes[0]!.candidates[0]!.humanState).toBe("not-ready");
      const ws5Unsafe = await readStep5Workspace(projectRoot);
      expect(ws5Unsafe.shots[0]!.keyframeGate.passed).toBe(false);
    }
  });

  it("F-P1-14：解除历史 15s 默认锁，Step 4/5 统一暴露权威 maxShotSeconds 并准确预警", async () => {
    // 1. 旧配置遗留 max_shot_seconds: 15 但模型为 star-video2.5（30s）：不得死锁在 15s
    const root30 = await createTempProject("avw-r4b-fp114-30", {
      videoModel: "star-video2.5",
      maxShotSeconds: 15,
      shots: [{ dirName: "镜头-001_长镜", title: "长镜头", withKeyframe: true, durationSec: 20 }],
    });
    const ws4_30 = await readStep4Workspace(root30);
    const ws5_30 = await readStep5Workspace(root30);
    expect(ws4_30.maxShotSeconds).toBe(30);
    expect(ws5_30.maxShotSeconds).toBe(30);
    expect(ws5_30.shots[0]!.durationWarning).toBeNull();

    // 2. 低上限模型（从目录中取 max === 10s 的模型）：暴露 10s 且 15s 镜头正确触发超限预警
    const tenSecModel = VIDEO_MODEL_OPTIONS.find(
      (m) =>
        (m.capability.kind === "range" && m.capability.max === 10) ||
        (m.capability.kind === "discrete" && Math.max(...m.capability.values) === 10),
    );
    expect(tenSecModel).toBeDefined();
    const root10 = await createTempProject("avw-r4b-fp114-10", {
      videoModel: tenSecModel!.value,
      shots: [{ dirName: "镜头-001_超限", title: "超限镜头", withKeyframe: true, durationSec: 15 }],
    });
    const ws4_10 = await readStep4Workspace(root10);
    const ws5_10 = await readStep5Workspace(root10);
    expect(ws4_10.maxShotSeconds).toBe(10);
    expect(ws5_10.maxShotSeconds).toBe(10);
    expect(ws5_10.shots[0]!.durationWarning).toBeTruthy();

    // 3. 显式自定义非 15s 上限（如 12s）：尊重项目显式配置并在 20s 时预警
    const root12 = await createTempProject("avw-r4b-fp114-12", {
      videoModel: "star-video2.5",
      maxShotSeconds: 12,
      shots: [{ dirName: "镜头-001_自定义", title: "自定义上限", withKeyframe: true, durationSec: 20 }],
    });
    const ws5_12 = await readStep5Workspace(root12);
    expect(ws5_12.maxShotSeconds).toBe(12);
    expect(ws5_12.shots[0]!.durationWarning).toContain("12");
  });

  it("F-P1-15：on_demand / skip 模式下 syncAutoPromptFiles 不写幽灵关键帧，且清空关键帧覆写不误阻 Step 5 门禁", async () => {
    // 1. on_demand 零关键帧：sync-auto step4 不写出幽灵 关键帧-01.md
    const rootOnDemand = await createTempProject("avw-r4b-fp115-od", {
      keyframeMode: "on_demand",
      shots: [{ dirName: "镜头-001_按需", title: "按需镜头", withKeyframe: false, durationSec: 5 }],
    });
    const syncOd = await syncAutoPromptFiles(rootOnDemand, "step4");
    expect(syncOd.updatedRelPaths).toEqual([]);
    const phantomKfPath = path.join(rootOnDemand, "04_关键帧生成", "场-001_雨夜", "镜头组-001_巷口", "镜头-001-关键帧-01.md");
    await expect(readFile(phantomKfPath, "utf8")).rejects.toThrow();

    // 2. skip 模式同样不写出幽灵关键帧
    const rootSkip = await createTempProject("avw-r4b-fp115-skip", {
      keyframeMode: "skip",
      shots: [{ dirName: "镜头-001_跳过", title: "跳过镜头", withKeyframe: false, durationSec: 5 }],
    });
    const syncSkip = await syncAutoPromptFiles(rootSkip, "step4");
    expect(syncSkip.updatedRelPaths).toEqual([]);

    // 3. on_demand 模式下，先有 Step 3 关键帧再通过 deleteStep4Keyframe 清空 -> shotOverride.keyframes = []，绝不回退 Step 3 误卡 Step 5 门禁
    const rootCleared = await createTempProject("avw-r4b-fp115-clear", {
      keyframeMode: "on_demand",
      shots: [{ dirName: "镜头-001_清空", title: "清空关键帧", withKeyframe: true, durationSec: 5 }],
    });
    const ws5Before = await readStep5Workspace(rootCleared);
    expect(ws5Before.shots[0]!.keyframeGate.passed).toBe(false);
    expect(ws5Before.shots[0]!.keyframeGate.total).toBe(1);

    const afterDelete = await deleteStep4Keyframe(rootCleared, { shotId: "shot-001", keyframeId: "keyframe-01" });
    expect(afterDelete.keyframes).toHaveLength(0);

    const overridesAfterDelete = JSON.parse(
      await readFile(path.join(rootCleared, ".avw", "shot-overrides.json"), "utf8"),
    ) as { shots: Record<string, { keyframes?: unknown[] }> };
    expect(overridesAfterDelete.shots["shot-001"]?.keyframes).toEqual([]);

    const ws5After = await readStep5Workspace(rootCleared);
    expect(ws5After.shots[0]!.keyframeGate.passed).toBe(true);
    expect(ws5After.shots[0]!.keyframeGate.total).toBe(0);

    // 补回关键帧再删，同样应干净归零放行
    await addStep4Keyframe(rootCleared, { shotId: "shot-001", segmentNumber: 1, moment: "临时补帧" });
    expect((await readStep5Workspace(rootCleared)).shots[0]!.keyframeGate.total).toBe(1);
    await deleteStep4Keyframe(rootCleared, { shotId: "shot-001", keyframeId: "keyframe-01" });
    expect((await readStep5Workspace(rootCleared)).shots[0]!.keyframeGate.passed).toBe(true);
  });

  it("F-P1-17：衔接帧全局词边界正则同时命中双镜插镜（007 + 007a），且 shot-007end 不会误匹配 007e", async () => {
    const projectRoot = await createTempProject("avw-r4b-fp117", {
      keyframeMode: "on_demand",
      shots: [
        { dirName: "镜头-007_追逐", title: "巷口追逐", withKeyframe: false, durationSec: 5 },
        { dirName: "镜头-007a_插镜", title: "脚部特写", withKeyframe: false, durationSec: 5 },
        { dirName: "镜头-008_转身", title: "巷尾转身", withKeyframe: false, durationSec: 5 },
      ],
    });
    const transDir = path.join(projectRoot, "05_视频生成", "_衔接帧");
    await mkdir(transDir, { recursive: true });
    const tinyPng = buildValidMockPngBuffer(4, 4, [10, 10, 10, 255]);
    await writeFile(path.join(transDir, "镜头-007_to_镜头-007a_衔接帧.png"), tinyPng);
    await writeFile(path.join(transDir, "shot-007end.png"), tinyPng);

    const ws5 = await readStep5Workspace(projectRoot);
    const tfDual = ws5.transitionFrames?.find((t) => t.fileName === "镜头-007_to_镜头-007a_衔接帧.png");
    const tfEnd = ws5.transitionFrames?.find((t) => t.fileName === "shot-007end.png");
    expect(tfDual?.matchedShotIds).toEqual(["shot-007", "shot-007a"]);
    expect(tfEnd?.matchedShotIds).toEqual(["shot-007"]);

    const shot7 = ws5.shots.find((s) => s.shotId === "shot-007")!;
    const shot7a = ws5.shots.find((s) => s.shotId === "shot-007a")!;
    const shot8 = ws5.shots.find((s) => s.shotId === "shot-008")!;
    const shot7Names = shot7.transitionFrames?.map((t) => t.fileName) ?? [];
    expect(shot7Names).toHaveLength(2);
    expect(shot7Names).toEqual(expect.arrayContaining(["shot-007end.png", "镜头-007_to_镜头-007a_衔接帧.png"]));
    expect(shot7a.transitionFrames?.map((t) => t.fileName)).toEqual(["镜头-007_to_镜头-007a_衔接帧.png"]);
    expect(shot8.transitionFrames).toEqual([]);
  });

  it("F-P0-03 回归守卫：Step 4/5 提示词保存含 $2 / $& / $` / $' / $$ 仍保持代码块完好", async () => {
    const projectRoot = await createTempProject("avw-r4b-fp003");
    const tricky = "单价 $2，原句 $& 与 $` 和 $' 和 $$ 测试。";
    const s4 = await saveStep4Prompt(projectRoot, {
      shotId: "shot-001",
      keyframeId: "keyframe-01",
      assembledPrompt: tricky,
      manualEdit: true,
    });
    const s4Disk = await readFile(path.join(projectRoot, s4.keyframe.relPath), "utf8");
    expect(s4Disk).toContain(tricky);
    expect(((s4Disk.match(/^```/gmu) ?? []).length) % 2).toBe(0);

    const s5 = await saveStep5Prompt(projectRoot, {
      shotId: "shot-001",
      assembledPrompt: tricky,
      manualEdit: true,
    });
    const s5Disk = await readFile(path.join(projectRoot, s5.shot.relPath), "utf8");
    expect(s5Disk).toContain(tricky);
    expect(((s5Disk.match(/^```/gmu) ?? []).length) % 2).toBe(0);
    expect(createHash("sha256").update(s5.shot.manualText).digest("hex")).toBe(
      createHash("sha256").update(tricky).digest("hex"),
    );
  });
});
