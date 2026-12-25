import fs from "fs-extra";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";

import { createProject } from "../src/lib/init.js";
import { inspectProjectReferences } from "../src/lib/media-backup.js";
import {
  CorruptMediaRecordError,
  mediaFileSha256,
  readMediaRecord,
  verifyMediaRecords,
  writeMediaRecord,
  type MediaCandidateRecord,
  type MediaIdentity
} from "../src/lib/media-records.js";
import { pruneMediaFiles as runPrune, renderMediaPruneSummary } from "../src/lib/media-prune.js";
import { PROJECT_WRITE_LOCK_REL_PATH, withProjectFileLock } from "../src/lib/project-file-lock.js";
import type { VerificationIssue } from "../src/lib/types.js";

const tempRoots: string[] = [];
const mediaDir = "02_世界设定/_媒体/角色";
const identity: MediaIdentity = { category: "character", objectId: "角色-001", purpose: "三视图", mediaDir };

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(tempRoots.splice(0).map((dir) => fs.remove(dir)));
});

async function makeProject(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "avw-media-prune-"));
  tempRoots.push(root);
  await createProject({
    targetRoot: root,
    projectName: "prune-project",
    pack: "official-ai-video",
    ide: "codex",
    imagePlatform: "openai",
    videoPlatform: "seedance"
  });
  return path.join(root, "prune-project");
}

async function seedFile(projectRoot: string, version: number): Promise<string> {
  const fileName = "角色-001_三视图_v" + String(version).padStart(3, "0") + "_c01.png";
  const content = "file-" + version;
  await fs.outputFile(path.join(projectRoot, mediaDir, fileName), content);
  return fileName;
}

function candidate(fileName: string, version: number, overrides: Partial<MediaCandidateRecord> = {}): MediaCandidateRecord {
  return {
    version,
    candidate: 1,
    fileName,
    platformStatus: "completed",
    downloadStatus: "downloaded",
    reviewStatus: "unreviewed",
    selected: false,
    bytes: ("file-" + version).length,
    sha256: mediaFileSha256("file-" + version),
    mediaDir,
    ...overrides
  };
}

describe("阶段二：media prune 安全瘦身", () => {
  test("dry-run 只列出 rejected 且未选用的候选，不删文件也不改记录", async () => {
    const projectRoot = await makeProject();
    const rejected = await seedFile(projectRoot, 1);
    const kept = await seedFile(projectRoot, 2);
    await writeMediaRecord(projectRoot, {
      identity,
      displayName: "角色-001 三视图",
      source: "generated",
      currentSelection: kept,
      candidates: [
        candidate(rejected, 1, { reviewStatus: "rejected" }),
        candidate(kept, 2, { reviewStatus: "accepted", selected: true })
      ],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z"
    });

    const result = await runPrune({ projectRoot, dryRun: true });

    expect(result.items).toHaveLength(1);
    expect(result.items[0]!.candidate.fileName).toBe(rejected);
    expect(await fs.pathExists(path.join(projectRoot, mediaDir, rejected))).toBe(true);
    const record = await readMediaRecord(projectRoot, identity);
    expect(record?.candidates[0].downloadStatus).toBe("downloaded");
    expect(renderMediaPruneSummary(result)).toContain("这是预览");
  });

  test("真实清理只删废弃文件，保留元数据并把下载状态改为已清理", async () => {
    const projectRoot = await makeProject();
    const rejected = await seedFile(projectRoot, 1);
    const selected = await seedFile(projectRoot, 2);
    const unreviewed = await seedFile(projectRoot, 3);
    await writeMediaRecord(projectRoot, {
      identity,
      displayName: "角色-001 三视图",
      source: "generated",
      currentSelection: selected,
      candidates: [
        candidate(rejected, 1, { reviewStatus: "rejected", note: "人工判定不可用" }),
        candidate(selected, 2, { reviewStatus: "accepted", selected: true }),
        candidate(unreviewed, 3)
      ],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z"
    });

    const result = await runPrune({ projectRoot });
    const record = await readMediaRecord(projectRoot, identity);

    expect(result.items).toHaveLength(1);
    expect(await fs.pathExists(path.join(projectRoot, mediaDir, rejected))).toBe(false);
    expect(await fs.pathExists(path.join(projectRoot, mediaDir, selected))).toBe(true);
    expect(await fs.pathExists(path.join(projectRoot, mediaDir, unreviewed))).toBe(true);
    expect(record?.candidates[0]).toMatchObject({ downloadStatus: "pruned", reviewStatus: "rejected", selected: false });
    expect(record?.candidates[0].bytes).toBe(("file-1").length);
    expect(record?.candidates[0].sha256).toBe(mediaFileSha256("file-1"));
    expect(record?.candidates[0].note).toContain("人工判定不可用");
    expect(record?.candidates[0].note).toContain("已清理");
    expect(record?.currentSelection).toBe(selected);

    const issues: VerificationIssue[] = [];
    await verifyMediaRecords(projectRoot, issues);
    expect(issues).toEqual([]);

    const refs = await inspectProjectReferences(projectRoot);
    expect(refs.valid).toBe(true);
    expect(refs.issues).toEqual([]);
  });

  test("选用、当前选用、已审可用与未审候选一律不删", async () => {
    const projectRoot = await makeProject();
    const rejectedSelected = await seedFile(projectRoot, 1);
    const rejectedCurrent = await seedFile(projectRoot, 2);
    const accepted = await seedFile(projectRoot, 3);
    const unreviewed = await seedFile(projectRoot, 4);
    await writeMediaRecord(projectRoot, {
      identity,
      displayName: "角色-001 三视图",
      source: "generated",
      currentSelection: rejectedCurrent,
      candidates: [
        candidate(rejectedSelected, 1, { reviewStatus: "rejected", selected: true }),
        candidate(rejectedCurrent, 2, { reviewStatus: "rejected" }),
        candidate(accepted, 3, { reviewStatus: "accepted" }),
        candidate(unreviewed, 4)
      ],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z"
    });

    const result = await runPrune({ projectRoot });

    expect(result.items).toEqual([]);
    for (const fileName of [rejectedSelected, rejectedCurrent, accepted, unreviewed]) {
      expect(await fs.pathExists(path.join(projectRoot, mediaDir, fileName))).toBe(true);
    }
  });

  test("--keep-recent 保护最近轮次", async () => {
    const projectRoot = await makeProject();
    const older = await seedFile(projectRoot, 1);
    const newer = await seedFile(projectRoot, 2);
    await writeMediaRecord(projectRoot, {
      identity,
      displayName: "角色-001 三视图",
      source: "generated",
      candidates: [
        candidate(older, 1, { reviewStatus: "rejected" }),
        candidate(newer, 2, { reviewStatus: "rejected" })
      ],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z"
    });

    const result = await runPrune({ projectRoot, keepRecentVersions: 1 });

    expect(result.items.map((item) => item.candidate.fileName)).toEqual([older]);
    expect(await fs.pathExists(path.join(projectRoot, mediaDir, newer))).toBe(true);
    expect(result.skipped.some((line) => line.includes("最近轮次"))).toBe(true);
  });

  test("非法 keepRecentVersions 报错", async () => {
    const projectRoot = await makeProject();
    await expect(runPrune({ projectRoot, keepRecentVersions: -1 })).rejects.toThrow(/非负整数/u);
  });

  test("拒绝删除符号链接或 realpath 逃逸项目根的文件，并兼容 Windows 盘符大小写差异", async () => {
    const projectRoot = await makeProject();
    const rejected = await seedFile(projectRoot, 1);
    const targetPath = path.join(projectRoot, mediaDir, rejected);
    await writeMediaRecord(projectRoot, {
      identity,
      displayName: "角色-001 三视图",
      source: "generated",
      candidates: [candidate(rejected, 1, { reviewStatus: "rejected" })],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z"
    });

    // 1. lstat 报符号链接时必须跳过且不删除。
    const origLstat = fs.lstat.bind(fs);
    const lstatSpy = vi.spyOn(fs, "lstat").mockImplementation(async (p: Parameters<typeof fs.lstat>[0]) => {
      const st = await origLstat(p);
      if (path.resolve(String(p)).toLowerCase() === path.resolve(targetPath).toLowerCase()) {
        return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { isSymbolicLink: () => true });
      }
      return st;
    });
    const symlinkResult = await runPrune({ projectRoot });
    expect(symlinkResult.items).toEqual([]);
    expect(symlinkResult.skipped.some((line) => line.includes("符号链接"))).toBe(true);
    expect(await fs.pathExists(targetPath)).toBe(true);
    lstatSpy.mockRestore();

    // 2. realpath 指向项目外时必须跳过且不删除。
    const outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), "avw-media-prune-outside-"));
    tempRoots.push(outsideDir);
    const outsideFile = path.join(outsideDir, rejected);
    await fs.outputFile(outsideFile, "outside");
    const origRealpath = fs.realpath.bind(fs);
    const realpathSpy = vi.spyOn(fs, "realpath").mockImplementation(async (p: Parameters<typeof fs.realpath>[0]) => {
      if (path.resolve(String(p)).toLowerCase() === path.resolve(targetPath).toLowerCase()) {
        return outsideFile;
      }
      return origRealpath(p);
    });
    const escapeResult = await runPrune({ projectRoot });
    expect(escapeResult.items).toEqual([]);
    expect(escapeResult.skipped.some((line) => line.includes("不在项目内"))).toBe(true);
    expect(await fs.pathExists(targetPath)).toBe(true);
    realpathSpy.mockRestore();

    // 3. Windows 盘符大小写不同仍能识别为项目内文件并正常清理。
    const casedRoot =
      process.platform === "win32" && /^[A-Za-z]:/u.test(projectRoot)
        ? (projectRoot[0] === projectRoot[0].toUpperCase() ? projectRoot[0].toLowerCase() : projectRoot[0].toUpperCase()) +
          projectRoot.slice(1)
        : projectRoot;
    const okResult = await runPrune({ projectRoot: casedRoot });
    expect(okResult.items).toHaveLength(1);
    expect(await fs.pathExists(targetPath)).toBe(false);
  });

  test("U-007: 拒绝清理受控媒体目录外或非媒体后缀文件（剧本、配置、设定 Markdown、assets/library）", async () => {
    const projectRoot = await makeProject();
    await fs.outputFile(path.join(projectRoot, "02_世界设定/角色/林青/00_林青.md"), "# 林青\n", "utf8");
    await fs.outputFile(path.join(projectRoot, "assets/library/references/ref.png"), "ref-bytes");

    const scriptRecord: MediaIdentity = { category: "character", objectId: "篡改-剧本", purpose: "三视图", mediaDir: "01_概念策划" };
    const configRecord: MediaIdentity = { category: "character", objectId: "篡改-配置", purpose: "三视图", mediaDir: "." };
    const settingMdRecord: MediaIdentity = {
      category: "character",
      objectId: "篡改-设定文档",
      purpose: "三视图",
      mediaDir: "02_世界设定/角色/林青"
    };
    const assetLibRecord: MediaIdentity = {
      category: "character",
      objectId: "篡改-参考库",
      purpose: "三视图",
      mediaDir: "assets/library/references"
    };

    for (const [id, fileName, dir] of [
      [scriptRecord, "剧本.md", "01_概念策划"],
      [configRecord, "project.config.yaml", "."],
      [settingMdRecord, "00_林青.md", "02_世界设定/角色/林青"],
      [assetLibRecord, "ref.png", "assets/library/references"]
    ] as const) {
      await writeMediaRecord(projectRoot, {
        identity: id,
        displayName: id.objectId,
        source: "imported",
        candidates: [candidate(fileName, 1, { reviewStatus: "rejected", mediaDir: dir })],
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z"
      });
    }

    const result = await runPrune({ projectRoot });
    expect(result.items).toEqual([]);
    expect(await fs.pathExists(path.join(projectRoot, "01_概念策划/剧本.md"))).toBe(true);
    expect(await fs.pathExists(path.join(projectRoot, "project.config.yaml"))).toBe(true);
    expect(await fs.pathExists(path.join(projectRoot, "02_世界设定/角色/林青/00_林青.md"))).toBe(true);
    expect(await fs.pathExists(path.join(projectRoot, "assets/library/references/ref.png"))).toBe(true);
    expect(result.skipped.some((line) => line.includes("受控媒体目录"))).toBe(true);
    expect(result.skipped.some((line) => line.includes("不是允许清理的图片/视频媒体类型"))).toBe(true);
  });

  test("U-007: 非 downloaded 状态的 rejected 候选不得通过回退扫描误删盘上同版本文件", async () => {
    const projectRoot = await makeProject();
    const diskFile = "角色-001_旧短标题_三视图_v001_c01.png";
    const diskPath = path.join(projectRoot, mediaDir, diskFile);
    await fs.outputFile(diskPath, "keep-existing-on-disk");

    for (const status of ["not-downloaded", "failed", "unknown"] as const) {
      await writeMediaRecord(projectRoot, {
        identity,
        displayName: "角色-001 三视图",
        source: "generated",
        candidates: [
          candidate("角色-001_三视图_v001_c01.png", 1, {
            downloadStatus: status,
            reviewStatus: "rejected"
          })
        ],
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z"
      });

      const result = await runPrune({ projectRoot });
      expect(result.items).toEqual([]);
      expect(await fs.pathExists(diskPath)).toBe(true);
    }
  });

  test("U-007: 素材记录/ 存在损坏记录或符号链接记录时，dry-run 与真实清理均 fail-closed 拒删", async () => {
    const projectRoot = await makeProject();
    const rejected = await seedFile(projectRoot, 1);
    const rejectedPath = path.join(projectRoot, mediaDir, rejected);
    await writeMediaRecord(projectRoot, {
      identity,
      displayName: "角色-001 三视图",
      source: "generated",
      candidates: [candidate(rejected, 1, { reviewStatus: "rejected" })],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z"
    });

    // 1. 损坏 frontmatter 记录
    const corruptPath = path.join(projectRoot, "素材记录", "损坏记录.md");
    await fs.writeFile(corruptPath, "---\n记录类型: [broken\n---\n", "utf8");
    await expect(runPrune({ projectRoot, dryRun: true })).rejects.toThrow(CorruptMediaRecordError);
    await expect(runPrune({ projectRoot, dryRun: false })).rejects.toThrow(CorruptMediaRecordError);
    expect(await fs.pathExists(rejectedPath)).toBe(true);
    await fs.remove(corruptPath);

    // 2. 符号链接/联结形式的 .md 记录条目
    const outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), "avw-prune-corrupt-link-"));
    tempRoots.push(outsideDir);
    const linkRecordPath = path.join(projectRoot, "素材记录", "软链记录.md");
    await fs.symlink(outsideDir, linkRecordPath, process.platform === "win32" ? "junction" : "dir");
    await expect(runPrune({ projectRoot, dryRun: true })).rejects.toThrow(CorruptMediaRecordError);
    await expect(runPrune({ projectRoot, dryRun: false })).rejects.toThrow(CorruptMediaRecordError);
    expect(await fs.pathExists(rejectedPath)).toBe(true);
  });

  test("U-007: 保护 .cranefilm/references.json（含原图与 crops）引用的文件，索引损坏时 fail-closed", async () => {
    const projectRoot = await makeProject();
    const refImg = await seedFile(projectRoot, 1);
    const cropImg = await seedFile(projectRoot, 2);
    const unreferencedImg = await seedFile(projectRoot, 3);
    await writeMediaRecord(projectRoot, {
      identity,
      displayName: "角色-001 三视图",
      source: "generated",
      candidates: [
        candidate(refImg, 1, { reviewStatus: "rejected" }),
        candidate(cropImg, 2, { reviewStatus: "rejected" }),
        candidate(unreferencedImg, 3, { reviewStatus: "rejected" })
      ],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z"
    });

    const refsPath = path.join(projectRoot, ".cranefilm", "references.json");
    await fs.outputJson(refsPath, {
      version: 1,
      schemaVersion: 1,
      updatedAt: "2026-01-01T00:00:00.000Z",
      items: [
        {
          id: "ref_001",
          fileName: refImg,
          relativePath: `${mediaDir}/${refImg}`,
          kind: "image",
          mediaKind: "image",
          mime: "image/png",
          sha256: "a".repeat(64),
          dHash: "0".repeat(16),
          width: 16,
          height: 16,
          bytes: 6,
          origin: "external",
          sourceNote: "",
          crops: [
            {
              id: "crop_001",
              rect: { x: 0, y: 0, width: 1, height: 1 },
              relativePath: `${mediaDir}/${cropImg}`,
              sha256: "b".repeat(64),
              createdAt: "2026-01-01T00:00:00.000Z"
            }
          ],
          usages: [],
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z"
        }
      ]
    });

    const result = await runPrune({ projectRoot });
    expect(result.items.map((item) => item.candidate.fileName)).toEqual([unreferencedImg]);
    expect(await fs.pathExists(path.join(projectRoot, mediaDir, refImg))).toBe(true);
    expect(await fs.pathExists(path.join(projectRoot, mediaDir, cropImg))).toBe(true);
    expect(await fs.pathExists(path.join(projectRoot, mediaDir, unreferencedImg))).toBe(false);

    // 损坏 references.json 必须阻断 dry-run 与真实清理
    await fs.writeFile(refsPath, "{broken-json", "utf8");
    await expect(runPrune({ projectRoot, dryRun: true })).rejects.toMatchObject({ code: "references-index-corrupt" });
    await expect(runPrune({ projectRoot, dryRun: false })).rejects.toMatchObject({ code: "references-index-corrupt" });
  });

  test("U-007: 保护 Step 2 文档（D64 单实体与旧平铺）通过 Markdown、Wikilink、反引号与 @token 引用的图片", async () => {
    const projectRoot = await makeProject();
    const entityDir = "02_世界设定/角色/林青";
    const entityId: MediaIdentity = { category: "character", objectId: "林青", purpose: "三视图", mediaDir: entityDir };
    const mdImg = "林青_三视图_v001_c01.png";
    const mdLink = "林青_三视图_v002_c01.png";
    const wikiImg = "林青_三视图_v003_c01.png";
    const codeImg = "林青_三视图_v004_c01.png";
    const tokenImg = "林青_三视图_v005_c01.png";
    const legacyImg = "林青_三视图_v006_c01.png";
    const freeImg = "林青_三视图_v007_c01.png";

    for (const name of [mdImg, mdLink, wikiImg, codeImg, tokenImg, legacyImg, freeImg]) {
      await fs.outputFile(path.join(projectRoot, entityDir, name), "img-" + name);
    }
    await fs.outputFile(
      path.join(projectRoot, entityDir, "00_林青.md"),
      [
        "# 林青",
        "",
        `![主图](./${mdImg})`,
        `[查看备选](<${entityDir}/${mdLink}> "备选")`,
        `![[${wikiImg}|300]]`,
        `参考文件：\`${entityDir}/${codeImg}\``,
        `| @林青_雨夜三视图 | ${tokenImg} |`
      ].join("\n"),
      "utf8"
    );
    // 传统平铺 Step 2 文档
    await fs.outputFile(
      path.join(projectRoot, "02_世界设定", "角色设定.md"),
      `# 角色设定\n\n![旧引用](角色/林青/${legacyImg})\n`,
      "utf8"
    );

    await writeMediaRecord(projectRoot, {
      identity: entityId,
      displayName: "林青三视图",
      source: "generated",
      candidates: [mdImg, mdLink, wikiImg, codeImg, tokenImg, legacyImg, freeImg].map((fileName, idx) =>
        candidate(fileName, idx + 1, { reviewStatus: "rejected", mediaDir: entityDir })
      ),
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z"
    });

    const result = await runPrune({ projectRoot });
    expect(result.items.map((item) => item.candidate.fileName)).toEqual([freeImg]);
    for (const kept of [mdImg, mdLink, wikiImg, codeImg, tokenImg, legacyImg]) {
      expect(await fs.pathExists(path.join(projectRoot, entityDir, kept))).toBe(true);
    }
    expect(await fs.pathExists(path.join(projectRoot, entityDir, freeImg))).toBe(false);
  });

  test("U-007: pruneMediaFiles 内置 project-write 锁（支持外层重入，dry-run 严格零写盘不建 .cranefilm/）", async () => {
    // 1. dry-run 在无 .cranefilm/ 的裸项目目录中不得创建 .cranefilm/ 或锁文件
    const bareRoot = await fs.mkdtemp(path.join(os.tmpdir(), "avw-media-prune-bare-"));
    tempRoots.push(bareRoot);
    const dryRes = await runPrune({ projectRoot: bareRoot, dryRun: true });
    expect(dryRes.items).toEqual([]);
    expect(await fs.pathExists(path.join(bareRoot, ".cranefilm"))).toBe(false);

    // 2. 外层已持 project-write 锁时重入不死锁，且直接调用时同样走 project-write 锁
    const projectRoot = await makeProject();
    const rejected1 = await seedFile(projectRoot, 1);
    const rejected2 = await seedFile(projectRoot, 2);
    await writeMediaRecord(projectRoot, {
      identity,
      displayName: "角色-001 三视图",
      source: "generated",
      candidates: [
        candidate(rejected1, 1, { reviewStatus: "rejected" }),
        candidate(rejected2, 2, { reviewStatus: "rejected" })
      ],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z"
    });

    const nestedRes = await withProjectFileLock(projectRoot, "project-write", async () => {
      expect(await fs.pathExists(path.join(projectRoot, PROJECT_WRITE_LOCK_REL_PATH))).toBe(true);
      return runPrune({ projectRoot, dryRun: false, keepRecentVersions: 1 });
    });
    expect(nestedRes.items.map((item) => item.candidate.fileName)).toEqual([rejected1]);
    expect(await fs.pathExists(path.join(projectRoot, PROJECT_WRITE_LOCK_REL_PATH))).toBe(false);

    // 3. 验证直接调用 pruneMediaFiles 确实串行等待同进程/跨进程已持有的 project-write 锁
    const events: string[] = [];
    let releaseOuter!: () => void;
    const outerGate = new Promise<void>((resolve) => {
      releaseOuter = resolve;
    });
    let outerAcquired!: () => void;
    const outerAcquiredPromise = new Promise<void>((resolve) => {
      outerAcquired = resolve;
    });

    const holder = withProjectFileLock(projectRoot, "project-write", async () => {
      events.push("outer:acquired");
      outerAcquired();
      await outerGate;
      events.push("outer:releasing");
    });

    await outerAcquiredPromise;
    const directPrunePromise = runPrune({ projectRoot, dryRun: false }).then((res) => {
      events.push("prune:done");
      return res;
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(events).toEqual(["outer:acquired"]);
    releaseOuter();

    const [, directRes] = await Promise.all([holder, directPrunePromise]);
    expect(events).toEqual(["outer:acquired", "outer:releasing", "prune:done"]);
    expect(directRes.items.map((item) => item.candidate.fileName)).toEqual([rejected2]);
    expect(await fs.pathExists(path.join(projectRoot, PROJECT_WRITE_LOCK_REL_PATH))).toBe(false);
  });
});
