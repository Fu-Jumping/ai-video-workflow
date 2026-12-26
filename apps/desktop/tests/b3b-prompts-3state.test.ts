// B3-B 服务端与三态防覆盖测试（真实临时项目 + 真实路由，全程零外呼、零真额度消耗）。
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { assembleContentTree } from "cranefilm/lib/content-assemble";
import { describeMediaFile, mediaOutputDirectory, writeMediaRecord, type MediaIdentity } from "cranefilm/lib/media-records";
import { parseYaml, stringifyYaml } from "cranefilm/lib/yaml";

import { createRequestHandler, type AccessConfig } from "../src/service/main.js";
import { createProjectSession, type ProjectSession } from "../src/service/project/session.js";
import { encodeRgbaToPng } from "../src/service/references/dedupe.js";
import { createHealthCheckFixture, type HealthCheckFixture } from "./helpers/project-fixture.js";

const STEP4_SHEET_REL = "04_关键帧生成/00_图片发片提示词总单.md";
const STEP5_SHEET_REL = "05_视频生成/00_视频发片提示词总单.md";
const SHOT_OVERRIDES_REL = ".cranefilm/shot-overrides.json";

interface ShotOverridesJson {
  version: number;
  shots: Record<
    string,
    {
      keyframes?: Array<{
        id: string;
        syncMode?: string;
        manualPrompt?: string;
        storedBaseSha256?: string;
        promptSha256?: string;
        manualUpdatedAt?: string;
      }>;
      video?: {
        syncMode?: string;
        manualPrompt?: string;
        storedBaseSha256?: string;
        promptSha256?: string;
        manualUpdatedAt?: string;
        tailStyle?: string;
      };
    }
  >;
}

function readOverrides(projectRoot: string): ShotOverridesJson {
  return JSON.parse(readFileSync(path.join(projectRoot, SHOT_OVERRIDES_REL), "utf8")) as ShotOverridesJson;
}

function findPerShotMarkdownFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...findPerShotMarkdownFiles(full));
    else if (entry.isFile() && entry.name.toLowerCase().endsWith(".md")) out.push(full);
  }
  return out;
}

const TINY_PNG = encodeRgbaToPng(
  Buffer.from([255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 255, 255, 0, 255]),
  2,
  2,
);

let fixture: HealthCheckFixture | null = null;
let server: Server | null = null;
let session: ProjectSession | null = null;
let baseUrl = "";
const TOKEN = "b3b-prompts-token";
const originalFetch = globalThis.fetch;
let externalFetchCalls: string[] = [];

function sha256(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

async function startTestServer(env: Record<string, string | undefined> = {}): Promise<void> {
  session = createProjectSession({ env });
  const cfg: AccessConfig = { token: TOKEN, allowedOrigins: [] };
  server = createServer(createRequestHandler(cfg, session) as never);
  const port = await new Promise<number>((resolve) => {
    server!.listen(0, "127.0.0.1", () => resolve((server!.address() as { port: number }).port));
  });
  baseUrl = `http://127.0.0.1:${port}`;
  const openRes = await callApi("POST", "/api/project/open", { path: fixture!.projectRoot });
  expect(openRes.ok).toBe(true);
}

async function callApi<T = unknown>(
  method: "GET" | "POST" | "PUT",
  reqPath: string,
  body?: unknown,
): Promise<{ status: number; ok: boolean; data?: T; error?: { code?: string; message?: string } }> {
  const res = await originalFetch(`${baseUrl}${reqPath}`, {
    method,
    headers: {
      authorization: `Bearer ${TOKEN}`,
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const json = (await res.json()) as { ok: boolean; data?: T; error?: { code?: string; message?: string } };
  return { status: res.status, ...json };
}

beforeEach(async () => {
  externalFetchCalls = [];
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const urlStr = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (!urlStr.startsWith("http://127.0.0.1")) {
      externalFetchCalls.push(urlStr);
      throw new Error(`禁止真实外呼请求：${urlStr}`);
    }
    return originalFetch(input, init);
  }) as typeof fetch;
  fixture = await createHealthCheckFixture("b3b-prompts");
  // 写入项目 config 的默认规避词与全片默认风格限制，验证集中继承口径
  const cfgPath = path.join(fixture.projectRoot, "project.config.yaml");
  const cfgObj = parseYaml(readFileSync(cfgPath, "utf8")) as Record<string, unknown>;
  cfgObj.aspect_ratio = "16:9";
  cfgObj.image_avoid_words = ["现代文字", "水印", "畸变"];
  cfgObj.video_style_limit = "冷峻写实电影质感，保持角色三视图一致";
  writeFileSync(cfgPath, stringifyYaml(cfgObj), "utf8");
  // 补齐分镜时长，供 Step 5 时长切换测试使用
  const sbPath = path.join(fixture.projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "镜头-001", "分镜-01.md");
  const sbRaw = readFileSync(sbPath, "utf8");
  writeFileSync(sbPath, sbRaw.replace("## 二、本段关键帧", "- 分镜时长：5 秒\n\n## 二、本段关键帧"), "utf8");
  await assembleContentTree(fixture.projectRoot, { force: true, skipBackup: true });
});

afterEach(async () => {
  globalThis.fetch = originalFetch;
  await session?.close();
  if (server) {
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = null;
  }
  fixture?.cleanup();
  fixture = null;
  session = null;
  expect(externalFetchCalls).toEqual([]);
});

describe("B3-B Step 4/5 提示词工作台服务端与三态防护", () => {
  it("支持 .cranefilm/shot-overrides.json 三态流转、三大冲突处理动作、快照与过期队列暂停，且不生成单帧 .md", async () => {
    await startTestServer();

    // 1. 初始读取：D64 起无独立单帧 .md，仅有顶层只读发片提示词总单；初始状态为 auto
    const step4SheetAbs = path.join(fixture!.projectRoot, STEP4_SHEET_REL);
    expect(existsSync(step4SheetAbs)).toBe(true);
    expect(findPerShotMarkdownFiles(path.join(fixture!.projectRoot, "04_关键帧生成", "场-001"))).toEqual([]);

    const initGet = await callApi<{ shots: Array<{ shotId: string; keyframes: Array<{ id: string; syncState: string; upstreamText: string }> }> }>(
      "GET",
      "/api/project/prompts/step4",
    );
    expect(initGet.ok).toBe(true);
    expect(initGet.data!.shots[0]!.keyframes[0]!.syncState).toBe("auto");

    // 2. auto 态下上游分镜变更 -> syncAuto 写入 shot-overrides.json 并刷新发片总单
    const sbAbs = path.join(fixture!.projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "镜头-001", "分镜-01.md");
    writeFileSync(
      sbAbs,
      readFileSync(sbAbs, "utf8").replace(
        "Close-up shot: a hand pushes open the studio door, warm sunlight slicing through blinds, cinematic, photorealistic.",
        "Wide shot: frosted dawn light across workbench, warm wood grain.",
      ),
      "utf8",
    );
    const afterUpstreamAuto = await callApi<{ shots: Array<{ keyframes: Array<{ syncState: string; assembledPrompt: string }> }> }>(
      "GET",
      "/api/project/prompts/step4",
    );
    expect(afterUpstreamAuto.data!.shots[0]!.keyframes[0]!.syncState).toBe("auto");
    expect(afterUpstreamAuto.data!.shots[0]!.keyframes[0]!.assembledPrompt).toContain("frosted dawn light");

    const syncRes = await callApi<{ updatedRelPaths: string[] }>("POST", "/api/project/prompts/step4/sync-auto", {});
    expect(syncRes.ok).toBe(true);
    expect(syncRes.data!.updatedRelPaths).toContain(STEP4_SHEET_REL);
    const syncedKfOverride = readOverrides(fixture!.projectRoot).shots["shot-001"]?.keyframes?.find((k) => k.id === "keyframe-01");
    expect(syncedKfOverride?.syncMode).toBe("auto");
    expect(syncedKfOverride?.storedBaseSha256).toMatch(/^[0-9a-f]{64}$/u);
    expect(readFileSync(step4SheetAbs, "utf8")).toContain("frosted dawn light");
    expect(findPerShotMarkdownFiles(path.join(fixture!.projectRoot, "04_关键帧生成", "场-001"))).toEqual([]);

    // 3. 用户手工保存 -> 锁定为 manual-locked，记录当时的 base 与指纹到 .cranefilm/shot-overrides.json
    const pauseSpy = vi.spyOn(session!.tasks!, "pauseStaleBatchTasks");
    const manualBody = "手工精修第一帧：晨雾透过门缝洒落在人物指节。\n\n避免：现代文字、水印。";
    const saveRes = await callApi<{ keyframe: { syncState: string; storedBaseSha256: string }; snapshotRelPath: string }>(
      "POST",
      "/api/project/prompts/step4/save",
      {
        shotId: "shot-001",
        keyframeId: "keyframe-01",
        assembledPrompt: manualBody,
        manualEdit: true,
      },
    );
    expect(saveRes.ok).toBe(true);
    expect(saveRes.data!.keyframe.syncState).toBe("manual-locked");
    expect(existsSync(path.join(fixture!.projectRoot, saveRes.data!.snapshotRelPath))).toBe(true);
    expect(pauseSpy).toHaveBeenCalled();

    const lockedKfOverride = readOverrides(fixture!.projectRoot).shots["shot-001"]?.keyframes?.find((k) => k.id === "keyframe-01");
    expect(lockedKfOverride?.syncMode).toBe("manual-locked");
    expect(lockedKfOverride?.manualPrompt).toContain("手工精修第一帧");
    expect(lockedKfOverride?.storedBaseSha256).toBe(saveRes.data!.keyframe.storedBaseSha256);
    expect(lockedKfOverride?.promptSha256).toMatch(/^[0-9a-f]{64}$/u);
    expect(lockedKfOverride?.manualUpdatedAt).toBeTruthy();
    expect(readFileSync(step4SheetAbs, "utf8")).toContain("手工精修第一帧");
    expect(findPerShotMarkdownFiles(path.join(fixture!.projectRoot, "04_关键帧生成", "场-001"))).toEqual([]);

    // 4. 上游再次修改分镜 -> 绝不静默覆盖，读取返回 manual-upstream-changed + 两栏对照正文
    writeFileSync(
      sbAbs,
      readFileSync(sbAbs, "utf8").replace(
        "Wide shot: frosted dawn light across workbench, warm wood grain.",
        "Medium shot: evening neon reflection on rain-soaked alley.",
      ),
      "utf8",
    );
    const conflictGet = await callApi<{
      shots: Array<{ keyframes: Array<{ syncState: string; upstreamText: string; manualText: string }> }>;
    }>("GET", "/api/project/prompts/step4");
    const conflictKf = conflictGet.data!.shots[0]!.keyframes[0]!;
    expect(conflictKf.syncState).toBe("manual-upstream-changed");
    expect(conflictKf.upstreamText).toContain("evening neon reflection");
    expect(conflictKf.manualText).toContain("手工精修第一帧");
    expect(readOverrides(fixture!.projectRoot).shots["shot-001"]?.keyframes?.find((k) => k.id === "keyframe-01")?.manualPrompt).toContain("手工精修第一帧");

    // 4b. 【I-4】在 manual-upstream-changed 状态下执行普通保存，必须继续保留原 base 与橙标冲突态，绝不静默消除冲突
    const ordinarySaveInConflict = await callApi<{ keyframe: { syncState: string; storedBaseSha256: string; manualText: string } }>(
      "POST",
      "/api/project/prompts/step4/save",
      {
        shotId: "shot-001",
        keyframeId: "keyframe-01",
        assembledPrompt: "手工精修第一帧（补充细节）。\n\n避免：现代文字、水印。",
        manualEdit: true,
      },
    );
    expect(ordinarySaveInConflict.ok).toBe(true);
    expect(ordinarySaveInConflict.data!.keyframe.syncState).toBe("manual-upstream-changed");
    expect(ordinarySaveInConflict.data!.keyframe.manualText).toContain("手工精修第一帧（补充细节）");

    // 5a. 动作 1：保留手工版并消标 -> manualText 不变，base 刷新，回到 manual-locked
    const ackRes = await callApi<{ keyframe: { syncState: string; manualText: string } }>(
      "POST",
      "/api/project/prompts/step4/resolve-conflict",
      { shotId: "shot-001", keyframeId: "keyframe-01", action: "acknowledge-upstream" },
    );
    expect(ackRes.ok).toBe(true);
    expect(ackRes.data!.keyframe.syncState).toBe("manual-locked");
    expect(ackRes.data!.keyframe.manualText).toContain("手工精修第一帧（补充细节）");

    // 5b. 再制造一次上游变化 -> 测试动作 2：合并保存
    writeFileSync(
      sbAbs,
      readFileSync(sbAbs, "utf8").replace(
        "Medium shot: evening neon reflection on rain-soaked alley.",
        "Close-up: bronze bell vibrating in golden dust.",
      ),
      "utf8",
    );
    const mergeRes = await callApi<{ keyframe: { syncState: string; manualText: string } }>(
      "POST",
      "/api/project/prompts/step4/resolve-conflict",
      {
        shotId: "shot-001",
        keyframeId: "keyframe-01",
        action: "merge",
        mergedPrompt: "合并融合版：金色尘埃中铜铃震颤与指节特写。\n\n避免：现代文字。",
      },
    );
    expect(mergeRes.ok).toBe(true);
    expect(mergeRes.data!.keyframe.syncState).toBe("manual-locked");
    expect(mergeRes.data!.keyframe.manualText).toContain("合并融合版");

    // 5c. 再制造一次上游变化 -> 测试动作 3：按上游重拼（写前先存轻快照并回到 auto）
    writeFileSync(
      sbAbs,
      readFileSync(sbAbs, "utf8").replace(
        "Close-up: bronze bell vibrating in golden dust.",
        "Aerial shot: quiet rooftop tiles at blue hour.",
      ),
      "utf8",
    );
    const snapDir = path.join(fixture!.projectRoot, ".cranefilm", "snapshots", "prompts");
    const snapsBefore = readdirSync(snapDir).length;
    const resetRes = await callApi<{ keyframe: { syncState: string; assembledPrompt: string }; snapshotRelPath: string }>(
      "POST",
      "/api/project/prompts/step4/resolve-conflict",
      { shotId: "shot-001", keyframeId: "keyframe-01", action: "reset-to-upstream" },
    );
    expect(resetRes.ok).toBe(true);
    expect(resetRes.data!.keyframe.syncState).toBe("auto");
    expect(resetRes.data!.keyframe.assembledPrompt).toContain("Aerial shot: quiet rooftop tiles");
    expect(readdirSync(snapDir).length).toBe(snapsBefore + 1);
    const latestSnap = JSON.parse(readFileSync(path.join(fixture!.projectRoot, resetRes.data!.snapshotRelPath), "utf8"));
    expect(latestSnap.schemaVersion).toBe(2);
    expect(JSON.stringify(latestSnap.entryBefore)).toContain("合并融合版");
  });

  it("只读模式严禁写入，Step 4 关键帧 1..4 增删同步写回分镜底稿，单镜覆盖项保存在 .cranefilm/shot-overrides.json", async () => {
    await startTestServer();
    const sbAbs = path.join(fixture!.projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "镜头-001", "分镜-01.md");
    const sbShaBefore = sha256(readFileSync(sbAbs, "utf8"));

    // 新增到 4 帧，第 5 帧拒绝
    for (const i of [2, 3, 4]) {
      const addRes = await callApi<{ keyframes: unknown[] }>("POST", "/api/project/prompts/step4/keyframes/add", {
        shotId: "shot-001",
        segmentNumber: 1,
        moment: `第 ${i} 关键帧`,
      });
      expect(addRes.ok).toBe(true);
      expect(addRes.data!.keyframes).toHaveLength(i);
    }
    const overLimit = await callApi("POST", "/api/project/prompts/step4/keyframes/add", {
      shotId: "shot-001",
      segmentNumber: 1,
      moment: "第 5 帧",
    });
    expect(overLimit.ok).toBe(false);
    expect(overLimit.error?.code).toBe("keyframe-limit-reached");

    // 删掉第 3 帧
    const delRes = await callApi<{ keyframes: Array<{ id: string }> }>("POST", "/api/project/prompts/step4/keyframes/delete", {
      shotId: "shot-001",
      keyframeId: "keyframe-03",
    });
    expect(delRes.ok).toBe(true);
    expect(delRes.data!.keyframes.map((k) => k.id)).toEqual(["keyframe-01", "keyframe-02", "keyframe-04"]);

    // Midjourney 英文预览严禁混入任何中文/短中文规避词（连续多个短中文绝不因正则状态漏检） + 输出 --no / --ar / --stylize
    const mjPreview = await callApi<{ assembledPrompt: string; warnings: string[] }>(
      "POST",
      "/api/project/prompts/step4/preview",
      {
        shotId: "shot-001",
        keyframeId: "keyframe-01",
        platform: "midjourney",
        modelKey: "midjourney-v8",
        avoidTermsEn: ["中", "a文", "modern-text", "短词", "b字c", "watermark", "blurry", "中文字"],
        params: { ratio: "21:9", stylize: 350 },
      },
    );
    expect(mjPreview.ok).toBe(true);
    expect(mjPreview.data!.assembledPrompt).toContain("--no modern-text, watermark, blurry --ar 21:9 --stylize 350");
    expect(mjPreview.data!.assembledPrompt).not.toMatch(/[\u4e00-\u9fff]/u);
    expect(mjPreview.data!.warnings.some((w) => w.includes("禁止混入中文"))).toBe(true);

    // 验证 D63 决策 3：Step 4 关键帧增删已同步写回分镜底稿，单镜覆盖项仍存在 .cranefilm/shot-overrides.json
    const sbAfter = readFileSync(sbAbs, "utf8");
    expect(sha256(sbAfter)).not.toBe(sbShaBefore);
    expect(sbAfter).toContain("#### 关键帧 01");
    expect(sbAfter).toContain("#### 关键帧 02");
    expect(sbAfter).toContain("#### 关键帧 04");
    expect(sbAfter).not.toContain("#### 关键帧 03");
    expect(existsSync(path.join(fixture!.projectRoot, ".cranefilm", "shot-overrides.json"))).toBe(true);

    // 切换只读保护模式后，所有写入全部阻断，读取与 preview 仍可工作
    await session!.settings.save({ writeMode: "readonly" });
    const roGet = await callApi("GET", "/api/project/prompts/step4");
    expect(roGet.ok).toBe(true);
    const roPreview = await callApi("POST", "/api/project/prompts/step4/preview", {
      shotId: "shot-001",
      keyframeId: "keyframe-01",
    });
    expect(roPreview.ok).toBe(true);

    for (const [route, payload] of [
      ["/api/project/prompts/step4/save", { shotId: "shot-001", keyframeId: "keyframe-01", assembledPrompt: "x" }],
      ["/api/project/prompts/step5/save", { shotId: "shot-001", assembledPrompt: "x" }],
      ["/api/project/prompts/step4/keyframes/add", { shotId: "shot-001" }],
      ["/api/project/prompts/step4/keyframes/toggle-shot", { shotId: "shot-001", action: "skip" }],
      ["/api/project/prompts/step4/resolve-conflict", { shotId: "shot-001", keyframeId: "keyframe-01", action: "acknowledge-upstream" }],
      ["/api/project/prompts/step5/resolve-conflict", { shotId: "shot-001", action: "acknowledge-upstream" }],
    ] as const) {
      const blocked = await callApi("POST", route, payload);
      expect(blocked.ok).toBe(false);
      expect(blocked.error?.code).toBe("write-mode-readonly");
    }
  });

  it("验证 Step 5 时长开关默认关、全片默认风格限制、声音冲突红警、frames2video 锁定、图参剥离与候选晋升入库", async () => {
    await startTestServer();
    const sbAbs = path.join(fixture!.projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "镜头-001", "分镜-01.md");
    const sbShaBefore = sha256(readFileSync(sbAbs, "utf8"));

    // 写入一条待审 Step 4 关键帧候选图，验证 Step 5 门禁默认拦截且支持候选晋升
    const kfIdentity: MediaIdentity = { category: "keyframe", objectId: "shot-001", purpose: "keyframe-01" };
    const kfFileName = "shot-001_keyframe-01_v001_c01.png";
    const mediaDir = path.join(fixture!.projectRoot, mediaOutputDirectory(kfIdentity));
    mkdirSync(mediaDir, { recursive: true });
    const kfAbs = path.join(mediaDir, kfFileName);
    writeFileSync(kfAbs, TINY_PNG);
    const described = await describeMediaFile(kfAbs);
    const nowIso = new Date().toISOString();
    await writeMediaRecord(fixture!.projectRoot, {
      identity: kfIdentity,
      displayName: "镜头-001 关键帧 01",
      source: "imported",
      currentSelection: kfFileName,
      candidates: [
        {
          version: 1,
          candidate: 1,
          fileName: kfFileName,
          platformStatus: "completed",
          downloadStatus: "downloaded",
          reviewStatus: "unreviewed",
          selected: true,
          ...(described ? { bytes: described.bytes, sha256: described.sha256 } : {}),
        },
      ],
      createdAt: nowIso,
      updatedAt: nowIso,
    });

    const step5Init = await callApi<{
      projectDefaultStyleLimit: string;
      shots: Array<{
        shotId: string;
        includeSegmentDuration: boolean;
        styleLimit: string;
        assembledPrompt: string;
        keyframeGate: { passed: boolean; unreviewedKeyframeIds: string[] };
      }>;
    }>("GET", "/api/project/prompts/step5");
    expect(step5Init.ok).toBe(true);
    const shot5 = step5Init.data!.shots[0]!;
    expect(shot5.includeSegmentDuration).toBe(false);
    expect(shot5.styleLimit).toContain("冷峻写实电影质感");
    expect(shot5.assembledPrompt).not.toContain("（5秒）");
    expect(shot5.keyframeGate.passed).toBe(false);
    expect(shot5.keyframeGate.unreviewedKeyframeIds).toContain("keyframe-01");

    // 打开附带时长开关 + frames2video 模式（规范化 first_last -> frames2video）+ 触发声音矛盾词与图片标记剥离
    // 为保证 B-2 真实文件校验通过，在盘上创建真实参考文件 a.png 与 b.png；同时传入一个不存在的伪路径测试过滤
    const realRefDir = path.join(fixture!.projectRoot, "assets", "library", "references");
    mkdirSync(realRefDir, { recursive: true });
    writeFileSync(path.join(realRefDir, "a.png"), TINY_PNG);
    writeFileSync(path.join(realRefDir, "b.png"), TINY_PNG);
    const realSha = createHash("sha256").update(TINY_PNG).digest("hex");

    const preview5 = await callApi<{
      modeType: string;
      isFrames2Video: boolean;
      frames2VideoNotice: string | null;
      soundConflicts: string[];
      strippedImageFlags: string[];
      referenceOrder: Array<{ path: string; sha256: string }>;
      assembledPrompt: string;
    }>("POST", "/api/project/prompts/step5/preview", {
      shotId: "shot-001",
      modeType: "first_last",
      includeSegmentDuration: true,
      styleLimitMode: "override",
      styleLimit: "单镜改写：暖调逆光颗粒感",
      soundConstraints: { keepAmbient: false, noMusic: true, noSubtitle: true },
      referenceOrder: [
        { id: "r1", path: "assets/library/references/a.png", sha256: realSha, title: "首帧图", intent: "composition", strength: "strict" },
        { id: "r2", path: "assets/library/references/b.png", sha256: realSha, title: "尾帧图", intent: "composition", strength: "strict" },
        { id: "ghost", path: "assets/references/does-not-exist.png", sha256: "f".repeat(64), title: "幽灵占位图", intent: "character", strength: "balanced" },
      ],
      segmentLines: ["镜头1：主角推门，保留环境声，加背景音乐，带字幕 --ar 16:9 --stylize 200"],
    });
    expect(preview5.ok).toBe(true);
    expect(preview5.data!.modeType).toBe("frames2video");
    expect(preview5.data!.isFrames2Video).toBe(true);
    expect(preview5.data!.frames2VideoNotice).toContain("首帧/尾帧");
    expect(preview5.data!.referenceOrder).toHaveLength(2);
    expect(preview5.data!.referenceOrder.some((r) => r.path.includes("does-not-exist"))).toBe(false);
    expect(preview5.data!.soundConflicts).toHaveLength(3);
    expect(preview5.data!.strippedImageFlags).toEqual(expect.arrayContaining(["--ar", "--stylize"]));
    expect(preview5.data!.assembledPrompt).toContain("镜头1（5秒）：");
    expect(preview5.data!.assembledPrompt).toContain("单镜改写：暖调逆光颗粒感");
    expect(preview5.data!.assembledPrompt).not.toContain("--ar 16:9");

    // 确认 Step 3 分镜原文件毫发无伤
    expect(sha256(readFileSync(sbAbs, "utf8"))).toBe(sbShaBefore);

    // 测试候选晋升入库（校验跨镜头拒收与真实路径入库）
    const mismatchPromote = await callApi("POST", "/api/project/prompts/promote-candidate", {
      shotId: "shot-999",
      identityKey: "keyframe:shot-001/keyframe-01",
      version: 1,
      candidate: 1,
      action: "attach-as-ref",
    });
    expect(mismatchPromote.ok).toBe(false);
    expect(mismatchPromote.error?.code).toBe("identity-shot-mismatch");

    const promoteRes = await callApi<{ deduplicated: boolean; item: { id: string; origin: string }; slot: { referenceId?: string } }>(
      "POST",
      "/api/project/prompts/promote-candidate",
      {
        shotId: "shot-001",
        identityKey: "keyframe:shot-001/keyframe-01",
        version: 1,
        candidate: 1,
        action: "attach-as-ref",
      },
    );
    expect(promoteRes.ok).toBe(true);
    expect(promoteRes.data!.item.origin).toBe("promoted_candidate");
    expect(promoteRes.data!.slot.referenceId).toBe(promoteRes.data!.item.id);
    const refJson = JSON.parse(readFileSync(path.join(fixture!.projectRoot, ".cranefilm", "references.json"), "utf8"));
    expect(refJson.items.some((it: { id: string }) => it.id === promoteRes.data!.item.id)).toBe(true);
  });

  it("B-2 与 Step 5 完整闭环：未绑定 @ 引用不合成假 sha256 且准备生成正常放行；Step 5 sync-auto、普通保存保冲突与三态解决全链路", async () => {
    await startTestServer();
    const sbAbs = path.join(fixture!.projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "镜头-001", "分镜-01.md");
    // 在第 3 步分镜写入一个未入库的 @林澈三视图 引用
    writeFileSync(
      sbAbs,
      readFileSync(sbAbs, "utf8").replace("主角推开工作室的门", "@林澈三视图 推开工作室的门"),
      "utf8",
    );

    const step4Unlinked = await callApi<{
      shots: Array<{
        keyframes: Array<{
          referenceOrder: Array<{ path: string; sha256: string }>;
          unlinkedRefs: Array<{ token: string; name: string }>;
          assembledPrompt: string;
        }>;
      }>;
    }>("GET", "/api/project/prompts/step4");
    expect(step4Unlinked.ok).toBe(true);
    const kf0 = step4Unlinked.data!.shots[0]!.keyframes[0]!;
    // 禁止出现无文件替身路径与假哈希
    expect(kf0.referenceOrder).toEqual([]);
    expect(kf0.unlinkedRefs.some((u) => u.token === "@林澈三视图")).toBe(true);

    // 使用空 referenceOrder 提交内部批前准备（prepareGenerationBatch）不得因假文件路径失败；HTTP 路由已在 V6-M1 下线
    const prepHttp = await callApi<{ id: string }>("POST", "/api/generation/batches/prepare", { items: [] });
    expect([404, 405]).toContain(prepHttp.status);

    const prepOk = await session!.tasks!.prepareGenerationBatch({
      items: [
        {
          objectId: "shot-001",
          category: "keyframe",
          purpose: "keyframe-01",
          prompt: kf0.assembledPrompt || "工作室门口阳光",
          count: 1,
          platform: "mock",
          scenario: "success",
          references: kf0.referenceOrder,
        },
      ],
    });
    expect(prepOk.ok).toBe(true);

    // Step 5 sync-auto -> save -> 上游改分镜 -> 普通 save 保持冲突橙标 -> resolve-conflict 三动作
    const step5Sync = await callApi<{ updatedRelPaths: string[] }>("POST", "/api/project/prompts/step5/sync-auto", { shotId: "shot-001" });
    expect(step5Sync.ok).toBe(true);
    expect(step5Sync.data!.updatedRelPaths).toContain(STEP5_SHEET_REL);

    const step5SheetAbs = path.join(fixture!.projectRoot, STEP5_SHEET_REL);
    expect(existsSync(step5SheetAbs)).toBe(true);
    expect(readOverrides(fixture!.projectRoot).shots["shot-001"]?.video?.syncMode).toBe("auto");
    expect(findPerShotMarkdownFiles(path.join(fixture!.projectRoot, "05_视频生成", "场-001"))).toEqual([]);

    const save5Manual = await callApi<{ shot: { syncState: string; storedBaseSha256: string } }>(
      "POST",
      "/api/project/prompts/step5/save",
      {
        shotId: "shot-001",
        assembledPrompt: "手工锁定第5步视频提示词：缓慢推轨穿过门廊。",
        manualEdit: true,
      },
    );
    expect(save5Manual.ok).toBe(true);
    expect(save5Manual.data!.shot.syncState).toBe("manual-locked");
    const lockedBase = save5Manual.data!.shot.storedBaseSha256;
    const savedVideoOv = readOverrides(fixture!.projectRoot).shots["shot-001"]?.video;
    expect(savedVideoOv?.syncMode).toBe("manual-locked");
    expect(savedVideoOv?.manualPrompt).toContain("手工锁定第5步视频提示词");
    expect(savedVideoOv?.storedBaseSha256).toBe(lockedBase);
    expect(savedVideoOv?.promptSha256).toMatch(/^[0-9a-f]{64}$/u);
    expect(savedVideoOv?.manualUpdatedAt).toBeTruthy();
    expect(readFileSync(step5SheetAbs, "utf8")).toContain("手工锁定第5步视频提示词");

    // 改写第 3 步视频片段触发 Step 5 上游冲突
    writeFileSync(
      sbAbs,
      readFileSync(sbAbs, "utf8").replace("镜头缓慢推进，无配乐，无字幕。", "镜头急速横移，风声骤起，无配乐，无字幕。"),
      "utf8",
    );
    const conflict5Get = await callApi<{ shots: Array<{ syncState: string; upstreamText: string; manualText: string }> }>(
      "GET",
      "/api/project/prompts/step5",
    );
    expect(conflict5Get.data!.shots[0]!.syncState).toBe("manual-upstream-changed");
    expect(conflict5Get.data!.shots[0]!.upstreamText).toContain("急速横移");
    expect(conflict5Get.data!.shots[0]!.manualText).toContain("手工锁定第5步视频提示词");

    // 冲突状态下执行普通 step5/save 必须保留老 base 且维持 manual-upstream-changed 橙标
    const ordinarySave5 = await callApi<{ shot: { syncState: string; storedBaseSha256: string; manualText: string } }>(
      "POST",
      "/api/project/prompts/step5/save",
      {
        shotId: "shot-001",
        assembledPrompt: "手工锁定第5步视频提示词：二次微调但未审上游。",
        manualEdit: true,
      },
    );
    expect(ordinarySave5.ok).toBe(true);
    expect(ordinarySave5.data!.shot.storedBaseSha256).toBe(lockedBase);
    expect(ordinarySave5.data!.shot.syncState).toBe("manual-upstream-changed");

    // 冲突动作 1：acknowledge-upstream
    const ack5 = await callApi<{ shot: { syncState: string; manualText: string } }>(
      "POST",
      "/api/project/prompts/step5/resolve-conflict",
      { shotId: "shot-001", action: "acknowledge-upstream" },
    );
    expect(ack5.ok).toBe(true);
    expect(ack5.data!.shot.syncState).toBe("manual-locked");
    expect(ack5.data!.shot.manualText).toContain("二次微调但未审上游");

    // 再次触发冲突并验证 merge 与 reset-to-upstream
    writeFileSync(
      sbAbs,
      readFileSync(sbAbs, "utf8").replace("镜头急速横移，风声骤起", "镜头定格慢推，钟声回荡"),
      "utf8",
    );
    const merge5 = await callApi<{ shot: { syncState: string; manualText: string } }>(
      "POST",
      "/api/project/prompts/step5/resolve-conflict",
      { shotId: "shot-001", action: "merge", mergedPrompt: "合并第5步版：定格慢推融合回荡钟声。" },
    );
    expect(merge5.ok).toBe(true);
    expect(merge5.data!.shot.syncState).toBe("manual-locked");
    expect(merge5.data!.shot.manualText).toContain("合并第5步版");

    writeFileSync(
      sbAbs,
      readFileSync(sbAbs, "utf8").replace("镜头定格慢推，钟声回荡", "航拍全景：雨夜高架桥车灯流动"),
      "utf8",
    );
    const reset5 = await callApi<{ shot: { syncState: string; assembledPrompt: string }; snapshotRelPath: string }>(
      "POST",
      "/api/project/prompts/step5/resolve-conflict",
      { shotId: "shot-001", action: "reset-to-upstream" },
    );
    expect(reset5.ok).toBe(true);
    expect(reset5.data!.shot.syncState).toBe("auto");
    expect(reset5.data!.shot.assembledPrompt).toContain("雨夜高架桥车灯流动");
    expect(existsSync(path.join(fixture!.projectRoot, reset5.data!.snapshotRelPath))).toBe(true);
  });
});
