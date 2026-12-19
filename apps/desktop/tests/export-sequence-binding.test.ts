import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, expect, it, vi } from "vitest";
import { runExport, validateExportBinding } from "../src/service/tasks/export.js";
import { createTaskManager } from "../src/service/tasks/manager.js";
import { writeSequenceTable } from "../src/service/project/sequence-store.js";
import { createE8Fixture, createFakeDraftGenerator, writeVideoCandidate, type E8Fixture } from "./helpers/e8-fixture.js";

const fixtures: E8Fixture[] = [];
afterAll(() => fixtures.forEach((fixture) => fixture.cleanup()));

it("缺少版本和版本漂移均结构化拒绝，零产物", async () => {
  const fixture = await createE8Fixture("binding-conflict"); fixtures.push(fixture);
  const formal = await writeSequenceTable(fixture.projectRoot, { segments: [{ shotId: "shot-001", storyboardIds: [] }] });
  if (!formal.ok) throw new Error(formal.error.message);
  expect(await validateExportBinding(fixture.projectRoot, {})).toMatchObject({ ok: false, error: { code: "export-sequence-version-required" } });
  expect(await validateExportBinding(fixture.projectRoot, { sequenceFingerprint: "0".repeat(64) })).toMatchObject({ ok: false, error: { code: "export-sequence-version-conflict" } });
  expect(existsSync(path.join(fixture.projectRoot, "导出"))).toBe(false);
});

it("执行重新校验，回执与包内快照固定版本；后续变化不追踪", async () => {
  const fixture = await createE8Fixture("binding-snapshot"); fixtures.push(fixture);
  await writeVideoCandidate(fixture.projectRoot, "镜头-001", { version: 1, seconds: 4, reviewStatus: "accepted" });
  const formal = await writeSequenceTable(fixture.projectRoot, { segments: [{ shotId: "shot-001", storyboardIds: [], trimEndSeconds: 2 }] });
  if (!formal.ok) throw new Error(formal.error.message);
  const fake = createFakeDraftGenerator();
  const context = { projectRoot: fixture.projectRoot, input: { sequenceFingerprint: formal.view.sequenceFingerprint! }, signal: new AbortController().signal, onStageUpdate: vi.fn(), draftGenerator: fake.generator };
  const result = await runExport(context);
  expect(result.ok).toBe(true);
  if (!result.ok) return;
  expect(result.data.sequenceFingerprint).toBe(formal.view.sequenceFingerprint);
  expect(result.data.sequenceUpdatedAt).toBe(formal.view.updatedAt);
  const file = path.join(result.data.exportDir, "顺序表快照.json");
  const snapshot = readFileSync(file, "utf8");
  expect(JSON.parse(snapshot)).toMatchObject({ schemaVersion: 2, sequenceFingerprint: formal.view.sequenceFingerprint, usages: [{ order: 1, shotId: "shot-001", storyboardIds: [], trimEndSeconds: 2 }] });
  expect(snapshot).not.toContain(fixture.projectRoot);
  expect(readFileSync(result.data.manifestPath, "utf8")).toContain(formal.view.sequenceFingerprint!);
  await writeSequenceTable(fixture.projectRoot, { segments: [] });
  expect(readFileSync(file, "utf8")).toBe(snapshot);
  expect(await runExport(context)).toMatchObject({ ok: false, error: { code: "export-sequence-version-conflict" } });
});

it("排队期间正式版本变化，执行阶段拒绝旧绑定且不落导出产物", async () => {
  const fixture = await createE8Fixture("binding-queued"); fixtures.push(fixture);
  const confirmed = await writeSequenceTable(fixture.projectRoot, { segments: [{ shotId: "shot-001", storyboardIds: [] }] });
  if (!confirmed.ok) throw new Error(confirmed.error.message);
  let unblock!: () => void;
  let healthStarted!: () => void;
  const held = new Promise<void>((resolve) => { unblock = resolve; });
  const entered = new Promise<void>((resolve) => { healthStarted = resolve; });
  const generator = vi.fn(async () => ({ generated: false as const, degraded: true as const, reason: "本地模拟" }));
  const manager = await createTaskManager({ projectRoot: fixture.projectRoot, runHealthCheckImpl: async () => {
    healthStarted();
    await held;
    return { ok: true, data: { note: "本地模拟" } };
  }, exportDraftGenerator: generator });
  const health = await manager.triggerHealthCheck();
  expect(health.ok).toBe(true);
  await entered;
  const submitted = await manager.triggerExport({ sequenceFingerprint: confirmed.view.sequenceFingerprint! });
  expect(submitted.ok).toBe(true);
  if (!submitted.ok) { unblock(); return; }
  await writeSequenceTable(fixture.projectRoot, { segments: [{ shotId: "shot-002", storyboardIds: [] }] });
  unblock();
  await manager.whenSettled();
  expect(manager.getTask(submitted.data.id)?.result).toMatchObject({ ok: false, error: { code: "export-sequence-version-conflict" } });
  expect(existsSync(path.join(fixture.projectRoot, "导出"))).toBe(false);
  expect(generator).not.toHaveBeenCalled();
});
