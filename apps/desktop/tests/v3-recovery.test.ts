import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { reserveMediaBatch } from "ai-video-workflow/lib/media-records";
import { afterAll, describe, expect, it, vi } from "vitest";
import { createTaskManager } from "../src/service/tasks/manager.js";
import { prepareSnapshot, simulatedUnitCost, type BatchTaskBinding } from "../src/service/tasks/batch-authorization.js";
import { createGenerationFacts, taskLedgerRow } from "../src/service/tasks/generation-facts.js";
import { appendTaskRecord } from "../src/service/tasks/jsonl.js";
import { createMockGenerationPlatform } from "../src/service/tasks/mock-platform.js";
import { initialGenerationStages } from "../src/service/tasks/generation.js";
import { createHealthCheckFixture, type HealthCheckFixture } from "./helpers/project-fixture.js";
import type { TaskRecordLine } from "../src/service/tasks/types.js";

const fixtures: HealthCheckFixture[] = [];
afterAll(() => fixtures.reverse().forEach((fixture) => fixture.cleanup()));
async function seed(accepted = false) {
  const fixture = await createHealthCheckFixture("v3-recovery");
  fixtures.push(fixture);
  const platform = createMockGenerationPlatform({ timings: { queueDelayMs: 0, generateDelayMs: 0 } });
  const snapshot = prepareSnapshot({ items: [{ objectId: "镜头-001", category: "keyframe", purpose: "关键帧-01", prompt: "恢复" }] });
  const id = randomUUID();
  const binding: BatchTaskBinding = { batchId: snapshot.id, snapshotFingerprint: snapshot.fingerprint, ordinal: 1, itemIndex: 0, item: snapshot.items[0]!, estimatedAmount: simulatedUnitCost(snapshot.items[0]!), concurrencyLimit: 2 };
  binding.concurrencyLimit = snapshot.concurrencyLimit;
  const facts = await createGenerationFacts(fixture.projectRoot);
  await facts.append({ kind: "batch", record: { snapshot, authorization: { authorizedBy: "用户", authorizedAt: snapshot.createdAt, taskIds: [id] } } });
  const job = accepted ? await platform.submit({ objectId: binding.item.objectId, category: binding.item.category, purpose: binding.item.purpose, prompt: binding.item.prompt, scenario: "success" }) : undefined;
  const line: TaskRecordLine = { id, at: snapshot.createdAt, type: "generation", state: "queued", authorizedBy: "用户", generation: binding, stages: initialGenerationStages(), ...(job === undefined ? {} : { platformReceipt: { platformTaskId: job.platformTaskId, submittedAt: job.submittedAt, platform: "mock" } }) };
  await appendTaskRecord(fixture.projectRoot, line);
  await facts.append({ kind: "ledger", row: taskLedgerRow({ ...line, flags: [], stages: initialGenerationStages(), createdAt: line.at, updatedAt: line.at }, binding) });
  return { fixture, platform, line, id };
}

describe("V3 重启恢复", () => {
  it("可核验的原批次与受理证据沿同一平台任务续传，不二次提交", async () => {
    const { fixture, platform, line, id } = await seed(true);
    const item = line.generation!.item;
    const batch = await reserveMediaBatch(fixture.projectRoot, { identity: { category: item.category, objectId: item.objectId, purpose: item.purpose }, mode: "generate", prompt: item.prompt, references: [], platform: "mock", submittedAt: line.platformReceipt!.submittedAt, taskId: id, expectedCount: 1, candidates: [], sources: [] });
    await appendTaskRecord(fixture.projectRoot, { ...line, state: "running", checkpoint: { receipt: line.platformReceipt!, mediaVersion: batch.version } });
    const submission = vi.spyOn(platform, "submit");
    const external = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("禁止真实外呼"));
    try {
      const manager = await createTaskManager({ projectRoot: fixture.projectRoot, generationPlatform: platform, generationPollIntervalMs: 1 });
      await manager.whenSettled();
      expect(manager.getTask(id)?.result).toMatchObject({ ok: true, data: { platformTaskId: line.platformReceipt!.platformTaskId, version: batch.version, reviewStatus: "unreviewed" } });
      expect((await manager.generationLedger()).rows[0]).toMatchObject({ status: "succeeded", settlement: "simulated", simulatedAmount: 12 });
      expect(submission).not.toHaveBeenCalled();
      expect(platform.listJobs()).toHaveLength(1);
      expect(external).not.toHaveBeenCalled();
    } finally { submission.mockRestore(); external.mockRestore(); }
  });
  it.each([false, true])("取消意图跨重启保留，已受理=%s", async (accepted) => {
    const { fixture, platform, line, id } = await seed(accepted);
    await appendTaskRecord(fixture.projectRoot, { ...line, cancelRequested: true });
    const polling = vi.spyOn(platform, "poll");
    const downloading = vi.spyOn(platform, "download");
    const manager = await createTaskManager({ projectRoot: fixture.projectRoot, generationPlatform: platform });
    await manager.whenSettled();
    expect(manager.getTask(id)?.flags).toEqual([accepted ? "abandoned" : "cancelled"]);
    expect((await manager.generationLedger()).rows[0]).toMatchObject({ status: accepted ? "abandoned" : "cancelled", settlement: accepted ? "unknown" : "not-charged" });
    expect(polling).not.toHaveBeenCalled();
    expect(downloading).not.toHaveBeenCalled();
    expect(platform.listJobs()).toHaveLength(accepted ? 1 : 0);
  });
  it("已归档优先恢复完成，文件损坏则不冒充成功", async () => {
    const { fixture } = await seed();
    const manager = await createTaskManager({ projectRoot: fixture.projectRoot, generationPlatform: createMockGenerationPlatform({ timings: { queueDelayMs: 0, generateDelayMs: 0 } }), generationPollIntervalMs: 1 });
    const prepared = await manager.prepareGenerationBatch({ items: [{ objectId: "镜头-002", category: "keyframe", purpose: "关键帧-01", prompt: "归档" }] });
    if (!prepared.ok) throw new Error(prepared.error.message);
    const accepted = await manager.authorizeGenerationBatch({ authorized: true, authorizedBy: "用户", snapshot: prepared.data });
    if (!accepted.ok) throw new Error(accepted.error.message);
    await manager.whenSettled();
    const task = manager.getTask(accepted.data.tasks[0]!.id)!;
    expect(task.result?.ok).toBe(true);
    const replay: TaskRecordLine = { ...task, at: task.updatedAt, state: "running", cancelRequested: true, result: undefined };
    await appendTaskRecord(fixture.projectRoot, replay);
    const recovered = await createTaskManager({ projectRoot: fixture.projectRoot });
    expect(recovered.getTask(task.id)).toMatchObject({ state: "finished", recovery: "completed-from-checkpoint", result: { ok: true }, flags: [] });
    const summary = task.result!.ok ? task.result!.data as { relativePath: string } : undefined;
    await writeFile(path.join(fixture.projectRoot, summary!.relativePath), "损坏文件", "utf8");
    await appendTaskRecord(fixture.projectRoot, { ...replay, cancelRequested: false });
    const corrupted = await createTaskManager({ projectRoot: fixture.projectRoot });
    expect(corrupted.getTask(task.id)).toMatchObject({ state: "finished", recovery: "accepted-interrupted", result: { ok: false }, flags: ["interrupted"] });
  });
  it("重放未提交任务为需重新授权，并对账既存 queued 账本", async () => {
    const { fixture, platform, id } = await seed();
    const manager = await createTaskManager({ projectRoot: fixture.projectRoot, generationPlatform: platform });
    expect(manager.getTask(id)).toMatchObject({ state: "finished", recovery: "reauthorization-required", flags: ["interrupted"] });
    expect((await manager.generationLedger()).rows[0]).toMatchObject({ status: "interrupted", settlement: "not-charged" });
    expect(platform.listJobs()).toHaveLength(0);
  });
  it("无可续传检查点时保留平台受理与未知结算，不重新提交", async () => {
    const { fixture, id } = await seed(true);
    const fresh = createMockGenerationPlatform();
    const manager = await createTaskManager({ projectRoot: fixture.projectRoot, generationPlatform: fresh });
    expect(manager.getTask(id)?.recovery).toBe("accepted-interrupted");
    expect((await manager.generationLedger()).rows[0]).toMatchObject({ status: "interrupted", settlement: "unknown" });
    expect(fresh.listJobs()).toHaveLength(0);
  });
  it("损坏授权绑定不得沿受理证据恢复", async () => {
    const { fixture, platform, line, id } = await seed(true);
    await appendTaskRecord(fixture.projectRoot, { ...line, generation: { ...line.generation!, item: { ...line.generation!.item, prompt: "被替换" } }, checkpoint: { receipt: line.platformReceipt!, mediaVersion: 1 } });
    const manager = await createTaskManager({ projectRoot: fixture.projectRoot, generationPlatform: platform, generationPollIntervalMs: 1 });
    await manager.whenSettled();
    expect(manager.getTask(id)?.recovery).toBe("reauthorization-required");
    expect(manager.getTask(id)?.result?.ok).not.toBe(true);
    expect(platform.listJobs()).toHaveLength(1);
  });
});
