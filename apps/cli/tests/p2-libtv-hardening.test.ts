import { spawnSync } from "node:child_process";
import fs from "fs-extra";
import os from "node:os";
import path from "node:path";
import { Command } from "commander";
import { afterEach, describe, expect, test, vi } from "vitest";
import { CliUserError } from "../src/lib/cli-errors.js";
import { applyPlan, renderApplySummary } from "../src/lib/libtv/apply.js";
import { buildKeyframeRefs, buildVideoRefs } from "../src/lib/libtv/assets.js";
import type { LibTvBackend } from "../src/lib/libtv/backend.js";
import {
  assertSafeProjectMediaOutputDir,
  inferExtensionFromHeadAndType,
  isNonMediaContentType,
  looksLikeNonMediaTextPayload,
  redactUrlForLog,
  saveNodeOutput,
  saveUrlOutput
} from "../src/lib/libtv/download.js";
import { HttpLibTvBackend } from "../src/lib/libtv/http-backend.js";
import { LibTvApiClient } from "../src/lib/libtv/api.js";
import { MockLibTvBackend } from "../src/lib/libtv/mock-backend.js";
import { findMissingOrderTokens, verifyLibtvOrder } from "../src/lib/libtv/order.js";
import {
  findBestAnchorByToken,
  readState,
  writeBinding,
  writeState
} from "../src/lib/libtv/project-binding.js";
import { findImageTarget, recordReview } from "../src/lib/libtv/refine.js";
import { registerLibTvCommands } from "../src/lib/libtv/register.js";
import { buildLibTvMediaLocations, keyframeMediaIdentity } from "../src/lib/libtv/media-bridge.js";
import { buildStatus } from "../src/lib/libtv/status.js";
import { verifyLibtvProject } from "../src/lib/libtv/verify.js";
import type { LibTvFetchLike, LibTvState } from "../src/lib/libtv/types.js";
import { mediaRecordPath } from "../src/lib/media-records.js";

const PNG_MAGIC = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52
]);
const MP4_MAGIC = Buffer.from([
  0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70,
  0x6d, 0x70, 0x34, 0x32, 0x00, 0x00, 0x00, 0x00
]);

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.restoreAllMocks();
  process.exitCode = undefined;
  await Promise.all(tempDirs.splice(0).map((dir) => fs.remove(dir).catch(() => undefined)));
});

interface MinimalProjectOptions {
  projectUuid?: string;
  keyframeCount?: number;
  keyframePrompt?: string;
  videoPrompt?: string;
  extraAnchors?: string[];
  withAnchorFiles?: boolean;
}

async function createMinimalLibTvProject(options: MinimalProjectOptions = {}): Promise<string> {
  const root = await makeTempDir("avw-p2-libtv-");
  const projectUuid = options.projectUuid ?? "mock-project";
  const keyframeCount = options.keyframeCount ?? 1;
  const kfPrompt = options.keyframePrompt ?? "参考 @主角三视图 绘制近景画面";
  const vidPrompt = options.videoPrompt ?? "参考 @主角三视图 缓慢推镜";
  const extraAnchors = options.extraAnchors ?? [];

  await fs.writeFile(
    path.join(root, "project.config.yaml"),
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
      "  video_model: star-video2",
      "  concurrency: 1",
      ""
    ].join("\n"),
    "utf8"
  );
  await writeBinding(root, { projectUuid });

  // 主角色设定
  const charDir = path.join(root, "02_世界设定", "角色", "主角");
  await fs.ensureDir(charDir);
  await fs.writeFile(
    path.join(charDir, "00_主角.md"),
    [
      "# 主角",
      "",
      "- ID：chr-000000000000000000000001",
      "- 主角色：是",
      "- 三视图引用：@主角三视图（[主角三视图.png](./主角三视图.png)）",
      ""
    ].join("\n"),
    "utf8"
  );
  if (options.withAnchorFiles !== false) {
    await fs.writeFile(path.join(charDir, "主角三视图.png"), PNG_MAGIC);
  }

  for (const [idx, name] of extraAnchors.entries()) {
    const dir = path.join(root, "02_世界设定", "角色", name);
    await fs.ensureDir(dir);
    await fs.writeFile(
      path.join(dir, `00_${name}.md`),
      [
        `# ${name}`,
        "",
        `- ID：chr-00000000000000000000000${idx + 2}`,
        "- 主角色：是",
        `- 三视图引用：@${name}三视图（[${name}三视图.png](./${name}三视图.png)）`,
        ""
      ].join("\n"),
      "utf8"
    );
    if (options.withAnchorFiles !== false) {
      await fs.writeFile(path.join(dir, `${name}三视图.png`), PNG_MAGIC);
    }
  }

  // Step 3 镜头与分镜（规范 content-tree-v1 结构）
  const sceneDir = path.join(root, "03_分镜与镜头", "场-001");
  const groupDir = path.join(sceneDir, "镜头组-001");
  const shotDir = path.join(groupDir, "镜头-001");
  await fs.ensureDir(shotDir);
  await fs.writeFile(path.join(sceneDir, "00_场总览.md"), "# 场-001\n", "utf8");
  await fs.writeFile(path.join(groupDir, "00_镜头组总览.md"), "# 镜头组-001\n", "utf8");
  await fs.writeFile(
    path.join(shotDir, "00_镜头-001.md"),
    ["# 镜头-001：开场", "", "- 观看顺序：1", "- 目标时长：10 秒", ""].join("\n"),
    "utf8"
  );
  const kfBlocks: string[] = [];
  for (let i = 1; i <= keyframeCount; i += 1) {
    const label = String(i).padStart(2, "0");
    kfBlocks.push(
      `#### 关键帧 ${label}`,
      "",
      "- 对应分镜：分镜 1",
      `- 关键时刻：动作 ${label}`,
      "",
      "```text",
      kfPrompt,
      "```",
      ""
    );
  }
  await fs.writeFile(
    path.join(shotDir, "分镜-01.md"),
    [
      "# 分镜-01：开场",
      "",
      "## 一、本段正文（画面与动作）",
      "",
      "- **景别**：中景",
      "",
      ...(keyframeCount > 0 ? ["## 二、关键帧", "", ...kfBlocks] : []),
      "## 三、视频提示词片段",
      "",
      "```text",
      vidPrompt,
      "```",
      ""
    ].join("\n"),
    "utf8"
  );
  return root;
}

describe("U-130: download.ts streaming, signed-URL redaction, non-media & 0-byte rejection, magic-byte ext", () => {
  test("redacts query strings and tokens in HTTP and timeout errors", async () => {
    expect(
      redactUrlForLog("https://cdn.example.com/path/img.png?Signature=TOP_SECRET&token=abc#frag")
    ).toBe("https://cdn.example.com/path/img.png");

    const outDir = await makeTempDir("avw-u130-redact-");
    const signedUrl = "https://cdn.example.com/media/clip.png?Signature=SECRET_SIG_123&token=SECRET_TOK_999";

    const errRes = await saveUrlOutput(signedUrl, {
      outputDir: outDir,
      fileNameBase: "shot-1",
      fetchImpl: async () => ({ ok: false, status: 500, statusText: "Internal Error", arrayBuffer: async () => new ArrayBuffer(0) })
    });
    expect(errRes.status).toBe("failed");
    if (errRes.status === "failed") {
      expect(errRes.error).toContain("https://cdn.example.com/media/clip.png");
      expect(errRes.error).not.toContain("SECRET_SIG_123");
      expect(errRes.error).not.toContain("SECRET_TOK_999");
    }

    const timeoutRes = await saveUrlOutput(signedUrl, {
      outputDir: outDir,
      fileNameBase: "shot-2",
      timeoutMs: 20,
      fetchImpl: (async (_url: string) => new Promise(() => undefined)) as unknown as LibTvFetchLike
    });
    expect(timeoutRes.status).toBe("failed");
    if (timeoutRes.status === "failed") {
      expect(timeoutRes.error).toContain("https://cdn.example.com/media/clip.png");
      expect(timeoutRes.error).not.toContain("SECRET_SIG_123");
    }
    expect((await fs.readdir(outDir)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  test("rejects 0-byte, non-media Content-Type, and HTML/XML/JSON fake-200 bodies while keeping synthetic binary stubs", async () => {
    expect(isNonMediaContentType("text/html; charset=utf-8")).toBe(true);
    expect(isNonMediaContentType("application/json")).toBe(true);
    expect(isNonMediaContentType("application/xml")).toBe(true);
    expect(isNonMediaContentType("image/png")).toBe(false);
    expect(looksLikeNonMediaTextPayload(Buffer.from([1, 2, 3, 4]))).toBe(false);
    expect(looksLikeNonMediaTextPayload(Buffer.from("<!DOCTYPE html><html><body>Denied</body></html>"))).toBe(true);
    expect(looksLikeNonMediaTextPayload(Buffer.from('{"code":403,"message":"AccessDenied"}'))).toBe(true);
    expect(looksLikeNonMediaTextPayload(Buffer.from('<?xml version="1.0"?><Error><Code>Expired</Code></Error>'))).toBe(true);

    const outDir = await makeTempDir("avw-u130-validate-");

    // 0-byte body
    const zeroRes = await saveUrlOutput("https://cdn.example.com/empty.png", {
      outputDir: outDir,
      fileNameBase: "zero",
      fetchImpl: async () => ({ ok: true, status: 200, arrayBuffer: async () => new ArrayBuffer(0) })
    });
    expect(zeroRes.status).toBe("failed");

    // Non-media Content-Type header
    const ctRes = await saveUrlOutput("https://cdn.example.com/page.png", {
      outputDir: outDir,
      fileNameBase: "html-ct",
      fetchImpl: (async () => ({
        ok: true,
        status: 200,
        headers: new Headers({ "content-type": "text/html; charset=utf-8" }),
        arrayBuffer: async () => PNG_MAGIC.buffer.slice(PNG_MAGIC.byteOffset, PNG_MAGIC.byteOffset + PNG_MAGIC.byteLength)
      })) as unknown as LibTvFetchLike
    });
    expect(ctRes.status).toBe("failed");

    // Fake-200 JSON error body without Content-Type
    const jsonBytes = Buffer.from('{"code":403,"message":"denied"}', "utf8");
    const jsonRes = await saveUrlOutput("https://cdn.example.com/err.png", {
      outputDir: outDir,
      fileNameBase: "json-body",
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        arrayBuffer: async () => jsonBytes.buffer.slice(jsonBytes.byteOffset, jsonBytes.byteOffset + jsonBytes.byteLength)
      })
    });
    expect(jsonRes.status).toBe("failed");

    // No leftover files or .tmp files from rejected downloads
    expect(await fs.readdir(outDir)).toEqual([]);

    // Synthetic tiny binary stub [1, 2, 3, 4] remains accepted for mock test compatibility
    const stubRes = await saveUrlOutput("https://cdn.example.com/stub.png", {
      outputDir: outDir,
      fileNameBase: "stub",
      fetchImpl: async () => ({ ok: true, status: 200, arrayBuffer: async () => new Uint8Array([1, 2, 3, 4]).buffer })
    });
    expect(stubRes.status).toBe("saved");
  });

  test("infers extension from magic bytes or Content-Type when URL path has no extension, and streams bounded chunks", async () => {
    expect(inferExtensionFromHeadAndType(PNG_MAGIC)).toBe(".png");
    expect(inferExtensionFromHeadAndType(MP4_MAGIC)).toBe(".mp4");
    expect(inferExtensionFromHeadAndType(Buffer.from([0x01, 0x02]), "image/webp; charset=binary")).toBe(".webp");

    const outDir = await makeTempDir("avw-u130-ext-");
    const pngRes = await saveUrlOutput("https://cdn.example.com/objects/abc123?sig=xyz", {
      outputDir: outDir,
      fileNameBase: "no-ext-png",
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        arrayBuffer: async () => PNG_MAGIC.buffer.slice(PNG_MAGIC.byteOffset, PNG_MAGIC.byteOffset + PNG_MAGIC.byteLength)
      })
    });
    expect(pngRes.status).toBe("saved");
    if (pngRes.status === "saved") {
      expect(path.basename(pngRes.path)).toBe("no-ext-png.png");
    }

    const mp4Res = await saveUrlOutput("https://cdn.example.com/objects/vid999", {
      outputDir: outDir,
      fileNameBase: "no-ext-mp4",
      fetchImpl: (async () => ({
        ok: true,
        status: 200,
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(MP4_MAGIC.subarray(0, 8));
            controller.enqueue(MP4_MAGIC.subarray(8));
            controller.close();
          }
        }),
        arrayBuffer: async () => new ArrayBuffer(0)
      })) as unknown as LibTvFetchLike
    });
    expect(mp4Res.status).toBe("saved");
    if (mp4Res.status === "saved") {
      expect(path.basename(mp4Res.path)).toBe("no-ext-mp4.mp4");
    }

    // Streaming overflow cleans up .tmp cleanly
    const overflow = await saveUrlOutput("https://cdn.example.com/objects/huge.mp4", {
      outputDir: outDir,
      fileNameBase: "too-big",
      maxBytes: 100,
      fetchImpl: (async () => ({
        ok: true,
        status: 200,
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array(60));
            controller.enqueue(new Uint8Array(60));
            controller.close();
          }
        }),
        arrayBuffer: async () => new ArrayBuffer(0)
      })) as unknown as LibTvFetchLike
    });
    expect(overflow.status).toBe("failed");
    expect((await fs.readdir(outDir)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });
});

describe("U-131: Anchor stale empty-nodeId replacement, in-memory dedup & fileSha256 refresh", () => {
  test("replaces stale empty-nodeId anchor in memory & on disk in same apply run and refreshes on fileSha256 change", async () => {
    const projectRoot = await createMinimalLibTvProject();
    const anchorPath = path.join(projectRoot, "02_世界设定", "角色", "主角", "主角三视图.png");

    // Seed stale empty-nodeId record
    const staleState: LibTvState = {
      version: 1,
      projectUuid: "mock-project",
      anchors: [
        {
          token: "@主角三视图",
          name: "主角",
          kind: "character-triview",
          localPath: anchorPath,
          nodeId: "",
          fileSha256: "stale-hash",
          uploadedAt: "2026-01-01T00:00:00.000Z"
        }
      ],
      keyframes: [],
      videos: [],
      updatedAt: "2026-01-01T00:00:00.000Z"
    };
    await writeState(projectRoot, staleState);

    const backend = new MockLibTvBackend();
    const first = await applyPlan(projectRoot, backend, {
      only: ["anchors", "keyframes"],
      allowGeneration: true,
      pollIntervalMs: 1,
      timeoutMs: 5000
    });

    // Exactly 1 anchor entry in memory and on disk with valid nodeId
    const anchorsAfter = first.state.anchors.filter((a) => a.token === "@主角三视图");
    expect(anchorsAfter).toHaveLength(1);
    const uploadedAnchorNodeId = anchorsAfter[0]!.nodeId;
    expect(uploadedAnchorNodeId).toBeTruthy();

    // Keyframe created in the SAME apply run must link to the newly uploaded anchor nodeId!
    const detail = await backend.getProjectDetail("mock-project");
    const kfNode = detail.nodes.find((n) => n.name === "group-001 shot-001 keyframe-01");
    expect(kfNode).toBeDefined();
    expect(detail.edges.some((e) => e.source === uploadedAnchorNodeId && e.target === kfNode!.id)).toBe(true);

    // Modify local anchor file -> fileSha256 changes -> re-running anchors auto re-uploads & notices downstream
    const updatedBytes = Buffer.concat([PNG_MAGIC, Buffer.from([0xde, 0xad, 0xbe, 0xef])]);
    await fs.writeFile(anchorPath, updatedBytes);

    const refreshed = await applyPlan(projectRoot, backend, { only: ["anchors"] });
    const refreshedAnchor = refreshed.state.anchors.find((a) => a.token === "@主角三视图");
    expect(refreshedAnchor).toBeDefined();
    expect(refreshedAnchor!.nodeId).not.toBe(uploadedAnchorNodeId);
    expect(refreshedAnchor!.fileSha256).not.toBe(anchorsAfter[0]!.fileSha256);
    expect(refreshed.actions.some((line) => line.includes("锚点本地文件已变更，重新上传"))).toBe(true);
    expect(refreshed.actions.some((line) => line.includes("下游已有") && line.includes("基于旧锚点生成"))).toBe(true);
  });

  test("findBestAnchorByToken and findImageTarget skip stale empty-nodeId entries", () => {
    const anchors: LibTvState["anchors"] = [
      {
        token: "@主角三视图",
        name: "主角",
        kind: "character-triview",
        nodeId: "",
        fileSha256: "old",
        uploadedAt: "2026-01-01T00:00:00.000Z"
      },
      {
        token: "@主角三视图",
        name: "主角",
        kind: "character-triview",
        nodeId: "i-valid-anchor",
        fileSha256: "new",
        uploadedAt: "2026-01-02T00:00:00.000Z"
      }
    ];
    expect(findBestAnchorByToken(anchors, "@主角三视图")?.nodeId).toBe("i-valid-anchor");
    const target = findImageTarget(
      { version: 1, projectUuid: "p", anchors, keyframes: [], videos: [], updatedAt: "" },
      "@主角三视图"
    );
    expect(target?.kind === "anchor" && target.item.nodeId).toBe("i-valid-anchor");
  });
});

describe("U-132: regenerate workflow, all-planned-keyframes gate, retry reference/prompt sync", () => {
  test("review --decision regenerate triggers new generation and clears reviewDecision", async () => {
    const projectRoot = await createMinimalLibTvProject();
    const backend = new MockLibTvBackend();
    await applyPlan(projectRoot, backend, { only: ["anchors"] });
    const first = await applyPlan(projectRoot, backend, {
      only: ["keyframes"],
      allowGeneration: true,
      pollIntervalMs: 1,
      timeoutMs: 5000
    });
    const kfNodeId = first.state.keyframes[0]!.nodeId;
    const callsAfterFirst = backend.getGenerationCallCount(kfNodeId);
    expect(callsAfterFirst).toBe(1);

    await recordReview(projectRoot, "group-001/shot-001/keyframe-01", {
      decision: "regenerate",
      feedback: "更换光线"
    });

    const regen = await applyPlan(projectRoot, backend, {
      only: ["keyframes"],
      allowGeneration: true,
      pollIntervalMs: 1,
      timeoutMs: 5000
    });
    expect(regen.summary.keyframes.generated).toBe(1);
    expect(backend.getGenerationCallCount(kfNodeId)).toBe(callsAfterFirst + 1);
    const updated = (await readState(projectRoot, { strict: true }))!.keyframes[0]!;
    expect(updated.status).toBe("pending-approval");
    expect(updated.reviewDecision).toBeUndefined();
    expect(updated.finalNodeId).toBeUndefined();
  });

  test("requires ALL planned keyframes of a shot to be approved before video generation", async () => {
    const projectRoot = await createMinimalLibTvProject({ keyframeCount: 2 });
    const backend = new MockLibTvBackend();
    await applyPlan(projectRoot, backend, { only: ["anchors"] });
    await applyPlan(projectRoot, backend, {
      only: ["keyframes"],
      allowGeneration: true,
      pollIntervalMs: 1,
      timeoutMs: 5000
    });

    // Approve ONLY keyframe-01, leave keyframe-02 pending-approval
    await recordReview(projectRoot, "group-001/shot-001/keyframe-01", { decision: "direct" });

    const partial = await applyPlan(projectRoot, backend, {
      only: ["videos"],
      allowGeneration: true,
      pollIntervalMs: 1,
      timeoutMs: 5000
    });
    expect(partial.summary.videos.generated).toBe(0);
    expect(partial.summary.videos.skipped).toBe(1);
    expect(partial.actions.some((line) => line.includes("关键帧未通过人工审核") && line.includes("keyframe-02"))).toBe(true);

    // Approve keyframe-02 too -> video proceeds
    await recordReview(projectRoot, "group-001/shot-001/keyframe-02", { decision: "direct" });
    const ready = await applyPlan(projectRoot, backend, {
      only: ["videos"],
      allowGeneration: true,
      pollIntervalMs: 1,
      timeoutMs: 5000
    });
    expect(ready.summary.videos.generated).toBe(1);
  });

  test("syncs updated reference edges and prompt via updateNode on failed --retry while preserving group edge", async () => {
    const projectRoot = await createMinimalLibTvProject({ extraAnchors: ["配角"] });
    const backend = new MockLibTvBackend();
    await applyPlan(projectRoot, backend, { only: ["anchors"] });
    const initialState = (await readState(projectRoot, { strict: true }))!;
    const mainAnchorId = initialState.anchors.find((a) => a.token === "@主角三视图")!.nodeId;
    const extraAnchorId = initialState.anchors.find((a) => a.token === "@配角三视图")!.nodeId;

    backend.configureGeneration({
      failNodeKeys: ["group-001 shot-001 keyframe-01"],
      failAfterPolls: 1
    });
    const failed = await applyPlan(projectRoot, backend, {
      only: ["keyframes"],
      allowGeneration: true,
      pollIntervalMs: 1,
      timeoutMs: 5000
    });
    expect(failed.summary.keyframes.failed).toBe(1);
    const kfNodeId = failed.state.keyframes[0]!.nodeId;

    // Change storyboard prompt to reference @配角三视图 first, then @主角三视图
    const sbPath = path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "镜头-001", "分镜-01.md");
    await fs.writeFile(
      sbPath,
      [
        "# 分镜-01：开场",
        "",
        "## 一、本段正文（画面与动作）",
        "",
        "- **景别**：全景",
        "",
        "## 二、关键帧",
        "",
        "#### 关键帧 01",
        "",
        "- 对应分镜：分镜 1",
        "- 关键时刻：重绘全景",
        "",
        "```text",
        "参考 @配角三视图 与 @主角三视图 重绘全景",
        "```",
        "",
        "## 三、视频提示词片段",
        "",
        "```text",
        "参考 @配角三视图 与 @主角三视图 推镜",
        "```",
        ""
      ].join("\n"),
      "utf8"
    );

    const updateSpy = vi.spyOn(backend, "updateNode");
    backend.configureGeneration({});
    const retried = await applyPlan(projectRoot, backend, {
      only: ["keyframes"],
      allowGeneration: true,
      retryIds: ["group-001/shot-001/keyframe-01"],
      pollIntervalMs: 1,
      timeoutMs: 5000
    });
    expect(retried.summary.keyframes.generated).toBe(1);
    expect(updateSpy).toHaveBeenCalledTimes(1);

    const detail = await backend.getProjectDetail("mock-project");
    const groupNode = detail.nodes.find((n) => n.type === "group" && n.name === "group-001");
    expect(groupNode).toBeDefined();
    // Group membership edge preserved!
    expect(detail.edges.some((e) => e.source === groupNode!.id && e.target === kfNodeId)).toBe(true);
    // Updated reference edges & exact order synced!
    const refEdges = detail.edges
      .filter((e) => e.target === kfNodeId && e.source !== groupNode!.id)
      .map((e) => e.source);
    expect(refEdges).toEqual([extraAnchorId, mainAnchorId]);
    const refreshedNode = await backend.getNode("mock-project", kfNodeId);
    expect((refreshedNode?.data?.params as Record<string, unknown>)?.prompt).toContain("重绘全景");
    expect((refreshedNode?.data?.params as Record<string, unknown>)?.imageListOrder).toEqual([extraAnchorId, mainAnchorId]);
  });

  test("HttpLibTvBackend.updateNode with exact left preserves group edge and updates imageListOrder", async () => {
    const batchBodies: Array<Record<string, unknown>> = [];
    const fakeClient = {
      getProjectDetail: async () => ({
        projectUuid: "p-http",
        nodes: [
          { id: "grp-1", name: "group-001", type: "group", data: {} },
          { id: "anc-1", name: "主角三视图", type: "image", data: {} },
          { id: "anc-2", name: "配角三视图", type: "image", data: {} },
          {
            id: "kf-1",
            name: "group-001 shot-001 keyframe-01",
            type: "image",
            data: { params: { prompt: "old", modeType: "image2image", imageListOrder: ["anc-1"] } }
          }
        ],
        edges: [
          { id: "edge-grp", source: "grp-1", target: "kf-1" },
          { id: "edge-anc-1", source: "anc-1", target: "kf-1" }
        ]
      }),
      batchNodes: async (body: Record<string, unknown>) => {
        batchBodies.push(body);
        return {};
      }
    } as unknown as LibTvApiClient;

    const httpBackend = new HttpLibTvBackend(fakeClient);
    await httpBackend.updateNode({
      projectUuid: "p-http",
      nodeKey: "kf-1",
      prompt: "new prompt",
      left: ["anc-2", "anc-1"],
      leftUrls: { "anc-2": "https://cdn.example.com/2.png", "anc-1": "https://cdn.example.com/1.png" }
    });

    expect(batchBodies).toHaveLength(1);
    const body = batchBodies[0] as {
      nodes: { update: Array<{ data: string }> };
      connections: { create?: Array<{ source: string; target: string }>; delete?: Array<{ connectionId: string }> };
    };
    const parsedData = JSON.parse(body.nodes.update[0]!.data) as { params: { imageListOrder: string[]; prompt: string } };
    expect(parsedData.params.imageListOrder).toEqual(["anc-2", "anc-1"]);
    expect(parsedData.params.prompt).toBe("new prompt");
    expect(body.connections.create?.map((c) => c.source)).toEqual(["anc-2"]);
    // Must NOT delete grp-1 or retained anc-1
    expect(body.connections.delete).toBeUndefined();
  });
});

describe("U-133: verify.ts, status.ts, order.ts contract parity", () => {
  test("detects cross-canvas mismatch, refine/regenerate decision, partial keyframe approval, and missing remote finalNodeId", async () => {
    const projectRoot = await createMinimalLibTvProject({ keyframeCount: 2 });
    const backend = new MockLibTvBackend();

    // Cross-canvas state mismatch
    await writeState(projectRoot, {
      version: 1,
      projectUuid: "other-canvas",
      anchors: [],
      keyframes: [],
      videos: [],
      updatedAt: new Date().toISOString()
    });
    const mismatchIssues = await verifyLibtvProject(projectRoot);
    expect(mismatchIssues.some((i) => i.code === "state-binding-mismatch")).toBe(true);
    await expect(buildStatus(projectRoot, backend)).rejects.toThrow(CliUserError);

    // Same canvas: 1-of-2 approved + missing finalNodeId on remote
    await writeState(projectRoot, {
      version: 1,
      projectUuid: "mock-project",
      anchors: [
        {
          token: "@主角三视图",
          name: "主角",
          kind: "character-triview",
          nodeId: "anc-base",
          finalNodeId: "anc-final-deleted",
          fileSha256: "h",
          uploadedAt: new Date().toISOString()
        }
      ],
      keyframes: [
        {
          groupId: "group-001",
          shotId: "shot-001",
          keyframeId: "keyframe-01",
          sourcePath: "x",
          prompt: "p",
          referenceTokens: [],
          nodeId: "kf-1-base",
          finalNodeId: "kf-1-final-deleted",
          status: "final_approved"
        },
        {
          groupId: "group-001",
          shotId: "shot-001",
          keyframeId: "keyframe-02",
          sourcePath: "x",
          prompt: "p",
          referenceTokens: [],
          nodeId: "kf-2-base",
          status: "approved",
          reviewDecision: "refine"
        }
      ],
      videos: [],
      updatedAt: new Date().toISOString()
    });

    const remoteBackend = {
      getProjectDetail: async () => ({
        projectUuid: "mock-project",
        nodes: [
          { id: "anc-base", name: "主角三视图", type: "image", data: {} },
          { id: "kf-1-base", name: "group-001 shot-001 keyframe-01", type: "image", data: {} },
          { id: "kf-2-base", name: "group-001 shot-001 keyframe-02", type: "image", data: {} }
        ],
        edges: []
      }),
      getGenerationProgress: async () => []
    } as unknown as LibTvBackend;

    const issues = await verifyLibtvProject(projectRoot, remoteBackend);
    expect(issues.some((i) => i.code === "keyframe-not-approved" && i.message.includes("keyframe-02"))).toBe(true);
    expect(issues.some((i) => i.code === "remote-anchor-final-missing")).toBe(true);
    expect(issues.some((i) => i.code === "remote-keyframe-final-missing")).toBe(true);
  });

  test("order.ts rejects variant substring false-match, allows 0-ref nodes, checks placeholder kind & duplicate node names", async () => {
    // Exact variant matching: no bidirectional substring false matches
    expect(findMissingOrderTokens(["@主角三视图_雨衣版"], ["主角三视图"])).toEqual(["主角三视图雨衣版"]);
    expect(findMissingOrderTokens(["@主角三视图"], ["主角三视图_雨衣版"])).toEqual(["主角三视图"]);
    expect(findMissingOrderTokens(["镜头-001 关键帧 01"], ["group-001 shot-001 keyframe-01"])).toEqual([]);
    expect(findMissingOrderTokens(["镜头-001 关键帧 01"], ["group-001 shot-001 keyframe-01 精修 R2"])).toEqual([]);
    expect(findMissingOrderTokens(["镜头-001 关键帧 01"], ["group-001 shot-001 keyframe-010"])).toEqual(["shot001keyframe01"]);

    // 0-ref text2image / text2video node with 0 placeholders passes without imageListOrder
    const zeroRefRoot = await createMinimalLibTvProject({
      keyframeCount: 0,
      videoPrompt: "山谷晨雾缓慢流动"
    });
    const zeroRefBackend = {
      getProjectDetail: async () => ({
        projectUuid: "mock-project",
        nodes: [
          {
            id: "v-zero",
            name: "group-001 shot-001 视频",
            type: "video",
            data: { params: { modeType: "text2video", prompt: "山谷晨雾缓慢流动" } }
          }
        ],
        edges: []
      })
    } as unknown as LibTvBackend;
    expect(await verifyLibtvOrder(zeroRefRoot, zeroRefBackend)).toEqual([]);

    // Placeholder kind mismatch & duplicate canvas node names
    const kindRoot = await createMinimalLibTvProject();
    const badOrderBackend = {
      getProjectDetail: async () => ({
        projectUuid: "mock-project",
        nodes: [
          { id: "n-anc", name: "主角三视图", type: "image", data: {} },
          { id: "n-kf-dup-1", name: "group-001 shot-001 keyframe-01", type: "image", data: { params: { imageListOrder: ["n-anc"] } } },
          { id: "n-kf-dup-2", name: "group-001 shot-001 keyframe-01", type: "image", data: { params: { imageListOrder: ["n-anc"] } } },
          {
            id: "n-vid",
            name: "group-001 shot-001 视频",
            type: "video",
            data: {
              params: {
                modeType: "mixed2video",
                mixedListOrder: ["n-anc", "n-kf-dup-1"],
                prompt: "使用 {{Image 1}} 与 {{Mixed 2}}"
              }
            }
          }
        ],
        edges: []
      })
    } as unknown as LibTvBackend;

    const orderIssues = await verifyLibtvOrder(kindRoot, badOrderBackend);
    expect(orderIssues.some((i) => i.code === "duplicate-canvas-node-name")).toBe(true);
    expect(orderIssues.some((i) => i.code === "order-placeholder-kind-mismatch")).toBe(true);
  });
});

describe("U-134: examples/libtv/run-asset-pipeline.sh hygiene & syntax", () => {
  test("uses LF-only, safe array CLI invocation, SCRIPT_DIR resolution, and consistent --mock mode", async () => {
    const repoRoot = path.resolve(__dirname, "..", "..", "..");
    const shPath = path.join(repoRoot, "examples", "libtv", "run-asset-pipeline.sh");
    const rawBuf = await fs.readFile(shPath);
    expect(rawBuf.includes(0x0d)).toBe(false);
    const text = rawBuf.toString("utf8");
    expect(text).not.toContain('CLI="node ');
    expect(text).not.toContain('"$CLI"');
    expect(text).toContain("BASH_SOURCE[0]");
    expect(text).toContain('"${CLI[@]}"');
    expect(text).toContain("MODE_ARGS");

    const gitattributes = await fs.readFile(path.join(repoRoot, ".gitattributes"), "utf8");
    expect(gitattributes).toMatch(/^\*\.sh\s+text\s+eol=lf/mu);

    // Find a genuinely working bash binary (avoid Windows System32 WSL stub when no distro is installed)
    const bashCandidates: string[] = [];
    if (process.platform === "win32") {
      const gitExec = spawnSync("git", ["--exec-path"], { encoding: "utf8" });
      if (!gitExec.error && gitExec.status === 0 && gitExec.stdout.trim()) {
        const gitRoot = path.resolve(gitExec.stdout.trim(), "..", "..", "..");
        bashCandidates.push(path.join(gitRoot, "bin", "bash.exe"), path.join(gitRoot, "usr", "bin", "bash.exe"));
      }
    }
    bashCandidates.push("bash");
    const workingBash = bashCandidates.find((candidate) => {
      const probe = spawnSync(candidate, ["-c", "exit 0"], { encoding: "utf8" });
      return !probe.error && probe.status === 0;
    });
    if (workingBash) {
      const bashCheck = spawnSync(workingBash, ["-n", shPath], { encoding: "utf8" });
      expect(bashCheck.status).toBe(0);
    }
  });
});

describe("U-135: placeholder filtering, entity-ref stripping, manualPrompt video tokens, empty-prompt guard", () => {
  test("filters placeholder prompts, strips [@name](ref:id), syncs video manualPrompt tokens, and blocks empty prompts in applyPlan", async () => {
    const projectRoot = await createMinimalLibTvProject({
      extraAnchors: ["配角"],
      keyframePrompt: "（本段关键帧提示词尚未写）",
      videoPrompt: "参考 [@主角三视图](ref:chr-001) 缓慢推镜"
    });

    const keyframes = await buildKeyframeRefs(projectRoot);
    expect(keyframes[0]!.prompt).toBe("");
    const verifyIssues = await verifyLibtvProject(projectRoot);
    expect(verifyIssues.some((i) => i.code === "missing-keyframe-prompt")).toBe(true);

    const videos = await buildVideoRefs(projectRoot);
    expect(videos[0]!.prompt).toContain("参考 @主角三视图 缓慢推镜");
    expect(videos[0]!.prompt).not.toContain("(ref:");
    expect(videos[0]!.referenceTokens).toContain("@主角三视图");

    // Empty prompt blocked before spending generation credits
    const backend = new MockLibTvBackend();
    await applyPlan(projectRoot, backend, { only: ["anchors"] });
    const blocked = await applyPlan(projectRoot, backend, {
      only: ["keyframes"],
      allowGeneration: true,
      pollIntervalMs: 1,
      timeoutMs: 5000
    });
    expect(blocked.summary.keyframes.failed).toBe(1);
    expect(blocked.summary.keyframes.failures[0]?.reason).toBe("prompt-missing");
    expect(backend.getTotalGenerationCallCount()).toBe(0);

    // Video manualPrompt override updates BOTH referenceTokens and orderTokens and strips (ref:...)
    await fs.ensureDir(path.join(projectRoot, ".cranefilm"));
    await fs.writeJson(path.join(projectRoot, ".cranefilm", "shot-overrides.json"), {
      version: 1,
      shots: {
        "shot-001": {
          video: {
            manualPrompt: "改为仅参考 [@配角三视图](ref:chr-002) 推进镜头"
          }
        }
      }
    });
    const manualVideos = await buildVideoRefs(projectRoot);
    expect(manualVideos[0]!.prompt).toBe("改为仅参考 @配角三视图 推进镜头");
    expect(manualVideos[0]!.referenceTokens).toEqual(["@配角三视图"]);
    expect(manualVideos[0]!.orderTokens?.[0]).toBe("@配角三视图");
    expect(manualVideos[0]!.orderTokens?.includes("@主角三视图")).toBe(false);
  });
});

describe("U-136: non-zero exit code on local-save-failed & Junction-safe interior symlink check", () => {
  test("libtv apply sets exitCode=1 and reports redownload hint when remote generation succeeds but download fails", async () => {
    const projectRoot = await createMinimalLibTvProject();
    // Force post-gen resolveLibtvMediaTarget failure by placing a directory at the media record path
    const locations = await buildLibTvMediaLocations(projectRoot);
    const badRecordPath = path.join(
      projectRoot,
      mediaRecordPath(keyframeMediaIdentity("shot-001", "keyframe-01", locations))
    );
    await fs.ensureDir(badRecordPath);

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
      "--poll-interval",
      "1",
      "--timeout",
      "1000"
    ]);
    expect(process.exitCode).toBe(1);
    const out = logs.join("\n");
    expect(out).toContain("下载失败 1");
    expect(out).toContain("libtv redownload");

    // Verify renderApplySummary includes downloadFailed count
    const summaryText = renderApplySummary({
      actions: [],
      state: (await readState(projectRoot, { strict: true }))!,
      summary: {
        dryRun: false,
        allowGeneration: true,
        keyframes: { total: 1, skipped: 0, generated: 1, failed: 0, unknown: 0, downloadFailed: 1, failures: [] },
        videos: { total: 0, skipped: 0, generated: 0, failed: 0, unknown: 0, downloadFailed: 0, failures: [] }
      }
    });
    expect(summaryText).toContain("下载失败 1");
    expect(summaryText).toContain("cranefilm libtv redownload");
  });

  test("blocks symlinked intermediate directory inside projectRoot while allowing Junction-backed projectRoot", async () => {
    const realProjectRoot = await makeTempDir("avw-u136-real-");
    const outsideDir = await makeTempDir("avw-u136-outside-");
    const safeInsideDir = path.join(realProjectRoot, "04_关键帧生成", "场-001");
    await fs.ensureDir(safeInsideDir);

    // 1) Intermediate symlink escaping projectRoot MUST be rejected
    const escapedParent = path.join(realProjectRoot, "04_关键帧生成", "逃逸目录");
    let linkCreated = false;
    try {
      await fs.symlink(outsideDir, escapedParent, process.platform === "win32" ? "junction" : "dir");
      linkCreated = true;
    } catch {
      // skip symlink test if OS denies privilege
    }
    if (linkCreated) {
      const escapedOutputDir = path.join(escapedParent, "nested");
      await expect(assertSafeProjectMediaOutputDir(realProjectRoot, escapedOutputDir)).rejects.toThrow();
      const dlRes = await saveUrlOutput("https://cdn.example.com/clip.png", {
        projectRoot: realProjectRoot,
        outputDir: escapedOutputDir,
        fileNameBase: "escaped",
        fetchImpl: async () => ({
          ok: true,
          status: 200,
          arrayBuffer: async () => PNG_MAGIC.buffer.slice(PNG_MAGIC.byteOffset, PNG_MAGIC.byteOffset + PNG_MAGIC.byteLength)
        })
      });
      expect(dlRes.status).toBe("failed");
      expect(await fs.readdir(outsideDir)).toEqual([]);
    }

    // 2) Windows Strategy B Junction as projectRoot itself MUST still succeed for clean interior outputDir
    if (process.platform === "win32") {
      const junctionHolder = await makeTempDir("avw-u136-junc-");
      const junctionRoot = path.join(junctionHolder, "project-junction");
      let junctionCreated = false;
      try {
        await fs.symlink(realProjectRoot, junctionRoot, "junction");
        junctionCreated = true;
      } catch {
        // ignore if junction creation fails
      }
      if (junctionCreated) {
        const dlOk = await saveUrlOutput("https://cdn.example.com/clip.png", {
          projectRoot: junctionRoot,
          outputDir: path.join(junctionRoot, "04_关键帧生成", "场-001"),
          fileNameBase: "junction-ok",
          fetchImpl: async () => ({
            ok: true,
            status: 200,
            arrayBuffer: async () => PNG_MAGIC.buffer.slice(PNG_MAGIC.byteOffset, PNG_MAGIC.byteOffset + PNG_MAGIC.byteLength)
          })
        });
        expect(dlOk.status).toBe("saved");
        if (dlOk.status === "saved") {
          expect(await fs.pathExists(dlOk.path)).toBe(true);
        }
      }
    }
  });
});
