// E9 人工审核标记测试（真实夹具项目，零额度）：
// 1. 端点：标记「过」→ 素材记录落盘断言（审核态 + 哈希锚定）→ media-status / 资产清单即时反映；
// 2. 铁律：标记后人为改文件 → 四态回落「改过了需要重看」、media-status 待看、recheck 清单 media-changed；
// 3. D26「这张要重看」→ 存储未审并保留选用/hash，独立事实入 media-marked；「过」后脱离清单；
// 4. 坏入参：zod strict 拒绝、候选不存在、文件缺失、身份与镜头不匹配、未知镜头 → 结构化错误；
// 5. 方法白名单：/api/media/assets 只读、/api/media/review 只写；会话日志不扩合同（标记不入日志）。
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createRequestHandler, type AccessConfig } from "../src/service/main.js";
import { createProjectSession, type ProjectSession } from "../src/service/project/session.js";
import {
  mediaOutputDirectory,
  mediaRecordPath,
  parseMediaRecord,
  writeMediaRecord,
  type MediaRecord,
} from "ai-video-workflow/lib/media-records";
import { assembleContentTree } from "ai-video-workflow/lib/content-assemble";
import { createProject } from "ai-video-workflow/lib/init";

/* ---------------- 夹具与临时 server（与 E6 同模式） ---------------- */

const createdRoots: string[] = [];
const running: Array<{ server: Server; close(): Promise<void> }> = [];

afterAll(async () => {
  for (const item of running.splice(0)) await item.close();
  while (createdRoots.length > 0) {
    rmSync(createdRoots.pop() as string, { recursive: true, force: true });
  }
});

function sha256Of(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

function shotDocRel(shotNumber: string): string {
  return `03_分镜与镜头/场-001/镜头组-001/镜头-${shotNumber}/00_镜头-${shotNumber}.md`;
}

const SHOT_DOC_ANCHOR = "- 目标时长：10秒";

function seedShotDoc(projectRoot: string, shotNumber: string): void {
  const shotDir = path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", `镜头-${shotNumber}`);
  mkdirSync(shotDir, { recursive: true });
  writeFileSync(
    path.join(shotDir, `00_镜头-${shotNumber}.md`),
    ["# 镜头 " + shotNumber + "：E9 标记夹具镜头", "", "> 所属场与组：场-001 ｜ 镜头组-001", "", SHOT_DOC_ANCHOR, ""].join("\n"),
    "utf8",
  );
  writeFileSync(
    path.join(shotDir, "分镜-01.md"),
    [
      "# 分镜-01",
      "",
      "## 一、本段画面与动作",
      "",
      "- 景别与视角：近景，手持跟拍。",
      `- 画面与动作：镜头 ${shotNumber} 的夹具动作描述。`,
      "",
      "## 二、本段关键帧",
      "",
      "#### 关键帧 01",
      "",
      "- 对应分镜：分镜 1",
      `- 关键时刻：镜头 ${shotNumber} 的关键时刻描述。`,
      "",
      "```text",
      `Close-up shot: fixture keyframe ${shotNumber}, cinematic, photorealistic.`,
      "```",
      "",
      "## 三、视频提示词",
      "",
      "```text",
      `镜头${shotNumber}：夹具提示词，无配乐，无字幕。`,
      "```",
      "",
    ].join("\n"),
    "utf8",
  );
}

const KEYFRAME_FILE_NAME = "keyframe-01.png";

function keyframeContent(shotNumber: string, tag = "v1"): string {
  return `fixture-keyframe-bytes shot-${shotNumber} ${tag}`;
}

interface SeedKeyframeOptions {
  reviewStatus?: "unreviewed" | "accepted";
}

/** 种一条「选用 + 已下载」的关键帧媒体记录 + 对应 outputs 文件（缺省未审=派生「等你看」）。 */
async function seedKeyframe(
  projectRoot: string,
  shotNumber: string,
  options: SeedKeyframeOptions = {},
): Promise<string> {
  const identity = { category: "keyframe" as const, objectId: `镜头-${shotNumber}`, purpose: "关键帧-01" };
  const content = keyframeContent(shotNumber);
  const dirRel = mediaOutputDirectory(identity);
  mkdirSync(path.join(projectRoot, dirRel), { recursive: true });
  writeFileSync(path.join(projectRoot, dirRel, KEYFRAME_FILE_NAME), content, "utf8");
  const reviewStatus = options.reviewStatus ?? "unreviewed";
  const record: MediaRecord = {
    identity,
    displayName: `镜头 ${shotNumber} 关键帧`,
    source: "generated",
    currentSelection: KEYFRAME_FILE_NAME,
    candidates: [
      {
        version: 1,
        candidate: 1,
        fileName: KEYFRAME_FILE_NAME,
        platformStatus: "completed",
        downloadStatus: "downloaded",
        reviewStatus,
        selected: true,
        // 「已审可用」必须带当时的哈希锚；「未审」不带（与生成任务落盘口径一致）。
        ...(reviewStatus === "accepted" ? { sha256: sha256Of(content) } : {}),
        bytes: Buffer.byteLength(content),
      },
    ],
    createdAt: "2026-10-27T00:00:00.000Z",
    updatedAt: "2026-10-27T00:00:00.000Z",
  };
  return writeMediaRecord(projectRoot, record);
}

function keyframeIdentityKey(shotNumber: string): string {
  return `keyframe:shot-${shotNumber}/keyframe-01`;
}

interface SessionHandle {
  session: ProjectSession;
  base: string;
  token: string;
  projectRoot: string;
}

async function startSession(
  name: string,
  seed: (projectRoot: string) => Promise<void>,
): Promise<SessionHandle> {
  const tempRoot = mkdtempSync(path.join(tmpdir(), `e9-media-review-${name}-`));
  createdRoots.push(tempRoot);
  const projectRoot = await createProject({
    targetRoot: tempRoot,
    projectName: `${name}-fixture`,
    pack: "official-ai-video",
    ide: "codex",
    imagePlatform: "openai",
    videoPlatform: "seedance",
  });
  seedShotDoc(projectRoot, "001");
  seedShotDoc(projectRoot, "002");
  await seed(projectRoot);
  await assembleContentTree(projectRoot, { skipBackup: true });
  const session = createProjectSession();
  const config: AccessConfig = { token: `token-e9-${name}`, allowedOrigins: [] };
  const server = createServer(((req: unknown, res: unknown) => createRequestHandler(config, session)(req as never, res as never)) as never);
  const port = await new Promise<number>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve((server.address() as { port: number }).port));
  });
  const close = (): Promise<void> =>
    new Promise<void>((resolve) => {
      if (!server.listening) {
        resolve();
        return;
      }
      server.closeAllConnections();
      server.close(() => resolve());
    });
  running.push({ server, close });
  const base = `http://127.0.0.1:${port}`;
  const opened = await fetch(`${base}/api/project/open`, {
    method: "POST",
    headers: { authorization: `Bearer ${config.token}`, "content-type": "application/json" },
    body: JSON.stringify({ path: projectRoot }),
  });
  expect(opened.status).toBe(200);
  return { session, base, token: config.token, projectRoot };
}

function auth(handle: SessionHandle): Record<string, string> {
  return { authorization: `Bearer ${handle.token}`, "content-type": "application/json" };
}

async function getJson(handle: SessionHandle, pathName: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(`${handle.base}${pathName}`, { headers: auth(handle) });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

async function postJson(
  handle: SessionHandle,
  pathName: string,
  body: unknown,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(`${handle.base}${pathName}`, { method: "POST", headers: auth(handle), body: JSON.stringify(body) });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

/** 标记请求体（缺省标记 shot-001 的 v1c1 为「过」）。 */
function reviewBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    shotId: "shot-001",
    identityKey: keyframeIdentityKey("001"),
    version: 1,
    candidate: 1,
    decision: "accepted",
    ...overrides,
  };
}

interface AssetViewBody {
  identityKey: string;
  version: number;
  candidate: number;
  fileName: string;
  fileFound: boolean;
  humanState: string;
  humanStateLabel: string;
  reviewStatusLabel: string;
  selected: boolean;
}

function assetsOf(body: Record<string, unknown>): AssetViewBody[] {
  return ((body.data as { assets?: AssetViewBody[] }).assets ?? []) as AssetViewBody[];
}

interface RecheckBody {
  ok: boolean;
  data?: {
    shots: Array<{
      shotId: string;
      reasons: Array<{
        kind: string;
        candidates?: Array<{ identityKey: string; fileName: string; categoryLabel: string }>;
      }>;
    }>;
  };
}

async function getRecheck(handle: SessionHandle): Promise<RecheckBody> {
  return (await getJson(handle, "/api/project/recheck")).body as unknown as RecheckBody;
}

/* ---------------- 全链：标记 → 落盘 → 派生联动 → 清单 ---------------- */

describe("E9 人工审核标记 · 标记 → 落盘 → 派生联动 → 待重看清单", () => {
  let handle: SessionHandle;
  let recordPath001: string;
  let recordPath002: string;

  beforeAll(async () => {
    handle = await startSession("chain", async (projectRoot) => {
      recordPath001 = await seedKeyframe(projectRoot, "001");
      recordPath002 = await seedKeyframe(projectRoot, "002", { reviewStatus: "accepted" });
    });
  }, 60000);

  it("标记前：资产清单显示「等你看」，按钮数据齐备；文件读得到", async () => {
    const { body } = await getJson(handle, "/api/media/assets?shotId=shot-001");
    expect(body.ok).toBe(true);
    const assets = assetsOf(body);
    expect(assets).toHaveLength(1);
    expect(assets[0]).toMatchObject({
      identityKey: keyframeIdentityKey("001"),
      version: 1,
      candidate: 1,
      fileName: KEYFRAME_FILE_NAME,
      fileFound: true,
      humanState: "waiting",
      humanStateLabel: "等你看",
      reviewStatusLabel: "未审",
      selected: true,
    });
    const media = (body.data as { media: { totalAssets: number; readyAssets: number } }).media;
    expect(media.totalAssets).toBe(1);
    expect(media.readyAssets).toBe(0);
  });

  it("标记「这张过」：素材记录落盘（已审可用 + 哈希锚定当时文件内容），回执四态「你已接受」", async () => {
    const { status, body } = await postJson(handle, "/api/media/review", reviewBody());
    expect(status).toBe(200);
    expect(body.ok).toBe(true);
    const candidate = (body.data as { candidate: AssetViewBody }).candidate;
    expect(candidate.humanState).toBe("accepted");
    expect(candidate.humanStateLabel).toBe("你已接受");
    expect(candidate.reviewStatusLabel).toBe("已审可用");
    // 磁盘断言：真实素材记录文件的 frontmatter 已按 CLI 文件合同写回。
    const record = parseMediaRecord(readFileSync(recordPath001, "utf8"));
    expect(record).toBeDefined();
    const marked = record?.candidates.find((item) => item.version === 1 && item.candidate === 1);
    expect(marked?.reviewStatus).toBe("accepted");
    expect(marked?.sha256).toBe(sha256Of(keyframeContent("001")));
    // 回执的镜头汇总来自重建后的快照：该候选已脱离待看。
    const media = (body.data as { media: { totalAssets: number; readyAssets: number; pending: string[] } }).media;
    expect(media.readyAssets).toBe(1);
    expect(media.pending).toEqual([]);
  });

  it("media-status 即时反映（标记内已重建快照，不需要 refresh）：脱离待看清单", async () => {
    const { body } = await getJson(handle, "/api/project/media-status?shotId=shot-001");
    expect(body.ok).toBe(true);
    const data = body.data as { totalAssets: number; readyAssets: number; pending: string[] };
    expect(data.readyAssets).toBe(1);
    expect(data.pending).toEqual([]);
  });

  it("哈希锚定铁律：标记后人为改文件 → 四态回落「改过了需要重看」、media-status 回到待看、recheck 进列 media-changed", async () => {
    const identity = { category: "keyframe" as const, objectId: "镜头-001", purpose: "关键帧-01" };
    writeFileSync(
      path.join(handle.projectRoot, mediaOutputDirectory(identity), KEYFRAME_FILE_NAME),
      keyframeContent("001", "regenerated"),
      "utf8",
    );
    // recheck 清单是磁盘派生：无需 refresh 即可看到 media-changed。
    const recheck = await getRecheck(handle);
    const shot001 = recheck.data?.shots.find((shot) => shot.shotId === "shot-001");
    expect(shot001?.reasons.map((reason) => reason.kind)).toEqual(["media-changed"]);
    expect(shot001?.reasons[0]?.candidates).toEqual([
      { identityKey: "keyframe:shot-001/keyframe-01", fileName: KEYFRAME_FILE_NAME, categoryLabel: "关键帧" },
    ]);
    // media-status / 资产清单读快照：refresh 重建后回落「改过了需要重看」。
    const refreshed = await postJson(handle, "/api/project/refresh", {});
    expect(refreshed.body.ok).toBe(true);
    const media = await getJson(handle, "/api/project/media-status?shotId=shot-001");
    const data = media.body.data as { readyAssets: number; pending: string[] };
    expect(data.readyAssets).toBe(0);
    expect(data.pending).toHaveLength(1);
    const assets = assetsOf((await getJson(handle, "/api/media/assets?shotId=shot-001")).body);
    expect(assets[0]?.humanState).toBe("needs-recheck");
    expect(assets[0]?.humanStateLabel).toBe("改过了需要重看");
  });

  it("标记「这张要重看」：存储未审并保留原选用，recheck 清单进列（原因 media-marked）", async () => {
    const { body } = await postJson(handle, "/api/media/review", reviewBody({ decision: "needs-recheck" }));
    expect(body.ok).toBe(true);
    const candidate = (body.data as { candidate: AssetViewBody }).candidate;
    expect(candidate.humanState).toBe("needs-recheck");
    expect(candidate.humanStateLabel).toBe("需要重看");
    expect(candidate.reviewStatusLabel).toBe("待重看");
    const record = parseMediaRecord(readFileSync(recordPath001, "utf8"));
    const marked = record?.candidates.find((item) => item.version === 1 && item.candidate === 1);
    expect(marked?.reviewStatus).toBe("unreviewed");
    expect(marked?.selected).toBe(true);
    // 独立人工重看事实优先以 media-marked 展示，不与哈希漂移重复。
    const recheck = await getRecheck(handle);
    const shot001 = recheck.data?.shots.find((shot) => shot.shotId === "shot-001");
    expect(shot001?.reasons.map((reason) => reason.kind)).toEqual(["media-marked"]);
    expect(shot001?.reasons[0]?.candidates).toEqual([
      { identityKey: "keyframe:shot-001/keyframe-01", fileName: KEYFRAME_FILE_NAME, categoryLabel: "关键帧" },
    ]);
  });

  it("「这张过」使镜头脱离待重看清单：shot-002 改文件进列（media-changed）→ 重新标记过（锚新内容）→ 出列", async () => {
    const identity = { category: "keyframe" as const, objectId: "镜头-002", purpose: "关键帧-01" };
    // shot-002 种下时是「已审可用」+ 原内容哈希；改文件 → media-changed 进列。
    writeFileSync(
      path.join(handle.projectRoot, mediaOutputDirectory(identity), KEYFRAME_FILE_NAME),
      keyframeContent("002", "regenerated"),
      "utf8",
    );
    const before = await getRecheck(handle);
    expect(before.data?.shots.find((shot) => shot.shotId === "shot-002")?.reasons.map((reason) => reason.kind)).toEqual([
      "media-changed",
    ]);
    // 重新标记「过」：以当前（新）文件内容重新锚定 → 脱离清单。
    const marked = await postJson(handle, "/api/media/review", {
      shotId: "shot-002",
      identityKey: keyframeIdentityKey("002"),
      version: 1,
      candidate: 1,
      decision: "accepted",
      note: "重新生成后复看通过",
    });
    expect(marked.body.ok).toBe(true);
    const record = parseMediaRecord(readFileSync(recordPath002, "utf8"));
    const markedCandidate = record?.candidates.find((item) => item.version === 1 && item.candidate === 1);
    expect(markedCandidate?.sha256).toBe(sha256Of(keyframeContent("002", "regenerated")));
    expect(markedCandidate?.note).toBe("重新生成后复看通过");
    const after = await getRecheck(handle);
    expect(after.data?.shots.some((shot) => shot.shotId === "shot-002")).toBe(false);
    // shot-001 的人工标记仍在列，互不影响。
    expect(after.data?.shots.find((shot) => shot.shotId === "shot-001")?.reasons.map((reason) => reason.kind)).toEqual([
      "media-marked",
    ]);
  });

  it("会话日志不扩合同：标记动作不落 会话日志.jsonl（D21 分工）", () => {
    expect(existsSync(path.join(handle.projectRoot, ".avw", "session-events.jsonl"))).toBe(false);
  });
});

/* ---------------- 坏入参与边界 ---------------- */

describe("E9 人工审核标记 · 坏入参与边界", () => {
  let handle: SessionHandle;

  beforeAll(async () => {
    handle = await startSession("bad-input", async (projectRoot) => {
      await seedKeyframe(projectRoot, "001");
    });
  }, 60000);

  it("缺字段 / 多余字段 / 非法枚举 → 400 invalid-input（zod strict）", async () => {
    const missing = await postJson(handle, "/api/media/review", {
      shotId: "shot-001",
      version: 1,
      candidate: 1,
      decision: "accepted",
    });
    expect(missing.status).toBe(400);
    expect((missing.body as { error: { code: string } }).error.code).toBe("invalid-input");
    const extra = await postJson(handle, "/api/media/review", reviewBody({ rogue: true }));
    expect(extra.status).toBe(400);
    const badDecision = await postJson(handle, "/api/media/review", reviewBody({ decision: "maybe" }));
    expect(badDecision.status).toBe(400);
  });

  it("候选不存在（版本号没对上）→ candidate-not-found；素材记录不存在 → record-not-found", async () => {
    const noCandidate = await postJson(handle, "/api/media/review", reviewBody({ version: 9 }));
    expect(noCandidate.body).toMatchObject({ ok: false, error: { code: "candidate-not-found" } });
    const noRecord = await postJson(handle, "/api/media/review", reviewBody({ identityKey: "keyframe:shot-099/keyframe-01" }));
    expect(noRecord.body).toMatchObject({ ok: false, error: { code: "record-not-found" } });
  });

  it("身份键不归属该镜头 → identity-shot-mismatch；身份键无法解析 → invalid-identity", async () => {
    const mismatch = await postJson(handle, "/api/media/review", reviewBody({ shotId: "shot-002" }));
    expect(mismatch.body).toMatchObject({ ok: false, error: { code: "identity-shot-mismatch" } });
    const malformed = await postJson(handle, "/api/media/review", reviewBody({ identityKey: "不是身份键" }));
    expect(malformed.body).toMatchObject({ ok: false, error: { code: "invalid-identity" } });
  });

  it("文件缺失 → media-file-missing（无新媒体不标画面已通过）", async () => {
    const identity = { category: "keyframe" as const, objectId: "镜头-001", purpose: "关键帧-01" };
    // 本机怪癖（见 project-endpoints.test.ts 头注）：vitest 工作进程里 rmSync 会硬崩进程；
    // 用改名把文件挪走，对端点而言同样是「文件读不到」。
    renameSync(
      path.join(handle.projectRoot, mediaOutputDirectory(identity), KEYFRAME_FILE_NAME),
      path.join(handle.projectRoot, mediaOutputDirectory(identity), KEYFRAME_FILE_NAME + ".gone"),
    );
    const missing = await postJson(handle, "/api/media/review", reviewBody());
    expect(missing.body).toMatchObject({ ok: false, error: { code: "media-file-missing" } });
  });

  it("未知镜头的资产清单 → not_found；缺 shotId 查询参数 → 400；方法白名单（405）", async () => {
    const unknownShot = await getJson(handle, "/api/media/assets?shotId=shot-999");
    expect(unknownShot.body).toMatchObject({ ok: false, error: { code: "not_found" } });
    const noShotId = await getJson(handle, "/api/media/assets");
    expect(noShotId.status).toBe(400);
    const wrongMethodAssets = await postJson(handle, "/api/media/assets", {});
    expect(wrongMethodAssets.status).toBe(405);
    const wrongMethodReview = await getJson(handle, "/api/media/review");
    expect(wrongMethodReview.status).toBe(405);
  });
});
