import fs from "fs-extra";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";

import { assembleContentTree, stripGeneratedFileHash } from "../src/lib/content-assemble.js";
import { createProject } from "../src/lib/init.js";
import {
  acceptReviewFiles,
  detectUnpushedChanges,
  diffAgainstReviewBaseline,
  initOrReadReviewBaseline,
  isReviewQueueError,
  listExternalReviewBatches,
  listTrackedFormalFiles,
  pushReviewBatch,
  revertReviewFiles,
  sha256Buffer,
  UNPUSHED_BATCH_ID
} from "../src/lib/review-queue.js";

const tempRoots: string[] = [];

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((dir) => fs.remove(dir)));
});

async function seedShot(projectRoot: string, sceneNum: string, groupNum: string, shotNum: string): Promise<void> {
  const sceneDir = path.join(projectRoot, "03_分镜与镜头", `场-${sceneNum}`);
  const groupDir = path.join(sceneDir, `镜头组-${groupNum}`);
  const shotDir = path.join(groupDir, `镜头-${shotNum}`);
  await fs.ensureDir(shotDir);

  const sceneOverview = path.join(sceneDir, "00_场总览.md");
  if (!(await fs.pathExists(sceneOverview))) {
    await fs.writeFile(
      sceneOverview,
      `# 场-${sceneNum}：集市测试\n\n<!-- avw:auto:start name=场镜头组表 -->\n<!-- avw:auto:end name=场镜头组表 -->\n`,
      "utf8"
    );
  }
  const groupOverview = path.join(groupDir, "00_镜头组总览.md");
  if (!(await fs.pathExists(groupOverview))) {
    await fs.writeFile(
      groupOverview,
      `# 镜头组-${groupNum}：测试镜头组\n\n<!-- avw:auto:start name=组镜头表 -->\n<!-- avw:auto:end name=组镜头表 -->\n`,
      "utf8"
    );
  }

  await fs.writeFile(
    path.join(shotDir, `00_镜头-${shotNum}.md`),
    [
      `# 镜头 ${shotNum}：推门镜头`,
      "",
      `- 观看顺序：${Number(shotNum)}`,
      "- 目标时长：10秒",
      "",
      "<!-- avw:auto:start name=分镜速览 -->",
      "<!-- avw:auto:end name=分镜速览 -->",
      "",
      "<!-- avw:auto:start name=图片提示词 -->",
      "<!-- avw:auto:end name=图片提示词 -->",
      "",
      "<!-- avw:manual:start name=视频提示词前段 -->",
      "写实电影质感。",
      "<!-- avw:manual:end name=视频提示词前段 -->",
      "",
      "<!-- avw:auto:start name=镜头段拼装 -->",
      "<!-- avw:auto:end name=镜头段拼装 -->",
      "",
      "<!-- avw:manual:start name=视频提示词后段 -->",
      "自然光影收尾。",
      "<!-- avw:manual:end name=视频提示词后段 -->"
    ].join("\n"),
    "utf8"
  );

  await fs.writeFile(
    path.join(shotDir, "分镜-01.md"),
    [
      `# 分镜-01：镜头${shotNum}主动作`,
      "",
      "## 一、本段正文（画面与动作）",
      "",
      "- **景别与视角**：中景。",
      `- **画面与动作**：镜头 ${shotNum} 人物推开木门走进铺面。`,
      "",
      "## 二、本段关键帧",
      "",
      "#### 关键帧 01",
      "",
      "- 对应分镜：分镜 1",
      `- 关键时刻：镜头 ${shotNum} 门推开半扇`,
      "",
      "```text",
      `Shot ${shotNum}: protagonist pushes open wooden door in morning light.`,
      "```",
      "",
      "## 三、视频提示词",
      "",
      "```text",
      `镜头${shotNum}：中景跟拍人物推开木门走进铺面，无配乐、无字幕。`,
      "```"
    ].join("\n"),
    "utf8"
  );
}

async function createIsolatedProject(prefix = "avw-v6-r1-p0-"): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempRoots.push(root);
  const projectRoot = await createProject({
    targetRoot: root,
    projectName: "review-p0-fixture",
    pack: "official-ai-video",
    ide: "codex",
    imagePlatform: "openai",
    videoPlatform: "seedance",
    startFrom: "script"
  });
  await seedShot(projectRoot, "001", "001", "001");
  await seedShot(projectRoot, "001", "001", "002");
  await assembleContentTree(projectRoot, { force: true, skipBackup: true });
  // createProject 现已自动建基线；本回归夹具需先测无基线旧项目场景（用例 9a）并在种完镜头后重拍基线，故重置自动基线。
  await fs.remove(path.join(projectRoot, ".cranefilm", "review-baseline"));
  return projectRoot;
}

async function expectReviewQueueError(
  promise: Promise<unknown>,
  expectedCode: string,
  expectedStatus: 400 | 409
): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    expect(isReviewQueueError(error)).toBe(true);
    if (isReviewQueueError(error)) {
      expect(error.code).toBe(expectedCode);
      expect(error.httpStatus).toBe(expectedStatus);
      return error;
    }
  }
  throw new Error(`Expected ReviewQueueError(${expectedCode}, ${expectedStatus}) to be thrown.`);
}

describe("V6-R1A F-P0-01 & F-P0-02 review-queue 安全与一致性回归测试", () => {
  test("1. 拒绝所有非正式文件与目录（README.md / assets / 内容 / .cranefilm / .env / _媒体 / .git/config），磁盘 100% 完好", async () => {
    const projectRoot = await createIsolatedProject();
    await fs.ensureDir(path.join(projectRoot, "assets", "sub"));
    await fs.writeFile(path.join(projectRoot, "assets", "sub", "keep.txt"), "precious asset", "utf8");
    await fs.ensureDir(path.join(projectRoot, "04_关键帧生成", "_媒体"));
    await fs.writeFile(path.join(projectRoot, "04_关键帧生成", "_媒体", "img.md"), "media note", "utf8");
    await fs.writeFile(path.join(projectRoot, ".env"), "SECRET=keep-me\n", "utf8");
    await fs.ensureDir(path.join(projectRoot, ".git"));
    await fs.writeFile(path.join(projectRoot, ".git", "config"), "[core]\n\trepositoryformatversion = 0\n", "utf8");
    await initOrReadReviewBaseline(projectRoot);

    const readmeBefore = await fs.readFile(path.join(projectRoot, "README.md"), "utf8");
    const configBefore = await fs.readFile(path.join(projectRoot, "project.config.yaml"), "utf8");
    const manifestBefore = await fs.readFile(
      path.join(projectRoot, ".cranefilm", "review-baseline", "manifest.json"),
      "utf8"
    );

    const forbiddenPaths = [
      "README.md",
      "assets",
      "assets/sub/keep.txt",
      "04_关键帧生成/_媒体",
      "04_关键帧生成/_媒体/img.md",
      "03_分镜与镜头",
      "03_分镜与镜头/场-001",
      ".cranefilm",
      ".cranefilm/review-baseline/manifest.json",
      ".env",
      ".git/config"
    ];

    for (const badPath of forbiddenPaths) {
      await expectReviewQueueError(
        revertReviewFiles(projectRoot, { batchId: UNPUSHED_BATCH_ID, relPaths: [badPath] }),
        "non-formal-path",
        400
      );
      await expectReviewQueueError(
        acceptReviewFiles(projectRoot, { batchId: UNPUSHED_BATCH_ID, relPaths: [badPath] }),
        "non-formal-path",
        400
      );
    }

    // 核实磁盘全部完好无损
    expect(await fs.readFile(path.join(projectRoot, "README.md"), "utf8")).toBe(readmeBefore);
    expect(await fs.readFile(path.join(projectRoot, "project.config.yaml"), "utf8")).toBe(configBefore);
    expect(await fs.readFile(path.join(projectRoot, "assets", "sub", "keep.txt"), "utf8")).toBe("precious asset");
    expect(await fs.readFile(path.join(projectRoot, "04_关键帧生成", "_媒体", "img.md"), "utf8")).toBe("media note");
    expect(await fs.readFile(path.join(projectRoot, ".env"), "utf8")).toBe("SECRET=keep-me\n");
    expect(await fs.readFile(path.join(projectRoot, ".git", "config"), "utf8")).toContain("repositoryformatversion");
    expect(await fs.pathExists(path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "镜头-001", "分镜-01.md"))).toBe(
      true
    );
    expect(
      await fs.readFile(path.join(projectRoot, ".cranefilm", "review-baseline", "manifest.json"), "utf8")
    ).toBe(manifestBefore);
  });

  test("2. Windows 大小写规范化防误删：传入 01_概念策划/故事内核.MD 撤销时命中基线并恢复，绝不删除正式文稿", async () => {
    const projectRoot = await createIsolatedProject();
    const coreRel = "01_概念策划/故事内核.md";
    const coreAbs = path.join(projectRoot, "01_概念策划", "故事内核.md");
    await fs.writeFile(coreAbs, "# 故事内核\n\n原始基线 V0 正文。\n", "utf8");
    await initOrReadReviewBaseline(projectRoot);

    await fs.writeFile(coreAbs, "# 故事内核\n\n被外部改动后的 V1 正文。\n", "utf8");

    // 显式模拟 win32 平台验证大小写规范化防误删（Linux 区分大小写环境下同名不同大小写属于两个文件）
    const platformSpy = vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    try {
      // 传入大写扩展名 .MD 撤销（__unpushed__ 须正确规范化命中基线，绝不误删）
      const res = await revertReviewFiles(projectRoot, {
        batchId: UNPUSHED_BATCH_ID,
        relPaths: ["01_概念策划/故事内核.MD"]
      });
      expect(res.revertedRelPaths).toEqual([coreRel]);
      expect(await fs.pathExists(coreAbs)).toBe(true);
      expect(await fs.readFile(coreAbs, "utf8")).toBe("# 故事内核\n\n原始基线 V0 正文。\n");

      // 同样测试文件被删除后传入大写 .MD 撤销也能恢复，以及保留大写 .MD 不污染 manifest 重复键
      await fs.unlink(coreAbs);
      const restored = await revertReviewFiles(projectRoot, {
        batchId: UNPUSHED_BATCH_ID,
        relPaths: ["01_概念策划/故事内核.MD"]
      });
      expect(restored.revertedRelPaths).toEqual([coreRel]);
      expect(await fs.readFile(coreAbs, "utf8")).toBe("# 故事内核\n\n原始基线 V0 正文。\n");

      await fs.writeFile(coreAbs, "# 故事内核\n\n确认保留的 V2 正文。\n", "utf8");
      const kept = await acceptReviewFiles(projectRoot, {
        batchId: UNPUSHED_BATCH_ID,
        relPaths: ["01_概念策划/故事内核.MD"]
      });
      expect(kept.acceptedRelPaths).toEqual([coreRel]);
      const manifest = (await fs.readJson(
        path.join(projectRoot, ".cranefilm", "review-baseline", "manifest.json")
      )) as { files: Record<string, unknown> };
      expect(Object.keys(manifest.files)).toContain(coreRel);
      expect(Object.keys(manifest.files)).not.toContain("01_概念策划/故事内核.MD");
    } finally {
      platformSpy.mockRestore();
    }
  });

  test("3. 伪装成 .md 的目录、符号链接/联接点与批次归属伪造全部被阻断", async () => {
    const projectRoot = await createIsolatedProject();
    await initOrReadReviewBaseline(projectRoot);

    // 3a. 伪装成 .md 的真实目录
    const fakeDirAbs = path.join(projectRoot, "01_概念策划", "伪装目录.md");
    await fs.ensureDir(fakeDirAbs);
    await fs.writeFile(path.join(fakeDirAbs, "inner.txt"), "do-not-delete", "utf8");

    await expectReviewQueueError(
      revertReviewFiles(projectRoot, { batchId: UNPUSHED_BATCH_ID, relPaths: ["01_概念策划/伪装目录.md"] }),
      "non-file-target",
      400
    );
    await expectReviewQueueError(
      acceptReviewFiles(projectRoot, { batchId: UNPUSHED_BATCH_ID, relPaths: ["01_概念策划/伪装目录.md"] }),
      "non-file-target",
      400
    );
    expect(await fs.readFile(path.join(fakeDirAbs, "inner.txt"), "utf8")).toBe("do-not-delete");

    // 3b. 目录联接点（Windows junction / POSIX symlink）指向项目内 assets，必须拦截
    const insideTargetDir = path.join(projectRoot, "assets", "protected");
    await fs.ensureDir(insideTargetDir);
    await fs.writeFile(path.join(insideTargetDir, "secret.md"), "protected-asset", "utf8");
    const junctionAbs = path.join(projectRoot, "04_关键帧生成", "联接点目录");
    await fs.symlink(insideTargetDir, junctionAbs, process.platform === "win32" ? "junction" : "dir");

    await expectReviewQueueError(
      revertReviewFiles(projectRoot, { batchId: UNPUSHED_BATCH_ID, relPaths: ["04_关键帧生成/联接点目录/secret.md"] }),
      "non-file-target",
      400
    );
    expect(await fs.readFile(path.join(insideTargetDir, "secret.md"), "utf8")).toBe("protected-asset");

    // 3c. 显式批次归属校验与重复操作拦截
    const scriptAbs = path.join(projectRoot, "01_概念策划", "剧本.md");
    await fs.writeFile(scriptAbs, `${await fs.readFile(scriptAbs, "utf8")}\n新增第一版对白。\n`, "utf8");
    const pushed = await pushReviewBatch({
      projectRoot,
      title: "仅改剧本",
      summary: "仅修改剧本文件"
    });
    await expectReviewQueueError(
      revertReviewFiles(projectRoot, {
        batchId: pushed.batch.batchId,
        relPaths: ["01_概念策划/故事内核.md"]
      }),
      "review-file-not-in-batch",
      400
    );
    await expectReviewQueueError(
      acceptReviewFiles(projectRoot, {
        batchId: UNPUSHED_BATCH_ID,
        relPaths: ["01_概念策划/剧本.md"]
      }),
      "review-file-not-in-batch",
      400
    );

    // 正常保留完成后，再次对同一已完结批次调用必须报 409
    await acceptReviewFiles(projectRoot, {
      batchId: pushed.batch.batchId,
      relPaths: ["01_概念策划/剧本.md"]
    });
    await expectReviewQueueError(
      acceptReviewFiles(projectRoot, {
        batchId: pushed.batch.batchId,
        relPaths: ["01_概念策划/剧本.md"]
      }),
      "review-file-already-resolved",
      409
    );
  });

  test("4. 多批次/二次编辑乐观锁：B1(V0→V1) 后改 V2 并推 B2，保留/撤销 B1 均报 409 冲突；撤销 B2 后同步清理幽灵 B1", async () => {
    const projectRoot = await createIsolatedProject();
    const coreRel = "01_概念策划/故事内核.md";
    const coreAbs = path.join(projectRoot, "01_概念策划", "故事内核.md");
    const v0 = "# 故事内核\n\n版本 V0。\n";
    const v1 = "# 故事内核\n\n版本 V1。\n";
    const v2 = "# 故事内核\n\n版本 V2（二次精修）。\n";
    await fs.writeFile(coreAbs, v0, "utf8");
    await initOrReadReviewBaseline(projectRoot);
    const v0Sha = sha256Buffer(v0);

    // B1: V0 -> V1
    await fs.writeFile(coreAbs, v1, "utf8");
    const b1 = await pushReviewBatch({ projectRoot, title: "批次 B1", summary: "V0 到 V1" });

    // B2: 磁盘继续改为 V2 并推送 B2
    await fs.writeFile(coreAbs, v2, "utf8");
    const b2 = await pushReviewBatch({ projectRoot, title: "批次 B2", summary: "V0 到 V2" });

    // 保留 B1 必须因哈希漂移被拦截（409），绝不把 V2 写基线，也绝不把 B2 标为 resolved
    const keepErr = await expectReviewQueueError(
      acceptReviewFiles(projectRoot, { batchId: b1.batch.batchId, relPaths: [coreRel] }),
      "review-file-drifted",
      409
    );
    expect(isReviewQueueError(keepErr) && keepErr.details?.driftedFiles?.map((d) => d.relPath)).toEqual([coreRel]);

    const manifestAfterBlockedKeep = (await fs.readJson(
      path.join(projectRoot, ".cranefilm", "review-baseline", "manifest.json")
    )) as { files: Record<string, { sha256: string }> };
    expect(manifestAfterBlockedKeep.files[coreRel]?.sha256).toBe(v0Sha);
    let batches = await listExternalReviewBatches(projectRoot);
    expect(batches.find((b) => b.batchId === b1.batch.batchId)?.status).toBe("pending");
    expect(batches.find((b) => b.batchId === b2.batch.batchId)?.status).toBe("pending");

    // 撤销 B1 同样必须报 409 冲突，绝不静默覆盖磁盘 V2
    await expectReviewQueueError(
      revertReviewFiles(projectRoot, { batchId: b1.batch.batchId, relPaths: [coreRel] }),
      "review-file-drifted",
      409
    );
    expect(await fs.readFile(coreAbs, "utf8")).toBe(v2);

    // 撤销与当前磁盘一致的 B2：成功回退到 V0，且即使 reassembled=false 也同步收敛 B1，不留幽灵 pending 批次
    const revertB2 = await revertReviewFiles(projectRoot, {
      batchId: b2.batch.batchId,
      relPaths: [coreRel]
    });
    expect(revertB2.reassembled).toBe(false);
    expect(await fs.readFile(coreAbs, "utf8")).toBe(v0);
    batches = await listExternalReviewBatches(projectRoot);
    expect(batches.find((b) => b.batchId === b2.batch.batchId)?.status).toBe("resolved");
    expect(batches.find((b) => b.batchId === b1.batch.batchId)?.status).toBe("resolved");
    expect(await diffAgainstReviewBaseline(projectRoot)).toEqual([]);

    // 原子预检：多文件批次中第 1 份未漂移、第 2 份漂移 -> 整批拒绝，第 1 份磁盘与基线均不被修改
    const scriptRel = "01_概念策划/剧本.md";
    const scriptAbs = path.join(projectRoot, "01_概念策划", "剧本.md");
    const scriptV0 = await fs.readFile(scriptAbs, "utf8");
    const scriptV1 = `${scriptV0}\n多文件批次剧本 V1。\n`;
    await fs.writeFile(scriptAbs, scriptV1, "utf8");
    await fs.writeFile(coreAbs, v1, "utf8");
    const multiBatch = await pushReviewBatch({ projectRoot, title: "多文件原子预检", summary: "同时改剧本与故事内核" });
    await fs.writeFile(coreAbs, v2, "utf8"); // 仅令第 2 份漂移

    await expectReviewQueueError(
      revertReviewFiles(projectRoot, {
        batchId: multiBatch.batch.batchId,
        relPaths: [scriptRel, coreRel]
      }),
      "review-file-drifted",
      409
    );
    // 第 1 份未漂移文件也不得被提前回滚（严格全量预检）
    expect(await fs.readFile(scriptAbs, "utf8")).toBe(scriptV1);
    expect(await fs.readFile(coreAbs, "utf8")).toBe(v2);
  });

  test("5. 单文件撤销 04_关键帧生成/05_视频生成 发片总单不触发重拼覆写，磁盘真回到基线 V0 且 __unpushed__ 不复现", async () => {
    const projectRoot = await createIsolatedProject();
    await initOrReadReviewBaseline(projectRoot);

    const step4Rel = "04_关键帧生成/00_图片发片提示词总单.md";
    const step4Abs = path.join(projectRoot, ...step4Rel.split("/"));
    const step5Rel = "05_视频生成/00_视频发片提示词总单.md";
    const step5Abs = path.join(projectRoot, ...step5Rel.split("/"));
    const step4V0 = await fs.readFile(step4Abs, "utf8");
    const step5V0 = await fs.readFile(step5Abs, "utf8");

    // 先修改上游分镜并重拼，让 04/05 总单变成与新上游一致的 V1
    const sbAbs = path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "镜头-001", "分镜-01.md");
    await fs.writeFile(
      sbAbs,
      (await fs.readFile(sbAbs, "utf8"))
        .replace("morning light", "neon rain")
        .replace("人物推开木门走进铺面", "人物在雨夜推开木门走进铺面"),
      "utf8"
    );
    await assembleContentTree(projectRoot, { force: true, skipBackup: true });
    const step4V1 = await fs.readFile(step4Abs, "utf8");
    expect(step4V1).not.toBe(step4V0);

    // 仅撤销 04 发片总单（不包含上游 03_分镜与镜头/）：严禁调用 assembleContentTree 把 04 盖回 V1
    const rev4 = await revertReviewFiles(projectRoot, {
      batchId: UNPUSHED_BATCH_ID,
      relPaths: [step4Rel]
    });
    expect(rev4.reassembled).toBe(false);
    expect(await fs.readFile(step4Abs, "utf8")).toBe(step4V0);

    // 再次扫描 __unpushed__，04 不得重新冒出
    const unpushedAfter4 = await detectUnpushedChanges(projectRoot);
    expect(unpushedAfter4?.files.some((f) => f.relPath === step4Rel)).toBe(false);

    // 同样仅撤销 05 发片总单
    const rev5 = await revertReviewFiles(projectRoot, {
      batchId: UNPUSHED_BATCH_ID,
      relPaths: [step5Rel]
    });
    expect(rev5.reassembled).toBe(false);
    expect(await fs.readFile(step5Abs, "utf8")).toBe(step5V0);
    const unpushedAfter5 = await detectUnpushedChanges(projectRoot);
    expect(unpushedAfter5?.files.some((f) => f.relPath === step5Rel)).toBe(false);
  });

  test("6. 撤销某镜头 03_分镜与镜头/ 文件时采用非破坏重拼，人工精修的 04/05 总单（无哈希标记与哈希漂移）100% 保留", async () => {
    const projectRoot = await createIsolatedProject();
    await initOrReadReviewBaseline(projectRoot);

    // 对 05 总单做无生成标记人工精修，对 04 总单做带旧标记但正文已漂移的人工精修
    const step5SheetAbs = path.join(projectRoot, "05_视频生成", "00_视频发片提示词总单.md");
    const manualStep5Content = `${stripGeneratedFileHash(await fs.readFile(step5SheetAbs, "utf8"))}\n<!-- 导演手工精修：保留胶片颗粒与缓慢推镜 -->\n`;
    await fs.writeFile(step5SheetAbs, manualStep5Content, "utf8");

    const step4SheetAbs = path.join(projectRoot, "04_关键帧生成", "00_图片发片提示词总单.md");
    const manualStep4Content = (await fs.readFile(step4SheetAbs, "utf8")).replace(
      "protagonist pushes open wooden door",
      "protagonist slowly opens hand-carved oak door, director manual polish"
    );
    await fs.writeFile(step4SheetAbs, manualStep4Content, "utf8");

    // 修改镜头 001 的上游分镜并撤销
    const shot1SbRel = "03_分镜与镜头/场-001/镜头组-001/镜头-001/分镜-01.md";
    const shot1SbAbs = path.join(projectRoot, ...shot1SbRel.split("/"));
    const shot1SbV0 = await fs.readFile(shot1SbAbs, "utf8");
    const shot1SummaryAbs = path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "镜头-001", "00_镜头-001.md");
    const shot1SummaryV0 = await fs.readFile(shot1SummaryAbs, "utf8");

    await fs.writeFile(shot1SbAbs, shot1SbV0.replaceAll("中景", "大特写"), "utf8");
    await assembleContentTree(projectRoot, { force: false });
    expect(await fs.readFile(shot1SummaryAbs, "utf8")).not.toBe(shot1SummaryV0);

    const reverted = await revertReviewFiles(projectRoot, {
      batchId: UNPUSHED_BATCH_ID,
      relPaths: [shot1SbRel]
    });
    expect(reverted.reassembled).toBe(true);
    expect(await fs.readFile(shot1SbAbs, "utf8")).toBe(shot1SbV0);
    expect(await fs.readFile(shot1SummaryAbs, "utf8")).toBe(shot1SummaryV0);

    // 人工精修的 04/05 总单必须 100% 完好存活
    expect(await fs.readFile(step5SheetAbs, "utf8")).toBe(manualStep5Content);
    expect(await fs.readFile(step4SheetAbs, "utf8")).toBe(manualStep4Content);
  });

  test("7. 撤销新建场次 03_分镜与镜头/场-099/... 后清理残留空目录，无僵尸 00_场总览.md 再生，也不污染 00_镜头总表.md", async () => {
    const projectRoot = await createIsolatedProject();
    await initOrReadReviewBaseline(projectRoot);
    const shotOverviewAbs = path.join(projectRoot, "03_分镜与镜头", "00_镜头总表.md");
    const shotOverviewV0 = await fs.readFile(shotOverviewAbs, "utf8");

    // 7a. 未运行 assemble 时直接新建场-099 下的单分镜并撤销
    const newSbRel = "03_分镜与镜头/场-099/镜头组-001/镜头-099/分镜-01.md";
    const newSbAbs = path.join(projectRoot, ...newSbRel.split("/"));
    await fs.ensureDir(path.dirname(newSbAbs));
    await fs.writeFile(newSbAbs, "# 分镜-01：临时新建场次\n", "utf8");

    const revSingle = await revertReviewFiles(projectRoot, {
      batchId: UNPUSHED_BATCH_ID,
      relPaths: [newSbRel]
    });
    expect(revSingle.reassembled).toBe(true);
    expect(await fs.pathExists(path.join(projectRoot, "03_分镜与镜头", "场-099"))).toBe(false);
    expect(await fs.pathExists(path.join(projectRoot, "03_分镜与镜头", "场-099", "00_场总览.md"))).toBe(false);
    expect(await fs.readFile(shotOverviewAbs, "utf8")).toBe(shotOverviewV0);
    // 顶层 03_分镜与镜头/ 目录绝不可被误删
    expect(await fs.pathExists(path.join(projectRoot, "03_分镜与镜头"))).toBe(true);

    // 7b. 新建完整场-099 并重拼、推送批次，随后整批撤销：空目录全部清理，00_镜头总表无污染
    await seedShot(projectRoot, "099", "001", "099");
    await assembleContentTree(projectRoot, { force: false });
    expect(await fs.readFile(shotOverviewAbs, "utf8")).toContain("镜头-099");

    const pushed = await pushReviewBatch({
      projectRoot,
      title: "新增场-099",
      summary: "新增测试场次 099"
    });
    const revBatch = await revertReviewFiles(projectRoot, {
      batchId: pushed.batch.batchId,
      relPaths: pushed.batch.files.map((f) => f.relPath)
    });
    expect(revBatch.reassembled).toBe(true);
    expect(await fs.pathExists(path.join(projectRoot, "03_分镜与镜头", "场-099"))).toBe(false);
    expect(await fs.pathExists(path.join(projectRoot, "04_关键帧生成", "场-099"))).toBe(false);
    expect(await fs.pathExists(path.join(projectRoot, "05_视频生成", "场-099"))).toBe(false);
    expect(await fs.pathExists(path.join(projectRoot, "03_分镜与镜头"))).toBe(true);
    expect(await fs.pathExists(path.join(projectRoot, "04_关键帧生成"))).toBe(true);
    expect(await fs.pathExists(path.join(projectRoot, "05_视频生成"))).toBe(true);
    expect(await fs.readFile(shotOverviewAbs, "utf8")).not.toContain("场-099");
    expect(await fs.readFile(shotOverviewAbs, "utf8")).not.toContain("镜头-099");
    expect(await diffAgainstReviewBaseline(projectRoot)).toEqual([]);
  });

  test("8. __unpushed__ 保留与撤销不误消另一条哈希不同的 pending 推送批次", async () => {
    const projectRoot = await createIsolatedProject();
    const coreRel = "01_概念策划/故事内核.md";
    const coreAbs = path.join(projectRoot, "01_概念策划", "故事内核.md");
    const v0 = "# 故事内核\n\n基线 V0。\n";
    const v1 = "# 故事内核\n\nB1 推送版 V1。\n";
    const v2 = "# 故事内核\n\n未推送版 V2。\n";
    const v3 = "# 故事内核\n\n再次未推送版 V3。\n";
    await fs.writeFile(coreAbs, v0, "utf8");
    await initOrReadReviewBaseline(projectRoot);

    // 推 B1 (H1)
    await fs.writeFile(coreAbs, v1, "utf8");
    const b1 = await pushReviewBatch({ projectRoot, title: "推送 B1", summary: "改为 V1" });

    // 磁盘继续改为 V2 (H2 != H1)，进入 __unpushed__
    await fs.writeFile(coreAbs, v2, "utf8");
    const unpushed = await detectUnpushedChanges(projectRoot);
    expect(unpushed?.files.some((f) => f.relPath === coreRel)).toBe(true);

    // 对 __unpushed__ 执行保留：基线推进到 H2，但 B1(H1) 绝不可被误标为 kept/resolved
    const kept = await acceptReviewFiles(projectRoot, {
      batchId: UNPUSHED_BATCH_ID,
      relPaths: [coreRel]
    });
    expect(kept.resolvedBatchIds).not.toContain(b1.batch.batchId);
    let batches = await listExternalReviewBatches(projectRoot);
    const b1AfterKeep = batches.find((b) => b.batchId === b1.batch.batchId);
    expect(b1AfterKeep?.status).toBe("pending");
    expect(b1AfterKeep?.files[0]?.resolution).toBeUndefined();

    // 在基线已成为 H2 后再次未推送修改为 V3 并通过 __unpushed__ 撤销回 H2：
    // B1(baselineSha256=H0 != H2, currentSha256=H1) 仍绝不可被误消
    await fs.writeFile(coreAbs, v3, "utf8");
    const reverted = await revertReviewFiles(projectRoot, {
      batchId: UNPUSHED_BATCH_ID,
      relPaths: [coreRel]
    });
    expect(reverted.resolvedBatchIds).not.toContain(b1.batch.batchId);
    expect(await fs.readFile(coreAbs, "utf8")).toBe(v2);
    batches = await listExternalReviewBatches(projectRoot);
    const b1AfterRevert = batches.find((b) => b.batchId === b1.batch.batchId);
    expect(b1AfterRevert?.status).toBe("pending");
    expect(b1AfterRevert?.files[0]?.resolution).toBeUndefined();
  });

  test("9. [B-1] 省略或传入空 batchId 均报 400 review-batch-required，禁止绕过批次校验与乐观锁（含漂移、新稿与无基线项目）", async () => {
    // 9a. 无基线项目：省略/空 batchId 调用保留与撤销均报 400 且绝不静默初始化基线
    const freshRoot = await createIsolatedProject("avw-v6-r1-nobase-");
    const coreRel = "01_概念策划/故事内核.md";
    const manifestAbs = path.join(freshRoot, ".cranefilm", "review-baseline", "manifest.json");
    expect(await fs.pathExists(manifestAbs)).toBe(false);

    for (const badInput of [
      { relPaths: [coreRel] } as unknown as { batchId: string; relPaths: string[] },
      { batchId: "", relPaths: [coreRel] },
      { batchId: "   ", relPaths: [coreRel] }
    ]) {
      await expectReviewQueueError(acceptReviewFiles(freshRoot, badInput), "review-batch-required", 400);
      await expectReviewQueueError(revertReviewFiles(freshRoot, badInput), "review-batch-required", 400);
    }
    expect(await fs.pathExists(manifestAbs)).toBe(false);
    // 路径穿越优先报 path-refused（400）
    await expectReviewQueueError(
      acceptReviewFiles(freshRoot, { relPaths: ["../outside.md"] } as unknown as { batchId: string; relPaths: string[] }),
      "path-refused",
      400
    );

    // 9b. B1->V2 漂移 + 新建稿 V2 场景：省略/空 batchId 绝不覆写 V2、不删新稿、不写基线、不消 B1/B2
    const projectRoot = await createIsolatedProject("avw-v6-r1-b1-");
    const coreAbs = path.join(projectRoot, "01_概念策划", "故事内核.md");
    const newDraftRel = "01_概念策划/新稿V2.md";
    const newDraftAbs = path.join(projectRoot, "01_概念策划", "新稿V2.md");
    const v0 = "# 故事内核\n\n基线 V0。\n";
    const v1 = "# 故事内核\n\n批次 B1 V1。\n";
    const v2 = "# 故事内核\n\n二次改稿 V2。\n";
    await fs.writeFile(coreAbs, v0, "utf8");
    await initOrReadReviewBaseline(projectRoot);
    const v0Sha = sha256Buffer(v0);

    await fs.writeFile(coreAbs, v1, "utf8");
    const b1 = await pushReviewBatch({ projectRoot, title: "B1", summary: "V0→V1" });
    await fs.writeFile(coreAbs, v2, "utf8");
    const b2 = await pushReviewBatch({ projectRoot, title: "B2", summary: "V0→V2" });
    await fs.writeFile(newDraftAbs, "# 新稿 V2\n\n不可被无批次请求误删。\n", "utf8");

    for (const badInput of [
      { relPaths: [coreRel, newDraftRel] } as unknown as { batchId: string; relPaths: string[] },
      { batchId: "", relPaths: [coreRel, newDraftRel] }
    ]) {
      await expectReviewQueueError(revertReviewFiles(projectRoot, badInput), "review-batch-required", 400);
      await expectReviewQueueError(acceptReviewFiles(projectRoot, badInput), "review-batch-required", 400);
    }

    expect(await fs.readFile(coreAbs, "utf8")).toBe(v2);
    expect(await fs.readFile(newDraftAbs, "utf8")).toContain("不可被无批次请求误删");
    const manifestAfter = (await fs.readJson(
      path.join(projectRoot, ".cranefilm", "review-baseline", "manifest.json")
    )) as { files: Record<string, { sha256: string }> };
    expect(manifestAfter.files[coreRel]?.sha256).toBe(v0Sha);
    expect(manifestAfter.files[newDraftRel]).toBeUndefined();
    const batches = await listExternalReviewBatches(projectRoot);
    expect(batches.find((b) => b.batchId === b1.batch.batchId)?.status).toBe("pending");
    expect(batches.find((b) => b.batchId === b2.batch.batchId)?.status).toBe("pending");
  });

  test("10. [N-1] 递归扫描忽略大小写排除目录（如 内容/.TMP、04_图片提示词/.AVW），不进入 __unpushed__", async () => {
    const projectRoot = await createIsolatedProject("avw-v6-r1-n1-");
    await initOrReadReviewBaseline(projectRoot);

    const upperTmpRel = "内容/.TMP/secret.md";
    const upperAvwRel = "04_图片提示词/.AVW/hidden.md";
    await fs.ensureDir(path.join(projectRoot, "内容", ".TMP"));
    await fs.writeFile(path.join(projectRoot, "内容", ".TMP", "secret.md"), "# 不应被追踪\n", "utf8");
    await fs.ensureDir(path.join(projectRoot, "04_图片提示词", ".AVW"));
    await fs.writeFile(path.join(projectRoot, "04_图片提示词", ".AVW", "hidden.md"), "# 不应被追踪\n", "utf8");

    const tracked = await listTrackedFormalFiles(projectRoot);
    expect(tracked).not.toContain(upperTmpRel);
    expect(tracked).not.toContain(upperAvwRel);
    expect(await diffAgainstReviewBaseline(projectRoot)).toEqual([]);
    expect(await detectUnpushedChanges(projectRoot)).toBeNull();
  });

  test("11. [N-2] 显式批次基线已演进时（即使磁盘回写为与批次同哈希的 V1），撤销与保留均报 409 review-file-drifted 防误覆为新基线", async () => {
    const projectRoot = await createIsolatedProject("avw-v6-r1-n2-");
    const coreRel = "01_概念策划/故事内核.md";
    const coreAbs = path.join(projectRoot, "01_概念策划", "故事内核.md");
    const v0 = "# 故事内核\n\n基线 V0。\n";
    const v1 = "# 故事内核\n\n批次 B1 V1。\n";
    const v2 = "# 故事内核\n\n已保留的新基线 V2。\n";
    await fs.writeFile(coreAbs, v0, "utf8");
    await initOrReadReviewBaseline(projectRoot);
    const v0Sha = sha256Buffer(v0);
    const v2Sha = sha256Buffer(v2);

    // 推 B1 (baseline=V0, current=V1)
    await fs.writeFile(coreAbs, v1, "utf8");
    const b1 = await pushReviewBatch({ projectRoot, title: "B1", summary: "V0→V1" });

    // 外部改为 V2 并经 __unpushed__ 保留：基线演进为 V2，B1 保持 pending
    await fs.writeFile(coreAbs, v2, "utf8");
    await acceptReviewFiles(projectRoot, { batchId: UNPUSHED_BATCH_ID, relPaths: [coreRel] });

    // 随后磁盘又改回 V1（此时 diskSha === B1.currentSha256，但 manifest 基线是 V2 !== B1.baselineSha256）
    await fs.writeFile(coreAbs, v1, "utf8");

    const revErr = await expectReviewQueueError(
      revertReviewFiles(projectRoot, { batchId: b1.batch.batchId, relPaths: [coreRel] }),
      "review-file-drifted",
      409
    );
    expect(isReviewQueueError(revErr) && revErr.details?.driftedFiles?.[0]).toMatchObject({
      relPath: coreRel,
      expectedBaselineSha256: v0Sha,
      actualBaselineSha256: v2Sha
    });
    // 磁盘未被错覆为新基线 V2
    expect(await fs.readFile(coreAbs, "utf8")).toBe(v1);

    // 保留 B1 同样应被拦截（基线已非 B1 推送时的 V0），基线仍停留在 V2
    await expectReviewQueueError(
      acceptReviewFiles(projectRoot, { batchId: b1.batch.batchId, relPaths: [coreRel] }),
      "review-file-drifted",
      409
    );
    const manifestAfter = (await fs.readJson(
      path.join(projectRoot, ".cranefilm", "review-baseline", "manifest.json")
    )) as { files: Record<string, { sha256: string }> };
    expect(manifestAfter.files[coreRel]?.sha256).toBe(v2Sha);
  });
});
