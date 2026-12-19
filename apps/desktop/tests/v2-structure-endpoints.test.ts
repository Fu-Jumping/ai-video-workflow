import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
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
  const fixture = await createHealthCheckFixture("v2-endpoints");
  fixtures.push(fixture);
  const session = createProjectSession();
  expect((await session.openProject(fixture.projectRoot)).ok).toBe(true);
  const server = createServer(createRequestHandler({ token: "v2-token", allowedOrigins: [] }, session));
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  async function request(route: string, method = "GET", body?: unknown, token = "v2-token") {
    const response = await fetch(`${base}${route}`, {
      method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: await response.json() as any };
  }
  return { ...fixture, session, request };
}

describe("V2′ 结构端点最窄模拟路径", () => {
  it("结构读取→预览→影响→确认→备份写入→回执→重读；错误方法及令牌被拒绝", async () => {
    const fixture = await setup();
    const snapshot = (await fixture.request("/api/project/structure")).body.data;
    const shot = snapshot.nodes.find((node: any) => node.kind === "shot");
    const pre = await fixture.request("/api/project/structure/preview", "POST", { operations: [{ type: "rename", nodeId: shot.id, name: "端点新名" }] });
    expect(pre.body.ok).toBe(true);
    expect((await fixture.request(`/api/project/structure/preview/${pre.body.data.id}/impact`)).body.data.needsRecheck).toEqual([]);
    expect((await fixture.request("/api/project/structure/draft")).body.data.operations).toHaveLength(1);
    const applied = await fixture.request(`/api/project/structure/preview/${pre.body.data.id}/apply`, "POST", {
      fingerprint: pre.body.data.fingerprint, confirmationScope: pre.body.data.confirmationScope,
    });
    expect(applied.body.data.status).toBe("success");
    const receiptId = applied.body.data.id;
    expect((await fixture.request(`/api/project/structure/edits/${receiptId}`)).body.data.id).toBe(receiptId);
    expect((await fixture.request("/api/project/structure")).body.data.nodes.find((node: any) => node.kind === "shot").name).toBe("端点新名");
    expect((await fixture.request("/api/project/structure/preview", "GET")).status).toBe(405);
    expect((await fixture.request("/api/project/structure", "GET", undefined, "bad-token")).status).toBe(401);
  });

  it("新增第二分镜后删前清单列出节点和正式文件，并支持恢复删除前内容", async () => {
    const fixture = await setup();
    const snapshot = (await fixture.request("/api/project/structure")).body.data;
    const board = snapshot.nodes.find((node: any) => node.kind === "storyboard");
    const source = (await readFile(path.join(fixture.projectRoot, board.relPath), "utf8")).replace("关键帧 01", "关键帧 02");
    const additionResponse = await fixture.request("/api/project/structure/preview", "POST", { operations: [
      { type: "add", parentId: board.parentId, kind: "storyboard", id: randomUUID(), name: "第二段", content: source },
    ] });
    expect(additionResponse.body.ok, JSON.stringify(additionResponse.body)).toBe(true);
    const addition = additionResponse.body.data;
    const added = (await fixture.request(`/api/project/structure/preview/${addition.id}/apply`, "POST", {
      fingerprint: addition.fingerprint, confirmationScope: addition.confirmationScope,
    })).body.data;
    expect(added.status, added.error).toBe("success");
    const migrated = (await fixture.request("/api/project/structure")).body.data.nodes.find((node: any) => node.relPath === board.relPath);
    const preview = (await fixture.request("/api/project/structure/preview", "POST", { operations: [{ type: "delete", nodeId: migrated.id }] })).body.data;
    expect(preview.deletion.nodes).toContain(migrated.id);
    expect(preview.confirmationScope).toContain(migrated.relPath);
    expect(preview.deletion.confirmationScope).toEqual(preview.confirmationScope);
    expect(preview.deletion.backupPaths).toEqual(preview.backupPaths);
    expect((await fixture.request(`/api/project/structure/preview/${preview.id}/deletion`)).body.data.nodes).toContain(migrated.id);
    expect(await readFile(path.join(fixture.projectRoot, board.relPath), "utf8")).toContain("# 分镜-01");
    const applied = (await fixture.request(`/api/project/structure/preview/${preview.id}/apply`, "POST", { fingerprint: preview.fingerprint, confirmationScope: preview.confirmationScope })).body.data;
    expect(applied.status, applied.error).toBe("success");
    const restored = await fixture.request(`/api/project/structure/edits/${applied.id}/restore`, "POST", {
      fingerprint: applied.fingerprint, confirmationScope: applied.confirmationScope,
    });
    expect(restored.body.data.status, restored.body.data.restore?.error).toBe("rolled-back");
    expect((await fixture.request(`/api/project/structure/edits/${applied.id}`)).body.data.restore.status).toBe("success");
  });
});
