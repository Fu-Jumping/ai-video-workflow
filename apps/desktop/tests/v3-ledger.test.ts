import { afterAll, describe, expect, it, vi } from "vitest";
import { createTaskManager } from "../src/service/tasks/manager.js";
import { createMockGenerationPlatform } from "../src/service/tasks/mock-platform.js";
import { ledgerCsv, projectLedger } from "../src/service/tasks/generation-facts.js";
import { createHealthCheckFixture, type HealthCheckFixture } from "./helpers/project-fixture.js";

const fixtures: HealthCheckFixture[] = [];
afterAll(() => fixtures.reverse().forEach((fixture) => fixture.cleanup()));
describe("V3 模拟账本与全量历史", () => {
  it("多项付费失败不重试，逐笔/汇总/CSV一致，清理只隐藏历史", async () => {
    const network = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("禁止外呼"));
    try {
      const fixture = await createHealthCheckFixture("v3-ledger");
      fixtures.push(fixture);
      const platform = createMockGenerationPlatform({ timings: { queueDelayMs: 0, paymentFailDelayMs: 0 } });
      const manager = await createTaskManager({ projectRoot: fixture.projectRoot, generationPlatform: platform, generationPollIntervalMs: 1 });
      const allIds: string[] = [];
      for (let i = 0; i < 12; i += 1) {
        const prepared = await manager.prepareGenerationBatch({
          items: [{ objectId: "镜头-001", category: "keyframe", purpose: "关键帧-01", prompt: `模拟失败-${i + 1}`, count: 1, scenario: "payment-failed" }],
        });
        if (!prepared.ok) throw Error(prepared.error.message);
        const authorized = await manager.authorizeGenerationBatch({ authorized: true, authorizedBy: "用户", snapshot: prepared.data });
        expect(authorized.ok).toBe(true);
        if (authorized.ok) allIds.push(...authorized.data.tasks.map((t) => t.id));
      }
      await manager.whenSettled();
      expect(platform.listJobs()).toHaveLength(12);
      const ledger = await manager.generationLedger();
      expect(ledger.rows).toHaveLength(12);
      expect(ledger.summary).toEqual({
        count: 12,
        estimatedAmount: 144,
        simulatedAmount: 0,
        actualCreditsTotal: 0,
        realEstimatedAmount: 0,
        realActualCreditsTotal: 0,
        simulatedEstimatedAmount: 144,
        unknownCount: 0,
      });
      expect(ledger.byShot["镜头-001"]).toEqual(ledger.summary);
      expect(ledger.byType.keyframe).toEqual(ledger.summary);
      expect(ledger.rows.every((row) => row.status === "payment-failed" && row.settlement === "not-charged")).toBe(true);
      const exported = await manager.exportGenerationLedger();
      expect(exported.content).toBe(ledgerCsv(ledger));
      expect(exported.content.split("\r\n")).toHaveLength(13);
      ledger.rows[0]!.authorizedBy = "篡改";
      expect((await manager.generationLedger()).rows[0]!.authorizedBy).toBe("用户");
      expect(manager.queryTaskHistory({ limit: 5, offset: 10, type: "generation", state: "finished" }).tasks).toHaveLength(2);
      const ids = manager.listTasks().map((task) => task.id);
      expect(ids).toHaveLength(allIds.length);
      expect((await manager.clearTaskHistory(ids)).ok).toBe(true);
      const reopened = await createTaskManager({ projectRoot: fixture.projectRoot });
      expect(reopened.listTasks()).toHaveLength(0);
      expect(reopened.queryTaskHistory({ includeHidden: true }).total).toBe(12);
      expect((await reopened.generationLedger()).summary).toEqual(ledger.summary);
      expect(network).not.toHaveBeenCalled();
    } finally { network.mockRestore(); }
  });
  it("CSV转义公式，导出不执行单元格内容", () => {
    const view = projectLedger([{ taskId: "=cmd", batchId: "batch", snapshotFingerprint: "fp", objectId: "镜头", category: "keyframe", authorizedBy: "+用户", platform: "mock", model: "mock-v1", status: "succeeded", costKind: "simulated", estimatedAmount: 10, simulatedAmount: 10, settlement: "simulated", at: "now" }]);
    expect(ledgerCsv(view)).toContain("'=cmd");
    expect(ledgerCsv(view)).toContain("'+用户");
  });
});
