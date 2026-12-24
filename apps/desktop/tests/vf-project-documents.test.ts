import { readFile, writeFile, mkdir, symlink } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createRequestHandler } from "../src/service/main.js";
import { createProjectSession } from "../src/service/project/session.js";
import { readPlanningWorkspaceDocuments, readProjectDocuments } from "../src/service/project/project-documents.js";
import { createHealthCheckFixture, type HealthCheckFixture } from "./helpers/project-fixture.js";

const fixtures: HealthCheckFixture[] = [];
const servers: Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  for (const fixture of fixtures.splice(0)) fixture.cleanup();
});

async function setup() {
  const fixture = await createHealthCheckFixture("vf-documents");
  fixtures.push(fixture);
  const fullText = `# 完整剧本\r\n${"真实正文".repeat(600)}\r\n尾部证据`;
  await writeFile(path.join(fixture.projectRoot, "01_概念策划/剧本.md"), fullText);
  await mkdir(path.join(fixture.projectRoot, "06_执行计划/backups"), { recursive: true });
  await writeFile(path.join(fixture.projectRoot, "06_执行计划/backups/secret.md"), "不允许返回的备份");
  await writeFile(path.join(fixture.projectRoot, "06_执行计划/任意笔记.md"), "不允许返回的笔记");
  const session = createProjectSession();
  expect((await session.openProject(fixture.projectRoot)).ok).toBe(true);
  const server = createServer(createRequestHandler({ token: "vf-token", allowedOrigins: [] }, session));
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  async function get(step: string) {
    const response = await fetch(`${base}/api/project/documents?step=${encodeURIComponent(step)}`, { headers: { authorization: "Bearer vf-token" } });
    return { status: response.status, body: await response.json() as any };
  }
  return { ...fixture, fullText, get };
}

describe("步骤正式文档只读端点", () => {
  it("返回全文、规范相对路径；06与07归属明确，audio真实为空", async () => {
    const h = await setup();
    const planning = await h.get("planning");
    expect(planning.body.ok).toBe(true);
    expect(planning.body.data.documents.find((doc: any) => doc.id === "01_概念策划/剧本.md").content).toBe(h.fullText);
    const production = (await h.get("production")).body.data.documents;
    expect(production.length).toBeGreaterThan(0);
    expect(production.every((doc: any) => doc.relPath.startsWith("06_执行计划/"))).toBe(true);
    expect(production.some((doc: any) => /secret|任意笔记/u.test(doc.relPath))).toBe(false);
    const delivery = (await h.get("delivery")).body.data.documents;
    expect(delivery.length).toBeGreaterThan(0);
    expect(delivery.every((doc: any) => doc.relPath.startsWith("06_执行计划/"))).toBe(true);
    const publish = (await h.get("publish")).body.data.documents;
    expect(publish.some((doc: any) => doc.relPath.startsWith("07_发布物料/"))).toBe(true);
    expect((await h.get("audio")).status).toBe(400);
    expect((await h.get("../")).status).toBe(400);
    expect(await readFile(path.join(h.projectRoot, "01_概念策划/剧本.md"), "utf8")).toBe(h.fullText);
  });

  it("软链逃出项目的正式文件拒绝读取，缺失文件不补建", async () => {
    const h = await setup();
    const outside = path.join(h.tempRoot, "outside");
    await mkdir(outside);
    await writeFile(path.join(outside, "01_图片执行计划.md"), "外部机密");
    const nested = path.join(h.projectRoot, "06_执行计划", "linked");
    await symlink(outside, nested, "junction");
    // 固定正式文件本身通过软链指向项目外。
    const { unlink } = await import("node:fs/promises");
    const formal = path.join(h.projectRoot, "06_执行计划/01_图片执行计划.md");
    await unlink(formal);
    await symlink(path.join(outside, "01_图片执行计划.md"), formal, "file");
    const result = (await h.get("production")).body;
    expect(result.data.documents.some((doc: any) => doc.content.includes("外部机密"))).toBe(false);
    expect(result.data.warnings.join(" ")).toMatch(/拒绝|项目外|逃逸/u);
    await expect(readFile(path.join(h.projectRoot, ".cranefilm", "tasks.jsonl"))).rejects.toMatchObject({ code: "ENOENT" });
  });
});

describe("策划页其他材料发现", () => {
  it("按真实目录层级发现 Markdown，但排除过程目录、正式步骤、隐藏文件与外部软链", async () => {
    const fixture = await createHealthCheckFixture("vf-script-materials");
    fixtures.push(fixture);
    const { mkdir, writeFile } = await import("node:fs/promises");
    await writeFile(path.join(fixture.projectRoot, "01_概念策划/剧本.md"), "# 云上早市\n\n## 第 1 场 修伞铺\n");
    await mkdir(path.join(fixture.projectRoot, "创作轮次"), { recursive: true });
    await writeFile(path.join(fixture.projectRoot, "创作轮次/第 3 轮.md"), "# 第 3 轮\n");
    // P2-3：根级排除 soul.md / user.md / gemini.md / assets/，但子目录下创作者同名正文不得误伤
    await writeFile(path.join(fixture.projectRoot, "创作轮次/SOUL.md"), "# 角色灵魂笔记\n");
    await writeFile(path.join(fixture.projectRoot, "创作轮次/USER.md"), "# 观众画像\n");
    await writeFile(path.join(fixture.projectRoot, "创作轮次/GEMINI.md"), "# 双子角色设定\n");
    await mkdir(path.join(fixture.projectRoot, "创作轮次/assets"), { recursive: true });
    await writeFile(path.join(fixture.projectRoot, "创作轮次/assets/视觉清单.md"), "# 视觉清单\n");
    await mkdir(path.join(fixture.projectRoot, "决策记录"), { recursive: true });
    await writeFile(path.join(fixture.projectRoot, "决策记录/叙事取舍.md"), "# 叙事取舍\n");
    await mkdir(path.join(fixture.projectRoot, "工作记录/探索"), { recursive: true });
    await writeFile(path.join(fixture.projectRoot, "工作记录/探索/开场备选.md"), "# 过程记录\n");
    await mkdir(path.join(fixture.projectRoot, "06_执行计划"), { recursive: true });
    await writeFile(path.join(fixture.projectRoot, "06_执行计划/任意笔记.md"), "# 不属于其他材料\n");
    await writeFile(path.join(fixture.projectRoot, ".private.md"), "# 隐藏\n");
    await writeFile(path.join(fixture.projectRoot, "AGENTS.md"), "# AGENTS\n智能体入口说明\n");
    await writeFile(path.join(fixture.projectRoot, "GEMINI.md"), "# Gemini\n轻量引导指针\n");
    await writeFile(path.join(fixture.projectRoot, "SOUL.md"), "# Soul\n宿主记忆\n");
    await writeFile(path.join(fixture.projectRoot, "USER.md"), "# User\n用户偏好\n");
    await writeFile(path.join(fixture.projectRoot, ".windsurfrules"), "# Windsurf\n");
    await writeFile(path.join(fixture.projectRoot, ".clinerules"), "# Cline\n");
    await mkdir(path.join(fixture.projectRoot, ".github"), { recursive: true });
    await writeFile(path.join(fixture.projectRoot, ".github/copilot-instructions.md"), "# Copilot\n");
    await mkdir(path.join(fixture.projectRoot, ".agents/skills/film-workflow"), { recursive: true });
    await writeFile(path.join(fixture.projectRoot, ".agents/skills/film-workflow/SKILL.md"), "# Skill\n");
    await mkdir(path.join(fixture.projectRoot, "文档/智能体工作区"), { recursive: true });
    await writeFile(path.join(fixture.projectRoot, "文档/智能体工作区/入口说明.md"), "# 入口说明\n协作镜像\n");
    await mkdir(path.join(fixture.projectRoot, "assets/library/docs/DOC-0001/raw"), { recursive: true });
    await writeFile(path.join(fixture.projectRoot, "assets/library/docs/DOC-0001/raw/外部参考.md"), "# 外部参考\n不应混入 Step 1 其他材料\n");
    const outside = path.join(fixture.tempRoot, "outside-notes");
    await mkdir(outside);
    await writeFile(path.join(outside, "外部.md"), "不允许返回");
    await mkdir(path.join(fixture.projectRoot, "参考资料"), { recursive: true });
    await symlink(outside, path.join(fixture.projectRoot, "参考资料/外部"), "junction");

    const session = createProjectSession();
    expect((await session.openProject(fixture.projectRoot)).ok).toBe(true);
    const server = createServer(createRequestHandler({ token: "vf-token", allowedOrigins: [] }, session));
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const response = await fetch(`${base}/api/project/documents?step=planning`, { headers: { authorization: "Bearer vf-token" } });
    const body = await response.json() as any;
    const ids: string[] = body.data.documents.map((entry: any) => entry.id);
    expect(ids).toContain("创作轮次/第 3 轮.md");
    expect(ids).toContain("创作轮次/SOUL.md");
    expect(ids).toContain("创作轮次/USER.md");
    expect(ids).toContain("创作轮次/GEMINI.md");
    expect(ids).toContain("创作轮次/assets/视觉清单.md");
    expect(ids).toContain("决策记录/叙事取舍.md");
    expect(ids.some((id) => id.startsWith("工作记录/"))).toBe(false);
    expect(ids.some((id) => id.startsWith("06_"))).toBe(false);
    expect(ids.some((id) => id.includes("外部.md"))).toBe(false);
    expect(ids.some((id) => id.startsWith("."))).toBe(false);
    expect(ids).not.toContain("AGENTS.md");
    expect(ids).not.toContain("GEMINI.md");
    expect(ids).not.toContain("SOUL.md");
    expect(ids).not.toContain("USER.md");
    expect(ids.some((id) => id.startsWith("文档/智能体工作区/"))).toBe(false);
    expect(ids.some((id) => id.startsWith("assets/"))).toBe(false);
    expect((body.data.warnings ?? []).join(" ")).toMatch(/工作记录/u);
  });

  it("其他材料只在策划页可见与明确引用时出现，不进入通用正式文档读取", async () => {
    const fixture = await createHealthCheckFixture("vf-custom-reference");
    fixtures.push(fixture);
    const { mkdir, writeFile } = await import("node:fs/promises");
    await mkdir(path.join(fixture.projectRoot, "创作轮次"), { recursive: true });
    const customRelPath = "创作轮次/第 3 轮.md";
    await writeFile(path.join(fixture.projectRoot, customRelPath), "# 第 3 轮\n补充材料正文", "utf8");
    const session = createProjectSession();
    expect((await session.openProject(fixture.projectRoot)).ok).toBe(true);
    const snapshot = session.dataSource!.snapshot;

    expect((await readProjectDocuments(snapshot, "planning")).documents.some((document) => document.id === customRelPath)).toBe(false);
    const workspace = await readPlanningWorkspaceDocuments(snapshot);
    expect(workspace.documents.some((document) => document.id === customRelPath)).toBe(true);
  });

  it("研究关闭时不要求 Step 0 文件，文档视图明确返回 researchEnabled=false", async () => {
    const fixture = await createHealthCheckFixture("vf-research-disabled");
    fixtures.push(fixture);
    const configPath = path.join(fixture.projectRoot, "project.config.yaml");
    const config = await readFile(configPath, "utf8");
    expect(config).toMatch(/research_step:[\s\S]*?enabled: true/u);
    await import("node:fs/promises").then(({ writeFile }) => writeFile(configPath, config.replace(/(research_step:\s*\n\s*enabled:\s*)true/u, "$1false")));
    const session = createProjectSession();
    expect((await session.openProject(fixture.projectRoot)).ok).toBe(true);
    const server = createServer(createRequestHandler({ token: "vf-token", allowedOrigins: [] }, session));
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const response = await fetch(`${base}/api/project/documents?step=planning`, { headers: { authorization: "Bearer vf-token" } });
    const body = await response.json() as any;
    expect(body.data.researchEnabled).toBe(false);
    expect((body.data.warnings ?? []).join(" ")).not.toMatch(/00_前期研究/u);
  });
});
