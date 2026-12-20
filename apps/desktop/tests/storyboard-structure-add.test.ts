import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { verifyProject } from "ai-video-workflow/lib/verify";
import { createRequestHandler } from "../src/service/main.js";
import { createProjectSession } from "../src/service/project/session.js";
import { createHealthCheckFixture, type HealthCheckFixture } from "./helpers/project-fixture.js";

const fixtures: HealthCheckFixture[] = [];
const servers: Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); }
  for (const fixture of fixtures.splice(0)) fixture.cleanup();
});

async function setup() {
  const fixture = await createHealthCheckFixture("storyboard-add");
  fixtures.push(fixture);
  const session = createProjectSession();
  expect((await session.openProject(fixture.projectRoot)).ok).toBe(true);
  const server = createServer(createRequestHandler({ token: "add-token", allowedOrigins: [] }, session));
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  async function request(route: string, method = "GET", body?: unknown) {
    const response = await fetch(`${base}${route}`, {
      method, headers: { authorization: "Bearer add-token", "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: await response.json() as any };
  }
  async function add(operation: Record<string, unknown>) {
    const preview = await request("/api/project/structure/preview", "POST", { operations: [operation] });
    expect(preview.body.ok, JSON.stringify(preview.body)).toBe(true);
    return request(`/api/project/structure/preview/${preview.body.data.id}/apply`, "POST", {
      fingerprint: preview.body.data.fingerprint, confirmationScope: preview.body.data.confirmationScope,
    });
  }
  return { ...fixture, session, request, add };
}

describe("四级新增：空节点可写入、重开可继续补齐", () => {
  it("依次新增场、组、镜头、分镜；空结构保留并按缺项阻止完成", async () => {
    const fixture = await setup();
    const scene = await fixture.add({ type: "add", parentId: "root", kind: "scene", id: randomUUID(), name: "新场" });
    expect(scene.body.data.status, scene.body.data.error).toBe("success");
    expect(await readFile(path.join(fixture.projectRoot, "03_分镜与镜头/场-002/00_场总览.md"), "utf8")).toContain("新场");

    let nodes = (await fixture.request("/api/project/structure")).body.data.nodes;
    const newScene = nodes.find((node: any) => node.kind === "scene" && node.relPath.includes("场-002"));
    expect(newScene).toBeTruthy();

    const group = await fixture.add({ type: "add", parentId: newScene.id, kind: "group", id: randomUUID(), name: "新组" });
    expect(group.body.data.status, group.body.data.error).toBe("success");
    nodes = (await fixture.request("/api/project/structure")).body.data.nodes;
    const newGroup = nodes.find((node: any) => node.kind === "group" && node.relPath.includes("场-002"));
    expect(newGroup).toBeTruthy();

    const shot = await fixture.add({ type: "add", parentId: newGroup.id, kind: "shot", id: randomUUID(), name: "新镜头" });
    expect(shot.body.data.status, shot.body.data.error).toBe("success");
    nodes = (await fixture.request("/api/project/structure")).body.data.nodes;
    const newShot = nodes.find((node: any) => node.kind === "shot" && node.relPath.includes("场-002"));
    expect(newShot).toBeTruthy();

    // 空镜头还没有分镜：审阅模型把它标成待补，且 verify 仍报缺项。
    const review = (await fixture.request("/api/project/storyboard")).body.data;
    const emptyScene = review.scenes.find((scene: any) => scene.sceneId === "scene-002");
    expect(emptyScene.groups[0].shots[0].segments).toEqual([]);
    expect(emptyScene.groups[0].shots[0].status).toBe("pending");
    const verified = await verifyProject({ projectRoot: fixture.projectRoot, ide: "codex", pack: "official-ai-video" });
    expect(verified.ok).toBe(false);
    expect(verified.issues.map((issue) => issue.code)).toContain("content-tree-pending");

    const storyboard = await fixture.add({ type: "add", parentId: newShot.id, kind: "storyboard", id: randomUUID(), name: "第一段", position: 1 });
    expect(storyboard.body.data.status, storyboard.body.data.error).toBe("success");
    const segmentPath = path.join(fixture.projectRoot, "03_分镜与镜头/场-002/镜头组-001/镜头-002/分镜-01.md");
    const segment = await readFile(segmentPath, "utf8");
    expect(segment).toContain("## 一、本段画面与动作");
    expect(segment).toContain("- 分镜时长：15 秒");

    const after = (await fixture.request("/api/project/storyboard")).body.data;
    const shotView = after.scenes.find((scene: any) => scene.sceneId === "scene-002").groups[0].shots[0];
    expect(shotView.segments).toHaveLength(1);
    expect(shotView.duration.seconds).toBe(15);
  });

  it("既有分镜合计已满 30 秒时拒绝新增第三段，并说明先调时长", async () => {    const fixture = await setup();
    const nodes = (await fixture.request("/api/project/structure")).body.data.nodes;
    const shot = nodes.find((node: any) => node.kind === "shot");
    // 夹具只有一段 10 秒；改成 30 秒后再试新增。
    const segmentPath = path.join(fixture.projectRoot, nodes.find((node: any) => node.kind === "storyboard").relPath);
    const raw = await readFile(segmentPath, "utf8");
    const { writeFile } = await import("node:fs/promises");
    await writeFile(segmentPath, raw.replace("## 二、本段关键帧", "- 分镜时长：30 秒\n\n## 二、本段关键帧"), "utf8");
    const { assembleContentTree } = await import("ai-video-workflow/lib/content-assemble");
    await assembleContentTree(fixture.projectRoot, { force: true });
    const preview = await fixture.request("/api/project/structure/preview", "POST", { operations: [
      { type: "add", parentId: shot.id, kind: "storyboard", id: randomUUID(), name: "第三段" },
    ] });
    expect(preview.body.ok).toBe(false);
    expect(preview.body.error.message).toContain("30 秒");
  });

  it("给已有镜头的末尾新增分镜不会复制关键帧编号，Step 3/4 映射保持稳定", async () => {
    const fixture = await setup();
    const nodes = (await fixture.request("/api/project/structure")).body.data.nodes;
    const shot = nodes.find((node: any) => node.kind === "shot");
    const before = nodes.filter((node: any) => node.kind === "storyboard" && node.parentId === shot.id).length;
    const added = await fixture.add({ type: "add", parentId: shot.id, kind: "storyboard", id: randomUUID(), name: "第二段", position: before + 1 });
    expect(added.body.data.status, added.body.data.error).toBe("success");
    const review = (await fixture.request("/api/project/storyboard")).body.data;
    const view = review.scenes[0].groups[0].shots[0];
    expect(view.segments).toHaveLength(before + 1);
    const newSegment = view.segments[view.segments.length - 1];
    expect(newSegment.keyframes).toEqual([]);
    expect(view.segments[0].keyframes).toHaveLength(1);
  });

  it("场名和组名超过 12 个可见字符时拒绝新增与改名", async () => {
    const fixture = await setup();
    const preview = await fixture.request("/api/project/structure/preview", "POST", { operations: [
      { type: "add", parentId: "root", kind: "scene", id: randomUUID(), name: "这是一个超过十二个字符的场名" },
    ] });
    expect(preview.body.ok).toBe(false);
    expect(preview.body.error.message).toContain("12 个可见字符");
  });

  it("空镜头没有分镜时不能进入生成", async () => {
    const fixture = await setup();
    const scene = await fixture.add({ type: "add", parentId: "root", kind: "scene", id: randomUUID(), name: "空场" });
    expect(scene.body.data.status, scene.body.data.error).toBe("success");
    let nodes = (await fixture.request("/api/project/structure")).body.data.nodes;
    const newScene = nodes.find((node: any) => node.kind === "scene" && node.relPath.includes("场-002"));
    const group = await fixture.add({ type: "add", parentId: newScene.id, kind: "group", id: randomUUID(), name: "空组" });
    expect(group.body.data.status, group.body.data.error).toBe("success");
    nodes = (await fixture.request("/api/project/structure")).body.data.nodes;
    const newGroup = nodes.find((node: any) => node.kind === "group" && node.relPath.includes("场-002"));
    const shot = await fixture.add({ type: "add", parentId: newGroup.id, kind: "shot", id: randomUUID(), name: "空镜头" });
    expect(shot.body.data.status, shot.body.data.error).toBe("success");
    const prepared = await fixture.session.tasks!.prepareGenerationBatch({ items: [
      { objectId: "镜头-002", category: "video", purpose: "视频", prompt: "空镜头的提示词。", count: 1, scenario: "success", duration: "5" },
    ] });
    expect(prepared.ok).toBe(false);
    if (!prepared.ok) expect(prepared.error.message).toContain("还没有分镜");
  });

  it("分镜读取与保存端点真实走内容树：保存后 GET 读回新镜头名与整镜介绍", async () => {
    const fixture = await setup();
    const review = (await fixture.request("/api/project/storyboard")).body.data;
    const shot = review.scenes[0].groups[0].shots[0];
    const saved = await fixture.request("/api/project/storyboard/save", "POST", {
      shotId: shot.shotId,
      baseline: { summarySha256: shot.summarySha256, segments: shot.segments.map((segment: any) => ({ relPath: segment.relPath, sha256: segment.sha256 })) },
      shot: { name: "端点新名", introduction: "端点写入的整镜介绍。" },
      segments: [],
    });
    expect(saved.body.ok, JSON.stringify(saved.body)).toBe(true);
    expect(saved.body.data.receipt.status, saved.body.data.receipt.error).toBe("success");
    const after = (await fixture.request("/api/project/storyboard")).body.data;
    const updated = after.scenes[0].groups[0].shots[0];
    expect(updated.name).toBe("端点新名");
    expect(updated.introduction).toContain("端点写入的整镜介绍");
    expect(updated.summarySha256).not.toBe(shot.summarySha256);
  });
});
