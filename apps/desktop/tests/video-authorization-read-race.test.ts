import { rename } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createHealthCheckFixture, type HealthCheckFixture } from "./helpers/project-fixture.js";
import { createCliProjectDataSource } from "../src/service/project/cli-data-source.js";
import { readStoryboardReview } from "../src/service/project/storyboard-review.js";
import { saveStoryboard } from "../src/service/project/storyboard-write.js";
import { createTaskManager } from "../src/service/tasks/manager.js";
import { createMockGenerationPlatform } from "../src/service/tasks/mock-platform.js";

const fixtures: HealthCheckFixture[] = [];
afterEach(() => { for (const fixture of fixtures.splice(0)) fixture.cleanup(); });

const hooks = vi.hoisted(() => ({ afterTreeRead: null as null | (() => Promise<void>) }));
vi.mock("ai-video-workflow/lib/content-tree", async (original) => {
  const mod = await original<typeof import("ai-video-workflow/lib/content-tree")>();
  return {
    ...mod,
    async buildContentTree(...args: Parameters<typeof mod.buildContentTree>) {
      const tree = await mod.buildContentTree(...args);
      const callback = hooks.afterTreeRead;
      if (callback !== null) { hooks.afterTreeRead = null; await callback(); }
      return tree;
    },
  };
});

async function setup() {
  const fixture = await createHealthCheckFixture("video-preflight");
  fixtures.push(fixture);
  const manager = await createTaskManager({
    projectRoot: fixture.projectRoot,
    generationPlatform: createMockGenerationPlatform({ timings: { queueDelayMs: 0, generateDelayMs: 0 } }),
  });
  async function setDuration(seconds: number) {
    const source = await createCliProjectDataSource(fixture.projectRoot);
    const view = await readStoryboardReview(fixture.projectRoot, source.snapshot);
    const shot = view.scenes[0]!.groups[0]!.shots[0]!;
    const segment = shot.segments[0]!;
    const result = await saveStoryboard(fixture.projectRoot, source.snapshot, {
      shotId: shot.shotId,
      baseline: { summarySha256: shot.summarySha256, segments: shot.segments.map(({ relPath, sha256 }) => ({ relPath, sha256 })) },
      segments: [{ relPath: segment.relPath, fields: { durationSeconds: seconds } }],
    });
    expect(result.receipt.status, result.receipt.error).toBe("success");
    return { segmentPath: path.join(fixture.projectRoot, segment.relPath), seconds };
  }
  function prepare(duration: string, model = "seedance-2.0") {
    return manager.prepareGenerationBatch({ items: [
      { objectId: "镜头-001", category: "video", purpose: "视频", prompt: "本机预览，不提交。", count: 1, scenario: "success", duration, model },
    ] });
  }
  return { ...fixture, manager, setDuration, prepare };
}

describe("视频授权重验的读取失败与占用释放", () => {
  it("预览后重验期间源文件瞬时不可读，返回重新读取提示并释放占用，恢复后可重试", async () => {
    const { setDuration, prepare, manager } = await setup();
    const { segmentPath } = await setDuration(5);
    const prepared = await prepare("5");
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) return;
    const offlinePath = segmentPath + ".temporarily-unavailable";
    let moved = false;
    hooks.afterTreeRead = async () => { await rename(segmentPath, offlinePath); moved = true; };
    let first: string;
    let firstMessage = "";
    try {
      const check = await manager.authorizeGenerationBatch({ authorized: true, authorizedBy: "模拟授权", snapshot: prepared.data });
      first = check.ok ? "accepted" : check.error.code;
      if (!check.ok) firstMessage = check.error.message;
    } catch (error) {
      first = "unhandled:" + (error as NodeJS.ErrnoException).code;
    } finally {
      hooks.afterTreeRead = null;
      if (moved) await rename(offlinePath, segmentPath);
    }
    expect(moved).toBe(true);
    expect(first).toBe("generation-authorization-stale");
    expect(firstMessage).toContain("重新读取分镜");
    expect(firstMessage).toContain("重新预览");
    expect(manager.listTasks()).toHaveLength(0);
    const retry = await manager.authorizeGenerationBatch({ authorized: true, authorizedBy: "模拟授权", snapshot: prepared.data });
    if (retry.ok) await manager.whenSettled();
    expect(retry.ok).toBe(true);
    expect(manager.listTasks()).toHaveLength(1);
  });
});
