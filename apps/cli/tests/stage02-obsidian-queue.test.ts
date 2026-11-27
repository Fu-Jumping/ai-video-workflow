import fs from "fs-extra";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";

import { createProject } from "../src/lib/init.js";
import {
  mediaFileSha256,
  writeMediaRecord,
  type MediaCandidateRecord,
  type MediaIdentity
} from "../src/lib/media-records.js";
import { renderMediaReviewFiles } from "../src/lib/obsidian/media-viewer.js";
import { mediaReviewIndexPath } from "../src/lib/obsidian/routes.js";

const tempRoots: string[] = [];
const mediaDir = "02_世界设定/_媒体/角色";
const identity: MediaIdentity = { category: "character", objectId: "角色-001", purpose: "三视图", mediaDir };

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((dir) => fs.remove(dir)));
});

async function makeProject(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "avw-stage02-queue-"));
  tempRoots.push(root);
  await createProject({
    targetRoot: root,
    projectName: "queue-project",
    pack: "official-ai-video",
    ide: "codex",
    imagePlatform: "openai",
    videoPlatform: "seedance"
  });
  return path.join(root, "queue-project");
}

async function seed(projectRoot: string): Promise<Record<number, string>> {
  const names: Record<number, string> = {};
  const candidates: MediaCandidateRecord[] = [];
  for (const version of [1, 2, 3, 4]) {
    const content = "candidate-" + version;
    const fileName = "角色-001_三视图_v" + String(version).padStart(3, "0") + "_c01.png";
    names[version] = fileName;
    await fs.outputFile(path.join(projectRoot, mediaDir, fileName), content);
    const overrides: Partial<MediaCandidateRecord> =
      version === 1
        ? { reviewStatus: "unreviewed", selected: false }
        : version === 2
          ? { reviewStatus: "unreviewed", selected: true }
          : version === 3
            ? { reviewStatus: "accepted", selected: true, sha256: "deadbeefdeadbeef" }
            : { reviewStatus: "accepted", selected: false, sha256: mediaFileSha256(content) };
    candidates.push({
      version,
      candidate: 1,
      fileName,
      platformStatus: "completed",
      downloadStatus: "downloaded",
      bytes: content.length,
      mediaDir,
      ...overrides,
      reviewStatus: overrides.reviewStatus ?? "unreviewed",
      selected: overrides.selected ?? false
    });
  }
  await writeMediaRecord(projectRoot, {
    identity,
    displayName: "角色-001 三视图",
    source: "generated",
    currentSelection: names[2],
    candidates,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-02T00:00:00.000Z"
  });
  return names;
}

describe("阶段二：Obsidian 待我审阅优先队列", () => {
  test("总览页新增两个优先分区，新落盘未审与需重看的候选各有直链，四态文案不变", async () => {
    const projectRoot = await makeProject();
    const names = await seed(projectRoot);

    const files = await renderMediaReviewFiles(projectRoot);
    const index = files.find((file) => file.vaultPath === mediaReviewIndexPath);
    expect(index).toBeDefined();
    const content = index!.content;

    expect(content).toContain("## 待我审阅 / 新落盘未审");
    expect(content).toContain("## 改过了需要重看");
    expect(content).toContain("- 人工审核：还没准备好 / 等你看 / 你已接受 / 改过了需要重看");
    expect(content).toContain("## 1. 角色");

    const waitingSection = content.split("## 待我审阅 / 新落盘未审")[1]!.split("## 改过了需要重看")[0]!;
    const recheckSection = content.split("## 改过了需要重看")[1]!.split("## 1. 角色")[0]!;
    expect(waitingSection).toContain(names[1]!);
    expect(waitingSection).toContain(names[2]!);
    expect(waitingSection).not.toContain(names[3]!);
    expect(recheckSection).toContain(names[3]!);
    expect(recheckSection).not.toContain(names[4]!);
    expect(waitingSection).toContain("  ![[");
    expect(waitingSection).not.toContain("!![[");

    const generatedPaths = new Set(files.map((file) => file.vaultPath));
    for (const match of content.matchAll(/\[\[([^\]|]+)\|/gu)) {
      const target = match[1]!;
      expect(generatedPaths.has(target + ".md")).toBe(true);
    }
  });

  test("没有素材记录时不生成任何审阅页，也不出现新分区", async () => {
    const projectRoot = await makeProject();
    expect(await renderMediaReviewFiles(projectRoot)).toEqual([]);
  });
});
