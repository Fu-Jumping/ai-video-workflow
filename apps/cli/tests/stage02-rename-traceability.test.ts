import fs from "fs-extra";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";

import { createProject } from "../src/lib/init.js";
import { recordLibtvOutcome } from "../src/lib/libtv/media-bridge.js";
import { ingestMediaFiles, resolveMediaIngestTarget } from "../src/lib/media-ingest.js";
import {
  existingMediaVersions,
  findExistingMediaFile,
  mediaFileSha256,
  readMediaRecord,
  resolveMediaFilePath,
  verifyMediaRecords,
  writeMediaRecord,
  type MediaIdentity
} from "../src/lib/media-records.js";
import { syncProject } from "../src/lib/sync.js";
import type { VerificationIssue } from "../src/lib/types.js";

const repoRoot = path.resolve(__dirname, "..", "..", "..");
const tempRoots: string[] = [];
const oldGroup = "镜头组-001_清晨邀约";
const newGroup = "镜头组-001_另一标题";
const oldMediaDir = "04_关键帧生成/场-001_云上早市/" + oldGroup + "/镜头-001_雾塔门前";
const newMediaDir = "04_关键帧生成/场-001_云上早市/" + newGroup + "/镜头-001_雾塔门前";
const oldFileName = "镜头-001_雾塔门前_关键帧-01_v001_c01.png";

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((dir) => fs.remove(dir)));
});

async function makeProject(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "avw-stage02-rename-"));
  tempRoots.push(root);
  await createProject({
    targetRoot: root,
    projectName: "rename-project",
    pack: "official-ai-video",
    ide: "codex",
    imagePlatform: "openai",
    videoPlatform: "seedance"
  });
  const projectRoot = path.join(root, "rename-project");
  await syncProject({ repoRoot, projectRoot, ide: "codex", pack: "official-ai-video" });
  return projectRoot;
}

async function seedScene(projectRoot: string, group: string, heading: string): Promise<void> {
  await fs.outputFile(
    path.join(projectRoot, "03_分镜与镜头/场-001_云上早市", group, "镜头-001_雾塔门前", "00_镜头-001_雾塔门前.md"),
    "# " + heading + "\n"
  );
}

async function seedOldRecord(projectRoot: string, includeCandidateDir: boolean): Promise<void> {
  await fs.outputFile(path.join(projectRoot, oldMediaDir, oldFileName), "old-file-bytes");
  const identity: MediaIdentity = {
    category: "keyframe",
    objectId: "镜头-001",
    purpose: "关键帧-01",
    shortTitle: "雾塔门前",
    mediaDir: oldMediaDir
  };
  await writeMediaRecord(projectRoot, {
    identity,
    displayName: "镜头-001 关键帧 01",
    source: "generated",
    currentSelection: oldFileName,
    candidates: [
      {
        version: 1,
        candidate: 1,
        fileName: oldFileName,
        platformStatus: "completed",
        downloadStatus: "downloaded",
        reviewStatus: "accepted",
        selected: true,
        bytes: "old-file-bytes".length,
        sha256: mediaFileSha256("old-file-bytes"),
        ...(includeCandidateDir ? { mediaDir: oldMediaDir } : {})
      }
    ],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z"
  });
}

function currentIdentity(projectRoot: string): Promise<MediaIdentity> {
  // 复用 ingest 的解析入口：它会从内容树取当前组目录与短标题。
  return resolveMediaIngestTarget(projectRoot, "镜头-001/关键帧-01");
}

describe("阶段二：跨镜头组改名回溯", () => {
  test("改名后旧候选原地可读、新文件写新目录、轮次不重排", async () => {
    const projectRoot = await makeProject();
    await seedScene(projectRoot, oldGroup, "镜头 001：雾塔门前");
    await seedOldRecord(projectRoot, false);
    const oldBytes = await fs.readFile(path.join(projectRoot, oldMediaDir, oldFileName));

    // 只改内容树目录名与短标题，绝不搬动已落盘文件。
    await fs.move(
      path.join(projectRoot, "03_分镜与镜头/场-001_云上早市", oldGroup),
      path.join(projectRoot, "03_分镜与镜头/场-001_云上早市", newGroup)
    );
    await seedScene(projectRoot, newGroup, "镜头 001：另一短标题");

    const identity = await currentIdentity(projectRoot);
    expect(identity.mediaDir).toBe(newMediaDir);

    const source = path.join(projectRoot, "..", "new-keyframe.png");
    await fs.writeFile(
      source,
      Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("new-file-bytes")])
    );
    const result = await ingestMediaFiles({
      projectRoot,
      targets: ["镜头-001/关键帧-01"],
      files: [source]
    });

    expect(result.items[0]!.version).toBe(2);
    expect(result.items[0]!.relativePath).toContain(newMediaDir + "/");
    expect(result.items[0]!.fileName).toContain("另一短标题");

    const record = await readMediaRecord(projectRoot, identity);
    expect(record?.identity.mediaDir).toBe(newMediaDir);
    expect(record?.candidates[0]).toMatchObject({ fileName: oldFileName, mediaDir: oldMediaDir, version: 1 });
    expect(record?.candidates[1]).toMatchObject({ mediaDir: newMediaDir, version: 2 });
    expect(await fs.readFile(path.join(projectRoot, oldMediaDir, oldFileName))).toEqual(oldBytes);

    const oldPath = await resolveMediaFilePath(projectRoot, record!.identity, record!.candidates[0]!, record!.candidates);
    expect(oldPath).toBe(path.join(projectRoot, oldMediaDir, oldFileName));
    expect(await findExistingMediaFile(projectRoot, identity, { fileName: oldFileName })).toBe(oldPath);
    expect(await existingMediaVersions(projectRoot, identity)).toEqual([1, 2]);

    const issues: VerificationIssue[] = [];
    await verifyMediaRecords(projectRoot, issues);
    expect(issues).toEqual([]);
  });

  test("LibTV 落盘同样冻结旧目录，不因新组名让旧候选失联", async () => {
    const projectRoot = await makeProject();
    await seedScene(projectRoot, oldGroup, "镜头 001：雾塔门前");
    await seedOldRecord(projectRoot, true);

    await fs.move(
      path.join(projectRoot, "03_分镜与镜头/场-001_云上早市", oldGroup),
      path.join(projectRoot, "03_分镜与镜头/场-001_云上早市", newGroup)
    );
    await seedScene(projectRoot, newGroup, "镜头 001：另一短标题");
    const identity = await currentIdentity(projectRoot);

    const newFileName = "镜头-001_另一短标题_关键帧-01_v002_c01.png";
    const newFilePath = path.join(projectRoot, newMediaDir, newFileName);
    await fs.outputFile(newFilePath, "libtv-file-bytes");
    await recordLibtvOutcome(projectRoot, {
      identity,
      displayName: "镜头-001 关键帧 01",
      prompt: "测试提示词",
      outcome: "saved",
      filePath: newFilePath,
      taskId: "task-002"
    });

    const record = await readMediaRecord(projectRoot, identity);
    expect(record?.candidates[0]).toMatchObject({ fileName: oldFileName, mediaDir: oldMediaDir });
    expect(record?.candidates[1]).toMatchObject({ fileName: newFileName, mediaDir: newMediaDir });
    expect(await fs.pathExists(path.join(projectRoot, oldMediaDir, oldFileName))).toBe(true);

    const issues: VerificationIssue[] = [];
    await verifyMediaRecords(projectRoot, issues);
    expect(issues).toEqual([]);
  });
});
