import { createHash } from "node:crypto";
import fs from "fs-extra";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { sharedAiWorkspaceDocs } from "../src/lib/agent-workspace.js";
import { assembleContentTree } from "../src/lib/content-assemble.js";
import * as contentTreeModule from "../src/lib/content-tree.js";
import { bindDreaminaCanvas, upsertDreaminaReference } from "../src/lib/dreamina-bindings.js";
import { writeState } from "../src/lib/libtv/project-binding.js";
import { buildMcpContext } from "../src/lib/mcp/context.js";
import { buildMcpPrompts } from "../src/lib/mcp/prompts.js";
import { listStaticMcpResourceDescriptors } from "../src/lib/mcp/resources.js";
import { createAiVideoMcpServer } from "../src/lib/mcp/server.js";
import {
  buildMcpTools,
  sanitizeExternalUrlForMcp,
  type McpDreaminaStatusResult,
  type McpLintProjectPromptsResult,
  type McpMediaStatusResult,
  type McpReviewQueueStatusResult
} from "../src/lib/mcp/tools.js";
import { writeMediaRecord } from "../src/lib/media-records.js";
import { PROMPT_LINT_SUGGESTIONS } from "../src/lib/prompt-linter.js";
import {
  acceptReviewFiles,
  initReviewBaseline,
  pushReviewBatch
} from "../src/lib/review-queue.js";

const tempRoots: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(tempRoots.splice(0).map((dir) => fs.remove(dir)));
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

async function fingerprintDirectory(root: string): Promise<Record<string, string>> {
  const result: Record<string, string> = {};
  if (!(await fs.pathExists(root))) return result;
  async function walk(current: string): Promise<void> {
    const entries = await fs.readdir(current, { withFileTypes: true });
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(current, entry.name);
      const rel = path.relative(root, full).replace(/\\/gu, "/");
      if (entry.isSymbolicLink()) {
        result[rel] = "symlink";
      } else if (entry.isDirectory()) {
        result[`${rel}/`] = "dir";
        await walk(full);
      } else if (entry.isFile()) {
        const buf = await fs.readFile(full);
        const sha = createHash("sha256").update(buf).digest("hex");
        result[rel] = `${buf.byteLength}:${sha}`;
      }
    }
  }
  await walk(root);
  return result;
}

async function createPhase4FixtureProject(folderName = "Phase4 MCP Project"): Promise<string> {
  const parent = await makeTempDir("avw-phase4-mcp-");
  const projectRoot = path.join(parent, folderName);
  await fs.ensureDir(projectRoot);
  await fs.writeFile(
    path.join(projectRoot, "project.config.yaml"),
    [
      "formatVersion: 1",
      'minAppVersion: "0.1.0"',
      "pack: official-ai-video",
      "ide: codex",
      "platforms:",
      "  image:",
      "    default: openai",
      "  video:",
      "    default: seedance",
      "workflow:",
      "  enhanced_flow:",
      "    enabled: true",
      "content:",
      "  format_version: 1"
    ].join("\n"),
    "utf8"
  );
  for (const dir of [
    "01_概念策划",
    "02_世界设定/角色/林青",
    "02_世界设定/场景/雨夜茶馆",
    "03_分镜与镜头/场-001/镜头组-001/镜头-001",
    "04_关键帧生成",
    "05_视频生成",
    "06_执行计划"
  ]) {
    await fs.ensureDir(path.join(projectRoot, ...dir.split("/")));
  }

  await fs.writeFile(
    path.join(projectRoot, "01_概念策划", "故事内核.md"),
    "# 故事内核\n\n- 一句话梗概：林青雨夜赴茶馆送信。\n",
    "utf8"
  );
  await fs.writeFile(
    path.join(projectRoot, "01_概念策划", "剧本.md"),
    "# 剧本\n\n## 第一场\n\n> 林青说道：“信已经送到。”\n",
    "utf8"
  );

  await fs.writeFile(
    path.join(projectRoot, "02_世界设定", "角色", "林青", "00_林青.md"),
    [
      "# 林青",
      "- ID：chr-000000000000000000000001",
      "- 主角色：是",
      "- 三视图引用：@林青三视图",
      "- 随身物件：青瓷茶盏",
      ""
    ].join("\n"),
    "utf8"
  );
  await fs.writeFile(
    path.join(projectRoot, "02_世界设定", "角色", "林青", "01_服装备注.md"),
    "# 服装补充\n\n补充备注。\n",
    "utf8"
  );
  await fs.writeFile(
    path.join(projectRoot, "02_世界设定", "角色", "林青", "linqing_ref.png"),
    Buffer.from("fake-png-bytes")
  );
  await fs.writeFile(
    path.join(projectRoot, "02_世界设定", "场景", "雨夜茶馆", "00_雨夜茶馆.md"),
    [
      "# 雨夜茶馆",
      "- ID：scn-000000000000000000000001",
      "- 需要场景图：是",
      "- 场景图引用：@雨夜茶馆场景图",
      ""
    ].join("\n"),
    "utf8"
  );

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
  const shotDir = path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "镜头-001");
  await fs.writeFile(
    path.join(shotDir, "00_镜头-001.md"),
    [
      "# 镜头 001：雨夜推门",
      "",
      "- 观看顺序：1",
      "- 目标时长：12 秒",
      "- 参考来源：00_林青.md",
      ""
    ].join("\n"),
    "utf8"
  );
  await fs.writeFile(
    path.join(shotDir, "分镜-01.md"),
    [
      "# 分镜-01：推门入座",
      "",
      "## 一、本段正文（画面与动作）",
      "",
      "- **景别与视角**：中景，[@林青](ref:chr-000000000000000000000001) 手持青瓷茶盏靠左站在木门前。",
      "",
      "## 二、本段关键帧",
      "",
      "#### 关键帧 01",
      "",
      "- 对应分镜：分镜 1",
      "- 关键时刻：推门瞬间",
      "",
      "```text",
      "[@林青](ref:chr-000000000000000000000001) 朝东望去，参考图中不再有雨伞，木门半掩。",
      "```",
      "",
      "## 三、视频提示词片段",
      "",
      "```text",
      "镜头1：中景，[@林青](ref:chr-000000000000000000000001) 推门入茶馆说道：“信已经送到。”，无配乐、无字幕。",
      "```",
      ""
    ].join("\n"),
    "utf8"
  );

  await assembleContentTree(projectRoot, { force: true, skipBackup: true });
  return projectRoot;
}

async function connectTestMcpClient(projectRoot: string): Promise<{ client: Client; close: () => Promise<void> }> {
  const server = await createAiVideoMcpServer({
    projectRoot,
    pack: "official-ai-video",
    ide: "codex"
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "phase4-readonly-test", version: "1.0.0" }, { capabilities: {} });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return {
    client,
    close: async () => {
      await client.close();
    }
  };
}

function parseToolJson<T>(res: Awaited<ReturnType<Client["callTool"]>>): { raw: string; data: T } {
  const raw = (res.content as Array<{ type: string; text: string }>)[0]!.text;
  return { raw, data: JSON.parse(raw) as T };
}

function assertNoHostPaths(text: string, projectRoot: string): void {
  expect(text).not.toContain(projectRoot);
  expect(text).not.toContain(projectRoot.replace(/\\/gu, "/"));
  expect(text).not.toMatch(/[A-Z]:\\|[A-Z]:\/|file:\/\/|vscode:\/\//u);
}

describe("Direction 4 Slice 4 (Module 4B): 6 new read-only MCP tools & 3 static resources", () => {
  test("exposes exact 13 tools (12 read-only + review_push), 12 static resources, 6 prompts, and zero startup disk scan (D1)", async () => {
    const projectRoot = await createPhase4FixtureProject();
    const treeSpy = vi.spyOn(contentTreeModule, "buildContentTree");
    const modeSpy = vi.spyOn(contentTreeModule, "resolveContentMode");

    const localTools = buildMcpTools({ projectRoot, pack: "official-ai-video", ide: "codex" });
    expect(localTools).toHaveLength(13);
    for (const tool of localTools) {
      expect(tool.readOnly).toBe(tool.name !== "review_push");
    }

    const staticDescriptors = listStaticMcpResourceDescriptors("official-ai-video");
    expect(staticDescriptors).toHaveLength(12);
    expect(staticDescriptors.map((item) => item.uri)).toEqual(
      expect.arrayContaining([
        "cranefilm://review/queue",
        "cranefilm://media/status",
        "cranefilm://dreamina/status"
      ])
    );

    const prompts = buildMcpPrompts();
    expect(prompts).toHaveLength(6);

    const { client, close } = await connectTestMcpClient(projectRoot);
    try {
      // D1: server startup must not touch disk
      expect(treeSpy).toHaveBeenCalledTimes(0);
      expect(modeSpy).toHaveBeenCalledTimes(0);

      const toolsList = await client.listTools();
      expect(toolsList.tools).toHaveLength(13);
      expect(treeSpy).toHaveBeenCalledTimes(0);
      expect(modeSpy).toHaveBeenCalledTimes(0);

      const expectedToolNames = [
        "analyze_impact",
        "check_project_freshness",
        "get_dreamina_status",
        "get_libtv_status",
        "get_project_summary",
        "get_review_queue_status",
        "get_shot_context",
        "lint_project_prompts",
        "list_media_status",
        "list_open_annotations",
        "list_shots",
        "review_push",
        "run_project_verify"
      ];
      expect(toolsList.tools.map((tool) => tool.name).sort()).toEqual(expectedToolNames);

      for (const tool of toolsList.tools) {
        if (tool.name === "review_push") {
          expect(tool.annotations?.readOnlyHint).toBe(false);
          expect(tool.annotations?.destructiveHint).toBe(false);
          expect(tool.annotations?.openWorldHint).toBe(false);
        } else {
          expect(tool.annotations).toEqual({
            readOnlyHint: true,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: false
          });
        }
      }

      const promptsList = await client.listPrompts();
      expect(promptsList.prompts).toHaveLength(6);

      // Context & summary expose mcpCapabilities for opening discovery
      const ctx = await buildMcpContext({ projectRoot, pack: "official-ai-video" });
      expect(ctx.mcpCapabilities.readOnlyTools).toHaveLength(12);
      expect(ctx.mcpCapabilities.writeTools).toEqual(["review_push"]);
      expect(ctx.mcpCapabilities.staticResources).toHaveLength(12);
    } finally {
      await close();
    }
  }, 20000);

  test("analyze_impact supports keyword and imageNode modes, validates arguments, and sanitizes paths", async () => {
    const projectRoot = await createPhase4FixtureProject();
    await writeState(projectRoot, {
      version: 1,
      projectUuid: "mock-canvas-uuid",
      anchors: [],
      keyframes: [
        {
          groupId: "group-001",
          shotId: "shot-001",
          keyframeId: "keyframe-01",
          sourcePath: "04_关键帧生成/00_图片发片提示词总单.md",
          prompt: "test",
          referenceTokens: [],
          nodeId: "node-kf-001",
          status: "approved",
          attempts: 1
        }
      ],
      videos: [],
      updatedAt: new Date().toISOString()
    });

    const { client, close } = await connectTestMcpClient(projectRoot);
    try {
      // Missing both -> clear error
      const missingRes = await client.callTool({ name: "analyze_impact", arguments: {} });
      expect(missingRes.isError).toBe(true);
      expect((missingRes.content as Array<{ text: string }>)[0]!.text).toContain("keyword");

      // Blank keyword -> clear error
      const blankRes = await client.callTool({ name: "analyze_impact", arguments: { keyword: "   " } });
      expect(blankRes.isError).toBe(true);

      // Both keyword and imageNode -> clear error
      const bothRes = await client.callTool({
        name: "analyze_impact",
        arguments: { keyword: "青瓷茶盏", imageNode: "node-kf-001" }
      });
      expect(bothRes.isError).toBe(true);

      // Keyword mode
      const kwRes = await client.callTool({ name: "analyze_impact", arguments: { keyword: "青瓷茶盏" } });
      expect(kwRes.isError).not.toBe(true);
      const { raw: kwRaw, data: kwData } = parseToolJson<{
        keyword: string;
        matches: Array<{ relPath: string }>;
        affectedShots: string[];
      }>(kwRes);
      assertNoHostPaths(kwRaw, projectRoot);
      expect(kwData.keyword).toBe("青瓷茶盏");
      expect(kwData.matches.some((m) => m.relPath === "02_世界设定/角色/林青/00_林青.md")).toBe(true);
      expect(kwData.affectedShots).toContain("shot-001");

      // imageNode mode
      const nodeRes = await client.callTool({ name: "analyze_impact", arguments: { imageNode: "node-kf-001" } });
      expect(nodeRes.isError).not.toBe(true);
      const { raw: nodeRaw, data: nodeData } = parseToolJson<{
        keyword: string;
        affectedShots: string[];
      }>(nodeRes);
      assertNoHostPaths(nodeRaw, projectRoot);
      expect(nodeData.keyword).toBe("image:node-kf-001");
      expect(nodeData.affectedShots).toContain("shot-001");
    } finally {
      await close();
    }
  }, 20000);

  test("check_project_freshness performs zero buildContentTree and strictly strips projectRoot from suggestion and issues[].message (D5)", async () => {
    const projectRoot = await createPhase4FixtureProject("Freshness Space Project");
    // Create stale downstream shot and stale obsidian manifest so doctor.ts interpolates projectRoot into both suggestions
    const shotFile = path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "镜头-001", "00_镜头-001.md");
    const roleFile = path.join(projectRoot, "02_世界设定", "角色", "林青", "00_林青.md");
    const manifestPath = path.join(projectRoot, "_views", "obsidian", "manifest.json");
    await fs.outputJson(manifestPath, {
      files: [{ sourcePath: "02_世界设定/角色/林青/00_林青.md", sourceContentHash: "outdated-hash" }]
    });

    const oldDate = new Date(Date.now() - 120_000);
    const nowDate = new Date();
    await fs.utimes(shotFile, oldDate, oldDate);
    await fs.utimes(manifestPath, oldDate, oldDate);
    await fs.utimes(roleFile, nowDate, nowDate);

    const treeSpy = vi.spyOn(contentTreeModule, "buildContentTree");
    const modeSpy = vi.spyOn(contentTreeModule, "resolveContentMode");

    const { client, close } = await connectTestMcpClient(projectRoot);
    try {
      const res = await client.callTool({
        name: "check_project_freshness",
        arguments: { thresholdSeconds: 1 }
      });
      expect(res.isError).not.toBe(true);
      expect(treeSpy).toHaveBeenCalledTimes(0);
      expect(modeSpy).toHaveBeenCalledTimes(0);

      const { raw, data } = parseToolJson<{
        ok: boolean;
        thresholdSeconds: number;
        staleItems: Array<{ downstreamPath: string; suggestion: string }>;
        issues: Array<{ code: string; message: string; path?: string }>;
      }>(res);

      // D5 critical check: ZERO absolute projectRoot or drive paths anywhere in response
      assertNoHostPaths(raw, projectRoot);
      expect(data.ok).toBe(false);
      expect(data.thresholdSeconds).toBe(1);
      expect(data.staleItems.length).toBeGreaterThanOrEqual(2);
      expect(data.staleItems.some((item) => item.suggestion.includes('export-obsidian --project "."'))).toBe(true);
      expect(data.staleItems.some((item) => item.suggestion.includes('content assemble --project "."'))).toBe(true);
      for (const issue of data.issues) {
        assertNoHostPaths(issue.message, projectRoot);
      }

      // Negative thresholdSeconds rejected
      const badRes = await client.callTool({
        name: "check_project_freshness",
        arguments: { thresholdSeconds: -5 }
      });
      expect(badRes.isError).toBe(true);
    } finally {
      await close();
    }
  }, 20000);

  test("lint_project_prompts attaches PROMPT_LINT_SUGGESTIONS, supports step filtering, and tolerates corrupt project.config.yaml (D4)", async () => {
    const projectRoot = await createPhase4FixtureProject();
    const { client, close } = await connectTestMcpClient(projectRoot);
    try {
      const res = await client.callTool({ name: "lint_project_prompts", arguments: { step: 4 } });
      expect(res.isError).not.toBe(true);
      const { raw, data } = parseToolJson<McpLintProjectPromptsResult>(res);
      assertNoHostPaths(raw, projectRoot);
      expect(data.configValid).toBe(true);
      expect(data.lintEnabled).toBe(true);
      expect(data.step).toBe(4);
      expect(data.warningCount).toBeGreaterThanOrEqual(3);
      const codes = new Set(data.warnings.map((item) => item.code));
      expect(codes.has("prompt-compass-word")).toBe(true);
      expect(codes.has("prompt-meta-language")).toBe(true);
      expect(codes.has("prompt-negative-in-positive")).toBe(true);
      for (const finding of data.warnings) {
        expect(finding.suggestion).toBe(PROMPT_LINT_SUGGESTIONS[finding.code as keyof typeof PROMPT_LINT_SUGGESTIONS]);
        expect(data.byRule[finding.code]).toBeGreaterThanOrEqual(1);
      }

      // Corrupt project.config.yaml -> D4 fallback with config: null still succeeds
      await fs.writeFile(path.join(projectRoot, "project.config.yaml"), "pack: [broken: yaml:\n", "utf8");
      const brokenRes = await client.callTool({ name: "lint_project_prompts", arguments: {} });
      expect(brokenRes.isError).not.toBe(true);
      const { raw: brokenRaw, data: brokenData } = parseToolJson<McpLintProjectPromptsResult>(brokenRes);
      assertNoHostPaths(brokenRaw, projectRoot);
      expect(brokenData.configValid).toBe(false);
      expect(brokenData.lintEnabled).toBe(true);
    } finally {
      await close();
    }
  }, 20000);

  test("get_review_queue_status & review/queue resource strip field diff bodies by default, support includeDiffs & pagination, and write zero files", async () => {
    const projectRoot = await createPhase4FixtureProject();
    // 1. Before baseline exists: calling tool & reading resource must NOT create .cranefilm/
    expect(await fs.pathExists(path.join(projectRoot, ".cranefilm"))).toBe(false);
    const treeSpy = vi.spyOn(contentTreeModule, "buildContentTree");
    const modeSpy = vi.spyOn(contentTreeModule, "resolveContentMode");

    const { client, close } = await connectTestMcpClient(projectRoot);
    try {
      const emptyToolRes = await client.callTool({ name: "get_review_queue_status", arguments: {} });
      expect(emptyToolRes.isError).not.toBe(true);
      const { data: emptyData } = parseToolJson<McpReviewQueueStatusResult>(emptyToolRes);
      expect(emptyData.ok).toBe(true);
      expect(emptyData.baselineStatus).toBe("missing");
      expect(emptyData.pendingCount).toBe(0);
      expect(emptyData.hasUnpushedChanges).toBe(false);
      expect(await fs.pathExists(path.join(projectRoot, ".cranefilm"))).toBe(false);
      expect(treeSpy).toHaveBeenCalledTimes(0);
      expect(modeSpy).toHaveBeenCalledTimes(0);

      // 2. Setup baseline, push 1 resolved batch, 1 pending batch, and 1 unpushed edit with long text + host path
      await initReviewBaseline(projectRoot);
      const kernelPath = path.join(projectRoot, "01_概念策划", "故事内核.md");
      await fs.writeFile(kernelPath, "# 故事内核\n\n- 一句话梗概：第一轮已通过修订。\n", "utf8");
      const pushedResolved = await pushReviewBatch({
        projectRoot,
        title: "已解决批次",
        summary: "调整故事梗概",
        pack: "official-ai-video",
        ide: "codex"
      });
      await acceptReviewFiles(projectRoot, {
        batchId: pushedResolved.batch.batchId,
        relPaths: ["01_概念策划/故事内核.md"]
      });

      const longSecretToken = "VERY_LONG_DIFF_BODY_SENTINEL_DO_NOT_LEAK_WHEN_INCLUDE_DIFFS_FALSE";
      const fakeHostPath = ["C:", "Users", "director", "secret-note.md"].join("\\");
      await fs.writeFile(
        kernelPath,
        `# 故事内核\n\n- 一句话梗概：待审修订 ${longSecretToken} 参考 ${fakeHostPath}\n`,
        "utf8"
      );
      await pushReviewBatch({
        projectRoot,
        title: "待审批次",
        summary: "第二轮调整故事梗概",
        pack: "official-ai-video",
        ide: "codex"
      });

      const scriptPath = path.join(projectRoot, "01_概念策划", "剧本.md");
      await fs.writeFile(
        scriptPath,
        `# 剧本\n\n## 第一场\n\n> 林青说道：“未推送改动 ${longSecretToken}”\n`,
        "utf8"
      );

      treeSpy.mockClear();
      modeSpy.mockClear();
      const avwBefore = await fingerprintDirectory(path.join(projectRoot, ".cranefilm"));

      // Compact default (includeDiffs=false, includeChecks=false)
      const compactRes = await client.callTool({
        name: "get_review_queue_status",
        arguments: { resolvedLimit: 1, resolvedOffset: 0 }
      });
      expect(compactRes.isError).not.toBe(true);
      expect(treeSpy).toHaveBeenCalledTimes(0);
      expect(modeSpy).toHaveBeenCalledTimes(0);
      const { raw: compactRaw, data: compactData } = parseToolJson<McpReviewQueueStatusResult>(compactRes);
      assertNoHostPaths(compactRaw, projectRoot);
      expect(compactRaw).not.toContain(longSecretToken);
      expect(compactData.baselineStatus).toBe("ready");
      expect(compactData.pendingCount).toBe(1);
      expect(compactData.resolvedTotalCount).toBe(1);
      expect(compactData.resolvedBatches).toHaveLength(1);
      expect(compactData.hasUnpushedChanges).toBe(true);
      expect(compactData.unpushedFileCount).toBe(1);
      const pendingFile = compactData.pendingBatches[0]!.files[0]!;
      expect(pendingFile.fieldDiffCount).toBeGreaterThan(0);
      for (const diff of pendingFile.fieldDiffs) {
        expect(diff).not.toHaveProperty("before");
        expect(diff).not.toHaveProperty("after");
        expect(typeof diff.fieldKey).toBe("string");
        expect(typeof diff.label).toBe("string");
        expect(["added", "removed", "modified"]).toContain(diff.kind);
      }

      // Static resource review/queue matches compact tool output (except dynamic unpushed createdAt timestamp)
      const resRead = await client.readResource({ uri: "cranefilm://review/queue" });
      expect(treeSpy).toHaveBeenCalledTimes(0);
      expect(modeSpy).toHaveBeenCalledTimes(0);
      const resText = (resRead.contents[0] as { text: string }).text;
      assertNoHostPaths(resText, projectRoot);
      expect(resText).not.toContain(longSecretToken);
      const resParsed = JSON.parse(resText) as McpReviewQueueStatusResult;
      expect(resParsed.pendingCount).toBe(compactData.pendingCount);
      expect(resParsed.unpushedFileCount).toBe(compactData.unpushedFileCount);
      expect(resParsed.includeDiffs).toBe(false);
      expect(resParsed.includeChecks).toBe(false);

      // includeDiffs=true retains sanitized before/after text
      const detailRes = await client.callTool({
        name: "get_review_queue_status",
        arguments: { includeDiffs: true, includeChecks: false }
      });
      expect(detailRes.isError).not.toBe(true);
      const { raw: detailRaw, data: detailData } = parseToolJson<McpReviewQueueStatusResult>(detailRes);
      assertNoHostPaths(detailRaw, projectRoot);
      expect(detailRaw).toContain(longSecretToken);
      expect(detailRaw).not.toContain(fakeHostPath);
      expect(detailData.pendingBatches[0]!.files[0]!.fieldDiffs[0]).toHaveProperty("after");

      // Zero disk writes under .cranefilm/
      const avwAfter = await fingerprintDirectory(path.join(projectRoot, ".cranefilm"));
      expect(avwAfter).toEqual(avwBefore);
    } finally {
      await close();
    }
  }, 20000);

  test("list_media_status & media/status resource summarize records/references/settings, sanitize signed URLs, and perform zero buildContentTree", async () => {
    const projectRoot = await createPhase4FixtureProject();
    const nowIso = new Date().toISOString();

    await writeMediaRecord(projectRoot, {
      identity: {
        category: "keyframe",
        objectId: "镜头-001",
        purpose: "关键帧-01",
        mediaDir: "04_关键帧生成/场-001/镜头组-001/镜头-001"
      },
      displayName: "镜头 001 关键帧 01",
      source: "generated",
      currentSelection: "镜头-001_关键帧-01_v001_c01.png",
      candidates: [
        {
          version: 1,
          candidate: 1,
          fileName: "镜头-001_关键帧-01_v001_c01.png",
          platformStatus: "completed",
          downloadStatus: "downloaded",
          reviewStatus: "accepted",
          selected: true,
          platform: "dreamina",
          model: "seedream-4.0",
          sourceUrl:
            "https://user:pass@cdn.example.com/bucket/kf-001.png?X-Amz-Signature=deadbeef999&Expires=1899999999&token=secretTok#access_token=abc"
        }
      ],
      createdAt: nowIso,
      updatedAt: nowIso
    });
    await writeMediaRecord(projectRoot, {
      identity: {
        category: "video",
        objectId: "镜头-001",
        purpose: "视频",
        mediaDir: "05_视频生成/场-001/镜头组-001/镜头-001"
      },
      displayName: "镜头 001 视频",
      source: "imported",
      candidates: [
        {
          version: 1,
          candidate: 1,
          fileName: "镜头-001_v001_c01.mp4",
          platformStatus: "completed",
          downloadStatus: "downloaded",
          reviewStatus: "unreviewed",
          selected: false,
          sourceUrl: "https://media.example.org/clips/shot-001.mp4"
        }
      ],
      createdAt: nowIso,
      updatedAt: nowIso
    });
    await writeMediaRecord(projectRoot, {
      identity: {
        category: "character",
        objectId: "chr-000000000000000000000001",
        purpose: "三视图",
        mediaDir: "02_世界设定/角色/林青"
      },
      displayName: "林青",
      source: "imported",
      currentSelection: "linqing_ref.png",
      candidates: [
        {
          version: 1,
          candidate: 1,
          fileName: "linqing_ref.png",
          platformStatus: "completed",
          downloadStatus: "downloaded",
          reviewStatus: "accepted",
          selected: true,
          sourceUrl: "file:///C:/Users/example/linqing.png"
        }
      ],
      createdAt: nowIso,
      updatedAt: nowIso
    });

    await fs.outputJson(path.join(projectRoot, ".cranefilm", "references.json"), {
      version: 1,
      schemaVersion: 1,
      updatedAt: nowIso,
      items: [
        {
          id: "ref-img-1",
          fileName: "mood.png",
          relativePath: "assets/library/references/mood.png",
          kind: "image",
          mediaKind: "image",
          mime: "image/png",
          mimeType: "image/png",
          sha256: "a".repeat(64),
          dHash: "0000000000000000",
          width: 1024,
          height: 576,
          bytes: 1234,
          origin: "external",
          sourceNote: "雨夜参考",
          sourceUrl: "https://oss.example.com/refs/mood.png?OSSAccessKeyId=LTAISECRET&Signature=xyz123",
          crops: [],
          usages: [],
          createdAt: nowIso,
          updatedAt: nowIso
        },
        {
          id: "ref-vid-1",
          fileName: "motion.mp4",
          relativePath: "assets/library/references/motion.mp4",
          kind: "video",
          mediaKind: "video",
          mime: "video/mp4",
          mimeType: "video/mp4",
          sha256: "b".repeat(64),
          dHash: "0000000000000000",
          width: 0,
          height: 0,
          bytes: 4096,
          origin: "external",
          sourceNote: "运镜参考",
          remoteUrl: "https://tos.example.com/v/motion.mp4?X-Tos-Signature=secretTos&key=k1",
          crops: [],
          usages: [],
          createdAt: nowIso,
          updatedAt: nowIso
        },
        {
          id: "ref-doc-1",
          fileName: "brief.pdf",
          relativePath: "assets/library/docs/DOC-0001/raw/brief.pdf",
          kind: "document",
          mediaKind: "document",
          mime: "application/pdf",
          mimeType: "application/pdf",
          sha256: "c".repeat(64),
          dHash: "0000000000000000",
          width: 0,
          height: 0,
          bytes: 2048,
          origin: "external",
          sourceNote: "风格简报",
          sourceId: "DOC-0001",
          crops: [],
          usages: [],
          createdAt: nowIso,
          updatedAt: nowIso
        }
      ]
    });

    const treeSpy = vi.spyOn(contentTreeModule, "buildContentTree");
    const modeSpy = vi.spyOn(contentTreeModule, "resolveContentMode");

    const { client, close } = await connectTestMcpClient(projectRoot);
    try {
      const toolRes = await client.callTool({ name: "list_media_status", arguments: {} });
      expect(toolRes.isError).not.toBe(true);
      expect(treeSpy).toHaveBeenCalledTimes(0);
      expect(modeSpy).toHaveBeenCalledTimes(0);

      const { raw, data } = parseToolJson<McpMediaStatusResult>(toolRes);
      assertNoHostPaths(raw, projectRoot);
      // Zero credential or signed query token leakage
      for (const secret of ["deadbeef999", "secretTok", "LTAISECRET", "xyz123", "secretTos", "user:pass", "access_token"]) {
        expect(raw).not.toContain(secret);
      }

      expect(data.ok).toBe(true);
      expect(data.records.totalRecords).toBe(3);
      expect(data.records.selectedRecords).toBe(2);
      expect(data.records.byCategory.keyframe.selectedRecords).toBe(1);
      expect(data.records.byCategory.video.records).toBe(1);
      expect(data.records.byCategory.setting.records).toBe(1);

      const kfRec = data.records.items.find((item) => item.category === "keyframe")!;
      expect(kfRec.latestCandidate?.sourceUrl).toBe("https://cdn.example.com/bucket/kf-001.png");
      expect(kfRec.latestCandidate?.sourceUrlRedacted).toBe(true);

      const vidRec = data.records.items.find((item) => item.category === "video")!;
      expect(vidRec.latestCandidate?.sourceUrl).toBe("https://media.example.org/clips/shot-001.mp4");
      expect(vidRec.latestCandidate?.sourceUrlRedacted).toBeUndefined();

      const charRec = data.records.items.find((item) => item.category === "character")!;
      expect(charRec.latestCandidate?.sourceUrl).toBeUndefined();
      expect(charRec.latestCandidate?.sourceUrlRedacted).toBe(true);

      expect(data.references?.corrupt).toBe(false);
      expect(data.references?.counts).toEqual({ image: 1, video: 1, document: 1 });
      const refImg = data.references?.items.find((i) => i.id === "ref-img-1")!;
      expect(refImg.sourceUrl).toBe("https://oss.example.com/refs/mood.png");
      expect(refImg.sourceUrlRedacted).toBe(true);
      const refVid = data.references?.items.find((i) => i.id === "ref-vid-1")!;
      expect(refVid.sourceUrl).toBe("https://tos.example.com/v/motion.mp4");
      expect(refVid.sourceUrlRedacted).toBe(true);

      // Step 2 setting entities: 林青 has image (deduped against 01_服装备注.md), 雨夜茶馆 missing image
      expect(data.settings?.totalEntities).toBe(2);
      expect(data.settings?.withSettingImageCount).toBe(1);
      expect(data.settings?.missingSettingImageCount).toBe(1);
      const linQing = data.settings?.entities.find((e) => e.name === "林青")!;
      expect(linQing.hasSettingImage).toBe(true);
      expect(linQing.localImages).toEqual(["02_世界设定/角色/林青/linqing_ref.png"]);
      const teaHouse = data.settings?.entities.find((e) => e.name === "雨夜茶馆")!;
      expect(teaHouse.hasSettingImage).toBe(false);

      // Resource cranefilm://media/status matches tool output identically
      const resRead = await client.readResource({ uri: "cranefilm://media/status" });
      expect(treeSpy).toHaveBeenCalledTimes(0);
      expect(modeSpy).toHaveBeenCalledTimes(0);
      const resParsed = JSON.parse((resRead.contents[0] as { text: string }).text) as McpMediaStatusResult;
      expect(resParsed).toEqual(data);

      // Optional flags omit references / settings
      const minimalRes = await client.callTool({
        name: "list_media_status",
        arguments: { includeReferences: false, includeSettings: false }
      });
      const { data: minimalData } = parseToolJson<McpMediaStatusResult>(minimalRes);
      expect(minimalData.references).toBeUndefined();
      expect(minimalData.settings).toBeUndefined();
    } finally {
      await close();
    }
  }, 20000);

  test("get_dreamina_status & dreamina/status resource return public binding summary with zero disk writes", async () => {
    const projectRoot = await createPhase4FixtureProject();
    const treeSpy = vi.spyOn(contentTreeModule, "buildContentTree");
    const modeSpy = vi.spyOn(contentTreeModule, "resolveContentMode");

    const { client, close } = await connectTestMcpClient(projectRoot);
    try {
      // Missing .cranefilm/dreamina-bindings.json -> does NOT create .cranefilm/
      const emptyRes = await client.callTool({ name: "get_dreamina_status", arguments: {} });
      expect(emptyRes.isError).not.toBe(true);
      const { data: emptyData } = parseToolJson<McpDreaminaStatusResult>(emptyRes);
      expect(emptyData.ok).toBe(true);
      expect(emptyData.exists).toBe(false);
      expect(emptyData.bound).toBe(false);
      expect(emptyData.referenceCount).toBe(0);
      expect(await fs.pathExists(path.join(projectRoot, ".cranefilm"))).toBe(false);

      // Bind canvas & record reference fingerprint
      await bindDreaminaCanvas(projectRoot, {
        canvasId: "canvas-phase4-001",
        title: "雨夜茶馆测试画布",
        webUrl: "https://jimeng.jianying.com/ai-tool/canvas/canvas-phase4-001"
      });
      await upsertDreaminaReference(projectRoot, {
        sha256: "f".repeat(64),
        canvasId: "canvas-phase4-001",
        resourceId: "res-001",
        nodeId: "node-001",
        mediaType: "image",
        relativePath: "02_世界设定/角色/林青/linqing_ref.png"
      });

      const boundRes = await client.callTool({ name: "get_dreamina_status", arguments: {} });
      expect(boundRes.isError).not.toBe(true);
      const { raw: boundRaw, data: boundData } = parseToolJson<McpDreaminaStatusResult>(boundRes);
      assertNoHostPaths(boundRaw, projectRoot);
      expect(boundData.ok).toBe(true);
      expect(boundData.exists).toBe(true);
      expect(boundData.corrupt).toBe(false);
      expect(boundData.bound).toBe(true);
      expect(boundData.canvas?.canvasId).toBe("canvas-phase4-001");
      expect(boundData.referenceCount).toBe(1);
      expect(boundData.references[0]).toMatchObject({
        sha256: "f".repeat(64),
        resourceId: "res-001",
        nodeId: "node-001",
        relativePath: "02_世界设定/角色/林青/linqing_ref.png"
      });

      // Resource cranefilm://dreamina/status equals tool output identically
      const resRead = await client.readResource({ uri: "cranefilm://dreamina/status" });
      const resParsed = JSON.parse((resRead.contents[0] as { text: string }).text) as McpDreaminaStatusResult;
      expect(resParsed).toEqual(boundData);
      expect(treeSpy).toHaveBeenCalledTimes(0);
      expect(modeSpy).toHaveBeenCalledTimes(0);
    } finally {
      await close();
    }
  }, 20000);

  test("D4 + Zero-Write Torture: corrupt project.config.yaml, .cranefilm/references.json, .cranefilm/dreamina-bindings.json & baseline return corrupt flags with ZERO .corrupt-*.bak or lock files", async () => {
    const projectRoot = await createPhase4FixtureProject("Corrupt Zero Write Project");
    // Corrupt project.config.yaml
    await fs.writeFile(path.join(projectRoot, "project.config.yaml"), "pack: [invalid: yaml:\n", "utf8");
    // Corrupt .cranefilm/references.json, .cranefilm/dreamina-bindings.json, .cranefilm/review-baseline/manifest.json
    await fs.outputFile(path.join(projectRoot, ".cranefilm", "references.json"), "{corrupt-references-json", "utf8");
    await fs.outputFile(
      path.join(projectRoot, ".cranefilm", "dreamina-bindings.json"),
      JSON.stringify({ schemaVersion: 1, access_token: "leaked-token", canvas: null, references: {} }),
      "utf8"
    );
    await fs.outputFile(
      path.join(projectRoot, ".cranefilm", "review-baseline", "manifest.json"),
      "{corrupt-baseline",
      "utf8"
    );

    const avwDir = path.join(projectRoot, ".cranefilm");
    const avwBefore = await fingerprintDirectory(avwDir);

    const { client, close } = await connectTestMcpClient(projectRoot);
    try {
      // All 5 tools & 3 resources work cleanly under corrupt project.config.yaml + corrupt .cranefilm JSONs
      const freshnessRes = await client.callTool({ name: "check_project_freshness", arguments: {} });
      expect(freshnessRes.isError).not.toBe(true);
      assertNoHostPaths((freshnessRes.content as Array<{ text: string }>)[0]!.text, projectRoot);

      const lintRes = await client.callTool({ name: "lint_project_prompts", arguments: {} });
      expect(lintRes.isError).not.toBe(true);
      assertNoHostPaths((lintRes.content as Array<{ text: string }>)[0]!.text, projectRoot);

      const queueToolRes = await client.callTool({ name: "get_review_queue_status", arguments: {} });
      expect(queueToolRes.isError).not.toBe(true);
      const { raw: queueRaw, data: queueData } = parseToolJson<McpReviewQueueStatusResult>(queueToolRes);
      assertNoHostPaths(queueRaw, projectRoot);
      expect(queueData.ok).toBe(false);
      expect(queueData.baselineCorrupt).toBe(true);

      const mediaToolRes = await client.callTool({ name: "list_media_status", arguments: {} });
      expect(mediaToolRes.isError).not.toBe(true);
      const { raw: mediaRaw, data: mediaData } = parseToolJson<McpMediaStatusResult>(mediaToolRes);
      assertNoHostPaths(mediaRaw, projectRoot);
      expect(mediaData.ok).toBe(false);
      expect(mediaData.references?.corrupt).toBe(true);

      const dreaminaToolRes = await client.callTool({ name: "get_dreamina_status", arguments: {} });
      expect(dreaminaToolRes.isError).not.toBe(true);
      const { raw: dreaminaRaw, data: dreaminaData } = parseToolJson<McpDreaminaStatusResult>(dreaminaToolRes);
      assertNoHostPaths(dreaminaRaw, projectRoot);
      expect(dreaminaRaw).not.toContain("leaked-token");
      expect(dreaminaData.ok).toBe(false);
      expect(dreaminaData.corrupt).toBe(true);

      // Read all 3 static resources under corrupt config & corrupt .cranefilm files
      for (const uri of [
        "cranefilm://review/queue",
        "cranefilm://media/status",
        "cranefilm://dreamina/status"
      ]) {
        const readRes = await client.readResource({ uri });
        const text = (readRes.contents[0] as { text: string }).text;
        assertNoHostPaths(text, projectRoot);
        expect(text).not.toContain("leaked-token");
      }

      // CRITICAL: ZERO .corrupt-*.bak files, ZERO lock files, ZERO mutations inside .cranefilm/
      const avwAfter = await fingerprintDirectory(avwDir);
      expect(avwAfter).toEqual(avwBefore);
      const avwEntries = await fs.readdir(avwDir);
      expect(avwEntries.some((name) => name.includes(".corrupt-") || name.endsWith(".bak") || name.endsWith(".lock"))).toBe(
        false
      );
    } finally {
      await close();
    }
  }, 20000);

  test("sanitizeExternalUrlForMcp strips credentials, queries, hashes, and rejects non-http(s)", () => {
    expect(sanitizeExternalUrlForMcp("https://cdn.example.com/a/b.png")).toEqual({
      url: "https://cdn.example.com/a/b.png",
      redacted: false
    });
    expect(
      sanitizeExternalUrlForMcp("https://u:p@cdn.example.com/a/b.png?X-Amz-Signature=abc&token=123#frag=1")
    ).toEqual({
      url: "https://cdn.example.com/a/b.png",
      redacted: true
    });
    expect(sanitizeExternalUrlForMcp("file:///C:/Users/example/a.png")).toEqual({ redacted: true });
    expect(sanitizeExternalUrlForMcp("not a url")).toEqual({ redacted: true });
    expect(sanitizeExternalUrlForMcp(undefined)).toEqual({ redacted: false });
  });

  test("P0-1 & P2-2 & P2-6 回归：get_dreamina_status 纵深脱敏 webUrl、未下载设定候选不误判 hasSettingImage、跳过软链设定目录、协作矩阵口径齐全", async () => {
    const projectRoot = await createPhase4FixtureProject("Phase4 Hardening");
    const nowIso = new Date().toISOString();

    // 1. P0-1: 即梦画布 webUrl 携带非禁用查询参数与片段时，MCP 输出仍经 sanitizeExternalUrlForMcp 纵深剥离
    await bindDreaminaCanvas(projectRoot, {
      canvasId: "canvas-defense-01",
      title: "纵深脱敏画布",
      webUrl: "https://jimeng.jianying.com/ai-tool/canvas/canvas-defense-01?tab=main&view=grid#panel-2"
    });

    // 2. P2-2: 雨夜茶馆仅有失败/未下载候选且无本地图片时，downloadedCount=0 且 hasSettingImage=false
    await writeMediaRecord(projectRoot, {
      identity: {
        category: "scene",
        objectId: "scn-000000000000000000000001",
        purpose: "场景图",
        mediaDir: "02_世界设定/场景/雨夜茶馆"
      },
      displayName: "雨夜茶馆",
      source: "generated",
      candidates: [
        {
          version: 1,
          candidate: 1,
          fileName: "雨夜茶馆_场景图_v001_c01.png",
          platformStatus: "failed",
          downloadStatus: "not-downloaded",
          reviewStatus: "unreviewed",
          selected: false
        }
      ],
      createdAt: nowIso,
      updatedAt: nowIso
    });

    // 3. P2-2: 符号链接的 02_世界设定/道具 类别目录必须被 lstat 跳过，绝不泄露外部目录内容
    const outsidePropDir = await makeTempDir("avw-outside-prop-");
    await fs.ensureDir(path.join(outsidePropDir, "外泄道具"));
    await fs.writeFile(
      path.join(outsidePropDir, "外泄道具", "00_外泄道具.md"),
      "# 外泄道具\n- ID：prp-000000000000000000000099\n",
      "utf8"
    );
    await fs.writeFile(path.join(outsidePropDir, "外泄道具", "leak.png"), Buffer.from("fake-png"));
    const propLinkDir = path.join(projectRoot, "02_世界设定", "道具");
    await fs.symlink(outsidePropDir, propLinkDir, process.platform === "win32" ? "junction" : "dir");

    const { client, close } = await connectTestMcpClient(projectRoot);
    try {
      const dreaminaRes = await client.callTool({ name: "get_dreamina_status", arguments: {} });
      expect(dreaminaRes.isError).not.toBe(true);
      const { raw: dreaminaRaw, data: dreaminaData } = parseToolJson<McpDreaminaStatusResult>(dreaminaRes);
      expect(dreaminaData.canvas?.webUrl).toBe("https://jimeng.jianying.com/ai-tool/canvas/canvas-defense-01");
      expect(dreaminaRaw).not.toContain("tab=main");
      expect(dreaminaRaw).not.toContain("panel-2");

      const mediaRes = await client.callTool({ name: "list_media_status", arguments: {} });
      expect(mediaRes.isError).not.toBe(true);
      const { data: mediaData } = parseToolJson<McpMediaStatusResult>(mediaRes);
      const teaHouse = mediaData.settings?.entities.find((e) => e.name === "雨夜茶馆")!;
      expect(teaHouse.candidateCount).toBe(1);
      expect(teaHouse.downloadedCount).toBe(0);
      expect(teaHouse.selectedCount).toBe(0);
      expect(teaHouse.hasSettingImage).toBe(false);
      // 软链道具目录被跳过，不包含外泄道具
      expect(mediaData.settings?.entities.some((e) => e.name === "外泄道具")).toBe(false);
    } finally {
      await close();
    }

    // 4. P2-6: 共享工作区与官方示例的 边界与交接.md 均完整包含新增 6 项只读工具与 3 项静态资源口径
    const repoRoot = path.resolve(import.meta.dirname, "..", "..", "..");
    const exampleBoundary = await fs.readFile(
      path.join(repoRoot, "examples", "官方示例-云上早市", "文档", "智能体工作区", "边界与交接.md"),
      "utf8"
    );
    const expectedTokens = [
      "analyze_impact",
      "check_project_freshness",
      "lint_project_prompts",
      "get_review_queue_status",
      "list_media_status",
      "get_dreamina_status",
      "review/queue",
      "media/status",
      "dreamina/status"
    ];
    for (const token of expectedTokens) {
      expect(sharedAiWorkspaceDocs["边界与交接.md"]).toContain(token);
      expect(exampleBoundary).toContain(token);
    }
  }, 20000);

  test("I-03 回归：4 镜多文件 2 批次默认 includeDiffs:false 时 get_review_queue_status 与 review/queue 响应体积紧凑（< 20 KB），includeDiffs:true 仍返回完整明细", async () => {
    const projectRoot = await createPhase4FixtureProject("Phase4 Compact Queue");

    // 补齐 4 镜多文件结构（镜头 001..004 + Step 6 + Step 7）并先建初始空基线，模拟真实全量首推 + 二次改稿 2 批次
    await initReviewBaseline(projectRoot);

    for (const shotNum of ["002", "003", "004"]) {
      const shotDir = path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", `镜头-${shotNum}`);
      await fs.ensureDir(shotDir);
      await fs.writeFile(
        path.join(shotDir, `00_镜头-${shotNum}.md`),
        [
          `# 镜头 ${shotNum}：雨夜茶馆推进`,
          "",
          `- 观看顺序：${Number(shotNum)}`,
          "- 目标时长：12 秒",
          "- 参考来源：00_林青.md",
          ""
        ].join("\n"),
        "utf8"
      );
      await fs.writeFile(
        path.join(shotDir, "分镜-01.md"),
        [
          `# 分镜-01：镜头 ${shotNum} 动作段`,
          "",
          "## 一、本段正文（画面与动作）",
          "",
          "- **景别与视角**：中景，[@林青](ref:chr-000000000000000000000001) 站在雨夜木窗旁。",
          "- **人物与位置**：[@林青](ref:chr-000000000000000000000001) 端起青瓷茶盏。",
          "",
          "## 二、本段关键帧",
          "",
          "#### 关键帧 01",
          "",
          "- 对应分镜：分镜 1",
          `- 关键时刻：镜头 ${shotNum} 抬手瞬间`,
          "",
          "```text",
          `[@林青](ref:chr-000000000000000000000001) 在雨夜茶馆木窗旁抬手端茶，光影克制，细节完整。`,
          "```",
          "",
          "## 三、视频提示词片段",
          "",
          "```text",
          `镜头1：中景，[@林青](ref:chr-000000000000000000000001) 端起青瓷茶盏，无配乐、无字幕。`,
          "```",
          ""
        ].join("\n"),
        "utf8"
      );
    }
    for (const fileName of ["00_执行计划.md", "01_图片执行计划.md", "02_视频执行计划.md"]) {
      await fs.writeFile(path.join(projectRoot, "06_执行计划", fileName), `# ${fileName}\n\n- 目标：4 镜联排执行。\n`, "utf8");
    }
    await assembleContentTree(projectRoot, { force: true, skipBackup: true });

    // 第 1 批次：4 镜全量多文件推送（含自动总单与全部新镜头文件）
    const batch1 = await pushReviewBatch({
      projectRoot,
      title: "首轮 4 镜全量初稿",
      summary: "补齐镜头 002-004 与执行计划并完成组装",
      pack: "official-ai-video",
      ide: "codex"
    });
    expect(batch1.batch.files.length).toBeGreaterThanOrEqual(8);

    // 第 2 批次：修改 2 个镜头与故事内核后再次组装并推审
    await fs.writeFile(
      path.join(projectRoot, "01_概念策划", "故事内核.md"),
      "# 故事内核\n\n- 一句话梗概：林青雨夜赴茶馆送信，暗藏密信反转。\n",
      "utf8"
    );
    await fs.appendFile(
      path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "镜头-002", "分镜-01.md"),
      "\n- **补充节奏**：停顿半拍后落杯。\n",
      "utf8"
    );
    await assembleContentTree(projectRoot, { force: true, skipBackup: true });
    await pushReviewBatch({
      projectRoot,
      title: "二轮节奏精修",
      summary: "细化故事梗概与镜头 002 停顿节奏",
      pack: "official-ai-video",
      ide: "codex"
    });

    const { client, close } = await connectTestMcpClient(projectRoot);
    try {
      const compactRes = await client.callTool({ name: "get_review_queue_status", arguments: {} });
      expect(compactRes.isError).not.toBe(true);
      const { raw: compactRaw, data: compactData } = parseToolJson<McpReviewQueueStatusResult>(compactRes);
      const compactBytes = Buffer.byteLength(compactRaw, "utf8");
      expect(compactBytes).toBeLessThan(20_000);
      expect(compactData.pendingCount).toBe(2);
      expect(compactData.includeDiffs).toBe(false);
      expect(compactData.includeChecks).toBe(false);
      for (const batch of compactData.pendingBatches) {
        expect(batch.checks).toHaveProperty("detailsIncluded", false);
        for (const file of batch.files) {
          expect(file.baselineSha256).toBeUndefined();
          expect(file.currentSha256).toBeUndefined();
          expect(Object.keys(file.lineDiffSummary).sort()).toEqual(["added", "removed"]);
          if (file.fieldDiffCount > file.fieldDiffs.length) {
            expect(file.truncatedFieldDiffCount).toBe(file.fieldDiffCount - file.fieldDiffs.length);
          }
        }
      }

      const resRead = await client.readResource({ uri: "cranefilm://review/queue" });
      const resText = (resRead.contents[0] as { text: string }).text;
      expect(Buffer.byteLength(resText, "utf8")).toBeLessThan(20_000);

      // includeDiffs: true 与 includeChecks: true 仍按需返回完整明细
      const fullRes = await client.callTool({
        name: "get_review_queue_status",
        arguments: { includeDiffs: true, includeChecks: true }
      });
      expect(fullRes.isError).not.toBe(true);
      const { raw: fullRaw, data: fullData } = parseToolJson<McpReviewQueueStatusResult>(fullRes);
      expect(Buffer.byteLength(fullRaw, "utf8")).toBeGreaterThan(compactBytes);
      expect(fullData.pendingBatches[0]!.checks).toHaveProperty("verifyIssues");
      const firstModified = fullData.pendingBatches[0]!.files.find((f) => f.fieldDiffCount > 0)!;
      expect(firstModified.fieldDiffs.length).toBe(firstModified.fieldDiffCount);
      expect(firstModified.fieldDiffs[0]).toHaveProperty("after");

      // P2-4 回归：Zod Schema 描述如实写明默认 false 的 checks 精简与 fieldDiffs 截断行为
      const listed = await client.listTools();
      const reviewTool = listed.tools.find((t) => t.name === "get_review_queue_status");
      const props = (reviewTool?.inputSchema as { properties?: Record<string, { description?: string }> } | undefined)?.properties;
      expect(props?.includeChecks?.description).toContain("detailsIncluded: false");
      expect(props?.includeDiffs?.description).toContain("truncatedFieldDiffCount");
    } finally {
      await close();
    }
  }, 30000);
});
