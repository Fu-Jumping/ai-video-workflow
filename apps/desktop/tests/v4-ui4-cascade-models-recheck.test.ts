// V4-UI4 后端与链路专项测试：
// 1. 全 65 模型 extraParams 端到端透传至 LibTV 127.0.0.1 环回桩（含 __* 与 undefined 过滤）；
// 2. allocateProportionalDurations 精确正整数分配与退化场景显式校验异常；
// 3. Step 4 ↔ Step 5 参考图顺序双向同步（绝不覆盖手工锁定提示词）；
// 4. 4 级联动评估（0 级静默 / 1-2 级局部标记 + 暂停待发单 / 3 级全局波及）与通用「确认仍用」+ 指纹漂移自动重亮；
// 5. 6 项全片配置继承、65 模型规则校验、Step 5 多条 count、单镜「恢复默认」及 HTTP 405/strict/readonly 门禁。
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { assembleContentTree } from "ai-video-workflow/lib/content-assemble";
import { LIBTV_IMAGE_MODELS, LIBTV_VIDEO_MODELS } from "ai-video-workflow/lib/libtv/model-catalog";
import { mediaOutputDirectory, writeMediaRecord, type MediaIdentity } from "ai-video-workflow/lib/media-records";
import { parseYaml, stringifyYaml } from "ai-video-workflow/lib/yaml";

import { createRequestHandler, type AccessConfig } from "../src/service/main.js";
import { handlePromptRoutes } from "../src/service/routes/prompt-routes.js";
import {
  allocateProportionalDurations,
  applyCascadeImpact,
  DurationAllocationError,
  evaluateCascadeImpact,
  syncShotReferenceOrder,
  tryAllocateProportionalDurations,
} from "../src/service/project/cascade-engine.js";
import {
  readStep4Workspace,
  readStep5Workspace,
} from "../src/service/project/prompt-workspace.js";
import { acknowledgeRecheck } from "../src/service/project/recheck.js";
import { createFileProposalStore } from "../src/service/persist/proposal-store.js";
import { createProjectSession, type ProjectSession } from "../src/service/project/session.js";
import { normalizeCatalogModelSettings, parseGenerationInput } from "../src/service/tasks/generation.js";
import { previewAiGenerationGate } from "../src/service/tasks/ai-generation-gate.js";
import { createLibTvGenerationPlatform, LIBTV_GENERATION_API_PATHS } from "../src/service/tasks/libtv-platform.js";
import { createTaskManager } from "../src/service/tasks/manager.js";
import { buildValidMockMp4Buffer, buildValidMockPngBuffer } from "../src/service/tasks/mock-platform.js";
import { executeProposalWrite } from "../src/service/project/write-executor.js";
import { createHealthCheckFixture, type HealthCheckFixture } from "./helpers/project-fixture.js";

const TOKEN = "v4-ui4-backend-token";
const originalFetch = globalThis.fetch;
let externalFetchCalls: string[] = [];
let fixture: HealthCheckFixture | null = null;
let session: ProjectSession | null = null;
let server: Server | null = null;
let libtvStubServer: Server | null = null;
let baseUrl = "";

function sha256Buf(buf: Buffer | string): string {
  return createHash("sha256").update(buf).digest("hex");
}

async function waitUntil(predicate: () => boolean | Promise<boolean>, label: string, timeoutMs = 8000): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(`等待超时：${label}`);
}

async function callApi<T = unknown>(
  method: "GET" | "POST" | "PUT" | "DELETE",
  reqPath: string,
  body?: unknown,
): Promise<{ status: number; headers: Headers; ok: boolean; data?: T; error?: { code?: string; message?: string } }> {
  const res = await originalFetch(`${baseUrl}${reqPath}`, {
    method,
    headers: {
      authorization: `Bearer ${TOKEN}`,
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const json = (await res.json()) as { ok: boolean; data?: T; error?: { code?: string; message?: string } };
  return { status: res.status, headers: res.headers, ...json };
}

async function startSessionServer(): Promise<void> {
  session = createProjectSession({});
  const cfg: AccessConfig = { token: TOKEN, allowedOrigins: [] };
  server = createServer(createRequestHandler(cfg, session) as never);
  const port = await new Promise<number>((resolve) => {
    server!.listen(0, "127.0.0.1", () => resolve((server!.address() as { port: number }).port));
  });
  baseUrl = `http://127.0.0.1:${port}`;
  const openRes = await callApi("POST", "/api/project/open", { path: fixture!.projectRoot });
  expect(openRes.ok).toBe(true);
}

async function readJsonReq(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  const raw = Buffer.concat(chunks).toString("utf8");
  return raw.trim() ? (JSON.parse(raw) as unknown) : undefined;
}

beforeEach(async () => {
  externalFetchCalls = [];
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const urlStr = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (!urlStr.startsWith("http://127.0.0.1")) {
      externalFetchCalls.push(urlStr);
      throw new Error(`严禁真实外呼请求：${urlStr}`);
    }
    return originalFetch(input, init);
  }) as typeof fetch;

  fixture = await createHealthCheckFixture("v4-ui4-cascade");
  // 添加第二段分镜并统一镜头总创意时长为 9s（3s + 6s），验证 Step 5 多段等比分配
  const shotMetaAbs = path.join(fixture.projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "镜头-001", "00_镜头-001.md");
  writeFileSync(
    shotMetaAbs,
    readFileSync(shotMetaAbs, "utf8").replace("- 目标时长：10秒", "- 目标时长：9秒"),
    "utf8",
  );
  const sb1Abs = path.join(fixture.projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "镜头-001", "分镜-01.md");
  writeFileSync(
    sb1Abs,
    readFileSync(sb1Abs, "utf8").replace("## 二、本段关键帧", "- 分镜时长：3 秒\n\n## 二、本段关键帧"),
    "utf8",
  );
  const sb2Abs = path.join(fixture.projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "镜头-001", "分镜-02.md");
  writeFileSync(
    sb2Abs,
    [
      "# 分镜-02",
      "",
      "## 一、本段画面与动作",
      "",
      "- 分镜时长：6 秒",
      "- 景别与视角：中景",
      "- 画面与动作：人物环顾工作室桌面，抬手拂去木盒灰尘。",
      "- 声音：木盒轻响、风声。",
      "",
      "## 二、本段关键帧",
      "",
      "- 无新增关键帧，沿用本镜既有关键帧。",
      "",
      "## 三、视频提示词",
      "",
      "```text",
      "镜头2：中景，人物环顾工作室桌面，抬手拂去木盒灰尘，镜头轻推。",
      "```",
      "",
    ].join("\n"),
    "utf8",
  );
  await assembleContentTree(fixture.projectRoot, { force: true, skipBackup: true });
});

afterEach(async () => {
  globalThis.fetch = originalFetch;
  await session?.close();
  session = null;
  if (server) {
    await new Promise<void>((resolve) => {
      server!.closeAllConnections();
      server!.close(() => resolve());
    });
    server = null;
  }
  if (libtvStubServer) {
    await new Promise<void>((resolve) => {
      libtvStubServer!.closeAllConnections();
      libtvStubServer!.close(() => resolve());
    });
    libtvStubServer = null;
  }
  fixture?.cleanup();
  fixture = null;
  expect(externalFetchCalls).toEqual([]);
});

describe("V4-UI4 全 65 模型透传、4 级联动、等比时长与通用「确认仍用」", () => {
  it("全 65 模型 extraParams 端到端透传至 LibTV 平台层，且严格剔除 __* 内部键与 undefined", async () => {
    const projectRoot = fixture!.projectRoot;
    const pngBytes = buildValidMockPngBuffer(16, 16, [20, 120, 210, 255]);
    const mp4Bytes = buildValidMockMp4Buffer(5);
    const refRel = "assets/library/references/hero.png";
    mkdirSync(path.join(projectRoot, "assets", "library", "references"), { recursive: true });
    writeFileSync(path.join(projectRoot, refRel), pngBytes);
    const refSha = sha256Buf(pngBytes);

    const capturedCreates: Array<Record<string, unknown>> = [];
    let stubBase = "";
    libtvStubServer = createServer((req, res) => {
      void (async () => {
        const parsedUrl = new URL(req.url ?? "/", stubBase);
        const body = await readJsonReq(req);
        if (parsedUrl.pathname.startsWith("/media/") && parsedUrl.pathname.endsWith(".png")) {
          res.writeHead(200, { "content-type": "image/png" });
          res.end(pngBytes);
          return;
        }
        if (parsedUrl.pathname.startsWith("/media/") && parsedUrl.pathname.endsWith(".mp4")) {
          res.writeHead(200, { "content-type": "video/mp4" });
          res.end(mp4Bytes);
          return;
        }
        if (parsedUrl.pathname === LIBTV_GENERATION_API_PATHS.thirdAssetCheck) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ code: 0, data: { exists: true, url: `${stubBase}/cdn/ref.png` } }));
          return;
        }
        if (parsedUrl.pathname === LIBTV_GENERATION_API_PATHS.generationCreate) {
          capturedCreates.push(body as Record<string, unknown>);
          const b = body as { requestId: string; taskType: string };
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              code: 0,
              data: { taskId: `plat-${b.requestId}`, taskType: b.taskType },
            }),
          );
          return;
        }
        if (parsedUrl.pathname === LIBTV_GENERATION_API_PATHS.generationProgress) {
          const b = body as { taskIds?: string[]; requestId?: string };
          const targetId = b.taskIds?.[0] ?? "";
          const matchedCreate = capturedCreates.find((c) => `plat-${String(c.requestId)}` === targetId);
          const isVideo = matchedCreate?.taskType === "video";
          const signedUrl = isVideo
            ? `${stubBase}/media/${targetId}.mp4`
            : `${stubBase}/media/${targetId}.png`;
          const taskResult = JSON.stringify(
            isVideo ? { videos: [{ url: signedUrl }] } : { images: [{ url: signedUrl }] },
          );
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              code: 0,
              data: {
                progresses: [
                  {
                    taskId: targetId,
                    status: 2,
                    progressPercent: 100,
                    taskResult,
                    actualCredits: 12,
                  },
                ],
              },
            }),
          );
          return;
        }
        res.writeHead(404);
        res.end();
      })();
    });
    const stubPort = await new Promise<number>((resolve) => {
      libtvStubServer!.listen(0, "127.0.0.1", () => resolve((libtvStubServer!.address() as { port: number }).port));
    });
    stubBase = `http://127.0.0.1:${stubPort}`;

    const libtvPlatform = createLibTvGenerationPlatform({
      fetchImpl: originalFetch,
      getConfig: () => ({
        activePlatform: "libtv",
        accountBaseUrl: stubBase,
        canvasBaseUrl: stubBase,
        canvasId: "canvas-test-1",
        allowInsecureLocalHttp: true,
      }),
      getCredentials: () => ({
        credentials: {
          usertoken: "loopback-token",
          useruuid: "uuid-loopback-1",
          activeAccountId: 1,
        },
        error: null,
      }),
    });

    const tm = await createTaskManager({
      projectRoot,
      generationPlatform: libtvPlatform,
      generationPollIntervalMs: 15,
    });

    // 挑选含真实多参数与透明/画质/风格化属性的模型（覆盖生图与生视频）
    const libImg = LIBTV_IMAGE_MODELS.find((m) => m.key === "lib-image-2.6-s")!;
    expect(libImg).toBeDefined();
    const starVideo = LIBTV_VIDEO_MODELS.find((m) => m.key === "star-video2.5")!;
    expect(starVideo).toBeDefined();

    const prep = await tm.prepareGenerationBatch({
      skipKeyframeGate: true,
      skipKeyframeGateReason: "测试环境直行",
      items: [
        {
          objectId: "shot-001",
          category: "keyframe",
          purpose: "keyframe-01",
          prompt: "古风门廊静物特写",
          count: 1,
          aspect: "16:9",
          resolution: "2K",
          modeType: "image2image",
          platform: "libtv",
          model: libImg.key,
          extraParams: {
            quality: "high",
            background: "transparent",
            optionalUnset: undefined,
          },
          references: [{ path: refRel, version: "1", sha256: refSha }],
        },
        {
          objectId: "shot-001",
          category: "video",
          purpose: "视频",
          prompt: "镜头缓推穿过木门，保留环境声。",
          count: 2,
          aspect: "16:9",
          duration: "9s",
          modeType: "mixed2video",
          platform: "libtv",
          model: starVideo.key,
          extraParams: {
            enableSound: "on",
            enablePortraitCheck: 0,
          },
          references: [{ path: refRel, version: "1", sha256: refSha }],
        },
      ],
    });
    if (!prep.ok) throw new Error(`${prep.error.code}: ${prep.error.message}`);
    expect(prep.ok).toBe(true);

    const auth = await tm.authorizeGenerationBatch({
      authorized: true,
      authorizedBy: "自动化测试",
      snapshot: prep.data,
    });
    expect(auth.ok).toBe(true);
    if (!auth.ok) throw new Error(auth.error.message);
    // Step 5 count: 2 展开为 2 条视频任务 + 1 条关键帧任务 = 3 条
    expect(auth.data.tasks).toHaveLength(3);

    await waitUntil(
      () => auth.data.tasks.every((t) => tm.getTask(t.id)?.state === "finished"),
      "等待 3 个 LibTV 环回生成任务完成",
    );

    const imgCall = capturedCreates.find((c) => c.taskType === "image") as {
      params: Record<string, unknown>;
    };
    expect(imgCall).toBeDefined();
    expect(imgCall.params.quality).toBe("high");
    expect(imgCall.params.background).toBe("transparent");
    expect("optionalUnset" in imgCall.params).toBe(false);

    const vidCalls = capturedCreates.filter((c) => c.taskType === "video") as Array<{
      params: Record<string, unknown>;
    }>;
    expect(vidCalls).toHaveLength(2);
    for (const call of vidCalls) {
      expect(call.params.duration).toBe(9);
      expect(call.params.enableSound).toBe("on");
      expect(call.params.enablePortraitCheck).toBe(false);
    }

    // 平台层直调：验证 libtv-platform.ts 严格剔除 __* 内部键与 undefined，并覆盖标准规范字段
    const beforeCount = capturedCreates.length;
    await libtvPlatform.submit(
      {
        category: "keyframe",
        objectId: "shot-001",
        purpose: "keyframe-01",
        prompt: "直接验证平台层安全过滤",
        model: libImg.key,
        count: 1,
        aspect: "16:9",
        resolution: "2K",
        modeType: "image2image",
        projectRoot,
        references: [{ path: refRel, version: "1", sha256: refSha }],
        extraParams: {
          quality: "high",
          background: "transparent",
          __internalTrace: "should-strip",
          __secretDebugFlag: "must-drop",
          badUndefined: undefined,
        },
      },
      new AbortController().signal,
    );
    expect(capturedCreates.length).toBe(beforeCount + 1);
    const directCall = capturedCreates.at(-1) as { params: Record<string, unknown> };
    expect(directCall.params.quality).toBe("high");
    expect(directCall.params.background).toBe("transparent");
    expect("__internalTrace" in directCall.params).toBe(false);
    expect("__secretDebugFlag" in directCall.params).toBe(false);
    expect("badUndefined" in directCall.params).toBe(false);
  });

  it("allocateProportionalDurations：精确正整数分配（每段 >= 1 且和严格相等）与退化异常", () => {
    expect(allocateProportionalDurations([3, 6], 6)).toEqual([2, 4]);
    const alloc3 = allocateProportionalDurations([2, 3, 5], 8);
    expect(alloc3.every((n) => Number.isInteger(n) && n >= 1)).toBe(true);
    expect(alloc3.reduce((a, b) => a + b, 0)).toBe(8);

    const tight = allocateProportionalDurations([1, 1, 10], 4);
    expect(tight.every((n) => n >= 1)).toBe(true);
    expect(tight.reduce((a, b) => a + b, 0)).toBe(4);

    // 退化场景：目标时长小于段数，显式抛 DurationAllocationError，安全包装返回结构化报错
    expect(() => allocateProportionalDurations([2, 2, 2, 2, 2], 4)).toThrow(DurationAllocationError);
    expect(() => allocateProportionalDurations([], 5)).toThrow(DurationAllocationError);
    expect(() => allocateProportionalDurations([2, 0], 5)).toThrow(DurationAllocationError);
    expect(() => allocateProportionalDurations([2, 3], 0)).toThrow(DurationAllocationError);

    const safeFail = tryAllocateProportionalDurations([2, 2, 2, 2, 2], 4);
    expect(safeFail.ok).toBe(false);
    if (!safeFail.ok) {
      expect(safeFail.code).toBe("target-shorter-than-segments");
      expect(safeFail.message).toContain("小于分镜段数");
    }
  });

  it("Step 4 ↔ Step 5 参考图顺序双向同步，绝不覆盖手工锁定提示词，非 frames2video 保持平等参考序", async () => {
    const projectRoot = fixture!.projectRoot;
    const png = buildValidMockPngBuffer(8, 8, [10, 20, 30, 255]);
    const refDir = path.join(projectRoot, "assets", "library", "references");
    mkdirSync(refDir, { recursive: true });
    writeFileSync(path.join(refDir, "r1.png"), png);
    writeFileSync(path.join(refDir, "r2.png"), Buffer.concat([png, Buffer.from("x")]));
    const sha1 = sha256Buf(png);
    const sha2 = sha256Buf(Buffer.concat([png, Buffer.from("x")]));

    await startSessionServer();

    // 手工锁定 Step 5 提示词，确保后续 syncReferenceOrder 绝不覆写手改正文
    const manualSave5 = await callApi("POST", "/api/project/prompts/step5/save", {
      shotId: "shot-001",
      assembledPrompt: "手工锁定第 5 步正文：保持角色微表情连贯。\n\n无配乐、无字幕。",
      manualEdit: true,
    });
    expect(manualSave5.ok).toBe(true);

    const slotA = {
      id: "r1",
      path: "assets/library/references/r1.png",
      sha256: sha1,
      title: "甲图",
      intent: "character" as const,
      strength: "strict" as const,
    };
    const slotB = {
      id: "r2",
      path: "assets/library/references/r2.png",
      sha256: sha2,
      title: "乙图",
      intent: "scene_mood" as const,
      strength: "balanced" as const,
    };

    // 通过 HTTP 路由同步 Step 4 参考顺序 [A, B] -> 必须同步落入 Step 5
    const sync4to5 = await callApi<{ equalVisualReferenceOrder: boolean; preservedManualLocks: { step5: boolean } }>(
      "POST",
      "/api/project/prompts/sync-reference-order",
      { shotId: "shot-001", sourceStep: "step4", keyframeId: "keyframe-01", referenceOrder: [slotA, slotB] },
    );
    expect(sync4to5.ok).toBe(true);
    expect(sync4to5.data!.equalVisualReferenceOrder).toBe(true);
    expect(sync4to5.data!.preservedManualLocks.step5).toBe(true);

    const ws5After = await readStep5Workspace(projectRoot);
    expect(ws5After.shots[0]!.referenceOrder.map((s) => s.id)).toEqual(["r1", "r2"]);
    expect(ws5After.shots[0]!.manualText).toContain("手工锁定第 5 步正文");
    expect(ws5After.shots[0]!.assembledPrompt).toContain("手工锁定第 5 步正文");

    // 反向从 Step 5 重排为 [B, A] -> 必须同步回 Step 4 且不破坏手工锁定
    const resSync5to4 = await syncShotReferenceOrder(projectRoot, "shot-001", "step5", [slotB, slotA]);
    expect(resSync5to4.syncedSteps).toEqual(["step4", "step5"]);
    const ws4After = await readStep4Workspace(projectRoot);
    expect(ws4After.shots[0]!.keyframes[0]!.referenceOrder.map((s) => s.id)).toEqual(["r2", "r1"]);

    const overrides = JSON.parse(readFileSync(path.join(projectRoot, ".avw", "shot-overrides.json"), "utf8")) as {
      shots: Record<string, { video?: { syncMode?: string; manualPrompt?: string; promptSha256?: string; manualUpdatedAt?: string } }>;
    };
    const videoOv = overrides.shots["shot-001"]?.video;
    expect(videoOv?.syncMode).toBe("manual-locked");
    expect(videoOv?.manualPrompt).toContain("手工锁定第 5 步正文");
    expect(videoOv?.promptSha256).toMatch(/^[0-9a-f]{64}$/u);
    expect(videoOv?.manualUpdatedAt).toBeTruthy();
    const step5Sheet = readFileSync(path.join(projectRoot, "05_视频生成", "00_视频发片提示词总单.md"), "utf8");
    expect(step5Sheet).toContain("手工锁定第 5 步正文");
  });

  it("4 级联动（0 级静默 / 1-2 级局部标记与暂停队列 / 3 级全局波及）与通用「确认仍用」+ 指纹漂移重亮", async () => {
    const projectRoot = fixture!.projectRoot;
    const png = buildValidMockPngBuffer(4, 4, [90, 90, 90, 255]);
    const kfId: MediaIdentity = { category: "keyframe", objectId: "shot-001", purpose: "keyframe-01" };
    const kfDir = path.join(projectRoot, mediaOutputDirectory(kfId));
    mkdirSync(kfDir, { recursive: true });
    const kfFile = path.join(kfDir, "shot-001_keyframe-01_v001_c01.png");
    writeFileSync(kfFile, png);
    await writeMediaRecord(projectRoot, {
      identity: kfId,
      displayName: "关键帧 01",
      source: "imported",
      currentSelection: "shot-001_keyframe-01_v001_c01.png",
      candidates: [
        {
          version: 1,
          candidate: 1,
          fileName: "shot-001_keyframe-01_v001_c01.png",
          platformStatus: "completed",
          downloadStatus: "downloaded",
          reviewStatus: "accepted",
          selected: true,
          bytes: png.length,
          sha256: sha256Buf(png),
        },
      ],
      createdAt: "2026-12-09T00:00:00.000Z",
      updatedAt: "2026-12-09T00:00:00.000Z",
    });

    await startSessionServer();

    // 0 级静默评估：零写盘、零暂停、不入待重看清单
    let pausedCalls = 0;
    const lvl0 = await applyCascadeImpact(projectRoot, {
      changeKind: "cosmetic-note",
      targetShotIds: ["shot-001"],
      pauseQueuedTasks: async () => {
        pausedCalls += 1;
        return 1;
      },
    });
    expect(lvl0.plan.level).toBe(0);
    expect(lvl0.writtenEntries).toHaveLength(0);
    expect(pausedCalls).toBe(0);
    const recheck0 = await session!.recheckList();
    expect(recheck0.ok && recheck0.data.shots).toEqual([]);

    // 1-2 级局部联动：仅标记 shot-001 并触发暂停待发单任务
    const lvl2 = await applyCascadeImpact(projectRoot, {
      changeKind: "setting-entity",
      targetShotIds: ["shot-001"],
      scope: "all",
      reason: "主角袖口纹样微调",
      pauseQueuedTasks: async () => {
        pausedCalls += 1;
        return 2;
      },
    });
    expect(lvl2.plan.level).toBe(2);
    expect(lvl2.pausedTaskCount).toBe(2);
    expect(pausedCalls).toBe(1);

    // 验证 session.recheckList 与 Step 4 / Step 5 工作台均亮出待重看
    const recheckAfterL2 = await session!.recheckList();
    expect(recheckAfterL2.ok).toBe(true);
    if (recheckAfterL2.ok) {
      expect(recheckAfterL2.data.shots.map((s) => s.shotId)).toEqual(["shot-001"]);
      expect(recheckAfterL2.data.shots[0]!.reasons[0]!.kind).toBe("cascade-impact");
    }
    const ws4BeforeAck = await readStep4Workspace(projectRoot);
    expect(ws4BeforeAck.shots[0]!.recheckReasons.length).toBeGreaterThan(0);

    // 通用「确认仍用」按 scope="step4" 消标：Step 4 立刻消标，Step 5 仍保持待确认
    const ackStep4 = await callApi<{ clearedReasonKeys: string[] }>("POST", "/api/project/recheck/acknowledge", {
      shotId: "shot-001",
      scope: "step4",
    });
    expect(ackStep4.ok).toBe(true);
    expect(ackStep4.data!.clearedReasonKeys.length).toBeGreaterThan(0);

    const ws4AfterAck = await readStep4Workspace(projectRoot);
    const ws5StillWaiting = await readStep5Workspace(projectRoot);
    expect(ws4AfterAck.shots[0]!.recheckReasons).toEqual([]);
    expect(ws5StillWaiting.shots[0]!.recheckReasons.length).toBeGreaterThan(0);

    // 全片 scope="all" 确认仍用 -> session.recheckList 与 Step 5 也全部消标
    const ackAll = await acknowledgeRecheck(projectRoot, { shotId: "shot-001", scope: "all" });
    expect(ackAll.scope).toBe("all");
    const recheckCleared = await session!.recheckList();
    expect(recheckCleared.ok && recheckCleared.data.shots).toEqual([]);
    const ws5Cleared = await readStep5Workspace(projectRoot);
    expect(ws5Cleared.shots[0]!.recheckReasons).toEqual([]);

    // 上游再改导致指纹漂移（直接改写 Step 3 分镜正文）-> 待重看标必须自动重新亮起！
    const sb1Abs = path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "镜头-001", "分镜-01.md");
    writeFileSync(sb1Abs, `${readFileSync(sb1Abs, "utf8")}\n- 追加动作：手腕袖口在阳光下反光。\n`, "utf8");

    const recheckReLit = await session!.recheckList();
    expect(recheckReLit.ok).toBe(true);
    if (recheckReLit.ok) {
      expect(recheckReLit.data.shots.map((s) => s.shotId)).toEqual(["shot-001"]);
    }
    const ws4ReLit = await readStep4Workspace(projectRoot);
    expect(ws4ReLit.shots[0]!.recheckReasons.length).toBeGreaterThan(0);

    // 3 级全局大改：评估全片波及面
    const lvl3 = evaluateCascadeImpact({
      changeKind: "global-config",
      allShotIds: ["shot-001", "shot-002"],
      reason: "全片画幅改为 9:16 竖屏",
    });
    expect(lvl3.level).toBe(3);
    expect(lvl3.impactedShotIds).toEqual(["shot-001", "shot-002"]);
    expect(lvl3.affectedScopeSummary).toContain("2 个镜头");
  });

  it("消费全部 6 项全局配置、全 65 模型目录路由、Step 5 多条 count、单镜「恢复默认」与 405/strict/readonly 门禁", async () => {
    const projectRoot = fixture!.projectRoot;
    const cfgPath = path.join(projectRoot, "project.config.yaml");
    const cfg = parseYaml(readFileSync(cfgPath, "utf8")) as Record<string, unknown>;
    cfg.aspect_ratio = "21:9";
    cfg.style_mode = "reference";
    cfg.turnaround_keep_white_bg = true;
    cfg.image_avoid_words = ["现代招牌", "水印"];
    cfg.video_style_limit = "宽银幕胶片纹理";
    cfg.video_no_music = true;
    cfg.video_no_subtitle = false;
    cfg.video_keep_ambient = false;
    cfg.video_include_seg_duration = true;
    cfg.libtv = {
      image_model: "lib-image-2.6-s",
      image_settings: { quality: "high", background: "transparent" },
      video_model: "star-video2.5",
      video_settings: { duration: 6 },
    };
    writeFileSync(cfgPath, stringifyYaml(cfg), "utf8");

    await startSessionServer();

    // 1. model-catalog 返回全 65 模型且 405 方法拦截（HTTP 层拦截 + 路由级 Allow 头）
    const badMethodCat = await callApi("POST", "/api/project/prompts/model-catalog", {});
    expect(badMethodCat.status).toBe(405);
    const routeHeaders: Record<string, string> = {};
    const mockRes = {
      statusCode: 200,
      setHeader: (name: string, val: string) => {
        routeHeaders[name.toLowerCase()] = val;
      },
      end: () => {},
    };
    const handledRoute405 = await handlePromptRoutes({
      req: { method: "POST" } as IncomingMessage,
      res: mockRes as unknown as ServerResponse,
      url: new URL("http://127.0.0.1/api/project/prompts/model-catalog"),
      pathname: "/api/project/prompts/model-catalog",
      method: "POST",
      session: session!,
      logsDirectory: null,
      servicePort: null,
    });
    expect(handledRoute405).toBe(true);
    expect(mockRes.statusCode).toBe(405);
    expect(routeHeaders.allow).toBe("GET, HEAD");

    const catRes = await callApi<{ imageModels: unknown[]; videoModels: unknown[]; totalCount: number }>(
      "GET",
      "/api/project/prompts/model-catalog",
    );
    expect(catRes.ok).toBe(true);
    expect(catRes.data!.imageModels).toHaveLength(26);
    expect(catRes.data!.videoModels).toHaveLength(39);
    expect(catRes.data!.totalCount).toBe(65);

    // 2. 验证 Step 4 & Step 5 完整继承 6 项配置 + 等比秒数与多条 count
    const ws4 = await callApi<{
      aspectRatio: string;
      styleMode: string;
      turnaroundKeepWhiteBg: boolean;
      shots: Array<{ keyframes: Array<{ modelKey: string; params: Record<string, unknown>; isOverridden: boolean }> }>;
    }>("GET", "/api/project/prompts/step4");
    expect(ws4.ok).toBe(true);
    expect(ws4.data!.aspectRatio).toBe("21:9");
    expect(ws4.data!.styleMode).toBe("reference");
    expect(ws4.data!.turnaroundKeepWhiteBg).toBe(true);
    expect(ws4.data!.shots[0]!.keyframes[0]!.modelKey).toBe("lib-image-2.6-s");
    expect(ws4.data!.shots[0]!.keyframes[0]!.params.quality).toBe("high");
    expect(ws4.data!.shots[0]!.keyframes[0]!.isOverridden).toBe(false);

    const ws5 = await callApi<{
      styleMode: string;
      projectDefaultIncludeSegmentDuration: boolean;
      projectDefaultSoundConstraints: { keepAmbient: boolean; noMusic: boolean; noSubtitle: boolean };
      shots: Array<{
        shotId: string;
        includeSegmentDuration: boolean;
        targetDurationSeconds: number | null;
        effectiveGenDurationSeconds: number | null;
        durationDeltaSeconds: number | null;
        proportionalDurations: number[];
        validCounts: number[];
        isOverridden: boolean;
      }>;
    }>("GET", "/api/project/prompts/step5");
    expect(ws5.ok).toBe(true);
    expect(ws5.data!.styleMode).toBe("reference");
    expect(ws5.data!.projectDefaultIncludeSegmentDuration).toBe(true);
    expect(ws5.data!.projectDefaultSoundConstraints).toEqual({ keepAmbient: false, noMusic: true, noSubtitle: false });
    const shot5 = ws5.data!.shots[0]!;
    expect(shot5.includeSegmentDuration).toBe(true);
    // Step 3 创意时长 3s + 6s = 9s，配置生成时长 6s -> 差值 -3s，等比分配 [2, 4]
    expect(shot5.targetDurationSeconds).toBe(9);
    expect(shot5.effectiveGenDurationSeconds).toBe(6);
    expect(shot5.durationDeltaSeconds).toBe(-3);
    expect(shot5.proportionalDurations).toEqual([2, 4]);
    expect(shot5.isOverridden).toBe(false);

    // 3. 单镜改写 Step 5 模型参数 + 多条 count -> isOverridden=true，再点击「恢复默认」归位
    const multiCountVid = LIBTV_VIDEO_MODELS.find((m) => m.counts.includes(2)) ?? LIBTV_VIDEO_MODELS[0]!;
    const saveOverride = await callApi<{ shot: { isOverridden: boolean; params: Record<string, unknown> } }>(
      "POST",
      "/api/project/prompts/step5/save",
      {
        shotId: "shot-001",
        modelKey: multiCountVid.key,
        params: { count: multiCountVid.counts.includes(2) ? 2 : multiCountVid.counts[0] },
        styleLimitMode: "override",
        styleLimit: "单镜局部赛博风",
      },
    );
    expect(saveOverride.ok).toBe(true);
    expect(saveOverride.data!.shot.isOverridden).toBe(true);
    expect(saveOverride.data!.shot.params.count).toBe(multiCountVid.counts.includes(2) ? 2 : multiCountVid.counts[0]);

    const resetOverride = await callApi<{
      shotId: string;
      step5Shot?: { modelKey: string; styleLimitMode: string; isOverridden: boolean };
    }>("POST", "/api/project/prompts/reset-shot-override", { shotId: "shot-001", step: "step5" });
    expect(resetOverride.ok).toBe(true);
    expect(resetOverride.data!.step5Shot?.modelKey).toBe("star-video2.5");
    expect(resetOverride.data!.step5Shot?.styleLimitMode).toBe("inherit");
    expect(resetOverride.data!.step5Shot?.isOverridden).toBe(false);

    // 4. zod.strict() 与只读模式保护校验
    const badExtra = await callApi("POST", "/api/project/recheck/acknowledge", {
      shotId: "shot-001",
      unexpectedField: 123,
    });
    expect(badExtra.ok).toBe(false);
    expect(badExtra.error?.code).toBe("invalid-input");

    await session!.settings.save({ writeMode: "readonly" });
    for (const [route, payload] of [
      ["/api/project/recheck/acknowledge", { shotId: "shot-001" }],
      ["/api/project/prompts/sync-reference-order", { shotId: "shot-001", sourceStep: "step4", referenceOrder: [] }],
      ["/api/project/prompts/reset-shot-override", { shotId: "shot-001", step: "all" }],
    ] as const) {
      const blocked = await callApi("POST", route, payload);
      expect(blocked.ok).toBe(false);
      expect(blocked.error?.code).toBe("write-mode-readonly");
    }
  });

  it("B1 + B2 端到端链路：prepareGenerationBatch + authorizeGenerationBatch 跑通 Step 3=9s / Step 5=6s 跨时长生视频，并严格清洗 __* / 保留键 / 非激活模式旧键", async () => {
    const projectRoot = fixture!.projectRoot;
    const pngBytes = buildValidMockPngBuffer(16, 16, [40, 140, 220, 255]);
    const mp4Bytes = buildValidMockMp4Buffer(5);
    const refRel = "assets/library/references/hero-b12.png";
    mkdirSync(path.join(projectRoot, "assets", "library", "references"), { recursive: true });
    writeFileSync(path.join(projectRoot, refRel), pngBytes);
    const refSha = sha256Buf(pngBytes);

    const capturedCreates: Array<Record<string, unknown>> = [];
    let stubBase = "";
    libtvStubServer = createServer((req, res) => {
      void (async () => {
        const parsedUrl = new URL(req.url ?? "/", stubBase);
        const body = await readJsonReq(req);
        if (parsedUrl.pathname.startsWith("/media/") && parsedUrl.pathname.endsWith(".png")) {
          res.writeHead(200, { "content-type": "image/png" });
          res.end(pngBytes);
          return;
        }
        if (parsedUrl.pathname.startsWith("/media/") && parsedUrl.pathname.endsWith(".mp4")) {
          res.writeHead(200, { "content-type": "video/mp4" });
          res.end(mp4Bytes);
          return;
        }
        if (parsedUrl.pathname === LIBTV_GENERATION_API_PATHS.thirdAssetCheck) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ code: 0, data: { exists: true, url: `${stubBase}/cdn/ref.png` } }));
          return;
        }
        if (parsedUrl.pathname === LIBTV_GENERATION_API_PATHS.generationCreate) {
          capturedCreates.push(body as Record<string, unknown>);
          const b = body as { requestId: string; taskType: string };
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ code: 0, data: { taskId: `plat-${b.requestId}`, taskType: b.taskType } }));
          return;
        }
        if (parsedUrl.pathname === LIBTV_GENERATION_API_PATHS.generationProgress) {
          const b = body as { taskIds?: string[] };
          const targetId = b.taskIds?.[0] ?? "";
          const matchedCreate = capturedCreates.find((c) => `plat-${String(c.requestId)}` === targetId);
          const isVideo = matchedCreate?.taskType === "video";
          const signedUrl = isVideo ? `${stubBase}/media/${targetId}.mp4` : `${stubBase}/media/${targetId}.png`;
          const taskResult = JSON.stringify(isVideo ? { videos: [{ url: signedUrl }] } : { images: [{ url: signedUrl }] });
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              code: 0,
              data: { progresses: [{ taskId: targetId, status: 2, progressPercent: 100, taskResult, actualCredits: 10 }] },
            }),
          );
          return;
        }
        res.writeHead(404);
        res.end();
      })();
    });
    const stubPort = await new Promise<number>((resolve) => {
      libtvStubServer!.listen(0, "127.0.0.1", () => resolve((libtvStubServer!.address() as { port: number }).port));
    });
    stubBase = `http://127.0.0.1:${stubPort}`;

    const libtvPlatform = createLibTvGenerationPlatform({
      fetchImpl: originalFetch,
      getConfig: () => ({
        activePlatform: "libtv",
        accountBaseUrl: stubBase,
        canvasBaseUrl: stubBase,
        canvasId: "canvas-test-b12",
        allowInsecureLocalHttp: true,
      }),
      getCredentials: () => ({
        credentials: { usertoken: "loopback-token", useruuid: "uuid-b12", activeAccountId: 1 },
        error: null,
      }),
    });

    const tm = await createTaskManager({
      projectRoot,
      generationPlatform: libtvPlatform,
      generationPollIntervalMs: 15,
    });

    // B1 负例：超出模型时长（99s）与显式时长模型缺失时长均应被精准拒截
    const badTooLong = await tm.prepareGenerationBatch({
      skipKeyframeGate: true,
      skipKeyframeGateReason: "测试负例",
      items: [
        {
          objectId: "shot-001",
          category: "video",
          purpose: "视频",
          prompt: "超长拒绝校验",
          count: 1,
          aspect: "16:9",
          duration: "99s",
          modeType: "mixed2video",
          platform: "libtv",
          model: "star-video2.5",
        },
      ],
    });
    expect(badTooLong.ok).toBe(false);

    const badMissingDur = await tm.prepareGenerationBatch({
      skipKeyframeGate: true,
      skipKeyframeGateReason: "测试负例",
      items: [
        {
          objectId: "shot-001",
          category: "video",
          purpose: "视频",
          prompt: "缺失显式时长拒绝校验",
          count: 1,
          aspect: "16:9",
          modeType: "mixed2video",
          platform: "libtv",
          model: "star-video2.5",
        },
      ],
    });
    expect(badMissingDur.ok).toBe(false);

    // B1 正例 + B2：Step 3 目标创意时长 9s，Step 5 适配 6s（等比 [2,4]）发单，并携带 __* / 保留键 / 旧模式遗留键
    expect(allocateProportionalDurations([3, 6], 6)).toEqual([2, 4]);
    const evilExtra = JSON.parse(
      JSON.stringify({
        quality: "high",
        background: "transparent",
        __internalTrace: "must-strip",
        __secretBucket: 999,
        constructor: "must-not-pass",
        prototype: "must-not-pass",
        staleOldModeProp: "should-be-dropped",
        duration: 99,
      }),
    ) as Record<string, unknown>;

    const prep = await tm.prepareGenerationBatch({
      skipKeyframeGate: true,
      skipKeyframeGateReason: "B1+B2端到端测试",
      items: [
        {
          objectId: "shot-001",
          category: "keyframe",
          purpose: "keyframe-01",
          prompt: "古风木门清洗测试",
          count: 1,
          aspect: "16:9",
          resolution: "2K",
          modeType: "image2image",
          platform: "libtv",
          model: "lib-image-2.6-s",
          extraParams: evilExtra,
          references: [{ path: refRel, version: "1", sha256: refSha }],
        },
        {
          objectId: "shot-001",
          category: "video",
          purpose: "视频",
          prompt: "镜头1（2秒）：推门。镜头2（4秒）：环顾桌面。",
          count: 1,
          aspect: "16:9",
          duration: "6s",
          modeType: "mixed2video",
          platform: "libtv",
          model: "star-video2.5",
          extraParams: {
            __debugTag: "strip-video-internal",
            enableSound: "on",
            staleImageOnlyFlag: true,
          },
          references: [{ path: refRel, version: "1", sha256: refSha }],
        },
      ],
    });
    if (!prep.ok) throw new Error(`${prep.error.code}: ${prep.error.message}`);
    expect(prep.ok).toBe(true);

    const auth = await tm.authorizeGenerationBatch({
      authorized: true,
      authorizedBy: "B1B2测试",
      snapshot: prep.data,
    });
    if (!auth.ok) throw new Error(`${auth.error.code}: ${auth.error.message}`);
    expect(auth.ok).toBe(true);
    expect(auth.data.tasks).toHaveLength(2);

    await waitUntil(
      () => auth.data.tasks.every((t) => tm.getTask(t.id)?.state === "finished"),
      "等待 B1+B2 环回任务完成",
    );

    const imgReq = capturedCreates.find((c) => c.taskType === "image") as { params: Record<string, unknown> };
    expect(imgReq).toBeDefined();
    expect(imgReq.params.quality).toBe("high");
    expect(imgReq.params.background).toBe("transparent");
    expect("__internalTrace" in imgReq.params).toBe(false);
    expect("__secretBucket" in imgReq.params).toBe(false);
    expect("staleOldModeProp" in imgReq.params).toBe(false);
    expect("duration" in imgReq.params).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(imgReq.params, "constructor")).toBe(false);

    const vidReq = capturedCreates.find((c) => c.taskType === "video") as { params: Record<string, unknown> };
    expect(vidReq).toBeDefined();
    expect(vidReq.params.duration).toBe(6);
    expect(vidReq.params.enableSound).toBe("on");
    expect("__debugTag" in vidReq.params).toBe(false);
    expect("staleImageOnlyFlag" in vidReq.params).toBe(false);
  });

  it("B3 真实上游路由闭环：POST /api/project/storyboard/save 写入分镜动作 -> 重看清单与 Step 4 亮起 -> 确认仍用消标 -> 再次保存分镜自动重亮", async () => {
    await startSessionServer();

    const sb1 = await callApi<{
      scenes: Array<{
        groups: Array<{
          shots: Array<{
            shotId: string;
            summarySha256: string;
            segments: Array<{ relPath: string; sha256: string }>;
          }>;
        }>;
      }>;
    }>("GET", "/api/project/storyboard");
    expect(sb1.ok).toBe(true);
    const shot1 = sb1.data!.scenes[0]!.groups[0]!.shots[0]!;

    const save1 = await callApi("POST", "/api/project/storyboard/save", {
      shotId: shot1.shotId,
      baseline: {
        summarySha256: shot1.summarySha256,
        segments: shot1.segments.map((s) => ({ relPath: s.relPath, sha256: s.sha256 })),
      },
      shot: {},
      segments: [
        {
          relPath: shot1.segments[0]!.relPath,
          fields: { action: "人物推开木门入室，地面青苔映着晨光。" },
        },
      ],
    });
    expect(save1.ok).toBe(true);

    const recAfterSave1 = await callApi<{ shots: Array<{ shotId: string; reasons: Array<{ kind: string }> }> }>(
      "GET",
      "/api/project/recheck",
    );
    expect(recAfterSave1.ok).toBe(true);
    expect(recAfterSave1.data!.shots.some((s) => s.shotId === "shot-001" && s.reasons.some((r) => r.kind === "cascade-impact"))).toBe(true);

    const ws4AfterSave1 = await callApi<{ shots: Array<{ shotId: string; keyframes: Array<{ recheckReasons: Array<{ kind: string }> }> }> }>(
      "GET",
      "/api/project/prompts/step4",
    );
    expect(ws4AfterSave1.ok).toBe(true);
    expect(ws4AfterSave1.data!.shots[0]!.keyframes[0]!.recheckReasons.some((r) => r.kind === "cascade-impact")).toBe(true);

    const ackRes = await callApi("POST", "/api/project/recheck/acknowledge", {
      shotId: "shot-001",
      scope: "all",
    });
    expect(ackRes.ok).toBe(true);

    const recAfterAck = await callApi<{ shots: Array<{ shotId: string }> }>("GET", "/api/project/recheck");
    expect(recAfterAck.ok).toBe(true);
    expect(recAfterAck.data!.shots).toEqual([]);

    const ws4AfterAck = await callApi<{ shots: Array<{ keyframes: Array<{ recheckReasons: unknown[] }> }> }>(
      "GET",
      "/api/project/prompts/step4",
    );
    expect(ws4AfterAck.ok).toBe(true);
    expect(ws4AfterAck.data!.shots[0]!.keyframes[0]!.recheckReasons).toEqual([]);

    // 再次经真实 Step 3 路由修改分镜动作 -> 指纹漂移 -> 待重看自动重亮
    const sb2 = await callApi<{
      scenes: Array<{
        groups: Array<{
          shots: Array<{
            shotId: string;
            summarySha256: string;
            segments: Array<{ relPath: string; sha256: string }>;
          }>;
        }>;
      }>;
    }>("GET", "/api/project/storyboard");
    const shot2 = sb2.data!.scenes[0]!.groups[0]!.shots[0]!;
    const save2 = await callApi("POST", "/api/project/storyboard/save", {
      shotId: shot2.shotId,
      baseline: {
        summarySha256: shot2.summarySha256,
        segments: shot2.segments.map((s) => ({ relPath: s.relPath, sha256: s.sha256 })),
      },
      shot: {},
      segments: [
        {
          relPath: shot2.segments[0]!.relPath,
          fields: { action: "人物跨入门槛后转身回头，衣袖在晨风中微摆。" },
        },
      ],
    });
    expect(save2.ok).toBe(true);

    const recRelit = await callApi<{ shots: Array<{ shotId: string; reasons: Array<{ kind: string }> }> }>(
      "GET",
      "/api/project/recheck",
    );
    expect(recRelit.ok).toBe(true);
    expect(recRelit.data!.shots.some((s) => s.shotId === "shot-001" && s.reasons.some((r) => r.kind === "cascade-impact"))).toBe(true);

    const ws4Relit = await callApi<{ shots: Array<{ keyframes: Array<{ recheckReasons: Array<{ kind: string }> }> }> }>(
      "GET",
      "/api/project/prompts/step4",
    );
    expect(ws4Relit.ok).toBe(true);
    expect(ws4Relit.data!.shots[0]!.keyframes[0]!.recheckReasons.some((r) => r.kind === "cascade-impact")).toBe(true);
  });

  it("Round-2 Blocker 1：仅改 Step 3 时长生成 scope=step5 联动 -> Step 5 确认仍用后，Step 5 与全局 GET /api/project/recheck 同步消标 -> 再改时长后重亮", async () => {
    await startSessionServer();

    const sb1 = await callApi<{
      scenes: Array<{
        groups: Array<{
          shots: Array<{
            shotId: string;
            summarySha256: string;
            segments: Array<{ relPath: string; sha256: string }>;
          }>;
        }>;
      }>;
    }>("GET", "/api/project/storyboard");
    expect(sb1.ok).toBe(true);
    const shot1 = sb1.data!.scenes[0]!.groups[0]!.shots[0]!;

    // 仅改 durationSeconds（生成 scope: "step5" 的 shot-duration 联动）
    const saveDur1 = await callApi("POST", "/api/project/storyboard/save", {
      shotId: shot1.shotId,
      baseline: {
        summarySha256: shot1.summarySha256,
        segments: shot1.segments.map((s) => ({ relPath: s.relPath, sha256: s.sha256 })),
      },
      shot: {},
      segments: [{ relPath: shot1.segments[0]!.relPath, fields: { durationSeconds: 4 } }],
    });
    expect(saveDur1.ok).toBe(true);

    // Step 5 亮起，Step 4 不告警，全局 GET /api/project/recheck 亮起 scope=step5
    const ws5First = await callApi<{ shots: Array<{ recheckReasons: Array<{ kind: string; scope?: string }> }> }>(
      "GET",
      "/api/project/prompts/step5",
    );
    expect(ws5First.ok).toBe(true);
    expect(ws5First.data!.shots[0]!.recheckReasons).toEqual(
      expect.arrayContaining([expect.objectContaining({ kind: "cascade-impact", scope: "step5" })]),
    );
    const ws4First = await callApi<{ shots: Array<{ keyframes: Array<{ recheckReasons: unknown[] }> }> }>(
      "GET",
      "/api/project/prompts/step4",
    );
    expect(ws4First.ok).toBe(true);
    expect(ws4First.data!.shots[0]!.keyframes[0]!.recheckReasons).toEqual([]);

    const recFirst = await callApi<{ shots: Array<{ shotId: string; reasons: Array<{ kind: string }> }> }>(
      "GET",
      "/api/project/recheck",
    );
    expect(recFirst.ok).toBe(true);
    expect(recFirst.data!.shots.some((s) => s.shotId === "shot-001" && s.reasons.some((r) => r.kind === "cascade-impact"))).toBe(true);

    // 仅以 scope: "step5" 调用确认仍用
    const ackStep5 = await callApi("POST", "/api/project/recheck/acknowledge", {
      shotId: "shot-001",
      scope: "step5",
    });
    expect(ackStep5.ok).toBe(true);

    // Step 5 与全局 GET /api/project/recheck 双双消标！
    const ws5Cleared = await callApi<{ shots: Array<{ recheckReasons: unknown[] }> }>(
      "GET",
      "/api/project/prompts/step5",
    );
    expect(ws5Cleared.ok).toBe(true);
    expect(ws5Cleared.data!.shots[0]!.recheckReasons).toEqual([]);

    const recCleared = await callApi<{ shots: unknown[] }>("GET", "/api/project/recheck");
    expect(recCleared.ok).toBe(true);
    expect(recCleared.data!.shots).toEqual([]);

    // 再次修改 Step 3 时长 -> 指纹漂移 -> Step 5 与全局清单同步重亮
    const sb2 = await callApi<typeof sb1.data>("GET", "/api/project/storyboard");
    const shot2 = sb2.data!.scenes[0]!.groups[0]!.shots[0]!;
    const saveDur2 = await callApi("POST", "/api/project/storyboard/save", {
      shotId: shot2.shotId,
      baseline: {
        summarySha256: shot2.summarySha256,
        segments: shot2.segments.map((s) => ({ relPath: s.relPath, sha256: s.sha256 })),
      },
      shot: {},
      segments: [{ relPath: shot2.segments[0]!.relPath, fields: { durationSeconds: 5 } }],
    });
    expect(saveDur2.ok).toBe(true);

    const recReLit = await callApi<{ shots: Array<{ shotId: string; reasons: Array<{ kind: string }> }> }>(
      "GET",
      "/api/project/recheck",
    );
    expect(recReLit.ok).toBe(true);
    expect(recReLit.data!.shots.some((s) => s.shotId === "shot-001" && s.reasons.some((r) => r.kind === "cascade-impact"))).toBe(true);
  });

  it("Round-2 Major 1：直写模式（executeProposalWrite auto）修改上游分镜后写入联动标记并亮起待重看，不发生写锁死锁", async () => {
    const projectRoot = fixture!.projectRoot;
    const store = createFileProposalStore(projectRoot);
    const relPath = "03_分镜与镜头/场-001/镜头组-001/镜头-001/分镜-01.md";
    const before = readFileSync(path.join(projectRoot, relPath), "utf8");
    expect(before).toContain("画面与动作");

    const record = await store.save({
      origin: { userMessage: "微调木门光线质感", agentRestatement: "直写分镜-01补充光线细节" },
      title: "直写分镜微调",
      shotIds: ["shot-001"],
      requirements: {
        original: ["保持人物进门节奏"],
        newGoal: "微调木门光线质感",
        candidateKeeps: [],
        conflicts: [],
      },
      targets: [
        {
          relPath,
          anchor: { oldText: "## 一、本段画面与动作" },
          newText: "## 一、本段画面与动作\n- 补充质感：阳光在木门斑驳漆面上落下一道亮边。",
          reason: "直写补充光线细节",
          baselineSha256: sha256Buf(before),
        },
      ],
    });

    const outcome = await executeProposalWrite({ projectRoot, store }, record, { auto: true });
    expect(outcome.ok).toBe(true);

    await startSessionServer();
    const rec = await callApi<{ shots: Array<{ shotId: string; reasons: Array<{ kind: string }> }> }>(
      "GET",
      "/api/project/recheck",
    );
    expect(rec.ok).toBe(true);
    expect(rec.data!.shots.some((s) => s.shotId === "shot-001" && s.reasons.some((r) => r.kind === "text-applied" || r.kind === "cascade-impact"))).toBe(true);
  });

  it("Round-2 Major 4：parseGenerationInput 与 previewAiGenerationGate 清洗 __* / prototype / undefined 并按模型目录归一化", async () => {
    const dirtyExtra = JSON.parse(
      JSON.stringify({
        quality: "high",
        background: "transparent",
        __internalSecret: "must-strip",
        constructor: "evil",
        prototype: "evil",
        staleUnusedField: "drop-me",
        duration: 99,
      }),
    ) as Record<string, unknown>;

    const parsed = parseGenerationInput({
      authorized: true,
      authorizedBy: "R2校验",
      category: "keyframe",
      objectId: "shot-001",
      purpose: "keyframe-01",
      prompt: "木门廊测试",
      aspect: "16:9",
      resolution: "2K",
      modeType: "image2image",
      model: "lib-image-2.6-s",
      extraParams: dirtyExtra,
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const cleaned = parsed.value.extraParams ?? {};
    expect(cleaned.quality).toBe("high");
    expect(cleaned.background).toBe("transparent");
    expect("__internalSecret" in cleaned).toBe(false);
    expect("staleUnusedField" in cleaned).toBe(false);
    expect("duration" in cleaned).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(cleaned, "constructor")).toBe(false);

    const pngBytes = buildValidMockPngBuffer(16, 16, [50, 150, 230, 255]);
    const refRel = "assets/library/references/hero-r2-gate.png";
    mkdirSync(path.join(fixture!.projectRoot, "assets", "library", "references"), { recursive: true });
    writeFileSync(path.join(fixture!.projectRoot, refRel), pngBytes);
    const refSha = sha256Buf(pngBytes);

    const gateRes = await previewAiGenerationGate(
      {
        projectRoot: fixture!.projectRoot,
        listTasks: () => [],
        getTask: () => null,
        cancelTask: async () => ({ ok: false, error: { code: "not-found", message: "none" } }),
        prepareGenerationBatch: async () => ({ ok: false, error: { code: "noop", message: "noop" } }),
        authorizeGenerationBatch: async () => ({ ok: false, error: { code: "noop", message: "noop" } }),
        redownloadTask: async () => ({ ok: false, error: { code: "noop", message: "noop" } }),
        recheckRemoteTask: async () => ({ ok: false, error: { code: "noop", message: "noop" } }),
        retryFailedTask: async () => ({ ok: false, error: { code: "noop", message: "noop" } }),
        readWriteMode: () => "approval",
        readAiAutoGenerate: () => false,
        readAiAutoGenerateLimits: () => ({
          imageMaxItems: 12,
          imageMaxCredits: 1000,
          videoMaxItems: 2,
          videoMaxCredits: 3000,
          confirmVideoAlways: false,
        }),
        readGlobalConcurrency: () => 2,
      },
      {
        skipKeyframeGate: true,
        items: [
          {
            objectId: "shot-001",
            category: "video",
            purpose: "视频",
            prompt: "测试视频门禁参数归一化",
            count: 1,
            aspect: "16:9",
            duration: "6s",
            modeType: "mixed2video",
            model: "star-video2.5",
            references: [{ path: refRel, version: "1", sha256: refSha }],
            extraParams: {
              __secretFlag: true,
              enableSound: "on",
              staleImageProp: "should-strip",
            },
          },
        ],
      },
    );
    expect(gateRes.ok).toBe(true);
    if (gateRes.ok) {
      expect(gateRes.data.errors).toEqual([]);
      expect(gateRes.data.valid).toBe(true);
      expect(gateRes.data.estimatedCredits).toBeGreaterThan(0);
    }
  });

  it("Round-4 细节：normalizeCatalogModelSettings 对未知视频模型按 refCount 回落 image2video / text2video", () => {
    const withRef = normalizeCatalogModelSettings({
      category: "video",
      model: "unlisted-future-video",
      refCount: 2,
      includeExplicitWhenUnknown: false,
      extraParams: { customFlag: true },
    });
    expect(withRef.modeType).toBe("image2video");
    expect(withRef.settings).toEqual({ customFlag: true });

    const textOnly = normalizeCatalogModelSettings({
      category: "video",
      model: "unlisted-future-video",
      refCount: 0,
      includeExplicitWhenUnknown: false,
    });
    expect(textOnly.modeType).toBe("text2video");

    const knownImageWithRef = normalizeCatalogModelSettings({
      category: "keyframe",
      model: "lib-image-2.6-s",
      refCount: 1,
      includeExplicitWhenUnknown: false,
    });
    expect(knownImageWithRef.modeType).toBe("image2image");

    const unknownImage = normalizeCatalogModelSettings({
      category: "keyframe",
      model: "unlisted-future-image",
      refCount: 1,
      includeExplicitWhenUnknown: false,
    });
    expect(unknownImage.modeType).toBe("text2image");
  });
});
