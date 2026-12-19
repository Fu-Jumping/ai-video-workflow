import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { createHealthCheckFixture, type HealthCheckFixture } from "./helpers/project-fixture.js";
import { createCliProjectDataSource } from "../src/service/project/cli-data-source.js";
import { readStoryboardReview } from "../src/service/project/storyboard-review.js";
import { saveStoryboard } from "../src/service/project/storyboard-write.js";
import { createTaskManager } from "../src/service/tasks/manager.js";
import { createMockGenerationPlatform } from "../src/service/tasks/mock-platform.js";

const fixtures: HealthCheckFixture[] = [];
afterEach(() => { for (const fixture of fixtures.splice(0)) fixture.cleanup(); });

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
  function prepare(duration: string, model = "star-video2") {
    return manager.prepareGenerationBatch({ items: [
      { objectId: "镜头-001", category: "video", purpose: "视频", prompt: "本机预览，不提交。", count: 1, scenario: "success", duration, model },
    ] });
  }
  return { ...fixture, manager, setDuration, prepare };
}

describe("视频批次从正式镜头重验时长与模型", () => {
  it("20 秒正式时长拒绝不支持的 20 秒与缺时长请求，并允许模型范围内适配（5 秒）", async () => {
    const { setDuration, prepare, manager } = await setup();
    await setDuration(20);
    const missing = await manager.prepareGenerationBatch({ items: [
      { objectId: "镜头-001", category: "video", purpose: "视频", prompt: "本机预览，不提交。", count: 1, scenario: "success", model: "star-video2" },
    ] });
    expect(missing.ok).toBe(false);
    const unsupported = await prepare("20");
    expect(unsupported.ok).toBe(false);
    if (!unsupported.ok) expect(unsupported.error.message).toContain("4—15 秒");
    expect(manager.listTasks()).toHaveLength(0);
    const adapted = await prepare("5");
    expect(adapted.ok, !adapted.ok ? adapted.error.message : "").toBe(true);
  });

  it("5 秒正式时长与支持模型可通过准备和授权，但只进入模拟任务", async () => {
    const { setDuration, prepare, manager } = await setup();
    await setDuration(5);
    const prepared = await prepare("5");
    expect(prepared.ok, !prepared.ok ? prepared.error.message : "").toBe(true);
    if (!prepared.ok) return;
    const authorized = await manager.authorizeGenerationBatch({ authorized: true, authorizedBy: "测试授权人", snapshot: prepared.data });
    expect(authorized.ok).toBe(true);
    if (!authorized.ok) return;
    expect(authorized.data.tasks).toHaveLength(1);
    await manager.whenSettled();
    expect(manager.listTasks()[0]?.generation?.item.duration).toBe("5");
  });

  it("预览后正式镜头内容被外部改动时，授权要求重新预览", async () => {
    const { setDuration, prepare, manager } = await setup();
    const { segmentPath } = await setDuration(5);
    const prepared = await prepare("5");
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) return;
    const current = await readFile(segmentPath, "utf8");
    await writeFile(segmentPath, current.replace("- 分镜时长：5 秒", "- 分镜时长：6 秒"), "utf8");
    const authorized = await manager.authorizeGenerationBatch({ authorized: true, authorizedBy: "测试授权人", snapshot: prepared.data });
    expect(authorized.ok).toBe(false);
    if (!authorized.ok) expect(authorized.error.message).toContain("重新");
    expect(manager.listTasks()).toHaveLength(0);
  });
});
