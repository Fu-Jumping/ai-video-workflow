// 模块 2C 桌面服务端端点矩阵测试：
// 覆盖：
// 1. POST /api/review/external/realign-auto（Tier 1 撞车重拼不推基线、Tier 2 手写改动 409 content-summary-manual-drift、
//    非总单 400 review-auto-summary-unsupported、readonly 拦截、strict schema）+ 409 driftedFiles 完整透传与 ApiError 解析；
// 2. GET /api/review/peek?view=disk|baseline（含 added 的 baselineMissing、deleted 预览删除前原稿、非法 view 400）；
// 3. 无基线项目 baselineStatus: "missing" 严格零写入 + POST /api/review/external/baseline-init 显式初始化与幂等；
// 4. GET /api/review/external/queue?resolvedLimit&resolvedOffset 分页 + POST /api/review/external/archive 归档与 readonly/strict 拦截。
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterAll, describe, expect, it } from "vitest";
import { assembleContentTree } from "cranefilm/lib/content-assemble";
import { createProject } from "cranefilm/lib/init";
import {
  initOrReadReviewBaseline,
  pushReviewBatch,
  type ExternalReviewBatch,
} from "cranefilm/lib/review-queue";

import { createRequestHandler, type AccessConfig } from "../src/service/main.js";
import { applyExternalBatchPeekHighlights } from "../src/service/project/external-review-service.js";
import { createProjectSession, type ProjectSession } from "../src/service/project/session.js";
import { ApiError, extractApiErrorDetails } from "../src/ui/lib/api-client.js";

const createdRoots: string[] = [];
const runningServers: Array<{ server: Server; close(): Promise<void> }> = [];

afterAll(async () => {
  for (const item of runningServers.splice(0)) await item.close();
  while (createdRoots.length > 0) {
    rmSync(createdRoots.pop() as string, { recursive: true, force: true });
  }
});

interface SessionHandle {
  session: ProjectSession;
  base: string;
  token: string;
  projectRoot: string;
}

async function startSession(
  name: string,
  options: { seed?: (projectRoot: string) => Promise<void> } = {},
): Promise<SessionHandle> {
  const tempRoot = mkdtempSync(path.join(tmpdir(), `avw-2c-srv-${name}-`));
  createdRoots.push(tempRoot);
  const projectRoot = await createProject({
    targetRoot: tempRoot,
    projectName: `${name}-fixture`,
    pack: "official-ai-video",
    ide: "codex",
    imagePlatform: "openai",
    videoPlatform: "seedance",
    startFrom: "script",
  });

  const groupDir = path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001");
  const shot1Dir = path.join(groupDir, "镜头-001");
  const shot2Dir = path.join(groupDir, "镜头-002");
  mkdirSync(shot1Dir, { recursive: true });
  mkdirSync(shot2Dir, { recursive: true });

  writeFileSync(
    path.join(shot1Dir, "00_镜头-001.md"),
    [
      "# 镜头 001：雨夜开场",
      "",
      "- 观看顺序：1",
      "- 目标时长：10 秒",
      "",
      "## 一、分镜速览",
      "",
      "<!-- avw:auto:start name=分镜速览 -->",
      "（待刷新）",
      "<!-- avw:auto:end name=分镜速览 -->",
      "",
      "## 二、图片提示词",
      "",
      "<!-- avw:auto:start name=图片提示词 -->",
      "（待刷新）",
      "<!-- avw:auto:end name=图片提示词 -->",
      "",
      "## 三、完整视频提示词",
      "",
      "<!-- avw:manual:start name=视频提示词前段 -->",
      "雨夜巷口原句。",
      "<!-- avw:manual:end name=视频提示词前段 -->",
      "",
      "<!-- avw:auto:start name=镜头段拼装 -->",
      "（待拼装）",
      "<!-- avw:auto:end name=镜头段拼装 -->",
      "",
      "<!-- avw:manual:start name=视频提示词后段 -->",
      "电影写实光影。",
      "<!-- avw:manual:end name=视频提示词后段 -->",
      "",
      "### 完整视频提示词预览（自动生成）",
      "",
      "<!-- avw:auto:start name=完整视频提示词预览 -->",
      "（待拼装）",
      "<!-- avw:auto:end name=完整视频提示词预览 -->",
      "",
    ].join("\n"),
    "utf8",
  );
  writeFileSync(
    path.join(shot1Dir, "分镜-01.md"),
    [
      "# 分镜-01",
      "",
      "## 一、本段正文（画面与动作）",
      "",
      "- **景别与视角**：近景",
      "- **画面与动作**：林青推开木门。",
      "- **分镜时长**：10 秒",
      "",
      "## 三、视频提示词片段",
      "",
      "```text",
      "镜头1：近景，林青推开木门。",
      "```",
      "",
    ].join("\n"),
    "utf8",
  );

  writeFileSync(
    path.join(shot2Dir, "00_镜头-002.md"),
    [
      "# 镜头 002：街口灯光",
      "",
      "- 观看顺序：2",
      "- 目标时长：6 秒",
      "",
      "## 一、分镜速览",
      "",
      "<!-- avw:auto:start name=分镜速览 -->",
      "（待刷新）",
      "<!-- avw:auto:end name=分镜速览 -->",
      "",
      "## 二、图片提示词",
      "",
      "<!-- avw:auto:start name=图片提示词 -->",
      "（待刷新）",
      "<!-- avw:auto:end name=图片提示词 -->",
      "",
      "## 三、完整视频提示词",
      "",
      "<!-- avw:manual:start name=视频提示词前段 -->",
      "路灯倒映积水原句。",
      "<!-- avw:manual:end name=视频提示词前段 -->",
      "",
      "<!-- avw:auto:start name=镜头段拼装 -->",
      "（待拼装）",
      "<!-- avw:auto:end name=镜头段拼装 -->",
      "",
      "<!-- avw:manual:start name=视频提示词后段 -->",
      "胶片颗粒质感。",
      "<!-- avw:manual:end name=视频提示词后段 -->",
      "",
      "### 完整视频提示词预览（自动生成）",
      "",
      "<!-- avw:auto:start name=完整视频提示词预览 -->",
      "（待拼装）",
      "<!-- avw:auto:end name=完整视频提示词预览 -->",
      "",
    ].join("\n"),
    "utf8",
  );
  writeFileSync(
    path.join(shot2Dir, "分镜-01.md"),
    [
      "# 分镜-01",
      "",
      "## 一、本段正文（画面与动作）",
      "",
      "- **景别与视角**：特写",
      "- **画面与动作**：雨滴落进水洼。",
      "- **分镜时长**：6 秒",
      "",
      "## 三、视频提示词片段",
      "",
      "```text",
      "镜头1：特写，雨滴落进水洼。",
      "```",
      "",
    ].join("\n"),
    "utf8",
  );

  await assembleContentTree(projectRoot, { force: true });
  if (options.seed) await options.seed(projectRoot);

  const session = createProjectSession();
  const config: AccessConfig = { token: `token-2c-${name}`, allowedOrigins: [] };
  const server = createServer(((req: unknown, res: unknown) =>
    createRequestHandler(config, session)(req as never, res as never)) as never);
  const port = await new Promise<number>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve((server.address() as { port: number }).port));
  });
  runningServers.push({
    server,
    close: () =>
      new Promise<void>((resolve) => {
        if (!server.listening) return resolve();
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  });
  const base = `http://127.0.0.1:${port}`;
  const openRes = await fetch(`${base}/api/project/open`, {
    method: "POST",
    headers: { authorization: `Bearer ${config.token}`, "content-type": "application/json" },
    body: JSON.stringify({ path: projectRoot }),
  });
  expect(openRes.status).toBe(200);
  return { session, base, token: config.token, projectRoot };
}

function auth(h: SessionHandle): Record<string, string> {
  return { authorization: `Bearer ${h.token}`, "content-type": "application/json" };
}

async function getJson(h: SessionHandle, pathname: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(`${h.base}${pathname}`, { headers: auth(h) });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

async function postJson(
  h: SessionHandle,
  pathname: string,
  body: unknown,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(`${h.base}${pathname}`, {
    method: "POST",
    headers: auth(h),
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

function makeFakeBatch(batchId: string, status: "pending" | "resolved", ts: string): ExternalReviewBatch {
  return {
    schemaVersion: 1,
    batchId,
    source: "external-push",
    status,
    createdAt: ts,
    ...(status === "resolved" ? { resolvedAt: ts } : {}),
    title: `批次 ${batchId}`,
    summary: `摘要 ${batchId}`,
    checks: {
      verifyIssueCount: 0,
      verifyIssues: [],
      lintWarningCount: 0,
      lintWarnings: [],
      staleCount: 0,
      staleItems: [],
    },
    files: [
      {
        relPath: "01_概念策划/故事内核.md",
        changeType: "modified",
        baselineSha256: "a".repeat(64),
        currentSha256: "b".repeat(64),
        fieldDiffs: [{ fieldKey: "kv:主题", fieldLabel: "主题", before: "旧", after: "新" }],
        lineDiffSummary: { added: 1, removed: 1 },
        ...(status === "resolved" ? { resolution: "kept" as const, resolvedAt: ts } : {}),
      },
    ],
  };
}

describe("模块 2C：桌面服务端 auto-realign / peek 双视角 / 无基线初始化 / 分页归档", () => {
  it("409 driftedFiles 完整透传与 ApiError 解析 + POST /realign-auto 成功不推基线 + Tier 2 手写冲突 409 + 护栏拦截", async () => {
    const shot1Rel = "03_分镜与镜头/场-001/镜头组-001/镜头-001/00_镜头-001.md";
    const shot2Rel = "03_分镜与镜头/场-001/镜头组-001/镜头-002/00_镜头-002.md";
    const videoPromptRel = "05_视频生成/00_视频发片提示词总单.md";
    const sceneOverviewRel = "03_分镜与镜头/场-001/00_场总览.md";
    let batchAId = "";

    const h = await startSession("realign", {
      seed: async (projectRoot) => {
        await initOrReadReviewBaseline(projectRoot, { force: true });

        // 批次 A 改镜头 1 -> 重拼总单
        const shot1Abs = path.join(projectRoot, ...shot1Rel.split("/"));
        writeFileSync(
          shot1Abs,
          readFileSync(shot1Abs, "utf8").replace("雨夜巷口原句。", "雨夜巷口批次A新句。"),
          "utf8",
        );
        await assembleContentTree(projectRoot, { force: false });
        const pushA = await pushReviewBatch({
          projectRoot,
          title: "批次 A：调整镜头 1",
          summary: "同步视频发片提示词总单",
        });
        batchAId = pushA.batch.batchId;

        // 批次 B 改镜头 2 -> 重拼总单，使批次 A 中总单哈希漂移
        const shot2Abs = path.join(projectRoot, ...shot2Rel.split("/"));
        writeFileSync(
          shot2Abs,
          readFileSync(shot2Abs, "utf8").replace("路灯倒映积水原句。", "路灯倒映积水批次B新句。"),
          "utf8",
        );
        await assembleContentTree(projectRoot, { force: false });
        await pushReviewBatch({
          projectRoot,
          title: "批次 B：调整镜头 2",
          summary: "二次同步视频发片提示词总单",
        });
      },
    });

    // 1. 直接保留批次 A 的视频提示词总单 -> 409 review-file-drifted，完整透传 driftedFiles & 自动重拼标记
    const keepDrift = await postJson(h, "/api/review/external/keep", {
      batchId: batchAId,
      relPaths: [videoPromptRel],
    });
    expect(keepDrift.status).toBe(409);
    expect(keepDrift.body.ok).toBe(false);
    const errObj = keepDrift.body.error as {
      code: string;
      message: string;
      driftedFiles?: Array<{ relPath: string; autoSummaryTier?: number; autoSummaryLabel?: string }>;
      autoSummaryRealignable?: boolean;
      driftedAutoSummaryPaths?: string[];
    };
    expect(errObj.code).toBe("review-file-drifted");
    expect(errObj.autoSummaryRealignable).toBe(true);
    expect(errObj.driftedAutoSummaryPaths).toEqual([videoPromptRel]);
    expect(errObj.driftedFiles?.[0]).toMatchObject({
      relPath: videoPromptRel,
      autoSummaryTier: 1,
      autoSummaryLabel: "视频发片提示词总单",
    });

    // 校验客户端 ApiError / extractApiErrorDetails 完整保留 driftedFiles
    const clientErr = new ApiError(errObj.code, errObj.message, 409, extractApiErrorDetails(errObj));
    expect(clientErr.autoSummaryRealignable).toBe(true);
    expect(clientErr.driftedAutoSummaryPaths).toEqual([videoPromptRel]);
    expect(clientErr.driftedFiles?.[0]?.relPath).toBe(videoPromptRel);

    // 2. readonly 拦截 POST /api/review/external/realign-auto
    const prevMode = process.env.AVW_DESKTOP_WRITE_MODE;
    process.env.AVW_DESKTOP_WRITE_MODE = "readonly";
    try {
      const roRes = await postJson(h, "/api/review/external/realign-auto", {
        batchId: batchAId,
        relPaths: [videoPromptRel],
      });
      expect(roRes.status).toBe(200);
      expect(roRes.body.ok).toBe(false);
      expect((roRes.body.error as { code: string }).code).toBe("write-mode-readonly");
    } finally {
      if (prevMode === undefined) delete process.env.AVW_DESKTOP_WRITE_MODE;
      else process.env.AVW_DESKTOP_WRITE_MODE = prevMode;
    }

    // 3. strict schema 拒绝多余字段；非自动总单返回 400 review-auto-summary-unsupported
    const extraField = await postJson(h, "/api/review/external/realign-auto", {
      batchId: batchAId,
      relPaths: [videoPromptRel],
      extra: true,
    });
    expect(extraField.status).toBe(400);

    const unsupported = await postJson(h, "/api/review/external/realign-auto", {
      batchId: batchAId,
      relPaths: [shot1Rel],
    });
    expect(unsupported.status).toBe(400);
    expect((unsupported.body.error as { code: string }).code).toBe("review-auto-summary-unsupported");

    // 4. 调用 POST /api/review/external/realign-auto 成功重拼且不提前推进基线，随后保留通过
    const manifestAbs = path.join(h.projectRoot, ".cranefilm", "review-baseline", "manifest.json");
    const manifestBefore = readFileSync(manifestAbs, "utf8");
    const realignRes = await postJson(h, "/api/review/external/realign-auto", {
      batchId: batchAId,
      relPaths: [videoPromptRel],
    });
    expect(realignRes.status).toBe(200);
    expect(realignRes.body.ok).toBe(true);
    expect((realignRes.body.data as { realignedRelPaths: string[] }).realignedRelPaths).toEqual([videoPromptRel]);
    expect(readFileSync(manifestAbs, "utf8")).toBe(manifestBefore);

    const keepAfterRealign = await postJson(h, "/api/review/external/keep", {
      batchId: batchAId,
      relPaths: [videoPromptRel],
    });
    expect(keepAfterRealign.status).toBe(200);
    expect(keepAfterRealign.body.ok).toBe(true);

    // 5. Tier 2 人工手写区被改动 -> 返回 409 content-summary-manual-drift 且零覆盖
    const overviewAbs = path.join(h.projectRoot, ...sceneOverviewRel.split("/"));
    const tamperedOverview = `${readFileSync(overviewAbs, "utf8")}\n## 人工手写备注\n\n绝不能被覆盖。\n`;
    writeFileSync(overviewAbs, tamperedOverview, "utf8");
    const manualBatch = await pushReviewBatch({
      projectRoot: h.projectRoot,
      title: "场次总览人工改写",
      summary: "测试手写区保护",
    });
    const manualDriftRes = await postJson(h, "/api/review/external/realign-auto", {
      batchId: manualBatch.batch.batchId,
      relPaths: [sceneOverviewRel],
    });
    expect(manualDriftRes.status).toBe(409);
    expect((manualDriftRes.body.error as { code: string; manualDriftRelPaths?: string[] }).code).toBe(
      "content-summary-manual-drift",
    );
    expect((manualDriftRes.body.error as { manualDriftRelPaths?: string[] }).manualDriftRelPaths).toEqual([
      sceneOverviewRel,
    ]);
    expect(readFileSync(overviewAbs, "utf8")).toBe(tamperedOverview);
  });

  it("GET /api/review/peek 支持 view=disk|baseline 双视角（含 added baselineMissing、deleted 改前原稿、非法 view 400）", async () => {
    const kernelRel = "01_概念策划/故事内核.md";
    const addedRel = "01_概念策划/新增番外.md";
    const deletedRel = "01_概念策划/待删旧稿.md";
    let batchId = "";

    const h = await startSession("peek-dual", {
      seed: async (projectRoot) => {
        writeFileSync(
          path.join(projectRoot, ...kernelRel.split("/")),
          "# 故事内核\n\n- 一句话前提：改前旧前提\n- 核心冲突：旧冲突\n",
          "utf8",
        );
        writeFileSync(
          path.join(projectRoot, ...deletedRel.split("/")),
          "# 待删旧稿\n\n- 原文保留段落：这是被删除前的完整旧文稿内容。\n",
          "utf8",
        );
        await initOrReadReviewBaseline(projectRoot, { force: true });

        writeFileSync(
          path.join(projectRoot, ...kernelRel.split("/")),
          "# 故事内核\n\n- 一句话前提：改后新前提\n- 核心冲突：旧冲突\n",
          "utf8",
        );
        writeFileSync(
          path.join(projectRoot, ...addedRel.split("/")),
          "# 新增番外\n\n- 简介：本次全新加入的番外。\n",
          "utf8",
        );
        unlinkSync(path.join(projectRoot, ...deletedRel.split("/")));

        const pushed = await pushReviewBatch({
          projectRoot,
          title: "三态混合批次",
          summary: "包含修改、新增与删除三类文件",
        });
        batchId = pushed.batch.batchId;
      },
    });

    // 1. 非法 view 返回 400
    const invalidView = await getJson(h, `/api/review/peek?target=doc:core&view=invalid`);
    expect(invalidView.status).toBe(400);
    expect(invalidView.body.ok).toBe(false);

    // 2. modified 文件：view=disk 展示改后现稿；view=baseline 读取基线原稿
    const diskPeek = await getJson(
      h,
      `/api/review/peek?target=doc:core&path=${encodeURIComponent(kernelRel)}&batchId=${encodeURIComponent(batchId)}&view=disk`,
    );
    expect(diskPeek.status).toBe(200);
    expect(diskPeek.body.ok).toBe(true);
    const diskData = diskPeek.body.data as { view?: string; sections: Array<{ rows?: Array<{ value: string; touched?: boolean }>; body?: string }> };
    expect(diskData.view).toBe("disk");
    expect(JSON.stringify(diskData)).toContain("改后新前提");

    const basePeek = await getJson(
      h,
      `/api/review/peek?target=doc:core&path=${encodeURIComponent(kernelRel)}&batchId=${encodeURIComponent(batchId)}&view=baseline`,
    );
    expect(basePeek.status).toBe(200);
    expect(basePeek.body.ok).toBe(true);
    const baseData = basePeek.body.data as {
      view?: string;
      baselineMissing?: boolean;
      content?: string;
      touchedHints: string[];
    };
    expect(baseData.view).toBe("baseline");
    expect(baseData.baselineMissing).toBe(false);
    expect(baseData.content).toContain("改前旧前提");
    expect(baseData.content).not.toContain("改后新前提");
    expect(baseData.touchedHints.some((hint) => hint.includes("改前旧前提"))).toBe(true);

    // 3. added 文件切 baseline：明确返回 200 + baselineMissing: true, content: ""，不抛 404
    const addedBase = await getJson(
      h,
      `/api/review/peek?target=doc:core&path=${encodeURIComponent(addedRel)}&batchId=${encodeURIComponent(batchId)}&view=baseline`,
    );
    expect(addedBase.status).toBe(200);
    expect(addedBase.body.ok).toBe(true);
    expect(addedBase.body.data).toMatchObject({
      view: "baseline",
      baselineMissing: true,
      content: "",
    });

    // 4. deleted 文件切 baseline：完整返回删除前基线原文
    const deletedBase = await getJson(
      h,
      `/api/review/peek?target=doc:core&path=${encodeURIComponent(deletedRel)}&batchId=${encodeURIComponent(batchId)}&view=baseline`,
    );
    expect(deletedBase.status).toBe(200);
    expect(deletedBase.body.ok).toBe(true);
    const deletedData = deletedBase.body.data as {
      view?: string;
      baselineMissing?: boolean;
      exists: boolean;
      content?: string;
    };
    expect(deletedData.view).toBe("baseline");
    expect(deletedData.baselineMissing).toBe(false);
    expect(deletedData.exists).toBe(true);
    expect(deletedData.content).toContain("这是被删除前的完整旧文稿内容。");
  });

  it("无基线老项目 GET 零写入返回 baselineStatus: 'missing'；POST /baseline-init 显式初始化、幂等且受 readonly 拦截", async () => {
    const h = await startSession("baseline-missing", {
      seed: async (projectRoot) => {
        rmSync(path.join(projectRoot, ".cranefilm", "review-baseline"), { recursive: true, force: true });
      },
    });

    // 1. 只读队列返回 baselineStatus: "missing" 且绝不写盘
    const queueBefore = await getJson(h, "/api/review/external/queue");
    expect(queueBefore.status).toBe(200);
    expect(queueBefore.body.ok).toBe(true);
    expect((queueBefore.body.data as { baselineStatus: string }).baselineStatus).toBe("missing");
    expect(existsSync(path.join(h.projectRoot, ".cranefilm", "review-baseline"))).toBe(false);

    // P2-4：无基线老项目切 view=baseline 返回精确原因（区分「尚未建立对照原稿」与「本文件为本次新建」）
    const peekMissingBaseline = await getJson(
      h,
      `/api/review/peek?target=doc:core&path=${encodeURIComponent("01_概念策划/故事内核.md")}&view=baseline`,
    );
    expect(peekMissingBaseline.status).toBe(200);
    expect(peekMissingBaseline.body.data).toMatchObject({
      view: "baseline",
      baselineMissing: true,
    });
    expect((peekMissingBaseline.body.data as { summary?: string }).summary).toContain("尚未建立对照原稿");

    // P2-4：applyExternalBatchPeekHighlights 早退分支（未知 batchId）也必须保留 view 字段
    const earlyHighlighted = await applyExternalBatchPeekHighlights(
      h.session,
      "batch-nonexistent",
      {
        targetKey: "doc:core",
        typeLabel: "文稿",
        title: "故事内核",
        stepLabel: "概念策划",
        touchedHints: [],
        sections: [],
        relatedTargets: [],
        exists: true,
      },
      { view: "baseline" },
    );
    expect(earlyHighlighted.view).toBe("baseline");

    // 2. readonly 拦截 baseline-init
    const prevMode = process.env.AVW_DESKTOP_WRITE_MODE;
    process.env.AVW_DESKTOP_WRITE_MODE = "readonly";
    try {
      const roInit = await postJson(h, "/api/review/external/baseline-init", {});
      expect(roInit.status).toBe(200);
      expect(roInit.body.ok).toBe(false);
      expect((roInit.body.error as { code: string }).code).toBe("write-mode-readonly");
      expect(existsSync(path.join(h.projectRoot, ".cranefilm", "review-baseline"))).toBe(false);
    } finally {
      if (prevMode === undefined) delete process.env.AVW_DESKTOP_WRITE_MODE;
      else process.env.AVW_DESKTOP_WRITE_MODE = prevMode;
    }

    // 3. 首次显式初始化成功，二次调用幂等返回 alreadyInitialized: true 且不覆盖 manifest
    const firstInit = await postJson(h, "/api/review/external/baseline-init", {});
    expect(firstInit.status).toBe(200);
    expect(firstInit.body.ok).toBe(true);
    expect(firstInit.body.data).toMatchObject({
      initialized: true,
      alreadyInitialized: false,
    });
    const manifestAbs = path.join(h.projectRoot, ".cranefilm", "review-baseline", "manifest.json");
    const manifestSnap = readFileSync(manifestAbs, "utf8");

    const secondInit = await postJson(h, "/api/review/external/baseline-init", {});
    expect(secondInit.status).toBe(200);
    expect(secondInit.body.ok).toBe(true);
    expect((secondInit.body.data as { alreadyInitialized: boolean }).alreadyInitialized).toBe(true);
    expect(readFileSync(manifestAbs, "utf8")).toBe(manifestSnap);

    // 4. 队列状态更新为 ready
    const queueAfter = await getJson(h, "/api/review/external/queue");
    expect((queueAfter.body.data as { baselineStatus: string }).baselineStatus).toBe("ready");

    // 5. P2-4：已有基线且文件登记在 manifest 中但快照文件丢失 → 精准返回「基线快照缺失」而非「本次新建」
    const parsedManifest = JSON.parse(manifestSnap) as { files: Record<string, unknown> };
    const recordedRel = Object.keys(parsedManifest.files).find((k) => k.endsWith(".md"));
    expect(recordedRel).toBeDefined();
    const recordedSnapAbs = path.join(h.projectRoot, ".cranefilm", "review-baseline", "files", ...recordedRel!.split("/"));
    expect(existsSync(recordedSnapAbs)).toBe(true);
    unlinkSync(recordedSnapAbs);
    const peekMissingSnap = await getJson(
      h,
      `/api/review/peek?path=${encodeURIComponent(recordedRel!)}&view=baseline`,
    );
    expect(peekMissingSnap.status).toBe(200);
    expect(peekMissingSnap.body.data).toMatchObject({
      view: "baseline",
      baselineMissing: true,
    });
    expect((peekMissingSnap.body.data as { summary?: string }).summary).toContain("基线快照缺失");
  });

  it("GET /api/review/external/queue 分页参数校验与零写盘 + POST /api/review/external/archive 归档与拦截", async () => {
    const h = await startSession("archive-page", {
      seed: async (projectRoot) => {
        await initOrReadReviewBaseline(projectRoot, { force: true });
        const queueDir = path.join(projectRoot, ".cranefilm", "review-queue");
        mkdirSync(queueDir, { recursive: true });
        for (let i = 1; i <= 25; i += 1) {
          const day = String(i).padStart(2, "0");
          const id = `batch-hist-${day}`;
          writeFileSync(
            path.join(queueDir, `${id}.json`),
            JSON.stringify(makeFakeBatch(id, "resolved", `2026-10-${day}T09:00:00.000Z`), null, 2),
            "utf8",
          );
        }
        writeFileSync(
          path.join(queueDir, "batch-pending-stay.json"),
          JSON.stringify(makeFakeBatch("batch-pending-stay", "pending", "2026-12-01T10:00:00.000Z"), null, 2),
          "utf8",
        );
      },
    });

    // 1. 非法分页参数返回 400
    const badLimit = await getJson(h, "/api/review/external/queue?resolvedLimit=abc");
    expect(badLimit.status).toBe(400);
    const badOffset = await getJson(h, "/api/review/external/queue?resolvedOffset=-1");
    expect(badOffset.status).toBe(400);

    // 2. 分页读取（严格零归档写盘）
    const p1 = await getJson(h, "/api/review/external/queue?resolvedLimit=10&resolvedOffset=0");
    expect(p1.status).toBe(200);
    expect(p1.body.data).toMatchObject({
      resolvedTotalCount: 25,
      resolvedHasMore: true,
      archivedCount: 0,
    });
    expect((p1.body.data as { resolvedBatches: unknown[] }).resolvedBatches).toHaveLength(10);
    expect(existsSync(path.join(h.projectRoot, ".cranefilm", "review-queue", "archive"))).toBe(false);

    const p3 = await getJson(h, "/api/review/external/queue?resolvedLimit=10&resolvedOffset=20");
    expect(p3.status).toBe(200);
    expect((p3.body.data as { resolvedBatches: unknown[] }).resolvedBatches).toHaveLength(5);
    expect((p3.body.data as { resolvedHasMore: boolean }).resolvedHasMore).toBe(false);

    // 3. readonly 与 strict schema 拦截 POST /api/review/external/archive
    const prevMode = process.env.AVW_DESKTOP_WRITE_MODE;
    process.env.AVW_DESKTOP_WRITE_MODE = "readonly";
    try {
      const roArchive = await postJson(h, "/api/review/external/archive", { keepRecent: 10 });
      expect(roArchive.status).toBe(200);
      expect(roArchive.body.ok).toBe(false);
      expect((roArchive.body.error as { code: string }).code).toBe("write-mode-readonly");
    } finally {
      if (prevMode === undefined) delete process.env.AVW_DESKTOP_WRITE_MODE;
      else process.env.AVW_DESKTOP_WRITE_MODE = prevMode;
    }

    const strictFail = await postJson(h, "/api/review/external/archive", { keepRecent: 10, extra: 1 });
    expect(strictFail.status).toBe(400);

    // 4. 正常归档保留最新 10 条，其余 15 条按月移入 archive/2026-10/
    const archiveRes = await postJson(h, "/api/review/external/archive", { keepRecent: 10 });
    expect(archiveRes.status).toBe(200);
    expect(archiveRes.body.ok).toBe(true);
    expect(archiveRes.body.data).toMatchObject({
      archivedCount: 15,
      remainingResolvedCount: 10,
    });
    expect(existsSync(path.join(h.projectRoot, ".cranefilm", "review-queue", "archive", "2026-10", "batch-hist-01.json"))).toBe(
      true,
    );

    const afterArchive = await getJson(h, "/api/review/external/queue?resolvedLimit=20&resolvedOffset=0");
    expect(afterArchive.body.data).toMatchObject({
      resolvedTotalCount: 10,
      resolvedHasMore: false,
      archivedCount: 15,
    });
    expect((afterArchive.body.data as { pendingBatches: Array<{ batchId: string }> }).pendingBatches.map((b) => b.batchId)).toEqual([
      "batch-pending-stay",
    ]);
  });
});
