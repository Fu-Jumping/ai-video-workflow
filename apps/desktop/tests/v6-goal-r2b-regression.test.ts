// AVW Desktop V6 Round 2 R2-B 综合自动化回归测试（0 外部网络调用 / 0 付费额度 / 临时目录隔离）。
// 覆盖：D1-01, D1-03, D1-04, D1-05, D2-03 + D3-11, D3-01, D3-02, D3-03, D3-04,
//      D3-06, D3-07, D3-08, D3-09, D3-10, D3-12, D3-13, D3-14。
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";

import { afterAll, describe, expect, it, vi } from "vitest";
import { assembleContentTree } from "ai-video-workflow/lib/content-assemble";
import { createProject } from "ai-video-workflow/lib/init";
import {
  describeMediaFile,
  mediaIdentityKey,
  mediaOutputDirectory,
  writeMediaRecord,
  type MediaIdentity,
} from "ai-video-workflow/lib/media-records";
import {
  detectUnpushedChanges,
  initOrReadReviewBaseline,
  pushReviewBatch,
} from "ai-video-workflow/lib/review-queue";

import {
  SERVICE_CHILD_READY,
  SERVICE_CHILD_SHUTDOWN,
} from "../electron/service-child-protocol.js";
import { startServiceChild, type ServiceChildHandle } from "../electron/service-supervisor.js";
import { runFfmpegMp4Pipeline } from "../src/service/export/ffmpeg-runner.js";
import { runExportPreflight } from "../src/service/export/preflight.js";
import { createDreaminaGenerationPlatform } from "../src/service/extensions/dreamina-platform.js";
import type { DreaminaCliExecutionResult, DreaminaCliRunner } from "../src/service/extensions/dreamina-cli-runner.js";
import { createRequestHandler, type AccessConfig } from "../src/service/main.js";
import { readCascadeImpacts, readShotOverrides, writeShotOverridesUnlocked } from "../src/service/project/cascade-engine.js";
import { applyMediaSelection } from "../src/service/project/media-select.js";
import { toggleMediaVariant, updateCandidateDefects } from "../src/service/project/media-review.js";
import { runAutoHealthCheck } from "../src/service/project/overview-aggregator.js";
import { updateProjectConfig } from "../src/service/project/project-config-service.js";
import {
  readStep4Workspace,
  readStep5Workspace,
  resolveStep4Conflict,
  resolveStep5Conflict,
  saveStep4Prompt,
  saveStep5Prompt,
} from "../src/service/project/prompt-workspace.js";
import {
  buildSequenceTableView,
  normalizeSequenceShotId,
  normalizeSequenceStoryboardId,
  sequenceFilePath,
  writeSequenceTable,
} from "../src/service/project/sequence-store.js";
import { createProjectSession, type ProjectSession } from "../src/service/project/session.js";
import { readSettingMediaChain, resolvePrimarySettingCandidate } from "../src/service/project/setting-media.js";
import {
  matchFormalReferences,
  referenceIdentityMatches,
  referencePurposeMatches,
} from "../src/service/project/storyboard-review.js";
import { updateShotSettingRef } from "../src/service/project/storyboard-write.js";
import { readBody, RequestAbortedError } from "../src/service/routes/types.js";
import { createSettingsRuntime } from "../src/service/settings/store.js";
import { runExport, type ExportDraftRequest } from "../src/service/tasks/export.js";
import { normalizeCatalogModelSettings, runGeneration } from "../src/service/tasks/generation.js";
import { TaskCancelledError } from "../src/service/tasks/health-check.js";
import { createLibTvGenerationPlatform } from "../src/service/tasks/libtv-platform.js";
import { createMockGenerationPlatform } from "../src/service/tasks/mock-platform.js";
import { normalizeLibTvModeType } from "../src/service/tasks/platform-types.js";

/** 纯 JS 递归清理函数，避开 Node 24 在 Windows 中文路径下 fs.rmSync 崩溃问题。 */
function removeDirRecursiveSync(targetPath: string): void {
  if (!existsSync(targetPath)) return;
  let stat;
  try {
    stat = lstatSync(targetPath);
  } catch {
    return;
  }
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    try {
      unlinkSync(targetPath);
    } catch {
      /* ignore */
    }
    return;
  }
  for (const entry of readdirSync(targetPath)) {
    removeDirRecursiveSync(path.join(targetPath, entry));
  }
  try {
    rmdirSync(targetPath);
  } catch {
    /* ignore */
  }
}

const tempRoots: string[] = [];
const activeServers: Array<{ close(): Promise<void> }> = [];
const activeSupervisors: ServiceChildHandle[] = [];

afterAll(async () => {
  for (const sup of activeSupervisors.splice(0)) {
    await sup.close().catch(() => undefined);
  }
  for (const srv of activeServers.splice(0)) {
    await srv.close().catch(() => undefined);
  }
  while (tempRoots.length > 0) {
    removeDirRecursiveSync(tempRoots.pop()!);
  }
});

/** 最小合法 1x1 PNG（可选附带合法尾部 tEXt 填充字节，便于构造 >1MB 有效 PNG 测试 D3-04）。 */
function makeValidPngBuffer(minBytes = 0): Buffer {
  const basePng = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2S8AAAAASUVORK5CYII=",
    "base64",
  );
  if (minBytes <= basePng.length) return basePng;
  const padLen = minBytes - basePng.length;
  // 在 IEND (最后 12 字节) 之前插入一个标准 tEXt chunk（PNG 解码器忽略，容器头完全有效）
  const head = basePng.subarray(0, basePng.length - 12);
  const iend = basePng.subarray(basePng.length - 12);
  const textPayload = Buffer.concat([Buffer.from("pad\0", "latin1"), Buffer.alloc(padLen, 0x41)]);
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(textPayload.length, 0);
  const typeBuf = Buffer.from("tEXt", "latin1");
  const crcBuf = Buffer.alloc(4); // 非严格 CRC 检测，仅需容器头与尺寸有效
  return Buffer.concat([head, lenBuf, typeBuf, textPayload, crcBuf, iend]);
}

function mp4Box(type: string, payload: Buffer): Buffer {
  const header = Buffer.alloc(8);
  header.writeUInt32BE(payload.length + 8, 0);
  header.write(type, 4, 4, "latin1");
  return Buffer.concat([header, payload]);
}

function makeMp4WithDuration(seconds: number): Buffer {
  const mvhdBody = Buffer.alloc(100);
  mvhdBody.writeUInt32BE(1000, 12);
  mvhdBody.writeUInt32BE(Math.round(seconds * 1000), 16);
  const hdlrBody = Buffer.alloc(24);
  hdlrBody.write("soun", 8, 4, "latin1");
  const mdia = mp4Box("mdia", mp4Box("hdlr", hdlrBody));
  const trak = mp4Box("trak", mdia);
  const moov = mp4Box("moov", Buffer.concat([mp4Box("mvhd", mvhdBody), trak]));
  const ftyp = mp4Box("ftyp", Buffer.from("isom\0\0\0\0isom", "latin1"));
  return Buffer.concat([ftyp, moov]);
}

async function createRichFixture(tag: string): Promise<string> {
  const rootParent = mkdtempSync(path.join(tmpdir(), `avw-r2b-${tag}-`));
  tempRoots.push(rootParent);
  const projectRoot = await createProject({
    targetRoot: rootParent,
    projectName: `r2b-${tag}`,
    pack: "official-ai-video",
    ide: "codex",
    imagePlatform: "openai",
    videoPlatform: "seedance",
  });
  const shotDir = path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "镜头-001");
  mkdirSync(shotDir, { recursive: true });
  writeFileSync(
    path.join(shotDir, "00_镜头-001.md"),
    [
      "# 镜头 001：测试开场",
      "",
      "> 所属场与组：场-001 ｜ 镜头组-001",
      "",
      "- 目标时长：5秒",
      "- 引言：雨夜老街开场慢推。",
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
      "- 景别与视角：中景。",
      "- 时长：5秒",
      "- 画面与动作：主角站在灯笼下回眸。",
      "",
      "## 二、本段关键帧",
      "",
      "#### 关键帧 01",
      "",
      "- 对应分镜：分镜 1",
      "- 关键时刻：灯笼光映亮侧脸。",
      "",
      "```text",
      "雨夜灯笼光下的古街中景，主角回眸。",
      "```",
      "",
      "## 三、视频提示词",
      "",
      "```text",
      "镜头1：主角在细雨中缓缓转身回眸，无配乐，无字幕。",
      "```",
      "",
    ].join("\n"),
    "utf8",
  );
  await assembleContentTree(projectRoot, { skipBackup: true });
  return projectRoot;
}

interface HttpHarness {
  base: string;
  token: string;
  session: ProjectSession;
  projectRoot: string;
  post(pathname: string, body?: unknown): Promise<{ status: number; json: Record<string, unknown> }>;
  put(pathname: string, body?: unknown): Promise<{ status: number; json: Record<string, unknown> }>;
  get(pathname: string): Promise<{ status: number; json: Record<string, unknown> }>;
}

async function startHttpSession(
  projectRoot: string,
  options: {
    session?: ProjectSession;
    token?: string;
  } = {},
): Promise<HttpHarness> {
  const session = options.session ?? createProjectSession();
  const token = options.token ?? "r2b-test-token";
  const config: AccessConfig = { token, allowedOrigins: [] };
  const handler = createRequestHandler(config, session);
  const server: Server = createServer((req, res) => handler(req, res));
  const port = await new Promise<number>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve((server.address() as { port: number }).port));
  });
  activeServers.push({
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  });
  const base = `http://127.0.0.1:${port}`;
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };

  const openRes = await fetch(`${base}/api/project/open`, {
    method: "POST",
    headers,
    body: JSON.stringify({ path: projectRoot }),
  });
  expect(openRes.status).toBe(200);

  return {
    base,
    token,
    session,
    projectRoot,
    async post(pathname, body) {
      const res = await fetch(`${base}${pathname}`, {
        method: "POST",
        headers,
        body: body === undefined ? "" : JSON.stringify(body),
      });
      return { status: res.status, json: (await res.json()) as Record<string, unknown> };
    },
    async put(pathname, body) {
      const res = await fetch(`${base}${pathname}`, {
        method: "PUT",
        headers,
        body: body === undefined ? "" : JSON.stringify(body),
      });
      return { status: res.status, json: (await res.json()) as Record<string, unknown> };
    },
    async get(pathname) {
      const res = await fetch(`${base}${pathname}`, { headers });
      return { status: res.status, json: (await res.json()) as Record<string, unknown> };
    },
  };
}

describe("AVW Desktop V6 Round 2 R2-B 回归矩阵", () => {
  it("D1-01 (P0): Step 4/5 持久化结构化字段到 shot-overrides.json，重载不回弹，reset-to-upstream 彻底清空", async () => {
    const projectRoot = await createRichFixture("d1-01");

    // Step 4: 修改 leadText 与 visualBody 并保存
    const saved4 = await saveStep4Prompt(projectRoot, {
      shotId: "shot-001",
      keyframeId: "keyframe-01",
      leadText: "主体严格参照{{Image 1}}（林渡定妆），冷暖光对比。",
      visualBody: "新版特写：灯笼倒影映在湿润石板路上，角色抬眼看向镜头。",
    });
    expect(saved4.keyframe.syncState).toBe("manual-locked");
    expect(saved4.keyframe.leadText).toBe("主体严格参照{{Image 1}}（林渡定妆），冷暖光对比。");
    expect(saved4.keyframe.visualBody).toBe("新版特写：灯笼倒影映在湿润石板路上，角色抬眼看向镜头。");

    // 校验磁盘 shot-overrides.json 已落盘且重载 readStep4Workspace 不回弹旧值
    const overridesAfter4 = await readShotOverrides(projectRoot);
    const kfOv = overridesAfter4.shots["shot-001"]?.keyframes?.find((k) => k.id === "keyframe-01");
    expect(kfOv?.leadText).toBe("主体严格参照{{Image 1}}（林渡定妆），冷暖光对比。");
    expect(kfOv?.visualBody).toBe("新版特写：灯笼倒影映在湿润石板路上，角色抬眼看向镜头。");

    const reloaded4 = await readStep4Workspace(projectRoot);
    const reloadedKf = reloaded4.shots[0]!.keyframes[0]!;
    expect(reloadedKf.leadText).toBe("主体严格参照{{Image 1}}（林渡定妆），冷暖光对比。");
    expect(reloadedKf.visualBody).toBe("新版特写：灯笼倒影映在湿润石板路上，角色抬眼看向镜头。");

    // 重置为上游自动态时一并清空结构化覆盖字段
    const reset4 = await resolveStep4Conflict(projectRoot, {
      shotId: "shot-001",
      keyframeId: "keyframe-01",
      action: "reset-to-upstream",
    });
    expect(reset4.keyframe.syncState).toBe("auto");
    expect(reset4.keyframe.visualBody).toContain("雨夜灯笼光下的古街中景");
    const overridesAfterReset4 = await readShotOverrides(projectRoot);
    const kfOvReset = overridesAfterReset4.shots["shot-001"]?.keyframes?.find((k) => k.id === "keyframe-01");
    expect(kfOvReset?.leadText).toBeUndefined();
    expect(kfOvReset?.visualBody).toBeUndefined();

    // Step 5: 修改 leadBinding / overviewTask / segmentLines 并保存
    const saved5 = await saveStep5Prompt(projectRoot, {
      shotId: "shot-001",
      leadBinding: "自定义参考绑定：首尾帧衔接自然。",
      overviewTask: "自定义镜头总述：缓慢推进至人物眼神。",
      segmentLines: ["镜头1：自定义动作行——细雨落下，主角转头微笑。"],
    });
    expect(saved5.shot.syncState).toBe("manual-locked");
    expect(saved5.shot.leadBinding).toBe("自定义参考绑定：首尾帧衔接自然。");
    expect(saved5.shot.overviewTask).toBe("自定义镜头总述：缓慢推进至人物眼神。");
    expect(saved5.shot.segments[0]?.rawText).toBe("镜头1：自定义动作行——细雨落下，主角转头微笑。");

    const reloaded5 = await readStep5Workspace(projectRoot);
    const reloadedShot5 = reloaded5.shots[0]!;
    expect(reloadedShot5.leadBinding).toBe("自定义参考绑定：首尾帧衔接自然。");
    expect(reloadedShot5.overviewTask).toBe("自定义镜头总述：缓慢推进至人物眼神。");
    expect(reloadedShot5.segments[0]?.rawText).toBe("镜头1：自定义动作行——细雨落下，主角转头微笑。");

    const reset5 = await resolveStep5Conflict(projectRoot, {
      shotId: "shot-001",
      action: "reset-to-upstream",
    });
    expect(reset5.shot.syncState).toBe("auto");
    expect(reset5.shot.segments[0]?.rawText).not.toContain("自定义动作行");
    const overridesAfterReset5 = await readShotOverrides(projectRoot);
    expect(overridesAfterReset5.shots["shot-001"]?.video?.leadBinding).toBeUndefined();
    expect(overridesAfterReset5.shots["shot-001"]?.video?.overviewTask).toBeUndefined();
    expect(overridesAfterReset5.shots["shot-001"]?.video?.segmentLines).toBeUndefined();
  });

  it("D1-03 (P0): sequence.json 中文编号（镜头-001 / 分镜-01）统一规范化，静图与导出预检均正常通过", async () => {
    const projectRoot = await createRichFixture("d1-03");
    expect(normalizeSequenceShotId("镜头-001")).toBe("shot-001");
    expect(normalizeSequenceShotId("镜头-7a")).toBe("shot-007a");
    expect(normalizeSequenceStoryboardId("分镜-01")).toBe("storyboard-01");
    expect(normalizeSequenceStoryboardId("分镜 2")).toBe("storyboard-02");

    // 写入合法关键帧静图与视频素材记录
    const kfIdentity: MediaIdentity = { category: "keyframe", objectId: "镜头-001", purpose: "关键帧-01" };
    const kfDir = path.join(projectRoot, mediaOutputDirectory(kfIdentity));
    mkdirSync(kfDir, { recursive: true });
    const kfFile = "镜头-001_关键帧-01_v001_c01.png";
    writeFileSync(path.join(kfDir, kfFile), makeValidPngBuffer());
    const kfDesc = (await describeMediaFile(path.join(kfDir, kfFile)))!;
    await writeMediaRecord(projectRoot, {
      identity: kfIdentity,
      displayName: "镜头-001·关键帧-01",
      source: "generated",
      currentSelection: kfFile,
      candidates: [
        {
          version: 1,
          candidate: 1,
          fileName: kfFile,
          platformStatus: "completed",
          downloadStatus: "downloaded",
          reviewStatus: "accepted",
          selected: true,
          bytes: kfDesc.bytes,
          sha256: kfDesc.sha256,
        },
      ],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    // 手动写入含中文编号的 .avw/sequence.json
    const seqPath = sequenceFilePath(projectRoot);
    mkdirSync(path.dirname(seqPath), { recursive: true });
    writeFileSync(
      seqPath,
      JSON.stringify(
        {
          schemaVersion: 2,
          updatedAt: new Date().toISOString(),
          usages: [
            {
              order: 1,
              usageId: "u-cn-001",
              shotId: "镜头-001",
              storyboardIds: ["分镜-01"],
              clipType: "intentional_still",
              trimStartSeconds: 0,
              trimEndSeconds: 3,
            },
          ],
          subtitles: [],
          audioTracksExtension: { tracks: [] },
        },
        null,
        2,
      ),
      "utf8",
    );

    const viewRes = await buildSequenceTableView(projectRoot);
    expect(viewRes.ok).toBe(true);
    if (!viewRes.ok) return;
    expect(viewRes.view.usages).toHaveLength(1);
    expect(viewRes.view.usages[0]!.shotId).toBe("shot-001");
    expect(viewRes.view.usages[0]!.storyboardIds).toEqual(["storyboard-01"]);
    expect(viewRes.view.usages[0]!.shotExists).toBe(true);
    expect(viewRes.view.usages[0]!.storyboardNames.length).toBeGreaterThan(0);
    expect(viewRes.view.usages[0]!.stillImage.status).toBe("available");

    const preflight = await runExportPreflight(projectRoot, {
      routes: ["cross-platform"],
      skipFfmpegBinaryCheck: true,
    });
    expect(preflight.canProceed).toBe(true);
    expect(preflight.blockers).toHaveLength(0);

    // 通过 writeSequenceTable 传中文编号写入后，磁盘统一规范输出 shot-001 / storyboard-01
    const writeRes = await writeSequenceTable(projectRoot, {
      usages: [
        {
          usageId: "u-cn-002",
          shotId: "镜头-001",
          storyboardIds: ["分镜-01"],
          clipType: "intentional_still",
          trimStartSeconds: 0,
          trimEndSeconds: 3,
        },
      ],
      subtitles: [],
      audioTracksExtension: { tracks: [] },
    });
    expect(writeRes.ok).toBe(true);
    const persistedJson = JSON.parse(readFileSync(seqPath, "utf8")) as {
      usages: Array<{ shotId: string; storyboardIds: string[] }>;
    };
    expect(persistedJson.usages[0]!.shotId).toBe("shot-001");
    expect(persistedJson.usages[0]!.storyboardIds).toEqual(["storyboard-01"]);
  });

  it("D1-04 (P1): 多视角包角色基底在 Step 2 正常解析为主选且可被子状态继承", async () => {
    const projectRoot = await createRichFixture("d1-04");
    const charId = "chr-111122223333444455556666";
    const stateId = "sta-aaaa22223333444455556666";
    const baseIdentity: MediaIdentity = { category: "character", objectId: charId, purpose: "foundation" };
    const outDir = path.join(projectRoot, mediaOutputDirectory(baseIdentity));
    mkdirSync(outDir, { recursive: true });
    const f1 = `${charId}_foundation_v001_c01.png`;
    const f2 = `${charId}_foundation_v001_c02.png`;
    writeFileSync(path.join(outDir, f1), makeValidPngBuffer());
    writeFileSync(path.join(outDir, f2), makeValidPngBuffer());
    const d1 = (await describeMediaFile(path.join(outDir, f1)))!;
    const d2 = (await describeMediaFile(path.join(outDir, f2)))!;

    const multiViewRecord = {
      identity: baseIdentity,
      displayName: "林渡 · 三视图",
      source: "generated" as const,
      currentSelection: "已启用 2 张视角图（多视角包）",
      active_variants: [
        { fileName: f1, subtag: "正面", enabled: false, status: "unreviewed" as const },
        { fileName: f2, subtag: "背面", enabled: true, status: "accepted" as const },
      ],
      candidates: [
        {
          version: 1,
          candidate: 1,
          fileName: f1,
          platformStatus: "completed" as const,
          downloadStatus: "downloaded" as const,
          reviewStatus: "unreviewed" as const,
          selected: false,
          bytes: d1.bytes,
          sha256: d1.sha256,
        },
        {
          version: 1,
          candidate: 2,
          fileName: f2,
          platformStatus: "completed" as const,
          downloadStatus: "downloaded" as const,
          reviewStatus: "accepted" as const,
          selected: false,
          bytes: d2.bytes,
          sha256: d2.sha256,
        },
      ],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    expect(resolvePrimarySettingCandidate(multiViewRecord)?.fileName).toBe(f2);
    await writeMediaRecord(projectRoot, multiViewRecord);

    const foundationChain = await readSettingMediaChain(projectRoot, { kind: "foundation", stableId: charId });
    expect(foundationChain.ok).toBe(true);
    if (foundationChain.ok) {
      expect(foundationChain.own?.selected?.fileName).toBe(f2);
      expect(foundationChain.own?.selected?.readable).toBe(true);
    }

    const stateChain = await readSettingMediaChain(projectRoot, {
      kind: "state",
      stableId: stateId,
      baseStableId: charId,
    });
    expect(stateChain.ok).toBe(true);
    if (stateChain.ok) {
      expect(stateChain.blocker).toBeNull();
      expect(stateChain.base?.fileName).toBe(f2);
    }

    // 审计回归：三条分支遇到 reviewStatus === "rejected" 均绝不返回该候选，并在 currentSelection 指向 rejected 时自动回退或返回 undefined
    // 1) currentSelection 指向已拒用候选，应跳过并回退到有效的 active_variants 候选 f2
    expect(
      resolvePrimarySettingCandidate({
        ...multiViewRecord,
        currentSelection: f1,
        candidates: [
          { ...multiViewRecord.candidates[0]!, reviewStatus: "rejected", selected: true },
          multiViewRecord.candidates[1]!,
        ],
      })?.fileName,
    ).toBe(f2);

    // 2) currentSelection 指向已拒用候选且无其他有效候选时，应回退为 undefined
    expect(
      resolvePrimarySettingCandidate({
        ...multiViewRecord,
        currentSelection: f1,
        active_variants: [],
        candidates: [{ ...multiViewRecord.candidates[0]!, reviewStatus: "rejected", selected: true }],
      }),
    ).toBeUndefined();

    // 3) active_variants 命中的候选若被标为 rejected，跳过并回退到未拒用的 selected 候选；若无则 undefined
    expect(
      resolvePrimarySettingCandidate({
        ...multiViewRecord,
        currentSelection: "已启用 1 张视角图（多视角包）",
        active_variants: [{ fileName: f2, subtag: "背面", enabled: true, status: "accepted" }],
        candidates: [
          { ...multiViewRecord.candidates[0]!, reviewStatus: "accepted", selected: true },
          { ...multiViewRecord.candidates[1]!, reviewStatus: "rejected", selected: false },
        ],
      })?.fileName,
    ).toBe(f1);

    // 4) selected 分支若被标为 rejected，绝不返回该候选
    expect(
      resolvePrimarySettingCandidate({
        ...multiViewRecord,
        currentSelection: undefined,
        active_variants: [],
        candidates: [
          { ...multiViewRecord.candidates[0]!, reviewStatus: "rejected", selected: true },
          { ...multiViewRecord.candidates[1]!, reviewStatus: "rejected", selected: false },
        ],
      }),
    ).toBeUndefined();
  });

  it("D1-05 (P1): Step 3 设定胶囊识别 foundation/scene-foundation 用途与带分隔符后缀名称", () => {
    expect(referencePurposeMatches({ kind: "character-triview" }, "foundation")).toBe(true);
    expect(referencePurposeMatches({ kind: "character-triview" }, "character-triview")).toBe(true);
    expect(referencePurposeMatches({ kind: "character-triview" }, "三视图")).toBe(true);
    expect(referencePurposeMatches({ kind: "character-triview" }, "scene-foundation")).toBe(false);
    expect(referencePurposeMatches({ kind: "character-triview" }, "state")).toBe(false);

    expect(referencePurposeMatches({ kind: "scene-image" }, "scene-foundation")).toBe(true);
    expect(referencePurposeMatches({ kind: "scene-image" }, "scene-image")).toBe(true);
    expect(referencePurposeMatches({ kind: "scene-image" }, "场景图")).toBe(true);
    expect(referencePurposeMatches({ kind: "scene-image" }, "foundation")).toBe(false);

    expect(
      referenceIdentityMatches(
        { name: "林渡", kind: "character-triview" },
        { displayName: "林渡 · 三视图", category: "character" },
      ),
    ).toBe(true);
    expect(
      referenceIdentityMatches(
        { name: "云上早市", kind: "scene-image" },
        { displayName: "云上早市 — 场景图", category: "scene" },
      ),
    ).toBe(true);

    const matched = matchFormalReferences(
      [
        { token: "@林渡三视图", name: "林渡", kind: "character-triview" },
        { token: "@云上早市场景图", name: "云上早市", kind: "scene-image" },
      ],
      [
        { identityKey: "character:chr-1/foundation", displayName: "林渡 · 三视图", category: "character", purpose: "foundation" },
        { identityKey: "scene:scn-1/scene-foundation", displayName: "云上早市 · 场景图", category: "scene", purpose: "scene-foundation" },
      ],
    );
    expect(matched.byToken.get("@林渡三视图")).toBe("character:chr-1/foundation");
    expect(matched.byToken.get("@云上早市场景图")).toBe("scene:scn-1/scene-foundation");
  });

  it("D3-01 (P1): /api/review/external/dismiss 支持只读拦截、部分归档与非法入参校验", async () => {
    const projectRoot = await createRichFixture("d3-01");
    const coreAbs = path.join(projectRoot, "01_概念策划", "故事内核.md");
    const loglineAbs = path.join(projectRoot, "01_概念策划", "剧情大纲.md");
    writeFileSync(coreAbs, "# 故事内核\n\n初始版。\n", "utf8");
    writeFileSync(loglineAbs, "# 剧情大纲\n\n初始大纲。\n", "utf8");
    await initOrReadReviewBaseline(projectRoot, { force: true });
    writeFileSync(coreAbs, "# 故事内核\n\n外改 1。\n", "utf8");
    writeFileSync(loglineAbs, "# 剧情大纲\n\n外改 2。\n", "utf8");
    const pushed = await pushReviewBatch({ projectRoot, title: "多文件批次", summary: "两份修改" });

    const settings = createSettingsRuntime();
    await settings.save({ writeMode: "readonly" });
    const session = createProjectSession({ settings });
    const h = await startHttpSession(projectRoot, { session });

    // readonly 模式必须拦截
    const roRes = await h.post("/api/review/external/dismiss", { batchId: pushed.batch.batchId });
    expect(roRes.json).toMatchObject({ ok: false, error: { code: "write-mode-readonly" } });

    // 切回审批模式，校验空 relPaths 返回 400
    await settings.save({ writeMode: "approval" });
    const badRes = await h.post("/api/review/external/dismiss", {
      batchId: pushed.batch.batchId,
      relPaths: [],
    });
    expect(badRes.status).toBe(400);

    // 单文件归档 -> batchResolved 为 false，随后整批归档剩余 -> batchResolved 为 true
    const partialRes = await h.post("/api/review/external/dismiss", {
      batchId: pushed.batch.batchId,
      relPaths: ["01_概念策划/故事内核.md"],
      reason: "暂存外部草稿",
    });
    expect(partialRes.status).toBe(200);
    expect(partialRes.json).toMatchObject({
      ok: true,
      data: {
        batchId: pushed.batch.batchId,
        dismissedRelPaths: ["01_概念策划/故事内核.md"],
        batchResolved: false,
      },
    });
    const restRes = await h.post("/api/review/external/dismiss", {
      batchId: pushed.batch.batchId,
    });
    expect(restRes.status).toBe(200);
    expect(restRes.json).toMatchObject({
      ok: true,
      data: {
        batchId: pushed.batch.batchId,
        dismissedRelPaths: ["01_概念策划/剧情大纲.md"],
        batchResolved: true,
      },
    });
  });

  it("D2-03 + D3-11 (P1): 桌面 7 处写入/重拼路径全部同步审阅基线不产生假 __unpushed__，adopt 触发重拼/刷新/暂停任务", async () => {
    const projectRoot = await createRichFixture("d2-03");
    // 先准备角色设定文档（02_世界设定/角色/林渡/00_林渡.md），使 generation-config 与 adopt 有合法目标
    const charId = "chr-a1b2c3d4e5f60718293a4b5c";
    const charDocAbs = path.join(projectRoot, "02_世界设定", "角色", "林渡", "00_林渡.md");
    mkdirSync(path.dirname(charDocAbs), { recursive: true });
    writeFileSync(
      charDocAbs,
      ["# 林渡", `- ID：${charId}`, "- 核心身份：主角", ""].join("\n"),
      "utf8",
    );
    await assembleContentTree(projectRoot, { skipBackup: true });
    await initOrReadReviewBaseline(projectRoot, { force: true });
    expect(await detectUnpushedChanges(projectRoot)).toBeNull();

    const h = await startHttpSession(projectRoot);

    // 1. PUT /api/project/generation-config
    const genCfgRes = await h.put("/api/project/generation-config", {
      targetId: `foundation:${charId}`,
      model: "lib-image-2.6-s",
    });
    expect(genCfgRes.status).toBe(200);
    expect(genCfgRes.json.ok).toBe(true);
    expect(await detectUnpushedChanges(projectRoot)).toBeNull();

    // 2. POST /api/project/setting-media/adopt + 验证调用 pauseStaleBatchTasks
    const pauseSpy = vi.spyOn(h.session.tasks!, "pauseStaleBatchTasks");
    const adoptRes = await h.post("/api/project/setting-media/adopt", {
      kind: "foundation",
      stableId: charId,
      bytesBase64: makeValidPngBuffer().toString("base64"),
      fileName: "hero-ref.png",
    });
    expect(adoptRes.status).toBe(200);
    expect(adoptRes.json.ok).toBe(true);
    expect(pauseSpy).toHaveBeenCalledTimes(1);
    expect(await detectUnpushedChanges(projectRoot)).toBeNull();

    // 3. media-review (toggleMediaVariant & updateCandidateDefects) & 4. media-select (applyMediaSelection)
    const identityKey = mediaIdentityKey({ category: "character", objectId: charId, purpose: "foundation" });
    const adoptedFile = ((adoptRes.json.data as { brief: { selected: { fileName: string } } }).brief.selected.fileName);
    const toggleRes = await toggleMediaVariant(projectRoot, {
      identityKey,
      fileName: adoptedFile,
      enabled: true,
      subtag: "正面",
    });
    expect(toggleRes.ok).toBe(true);
    expect(await detectUnpushedChanges(projectRoot)).toBeNull();

    const defectsRes = await updateCandidateDefects(projectRoot, {
      identityKey,
      version: 1,
      candidate: 1,
      knownDefects: ["衣领偏暗"],
    });
    expect(defectsRes.ok).toBe(true);
    expect(await detectUnpushedChanges(projectRoot)).toBeNull();

    const selRes = await applyMediaSelection(projectRoot, {
      settingId: charId,
      identityKey,
      version: 1,
      candidate: 1,
    });
    expect(selRes.ok).toBe(true);
    expect(await detectUnpushedChanges(projectRoot)).toBeNull();

    // 5. POST /api/media/ingest (files mode)
    const extPng = path.join(tempRoots[tempRoots.length - 1]!, "ext-ingest.png");
    writeFileSync(extPng, makeValidPngBuffer());
    const ingestRes = await h.post("/api/media/ingest", {
      mode: "files",
      targets: ["shot-001/keyframe-01"],
      files: [extPng],
    });
    expect(ingestRes.status).toBe(200);
    expect(ingestRes.json.ok).toBe(true);
    expect(await detectUnpushedChanges(projectRoot)).toBeNull();

    // 6. tasks/generation.ts runGeneration
    const genRes = await runGeneration({
      projectRoot,
      taskId: "t-r2b-sync",
      request: {
        authorized: true,
        authorizedBy: "tester",
        category: "keyframe",
        objectId: "镜头-001",
        purpose: "关键帧-01",
        prompt: "雨夜灯笼中景",
        scenario: "success",
      },
      platform: createMockGenerationPlatform(),
      signal: new AbortController().signal,
      onStageUpdate: async () => undefined,
      pollIntervalMs: 5,
    });
    expect(genRes.ok).toBe(true);
    expect(await detectUnpushedChanges(projectRoot)).toBeNull();

    // 7. overview-aggregator.ts runAutoHealthCheck（删除索引文件制造安全自动补齐场景）
    const indexOverviewAbs = path.join(projectRoot, "03_分镜与镜头", "场-001", "00_场-001总览.md");
    if (existsSync(indexOverviewAbs)) {
      unlinkSync(indexOverviewAbs);
      await initOrReadReviewBaseline(projectRoot, { force: true });
    }
    const healthRes = await runAutoHealthCheck(h.session);
    expect(healthRes.ok).toBe(true);
    expect(await detectUnpushedChanges(projectRoot)).toBeNull();
  });

  it("D3-02 (P1): 同名双实体解绑不破坏另一实体 Markdown，覆盖道具图/风格图/参考图且绑定不误跳过", async () => {
    const projectRoot = await createRichFixture("d3-02");
    const chrA = "chr-aaaaaaaaaaaaaaaaaaaaaaaa";
    const chrB = "chr-bbbbbbbbbbbbbbbbbbbbbbbb";
    const propId = "prop-cccccccccccccccccccccccc";
    const styId = "sty-dddddddddddddddddddddddd";

    const settingsDir = path.join(projectRoot, "02_世界设定");
    const chrADir = path.join(settingsDir, "角色", "小兰_幼年");
    const chrBDir = path.join(settingsDir, "角色", "小兰_成年");
    const propDir = path.join(settingsDir, "道具", "秘宝");
    const styDir = path.join(settingsDir, "风格", "胶片");
    mkdirSync(chrADir, { recursive: true });
    mkdirSync(chrBDir, { recursive: true });
    mkdirSync(propDir, { recursive: true });
    mkdirSync(styDir, { recursive: true });
    writeFileSync(
      path.join(chrADir, "00_小兰_幼年.md"),
      ["# 小兰", `- ID：${chrA}`, "- 核心身份：幼年小兰", ""].join("\n"),
      "utf8",
    );
    writeFileSync(
      path.join(chrBDir, "00_小兰_成年.md"),
      ["# 小兰", `- ID：${chrB}`, "- 核心身份：成年小兰", ""].join("\n"),
      "utf8",
    );
    writeFileSync(
      path.join(propDir, "00_秘宝.md"),
      ["# 秘宝", `- ID：${propId}`, "- 用途：关键道具", ""].join("\n"),
      "utf8",
    );
    writeFileSync(
      path.join(styDir, "00_胶片.md"),
      ["# 胶片", `- ID：${styId}`, "- 视觉倾向：胶片质感", ""].join("\n"),
      "utf8",
    );

    const segAbs = path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "镜头-001", "分镜-01.md");
    writeFileSync(
      segAbs,
      [
        "# 分镜-01",
        "",
        "## 一、本段画面与动作",
        "",
        "- 景别与视角：近景。",
        "- 时长：5秒",
        `- 画面与动作：[@小兰三视图](ref:${chrB}) 手持 @秘宝道具图 在 @胶片风格图 氛围下行走。`,
        "",
        "## 二、本段关键帧",
        "",
        "#### 关键帧 01",
        "",
        "- 对应分镜：分镜 1",
        "- 关键时刻：特写。",
        "",
        "```text",
        "近景画面。",
        "```",
        "",
        "## 三、视频提示词",
        "",
        "```text",
        "镜头1：行走，无配乐，无字幕。",
        "```",
        "",
      ].join("\n"),
      "utf8",
    );
    await assembleContentTree(projectRoot, { skipBackup: true });

    const session = createProjectSession();
    await session.openProject(projectRoot);
    const snapshot = session.dataSource!.snapshot;

    // 1. 正文只有同名不同 ID 的 [@小兰三视图](ref:chrB)：绑定 chrA 不得误判 alreadyBound
    const bindA = await updateShotSettingRef(projectRoot, snapshot, {
      shotId: "shot-001",
      action: "bind",
      entityId: chrA,
      segmentRelPath: "03_分镜与镜头/场-001/镜头组-001/镜头-001/分镜-01.md",
    });
    expect(bindA.updatedFiles.length).toBeGreaterThan(0);
    const afterBindA = readFileSync(segAbs, "utf8");
    expect(afterBindA).toContain(`(ref:${chrA})`);
    expect(afterBindA).toContain(`[@小兰三视图](ref:${chrB})`);

    // 2. 解绑 chrA 时绝不破坏 [@小兰三视图](ref:chrB) 为 [](ref:chrB)
    await updateShotSettingRef(projectRoot, snapshot, {
      shotId: "shot-001",
      action: "unbind",
      entityId: chrA,
    });
    const afterUnbindA = readFileSync(segAbs, "utf8");
    expect(afterUnbindA).not.toContain(`(ref:${chrA})`);
    expect(afterUnbindA).toContain(`[@小兰三视图](ref:${chrB})`);
    expect(afterUnbindA).not.toContain(`[](ref:${chrB})`);

    // 3. 解绑传统 @秘宝道具图 与 @胶片风格图
    await updateShotSettingRef(projectRoot, snapshot, {
      shotId: "shot-001",
      action: "unbind",
      entityId: propId,
    });
    await updateShotSettingRef(projectRoot, snapshot, {
      shotId: "shot-001",
      action: "unbind",
      entityId: styId,
    });
    const afterLegacyUnbind = readFileSync(segAbs, "utf8");
    expect(afterLegacyUnbind).not.toContain("@秘宝道具图");
    expect(afterLegacyUnbind).not.toContain("@胶片风格图");
  });

  it("D3-03 (P1): Dreamina↔LibTV 模式枚举统一映射，buildNormalizedParams 与 LibTV 下单体均使用规范 modeType", async () => {
    expect(normalizeLibTvModeType("t2i")).toBe("text2image");
    expect(normalizeLibTvModeType("i2i")).toBe("image2image");
    expect(normalizeLibTvModeType("t2v")).toBe("text2video");
    expect(normalizeLibTvModeType("first_last_frame")).toBe("frames2video");
    expect(normalizeLibTvModeType("m2v")).toBe("mixed2video");
    expect(normalizeLibTvModeType("frames2video")).toBe("frames2video");

    const normImg = normalizeCatalogModelSettings({
      category: "keyframe",
      model: "lib-image-2.6-s",
      modeType: "t2i",
      refCount: 0,
      aspect: "16:9",
    });
    expect(normImg.modeType).toBe("text2image");

    const normVid = normalizeCatalogModelSettings({
      category: "video",
      model: "star-video2.5",
      modeType: "m2v",
      refCount: 1,
      duration: "5",
    });
    expect(normVid.modeType).toBe("mixed2video");

    const capturedBodies: Array<Record<string, unknown>> = [];
    const fakeFetch: typeof fetch = async (_url, init) => {
      if (init?.body && typeof init.body === "string") {
        capturedBodies.push(JSON.parse(init.body) as Record<string, unknown>);
      }
      return new Response(JSON.stringify({ code: 0, data: { taskId: "libtv-task-d303" } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const platform = createLibTvGenerationPlatform({
      getConfig: () => ({
        activePlatform: "libtv",
        accountBaseUrl: "https://libtv.example.invalid",
        canvasBaseUrl: "https://libtv.example.invalid",
        canvasId: "canvas-test",
        allowInsecureLocalHttp: false,
      }),
      getCredentials: () => ({
        platform: "libtv",
        credentials: { usertoken: "ut-test", useruuid: "uu-test", webid: "web-test", activeAccountId: 1 },
        error: null,
      }),
      fetchImpl: fakeFetch,
    });

    const submitted = await platform.submit({
      category: "video",
      objectId: "shot-001",
      purpose: "视频",
      prompt: "古街雨夜慢推",
      model: "star-video2.5",
      modeType: "first_last_frame",
      duration: "5",
      aspect: "16:9",
    });
    expect(submitted.platformTaskId).toBe("libtv-task-d303");
    expect(capturedBodies).toHaveLength(1);
    const params = capturedBodies[0]!.params as { modeType?: string };
    expect(params.modeType).toBe("frames2video");
  });

  it("D3-04 (P1): 4 个 Base64 图片上传/裁切端点支持 >1MB（1.5MB PNG）载荷不再 413", async () => {
    const projectRoot = await createRichFixture("d3-04");
    const charId = "chr-999988887777666655554444";
    const h = await startHttpSession(projectRoot);
    const bigPngBase64 = makeValidPngBuffer(1_150_000).toString("base64"); // ~1.53 MB JSON body (>1MB)

    // 1. /api/project/setting-media/adopt
    const adoptRes = await h.post("/api/project/setting-media/adopt", {
      kind: "foundation",
      stableId: charId,
      bytesBase64: bigPngBase64,
      fileName: "big-hero.png",
    });
    expect(adoptRes.status).toBe(200);
    expect(adoptRes.json.ok).toBe(true);

    // 2. /api/project/references/import
    const importRes = await h.post("/api/project/references/import", {
      bytesBase64: bigPngBase64,
      fileName: "big-ref.png",
      origin: "external",
    });
    expect(importRes.status).toBe(200);
    expect(importRes.json.ok).toBe(true);
    const refId = (importRes.json.data as { item: { id: string } }).item.id;

    // 3. /api/project/references/:id/crop
    const cropRes = await h.post(`/api/project/references/${encodeURIComponent(refId)}/crop`, {
      rect: { x: 0, y: 0, width: 1, height: 1 },
      croppedPngBase64: bigPngBase64,
    });
    expect(cropRes.status).toBe(200);
    expect(cropRes.json.ok).toBe(true);

    // 4. /api/project/references/:id/relink
    const relinkRes = await h.post(`/api/project/references/${encodeURIComponent(refId)}/relink`, {
      bytesBase64: bigPngBase64,
      fileName: "big-relink.png",
    });
    expect(relinkRes.status).toBe(200);
    expect(relinkRes.json.ok).toBe(true);
  });

  it("D3-06 (P1): 取消 FFmpeg 导出不回退 libopenh264 二次运行，且 runExport 抛出 TaskCancelledError", async () => {
    const projectRoot = await createRichFixture("d3-06");
    // 准备一个合法视频候选与顺序表
    const vidIdentity: MediaIdentity = { category: "video", objectId: "镜头-001", purpose: "视频" };
    const vidDir = path.join(projectRoot, mediaOutputDirectory(vidIdentity));
    mkdirSync(vidDir, { recursive: true });
    const vidFile = "镜头-001_v001_c01.mp4";
    writeFileSync(path.join(vidDir, vidFile), makeMp4WithDuration(4));
    const vidDesc = (await describeMediaFile(path.join(vidDir, vidFile)))!;
    await writeMediaRecord(projectRoot, {
      identity: vidIdentity,
      displayName: "镜头-001·视频",
      source: "generated",
      currentSelection: vidFile,
      candidates: [
        {
          version: 1,
          candidate: 1,
          fileName: vidFile,
          platformStatus: "completed",
          downloadStatus: "downloaded",
          reviewStatus: "accepted",
          selected: true,
          bytes: vidDesc.bytes,
          sha256: vidDesc.sha256,
        },
      ],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    const seqRes = await writeSequenceTable(projectRoot, {
      usages: [
        {
          usageId: "u-vid-1",
          shotId: "shot-001",
          storyboardIds: ["storyboard-01"],
          clipType: "video",
          trimStartSeconds: 0,
          trimEndSeconds: 4,
        },
      ],
      subtitles: [],
      audioTracksExtension: { tracks: [] },
    });
    expect(seqRes.ok).toBe(true);
    if (!seqRes.ok) return;

    // 1. 直接验证 runFfmpegMp4Pipeline 在首轮被取消后绝不二次触发 libopenh264
    const ctrl1 = new AbortController();
    const seenCodecs: string[] = [];
    const stagingDir = mkdtempSync(path.join(tmpdir(), "avw-r2b-ff-"));
    tempRoots.push(stagingDir);
    const pipeRes = await runFfmpegMp4Pipeline({
      ffmpegPath: "ffmpeg-stub",
      stagingDir,
      clips: [
        {
          order: 1,
          usageId: "u-vid-1",
          shotId: "shot-001",
          shotKey: "镜头-001",
          storyboardNames: ["分镜-01"],
          clipType: "video",
          fitMode: "contain",
          segmentDirName: "01_shot",
          timelineClipName: "01_shot",
          sourceDurationSeconds: 4,
          trimStartSeconds: 0,
          trimEndSeconds: 4,
          effectiveSeconds: 4,
          startSeconds: 0,
          endSeconds: 4,
          stagedMediaAbsolutePath: path.join(vidDir, vidFile),
          packageMediaRelativePath: "./01_shot/v.mp4",
          fileName: vidFile,
          audioEnabled: true,
          audioVolume: 1,
          hasAudioStream: true,
          missing: false,
        },
      ],
      aspectRatio: "16:9",
      fps: 24,
      assPath: null,
      signal: ctrl1.signal,
      executor: async (_bin, args) => {
        const cvIdx = args.indexOf("-c:v");
        seenCodecs.push(cvIdx >= 0 ? args[cvIdx + 1]! : "unknown");
        ctrl1.abort();
        return { ok: false, stderr: "killed by abort", exitCode: 1 };
      },
    });
    expect(pipeRes.ok).toBe(false);
    expect(seenCodecs).toEqual(["h264_mf"]);

    // 2. 验证 runExport 抛出 TaskCancelledError（非 export-ffmpeg-failed）
    const ctrl2 = new AbortController();
    const exportCodecs: string[] = [];
    await expect(
      runExport({
        projectRoot,
        input: {
          sequenceFingerprint: seqRes.view.sequenceFingerprint!,
          routes: ["ffmpeg-mp4"],
        },
        skipFfmpegBinaryCheck: true,
        signal: ctrl2.signal,
        onStageUpdate: async () => undefined,
        draftGenerator: async () => ({ generated: false, degraded: true, reason: "skip" }),
        ffmpegExecutor: async (_bin, args) => {
          const cvIdx = args.indexOf("-c:v");
          exportCodecs.push(cvIdx >= 0 ? args[cvIdx + 1]! : "unknown");
          ctrl2.abort();
          return { ok: false, stderr: "aborted", exitCode: 1 };
        },
      }),
    ).rejects.toBeInstanceOf(TaskCancelledError);
    expect(exportCodecs).toEqual(["h264_mf"]);
  });

  it("D3-07 (P1): 剪映草稿存在前置静图时按视频片段新时间轴重新投影字幕并记录跳过说明", async () => {
    const projectRoot = await createRichFixture("d3-07");
    // 写入关键帧静图与视频素材
    const kfIdentity: MediaIdentity = { category: "keyframe", objectId: "镜头-001", purpose: "关键帧-01" };
    const kfDir = path.join(projectRoot, mediaOutputDirectory(kfIdentity));
    mkdirSync(kfDir, { recursive: true });
    const kfFile = "镜头-001_关键帧-01_v001_c01.png";
    writeFileSync(path.join(kfDir, kfFile), makeValidPngBuffer());
    const kfDesc = (await describeMediaFile(path.join(kfDir, kfFile)))!;
    await writeMediaRecord(projectRoot, {
      identity: kfIdentity,
      displayName: "镜头-001·关键帧-01",
      source: "generated",
      currentSelection: kfFile,
      candidates: [
        {
          version: 1,
          candidate: 1,
          fileName: kfFile,
          platformStatus: "completed",
          downloadStatus: "downloaded",
          reviewStatus: "accepted",
          selected: true,
          bytes: kfDesc.bytes,
          sha256: kfDesc.sha256,
        },
      ],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    const vidIdentity: MediaIdentity = { category: "video", objectId: "镜头-001", purpose: "视频" };
    const vidDir = path.join(projectRoot, mediaOutputDirectory(vidIdentity));
    mkdirSync(vidDir, { recursive: true });
    const vidFile = "镜头-001_v001_c01.mp4";
    writeFileSync(path.join(vidDir, vidFile), makeMp4WithDuration(5));
    const vidDesc = (await describeMediaFile(path.join(vidDir, vidFile)))!;
    await writeMediaRecord(projectRoot, {
      identity: vidIdentity,
      displayName: "镜头-001·视频",
      source: "generated",
      currentSelection: vidFile,
      candidates: [
        {
          version: 1,
          candidate: 1,
          fileName: vidFile,
          platformStatus: "completed",
          downloadStatus: "downloaded",
          reviewStatus: "accepted",
          selected: true,
          bytes: vidDesc.bytes,
          sha256: vidDesc.sha256,
        },
      ],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    // 前置 3s 刻意静图（带字幕 S1）+ 紧随其后 5s 视频段（带字幕 S2，段内 0.5-2.5s）
    const seqRes = await writeSequenceTable(projectRoot, {
      usages: [
        {
          usageId: "u-still-1",
          shotId: "shot-001",
          storyboardIds: ["storyboard-01"],
          clipType: "intentional_still",
          trimStartSeconds: 0,
          trimEndSeconds: 3,
        },
        {
          usageId: "u-vid-2",
          shotId: "shot-001",
          storyboardIds: ["storyboard-01"],
          clipType: "video",
          trimStartSeconds: 0,
          trimEndSeconds: 5,
        },
      ],
      subtitles: [
        {
          id: "sub-still",
          primaryText: "静图字幕 S1",
          secondaryText: "",
          speaker: "",
          anchorUsageId: "u-still-1",
          offsetStart: 0.5,
          offsetEnd: 2.0,
          absStart: null,
          absEnd: null,
        },
        {
          id: "sub-vid",
          primaryText: "视频字幕 S2",
          secondaryText: "Video sub S2",
          speaker: "林渡",
          anchorUsageId: "u-vid-2",
          offsetStart: 0.5,
          offsetEnd: 2.5,
          absStart: null,
          absEnd: null,
        },
      ],
      audioTracksExtension: { tracks: [] },
    });
    expect(seqRes.ok).toBe(true);
    if (!seqRes.ok) return;

    let capturedDraftReq: ExportDraftRequest | null = null;
    const exportRes = await runExport({
      projectRoot,
      input: {
        sequenceFingerprint: seqRes.view.sequenceFingerprint!,
        routes: ["cross-platform", "jianying-draft"],
      },
      skipFfmpegBinaryCheck: true,
      signal: new AbortController().signal,
      onStageUpdate: async () => undefined,
      draftGenerator: async (req) => {
        capturedDraftReq = req;
        return {
          generated: true,
          draftDir: path.join(projectRoot, "fake-draft"),
          draftName: req.draftName,
          draftId: "D-1",
          timelineId: "T-1",
          warnings: req.skippedSubtitleNotes,
        };
      },
    });
    expect(exportRes.ok).toBe(true);
    expect(capturedDraftReq).not.toBeNull();
    // 剪映草稿只含 u-vid-2（起点 0s），其字幕 S2 必须投影到 0.5s–2.5s（不再错位到 3.5s–5.5s）
    expect(capturedDraftReq!.segments).toHaveLength(1);
    expect(capturedDraftReq!.segments[0]!.segment.targetStartMicros).toBe(0);
    expect(capturedDraftReq!.subtitles).toHaveLength(1);
    expect(capturedDraftReq!.subtitles![0]!.id).toBe("sub-vid");
    expect(capturedDraftReq!.subtitles![0]!.startSeconds).toBe(0.5);
    expect(capturedDraftReq!.subtitles![0]!.endSeconds).toBe(2.5);
    expect(capturedDraftReq!.skippedSubtitleNotes?.length).toBeGreaterThan(0);
    if (exportRes.ok && exportRes.data.jianying.generated) {
      expect(exportRes.data.jianying.warnings?.some((w) => w.includes("跳过 1 条"))).toBe(true);
    }
  });

  it("D3-08 & D3-09 & D3-14 (P1/P2): Dreamina auth/wait 只读拦截、报价预检失败不死锁、封面专生拒绝降级 Mock", async () => {
    const projectRoot = await createRichFixture("d3-08-09-14");
    // 为 shot-001 写一张未审核关键帧，用于触发 Step 4 keyframe-review-required 前置门禁
    const kfIdentity: MediaIdentity = { category: "keyframe", objectId: "镜头-001", purpose: "关键帧-01" };
    const kfDir = path.join(projectRoot, mediaOutputDirectory(kfIdentity));
    mkdirSync(kfDir, { recursive: true });
    const kfFile = "镜头-001_关键帧-01_v001_c01.png";
    writeFileSync(path.join(kfDir, kfFile), makeValidPngBuffer());
    const kfDesc = (await describeMediaFile(path.join(kfDir, kfFile)))!;
    await writeMediaRecord(projectRoot, {
      identity: kfIdentity,
      displayName: "镜头-001·关键帧-01",
      source: "generated",
      currentSelection: kfFile,
      candidates: [
        {
          version: 1,
          candidate: 1,
          fileName: kfFile,
          platformStatus: "completed",
          downloadStatus: "downloaded",
          reviewStatus: "unreviewed",
          selected: true,
          bytes: kfDesc.bytes,
          sha256: kfDesc.sha256,
        },
      ],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    const okResult = <T = Record<string, unknown>>(data: T): DreaminaCliExecutionResult<T> => ({
      ok: true,
      exitCode: 0,
      exitKind: "ok",
      envelope: { ok: true, data },
      data,
      diagnostics: [],
      timedOut: false,
    });
    const waitLoginSpy = vi.fn(async () => okResult({ status: "logged_in", account: { nickname: "test" } }));
    const confirmSpy = vi.fn(async () => okResult({ creditToken: "tok-123" }));
    const runSpy = vi.fn(async () => okResult({ submitId: "sub-123", status: "succeeded", artifacts: [] }));
    let draftSeq = 0;

    const fakeRunner: DreaminaCliRunner = {
      resolveExecutable: () => ({
        ok: true,
        command: "dreamina-canvas",
        prefixArgs: [],
        displayPath: "dreamina-canvas",
        source: "path",
      }),
      runRaw: async <T = Record<string, unknown>>() => okResult({} as T),
      version: async () => okResult({ version: "1.5.4" }),
      authAccount: async () => okResult({ authenticated: true, account: { nickname: "tester" } }),
      authLogin: async () => okResult({ status: "logged_in" }),
      authWait: waitLoginSpy,
      canvasCurrent: async () => okResult({ projectId: "canvas-1", title: "测试画布" }),
      canvasList: async () => okResult({ items: [{ projectId: "canvas-1", title: "测试画布" }] }),
      canvasCreate: async () => okResult({ projectId: "canvas-1", title: "测试画布" }),
      modelList: async () => okResult({ items: [] }),
      resourceUpload: async () => okResult({ resourceId: "res-1" }),
      nodeCreateImport: async () => okResult({ nodeId: "imp-1" }),
      nodeCreateDraft: async () => okResult({ nodeId: `draft-${++draftSeq}` }),
      nodeQuote: async () => okResult({ estimatedCredits: 10, minimumCreditCeiling: 10, requiresConfirmation: true }),
      nodeConfirm: confirmSpy,
      nodeRun: runSpy,
      operationStatus: async () => okResult({ status: "succeeded", artifacts: [] }),
      resourceDownload: async () => okResult({}),
    };

    const settings = createSettingsRuntime();
    await settings.save({
      writeMode: "readonly",
      generationExtension: { enabled: false, provider: "dreamina" },
    });
    const dreaminaPlatform = createDreaminaGenerationPlatform({ runner: fakeRunner });
    const session = createProjectSession({ settings, dreaminaPlatform });
    const h = await startHttpSession(projectRoot, { session });

    // D3-08 (1): 扩展关闭时优先返回 generation-extension-disabled
    const disabledWait = await h.post("/api/extensions/generation/dreamina/auth/wait", { deviceCode: "dev-1" });
    expect(disabledWait.json).toMatchObject({ ok: false, error: { code: "generation-extension-disabled" } });

    // D3-08 (2): 启用扩展且处于 readonly 时返回 write-mode-readonly 且绝不调用 authWait
    await settings.save({
      writeMode: "readonly",
      generationExtension: { enabled: true, provider: "dreamina" },
    });
    const readonlyWait = await h.post("/api/extensions/generation/dreamina/auth/wait", { deviceCode: "dev-1" });
    expect(readonlyWait.json).toMatchObject({ ok: false, error: { code: "write-mode-readonly" } });
    expect(waitLoginSpy).not.toHaveBeenCalled();

    // D3-14: 启用即梦后，/api/publish/cover/generate 必须拒绝降级为 mock
    await settings.save({ writeMode: "approval" });
    const coverRes = await h.post("/api/publish/cover/generate", { orientation: "16:9" });
    expect(coverRes.status).toBe(200);
    expect(coverRes.json).toMatchObject({ ok: false, error: { code: "cover-dreamina-quote-required" } });

    // D3-09: 获取即梦报价 -> 首次派发因 keyframe-review-required 在入队前被拒绝 -> 报价锁被安全释放 ->
    // 带 skipKeyframeGate=true 重试同一 quoteId 成功入队 -> 再次重放同一 quoteId 仍被 409 拦截！
    const quoteRes = await h.post("/api/extensions/generation/quote", {
      modality: "video",
      category: "video",
      objectId: "shot-001",
      purpose: "视频",
      prompt: "古街雨夜慢推",
      modelKey: "seedance_2.5",
      modeType: "t2v",
      duration: "5",
      aspect: "16:9",
      count: 1,
    });
    expect(quoteRes.status).toBe(200);
    expect(quoteRes.json.ok).toBe(true);
    const qData = quoteRes.json.data as {
      quoteId: string;
      draftNodeId: string;
      canvasId: string;
      minimumCreditCeiling: number;
    };
    expect(qData.quoteId).toBeTruthy();

    const baseDispatch = {
      modality: "video",
      category: "video",
      objectId: "shot-001",
      purpose: "视频",
      prompt: "古街雨夜慢推",
      modelKey: "seedance_2.5",
      modeType: "t2v",
      duration: "5",
      aspect: "16:9",
      count: 1,
      authorized: true,
      authorizedBy: "导演",
      quoteId: qData.quoteId,
      draftNodeId: qData.draftNodeId,
      canvasId: qData.canvasId,
      approvedCreditCeiling: qData.minimumCreditCeiling,
    };

    const blockedDispatch = await h.post("/api/extensions/generation/dispatch", baseDispatch);
    expect(blockedDispatch.status).toBe(200);
    expect(blockedDispatch.json).toMatchObject({
      ok: true,
      data: { accepted: false, code: "keyframe-review-required" },
    });
    expect(confirmSpy).not.toHaveBeenCalled();

    // 勾选 skipKeyframeGate=true 用同一报价单重试 -> 成功入队，不被 409 死锁
    const retryDispatch = await h.post("/api/extensions/generation/dispatch", {
      ...baseDispatch,
      skipKeyframeGate: true,
    });
    expect(retryDispatch.status).toBe(200);
    expect(retryDispatch.json).toMatchObject({
      ok: true,
      data: { accepted: true },
    });

    // 入队成功后再次重放同一报价单 -> 仍严格返 409 dreamina-quote-already-consumed
    const replayDispatch = await h.post("/api/extensions/generation/dispatch", {
      ...baseDispatch,
      skipKeyframeGate: true,
    });
    expect(replayDispatch.status).toBe(409);
    expect(replayDispatch.json).toMatchObject({
      ok: false,
      error: { code: "dreamina-quote-already-consumed" },
    });
    await h.session.tasks?.whenSettled();
  });

  it("D3-10 (P1): readBody 检测断连立即 reject，客户端中断 PUT /api/settings 不卡死后续设置写入队列", async () => {
    // 1. 直接单元测试 readBody 对已销毁 / 中途 aborted 的请求立即 reject RequestAbortedError
    const fakeDestroyed = Object.assign(new EventEmitter(), {
      aborted: false,
      destroyed: true,
      readableEnded: false,
      complete: false,
    }) as unknown as IncomingMessage;
    await expect(readBody(fakeDestroyed)).rejects.toBeInstanceOf(RequestAbortedError);

    const fakeAborted = Object.assign(new EventEmitter(), {
      aborted: false,
      destroyed: false,
      readableEnded: false,
      complete: false,
    }) as unknown as IncomingMessage;
    const reading = readBody(fakeAborted);
    fakeAborted.emit("aborted");
    await expect(reading).rejects.toBeInstanceOf(RequestAbortedError);

    // 2. 真实 HTTP 服务器上发送一条半截 JSON 并立刻强制断开的 PUT /api/settings，紧接着发送正常 PUT /api/settings
    const projectRoot = await createRichFixture("d3-10");
    const h = await startHttpSession(projectRoot);
    const port = Number(new URL(h.base).port);

    await new Promise<void>((resolve) => {
      const sock = createConnection({ host: "127.0.0.1", port }, () => {
        // 声明 Content-Length: 200 但只发 10 字节后直接销毁连接，模拟客户端中途断连
        sock.write(
          `PUT /api/settings HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: Bearer ${h.token}\r\nContent-Type: application/json\r\nContent-Length: 200\r\n\r\n{"writeMod`,
        );
        setTimeout(() => {
          sock.destroy();
          resolve();
        }, 30);
      });
      sock.on("error", () => resolve());
    });

    // 后续正常 PUT /api/settings 必须在短时间内完成，绝不被断连请求死锁
    const nextWrite = await Promise.race([
      h.put("/api/settings", { writeMode: "direct" }),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("settings-queue-deadlocked")), 3000)),
    ]);
    expect(nextWrite.status).toBe(200);
    expect(nextWrite.json.ok).toBe(true);
  });

  it("D3-12 (P2): overwriteCustomizedShots=true 清理单镜覆盖时即便全片默认未变也触发联动影响记录", async () => {
    const projectRoot = await createRichFixture("d3-12");
    await writeShotOverridesUnlocked(projectRoot, {
      version: 1,
      updatedAt: new Date().toISOString(),
      shots: {
        "shot-001": {
          keyframes: [
            {
              id: "keyframe-01",
              no: "01",
              segmentNumber: 1,
              moment: "关键时刻",
              model: "gpt-image-1",
            },
          ],
          video: {
            model: "kling-2.1",
          },
        },
      },
    });
    expect((await readCascadeImpacts(projectRoot)).size).toBe(0);

    // 不改变全片默认模型，仅勾选 overwriteCustomizedShots + overwriteScope: "models"
    await updateProjectConfig(projectRoot, {
      overwriteCustomizedShots: true,
      overwriteScope: "models",
    });

    const impacts = await readCascadeImpacts(projectRoot);
    expect(impacts.get("shot-001")?.length ?? 0).toBeGreaterThan(0);
    expect(impacts.get("shot-001")?.some((entry) => entry.changeKind === "global-config")).toBe(true);
  });

  it("D3-13 (P2): service-supervisor 子进程探针期间退出立即早退，并发 restart() 串行合并而不抛并发错误", async () => {
    const supDir = mkdtempSync(path.join(tmpdir(), "avw-r2b-sup-"));
    tempRoots.push(supDir);

    // 1. 回报一个无人监听的端口后立刻退出的子进程：probeHealthUntilReady 应在 3s 内早退而非耗尽 12s 超时
    const crashAfterReadyScript = path.join(supDir, "crash-after-ready.mjs");
    writeFileSync(
      crashAfterReadyScript,
      `
process.send && process.send({ type: ${JSON.stringify(SERVICE_CHILD_READY)}, port: 1, tokenSource: "internal" });
setTimeout(() => process.exit(42), 50);
`,
      "utf8",
    );
    const t0 = Date.now();
    await expect(
      startServiceChild({ childScript: crashAfterReadyScript, readyTimeoutMs: 12_000 }),
    ).rejects.toThrow(/探针完成前退出|就绪前退出/);
    expect(Date.now() - t0).toBeLessThan(4_000);

    // 2. 正常假子进程并发触发两次 restart() -> 串行合并，绝不抛「请勿并发启动」
    const okChildScript = path.join(supDir, "ok-child.mjs");
    writeFileSync(
      okChildScript,
      `
import { createServer } from "node:http";
const server = createServer((_req, res) => {
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.end(JSON.stringify({ ok: true, service: "avw-desktop" }));
});
server.listen(0, "127.0.0.1", () => {
  const port = server.address().port;
  process.send && process.send({ type: ${JSON.stringify(SERVICE_CHILD_READY)}, port, tokenSource: "internal" });
});
process.on("message", (msg) => {
  if (msg && msg.type === ${JSON.stringify(SERVICE_CHILD_SHUTDOWN)}) process.exit(0);
});
process.on("disconnect", () => process.exit(0));
`,
      "utf8",
    );
    const handle = await startServiceChild({ childScript: okChildScript, readyTimeoutMs: 8_000 });
    activeSupervisors.push(handle);
    const firstPid = handle.child?.pid;
    await Promise.all([handle.restart(), handle.restart()]);
    expect(handle.running).toBe(true);
    expect(handle.child?.pid).not.toBe(firstPid);
  });
});
