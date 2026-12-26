import { Command } from "commander";
import fs from "fs-extra";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";

import { CliUserError } from "../src/lib/cli-errors.js";
import { assembleContentTree } from "../src/lib/content-assemble.js";
import { LibTvApiClient } from "../src/lib/libtv/api.js";
import { applyPlan, pullLibTvTargets, redownloadLibTvOutputs } from "../src/lib/libtv/apply.js";
import {
  libTvConfigDir,
  readLibTvCredentials,
  writeLibTvCredentials
} from "../src/lib/libtv/credentials.js";
import {
  isBlockedDownloadHost,
  sanitizeMediaFileNameBase,
  saveNodeOutput
} from "../src/lib/libtv/download.js";
import { LibTvGenerationError, runNodeGeneration } from "../src/lib/libtv/execution.js";
import { classifyLibTvGenerationError } from "../src/lib/libtv/failures.js";
import {
  DEFAULT_LOCAL_LIBTV_TIMEOUT_MS,
  HttpLibTvBackend,
  execLocalLibtvBinary
} from "../src/lib/libtv/http-backend.js";
import { recordLibtvOutcome } from "../src/lib/libtv/media-bridge.js";
import { MockLibTvBackend } from "../src/lib/libtv/mock-backend.js";
import {
  LIBTV_IMAGE_MODELS,
  LIBTV_VIDEO_MODELS
} from "../src/lib/libtv/model-catalog.js";
import {
  findMissingOrderTokens,
  normalizeRef,
  orderContractPath,
  pickOrderList,
  verifyLibtvOrder
} from "../src/lib/libtv/order.js";
import { readState, writeBinding, writeState } from "../src/lib/libtv/project-binding.js";
import { recordReview, runRefine } from "../src/lib/libtv/refine.js";
import { registerLibTvCommands } from "../src/lib/libtv/register.js";
import type { LibTvBackend } from "../src/lib/libtv/backend.js";
import type { LibTvFetchLike, LibTvNodeDetail, LibTvState } from "../src/lib/libtv/types.js";
import { mediaBatchRecordPath } from "../src/lib/media-records.js";

const tempRoots: string[] = [];

function succeedingFetch(bytes: number[] = [0x89, 0x50, 0x4e, 0x47]): LibTvFetchLike {
  return async () => ({
    ok: true,
    status: 200,
    async arrayBuffer() {
      return new Uint8Array(bytes).buffer;
    }
  });
}

const failingFetch: LibTvFetchLike = async () => {
  throw new Error("socket hang up");
};

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  process.exitCode = undefined;
  await Promise.all(tempRoots.splice(0).map((dir) => fs.remove(dir)));
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

async function createMinimalContentProject(options: {
  withSecondKeyframe?: boolean;
  withAnchor?: boolean;
  projectUuid?: string;
} = {}): Promise<string> {
  const projectRoot = await makeTempDir("cranefilm-f1f-");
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
      "  keyframe_mode: all",
      "content:",
      "  format_version: 1",
      "libtv:",
      "  image_model: mj-v8.2",
      "  video_model: star-video2"
    ].join("\n"),
    "utf8"
  );
  if (options.projectUuid !== undefined) {
    await writeBinding(projectRoot, { projectUuid: options.projectUuid });
  }
  const shotDir = path.join(projectRoot, "03_分镜与镜头/场-001/镜头组-001/镜头-001");
  await fs.outputFile(path.join(projectRoot, "03_分镜与镜头/场-001/00_场总览.md"), "# 场-001\n", "utf8");
  await fs.outputFile(
    path.join(projectRoot, "03_分镜与镜头/场-001/镜头组-001/00_镜头组总览.md"),
    "# 镜头组-001\n",
    "utf8"
  );
  await fs.outputFile(
    path.join(shotDir, "00_镜头-001.md"),
    "# 镜头-001：雨夜\n\n- 观看顺序：1\n- 目标时长：10 秒\n",
    "utf8"
  );
  const kfPrompt = options.withAnchor ? "参考 @主角三视图 绘制雨夜中景" : "雨夜中景";
  const secondKf = options.withSecondKeyframe
    ? [
        "",
        "#### 关键帧 02",
        "",
        "- 对应分镜：分镜 1",
        "- 关键时刻：转身",
        "",
        "```text",
        kfPrompt,
        "```"
      ]
    : [];
  await fs.outputFile(
    path.join(shotDir, "分镜-01.md"),
    [
      "# 分镜-01：雨夜",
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
      "- 关键时刻：抬手",
      "",
      "```text",
      kfPrompt,
      "```",
      ...secondKf,
      "",
      "## 三、视频提示词片段",
      "",
      "```text",
      "镜头1：固定镜头，雨落屋檐。",
      "```",
      ""
    ].join("\n"),
    "utf8"
  );
  if (options.withAnchor) {
    const anchorFile = path.join(projectRoot, "assets", "anchors", "characters", "主角三视图.png");
    await fs.ensureDir(path.dirname(anchorFile));
    await fs.writeFile(anchorFile, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    const settingDir = path.join(projectRoot, "02_世界设定", "角色", "主角");
    await fs.ensureDir(settingDir);
    await fs.writeFile(path.join(settingDir, "主角三视图.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    await fs.outputFile(
      path.join(settingDir, "00_主角.md"),
      "# 主角\n\n- ID：chr-000000000000000000000001\n- 主角色：是\n- 三视图引用：@主角三视图（[主角三视图.png](./主角三视图.png)）\n",
      "utf8"
    );
  }
  await assembleContentTree(projectRoot, { force: true });
  return projectRoot;
}

async function seedState(projectRoot: string, overrides: Partial<LibTvState> = {}): Promise<LibTvState> {
  const state: LibTvState = {
    version: 1,
    projectUuid: "mock-project",
    anchors: [
      {
        token: "@主角三视图",
        name: "主角三视图",
        kind: "character-triview",
        localPath: "assets/anchors/characters/主角三视图.png",
        nodeId: "i-anchor-1",
        fileSha256: "sha",
        uploadedAt: new Date().toISOString()
      }
    ],
    keyframes: [
      {
        groupId: "group-001",
        shotId: "shot-001",
        keyframeId: "keyframe-01",
        sourcePath: "03_分镜与镜头/场-001/镜头组-001/镜头-001/分镜-01.md",
        prompt: "雨夜中景",
        referenceTokens: [],
        nodeId: "i-kf-1",
        status: "pending-approval"
      }
    ],
    videos: [],
    updatedAt: new Date().toISOString(),
    ...overrides
  };
  await writeState(projectRoot, state);
  return state;
}

describe("F1f overnight audit regressions (LibTV adapter)", () => {
  test("D14b_cli_libtv-01: runRefine timeout persists unknown status and blocks --retry resubmit", async () => {
    const projectRoot = await createMinimalContentProject({ projectUuid: "mock-project" });
    await seedState(projectRoot);
    const backend = new MockLibTvBackend();
    backend.configureGeneration({ timeoutNodeKeys: ["group-001 shot-001 keyframe-01 精修"] });

    await expect(
      runRefine(projectRoot, backend, "group-001/shot-001/keyframe-01", {
        allowGeneration: true,
        base: "first",
        instruction: "修左手",
        pollIntervalMs: 1,
        timeoutMs: 15
      })
    ).rejects.toThrow();

    const afterTimeout = await readState(projectRoot);
    const round = afterTimeout?.keyframes[0]?.refineRounds?.[0];
    expect(round?.status as string).toBe("unknown");
    expect(round?.taskId).toBeTruthy();
    const savedTaskId = round!.taskId;
    const callsBeforeRetry = backend.getTotalGenerationCallCount();

    await expect(
      runRefine(projectRoot, backend, "group-001/shot-001/keyframe-01", {
        allowGeneration: true,
        base: "first",
        instruction: "修左手",
        retry: true,
        pollIntervalMs: 1,
        timeoutMs: 15
      })
    ).rejects.toThrow(CliUserError);

    const afterRetry = await readState(projectRoot);
    expect(afterRetry?.keyframes[0]?.refineRounds?.[0]?.taskId).toBe(savedTaskId);
    expect(backend.getTotalGenerationCallCount()).toBe(callsBeforeRetry);
  });

  test("D14b_cli_libtv-02: runNodeGeneration classifies post-create/poll/save failures as remote-unknown", async () => {
    const node: LibTvNodeDetail = { nodeKey: "i-1", nodeType: "image", name: "kf", data: {} };
    const baseBackend = (overrides: Partial<LibTvBackend>): LibTvBackend =>
      ({
        createGeneration: async () => ({ taskId: "task-123", nodeId: "i-1", status: 1 }),
        getGenerationProgress: async () => [{ taskId: "task-123", status: 2, progressPercent: 100 }],
        saveGenerationResult: async () => node,
        getNode: async () => node,
        ...overrides
      }) as unknown as LibTvBackend;

    const taskCreatedErr = await runNodeGeneration(baseBackend({}), {
      projectUuid: "p",
      node,
      modelKey: "m",
      prompt: "p",
      taskType: "image",
      pollIntervalMs: 1,
      timeoutMs: 100,
      onTaskCreated: async () => {
        throw new Error("disk full");
      }
    }).catch((err: unknown) => err);
    expect(taskCreatedErr).toBeInstanceOf(LibTvGenerationError);
    expect((taskCreatedErr as LibTvGenerationError).taskId).toBe("task-123");
    expect(classifyLibTvGenerationError(taskCreatedErr)).toEqual({
      status: "unknown",
      failureClass: "remote-unknown"
    });

    const emptyProgressErr = await runNodeGeneration(
      baseBackend({ getGenerationProgress: async () => [] }),
      { projectUuid: "p", node, modelKey: "m", prompt: "p", taskType: "image", pollIntervalMs: 1, timeoutMs: 100 }
    ).catch((err: unknown) => err);
    expect(emptyProgressErr).toBeInstanceOf(LibTvGenerationError);
    expect((emptyProgressErr as LibTvGenerationError).taskId).toBe("task-123");
    expect(classifyLibTvGenerationError(emptyProgressErr).failureClass).toBe("remote-unknown");

    const pollRejectErr = await runNodeGeneration(
      baseBackend({
        getGenerationProgress: async () => {
          throw new Error("ECONNRESET");
        }
      }),
      { projectUuid: "p", node, modelKey: "m", prompt: "p", taskType: "image", pollIntervalMs: 1, timeoutMs: 100 }
    ).catch((err: unknown) => err);
    expect(classifyLibTvGenerationError(pollRejectErr).failureClass).toBe("remote-unknown");
    expect((pollRejectErr as LibTvGenerationError).taskId).toBe("task-123");

    const saveRejectErr = await runNodeGeneration(
      baseBackend({
        saveGenerationResult: async () => {
          throw new Error("save failed");
        }
      }),
      { projectUuid: "p", node, modelKey: "m", prompt: "p", taskType: "image", pollIntervalMs: 1, timeoutMs: 100 }
    ).catch((err: unknown) => err);
    expect(classifyLibTvGenerationError(saveRejectErr).failureClass).toBe("remote-unknown");
    expect((saveRejectErr as LibTvGenerationError).taskId).toBe("task-123");

    const savedNode: LibTvNodeDetail = { ...node, data: { url: ["https://cdn.example/out.png"] } };
    const getNodeFallbackResult = await runNodeGeneration(
      baseBackend({
        saveGenerationResult: async () => savedNode,
        getNode: async () => {
          throw new Error("transient read failure");
        }
      }),
      { projectUuid: "p", node, modelKey: "m", prompt: "p", taskType: "image", pollIntervalMs: 1, timeoutMs: 100 }
    );
    expect(getNodeFallbackResult.node).toBe(savedNode);
  });

  test("D14b_cli_libtv-03: HttpLibTvBackend forwards flat settings and infers video reference modeType", async () => {
    let lastBatchBody: Record<string, unknown> | undefined;
    let lastGenBody: Record<string, unknown> | undefined;
    const nodes: Array<{ id: string; name: string; type: string; data?: Record<string, unknown> }> = [];
    const client = {
      batchNodes: async (body: Record<string, unknown>) => {
        lastBatchBody = body;
        const created = ((body.nodes as { create?: Array<Record<string, unknown>> }).create ?? [])[0];
        if (created) {
          nodes.push({
            id: String(created.nodeKey),
            name: String(created.name),
            type: created.type === 3 ? "video" : "image",
            data: JSON.parse(String(created.data)) as Record<string, unknown>
          });
        }
      },
      getProjectDetail: async () => ({ projectUuid: "p1", nodes, edges: [] }),
      listToolSpecs: async () => ({ matches: [{ modelKey: "star-video2", modelName: "Seedance 2.0", modelVendor: "seedance" }] }),
      createGeneration: async (body: Record<string, unknown>) => {
        lastGenBody = body;
        return { taskId: "t-1", nodeId: "n-1", status: 1 };
      }
    } as unknown as LibTvApiClient;

    const backend = new HttpLibTvBackend(client);
    await backend.createNode({
      projectUuid: "p1",
      name: "vid-1",
      type: "video",
      prompt: "demo",
      left: ["anchor-1"],
      params: { resolution: "4K", ratio: "21:9", quality: "high", duration: 10 }
    });
    const createdRecord = ((lastBatchBody?.nodes as { create?: Array<{ data: string }> })?.create ?? [])[0]!;
    const parsedData = JSON.parse(createdRecord.data) as {
      params: { modeType: string; settings: Record<string, unknown> };
    };
    expect(parsedData.params.modeType).toBe("mixed2video");
    expect(parsedData.params.settings).toMatchObject({
      resolution: "4K",
      ratio: "21:9",
      quality: "high",
      duration: 10
    });

    await backend.createGeneration({
      projectUuid: "p1",
      nodeId: "n-1",
      modelKey: "star-video2",
      prompt: "demo",
      taskType: "video",
      params: {
        resolution: "4K",
        ratio: "21:9",
        quality: "high",
        duration: 10,
        settings: { ratio: "16:9" }
      }
    });
    expect((lastGenBody?.params as Record<string, unknown>)?.resolution).toBe("4K");
    expect((lastGenBody?.params as Record<string, unknown>)?.quality).toBe("high");
    expect((lastGenBody?.params as Record<string, unknown>)?.duration).toBe(10);
    expect((lastGenBody?.params as Record<string, unknown>)?.ratio).toBe("16:9");
  });

  test("D14b_cli_libtv-04: recordReview refine reverts approved keyframe and blocks video gate", async () => {
    const projectRoot = await createMinimalContentProject({ projectUuid: "mock-project" });
    await seedState(projectRoot);

    await recordReview(projectRoot, "group-001/shot-001/keyframe-01", { decision: "direct" });
    await recordReview(projectRoot, "group-001/shot-001/keyframe-01", {
      decision: "refine",
      feedback: "手部结构问题"
    });
    const state = await readState(projectRoot);
    expect(state?.keyframes[0]?.status).toBe("pending-approval");
    expect(state?.keyframes[0]?.finalNodeId).toBeUndefined();

    const backend = new MockLibTvBackend();
    const res = await applyPlan(projectRoot, backend, {
      only: ["videos"],
      allowGeneration: true,
      pollIntervalMs: 1,
      timeoutMs: 1000
    });
    expect(res.state.videos).toHaveLength(0);
    expect(backend.getTotalGenerationCallCount()).toBe(0);

    // Even if status were manually forced to approved, reviewDecision === "refine" must block.
    state!.keyframes[0]!.status = "approved";
    await writeState(projectRoot, state!);
    const resForced = await applyPlan(projectRoot, backend, {
      only: ["videos"],
      allowGeneration: true,
      pollIntervalMs: 1,
      timeoutMs: 1000
    });
    expect(resForced.state.videos).toHaveLength(0);
  });

  test("D14b_cli_libtv-05: video left inputs include only approved planned keyframes", async () => {
    const projectRoot = await createMinimalContentProject({
      projectUuid: "mock-project",
      withSecondKeyframe: true
    });
    await seedState(projectRoot, {
      keyframes: [
        {
          groupId: "group-001",
          shotId: "shot-001",
          keyframeId: "keyframe-01",
          sourcePath: "03_分镜与镜头/场-001/镜头组-001/镜头-001/分镜-01.md",
          prompt: "p1",
          referenceTokens: [],
          nodeId: "i-kf-1",
          finalNodeId: "i-kf-1-final",
          status: "approved"
        },
        {
          groupId: "group-001",
          shotId: "shot-001",
          keyframeId: "keyframe-02",
          sourcePath: "03_分镜与镜头/场-001/镜头组-001/镜头-001/分镜-01.md",
          prompt: "p2",
          referenceTokens: [],
          nodeId: "i-kf-2",
          status: "failed"
        },
        {
          groupId: "group-001",
          shotId: "shot-001",
          keyframeId: "keyframe-99",
          sourcePath: "03_分镜与镜头/场-001/镜头组-001/镜头-001/分镜-01.md",
          prompt: "deleted",
          referenceTokens: [],
          nodeId: "i-kf-99",
          finalNodeId: "i-kf-99-final",
          status: "approved"
        }
      ]
    });

    const backend = new MockLibTvBackend();
    const res05 = await applyPlan(projectRoot, backend, {
      only: ["videos"],
      allowGeneration: true,
      pollIntervalMs: 1,
      timeoutMs: 2000
    });
    // With planned keyframe-02 unapproved/failed, the all-planned-keyframes approval gate blocks submission instead of wiring i-kf-2 or deleted i-kf-99.
    expect(res05.summary.videos.skipped).toBe(1);
    expect(res05.actions.some((line) => line.includes("关键帧未通过人工审核") && line.includes("keyframe-02"))).toBe(true);
    expect(backend.getTotalGenerationCallCount()).toBe(0);

    // When only keyframe-01 is planned (stale keyframe-02 failed & keyframe-99 approved linger in state),
    // video left inputs wire ONLY the approved planned keyframe-01.
    const singleKfRoot = await createMinimalContentProject({
      projectUuid: "mock-project",
      withSecondKeyframe: false
    });
    await seedState(singleKfRoot, {
      keyframes: [
        {
          groupId: "group-001",
          shotId: "shot-001",
          keyframeId: "keyframe-01",
          sourcePath: "03_分镜与镜头/场-001/镜头组-001/镜头-001/分镜-01.md",
          prompt: "p1",
          referenceTokens: [],
          nodeId: "i-kf-1",
          finalNodeId: "i-kf-1-final",
          status: "approved"
        },
        {
          groupId: "group-001",
          shotId: "shot-001",
          keyframeId: "keyframe-02",
          sourcePath: "03_分镜与镜头/场-001/镜头组-001/镜头-001/分镜-01.md",
          prompt: "p2",
          referenceTokens: [],
          nodeId: "i-kf-2",
          status: "failed"
        },
        {
          groupId: "group-001",
          shotId: "shot-001",
          keyframeId: "keyframe-99",
          sourcePath: "03_分镜与镜头/场-001/镜头组-001/镜头-001/分镜-01.md",
          prompt: "deleted",
          referenceTokens: [],
          nodeId: "i-kf-99",
          finalNodeId: "i-kf-99-final",
          status: "approved"
        }
      ]
    });
    const singleBackend = new MockLibTvBackend();
    await applyPlan(singleKfRoot, singleBackend, {
      only: ["videos"],
      allowGeneration: true,
      pollIntervalMs: 1,
      timeoutMs: 2000
    });
    const detail = await singleBackend.getProjectDetail("mock-project");
    const videoNode = detail.nodes.find((n) => n.name === "group-001 shot-001 视频")!;
    const leftSources = detail.edges.filter((e) => e.target === videoNode.id && !e.source.startsWith("g-")).map((e) => e.source);
    expect(leftSources).toEqual(["i-kf-1-final"]);
  });

  test("D14b_cli_libtv-06: mismatched state.projectUuid and binding.projectUuid abort cleanly", async () => {
    const projectRoot = await createMinimalContentProject({ projectUuid: "canvas-b" });
    await seedState(projectRoot, { projectUuid: "canvas-a" });
    const backend = new MockLibTvBackend();

    await expect(
      applyPlan(projectRoot, backend, { only: ["keyframes"], allowGeneration: true })
    ).rejects.toThrow(/canvas-a.*canvas-b/);
    await expect(
      runRefine(projectRoot, backend, "group-001/shot-001/keyframe-01", {
        allowGeneration: true,
        base: "first",
        instruction: "修手"
      })
    ).rejects.toThrow(/canvas-a.*canvas-b/);
  });

  test("D14b_cli_libtv-07: order verification enforces sequence, rejects empty tokens, reports corrupt contracts, and falls back from empty mixedListOrder", async () => {
    expect(pickOrderList({ mixedListOrder: [], imageListOrder: ["n1", "n2"] })).toEqual({
      order: ["n1", "n2"],
      source: "imageListOrder"
    });
    expect(findMissingOrderTokens(["@角色A", "@场景B"], ["@场景B", "@角色A"]).length).toBeGreaterThan(0);
    expect(findMissingOrderTokens(["@角色A"], ["精修"])).toEqual(["角色a"]);
    expect(findMissingOrderTokens(["精修"], ["@角色A"])).toEqual(["精修"]);

    const projectRoot = await createMinimalContentProject({
      projectUuid: "mock-order",
      withAnchor: true
    });
    await fs.outputFile(orderContractPath(projectRoot), "{bad json", "utf8");
    const backend = {
      getProjectDetail: async () => ({
        projectUuid: "mock-order",
        nodes: [
          { id: "n-a", name: "@主角三视图", type: "image", data: {} },
          { id: "n-b", name: "镜头-001 关键帧 01", type: "image", data: {} },
          {
            id: "node-kf-001",
            name: "group-001 shot-001 keyframe-01",
            type: "image",
            data: { params: { modeType: "image2image", mixedListOrder: [], imageListOrder: ["n-a"] } }
          },
          {
            id: "node-vid-001",
            name: "group-001 shot-001 视频",
            type: "video",
            data: { params: { modeType: "mixed2video", mixedListOrder: ["n-b", "n-a"] } }
          }
        ],
        edges: []
      })
    } as unknown as LibTvBackend;

    const issues = await verifyLibtvOrder(projectRoot, backend);
    expect(issues.some((i) => i.code === "order-contract-corrupt")).toBe(true);
    expect(issues.some((i) => i.code === "missing-explicit-order")).toBe(false);
    expect(issues.some((i) => i.code === "order-token-missing")).toBe(true);
  });

  test("D14b_cli_libtv-08: empty LIBTV_CONFIG_DIR falls back to ~/.libtv and fresh writes clear stale identity", async () => {
    const prev = process.env.LIBTV_CONFIG_DIR;
    const prevToken = process.env.LIBTV_TOKEN;
    try {
      delete process.env.LIBTV_TOKEN;
      process.env.LIBTV_CONFIG_DIR = "";
      expect(libTvConfigDir()).toBe(path.join(os.homedir(), ".libtv"));
      process.env.LIBTV_CONFIG_DIR = "   ";
      expect(libTvConfigDir()).toBe(path.join(os.homedir(), ".libtv"));

      const cfgDir = await makeTempDir("cranefilm-creds-");
      process.env.LIBTV_CONFIG_DIR = cfgDir;
      await writeLibTvCredentials("token-a", {
        activeAccountId: 111,
        useruuid: "aaa",
        webid: "web-a"
      });
      await writeLibTvCredentials("token-b");
      const fresh = await readLibTvCredentials();
      expect(fresh?.usertoken).toBe("token-b");
      expect(fresh?.activeAccountId).toBeUndefined();
      expect(fresh?.useruuid).toBe("");
      expect(fresh?.webid).toBe("");

      await writeLibTvCredentials("token-b2", { useruuid: "bbb" });
      await writeLibTvCredentials("token-b3", {}, { mergeExisting: true });
      const merged = await readLibTvCredentials();
      expect(merged?.usertoken).toBe("token-b3");
      expect(merged?.useruuid).toBe("bbb");
    } finally {
      if (prev === undefined) delete process.env.LIBTV_CONFIG_DIR;
      else process.env.LIBTV_CONFIG_DIR = prev;
      if (prevToken === undefined) delete process.env.LIBTV_TOKEN;
      else process.env.LIBTV_TOKEN = prevToken;
    }
  });

  test("D14b_cli_libtv-09: multi-round refine uses distinct node names and HttpLibTvBackend refuses name fallback", async () => {
    const projectRoot = await createMinimalContentProject({ projectUuid: "mock-project" });
    await seedState(projectRoot);
    const backend = new MockLibTvBackend();

    const r1 = await runRefine(projectRoot, backend, "group-001/shot-001/keyframe-01", {
      allowGeneration: true,
      base: "first",
      instruction: "第一轮修手",
      pollIntervalMs: 1,
      timeoutMs: 2000
    });
    const r2 = await runRefine(projectRoot, backend, "group-001/shot-001/keyframe-01", {
      allowGeneration: true,
      base: "current",
      instruction: "第二轮修衣褶",
      pollIntervalMs: 1,
      timeoutMs: 2000
    });
    expect(r1.refineNodeId).not.toBe(r2.refineNodeId);
    const detail = await backend.getProjectDetail("mock-project");
    const n1 = detail.nodes.find((n) => n.id === r1.refineNodeId);
    const n2 = detail.nodes.find((n) => n.id === r2.refineNodeId);
    expect(n1?.name).not.toBe(n2?.name);
    expect(normalizeRef(n2!.name)).toBe(normalizeRef("group-001 shot-001 keyframe-01"));

    const anchorRefine = await runRefine(projectRoot, backend, "@主角三视图", {
      allowGeneration: true,
      base: "first",
      instruction: "修锚点衣领",
      pollIntervalMs: 1,
      timeoutMs: 2000
    });
    const anchorDetail = await backend.getProjectDetail("mock-project");
    const anchorNode = anchorDetail.nodes.find((n) => n.id === anchorRefine.refineNodeId);
    expect(anchorNode?.name.startsWith("@")).toBe(false);

    const client = {
      batchNodes: async () => undefined,
      getProjectDetail: async () => ({
        projectUuid: "p1",
        nodes: [{ id: "existing-id", name: "dup-node", type: "image", data: {} }],
        edges: []
      })
    } as unknown as LibTvApiClient;
    const httpBackend = new HttpLibTvBackend(client);
    await expect(
      httpBackend.createNode({ projectUuid: "p1", name: "dup-node", type: "image", prompt: "x" })
    ).rejects.toThrow(CliUserError);
    await expect(
      httpBackend.createGroup({ projectUuid: "p1", name: "dup-node" })
    ).rejects.toThrow(CliUserError);
  });

  test("D14b_cli_libtv-10: redownload and pull recover refineRounds without regenerating", async () => {
    const projectRoot = await createMinimalContentProject({ projectUuid: "mock-project" });
    await seedState(projectRoot);
    const backend = new MockLibTvBackend();
    backend.configureGeneration({ outputUrl: "https://example.invalid/mock/r1.png" });

    await runRefine(projectRoot, backend, "group-001/shot-001/keyframe-01", {
      allowGeneration: true,
      base: "first",
      instruction: "修手",
      pollIntervalMs: 1,
      timeoutMs: 2000,
      fetchImpl: failingFetch
    });
    const afterFail = await readState(projectRoot);
    const round = afterFail?.keyframes[0]?.refineRounds?.[0] as
      | (Record<string, unknown> & { cdnUrl?: string; localOutput?: string; downloadError?: string; failureClass?: string })
      | undefined;
    expect(round?.cdnUrl).toBe("https://example.invalid/mock/r1.png");
    expect(round?.localOutput).toBeUndefined();
    expect(round?.downloadError).toContain("socket hang up");
    expect(round?.failureClass).toBe("local-save-failed");

    const callsBefore = backend.getTotalGenerationCallCount();
    const redownload = await redownloadLibTvOutputs(projectRoot, {
      only: ["keyframes"],
      fetchImpl: succeedingFetch()
    });
    expect(redownload.generationCalls).toBe(0);
    expect(redownload.saved).toBe(1);
    expect(backend.getTotalGenerationCallCount()).toBe(callsBefore);

    const afterRedownload = await readState(projectRoot);
    const recoveredRound = afterRedownload?.keyframes[0]?.refineRounds?.[0];
    expect(recoveredRound?.localOutput).toBeTruthy();
    expect(await fs.pathExists(recoveredRound!.localOutput!)).toBe(true);

    // Also verify pull recovers anchor refine round missing localOutput.
    afterRedownload!.anchors[0]!.refineRounds = [
      {
        round: 1,
        base: "first",
        baseNodeId: "i-anchor-1",
        instruction: "修锚点",
        refineNodeId: "i-anchor-r1",
        cdnUrl: "https://example.invalid/mock/anchor-r1.png",
        status: "generated",
        taskId: "task-anchor-r1",
        attempts: 1
      }
    ];
    await writeState(projectRoot, afterRedownload!);
    const pulled = await pullLibTvTargets(projectRoot, { fetchImpl: succeedingFetch() });
    expect(pulled.generationCalls).toBe(0);
    expect(pulled.saved).toBe(1);
    const afterPull = await readState(projectRoot);
    expect(afterPull?.anchors[0]?.refineRounds?.[0]?.localOutput).toBeTruthy();
  });

  test("D14b_cli_libtv-11: every supported mode in model-catalog has an explicit settings entry", () => {
    for (const model of [...LIBTV_IMAGE_MODELS, ...LIBTV_VIDEO_MODELS]) {
      if (model.settings && !Array.isArray(model.settings) && typeof model.settings === "object") {
        for (const mode of model.supportedModes ?? []) {
          expect(Object.prototype.hasOwnProperty.call(model.settings, mode), `${model.key}.${mode}`).toBe(true);
        }
        for (const [mode, keys] of Object.entries(model.settings)) {
          for (const key of keys) {
            expect(Object.prototype.hasOwnProperty.call(model.properties ?? {}, key), `${model.key}.${mode}.${key}`).toBe(true);
          }
        }
      }
    }
    const hailuo = LIBTV_VIDEO_MODELS.find((m) => m.key === "MiniMax-Hailuo-H3-Max")!;
    expect(Object.keys(hailuo.settings as Record<string, string[]>)).toContain("frames2video");
    expect(Object.keys(hailuo.settings as Record<string, string[]>)).not.toContain("image2video");
  });

  test("D14b_cli_libtv-12: isBlockedDownloadHost blocks NAT64, IPv4-translated, Teredo, and 6to4", () => {
    expect(isBlockedDownloadHost("[64:ff9b::127.0.0.1]")).toBe(true);
    expect(isBlockedDownloadHost("[64:ff9b::169.254.169.254]")).toBe(true);
    expect(isBlockedDownloadHost("[64:ff9b:1::1]")).toBe(true);
    expect(isBlockedDownloadHost("[::ffff:0:127.0.0.1]")).toBe(true);
    expect(isBlockedDownloadHost("[2001:0000:4136:e378:8000:63bf:3fff:fdd2]")).toBe(true);
    expect(isBlockedDownloadHost("[2002:7f00:1::]")).toBe(true);
    expect(isBlockedDownloadHost("[2606:2800:220:1:248:1893:25c8:1946]")).toBe(false);
  });

  test("D14b_cli_libtv-13: api requests, saveNodeOutput, and local libtv binary calls abort on timeout", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(
      () => new Promise<Response>(() => undefined)
    );
    const api = new LibTvApiClient({ baseUrl: "http://127.0.0.1:1", timeoutMs: 30, allowInsecureLocalHttp: true });
    await expect(api.listAccounts()).rejects.toThrow(/超时/);
    fetchSpy.mockRestore();

    const outDir = await makeTempDir("cranefilm-dl-timeout-");
    const dlResult = await saveNodeOutput(
      { data: { url: ["https://example.invalid/mock/slow.png"] } },
      {
        outputDir: outDir,
        fileNameBase: "slow",
        timeoutMs: 30,
        fetchImpl: () => new Promise(() => undefined)
      }
    );
    expect(dlResult.status).toBe("failed");
    if (dlResult.status === "failed") {
      expect(dlResult.error).toContain("超时");
    }

    expect(DEFAULT_LOCAL_LIBTV_TIMEOUT_MS).toBeGreaterThan(0);
    await expect(
      execLocalLibtvBinary(process.execPath, ["-e", "setTimeout(() => {}, 10000)"], { timeoutMs: 100 })
    ).rejects.toThrow();
  });

  test("D14b_cli_libtv-14: sanitizeMediaFileNameBase trims after slice and catches dot-suffixed reserved names", () => {
    expect(sanitizeMediaFileNameBase("a".repeat(119) + " bcdef")).toBe("a".repeat(119));
    expect(sanitizeMediaFileNameBase("a".repeat(119) + ".png")).toBe("a".repeat(119));
    expect(sanitizeMediaFileNameBase("CON.extra")).toBe("media");
    expect(sanitizeMediaFileNameBase("COM0.png")).toBe("media");
  });

  test("D14b_cli_libtv-15: LibTvApiClient validates workspaceId, preserves folderId, and guards malformed bodies", async () => {
    const seenBodies: Array<Record<string, unknown>> = [];
    let nextBody: unknown = { code: 0, data: { id: 1, uuid: "u", name: "x" } };
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      if (init?.body) {
        seenBodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
      }
      return new Response(JSON.stringify(nextBody), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    });

    const api = new LibTvApiClient({ baseUrl: "http://127.0.0.1:1", allowInsecureLocalHttp: true });
    await expect(api.listProjects({ workspaceId: "abc" })).rejects.toThrow(CliUserError);
    expect(seenBodies).toHaveLength(0);

    await api.createProject({ name: "x", folderId: 5, workspaceId: 10 });
    expect(seenBodies[0]?.folderId).toBe(5);
    expect("workspaceId" in (seenBodies[0] ?? {})).toBe(false);

    await expect(api.getWorkspaceDetail("abc")).rejects.toThrow(CliUserError);

    nextBody = {};
    await expect(api.getAccountInfo()).rejects.toThrow(CliUserError);

    nextBody = { code: 0, data: null };
    await expect(api.getProjectDetail("p1")).rejects.toThrow(CliUserError);
    await expect(api.getGenerationProgress({ taskIds: ["t1"] })).rejects.toThrow(CliUserError);
  });

  test("D14b_cli_libtv-16: MockLibTvBackend.updateNode removes only matching directional edges", async () => {
    const backend = new MockLibTvBackend();
    const a = await backend.createNode({ projectUuid: "mock-project", name: "A", type: "image" });
    const b = await backend.createNode({ projectUuid: "mock-project", name: "B", type: "image", left: [a.nodeKey] });
    const c = await backend.createNode({ projectUuid: "mock-project", name: "C", type: "image", left: [a.nodeKey] });

    await backend.updateNode({ projectUuid: "mock-project", nodeKey: b.nodeKey, leftRemove: [a.nodeKey] });
    const detail = await backend.getProjectDetail("mock-project");
    expect(detail.edges.some((e) => e.source === a.nodeKey && e.target === b.nodeKey)).toBe(false);
    expect(detail.edges.some((e) => e.source === a.nodeKey && e.target === c.nodeKey)).toBe(true);
  });

  test("D14b_cli_libtv-17: libtv apply exits with code 1 when a node fails", async () => {
    const projectRoot = await createMinimalContentProject({ projectUuid: "mock-project" });
    vi.spyOn(MockLibTvBackend.prototype, "getGenerationProgress").mockImplementation(async (taskIds) =>
      taskIds.map((taskId) => ({
        taskId,
        status: 3,
        progressPercent: 50,
        loading: false,
        errorMessage: "forced failure"
      }))
    );
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((value?: unknown) => {
      logs.push(String(value ?? ""));
    });

    const program = new Command();
    program.exitOverride();
    registerLibTvCommands(program);
    await program.parseAsync([
      "node",
      "cli",
      "libtv",
      "--mock",
      "apply",
      "--project",
      projectRoot,
      "--only",
      "keyframes",
      "--allow-generation",
      "--json",
      "--poll-interval",
      "1",
      "--timeout",
      "1000"
    ]);
    expect(process.exitCode).toBe(1);
    const parsed = JSON.parse(logs.join("\n")) as { summary: { keyframes: { failed: number } } };
    expect(parsed.summary.keyframes.failed).toBe(1);
  });

  test("D14b_cli_libtv-18: applyPlan rejects empty nodeKey on uploadAsset and re-uploads empty-nodeId anchors", async () => {
    const projectRoot = await createMinimalContentProject({
      projectUuid: "mock-project",
      withAnchor: true
    });
    const backend = new MockLibTvBackend();
    backend.uploadAsset = async () => ({});

    await expect(applyPlan(projectRoot, backend, { only: ["anchors"] })).rejects.toThrow(CliUserError);
    expect(await readState(projectRoot)).toBeNull();

    // Seed a legacy broken empty-nodeId anchor and verify re-upload happens.
    await seedState(projectRoot, {
      anchors: [
        {
          token: "@主角三视图",
          name: "主角三视图",
          kind: "character-triview",
          localPath: path.join(projectRoot, "assets", "anchors", "characters", "主角三视图.png"),
          nodeId: "",
          fileSha256: "old",
          uploadedAt: new Date().toISOString()
        }
      ]
    });
    const goodBackend = new MockLibTvBackend();
    await applyPlan(projectRoot, goodBackend, { only: ["anchors"] });
    const updated = await readState(projectRoot);
    expect(updated?.anchors.some((a) => a.token === "@主角三视图" && a.nodeId.length > 0)).toBe(true);
  });

  test("D14b_cli_libtv-19: recordLibtvOutcome sets batch createdAt=now for v002 and actualCount=0 on failure", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const projectRoot = await createMinimalContentProject({ projectUuid: "mock-project" });
    const identity = {
      category: "keyframe" as const,
      objectId: "镜头-001",
      purpose: "关键帧-01",
      mediaDir: "03_分镜与镜头/场-001/镜头组-001/镜头-001/_媒体"
    };
    const fileV1 = path.join(projectRoot, ...identity.mediaDir.split("/"), "镜头-001_关键帧-01_v001_c01.png");
    await fs.outputFile(fileV1, Buffer.from([0x89, 0x50, 0x4e, 0x47]));

    const t1 = "2026-12-24T10:00:00.000Z";
    const t2 = "2026-12-24T12:00:00.000Z";
    vi.setSystemTime(new Date(t1));
    await recordLibtvOutcome(projectRoot, {
      identity,
      displayName: "kf1",
      prompt: "p",
      outcome: "saved",
      filePath: fileV1,
      taskId: "task-v1"
    });

    vi.setSystemTime(new Date(t2));
    await recordLibtvOutcome(projectRoot, {
      identity,
      displayName: "kf1",
      prompt: "p",
      outcome: "remote-failed",
      taskId: "task-v2",
      failureClass: "remote-failed"
    });

    const batchV1 = await fs.readFile(path.join(projectRoot, ...mediaBatchRecordPath(identity, 1).split("/")), "utf8");
    const batchV2 = await fs.readFile(path.join(projectRoot, ...mediaBatchRecordPath(identity, 2).split("/")), "utf8");
    expect(batchV1).toContain("实际数量: 1");
    expect(batchV1).toContain(`创建时间: ${t1}`);
    expect(batchV2).toContain("实际数量: 0");
    expect(batchV2).toContain(`创建时间: ${t2}`);
  });

  test("D14b_cli_libtv-20: saveGenerationResult handles object taskResult and audios outputs", async () => {
    let lastUpdatedData: Record<string, unknown> | undefined;
    const node: LibTvNodeDetail = { nodeKey: "n-1", nodeType: "image", name: "n1", data: {} };
    const client = {
      getProjectDetail: async () => ({
        projectUuid: "p1",
        nodes: [{ id: "n-1", name: "n1", type: "image", data: {} }],
        edges: []
      }),
      batchNodes: async (body: { nodes: { update: Array<{ data: string }> } }) => {
        lastUpdatedData = JSON.parse(body.nodes.update[0]!.data) as Record<string, unknown>;
      }
    } as unknown as LibTvApiClient;
    const backend = new HttpLibTvBackend(client);

    await backend.saveGenerationResult({
      projectUuid: "p1",
      node,
      progress: { taskId: "t-1", status: 2, taskResult: { images: [{ url: "https://cdn.example/a.png" }] } }
    });
    expect(lastUpdatedData?.url).toEqual(["https://cdn.example/a.png"]);

    await backend.saveGenerationResult({
      projectUuid: "p1",
      node,
      progress: { taskId: "t-2", status: 2, taskResult: JSON.stringify({ audios: [{ url: "https://cdn.example/a.mp3" }] }) }
    });
    expect(lastUpdatedData?.url).toEqual(["https://cdn.example/a.mp3"]);
  });

  test("D14b_cli_libtv-21: readStdinNodeKeys async-iterator timeout pauses stdin and closes iterator", async () => {
    const prevTimeout = process.env.AVW_STDIN_TIMEOUT_MS;
    const origIsTTYDesc = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
    const origIterDesc = Object.getOwnPropertyDescriptor(process.stdin, Symbol.asyncIterator);
    const pauseSpy = vi.spyOn(process.stdin, "pause").mockImplementation(() => process.stdin);
    const returnSpy = vi.fn(async () => ({ value: undefined, done: true as const }));
    const errLogs: string[] = [];
    vi.spyOn(console, "error").mockImplementation((value?: unknown) => {
      errLogs.push(String(value ?? ""));
    });

    process.env.AVW_STDIN_TIMEOUT_MS = "30";
    Object.defineProperty(process.stdin, "isTTY", { value: false, configurable: true });
    Object.defineProperty(process.stdin, Symbol.asyncIterator, {
      configurable: true,
      value: () => ({
        next: () => new Promise(() => undefined),
        return: returnSpy
      })
    });
    try {
      const program = new Command();
      program.exitOverride();
      registerLibTvCommands(program);
      await program.parseAsync([
        "node",
        "cli",
        "libtv",
        "--mock",
        "node",
        "target-node",
        "-p",
        "mock-project",
        "--stdin"
      ]);
      expect(process.exitCode).toBe(1);
      expect(errLogs.join("\n")).toContain("超时");
      expect(pauseSpy).toHaveBeenCalled();
      expect(returnSpy).toHaveBeenCalled();
    } finally {
      if (prevTimeout === undefined) delete process.env.AVW_STDIN_TIMEOUT_MS;
      else process.env.AVW_STDIN_TIMEOUT_MS = prevTimeout;
      if (origIsTTYDesc) Object.defineProperty(process.stdin, "isTTY", origIsTTYDesc);
      else delete (process.stdin as { isTTY?: unknown }).isTTY;
      if (origIterDesc) Object.defineProperty(process.stdin, Symbol.asyncIterator, origIterDesc);
      else delete (process.stdin as { [Symbol.asyncIterator]?: unknown })[Symbol.asyncIterator];
    }
  });

  test("CF1 #2: runNodeGeneration and createNode let caller flat overrides beat stale nodeParams.settings while caller settings wins over flat", async () => {
    let lastGenBody: Record<string, unknown> | undefined;
    let lastBatchBody: Record<string, unknown> | undefined;
    const nodes: Array<{ id: string; name: string; type: string; data?: Record<string, unknown> }> = [];
    const client = {
      batchNodes: async (body: Record<string, unknown>) => {
        lastBatchBody = body;
        const created = ((body.nodes as { create?: Array<Record<string, unknown>> }).create ?? [])[0];
        if (created) {
          nodes.push({
            id: String(created.nodeKey),
            name: String(created.name),
            type: created.type === 3 ? "video" : "image",
            data: JSON.parse(String(created.data)) as Record<string, unknown>
          });
        }
      },
      getProjectDetail: async () => ({ projectUuid: "p1", nodes, edges: [] }),
      listToolSpecs: async () => ({ matches: [{ modelKey: "star-video2", modelName: "Seedance 2.0", modelVendor: "seedance" }] }),
      createGeneration: async (body: Record<string, unknown>) => {
        lastGenBody = body;
        return { taskId: "t-override", nodeId: "v-1", status: 1 };
      },
      getGenerationProgress: async () => [
        { taskId: "t-override", status: 2, taskResult: JSON.stringify({ videos: [{ url: "https://cdn.example/v.mp4" }] }) }
      ]
    } as unknown as LibTvApiClient;

    const backend = new HttpLibTvBackend(client);

    // 1) runNodeGeneration: flat caller overrides must beat stale nodeParams.settings
    await runNodeGeneration(backend, {
      projectUuid: "p1",
      node: {
        nodeKey: "v-1",
        name: "vid-1",
        nodeType: "video",
        data: {
          params: {
            settings: { ratio: "16:9", resolution: "720p", duration: 5, enableSound: "on" }
          }
        }
      },
      modelKey: "star-video2",
      prompt: "demo",
      taskType: "video",
      params: { duration: 10, resolution: "1080p" },
      pollIntervalMs: 5,
      timeoutMs: 1_000
    });
    expect(lastGenBody?.params).toMatchObject({
      ratio: "16:9",
      resolution: "1080p",
      duration: 10,
      enableSound: "on"
    });

    // 2) runNodeGeneration: explicit caller settings still beats caller flat overrides
    await runNodeGeneration(backend, {
      projectUuid: "p1",
      node: {
        nodeKey: "v-1",
        name: "vid-1",
        nodeType: "video",
        data: {
          params: {
            settings: { ratio: "16:9", resolution: "720p", duration: 5, enableSound: "on" }
          }
        }
      },
      modelKey: "star-video2",
      prompt: "demo",
      taskType: "video",
      params: { duration: 10, ratio: "21:9", settings: { ratio: "9:16" } },
      pollIntervalMs: 5,
      timeoutMs: 1_000
    });
    expect(lastGenBody?.params).toMatchObject({
      ratio: "9:16",
      resolution: "720p",
      duration: 10,
      enableSound: "on"
    });

    // 3) buildNodeData via createNode: flat override params beat existing data.params.settings
    await backend.createNode({
      projectUuid: "p1",
      name: "vid-2",
      type: "video",
      data: {
        params: {
          settings: { ratio: "16:9", resolution: "720p", duration: 5, enableSound: "on" }
        }
      },
      params: { duration: 12, resolution: "1080p" }
    });
    const created = ((lastBatchBody?.nodes as { create?: Array<{ data: string }> })?.create ?? [])[0]!;
    const parsedData = JSON.parse(created.data) as { params: { settings: Record<string, unknown> } };
    expect(parsedData.params.settings).toMatchObject({
      ratio: "16:9",
      resolution: "1080p",
      duration: 12,
      enableSound: "on"
    });
  });

  test("CF1 #11: redownloadLibTvOutputs/pullLibTvTargets reject mismatched binding and recordLibtvOutcome blocks symlink batch path", async () => {
    const projectRoot = await createMinimalContentProject({ projectUuid: "canvas-a" });
    await seedState(projectRoot);
    await fs.outputJson(path.join(projectRoot, ".libtv", "project.json"), { projectUuid: "canvas-b" });

    await expect(redownloadLibTvOutputs(projectRoot)).rejects.toThrow(CliUserError);
    await expect(pullLibTvTargets(projectRoot)).rejects.toThrow(CliUserError);

    // Symlinked generation-batches directory must be rejected by recordLibtvOutcome
    const outsideDir = await makeTempDir("avw-libtv-batch-outside-");
    const batchesLink = path.join(projectRoot, "素材记录", "生成批次");
    await fs.ensureDir(path.dirname(batchesLink));
    const linkType = process.platform === "win32" ? "junction" : "dir";
    await fs.symlink(outsideDir, batchesLink, linkType);

    await expect(
      recordLibtvOutcome(projectRoot, {
        identity: { category: "video", objectId: "shot-001", purpose: "视频" },
        displayName: "shot-001 视频",
        prompt: "demo",
        outcome: "no-url",
        model: "star-video2",
        taskId: "t-sym"
      })
    ).rejects.toThrow(CliUserError);
    expect(await fs.readdir(outsideDir)).toEqual([]);
  });
});
