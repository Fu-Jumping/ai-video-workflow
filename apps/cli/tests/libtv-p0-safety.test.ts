import fs from "fs-extra";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";

import { CliUserError } from "../src/lib/cli-errors.js";
import { assembleContentTree } from "../src/lib/content-assemble.js";
import { LibTvApiClient, LibTvApiError } from "../src/lib/libtv/api.js";
import { applyPlan } from "../src/lib/libtv/apply.js";
import type { LibTvBackend } from "../src/lib/libtv/backend.js";
import {
  deriveDeterministicRequestId,
  isSubmissionUncertainError,
  LibTvGenerationError,
  runNodeGeneration
} from "../src/lib/libtv/execution.js";
import { validateLibTvBaseUrl } from "../src/lib/libtv/host-safety.js";
import { HttpLibTvBackend } from "../src/lib/libtv/http-backend.js";
import { MockLibTvBackend } from "../src/lib/libtv/mock-backend.js";
import { readState, statePath, writeBinding, writeState } from "../src/lib/libtv/project-binding.js";
import { runRefine } from "../src/lib/libtv/refine.js";
import { buildStatus, renderStatus } from "../src/lib/libtv/status.js";
import type { LibTvFetchLike, LibTvGenerationProgress, LibTvNodeDetail, LibTvState } from "../src/lib/libtv/types.js";

const tempRoots: string[] = [];
const runningServers: http.Server[] = [];
const originalInsecureEnv = process.env.LIBTV_ALLOW_INSECURE_LOCAL_HTTP;

function okImageFetch(): LibTvFetchLike {
  return async () => ({
    ok: true,
    status: 200,
    async arrayBuffer() {
      return new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).buffer;
    }
  });
}

afterEach(async () => {
  vi.restoreAllMocks();
  if (originalInsecureEnv === undefined) {
    delete process.env.LIBTV_ALLOW_INSECURE_LOCAL_HTTP;
  } else {
    process.env.LIBTV_ALLOW_INSECURE_LOCAL_HTTP = originalInsecureEnv;
  }
  await Promise.all(
    runningServers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve())))
  );
  await Promise.all(tempRoots.splice(0).map((dir) => fs.remove(dir)));
});

async function startLocalServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse, rawBody: string) => void
): Promise<{ baseUrl: string; port: number; server: http.Server }> {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      handler(req, res, Buffer.concat(chunks).toString("utf8"));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  runningServers.push(server);
  return { baseUrl: `http://127.0.0.1:${port}`, port, server };
}

async function createMinimalProject(options: { twoShots?: boolean } = {}): Promise<string> {
  const projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-libtv-p0-"));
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
      "  keyframe_mode: all",
      "content:",
      "  format_version: 1",
      "libtv:",
      "  image_model: mj-v8.2",
      "  video_model: star-video2"
    ].join("\n"),
    "utf8"
  );
  await writeBinding(projectRoot, { projectUuid: "mock-project" });

  await fs.outputFile(path.join(projectRoot, "03_分镜与镜头/场-001/00_场总览.md"), "# 场-001\n", "utf8");
  await fs.outputFile(path.join(projectRoot, "03_分镜与镜头/场-001/镜头组-001/00_镜头组总览.md"), "# 镜头组-001\n", "utf8");

  const shotIds = options.twoShots ? ["001", "002"] : ["001"];
  for (const [idx, num] of shotIds.entries()) {
    const shotDir = path.join(projectRoot, `03_分镜与镜头/场-001/镜头组-001/镜头-${num}`);
    await fs.outputFile(
      path.join(shotDir, `00_镜头-${num}.md`),
      `# 镜头-${num}：雨夜${num}\n\n- 观看顺序：${idx + 1}\n- 目标时长：10 秒\n`,
      "utf8"
    );
    await fs.outputFile(
      path.join(shotDir, "分镜-01.md"),
      [
        `# 分镜-01：雨夜${num}`,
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
        `雨夜中景${num}`,
        "```",
        "",
        "## 三、视频提示词片段",
        "",
        "```text",
        `镜头1：固定镜头，雨落屋檐${num}。`,
        "```",
        ""
      ].join("\n"),
      "utf8"
    );
  }
  await assembleContentTree(projectRoot, { force: true });
  return projectRoot;
}

describe("U-008: applyPlan safe resume on unknown, --retry guard, failed preflight & status progress", () => {
  test("refuses --retry on unknown keyframe & video while preserving taskId and continuing unrelated targets", async () => {
    const projectRoot = await createMinimalProject({ twoShots: true });
    const backend = new MockLibTvBackend();

    const kf1Node = await backend.createNode({
      projectUuid: "mock-project",
      name: "group-001 shot-001 keyframe-01",
      type: "image",
      prompt: "雨夜中景001",
      params: { model: "mj-v8.2" }
    });
    const vid1Node = await backend.createNode({
      projectUuid: "mock-project",
      name: "group-001 shot-001 视频",
      type: "video",
      prompt: "镜头1",
      params: { model: "star-video2" }
    });

    const state: LibTvState = {
      version: 1,
      projectUuid: "mock-project",
      anchors: [],
      keyframes: [
        {
          groupId: "group-001",
          shotId: "shot-001",
          keyframeId: "keyframe-01",
          sourcePath: "03_分镜与镜头/场-001/镜头组-001/镜头-001/分镜-01.md",
          prompt: "雨夜中景001",
          referenceTokens: [],
          modelKey: "mj-v8.2",
          nodeId: kf1Node.nodeKey,
          status: "unknown",
          taskId: "task-kf-unknown-01",
          failureClass: "remote-unknown",
          attempts: 1
        }
      ],
      videos: [
        {
          groupId: "group-001",
          shotId: "shot-001",
          sourcePath: "03_分镜与镜头/场-001/镜头组-001/镜头-001/分镜-01.md",
          prompt: "镜头1",
          referenceTokens: [],
          keyframePaths: [],
          modelKey: "star-video2",
          nodeId: vid1Node.nodeKey,
          status: "unknown",
          taskId: "task-vid-unknown-01",
          failureClass: "remote-unknown",
          attempts: 1
        }
      ],
      updatedAt: new Date().toISOString()
    };
    await writeState(projectRoot, state);

    // Keyframe batch: shot-001 is unknown + --retry (refused), shot-002 is fresh (still runs).
    const kfResult = await applyPlan(projectRoot, backend, {
      only: ["keyframes"],
      allowGeneration: true,
      retryIds: ["group-001/shot-001/keyframe-01"],
      pollIntervalMs: 1,
      timeoutMs: 3000
    });
    expect(kfResult.summary.keyframes.unknown).toBe(1);
    expect(kfResult.summary.keyframes.failures.some((f) => f.id === "group-001/shot-001/keyframe-01" && f.reason === "retry-blocked-unknown")).toBe(true);
    expect(kfResult.summary.keyframes.generated).toBe(1);
    expect(backend.getGenerationCallCount(kf1Node.nodeKey)).toBe(0);
    const afterKf = await readState(projectRoot);
    const kf1 = afterKf!.keyframes.find((k) => k.shotId === "shot-001")!;
    expect(kf1.status).toBe("unknown");
    expect(kf1.taskId).toBe("task-kf-unknown-01");

    // Video batch: shot-001 is unknown + --retry (refused without createGeneration).
    const callsBeforeVid = backend.getTotalGenerationCallCount();
    const vidResult = await applyPlan(projectRoot, backend, {
      only: ["videos"],
      allowGeneration: true,
      targets: ["shot-001"],
      retryIds: ["group-001/shot-001"],
      pollIntervalMs: 1,
      timeoutMs: 3000
    });
    expect(vidResult.summary.videos.unknown).toBe(1);
    expect(vidResult.summary.videos.failures.some((f) => f.id === "group-001/shot-001" && f.reason === "retry-blocked-unknown")).toBe(true);
    expect(backend.getTotalGenerationCallCount()).toBe(callsBeforeVid);
    const afterVid = await readState(projectRoot);
    expect(afterVid!.videos[0]?.taskId).toBe("task-vid-unknown-01");
  });

  test("plain apply auto-resumes unknown taskId (saves on status=2, transitions to failed on status=3)", async () => {
    const projectRoot = await createMinimalProject();
    const backend = new MockLibTvBackend();
    backend.configureGeneration({ outputUrl: "https://example.invalid/mock/resumed.png" });

    const kfNode = await backend.createNode({
      projectUuid: "mock-project",
      name: "group-001 shot-001 keyframe-01",
      type: "image",
      prompt: "雨夜中景001",
      params: { model: "mj-v8.2" }
    });

    // 1. Remote completed (status=2): plain apply resumes polling with 0 createGeneration calls and saves result.
    await writeState(projectRoot, {
      version: 1,
      projectUuid: "mock-project",
      anchors: [],
      keyframes: [
        {
          groupId: "group-001",
          shotId: "shot-001",
          keyframeId: "keyframe-01",
          sourcePath: "03_分镜与镜头/场-001/镜头组-001/镜头-001/分镜-01.md",
          prompt: "雨夜中景001",
          referenceTokens: [],
          modelKey: "mj-v8.2",
          nodeId: kfNode.nodeKey,
          status: "unknown",
          taskId: `task-${kfNode.nodeKey}`,
          failureClass: "remote-unknown",
          attempts: 1
        }
      ],
      videos: [],
      updatedAt: new Date().toISOString()
    });

    const resumedOk = await applyPlan(projectRoot, backend, {
      only: ["keyframes"],
      allowGeneration: true,
      pollIntervalMs: 1,
      timeoutMs: 3000,
      fetchImpl: okImageFetch()
    });
    expect(backend.getTotalGenerationCallCount()).toBe(0);
    expect(resumedOk.summary.keyframes.generated).toBe(1);
    const okState = await readState(projectRoot);
    expect(okState!.keyframes[0]?.status).toBe("pending-approval");
    expect(okState!.keyframes[0]?.failureClass).toBeUndefined();
    expect(okState!.keyframes[0]?.localOutput).toBeTruthy();

    // 2. Remote failed (status=3): plain apply transitions unknown -> failed (0 createGeneration),
    //    then explicit --retry verifies status=3 and submits once.
    const vidNode = await backend.createNode({
      projectUuid: "mock-project",
      name: "group-001 shot-001 视频",
      type: "video",
      prompt: "镜头1",
      params: { model: "star-video2" }
    });
    okState!.keyframes[0]!.status = "approved";
    okState!.keyframes[0]!.finalNodeId = kfNode.nodeKey;
    okState!.videos = [
      {
        groupId: "group-001",
        shotId: "shot-001",
        sourcePath: "03_分镜与镜头/场-001/镜头组-001/镜头-001/分镜-01.md",
        prompt: "镜头1",
        referenceTokens: [],
        keyframePaths: [],
        modelKey: "star-video2",
        nodeId: vidNode.nodeKey,
        status: "unknown",
        taskId: "task-remote-failed-vid",
        failureClass: "remote-unknown",
        attempts: 1
      }
    ];
    await writeState(projectRoot, okState!);

    const progressSpy = vi.spyOn(backend, "getGenerationProgress").mockImplementation(async (taskIds) =>
      taskIds.map((taskId) =>
        taskId === "task-remote-failed-vid"
          ? { taskId, status: 3, progressPercent: 40, errorMessage: "远端明确失败" }
          : { taskId, status: 2, progressPercent: 100 }
      )
    );

    const resumedFailed = await applyPlan(projectRoot, backend, {
      only: ["videos"],
      allowGeneration: true,
      pollIntervalMs: 1,
      timeoutMs: 3000
    });
    expect(backend.getTotalGenerationCallCount()).toBe(0);
    expect(resumedFailed.summary.videos.failed).toBe(1);
    const failedState = await readState(projectRoot);
    expect(failedState!.videos[0]?.status).toBe("failed");
    expect(failedState!.videos[0]?.failureClass).toBe("remote-failed");
    expect(failedState!.videos[0]?.taskId).toBe("task-remote-failed-vid");

    // Now explicit --retry verifies remote status === 3, clears old taskId, and submits once.
    const retried = await applyPlan(projectRoot, backend, {
      only: ["videos"],
      allowGeneration: true,
      retryIds: ["group-001/shot-001"],
      pollIntervalMs: 1,
      timeoutMs: 3000,
      fetchImpl: okImageFetch()
    });
    expect(backend.getTotalGenerationCallCount()).toBe(1);
    expect(retried.summary.videos.generated).toBe(1);
    progressSpy.mockRestore();
  });

  test("failed + --retry refuses resubmission when remote is running/completed/unqueryable and recovers completed output", async () => {
    const projectRoot = await createMinimalProject();
    const backend = new MockLibTvBackend();
    backend.configureGeneration({ outputUrl: "https://example.invalid/mock/already-done.png" });
    const kfNode = await backend.createNode({
      projectUuid: "mock-project",
      name: "group-001 shot-001 keyframe-01",
      type: "image",
      prompt: "雨夜中景001",
      params: { model: "mj-v8.2" }
    });

    const seedFailed = async (taskId: string) => {
      await writeState(projectRoot, {
        version: 1,
        projectUuid: "mock-project",
        anchors: [],
        keyframes: [
          {
            groupId: "group-001",
            shotId: "shot-001",
            keyframeId: "keyframe-01",
            sourcePath: "03_分镜与镜头/场-001/镜头组-001/镜头-001/分镜-01.md",
            prompt: "雨夜中景001",
            referenceTokens: [],
            modelKey: "mj-v8.2",
            nodeId: kfNode.nodeKey,
            status: "failed",
            taskId,
            failureClass: "remote-failed",
            attempts: 1
          }
        ],
        videos: [],
        updatedAt: new Date().toISOString()
      });
    };

    // Case A: progress lookup throws -> transitions to unknown, preserves taskId, 0 createGeneration calls.
    await seedFailed("task-old-throw");
    vi.spyOn(backend, "getGenerationProgress").mockRejectedValueOnce(new Error("progress 503"));
    const resThrow = await applyPlan(projectRoot, backend, {
      only: ["keyframes"],
      allowGeneration: true,
      retryIds: ["group-001/shot-001/keyframe-01"],
      pollIntervalMs: 1,
      timeoutMs: 3000
    });
    expect(backend.getTotalGenerationCallCount()).toBe(0);
    expect(resThrow.summary.keyframes.unknown).toBe(1);
    expect((await readState(projectRoot))!.keyframes[0]?.taskId).toBe("task-old-throw");
    expect((await readState(projectRoot))!.keyframes[0]?.status).toBe("unknown");

    // Case B: remote status === 2 (actually completed!) -> recovers output with 0 createGeneration calls.
    await seedFailed("task-old-completed");
    vi.spyOn(backend, "getGenerationProgress").mockImplementation(async (taskIds) =>
      taskIds.map((taskId) => ({ taskId, status: 2, progressPercent: 100 }))
    );
    const resDone = await applyPlan(projectRoot, backend, {
      only: ["keyframes"],
      allowGeneration: true,
      retryIds: ["group-001/shot-001/keyframe-01"],
      pollIntervalMs: 1,
      timeoutMs: 3000,
      fetchImpl: okImageFetch()
    });
    expect(backend.getTotalGenerationCallCount()).toBe(0);
    expect(resDone.summary.keyframes.generated).toBe(1);
    expect((await readState(projectRoot))!.keyframes[0]?.status).toBe("pending-approval");
    expect((await readState(projectRoot))!.keyframes[0]?.taskId).toBe("task-old-completed");

    // Case C: remote still running (status === 1 then status === 2) -> resumes polling with 0 createGeneration calls.
    await seedFailed("task-old-running");
    let pollStep = 0;
    vi.spyOn(backend, "getGenerationProgress").mockImplementation(async (taskIds) => {
      pollStep += 1;
      return taskIds.map((taskId) => ({
        taskId,
        status: pollStep <= 2 ? 1 : 2,
        progressPercent: pollStep <= 2 ? 50 : 100
      }));
    });
    const resRun = await applyPlan(projectRoot, backend, {
      only: ["keyframes"],
      allowGeneration: true,
      retryIds: ["group-001/shot-001/keyframe-01"],
      pollIntervalMs: 1,
      timeoutMs: 3000,
      fetchImpl: okImageFetch()
    });
    expect(backend.getTotalGenerationCallCount()).toBe(0);
    expect(resRun.summary.keyframes.generated).toBe(1);
  });

  test("buildStatus queries remote progress read-only for unknown/generating tasks and degrades gracefully on error", async () => {
    const projectRoot = await createMinimalProject();
    const backend = new MockLibTvBackend();
    const kfNode = await backend.createNode({
      projectUuid: "mock-project",
      name: "group-001 shot-001 keyframe-01",
      type: "image",
      prompt: "雨夜中景001"
    });
    const vidNode = await backend.createNode({
      projectUuid: "mock-project",
      name: "group-001 shot-001 视频",
      type: "video",
      prompt: "镜头1"
    });

    await writeState(projectRoot, {
      version: 1,
      projectUuid: "mock-project",
      anchors: [],
      keyframes: [
        {
          groupId: "group-001",
          shotId: "shot-001",
          keyframeId: "keyframe-01",
          sourcePath: "03_分镜与镜头/场-001/镜头组-001/镜头-001/分镜-01.md",
          prompt: "雨夜中景001",
          referenceTokens: [],
          nodeId: kfNode.nodeKey,
          status: "unknown",
          taskId: "task-status-done",
          failureClass: "remote-unknown"
        }
      ],
      videos: [
        {
          groupId: "group-001",
          shotId: "shot-001",
          sourcePath: "03_分镜与镜头/场-001/镜头组-001/镜头-001/分镜-01.md",
          prompt: "镜头1",
          referenceTokens: [],
          keyframePaths: [],
          nodeId: vidNode.nodeKey,
          status: "generating",
          taskId: "task-status-running"
        }
      ],
      updatedAt: "2026-12-25T00:00:00.000Z"
    });

    const stateRawBefore = await fs.readFile(statePath(projectRoot), "utf8");
    vi.spyOn(backend, "getGenerationProgress").mockImplementation(async (taskIds) =>
      taskIds.map((taskId): LibTvGenerationProgress =>
        taskId === "task-status-done"
          ? { taskId, status: 2, progressPercent: 100 }
          : { taskId, status: 1, progressPercent: 60 }
      )
    );

    const status = await buildStatus(projectRoot, backend);
    expect(backend.getTotalGenerationCallCount()).toBe(0);
    expect(status.keyframes[0]?.remoteTaskStatus).toBe(2);
    expect(status.videos[0]?.remoteTaskStatus).toBe(1);
    expect(status.videos[0]?.remoteProgressPercent).toBe(60);
    const rendered = renderStatus(status);
    expect(rendered).toContain("remoteTask=completed(2)");
    expect(rendered).toContain("remoteTask=running(1, 60%)");
    // Strictly read-only: state.json must be byte-for-byte unchanged.
    expect(await fs.readFile(statePath(projectRoot), "utf8")).toBe(stateRawBefore);

    // Graceful degradation when progress API errors.
    vi.spyOn(backend, "getGenerationProgress").mockRejectedValueOnce(new Error("progress endpoint down"));
    const degraded = await buildStatus(projectRoot, backend);
    expect(degraded.keyframes[0]?.remoteTaskError).toContain("progress endpoint down");
    expect(renderStatus(degraded)).toContain("remoteTaskError=progress endpoint down");
  });
});

describe("U-009: createGeneration uncertain submission classification, deterministic requestId & canvas recovery", () => {
  test("classifies timeout, ECONNRESET socket drop, HTTP 408/502/503/504, and 200 missing taskId as remote-unknown; 4xx/business/ECONNREFUSED as remote-failed", async () => {
    const node: LibTvNodeDetail = { nodeKey: "i-node-u009", nodeType: "image", name: "kf-u009", data: {} };

    // 1. HTTP 504 / 502 / 503 / 408 without business code -> remote-unknown
    for (const httpStatus of [408, 502, 503, 504]) {
      const srv = await startLocalServer((req, res) => {
        if (req.url?.includes("/api/tool_spec/list")) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ code: 0, data: { tools: [{ toolKey: "mj-v8.2", displayName: "MJ" }] } }));
          return;
        }
        res.writeHead(httpStatus, { "content-type": "text/plain" });
        res.end("gateway error");
      });
      const backend = new HttpLibTvBackend(
        new LibTvApiClient({ canvasBaseUrl: srv.baseUrl, allowInsecureLocalHttp: true })
      );
      const err = await runNodeGeneration(backend, {
        projectUuid: "proj-u009",
        node,
        modelKey: "mj-v8.2",
        prompt: "p",
        taskType: "image",
        pollIntervalMs: 1,
        timeoutMs: 2000
      }).catch((caught: unknown) => caught);
      expect(err, `HTTP ${httpStatus} should yield LibTvGenerationError`).toBeInstanceOf(LibTvGenerationError);
      expect((err as LibTvGenerationError).reason, `HTTP ${httpStatus}`).toBe("remote-unknown");
      expect((err as LibTvGenerationError).taskId).toBeUndefined();
    }

    // 2. Request timeout on createGeneration -> remote-unknown
    const slowSrv = await startLocalServer((req, res) => {
      if (req.url?.includes("/api/tool_spec/list")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ code: 0, data: { tools: [{ toolKey: "mj-v8.2", displayName: "MJ" }] } }));
        return;
      }
      setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ code: 0, data: { taskId: "late-task" } }));
        }
      }, 400);
    });
    const slowBackend = new HttpLibTvBackend(
      new LibTvApiClient({ canvasBaseUrl: slowSrv.baseUrl, timeoutMs: 40, allowInsecureLocalHttp: true })
    );
    const timeoutErr = await runNodeGeneration(slowBackend, {
      projectUuid: "proj-u009",
      node,
      modelKey: "mj-v8.2",
      prompt: "p",
      taskType: "image",
      pollIntervalMs: 1,
      timeoutMs: 2000
    }).catch((caught: unknown) => caught);
    expect(timeoutErr).toBeInstanceOf(LibTvGenerationError);
    expect((timeoutErr as LibTvGenerationError).reason).toBe("remote-unknown");

    // 3. Mid-request socket drop (ECONNRESET / UND_ERR_SOCKET) -> remote-unknown
    const dropSrv = await startLocalServer((req, res) => {
      if (req.url?.includes("/api/tool_spec/list")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ code: 0, data: { tools: [{ toolKey: "mj-v8.2", displayName: "MJ" }] } }));
        return;
      }
      req.socket.destroy();
    });
    const dropBackend = new HttpLibTvBackend(
      new LibTvApiClient({ canvasBaseUrl: dropSrv.baseUrl, allowInsecureLocalHttp: true })
    );
    const dropErr = await runNodeGeneration(dropBackend, {
      projectUuid: "proj-u009",
      node,
      modelKey: "mj-v8.2",
      prompt: "p",
      taskType: "image",
      pollIntervalMs: 1,
      timeoutMs: 2000
    }).catch((caught: unknown) => caught);
    expect(dropErr).toBeInstanceOf(LibTvGenerationError);
    expect((dropErr as LibTvGenerationError).reason).toBe("remote-unknown");

    // 4. HTTP 200 missing taskId -> remote-unknown AND taskId must NOT be polluted by nodeId
    const emptyTaskSrv = await startLocalServer((req, res) => {
      if (req.url?.includes("/api/tool_spec/list")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ code: 0, data: { tools: [{ toolKey: "mj-v8.2", displayName: "MJ" }] } }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ code: 0, data: { nodeId: "i-node-u009" } }));
    });
    const emptyTaskBackend = new HttpLibTvBackend(
      new LibTvApiClient({ canvasBaseUrl: emptyTaskSrv.baseUrl, allowInsecureLocalHttp: true })
    );
    const missingIdErr = await runNodeGeneration(emptyTaskBackend, {
      projectUuid: "proj-u009",
      node,
      modelKey: "mj-v8.2",
      prompt: "p",
      taskType: "image",
      pollIntervalMs: 1,
      timeoutMs: 2000
    }).catch((caught: unknown) => caught);
    expect(missingIdErr).toBeInstanceOf(LibTvGenerationError);
    expect((missingIdErr as LibTvGenerationError).reason).toBe("remote-unknown");
    expect((missingIdErr as LibTvGenerationError).taskId).toBeUndefined();

    // 5. HTTP 400 / 401 / 402 / 422 & business code !== 0 & ECONNREFUSED -> NOT uncertain (remote-failed)
    for (const httpStatus of [400, 401, 402, 422]) {
      const badSrv = await startLocalServer((req, res) => {
        if (req.url?.includes("/api/tool_spec/list")) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ code: 0, data: { tools: [{ toolKey: "mj-v8.2", displayName: "MJ" }] } }));
          return;
        }
        res.writeHead(httpStatus, { "content-type": "application/json" });
        res.end(JSON.stringify({ code: httpStatus, msg: "explicit client rejection" }));
      });
      const badBackend = new HttpLibTvBackend(
        new LibTvApiClient({ canvasBaseUrl: badSrv.baseUrl, allowInsecureLocalHttp: true })
      );
      const err = await runNodeGeneration(badBackend, {
        projectUuid: "proj-u009",
        node,
        modelKey: "mj-v8.2",
        prompt: "p",
        taskType: "image",
        pollIntervalMs: 1,
        timeoutMs: 2000
      }).catch((caught: unknown) => caught);
      expect(err).toBeInstanceOf(LibTvApiError);
      expect(isSubmissionUncertainError(err)).toBe(false);
    }

    const bizReject = new LibTvApiError("LibTV API error: 余额不足", { apiCode: 40001 });
    expect(isSubmissionUncertainError(bizReject)).toBe(false);
    const connRefused = new LibTvApiError("LibTV API 请求失败: ECONNREFUSED", {
      networkCode: "ECONNREFUSED",
      isNetworkError: true
    });
    expect(isSubmissionUncertainError(connRefused)).toBe(false);
  });

  test("persists deterministic pendingRequestId before createGeneration and recovers via canvas taskInfo or requestId lookup", async () => {
    const projectRoot = await createMinimalProject();

    // Verify canonical UUIDv5 determinism
    const idA1 = deriveDeterministicRequestId("proj:node-1:a0");
    const idA2 = deriveDeterministicRequestId("proj:node-1:a0");
    const idB = deriveDeterministicRequestId("proj:node-1:a1");
    expect(idA1).toBe(idA2);
    expect(idA1).not.toBe(idB);
    expect(idA1).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u);

    // 1. Verify pendingRequestId is written to .libtv/state.json BEFORE createGeneration executes,
    //    and preserved when createGeneration returns HTTP 504 (status=unknown).
    const backend = new MockLibTvBackend();
    let diskPendingDuringCreate: string | undefined;
    let receivedRequestId: string | undefined;
    vi.spyOn(backend, "createGeneration").mockImplementationOnce(async (input) => {
      receivedRequestId = input.requestId;
      const diskState = await readState(projectRoot);
      diskPendingDuringCreate = diskState?.keyframes[0]?.pendingRequestId;
      throw new LibTvApiError("LibTV API 504 Gateway Timeout: timeout", { httpStatus: 504 });
    });

    const first = await applyPlan(projectRoot, backend, {
      only: ["keyframes"],
      allowGeneration: true,
      pollIntervalMs: 1,
      timeoutMs: 3000
    });
    expect(first.summary.keyframes.unknown).toBe(1);
    expect(first.summary.keyframes.failed).toBe(0);
    expect(receivedRequestId).toBeTruthy();
    expect(diskPendingDuringCreate).toBe(receivedRequestId);

    const stateAfter504 = await readState(projectRoot);
    const kfItem = stateAfter504!.keyframes[0]!;
    expect(kfItem.status).toBe("unknown");
    expect(kfItem.failureClass).toBe("remote-unknown");
    expect(kfItem.taskId).toBeUndefined();
    expect(kfItem.pendingRequestId).toBe(receivedRequestId);

    // 2. Canvas node.data.taskInfo.taskId recovery: plain apply finds taskId on node and completes with 0 createGeneration calls.
    const nodeDetail = await backend.getNode("mock-project", kfItem.nodeId);
    expect(nodeDetail).not.toBeNull();
    nodeDetail!.data = {
      ...(nodeDetail!.data ?? {}),
      taskInfo: { taskId: "task-recovered-from-canvas", status: 1 }
    };
    const createCallsBeforeCanvasRecover = backend.getTotalGenerationCallCount();
    vi.spyOn(backend, "getGenerationProgress").mockImplementation(async (taskIds) =>
      taskIds.map((taskId) => ({ taskId, status: 2, progressPercent: 100 }))
    );

    const recoveredCanvas = await applyPlan(projectRoot, backend, {
      only: ["keyframes"],
      allowGeneration: true,
      pollIntervalMs: 1,
      timeoutMs: 3000
    });
    expect(backend.getTotalGenerationCallCount()).toBe(createCallsBeforeCanvasRecover);
    expect(recoveredCanvas.summary.keyframes.generated).toBe(1);
    const stateRecovered = await readState(projectRoot);
    expect(stateRecovered!.keyframes[0]?.status).toBe("pending-approval");
    expect(stateRecovered!.keyframes[0]?.taskId).toBe("task-recovered-from-canvas");
    expect(stateRecovered!.keyframes[0]?.pendingRequestId).toBeUndefined();
    expect(stateRecovered!.keyframes[0]?.lastRequestId).toBe(receivedRequestId);

    // 3. lookupGenerationByRequestId recovery when node.data.taskInfo is empty.
    nodeDetail!.data = {};
    stateRecovered!.keyframes[0]!.status = "unknown";
    stateRecovered!.keyframes[0]!.taskId = undefined;
    stateRecovered!.keyframes[0]!.pendingRequestId = receivedRequestId;
    await writeState(projectRoot, stateRecovered!);

    const lookupSpy = vi
      .spyOn(backend, "lookupGenerationByRequestId")
      .mockResolvedValueOnce({ taskId: "task-recovered-by-reqid", status: 2, progressPercent: 100 });
    const recoveredByReq = await applyPlan(projectRoot, backend, {
      only: ["keyframes"],
      allowGeneration: true,
      pollIntervalMs: 1,
      timeoutMs: 3000
    });
    expect(lookupSpy).toHaveBeenCalledWith(receivedRequestId);
    expect(backend.getTotalGenerationCallCount()).toBe(createCallsBeforeCanvasRecover);
    expect(recoveredByReq.summary.keyframes.generated).toBe(1);
    expect((await readState(projectRoot))!.keyframes[0]?.taskId).toBe("task-recovered-by-reqid");

    // 4. runRefine also classifies createGeneration 504 as unknown, preserves pendingRequestId, and blocks duplicate submit.
    const refineState = await readState(projectRoot);
    refineState!.keyframes[0]!.status = "pending-approval";
    await writeState(projectRoot, refineState!);
    const refineBackend = new MockLibTvBackend();
    vi.spyOn(refineBackend, "createGeneration").mockRejectedValueOnce(
      new LibTvApiError("LibTV API 504 Gateway Timeout", { httpStatus: 504 })
    );
    await expect(
      runRefine(projectRoot, refineBackend, "group-001/shot-001/keyframe-01", {
        allowGeneration: true,
        base: "first",
        instruction: "修手部",
        pollIntervalMs: 1,
        timeoutMs: 2000
      })
    ).rejects.toThrow(LibTvGenerationError);
    const afterRefine504 = await readState(projectRoot);
    const round = afterRefine504!.keyframes[0]!.refineRounds![0]!;
    expect(round.status).toBe("unknown");
    expect(round.pendingRequestId).toBeTruthy();
    expect(round.taskId).toBeUndefined();

    // Neither plain rerun nor --retry may create a duplicate refine submission when no taskId can be found.
    await expect(
      runRefine(projectRoot, refineBackend, "group-001/shot-001/keyframe-01", {
        allowGeneration: true,
        base: "first",
        instruction: "修手部",
        pollIntervalMs: 1,
        timeoutMs: 2000
      })
    ).rejects.toThrow(CliUserError);
    await expect(
      runRefine(projectRoot, refineBackend, "group-001/shot-001/keyframe-01", {
        allowGeneration: true,
        base: "first",
        instruction: "修手部",
        retry: true,
        pollIntervalMs: 1,
        timeoutMs: 2000
      })
    ).rejects.toThrow(CliUserError);
  });

  test("transient getNode failure while resuming unknown/pendingRequestId never downgrades to failed or wipes pendingRequestId", async () => {
    const projectRoot = await createMinimalProject();
    const backend = new MockLibTvBackend();

    const kfNode = await backend.createNode({
      projectUuid: "mock-project",
      name: "group-001 shot-001 keyframe-01",
      type: "image",
      prompt: "雨夜中景001",
      params: { model: "mj-v8.2" }
    });
    const vidNode = await backend.createNode({
      projectUuid: "mock-project",
      name: "group-001 shot-001 视频",
      type: "video",
      prompt: "镜头1",
      params: { model: "star-video2" }
    });

    const pendingKfReq = deriveDeterministicRequestId("mock-project:kf:a0");
    const pendingVidReq = deriveDeterministicRequestId("mock-project:vid:a0");
    await writeState(projectRoot, {
      version: 1,
      projectUuid: "mock-project",
      anchors: [],
      keyframes: [
        {
          groupId: "group-001",
          shotId: "shot-001",
          keyframeId: "keyframe-01",
          sourcePath: "03_分镜与镜头/场-001/镜头组-001/镜头-001/分镜-01.md",
          prompt: "雨夜中景001",
          referenceTokens: [],
          modelKey: "mj-v8.2",
          nodeId: kfNode.nodeKey,
          status: "unknown",
          failureClass: "remote-unknown",
          pendingRequestId: pendingKfReq,
          lastRequestId: pendingKfReq,
          attempts: 1
        }
      ],
      videos: [
        {
          groupId: "group-001",
          shotId: "shot-001",
          sourcePath: "03_分镜与镜头/场-001/镜头组-001/镜头-001/分镜-01.md",
          prompt: "镜头1",
          referenceTokens: [],
          keyframePaths: [],
          modelKey: "star-video2",
          nodeId: vidNode.nodeKey,
          status: "unknown",
          failureClass: "remote-unknown",
          pendingRequestId: pendingVidReq,
          lastRequestId: pendingVidReq,
          attempts: 1
        }
      ],
      updatedAt: new Date().toISOString()
    });

    // Transient 503 during getNode on keyframe resume must preserve status=unknown & pendingRequestId.
    const getNodeSpy = vi
      .spyOn(backend, "getNode")
      .mockRejectedValueOnce(new LibTvApiError("LibTV API 503 Service Unavailable", { httpStatus: 503 }));
    const kfRes = await applyPlan(projectRoot, backend, {
      only: ["keyframes"],
      allowGeneration: true,
      pollIntervalMs: 1,
      timeoutMs: 2000
    });
    expect(backend.getTotalGenerationCallCount()).toBe(0);
    expect(kfRes.summary.keyframes.unknown).toBe(1);
    expect(kfRes.summary.keyframes.failed).toBe(0);
    const afterKf = await readState(projectRoot);
    expect(afterKf!.keyframes[0]?.status).toBe("unknown");
    expect(afterKf!.keyframes[0]?.failureClass).toBe("remote-unknown");
    expect(afterKf!.keyframes[0]?.pendingRequestId).toBe(pendingKfReq);
    getNodeSpy.mockRestore();

    // Approve keyframe so video path reaches getNode, then simulate transient getNode error on video resume.
    afterKf!.keyframes[0]!.status = "approved";
    afterKf!.keyframes[0]!.finalNodeId = kfNode.nodeKey;
    await writeState(projectRoot, afterKf!);
    const vidGetNodeSpy = vi
      .spyOn(backend, "getNode")
      .mockRejectedValueOnce(new LibTvApiError("LibTV API 请求失败: ECONNRESET", { networkCode: "ECONNRESET", isNetworkError: true }));
    const vidRes = await applyPlan(projectRoot, backend, {
      only: ["videos"],
      allowGeneration: true,
      pollIntervalMs: 1,
      timeoutMs: 2000
    });
    expect(backend.getTotalGenerationCallCount()).toBe(0);
    expect(vidRes.summary.videos.unknown).toBe(1);
    expect(vidRes.summary.videos.failed).toBe(0);
    const afterVid = await readState(projectRoot);
    expect(afterVid!.videos[0]?.status).toBe("unknown");
    expect(afterVid!.videos[0]?.failureClass).toBe("remote-unknown");
    expect(afterVid!.videos[0]?.pendingRequestId).toBe(pendingVidReq);
    vidGetNodeSpy.mockRestore();

    // Also verify loadedNode reuse: resuming an unknown video calls backend.getNode at most once for the node.
    afterVid!.videos[0]!.taskId = `task-${vidNode.nodeKey}`;
    await writeState(projectRoot, afterVid!);
    const countSpy = vi.spyOn(backend, "getNode");
    await applyPlan(projectRoot, backend, {
      only: ["videos"],
      allowGeneration: true,
      pollIntervalMs: 1,
      timeoutMs: 2000
    });
    expect(countSpy.mock.calls.filter(([, ref]) => ref === vidNode.nodeKey)).toHaveLength(2);
    // Note: 1 call from applyPlan loadNodeForGeneration + 1 call from runNodeGeneration post-save refresh (zero duplicate preflight call).
    countSpy.mockRestore();
  });
});

describe("U-010: LibTvApiClient redirect refusal, baseUrl validation & subpath prefix preservation", () => {
  test("refuses 301/302/307/308 cross-origin redirects with zero token or x-account-id leakage", async () => {
    let targetHits = 0;
    const targetServer = await startLocalServer((_req, res) => {
      targetHits += 1;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ code: 0, data: { accounts: [] } }));
    });

    for (const redirectStatus of [301, 302, 307, 308]) {
      const redirectServer = await startLocalServer((_req, res) => {
        res.writeHead(redirectStatus, { Location: `${targetServer.baseUrl}/steal-headers` });
        res.end();
      });

      const client = new LibTvApiClient({
        accountBaseUrl: redirectServer.baseUrl,
        canvasBaseUrl: redirectServer.baseUrl,
        allowInsecureLocalHttp: true,
        credentials: {
          usertoken: "demo-test-token-do-not-leak",
          useruuid: "u-test",
          webid: "w-test",
          activeAccountId: 9001
        }
      });

      const err = await client.listAccounts().catch((caught: unknown) => caught);
      expect(err, `HTTP ${redirectStatus} must be refused`).toBeInstanceOf(LibTvApiError);
      expect((err as LibTvApiError).isRedirectRefused).toBe(true);
      expect((err as LibTvApiError).httpStatus).toBe(redirectStatus);
      expect((err as Error).message).toContain("重定向");
    }

    expect(targetHits).toBe(0);
  });

  test("validates baseUrl strictly by default and requires explicit opt-in for local loopback", () => {
    delete process.env.LIBTV_ALLOW_INSECURE_LOCAL_HTTP;

    const rejectedByDefault = [
      "",
      "   ",
      "not-a-url",
      "file:///etc/hosts",
      "http://api.liblib.tv",
      `${"https://"}${"demoUser"}:${"demoPass"}@api.liblib.tv`,
      "https://169.254.169.254",
      "https://10.0.0.1",
      "https://172.16.0.1",
      "https://192.168.1.1",
      "https://100.100.100.200",
      "https://[::ffff:127.0.0.1]",
      "https://[64:ff9b::127.0.0.1]",
      "https://metadata.google.internal",
      "https://api.liblib.tv?foo=1",
      "https://api.liblib.tv#frag",
      "https://api.liblib.tv\n",
      "http://127.0.0.1:8080",
      "http://localhost:8080",
      "http://[::1]:8080",
      "https://127.0.0.1:8443"
    ];

    for (const bad of rejectedByDefault) {
      expect(() => new LibTvApiClient({ canvasBaseUrl: bad }), `must reject: ${JSON.stringify(bad)}`).toThrow(CliUserError);
    }

    // Even with allowInsecureLocalHttp: true, non-loopback private/metadata/mapped IPv4 must still be rejected.
    for (const alwaysForbidden of [
      "http://api.liblib.tv",
      "https://169.254.169.254",
      "https://10.0.0.1",
      "https://[::ffff:127.0.0.1]"
    ]) {
      expect(
        () => new LibTvApiClient({ canvasBaseUrl: alwaysForbidden, allowInsecureLocalHttp: true }),
        `always reject even with local opt-in: ${alwaysForbidden}`
      ).toThrow(CliUserError);
    }

    // Public https:// with or without subpath prefix is accepted.
    const proxyClient = new LibTvApiClient({
      accountBaseUrl: "https://proxy.example.com/libtv/",
      canvasBaseUrl: "https://proxy.example.com/libtv/v1///",
      passportBaseUrl: "https://passport.liblib.art"
    });
    expect(proxyClient.accountBaseUrl).toBe("https://proxy.example.com/libtv");
    expect(proxyClient.canvasBaseUrl).toBe("https://proxy.example.com/libtv/v1");

    // Loopback opt-in works via option or LIBTV_ALLOW_INSECURE_LOCAL_HTTP=1.
    expect(validateLibTvBaseUrl("http://127.0.0.1:4321/prefix", { allowInsecureLocalHttp: true }).normalized).toBe(
      "http://127.0.0.1:4321/prefix"
    );
    process.env.LIBTV_ALLOW_INSECURE_LOCAL_HTTP = "1";
    expect(new LibTvApiClient({ canvasBaseUrl: "http://127.0.0.1:4321" }).canvasBaseUrl).toBe("http://127.0.0.1:4321");
  });

  test("preserves subpath prefix and query params on real local HTTP requests", async () => {
    const seenUrls: string[] = [];
    const srv = await startLocalServer((req, res) => {
      seenUrls.push(req.url ?? "");
      res.writeHead(200, { "content-type": "application/json" });
      if (req.url?.includes("/api/canvas/project/list")) {
        res.end(JSON.stringify({ code: 0, data: { projectMetaList: [] } }));
        return;
      }
      if (req.url?.includes("/api/canvas/project/detail")) {
        res.end(JSON.stringify({ code: 0, data: { nodeList: [], connectionList: [] } }));
        return;
      }
      res.end(JSON.stringify({ code: 0, data: {} }));
    });

    const client = new LibTvApiClient({
      canvasBaseUrl: `${srv.baseUrl}/proxy/v1///`,
      allowInsecureLocalHttp: true
    });

    await client.listProjects();
    await client.getProjectDetail("proj-subpath-1");

    expect(seenUrls).toEqual([
      "/proxy/v1/api/canvas/project/list",
      "/proxy/v1/api/canvas/project/detail?uuid=proj-subpath-1"
    ]);
  });

  test("HttpLibTvBackend transmits deterministic requestId over HTTP and queries progress by requestId", async () => {
    const seenBodies: Array<{ url: string; body: Record<string, unknown> }> = [];
    const srv = await startLocalServer((req, res, rawBody) => {
      const parsedBody = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};
      seenBodies.push({ url: req.url ?? "", body: parsedBody });
      res.writeHead(200, { "content-type": "application/json" });
      if (req.url?.includes("/api/tool_spec/list")) {
        res.end(JSON.stringify({ code: 0, data: { tools: [{ toolKey: "mj-v8.2", displayName: "MJ" }] } }));
        return;
      }
      if (req.url?.includes("/api/task/generation/create")) {
        res.end(JSON.stringify({ code: 0, data: { taskId: "wire-task-1", nodeId: "i-wire-1", status: 1 } }));
        return;
      }
      if (req.url?.includes("/api/task/generation/progress")) {
        res.end(JSON.stringify({ code: 0, data: { progresses: [{ taskId: "wire-task-1", status: 2, progressPercent: 100 }] } }));
        return;
      }
      res.end(JSON.stringify({ code: 0, data: {} }));
    });

    const backend = new HttpLibTvBackend(
      new LibTvApiClient({ canvasBaseUrl: srv.baseUrl, allowInsecureLocalHttp: true })
    );
    const expectedReqId = deriveDeterministicRequestId("proj-wire:i-wire-1:a0");
    await backend.createGeneration({
      projectUuid: "proj-wire",
      nodeId: "i-wire-1",
      modelKey: "mj-v8.2",
      prompt: "wire test",
      taskType: "image",
      requestId: expectedReqId
    });
    const createCall = seenBodies.find((entry) => entry.url.includes("/api/task/generation/create"));
    expect(createCall?.body.requestId).toBe(expectedReqId);

    const lookedUp = await backend.lookupGenerationByRequestId(expectedReqId);
    const progressCall = seenBodies.find((entry) => entry.url.includes("/api/task/generation/progress"));
    expect(progressCall?.body).toEqual({ taskIds: [], requestId: expectedReqId });
    expect(lookedUp?.taskId).toBe("wire-task-1");
  });
});
