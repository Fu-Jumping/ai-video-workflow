// E6 重看清单测试（真实夹具项目，零额度）：
// 1. 写入回执 impact：受影响镜头 = 提案 shotIds ∪ 路径映射，逐项断言；逐镜头媒体指纹落位；
// 2. GET /api/project/recheck：文字已改条目（提案号 + 时间）逐项断言；纯派生零写入；
// 3. 铁律：文字写入后无新媒体 → 镜头在列（不因四态 accepted 而放过）；素材记录零写回；
// 4. 媒体维度：接受过的关键帧文件被改动 → media-changed 入列、文字条目按指纹漂移让位；
//    恢复原字节 → 指纹回归，文字条目回到在列（哈希派生可逆）。
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createRequestHandler, type AccessConfig } from "../src/service/main.js";
import { createProjectSession, type ProjectSession } from "../src/service/project/session.js";
import { createFileProposalStore, type ProposalDraftInput } from "../src/service/persist/proposal-store.js";
import { AVW_PROPOSALS_PENDING_REL_DIR } from "../src/service/persist/avw-paths.js";
import {
  mediaOutputDirectory,
  writeMediaRecord,
  type MediaRecord,
} from "ai-video-workflow/lib/media-records";
import { assembleContentTree } from "ai-video-workflow/lib/content-assemble";
import { createProject } from "ai-video-workflow/lib/init";

/* ---------------- 夹具与临时 server ---------------- */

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
  return `内容/场-001/镜头组-001/镜头-${shotNumber}/00_镜头-${shotNumber}.md`;
}

const SHOT_DOC_ANCHOR = "- 目标时长：10秒";
const SHOT_DOC_NEW_TEXT = "- 目标时长：6秒";

function seedShotDoc(projectRoot: string, shotNumber: string): void {
  const shotDir = path.join(projectRoot, "内容", "场-001", "镜头组-001", `镜头-${shotNumber}`);
  mkdirSync(shotDir, { recursive: true });
  writeFileSync(
    path.join(shotDir, `00_镜头-${shotNumber}.md`),
    [
      "# 镜头 " + shotNumber + "：E6 重看夹具镜头",
      "",
      "> 所属场与组：场-001 ｜ 镜头组-001",
      "",
      SHOT_DOC_ANCHOR,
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

/** 种一条「已审可用」的关键帧媒体记录 + 对应 outputs 文件（媒体维度的哈希派生夹具）。 */
async function seedAcceptedKeyframe(projectRoot: string, shotNumber: string): Promise<string> {
  const identity = { category: "keyframe" as const, objectId: `镜头-${shotNumber}`, purpose: "关键帧-01" };
  const content = keyframeContent(shotNumber);
  const dirRel = mediaOutputDirectory(identity);
  mkdirSync(path.join(projectRoot, dirRel), { recursive: true });
  writeFileSync(path.join(projectRoot, dirRel, KEYFRAME_FILE_NAME), content, "utf8");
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
        reviewStatus: "accepted",
        selected: true,
        sha256: sha256Of(content),
        bytes: Buffer.byteLength(content),
      },
    ],
    createdAt: "2026-10-27T00:00:00.000Z",
    updatedAt: "2026-10-27T00:00:00.000Z",
  };
  return writeMediaRecord(projectRoot, record);
}

interface SessionHandle {
  session: ProjectSession;
  base: string;
  token: string;
  projectRoot: string;
}

async function startSession(name: string, shotNumbers: readonly string[]): Promise<SessionHandle> {
  const tempRoot = mkdtempSync(path.join(tmpdir(), `e6-recheck-${name}-`));
  createdRoots.push(tempRoot);
  const projectRoot = await createProject({
    targetRoot: tempRoot,
    projectName: `${name}-fixture`,
    pack: "official-ai-video",
    ide: "codex",
    imagePlatform: "openai",
    videoPlatform: "seedance",
  });
  for (const shotNumber of shotNumbers) seedShotDoc(projectRoot, shotNumber);
  await assembleContentTree(projectRoot, { skipBackup: true });
  const session = createProjectSession();
  const config: AccessConfig = { token: `token-e6-recheck-${name}`, allowedOrigins: [] };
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

async function getJson(handle: SessionHandle, pathName: string): Promise<Record<string, unknown>> {
  const response = await fetch(`${handle.base}${pathName}`, { headers: auth(handle) });
  return (await response.json()) as Record<string, unknown>;
}

async function postJson(handle: SessionHandle, pathName: string, body: unknown): Promise<Record<string, unknown>> {
  const response = await fetch(`${handle.base}${pathName}`, {
    method: "POST",
    headers: auth(handle),
    body: JSON.stringify(body),
  });
  return (await response.json()) as Record<string, unknown>;
}

async function postEmpty(handle: SessionHandle, pathName: string): Promise<Record<string, unknown>> {
  const response = await fetch(`${handle.base}${pathName}`, { method: "POST", headers: auth(handle), body: "{}" });
  return (await response.json()) as Record<string, unknown>;
}

/** 经文件仓种一条覆盖两个镜头的双目标提案（基线取磁盘现状）。 */
async function seedTwoShotProposal(handle: SessionHandle): Promise<string> {
  const store = createFileProposalStore(handle.projectRoot, { now: () => new Date("2026-10-27T09:00:00Z") });
  const draft: ProposalDraftInput = {
    origin: { userMessage: "压时长", agentRestatement: "10 秒改 6 秒" },
    targets: (["001", "002"] as const).map((shotNumber) => ({
      relPath: shotDocRel(shotNumber),
      anchor: { oldText: SHOT_DOC_ANCHOR },
      newText: SHOT_DOC_NEW_TEXT,
      reason: "E6 重看夹具修订",
      baselineSha256: sha256Of(readFileSync(path.join(handle.projectRoot, shotDocRel(shotNumber)), "utf8")),
    })),
    shotIds: ["shot-001", "shot-002"],
    requirements: { original: ["开场拖"], newGoal: "10 秒内进入正题", candidateKeeps: [], conflicts: [] },
  };
  return (await store.save(draft)).id;
}

interface RecheckBody {
  ok: boolean;
  error?: { code: string; message?: string };
  data?: {
    derivedAt: string;
    shots: Array<{
      shotId: string;
      displayName?: string;
      reasons: Array<{
        kind: string;
        proposalId?: string;
        writtenAt?: string;
        label?: string;
        candidates?: Array<{ identityKey: string; fileName: string; categoryLabel: string }>;
      }>;
    }>;
  };
}

async function getRecheck(handle: SessionHandle): Promise<RecheckBody> {
  return (await getJson(handle, "/api/project/recheck")) as unknown as RecheckBody;
}

function reasonKinds(entry: NonNullable<RecheckBody["data"]>["shots"][number] | undefined): string[] {
  return (entry?.reasons ?? []).map((reason) => reason.kind);
}

/* ---------------- 全链：写入 → impact → 清单 → 铁律 → 媒体维度 ---------------- */

describe("E6 重看清单 · 写入 → impact → 端点清单 → 铁律 → 媒体维度", () => {
  let handle: SessionHandle;
  let proposalId: string;
  let shot001RecordPath: string;
  let shot001RecordBytesBefore: string;

  beforeAll(async () => {
    handle = await startSession("chain", ["001", "002"]);
    shot001RecordPath = await seedAcceptedKeyframe(handle.projectRoot, "001");
    await seedAcceptedKeyframe(handle.projectRoot, "002");
    shot001RecordBytesBefore = readFileSync(shot001RecordPath, "utf8");
    proposalId = await seedTwoShotProposal(handle);
  }, 60000);

  it("写入前：清单为空（纯派生，没有写入事实与媒体漂移就没有条目）", async () => {
    const body = await getRecheck(handle);
    expect(body.ok).toBe(true);
    expect(body.data?.shots).toEqual([]);
  });

  it("确认 → 应用：回执 impact 逐项断言（受影响镜头 ∪ 路径映射 + 逐镜头指纹）", async () => {
    const confirmed = await postJson(handle, `/api/proposals/${proposalId}/confirm`, {
      confirmedRelPaths: [shotDocRel("001"), shotDocRel("002")],
    });
    expect(confirmed.ok).toBe(true);
    const applied = await postEmpty(handle, `/api/proposals/${proposalId}/apply`);
    expect(applied.ok).toBe(true);
    const writeResult = (applied.data as { writeResult: Record<string, unknown> }).writeResult;
    expect(writeResult.status).toBe("written");
    const impact = writeResult.impact as {
      affectedShotIds: string[];
      shots: Array<{ shotId: string; mediaFingerprint: string }>;
    };
    expect(impact.affectedShotIds).toEqual(["shot-001", "shot-002"]);
    expect(impact.shots.map((shot) => shot.shotId).sort()).toEqual(["shot-001", "shot-002"]);
    for (const shot of impact.shots) {
      expect(shot.mediaFingerprint).toMatch(/^[0-9a-f]{64}$/u);
    }
  });

  it("清单：两个镜头各带 text-applied 条目（提案号 + 写入时间），无 media-changed", async () => {
    const body = await getRecheck(handle);
    expect(body.ok).toBe(true);
    const shots = body.data?.shots ?? [];
    expect(shots.map((shot) => shot.shotId)).toEqual(["shot-001", "shot-002"]);
    for (const shot of shots) {
      expect(reasonKinds(shot)).toEqual(["text-applied"]);
      expect(shot.reasons[0]?.proposalId).toBe(proposalId);
      expect(shot.reasons[0]?.writtenAt).toBeTruthy();
      expect(shot.reasons[0]?.label).toContain(proposalId);
    }
  });

  it("铁律：无新媒体时镜头保持待重看；四态照哈希派生未被改写；素材记录零写回", async () => {
    const body = await getRecheck(handle);
    const shot001 = body.data?.shots.find((shot) => shot.shotId === "shot-001");
    expect(reasonKinds(shot001)).toContain("text-applied");
    // 四态仍是哈希派生的「你已接受」（机制不改写人工审阅状态），但清单不放行该镜头。
    // 先 refresh 重建快照：夹具的媒体记录是在打开项目之后种的。
    const refreshed = await postEmpty(handle, "/api/project/refresh");
    expect(refreshed.ok).toBe(true);
    const media = await getJson(handle, "/api/project/media-status?shotId=shot-001");
    expect(media.ok).toBe(true);
    const data = media.data as { totalAssets: number; readyAssets: number };
    expect(data.totalAssets).toBe(1);
    expect(data.readyAssets).toBe(1);
    // 素材记录逐字节未变：派生机制零写回，不伪造「画面已通过」的事实。
    expect(readFileSync(shot001RecordPath, "utf8")).toBe(shot001RecordBytesBefore);
  });

  it("媒体维度：接受过的关键帧文件被改动 → media-changed 入列，文字条目按指纹漂移让位", async () => {
    const identity = { category: "keyframe" as const, objectId: "镜头-001", purpose: "关键帧-01" };
    writeFileSync(
      path.join(handle.projectRoot, mediaOutputDirectory(identity), KEYFRAME_FILE_NAME),
      keyframeContent("001", "regenerated"),
      "utf8",
    );
    const body = await getRecheck(handle);
    const shots = body.data?.shots ?? [];
    const shot001 = shots.find((shot) => shot.shotId === "shot-001");
    const shot002 = shots.find((shot) => shot.shotId === "shot-002");
    expect(reasonKinds(shot001)).toEqual(["media-changed"]);
    expect(shot001?.reasons[0]?.candidates).toEqual([
      { identityKey: "keyframe:shot-001/keyframe-01", fileName: KEYFRAME_FILE_NAME, categoryLabel: "关键帧" },
    ]);
    expect(reasonKinds(shot002)).toEqual(["text-applied"]);
  });

  it("恢复原字节：指纹回归 → 文字条目回到在列，media-changed 消失（哈希派生可逆）", async () => {
    const identity = { category: "keyframe" as const, objectId: "镜头-001", purpose: "关键帧-01" };
    writeFileSync(
      path.join(handle.projectRoot, mediaOutputDirectory(identity), KEYFRAME_FILE_NAME),
      keyframeContent("001"),
      "utf8",
    );
    const body = await getRecheck(handle);
    const shot001 = body.data?.shots.find((shot) => shot.shotId === "shot-001");
    expect(reasonKinds(shot001)).toEqual(["text-applied"]);
  });

  it("撤回写入：文字事实被回滚 → 清单回到空（无 text-applied、无 media-changed）", async () => {
    const rolledBack = await postEmpty(handle, `/api/proposals/${proposalId}/rollback`);
    expect(rolledBack.ok).toBe(true);
    const body = await getRecheck(handle);
    expect(body.ok).toBe(true);
    expect(body.data?.shots).toEqual([]);
  });
});

describe("E6 重看清单 · 待确认提案不进清单", () => {
  it("只落盘未写入的提案不影响清单（待确认目录存在提案文件，清单为空）", async () => {
    const handle = await startSession("pending-only", ["001", "002"]);
    await seedAcceptedKeyframe(handle.projectRoot, "001");
    const id = await seedTwoShotProposal(handle);
    const pendingDir = path.join(handle.projectRoot, AVW_PROPOSALS_PENDING_REL_DIR);
    expect(readFileSync(path.join(pendingDir, `${id}.proposal.json`), "utf8")).toBeTruthy();
    const body = await getRecheck(handle);
    expect(body.ok).toBe(true);
    expect(body.data?.shots).toEqual([]);
  }, 60000);
});
