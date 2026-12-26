import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";
import { assembleContentTree } from "cranefilm/lib/content-assemble";

import { createSessionLog, readSessionEvents } from "../src/service/log/session-log.js";
import { humanText } from "../src/service/persist/human-projection.js";
import { createCliProjectDataSource } from "../src/service/project/cli-data-source.js";
import {
  isTransientFsError,
  renameWithTransientRetry,
  rmWithTransientRetry,
  unlinkWithTransientRetry,
} from "../src/service/project/fs-transient-retry.js";
import { readStoryboardReview } from "../src/service/project/storyboard-review.js";
import {
  resolveDanglingSettingRef,
  StoryboardEditError,
  updateShotSettingRef,
} from "../src/service/project/storyboard-write.js";
import { structureHash } from "../src/service/project/structure-model.js";
import { createHealthCheckFixture, type HealthCheckFixture } from "./helpers/project-fixture.js";

const PROP_ID = "prop-555555555555555555555555";
const DANGLING_ID = "prop-888888888888888888888888";

const tempDirs: string[] = [];
const fixtures: HealthCheckFixture[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (fixtures.length > 0) {
    fixtures.pop()!.cleanup();
  }
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => undefined);
  }
});

async function seedMultiSegmentStoryboardProject(prefix: string): Promise<{
  projectRoot: string;
  seg1Rel: string;
  seg2Rel: string;
  shotId: string;
}> {
  const fixture = await createHealthCheckFixture(prefix);
  fixtures.push(fixture);
  const projectRoot = fixture.projectRoot;

  await mkdir(path.join(projectRoot, "02_世界设定", "道具", "怀表"), { recursive: true });
  await writeFile(
    path.join(projectRoot, "02_世界设定", "道具", "怀表", "00_怀表.md"),
    ["# 怀表", `- ID：${PROP_ID}`, "- 道具概述：发条磨损的旧铜怀表。", ""].join("\n"),
    "utf8",
  );

  const shotDir = path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "镜头-001");
  await mkdir(shotDir, { recursive: true });
  const seg1Rel = "03_分镜与镜头/场-001/镜头组-001/镜头-001/分镜-01.md";
  const seg2Rel = "03_分镜与镜头/场-001/镜头组-001/镜头-001/分镜-02.md";
  await writeFile(
    path.join(projectRoot, seg1Rel),
    [
      "# 分镜-01",
      "",
      "## 一、本段画面与动作",
      "",
      "- 景别与视角：近景",
      `- 画面与动作：主角收起 [@怀表](ref:${PROP_ID})，门口摇响 [@旧铜铃](ref:${DANGLING_ID})。`,
      "- 分镜时长：5秒",
      "",
      "## 二、本段关键帧",
      "",
      "#### 关键帧 01",
      "",
      "- 对应分镜：分镜 1",
      "- 关键时刻：门口铜铃轻晃。",
      "",
      "```text",
      "Close-up of brass bell swaying above the doorway.",
      "```",
      "",
      "## 三、视频提示词",
      "",
      "```text",
      "镜头1：近景，主角收起怀表，门口铜铃轻晃。",
      "```",
      "",
    ].join("\n"),
    "utf8",
  );
  await writeFile(
    path.join(projectRoot, seg2Rel),
    [
      "# 分镜-02",
      "",
      "## 一、本段画面与动作",
      "",
      "- 景别与视角：特写",
      `- 画面与动作：特写 [@怀表](ref:${PROP_ID}) 指针与 [@旧铜铃](ref:${DANGLING_ID}) 细纹。`,
      "- 分镜时长：5秒",
      "",
      "## 二、本段关键帧",
      "",
      "#### 关键帧 02",
      "",
      "- 对应分镜：分镜 2",
      "- 关键时刻：指针停在午夜。",
      "",
      "```text",
      "Macro close-up of antique pocket watch hands.",
      "```",
      "",
      "## 三、视频提示词",
      "",
      "```text",
      "镜头2：特写，怀表指针与铜铃细纹。",
      "```",
      "",
    ].join("\n"),
    "utf8",
  );

  await assembleContentTree(projectRoot);
  const source = await createCliProjectDataSource(projectRoot);
  const view = await readStoryboardReview(projectRoot, source.snapshot);
  const shot = view.scenes[0]!.groups[0]!.shots[0]!;
  return { projectRoot, seg1Rel, seg2Rel, shotId: shot.shotId };
}

describe("U-146：Windows 瞬时占用 FS 退避重试（fs-transient-retry + session-log 轮转）", () => {
  it("rename / unlink / rm 在连续 2 次 EBUSY/EPERM 后重试成功，非瞬时错误立即失败不重试", async () => {
    expect(isTransientFsError(Object.assign(new Error("busy"), { code: "EBUSY" }))).toBe(true);
    expect(isTransientFsError(Object.assign(new Error("perm"), { code: "EPERM" }))).toBe(true);
    expect(isTransientFsError(Object.assign(new Error("access"), { code: "EACCES" }))).toBe(true);
    expect(isTransientFsError(Object.assign(new Error("missing"), { code: "ENOENT" }))).toBe(false);

    let renameAttempts = 0;
    await renameWithTransientRetry("a", "b", {
      delaysMs: [1, 1, 1],
      renameImpl: async () => {
        renameAttempts += 1;
        if (renameAttempts === 1) throw Object.assign(new Error("busy"), { code: "EBUSY" });
        if (renameAttempts === 2) throw Object.assign(new Error("perm"), { code: "EPERM" });
      },
    });
    expect(renameAttempts).toBe(3);

    let nonTransientAttempts = 0;
    await expect(
      renameWithTransientRetry("a", "b", {
        delaysMs: [1, 1, 1],
        renameImpl: async () => {
          nonTransientAttempts += 1;
          throw Object.assign(new Error("cross device"), { code: "EXDEV" });
        },
      }),
    ).rejects.toMatchObject({ code: "EXDEV" });
    expect(nonTransientAttempts).toBe(1);

    let unlinkAttempts = 0;
    await unlinkWithTransientRetry("target", {
      delaysMs: [1, 1],
      unlinkImpl: async () => {
        unlinkAttempts += 1;
        if (unlinkAttempts < 3) throw Object.assign(new Error("eacces"), { code: "EACCES" });
      },
    });
    expect(unlinkAttempts).toBe(3);

    await expect(
      unlinkWithTransientRetry("missing", {
        ignoreEnoent: true,
        unlinkImpl: async () => {
          throw Object.assign(new Error("missing"), { code: "ENOENT" });
        },
      }),
    ).resolves.toBeUndefined();

    const controller = new AbortController();
    controller.abort();
    await expect(
      rmWithTransientRetry("target", {
        signal: controller.signal,
        rmImpl: async () => undefined,
      }),
    ).rejects.toMatchObject({ code: "chat-cancelled" });
  });

  it("session-log 轮转遇瞬时 EBUSY/EPERM 时自动退避重试且零事件丢失", async () => {
    const root = await makeTempDir("avw-p2-log-rotate-");
    let rmFaults = 0;
    let renameFaults = 0;

    const log = createSessionLog(root, {
      maxBytes: 256,
      backups: 2,
      retryDelaysMs: [1, 1, 1],
      rmImpl: async (target, opts) => {
        if (rmFaults === 0) {
          rmFaults += 1;
          throw Object.assign(new Error("transient EBUSY on rm"), { code: "EBUSY" });
        }
        await rm(target, opts);
      },
      renameImpl: async (src, dest) => {
        if (renameFaults < 2) {
          renameFaults += 1;
          throw Object.assign(new Error("transient EPERM on rename"), { code: "EPERM" });
        }
        await rename(src, dest);
      },
    });

    for (let i = 0; i < 6; i += 1) {
      log.emit({
        type: "ask.requested",
        askId: `ask-${i}`,
        question: `第 ${i} 轮较长的轮转测试事件载荷-${"甲".repeat(40)}`,
      });
    }
    await log.flush();

    expect(rmFaults).toBe(1);
    expect(renameFaults).toBe(2);
    const active = await readSessionEvents(root);
    expect(active.lines.length).toBeGreaterThanOrEqual(1);
    expect(existsSync(`${log.filePath}.1`)).toBe(true);
    const rotatedText = await readFile(`${log.filePath}.1`, "utf8");
    expect(rotatedText.trim().length).toBeGreaterThan(0);
  });
});

describe("U-148：session-events.jsonl 符号链接防越界与 humanText 相对路径精准保留", () => {
  it("拒绝向符号链接 .cranefilm/ 或 session-events.jsonl 写入与读取，同时兼容软链/联结项目根", async () => {
    const base = await makeTempDir("avw-p2-log-symlink-");
    const outsideDir = path.join(base, "outside");
    await mkdir(outsideDir, { recursive: true });
    const outsideFile = path.join(outsideDir, "victim.txt");
    await writeFile(outsideFile, "OUTSIDE_SECRET_DO_NOT_TOUCH\n", "utf8");

    // 1) .cranefilm 指向外部目录（目录软链/联结）
    const projLinkDir = path.join(base, "proj-link-avw");
    await mkdir(projLinkDir, { recursive: true });
    await symlink(outsideDir, path.join(projLinkDir, ".cranefilm"), process.platform === "win32" ? "junction" : "dir");

    const logDir = createSessionLog(projLinkDir);
    logDir.emit({ type: "ask.answered", askId: "should-not-write-outside" });
    await logDir.flush();
    expect(existsSync(path.join(outsideDir, "session-events.jsonl"))).toBe(false);
    expect(await readSessionEvents(projLinkDir)).toEqual({ lines: [], corruptLineCount: 0 });

    // 2) .cranefilm/session-events.jsonl 是指向外部文件的符号链接（若当前环境支持创建文件符号链接）
    const projLinkFile = path.join(base, "proj-link-file");
    await mkdir(path.join(projLinkFile, ".cranefilm"), { recursive: true });
    let createdFileSymlink = false;
    try {
      await symlink(outsideFile, path.join(projLinkFile, ".cranefilm", "session-events.jsonl"), "file");
      createdFileSymlink = true;
    } catch {
      createdFileSymlink = false;
    }
    if (createdFileSymlink) {
      const logFile = createSessionLog(projLinkFile);
      logFile.emit({ type: "ask.answered", askId: "must-not-append-victim" });
      await logFile.flush();
      expect(await readFile(outsideFile, "utf8")).toBe("OUTSIDE_SECRET_DO_NOT_TOUCH\n");
      expect(await readSessionEvents(projLinkFile)).toEqual({ lines: [], corruptLineCount: 0 });
    }

    // 3) 项目根本身是目录联结/符号链接（Strategy B）：正常读写
    const realProject = path.join(base, "real-project");
    const linkedProject = path.join(base, "linked-project");
    await mkdir(realProject, { recursive: true });
    await symlink(realProject, linkedProject, process.platform === "win32" ? "junction" : "dir");

    const junctionLog = createSessionLog(linkedProject);
    junctionLog.emit({ type: "ask.answered", askId: "junction-ok" });
    await junctionLog.flush();
    const events = await readSessionEvents(linkedProject);
    expect(events.lines).toHaveLength(1);
    expect(events.lines[0]).toMatchObject({ type: "ask.answered", askId: "junction-ok" });
  });

  it("humanText 与 session-log 保留带括号/方括号/下划线/连字符的合法相对路径，仍脱敏 POSIX 绝对路径", async () => {
    const safeRelPaths = [
      "02_世界设定/角色(男)/00_角色(男).md",
      "02_世界设定/角色（男）/00_角色（男）.md",
      "02_世界设定/角色[1]/00_角色[1].md",
      "02_世界设定/角色【主角】/00_角色【主角】.md",
      "03_分镜与镜头/shot_/分镜-01.md",
      "03_分镜与镜头/shot-/分镜-01.md",
    ];
    for (const relPath of safeRelPaths) {
      expect(humanText(relPath)).toBe(relPath);
    }

    const absPrivate = ["", "home", "demo", "private.txt"].join("/");
    const absEtc = ["", "etc", "passwd"].join("/");
    const absSecrets = ["", "secrets", "token.txt"].join("/");
    expect(humanText(absPrivate)).toBe("[本机路径已隐藏]");
    expect(humanText(`path="${absPrivate}"`)).toBe('path="[本机路径已隐藏]"');
    expect(humanText(`root=${absSecrets}`)).toBe("root=[本机路径已隐藏]");
    expect(humanText(`(${absEtc})`)).toBe("([本机路径已隐藏])");

    const root = await makeTempDir("avw-p2-log-relpath-");
    const log = createSessionLog(root);
    log.emit({
      type: "proposal.created",
      proposalId: "prop-20261226-0001",
      shotIds: ["shot-001"],
      relPaths: [...safeRelPaths],
    });
    await log.flush();
    const read = await readSessionEvents(root);
    expect(read.lines).toHaveLength(1);
    expect(read.lines[0]).toMatchObject({
      type: "proposal.created",
      relPaths: safeRelPaths,
    });
  });
});

describe("U-149：resolveDanglingSettingRef 与 updateShotSettingRef 乐观并发与多文件失败回滚", () => {
  it("resolveDanglingSettingRef：过期 expectedFileSha256 抛 storyboard-conflict 且零写入/零建设定；中途失败完整回滚文件与新建设定", async () => {
    const { projectRoot, seg1Rel, seg2Rel, shotId } = await seedMultiSegmentStoryboardProject("p2-dangling-rb");
    const source = await createCliProjectDataSource(projectRoot);
    const seg1Path = path.join(projectRoot, seg1Rel);
    const seg2Path = path.join(projectRoot, seg2Rel);
    const seg1Orig = await readFile(seg1Path, "utf8");
    const seg2Orig = await readFile(seg2Path, "utf8");
    const validHashes = {
      [seg1Rel]: structureHash(seg1Orig),
      [seg2Rel]: structureHash(seg2Orig),
    };
    const newSettingDir = path.join(projectRoot, "02_世界设定", "道具", "铜风铃");

    // 1) 过期 SHA-256 -> storyboard-conflict，不改任何文件，也不新建第 2 步设定
    await expect(
      resolveDanglingSettingRef(projectRoot, source.snapshot, {
        shotId,
        danglingRef: DANGLING_ID,
        displayName: "旧铜铃",
        action: "create-setting",
        createCategory: "prop",
        createName: "铜风铃",
        expectedFileSha256: { [seg1Rel]: "0".repeat(64) },
      }),
    ).rejects.toMatchObject({ code: "storyboard-conflict" });
    expect(await readFile(seg1Path, "utf8")).toBe(seg1Orig);
    expect(await readFile(seg2Path, "utf8")).toBe(seg2Orig);
    expect(existsSync(newSettingDir)).toBe(false);

    // 2) 写第 2 个文件前注入失败 -> 逆序回滚第 1 个文件并清理已新建的 Step 2 设定文件与空目录
    let failedOnSecond = false;
    try {
      await resolveDanglingSettingRef(
        projectRoot,
        source.snapshot,
        {
          shotId,
          danglingRef: DANGLING_ID,
          displayName: "旧铜铃",
          action: "create-setting",
          createCategory: "prop",
          createName: "铜风铃",
          expectedFileSha256: validHashes,
        },
        {
          beforeWriteFile: (_relPath, index) => {
            if (index === 1) {
              failedOnSecond = true;
              throw new Error("simulated disk failure on second file");
            }
          },
        },
      );
      expect.unreachable("应当抛出 storyboard-write-failed");
    } catch (error: unknown) {
      expect(error).toBeInstanceOf(StoryboardEditError);
      expect((error as StoryboardEditError).code).toBe("storyboard-write-failed");
    }
    expect(failedOnSecond).toBe(true);
    expect(await readFile(seg1Path, "utf8")).toBe(seg1Orig);
    expect(await readFile(seg2Path, "utf8")).toBe(seg2Orig);
    expect(existsSync(newSettingDir)).toBe(false);

    // 3) 匹配 SHA-256 正常执行 -> 两份分镜与新建 Step 2 设定一并落盘成功
    const ok = await resolveDanglingSettingRef(projectRoot, source.snapshot, {
      shotId,
      danglingRef: DANGLING_ID,
      displayName: "旧铜铃",
      action: "create-setting",
      createCategory: "prop",
      createName: "铜风铃",
      expectedFileSha256: validHashes,
    });
    expect(ok.updatedFiles).toHaveLength(2);
    expect(ok.resolvedEntityId).toMatch(/^prop-[0-9a-f]{24}$/u);
    expect(existsSync(path.join(newSettingDir, "00_铜风铃.md"))).toBe(true);
    expect(await readFile(seg1Path, "utf8")).toContain(`[@铜风铃](ref:${ok.resolvedEntityId})`);
    expect(await readFile(seg2Path, "utf8")).toContain(`[@铜风铃](ref:${ok.resolvedEntityId})`);
  });

  it("updateShotSettingRef：过期 expectedFileSha256 抛 storyboard-conflict；多文件 unbind 中途失败完整回滚已写文件", async () => {
    const { projectRoot, seg1Rel, seg2Rel, shotId } = await seedMultiSegmentStoryboardProject("p2-setting-ref-rb");
    const source = await createCliProjectDataSource(projectRoot);
    const seg1Path = path.join(projectRoot, seg1Rel);
    const seg2Path = path.join(projectRoot, seg2Rel);
    const seg1Orig = await readFile(seg1Path, "utf8");
    const seg2Orig = await readFile(seg2Path, "utf8");
    const validHashes = {
      [seg1Rel]: structureHash(seg1Orig),
      [seg2Rel]: structureHash(seg2Orig),
    };

    // 1) 过期 SHA-256 拒绝写入
    await expect(
      updateShotSettingRef(projectRoot, source.snapshot, {
        shotId,
        action: "unbind",
        entityId: PROP_ID,
        expectedFileSha256: { [seg2Rel]: "f".repeat(64) },
      }),
    ).rejects.toMatchObject({ code: "storyboard-conflict" });
    expect(await readFile(seg1Path, "utf8")).toBe(seg1Orig);
    expect(await readFile(seg2Path, "utf8")).toBe(seg2Orig);

    // 2) 第 2 个文件写前失败 -> 已修改的第 1 个文件完整恢复原字节
    await expect(
      updateShotSettingRef(
        projectRoot,
        source.snapshot,
        {
          shotId,
          action: "unbind",
          entityId: PROP_ID,
          expectedFileSha256: validHashes,
        },
        {
          beforeWriteFile: (_relPath, index) => {
            if (index === 1) {
              throw new Error("simulated unbind failure on second file");
            }
          },
        },
      ),
    ).rejects.toMatchObject({ code: "storyboard-write-failed" });
    expect(await readFile(seg1Path, "utf8")).toBe(seg1Orig);
    expect(await readFile(seg2Path, "utf8")).toBe(seg2Orig);

    // 3) 匹配 SHA-256 正常解绑两份分镜
    const unbound = await updateShotSettingRef(projectRoot, source.snapshot, {
      shotId,
      action: "unbind",
      entityId: PROP_ID,
      expectedFileSha256: validHashes,
    });
    expect(unbound.updatedFiles).toHaveLength(2);
    expect(await readFile(seg1Path, "utf8")).not.toContain(`(ref:${PROP_ID})`);
    expect(await readFile(seg2Path, "utf8")).not.toContain(`(ref:${PROP_ID})`);
  });
});
