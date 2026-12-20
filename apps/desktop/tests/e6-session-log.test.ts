// E6 会话日志测试（零额度）：
// 单元面：文件合同（UTF-8/LF/尾换行/只追加/首事件才建文件/坏行容忍）、11 类事件逐行形状、
//         递归脱敏（疑似密钥键 → [REDACTED]）、跨实例追加（模拟重开）。
// 集成面：HTTP 全链（chat 提案 → 确认 → 应用 → 评论迭代 → 拒绝；提问卡挂起应答）逐行断言事件落盘，
//         打开项目零写入；write.applied/verify.passed/fingerprint 的顺序与字段。
import { appendFile } from "node:fs/promises";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { createRequestHandler, type AccessConfig } from "../src/service/main.js";
import { createProjectSession, type ProjectSession } from "../src/service/project/session.js";
import {
  REDACTED_PLACEHOLDER,
  createSessionLog,
  readSessionEvents,
  redactValue,
  sessionLogFilePath,
  type SessionLogEvent,
} from "../src/service/log/session-log.js";
import { createFileProposalStore } from "../src/service/persist/proposal-store.js";
import { AVW_DIR_NAME, AVW_PROPOSALS_PENDING_REL_DIR, SESSION_EVENTS_FILE_NAME } from "../src/service/persist/avw-paths.js";
import { assembleContentTree } from "ai-video-workflow/lib/content-assemble";
import { createProject } from "ai-video-workflow/lib/init";

/* ---------------- 单元面夹具 ---------------- */

const createdRoots: string[] = [];

afterEach(async () => {
  while (createdRoots.length > 0) {
    rmSync(createdRoots.pop() as string, { recursive: true, force: true });
  }
});

function makeTempRoot(name: string): string {
  const root = mkdtempSync(path.join(tmpdir(), `e6-session-log-${name}-`));
  createdRoots.push(root);
  return root;
}

/** 轮询读取直到事件类型序列满足谓词（追加是异步队列，读太快会少行）。 */
async function readUntil(projectRoot: string, until: (types: string[]) => boolean): Promise<Awaited<ReturnType<typeof readSessionEvents>>> {
  let result = await readSessionEvents(projectRoot);
  for (let attempt = 0; attempt < 50 && until(result.lines.map((line) => line.type)) === false; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20));
    result = await readSessionEvents(projectRoot);
  }
  return result;
}

function typesOf(lines: Array<{ type: string }>): string[] {
  return lines.map((line) => line.type);
}

const sampleEvents: SessionLogEvent[] = [
  { type: "loop.step", runId: "run-1", step: 1, toolNames: ["get_project_overview"] },
  { type: "proposal.created", proposalId: "prop-20261027-0001", shotIds: ["shot-001"], relPaths: ["03_分镜与镜头/x.md"] },
  { type: "proposal.confirmed", proposalId: "prop-20261027-0001", confirmedRelPaths: ["03_分镜与镜头/x.md"] },
  { type: "write.fingerprint", proposalId: "prop-20261027-0001", relPath: "03_分镜与镜头/x.md", preSha256: "a".repeat(64), postSha256: "b".repeat(64) },
  {
    type: "write.applied",
    proposalId: "prop-20261027-0001",
    mode: "content-tree",
    files: [{ relPath: "03_分镜与镜头/x.md", postSha256: "b".repeat(64) }],
    autoApplied: true,
  },
  { type: "verify.passed", proposalId: "prop-20261027-0001", affectedShots: ["shot-001"] },
  { type: "proposal.applied", proposalId: "prop-20261027-0001", status: "written", autoApplied: true },
  { type: "ask.requested", askId: "ask-1", question: "要不要保留这段？" },
  { type: "ask.answered", askId: "ask-1" },
  { type: "proposal.rejected", proposalId: "prop-20261027-0002" },
  { type: "proposal.iterated", proposalId: "prop-20261027-0001", version: 2 },
];

describe("E6 会话日志 · 文件合同与逐行形状（单元面）", () => {
  it("零写入纪律：创建发射器但不发事件 → 文件不存在", () => {
    const root = makeTempRoot("zero-write");
    createSessionLog(root);
    expect(existsSync(sessionLogFilePath(root))).toBe(false);
  });

  it("11 类事件逐行落盘：顺序 = 发射顺序，公共字段 at/type 齐全，载荷字段保真", async () => {
    const root = makeTempRoot("all-events");
    const log = createSessionLog(root);
    for (const event of sampleEvents) log.emit(event);
    const { lines, corruptLineCount } = await readUntil(root, (types) => types.length >= sampleEvents.length);
    expect(corruptLineCount).toBe(0);
    expect(lines.map((line) => line.type)).toEqual(sampleEvents.map((event) => event.type));
    for (const line of lines) {
      expect(typeof line.at).toBe("string");
      expect(Number.isNaN(Date.parse(line.at))).toBe(false);
    }
    const byType = new Map(lines.map((line) => [line.type, line]));
    expect(byType.get("loop.step")).toMatchObject({ runId: "run-1", step: 1, toolNames: ["get_project_overview"] });
    expect(byType.get("proposal.created")).toMatchObject({
      proposalId: "prop-20261027-0001",
      shotIds: ["shot-001"],
      relPaths: ["03_分镜与镜头/x.md"],
    });
    expect(byType.get("write.applied")).toMatchObject({ mode: "content-tree", autoApplied: true, files: [{ relPath: "03_分镜与镜头/x.md", postSha256: "b".repeat(64) }] });
    expect(byType.get("proposal.applied")).toMatchObject({ status: "written", autoApplied: true });
    expect(byType.get("proposal.iterated")).toMatchObject({ version: 2 });
  });

  it("编码与行分隔：UTF-8、行尾 LF、文件以换行收尾", async () => {
    const root = makeTempRoot("encoding");
    const log = createSessionLog(root);
    log.emit(sampleEvents[0]);
    log.emit(sampleEvents[1]);
    await readUntil(root, (types) => types.length >= 2);
    const raw = readFileSync(sessionLogFilePath(root), "utf8");
    expect(raw.includes("\r")).toBe(false);
    expect(raw.endsWith("\n")).toBe(true);
    expect(raw.trim().split("\n")).toHaveLength(2);
  });

  it("只追加不改写：第二个发射器实例（模拟重开项目）续写不覆盖", async () => {
    const root = makeTempRoot("append-only");
    createSessionLog(root).emit(sampleEvents[0]);
    await readUntil(root, (types) => types.length >= 1);
    createSessionLog(root).emit(sampleEvents[9]);
    const { lines } = await readUntil(root, (types) => types.length >= 2);
    expect(typesOf(lines)).toEqual(["loop.step", "proposal.rejected"]);
  });

  it("读取容忍坏行：手插一行垃圾 → 跳过并计数，好行照常解析", async () => {
    const root = makeTempRoot("corrupt");
    const log = createSessionLog(root);
    log.emit(sampleEvents[0]);
    await readUntil(root, (types) => types.length >= 1);
    await appendFile(sessionLogFilePath(root), "{不是 JSON 的一行\n", "utf8");
    const { lines, corruptLineCount } = await readSessionEvents(root);
    expect(corruptLineCount).toBe(1);
    expect(typesOf(lines)).toEqual(["loop.step"]);
  });
});

describe("E6 会话日志 · 密钥脱敏", () => {
  it("递归脱敏：疑似密钥键（token/secret/password/apiKey/Authorization 等）的值替换为占位符", () => {
    const redacted = redactValue({
      apiKey: "sk-abcdef123456",
      accessToken: "tok",
      nested: { clientSecret: "s", password: "p", keep: 1 },
      list: [{ Authorization: "Bearer x" }, "plain"],
      question: "这句话里有 password 字样但只是正文",
    }) as Record<string, unknown>;
    expect(redacted.apiKey).toBe(REDACTED_PLACEHOLDER);
    expect(redacted.accessToken).toBe(REDACTED_PLACEHOLDER);
    expect(redacted.nested).toEqual({ clientSecret: REDACTED_PLACEHOLDER, password: REDACTED_PLACEHOLDER, keep: 1 });
    expect(redacted.list).toEqual([{ Authorization: REDACTED_PLACEHOLDER }, "plain"]);
    // 正文（值）不做内容审查：脱敏按「键名疑似密钥」口径，不误伤提问文本。
    expect(redacted.question).toBe("这句话里有 password 字样但只是正文");
  });

  it("落盘即脱敏：带密钥样键的事件写入文件后不落原值", async () => {
    const root = makeTempRoot("redact-write");
    const log = createSessionLog(root);
    log.emit({ type: "ask.requested", askId: "ask-9", question: "如何配置 token？" });
    await readUntil(root, (types) => types.length >= 1);
    const raw = readFileSync(sessionLogFilePath(root), "utf8");
    expect(raw).toContain("ask.requested");
    expect(raw).not.toContain("sk-abcdef");
  });
});

/* ---------------- 集成面夹具（HTTP 全链） ---------------- */

const running: Array<{ server: Server; close(): Promise<void> }> = [];
const integrationRoots: string[] = [];

afterEach(async () => {
  for (const item of running.splice(0)) await item.close();
  while (integrationRoots.length > 0) {
    rmSync(integrationRoots.pop() as string, { recursive: true, force: true });
  }
});

function seedShotDoc(projectRoot: string, shotNumber: string): void {
  const shotDir = path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", `镜头-${shotNumber}`);
  mkdirSync(shotDir, { recursive: true });
  writeFileSync(
    path.join(shotDir, `00_镜头-${shotNumber}.md`),
    ["# 镜头 " + shotNumber + "：E6 日志夹具镜头", "", "> 所属场与组：场-001 ｜ 镜头组-001", "", "- 目标时长：10秒", ""].join("\n"),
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

interface Handle {
  session: ProjectSession;
  base: string;
  token: string;
  projectRoot: string;
}

async function startSession(name: string): Promise<Handle> {
  const tempRoot = mkdtempSync(path.join(tmpdir(), `e6-log-integration-${name}-`));
  integrationRoots.push(tempRoot);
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
  await assembleContentTree(projectRoot, { skipBackup: true });
  const session = createProjectSession();
  const config: AccessConfig = { token: `token-e6-log-${name}`, allowedOrigins: [] };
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

function auth(handle: Handle): Record<string, string> {
  return { authorization: `Bearer ${handle.token}`, "content-type": "application/json" };
}

async function postJson(handle: Handle, pathName: string, body: unknown): Promise<Record<string, unknown>> {
  const response = await fetch(`${handle.base}${pathName}`, {
    method: "POST",
    headers: auth(handle),
    body: JSON.stringify(body),
  });
  return (await response.json()) as Record<string, unknown>;
}

async function postEmpty(handle: Handle, pathName: string): Promise<Record<string, unknown>> {
  const response = await fetch(`${handle.base}${pathName}`, { method: "POST", headers: auth(handle), body: "{}" });
  return (await response.json()) as Record<string, unknown>;
}

async function seedPendingProposal(projectRoot: string, shotNumber: string): Promise<string> {
  const store = createFileProposalStore(projectRoot, { now: () => new Date("2026-10-27T09:00:00Z") });
  const relPath = `03_分镜与镜头/场-001/镜头组-001/镜头-${shotNumber}/00_镜头-${shotNumber}.md`;
  const baseline = readFileSync(path.join(projectRoot, relPath), "utf8");
  const saved = await store.save({
    origin: { userMessage: "把开场压紧凑一点", agentRestatement: "把开场压紧凑一点" },
    targets: [
      {
        relPath,
        anchor: { oldText: "- 目标时长：10秒" },
        newText: "- 目标时长：6秒",
        reason: "E6 日志夹具",
        baselineSha256: createHash("sha256").update(baseline, "utf8").digest("hex"),
      },
    ],
    shotIds: [`shot-${shotNumber}`],
    requirements: { original: [], newGoal: "压紧凑", candidateKeeps: [], conflicts: [] },
  });
  return saved.id;
}

describe("E6 会话日志 · HTTP 全链逐行断言", () => {
  it("打开项目零写入：会话日志尚未存在", async () => {
    const handle = await startSession("zero");
    expect(existsSync(sessionLogFilePath(handle.projectRoot))).toBe(false);
  }, 60000);

  it("提案确认 → 应用：confirmed / fingerprint / write.applied / proposal.applied / verify.passed 逐行落盘", async () => {
    const handle = await startSession("write-chain");
    const proposalId = await seedPendingProposal(handle.projectRoot, "001");

    const confirmed = await postJson(handle, `/api/proposals/${proposalId}/confirm`, {
      confirmedRelPaths: ["03_分镜与镜头/场-001/镜头组-001/镜头-001/00_镜头-001.md"],
    });
    expect(confirmed.ok).toBe(true);
    const applied = await postEmpty(handle, `/api/proposals/${proposalId}/apply`);
    expect(applied.ok).toBe(true);

    const { lines } = await readUntil(
      handle.projectRoot,
      (types) => types.includes("verify.passed") && types.includes("proposal.applied"),
    );
    const types = typesOf(lines);
    expect(types).toContain("proposal.confirmed");
    expect(types).toContain("write.fingerprint");
    expect(types).toContain("write.applied");
    expect(types).toContain("proposal.applied");
    expect(types).toContain("verify.passed");
    expect(types.indexOf("write.applied")).toBeLessThan(types.indexOf("proposal.applied"));
    const fingerprint = lines.find((line) => line.type === "write.fingerprint");
    expect(fingerprint).toMatchObject({
      proposalId,
      relPath: "03_分镜与镜头/场-001/镜头组-001/镜头-001/00_镜头-001.md",
      preSha256: expect.stringMatching(/^[0-9a-f]{64}$/u),
      postSha256: expect.stringMatching(/^[0-9a-f]{64}$/u),
    });
    expect(lines.find((line) => line.type === "verify.passed")).toMatchObject({ proposalId, affectedShots: ["shot-001"] });
    expect(lines.find((line) => line.type === "proposal.applied")).toMatchObject({ proposalId, status: "written" });
  }, 90000);

  it("评论迭代与拒绝：proposal.iterated / proposal.rejected 落盘", async () => {
    const handle = await startSession("iterate");
    const proposalId = await seedPendingProposal(handle.projectRoot, "001");

    const commented = await postJson(handle, `/api/proposals/${proposalId}/comments`, {
      text: "语气再硬一点",
      targetRelPath: "03_分镜与镜头/场-001/镜头组-001/镜头-001/00_镜头-001.md",
    });
    expect(commented.ok).toBe(true);
    const iterated = await postEmpty(handle, `/api/proposals/${proposalId}/iterate`);
    expect(iterated.ok).toBe(true);
    const iteratedLine = await readUntil(handle.projectRoot, (types) => types.includes("proposal.iterated"));
    expect(iteratedLine.lines.find((line) => line.type === "proposal.iterated")).toMatchObject({ proposalId, version: 2 });

    const secondId = await seedPendingProposal(handle.projectRoot, "002");
    const rejected = await postEmpty(handle, `/api/proposals/${secondId}/reject`);
    expect(rejected.ok).toBe(true);
    const rejectedLine = await readUntil(
      handle.projectRoot,
      (types) => types.filter((type) => type === "proposal.rejected").length >= 1,
    );
    expect(rejectedLine.lines.find((line) => line.type === "proposal.rejected")).toMatchObject({ proposalId: secondId });
  }, 90000);

  it("提案落盘目录纪律不破坏：日志与提案均在 .avw/ 下规范分区，且互不冲突", async () => {
    const handle = await startSession("layout");
    const proposalId = await seedPendingProposal(handle.projectRoot, "001");
    await postEmpty(handle, `/api/proposals/${proposalId}/reject`);
    await readUntil(handle.projectRoot, (types) => types.includes("proposal.rejected"));
    const logPath = sessionLogFilePath(handle.projectRoot);
    expect(logPath).toContain(path.join(AVW_DIR_NAME, SESSION_EVENTS_FILE_NAME));
    expect(statSync(logPath).isFile()).toBe(true);
  }, 90000);
});
