import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { startDesktopService } from "../src/service/main.js";
import { createSettingsRuntime } from "../src/service/settings/store.js";
import { recordGenerationFailure, readFailureStreak, unlockFailureStreak } from "../src/service/project/failure-streak.js";
import { listExternalRefs } from "../src/service/project/external-refs.js";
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

function makeNonSystemExternalDir(): Promise<string> {
  return mkdtemp(path.join(os.homedir(), ".avw-test-ext-slice4-")).then((dir) => {
    cleanupQueue.push(() => rm(dir, { recursive: true, force: true }));
    return dir;
  });
}

describe("B2-A Slice 4 运行时非对话 HTTP 闭环", () => {
  it("D-469 连败锁 + HTTP 外部只读清单添加/读取/移除与解锁全链路", async () => {
    const fixture = await createHealthCheckFixture("b2a-http");
    cleanupQueue.push(fixture.cleanup);
    const settings = createSettingsRuntime({ directory: null, env: {} });
    const service = await startDesktopService({ settings, token: "b2a-http-token", announce: false, env: {} });
    cleanupQueue.push(() => service.close());

    const extDir = await makeNonSystemExternalDir();
    const extFile = path.join(extDir, "ext-guide.md");
    await writeFile(extFile, "# 外部摄影指导\n保持自然光。\n", "utf8");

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

    // 1. 外部只读授权/查询/移除 HTTP 端点
    const added = await call("POST", "/api/project/external-refs", { path: extFile, grant: "persistent", source: "settings" });
    expect(added.status).toBe(200);
    expect(added.body).toMatchObject({ ok: true, data: { ref: { label: "ext-guide.md", grant: "persistent" } } });
    const refId = ((added.body.data as { ref: { id: string } }).ref).id;
    expect((await call("GET", "/api/project/external-refs")).body).toMatchObject({ ok: true, data: { refs: [{ id: refId }] } });
    expect(await listExternalRefs(fixture.projectRoot)).toHaveLength(1);

    // 2. D-469 连败记录 + 服务层解锁（V6-M1 已撤除直生 HTTP 解锁端点）
    await recordGenerationFailure({ projectRoot: fixture.projectRoot, shotId: "shot-001", modality: "image", errorCode: "quality-reject", summary: "人物结构异常" });
    await recordGenerationFailure({ projectRoot: fixture.projectRoot, shotId: "shot-001", modality: "image", errorCode: "quality-reject", summary: "二次手部崩坏" });
    expect((await readFailureStreak(fixture.projectRoot, { shotId: "shot-001" })).anyLocked).toBe(true);

    const unlockedHttp = await call("POST", "/api/project/failure-streak/unlock", { shotId: "shot-001", modality: "image" });
    expect([404, 405]).toContain(unlockedHttp.status);
    const unlocked = await unlockFailureStreak({ projectRoot: fixture.projectRoot, shotId: "shot-001", modality: "image", trigger: "user-changed-direction" });
    expect(unlocked.length).toBeGreaterThanOrEqual(1);
    expect((await readFailureStreak(fixture.projectRoot, { shotId: "shot-001" })).anyLocked).toBe(false);

    // 3. 移除外部参考（绝不删除原文件）
    const removedRef = await call("POST", "/api/project/external-refs/remove", { id: refId });
    expect(removedRef.body).toMatchObject({ ok: true, data: { removed: true } });
    expect(existsSync(extFile)).toBe(true);
  });
});
