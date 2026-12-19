import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { afterAll, expect, it, vi } from "vitest";
import { createRequestHandler, evaluateAccess } from "../src/service/main.js";
import { createProjectSession } from "../src/service/project/session.js";
import { sequenceFilePath } from "../src/service/project/sequence-store.js";
import { createE8Fixture, type E8Fixture } from "./helpers/e8-fixture.js";

const fixtures: E8Fixture[] = [];
afterAll(() => fixtures.forEach((fixture) => fixture.cleanup()));

it("静态预演与导出 API strict、零外呼，正式确认/导出版本闭环", async () => {
  const fixture = await createE8Fixture("vs-http"); fixtures.push(fixture);
  const generator = vi.fn(async () => ({ generated: false as const, degraded: true as const, reason: "本地模拟" }));
  const session = createProjectSession({ env: {}, exportDraftGenerator: generator });
  const server = createServer(createRequestHandler({ token: "local-only", allowedOrigins: [] }, session));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const originalFetch = globalThis.fetch;
  const localFetch = vi.spyOn(globalThis, "fetch").mockImplementation((url, options) => {
    if (!String(url).startsWith(`${base}/`)) throw new Error("禁止外呼");
    return originalFetch(url, options);
  });
  const request = async (method: string, route: string, body?: unknown) => {
    const response = await fetch(`${base}${route}`, { method, headers: { authorization: "Bearer local-only", "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, body: await response.json() as any };
  };
  try {
    expect((await request("GET", "/api/static-preview?source=confirmed")).body.error.code).toBe("not-open");
    await request("POST", "/api/project/open", { path: fixture.projectRoot });
    expect((await request("GET", "/api/static-preview?source=confirmed")).body.data.segments).toEqual([]);
    expect(existsSync(sequenceFilePath(fixture.projectRoot))).toBe(false);
    for (const route of ["/api/static-preview?source=bad", "/api/static-preview?source=draft", "/api/static-preview?extra=1"]) expect((await request("GET", route)).status).toBe(400);
    expect((await request("GET", "/api/sequence/draft")).status).toBe(404);
    const segments = [{ shotId: "shot-001", storyboardIds: ["storyboard-01"], trimEndSeconds: 2 }];
    expect((await request("POST", "/api/export", {})).body.error.code).toBe("export-sequence-version-required");
    const confirmed = await request("PUT", "/api/sequence", { segments, expectedSequenceFingerprint: null });
    expect(confirmed.body.ok).toBe(true);
    const version = confirmed.body.data.sequenceFingerprint;
    expect((await request("GET", "/api/static-preview?source=confirmed")).body.data.sequenceFingerprint).toBe(version);
    expect((await request("POST", "/api/export", { sequenceFingerprint: version, extra: true })).status).toBe(400);
    const task = await request("POST", "/api/export", { sequenceFingerprint: version });
    expect(task.body.ok).toBe(true);
    await session.tasks!.whenSettled();
    expect(session.tasks!.getTask(task.body.data.id)?.result).toMatchObject({ ok: true, data: { sequenceFingerprint: version } });
    expect(localFetch.mock.calls.every(([url]) => String(url).startsWith(`${base}/`))).toBe(true);
    expect(generator).not.toHaveBeenCalled();
  } finally {
    localFetch.mockRestore();
    await new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); });
  }
});

it("新端点沿用鉴权与方法白名单", () => {
  const config = { token: "t", allowedOrigins: [] };
  for (const route of ["/api/sequence", "/api/static-preview"]) {
    expect(evaluateAccess({ method: "GET", path: route, origin: null, authorization: "Bearer t" }, config)).toEqual({ allowed: true });
    expect(evaluateAccess({ method: "DELETE", path: route, origin: null, authorization: "Bearer t" }, config)).toMatchObject({ allowed: false, status: 405 });
    expect(evaluateAccess({ method: "GET", path: route, origin: null, authorization: null }, config)).toMatchObject({ allowed: false, status: 401 });
  }
});
