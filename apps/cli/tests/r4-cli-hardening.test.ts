import os from "node:os";
import path from "node:path";
import fs from "fs-extra";
import { Command } from "commander";
import { afterEach, describe, expect, test, vi } from "vitest";
import { parse, stringify } from "yaml";

import { CliUserError } from "../src/lib/cli-errors.js";
import { buildContentTree } from "../src/lib/content-tree.js";
import { createProject } from "../src/lib/init.js";
import { extractEdlEntries, renderJianyingEdlMarkdown } from "../src/lib/jianying-edl.js";
import { applyPlan, pullLibTvTargets, redownloadLibTvOutputs } from "../src/lib/libtv/apply.js";
import { buildKeyframeRefs, buildVideoRefs } from "../src/lib/libtv/assets.js";
import type { LibTvBackend } from "../src/lib/libtv/backend.js";
import { readLibTvCredentials, writeLibTvCredentials } from "../src/lib/libtv/credentials.js";
import { saveUrlOutput } from "../src/lib/libtv/download.js";
import { execLocalLibtvBinary } from "../src/lib/libtv/http-backend.js";
import {
  buildLibTvMediaLocations,
  keyframeMediaIdentity,
  recordLibtvOutcome,
  videoMediaIdentity,
  type LibTvMediaLocations
} from "../src/lib/libtv/media-bridge.js";
import {
  bindingPath,
  readBinding,
  readState,
  requireBinding,
  statePath,
  writeBinding,
  writeState
} from "../src/lib/libtv/project-binding.js";
import { recordReview } from "../src/lib/libtv/refine.js";
import { registerLibTvCommands } from "../src/lib/libtv/register.js";
import { buildStatus } from "../src/lib/libtv/status.js";
import type { LibTvProjectDetailResult, LibTvState } from "../src/lib/libtv/types.js";
import { verifyLibtvProject } from "../src/lib/libtv/verify.js";
import { pruneMediaFiles } from "../src/lib/media-prune.js";
import { mediaRecordPath, writeMediaRecord, type MediaRecord } from "../src/lib/media-records.js";
import {
  applyMigration,
  buildMigrationPreview,
  splitLegacyVideoPromptParts
} from "../src/lib/migration-preview.js";
import { createPackScaffold } from "../src/lib/new-pack.js";
import { projectConfigSchema, validateProjectConfigData } from "../src/lib/project-config.js";
import { assertCanInitializeProject, isSourceSubtree } from "../src/lib/project-root.js";
import { ingestResearchSource } from "../src/lib/research.js";

const repoRoot = path.resolve(__dirname, "..", "..", "..");
const tempDirs: string[] = [];
const originalEnv = { ...process.env };

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.restoreAllMocks();
  for (const key of Object.keys(process.env)) {
    if (!(key in originalEnv)) delete process.env[key];
  }
  Object.assign(process.env, originalEnv);
  process.exitCode = undefined;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.remove(dir).catch(() => undefined);
  }
});

function minimalState(overrides: Partial<LibTvState> = {}): LibTvState {
  return {
    version: 1,
    projectUuid: "proj-r4",
    anchors: [],
    keyframes: [],
    videos: [],
    updatedAt: new Date().toISOString(),
    ...overrides
  };
}

const emptyLocations: LibTvMediaLocations = { shots: new Map(), groups: new Map() };

async function patchYamlConfig(
  projectRoot: string,
  mutate: (config: Record<string, unknown>) => void
): Promise<void> {
  const configPath = path.join(projectRoot, "project.config.yaml");
  const config = parse(await fs.readFile(configPath, "utf8")) as Record<string, unknown>;
  mutate(config);
  await fs.writeFile(configPath, stringify(config), "utf8");
}

async function initBasicProject(opts: { name?: string; ide?: "codex" | "cursor" } = {}): Promise<string> {
  const parent = await makeTempDir("avw-r4-proj-");
  const name = opts.name ?? "r4-demo";
  await createProject({
    targetRoot: parent,
    projectName: name,
    pack: "official-ai-video",
    ide: opts.ide ?? "codex",
    imagePlatform: "libtv",
    videoPlatform: "libtv"
  });
  return path.join(parent, name);
}

function makeFakeBackend(overrides: Partial<LibTvBackend> = {}): LibTvBackend {
  const detail: LibTvProjectDetailResult = {
    projectUuid: "proj-r4",
    nodes: [
      { id: "grp-uuid-1", name: "group-001", type: "group" },
      { id: "node-uuid-a", name: "角色甲", type: "image", data: { url: ["https://cdn.example.com/a.png"] } },
      { id: "node-uuid-b", name: "场景乙", type: "image", data: { url: ["https://cdn.example.com/b.png"] } }
    ],
    edges: []
  };
  return {
    getAccountInfo: async () => ({ user: { uuid: "u", id: 1, nickname: "n" }, activeAccount: { accountId: 1, accountName: "n" } }),
    listAccounts: async () => ({ accounts: [] }),
    activateAccount: async () => ({ accounts: [] }),
    sendLoginPhoneCode: async () => ({}),
    loginByPhoneCode: async () => ({}),
    listProjects: async () => [],
    getProjectDetail: async () => detail,
    createProject: async (input) => ({ id: 1, uuid: "p", name: input.name }),
    updateProject: async (uuid, input) => ({ id: 1, uuid, name: input.name ?? "p" }),
    deleteProject: async () => undefined,
    listWorkspaces: async () => ({ folders: [] }),
    getWorkspaceDetail: async (id) => ({ id, name: "ws" }),
    createWorkspace: async (input) => ({ id: 1, name: input.name }),
    updateWorkspace: async (id, input) => ({ id, name: input.name ?? "ws" }),
    listNodes: async () => detail.nodes,
    getNode: async (_uuid, ref) => {
      const found = detail.nodes.find((node) => node.id === ref || node.name === ref);
      return found ? { nodeKey: found.id, nodeType: found.type, name: found.name, data: found.data ?? {} } : null;
    },
    createNode: async (input) => {
      const createdId = `created-node-${detail.nodes.length + 1}`;
      const node = {
        id: createdId,
        name: input.name,
        type: input.type,
        data: { url: [input.type === "video" ? "https://cdn.example.com/out.mp4" : "https://cdn.example.com/out.png"] }
      };
      detail.nodes.push(node);
      return { nodeKey: createdId, nodeType: input.type, name: input.name, data: node.data };
    },
    updateNode: async (input) => ({
      nodeKey: input.nodeKey,
      nodeType: "image",
      name: input.name ?? "updated",
      data: {}
    }),
    deleteNode: async () => undefined,
    listGroups: async () => detail.nodes.filter((node) => node.type === "group"),
    createGroup: async (input) => ({ id: "new-grp-uuid", name: input.name, type: "group" }),
    uploadAsset: async () => ({ nodeKey: "uploaded-1" }),
    createGeneration: async () => ({ taskId: "task-r4-1" }),
    getGenerationProgress: async () => [
      {
        taskId: "task-r4-1",
        status: 2,
        progressPercent: 100,
        taskResult: JSON.stringify({ images: ["https://cdn.example.com/out.png"], videos: ["https://cdn.example.com/out.mp4"] })
      }
    ],
    saveGenerationResult: async ({ node }) => ({
      ...node,
      data: {
        ...(node.data ?? {}),
        url: node.nodeType === "video" ? ["https://cdn.example.com/out.mp4"] : ["https://cdn.example.com/out.png"]
      }
    }),
    listModels: async () => [{ modelKey: "lib-image-2", modelName: "lib-image-2" }, { modelKey: "lib-video-1", modelName: "lib-video-1" }],
    getModelSchema: async (ref) => ({ modelKey: ref, modelName: ref }),
    ...overrides
  };
}

describe("Round 4 P0 fixes", () => {
  test("P0-1: post-generation media target/write failure never reverts succeeded keyframe or video to failed", async () => {
    const projectRoot = await initBasicProject();
    await writeBinding(projectRoot, { projectUuid: "proj-r4" });
    await patchYamlConfig(projectRoot, (config) => {
      config.libtv = {
        ...((config.libtv as Record<string, unknown> | undefined) ?? {}),
        image_model: "lib-image-2",
        video_model: "lib-video-1"
      };
    });

    const shotDir = path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "镜头-001");
    await fs.outputFile(path.join(projectRoot, "03_分镜与镜头", "场-001", "00_场总览.md"), "# 场-001：测试\n", "utf8");
    await fs.outputFile(path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "00_镜头组总览.md"), "# 镜头组-001：测试\n", "utf8");
    await fs.outputFile(
      path.join(shotDir, "00_镜头-001.md"),
      "# 镜头-001：古巷\n\n- 观看顺序：1\n- 目标时长：10 秒\n",
      "utf8"
    );
    await fs.outputFile(
      path.join(shotDir, "分镜-01.md"),
      [
        "# 分镜-01：清晨古巷",
        "## 一、本段正文",
        "- 画面与动作：镜头缓缓推进。",
        "## 二、关键帧",
        "#### 关键帧 01",
        "- 对应分镜：分镜 1",
        "- 关键时刻：清晨古巷",
        "```text",
        "清晨古巷",
        "```",
        "## 三、视频提示词片段",
        "```text",
        "镜头1：镜头缓缓推进，无配乐、无字幕。",
        "```"
      ].join("\n"),
      "utf8"
    );

    const locations = await buildLibTvMediaLocations(projectRoot);
    // Place a directory where the media record file should be so resolveLibtvMediaTarget throws EISDIR after remote generation succeeded.
    const badRecordPath = path.join(projectRoot, mediaRecordPath(keyframeMediaIdentity("shot-001", "keyframe-01", locations)));
    await fs.ensureDir(badRecordPath);

    const backend = makeFakeBackend();
    const kfResult = await applyPlan(projectRoot, backend, {
      only: ["keyframes"],
      allowGeneration: true,
      pollIntervalMs: 1,
      timeoutMs: 1000,
      fetchImpl: async () => ({ ok: true, status: 200, arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer })
    });
    expect(kfResult.summary.keyframes.generated).toBe(1);
    expect(kfResult.summary.keyframes.failed).toBe(0);
    expect(kfResult.state.keyframes[0]?.status).toBe("pending-approval");
    expect(kfResult.state.keyframes[0]?.taskId).toBe("task-r4-1");
    expect(kfResult.state.keyframes[0]?.cdnUrl).toBe("https://cdn.example.com/out.png");
    expect(kfResult.state.keyframes[0]?.attempts).toBe(1);
    expect(kfResult.state.keyframes[0]?.failureClass).toBe("local-save-failed");

    // Approve keyframe then trigger video with unreadable video media record.
    kfResult.state.keyframes[0]!.status = "approved";
    kfResult.state.keyframes[0]!.finalNodeId = kfResult.state.keyframes[0]!.nodeId;
    await writeState(projectRoot, kfResult.state);

    const badVideoRecord = path.join(projectRoot, mediaRecordPath(videoMediaIdentity("shot-001", locations)));
    await fs.ensureDir(badVideoRecord);

    const vidResult = await applyPlan(projectRoot, backend, {
      only: ["videos"],
      allowGeneration: true,
      pollIntervalMs: 1,
      timeoutMs: 1000,
      fetchImpl: async () => ({ ok: true, status: 200, arrayBuffer: async () => new Uint8Array([4, 5, 6]).buffer })
    });
    expect(vidResult.summary.videos.generated).toBe(1);
    expect(vidResult.summary.videos.failed).toBe(0);
    expect(vidResult.state.videos[0]?.status).toBe("generated");
    expect(vidResult.state.videos[0]?.taskId).toBe("task-r4-1");
    expect(vidResult.state.videos[0]?.cdnUrl).toBe("https://cdn.example.com/out.mp4");
    expect(vidResult.state.videos[0]?.attempts).toBe(1);
    expect(vidResult.state.videos[0]?.failureClass).toBe("local-save-failed");
  });

  test("P0-2: atomic binding/state writes, shape validation, strict mode guards, default null compatibility", async () => {
    const projectRoot = await initBasicProject();
    await writeBinding(projectRoot, { projectUuid: "proj-r4" });
    await writeState(projectRoot, minimalState());
    const libtvFiles = await fs.readdir(path.join(projectRoot, ".libtv"));
    expect(libtvFiles.filter((name) => name.endsWith(".tmp"))).toEqual([]);

    // Corrupt state.json: default returns null (Desktop compatibility), strict throws CliUserError.
    await fs.writeFile(statePath(projectRoot), "{ broken json", "utf8");
    expect(await readState(projectRoot)).toBeNull();
    await expect(readState(projectRoot, { strict: true })).rejects.toBeInstanceOf(CliUserError);
    await expect(applyPlan(projectRoot, makeFakeBackend(), { dryRun: true })).rejects.toBeInstanceOf(CliUserError);
    await expect(recordReview(projectRoot, "group-001/shot-001/keyframe-01", { decision: "direct" })).rejects.toBeInstanceOf(CliUserError);
    await expect(buildStatus(projectRoot, makeFakeBackend())).rejects.toBeInstanceOf(CliUserError);
    await expect(verifyLibtvProject(projectRoot)).rejects.toBeInstanceOf(CliUserError);

    // Valid JSON but wrong shape ({}) -> default null, strict throws.
    await fs.writeJson(statePath(projectRoot), {});
    expect(await readState(projectRoot)).toBeNull();
    await expect(readState(projectRoot, { strict: true })).rejects.toBeInstanceOf(CliUserError);

    // Corrupt project.json -> default null, strict / requireBinding throw.
    await fs.writeFile(bindingPath(projectRoot), "[1,2,3]", "utf8");
    expect(await readBinding(projectRoot)).toBeNull();
    await expect(readBinding(projectRoot, { strict: true })).rejects.toBeInstanceOf(CliUserError);
    await expect(requireBinding(projectRoot)).rejects.toBeInstanceOf(CliUserError);
  });

  test("P0-3: execLocalLibtvBinary rejects control chars and safely runs Windows .cmd with spaces & metacharacters", async () => {
    await expect(execLocalLibtvBinary("libtv\0.exe", [])).rejects.toBeInstanceOf(CliUserError);
    await expect(execLocalLibtvBinary("libtv.cmd", ["bad\narg"])).rejects.toBeInstanceOf(CliUserError);
    await expect(execLocalLibtvBinary("libtv.cmd", ["bad\rarg"])).rejects.toBeInstanceOf(CliUserError);

    if (process.platform === "win32") {
      const dir = await makeTempDir("avw cmd & dir-");
      const jsScript = path.join(dir, "echo.js");
      const cmdShim = path.join(dir, "libtv test.cmd");
      const markerFile = path.join(dir, "should-not-exist.txt");
      await fs.writeFile(jsScript, "console.log(JSON.stringify(process.argv.slice(2)));", "utf8");
      await fs.writeFile(cmdShim, '@echo off\r\nnode "%~dp0echo.js" %*\r\n', "utf8");
      process.env.AVW_R4_SECRET = "MUST_NOT_EXPAND";
      const args = [
        "",
        "dir\\",
        "hello world",
        "a&b",
        `x&echo PWNED > ${markerFile}`,
        "c|d",
        "(e)",
        "https://example.com/a%20b&x=1",
        "%AVW_R4_SECRET%",
        "!AVW_R4_SECRET!",
        "caret^test"
      ];
      const result = await execLocalLibtvBinary(cmdShim, args);
      expect(JSON.parse(result.stdout.trim())).toEqual(args);
      expect(await fs.pathExists(markerFile)).toBe(false);

      // Quote breakout injection attempts must be rejected before spawning cmd.exe.
      await expect(execLocalLibtvBinary(cmdShim, [`a"&echo PWNED > ${markerFile}`])).rejects.toBeInstanceOf(CliUserError);
      await expect(execLocalLibtvBinary(cmdShim, ['a"b'])).rejects.toBeInstanceOf(CliUserError);
      expect(await fs.pathExists(markerFile)).toBe(false);
    }
  });
});

describe("Round 4 P1 fixes", () => {
  test("P1-1 & P1-3: assets.ts filters placeholder orderTokens and isolates copyable prompt section", async () => {
    const projectRoot = await initBasicProject();
    const groupDir = path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001");
    await fs.outputFile(path.join(projectRoot, "03_分镜与镜头", "场-001", "00_场总览.md"), "# 场-001：测试\n", "utf8");
    await fs.outputFile(path.join(groupDir, "00_镜头组总览.md"), "# 镜头组-001：测试\n", "utf8");

    await fs.outputFile(
      path.join(groupDir, "镜头-001", "00_镜头-001.md"),
      "# 镜头-001：空镜\n\n- 观看顺序：1\n- 目标时长：10 秒\n",
      "utf8"
    );
    await fs.outputFile(
      path.join(groupDir, "镜头-001", "分镜-01.md"),
      [
        "# 分镜-01：空镜",
        "## 一、本段正文",
        "- 画面与动作：空镜推进。",
        "## 二、关键帧",
        "#### 关键帧 01",
        "- 对应分镜：分镜 1",
        "- 关键时刻：静止",
        "```text",
        "纯文本提示词，没有代码块",
        "```",
        "## 三、视频提示词片段",
        "```text",
        "镜头1：空镜推进，无配乐、无字幕。",
        "```"
      ].join("\n"),
      "utf8"
    );
    await fs.outputFile(
      path.join(groupDir, "镜头-002", "00_镜头-002.md"),
      "# 镜头-002：自定义语言\n\n- 观看顺序：2\n- 目标时长：10 秒\n",
      "utf8"
    );
    await fs.outputFile(
      path.join(groupDir, "镜头-002", "分镜-01.md"),
      [
        "# 分镜-01：自定义语言",
        "## 一、本段正文",
        "- 画面与动作：静止。",
        "## 二、关键帧",
        "#### 关键帧 01",
        "- 对应分镜：分镜 1",
        "- 关键时刻：静止",
        "```prompt",
        "带自定义语言标注的提示词",
        "```",
        "## 三、视频提示词片段",
        "```text",
        "镜头1：静止，无配乐、无字幕。",
        "```"
      ].join("\n"),
      "utf8"
    );
    await fs.outputFile(
      path.join(groupDir, "镜头-003", "00_镜头-003.md"),
      "# 镜头-003：围栏标题\n\n- 观看顺序：3\n- 目标时长：10 秒\n",
      "utf8"
    );
    await fs.outputFile(
      path.join(groupDir, "镜头-003", "分镜-01.md"),
      [
        "# 分镜-01：围栏标题",
        "## 一、本段正文",
        "- 画面与动作：静止。",
        "## 二、关键帧",
        "#### 关键帧 01",
        "- 对应分镜：分镜 1",
        "- 关键时刻：静止",
        "```text",
        "第一行",
        "## 围栏里的二级标题",
        "最后一行",
        "```",
        "## 三、视频提示词片段",
        "```text",
        "model=should-not-leak",
        "```"
      ].join("\n"),
      "utf8"
    );
    await fs.outputFile(
      path.join(groupDir, "镜头-004", "00_镜头-004.md"),
      "# 镜头-004：无参考无关键帧\n\n- 观看顺序：4\n- 目标时长：10 秒\n",
      "utf8"
    );
    await fs.outputFile(
      path.join(groupDir, "镜头-004", "分镜-01.md"),
      [
        "# 分镜-01：纯空镜",
        "## 一、本段正文",
        "- 画面与动作：空镜推进。",
        "## 二、关键帧",
        "无。",
        "## 三、视频提示词片段",
        "```text",
        "镜头1：空镜推进，无配乐、无字幕。",
        "```"
      ].join("\n"),
      "utf8"
    );

    const kfs = await buildKeyframeRefs(projectRoot);
    expect(kfs.find((item) => item.shotId === "shot-001")?.prompt).toBe("纯文本提示词，没有代码块");
    expect(kfs.find((item) => item.shotId === "shot-002")?.prompt).toBe("带自定义语言标注的提示词");
    expect(kfs.find((item) => item.shotId === "shot-003")?.prompt).toBe("第一行\n## 围栏里的二级标题\n最后一行");

    const videos = await buildVideoRefs(projectRoot);
    expect(videos.find((item) => item.shotId === "shot-004")?.orderTokens).toBeUndefined();
  });

  test("P1-2: LIBTV_TOKEN works without/corrupt credentials.json and atomic write avoids leftover tmp", async () => {
    const dir = await makeTempDir("avw-r4-creds-");
    process.env.LIBTV_CONFIG_DIR = dir;
    process.env.LIBTV_TOKEN = "env-only-token";

    const noFile = await readLibTvCredentials();
    expect(noFile?.usertoken).toBe("env-only-token");

    const credsFile = path.join(dir, "credentials.json");
    await fs.writeFile(credsFile, "{corrupt", "utf8");
    expect((await readLibTvCredentials())?.usertoken).toBe("env-only-token");

    await fs.writeJson(credsFile, ["bad-array"]);
    expect((await readLibTvCredentials())?.usertoken).toBe("env-only-token");

    delete process.env.LIBTV_TOKEN;
    await fs.writeJson(credsFile, { usertoken: "   ", useruuid: "u" });
    expect(await readLibTvCredentials()).toBeNull();
    await fs.writeJson(credsFile, { usertoken: 123, useruuid: "u" });
    expect(await readLibTvCredentials()).toBeNull();

    await writeLibTvCredentials("saved-token", { useruuid: "uuid-1" });
    expect((await fs.readdir(dir)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
    expect((await readLibTvCredentials())?.usertoken).toBe("saved-token");
  });

  test("P1-4: migration preserves letter-suffixed shot IDs, $-patterns, CRLF tails, and content: {} YAML", async () => {
    const parts = splitLegacyVideoPromptParts("前导\r\n\r\n镜头1：动作一\r\n\r\n收束说明  \r\n");
    expect(parts.before).toBe("前导");
    expect(parts.segments[0]?.text).toBe("镜头1：动作一");
    expect(parts.after).toBe("收束说明");

    const projectRoot = await initBasicProject();
    const configPath = path.join(projectRoot, "project.config.yaml");
    // Simulate a legacy project (remove 03_分镜与镜头/ directory and set content: {} without format_version).
    await fs.remove(path.join(projectRoot, "03_分镜与镜头"));
    await patchYamlConfig(projectRoot, (config) => {
      config.content = {};
    });

    const step3 = path.join(projectRoot, "03_分镜脚本", "镜头组-001");
    const step5 = path.join(projectRoot, "05_视频提示词", "镜头组-001");
    await fs.ensureDir(step3);
    await fs.ensureDir(step5);
    await fs.writeFile(path.join(step3, "01_镜头-007.md"), "# 镜头 007：正拍\n\n### 分镜 1\n\n画面 7\n", "utf8");
    await fs.writeFile(path.join(step3, "镜头-007a.md"), "# 镜头 007a：补拍\n\n### 分镜 1\n\n画面 7a\n", "utf8");
    await fs.writeFile(
      path.join(step5, "镜头-007a.md"),
      "# 镜头 007a 视频\n\n## 可复制提示词\n\n```text\n镜头1：价格 $$100 $& $` $'\n```\n",
      "utf8"
    );

    const preview = await buildMigrationPreview(projectRoot);
    expect(preview.canApply).toBe(true);
    const targets = preview.entries.map((entry) => entry.targetRelPath);
    expect(targets.some((target) => target.includes("镜头-007/"))).toBe(true);
    expect(targets.some((target) => target.includes("镜头-007a/"))).toBe(true);
    expect(targets.some((target) => target.includes("镜头-001/"))).toBe(false);

    await applyMigration(projectRoot, preview);
    const migrated7a = await fs.readFile(
      path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "镜头-007a", "分镜-01.md"),
      "utf8"
    );
    expect(migrated7a).toContain("价格 $$100 $& $` $'");
    const parsedCfg = parse(await fs.readFile(configPath, "utf8")) as { content?: { format_version?: number } };
    expect(parsedCfg.content?.format_version).toBe(1);
  });

  test("P1-5: approve and review direct reject empty nodeId", async () => {
    const projectRoot = await initBasicProject();
    await writeState(
      projectRoot,
      minimalState({
        keyframes: [
          {
            groupId: "group-001",
            shotId: "shot-001",
            keyframeId: "keyframe-01",
            sourcePath: "04/a.md",
            prompt: "p",
            referenceTokens: [],
            nodeId: "",
            status: "failed"
          }
        ]
      })
    );
    await expect(recordReview(projectRoot, "group-001/shot-001/keyframe-01", { decision: "direct" })).rejects.toBeInstanceOf(CliUserError);

    const program = new Command();
    program.exitOverride();
    registerLibTvCommands(program);
    const stderrSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await program.parseAsync(["node", "cli", "libtv", "approve", "group-001/shot-001/keyframe-01", "--project", projectRoot]);
    expect(process.exitCode).toBe(1);
    expect(stderrSpy.mock.calls.flat().join(" ")).toContain("没有可用于批准的有效节点");
  });

  test("P1-6: node --left-rm/--right-rm and group create resolve display names; invalid --only fails fast", async () => {
    const projectRoot = await initBasicProject();
    await expect(applyPlan(projectRoot, undefined, { dryRun: true, only: ["keyframe" as never] })).rejects.toBeInstanceOf(CliUserError);
    await expect(redownloadLibTvOutputs(projectRoot, { only: ["bad" as never] })).rejects.toBeInstanceOf(CliUserError);
    await expect(pullLibTvTargets(projectRoot, { only: ["bad" as never] })).rejects.toBeInstanceOf(CliUserError);

    const program = new Command();
    program.exitOverride();
    registerLibTvCommands(program);
    const stderrSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await program.parseAsync(["node", "cli", "libtv", "apply", "--only", "keyframe", "--project", projectRoot]);
    expect(process.exitCode).toBe(1);
    expect(stderrSpy.mock.calls.flat().join(" ")).toContain("无效的 --only 参数");

    // Verify register.ts node --left-rm/--right-rm and group create resolve display names via HttpLibTvBackend mock isn't needed if checking source via backend spy.
    const updateCalls: Array<{ leftRemove?: string[]; rightRemove?: string[] }> = [];
    const groupCalls: Array<{ parentGroupNodeKey?: string; nodeKeys?: string[] }> = [];
    const apiMod = await import("../src/lib/libtv/http-backend.js");
    vi.spyOn(apiMod.HttpLibTvBackend.prototype, "getNode").mockImplementation(async (_uuid, ref) => {
      if (ref === "角色甲") return { nodeKey: "uuid-a", nodeType: "image", name: "角色甲", data: {} };
      if (ref === "场景乙") return { nodeKey: "uuid-b", nodeType: "image", name: "场景乙", data: {} };
      if (ref === "主分组") return { nodeKey: "uuid-g", nodeType: "group", name: "主分组", data: {} };
      if (ref === "target") return { nodeKey: "uuid-t", nodeType: "image", name: "target", data: {} };
      return null;
    });
    vi.spyOn(apiMod.HttpLibTvBackend.prototype, "updateNode").mockImplementation(async (input) => {
      updateCalls.push({ leftRemove: input.leftRemove, rightRemove: input.rightRemove });
      return { nodeKey: input.nodeKey, nodeType: "image", name: "target", data: {} };
    });
    vi.spyOn(apiMod.HttpLibTvBackend.prototype, "createGroup").mockImplementation(async (input) => {
      groupCalls.push({ parentGroupNodeKey: input.parentGroupNodeKey, nodeKeys: input.nodeKeys });
      return { id: "uuid-new-g", name: input.name, type: "group" };
    });
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    process.env.LIBTV_TOKEN = "stub-token";
    process.env.LIBTV_CONFIG_DIR = await makeTempDir("avw-r4-reg-creds-");
    process.exitCode = undefined;

    const originalIsTTY = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
    Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
    try {
      const prog2 = new Command();
      prog2.exitOverride();
      registerLibTvCommands(prog2);
      await prog2.parseAsync([
        "node", "cli", "libtv", "node", "target", "-p", "proj-r4", "--left-rm", "角色甲", "--right-rm", "场景乙"
      ]);
      expect(updateCalls).toEqual([{ leftRemove: ["uuid-a"], rightRemove: ["uuid-b"] }]);

      const prog3 = new Command();
      prog3.exitOverride();
      registerLibTvCommands(prog3);
      await prog3.parseAsync([
        "node", "cli", "libtv", "group", "create", "子组", "-p", "proj-r4", "-g", "主分组", "--node", "角色甲"
      ]);
      expect(groupCalls).toEqual([{ parentGroupNodeKey: "uuid-g", nodeKeys: ["uuid-a"] }]);
    } finally {
      if (originalIsTTY) Object.defineProperty(process.stdin, "isTTY", originalIsTTY);
      else delete (process.stdin as { isTTY?: boolean }).isTTY;
    }
  });

  test("P1-7: media-prune refuses directories; research local-file ingest omits toolbox_command", async () => {
    const projectRoot = await initBasicProject();
    const mediaDir = path.join(projectRoot, "_媒体", "关键帧", "镜头-001");
    const nestedDir = path.join(mediaDir, "keep-me-dir");
    await fs.ensureDir(nestedDir);
    await fs.writeFile(path.join(nestedDir, "inside.txt"), "important", "utf8");

    const identity = keyframeMediaIdentity("shot-001", "keyframe-01", emptyLocations);
    const nowIso = new Date().toISOString();
    const record: MediaRecord = {
      identity: { ...identity, mediaDir: "_媒体/关键帧/镜头-001" },
      displayName: "kf1",
      source: "generated",
      candidates: [
        {
          version: 1,
          candidate: 1,
          fileName: "keep-me-dir",
          platformStatus: "completed",
          downloadStatus: "downloaded",
          reviewStatus: "rejected",
          selected: false
        }
      ],
      createdAt: nowIso,
      updatedAt: nowIso
    };
    await writeMediaRecord(projectRoot, record);
    const pruned = await pruneMediaFiles({ projectRoot, dryRun: false });
    expect(pruned.items).toHaveLength(0);
    expect(await fs.pathExists(path.join(nestedDir, "inside.txt"))).toBe(true);

    // Research local-file ingest: toolboxCommand must be undefined (no local absolute path leaked).
    const researchProjParent = await makeTempDir("avw-r4-res-");
    await createProject({
      targetRoot: researchProjParent,
      projectName: "res-demo",
      pack: "official-ai-video",
      ide: "codex",
      imagePlatform: "libtv",
      videoPlatform: "libtv"
    });
    const researchProj = path.join(researchProjParent, "res-demo");
    const noteFile = path.join(await makeTempDir("avw-r4-note-"), "notes.txt");
    await fs.writeFile(noteFile, "source notes", "utf8");
    const ingested = await ingestResearchSource({
      projectRoot: researchProj,
      source: noteFile,
      platform: "bilibili",
      runtime: "toolbox",
      withComments: false,
      commentLimit: 10
    });
    expect(ingested.toolboxCommand).toBeUndefined();
    const meta = await fs.readJson(path.join(researchProj, ingested.sourceRoot, "metadata.json"));
    expect(meta.toolbox_command).toBeNull();
    expect(JSON.stringify(meta)).not.toContain(noteFile);
  });
});

describe("Round 4 P2 fixes", () => {
  test("P2-1: blank and invalid numeric CLI options rejected", async () => {
    process.env.LIBTV_TOKEN = "stub-token";
    process.env.LIBTV_CONFIG_DIR = await makeTempDir("avw-r4-num-creds-");
    const stderrSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

    for (const argv of [
      ["node", "cli", "libtv", "account", "use", "   "],
      ["node", "cli", "libtv", "project", "list", "--page", "0"],
      ["node", "cli", "libtv", "project", "list", "--page-size", "-1"],
      ["node", "cli", "libtv", "project", "create", "demo", "--team-id", "abc"],
      ["node", "cli", "libtv", "project", "list", "--workspace", "   "],
      ["node", "cli", "libtv", "node", "create", "n1", "-p", "proj", "-t", "image", "--x", "   "]
    ]) {
      process.exitCode = undefined;
      stderrSpy.mockClear();
      const prog = new Command();
      prog.exitOverride();
      registerLibTvCommands(prog);
      await prog.parseAsync(argv);
      expect(process.exitCode).toBe(1);
    }

    // account use must not coerce hex/scientific strings like 0x10 or 1e2 into numbers.
    const activateCalls: Array<number | string> = [];
    const apiMod = await import("../src/lib/libtv/http-backend.js");
    vi.spyOn(apiMod.HttpLibTvBackend.prototype, "activateAccount").mockImplementation(async (accountId) => {
      activateCalls.push(accountId);
      return { accounts: [] };
    });
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    for (const ref of ["0x10", "1e2", "42"]) {
      process.exitCode = undefined;
      const prog = new Command();
      prog.exitOverride();
      registerLibTvCommands(prog);
      await prog.parseAsync(["node", "cli", "libtv", "account", "use", ref]);
      expect(process.exitCode).toBeUndefined();
    }
    expect(activateCalls).toEqual(["0x10", "1e2", 42]);
  });

  test("P2-2: redownload/pull continue past failing item and clear stale localOutput", async () => {
    const projectRoot = await initBasicProject();
    const groupDir = path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001");
    await fs.outputFile(path.join(projectRoot, "03_分镜与镜头", "场-001", "00_场总览.md"), "# 场-001：测试\n", "utf8");
    await fs.outputFile(path.join(groupDir, "00_镜头组总览.md"), "# 镜头组-001：测试\n", "utf8");
    for (const [shotNo, promptText] of [["001", "a"], ["002", "b"]] as const) {
      await fs.outputFile(path.join(groupDir, `镜头-${shotNo}`, `00_镜头-${shotNo}.md`), `# 镜头-${shotNo}\n`, "utf8");
      await fs.outputFile(
        path.join(groupDir, `镜头-${shotNo}`, "分镜-01.md"),
        `# 分镜-01\n## 一、本段正文\n- 画面与动作：${promptText}\n## 三、视频提示词片段\n\`\`\`text\n镜头1：${promptText}\n\`\`\`\n`,
        "utf8"
      );
    }

    await writeState(
      projectRoot,
      minimalState({
        videos: [
          {
            groupId: "group-001",
            shotId: "shot-001",
            sourcePath: "05/1.md",
            prompt: "a",
            referenceTokens: [],
            keyframePaths: [],
            nodeId: "v1",
            status: "generated",
            cdnUrl: "https://cdn.example.com/1.mp4",
            localOutput: path.join(projectRoot, "missing-1.mp4")
          },
          {
            groupId: "group-001",
            shotId: "shot-002",
            sourcePath: "05/2.md",
            prompt: "b",
            referenceTokens: [],
            keyframePaths: [],
            nodeId: "v2",
            status: "generated",
            cdnUrl: "https://cdn.example.com/2.mp4"
          }
        ]
      })
    );

    const locations = await buildLibTvMediaLocations(projectRoot);
    const badRecord = path.join(projectRoot, mediaRecordPath(videoMediaIdentity("shot-001", locations)));
    await fs.ensureDir(badRecord);

    const pullRes = await pullLibTvTargets(projectRoot, {
      only: ["videos"],
      fetchImpl: async () => ({ ok: true, status: 200, arrayBuffer: async () => new Uint8Array([9, 8, 7]).buffer })
    });
    expect(pullRes.failed).toBe(1);
    expect(pullRes.saved).toBe(1);
    const updated = await readState(projectRoot, { strict: true });
    expect(updated?.videos[0]?.localOutput).toBeUndefined();
    expect(updated?.videos[0]?.failureClass).toBe("local-save-failed");
    expect(updated?.videos[1]?.localOutput).toBeTruthy();

    // Also verify redownload survives throwing record.
    await fs.remove(updated!.videos[1]!.localOutput!);
    const reRes = await redownloadLibTvOutputs(projectRoot, {
      only: ["videos"],
      fetchImpl: async () => ({ ok: true, status: 200, arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer })
    });
    expect(reRes.failed).toBe(1);
    expect(reRes.saved).toBe(1);
  });

  test("P2-3: libtv verify catches workspace-only binding and skips empty nodeId remotely", async () => {
    const projectRoot = await initBasicProject();
    await writeBinding(projectRoot, { workspaceId: "ws-1" });
    const missingIssues = await verifyLibtvProject(projectRoot);
    expect(missingIssues.map((i) => i.code)).toContain("missing-libtv-binding");

    await writeBinding(projectRoot, { projectUuid: "proj-r4" });
    await writeState(
      projectRoot,
      minimalState({
        anchors: [{ token: "@甲", name: "甲", kind: "character-triview", nodeId: "", fileSha256: "h", uploadedAt: "t" }],
        keyframes: [{ groupId: "group-001", shotId: "shot-001", keyframeId: "keyframe-01", sourcePath: "x", prompt: "p", referenceTokens: [], nodeId: "", status: "failed" }],
        videos: [{ groupId: "group-001", shotId: "shot-001", sourcePath: "x", prompt: "p", referenceTokens: [], keyframePaths: [], nodeId: "", status: "failed" }]
      })
    );
    const remoteIssues = await verifyLibtvProject(projectRoot, makeFakeBackend());
    expect(remoteIssues.some((i) => i.code.startsWith("remote-"))).toBe(false);
  });

  test("P2-4 & P2-5: atomic download leaves target untouched on error; media-bridge resolves realpath", async () => {
    const projectRoot = await initBasicProject();
    const outDir = path.join(projectRoot, "dl-out");
    await fs.ensureDir(outDir);
    const ok = await saveUrlOutput("https://cdn.example.com/clip.png", {
      outputDir: outDir,
      fileNameBase: "shot1",
      fetchImpl: async () => ({ ok: true, status: 200, arrayBuffer: async () => new Uint8Array([1, 2, 3, 4]).buffer })
    });
    expect(ok.status).toBe("saved");
    expect((await fs.readdir(outDir)).filter((name) => name.endsWith(".tmp"))).toEqual([]);

    const fail = await saveUrlOutput("https://cdn.example.com/clip.png", {
      outputDir: outDir,
      fileNameBase: "shot1",
      fetchImpl: async () => ({ ok: false, status: 500, statusText: "Err", arrayBuffer: async () => new ArrayBuffer(0) })
    });
    expect(fail.status).toBe("failed");
    expect((await fs.readFile(ok.status === "saved" ? ok.path : "")).byteLength).toBe(4);

    // Realpath check on savedDir freezing
    const saved = await recordLibtvOutcome(projectRoot, {
      identity: keyframeMediaIdentity("shot-001", "keyframe-01", emptyLocations),
      displayName: "kf1",
      prompt: "test prompt",
      outcome: "saved",
      filePath: ok.status === "saved" ? ok.path : undefined,
      taskId: "t1"
    });
    expect(saved.candidates[0]?.mediaDir).toBe("dl-out");
  });

  test("P2-6: project-root blocks subdirs inside tool repo & allows ..foo; new-pack validates and escapes YAML", async () => {
    await expect(assertCanInitializeProject(path.join(repoRoot, "apps"), "nested-proj")).rejects.toBeInstanceOf(CliUserError);
    await expect(assertCanInitializeProject(path.join(repoRoot, "docs"), "nested-proj")).rejects.toBeInstanceOf(CliUserError);
    expect(isSourceSubtree(path.join(repoRoot, "apps", "..foo"), repoRoot)).toBe(true);

    const packsRoot = await makeTempDir("avw-r4-packs-");
    await expect(createPackScaffold({ targetRoot: packsRoot, packName: ".hidden" })).rejects.toBeInstanceOf(CliUserError);
    await createPackScaffold({ targetRoot: packsRoot, packName: "pack#1" });
    const parsedPack = parse(await fs.readFile(path.join(packsRoot, "pack#1", "pack.yaml"), "utf8")) as {
      name: string;
      displayName: string;
    };
    expect(parsedPack.name).toBe("pack#1");
    expect(parsedPack.displayName).toBe("pack#1");
  });

  test("P2-7 & P2-8: EDL BOM/space link, uppercase .MD, aspect-ratio > 0, libtv plan storyboards", async () => {
    const edlProj = await initBasicProject();
    await patchYamlConfig(edlProj, (config) => {
      config.content = { format_version: 1 };
    });
    const edlShotDir = path.join(edlProj, "03_分镜与镜头", "场-001", "镜头组 1", "镜头-001");
    await fs.ensureDir(edlShotDir);
    await fs.writeFile(path.join(edlProj, "03_分镜与镜头", "场-001", "00_场总览.md"), "# 场-001 场总览\n\n## 对应剧本\n\n第一场\n", "utf8");
    await fs.writeFile(path.join(edlProj, "03_分镜与镜头", "场-001", "镜头组 1", "00_镜头组总览.md"), "# 镜头组 1 镜头组总览\n", "utf8");
    await fs.writeFile(
      path.join(edlShotDir, "00_镜头-001.md"),
      "\uFEFF# 镜头 001：测试\n\n## 画面\n\n叠加日期字幕：1999年\n",
      "utf8"
    );
    const edlTree = await buildContentTree(edlProj);
    const entries = await extractEdlEntries(edlProj, edlTree);
    expect(entries.length).toBeGreaterThan(0);
    const md = renderJianyingEdlMarkdown(entries);
    expect(md).toContain("<../03_分镜与镜头/场-001/镜头组 1/镜头-001/00_镜头-001.md>");

    expect(projectConfigSchema.safeParse({
      pack: "official-ai-video",
      ide: "codex",
      aspect_ratio: "0:0",
      platforms: { image: { default: "libtv" }, video: { default: "libtv" } },
      workflow: { enhanced_flow: { enabled: true } }
    }).success).toBe(false);
    expect(validateProjectConfigData({
      pack: "official-ai-video",
      ide: "codex",
      aspect_ratio: "16:0",
      platforms: { image: { default: "libtv" }, video: { default: "libtv" } },
      workflow: { enhanced_flow: { enabled: true } }
    }).config).toBeNull();
    expect(validateProjectConfigData({
      pack: "official-ai-video",
      ide: "codex",
      aspect_ratio: "0:9",
      platforms: { image: { default: "libtv" }, video: { default: "libtv" } },
      workflow: { enhanced_flow: { enabled: true } }
    }).config).toBeNull();

    // Single-file uppercase .MD extension stripped in content-tree
    const sfRoot = await makeTempDir("avw-r4-sf-");
    await createProject({
      targetRoot: sfRoot,
      projectName: "sf-demo",
      pack: "official-ai-video",
      ide: "codex",
      imagePlatform: "libtv",
      videoPlatform: "libtv"
    });
    const sfProj = path.join(sfRoot, "sf-demo");
    await patchYamlConfig(sfProj, (config) => {
      config.workflow = {
        ...((config.workflow as Record<string, unknown> | undefined) ?? {}),
        single_file_shot: true
      };
      config.content = { format_version: 1 };
    });
    const groupDir = path.join(sfProj, "03_分镜与镜头", "场-001", "镜头组-001");
    await fs.ensureDir(groupDir);
    await fs.writeFile(
      path.join(groupDir, "00_镜头组总览.md"),
      "# 镜头组-001 镜头组总览\n",
      "utf8"
    );
    await fs.writeFile(
      path.join(sfProj, "03_分镜与镜头", "场-001", "00_场总览.md"),
      "# 场-001 场总览\n\n## 对应剧本\n\n第一场\n",
      "utf8"
    );
    await fs.writeFile(
      path.join(groupDir, "镜头-001.MD"),
      "# 镜头 001：测试\n\n## 分镜-01\n\n### 画面\n\n清晨\n\n### 关键帧\n\n#### 关键帧 01\n\n- 对应分镜：分镜 1\n- 关键时刻：开场\n\n```text\n清晨街道\n```\n",
      "utf8"
    );
    const tree = await buildContentTree(sfProj);
    const shot = tree.shots.find((s) => s.shotId === "shot-001");
    expect(shot).toBeDefined();
    expect(shot?.directoryName).toBe("镜头-001");

    // P2-8: libtv plan prints storyboard bindings in content-tree mode.
    const planProj = await makeTempDir("avw-r4-plan-");
    await createProject({
      targetRoot: planProj,
      projectName: "plan-demo",
      pack: "official-ai-video",
      ide: "codex",
      imagePlatform: "libtv",
      videoPlatform: "libtv"
    });
    const pRoot = path.join(planProj, "plan-demo");
    await patchYamlConfig(pRoot, (config) => {
      config.content = { format_version: 1 };
    });
    const pShotDir = path.join(pRoot, "03_分镜与镜头", "场-001", "镜头组-001", "镜头-001");
    await fs.ensureDir(pShotDir);
    await fs.writeFile(path.join(pRoot, "03_分镜与镜头", "场-001", "00_场总览.md"), "# 场-001 场总览\n\n## 对应剧本\n\n第一场\n", "utf8");
    await fs.writeFile(path.join(pRoot, "03_分镜与镜头", "场-001", "镜头组-001", "00_镜头组总览.md"), "# 镜头组-001 镜头组总览\n", "utf8");
    await fs.writeFile(path.join(pShotDir, "00_镜头-001.md"), "# 镜头 001：测试\n", "utf8");
    await fs.writeFile(
      path.join(pShotDir, "分镜-01.md"),
      "# 分镜-01\n\n## 一、本段画面与动作\n\n清晨\n\n## 二、本段关键帧\n\n#### 关键帧 01\n\n- 对应分镜：分镜 1\n- 关键时刻：开场\n\n```text\n清晨街道\n```\n\n## 三、视频提示词\n\n```text\n镜头推进\n```\n",
      "utf8"
    );
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...args) => {
      logs.push(args.join(" "));
    });
    const planProg = new Command();
    planProg.exitOverride();
    registerLibTvCommands(planProg);
    await planProg.parseAsync(["node", "cli", "libtv", "plan", "--project", pRoot]);
    expect(logs.join("\n")).toContain("分镜=storyboard-01");
  });
});
