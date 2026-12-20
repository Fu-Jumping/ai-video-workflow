import fs from "fs-extra";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { applyPlan } from "../src/lib/libtv/apply.js";
import { MockLibTvBackend } from "../src/lib/libtv/mock-backend.js";
import { readState, writeBinding, writeState } from "../src/lib/libtv/project-binding.js";
import type { LibTvState } from "../src/lib/libtv/types.js";

const tempRoots: string[] = [];

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((dir) => fs.remove(dir)));
});

async function makeProject(): Promise<string> {
  const repoRoot = path.resolve(__dirname, "..", "..", "..");
  const projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), "avw-libtv-apply-"));
  tempRoots.push(projectRoot);
  await fs.copy(path.join(repoRoot, "examples", "官方示例-云上早市"), projectRoot);
  const configPath = path.join(projectRoot, "project.config.yaml");
  const baseConfig = (await fs.readFile(configPath, "utf8")).replace(/^libtv:\r?\n(?:[ \t]+.*\r?\n?)*/mu, "").trimEnd();
  await fs.writeFile(
    configPath,
    `${baseConfig}\nlibtv:\n  image_model: mj-v8.2\n  video_model: star-video2\n  concurrency: 2\n`,
    "utf8"
  );
  await writeBinding(projectRoot, { projectUuid: "mock-project" });

  const anchorFiles: Array<[string, string]> = [
    ["characters", "罗婆婆三视图"],
    ["characters", "沈安三视图"],
    ["characters", "小满三视图"],
    ["scenes", "小镇修伞铺场景图"],
    ["scenes", "云上早市场景图"],
    ["scenes", "镇口晨光场景图"]
  ];
  for (const [kind, name] of anchorFiles) {
    const file = path.join(projectRoot, "assets", "anchors", kind, `${name}.png`);
    await fs.ensureDir(path.dirname(file));
    await fs.writeFile(file, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  }
  return projectRoot;
}

async function uploadAnchors(projectRoot: string, backend: MockLibTvBackend): Promise<void> {
  await applyPlan(projectRoot, backend, { only: ["anchors"] });
}

async function approveAllKeyframes(projectRoot: string): Promise<void> {
  const state = await readState(projectRoot);
  expect(state).not.toBeNull();
  for (const item of state!.keyframes) {
    item.status = "approved";
    item.finalNodeId = item.nodeId;
  }
  await writeState(projectRoot, state!);
}

describe("libtv apply with mock backend", () => {
  test("default dry-run: keyframe/video generation requires --allow-generation", async () => {
    const projectRoot = await makeProject();
    const backend = new MockLibTvBackend();
    await uploadAnchors(projectRoot, backend);

    const result = await applyPlan(projectRoot, backend, { only: ["keyframes"] });
    expect(result.state.keyframes).toHaveLength(0);
    expect(result.actions.some((action) => action.includes("--allow-generation"))).toBe(true);
    expect(backend.getTotalGenerationCallCount()).toBe(0);
  });

  test("generates keyframes, blocks videos until approval, then generates videos without duplicates", async () => {
    const projectRoot = await makeProject();
    const backend = new MockLibTvBackend();
    await uploadAnchors(projectRoot, backend);

    const keyframes = await applyPlan(projectRoot, backend, {
      only: ["keyframes"],
      allowGeneration: true,
      pollIntervalMs: 1,
      timeoutMs: 5000
    });
    expect(keyframes.state.keyframes).toHaveLength(3);
    for (const item of keyframes.state.keyframes) {
      expect(item.status).toBe("pending-approval");
      expect(item.taskId).toBeTruthy();
      expect(item.progressPercent).toBe(100);
    }
    expect(backend.getPollCount()).toBeGreaterThan(0);

    const videosBefore = await applyPlan(projectRoot, backend, {
      only: ["videos"],
      allowGeneration: true
    });
    expect(videosBefore.state.videos).toHaveLength(0);
    expect(videosBefore.actions.some((action) => action.includes("关键帧未通过人工审核"))).toBe(true);

    // Legacy "generated" status must NOT pass the review gate.
    const state = await readState(projectRoot);
    for (const item of state!.keyframes) {
      item.status = "generated";
      item.finalNodeId = undefined;
    }
    await writeState(projectRoot, state!);
    const videosWithGenerated = await applyPlan(projectRoot, backend, {
      only: ["videos"],
      allowGeneration: true
    });
    expect(videosWithGenerated.state.videos).toHaveLength(0);
    expect(videosWithGenerated.actions.some((action) => action.includes("关键帧未通过人工审核"))).toBe(true);

    await approveAllKeyframes(projectRoot);

    const videosAfter = await applyPlan(projectRoot, backend, {
      only: ["videos"],
      allowGeneration: true,
      pollIntervalMs: 1,
      timeoutMs: 5000
    });
    expect(videosAfter.state.videos).toHaveLength(3);
    for (const video of videosAfter.state.videos) {
      expect(video.status).toBe("generated");
    }

    const callsAfterGenerate = backend.getTotalGenerationCallCount();
    const rerunKeyframes = await applyPlan(projectRoot, backend, {
      only: ["keyframes"],
      allowGeneration: true
    });
    expect(rerunKeyframes.state.keyframes).toHaveLength(3);
    const rerunVideos = await applyPlan(projectRoot, backend, {
      only: ["videos"],
      allowGeneration: true
    });
    expect(rerunVideos.state.videos).toHaveLength(3);
    expect(backend.getTotalGenerationCallCount()).toBe(callsAfterGenerate);
  });

  test("failure is recorded and only explicit --retry re-runs failed node", async () => {
    const projectRoot = await makeProject();
    const backend = new MockLibTvBackend();
    await uploadAnchors(projectRoot, backend);

    backend.configureGeneration({
      failNodeKeys: ["group-001 shot-001 keyframe-01"],
      failAfterPolls: 1
    });

    const first = await applyPlan(projectRoot, backend, {
      only: ["keyframes"],
      allowGeneration: true,
      pollIntervalMs: 1,
      timeoutMs: 5000
    });
    const failed = first.state.keyframes.find((item) => item.status === "failed");
    expect(failed).toBeDefined();
    expect(first.state.keyframes.filter((item) => item.status === "pending-approval")).toHaveLength(2);
    expect(first.summary.keyframes.failed).toBe(1);
    expect(first.summary.keyframes.failures[0]?.reason).toBe("generation-failed");
    const failedNodeId = failed!.nodeId;
    const callsAfterFailure = backend.getGenerationCallCount(failedNodeId);

    // Without explicit --retry, failed nodes are not retried.
    const second = await applyPlan(projectRoot, backend, { only: ["keyframes"], allowGeneration: true });
    expect(second.state.keyframes.find((item) => item.status === "failed")).toBeDefined();
    expect(backend.getGenerationCallCount(failedNodeId)).toBe(callsAfterFailure);

    // Clear failure and retry only the failed keyframe.
    backend.configureGeneration({});
    const retried = await applyPlan(projectRoot, backend, {
      only: ["keyframes"],
      allowGeneration: true,
      retryIds: ["group-001/shot-001/keyframe-01"],
      pollIntervalMs: 1,
      timeoutMs: 5000
    });
    expect(retried.state.keyframes.find((item) => item.status === "failed")).toBeUndefined();
    expect(backend.getGenerationCallCount(failedNodeId)).toBe(callsAfterFailure + 1);
  });

  test("timeout marks the node as status-unknown and continues other nodes", async () => {
    const projectRoot = await makeProject();
    const backend = new MockLibTvBackend();
    await uploadAnchors(projectRoot, backend);

    backend.configureGeneration({
      timeoutNodeKeys: ["group-001 shot-002 keyframe-01"]
    });

    const result = await applyPlan(projectRoot, backend, {
      only: ["keyframes"],
      allowGeneration: true,
      pollIntervalMs: 1,
      // 预算需远大于正常节点耗时：满载并行时正常节点也可能被拖慢，避免第二个节点误判超时（Q45）；悬挂节点永不完成，任何预算都必然超时。
      timeoutMs: 2000
    });
    // B4：超时属于"远端状态未知"，不再写成 failed；先查状态再决定是否重跑。
    const unknown = result.state.keyframes.find((item) => item.status === "unknown");
    expect(unknown).toBeDefined();
    expect(unknown?.failureClass).toBe("remote-unknown");
    expect(unknown?.generationError).toContain("超时");
    expect(result.state.keyframes.find((item) => item.status === "failed")).toBeUndefined();
    expect(result.summary.keyframes.unknown).toBe(1);
    expect(result.summary.keyframes.failed).toBe(0);
    expect(result.state.keyframes.filter((item) => item.status === "pending-approval").length).toBeGreaterThanOrEqual(1);
    expect(
      result.summary.keyframes.failures.some((failure) => failure.reason === "timeout" && failure.failureClass === "remote-unknown")
    ).toBe(true);
  });
});

test("video generation references finalNodeId when keyframe is final_approved", async () => {
  const projectRoot = await makeProject();
  const backend = new MockLibTvBackend();
  await uploadAnchors(projectRoot, backend);

  await applyPlan(projectRoot, backend, {
    only: ["keyframes"],
    allowGeneration: true,
    pollIntervalMs: 1,
    timeoutMs: 5000
  });

  const state = await readState(projectRoot);
  const first = state!.keyframes.find((item) => item.shotId === "shot-001")!;
  first.status = "final_approved";
  first.finalNodeId = "i-refine-final";
  for (const item of state!.keyframes) {
    if (item !== first) {
      item.status = "approved";
      item.finalNodeId = item.nodeId;
    }
  }
  await writeState(projectRoot, state!);

  const videos = await applyPlan(projectRoot, backend, {
    only: ["videos"],
    allowGeneration: true,
    pollIntervalMs: 1,
    timeoutMs: 5000
  });
  expect(videos.state.videos).toHaveLength(3);

  const detail = await backend.getProjectDetail("mock-project");
  const videoNode = detail.nodes.find((node) => node.name === "group-001 shot-001 视频");
  expect(videoNode).toBeDefined();
  const sources = detail.edges.filter((edge) => edge.target === videoNode!.id).map((edge) => edge.source);
  expect(sources).toContain("i-refine-final");
});

test("resumes an in-flight generation using existing taskId without submitting a new task", async () => {
  const projectRoot = await makeProject();
  const backend = new MockLibTvBackend();
  await uploadAnchors(projectRoot, backend);

  const nodes: Array<{ shotId: string; nodeKey: string }> = [];
  for (const shotId of ["shot-001", "shot-002", "shot-003"]) {
    const node = await backend.createNode({
      projectUuid: "mock-project",
      name: `group-001 ${shotId} keyframe-01`,
      type: "image",
      prompt: "test prompt",
      params: { model: "mj-v8.2" },
      groupNodeKey: "group-001",
      run: false
    });
    nodes.push({ shotId, nodeKey: node.nodeKey });
  }

  const state: LibTvState = {
    version: 1,
    projectUuid: "mock-project",
    anchors: [],
    keyframes: nodes.map(({ shotId, nodeKey }) => ({
      groupId: "group-001",
      shotId,
      keyframeId: "keyframe-01",
      sourcePath: `04_图片提示词/镜头组-001/镜头-${shotId.replace("shot-", "")}-关键帧-01.md`,
      prompt: "test prompt",
      referenceTokens: [],
      modelKey: "mj-v8.2",
      nodeId: nodeKey,
      status: "generating" as const,
      taskId: `task-${nodeKey}`,
      attempts: 1
    })),
    videos: [],
    updatedAt: new Date().toISOString()
  };
  await writeState(projectRoot, state);

  const result = await applyPlan(projectRoot, backend, {
    only: ["keyframes"],
    allowGeneration: true,
    pollIntervalMs: 1,
    timeoutMs: 5000
  });

  expect(backend.getTotalGenerationCallCount()).toBe(0);
  expect(result.state.keyframes[0]?.status).toBe("pending-approval");
  expect(result.state.keyframes[0]?.taskId).toBe(`task-${nodes[0]!.nodeKey}`);
});

describe("libtv apply --dry-run 未绑定也能预演（I3）", () => {
  test("未绑定画布时 dry-run 按未绑定出预演计划，真实执行仍要求绑定", async () => {
    const repoRoot = path.resolve(__dirname, "..", "..", "..");
    const projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), "avw-libtv-unbound-"));
    tempRoots.push(projectRoot);
    await fs.copy(path.join(repoRoot, "examples", "官方示例-云上早市"), projectRoot);
    // 与 makeProject 的区别：不写 .libtv/project.json，项目处于未绑定状态。

    const backend = new MockLibTvBackend();
    const dry = await applyPlan(projectRoot, backend, { dryRun: true });
    expect(dry.summary.dryRun).toBe(true);
    expect(dry.actions[0]).toContain("未绑定画布");
    expect(dry.actions.join("\n")).toContain("锚点");
    expect(backend.getTotalGenerationCallCount()).toBe(0);

    // 真实执行路径的绑定要求不变：未绑定时仍报「缺少画布」。
    await expect(applyPlan(projectRoot, backend, {})).rejects.toThrow(/缺少画布/);
  });

  test("已绑定时 dry-run 行为不变：输出项目 UUID 预演", async () => {
    const projectRoot = await makeProject();
    const backend = new MockLibTvBackend();
    const dry = await applyPlan(projectRoot, backend, { dryRun: true });
    expect(dry.summary.dryRun).toBe(true);
    expect(dry.actions[0]).toContain("[dry-run] 项目 mock-project");
  });

  test("dry-run 允许不传 backend，非 dry-run 缺 backend 报错", async () => {
    const projectRoot = await makeProject();
    const dry = await applyPlan(projectRoot, undefined, { dryRun: true });
    expect(dry.summary.dryRun).toBe(true);
    await expect(applyPlan(projectRoot, undefined, {})).rejects.toThrow(/backend/i);
  });
});

describe("D63 libtv apply 关键帧审核门禁对齐", () => {
  test("skip 与内容树 all 的 0 帧镜头放行视频生成，skip 单镜补帧仍要求审核", async () => {
    const projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), "avw-libtv-d63-apply-"));
    tempRoots.push(projectRoot);
    await writeBinding(projectRoot, { projectUuid: "mock-project" });
    const shotDir = path.join(projectRoot, "03_分镜与镜头/场-001/镜头组-001/镜头-001");
    await fs.ensureDir(shotDir);
    await fs.writeFile(
      path.join(projectRoot, "03_分镜与镜头/场-001/00_场总览.md"),
      "# 场-001 场总览\n",
      "utf8"
    );
    await fs.writeFile(
      path.join(projectRoot, "03_分镜与镜头/场-001/镜头组-001/00_镜头组总览.md"),
      "# 镜头组-001 镜头组总览\n",
      "utf8"
    );
    await fs.writeFile(
      path.join(shotDir, "00_镜头-001.md"),
      [
        "# 镜头-001",
        "",
        "- 观看顺序：1",
        "- 目标时长：15 秒",
        ""
      ].join("\n"),
      "utf8"
    );
    const storyboardPath = path.join(shotDir, "分镜-01.md");
    const storyboardWithoutKf = [
      "# 分镜-01：雨落屋檐",
      "",
      "## 一、本段正文（画面与动作）",
      "",
      "- **景别**：中景",
      "",
      "## 二、关键帧",
      "",
      "本段无独立关键帧。",
      "",
      "## 三、视频提示词片段",
      "",
      "```text",
      "镜头1：固定镜头，雨落屋檐，无配乐、无字幕。",
      "```",
      ""
    ].join("\n");
    const storyboardWithKf = [
      "# 分镜-01：雨落屋檐",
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
      "- 关键时刻：雨滴落下",
      "",
      "```text",
      "雨落屋檐",
      "```",
      "",
      "## 三、视频提示词片段",
      "",
      "```text",
      "镜头1：固定镜头，雨落屋檐，无配乐、无字幕。",
      "```",
      ""
    ].join("\n");
    await fs.writeFile(storyboardPath, storyboardWithoutKf, "utf8");

    const writeCfg = async (keyframeMode: "skip" | "all", contentTree: boolean) => {
      await fs.writeFile(
        path.join(projectRoot, "project.config.yaml"),
        [
          "formatVersion: 1",
          'minAppVersion: "0.1.0"',
          "pack: official-ai-video",
          "ide: codex",
          "platforms:",
          "  image:",
          "    default: none",
          "  video:",
          "    default: seedance",
          "workflow:",
          "  enhanced_flow:",
          "    enabled: true",
          `  keyframe_mode: ${keyframeMode}`,
          ...(contentTree ? ["content:", "  format_version: 1"] : []),
          "libtv:",
          "  video_model: star-video2"
        ].join("\n"),
        "utf8"
      );
    };

    // 1. skip 模式 0 帧镜头放行视频生成
    await writeCfg("skip", false);
    const backendSkip = new MockLibTvBackend();
    const skipRes = await applyPlan(projectRoot, backendSkip, {
      only: ["videos"],
      allowGeneration: true,
      pollIntervalMs: 1,
      timeoutMs: 5000
    });
    expect(skipRes.state.videos).toHaveLength(1);
    expect(skipRes.state.videos[0]?.status).toBe("generated");

    // 2. skip 模式单镜补帧但未审核时拦截视频生成
    await fs.remove(path.join(projectRoot, ".libtv/state.json"));
    await fs.writeFile(storyboardPath, storyboardWithKf, "utf8");
    const skipWithKf = await applyPlan(projectRoot, new MockLibTvBackend(), {
      only: ["videos"],
      allowGeneration: true,
      pollIntervalMs: 1,
      timeoutMs: 5000
    });
    expect(skipWithKf.state.videos).toHaveLength(0);
    expect(skipWithKf.actions.some((action) => action.includes("关键帧未通过人工审核"))).toBe(true);

    // 3. 内容树 all 模式 0 帧镜头放行视频生成
    await fs.remove(path.join(projectRoot, ".libtv/state.json"));
    await fs.writeFile(storyboardPath, storyboardWithoutKf, "utf8");
    await writeCfg("all", true);
    const contentAllRes = await applyPlan(projectRoot, new MockLibTvBackend(), {
      only: ["videos"],
      allowGeneration: true,
      pollIntervalMs: 1,
      timeoutMs: 5000
    });
    expect(contentAllRes.state.videos).toHaveLength(1);
    expect(contentAllRes.state.videos[0]?.status).toBe("generated");
  });
});
