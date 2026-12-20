import fs from "fs-extra";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";

import { pullLibTvTargets } from "../src/lib/libtv/apply.js";
import {
  buildLibTvMediaLocations,
  keyframeMediaIdentity,
  recordLibtvOutcome,
  resolveLibtvMediaTarget,
  videoMediaIdentity
} from "../src/lib/libtv/media-bridge.js";
import { MockLibTvBackend } from "../src/lib/libtv/mock-backend.js";
import { buildLibTvPlan } from "../src/lib/libtv/assets.js";
import { readState, writeBinding, writeState } from "../src/lib/libtv/project-binding.js";
import {
  filterLibTvPlanByTargets,
  matchesLibTvTarget,
  parseLibTvTargets
} from "../src/lib/libtv/targets.js";
import type { LibTvFetchLike, LibTvState, LibTvVideoState, LibTvKeyframeState } from "../src/lib/libtv/types.js";
import {
  mediaBatchRecordPath,
  mediaOutputDirectory,
  mediaRecordPath,
  readMediaRecord
} from "../src/lib/media-records.js";

const repoRoot = path.resolve(__dirname, "..", "..", "..");
const tempRoots: string[] = [];
const MEDIA_URL = "https://example.invalid/mock/result.bin";

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((dir) => fs.remove(dir)));
});

/** 只造本地夹具，不访问网络；示例项目已按阶段一的新目录口径刷新。 */
async function makeProject(): Promise<string> {
  const projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), "avw-stage01-libtv-"));
  tempRoots.push(projectRoot);
  await fs.copy(path.join(repoRoot, "examples", "官方示例-云上早市"), projectRoot);
  await writeBinding(projectRoot, { projectUuid: "mock-project" });
  return projectRoot;
}

function succeedingFetch(bytes: number[] = [0x89, 0x50, 0x4e, 0x47, 0x11, 0x22]): LibTvFetchLike {
  return async () => ({
    ok: true,
    status: 200,
    async arrayBuffer() {
      return new Uint8Array(bytes).buffer;
    }
  });
}

async function exists(relPath: string): Promise<boolean> {
  return fs.pathExists(relPath);
}

describe("阶段一：LibTV 落盘自动写素材记录与生成批次", () => {
  test("下载成功写入主记录与批次，bytes/sha256 留痕，审核与选用保持未审未选", async () => {
    const projectRoot = await makeProject();
    const locations = await buildLibTvMediaLocations(projectRoot);
    const identity = keyframeMediaIdentity("shot-001", "keyframe-01", locations);
    const target = await resolveLibtvMediaTarget(projectRoot, identity, "task-saved");
    const filePath = path.join(target.outputDir, target.fileNameBase + ".png");
    await fs.outputFile(filePath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x01, 0x02]));

    const written = await recordLibtvOutcome(projectRoot, {
      identity,
      displayName: "镜头 001 关键帧 01",
      prompt: "阿岚站在雾塔门前。",
      outcome: "saved",
      filePath,
      taskId: "task-saved",
      model: "lib-image-2",
      sourcePath: "03_分镜与镜头/场-001_云上早市/镜头组-001_清晨邀约/镜头-001_清晨前的邀请/分镜-01.md"
    });

    expect(await exists(path.join(projectRoot, ...mediaRecordPath(identity).split("/")))).toBe(true);
    expect(await exists(path.join(projectRoot, ...mediaBatchRecordPath(identity, written.candidates[0]!.version).split("/")))).toBe(true);
    const saved = written.candidates[0]!;
    expect(saved.platformStatus).toBe("completed");
    expect(saved.downloadStatus).toBe("downloaded");
    expect(saved.reviewStatus).toBe("unreviewed");
    expect(saved.selected).toBe(false);
    expect(saved.bytes).toBeGreaterThan(0);
    expect(saved.sha256).toMatch(/^[0-9a-f]{64}$/u);
    expect(saved.taskId).toBe("task-saved");

    const reloaded = await readMediaRecord(projectRoot, identity);
    expect(reloaded?.candidates[0]?.sha256).toBe(saved.sha256);
    expect(reloaded?.identity.mediaDir).toBe("04_关键帧生成/场-001_云上早市/镜头组-001_清晨邀约/镜头-001_清晨前的邀请");
    expect(reloaded?.identity.mediaDir).not.toContain("_媒体");
  });

  test("无地址与本地保存失败也落记录与批次，平台态不被误降级且四态分离", async () => {
    const projectRoot = await makeProject();
    const locations = await buildLibTvMediaLocations(projectRoot);

    const noUrlIdentity = videoMediaIdentity("shot-002", locations);
    const noUrl = await recordLibtvOutcome(projectRoot, {
      identity: noUrlIdentity,
      displayName: "镜头 002 视频",
      prompt: "镜头 002 视频提示词。",
      outcome: "no-url",
      taskId: "task-no-url"
    });
    expect(await exists(path.join(projectRoot, ...mediaRecordPath(noUrlIdentity).split("/")))).toBe(true);
    expect(await exists(path.join(projectRoot, ...mediaBatchRecordPath(noUrlIdentity, 1).split("/")))).toBe(true);
    const noUrlCandidate = noUrl.candidates[0]!;
    expect(noUrlCandidate.platformStatus).toBe("completed");
    expect(noUrlCandidate.downloadStatus).toBe("not-downloaded");
    expect(noUrlCandidate.reviewStatus).toBe("unreviewed");
    expect(noUrlCandidate.selected).toBe(false);
    expect(noUrlCandidate.bytes).toBeUndefined();
    expect(noUrlCandidate.sha256).toBeUndefined();

    const failedIdentity = keyframeMediaIdentity("shot-003", "keyframe-01", locations);
    const failed = await recordLibtvOutcome(projectRoot, {
      identity: failedIdentity,
      displayName: "镜头 003 关键帧 01",
      prompt: "翻牌后的远行。",
      outcome: "local-save-failed",
      taskId: "task-save-failed",
      note: "socket hang up"
    });
    expect(await exists(path.join(projectRoot, ...mediaRecordPath(failedIdentity).split("/")))).toBe(true);
    expect(await exists(path.join(projectRoot, ...mediaBatchRecordPath(failedIdentity, 1).split("/")))).toBe(true);
    const failedCandidate = failed.candidates[0]!;
    expect(failedCandidate.platformStatus).toBe("completed");
    expect(failedCandidate.downloadStatus).toBe("failed");
    expect(failedCandidate.failureClass).toBe("local-save-failed");
    expect(failedCandidate.reviewStatus).toBe("unreviewed");
    expect(failedCandidate.selected).toBe(false);
    expect(failedCandidate.bytes).toBeUndefined();
  });
});

describe("阶段一：小批量 pull 只落选中目标且零生成调用", () => {
  test("--target 选中的镜头只落它的关键帧与视频，generationCalls 恒为 0", async () => {
    const projectRoot = await makeProject();
    const plan = await buildLibTvPlan(projectRoot);
    expect(plan.keyframes.length).toBeGreaterThan(0);
    expect(plan.videos.length).toBeGreaterThan(0);

    const keyframes: LibTvKeyframeState[] = plan.keyframes.map((ref, index) => ({
      ...ref,
      nodeId: "node-kf-" + index,
      status: "pending-approval",
      cdnUrl: MEDIA_URL,
      taskId: "task-kf-" + index
    }));
    const videos: LibTvVideoState[] = plan.videos.map((ref, index) => ({
      ...ref,
      nodeId: "node-video-" + index,
      status: "pending-approval",
      cdnUrl: MEDIA_URL,
      taskId: "task-video-" + index
    }));
    const state: LibTvState = {
      version: 1,
      projectUuid: "mock-project",
      anchors: [],
      keyframes,
      videos,
      updatedAt: new Date().toISOString()
    };
    await writeState(projectRoot, state);

    const backend = new MockLibTvBackend();
    const callsBefore = backend.getTotalGenerationCallCount();
    const summary = await pullLibTvTargets(projectRoot, {
      targets: ["镜头-002"],
      fetchImpl: succeedingFetch()
    });

    expect(summary.generationCalls).toBe(0);
    expect(backend.getTotalGenerationCallCount()).toBe(callsBefore);
    expect(summary.failed).toBe(0);
    expect(summary.saved).toBeGreaterThan(0);
    expect(summary.items.length).toBeGreaterThan(0);
    // 拉取落盘会自动写素材主记录与生成批次（只落盘不生成）。
    expect(await exists(path.join(projectRoot, "素材记录"))).toBe(true);
    expect((await fs.readdir(path.join(projectRoot, "素材记录", "生成批次"))).length).toBeGreaterThan(0);
    for (const item of summary.items) {
      expect(item.id).toContain("shot-002");
      expect(item.id).not.toContain("shot-001");
      expect(item.id).not.toContain("shot-003");
    }
    // 未选中的镜头不应产生任何新落盘文件。
    const after = await readState(projectRoot);
    for (const item of after!.videos) {
      if (item.shotId !== "shot-002") expect(item.localOutput).toBeUndefined();
    }
    // 落盘位置走 D64 三级镜头目录（无 _媒体）。
    const locations = await buildLibTvMediaLocations(projectRoot);
    const videoIdentity = videoMediaIdentity("shot-002", locations);
    expect(mediaOutputDirectory(videoIdentity)).toBe("05_视频生成/场-001_云上早市/镜头组-001_清晨邀约/镜头-002_云上早市的黑伞");
    expect(mediaOutputDirectory(videoIdentity)).not.toContain("_媒体");
    const saved = after!.videos.find((item) => item.shotId === "shot-002");
    expect(saved?.localOutput).toBeTruthy();
    expect(await fs.pathExists(saved!.localOutput!)).toBe(true);
    const videoRecord = await readMediaRecord(projectRoot, videoIdentity);
    expect(videoRecord?.candidates[0]?.version).toBe(1);
    expect(videoRecord?.candidates[0]?.fileName).toContain("_v001_c01");
  });

  test("target 解析同时接受人读 镜头-001 与内部 shot-001，并只筛出该镜头", () => {
    const human = parseLibTvTargets(["镜头-001"]);
    const internal = parseLibTvTargets(["shot-001"]);
    expect(human).toHaveLength(1);
    expect(internal).toHaveLength(1);
    expect(human[0]!.shot).toBe("shot-001");
    expect(internal[0]!.shot).toBe("shot-001");

    const fakePlan = {
      anchors: [{ token: "@阿岚三视图", name: "阿岚三视图", kind: "character-triview" as const }],
      keyframes: [
        { groupId: "group-001", shotId: "shot-001", keyframeId: "keyframe-01", sourcePath: "a.md", prompt: "a", referenceTokens: [] },
        { groupId: "group-001", shotId: "shot-002", keyframeId: "keyframe-01", sourcePath: "b.md", prompt: "b", referenceTokens: [] }
      ],
      videos: [
        { groupId: "group-001", shotId: "shot-001", sourcePath: "a.md", prompt: "a", referenceTokens: [], keyframePaths: [] },
        { groupId: "group-001", shotId: "shot-002", sourcePath: "b.md", prompt: "b", referenceTokens: [], keyframePaths: [] }
      ],
      groups: ["group-001"]
    };
    const filtered = filterLibTvPlanByTargets(fakePlan, ["shot-001"]);
    expect(filtered.keyframes).toHaveLength(1);
    expect(filtered.videos).toHaveLength(1);
    expect(filtered.anchors).toEqual([]);
    expect(filtered.groups).toEqual(["group-001"]);
    expect(matchesLibTvTarget(human, { groupId: "group-001", shotId: "shot-001", keyframeId: "keyframe-01" })).toBe(true);
    expect(matchesLibTvTarget(internal, { groupId: "group-001", shotId: "shot-002", keyframeId: "keyframe-01" })).toBe(false);
  });
});
