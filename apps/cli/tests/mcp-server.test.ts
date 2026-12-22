import fs from "fs-extra";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import * as contentTreeModule from "../src/lib/content-tree.js";
import { buildMcpContext, createMcpPathSanitizer, redactLocalPathsForMcp } from "../src/lib/mcp/context.js";
import { buildMcpPrompts } from "../src/lib/mcp/prompts.js";
import { buildMcpProjectSummary, buildMcpResources, listStaticMcpResourceDescriptors } from "../src/lib/mcp/resources.js";
import { createAiVideoMcpServer } from "../src/lib/mcp/server.js";
import { buildMcpTools, type McpListShotsResult } from "../src/lib/mcp/tools.js";

const tempRoots: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(tempRoots.splice(0).map((dir) => fs.remove(dir)));
});

async function createChineseMcpProject(): Promise<string> {
  const projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), "ai-video-workflow-mcp-server-cn-"));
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
  for (const dir of ["01_概念策划", "02_世界设定", "03_分镜与镜头", "04_关键帧生成", "05_视频生成", "06_执行计划"]) {
    await fs.ensureDir(path.join(projectRoot, dir));
  }
  const shotDir = path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "镜头-001");
  await fs.ensureDir(shotDir);
  await fs.writeFile(path.join(projectRoot, "03_分镜与镜头", "场-001", "00_场总览.md"), "# 场-001 场总览\n", "utf8");
  await fs.writeFile(path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "00_镜头组总览.md"), "# 镜头组-001 镜头组总览\n", "utf8");
  await fs.writeFile(
    path.join(shotDir, "00_镜头-001.md"),
    [
      "# 镜头 001",
      "",
      "- 观看顺序：1",
      "- 目标时长：15 秒"
    ].join("\n"),
    "utf8"
  );
  await fs.writeFile(
    path.join(shotDir, "分镜-01.md"),
    [
      "# 分镜-01：第 1 段",
      "",
      "## 一、本段正文（画面与动作）",
      "",
      "- **景别与视角**：中景。",
      "",
      "## 二、本段关键帧",
      "",
      "#### 关键帧 01",
      "",
      "- 对应分镜：分镜 1",
      "- 关键时刻：起势"
    ].join("\n"),
    "utf8"
  );
  await fs.writeFile(path.join(projectRoot, "04_关键帧生成", "00_图片发片提示词总单.md"), "# 图片发片提示词总单\n", "utf8");
  await fs.writeFile(path.join(projectRoot, "05_视频生成", "00_视频发片提示词总单.md"), "# 视频发片提示词总单\n", "utf8");
  return projectRoot;
}

describe("MCP resources", () => {
  test("exposes stable project and shot resource URIs", async () => {
    const projectRoot = await createChineseMcpProject();
    const context = await buildMcpContext({ projectRoot, pack: "official-ai-video" });
    const resources = buildMcpResources(context);

    expect(resources.map((resource) => resource.uri)).toEqual(
      expect.arrayContaining([
        "ai-video-workflow://project/summary",
        "ai-video-workflow://project/config",
        "ai-video-workflow://pack/official-ai-video/overview",
        "ai-video-workflow://workflow/steps",
        "ai-video-workflow://workflow/step/1",
        "ai-video-workflow://workflow/step/6",
        "ai-video-workflow://workflow/step/7",
        "ai-video-workflow://shots/index",
        "ai-video-workflow://shots/shot-001",
        "ai-video-workflow://handoff/project",
        "ai-video-workflow://verification/commands"
      ])
    );
    expect(JSON.stringify(resources)).not.toMatch(/[A-Z]:\\|[A-Z]:\/|file:\/\/|vscode:\/\//);
    expect(JSON.stringify(resources)).toContain("_views/obsidian");
    expect(JSON.stringify(resources)).toContain("观看层");
  });

  test("handoff resource omits empty commas for 0-keyframe shots and lists all multiple keyframes", async () => {
    const projectRoot = await createChineseMcpProject();
    const baseContext = await buildMcpContext({ projectRoot, pack: "official-ai-video" });
    const resources = buildMcpResources({
      ...baseContext,
      shots: [
        {
          id: "shot-001",
          groupId: "group-001",
          title: "0帧镜头",
          sourcePaths: {
            storyboard: "内容/场-001/镜头组-001/镜头-001/00_镜头-001.md",
            imagePrompt: "",
            imagePrompts: [],
            videoPrompt: "05_视频提示词/镜头组-001/镜头-001.md",
            executionPlan: []
          }
        },
        {
          id: "shot-002",
          groupId: "group-001",
          title: "多帧镜头",
          sourcePaths: {
            storyboard: "内容/场-001/镜头组-001/镜头-002/00_镜头-002.md",
            imagePrompt: "04_图片提示词/镜头组-001/镜头-002-关键帧-01.md",
            imagePrompts: [
              "04_图片提示词/镜头组-001/镜头-002-关键帧-01.md",
              "04_图片提示词/镜头组-001/镜头-002-关键帧-02.md"
            ],
            videoPrompt: "05_视频提示词/镜头组-001/镜头-002.md",
            executionPlan: []
          }
        }
      ]
    });
    const handoff = resources.find((resource) => resource.uri === "ai-video-workflow://handoff/project")?.text ?? "";
    expect(handoff).toContain("- shot-001: 内容/场-001/镜头组-001/镜头-001/00_镜头-001.md, 05_视频提示词/镜头组-001/镜头-001.md");
    expect(handoff).not.toContain(", ,");
    expect(handoff).toContain("镜头-002-关键帧-01.md, 04_图片提示词/镜头组-001/镜头-002-关键帧-02.md");
  });
});

describe("MCP prompts", () => {
  test("exposes handoff prompts that preserve source edit boundaries", () => {
    const prompts = buildMcpPrompts();

    expect(prompts.map((prompt) => prompt.name)).toEqual(
      expect.arrayContaining([
        "review_project",
        "inspect_shot",
        "revise_storyboard",
        "revise_image_prompt",
        "revise_video_prompt",
        "verify_project"
      ])
    );
    expect(prompts).toHaveLength(6);
    expect(JSON.stringify(prompts)).toContain("不要把 _views/obsidian 下的 Obsidian 投影");
    expect(JSON.stringify(prompts)).toContain("_views/obsidian/04_个人笔记/");
    expect(JSON.stringify(prompts)).toContain("_views/obsidian");
    expect(JSON.stringify(prompts)).toContain("不能替代步骤文件");
    expect(JSON.stringify(prompts)).toContain("步骤四");
    for (const prompt of prompts) {
      expect(prompt.template).toContain("凡正式采纳的外部资料须复制进项目对应目录，严禁在正式 `.md` 中写本机绝对路径");
    }
  });
});

describe("MCP tools", () => {
  test("exposes read-only query tools plus review_push write tool with accurate readOnly hints", async () => {
    const projectRoot = await createChineseMcpProject();
    const tools = buildMcpTools({
      projectRoot,
      pack: "official-ai-video",
      ide: "codex"
    });

    expect(tools.map((tool) => tool.name)).toEqual(
      expect.arrayContaining([
        "get_project_summary",
        "list_shots",
        "get_shot_context",
        "run_project_verify",
        "review_push"
      ])
    );
    expect(tools.map((tool) => tool.name)).not.toEqual(
      expect.arrayContaining(["write_file", "sync_project", "export_obsidian", "write_obsidian_view", "run_libtv"])
    );
    for (const tool of tools) {
      expect(tool.readOnly).toBe(tool.name !== "review_push");
    }
  });

  test("review_push MCP tool pushes modified files to .avw/review-queue/ with checks", async () => {
    const projectRoot = await createChineseMcpProject();
    const { initOrReadReviewBaseline } = await import("../src/lib/review-queue.js");
    await initOrReadReviewBaseline(projectRoot);
    await fs.writeFile(
      path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "镜头-001", "00_镜头-001.md"),
      [
        "# 镜头 001",
        "",
        "- 观看顺序：1",
        "- 目标时长：12 秒"
      ].join("\n"),
      "utf8"
    );

    const server = await createAiVideoMcpServer({
      projectRoot,
      pack: "official-ai-video",
      ide: "codex"
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test-client", version: "1.0.0" }, { capabilities: {} });
    await server.connect(serverTransport);
    await client.connect(clientTransport);

    const listed = await client.listTools();
    const pushMeta = listed.tools.find((t) => t.name === "review_push");
    expect(pushMeta?.annotations?.readOnlyHint).toBe(false);

    const callRes = await client.callTool({
      name: "review_push",
      arguments: {
        title: "压缩第 1 镜时长",
        summary: "将镜头 001 目标时长从 15 秒调整为 12 秒"
      }
    });
    const contentList = callRes.content as Array<{ type: string; text: string }>;
    const textItem = contentList[0]!;
    const parsed = JSON.parse(textItem.text) as { batch: { status: string; files: Array<{ relPath: string }> } };
    expect(parsed.batch.status).toBe("pending");
    expect(parsed.batch.files.some((f) => f.relPath === "03_分镜与镜头/场-001/镜头组-001/镜头-001/00_镜头-001.md")).toBe(true);

    await client.close();
  }, 20000);

  test("returns shot context by shot id without writing files", async () => {
    const projectRoot = await createChineseMcpProject();
    const tools = buildMcpTools({
      projectRoot,
      pack: "official-ai-video",
      ide: "codex"
    });
    const tool = tools.find((candidate) => candidate.name === "get_shot_context");

    await expect(tool?.handler({ shotId: "shot-001" })).resolves.toEqual(
      expect.objectContaining({
        id: "shot-001",
        groupId: "group-001",
        sourcePaths: expect.objectContaining({
          imagePrompt: "04_关键帧生成/00_图片发片提示词总单.md",
          imagePrompts: ["04_关键帧生成/00_图片发片提示词总单.md"]
        })
      })
    );
    await expect(tool?.handler({ shotId: "missing-shot" })).rejects.toThrow("Unknown shotId: missing-shot");
  });
});

describe("MCP server", () => {
  test("creates a read-only MCP server from the project context", async () => {
    const projectRoot = await createChineseMcpProject();
    const server = await createAiVideoMcpServer({
      projectRoot,
      pack: "official-ai-video",
      ide: "codex"
    });

    expect(server.server).toBeDefined();
    expect(server.isConnected()).toBe(false);
  });

  test("reports the CLI package version as the MCP server version", async () => {
    const projectRoot = await createChineseMcpProject();
    const server = await createAiVideoMcpServer({
      projectRoot,
      pack: "official-ai-video",
      ide: "codex"
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test-client", version: "1.0.0" }, { capabilities: {} });
    await server.connect(serverTransport);
    await client.connect(clientTransport);

    const serverInfo = await client.getServerVersion();
    expect(serverInfo?.name).toBe("ai-video-workflow");
    expect(serverInfo?.version).toBe("0.1.0");

    await client.close();
  }, 20000);

  test("D1: listResources deduplicates context loading per request (1 tree scan) and refreshes immediately on next request", async () => {
    const projectRoot = await createChineseMcpProject();
    const treeSpy = vi.spyOn(contentTreeModule, "buildContentTree");
    const modeSpy = vi.spyOn(contentTreeModule, "resolveContentMode");

    const server = await createAiVideoMcpServer({
      projectRoot,
      pack: "official-ai-video",
      ide: "codex"
    });
    // D4: startup performs zero disk scans
    expect(treeSpy).toHaveBeenCalledTimes(0);
    expect(modeSpy).toHaveBeenCalledTimes(0);

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test-dedup", version: "1.0.0" }, { capabilities: {} });
    await server.connect(serverTransport);
    await client.connect(clientTransport);

    try {
      const firstList = await client.listResources();
      expect(firstList.resources.some((r) => r.uri === "ai-video-workflow://shots/shot-001")).toBe(true);
      expect(treeSpy).toHaveBeenCalledTimes(1);
      expect(modeSpy).toHaveBeenCalledTimes(1);

      // Immediately add shot-002 on disk without waiting (zero TTL requirement)
      const shot2Dir = path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "镜头-002");
      await fs.ensureDir(shot2Dir);
      await fs.writeFile(path.join(shot2Dir, "00_镜头-002.md"), "# 镜头 002：热新增\n\n- 观看顺序：2\n- 目标时长：10 秒\n", "utf8");
      await fs.writeFile(
        path.join(shot2Dir, "分镜-01.md"),
        "# 分镜-01：热新增段\n\n## 一、本段正文（画面与动作）\n\n- **景别与视角**：全景。\n",
        "utf8"
      );

      const secondList = await client.listResources();
      expect(secondList.resources.some((r) => r.uri === "ai-video-workflow://shots/shot-002")).toBe(true);
      expect(treeSpy).toHaveBeenCalledTimes(2);
      expect(modeSpy).toHaveBeenCalledTimes(2);

      // get_libtv_status tool does not scan the content tree
      treeSpy.mockClear();
      modeSpy.mockClear();
      const libtvRes = await client.callTool({ name: "get_libtv_status", arguments: {} });
      expect(libtvRes.isError).not.toBe(true);
      expect(treeSpy).toHaveBeenCalledTimes(0);
      expect(modeSpy).toHaveBeenCalledTimes(0);
    } finally {
      await client.close();
    }
  }, 20000);

  test("D4: damaged project.config.yaml still handshakes, lists static resources safely, and diagnoses via run_project_verify", async () => {
    const parent = await fs.mkdtemp(path.join(os.tmpdir(), "avw-mcp-broken-"));
    tempRoots.push(parent);
    const projectRoot = path.join(parent, "Broken Config Project");
    await fs.ensureDir(projectRoot);
    await fs.writeFile(path.join(projectRoot, "project.config.yaml"), "pack: [invalid: yaml: :\n", "utf8");

    const server = await createAiVideoMcpServer({
      projectRoot,
      pack: "official-ai-video",
      ide: "codex"
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test-fault-tolerant", version: "1.0.0" }, { capabilities: {} });
    await server.connect(serverTransport);
    await client.connect(clientTransport);

    try {
      const listed = await client.listResources();
      const staticUris = listStaticMcpResourceDescriptors("official-ai-video").map((d) => d.uri);
      expect(listed.resources.map((r) => r.uri)).toEqual(expect.arrayContaining(staticUris));

      const verifyRes = await client.callTool({
        name: "run_project_verify",
        arguments: { includeAdvice: true }
      });
      expect(verifyRes.isError).not.toBe(true);
      const verifyText = (verifyRes.content as Array<{ type: string; text: string }>)[0]!.text;
      expect(verifyText).not.toContain(projectRoot);
      expect(verifyText).not.toMatch(/[A-Z]:\\|[A-Z]:\/|file:\/\/|vscode:\/\//u);
      const verifyParsed = JSON.parse(verifyText) as {
        ok: boolean;
        issues: Array<{ code: string; group?: string; advice?: string[] }>;
      };
      expect(verifyParsed.ok).toBe(false);
      expect(verifyParsed.issues.some((i) => i.code === "invalid-project-config-yaml")).toBe(true);
      const cfgIssue = verifyParsed.issues.find((i) => i.code === "invalid-project-config-yaml")!;
      expect(cfgIssue.group).toBe("Configuration");
      expect(Array.isArray(cfgIssue.advice) && cfgIssue.advice.length > 0).toBe(true);

      // D5: Tool error returns isError: true with sanitized message (no host path)
      const summaryErr = await client.callTool({ name: "get_project_summary", arguments: {} });
      expect(summaryErr.isError).toBe(true);
      const errText = (summaryErr.content as Array<{ type: string; text: string }>)[0]!.text;
      expect(errText).not.toContain(projectRoot);
      expect(errText).not.toMatch(/[A-Z]:\\|[A-Z]:\/|file:\/\/|vscode:\/\//u);

      // D5: Resource read error also redacts host absolute paths
      let readErrMessage = "";
      try {
        await client.readResource({ uri: "ai-video-workflow://project/summary" });
      } catch (error) {
        readErrMessage = error instanceof Error ? error.message : String(error);
      }
      expect(readErrMessage.length).toBeGreaterThan(0);
      expect(readErrMessage).not.toContain(projectRoot);
      expect(readErrMessage).not.toMatch(/[A-Z]:\\|[A-Z]:\/|file:\/\/|vscode:\/\//u);
    } finally {
      await client.close();
    }
  }, 20000);

  test("D3: get_project_summary is lightweight and isomorphic to project/summary, list_shots filters/paginates, run_project_verify accepts step/strict/includeAdvice", async () => {
    const projectRoot = await createChineseMcpProject();
    // Add shot-002 in scene-001/group-001 and shot-003 in scene-002/group-002
    const shot2Dir = path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "镜头-002");
    await fs.ensureDir(shot2Dir);
    await fs.writeFile(path.join(shot2Dir, "00_镜头-002.md"), "# 镜头 002：茶馆对谈\n\n- 观看顺序：2\n- 目标时长：12 秒\n", "utf8");
    await fs.writeFile(
      path.join(shot2Dir, "分镜-01.md"),
      "# 分镜-01：入座\n\n## 一、本段正文（画面与动作）\n\n- **景别与视角**：中景。\n",
      "utf8"
    );

    const scene2GroupDir = path.join(projectRoot, "03_分镜与镜头", "场-002", "镜头组-002");
    const shot3Dir = path.join(scene2GroupDir, "镜头-003");
    await fs.ensureDir(shot3Dir);
    await fs.writeFile(path.join(projectRoot, "03_分镜与镜头", "场-002", "00_场总览.md"), "# 场-002 场总览\n", "utf8");
    await fs.writeFile(path.join(scene2GroupDir, "00_镜头组总览.md"), "# 镜头组-002 镜头组总览\n", "utf8");
    await fs.writeFile(path.join(shot3Dir, "00_镜头-003.md"), "# 镜头 003：雨夜离去\n\n- 观看顺序：3\n- 目标时长：10 秒\n", "utf8");
    await fs.writeFile(
      path.join(shot3Dir, "分镜-01.md"),
      "# 分镜-01：撑伞\n\n## 一、本段正文（画面与动作）\n\n- **景别与视角**：远景。\n\n## 二、本段关键帧\n\n#### 关键帧 01\n\n- 对应分镜：分镜 1\n- 关键时刻：撑伞\n",
      "utf8"
    );

    await fs.outputFile(
      path.join(projectRoot, ".avw", "shot-overrides.json"),
      JSON.stringify(
        {
          version: 1,
          shots: {
            "shot-002": { skipKeyframes: true },
            "shot-003": {
              video: { syncMode: "manual-locked", manualPrompt: "DO_NOT_DUMP_IN_LIST" }
            }
          }
        },
        null,
        2
      ),
      "utf8"
    );

    const server = await createAiVideoMcpServer({
      projectRoot,
      pack: "official-ai-video",
      ide: "codex"
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test-d3", version: "1.0.0" }, { capabilities: {} });
    await server.connect(serverTransport);
    await client.connect(clientTransport);

    try {
      const summaryToolRes = await client.callTool({ name: "get_project_summary", arguments: {} });
      const summaryToolJson = JSON.parse((summaryToolRes.content as Array<{ type: string; text: string }>)[0]!.text) as Record<string, unknown>;
      const summaryResourceRes = await client.readResource({ uri: "ai-video-workflow://project/summary" });
      const summaryResourceJson = JSON.parse((summaryResourceRes.contents[0] as { text: string }).text) as Record<string, unknown>;

      expect(summaryToolJson).toEqual(summaryResourceJson);
      expect(summaryToolJson).not.toHaveProperty("shots");
      expect(summaryToolJson).not.toHaveProperty("libtv");
      expect(summaryToolJson.shotCount).toBe(3);
      expect(summaryToolJson.lockedShotCount).toBe(1);
      expect(summaryToolJson.workflow).toEqual({
        profile: "standard",
        keyframeMode: "all",
        researchStepEnabled: false,
        singleFileShot: false,
        roughCutEnabled: false
      });
      expect(summaryToolJson.libtvSummary).toMatchObject({ available: false, anchorCount: 0 });
      const directCtx = await buildMcpContext({ projectRoot, pack: "official-ai-video" });
      expect(buildMcpProjectSummary(directCtx)).toEqual(summaryToolJson);

      // list_shots default summary view
      const defaultListRes = await client.callTool({ name: "list_shots", arguments: {} });
      const defaultList = JSON.parse((defaultListRes.content as Array<{ type: string; text: string }>)[0]!.text) as McpListShotsResult;
      expect(defaultList.total).toBe(3);
      expect(defaultList.offset).toBe(0);
      expect(defaultList.limit).toBe(50);
      expect(defaultList.hasMore).toBe(false);
      expect(defaultList.items).toHaveLength(3);
      expect(defaultList.items[0]).toEqual({
        id: "shot-001",
        sceneId: "scene-001",
        groupId: "group-001",
        title: "镜头 001",
        storyboardCount: 1,
        keyframeCount: 1,
        storyboardPath: "03_分镜与镜头/场-001/镜头组-001/镜头-001/00_镜头-001.md"
      });
      expect(JSON.stringify(defaultList)).not.toContain("DO_NOT_DUMP_IN_LIST");

      // Filters: sceneId, groupId, query, hasOverrides
      const byScene = JSON.parse(
        ((await client.callTool({ name: "list_shots", arguments: { sceneId: "scene-002" } })).content as Array<{ text: string }>)[0]!.text
      ) as McpListShotsResult;
      expect(byScene.items.map((item) => item.id)).toEqual(["shot-003"]);

      const byGroup = JSON.parse(
        ((await client.callTool({ name: "list_shots", arguments: { groupId: "group-001" } })).content as Array<{ text: string }>)[0]!.text
      ) as McpListShotsResult;
      expect(byGroup.items.map((item) => item.id)).toEqual(["shot-001", "shot-002"]);

      const byQuery = JSON.parse(
        ((await client.callTool({ name: "list_shots", arguments: { query: "茶馆" } })).content as Array<{ text: string }>)[0]!.text
      ) as McpListShotsResult;
      expect(byQuery.items.map((item) => item.id)).toEqual(["shot-002"]);

      const withOverrides = JSON.parse(
        ((await client.callTool({ name: "list_shots", arguments: { hasOverrides: true } })).content as Array<{ text: string }>)[0]!.text
      ) as McpListShotsResult;
      expect(withOverrides.items.map((item) => item.id)).toEqual(["shot-002", "shot-003"]);

      const withoutOverrides = JSON.parse(
        ((await client.callTool({ name: "list_shots", arguments: { hasOverrides: false } })).content as Array<{ text: string }>)[0]!.text
      ) as McpListShotsResult;
      expect(withoutOverrides.items.map((item) => item.id)).toEqual(["shot-001"]);

      // Pagination
      const page1 = JSON.parse(
        ((await client.callTool({ name: "list_shots", arguments: { offset: 1, limit: 1 } })).content as Array<{ text: string }>)[0]!.text
      ) as McpListShotsResult;
      expect(page1.total).toBe(3);
      expect(page1.offset).toBe(1);
      expect(page1.limit).toBe(1);
      expect(page1.hasMore).toBe(true);
      expect(page1.items.map((item) => item.id)).toEqual(["shot-002"]);

      const pageLast = JSON.parse(
        ((await client.callTool({ name: "list_shots", arguments: { offset: 2, limit: 1 } })).content as Array<{ text: string }>)[0]!.text
      ) as McpListShotsResult;
      expect(pageLast.hasMore).toBe(false);
      expect(pageLast.items.map((item) => item.id)).toEqual(["shot-003"]);

      // detail: "full"
      const fullRes = JSON.parse(
        ((await client.callTool({ name: "list_shots", arguments: { sceneId: "scene-002", detail: "full" } })).content as Array<{ text: string }>)[0]!.text
      ) as McpListShotsResult;
      expect(fullRes.items[0]).toHaveProperty("sourcePaths");
      expect(fullRes.items[0]).toHaveProperty("storyboards");

      // run_project_verify with step + strict + includeAdvice
      const verifyStep1 = JSON.parse(
        ((await client.callTool({ name: "run_project_verify", arguments: { step: 1, strict: true, includeAdvice: true } })).content as Array<{ text: string }>)[0]!.text
      ) as { ok: boolean; issues: Array<{ code: string; group?: string; advice?: string[] }> };
      expect(Array.isArray(verifyStep1.issues)).toBe(true);
      for (const issue of verifyStep1.issues) {
        expect(typeof issue.group).toBe("string");
        expect(Array.isArray(issue.advice)).toBe(true);
      }
    } finally {
      await client.close();
    }
  }, 20000);

  test("D5: review_push sanitizes host absolute paths in MCP response while preserving disk batch and relative paths", async () => {
    const projectRoot = await createChineseMcpProject();
    const { initOrReadReviewBaseline } = await import("../src/lib/review-queue.js");
    await initOrReadReviewBaseline(projectRoot);

    const leakedWinPath = ["C:", "Users", "secret", "ref.png"].join("\\");
    const leakedPosixPath = ["", "Users", "secret", "clip.mp4"].join("/");
    const shot1Rel = "03_分镜与镜头/场-001/镜头组-001/镜头-001/00_镜头-001.md";
    await fs.writeFile(
      path.join(projectRoot, ...shot1Rel.split("/")),
      [
        "# 镜头 001",
        "",
        `- 观看顺序：1`,
        `- 目标时长：12 秒`,
        `- 备注：误贴了 [绝对图](${leakedWinPath}) 与 ${leakedPosixPath} 和 ${projectRoot}`
      ].join("\n"),
      "utf8"
    );

    const server = await createAiVideoMcpServer({
      projectRoot,
      pack: "official-ai-video",
      ide: "codex"
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test-d5-review-push", version: "1.0.0" }, { capabilities: {} });
    await server.connect(serverTransport);
    await client.connect(clientTransport);

    try {
      const res = await client.callTool({
        name: "review_push",
        arguments: {
          title: "测试路径脱敏",
          summary: "验证 MCP 返回副本不包含本机绝对路径"
        }
      });
      expect(res.isError).not.toBe(true);
      const rawText = (res.content as Array<{ type: string; text: string }>)[0]!.text;
      expect(rawText).not.toContain(projectRoot);
      expect(rawText).not.toContain(leakedWinPath);
      expect(rawText).not.toContain(leakedPosixPath);
      expect(rawText).not.toMatch(/[A-Z]:\\|[A-Z]:\/|file:\/\/|vscode:\/\//u);

      const parsed = JSON.parse(rawText) as {
        batchRelPath: string;
        batch: { files: Array<{ relPath: string }> };
      };
      // Chinese relative paths must stay intact (not corrupted into <redacted-local-path>)
      expect(parsed.batch.files.some((f) => f.relPath === shot1Rel)).toBe(true);

      // Disk batch file remains unmodified for Desktop consumption
      const diskBatch = await fs.readFile(path.join(projectRoot, ...parsed.batchRelPath.split("/")), "utf8");
      expect(diskBatch).toContain("secret");
    } finally {
      await client.close();
    }
  }, 20000);

  test("P2-6: 路径脱敏保留中文感叹号/问号/省略号（！？…）并脱敏紧邻中文的 Unix 绝对路径，同时保护中文相对路径", () => {
    const fakeRoot = path.join(os.tmpdir(), "avw-p2-6-proj");
    const sanitizer = createMcpPathSanitizer(fakeRoot);
    const winSecret = ["C:", "Users", "director", "ref.png"].join("\\");
    const posixSecret = ["", "Users", "director", "ref.png"].join("/");
    const mntSecret = "/mnt/data/secret/shot.png";
    const cnRelPath = "03_分镜与镜头/场-001/镜头组-001/镜头-001/00_镜头-001.md";

    expect(redactLocalPathsForMcp(`请看 ${winSecret}！`)).toBe("请看 <redacted-local-path>！");
    expect(redactLocalPathsForMcp(`路径是 ${posixSecret}？`)).toBe("路径是 <redacted-local-path>？");
    expect(redactLocalPathsForMcp(`详见 ${posixSecret}…`)).toBe("详见 <redacted-local-path>…");
    expect(redactLocalPathsForMcp(`紧邻中文${mntSecret}！`)).toBe("紧邻中文<redacted-local-path>！");
    expect(sanitizer.sanitizeText(`项目根${fakeRoot}！问题${fakeRoot}？省略${fakeRoot}…`)).toBe("项目根.！问题.？省略.…");
    // 中文相对项目路径必须 100% 保持原样不被误伤
    expect(redactLocalPathsForMcp(cnRelPath)).toBe(cnRelPath);
    expect(sanitizer.sanitizeText(`参考 ${cnRelPath}！`)).toBe(`参考 ${cnRelPath}！`);
  });
});
