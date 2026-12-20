// Wave 2A 后端聚合与扫描接口测试：
// - 4 个新端点方法白名单 / 鉴权 / 未开项目门禁；
// - overview-dashboard（严格 7 步、无 .md 与原始 ID 泄露、场次树、待处理筛选）；
// - auto-health-check（安全只读体检、非 readonly 下仅安全补建缺失内部索引且不碰剧本/分镜正文）；
// - generation/catalog（汇总设定图 + 关键帧 + 视频待补项与真实提示词/参考图/单价，直连 batches/prepare）；
// - generation/picking-queue（统一设定图 + 关键帧 + 视频候选池，选用/审核联动立即更新）。
import { createServer, type RequestListener } from "node:http";
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import {
  describeMediaFile,
  mediaOutputDirectory,
  writeMediaRecord,
  type MediaIdentity,
  type MediaRecord,
} from "ai-video-workflow/lib/media-records";
import { assembleContentTree } from "ai-video-workflow/lib/content-assemble";
import { settingMediaIdentity } from "ai-video-workflow/lib/setting-media";

import { createRequestHandler } from "../src/service/main.js";
import { buildOverviewDashboard } from "../src/service/project/overview-aggregator.js";
import { handleProjectRoutes } from "../src/service/routes/project-routes.js";
import { createFileProposalStore } from "../src/service/persist/proposal-store.js";
import { createProjectSession } from "../src/service/project/session.js";
import { createMockGenerationPlatform } from "../src/service/tasks/mock-platform.js";
import { createHealthCheckFixture, type HealthCheckFixture } from "./helpers/project-fixture.js";

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==",
  "base64",
);
const CHAR_ID = "chr-111111111111111111111111";

const rawFetch = globalThis.fetch;
const TOKEN = "wave2a-api-token";

let fixture: HealthCheckFixture;
let base = "";
const platform = createMockGenerationPlatform({ timings: { queueDelayMs: 0, generateDelayMs: 0 } });
const session = createProjectSession({ generationPlatform: platform });
const server = createServer(createRequestHandler({ token: TOKEN, allowedOrigins: [] }, session) as RequestListener);

async function api(method: string, route: string, body?: unknown, withToken = true) {
  const response = await rawFetch(`${base}${route}`, {
    method,
    headers: {
      ...(withToken ? { authorization: `Bearer ${TOKEN}` } : {}),
      "content-type": "application/json",
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  let parsed: any = null;
  try {
    parsed = await response.json();
  } catch {
    parsed = null;
  }
  return { status: response.status, body: parsed };
}

beforeAll(async () => {
  fixture = await createHealthCheckFixture("wave2a-apis");

  // 写入 Step 2 设定人物（D64 单对象一目录 + H1，供 catalog 扫描）
  const shenQingDir = path.join(fixture.projectRoot, "02_世界设定", "角色", "沈清");
  mkdirSync(shenQingDir, { recursive: true });
  writeFileSync(
    path.join(shenQingDir, "00_沈清.md"),
    [
      "# 沈清",
      "",
      `- ID：${CHAR_ID}`,
      "- 核心身份：早市点心摊年轻摊主。",
      "- 生图提示词：年轻女摊主站在木质蒸汽早点摊前，晨光柔和，写实电影质感。",
      "",
    ].join("\n"),
    "utf8",
  );
  await assembleContentTree(fixture.projectRoot, { force: true, skipBackup: true });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

afterAll(async () => {
  await session.tasks?.whenSettled();
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  fixture?.cleanup();
});

describe("Wave 2A 新增总览与生成目录接口", () => {
  it("鉴权、方法白名单与未打开项目门禁严格拦截", async () => {
    for (const [method, route] of [
      ["GET", "/api/project/overview-dashboard"],
      ["POST", "/api/project/auto-health-check"],
      ["GET", "/api/generation/catalog"],
      ["GET", "/api/generation/picking-queue"],
    ] as const) {
      expect((await api(method, route, undefined, false)).status).toBe(401);
      const notOpen = await api(method, route);
      expect(notOpen.status).toBe(200);
      expect(notOpen.body).toMatchObject({ ok: false, error: { code: "not-open" } });
    }

    expect((await api("POST", "/api/project/overview-dashboard", {})).status).toBe(405);
    expect((await api("GET", "/api/project/auto-health-check")).status).toBe(405);
    expect((await api("POST", "/api/generation/catalog", {})).status).toBe(405);
    expect((await api("POST", "/api/generation/picking-queue", {})).status).toBe(405);

    // 路由层显式方法校验：绕过 main.ts 直调 handleProjectRoutes 同样返回 405
    for (const [badMethod, route] of [
      ["POST", "/api/project/overview-dashboard"],
      ["GET", "/api/project/auto-health-check"],
    ] as const) {
      let status = 0;
      let payload = "";
      const fakeRes = {
        statusCode: 0,
        setHeader() {},
        end(chunk?: string) {
          status = this.statusCode;
          payload = String(chunk ?? "");
        },
      };
      const handled = await handleProjectRoutes({
        req: { method: badMethod } as never,
        res: fakeRes as never,
        url: new URL(`http://127.0.0.1${route}`),
        pathname: route,
        method: badMethod,
        session,
        logsDirectory: null,
        servicePort: null,
      });
      expect(handled).toBe(true);
      expect(status).toBe(405);
      expect(JSON.parse(payload)).toMatchObject({ ok: false, error: { code: "method-not-allowed" } });
    }
  });

  it("overview-dashboard 严格返回 7 步完成度、场次树与不泄露 .md/原始 ID 的待办清单，且不破坏旧概览", async () => {
    const external = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("禁止真实外呼"));
    try {
      expect((await api("POST", "/api/project/open", { path: fixture.projectRoot })).body.ok).toBe(true);

      // 写一条待确认提案，检查脱敏是否生效
      const store = createFileProposalStore(fixture.projectRoot);
      const scriptAbs = path.join(fixture.projectRoot, "01_概念策划", "剧本.md");
      mkdirSync(path.dirname(scriptAbs), { recursive: true });
      writeFileSync(scriptAbs, "# 剧本\n\n- 一句话梗概：清晨市集的微光相遇。\n", "utf8");
      await store.save({
        origin: {
          userMessage: `把 ${CHAR_ID} 的开场台词调整一下`,
          agentRestatement: `调整 shot-01、scene-001、group-001 中 ${CHAR_ID} 的开场衔接`,
        },
        requirements: {
          original: ["修改剧本开场衔接"],
          newGoal: `修订 01_概念策划/剧本.md 中 ${CHAR_ID} 与 scene-001 / group-001 / shot-01 的衔接`,
          candidateKeeps: [],
          conflicts: [],
        },
        targets: [{
          relPath: "01_概念策划/剧本.md",
          anchor: { oldText: "清晨市集" },
          newText: "晨光市集",
          reason: "润色",
          baselineSha256: "0".repeat(64),
        }],
        shotIds: ["shot-001"],
      });

      const dashRes = await api("GET", "/api/project/overview-dashboard");
      expect(dashRes.status).toBe(200);
      expect(dashRes.body.ok).toBe(true);
      const dash = dashRes.body.data;

      expect(dash.shotCount).toBeGreaterThanOrEqual(1);
      expect(dash.totalDurationSec).toBe(10);
      expect(dash.steps).toHaveLength(7);
      expect(dash.steps.map((s: any) => s.key)).toEqual([
        "planning",
        "settings",
        "storyboard",
        "images",
        "videos",
        "production",
        "publish",
      ]);
      expect(JSON.stringify(dash.steps)).not.toContain("配音");
      expect(JSON.stringify(dash.steps)).not.toContain("生产清单");
      // 06_执行计划 空目录（仅 init 模板）不误亮第 6 步为 active
      const prodStep = dash.steps.find((s: any) => s.key === "production");
      expect(prodStep).toMatchObject({ status: "idle", statusText: "未开始" });
      expect(dash.nextAction).toMatchObject({ route: expect.any(String), label: expect.any(String) });

      expect(dash.todos.length).toBeGreaterThanOrEqual(1);
      for (const todo of dash.todos) {
        expect(todo.title).not.toMatch(/\.md\b|chr-|scn-|rev-|shot-\d+|scene-\d+|group-\d+/iu);
        expect(todo.summary).not.toMatch(/\.md\b|chr-|scn-|rev-|shot-\d+|scene-\d+|group-\d+/iu);
      }

      expect(dash.scenes.length).toBeGreaterThanOrEqual(1);
      expect(dash.scenes[0].shots[0]).toMatchObject({
        shotId: "shot-001",
        durationSec: 10,
      });

      // 回归确认：既有端点保持完好
      expect((await api("GET", "/api/project/overview")).body.ok).toBe(true);
      expect((await api("GET", "/api/project/media-status")).body.ok).toBe(true);
      expect(external).not.toHaveBeenCalled();
    } finally {
      external.mockRestore();
    }
  });

  it("auto-health-check 正常时零改动；缺失内部索引表时在备份保护下补建索引且不动创作正文", async () => {
    const storyboardPath = path.join(fixture.projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "镜头-001", "分镜-01.md");
    const storyboardBefore = readFileSync(storyboardPath, "utf8");

    const cleanRes = await api("POST", "/api/project/auto-health-check", {});
    expect(cleanRes.body.ok).toBe(true);
    expect(cleanRes.body.data.status).toBe("ok");
    expect(cleanRes.body.data.autoFixedCount).toBe(0);

    // 删掉安全内部索引表 03_分镜与镜头/00_镜头总表.md
    const indexTable = path.join(fixture.projectRoot, "03_分镜与镜头", "00_镜头总表.md");
    unlinkSync(indexTable);
    expect(existsSync(indexTable)).toBe(false);

    const fixedRes = await api("POST", "/api/project/auto-health-check", {});
    expect(fixedRes.body.ok).toBe(true);
    expect(fixedRes.body.data.autoFixedCount).toBeGreaterThanOrEqual(1);
    expect(fixedRes.body.data.details.autoFixedItems.length).toBeGreaterThanOrEqual(1);
    expect(readFileSync(storyboardPath, "utf8")).toBe(storyboardBefore);
    expect(readFileSync(indexTable, "utf8")).toContain("镜头-001");
  });

  it("generation/catalog 扫描设定/关键帧/视频待补项并带出真实提示词、参考与单价，且可直连 batches/prepare", async () => {
    const catalogRes = await api("GET", "/api/generation/catalog");
    expect(catalogRes.status).toBe(200);
    expect(catalogRes.body.ok).toBe(true);
    const catalog = catalogRes.body.data;

    expect(catalog.effectivePlatform).toBe("mock");
    expect(catalog.libtvReady).toBe(false);
    expect(catalog.pricingUpdatedAt).toMatch(/^\d{4}-\d{2}-\d{2}$/);

    const settingItem = catalog.items.find((i: any) => i.kindGroup === "setting" && i.objectId === CHAR_ID);
    const kfItem = catalog.items.find((i: any) => i.kindGroup === "keyframe" && i.shotId === "shot-001");
    const vidItem = catalog.items.find((i: any) => i.kindGroup === "video" && i.shotId === "shot-001");

    expect(settingItem).toBeDefined();
    expect(settingItem.prompt).toContain("年轻女摊主");
    expect(settingItem.estimatedCredits).toBeGreaterThan(0);

    expect(kfItem).toBeDefined();
    expect(kfItem.prompt).toContain("sunlight slicing through blinds");
    expect(kfItem.estimatedCredits).toBeGreaterThan(0);

    expect(vidItem).toBeDefined();
    expect(vidItem.duration).toBe("10");
    expect(vidItem.estimatedCredits).toBeGreaterThan(0);

    // V6-M1 已下线直接生成提交端点 /api/generation/batches/prepare
    const prep = await api("POST", "/api/generation/batches/prepare", { items: [] });
    expect([404, 405]).toContain(prep.status);
  });

  it("generation/picking-queue 统一聚合设定图 + 关键帧 + 视频候选，并支持设定图选用与镜头审核联动", async () => {
    const settingId = settingMediaIdentity("foundation", CHAR_ID)!;
    const kfId: MediaIdentity = { category: "keyframe", objectId: "镜头-001", purpose: "keyframe-01" };
    const vidId: MediaIdentity = { category: "video", objectId: "镜头-001", purpose: "视频" };

    for (const [identity, name, fileName] of [
      [settingId, "沈清基底", "char_v001_c01.png"],
      [kfId, "镜头001关键帧01", "kf_v001_c01.png"],
      [vidId, "镜头001视频", "vid_v001_c01.mp4"],
    ] as const) {
      const dir = path.join(fixture.projectRoot, mediaOutputDirectory(identity));
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, fileName), PNG);
      const described = (await describeMediaFile(path.join(dir, fileName)))!;
      const rec: MediaRecord = {
        identity,
        displayName: name,
        source: "generated",
        candidates: [{
          version: 1,
          candidate: 1,
          fileName,
          platformStatus: "completed",
          downloadStatus: "downloaded",
          reviewStatus: "unreviewed",
          selected: true,
          bytes: described.bytes,
          sha256: described.sha256,
        }],
        currentSelection: fileName,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      await writeMediaRecord(fixture.projectRoot, rec);
    }

    const qRes = await api("GET", "/api/generation/picking-queue");
    expect(qRes.body.ok).toBe(true);
    const items = qRes.body.data.items;

    const settingEntry = items.find((i: any) => i.kindGroup === "setting" && i.settingId === CHAR_ID);
    const kfEntry = items.find((i: any) => i.kindGroup === "keyframe" && i.shotId === "shot-001");
    const vidEntry = items.find((i: any) => i.kindGroup === "video" && i.shotId === "shot-001");

    expect(settingEntry).toBeDefined();
    expect(settingEntry.jumpRoute).toBe("settings");
    expect(settingEntry.candidates[0].fileFound).toBe(true);
    expect(settingEntry.candidates[0].relativePath).toContain("char_v001_c01.png");

    expect(kfEntry).toBeDefined();
    expect(kfEntry.jumpRoute).toBe("images");
    expect(vidEntry).toBeDefined();
    expect(vidEntry.jumpRoute).toBe("videos");

    // 选用设定图 + 审核关键帧，立刻在下一轮 picking-queue 中体现已过状态
    const selRes = await api("POST", "/api/media/select", {
      settingId: CHAR_ID,
      identityKey: settingEntry.identityKey,
      version: 1,
      candidate: 1,
    });
    expect(selRes.body.ok).toBe(true);

    const revRes = await api("POST", "/api/media/review", {
      shotId: "shot-001",
      identityKey: kfEntry.identityKey,
      version: 1,
      candidate: 1,
      decision: "accepted",
    });
    expect(revRes.body.ok).toBe(true);

    const qRes2 = await api("GET", "/api/generation/picking-queue");
    const settingAfter = qRes2.body.data.items.find((i: any) => i.entryKey === settingEntry.entryKey);
    const kfAfter = qRes2.body.data.items.find((i: any) => i.entryKey === kfEntry.entryKey);
    expect(settingAfter.allReady).toBe(true);
    expect(kfAfter.allReady).toBe(true);

    // 1) POST /api/media/review 支持 settingId 四态审核 + 错配拦截
    const settingMismatch = await api("POST", "/api/media/review", {
      settingId: "chr-000000000000000000000000",
      identityKey: settingEntry.identityKey,
      version: 1,
      candidate: 1,
      decision: "needs-recheck",
    });
    expect(settingMismatch.body).toMatchObject({ ok: false, error: { code: "identity-object-mismatch" } });

    const settingRecheck = await api("POST", "/api/media/review", {
      settingId: CHAR_ID,
      identityKey: settingEntry.identityKey,
      version: 1,
      candidate: 1,
      decision: "needs-recheck",
    });
    expect(settingRecheck.body.ok).toBe(true);
    expect(settingRecheck.body.data.candidate.markedNeedsRecheck).toBe(true);

    const settingAccept = await api("POST", "/api/media/review", {
      settingId: CHAR_ID,
      identityKey: settingEntry.identityKey,
      version: 1,
      candidate: 1,
      decision: "accepted",
    });
    expect(settingAccept.body.ok).toBe(true);
    expect(settingAccept.body.data.candidate.humanState).toBe("accepted");

    // 2) Step 2 设定目录支持按 entity.category 映射 state 子项，且选片队列无批次历史时回查基底参考
    const STATE_ID = "sta-222222222222222222222222";
    writeFileSync(
      path.join(fixture.projectRoot, "02_世界设定", "角色", "沈清", "00_沈清.md"),
      [
        "# 沈清",
        "",
        `- ID：${CHAR_ID}`,
        "- 核心身份：早市点心摊年轻摊主。",
        "- 生图提示词：年轻女摊主站在木质蒸汽早点摊前，晨光柔和，写实电影质感。",
        "",
        "## 状态：早市忙碌态",
        "",
        `- ID：${STATE_ID}`,
        "- 生图提示词：参考 {{Image 1}} 沈清，忙碌盛点心。",
        "",
      ].join("\n"),
      "utf8",
    );
    const stateIdentity = settingMediaIdentity("state", STATE_ID)!;
    const stateDir = path.join(fixture.projectRoot, mediaOutputDirectory(stateIdentity));
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(path.join(stateDir, "sta_v001_c01.png"), PNG);
    const stateDescribed = (await describeMediaFile(path.join(stateDir, "sta_v001_c01.png")))!;
    await writeMediaRecord(fixture.projectRoot, {
      identity: stateIdentity,
      displayName: "沈清 · 早市忙碌态",
      source: "generated",
      candidates: [{
        version: 1,
        candidate: 1,
        fileName: "sta_v001_c01.png",
        platformStatus: "completed",
        downloadStatus: "downloaded",
        reviewStatus: "unreviewed",
        selected: false,
        bytes: stateDescribed.bytes,
        sha256: stateDescribed.sha256,
      }],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    const catStateRes = await api("GET", "/api/generation/catalog");
    const stateCatItem = catStateRes.body.data.items.find((i: any) => i.objectId === STATE_ID);
    expect(stateCatItem).toBeDefined();
    expect(stateCatItem.settingKind).toBe("state");

    const qRes3 = await api("GET", "/api/generation/picking-queue");
    const statePickEntry = qRes3.body.data.items.find((i: any) => i.settingId === STATE_ID);
    expect(statePickEntry).toBeDefined();
    expect(statePickEntry.references.some((r: any) => String(r.label).includes("基底"))).toBe(true);

    // 3) 硬盘文件被替换/损坏导致 sha256 失配时，catalog 必须立即检出并重列入待重看
    const settingDiskFile = path.join(fixture.projectRoot, mediaOutputDirectory(settingId), "char_v001_c01.png");
    writeFileSync(settingDiskFile, Buffer.concat([PNG, Buffer.from("disk-tampered")]));
    const catCorrupted = await api("GET", "/api/generation/catalog");
    const corruptedItem = catCorrupted.body.data.items.find((i: any) => i.objectId === CHAR_ID);
    expect(corruptedItem).toBeDefined();
    expect(corruptedItem.status).toBe("needs-recheck");

    // 4) 孤立设定条目（无 md 定义且 displayName 为空或含 24 位 ID）在 picking-queue 必须脱敏为可读名称，不把 24 位 ID 暴露到 objectLabel
    const ORPHAN_ID = "chr-999999999999999999999999";
    const orphanIdentity = settingMediaIdentity("foundation", ORPHAN_ID)!;
    const orphanDir = path.join(fixture.projectRoot, mediaOutputDirectory(orphanIdentity));
    mkdirSync(orphanDir, { recursive: true });
    writeFileSync(path.join(orphanDir, "orphan_v001_c01.png"), PNG);
    const orphanDescribed = (await describeMediaFile(path.join(orphanDir, "orphan_v001_c01.png")))!;
    await writeMediaRecord(fixture.projectRoot, {
      identity: orphanIdentity,
      displayName: ORPHAN_ID,
      source: "generated",
      candidates: [{
        version: 1,
        candidate: 1,
        fileName: "orphan_v001_c01.png",
        platformStatus: "completed",
        downloadStatus: "downloaded",
        reviewStatus: "unreviewed",
        selected: false,
        bytes: orphanDescribed.bytes,
        sha256: orphanDescribed.sha256,
      }],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    const qResOrphan = await api("GET", "/api/generation/picking-queue");
    const orphanEntry = qResOrphan.body.data.items.find((i: any) => i.settingId === ORPHAN_ID);
    expect(orphanEntry).toBeDefined();
    expect(orphanEntry.objectLabel).toBe("未命名角色设定图");
    expect(orphanEntry.objectLabel).not.toMatch(/chr-[0-9a-f]{6,}/iu);
    expect(orphanEntry.displayName).not.toMatch(/chr-[0-9a-f]{6,}/iu);

    // 5) 孤立关键帧/视频（无 shotInfo 且 displayName 为 raw shot-xxx）在 picking-queue 必须脱敏为可读名称
    const orphanKfId: MediaIdentity = { category: "keyframe", objectId: "shot-099", purpose: "keyframe-01" };
    const orphanVidId: MediaIdentity = { category: "video", objectId: "shot-098", purpose: "视频" };
    for (const [identity, rawDisplay, fileName] of [
      [orphanKfId, "shot-099", "kf_099_v001_c01.png"],
      [orphanVidId, "shot-098", "vid_098_v001_c01.mp4"],
    ] as const) {
      const dir = path.join(fixture.projectRoot, mediaOutputDirectory(identity));
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, fileName), PNG);
      const described = (await describeMediaFile(path.join(dir, fileName)))!;
      await writeMediaRecord(fixture.projectRoot, {
        identity,
        displayName: rawDisplay,
        source: "generated",
        candidates: [{
          version: 1,
          candidate: 1,
          fileName,
          platformStatus: "completed",
          downloadStatus: "downloaded",
          reviewStatus: "unreviewed",
          selected: false,
          bytes: described.bytes,
          sha256: described.sha256,
        }],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
    }
    const qResOrphanShot = await api("GET", "/api/generation/picking-queue");
    const orphanKfEntry = qResOrphanShot.body.data.items.find((i: any) => i.shotId === "shot-099");
    const orphanVidEntry = qResOrphanShot.body.data.items.find((i: any) => i.shotId === "shot-098");
    expect(orphanKfEntry.objectLabel).toBe("未命名分镜关键帧");
    expect(orphanVidEntry.objectLabel).toBe("未命名镜头视频");

    // 6) overview-dashboard 失败任务待办：设定类附带 settingId，无 sceneInfo 镜头类保留 shotId，且 params 携带 taskId
    const fakeFailedTasks = [
      {
        id: "task-setting-fail-1",
        type: "generation",
        state: "finished",
        lifecycleState: "failed",
        flags: [],
        stages: [],
        generation: {
          batchId: "b1",
          snapshotFingerprint: "1".repeat(64),
          itemIndex: 0,
          ordinal: 1,
          item: {
            objectId: CHAR_ID,
            category: "character",
            purpose: "foundation",
            prompt: "沈清",
            count: 1,
            platform: "mock",
            model: "lib-image-2.6-s",
            scenario: "success",
            references: [],
          },
          estimatedAmount: 10,
          concurrencyLimit: 2,
        },
        result: { ok: false, error: { code: "gen-fail", message: "失败" } },
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      {
        id: "task-unassigned-shot-fail-2",
        type: "generation",
        state: "finished",
        lifecycleState: "failed",
        flags: [],
        stages: [],
        generation: {
          batchId: "b2",
          snapshotFingerprint: "2".repeat(64),
          itemIndex: 0,
          ordinal: 1,
          item: {
            objectId: "shot-098",
            category: "video",
            purpose: "视频",
            prompt: "孤立镜头",
            count: 1,
            platform: "mock",
            model: "star-video2.5",
            scenario: "success",
            references: [],
          },
          estimatedAmount: 25,
          concurrencyLimit: 2,
        },
        result: { ok: false, error: { code: "gen-fail", message: "失败" } },
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
    ];
    const dashWithFailures = await buildOverviewDashboard({
      ...session,
      tasks: { listTasks: () => fakeFailedTasks },
    } as never);
    expect(dashWithFailures.ok).toBe(true);
    if (dashWithFailures.ok) {
      const settingTodo = dashWithFailures.data.todos.find((t) => t.id === "media:failed:task-setting-fail-1");
      expect(settingTodo).toMatchObject({
        settingId: CHAR_ID,
        params: { tab: "tasks", taskId: "task-setting-fail-1" },
      });
      expect(settingTodo?.shotId).toBeUndefined();

      const orphanShotTodo = dashWithFailures.data.todos.find((t) => t.id === "media:failed:task-unassigned-shot-fail-2");
      expect(orphanShotTodo).toMatchObject({
        shotId: "shot-098",
        params: { tab: "tasks", taskId: "task-unassigned-shot-fail-2" },
      });
    }
  });

  it("buildGenerationCatalog 对无自定义展示名的镜头统一转为人读「镜头-NNN」，不直出 shot-001", async () => {
    const unnamedFixture = await createHealthCheckFixture("unnamed-shot");
    try {
      const shotDir = path.join(unnamedFixture.projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "镜头-001");
      writeFileSync(
        path.join(shotDir, "00_镜头-001.md"),
        [
          "> 所属场与组：场-001 ｜ 镜头组-001",
          "",
          "- 目标时长：5秒",
          "",
        ].join("\n"),
        "utf8",
      );
      writeFileSync(
        path.join(shotDir, "分镜-01.md"),
        [
          "# 分镜-01",
          "",
          "## 一、本段画面与动作",
          "",
          "- 景别与视角：近景。",
          "",
          "## 二、本段关键帧",
          "",
          "#### 关键帧 01",
          "",
          "- 对应分镜：分镜 1",
          "- 关键时刻：主角推门",
          "",
          "```text",
          "",
          "```",
          "",
          "## 三、视频提示词",
          "",
          "```text",
          "",
          "```",
          "",
        ].join("\n"),
        "utf8",
      );
      await assembleContentTree(unnamedFixture.projectRoot, { force: true, skipBackup: true });

      const openRes = await api("POST", "/api/project/open", { path: unnamedFixture.projectRoot });
      expect(openRes.body.ok).toBe(true);

      const catRes = await api("GET", "/api/generation/catalog");
      expect(catRes.status).toBe(200);
      expect(catRes.body.ok).toBe(true);
      const kfItem = catRes.body.data.items.find((i: any) => i.kindGroup === "keyframe" && i.shotId === "shot-001");
      const vidItem = catRes.body.data.items.find((i: any) => i.kindGroup === "video" && i.shotId === "shot-001");

      expect(kfItem).toBeDefined();
      expect(kfItem.objectLabel).toBe("镜头-001 · 关键帧 01");
      expect(kfItem.objectLabel).not.toContain("shot-001");
      expect(kfItem.prompt).not.toContain("shot-001");

      expect(vidItem).toBeDefined();
      expect(vidItem.objectLabel).toBe("镜头-001 · 镜头视频");
      expect(vidItem.objectLabel).not.toContain("shot-001");
      expect(vidItem.prompt).not.toContain("shot-001");
    } finally {
      await api("POST", "/api/project/open", { path: fixture.projectRoot });
      unnamedFixture.cleanup();
    }
  });
});
