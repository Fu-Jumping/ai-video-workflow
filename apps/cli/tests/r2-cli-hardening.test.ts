import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import fs from "fs-extra";
import { afterEach, describe, expect, it, vi } from "vitest";

import { checkContentConsistency } from "../src/lib/content-assemble.js";
import { parseSingleFileShot, safeShortTitle } from "../src/lib/content-tree.js";
import { deviationScopeMatches, readDeviations, setShotMode } from "../src/lib/deviations.js";
import { checkProjectFreshness } from "../src/lib/doctor.js";
import { createProject } from "../src/lib/init.js";
import { HttpLibTvBackend, resolveLocalLibtvBinaryPath } from "../src/lib/libtv/http-backend.js";
import { referenceMediaIdentity } from "../src/lib/libtv/media-bridge.js";
import { buildNormalizedParams, findImageModel, validateModelSettings } from "../src/lib/libtv/model-catalog.js";
import { estimateGenerationCredits } from "../src/lib/libtv/model-pricing.js";
import { verifyLibtvOrder } from "../src/lib/libtv/order.js";
import { recordReview, resolveRefineBase, runRefine } from "../src/lib/libtv/refine.js";
import { buildStatus, renderStatus } from "../src/lib/libtv/status.js";
import { filterLibTvPlanByTargets, parseLibTvTargets } from "../src/lib/libtv/targets.js";
import { buildMcpContext } from "../src/lib/mcp/context.js";
import { ingestMediaFiles } from "../src/lib/media-ingest.js";
import {
  allocateMediaTarget,
  markShotVideoProgress,
  mediaRecordPath,
  parseMediaIdentityKey,
  parseMediaRecord,
  readMediaRecord,
  renderMediaRecord,
  writeMediaRecord,
  type MediaRecord
} from "../src/lib/media-records.js";
import { packRootExists, resolvePackRoot, resolveRepoRoot } from "../src/lib/paths.js";
import { setLibtvTargetOverride } from "../src/lib/project-config.js";
import { extractDeclaredTokenFileLinks } from "../src/lib/reference-assets.js";
import { initOrReadReviewBaseline } from "../src/lib/review-queue.js";
import { verifySettingIds } from "../src/lib/setting-models.js";
import { syncProject } from "../src/lib/sync.js";
import { parseYaml, stringifyYaml } from "../src/lib/yaml.js";
import type { LibTvApiClient } from "../src/lib/libtv/api.js";
import type { LibTvBackend } from "../src/lib/libtv/backend.js";
import type { LibTvPlan, LibTvProjectDetailResult, LibTvState } from "../src/lib/libtv/types.js";

const PNG_HEADER = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from("r2-test-png-payload")
]);

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.remove(dir).catch(() => undefined);
  }
});

function createMockCanvasClient() {
  const detail: LibTvProjectDetailResult = {
    projectUuid: "proj-1",
    nodes: [],
    edges: []
  };
  const batchCalls: Array<Record<string, unknown>> = [];

  const client = {
    getProjectDetail: vi.fn(async () => ({
      ...detail,
      nodes: detail.nodes.map((node) => ({ ...node, data: structuredClone(node.data ?? {}) })),
      edges: detail.edges.map((edge) => ({ ...edge }))
    })),
    batchNodes: vi.fn(async (body: Record<string, unknown>) => {
      batchCalls.push(structuredClone(body));
      const nodesOp = (body.nodes ?? {}) as {
        create?: Array<Record<string, unknown>>;
        update?: Array<Record<string, unknown>>;
        delete?: Array<Record<string, unknown>>;
      };
      const connsOp = (body.connections ?? {}) as {
        create?: Array<{ connectionId: string; source: string; target: string; sourceHandle?: string; targetHandle?: string }>;
        delete?: Array<{ connectionId: string; source: string; target: string }>;
      };
      const typeFromNum = (num: unknown): string =>
        num === 2 ? "image" : num === 3 ? "video" : num === 5 ? "group" : "text";
      for (const rec of nodesOp.create ?? []) {
        const pos = (rec.position ?? {}) as { positionX?: string; positionY?: string };
        detail.nodes.push({
          id: String(rec.nodeKey),
          name: String(rec.name),
          type: typeFromNum(rec.type),
          position: { x: Number(pos.positionX ?? 0), y: Number(pos.positionY ?? 0) },
          data: typeof rec.data === "string" ? (JSON.parse(rec.data) as Record<string, unknown>) : {}
        });
      }
      for (const rec of nodesOp.update ?? []) {
        const idx = detail.nodes.findIndex((node) => node.id === String(rec.nodeKey));
        if (idx >= 0) {
          detail.nodes[idx] = {
            ...detail.nodes[idx]!,
            name: String(rec.name),
            data: typeof rec.data === "string" ? (JSON.parse(rec.data) as Record<string, unknown>) : {}
          };
        }
      }
      for (const rec of nodesOp.delete ?? []) {
        detail.nodes = detail.nodes.filter((node) => node.id !== String(rec.nodeKey));
      }
      for (const edge of connsOp.create ?? []) {
        detail.edges.push({
          id: edge.connectionId,
          source: edge.source,
          target: edge.target,
          sourceHandle: edge.sourceHandle,
          targetHandle: edge.targetHandle
        });
      }
      for (const edge of connsOp.delete ?? []) {
        detail.edges = detail.edges.filter((item) => item.id !== edge.connectionId);
      }
      return {};
    })
  };

  return {
    detail,
    batchCalls,
    client: client as unknown as LibTvApiClient
  };
}

describe("Round 2 CLI Core hardening", () => {
  it("P0-1: saveGenerationResult preserves node.data.params and reference orders", async () => {
    const { detail, client } = createMockCanvasClient();
    const backend = new HttpLibTvBackend(client);
    const originalParams = {
      prompt: "保持 {{Mixed 1}} 与 {{Mixed 2}}",
      model: "kling-v3-omni",
      modeType: "mixed2video",
      count: 2,
      settings: { ratio: "9:16", resolution: "1080p", duration: 8, enableSound: "on" },
      advancedSettings: { search_enabled: 0 },
      imageList: [
        { nodeId: "anchor-1", url: "https://example.invalid/a.png" },
        { nodeId: "kf-1", url: "https://example.invalid/k.png" }
      ],
      imageListOrder: ["anchor-1", "kf-1"],
      mixedListOrder: ["anchor-1", "kf-1"]
    };
    detail.nodes.push({
      id: "video-1",
      name: "group-001 shot-001 视频",
      type: "video",
      position: { x: 10, y: 20 },
      data: { type: "video", name: "group-001 shot-001 视频", params: originalParams }
    });

    const updated = await backend.saveGenerationResult({
      projectUuid: "proj-1",
      node: {
        nodeKey: "video-1",
        nodeType: "video",
        name: "group-001 shot-001 视频",
        data: { type: "video", name: "group-001 shot-001 视频", params: originalParams }
      },
      progress: {
        taskId: "task-123",
        status: 2,
        progressPercent: 100,
        taskResult: JSON.stringify({ videos: [{ url: "https://example.invalid/out.mp4" }] })
      }
    });

    const savedParams = updated.data?.params as Record<string, unknown>;
    expect(savedParams.prompt).toBe(originalParams.prompt);
    expect(savedParams.model).toBe("kling-v3-omni");
    expect(savedParams.count).toBe(2);
    expect(savedParams.settings).toEqual(originalParams.settings);
    expect(savedParams.imageList).toEqual(originalParams.imageList);
    expect(savedParams.imageListOrder).toEqual(["anchor-1", "kf-1"]);
    expect(savedParams.mixedListOrder).toEqual(["anchor-1", "kf-1"]);
    expect(updated.data?.url).toEqual(["https://example.invalid/out.mp4"]);
  });

  it("P0-2: updateNode only removes edges attached to target node and preserves order & leftUrls precedence", async () => {
    const { detail, client } = createMockCanvasClient();
    const backend = new HttpLibTvBackend(client);
    detail.nodes.push({
      id: "video-1",
      name: "v1",
      type: "video",
      position: { x: 0, y: 0 },
      data: {
        params: {
          prompt: "test",
          modeType: "mixed2video",
          imageList: [
            { nodeId: "anchor-1", url: "https://example.invalid/old-a.png" },
            { nodeId: "kf-1", url: "https://example.invalid/old-k.png" }
          ],
          imageListOrder: ["anchor-1", "kf-1"],
          mixedListOrder: ["anchor-1", "kf-1"]
        }
      }
    });
    detail.edges.push(
      { id: "e-remove", source: "anchor-1", target: "video-1" },
      { id: "e-keep-other", source: "anchor-1", target: "video-2" },
      { id: "e-keep-group", source: "group-1", target: "anchor-1" },
      { id: "e-keep-kf", source: "kf-1", target: "video-1" }
    );

    const updated = await backend.updateNode({
      projectUuid: "proj-1",
      nodeKey: "video-1",
      leftRemove: ["anchor-1"],
      leftAdd: ["kf-2"],
      leftUrls: {
        "kf-1": "https://example.invalid/new-k1.png",
        "kf-2": "https://example.invalid/new-k2.png"
      }
    });

    const keptIds = detail.edges.filter((edge) => edge.id.startsWith("e-")).map((edge) => edge.id).sort();
    expect(keptIds).toEqual(["e-keep-group", "e-keep-kf", "e-keep-other"]);
    expect(detail.edges.some((edge) => edge.source === "kf-2" && edge.target === "video-1")).toBe(true);
    const params = updated.data?.params as Record<string, unknown>;
    expect(params.imageListOrder).toEqual(["kf-1", "kf-2"]);
    expect(params.mixedListOrder).toEqual(["kf-1", "kf-2"]);
    expect(params.imageList).toEqual([
      { nodeId: "kf-1", url: "https://example.invalid/new-k1.png" },
      { nodeId: "kf-2", url: "https://example.invalid/new-k2.png" }
    ]);

    // Removing the last remaining references clears imageList/imageListOrder/mixedListOrder to []
    // and prefers non-empty mixedListOrder over imageListOrder for video nodes.
    detail.nodes.push({
      id: "video-2",
      name: "v2",
      type: "video",
      position: { x: 0, y: 0 },
      data: {
        params: {
          prompt: "test-2",
          modeType: "mixed2video",
          imageList: [{ nodeId: "ref-only", url: "https://example.invalid/only.png" }],
          imageListOrder: ["stale-order"],
          mixedListOrder: ["ref-only"]
        }
      }
    });
    detail.edges.push({ id: "e-only", source: "ref-only", target: "video-2" });
    const cleared = await backend.updateNode({
      projectUuid: "proj-1",
      nodeKey: "video-2",
      leftRemove: ["ref-only"]
    });
    const clearedParams = cleared.data?.params as Record<string, unknown>;
    expect(clearedParams.imageList).toEqual([]);
    expect(clearedParams.imageListOrder).toEqual([]);
    expect(clearedParams.mixedListOrder).toEqual([]);
    expect(detail.edges.some((edge) => edge.id === "e-only")).toBe(false);
  });

  it("P0-3: targets supports letter-suffixed shots and rejects unrecognized tokens instead of returning full plan", () => {
    expect(parseLibTvTargets(["镜头-007a", "shot-012B"])).toEqual([
      { raw: "镜头-007a", shot: "shot-007a" },
      { raw: "shot-012B", shot: "shot-012b" }
    ]);
    expect(parseLibTvTargets(undefined)).toEqual([]);
    expect(parseLibTvTargets(["", "   "])).toEqual([]);
    expect(parseLibTvTargets(["镜头-001x"])).toEqual([{ raw: "镜头-001x", shot: "shot-001x" }]);
    expect(() => parseLibTvTargets(["镜头-001xx"])).toThrow();
    expect(() => parseLibTvTargets(["group-001/typo"])).toThrow();
    expect(() => parseLibTvTargets(["镜头-001/"])).toThrow();

    const plan: LibTvPlan = {
      anchors: [{ token: "@主角三视图", name: "主角三视图", kind: "character-triview" }],
      keyframes: [
        { groupId: "group-001", shotId: "shot-007a", keyframeId: "keyframe-01", sourcePath: "a.md", prompt: "a", referenceTokens: [] },
        { groupId: "group-001", shotId: "shot-007b", keyframeId: "keyframe-01", sourcePath: "b.md", prompt: "b", referenceTokens: [] }
      ],
      videos: [],
      groups: ["group-001"]
    };
    expect(filterLibTvPlanByTargets(plan, undefined)).toBe(plan);
    expect(filterLibTvPlanByTargets(plan, ["镜头-007a"]).keyframes.map((item) => item.shotId)).toEqual(["shot-007a"]);
    expect(() => filterLibTvPlanByTargets(plan, ["不存在的镜头"])).toThrow();
  });

  it("P0-4: media identities and paths reject traversal while keeping legitimate Chinese/ASCII names", async () => {
    expect(parseMediaIdentityKey("character:角色一/三视图")).toEqual({
      category: "character",
      objectId: "角色一",
      purpose: "三视图"
    });
    expect(parseMediaIdentityKey("prop:道具-1/关键帧")).toEqual({
      category: "prop",
      objectId: "道具-1",
      purpose: "关键帧"
    });
    expect(parseMediaIdentityKey("prop:a/../../project.config")).toBeUndefined();
    expect(parseMediaIdentityKey("prop:../bad")).toBeUndefined();
    expect(parseMediaIdentityKey("prop:a/b\\c")).toBeUndefined();
    expect(parseMediaIdentityKey("prop:a/b\0c")).toBeUndefined();
    expect(parseMediaIdentityKey("prop:./ok")).toBeUndefined();
    expect(parseMediaIdentityKey("prop:a/..")).toBeUndefined();

    const projectRoot = await makeTempDir("avw-r2-media-sec-");
    const validPng = path.join(projectRoot, "valid.png");
    await fs.writeFile(validPng, PNG_HEADER);

    await expect(
      ingestMediaFiles({
        projectRoot,
        targets: ["prop:a/../../project.config"],
        files: [validPng]
      })
    ).rejects.toThrow();
    await expect(
      ingestMediaFiles({
        projectRoot,
        targets: ["@../../evil三视图"],
        files: [validPng]
      })
    ).rejects.toThrow();
    await expect(
      readMediaRecord(projectRoot, { category: "prop", objectId: "a", purpose: "../../outside" })
    ).rejects.toThrow();
    await expect(
      allocateMediaTarget(
        projectRoot,
        { category: "prop", objectId: "道具-1", purpose: "道具图", mediaDir: "../../outside" },
        1,
        ".png"
      )
    ).rejects.toThrow();

    const valid = await ingestMediaFiles({
      projectRoot,
      targets: ["@角色一三视图"],
      files: [validPng]
    });
    expect(valid.items).toHaveLength(1);
    expect(valid.items[0]?.recordPath).toBe("素材记录/角色一_三视图.md");
  });

  it("P0-5: normalizeStep2MediaTarget decodes percent-encoded backslashes and drive letters before validation", () => {
    const md = [
      "- @主角三视图 [ref](..%5c..%5csecret.png)",
      "- @配角三视图 [ref](C%3a%5cWindows%5ca.png)",
      "- @正常角色三视图 [ref](_媒体/角色/正常角色_三视图_v001_c01.png)"
    ].join("\n");
    const links = extractDeclaredTokenFileLinks(md, "02_世界设定/角色设定.md");
    expect(links.has("@主角三视图")).toBe(false);
    expect(links.has("@配角三视图")).toBe(false);
    expect(links.get("@正常角色三视图")).toBe("02_世界设定/_媒体/角色/正常角色_三视图_v001_c01.png");
  });

  it("P1-1: createNode and createGroup look up by unique generated key instead of duplicate name", async () => {
    const { detail, client } = createMockCanvasClient();
    const backend = new HttpLibTvBackend(client);

    const firstNode = await backend.createNode({
      projectUuid: "proj-1",
      name: "group-001 shot-001 keyframe-01 精修",
      type: "image",
      prompt: "round 1"
    });
    const secondNode = await backend.createNode({
      projectUuid: "proj-1",
      name: "group-001 shot-001 keyframe-01 精修",
      type: "image",
      prompt: "round 2"
    });
    expect(secondNode.nodeKey).not.toBe(firstNode.nodeKey);
    expect(detail.nodes).toHaveLength(2);

    const firstGroup = await backend.createGroup({ projectUuid: "proj-1", name: "重复分组" });
    const secondGroup = await backend.createGroup({ projectUuid: "proj-1", name: "重复分组" });
    expect(secondGroup.id).not.toBe(firstGroup.id);
  });

  it("P1-2 & P1-3: markShotVideoProgress preserves downloaded status and clears stale selection; notes round-trip", async () => {
    const projectRoot = await makeTempDir("avw-r2-notes-");
    const identity = {
      category: "video" as const,
      objectId: "镜头-001",
      purpose: "视频",
      mediaDir: "05_视频提示词/场-001/镜头组-001/_媒体"
    };
    const record: MediaRecord = {
      identity,
      displayName: "镜头-001",
      source: "generated",
      currentSelection: "镜头-001_v001_c01.mp4",
      notes: "导演要求暖色调\n保留环境声",
      candidates: [
        {
          version: 1,
          candidate: 1,
          fileName: "镜头-001_v001_c01.mp4",
          platformStatus: "completed",
          downloadStatus: "downloaded",
          reviewStatus: "accepted",
          selected: true,
          bytes: 2048,
          sha256: "abc"
        }
      ],
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z"
    };
    await writeMediaRecord(projectRoot, record);
    const parsedRoundTrip = parseMediaRecord(renderMediaRecord(record));
    expect(parsedRoundTrip?.notes).toBe("导演要求暖色调\n保留环境声");
    const parsedCrLf = parseMediaRecord(renderMediaRecord(record).replace(/\n/gu, "\r\n"));
    expect(parsedCrLf?.notes).toBe("导演要求暖色调\n保留环境声");

    const updated = await markShotVideoProgress({
      projectRoot,
      shot: "镜头-001",
      version: 1,
      status: "failed",
      credits: 12
    });
    expect(updated.record.candidates[0]?.downloadStatus).toBe("downloaded");
    expect(updated.record.currentSelection).toBeUndefined();
    expect(updated.record.notes).toBe("导演要求暖色调\n保留环境声");
    expect((await readMediaRecord(projectRoot, identity))?.notes).toBe("导演要求暖色调\n保留环境声");
  });

  it("P1-4, P1-5, P1-6: refine identity dedupes suffix, base skips failed round, regenerate clears approved, status includes keyframe review fields", async () => {
    const projectRoot = await makeTempDir("avw-r2-refine-");
    await fs.writeFile(
      path.join(projectRoot, "project.config.yaml"),
      "pack: official-ai-video\nide: codex\nplatforms:\n  image:\n    default: openai\n  video:\n    default: seedance\nworkflow:\n  start_from: script\n",
      "utf8"
    );

    const anchorIdentity = referenceMediaIdentity("@角色一三视图", "character-triview");
    expect(anchorIdentity.objectId).toBe("角色一");
    expect(anchorIdentity.purpose).toBe("三视图");
    const underscored = referenceMediaIdentity("@角色一_三视图", "character-triview");
    expect(underscored.objectId).toBe("角色一");
    expect(referenceMediaIdentity("@三视图", "character-triview").objectId).toBe("三视图");

    const state: LibTvState = {
      version: 1,
      projectUuid: "proj-1",
      anchors: [
        {
          token: "@角色一三视图",
          name: "角色一三视图",
          kind: "character-triview",
          nodeId: "anchor-1",
          fileSha256: "deadbeef",
          uploadedAt: "2026-12-01T00:00:00.000Z"
        }
      ],
      keyframes: [
        {
          groupId: "group-001",
          shotId: "shot-001",
          keyframeId: "keyframe-01",
          sourcePath: "04_图片提示词/镜头组-001/镜头-001-关键帧-01.md",
          prompt: "kf",
          referenceTokens: [],
          nodeId: "kf-node-1",
          status: "approved",
          reviewDecision: "direct",
          finalNodeId: "kf-node-1",
          refineRounds: [
            {
              round: 1,
              base: "first",
              baseNodeId: "kf-node-1",
              instruction: "r1",
              refineNodeId: "kf-refine-1",
              status: "generated"
            },
            {
              round: 2,
              base: "current",
              baseNodeId: "kf-refine-1",
              instruction: "r2",
              refineNodeId: "kf-refine-2",
              status: "failed"
            }
          ]
        }
      ],
      videos: [],
      updatedAt: "2026-12-01T00:00:00.000Z"
    };
    await fs.ensureDir(path.join(projectRoot, ".libtv"));
    await fs.writeJson(path.join(projectRoot, ".libtv", "state.json"), state, { spaces: 2 });
    await fs.writeJson(path.join(projectRoot, ".libtv", "project.json"), { projectUuid: "proj-1" }, { spaces: 2 });

    expect(
      resolveRefineBase({ kind: "keyframe", item: state.keyframes[0]!, id: "group-001/shot-001/keyframe-01" }, "current")
    ).toBe("kf-refine-1");

    const { target } = await recordReview(projectRoot, "group-001/shot-001/keyframe-01", {
      decision: "regenerate"
    });
    expect(target.item.finalNodeId).toBeUndefined();
    expect(target.kind === "keyframe" ? target.item.status : undefined).toBe("pending-approval");

    const { client } = createMockCanvasClient();
    const httpBackend = new HttpLibTvBackend(client);
    const fakeBackend: LibTvBackend = Object.assign(httpBackend, {
      getModelSchema: async () => ({ modelKey: "lib-image-2", modelName: "lib-image-2" }),
      listGroups: async () => [],
      createGeneration: async () => ({ taskId: "t-anchor-1" }),
      getGenerationProgress: async () => [
        {
          taskId: "t-anchor-1",
          status: 2,
          progressPercent: 100,
          taskResult: JSON.stringify({ images: [{ url: "https://example.invalid/refined.png" }] })
        }
      ]
    });
    await runRefine(projectRoot, fakeBackend, "@角色一三视图", {
      allowGeneration: true,
      base: "first",
      instruction: "微调眼神",
      pollIntervalMs: 1,
      fetchImpl: async () => ({
        ok: true,
        arrayBuffer: async () => PNG_HEADER.buffer.slice(PNG_HEADER.byteOffset, PNG_HEADER.byteOffset + PNG_HEADER.byteLength)
      })
    });
    expect(await fs.pathExists(path.join(projectRoot, mediaRecordPath(anchorIdentity)))).toBe(true);
    expect(await fs.pathExists(path.join(projectRoot, "素材记录", "角色一三视图_三视图.md"))).toBe(false);

    // P1-6: status includes reviewDecision / finalNodeId / refineRounds for keyframes
    const shotDir = path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "镜头-001");
    await fs.ensureDir(shotDir);
    await fs.writeFile(
      path.join(projectRoot, "03_分镜与镜头", "场-001", "00_场总览.md"),
      "# 场-001：测试\n",
      "utf8"
    );
    await fs.writeFile(
      path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "00_镜头组总览.md"),
      "# 镜头组-001：测试\n",
      "utf8"
    );
    await fs.writeFile(
      path.join(shotDir, "00_镜头-001.md"),
      "# 镜头-001：测试\n\n- 观看顺序：1\n- 目标时长：10 秒\n",
      "utf8"
    );
    await fs.writeFile(
      path.join(shotDir, "分镜-01.md"),
      "# 分镜-01：测试\n\n## 一、本段正文\n- 画面与动作：测试。\n\n## 二、关键帧\n\n#### 关键帧 01\n- 对应分镜：分镜 1\n- 关键时刻：测试\n```text\ntest prompt\n```\n\n## 三、视频提示词片段\n```text\n镜头1：测试，无配乐、无字幕。\n```\n",
      "utf8"
    );
    await fs.writeFile(
      path.join(projectRoot, "project.config.yaml"),
      "formatVersion: 1\npack: official-ai-video\nide: codex\ncontent:\n  format_version: 1\nplatforms:\n  image:\n    default: openai\n  video:\n    default: seedance\nworkflow:\n  start_from: script\n",
      "utf8"
    );
    const status = await buildStatus(projectRoot, fakeBackend);
    expect(status.keyframes[0]?.reviewDecision).toBe("regenerate");
    expect(status.keyframes[0]?.refineRounds).toBe(2);
    expect(renderStatus(status)).toContain("review=regenerate");
    expect(renderStatus(status)).toContain("rounds=2");
  });

  it("P1-7 & P1-8: model settings override/empty-string validation and safe pricing math", () => {
    expect(
      validateModelSettings("kling-v3-omni", "mixed2video", { duration: 15 }, { videoCount: 1 }).valid
    ).toBe(false);
    expect(
      validateModelSettings("lib-image-2.6-s", "text2image", {
        output_format: "gif",
        frame_size: "768x768",
        frame_count: 16
      }).valid
    ).toBe(false);
    expect(validateModelSettings("mj-v8.2", "text2image", { stylize: "" }).valid).toBe(false);
    expect(validateModelSettings("mj-v8.2", "text2image", { stylize: "   " }).valid).toBe(false);
    expect(validateModelSettings("mj-v8.2", "text2image", { stylize: null }).valid).toBe(false);
    expect(validateModelSettings("mj-v8.2", "text2image", { stylize: false }).valid).toBe(false);
    expect(
      validateModelSettings("kling-v3-omni", "mixed2video", { duration: "   " }, { videoCount: 1 }).valid
    ).toBe(false);
    expect(buildNormalizedParams(findImageModel("mj-v8.2"), "text2image", { stylize: "" }).stylize).toBe(100);
    expect(buildNormalizedParams(findImageModel("mj-v8.2"), "text2image", { stylize: "   " }).stylize).toBe(100);

    const videoEstimate = estimateGenerationCredits({
      modelKey: "kling-v3-omni",
      settings: { duration: "auto" }
    });
    expect(Number.isFinite(videoEstimate.credits)).toBe(true);
    expect(videoEstimate.breakdown).not.toContain("NaN");

    const videoSuffixEstimate = estimateGenerationCredits({
      modelKey: "kling-v3-omni",
      settings: { duration: "6s" }
    });
    expect(videoSuffixEstimate.breakdown).toContain("6 秒");

    const mjEmptyCount = estimateGenerationCredits({
      modelKey: "mj-v8.2",
      count: "" as unknown as number
    });
    expect(mjEmptyCount.credits).toBeGreaterThan(0);
    expect(mjEmptyCount.breakdown).toContain("× 4 张");
  });

  it("P1-9: parseSingleFileShot keeps segmentFields declared before ### subheading", () => {
    const markdown = [
      "# 镜头-001：雨夜开场",
      "",
      "## 分镜 1",
      "- 景别：中景",
      "- 分镜时长：5秒",
      "",
      "### 视频提示词",
      "```text",
      "镜头1：雨夜街道慢推。",
      "```",
      ""
    ].join("\n");
    const parsed = parseSingleFileShot("内容/场-001/镜头组-001/镜头-001.md", markdown);
    expect(parsed.storyboards[0]?.document.segmentFields.shotSize).toBe("中景");
    expect(parsed.storyboards[0]?.document.segmentFields.durationSeconds).toBe(5);

    const subheadingFallback = [
      "# 镜头-002：回退测试",
      "",
      "## 分镜 1",
      "",
      "### 分镜信息",
      "- 景别：特写",
      "- 分镜时长：4秒",
      "",
      "### 视频提示词",
      "```text",
      "镜头2：手部特写。",
      "```",
      ""
    ].join("\n");
    const fallbackParsed = parseSingleFileShot("内容/场-001/镜头组-001/镜头-002.md", subheadingFallback);
    expect(fallbackParsed.storyboards[0]?.document.segmentFields.shotSize).toBe("特写");
    expect(fallbackParsed.storyboards[0]?.document.segmentFields.durationSeconds).toBe(4);
  });

  it("P1-10: checkContentConsistency reports corrupted overview block markers", async () => {
    const repoRoot = resolveRepoRoot(process.cwd());
    const targetRoot = await makeTempDir("avw-r2-markers-");
    const projectRoot = await createProject({
      projectName: "marker-test",
      targetRoot,
      ide: "codex",
      pack: "official-ai-video",
      imagePlatform: "openai",
      videoPlatform: "seedance",
      startFrom: "script"
    });
    void repoRoot;
    const overviewPath = path.join(projectRoot, "03_分镜与镜头", "00_镜头总表.md");
    const original = await fs.readFile(overviewPath, "utf8");
    const corrupted = original.replace(/<!--\s*avw:auto:end[^>]*-->/u, "");
    await fs.writeFile(overviewPath, corrupted, "utf8");

    const result = await checkContentConsistency(projectRoot);
    expect(result.issues.some((issue) => issue.code === "content-block-marker-invalid")).toBe(true);
  });

  it("P1-11: setLibtvTargetOverride rejects prototype pollution keys", async () => {
    const projectRoot = await makeTempDir("avw-r2-proto-");
    const configPath = path.join(projectRoot, "project.config.yaml");
    await fs.writeFile(
      configPath,
      "pack: official-ai-video\nide: codex\nplatforms:\n  image:\n    default: openai\n  video:\n    default: seedance\nworkflow:\n  start_from: script\n",
      "utf8"
    );
    const badProto = await setLibtvTargetOverride(projectRoot, "__proto__", { model: "lib-image-2" });
    expect(badProto.issues).toHaveLength(1);
    expect(badProto.issues[0]?.code).toBe("invalid-project-config");
    const badCtor = await setLibtvTargetOverride(projectRoot, "constructor", { model: "lib-image-2" });
    expect(badCtor.issues).toHaveLength(1);
  });

  it("P1-12: verifySettingIds does not emit false cross-file duplicate for intra-file duplicates and uses child line", () => {
    const char = [
      "# 角色设定",
      "## 甲",
      "- ID：chr-aaaaaaaaaaaaaaaaaaaaaaaa",
      "### 状态：工作",
      "- ID：sta-aaaaaaaaaaaaaaaaaaaaaaaa",
      "## 乙",
      "- ID：chr-aaaaaaaaaaaaaaaaaaaaaaaa",
      ""
    ].join("\n");
    const intraIssues = verifySettingIds([{ relPath: "02_世界设定/角色设定.md", content: char }]);
    const dupIssues = intraIssues.filter((issue) => issue.code === "duplicate-setting-id");
    expect(dupIssues).toHaveLength(1);
    expect(dupIssues[0]?.message).not.toContain("跨文件");

    const doc1 = [
      "# 角色设定",
      "## 甲",
      "- ID：chr-111111111111111111111111",
      "### 状态：一",
      "- ID：sta-999999999999999999999999",
      ""
    ].join("\n");
    const doc2 = [
      "# 角色设定二",
      "## 乙",
      "- ID：chr-222222222222222222222222",
      "### 状态：二",
      "- ID：sta-999999999999999999999999",
      ""
    ].join("\n");
    const crossIssues = verifySettingIds([
      { relPath: "02_世界设定/a.md", content: doc1 },
      { relPath: "02_世界设定/b.md", content: doc2 }
    ]);
    const crossDup = crossIssues.find((issue) => issue.code === "duplicate-setting-id");
    expect(crossDup?.line).toBe(4);
  });

  it("P1-13: pack helpers, createProject, and syncProject reject traversal pack names", async () => {
    const repoRoot = resolveRepoRoot(process.cwd());
    const targetRoot = await makeTempDir("avw-r2-pack-");
    expect(() => resolvePackRoot(repoRoot, "../../outside")).toThrow();
    expect(() => packRootExists(repoRoot, "../../outside")).toThrow();
    expect(() => resolvePackRoot(repoRoot, ".hidden")).toThrow();
    await expect(
      createProject({
        projectName: "bad-pack",
        targetRoot,
        ide: "codex",
        pack: "../../outside",
        imagePlatform: "openai",
        videoPlatform: "seedance",
        startFrom: "script"
      })
    ).rejects.toThrow();
    await expect(
      syncProject({
        repoRoot,
        projectRoot: targetRoot,
        ide: "codex",
        pack: "../../outside"
      })
    ).rejects.toThrow();
  });

  it("P2-1: Windows PATH probe prioritizes .exe before extensionless shim", async () => {
    if (process.platform !== "win32") return;
    const binDir = await makeTempDir("avw-r2-bin-");
    const emptyHome = await makeTempDir("avw-r2-home-");
    await fs.writeFile(path.join(binDir, "libtv"), "#!/bin/sh\n", "utf8");
    const exePath = path.join(binDir, "libtv.exe");
    await fs.writeFile(exePath, "MZ", "utf8");
    expect(resolveLocalLibtvBinaryPath({ PATH: binDir }, emptyHome)).toBe(exePath);
  });

  it("P2-2: verifyLibtvOrder counts distinct placeholder slots", async () => {
    const projectRoot = await makeTempDir("avw-r2-order-");
    await fs.ensureDir(path.join(projectRoot, ".libtv"));
    await fs.ensureDir(path.join(projectRoot, "05_视频提示词", "镜头组-001"));
    await fs.writeJson(path.join(projectRoot, ".libtv", "project.json"), { projectUuid: "proj-1" }, { spaces: 2 });
    await fs.writeFile(
      path.join(projectRoot, "05_视频提示词", "镜头组-001", "镜头-001.md"),
      [
        "# 镜头-001 视频提示词",
        "```text",
        "段一用 {{Mixed 1}}；段二再用 {{Mixed 1}} 并结合 {{Mixed 2}}。",
        "```",
        ""
      ].join("\n"),
      "utf8"
    );
    const { client } = createMockCanvasClient();
    const backend: LibTvBackend = Object.assign(new HttpLibTvBackend(client), {
      getProjectDetail: async () => ({
        projectUuid: "proj-1",
        nodes: [
          {
            id: "v-1",
            name: "group-001 shot-001 视频",
            type: "video",
            data: {
              params: {
                modeType: "mixed2video",
                prompt: "段一用 {{Mixed 1}}；段二再用 {{Mixed 1}} 并结合 {{Mixed 2}}。",
                mixedListOrder: ["n-1", "n-2"]
              }
            }
          }
        ],
        edges: []
      })
    });
    const issues = await verifyLibtvOrder(projectRoot, backend);
    expect(issues.filter((issue) => issue.code === "order-placeholder-count-mismatch")).toEqual([]);
  });

  it("P2-3: deviations handles trailing slash scopes and rejects empty shotId", async () => {
    expect(deviationScopeMatches("03_分镜脚本/", "03_分镜脚本/镜头-001.md")).toBe(true);
    expect(deviationScopeMatches("./03_分镜脚本///", "03_分镜脚本/镜头-001.md")).toBe(true);
    expect(deviationScopeMatches("/", "03_分镜脚本/镜头-001.md")).toBe(false);
    expect(deviationScopeMatches("./", "03_分镜脚本/镜头-001.md")).toBe(false);
    expect(deviationScopeMatches("#anchor", "03_分镜脚本/镜头-001.md")).toBe(false);
    const projectRoot = await makeTempDir("avw-r2-dev-");
    await expect(setShotMode(projectRoot, "   ", "minimal-video")).rejects.toThrow();
    expect((await readDeviations(projectRoot)).issues).toEqual([]);
  });

  it("P2-4: doctor checkProjectFreshness rejects traversal sourcePath and distinguishes directory from bad JSON", async () => {
    const projectRoot = await makeTempDir("avw-r2-doctor-");
    const obsidianDir = path.join(projectRoot, "_views", "obsidian");
    await fs.ensureDir(obsidianDir);
    await fs.writeFile(path.join(projectRoot, "upstream.md"), "# hello\n", "utf8");
    await fs.ensureDir(path.join(projectRoot, "02_世界设定", "角色", "林青"));
    await fs.writeFile(path.join(projectRoot, "02_世界设定", "角色", "林青", "00_林青.md"), "# 林青\n", "utf8");
    await fs.writeJson(path.join(obsidianDir, "manifest.json"), {
      files: [{ sourcePath: "../../outside.md", sourceContentHash: "abc" }]
    });
    const traversalReport = await checkProjectFreshness(projectRoot);
    expect(traversalReport.staleItems.some((item) => item.reason.includes("越出项目目录"))).toBe(true);

    await fs.ensureDir(path.join(projectRoot, "a-dir"));
    await fs.writeJson(path.join(obsidianDir, "manifest.json"), {
      files: [{ sourcePath: "a-dir", sourceContentHash: "abc" }]
    });
    const dirReport = await checkProjectFreshness(projectRoot);
    expect(dirReport.staleItems.some((item) => item.reason.includes("不是普通文件"))).toBe(true);
    expect(dirReport.staleItems.some((item) => item.reason.includes("JSON"))).toBe(false);
  });

  it("P2-5: mcp context strips BOM in shot title and redacts embedded POSIX/UNC local paths", async () => {
    const targetRoot = await makeTempDir("avw-r2-mcp-");
    const projectRoot = await createProject({
      projectName: "mcp-bom-test",
      targetRoot,
      ide: "codex",
      pack: "official-ai-video",
      imagePlatform: "openai",
      videoPlatform: "seedance",
      startFrom: "script"
    });
    const configPath = path.join(projectRoot, "project.config.yaml");
    const parsedConfig = parseYaml<Record<string, unknown>>(await fs.readFile(configPath, "utf8"));
    const existingLibtv = (parsedConfig.libtv ?? {}) as Record<string, unknown>;
    parsedConfig.libtv = {
      ...existingLibtv,
      image_settings: {
        posixRef: "ref: /Users/example/foo.png",
        uncRef: "unc: \\\\server\\share\\foo.png",
        webRef: "https://example.com/a/b/c"
      }
    };
    await fs.writeFile(configPath, stringifyYaml(parsedConfig), "utf8");
    const shotDir = path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "镜头-001");
    await fs.ensureDir(shotDir);
    await fs.writeFile(
      path.join(projectRoot, "03_分镜与镜头", "场-001", "00_场总览.md"),
      "# 场-001 场总览\n",
      "utf8"
    );
    await fs.writeFile(
      path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "00_镜头组总览.md"),
      "# 镜头组-001 镜头组总览\n",
      "utf8"
    );
    await fs.writeFile(path.join(shotDir, "00_镜头-001.md"), "\uFEFF# 镜头-001：BOM 标题\n", "utf8");

    const ctx = await buildMcpContext({ projectRoot, pack: "official-ai-video" });
    const imgSettings = ctx.config.libtv?.image_settings as Record<string, unknown>;
    expect(imgSettings.posixRef).toBe("<redacted-local-path>");
    expect(imgSettings.uncRef).toBe("<redacted-local-path>");
    expect(imgSettings.webRef).toBe("https://example.com/a/b/c");
    expect(ctx.shots.some((shot) => shot.title === "镜头-001：BOM 标题")).toBe(true);
  });

  it("P2-6: withReviewFileLock retries transient Windows EPERM on lock open", async () => {
    if (process.platform !== "win32") return;
    const projectRoot = await makeTempDir("avw-r2-lock-");
    await fs.writeFile(
      path.join(projectRoot, "project.config.yaml"),
      "pack: official-ai-video\nide: codex\nplatforms:\n  image:\n    default: openai\n  video:\n    default: seedance\nworkflow:\n  start_from: script\n",
      "utf8"
    );
    const realOpen = fsp.open.bind(fsp);
    let injected = false;
    vi.spyOn(fsp, "open").mockImplementation(async (filePath, flags, mode) => {
      if (!injected && String(filePath).endsWith(".review.lock") && flags === "wx") {
        injected = true;
        const err = Object.assign(new Error("transient EPERM"), { code: "EPERM" });
        throw err;
      }
      return realOpen(filePath, flags, mode);
    });
    const baseline = await initOrReadReviewBaseline(projectRoot);
    expect(injected).toBe(true);
    expect(baseline).toBeTruthy();
  });

  it("P2-7: safeShortTitle trims trailing spaces and dots after slicing to 40 chars", () => {
    const title = "甲".repeat(39) + " .尾巴";
    const result = safeShortTitle(title);
    expect(result.length).toBeLessThanOrEqual(40);
    expect(result.endsWith(" ")).toBe(false);
    expect(result.endsWith(".")).toBe(false);
    expect(safeShortTitle("短标题...")).toBe("短标题");
  });
});
