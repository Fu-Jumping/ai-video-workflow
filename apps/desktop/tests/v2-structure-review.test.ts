import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { mediaOutputDirectory, writeMediaRecord, type MediaRecord } from "ai-video-workflow/lib/media-records";
import { assembleContentTree } from "ai-video-workflow/lib/content-assemble";
import { createStructureEditor } from "../src/service/project/structure-editor.js";
import { readStructureSnapshot } from "../src/service/project/structure-model.js";
import { createCliProjectDataSource } from "../src/service/project/cli-data-source.js";
import { buildReviewQueueView } from "../src/service/project/review-queue.js";
import { applyMediaReview } from "../src/service/project/media-review.js";
import { createProjectSession } from "../src/service/project/session.js";
import { applyMediaSelection } from "../src/service/project/media-select.js";
import { buildSequenceTableView, writeSequenceTable } from "../src/service/project/sequence-store.js";
import { writeVideoCandidate } from "./helpers/e8-fixture.js";
import { createHealthCheckFixture, type HealthCheckFixture } from "./helpers/project-fixture.js";

const fixtures: HealthCheckFixture[] = [];
afterEach(() => { for (const fixture of fixtures.splice(0)) fixture.cleanup(); });

async function acceptedMedia(root: string): Promise<void> {
  const identity = { category: "keyframe" as const, objectId: "镜头-001", purpose: "关键帧-01" };
  const bytes = Buffer.from("local test candidate");
  const fileName = "candidate.png";
  const directory = path.join(root, mediaOutputDirectory(identity));
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, fileName), bytes);
  const record: MediaRecord = {
    identity, displayName: "测试关键帧", source: "generated", currentSelection: fileName,
    candidates: [{ version: 1, candidate: 1, fileName, platformStatus: "completed", downloadStatus: "downloaded",
      reviewStatus: "accepted", selected: true, sha256: createHash("sha256").update(bytes).digest("hex"), bytes: bytes.length }],
    createdAt: "2026-10-27T00:00:00.000Z", updatedAt: "2026-10-27T00:00:00.000Z",
  };
  await writeMediaRecord(root, record);
}

async function queue(root: string) {
  return buildReviewQueueView({ projectRoot: root, listPendingProposals: async () => [], directory: { displayNameById: new Map(), locationById: new Map() } });
}

describe("V2′ 结构派生重看", () => {
  it("纯改名不撤销审核；语境变化留原版且进入待重看，人工再次接受才解除", async () => {
    const fixture = await createHealthCheckFixture("v2-review");
    fixtures.push(fixture);
    await acceptedMedia(fixture.projectRoot);
    expect((await assembleContentTree(fixture.projectRoot, { skipBackup: true })).ok).toBe(true);
    const session = createProjectSession();
    expect((await session.openProject(fixture.projectRoot)).ok).toBe(true);
    const editor = createStructureEditor(fixture.projectRoot);
    const snapshot = await readStructureSnapshot(fixture.projectRoot);
    const shot = snapshot.nodes.find((node) => node.kind === "shot")!;
    const rename = await editor.prepare([{ type: "rename", nodeId: shot.id, name: "新名字" }]);
    expect((await editor.apply({ previewId: rename.id, fingerprint: rename.fingerprint, confirmationScope: rename.confirmationScope })).status).toBe("success");
    expect((await queue(fixture.projectRoot)).shots[0]?.reviewed).toBe(true);
    const preview = await editor.prepare([{ type: "set-context", nodeId: shot.id, context: "主人修改了本镜头的实际内容语境" }]);
    expect(preview.impact.needsRecheck).toEqual([expect.objectContaining({ reason: "context" })]);
    const receipt = await editor.apply({ previewId: preview.id, fingerprint: preview.fingerprint, confirmationScope: preview.confirmationScope });
    expect(receipt.status, receipt.error).toBe("success");
    expect(receipt.impact.shots?.[0]?.shotId).toBe("shot-001");
    const source = await createCliProjectDataSource(fixture.projectRoot);
    expect(source.getMediaAssets("shot-001").assets[0]?.humanState).toBe("needs-recheck");
    expect((await queue(fixture.projectRoot)).shots[0]?.reviewed).toBe(false);
    const recheck = await session.recheckList();
    expect(recheck.ok && recheck.data.shots[0]?.reasons.some((reason) => reason.kind === "structure-changed")).toBe(true);
    const decision = await applyMediaReview(fixture.projectRoot, { shotId: "shot-001", identityKey: "keyframe:shot-001/keyframe-01", version: 1, candidate: 1, decision: "accepted" });
    expect(decision.ok).toBe(true);
    expect((await queue(fixture.projectRoot)).shots[0]?.reviewed).toBe(true);
    const cleared = await session.recheckList();
    expect(cleared.ok && cleared.data.shots.some((entry) => entry.reasons.some((reason) => reason.kind === "structure-changed"))).toBe(false);
  });

  it("结构待重看透传顺序表和交付状态，显式重新选用视频后解除", async () => {
    const fixture = await createHealthCheckFixture("v2-video-review");
    fixtures.push(fixture);
    await writeVideoCandidate(fixture.projectRoot, "镜头-001", { version: 1, seconds: 3, reviewStatus: "accepted" });
    await assembleContentTree(fixture.projectRoot, { skipBackup: true });
    const table = await writeSequenceTable(fixture.projectRoot, { segments: [{ shotId: "shot-001", storyboardIds: ["storyboard-01"] }] });
    expect(table.ok).toBe(true);
    const editor = createStructureEditor(fixture.projectRoot);
    const shot = (await readStructureSnapshot(fixture.projectRoot)).nodes.find((node) => node.kind === "shot")!;
    const preview = await editor.prepare([{ type: "set-context", nodeId: shot.id, context: "重看本镜头" }]);
    const receipt = await editor.apply({ previewId: preview.id, fingerprint: preview.fingerprint, confirmationScope: preview.confirmationScope });
    expect(receipt.status, receipt.error).toBe("success");
    const changed = await buildSequenceTableView(fixture.projectRoot);
    expect(changed.ok && changed.view.segments[0]?.selection.status).toBe("unreviewed");
    const choice = await applyMediaSelection(fixture.projectRoot, {
      shotId: "shot-001", identityKey: "video:shot-001/视频", version: 1, candidate: 1,
    });
    expect(choice.ok).toBe(true);
    const reviewed = await buildSequenceTableView(fixture.projectRoot);
    expect(reviewed.ok && reviewed.view.segments[0]?.selection.status).toBe("accepted");
  });
});
