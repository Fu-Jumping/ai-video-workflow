import fs from "fs-extra";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { buildMcpContext } from "../src/lib/mcp/context.js";
import { buildMcpPrompts } from "../src/lib/mcp/prompts.js";
import { buildMcpResources } from "../src/lib/mcp/resources.js";
import { createAiVideoMcpServer } from "../src/lib/mcp/server.js";
import { buildMcpTools } from "../src/lib/mcp/tools.js";

const tempRoots: string[] = [];

afterEach(async () => {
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
  for (const dir of ["01_概念策划", "02_世界设定", "03_分镜脚本", "04_图片提示词", "05_视频提示词", "06_执行计划", "内容"]) {
    await fs.ensureDir(path.join(projectRoot, dir));
  }
  for (const step of ["04_图片提示词", "05_视频提示词"]) {
    await fs.ensureDir(path.join(projectRoot, step, "镜头组-001"));
  }
  const shotDir = path.join(projectRoot, "内容", "场-001", "镜头组-001", "镜头-001");
  await fs.ensureDir(shotDir);
  await fs.writeFile(path.join(projectRoot, "内容", "场-001", "00_场总览.md"), "# 场-001 场总览\n", "utf8");
  await fs.writeFile(path.join(projectRoot, "内容", "场-001", "镜头组-001", "00_镜头组总览.md"), "# 镜头组-001 镜头组总览\n", "utf8");
  await fs.writeFile(
    path.join(shotDir, "00_镜头-001.md"),
    [
      "# 镜头 001",
      "",
      "- 观看顺序：1",
      "- 目标时长：15 秒",
      "- 图片提示词：[镜头-001-关键帧](../../../../04_图片提示词/镜头组-001/镜头-001-关键帧-01.md)",
      "- 视频提示词：[镜头-001](../../../../05_视频提示词/镜头组-001/镜头-001.md)"
    ].join("\n"),
    "utf8"
  );
  await fs.writeFile(path.join(shotDir, "分镜-01.md"), "# 分镜-01：第 1 段\n\n## 一、本段正文（画面与动作）\n\n- **景别与视角**：中景。\n", "utf8");
  await fs.writeFile(path.join(projectRoot, "04_图片提示词", "镜头组-001", "镜头-001-关键帧-01.md"), "# 镜头 001 关键帧\n", "utf8");
  await fs.writeFile(path.join(projectRoot, "05_视频提示词", "镜头组-001", "镜头-001.md"), "# 镜头 001 视频\n", "utf8");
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
    expect(JSON.stringify(prompts)).toContain("不要把 _views/obsidian 下的 Obsidian 投影");
    expect(JSON.stringify(prompts)).toContain("_views/obsidian");
    expect(JSON.stringify(prompts)).toContain("不能替代步骤文件");
    expect(JSON.stringify(prompts)).toContain("步骤四");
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
      path.join(projectRoot, "内容", "场-001", "镜头组-001", "镜头-001", "00_镜头-001.md"),
      [
        "# 镜头 001",
        "",
        "- 观看顺序：1",
        "- 目标时长：12 秒",
        "- 图片提示词：[镜头-001-关键帧](../../../../04_图片提示词/镜头组-001/镜头-001-关键帧-01.md)",
        "- 视频提示词：[镜头-001](../../../../05_视频提示词/镜头组-001/镜头-001.md)"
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
    expect(parsed.batch.files.some((f) => f.relPath === "内容/场-001/镜头组-001/镜头-001/00_镜头-001.md")).toBe(true);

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
          imagePrompt: "04_图片提示词/镜头组-001/镜头-001-关键帧-01.md",
          imagePrompts: ["04_图片提示词/镜头组-001/镜头-001-关键帧-01.md"]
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
});
