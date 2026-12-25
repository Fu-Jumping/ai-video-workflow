import http from "node:http";
import os from "node:os";
import path from "node:path";
import fs from "fs-extra";
import { Command } from "commander";
import { afterEach, describe, expect, test, vi } from "vitest";

import { CliUserError } from "../src/lib/cli-errors.js";
import { renderAutoBlock, renderManualBlock } from "../src/lib/content-tree.js";
import { createProject } from "../src/lib/init.js";
import {
  atomicWriteFileWithRetry,
  buildJycryptoEnv,
  copyDraftVideosDedup,
  decodeRegistryOutput,
  discoverJianyingDir,
  generateJianyingDraft,
  parseJianyingRootIndex
} from "../src/lib/jianying-draft.js";
import { LibTvApiClient } from "../src/lib/libtv/api.js";
import { applyPlan } from "../src/lib/libtv/apply.js";
import { LibTvGenerationError, runNodeGeneration } from "../src/lib/libtv/execution.js";
import { HttpLibTvBackend } from "../src/lib/libtv/http-backend.js";
import { recordLibtvOutcome } from "../src/lib/libtv/media-bridge.js";
import { MockLibTvBackend } from "../src/lib/libtv/mock-backend.js";
import { readState, writeBinding, writeState } from "../src/lib/libtv/project-binding.js";
import { runRefine } from "../src/lib/libtv/refine.js";
import { registerLibTvCommands } from "../src/lib/libtv/register.js";
import { cleanInProjectObsidianView } from "../src/lib/maintenance.js";
import { parseBackupManifest, renderBackupManifest, scanBackupEntries } from "../src/lib/media-backup.js";
import { mediaDurationSeconds, wavDurationSeconds, webmDurationSeconds } from "../src/lib/media-duration.js";
import {
  mediaRecordPath,
  renderMediaRecord,
  type MediaRecord
} from "../src/lib/media-records.js";
import { exportObsidianVault, removeOrphanedMediaAssets } from "../src/lib/obsidian/export.js";
import { readProjectionManifest } from "../src/lib/obsidian/manifest.js";
import { renderFrontmatter, renderGeneratedWorkflowNote } from "../src/lib/obsidian/markdown.js";
import { buildMediaReviewDisplay, renderMediaReviewFiles } from "../src/lib/obsidian/media-viewer.js";
import { hasGeneratedFrontmatterMarker } from "../src/lib/obsidian/properties.js";
import type { ObsidianSourceFile } from "../src/lib/obsidian/types.js";
import { verifyObsidianVault } from "../src/lib/obsidian/verify.js";
import {
  checkRoughCutPlan,
  exportMediaPack,
  MEDIA_PACK_INSTRUCTIONS_FILE,
  readRoughCutTableRows,
  refreshRoughCutPlan,
  ROUGH_CUT_PLAN_FILE
} from "../src/lib/roughcut.js";
import { syncProject } from "../src/lib/sync.js";
import { verifyProject } from "../src/lib/verify.js";
import type { LibTvBackend } from "../src/lib/libtv/backend.js";
import type { LibTvProjectDetailResult, LibTvState } from "../src/lib/libtv/types.js";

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

function buildEbmlVintSize(size: number, forceLength?: number): Buffer {
  const len = forceLength ?? 1;
  const buf = Buffer.alloc(len);
  const marker = 1 << (8 - len);
  let remaining = BigInt(size);
  for (let i = len - 1; i >= 1; i -= 1) {
    buf[i] = Number(remaining & 0xffn);
    remaining >>= 8n;
  }
  buf[0] = marker | Number(remaining);
  return buf;
}

function ebmlElement(idHex: string, body: Buffer, unknownSize = false): Buffer {
  const id = Buffer.from(idHex, "hex");
  if (unknownSize) {
    return Buffer.concat([id, Buffer.from([0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]), body]);
  }
  const sizeBuf = body.length < 127 ? buildEbmlVintSize(body.length, 1) : buildEbmlVintSize(body.length, 2);
  return Buffer.concat([id, sizeBuf, body]);
}

function makeWebmBuffer(durationValue: number, timestampScale = 1_000_000, floatSize: 4 | 8 = 8, unknownSegmentSize = false): Buffer {
  const ebmlHeader = ebmlElement("1a45dfa3", Buffer.from([0x42, 0x86, 0x81, 0x01]));
  const scaleBuf = Buffer.alloc(4);
  scaleBuf.writeUInt32BE(timestampScale, 0);
  const durBuf = Buffer.alloc(floatSize);
  if (floatSize === 4) durBuf.writeFloatBE(durationValue, 0);
  else durBuf.writeDoubleBE(durationValue, 0);
  const infoBody = Buffer.concat([
    ebmlElement("2ad7b1", scaleBuf),
    ebmlElement("4489", durBuf)
  ]);
  const segmentBody = Buffer.concat([
    ebmlElement("1549a966", infoBody),
    ebmlElement("1f43b675", Buffer.alloc(8))
  ]);
  return Buffer.concat([ebmlHeader, ebmlElement("18538067", segmentBody, unknownSegmentSize)]);
}

async function createBasicContentProject(): Promise<string> {
  const root = await makeTempDir("avw-r3-proj-");
  await createProject({
    targetRoot: root,
    projectName: "demo",
    pack: "official-ai-video",
    ide: "codex",
    imagePlatform: "openai",
    videoPlatform: "seedance"
  });
  const projectRoot = path.join(root, "demo");
  await syncProject({ repoRoot, projectRoot, ide: "codex", pack: "official-ai-video" });
  return projectRoot;
}

describe("R3 CLI hardening regressions", () => {
  test("P0-1 & P1-7: jianying-draft env allowlist, UTF-8/GBK decode, LOCALAPPDATA discovery, draftName traversal, and non-object index", async () => {
    const env = buildJycryptoEnv("C:\\Jianying\\11.6.0.14552", {
      PATH: "C:\\Windows\\System32",
      SYSTEMROOT: "C:\\Windows",
      OPENAI_API_KEY: "secret-should-not-leak",
      LIBTV_TOKEN: "secret-token"
    });
    expect(env.JY_DIR).toBe("C:\\Jianying\\11.6.0.14552");
    expect(env.PATH).toBe("C:\\Windows\\System32");
    expect(env.OPENAI_API_KEY).toBeUndefined();
    expect(env.LIBTV_TOKEN).toBeUndefined();

    const utf8Path = "C:\\Users\\u\\AppData\\Local\\JianyingPro\\uninst.exe";
    expect(decodeRegistryOutput(Buffer.from(utf8Path, "utf8"))).toBe(utf8Path);
    // GBK bytes for "张三" = D5 C5 C8 FD
    const gbkBytes = Buffer.concat([
      Buffer.from("D:\\Apps\\", "ascii"),
      Buffer.from([0xd5, 0xc5, 0xc8, 0xfd]),
      Buffer.from("\\JianyingPro\\uninst.exe", "ascii")
    ]);
    expect(decodeRegistryOutput(gbkBytes)).toContain("张三");

    const fakeLocalAppData = await makeTempDir("avw-r3-localappdata-");
    const verDir = path.join(fakeLocalAppData, "JianyingPro", "11.6.0.14552");
    await fs.ensureDir(verDir);
    await fs.writeFile(path.join(verDir, "videoeditor.dll"), "fake-dll");
    delete process.env.AVW_JIANYING_DIR;
    process.env.LOCALAPPDATA = fakeLocalAppData;
    expect(discoverJianyingDir()).toBe(verDir);

    const projectRoot = await createBasicContentProject();
    await fs.outputFile(path.join(projectRoot, "03_分镜与镜头", "场-001", "00_场总览.md"), "# 场-001 场总览\n");
    await fs.outputFile(
      path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "00_镜头组总览.md"),
      "# 镜头组-001 镜头组总览\n"
    );
    const shotDir = path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "镜头-001");
    await fs.outputFile(
      path.join(shotDir, "00_镜头-001.md"),
      [
        "# 镜头 001：测试",
        "",
        "- 观看顺序：1",
        "- 目标时长：5 秒",
        "",
        renderAutoBlock("分镜速览", "待刷新"),
        "",
        renderAutoBlock("图片提示词", "待刷新"),
        "",
        renderManualBlock("视频提示词前段", "前段"),
        "",
        renderAutoBlock("镜头段拼装", "待拼装"),
        "",
        renderManualBlock("视频提示词后段", "后段")
      ].join("\n")
    );
    await fs.outputFile(path.join(shotDir, "分镜-01.md"), "# 分镜-01\n\n- **画面与动作**：人物走动。\n");
    await refreshRoughCutPlan(projectRoot);

    const draftsParent = await makeTempDir("avw-r3-drafts-parent-");
    const draftsRoot = path.join(draftsParent, "sub", "drafts");
    await fs.ensureDir(draftsRoot);
    const outsideSentinelDir = path.join(draftsParent, "outside");
    await fs.ensureDir(outsideSentinelDir);
    await fs.writeFile(path.join(outsideSentinelDir, "keep.txt"), "safe", "utf8");
    const indexFilePath = path.join(draftsRoot, "root_meta_info.json");
    await fs.writeFile(indexFilePath, "null", "utf8");
    const jycryptoPath = path.join(draftsRoot, "jycrypto.exe");
    await fs.writeFile(jycryptoPath, "dummy");

    // Traversal must be rejected BEFORE resolveJianyingProfile (no DLL mismatch masked as pass, no side effects).
    const traversalResult = await generateJianyingDraft({
      projectRoot,
      jianyingDir: verDir,
      jycryptoPath,
      draftsRoot,
      indexFilePath,
      draftName: "../../outside"
    });
    expect(traversalResult.ok).toBe(false);
    expect(traversalResult.issues[0]?.code).toBe("jianying-draft-error");
    expect(traversalResult.issues[0]?.message).toContain("草稿名称");
    expect(traversalResult.issues[0]?.message).not.toContain("videoeditor.dll");
    expect(await fs.readFile(path.join(outsideSentinelDir, "keep.txt"), "utf8")).toBe("safe");

    // parseJianyingRootIndex rejects non-plain-object JSON values.
    expect(() => parseJianyingRootIndex("null")).toThrow();
    expect(() => parseJianyingRootIndex("[]")).toThrow();
    expect(() => parseJianyingRootIndex('"str"')).toThrow();
    expect(() => parseJianyingRootIndex("{bad")).toThrow();
    expect(parseJianyingRootIndex('{"all_draft_store":[]}')).toEqual({ all_draft_store: [] });

    // atomicWriteFileWithRetry retries transient EPERM and cleans temp file on permanent failure.
    const atomicTarget = path.join(draftsRoot, "atomic-index.json");
    await fs.writeFile(atomicTarget, '{"orig":true}', "utf8");
    const origRename = fs.rename.bind(fs);
    let renameAttempts = 0;
    const renameSpy = vi.spyOn(fs, "rename").mockImplementation(async (oldPath, newPath) => {
      renameAttempts += 1;
      if (renameAttempts === 1) {
        const err = new Error("busy") as NodeJS.ErrnoException;
        err.code = "EPERM";
        throw err;
      }
      return origRename(oldPath, newPath);
    });
    await atomicWriteFileWithRetry(atomicTarget, '{"updated":true}', "tmp-root_meta");
    expect(renameAttempts).toBe(2);
    expect(await fs.readFile(atomicTarget, "utf8")).toBe('{"updated":true}');
    expect((await fs.readdir(draftsRoot)).some((n) => n.startsWith(".tmp-root_meta-"))).toBe(false);

    renameSpy.mockImplementation(async () => {
      const err = new Error("disk error") as NodeJS.ErrnoException;
      err.code = "EIO";
      throw err;
    });
    await expect(atomicWriteFileWithRetry(atomicTarget, '{"broken":true}', "tmp-fail")).rejects.toThrow("disk error");
    renameSpy.mockRestore();
    expect(await fs.readFile(atomicTarget, "utf8")).toBe('{"updated":true}');
    expect((await fs.readdir(draftsRoot)).some((n) => n.startsWith(".tmp-fail-"))).toBe(false);

    // copyDraftVideosDedup deduplicates identical source paths and renames distinct files sharing a basename.
    const srcA = await makeTempDir("avw-r3-vid-a-");
    const srcB = await makeTempDir("avw-r3-vid-b-");
    const fileA = path.join(srcA, "clip.mp4");
    const fileB = path.join(srcB, "clip.mp4");
    await fs.writeFile(fileA, "content-a", "utf8");
    await fs.writeFile(fileB, "content-b", "utf8");
    const videoOut = path.join(draftsRoot, "materials", "video");
    const copied = await copyDraftVideosDedup(
      [
        { sourceAbsolutePath: fileA, row: { cutOrder: 1, watchOrder: 1, shotKey: "s1", storyboardNames: [], videoFile: "clip.mp4", videoIdentity: null, availability: "accepted", durationSeconds: 1, startSeconds: 0, endSeconds: 1 } },
        { sourceAbsolutePath: fileA, row: { cutOrder: 2, watchOrder: 2, shotKey: "s2", storyboardNames: [], videoFile: "clip.mp4", videoIdentity: null, availability: "accepted", durationSeconds: 1, startSeconds: 1, endSeconds: 2 } },
        { sourceAbsolutePath: fileB, row: { cutOrder: 3, watchOrder: 3, shotKey: "s3", storyboardNames: [], videoFile: "clip.mp4", videoIdentity: null, availability: "accepted", durationSeconds: 1, startSeconds: 2, endSeconds: 3 } }
      ],
      videoOut
    );
    expect(copied).toEqual(["clip.mp4", "clip_2.mp4"]);
    expect(await fs.readFile(path.join(videoOut, "clip.mp4"), "utf8")).toBe("content-a");
    expect(await fs.readFile(path.join(videoOut, "clip_2.mp4"), "utf8")).toBe("content-b");
  });

  test("P0-2 & P1-3: libtv login phone works without credentials, and unwrapResponse catches code!==0 without data", async () => {
    const requests: string[] = [];
    const stubServer = http.createServer((req, res) => {
      requests.push(`${req.method} ${req.url}`);
      res.writeHead(200, { "content-type": "application/json" });
      if (req.url?.includes("sendLoginPhoneCode")) {
        res.end(JSON.stringify({ code: 0, msg: "ok" }));
        return;
      }
      if (req.url?.includes("errorNoData")) {
        res.end(JSON.stringify({ code: 40001, msg: "token expired" }));
        return;
      }
      res.end(JSON.stringify({ code: 40001, msg: "token expired" }));
    });
    await new Promise<void>((resolve) => stubServer.listen(0, "127.0.0.1", resolve));
    const port = (stubServer.address() as { port: number }).port;
    const baseUrl = `http://127.0.0.1:${port}`;
    try {
      const api = new LibTvApiClient({
        baseUrl,
        passportBaseUrl: baseUrl,
        canvasBaseUrl: baseUrl,
        allowInsecureLocalHttp: true
      });
      await expect(api.listProjects()).rejects.toThrow(/token expired/);

      // Unauthenticated login phone command must not throw missing-credentials error.
      const fakeHome = await makeTempDir("avw-r3-home-");
      process.env.LIBTV_CREDENTIALS_PATH = path.join(fakeHome, "missing-creds.json");
      process.env.LIBTV_PASSPORT_API_BASE_URL = baseUrl;
      process.env.LIBTV_ALLOW_INSECURE_LOCAL_HTTP = "1";
      const program = new Command();
      program.exitOverride();
      registerLibTvCommands(program);
      const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
      await program.parseAsync(["node", "cli", "libtv", "login", "phone", "-p", "13800138000"]);
      expect(requests.some((r) => r.includes("sendLoginPhoneCode"))).toBe(true);
      expect(logSpy).toHaveBeenCalled();
    } finally {
      await new Promise<void>((resolve) => stubServer.close(() => resolve()));
    }
  });

  test("P0-3: media-backup rejects corrupt manifests and skips root symlinks", async () => {
    const valid = renderBackupManifest({
      format: "avw-media-backup",
      schemaVersion: 1,
      createdAt: "2026-01-01T00:00:00Z",
      sourceProjectRoot: "/proj",
      entries: [{ relativePath: "outputs/a.png", bytes: 10, sha256: "abc" }],
      excluded: [],
      totalBytes: 10
    });
    expect(parseBackupManifest(valid)).toBeDefined();

    expect(parseBackupManifest(JSON.stringify({ 备份格式: "avw-media-backup" }))).toBeUndefined();
    expect(parseBackupManifest(JSON.stringify({ 备份格式: "avw-media-backup", 文件: "bad" }))).toBeUndefined();
    expect(parseBackupManifest(JSON.stringify({ 备份格式: "avw-media-backup", 文件: [null] }))).toBeUndefined();
    expect(parseBackupManifest(JSON.stringify({ 备份格式: "avw-media-backup", 文件: [{ 相对路径: "a.png", 字节: -1, sha256: "x" }] }))).toBeUndefined();
    expect(parseBackupManifest(JSON.stringify({ 备份格式: "avw-media-backup", 文件: [{ 相对路径: "a.png", sha256: "x" }] }))).toBeUndefined();
    expect(parseBackupManifest(JSON.stringify({ 备份格式: "avw-media-backup", 文件: [{ 相对路径: "a.png", 字节: 5 }] }))).toBeUndefined();

    const projectRoot = await makeTempDir("avw-r3-backup-src-");
    const outsideDir = await makeTempDir("avw-r3-backup-out-");
    await fs.writeFile(path.join(outsideDir, "secret.txt"), "outside");
    const linkedRoot = path.join(projectRoot, "outputs");
    let linked = false;
    try {
      await fs.symlink(outsideDir, linkedRoot, process.platform === "win32" ? "junction" : "dir");
      linked = true;
    } catch {
      linked = false;
    }
    if (linked) {
      const scan = await scanBackupEntries(projectRoot, { roots: ["outputs"] });
      expect(scan.entries).toHaveLength(0);
      expect(scan.skipped).toContain("outputs");
    }
  });

  test("P0-4: obsidian export case-insensitive root/orphan checks and verify percent-encoded drive escape", async () => {
    const projectRoot = await createBasicContentProject();
    if (process.platform === "win32") {
      const variantOut = projectRoot === projectRoot.toLowerCase()
        ? projectRoot.toUpperCase()
        : projectRoot.toLowerCase();
      await expect(
        exportObsidianVault({ projectRoot, outRoot: variantOut, force: false, includePluginRecipes: false, inProjectView: false })
      ).rejects.toThrow(/cannot be the project root/i);
    }

    const vaultRoot = await makeTempDir("avw-r3-vault-orphan-");
    const assetRel = "05_素材审阅/_素材/关键帧/镜头-001/kf_v001_c01.png";
    const assetAbs = path.join(vaultRoot, ...assetRel.split("/"));
    await fs.outputFile(assetAbs, "png");
    const altVaultRoot = process.platform === "win32" ? vaultRoot.toUpperCase() : vaultRoot;
    await removeOrphanedMediaAssets(altVaultRoot, [
      { sourcePath: assetAbs, relativePath: "outputs/kf.png", vaultPath: assetRel, embedTarget: "x", exists: true }
    ]);
    expect(await fs.pathExists(assetAbs)).toBe(true);

    // Percent-encoded drive path link must be rejected by verifyProject.
    await fs.outputFile(path.join(projectRoot, "01_概念策划", "escape.md"), "# Test\n\n[bad](%44%3a/secret.md)\n");
    const verified = await verifyProject({ projectRoot, ide: "codex", pack: "official-ai-video" });
    expect(verified.issues.some((i) => i.code === "broken-relative-link" && i.message.includes("%44%3a"))).toBe(true);
  });

  test("P1-1 & P1-2: libtv createGroup parent edge, ensureGroups UUID mapping, anchor checkpointing, onTaskCreated, attempts, and invalid polling", async () => {
    const detail: LibTvProjectDetailResult = {
      projectUuid: "p1",
      nodes: [{ id: "parent-uuid", name: "父分组", type: "group" }],
      edges: []
    };
    const batchBodies: Array<Record<string, unknown>> = [];
    const fakeClient = {
      getProjectDetail: vi.fn(async () => ({
        ...detail,
        nodes: [...detail.nodes],
        edges: [...detail.edges]
      })),
      batchNodes: vi.fn(async (body: Record<string, unknown>) => {
        batchBodies.push(body);
        const nodes = ((body.nodes as { create?: Array<Record<string, unknown>> })?.create ?? []);
        for (const rec of nodes) {
          detail.nodes.push({ id: String(rec.nodeKey), name: String(rec.name), type: "group" });
        }
        const conns = ((body.connections as { create?: Array<{ connectionId: string; source: string; target: string }> })?.create ?? []);
        for (const edge of conns) {
          detail.edges.push({ id: edge.connectionId, source: edge.source, target: edge.target });
        }
      })
    };
    const httpBackend = new HttpLibTvBackend(fakeClient as unknown as LibTvApiClient);
    const createdGroup = await httpBackend.createGroup({
      projectUuid: "p1",
      name: "子分组",
      parentGroupNodeKey: "parent-uuid"
    });
    expect(createdGroup.name).toBe("子分组");
    expect(detail.edges.some((e) => e.source === "parent-uuid" && e.target === createdGroup.id)).toBe(true);

    // Invalid polling guards in execution.ts
    const mockBackend = new MockLibTvBackend();
    await expect(
      runNodeGeneration(mockBackend, {
        projectUuid: "p1",
        node: { nodeKey: "n1", nodeType: "image", name: "n1", data: {} },
        modelKey: "m",
        prompt: "p",
        taskType: "image",
        pollIntervalMs: Number.NaN,
        timeoutMs: 100
      })
    ).rejects.toThrow(CliUserError);
    await expect(
      runNodeGeneration(mockBackend, {
        projectUuid: "p1",
        node: { nodeKey: "n1", nodeType: "image", name: "n1", data: {} },
        modelKey: "m",
        prompt: "p",
        taskType: "image",
        pollIntervalMs: 10,
        timeoutMs: 0
      })
    ).rejects.toThrow(CliUserError);

    // onTaskCreated fires before first getGenerationProgress
    const events: string[] = [];
    const customBackend: LibTvBackend = {
      ...mockBackend,
      createGeneration: vi.fn(async () => {
        events.push("create");
        return { taskId: "task-123", nodeId: "n1" };
      }),
      getGenerationProgress: vi.fn(async () => {
        events.push("poll");
        throw new Error("network boom");
      })
    } as unknown as LibTvBackend;
    await expect(
      runNodeGeneration(customBackend, {
        projectUuid: "p1",
        node: { nodeKey: "n1", nodeType: "image", name: "n1", data: {} },
        modelKey: "m",
        prompt: "p",
        taskType: "image",
        pollIntervalMs: 1,
        timeoutMs: 500,
        onTaskCreated: (taskId) => {
          events.push(`task:${taskId}`);
        }
      })
    ).rejects.toThrow("network boom");
    expect(events).toEqual(["create", "task:task-123", "poll"]);

    // applyPlan anchor checkpointing & group UUID passing + catch taskId/attempts handling
    const applyRoot = await makeTempDir("avw-r3-apply-");
    await fs.copy(path.join(repoRoot, "examples", "官方示例-云上早市"), applyRoot);
    await writeBinding(applyRoot, { projectUuid: "mock-project" });
    for (const [kind, name] of [
      ["characters", "罗婆婆三视图"],
      ["characters", "沈安三视图"],
      ["characters", "小满三视图"],
      ["scenes", "小镇修伞铺场景图"],
      ["scenes", "云上早市场景图"],
      ["scenes", "镇口晨光场景图"]
    ] as const) {
      await fs.outputFile(path.join(applyRoot, "assets", "anchors", kind, `${name}.png`), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    }
    const uploadGroupKeys: string[] = [];
    let uploadCalls = 0;
    const anchorFailBackend = new MockLibTvBackend();
    const origCreateGroup = anchorFailBackend.createGroup.bind(anchorFailBackend);
    const origUploadAsset = anchorFailBackend.uploadAsset.bind(anchorFailBackend);
    anchorFailBackend.createGroup = async (input) => {
      const g = await origCreateGroup(input);
      return { ...g, id: `uuid-${input.name}` };
    };
    anchorFailBackend.uploadAsset = async (input) => {
      uploadGroupKeys.push(input.groupNodeKey ?? "");
      uploadCalls += 1;
      if (uploadCalls === 2) throw new Error("anchor-2 failed");
      return origUploadAsset(input);
    };
    await expect(applyPlan(applyRoot, anchorFailBackend, { only: ["anchors"] })).rejects.toThrow("anchor-2 failed");
    expect(uploadGroupKeys[0]).toBe("uuid-锚点素材");
    const savedState = await readState(applyRoot);
    expect(savedState?.anchors).toHaveLength(1);

    // applyPlan catch block initializes fallback attempts=0 -> 1 and preserves LibTvGenerationError.taskId
    const kfGroupKeys: string[] = [];
    const kfFailBackend = new MockLibTvBackend();
    const origKfCreateGroup = kfFailBackend.createGroup.bind(kfFailBackend);
    kfFailBackend.createGroup = async (input) => {
      const g = await origKfCreateGroup(input);
      return { ...g, id: `uuid-${input.name}` };
    };
    kfFailBackend.createNode = async (input) => {
      kfGroupKeys.push(input.groupNodeKey ?? "");
      throw new LibTvGenerationError("timeout", "first failure", "task-xyz");
    };
    const configPath = path.join(applyRoot, "project.config.yaml");
    const baseCfg = await fs.readFile(configPath, "utf8");
    await fs.writeFile(configPath, `${baseCfg.replace(/^libtv:\r?\n(?:[ \t]+.*\r?\n?)*/mu, "").trimEnd()}\nlibtv:\n  image_model: mj-v8.2\n  video_model: star-video2\n`, "utf8");
    const kfRes = await applyPlan(applyRoot, kfFailBackend, { only: ["keyframes"], allowGeneration: true, pollIntervalMs: 1, timeoutMs: 500 });
    expect(kfGroupKeys[0]).toMatch(/^uuid-/);
    expect(kfRes.state.keyframes[0]?.attempts).toBe(1);
    expect(kfRes.state.keyframes[0]?.taskId).toBe("task-xyz");

    // refine.ts post-gen error must NOT overwrite round.status back to failed
    const refineRoot = await makeTempDir("avw-r3-refine-");
    await fs.copy(path.join(repoRoot, "examples", "官方示例-云上早市"), refineRoot);
    await writeState(refineRoot, {
      version: 1,
      projectUuid: "mock-project",
      anchors: [],
      keyframes: [{
        groupId: "group-001",
        shotId: "shot-001",
        keyframeId: "keyframe-01",
        sourcePath: "04_图片提示词/001.md",
        prompt: "p",
        referenceTokens: [],
        nodeId: "base-kf-1",
        status: "pending-approval"
      }],
      videos: [],
      updatedAt: new Date().toISOString()
    });
    const refineBackend = new MockLibTvBackend();
    refineBackend.configureGeneration({ outputUrl: "https://93.184.216.34/refined.png" });
    await refineBackend.createGroup({ projectUuid: "mock-project", name: "group-001" });
    const bridgeMod = await import("../src/lib/libtv/media-bridge.js");
    vi.spyOn(bridgeMod, "buildLibTvMediaLocations").mockRejectedValueOnce(new Error("local fs boom"));
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const refined = await runRefine(refineRoot, refineBackend, "group-001/shot-001/keyframe-01", {
      allowGeneration: true,
      base: "first",
      instruction: "提亮面部",
      pollIntervalMs: 1,
      timeoutMs: 2000
    });
    expect(refined.state.keyframes[0]?.refineRounds?.[0]?.status).toBe("generated");
    expect(refined.state.keyframes[0]?.status).toBe("refined_generated");
    expect(stderrSpy).toHaveBeenCalledWith(expect.stringContaining("平台生成已成功"));
  });

  test("P1-4 & P2-2: libtv approve skips failed refine rounds, --base validates strictly, and --mock download avoids local binary", async () => {
    const projectRoot = await makeTempDir("avw-r3-approve-");
    await writeState(projectRoot, {
      version: 1,
      projectUuid: "mock-project",
      anchors: [],
      keyframes: [{
        groupId: "group-001",
        shotId: "shot-001",
        keyframeId: "keyframe-01",
        sourcePath: "x.md",
        prompt: "p",
        referenceTokens: [],
        nodeId: "kf-base",
        status: "refined_generated",
        refineRounds: [
          { round: 1, base: "first", baseNodeId: "kf-base", instruction: "r1", refineNodeId: "kf-r1", status: "generated" },
          { round: 2, base: "current", baseNodeId: "kf-r1", instruction: "r2", refineNodeId: "kf-r2", status: "failed" }
        ]
      }],
      videos: [],
      updatedAt: new Date().toISOString()
    });
    const program = new Command();
    program.exitOverride();
    registerLibTvCommands(program);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    await program.parseAsync(["node", "cli", "libtv", "approve", "group-001/shot-001/keyframe-01", "--project", projectRoot]);
    const st = await readState(projectRoot);
    expect(st?.keyframes[0]?.finalNodeId).toBe("kf-r1");
    expect(st?.keyframes[0]?.status).toBe("final_approved");

    // Invalid --base and invalid --poll-interval / --timeout / --x
    const program2 = new Command();
    program2.exitOverride();
    registerLibTvCommands(program2);
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await program2.parseAsync([
      "node", "cli", "libtv", "--mock", "refine", "group-001/shot-001/keyframe-01",
      "--instruction", "x", "--base", "latest", "--allow-generation", "--project", projectRoot
    ]);
    expect(process.exitCode).toBe(1);
    expect(errSpy.mock.calls.flat().join(" ")).toContain("无效的 --base");

    process.exitCode = undefined;
    errSpy.mockClear();
    const program3 = new Command();
    program3.exitOverride();
    registerLibTvCommands(program3);
    await program3.parseAsync([
      "node", "cli", "libtv", "--mock", "apply", "--project", projectRoot, "--dry-run", "--poll-interval", "abc"
    ]);
    expect(process.exitCode).toBe(1);
    expect(errSpy.mock.calls.flat().join(" ")).toContain("--poll-interval");

    // P2-2.3: libtv download --mock with --without-ai-watermark must NOT shell out to local libtv binary
    process.exitCode = undefined;
    errSpy.mockClear();
    const emptyPath = await makeTempDir("avw-r3-nobin-");
    process.env.LIBTV_CLI_BINARY = path.join(emptyPath, "nonexistent-libtv");
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(Buffer.from([0x89, 0x50, 0x4e, 0x47]), { status: 200, headers: { "content-type": "image/png" } })
    );
    const mockCreateNodeSpy = vi.spyOn(MockLibTvBackend.prototype, "getNode").mockResolvedValueOnce({
      nodeKey: "mock-n1",
      nodeType: "image",
      name: "mock-img",
      data: { url: ["https://93.184.216.34/a.png"] }
    });
    const outDir = await makeTempDir("avw-r3-dl-out-");
    const program4 = new Command();
    program4.exitOverride();
    registerLibTvCommands(program4);
    await program4.parseAsync([
      "node", "cli", "libtv", "--mock", "download",
      "-p", "mock-project", "-n", "mock-n1", "-o", outDir, "--without-ai-watermark"
    ]);
    mockCreateNodeSpy.mockRestore();
    fetchMock.mockRestore();
    // Must not complain about missing local libtv binary when --mock is set.
    expect(errSpy.mock.calls.flat().join(" ")).not.toContain("LIBTV_CLI_BINARY");
    expect(errSpy.mock.calls.flat().join(" ")).not.toContain("未找到本地 libtv CLI");
    expect(process.exitCode).toBeUndefined();

    // P2-2.1: libtv node default usage replaces {{Node <pipedKey>}} from stdin
    process.exitCode = undefined;
    errSpy.mockClear();
    let capturedPrompt: string | undefined;
    const updateSpy = vi.spyOn(MockLibTvBackend.prototype, "updateNode").mockImplementationOnce(async (input) => {
      capturedPrompt = input.prompt;
      return {
        nodeKey: input.nodeKey,
        nodeType: "image",
        name: "target",
        data: { params: { prompt: input.prompt } }
      };
    });
    const getNodeSpy = vi.spyOn(MockLibTvBackend.prototype, "getNode").mockImplementation(async (_p, ref) => ({
      nodeKey: ref,
      nodeType: "image",
      name: ref,
      data: { url: ["https://mock.invalid/" + ref + ".png"] }
    }));
    const origIsTTY = process.stdin.isTTY;
    const origIterator = process.stdin[Symbol.asyncIterator];
    Object.defineProperty(process.stdin, "isTTY", { value: false, configurable: true });
    process.stdin[Symbol.asyncIterator] = async function* (): AsyncGenerator<Buffer, undefined, unknown> {
      yield Buffer.from(JSON.stringify({ nodeKey: "piped-node-1" }) + "\n");
      return undefined;
    };
    try {
      const program5 = new Command();
      program5.exitOverride();
      registerLibTvCommands(program5);
      await program5.parseAsync([
        "node", "cli", "libtv", "--mock", "node", "target-node",
        "-p", "mock-project", "--stdin", "--prompt", "参考 {{Node piped-node-1}}"
      ]);
    } finally {
      Object.defineProperty(process.stdin, "isTTY", { value: origIsTTY, configurable: true });
      process.stdin[Symbol.asyncIterator] = origIterator;
      getNodeSpy.mockRestore();
      updateSpy.mockRestore();
    }
    // P2-1: libtv upload rejects non-finite --x / --y
    process.exitCode = undefined;
    errSpy.mockClear();
    const program6 = new Command();
    program6.exitOverride();
    registerLibTvCommands(program6);
    await program6.parseAsync([
      "node", "cli", "libtv", "--mock", "upload", "bad-coord",
      "-p", "mock-project", "-f", "demo.png", "--x", "abc", "--y", "0"
    ]);
    expect(process.exitCode).toBe(1);
    expect(errSpy.mock.calls.flat().join(" ")).toContain("--x");
    process.exitCode = undefined;
    expect(capturedPrompt).toBe("参考 {{Image 1}}");
  });

  test("P1-5: obsidian media-viewer resolves candidate.relativePath and frozen candidate.mediaDir", async () => {
    const projectRoot = await makeTempDir("avw-r3-media-view-");
    const customRel = "outputs/frozen-dir/custom_v001_c01.png";
    await fs.outputFile(path.join(projectRoot, ...customRel.split("/")), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    const record: MediaRecord = {
      identity: { category: "keyframe", objectId: "镜头-001", purpose: "关键帧-01", mediaDir: "outputs/new-dir" },
      displayName: "镜头-001 关键帧-01",
      source: "generated",
      currentSelection: "v001/c01",
      candidates: [{
        version: 1,
        candidate: 1,
        fileName: "custom_v001_c01.png",
        mediaDir: "outputs/frozen-dir",
        platformStatus: "completed",
        downloadStatus: "downloaded",
        reviewStatus: "accepted",
        selected: true
      }],
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z"
    };
    await fs.outputFile(path.join(projectRoot, ...mediaRecordPath(record.identity).split("/")), renderMediaRecord(record), "utf8");
    const display = await buildMediaReviewDisplay(projectRoot);
    expect([...display.assets.values()][0]?.exists).toBe(true);
    expect([...display.assets.values()][0]?.relativePath).toBe(customRel);
    const pages = await renderMediaReviewFiles(projectRoot, display);
    expect(pages.some((p) => p.content.includes("文件缺失"))).toBe(false);
  });

  test("P1-6: roughcut table parser keeps rows containing ---, detects 01_粗剪顺序说明.md conflict, and propagates issues", async () => {
    const projectRoot = await createBasicContentProject();
    await fs.outputFile(path.join(projectRoot, "03_分镜与镜头", "场-001", "00_场总览.md"), "# 场-001 场总览\n");
    await fs.outputFile(
      path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "00_镜头组总览.md"),
      "# 镜头组-001 镜头组总览\n"
    );
    const shotDir = path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "镜头-001");
    await fs.outputFile(
      path.join(shotDir, "00_镜头-001.md"),
      [
        "# 镜头 001：测试",
        "",
        "- 观看顺序：1",
        "- 目标时长：5 秒",
        "",
        renderAutoBlock("分镜速览", "待刷新"),
        "",
        renderAutoBlock("图片提示词", "待刷新"),
        "",
        renderManualBlock("视频提示词前段", "前段"),
        "",
        renderAutoBlock("镜头段拼装", "待拼装"),
        "",
        renderManualBlock("视频提示词后段", "后段")
      ].join("\n")
    );
    await fs.outputFile(
      path.join(shotDir, "分镜-01.md"),
      [
        "# 分镜-01",
        "",
        "## 一、本段正文（画面与动作）",
        "",
        "- **画面与动作**：动作。",
        "",
        "## 二、关键帧",
        "",
        "本段没有单独关键帧。",
        "",
        "## 三、视频提示词片段",
        "",
        "```text",
        "镜头1：动作。",
        "```",
        ""
      ].join("\n")
    );

    const customPlan = [
      "# 粗剪顺序表",
      "",
      renderAutoBlock(
        "粗剪顺序",
        [
          "| 成片顺序 | 观看顺序 | 镜头 | 分镜 | 选用版本 | 时长 | 成片起止 | 状态 |",
          "| --- | --- | --- | --- | --- | --- | --- | --- |",
          "| 1 | 1 | 场-001/镜头组-001/镜头-001 | 分镜-01 | clip---v1.mp4 | 5.0 秒 | 00:00.0 – 00:05.0 | ✅ 可用 |"
        ].join("\n")
      )
    ].join("\n");
    await fs.outputFile(path.join(projectRoot, ...ROUGH_CUT_PLAN_FILE.split("/")), customPlan, "utf8");
    const parsed = await readRoughCutTableRows(projectRoot);
    expect(parsed?.files.get("场-001/镜头组-001/镜头-001")).toBe("clip---v1.mp4");

    await refreshRoughCutPlan(projectRoot);
    const outDir = await makeTempDir("avw-r3-pack-");
    const instrFile = path.join(outDir, MEDIA_PACK_INSTRUCTIONS_FILE);
    await fs.writeFile(instrFile, "DO NOT OVERWRITE", "utf8");
    const packResult = await exportMediaPack(projectRoot, outDir);
    expect(packResult.ok).toBe(false);
    expect(packResult.issues.some((i) => i.code === "media-pack-conflict" && i.message.includes(MEDIA_PACK_INSTRUCTIONS_FILE))).toBe(true);
    expect(await fs.readFile(instrFile, "utf8")).toBe("DO NOT OVERWRITE");

    // Corrupt 分镜-01.md (missing required sections) so buildContentTree emits content-identity-invalid;
    // both refreshRoughCutPlan and checkRoughCutPlan must propagate it.
    await fs.outputFile(path.join(shotDir, "分镜-01.md"), "# 分镜-01\n\n仅标题无必需区块。\n", "utf8");
    const refreshed = await refreshRoughCutPlan(projectRoot);
    expect(refreshed.issues.some((i) => i.code === "content-identity-invalid")).toBe(true);
    const checked = await checkRoughCutPlan(projectRoot);
    expect(checked.issues.some((i) => i.code === "content-identity-invalid")).toBe(true);
  });

  test("P1-8 & P2-3: BOM+CRLF frontmatter, yamlString shotIndex, encoded link rewrite, code-block verify, and corrupt manifest CliUserError", async () => {
    const sourceFile: ObsidianSourceFile = {
      sourcePath: "03_分镜脚本/镜头-001.md",
      title: "镜头 \"引号\" 测试",
      headingTitle: "镜头 \"引号\" 测试",
      step: 3,
      sourceKind: "storyboard",
      shotId: "shot-001"
    };
    const otherFile: ObsidianSourceFile = {
      sourcePath: "03_分镜脚本/空格 目标.md",
      title: "空格 目标",
      step: 3,
      sourceKind: "storyboard"
    };
    const fm = renderFrontmatter(sourceFile, "demo", [sourceFile, otherFile]);
    expect(fm).toContain('\\"引号\\"');

    const crlfNote = "\uFEFF---\r\n投影生成: 是\r\n---\r\n\r\n正文见 [目标](%E7%A9%BA%E6%A0%BC%20%E7%9B%AE%E6%A0%87.md)\r\n";
    expect(hasGeneratedFrontmatterMarker(crlfNote)).toBe(true);
    expect(hasGeneratedFrontmatterMarker("---\r\n标题: x\r\n---\r\n投影生成: 是\r\n")).toBe(false);

    const rendered = renderGeneratedWorkflowNote(sourceFile, crlfNote, "demo", [sourceFile, otherFile]);
    // Must have only a single frontmatter block, and percent-encoded link must be rewritten.
    expect(rendered.match(/^---$/gm)?.length).toBe(2);
    expect(rendered).toContain("[[");
    expect(rendered).not.toContain("%E7%A9%BA%E6%A0%BC");

    // Corrupt manifest wraps in CliUserError.
    const corruptVault = await makeTempDir("avw-r3-manifest-");
    await fs.writeFile(path.join(corruptVault, "投影清单.json"), "{not-json", "utf8");
    await expect(readProjectionManifest(corruptVault)).rejects.toThrow(CliUserError);

    // verifyObsidianVault ignores links inside fenced code blocks and inline code.
    const projectRoot = await createBasicContentProject();
    const vaultDir = await makeTempDir("avw-r3-obs-verify-");
    await exportObsidianVault({ projectRoot, outRoot: vaultDir, force: false, includePluginRecipes: false, inProjectView: false });
    const homeFile = path.join(vaultDir, "00_开始审阅", "00_项目首页.md");
    const origHome = await fs.readFile(homeFile, "utf8");
    await fs.writeFile(
      homeFile,
      `${origHome}\n\n\`\`\`\`markdown\n\`\`\`text\n[fake](missing.md) [[missing]]\n\`\`\`\n\`\`\`\`\n\n行内 \`[inline](missing.md)\` 与 \`[[inline-missing]]\`\n`,
      "utf8"
    );
    const obsCheck = await verifyObsidianVault({ projectRoot, vaultRoot: vaultDir });
    expect(obsCheck.issues.filter((i) => i.code === "broken-obsidian-markdown-link")).toHaveLength(0);

    // clean-view reads CRLF frontmatter property
    const cleanProject = await createBasicContentProject();
    const inProjVault = path.join(cleanProject, "_views", "obsidian");
    await exportObsidianVault({ projectRoot: cleanProject, outRoot: inProjVault, force: false, includePluginRecipes: false, inProjectView: true });
    const manifestPath = path.join(inProjVault, "投影清单.json");
    const manifest = (await fs.readJson(manifestPath)) as { files: Array<{ vaultPath: string }> };
    const mdEntry = manifest.files.find((f) => f.vaultPath.endsWith(".md"))!;
    const mdAbs = path.join(inProjVault, ...mdEntry.vaultPath.split("/"));
    await fs.writeFile(mdAbs, (await fs.readFile(mdAbs, "utf8")).replace(/\r?\n/g, "\r\n"), "utf8");
    const cleanRes = await cleanInProjectObsidianView({
      projectRoot: cleanProject,
      dryRun: true,
      filter: { properties: [{ key: "投影生成", value: "是" }] }
    });
    expect(cleanRes.operations.length).toBeGreaterThan(0);
  });

  test("P1-9: media-bridge freezes savedDir case-insensitively on Windows", async () => {
    const projectRoot = await makeTempDir("avw-r3-bridge-");
    const outFile = path.join(projectRoot, "outputs", "kf", "shot-001_v001_c01.png");
    await fs.outputFile(outFile, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    const rootArg = process.platform === "win32" ? projectRoot.toLowerCase() : projectRoot;
    const fileArg = process.platform === "win32" ? outFile.toUpperCase() : outFile;
    const rec = await recordLibtvOutcome(rootArg, {
      identity: { category: "keyframe", objectId: "镜头-001", purpose: "关键帧-01", mediaDir: "outputs/other" },
      displayName: "测试",
      prompt: "p",
      outcome: "saved",
      filePath: fileArg,
      taskId: "t1"
    });
    expect(rec.candidates[0]?.mediaDir?.toLowerCase()).toBe("outputs/kf");
  });

  test("P2-4: wav handles data-before-fmt and webm/mkv EBML duration parsing", async () => {
    const dir = await makeTempDir("avw-r3-dur-");
    // WAV with data chunk before fmt chunk
    const sampleRate = 8000;
    const dataPayload = Buffer.alloc(sampleRate * 3);
    const dataChunk = Buffer.concat([
      Buffer.from("data"),
      (() => { const b = Buffer.alloc(4); b.writeUInt32LE(dataPayload.length); return b; })(),
      dataPayload
    ]);
    const fmt = Buffer.alloc(16);
    fmt.writeUInt16LE(1, 0);
    fmt.writeUInt16LE(1, 2);
    fmt.writeUInt32LE(sampleRate, 4);
    fmt.writeUInt32LE(sampleRate, 8);
    fmt.writeUInt16LE(1, 12);
    fmt.writeUInt16LE(8, 14);
    const fmtChunk = Buffer.concat([
      Buffer.from("fmt "),
      (() => { const b = Buffer.alloc(4); b.writeUInt32LE(fmt.length); return b; })(),
      fmt
    ]);
    const riff = Buffer.concat([
      Buffer.from("RIFF"),
      (() => { const b = Buffer.alloc(4); b.writeUInt32LE(4 + dataChunk.length + fmtChunk.length); return b; })(),
      Buffer.from("WAVE")
    ]);
    const wavPath = path.join(dir, "reversed.wav");
    await fs.writeFile(wavPath, Buffer.concat([riff, dataChunk, fmtChunk]));
    expect(wavDurationSeconds(wavPath)).toBeCloseTo(3, 6);

    const webmPath = path.join(dir, "clip.webm");
    await fs.writeFile(webmPath, makeWebmBuffer(4500, 1_000_000, 8, false));
    expect(webmDurationSeconds(webmPath)).toBeCloseTo(4.5, 6);
    expect(mediaDurationSeconds(webmPath)).toBeCloseTo(4.5, 6);

    const streamWebmPath = path.join(dir, "stream.mkv");
    await fs.writeFile(streamWebmPath, makeWebmBuffer(2500, 2_000_000, 4, true));
    expect(mediaDurationSeconds(streamWebmPath)).toBeCloseTo(5.0, 6);

    const corruptWebmPath = path.join(dir, "corrupt.webm");
    await fs.writeFile(corruptWebmPath, Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x00, 0x00, 0x00, 0x00]));
    expect(mediaDurationSeconds(corruptWebmPath)).toBeUndefined();
  });

  test("P2-1: libtv login web handles malformed URL (400), callback write error (500), and server error events", async () => {
    const credsModule = await import("../src/lib/libtv/credentials.js");
    vi.spyOn(credsModule, "writeLibTvCredentials").mockRejectedValueOnce(new Error("disk full"));
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const program = new Command();
    program.exitOverride();
    registerLibTvCommands(program);

    let loginUrl = "";
    errorSpy.mockImplementation((...args: unknown[]) => {
      const text = args.map(String).join(" ");
      const match = text.match(/https:\/\/www\.liblib\.tv[^\s]+/);
      if (match) loginUrl = match[0];
    });

    const parsePromise = program.parseAsync(["node", "cli", "libtv", "login", "web"]);
    for (let i = 0; i < 50 && !loginUrl; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(loginUrl).toContain("callback_url=");
    const callbackUrl = new URL(loginUrl).searchParams.get("callback_url")!;
    const badUrlStatus = await new Promise<number>((resolve, reject) => {
      const parsed = new URL(callbackUrl);
      const req = http.request({
        hostname: parsed.hostname,
        port: parsed.port,
        path: "http://[invalid",
        method: "GET"
      }, (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode ?? 0));
      });
      req.on("error", reject);
      req.end();
    });
    expect(badUrlStatus).toBe(400);

    const status = await new Promise<number>((resolve, reject) => {
      http.get(`${callbackUrl}?token=test-tok`, (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode ?? 0));
      }).on("error", reject);
    });
    await parsePromise;
    expect(status).toBe(500);
    expect(process.exitCode).toBe(1);

    // Server listen error must reject cleanly through runCliAction instead of crashing unhandled.
    process.exitCode = undefined;
    errorSpy.mockClear();
    const fakeServer = new http.Server();
    vi.spyOn(fakeServer, "listen").mockImplementation(function (this: http.Server) {
      queueMicrotask(() => {
        this.emit("error", new Error("EADDRINUSE fake"));
      });
      return this;
    });
    vi.spyOn(http, "createServer").mockReturnValueOnce(fakeServer);
    const programErr = new Command();
    programErr.exitOverride();
    registerLibTvCommands(programErr);
    await programErr.parseAsync(["node", "cli", "libtv", "login", "web"]);
    expect(process.exitCode).toBe(1);
    expect(errorSpy.mock.calls.flat().join(" ")).toContain("EADDRINUSE fake");
  });
});
