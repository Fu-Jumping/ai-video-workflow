import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import * as mediaRecords from "ai-video-workflow/lib/media-records";
import * as mediaReviewStore from "../src/service/persist/media-review-store.js";

import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import {
  mediaOutputDirectory, mediaRecordPath, readMediaRecord, writeMediaRecord,
} from "ai-video-workflow/lib/media-records";
import { applyMediaReview, mediaReviewInputSchema } from "../src/service/project/media-review.js";
import { applyMediaSelection } from "../src/service/project/media-select.js";
import { buildReviewQueueView } from "../src/service/project/review-queue.js";
import { createCliProjectDataSource } from "../src/service/project/cli-data-source.js";
import { collectMediaMarkedNeedsRecheck } from "../src/service/project/recheck.js";
import { buildSequenceTableView, writeSequenceTable } from "../src/service/project/sequence-store.js";
import { runExport } from "../src/service/tasks/export.js";
import { createE8Fixture, createFakeDraftGenerator, minimalMp4Buffer, writeVideoCandidate, type E8Fixture } from "./helpers/e8-fixture.js";

const fixtures: E8Fixture[] = [];
afterEach(() => vi.restoreAllMocks());
afterAll(() => { for (const fixture of fixtures.reverse()) fixture.cleanup(); });
const identity = { category: "video" as const, objectId: "镜头-001", purpose: "视频" };
const target = { shotId: "shot-001", identityKey: "video:shot-001/视频", version: 1, candidate: 1 };
const markerPath = (root: string) => path.join(root, ".avw", "media-review.json");
const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
async function fixture(name: string, reviewStatus: "accepted" | "unreviewed" = "unreviewed") {
  const result = await createE8Fixture(`vf-media-${name}`);
  fixtures.push(result);
  const fileName = await writeVideoCandidate(result.projectRoot, identity.objectId, { version: 1, seconds: 4, reviewStatus });
  return { root: result.projectRoot, fileName, filePath: path.join(result.projectRoot, mediaOutputDirectory(identity), fileName) };
}
async function queue(root: string) {
  return buildReviewQueueView({ projectRoot: root, listPendingProposals: async () => [], directory: { displayNameById: new Map(), locationById: new Map() } });
}
async function selection(root: string) {
  const result = await buildSequenceTableView(root);
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error(result.error.message);
  return result.view.segments[0]!.selection;
}
async function seedSequence(root: string) {
  const result = await writeSequenceTable(root, { segments: [{ shotId: "shot-001", storyboardIds: ["storyboard-01"] }] });
  expect(result.ok).toBe(true);
}
async function confirmedVersion(root: string): Promise<string> {
  const result = await buildSequenceTableView(root);
  if (!result.ok || result.view.sequenceFingerprint === null) throw new Error("导出夹具缺少已确认顺序表版本");
  return result.view.sequenceFingerprint;
}

describe("D26 媒体审核事实（真实磁盘，零生成额度）", () => {
  it("自动生成预选仍待审；读取素材、队列均不创建审核文件", async () => {
    const { root } = await fixture("automatic");
    rmSync(path.join(root, ".avw"), { recursive: true, force: true });
    const source = await createCliProjectDataSource(root);
    expect(source.getMediaAssets("shot-001").assets[0]?.humanState).toBe("waiting");
    expect((await queue(root)).shots[0]?.reviewed).toBe(false);
    expect(existsSync(markerPath(root))).toBe(false);
    expect(existsSync(path.dirname(markerPath(root)))).toBe(false);
  });

  it("人工选用在一次素材记录中互斥选用并审核，真实哈希锚定且旧候选不阻塞队列", async () => {
    const { root, fileName, filePath } = await fixture("select");
    await writeVideoCandidate(root, identity.objectId, { version: 2, seconds: 6, reviewStatus: "unreviewed" });
    const result = await applyMediaSelection(root, target);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.data.humanState).toBe("accepted");
    const record = await readMediaRecord(root, identity);
    expect(record?.currentSelection).toBe(fileName);
    expect(record?.candidates.map((candidate) => candidate.selected)).toEqual([true, false]);
    expect(record?.candidates[0]?.reviewStatus).toBe("accepted");
    expect(record?.candidates[0]?.sha256).toBe(hash(readFileSync(filePath)));
    expect((await queue(root)).shots[0]?.reviewed).toBe(true);
    const summary = (await createCliProjectDataSource(root)).getMediaStatus({ shotId: "shot-001" });
    expect(summary.readyAssets).toBe(1);
    expect(summary.pending).toEqual([]);
    expect(existsSync(markerPath(root))).toBe(false);
  });

  it("人工重看保留选用和原审核哈希，单独事实重进待审，交付为有说明的未审试用", async () => {
    const { root, fileName, filePath } = await fixture("recheck", "accepted");
    await seedSequence(root);
    const result = await applyMediaReview(root, { ...target, decision: "needs-recheck" });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.data.humanState).toBe("needs-recheck");
    const record = await readMediaRecord(root, identity);
    expect(record?.currentSelection).toBe(fileName);
    expect(record?.candidates[0]).toMatchObject({ selected: true, reviewStatus: "unreviewed", sha256: hash(readFileSync(filePath)) });
    const raw = readFileSync(markerPath(root), "utf8");
    expect(raw.endsWith("\n")).toBe(true);
    expect(raw).not.toContain("\r");
    expect(JSON.parse(raw)).toMatchObject({ schemaVersion: 1, needsRecheck: [{ identityKey: target.identityKey, version: 1, candidate: 1, fileName }] });
    expect((await queue(root)).shots[0]?.reviewed).toBe(false);
    const source = await createCliProjectDataSource(root);
    expect(source.getMediaStatus({ shotId: "shot-001" }).readyAssets).toBe(0);
    expect((await collectMediaMarkedNeedsRecheck(root)).get("shot-001")).toHaveLength(1);
    expect(await selection(root)).toMatchObject({ status: "unreviewed", fileName, reviewReason: "需要重看" });
    const exported = await runExport({ projectRoot: root, input: { sequenceFingerprint: await confirmedVersion(root) }, signal: new AbortController().signal, onStageUpdate: async () => {}, draftGenerator: async () => ({ generated: false, degraded: true, reason: "本地夹具" }) });
    expect(exported.ok).toBe(true);
    if (exported.ok) {
      expect(exported.data.segments.unreviewed).toBe(1);
      expect(readFileSync(exported.data.manifestPath, "utf8")).toContain("需要重看");
    }
  });

  it("重新通过清除重看标记并锚定当前文件，不把 marker 写进 note", async () => {
    const { root, filePath } = await fixture("accept", "accepted");
    await applyMediaReview(root, { ...target, decision: "needs-recheck" });
    writeFileSync(filePath, minimalMp4Buffer(8));
    const result = await applyMediaReview(root, { ...target, decision: "accepted" });
    expect(result.ok).toBe(true);
    const record = await readMediaRecord(root, identity);
    expect(record?.candidates[0]).toMatchObject({ reviewStatus: "accepted", sha256: hash(readFileSync(filePath)) });
    expect(record?.candidates[0]?.note).toBeUndefined();
    expect(JSON.parse(readFileSync(markerPath(root), "utf8")).needsRecheck).toEqual([]);
    expect((await queue(root)).shots[0]?.reviewed).toBe(true);
  });

  it("不采用是独立决定，清选用与 marker，保留历史其他候选但不自动代选", async () => {
    const { root } = await fixture("reject", "accepted");
    await writeVideoCandidate(root, identity.objectId, { version: 2, seconds: 6, selected: false, reviewStatus: "accepted" });
    await applyMediaSelection(root, target);
    await applyMediaReview(root, { ...target, decision: "needs-recheck" });
    const input = mediaReviewInputSchema.parse({ ...target, decision: "rejected" });
    const result = await applyMediaReview(root, input);
    expect(result.ok).toBe(true);
    const record = await readMediaRecord(root, identity);
    expect(record?.currentSelection).toBeUndefined();
    expect(record?.candidates.every((candidate) => !candidate.selected)).toBe(true);
    expect(record?.candidates[0]?.reviewStatus).toBe("rejected");
    expect(JSON.parse(readFileSync(markerPath(root), "utf8")).needsRecheck).toEqual([]);
    await seedSequence(root);
    expect((await selection(root)).status).toBe("missing");
    const source = await createCliProjectDataSource(root);
    expect(source.getMediaStatus({ shotId: "shot-001" }).readyAssets).toBe(0);
    expect(source.getMediaStatus({ shotId: "shot-001" }).pending.length).toBeGreaterThan(0);
  });

  it("旧 accepted 没有审核哈希不能已审；漂移文件需重看，导出现场重算哈希", async () => {
    const { root, filePath } = await fixture("hash", "accepted");
    const record = (await readMediaRecord(root, identity))!;
    const { sha256: _old, ...withoutHash } = record.candidates[0]!;
    await writeMediaRecord(root, { ...record, candidates: [withoutHash] });
    const oldView = (await createCliProjectDataSource(root)).getMediaAssets("shot-001").assets[0];
    expect(oldView?.humanState).toBe("waiting");
    expect(oldView?.reviewStatusLabel).not.toBe("已审可用");
    expect((await queue(root)).shots[0]?.reviewed).toBe(false);
    await applyMediaReview(root, { ...target, decision: "accepted" });
    await seedSequence(root);
    expect((await selection(root)).status).toBe("accepted");
    writeFileSync(filePath, minimalMp4Buffer(7));
    const driftView = (await createCliProjectDataSource(root)).getMediaAssets("shot-001").assets[0];
    expect(driftView?.reviewStatusLabel).not.toBe("已审可用");
    expect((await queue(root)).shots[0]?.records[0]?.assets[0]?.reviewStatusLabel).not.toBe("已审可用");
    expect((await selection(root)).status).toBe("unreviewed");
    const result = await runExport({ projectRoot: root, input: { sequenceFingerprint: await confirmedVersion(root) }, signal: new AbortController().signal, onStageUpdate: async () => {}, draftGenerator: async () => ({ generated: false, degraded: true, reason: "本地夹具" }) });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.data.segments.unreviewed).toBe(1);
  });

  it("导出复制前同名源变化时结构化失败，不把未经审核副本交付为已审", async () => {
    const { root, filePath } = await fixture("export-copy-drift", "accepted");
    await seedSequence(root);
    const reviewedHash = hash(readFileSync(filePath));
    const fake = createFakeDraftGenerator();
    const stageStatuses: string[][] = [];
    let changed = false;
    const result = await runExport({
      projectRoot: root, input: { sequenceFingerprint: await confirmedVersion(root) }, signal: new AbortController().signal, draftGenerator: fake.generator,
      onStageUpdate: async (stages) => {
        stageStatuses.push(stages.map((stage) => stage.status));
        if (!changed && stages[1]?.status === "running") {
          changed = true;
          writeFileSync(filePath, minimalMp4Buffer(8));
        }
      },
    });
    expect(changed).toBe(true);
    expect(hash(readFileSync(filePath))).not.toBe(reviewedHash);
    expect(result).toMatchObject({ ok: false, error: { code: "export-source-changed" } });
    expect(stageStatuses.at(-1)).toEqual(["done", "failed", "pending"]);
    expect(fake.requests).toEqual([]);
    for (const entry of readdirSync(path.join(root, "导出"))) {
      expect(existsSync(path.join(root, "导出", entry, "00_素材包清单.md"))).toBe(false);
    }
    expect((await readMediaRecord(root, identity))?.candidates[0]?.sha256).toBe(reviewedHash);
  });

  it("复制完成后源变化不影响已核对副本，时长、剪映源和清单使用同一快照", async () => {
    const { root, fileName, filePath } = await fixture("export-copy-stable", "accepted");
    await seedSequence(root);
    const reviewedHash = hash(readFileSync(filePath));
    const fake = createFakeDraftGenerator();
    const result = await runExport({
      projectRoot: root, input: { sequenceFingerprint: await confirmedVersion(root) }, signal: new AbortController().signal, draftGenerator: fake.generator,
      onStageUpdate: async (stages) => {
        if (stages[2]?.status === "running") writeFileSync(filePath, minimalMp4Buffer(8));
      },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.error.message);
    const copiedPath = path.join(result.data.exportDir, "01_镜头-001", fileName);
    expect(hash(readFileSync(copiedPath))).toBe(reviewedHash);
    expect(hash(readFileSync(filePath))).not.toBe(reviewedHash);
    const segment = fake.requests[0]!.segments[0]!.segment;
    expect(segment.sourceAbsolutePath).toBe(copiedPath);
    expect(hash(readFileSync(segment.sourceAbsolutePath))).toBe(reviewedHash);
    expect(segment.durationMicros).toBe(4_000_000);
    expect(segment.row.availability).toBe("accepted");
    expect(result.data.totalDurationSeconds).toBe(4);
    expect(result.data.segments).toEqual({ total: 1, copied: 1, missing: 0, unreviewed: 0 });
    expect(readFileSync(result.data.manifestPath, "utf8")).toContain("4.0 秒（00:00.0 – 00:04.0）");
    expect(readFileSync(result.data.manifestPath, "utf8")).toContain("✅ 已审可用");
    expect(readFileSync(result.data.instructionsPath, "utf8")).toContain("4.0 秒");
  });

  it.each(["{broken", JSON.stringify({ schemaVersion: 2, updatedAt: "bad", needsRecheck: [] })])("坏 marker 保留原字节，全部读面保守待审且拒绝可能清事实的写入：%s", async (raw) => {
    const { root } = await fixture("invalid", "accepted");
    mkdirSync(path.dirname(markerPath(root)), { recursive: true });
    writeFileSync(markerPath(root), raw);
    const mediaBefore = readFileSync(path.join(root, mediaRecordPath(identity)));
    const source = await createCliProjectDataSource(root);
    expect(source.getMediaStatus({}).readyAssets).toBe(0);
    expect(source.getMediaAssets("shot-001").assets[0]?.reviewStatusLabel).not.toBe("已审可用");
    expect(source.snapshot.warnings.join(" ")).toContain("媒体审核");
    expect((await queue(root)).shots[0]?.reviewed).toBe(false);
    await seedSequence(root);
    expect((await selection(root)).status).toBe("unreviewed");
    expect((await applyMediaSelection(root, target)).ok).toBe(false);
    expect((await applyMediaReview(root, { ...target, decision: "accepted" })).ok).toBe(false);
    expect((await applyMediaReview(root, { ...target, decision: "needs-recheck" })).ok).toBe(false);
    expect(readFileSync(markerPath(root), "utf8")).toBe(raw);
    expect(readFileSync(path.join(root, mediaRecordPath(identity)))).toEqual(mediaBefore);
  });

  it("不同项目相同候选标记隔离，读取从不写入另一项目", async () => {
    const a = await fixture("isolation-a", "accepted");
    const b = await fixture("isolation-b", "accepted");
    await Promise.all([applyMediaReview(a.root, { ...target, decision: "needs-recheck" }), applyMediaSelection(b.root, target)]);
    expect((await queue(a.root)).shots[0]?.reviewed).toBe(false);
    expect((await queue(b.root)).shots[0]?.reviewed).toBe(true);
    expect(existsSync(markerPath(b.root))).toBe(false);
  });

  it("重复重看不重复登记，坏的规范身份或重复事实不被空文件覆盖", async () => {
    const { root } = await fixture("identity", "accepted");
    await applyMediaReview(root, { ...target, decision: "needs-recheck" });
    await applyMediaReview(root, { ...target, identityKey: "video:镜头-001/视频", decision: "needs-recheck" });
    const stored = JSON.parse(readFileSync(markerPath(root), "utf8"));
    expect(stored.needsRecheck).toHaveLength(1);
    const raw = JSON.stringify({ ...stored, needsRecheck: [stored.needsRecheck[0], stored.needsRecheck[0]] });
    writeFileSync(markerPath(root), raw);
    expect((await applyMediaSelection(root, target)).ok).toBe(false);
    expect(readFileSync(markerPath(root), "utf8")).toBe(raw);
  });

  for (const kind of ["directory", "file"] as const) {
  it(`媒体审核 ${kind} 链接逃逸必须拒绝读写，保留外部原字节`, async (context) => {
    const { root } = await fixture(`escape-${kind}`, "accepted");
    const outsideDirectory = path.join(path.dirname(root), "outside-review");
    mkdirSync(outsideDirectory, { recursive: true });
    const outside = path.join(outsideDirectory, "media-review.json");
    const raw = '{"schemaVersion":1,"updatedAt":"fixture","needsRecheck":[]}\n';
    writeFileSync(outside, raw);
    const before = readFileSync(path.join(root, mediaRecordPath(identity)));
    try {
      if (kind === "directory") {
        rmSync(path.dirname(markerPath(root)), { recursive: true, force: true });
        symlinkSync(outsideDirectory, path.dirname(markerPath(root)), "junction");
      } else {
        mkdirSync(path.dirname(markerPath(root)), { recursive: true });
        symlinkSync(outside, markerPath(root), "file");
      }
    } catch (error) {
      if (kind === "file" && ["EPERM", "EACCES", "ENOSYS"].includes((error as NodeJS.ErrnoException).code ?? "")) {
        context.skip();
        return;
      }
      throw error;
    }
    expect((await mediaReviewStore.readMediaReviewStore(root)).status).toBe("invalid");
    expect((await createCliProjectDataSource(root)).getMediaStatus({}).readyAssets).toBe(0);
    expect((await applyMediaSelection(root, target)).ok).toBe(false);
    expect((await applyMediaReview(root, { ...target, decision: "needs-recheck" })).ok).toBe(false);
    expect(readFileSync(outside, "utf8")).toBe(raw);
    expect(readFileSync(path.join(root, mediaRecordPath(identity)))).toEqual(before);
  });
  }

  it("先写 marker 后媒体写失败仍保守待审，部分失败明报并保留原媒体记录", async () => {
    const { root } = await fixture("partial-recheck", "accepted");
    const recordPath = path.join(root, mediaRecordPath(identity));
    const before = readFileSync(recordPath);
    vi.spyOn(mediaRecords, "writeMediaRecord").mockRejectedValueOnce(new Error("fixture media write failed"));
    const result = await applyMediaReview(root, { ...target, decision: "needs-recheck" });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).toContain("部分");
    expect(readFileSync(recordPath)).toEqual(before);
    expect(JSON.parse(readFileSync(markerPath(root), "utf8")).needsRecheck).toHaveLength(1);
    expect((await queue(root)).shots[0]?.reviewed).toBe(false);
  });

  it("接受后清 marker 失败不回报已审成功；拒绝优先于残留 marker", async () => {
    const { root } = await fixture("partial-clear", "accepted");
    await applyMediaReview(root, { ...target, decision: "needs-recheck" });
    vi.spyOn(mediaReviewStore, "clearMediaNeedsRecheck").mockRejectedValue(new Error("fixture marker clear failed"));
    const accepted = await applyMediaSelection(root, target);
    expect(accepted.ok).toBe(false);
    expect((await readMediaRecord(root, identity))?.candidates[0]?.reviewStatus).toBe("accepted");
    expect((await queue(root)).shots[0]?.reviewed).toBe(false);
    const rejected = await applyMediaReview(root, mediaReviewInputSchema.parse({ ...target, decision: "rejected" }));
    expect(rejected.ok).toBe(false);
    const assets = (await createCliProjectDataSource(root)).getMediaAssets("shot-001").assets;
    expect(assets[0]?.humanState).toBe("not-ready");
    expect((await collectMediaMarkedNeedsRecheck(root)).size).toBe(0);
  });
});
