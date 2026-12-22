import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { startDesktopService } from "../src/service/main.js";
import { createSettingsRuntime } from "../src/service/settings/store.js";
import { recordGenerationFailure, readFailureStreak, unlockFailureStreak } from "../src/service/project/failure-streak.js";
import { createHealthCheckFixture } from "./helpers/project-fixture.js";

const cleanupQueue: Array<() => void | Promise<void>> = [];
const createFetchSpy = () => vi.spyOn(globalThis, "fetch");
let fetchSpy: ReturnType<typeof createFetchSpy> | null = null;

beforeEach(() => {
  fetchSpy = vi.spyOn(globalThis, "fetch");
});

afterEach(async () => {
  for (const [url] of fetchSpy?.mock.calls ?? []) {
    expect(String(url)).toMatch(/^http:\/\/127\.0\.0\.1(?::\d+)?\//u);
  }
  fetchSpy?.mockRestore();
  fetchSpy = null;
  for (const release of cleanupQueue.splice(0).reverse()) {
    await release();
  }
});

describe("B2-A Slice 4 运行时非对话 HTTP 闭环", () => {
  it("已下线旧 external-refs 端点返回 404/405，并保留 D-469 连败锁服务层解锁闭环", async () => {
    const fixture = await createHealthCheckFixture("b2a-http");
    cleanupQueue.push(fixture.cleanup);
    const settings = createSettingsRuntime({ directory: null, env: {} });
    const service = await startDesktopService({ settings, token: "b2a-http-token", announce: false, env: {} });
    cleanupQueue.push(() => service.close());

    const call = async (method: string, p: string, body?: unknown) => {
      const res = await fetch(`http://127.0.0.1:${service.port}${p}`, {
        method,
        headers: {
          authorization: "Bearer b2a-http-token",
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      return { status: res.status, body: (await res.json()) as Record<string, unknown> };
    };

    await call("POST", "/api/project/open", { path: fixture.projectRoot });

    // 1. 已退役的旧 V5 external-refs 端点不再暴露（返回 404/405）
    expect([404, 405]).toContain((await call("GET", "/api/project/external-refs")).status);
    expect([404, 405]).toContain((await call("POST", "/api/project/external-refs", { path: "ref.md" })).status);
    expect([404, 405]).toContain((await call("POST", "/api/project/external-refs/relink", { id: "ext-1", newPath: "ref.md" })).status);
    expect([404, 405]).toContain((await call("POST", "/api/project/external-refs/remove", { id: "ext-1" })).status);

    // 2. D-469 连败记录 + 服务层解锁（V6-M1 已撤除直生 HTTP 解锁端点）
    await recordGenerationFailure({ projectRoot: fixture.projectRoot, shotId: "shot-001", modality: "image", errorCode: "quality-reject", summary: "人物结构异常" });
    await recordGenerationFailure({ projectRoot: fixture.projectRoot, shotId: "shot-001", modality: "image", errorCode: "quality-reject", summary: "二次手部崩坏" });
    expect((await readFailureStreak(fixture.projectRoot, { shotId: "shot-001" })).anyLocked).toBe(true);

    const unlockedHttp = await call("POST", "/api/project/failure-streak/unlock", { shotId: "shot-001", modality: "image" });
    expect([404, 405]).toContain(unlockedHttp.status);
    const unlocked = await unlockFailureStreak({ projectRoot: fixture.projectRoot, shotId: "shot-001", modality: "image", trigger: "user-changed-direction" });
    expect(unlocked.length).toBeGreaterThanOrEqual(1);
    expect((await readFailureStreak(fixture.projectRoot, { shotId: "shot-001" })).anyLocked).toBe(false);
  });
});
