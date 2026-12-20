import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { afterAll, expect, it } from "vitest";
import { describeMediaFile, mediaOutputDirectory, writeMediaRecord } from "ai-video-workflow/lib/media-records";
import { buildStaticPreview, dialogueFromDocument } from "../src/service/project/static-preview.js";
import { writeSequenceTable } from "../src/service/project/sequence-store.js";
import { createE8Fixture, writeVideoCandidate, type E8Fixture } from "./helpers/e8-fixture.js";

const fixtures: E8Fixture[] = [];
afterAll(() => fixtures.forEach((fixture) => fixture.cleanup()));

it("明确台词小节和续行不夹带导演、心理及内部说明", () => {
  expect(dialogueFromDocument("# 分镜\n### 台词\n小林：你好。\n- 导演说明：低头表达压抑\n心理词：焦虑\n### 画面\n动作：抬头")).toBe("小林：你好。");
  expect(dialogueFromDocument("- 台词：你好。\n  内部说明：仅供镜头调度\n  不要在画面里说出来")).toBe("你好。");
});

it("顺序表驱动图像、多行台词、未审状态和裁切时长，只读不选择候选", async () => {
  const fixture = await createE8Fixture("static"); fixtures.push(fixture);
  const document = path.join(fixture.projectRoot, "03_分镜与镜头/场-001/镜头组-001/镜头-001/分镜-01.md");
  writeFileSync(document, readFileSync(document, "utf8").replace("## 二、", "- 台词：小林：你好。\n  小林：再见。\n- 内部说明：不能成为字幕\n\n## 二、"));
  const identity = { category: "keyframe" as const, objectId: "镜头-001", purpose: "关键帧-01" };
  const directory = path.join(fixture.projectRoot, mediaOutputDirectory(identity));
  mkdirSync(directory, { recursive: true });
  const fileName = "镜头-001_关键帧-01_v001_c01.png";
  writeFileSync(path.join(directory, fileName), Buffer.from("fixture-image"));
  const hash = await describeMediaFile(path.join(directory, fileName));
  const now = new Date().toISOString();
  await writeMediaRecord(fixture.projectRoot, { identity, displayName: "图", source: "imported", currentSelection: fileName, candidates: [{ version: 1, candidate: 1, fileName, selected: true, platformStatus: "completed", downloadStatus: "downloaded", reviewStatus: "unreviewed", sha256: hash!.sha256 }], createdAt: now, updatedAt: now });
  await writeVideoCandidate(fixture.projectRoot, "镜头-001", { version: 1, seconds: 5 });
  await writeSequenceTable(fixture.projectRoot, { segments: [{ shotId: "shot-001", storyboardIds: ["storyboard-01"], trimStartSeconds: 1, trimEndSeconds: 3 }] });
  const result = await buildStaticPreview(fixture.projectRoot, "confirmed");
  expect(result.ok).toBe(true);
  if (!result.ok) return;
  expect(result.data.segments[0]).toMatchObject({ order: 1, subtitle: "小林：你好。\n小林：再见。", plannedDurationSeconds: 2, durationKnown: true, image: { status: "available", fileName, humanState: "waiting", selectionStatus: "unreviewed" } });
  expect(result.data.segments[0]!.shotName).toBeTruthy();
  expect(result.data.segments[0]!.subtitle).not.toContain("内部说明");
});

it("拒绝、文件缺失和文件变化不回退选旧图，也不伪造已审核", async () => {
  const fixture = await createE8Fixture("static-image-boundaries"); fixtures.push(fixture);
  const identity = { category: "keyframe" as const, objectId: "镜头-001", purpose: "关键帧-01" };
  const directory = path.join(fixture.projectRoot, mediaOutputDirectory(identity));
  mkdirSync(directory, { recursive: true });
  const oldFile = "镜头-001_关键帧-01_v001_c01.png";
  const selectedFile = "镜头-001_关键帧-01_v002_c01.png";
  writeFileSync(path.join(directory, oldFile), Buffer.from("old-image"));
  const oldHash = (await describeMediaFile(path.join(directory, oldFile)))!.sha256;
  const now = new Date().toISOString();
  const candidates = (reviewStatus: "rejected" | "accepted") => [
    { version: 1, candidate: 1, fileName: oldFile, selected: false, platformStatus: "completed" as const, downloadStatus: "downloaded" as const, reviewStatus: "accepted" as const, sha256: oldHash },
    { version: 2, candidate: 1, fileName: selectedFile, selected: true, platformStatus: "completed" as const, downloadStatus: "downloaded" as const, reviewStatus, sha256: oldHash },
  ];
  const write = async (reviewStatus: "rejected" | "accepted") => writeMediaRecord(fixture.projectRoot, { identity, displayName: "图", source: "imported", currentSelection: selectedFile, candidates: candidates(reviewStatus), createdAt: now, updatedAt: now });
  await write("rejected");
  await writeVideoCandidate(fixture.projectRoot, "镜头-001", { version: 1, seconds: 4 });
  const table = await writeSequenceTable(fixture.projectRoot, { segments: [{ shotId: "shot-001", storyboardIds: ["storyboard-01"] }] });
  if (!table.ok) throw new Error(table.error.message);
  const readImage = async () => {
    const result = await buildStaticPreview(fixture.projectRoot, "confirmed");
    if (!result.ok) throw new Error(result.error.message);
    expect(result.data.sequenceFingerprint).toBe(table.view.sequenceFingerprint);
    return result.data.segments[0]!.image;
  };
  expect(await readImage()).toMatchObject({ status: "missing", fileName: selectedFile, reviewStatus: "rejected", selectionStatus: "missing" });
  await write("accepted");
  expect(await readImage()).toMatchObject({ status: "missing", fileName: selectedFile, selectionStatus: "missing", missingReason: expect.stringContaining("文件缺失") });
  writeFileSync(path.join(directory, selectedFile), Buffer.from("changed-image"));
  expect(await readImage()).toMatchObject({ status: "available", fileName: selectedFile, humanState: "needs-recheck", selectionStatus: "unreviewed", reviewReason: "文件已变化，需要重看" });
});

it("缺图保留顺序；无台词不伪造，未知时长不从目标时长捏造", async () => {
  const fixture = await createE8Fixture("missing"); fixtures.push(fixture);
  await writeSequenceTable(fixture.projectRoot, { segments: [{ shotId: "shot-002", storyboardIds: ["storyboard-01"], trimStartSeconds: 1, trimEndSeconds: 4 }, { shotId: "shot-001", storyboardIds: [] }] });
  const result = await buildStaticPreview(fixture.projectRoot, "confirmed");
  expect(result.ok).toBe(true);
  if (!result.ok) return;
  expect(result.data.segments.map((segment) => segment.shotId)).toEqual(["shot-002", "shot-001"]);
  expect(result.data.segments[0]).toMatchObject({ plannedDurationSeconds: 3, durationKnown: true, image: { status: "missing" }, subtitle: null });
  expect(result.data.segments[0]!.image.missingReason).toBeTruthy();
  expect(result.data.segments[1]).toMatchObject({ plannedDurationSeconds: null, durationKnown: false, subtitle: null });
  expect(result.data.totalDurationSeconds).toBeNull();
  expect(result.data.segments[1]!.missingSubtitleReason).toBeTruthy();
});
