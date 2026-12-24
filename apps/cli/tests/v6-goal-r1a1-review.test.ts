import fs from "fs-extra";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";

import { assembleContentTree } from "../src/lib/content-assemble.js";
import { createProject } from "../src/lib/init.js";
import {
  AVW_REVIEW_LOCK_REL_PATH,
  UNPUSHED_BATCH_ID,
  acceptReviewFiles,
  detectUnpushedChanges,
  diffAgainstReviewBaseline,
  diffMarkdownFields,
  dismissReviewFiles,
  extractMarkdownFields,
  initOrReadReviewBaseline,
  isReviewQueueError,
  listExternalReviewBatches,
  pushReviewBatch,
  revertReviewFiles
} from "../src/lib/review-queue.js";
import { syncProject } from "../src/lib/sync.js";
import { verifyProject } from "../src/lib/verify.js";

const tempRoots: string[] = [];
const repoRoot = path.resolve(__dirname, "..", "..", "..");

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((dir) => fs.remove(dir)));
});

async function seedReviewProject(options: {
  name?: string;
  startFrom?: "research" | "script";
  withTwoShots?: boolean;
  crlf?: boolean;
} = {}): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "avw-r1a1-review-"));
  tempRoots.push(root);
  const projectName = options.name ?? "review-regression";
  const projectRoot = await createProject({
    targetRoot: root,
    projectName,
    pack: "official-ai-video",
    ide: "codex",
    imagePlatform: "openai",
    videoPlatform: "seedance",
    startFrom: options.startFrom ?? "script"
  });
  await syncProject({ repoRoot, projectRoot, ide: "codex", pack: "official-ai-video" });

  const nl = options.crlf ? "\r\n" : "\n";
  await fs.outputFile(
    path.join(projectRoot, "02_世界设定", "角色设定.md"),
    [
      "# 角色设定",
      "",
      "## 林青",
      "",
      "- ID：chr-000000000000000000000001",
      "- 主角色：是",
      "- 三视图引用：@林青三视图",
      "- 常见服装：深灰布衣",
      "",
      "## 老陈",
      "",
      "- ID：chr-000000000000000000000002",
      "- 主角色：是",
      "- 三视图引用：@老陈三视图",
      "- 常见服装：藏青棉袄",
      ""
    ].join(nl),
    "utf8"
  );

  if (options.withTwoShots) {
    const groupDir = path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001");
    await fs.outputFile(path.join(projectRoot, "03_分镜与镜头", "场-001", "00_场总览.md"), `# 场-001 场总览${nl}`, "utf8");
    await fs.outputFile(path.join(groupDir, "00_镜头组总览.md"), `# 镜头组-001 镜头组总览${nl}`, "utf8");
    for (const [shotNo, order, title, action] of [
      ["001", "1", "清晨开场", "林青推开木门望向街口"],
      ["002", "2", "街口对话", "老陈端着热茶走近问候"]
    ] as const) {
      const shotDir = path.join(groupDir, `镜头-${shotNo}`);
      await fs.ensureDir(shotDir);
      await fs.outputFile(
        path.join(shotDir, `00_镜头-${shotNo}.md`),
        [
          `# 镜头 ${shotNo}：${title}`,
          "",
          `- 观看顺序：${order}`,
          "- 目标时长：10 秒",
          "",
          "## 一、分镜速览",
          "",
          "<!-- avw:auto:start name=分镜速览 -->",
          "（待刷新）",
          "<!-- avw:auto:end name=分镜速览 -->",
          "",
          "## 二、图片提示词",
          "",
          "<!-- avw:auto:start name=图片提示词 -->",
          "（待刷新）",
          "<!-- avw:auto:end name=图片提示词 -->",
          "",
          "## 三、完整视频提示词",
          "",
          "<!-- avw:manual:start name=视频提示词前段 -->",
          "@林青三视图、@老陈三视图。",
          "<!-- avw:manual:end name=视频提示词前段 -->",
          "",
          "<!-- avw:auto:start name=镜头段拼装 -->",
          "（待拼装）",
          "<!-- avw:auto:end name=镜头段拼装 -->",
          "",
          "<!-- avw:manual:start name=视频提示词后段 -->",
          "电影写实光影，无配乐、无字幕。",
          "<!-- avw:manual:end name=视频提示词后段 -->",
          ""
        ].join(nl),
        "utf8"
      );
      await fs.outputFile(
        path.join(shotDir, "分镜-01.md"),
        [
          `# 分镜-01：${title}`,
          "",
          "## 一、本段正文（画面与动作）",
          "",
          `- **画面与动作**：${action}。`,
          "- **分镜时长**：10 秒",
          "",
          "## 二、关键帧",
          "",
          "无。",
          "",
          "## 三、视频提示词片段",
          "",
          "```text",
          `镜头1：中景，${action}。`,
          "```",
          ""
        ].join(nl),
        "utf8"
      );
    }
    await assembleContentTree(projectRoot, { force: true });
    if (options.crlf) {
      // 将已生成的正式 Markdown 统一转为 CRLF，模拟 Windows 编辑器保存后的基线
      for (const rel of [
        "03_分镜与镜头/00_镜头总表.md",
        "03_分镜与镜头/01_分镜总表.md",
        "03_分镜与镜头/场-001/镜头组-001/镜头-001/00_镜头-001.md",
        "03_分镜与镜头/场-001/镜头组-001/镜头-001/分镜-01.md"
      ]) {
        const abs = path.join(projectRoot, ...rel.split("/"));
        const raw = await fs.readFile(abs, "utf8");
        await fs.writeFile(abs, raw.replace(/\r?\n/gu, "\r\n"), "utf8");
      }
    }
  }

  await fs.remove(path.join(projectRoot, ".cranefilm", "review-baseline"));
  await initOrReadReviewBaseline(projectRoot);
  return projectRoot;
}

describe("R1-A1 Review Queue & Concurrency Regressions", () => {
  test("A1-01: accepting newer explicit batch B2 supersedes B1 and resolves B1; UNPUSHED keep preserves B1", async () => {
    const projectRoot = await seedReviewProject();
    const kernelRel = "01_概念策划/故事内核.md";
    const kernelAbs = path.join(projectRoot, kernelRel);

    await fs.writeFile(kernelAbs, "# 故事内核\n\n- 一句话前提：第一版改稿\n", "utf8");
    const b1 = await pushReviewBatch({
      projectRoot,
      pack: "official-ai-video",
      ide: "codex",
      title: "批次 B1",
      summary: "首次推送"
    });

    await fs.writeFile(kernelAbs, "# 故事内核\n\n- 一句话前提：按导演意见修订后的第二版\n", "utf8");
    const b2 = await pushReviewBatch({
      projectRoot,
      pack: "official-ai-video",
      ide: "codex",
      title: "批次 B2",
      summary: "二次修订推送"
    });

    const accepted = await acceptReviewFiles(projectRoot, {
      batchId: b2.batch.batchId,
      relPaths: [kernelRel]
    });
    expect(accepted.acceptedRelPaths).toEqual([kernelRel]);

    const batches = await listExternalReviewBatches(projectRoot);
    const updatedB1 = batches.find((b) => b.batchId === b1.batch.batchId);
    const updatedB2 = batches.find((b) => b.batchId === b2.batch.batchId);
    expect(updatedB2?.status).toBe("resolved");
    expect(updatedB2?.files[0]?.resolution).toBe("kept");
    expect(updatedB1?.status).toBe("resolved");
    expect(updatedB1?.files[0]?.resolution).toBe("superseded");
    expect(batches.filter((b) => b.status === "pending")).toHaveLength(0);
    await expect(detectUnpushedChanges(projectRoot)).resolves.toBeNull();

    // 反向验证：对 UNPUSHED_BATCH_ID 执行保留绝不能静默吞掉显式待审批次
    await fs.writeFile(kernelAbs, "# 故事内核\n\n- 一句话前提：显式推送 B3\n", "utf8");
    const b3 = await pushReviewBatch({
      projectRoot,
      pack: "official-ai-video",
      ide: "codex",
      title: "批次 B3",
      summary: "显式待审"
    });
    await fs.writeFile(kernelAbs, "# 故事内核\n\n- 一句话前提：未推审手工改写\n", "utf8");
    await acceptReviewFiles(projectRoot, { batchId: UNPUSHED_BATCH_ID, relPaths: [kernelRel] });
    const afterUnpushedKeep = await listExternalReviewBatches(projectRoot);
    const b3After = afterUnpushedKeep.find((b) => b.batchId === b3.batch.batchId);
    expect(b3After?.status).toBe("pending");
    expect(b3After?.files[0]?.resolution).toBeUndefined();
  });

  test("A1-01: dismissReviewFiles resolves drifted explicit batch without touching disk or baseline", async () => {
    const projectRoot = await seedReviewProject();
    const kernelRel = "01_概念策划/故事内核.md";
    const kernelAbs = path.join(projectRoot, kernelRel);

    await fs.writeFile(kernelAbs, "# 故事内核\n\n- 一句话前提：B1 方案\n", "utf8");
    const b1 = await pushReviewBatch({
      projectRoot,
      pack: "official-ai-video",
      ide: "codex",
      title: "旧批次 B1",
      summary: "将被外部改动覆盖"
    });
    const newerDiskContent = "# 故事内核\n\n- 一句话前提：外部最新磁盘正文\n";
    await fs.writeFile(kernelAbs, newerDiskContent, "utf8");

    // 对 __unpushed__ 或非法路径拒绝
    await expect(dismissReviewFiles(projectRoot, { batchId: UNPUSHED_BATCH_ID })).rejects.toThrow();
    await expect(
      dismissReviewFiles(projectRoot, { batchId: b1.batch.batchId, relPaths: ["../outside.md"] })
    ).rejects.toThrow();

    const dismissed = await dismissReviewFiles(projectRoot, {
      batchId: b1.batch.batchId,
      relPaths: [kernelRel],
      reason: "已被后续手工修订替代"
    });
    expect(dismissed.dismissedRelPaths).toEqual([kernelRel]);
    expect(dismissed.batchResolved).toBe(true);
    const updatedBatches = await listExternalReviewBatches(projectRoot);
    const updatedB1 = updatedBatches.find((b) => b.batchId === b1.batch.batchId);
    expect(updatedB1?.status).toBe("resolved");
    expect(updatedB1?.files[0]?.resolution).toBe("dismissed");
    expect(updatedB1?.files[0]?.resolutionReason).toBe("已被后续手工修订替代");
    // 不修改磁盘文件
    expect(await fs.readFile(kernelAbs, "utf8")).toBe(newerDiskContent);
    // 也不推进基线：当前磁盘仍相对基线有差异
    const diffs = await diffAgainstReviewBaseline(projectRoot);
    expect(diffs.some((entry) => entry.relPath === kernelRel)).toBe(true);
  });

  test("A1-03: partial revert in multi-shot content tree refreshes shared derived summaries without 409", async () => {
    const projectRoot = await seedReviewProject({ withTwoShots: true });
    const shot1SbRel = "03_分镜与镜头/场-001/镜头组-001/镜头-001/分镜-01.md";
    const shot2SbRel = "03_分镜与镜头/场-001/镜头组-001/镜头-002/分镜-01.md";
    const shot1SbAbs = path.join(projectRoot, ...shot1SbRel.split("/"));
    const shot2SbAbs = path.join(projectRoot, ...shot2SbRel.split("/"));

    await fs.writeFile(
      shot1SbAbs,
      (await fs.readFile(shot1SbAbs, "utf8")).replace("林青推开木门望向街口", "林青缓缓拉开木门望向空街"),
      "utf8"
    );
    await fs.writeFile(
      shot2SbAbs,
      (await fs.readFile(shot2SbAbs, "utf8")).replace("老陈端着热茶走近问候", "老陈提着陶壶慢步走近寒暄"),
      "utf8"
    );
    await assembleContentTree(projectRoot, { force: true });

    const pushed = await pushReviewBatch({
      projectRoot,
      pack: "official-ai-video",
      ide: "codex",
      title: "双镜同步改稿",
      summary: "修改镜头 001 与 002 并刷新总表"
    });
    expect(pushed.batch.files.some((f) => f.relPath === "03_分镜与镜头/01_分镜总表.md")).toBe(true);

    // 仅撤销镜头 001（包含其分镜与镜头汇总），assembleContentTree 会重写共享的 03_分镜与镜头/01_分镜总表.md
    const shot1Paths = pushed.batch.files
      .filter((f) => f.relPath.includes("镜头-001"))
      .map((f) => f.relPath);
    const reverted = await revertReviewFiles(projectRoot, {
      batchId: pushed.batch.batchId,
      relPaths: shot1Paths
    });
    expect(reverted.revertedRelPaths).toEqual(expect.arrayContaining(shot1Paths));

    // 剩余未处理条目（镜头 002 + 共享总表 01_分镜总表.md）必须可直接保留，不报 409 review-file-drifted
    const batchesAfterRevert = await listExternalReviewBatches(projectRoot);
    const currentBatch = batchesAfterRevert.find((b) => b.batchId === pushed.batch.batchId)!;
    const remainingPaths = currentBatch.files
      .filter((f) => f.resolution === undefined)
      .map((f) => f.relPath);
    expect(remainingPaths.length).toBeGreaterThan(0);

    const accepted = await acceptReviewFiles(projectRoot, {
      batchId: pushed.batch.batchId,
      relPaths: remainingPaths
    });
    expect(accepted.acceptedRelPaths).toEqual(expect.arrayContaining(remainingPaths));
    await expect(detectUnpushedChanges(projectRoot)).resolves.toBeNull();
  });

  test("A1-03 safety guard: partial revert must NOT bypass review-file-drifted optimistic lock on user-edited mixed files", async () => {
    const projectRoot = await seedReviewProject({ withTwoShots: true });
    const shot1SbRel = "03_分镜与镜头/场-001/镜头组-001/镜头-001/分镜-01.md";
    const shot1SummaryRel = "03_分镜与镜头/场-001/镜头组-001/镜头-001/00_镜头-001.md";
    const shot1SbAbs = path.join(projectRoot, ...shot1SbRel.split("/"));
    const shot1SummaryAbs = path.join(projectRoot, ...shot1SummaryRel.split("/"));

    // 推审：修改镜头 001 分镜-01 并重拼（镜头 001 的混合汇总文件 00_镜头-001.md 自动区也进入同一批次）
    await fs.writeFile(
      shot1SbAbs,
      (await fs.readFile(shot1SbAbs, "utf8")).replace("林青推开木门望向街口", "林青快速推门走出巷口"),
      "utf8"
    );
    await assembleContentTree(projectRoot, { force: true });

    const pushed = await pushReviewBatch({
      projectRoot,
      pack: "official-ai-video",
      ide: "codex",
      title: "镜头 001 改稿",
      summary: "修改镜头 001 分镜并更新汇总"
    });
    expect(pushed.batch.files.some((f) => f.relPath === shot1SbRel)).toBe(true);
    expect(pushed.batch.files.some((f) => f.relPath === shot1SummaryRel)).toBe(true);

    // 推审后用户手工修改 00_镜头-001.md 的手动区块（视频提示词后段）
    const manualEditText = "用户手改：保留胶片颗粒与冷青暗部，绝不可被静默覆写。";
    const summaryBeforeManual = await fs.readFile(shot1SummaryAbs, "utf8");
    const summaryWithManualEdit = summaryBeforeManual.replace("电影写实光影，无配乐、无字幕。", manualEditText);
    expect(summaryWithManualEdit).not.toBe(summaryBeforeManual);
    await fs.writeFile(shot1SummaryAbs, summaryWithManualEdit, "utf8");

    // 局部撤销同批次里的 分镜-01.md（会触发 assembleContentTree 重写 00_镜头-001.md 的自动区块，但保留手动区）
    const partialRevert = await revertReviewFiles(projectRoot, {
      batchId: pushed.batch.batchId,
      relPaths: [shot1SbRel]
    });
    expect(partialRevert.revertedRelPaths).toEqual([shot1SbRel]);
    // 局部撤销的重拼不能破坏用户手改的手动区块
    expect(await fs.readFile(shot1SummaryAbs, "utf8")).toContain(manualEditText);

    // 此时再对该混合文件 00_镜头-001.md 执行撤销或保留，均必须按乐观锁拦截 review-file-drifted，且磁盘手改 100% 完好
    try {
      await revertReviewFiles(projectRoot, {
        batchId: pushed.batch.batchId,
        relPaths: [shot1SummaryRel]
      });
      expect.unreachable("revertReviewFiles should reject drifted mixed file");
    } catch (error) {
      expect(isReviewQueueError(error)).toBe(true);
      if (isReviewQueueError(error)) {
        expect(error.code).toBe("review-file-drifted");
      }
    }
    try {
      await acceptReviewFiles(projectRoot, {
        batchId: pushed.batch.batchId,
        relPaths: [shot1SummaryRel]
      });
      expect.unreachable("acceptReviewFiles should reject drifted mixed file");
    } catch (error) {
      expect(isReviewQueueError(error)).toBe(true);
      if (isReviewQueueError(error)) {
        expect(error.code).toBe("review-file-drifted");
      }
    }
    expect(await fs.readFile(shot1SummaryAbs, "utf8")).toContain(manualEditText);
  });

  test("A1-04: disabling research_step does not report existing 00_前期研究 files as fake deleted", async () => {
    const projectRoot = await seedReviewProject({ startFrom: "research" });
    const configPath = path.join(projectRoot, "project.config.yaml");
    const rawConfig = await fs.readFile(configPath, "utf8");
    const updatedConfig = rawConfig.replace(/enabled:\s*true/u, "enabled: false");
    expect(updatedConfig).not.toBe(rawConfig);
    await fs.writeFile(configPath, updatedConfig, "utf8");

    const diffs = await diffAgainstReviewBaseline(projectRoot);
    expect(diffs.map((entry) => entry.relPath)).toEqual(["project.config.yaml"]);
    expect(diffs.some((entry) => entry.relPath.startsWith("00_前期研究/"))).toBe(false);

    const accepted = await acceptReviewFiles(projectRoot, {
      batchId: UNPUSHED_BATCH_ID,
      relPaths: ["project.config.yaml"]
    });
    expect(accepted.acceptedRelPaths).toEqual(["project.config.yaml"]);
    await expect(detectUnpushedChanges(projectRoot)).resolves.toBeNull();
  });

  test("A1-05: case-only rename on win32 does not emit contradictory deleted+added deadlock", async () => {
    if (process.platform !== "win32") {
      return;
    }
    const projectRoot = await seedReviewProject();
    const oldAbs = path.join(projectRoot, "01_概念策划", "故事内核.md");
    const tmpAbs = path.join(projectRoot, "01_概念策划", "故事内核.__case_tmp__.md");
    const upperAbs = path.join(projectRoot, "01_概念策划", "故事内核.MD");
    await fs.rename(oldAbs, tmpAbs);
    await fs.rename(tmpAbs, upperAbs);

    const diffsUnedited = await diffAgainstReviewBaseline(projectRoot);
    expect(diffsUnedited).toEqual([]);

    await fs.writeFile(upperAbs, "# 故事内核\n\n- 一句话前提：大小写重命名后编辑\n", "utf8");
    const diffsEdited = await diffAgainstReviewBaseline(projectRoot);
    expect(diffsEdited).toHaveLength(1);
    expect(diffsEdited[0]?.changeType).toBe("modified");
    expect(diffsEdited[0]?.relPath).toBe("01_概念策划/故事内核.md");

    const accepted = await acceptReviewFiles(projectRoot, {
      batchId: UNPUSHED_BATCH_ID,
      relPaths: ["01_概念策划/故事内核.md"]
    });
    expect(accepted.acceptedRelPaths).toEqual(["01_概念策划/故事内核.md"]);
  });

  test("A1-07: live-PID review lock older than 30s is never stolen; dead-PID lock recovers cleanly under concurrency", async () => {
    const projectRoot = await seedReviewProject();
    const lockAbs = path.join(projectRoot, ...AVW_REVIEW_LOCK_REL_PATH.split("/"));
    await fs.ensureDir(path.dirname(lockAbs));

    // 1) 写入当前存活进程的锁文件，并把 mtime 拨回 120 秒前：绝不能被误抢
    await fs.writeJson(lockAbs, {
      pid: process.pid,
      token: "live-holder-token",
      hostname: os.hostname(),
      acquiredAt: new Date(Date.now() - 120_000).toISOString()
    });
    const oldTime = new Date(Date.now() - 120_000);
    await fs.utimes(lockAbs, oldTime, oldTime);

    // 用极短超时验证确实不会抢占存活锁（直接用 pushReviewBatch 测试太久，我们把锁在 600ms 后释放并确认等待而非抢占）
    const kernelAbs = path.join(projectRoot, "01_概念策划", "故事内核.md");
    await fs.writeFile(kernelAbs, "# 故事内核\n\n- 一句话前提：等待活锁释放\n", "utf8");
    let releasedAt = 0;
    const releaseTimer = setTimeout(() => {
      releasedAt = Date.now();
      void fs.remove(lockAbs);
    }, 350);

    const startedAt = Date.now();
    try {
      const res = await acceptReviewFiles(projectRoot, {
        batchId: UNPUSHED_BATCH_ID,
        relPaths: ["01_概念策划/故事内核.md"]
      });
      expect(res.acceptedRelPaths).toEqual(["01_概念策划/故事内核.md"]);
      expect(releasedAt).toBeGreaterThan(0);
      expect(Date.now() - startedAt).toBeGreaterThanOrEqual(300);
    } finally {
      clearTimeout(releaseTimer);
      await fs.remove(lockAbs).catch(() => undefined);
    }

    // 2) 写入已退出进程（极高非法 PID）的过期锁文件，验证并发恢复不报错且串行互斥
    await fs.writeJson(lockAbs, {
      pid: 99999999,
      token: "dead-holder-token",
      hostname: os.hostname(),
      acquiredAt: new Date(Date.now() - 120_000).toISOString()
    });
    await fs.utimes(lockAbs, oldTime, oldTime);
    await fs.writeFile(kernelAbs, "# 故事内核\n\n- 一句话前提：并发死锁恢复\n", "utf8");

    const results = await Promise.allSettled([
      pushReviewBatch({
        projectRoot,
        pack: "official-ai-video",
        ide: "codex",
        title: "并发批次 1",
        summary: "死锁恢复并发 1"
      }),
      pushReviewBatch({
        projectRoot,
        pack: "official-ai-video",
        ide: "codex",
        title: "并发批次 2",
        summary: "死锁恢复并发 2"
      })
    ]);
    expect(results.every((r) => r.status === "fulfilled")).toBe(true);
    expect(await fs.pathExists(lockAbs)).toBe(false);
  }, 20000);

  test("A1-08: CRLF baseline + content assemble + revert converges cleanly with zero false drift", async () => {
    const projectRoot = await seedReviewProject({ withTwoShots: true, crlf: true });
    // CRLF 基线下立即可用，不应误报未推审改动
    expect(await diffAgainstReviewBaseline(projectRoot)).toEqual([]);

    const sbRel = "03_分镜与镜头/场-001/镜头组-001/镜头-001/分镜-01.md";
    const sbAbs = path.join(projectRoot, ...sbRel.split("/"));
    const original = await fs.readFile(sbAbs, "utf8");
    await fs.writeFile(sbAbs, original.replace("林青推开木门望向街口", "林青转身关紧木门"), "utf8");
    await assembleContentTree(projectRoot, { force: true });

    const pushed = await pushReviewBatch({
      projectRoot,
      pack: "official-ai-video",
      ide: "codex",
      title: "CRLF 改稿",
      summary: "CRLF 环境下撤销收敛测试"
    });
    const reverted = await revertReviewFiles(projectRoot, {
      batchId: pushed.batch.batchId,
      relPaths: pushed.batch.files.map((f) => f.relPath)
    });
    expect(reverted.revertedRelPaths.length).toBeGreaterThan(0);

    // 撤销后不应残留未推审伪漂移，且 verify 不应报 content-summary-manual-drift
    await expect(detectUnpushedChanges(projectRoot)).resolves.toBeNull();
    const verified = await verifyProject({ projectRoot, ide: "codex", pack: "official-ai-video" });
    expect(verified.issues.some((issue) => issue.code === "content-summary-manual-drift")).toBe(false);
  });

  test("A1-09: extractMarkdownFields disambiguates duplicate field names across H2 and H3 sections", () => {
    const beforeMd = [
      "# 角色设定",
      "",
      "## 林青",
      "",
      "- 常见服装：深灰布衣",
      "",
      "### 状态：雨夜",
      "- 服装细节：湿透斗篷",
      "",
      "### 状态：晴日",
      "- 服装细节：干爽麻衣",
      "",
      "## 老陈",
      "",
      "- 常见服装：藏青棉袄",
      ""
    ].join("\n");
    const afterMd = beforeMd
      .replace("深灰布衣", "青灰长衫")
      .replace("藏青棉袄", "墨绿短袄")
      .replace("湿透斗篷", "滴水蓑衣");

    const fields = extractMarkdownFields(beforeMd);
    expect(fields.map((f) => f.fieldLabel)).toEqual(
      expect.arrayContaining([
        "林青 · 常见服装",
        "老陈 · 常见服装",
        "林青 · 状态：雨夜 · 服装细节",
        "林青 · 状态：晴日 · 服装细节"
      ])
    );

    const diffs = diffMarkdownFields(beforeMd, afterMd);
    expect(diffs.map((d) => d.fieldLabel)).toEqual([
      "林青 · 常见服装",
      "林青 · 状态：雨夜 · 服装细节",
      "老陈 · 常见服装"
    ]);

    // 编号型 H2 标题（如分镜模板的 `## 一、本段正文（画面与动作）`）在不重名时保持简洁字段名
    const storyboardFields = extractMarkdownFields(
      "# 分镜-01\n\n## 一、本段正文（画面与动作）\n\n- **景别与视角**：中景正面\n"
    );
    expect(storyboardFields.map((f) => f.fieldLabel)).toEqual(["文档标题", "景别与视角"]);
  });

  test("A1-14: --group-note merges with rename note instead of overwriting it", async () => {
    const projectRoot = await seedReviewProject();
    const oldAbs = path.join(projectRoot, "01_概念策划", "故事内核.md");
    const newAbs = path.join(projectRoot, "01_概念策划", "故事内核_新版.md");
    await fs.move(oldAbs, newAbs);

    const pushed = await pushReviewBatch({
      projectRoot,
      pack: "official-ai-video",
      ide: "codex",
      title: "重构概念文档",
      summary: "重命名故事内核",
      groupNote: "结构重构批次"
    });
    const notes = pushed.batch.files.map((f) => f.groupNote ?? "");
    expect(notes.some((note) => note.includes("结构重构批次") && note.includes("疑似重命名/移动"))).toBe(true);
  });

  test("A1-01 safety guard: accepting drifted file still fails with review-file-drifted", async () => {
    const projectRoot = await seedReviewProject();
    const kernelRel = "01_概念策划/故事内核.md";
    const kernelAbs = path.join(projectRoot, kernelRel);

    await fs.writeFile(kernelAbs, "# 故事内核\n\n- 一句话前提：推送版\n", "utf8");
    const pushed = await pushReviewBatch({
      projectRoot,
      pack: "official-ai-video",
      ide: "codex",
      title: "漂移检查",
      summary: "验证漂移保护"
    });
    await fs.writeFile(kernelAbs, "# 故事内核\n\n- 一句话前提：推审后又手改\n", "utf8");

    try {
      await acceptReviewFiles(projectRoot, { batchId: pushed.batch.batchId, relPaths: [kernelRel] });
      expect.unreachable("should throw review-file-drifted");
    } catch (error) {
      expect(isReviewQueueError(error)).toBe(true);
      if (isReviewQueueError(error)) {
        expect(error.code).toBe("review-file-drifted");
      }
    }
  });
});
