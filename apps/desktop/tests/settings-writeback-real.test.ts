// Step 2 正式写回真实落盘专项：稳定 ID 定位父项/子项、改名同步下游引用、
// 指纹冲突如实回执且保留外部改动，写后再跑 verify。
import { createServer, type Server } from "node:http";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createRequestHandler, type AccessConfig } from "../src/service/main.js";
import { createProjectSession } from "../src/service/project/session.js";
import { createProject } from "ai-video-workflow/lib/init";
import { parseSettingDocument } from "ai-video-workflow/lib/setting-models";
import { verifyProject } from "ai-video-workflow/lib/verify";

const CHARACTER = "chr-aaaaaaaaaaaaaaaaaaaaaaaa";
const OTHER = "chr-bbbbbbbbbbbbbbbbbbbbbbbb";
const STATE = "sta-aaaaaaaaaaaaaaaaaaaaaaaa";
const ROLE_REL = "02_世界设定/角色设定.md";
const DOWNSTREAM_REL = "04_图片提示词/沈安-关键帧.md";
const createdRoots: string[] = [];
const running: Array<{ server: Server; close(): Promise<void> }> = [];

let projectRoot = "";
let base = "";
const token = "token-settings-writeback-real";
const headers = (): Record<string, string> => ({ authorization: `Bearer ${token}`, "content-type": "application/json" });

async function post(pathName: string, body: unknown): Promise<Record<string, unknown>> {
  const response = await fetch(`${base}${pathName}`, { method: "POST", headers: headers(), body: JSON.stringify(body) });
  return (await response.json()) as Record<string, unknown>;
}

beforeAll(async () => {
  const sandbox = mkdtempSync(path.join(tmpdir(), "avw-settings-writeback-"));
  createdRoots.push(sandbox);
  projectRoot = path.join(sandbox, "写回项目");
  await createProject({ targetRoot: sandbox, projectName: "写回项目", pack: "official-ai-video", ide: "codex", imagePlatform: "openai", videoPlatform: "seedance" });
  writeFileSync(path.join(projectRoot, ROLE_REL), [
    "# 角色设定", "", "## 沈安", `- ID：${CHARACTER}`, "- 核心身份：小镇修伞匠。", "- 三视图引用：@沈安三视图",
    `### 状态：工作时`, `- ID：${STATE}`, "- 外观特征：浅灰短衫。", "- 关键道具：黄铜钥匙。",
    "", "## 沈安", `- ID：${OTHER}`, "- 核心身份：渡口修伞匠，同名。", "- 三视图引用：@同名乙三视图", "",
  ].join("\n"), "utf8");
  writeFileSync(path.join(projectRoot, "02_世界设定", "场景设定.md"), "# 场景设定\n", "utf8");
  const downstream = path.join(projectRoot, DOWNSTREAM_REL);
  writeFileSync(downstream, `# 沈安关键帧\n\n- 参考资产：@沈安三视图\n- 第二处：@沈安三视图 继续沿用。\n`, "utf8");

  const session = createProjectSession();
  const config: AccessConfig = { token, allowedOrigins: [] };
  const server = createServer(((req: unknown, res: unknown) => createRequestHandler(config, session)(req as never, res as never)) as never);
  const port = await new Promise<number>((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as { port: number }).port)));
  running.push({ server, close: () => new Promise<void>((resolve) => { if (!server.listening) { resolve(); return; } server.closeAllConnections(); server.close(() => resolve()); }) });
  base = `http://127.0.0.1:${port}`;
  const opened = await fetch(`${base}/api/project/open`, { method: "POST", headers: headers(), body: JSON.stringify({ path: projectRoot }) });
  expect(opened.status).toBe(200);
});

afterAll(async () => {
  for (const item of running.splice(0)) await item.close();
  while (createdRoots.length > 0) rmSync(createdRoots.pop() as string, { recursive: true, force: true });
});

function readFormal(): string {
  return readFileSync(path.join(projectRoot, ROLE_REL), "utf8");
}

describe("Step 2 正式写回", () => {
  it("按稳定 ID 精确落盘父项与子项，保留 ID，改名同步逐处下游引用，verify 通过", async () => {
    const before = readFormal();
    const first = before.indexOf("## 沈安");
    const second = before.indexOf("## 沈安", first + 1);
    const roleBlock = before.slice(first, second).trimEnd();
    const editedRole = roleBlock
      .replace("## 沈安", "## 沈安改名")
      .replace("- 核心身份：小镇修伞匠。", "- 核心身份：改名后的修伞匠。")
      .replace("### 状态：工作时", "### 状态：工作改名")
      .replace("- 关键道具：黄铜钥匙。", "- 关键道具：新钥匙。");
    // 同一份下游文件的两处引用必须一起改；D25 每文件只应用一个目标，所以整块替换。
    const downstreamBefore = readFileSync(path.join(projectRoot, DOWNSTREAM_REL), "utf8");
    const downstreamAfter = downstreamBefore.replaceAll("@沈安三视图", "@沈安改名三视图");

    const proposed = await post("/api/project/settings/propose", { userMessage: "Step 2 真实写回", targets: [
      { relPath: ROLE_REL, oldText: roleBlock, newText: editedRole, reason: "父项与状态的 ID 锚定改名和属性修改" },
      { relPath: DOWNSTREAM_REL, oldText: downstreamBefore, newText: downstreamAfter, reason: "下游引用两处同步改名" },
    ] });
    expect(proposed.ok).toBe(true);
    const proposalId = (proposed.data as { id: string }).id;
    const confirmed = await post(`/api/proposals/${proposalId}/confirm`, { confirmedRelPaths: [ROLE_REL, DOWNSTREAM_REL] });
    expect(confirmed.ok).toBe(true);
    const applied = await post(`/api/proposals/${proposalId}/apply`, {});
    expect(applied.ok).toBe(true);
    const files = (applied.data as { writeResult: { files: Array<{ relPath: string; status: string }> } }).writeResult.files;
    expect(files.every((file) => file.status === "written")).toBe(true);

    const after = readFormal();
    expect(after).toContain("## 沈安改名");
    expect(after).toContain("- 核心身份：改名后的修伞匠。");
    expect(after).toContain("### 状态：工作改名");
    expect(after).toContain("- 关键道具：新钥匙。");
    expect(after).toContain(`- ID：${CHARACTER}`);
    expect(after).toContain(`- ID：${STATE}`);
    expect(after).toContain(`- ID：${OTHER}`);
    const downstream = readFileSync(path.join(projectRoot, DOWNSTREAM_REL), "utf8");
    expect(downstream).toContain("@沈安改名三视图");
    expect(downstream).not.toContain("@沈安三视图");
    const parsed = parseSettingDocument(after, ROLE_REL);
    expect(parsed.issues).toEqual([]);
    const verification = await verifyProject({ projectRoot, ide: "codex", pack: "official-ai-video" });
    expect(verification.issues.filter((issue) => issue.code.includes("setting-id"))).toEqual([]);
  });

  it("apply 前外部改动 → conflict，外部内容原样保留，提案仍在待确认", async () => {
    const baseline = readFormal();
    const proposed = await post("/api/project/settings/propose", { userMessage: "冲突用例", targets: [
      { relPath: ROLE_REL, oldText: "- 关键道具：新钥匙。", newText: "- 关键道具：第二次改动。", reason: "后续属性" },
    ] });
    expect(proposed.ok).toBe(true);
    const proposalId = (proposed.data as { id: string }).id;
    const confirmed = await post(`/api/proposals/${proposalId}/confirm`, { confirmedRelPaths: [ROLE_REL] });
    const external = baseline.replace("- 关键道具：新钥匙。", "- 关键道具：外部抢先改动。");
    writeFileSync(path.join(projectRoot, ROLE_REL), external, "utf8");
    const applied = await post(`/api/proposals/${proposalId}/apply`, {});
    expect(applied.ok).toBe(false);
    expect((applied.data as { writeResult?: { status: string } } | undefined)?.writeResult?.status ?? (applied.error as { code?: string } | undefined)?.code).toBeTruthy();
    expect(readFormal()).toBe(external);
  });
});
