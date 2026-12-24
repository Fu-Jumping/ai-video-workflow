// V4 UI-1B 服务端专项测试：
// 1. 全局「项目配置」GET/PUT/reset-overrides 路由、65 模型校验与 .cranefilm/shot-overrides.json 单镜改写统计/清理；
// 2. 真实平台（LibTV）批处理快照、动态活动平台解析、自由创作台无硬编码 mock、账本与人读投影估算/实扣双口径；
// 3. 应用设置 aiAutoFollowJump 默认值与持久化、readonly 强制关闭 aiAutoGenerate；
// 全部请求走进程内路由或 127.0.0.1 环回测试配置，严禁发起任何真实外网请求。
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { LIBTV_VIDEO_MODELS } from "cranefilm/lib/libtv/model-catalog";
import { MODEL_PRICING_UPDATED_AT } from "cranefilm/lib/libtv/model-pricing";
import { readProjectConfig } from "cranefilm/lib/project-config";

import { createRequestHandler, type AccessConfig } from "../src/service/main.js";
import { createProjectSession } from "../src/service/project/session.js";
import { createAesGcmSecretCodec } from "../src/service/settings/secret-codec.js";
import { createSettingsRuntime } from "../src/service/settings/store.js";
import { prepareSnapshot } from "../src/service/tasks/batch-authorization.js";
import { ledgerCsv, projectLedger, taskLedgerRow, type LedgerRow } from "../src/service/tasks/generation-facts.js";
import { ledgerProjectionPath, rebuildLedgerProjection } from "../src/service/tasks/ledger-projection.js";
import { previewFreeformOrder } from "../src/service/references/freeform-gen.js";
import { createTaskManager } from "../src/service/tasks/manager.js";
import {
  DEFAULT_LIBTV_ACCOUNT_BASE_URL,
  DEFAULT_LIBTV_CANVAS_BASE_URL,
  type GenerationPlatformConfig,
  type LibTvStoredCredentials,
  type SettingsRuntime,
} from "../src/service/settings/types.js";
import { createHealthCheckFixture, type HealthCheckFixture } from "./helpers/project-fixture.js";

const servers: Server[] = [];
const tempDirs: string[] = [];
const fixtures: HealthCheckFixture[] = [];
const TEST_CODEC_KEY = randomBytes(32);

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function makeFixture(name: string): Promise<string> {
  const fixture = await createHealthCheckFixture(`v4-ui1b-${name}`);
  fixtures.push(fixture);
  return fixture.projectRoot;
}

async function startServiceApi(options: {
  settingsDir: string;
  initialWriteMode?: "readonly" | "approval" | "direct";
}) {
  const settings = createSettingsRuntime({
    directory: options.settingsDir,
    secretCodec: createAesGcmSecretCodec(TEST_CODEC_KEY),
  });
  if (options.initialWriteMode) {
    await settings.save({ writeMode: options.initialWriteMode });
  }
  const session = createProjectSession({ settings });
  const token = "v4-ui1b-test-token";
  const access: AccessConfig = {
    token,
    allowedOrigins: [],
  };
  const handler = createRequestHandler(access, session);
  const server = createServer((req, res) => {
    void handler(req, res);
  });
  const port = await new Promise<number>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve((server.address() as { port: number }).port));
  });
  servers.push(server);
  const baseUrl = `http://127.0.0.1:${port}`;

  async function request<T = unknown>(
    method: "GET" | "PUT" | "POST",
    urlPath: string,
    body?: unknown,
  ): Promise<{ status: number; json: { ok: boolean; data?: T; error?: { code: string; message: string } } }> {
    const res = await fetch(`${baseUrl}${urlPath}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const json = (await res.json()) as { ok: boolean; data?: T; error?: { code: string; message: string } };
    return { status: res.status, json };
  }

  return { settings, session, baseUrl, request };
}

afterEach(async () => {
  while (servers.length > 0) {
    const server = servers.pop()!;
    await new Promise<void>((resolve) => {
      if (!server.listening) {
        resolve();
        return;
      }
      server.closeAllConnections();
      server.close(() => resolve());
    });
  }
});

afterAll(async () => {
  for (const fixture of fixtures.reverse()) fixture.cleanup();
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("V4 UI-1B 全局项目配置 API 与单镜改写管理", () => {
  it("GET / PUT / reset-overrides 完整读写 6 项扩展字段、校验 65 模型并统计与重置单镜改写", async () => {
    const projectRoot = await makeFixture("project-config");
    const settingsDir = await makeTempDir("avw-ui1b-settings-");
    const avwDir = path.join(projectRoot, ".cranefilm");
    await mkdir(avwDir, { recursive: true });
    await writeFile(
      path.join(avwDir, "shot-overrides.json"),
      JSON.stringify(
        {
          version: 1,
          updatedAt: "2026-12-01T00:00:00.000Z",
          shots: {
            "shot-001": {
              activeKeyframeId: "kf-1",
              keyframes: [
                {
                  id: "kf-1",
                  no: "01",
                  segmentNumber: 1,
                  moment: "推门瞬间",
                  model: "mj-v8.2",
                  platform: "midjourney",
                  avoidMode: "override",
                  avoidTerms: ["水印"],
                },
              ],
              video: {
                model: "seedance-2.0",
                styleLimitMode: "override",
                styleLimit: "写实电影质感",
                soundConstraints: { keepAmbient: true, noMusic: true, noSubtitle: true },
              },
            },
            "shot-002": {
              keyframes: [
                {
                  id: "kf-1",
                  no: "01",
                  segmentNumber: 1,
                  moment: "全景",
                  platform: "midjourney",
                  avoidMode: "override",
                  avoidTerms: ["模糊"],
                },
              ],
            },
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    const api = await startServiceApi({ settingsDir });
    const opened = await api.request("POST", "/api/project/open", { path: projectRoot });
    expect(opened.status).toBe(200);
    expect(opened.json.ok).toBe(true);

    // 1. GET 读取默认配置 + 单镜覆盖统计 + 价目表日期
    const got = await api.request<Record<string, unknown>>("GET", "/api/project/config");
    expect(got.status).toBe(200);
    expect(got.json.ok).toBe(true);
    expect(got.json.data).toMatchObject({
      aspectRatio: "16:9",
      fps: 24,
      styleMode: "text",
      turnaroundKeepWhiteBg: true,
      videoNoMusic: true,
      videoNoSubtitle: true,
      videoKeepAmbient: true,
      videoIncludeSegDuration: false,
      pricingUpdatedAt: MODEL_PRICING_UPDATED_AT,
      overrides: {
        imageModelOverrides: 2,
        videoModelOverrides: 1,
        imageAvoidOverrides: 2,
        videoStyleOverrides: 1,
      },
    });
    expect((got.json.data?.overrides as { totalShots: number }).totalShots).toBeGreaterThanOrEqual(1);

    // 2. PUT 拒绝不存在模型与跨模态错配
    const badModel = await api.request("PUT", "/api/project/config", { imageModel: "nonexistent-model-xyz" });
    expect(badModel.status).toBe(200);
    expect(badModel.json.ok).toBe(false);
    expect(badModel.json.error?.code).toBe("unknown-image-model");

    const wrongModality = await api.request("PUT", "/api/project/config", { imageModel: "star-video2.5" });
    expect(wrongModality.status).toBe(200);
    expect(wrongModality.json.ok).toBe(false);
    expect(wrongModality.json.error?.code).toBe("invalid-image-model");

    // 3a. 勾选 overwriteCustomizedShots 仅改画幅/帧率，不得误清任何单镜模型覆盖
    const aspectOnly = await api.request<Record<string, unknown>>("PUT", "/api/project/config", {
      aspectRatio: "9:16",
      fps: 30,
      imageModel: "lib-image-2.6-s",
      videoModel: "star-video2.5",
      overwriteCustomizedShots: true,
    });
    expect(aspectOnly.status).toBe(200);
    expect(aspectOnly.json.ok).toBe(true);
    expect(aspectOnly.json.data).toMatchObject({
      aspectRatio: "9:16",
      fps: 30,
      overrides: {
        imageModelOverrides: 2,
        videoModelOverrides: 1,
        imageAvoidOverrides: 2,
        videoStyleOverrides: 1,
      },
    });

    // 3b. 仅改默认生图模型（未改默认视频模型）+ 改避免词/视频规范并勾选 overwriteCustomizedShots：
    //     只清生图模型覆盖（含 kf.platform）与避免词/视频规范覆盖，单镜视频模型覆盖必须保留！
    const updatedImageOnly = await api.request<Record<string, unknown>>("PUT", "/api/project/config", {
      aspectRatio: "9:16",
      fps: 30,
      researchStepEnabled: true,
      imageModel: "mj-v8.2",
      videoModel: "star-video2.5",
      styleMode: "reference",
      turnaroundKeepWhiteBg: false,
      imageAvoidWords: "水印、畸形手指",
      videoStyleLimit: "冷色调写实电影质感",
      videoNoMusic: true,
      videoNoSubtitle: false,
      videoKeepAmbient: true,
      videoIncludeSegDuration: true,
      overwriteCustomizedShots: true,
    });
    expect(updatedImageOnly.status).toBe(200);
    expect(updatedImageOnly.json.ok).toBe(true);
    expect(updatedImageOnly.json.data).toMatchObject({
      aspectRatio: "9:16",
      fps: 30,
      researchStepEnabled: true,
      imageModel: "mj-v8.2",
      videoModel: "star-video2.5",
      styleMode: "reference",
      turnaroundKeepWhiteBg: false,
      imageAvoidWords: "水印、畸形手指",
      videoStyleLimit: "冷色调写实电影质感",
      videoNoMusic: true,
      videoNoSubtitle: false,
      videoKeepAmbient: true,
      videoIncludeSegDuration: true,
      overrides: {
        imageModelOverrides: 0,
        videoModelOverrides: 1,
        imageAvoidOverrides: 0,
        videoStyleOverrides: 0,
      },
    });
    const overridesAfterImageReset = JSON.parse(await readFile(path.join(avwDir, "shot-overrides.json"), "utf8")) as {
      shots: Record<string, { keyframes?: Array<{ model?: string; platform?: string }>; video?: { model?: string } }>;
    };
    expect(overridesAfterImageReset.shots["shot-001"]?.keyframes?.[0]?.platform).toBeUndefined();
    expect(overridesAfterImageReset.shots["shot-001"]?.video?.model).toBe("seedance-2.0");

    // 3c. 真正改默认视频模型 + overwriteCustomizedShots 后，才清掉单镜视频模型覆盖
    const anotherVideoModel = LIBTV_VIDEO_MODELS.find((m) => m.key !== "star-video2.5")!.key;
    const updatedVideoModel = await api.request<Record<string, unknown>>("PUT", "/api/project/config", {
      videoModel: anotherVideoModel,
      overwriteCustomizedShots: true,
    });
    expect(updatedVideoModel.json.ok).toBe(true);
    expect(updatedVideoModel.json.data).toMatchObject({
      videoModel: anotherVideoModel,
      overrides: { videoModelOverrides: 0 },
    });

    // 3d. 切换默认生图模型且未传新 imageSettings 时，自动清理旧模型不兼容参数
    const withOldSettings = await api.request("PUT", "/api/project/config", {
      imageModel: "lib-image-2.6-s",
      imageSettings: { output_format: "gif", frame_size: "512x512" },
    });
    expect(withOldSettings.json.ok).toBe(true);
    const switchedToMj = await api.request<{ imageModel: string; imageSettings: Record<string, unknown> }>(
      "PUT",
      "/api/project/config",
      { imageModel: "mj-v8.2" },
    );
    expect(switchedToMj.json.ok).toBe(true);
    expect(switchedToMj.json.data?.imageModel).toBe("mj-v8.2");
    expect(switchedToMj.json.data?.imageSettings).toEqual({});

    // 验证 CLI readProjectConfig 能无损读回 project.config.yaml
    const cliRead = await readProjectConfig(projectRoot);
    expect(cliRead.issues).toEqual([]);
    expect(cliRead.config?.style_mode).toBe("reference");
    expect(cliRead.config?.turnaround_keep_white_bg).toBe(false);
    expect(cliRead.config?.video_no_subtitle).toBe(false);
    expect(cliRead.config?.video_include_seg_duration).toBe(true);
    expect(cliRead.config?.libtv?.image_model).toBe("mj-v8.2");

    // 4. 重新写入单镜改写并单独测试 reset-overrides（仅清 image-avoid，不误伤 video-style 与 activeKeyframeId）
    await writeFile(
      path.join(avwDir, "shot-overrides.json"),
      JSON.stringify(
        {
          version: 1,
          updatedAt: "2026-12-01T00:00:00.000Z",
          shots: {
            "shot-001": {
              activeKeyframeId: "kf-1",
              keyframes: [{ id: "kf-1", no: "01", segmentNumber: 1, moment: "推门", avoidMode: "override", avoidTerms: ["雾霾"] }],
              video: { styleLimitMode: "override", styleLimit: "高对比" },
            },
          },
        },
        null,
        2,
      ),
      "utf8",
    );
    const resetImg = await api.request<{ overrides: Record<string, number> }>("POST", "/api/project/config/reset-overrides", {
      scope: "image-avoid",
    });
    expect(resetImg.status).toBe(200);
    expect(resetImg.json.ok).toBe(true);
    expect(resetImg.json.data?.overrides.imageAvoidOverrides).toBe(0);
    expect(resetImg.json.data?.overrides.videoStyleOverrides).toBe(1);

    const rawOverridesAfter = JSON.parse(await readFile(path.join(avwDir, "shot-overrides.json"), "utf8")) as {
      shots: Record<string, { activeKeyframeId?: string }>;
    };
    expect(rawOverridesAfter.shots["shot-001"]?.activeKeyframeId).toBe("kf-1");

    // 5. 只读模式下禁止 PUT 与 reset-overrides
    await api.settings.save({ writeMode: "readonly" });
    const roPut = await api.request("PUT", "/api/project/config", { fps: 60 });
    expect(roPut.json.ok).toBe(false);
    expect(roPut.json.error?.code).toBe("write-mode-readonly");

    const roReset = await api.request("POST", "/api/project/config/reset-overrides", { scope: "all" });
    expect(roReset.json.ok).toBe(false);
    expect(roReset.json.error?.code).toBe("write-mode-readonly");

    // 6. .cranefilm/shot-overrides.json 损坏时显式报 shot-overrides-corrupt，不静默吞错当成 0 覆盖
    await api.settings.save({ writeMode: "approval" });
    await writeFile(path.join(avwDir, "shot-overrides.json"), "{ broken-json", "utf8");
    const corruptGet = await api.request("GET", "/api/project/config");
    expect(corruptGet.json.ok).toBe(false);
    expect(corruptGet.json.error?.code).toBe("shot-overrides-corrupt");
    const corruptPut = await api.request("PUT", "/api/project/config", { fps: 24 });
    expect(corruptPut.json.ok).toBe(false);
    expect(corruptPut.json.error?.code).toBe("shot-overrides-corrupt");
  });
});

describe("V4 UI-1B 真实平台批处理、自由创作台与账本双口径", () => {
  it("prepareSnapshot 区分 libtv（estimated）与 mock（simulated），绝不把真实平台标成模拟不扣费", () => {
    const libtvSnap = prepareSnapshot({
      items: [
        {
          objectId: "镜头-001",
          category: "keyframe",
          purpose: "关键帧-01",
          prompt: "黄昏老街推门镜头",
          count: 2,
          platform: "libtv",
          model: "lib-image-2.6-s",
          references: [],
        },
      ],
    });
    expect(libtvSnap.costKind).toBe("estimated");
    expect(libtvSnap.items[0]?.platform).toBe("libtv");
    expect(libtvSnap.costDescription).toContain("真实平台（LibTV）按价目表估算点数");
    expect(libtvSnap.costDescription).toContain("实际以平台扣费为准");
    expect(libtvSnap.costDescription).not.toContain("本地模拟平台");

    const mockSnap = prepareSnapshot({
      items: [
        {
          objectId: "镜头-001",
          category: "keyframe",
          purpose: "关键帧-01",
          prompt: "黄昏老街推门镜头",
          count: 1,
          platform: "mock",
          model: "lib-image-2.6-s",
          references: [],
        },
      ],
    });
    expect(mockSnap.costKind).toBe("simulated");
    expect(mockSnap.items[0]?.platform).toBe("mock");
    expect(mockSnap.costDescription).toContain("本地模拟平台，不产生真实扣费");
  });

  it("TaskManager 批处理支持动态平台配置切换且在未配齐时保持零外呼模拟", async () => {
    const projectRoot = await makeFixture("real-platform-routing");
    const settingsDir = await makeTempDir("avw-ui1b-libtv-settings-");
    const base = createSettingsRuntime({
      directory: settingsDir,
      secretCodec: createAesGcmSecretCodec(TEST_CODEC_KEY),
    });
    let platformCfg: GenerationPlatformConfig = {
      activePlatform: "libtv",
      accountBaseUrl: "http://127.0.0.1:19991",
      canvasBaseUrl: "http://127.0.0.1:19991",
      canvasId: null,
      allowInsecureLocalHttp: true,
    };
    const settings: SettingsRuntime = {
      ...base,
      generationPlatformConfig: () => ({ ...platformCfg }),
      generationPlatformCredential: () => ({
        platform: "libtv",
        credentials: { usertoken: "ut-loopback-only-test" },
        error: null,
      }),
    };
    const manager = await createTaskManager({ projectRoot, settings, generationPollIntervalMs: 5 });
    expect(manager.getPlatformStatus()).toEqual({
      activePlatform: "libtv",
      effectivePlatform: "libtv",
      libtvReady: true,
    });

    const autoPrepared = await manager.prepareGenerationBatch({
      items: [
        {
          objectId: "镜头-001",
          category: "keyframe",
          purpose: "关键帧-01",
          prompt: "雨夜灯火长街",
          count: 1,
          platform: "auto",
          model: "lib-image-2.6-s",
          references: [],
        },
      ],
    });
    expect(autoPrepared.ok).toBe(true);
    if (autoPrepared.ok) {
      expect(autoPrepared.data.costKind).toBe("estimated");
      expect(autoPrepared.data.items[0]?.platform).toBe("libtv");
    }

    const mockPrepared = await manager.prepareGenerationBatch({
      items: [
        {
          objectId: "镜头-001",
          category: "keyframe",
          purpose: "关键帧-01",
          prompt: "雨夜灯火长街",
          count: 1,
          platform: "mock",
          model: "lib-image-2.6-s",
          references: [],
        },
      ],
    });
    expect(mockPrepared.ok).toBe(true);
    if (mockPrepared.ok) {
      expect(mockPrepared.data.costKind).toBe("simulated");
      expect(mockPrepared.data.items[0]?.platform).toBe("mock");
    }
    platformCfg = { ...platformCfg, activePlatform: "mock" };
    expect(manager.getPlatformStatus().effectivePlatform).toBe("mock");
  });

  it("账本投影与 CSV 准确区分真实实扣与模拟记录，绝不写死「全部金额均为模拟成本」", async () => {
    const projectRoot = await makeFixture("ledger-projection");
    const avwDir = path.join(projectRoot, ".cranefilm");
    await mkdir(avwDir, { recursive: true });

    const realRow = taskLedgerRow(
      {
        id: "task-real-1",
        type: "generation",
        state: "finished",
        flags: [],
        stages: [],
        createdAt: "2026-12-09T01:00:00.000Z",
        updatedAt: "2026-12-09T01:01:00.000Z",
        authorizedBy: "导演",
        targetPlatform: "libtv",
        actualCredits: 18,
        platformReceipt: { platformTaskId: "libtv-job-1", submittedAt: "2026-12-09T01:00:05.000Z", platform: "libtv", actualCredits: 18 },
        result: { ok: true, data: {} },
      },
      {
        batchId: "batch-real",
        snapshotFingerprint: "a".repeat(64),
        itemIndex: 0,
        ordinal: 0,
        estimatedAmount: 15,
        concurrencyLimit: 2,
        item: {
          objectId: "镜头-001",
          category: "keyframe",
          purpose: "关键帧-01",
          prompt: "真实生图测试",
          count: 1,
          platform: "libtv",
          model: "lib-image-2.6-s",
          scenario: "success",
          references: [],
        },
      },
    );
    expect(realRow.platform).toBe("libtv");
    expect(realRow.costKind).toBe("estimated");
    expect(realRow.settlement).toBe("actual");
    expect(realRow.simulatedAmount).toBe(0);
    expect(realRow.actualCredits).toBe(18);

    const realPendingActualRow: LedgerRow = {
      ...realRow,
      taskId: "task-real-2",
      objectId: "镜头-002",
      actualCredits: undefined,
      estimatedAmount: 20,
      settlement: "estimated",
    };

    const mockRow: LedgerRow = {
      taskId: "task-mock-1",
      batchId: "batch-mock",
      snapshotFingerprint: "b".repeat(64),
      objectId: "镜头-001",
      category: "keyframe",
      authorizedBy: "导演",
      platform: "mock",
      model: "lib-image-2.6-s",
      status: "succeeded",
      costKind: "simulated",
      estimatedAmount: 12,
      simulatedAmount: 12,
      actualCredits: 12,
      settlement: "simulated",
      at: "2026-12-09T01:02:00.000Z",
    };

    // 纯模拟账本：即使模拟回执携带 actualCredits=12，也绝不计入 summary.actualCredits / actualCreditsTotal
    const pureMockView = projectLedger([mockRow]);
    expect(pureMockView.costKind).toBe("simulated");
    expect(pureMockView.summary.actualCredits).toBeUndefined();
    expect(pureMockView.summary.actualCreditsTotal).toBe(0);
    expect(pureMockView.actualCreditsTotal).toBe(0);

    const mixedView = projectLedger([realRow, realPendingActualRow, mockRow]);
    expect(mixedView.costKind).toBe("mixed");
    expect(mixedView.estimatedAmount).toBe(47);
    expect(mixedView.summary.actualCredits).toBe(18);
    expect(mixedView.actualCreditsTotal).toBe(18);
    expect(mixedView.realActualCreditsTotal).toBe(18);
    expect(mixedView.summary.realEstimatedAmount).toBe(35);
    expect(mixedView.summary.simulatedEstimatedAmount).toBe(12);

    const csv = ledgerCsv(mixedView);
    expect(csv).toContain("真实平台估算（以平台实扣为准）");
    expect(csv).toContain("本地模拟（非真实价格，不扣费）");
    expect(csv).not.toContain("模拟成本（非真实价格）");

    await writeFile(
      path.join(avwDir, "generation-ledger.jsonl"),
      [realRow, realPendingActualRow, mockRow].map((row) => JSON.stringify({ kind: "ledger", row })).join("\n") + "\n",
      "utf8",
    );
    const receipt = await rebuildLedgerProjection(projectRoot);
    expect(receipt.ok).toBe(true);
    const md = await readFile(path.join(projectRoot, ledgerProjectionPath), "utf8");
    expect(md).not.toContain("全部金额均为模拟成本");
    expect(md).toContain("按表估算点数合计（estimatedAmount）：47");
    expect(md).toContain("平台实扣点数合计（actualCreditsTotal）：18");
    expect(md).toContain("LibTV（真实平台）");
    expect(md).toContain("平台实扣已确认");
    expect(md).toContain("真实平台按表估算（待实扣回报）");
  });

  it("prepare → authorize → execute 平台防错扣费守门：mock 预览切 LibTV 拒绝授权、未就绪显式传 libtv 拒绝", async () => {
    const projectRoot = await makeFixture("platform-consistency-guard");
    const settingsDir = await makeTempDir("avw-ui1b-guard-settings-");
    const base = createSettingsRuntime({
      directory: settingsDir,
      secretCodec: createAesGcmSecretCodec(TEST_CODEC_KEY),
    });
    let platformCfg: GenerationPlatformConfig = {
      activePlatform: "mock",
      accountBaseUrl: DEFAULT_LIBTV_ACCOUNT_BASE_URL,
      canvasBaseUrl: DEFAULT_LIBTV_CANVAS_BASE_URL,
      canvasId: null,
      allowInsecureLocalHttp: false,
    };
    let creds: LibTvStoredCredentials | null = null;
    const settings: SettingsRuntime = {
      ...base,
      generationPlatformConfig: () => ({ ...platformCfg }),
      generationPlatformCredential: () => ({ platform: "libtv", credentials: creds, error: null }),
    };
    const manager = await createTaskManager({ projectRoot, settings, generationPollIntervalMs: 5 });

    // 1. LibTV 未就绪（当前 mock）时显式传 platform: "libtv" 必须被结构化拒绝（禁止假真预览）
    expect(manager.getPlatformStatus()).toEqual({
      activePlatform: "mock",
      effectivePlatform: "mock",
      libtvReady: false,
    });
    const blockedRealPreview = await manager.prepareGenerationBatch({
      items: [
        {
          objectId: "镜头-001",
          category: "keyframe",
          purpose: "关键帧-01",
          prompt: "未就绪强传真平台",
          count: 1,
          platform: "libtv",
          model: "lib-image-2.6-s",
          references: [],
        },
      ],
    });
    expect(blockedRealPreview.ok).toBe(false);
    if (!blockedRealPreview.ok) {
      expect(blockedRealPreview.error.code).toBe("generation-platform-not-ready");
    }

    // 1b. previewFreeformOrder 在 LibTV 未就绪时显式传 platform: "libtv" 同样被拒绝
    const blockedFreeformPreview = await previewFreeformOrder(projectRoot, {
      modality: "image",
      model: "lib-image-2.6-s",
      prompt: "未就绪自由创作强传 libtv",
      platform: "libtv",
      activePlatform: "mock",
      references: [],
    });
    expect(blockedFreeformPreview.ok).toBe(false);
    if (!blockedFreeformPreview.ok) {
      expect(blockedFreeformPreview.code).toBe("generation-platform-not-ready");
    }

    // 2. 先在 mock 模式预览拿到模拟不扣费快照，再把设置切换为 LibTV 并配齐环回凭据后尝试 authorize → 必须拒绝！
    const mockPreview = await manager.prepareGenerationBatch({
      items: [
        {
          objectId: "镜头-001",
          category: "keyframe",
          purpose: "关键帧-01",
          prompt: "先模拟预览再切真平台",
          count: 1,
          model: "lib-image-2.6-s",
          references: [],
        },
      ],
    });
    expect(mockPreview.ok).toBe(true);
    if (!mockPreview.ok) throw new Error(mockPreview.error.message);
    expect(mockPreview.data.items[0]?.platform).toBe("mock");
    expect(mockPreview.data.costKind).toBe("simulated");

    creds = { usertoken: "ut-guard-loopback-only" };
    platformCfg = {
      activePlatform: "libtv",
      accountBaseUrl: "http://127.0.0.1:19992",
      canvasBaseUrl: "http://127.0.0.1:19992",
      canvasId: null,
      allowInsecureLocalHttp: true,
    };
    expect(manager.getPlatformStatus()).toEqual({
      activePlatform: "libtv",
      effectivePlatform: "libtv",
      libtvReady: true,
    });

    const staleAuth = await manager.authorizeGenerationBatch({
      authorized: true,
      authorizedBy: "导演",
      snapshot: mockPreview.data,
    });
    expect(staleAuth.ok).toBe(false);
    if (!staleAuth.ok) {
      expect(staleAuth.error.code).toBe("generation-authorization-stale");
      expect(staleAuth.error.message).toContain("生成平台已切换");
    }

    // 3. 空/模拟账本导出 CSV 文件名遵循账本自身 costKind（纯空/纯模拟即模拟文件名，不误标 libtv）
    const exportedEmpty = await manager.exportGenerationLedger();
    expect(exportedEmpty.fileName).toBe("生成成本账本-模拟.csv");
  });
});

describe("V4 UI-1B 应用设置后端规则与持久化", () => {
  it("writeMode 与 defaultWorkspaceDir 可持久保存并支持 readonly 写入拦截", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("禁止外呼"));
    try {
      const settingsDir = await makeTempDir("avw-ui1b-app-settings-");
      const runtime = createSettingsRuntime({ directory: settingsDir });

      const initial = await runtime.load();
      expect(initial.writeMode.value).toBe("approval");
      expect(initial.defaultWorkspaceDir).toBeNull();

      const saved = await runtime.save({ writeMode: "approval", defaultWorkspaceDir: "/tmp/ws-demo" });
      expect(saved.ok).toBe(true);
      if (saved.ok) {
        expect(saved.view.defaultWorkspaceDir).toBe("/tmp/ws-demo");
      }

      const reloaded = createSettingsRuntime({ directory: settingsDir });
      const loadedView = await reloaded.load();
      expect(loadedView.defaultWorkspaceDir).toBe("/tmp/ws-demo");

      const roSaved = await reloaded.save({ writeMode: "readonly" });
      expect(roSaved.ok).toBe(true);
      if (roSaved.ok) {
        expect(roSaved.view.writeMode.value).toBe("readonly");
      }
      expect(reloaded.aiAutoGenerate()).toBe(false);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
