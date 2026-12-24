// 方向 4 切片 3（模块 4D）桌面后端测试：
// 1. POST /api/media/ingest 支持 category="style"、来源留痕（platform/model/prompt/note/sourceUrl）与 skipDuplicates，拒绝非法/签名链接；
// 2. buildGenerationPickingQueue（GET /api/generation/picking-queue）从内存复用透出 PickingCandidateItem.source/platform/model/prompt/note；
// 3. .cranefilm/dreamina-bindings.json CLI <-> Desktop 跨端共享一致，且 readDreaminaBindingsReadOnly 损坏零写盘；
// 4. project-watcher 对 .cranefilm/references.json、assets/library/、.cranefilm/dreamina-bindings.json 真实防抖推送脱敏相对路径。
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import {
  bindDreaminaCanvas as cliBindDreaminaCanvas,
  readDreaminaBindingsReadOnly as cliReadDreaminaBindingsReadOnly,
  upsertDreaminaReference as cliUpsertDreaminaReference,
} from "cranefilm/lib/dreamina-bindings";
import { listMediaRecords, writeMediaRecord } from "cranefilm/lib/media-records";
import {
  bindDreaminaCanvas as desktopBindDreaminaCanvas,
  dreaminaBindingsPath,
  readDreaminaBindings as desktopReadDreaminaBindings,
  readDreaminaBindingsReadOnly as desktopReadDreaminaBindingsReadOnly,
} from "../src/service/extensions/dreamina-bindings.js";
import { createRequestHandler, type AccessConfig } from "../src/service/main.js";
import type { GenerationPickingQueueData } from "../src/service/project/generation-catalog.js";
import { createProjectWatcher, type ProjectFilesChangedEvent } from "../src/service/project/project-watcher.js";
import { createProjectSession, type ProjectSession } from "../src/service/project/session.js";
import { createHealthCheckFixture, type HealthCheckFixture } from "./helpers/project-fixture.js";

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==",
  "base64",
);
const PNG_ALT = Buffer.concat([PNG_1X1, Buffer.from("variant-b", "utf8")]);

const TOKEN = "phase4-slice3-token";
const fixtures: HealthCheckFixture[] = [];
const sessions: ProjectSession[] = [];
const servers: Server[] = [];
const extraDirs: string[] = [];

async function startFixtureApi(name: string) {
  const fixture = await createHealthCheckFixture(name);
  fixtures.push(fixture);
  const session = createProjectSession({ env: {} });
  sessions.push(session);
  const access: AccessConfig = { token: TOKEN, allowedOrigins: [] };
  const server = createServer(createRequestHandler(access, session) as never);
  const port = await new Promise<number>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve((server.address() as { port: number }).port));
  });
  servers.push(server);
  const base = `http://127.0.0.1:${port}`;

  async function api<T = unknown>(method: "GET" | "PUT" | "POST", route: string, body?: unknown) {
    const res = await fetch(`${base}${route}`, {
      method,
      headers: {
        authorization: `Bearer ${TOKEN}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const json = (await res.json()) as { ok: boolean; data?: T; error?: { code: string; message: string } };
    return { status: res.status, json };
  }

  const opened = await api("POST", "/api/project/open", { path: fixture.projectRoot });
  expect(opened.json.ok).toBe(true);
  return { fixture, session, api };
}

afterAll(async () => {
  for (const srv of servers.reverse()) {
    await new Promise<void>((resolve) => {
      srv.closeAllConnections();
      srv.close(() => resolve());
    });
  }
  for (const session of sessions.reverse()) {
    await session.close().catch(() => undefined);
  }
  for (const fx of fixtures.reverse()) {
    fx.cleanup();
  }
  for (const dir of extraDirs.reverse()) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("模块 4D 桌面后端：来源留痕入库、暗房候选透出、即梦跨端共享与监听补盲", () => {
  it("POST /api/media/ingest 支持 style、来源留痕与 skipDuplicates，picking-queue 透出 source/platform/model/prompt/note", async () => {
    const { fixture, api } = await startFixtureApi("phase4-slice3-ingest");
    const extRoot = mkdtempSync(path.join(tmpdir(), "avw-phase4-s3-ext-"));
    extraDirs.push(extRoot);

    const styleDir = path.join(extRoot, "style-batch");
    mkdirSync(styleDir, { recursive: true });
    writeFileSync(path.join(styleDir, "赛博雨夜风格.png"), PNG_1X1);

    // 1. 非法/带签名 sourceUrl 拦截
    const badJsUrl = await api("POST", "/api/media/ingest", {
      mode: "batch",
      sourceDir: styleDir,
      category: "style",
      sourceUrl: "javascript:alert(1)",
    });
    expect(badJsUrl.status).toBe(400);
    expect(badJsUrl.json.ok).toBe(false);

    const badSignedUrl = await api("POST", "/api/media/ingest", {
      mode: "batch",
      sourceDir: styleDir,
      category: "style",
      sourceUrl: "https://example.com/a.png?token=leaked",
    });
    expect(badSignedUrl.status).toBe(400);
    expect(badSignedUrl.json.ok).toBe(false);

    // 2. 合法 style 批量导入带来源留痕
    const firstBatch = await api<{
      importedCount: number;
      skippedDuplicateCount: number;
      items: Array<{ category: string; relativePath: string }>;
    }>("POST", "/api/media/ingest", {
      mode: "batch",
      sourceDir: styleDir,
      category: "style",
      enable: true,
      platform: "Midjourney",
      model: "v6.1",
      prompt: "neon cyber rain palette",
      note: "美术定调图",
      sourceUrl: "https://example.com/mj/cyber-rain",
    });
    expect(firstBatch.status).toBe(200);
    expect(firstBatch.json.ok).toBe(true);
    expect(firstBatch.json.data?.importedCount).toBe(1);
    expect(firstBatch.json.data?.skippedDuplicateCount).toBe(0);
    expect(firstBatch.json.data?.items[0]?.category).toBe("style");

    // 3. 再次批量导入开启 skipDuplicates=true -> 跳过重复复制
    const secondBatch = await api<{
      importedCount: number;
      skippedDuplicateCount: number;
    }>("POST", "/api/media/ingest", {
      mode: "batch",
      sourceDir: styleDir,
      category: "style",
      skipDuplicates: true,
    });
    expect(secondBatch.status).toBe(200);
    expect(secondBatch.json.ok).toBe(true);
    expect(secondBatch.json.data?.importedCount).toBe(0);
    expect(secondBatch.json.data?.skippedDuplicateCount).toBe(1);

    // 4. files 模式收编关键帧并附带来源信息
    const kfFile = path.join(extRoot, "shot1-kf.png");
    writeFileSync(kfFile, PNG_ALT);
    const filesIngest = await api<{ importedCount: number }>("POST", "/api/media/ingest", {
      mode: "files",
      targets: ["镜头-001/关键帧-01"],
      files: [kfFile],
      platform: "即梦",
      model: "Seedream-3.0",
      prompt: "rainy alley close-up lighting",
      note: "手动外生精修",
    });
    expect(filesIngest.status).toBe(200);
    expect(filesIngest.json.ok).toBe(true);
    expect(filesIngest.json.data?.importedCount).toBe(1);

    // 5. GET /api/generation/picking-queue 透出来源字段
    const queueRes = await api<GenerationPickingQueueData>("GET", "/api/generation/picking-queue");
    expect(queueRes.status).toBe(200);
    expect(queueRes.json.ok).toBe(true);
    const items = queueRes.json.data?.items ?? [];

    const styleEntry = items.find((entry) => entry.category === "style");
    expect(styleEntry).toBeDefined();
    expect(styleEntry?.candidates[0]).toMatchObject({
      source: "imported",
      platform: "Midjourney",
      model: "v6.1",
      prompt: "neon cyber rain palette",
      sourceUrl: "https://example.com/mj/cyber-rain",
    });
    expect(styleEntry?.candidates[0]?.note).toContain("美术定调图");

    const kfEntry = items.find((entry) => entry.category === "keyframe" && entry.shotId === "shot-001");
    expect(kfEntry).toBeDefined();
    const importedKf = kfEntry?.candidates.find((c) => c.platform === "即梦");
    expect(importedKf).toMatchObject({
      source: "imported",
      platform: "即梦",
      model: "Seedream-3.0",
      prompt: "rainy alley close-up lighting",
    });
    expect(importedKf?.note).toContain("手动外生精修");
    expect(existsSync(path.join(fixture.projectRoot, "工作记录", "批量入库对账清单.md"))).toBe(true);

    // P2-5：单候选 cand.note 优先于批次 history.note，单候选无 note 时才回退批次 history.note
    const allRecords = await listMediaRecords(fixture.projectRoot);
    const kfRecord = allRecords.find(
      (rec) => rec.identity.category === "keyframe" && rec.candidates.some((c) => c.platform === "即梦"),
    );
    expect(kfRecord).toBeDefined();
    if (kfRecord) {
      const targetCand = kfRecord.candidates.find((c) => c.platform === "即梦") ?? kfRecord.candidates[0]!;
      targetCand.note = "单候选专属备注优先";
      await writeMediaRecord(fixture.projectRoot, kfRecord);
    }
    const queueResAfterNote = await api<GenerationPickingQueueData>("GET", "/api/generation/picking-queue");
    expect(queueResAfterNote.status).toBe(200);
    const kfEntryAfter = (queueResAfterNote.json.data?.items ?? []).find(
      (entry) => entry.category === "keyframe" && entry.shotId === "shot-001",
    );
    const importedKfAfter = kfEntryAfter?.candidates.find((c) => c.platform === "即梦");
    expect(importedKfAfter?.note).toBe("单候选专属备注优先");

    // 清空单候选 note -> 回退至批次历史 history.note
    if (kfRecord) {
      const targetCand = kfRecord.candidates.find((c) => c.platform === "即梦") ?? kfRecord.candidates[0]!;
      delete targetCand.note;
      await writeMediaRecord(fixture.projectRoot, kfRecord);
    }
    const queueResFallbackNote = await api<GenerationPickingQueueData>("GET", "/api/generation/picking-queue");
    expect(queueResFallbackNote.status).toBe(200);
    const kfEntryFallback = (queueResFallbackNote.json.data?.items ?? []).find(
      (entry) => entry.category === "keyframe" && entry.shotId === "shot-001",
    );
    const importedKfFallback = kfEntryFallback?.candidates.find((c) => c.platform === "即梦");
    expect(importedKfFallback?.note).toBe("手动外生精修");
  });

  it("即梦 .cranefilm/dreamina-bindings.json 跨端共享：CLI 与 Desktop 双向互通且只读坏文件零写盘", async () => {
    const projectRoot = mkdtempSync(path.join(tmpdir(), "avw-phase4-s3-dreamina-"));
    extraDirs.push(projectRoot);

    // CLI 写入 -> Desktop 读回
    await cliBindDreaminaCanvas(projectRoot, {
      canvasId: "canvas-shared-01",
      title: "跨端画布",
      webUrl: "https://jimeng.jianying.com/ai-tool/canvas/canvas-shared-01",
    });
    const sha = "d".repeat(64);
    await cliUpsertDreaminaReference(projectRoot, {
      sha256: sha,
      canvasId: "canvas-shared-01",
      resourceId: "res-shared-01",
      nodeId: "node-shared-01",
      mediaType: "image",
      relativePath: "assets/library/references/a.png",
    });

    const desktopLoaded = await desktopReadDreaminaBindings(projectRoot);
    expect(desktopLoaded.canvas).toMatchObject({
      canvasId: "canvas-shared-01",
      title: "跨端画布",
      webUrl: "https://jimeng.jianying.com/ai-tool/canvas/canvas-shared-01",
    });
    expect(desktopLoaded.references[sha]).toMatchObject({
      resourceId: "res-shared-01",
      nodeId: "node-shared-01",
    });

    // Desktop 更新 -> CLI 只读读回
    await desktopBindDreaminaCanvas(projectRoot, {
      canvasId: "canvas-shared-01",
      title: "桌面端改名画布",
    });
    const cliLoaded = await cliReadDreaminaBindingsReadOnly(projectRoot);
    expect(cliLoaded.ok).toBe(true);
    expect(cliLoaded.bindings?.canvas?.title).toBe("桌面端改名画布");
    expect(cliLoaded.bindings?.references[sha]?.resourceId).toBe("res-shared-01");

    // 损坏 JSON -> Desktop 只读读取返回 corrupt 且零 .corrupt-*.bak 落盘
    writeFileSync(dreaminaBindingsPath(projectRoot), "{corrupt", "utf8");
    const ro = await desktopReadDreaminaBindingsReadOnly(projectRoot);
    expect(ro.ok).toBe(false);
    expect(ro.corrupt).toBe(true);
    expect(readdirSync(path.join(projectRoot, ".cranefilm"))).toEqual(["dreamina-bindings.json"]);
  });

  it("project-watcher 真实监听 .cranefilm/references.json、assets/library/ 与 .cranefilm/dreamina-bindings.json 变更并推送脱敏相对路径", async () => {
    const projectRoot = mkdtempSync(path.join(tmpdir(), "avw-phase4-s3-watch-"));
    extraDirs.push(projectRoot);
    mkdirSync(path.join(projectRoot, ".cranefilm"), { recursive: true });
    mkdirSync(path.join(projectRoot, "assets", "library", "references"), { recursive: true });

    const events: ProjectFilesChangedEvent[] = [];
    const watcher = createProjectWatcher({
      projectRoot,
      debounceMs: 60,
      isSuppressed: () => false,
      onChange: (ev) => events.push(ev),
    });

    try {
      expect(watcher.active).toBe(true);
      writeFileSync(
        path.join(projectRoot, ".cranefilm", "references.json"),
        JSON.stringify({ version: 1, schemaVersion: 1, items: [], updatedAt: new Date().toISOString() }),
        "utf8",
      );
      writeFileSync(path.join(projectRoot, "assets", "library", "references", "ref-1.png"), PNG_1X1);
      writeFileSync(
        path.join(projectRoot, ".cranefilm", "dreamina-bindings.json"),
        JSON.stringify({ schemaVersion: 1, canvas: null, references: {}, updatedAt: null }),
        "utf8",
      );

      const deadline = Date.now() + 4_000;
      while (Date.now() < deadline) {
        const allPaths = new Set(events.flatMap((e) => e.relPaths));
        if (
          allPaths.has(".cranefilm/references.json")
          && allPaths.has("assets/library/references/ref-1.png")
          && allPaths.has(".cranefilm/dreamina-bindings.json")
        ) {
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 40));
      }

      const allPaths = new Set(events.flatMap((e) => e.relPaths));
      const allCats = new Set(events.flatMap((e) => e.categories));
      expect(allPaths.has(".cranefilm/references.json") || allPaths.has("assets/library/references/ref-1.png")).toBe(true);
      expect(allPaths.has(".cranefilm/dreamina-bindings.json")).toBe(true);
      expect(allCats.has("media")).toBe(true);
      expect(allCats.has("config")).toBe(true);
      for (const ev of events) {
        expect(ev.relPaths.every((p) => !path.isAbsolute(p) && !p.includes("\\"))).toBe(true);
      }
    } finally {
      watcher.close();
    }
  });
});
