import { afterAll, expect, it } from "vitest";
import { createE8Fixture, writeVideoCandidate, type E8Fixture } from "./helpers/e8-fixture.js";
import { buildSequenceTableView, sequencePutInputSchema, writeSequenceTable } from "../src/service/project/sequence-store.js";
import { sequenceFingerprintOf } from "../src/service/project/sequence-store.js";

const fixtures: E8Fixture[] = [];
afterAll(() => fixtures.forEach((fixture) => fixture.cleanup()));

it("指纹按数组顺序，而非外部手改的 order 字段排序", () => {
  const first = { order: 1, usageId: "usage-001", shotId: "shot-001", storyboardIds: [], clipType: "video" as const };
  const second = { order: 2, usageId: "usage-002", shotId: "shot-002", storyboardIds: [], clipType: "video" as const };
  const table = { schemaVersion: 2 as const, updatedAt: "now", usages: [first, second], subtitles: [], audioTracksExtension: { tracks: [] } };
  expect(sequenceFingerprintOf(table)).not.toBe(sequenceFingerprintOf({ ...table, usages: [second, first] }));
});

it("确认指纹跟随片段内容而非更新时间或当前素材", async () => {
  const fixture = await createE8Fixture("version"); fixtures.push(fixture);
  const usages = [{ usageId: "u1", shotId: "shot-001", storyboardIds: ["storyboard-01"] }, { usageId: "u2", shotId: "shot-002", storyboardIds: [] }];
  const input = sequencePutInputSchema.parse({ usages });
  const first = await writeSequenceTable(fixture.projectRoot, input);
  expect(first.ok).toBe(true);
  if (!first.ok) return;
  const fingerprint = first.view.sequenceFingerprint;
  expect(fingerprint).toMatch(/^[0-9a-f]{64}$/u);
  const again = await writeSequenceTable(fixture.projectRoot, input);
  expect(again.ok && again.view.sequenceFingerprint).toBe(fingerprint);
  await writeVideoCandidate(fixture.projectRoot, "镜头-001", { version: 1, seconds: 4 });
  const mediaChanged = await buildSequenceTableView(fixture.projectRoot);
  expect(mediaChanged.ok && mediaChanged.view.sequenceFingerprint).toBe(fingerprint);
  const reversed = await writeSequenceTable(fixture.projectRoot, { usages: [...usages].reverse() });
  expect(reversed.ok && reversed.view.sequenceFingerprint).not.toBe(fingerprint);
  const trimmed = await writeSequenceTable(fixture.projectRoot, { usages: [{ usageId: "u1", shotId: "shot-001", storyboardIds: ["storyboard-01"], trimStartSeconds: 1 }, usages[1]!] });
  expect(trimmed.ok && trimmed.view.sequenceFingerprint).not.toBe(fingerprint);
});
