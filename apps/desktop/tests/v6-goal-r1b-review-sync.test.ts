// V6 Round 1 (R1-B) 外部审阅基线同步、批注安全、速览加固、直写快照与提案状态回归测试：
// 覆盖 A1-02 (P0), A1-10 (P1), A1-11 (P1), A1-12 (P1 refreshProject), A1-13 (P2), A1-14 (P2), U3-01 (P1), U3-03 (P1)。
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterAll, describe, expect, it } from "vitest";
import { assembleContentTree } from "ai-video-workflow/lib/content-assemble";
import { createProject } from "ai-video-workflow/lib/init";
import {
  detectUnpushedChanges,
  initOrReadReviewBaseline,
  listExternalReviewBatches,
  pushReviewBatch,
  UNPUSHED_BATCH_ID,
} from "ai-video-workflow/lib/review-queue";
import { verifyProject } from "ai-video-workflow/lib/verify";

import { createRequestHandler, type AccessConfig } from "../src/service/main.js";
import { createFileProposalStore } from "../src/service/persist/proposal-store.js";
import {
  bindMemoryToDirectEditSnapshot,
  DirectEditSnapshotError,
  readDirectEditSnapshot,
  rollbackDirectEditSnapshot,
  saveDirectEditSnapshot,
} from "../src/service/project/direct-edit-snapshots.js";
import {
  countPendingExternalReviewBatches,
  invalidateExternalReviewCache,
  revertExternalReviewItems,
  syncBaselineAfterDesktopWrite,
  writeRevisionAnnotation,
} from "../src/service/project/external-review-service.js";
import { savePlanningDocument } from "../src/service/project/planning-service.js";
import { updateProjectConfig } from "../src/service/project/project-config-service.js";
import { createProjectSession, type ProjectSession } from "../src/service/project/session.js";
import { readStoryboardReview } from "../src/service/project/storyboard-review.js";
import { saveStoryboard } from "../src/service/project/storyboard-write.js";
import { readPublishWorkspace, writePublishWorkspace } from "../src/service/publish/store.js";

const createdRoots: string[] = [];
const runningServers: Array<{ server: Server; close(): Promise<void> }> = [];

function rmTree(target: string): void {
  if (!existsSync(target)) return;
  for (const entry of readdirSync(target, { withFileTypes: true })) {
    const full = path.join(target, entry.name);
    if (entry.isSymbolicLink()) {
      try {
        unlinkSync(full);
      } catch {
        rmdirSync(full);
      }
    } else if (entry.isDirectory()) {
      rmTree(full);
    } else {
      unlinkSync(full);
    }
  }
  rmdirSync(target);
}

afterAll(async () => {
  for (const item of runningServers.splice(0)) await item.close();
  while (createdRoots.length > 0) {
    rmTree(createdRoots.pop() as string);
  }
});

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function seedShot(projectRoot: string, shotNumber: string, extraManual = ""): void {
  const shotDir = path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", `镜头-${shotNumber}`);
  mkdirSync(shotDir, { recursive: true });
  writeFileSync(
    path.join(shotDir, `00_镜头-${shotNumber}.md`),
    [
      `# 镜头 ${shotNumber}：雨夜测试`,
      "",
      "> 所属场与组：场-001 ｜ 镜头组-001",
      "",
      "- 目标时长：10秒",
      "",
      "<!-- avw:manual:start name=整镜介绍 -->",
      extraManual || `镜头 ${shotNumber} 手工整镜介绍内容。`,
      "<!-- avw:manual:end name=整镜介绍 -->",
      "",
    ].join("\n"),
    "utf8",
  );
  writeFileSync(
    path.join(shotDir, "分镜-01.md"),
    [
      "# 分镜-01",
      "",
      "## 一、本段画面与动作",
      "",
      "- 景别与视角：近景。",
      `- 画面与动作：镜头 ${shotNumber} 的动作描述。`,
      "",
      "## 二、本段关键帧",
      "",
      "#### 关键帧 01",
      "",
      "- 对应分镜：分镜 1",
      `- 关键时刻：镜头 ${shotNumber} 关键帧描述。`,
      "",
      "```text",
      `Close-up shot ${shotNumber}, rain at night.`,
      "```",
      "",
      "## 三、视频提示词",
      "",
      "```text",
      `镜头${shotNumber}视频提示词，无配乐，无字幕。`,
      "```",
      "",
    ].join("\n"),
    "utf8",
  );
}

async function startFixtureServer(name: string): Promise<{
  projectRoot: string;
  session: ProjectSession;
  base: string;
  token: string;
}> {
  const tempRoot = mkdtempSync(path.join(tmpdir(), `r1b-rev-${name}-`));
  createdRoots.push(tempRoot);
  const projectRoot = await createProject({
    targetRoot: tempRoot,
    projectName: `${name}-proj`,
    pack: "official-ai-video",
    ide: "codex",
    imagePlatform: "openai",
    videoPlatform: "seedance",
  });
  seedShot(projectRoot, "001");
  seedShot(projectRoot, "002");
  await assembleContentTree(projectRoot, { skipBackup: true });
  await initOrReadReviewBaseline(projectRoot, { force: true });

  const session = createProjectSession();
  const config: AccessConfig = { token: `tok-r1b-${randomUUID().slice(0, 8)}`, allowedOrigins: [] };
  const server = createServer(createRequestHandler(config, session));
  const port = await new Promise<number>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve((server.address() as { port: number }).port));
  });
  runningServers.push({
    server,
    close: () =>
      new Promise<void>((resolve) => {
        if (!server.listening) return resolve();
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  });
  const base = `http://127.0.0.1:${port}`;
  const openRes = await fetch(`${base}/api/project/open`, {
    method: "POST",
    headers: { authorization: `Bearer ${config.token}`, "content-type": "application/json" },
    body: JSON.stringify({ path: projectRoot }),
  });
  expect(openRes.status).toBe(200);
  return { projectRoot, session, base, token: config.token };
}

describe("R1-B 外部审阅基线同步、批注与速览回归", () => {
  it("A1-02 (P0): 桌面端保存策划/配置/分镜/发布物料推进基线不生伪 __unpushed__，外部 AI 推送与撤销绝不误删桌面改动", async () => {
    const env = await startFixtureServer("a1-02");
    const { projectRoot, session } = env;

    // 1. 桌面端修改剧本 (Step 1)
    const scriptRel = "01_概念策划/剧本.md";
    const scriptContent = readFileSync(path.join(projectRoot, scriptRel), "utf8");
    const savedScript = await savePlanningDocument(projectRoot, {
      relPath: scriptRel,
      baseSha256: sha256(scriptContent),
      content: `${scriptContent.trimEnd()}\n\n## 第 9 场 导演桌面保存场次\n\n导演在桌面端写下的重要剧情。\n`,
    });
    expect(savedScript.status).toBe("saved");

    // 2. 桌面端修改 project.config.yaml
    await updateProjectConfig(projectRoot, { aspectRatio: "9:16" });

    // 3. 桌面端修改 Step 3 分镜（含自动装配派生文件）
    const sbReview = await readStoryboardReview(projectRoot, session.dataSource!.snapshot);
    const shot1 = sbReview.scenes[0]?.groups[0]?.shots.find((s) => s.shotId === "shot-001");
    expect(shot1).toBeDefined();
    const sbSaved = await saveStoryboard(projectRoot, session.dataSource!.snapshot, {
      shotId: "shot-001",
      baseline: {
        summarySha256: shot1!.summarySha256,
        segments: shot1!.segments.map((seg) => ({ relPath: seg.relPath, sha256: seg.sha256 })),
      },
      shot: { name: "雨夜重逢（桌面保存）" },
      segments: [],
    });
    expect(sbSaved.receipt.status).toBe("success");

    // 4. 桌面端修改 Step 7 发布物料
    const publishBundle = await readPublishWorkspace(projectRoot);
    publishBundle.platforms.douyin.title = "桌面端保存的抖音标题";
    await writePublishWorkspace(projectRoot, publishBundle);

    // 全部桌面端正式写入完成后，不得出现任何 __unpushed__
    expect(await detectUnpushedChanges(projectRoot)).toBeNull();
    expect(await countPendingExternalReviewBatches(projectRoot)).toBe(0);

    // 5. 外部 AI 仅修改故事内核并 push -> 批次里只有故事内核，绝不裹挟桌面修改
    const coreRel = "01_概念策划/故事内核.md";
    const coreAbs = path.join(projectRoot, coreRel);
    const coreBefore = readFileSync(coreAbs, "utf8");
    writeFileSync(coreAbs, `${coreBefore.trimEnd()}\n- 外部补充：AI 改写片段\n`, "utf8");
    const pushed = await pushReviewBatch({
      projectRoot,
      title: "外部 AI 修改故事内核",
      summary: "补充一句故事内核",
    });
    expect(pushed.batch.files.map((f) => f.relPath)).toEqual([coreRel]);

    // 6. 导演撤销外部 AI 批次 -> 故事内核恢复，但桌面修改的剧本/配置/分镜/发布全部完好保留
    const reverted = await revertExternalReviewItems(session, {
      batchId: pushed.batch.batchId,
      relPaths: [coreRel],
    });
    expect(reverted.ok).toBe(true);
    expect(readFileSync(path.join(projectRoot, "01_概念策划", "剧本.md"), "utf8")).toContain("导演在桌面端写下的重要剧情");
    expect(readFileSync(path.join(projectRoot, "project.config.yaml"), "utf8")).toContain("9:16");
    expect(readFileSync(path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "镜头-001", "00_镜头-001.md"), "utf8")).toContain("雨夜重逢（桌面保存）");
    expect(readFileSync(path.join(projectRoot, "07_发布物料", "01_标题.md"), "utf8")).toContain("桌面端保存的抖音标题");

    // 7. 若某文件正处于显式待审外部批次中，桌面端 syncBaselineAfterDesktopWrite 跳过该文件，不破坏外部批次基线
    writeFileSync(coreAbs, `${coreBefore.trimEnd()}\n- 外部待审新改法\n`, "utf8");
    const pendingPush = await pushReviewBatch({ projectRoot, title: "待审外部批次", summary: "待审" });
    await syncBaselineAfterDesktopWrite(projectRoot, [coreRel]);
    const batchesAfter = await listExternalReviewBatches(projectRoot);
    expect(batchesAfter.find((b) => b.batchId === pendingPush.batch.batchId)?.status).toBe("pending");

    // 8. 无基线项目（未启用外部审阅）调用 syncBaselineAfterDesktopWrite 绝不新建 .avw/review-baseline/
    const noBaselineRoot = mkdtempSync(path.join(tmpdir(), "r1b-nobase-"));
    createdRoots.push(noBaselineRoot);
    writeFileSync(path.join(noBaselineRoot, "project.config.yaml"), "formatVersion: 1\n", "utf8");
    await syncBaselineAfterDesktopWrite(noBaselineRoot, ["project.config.yaml"]);
    expect(existsSync(path.join(noBaselineRoot, ".avw", "review-baseline", "manifest.json"))).toBe(false);
  });

  it("A1-10 (P1): writeRevisionAnnotation 在 instruction/fieldLabel/batchTitle 含本机路径与相对链接时 verifyProject 依然全绿", async () => {
    const cleanTmp = mkdtempSync(path.join(tmpdir(), "r1b-a1-10-"));
    createdRoots.push(cleanTmp);
    const cleanRoot = await createProject({
      targetRoot: cleanTmp,
      projectName: "a1-10-verify",
      pack: "official-ai-video",
      ide: "codex",
      imagePlatform: "openai",
      videoPlatform: "seedance",
    });

    const annRes = await writeRevisionAnnotation(cleanRoot, {
      batchId: "batch-a1-10",
      batchTitle: "参考 D:\\素材\\旧版.png 与 [总表](../missing.md) `raw`",
      relPath: "01_概念策划/故事内核.md",
      fieldLabel: "字段 [图](../missing.png) C:\\demo\\foo\\a.png `tick`",
      originalExcerpt: "原片段 [剧本](./剧本.md)",
      instruction: "请参考 C:\\temp\\dir\\ref.png 的色调\n并对照 [剧本](./剧本.md) 和 ```嵌套代码块``` 调整节奏",
    });
    expect(annRes.ok).toBe(true);

    const verifyResult = await verifyProject({
      projectRoot: cleanRoot,
      ide: "codex",
      pack: "official-ai-video",
    });
    expect(verifyResult.issues).toEqual([]);
    expect(verifyResult.ok).toBe(true);
  });

  it("A1-11 & A1-14: 速览自动刷新新增镜头/保留同步快照、已删与未整理目标不报错、镜头组高亮、Step 7 不截断及 00_镜头手工块保留", async () => {
    const env = await startFixtureServer("a1-11-14");
    const headers = { authorization: `Bearer ${env.token}`, "content-type": "application/json" };

    // 1. 外部 AI 新增镜头 003（未手动点刷新）+ 编辑镜头组总览 + 编辑 00_镜头-001 手工块 + 删除镜头 002 + 新增未整理镜头 004
    seedShot(env.projectRoot, "003", "第三镜专属手工整镜说明。");
    const groupOverviewAbs = path.join(env.projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "00_镜头组总览.md");
    writeFileSync(groupOverviewAbs, "# 镜头组-001 镜头组总览\n\n- 组内氛围：冷雨霓虹强化版\n", "utf8");
    const shot1SummaryAbs = path.join(env.projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "镜头-001", "00_镜头-001.md");
    writeFileSync(
      shot1SummaryAbs,
      readFileSync(shot1SummaryAbs, "utf8")
        .replace("- 目标时长：10秒", "- 目标时长：7秒")
        .replace("镜头 001 手工整镜介绍内容。", "镜头 001 更新后的独特手工整镜说明。"),
      "utf8",
    );
    rmTree(path.join(env.projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "镜头-002"));
    await assembleContentTree(env.projectRoot, { force: true, skipBackup: true });

    // 未整理镜头 004（仅有 分镜-01.md，无 00_镜头-004.md）
    const shot4Dir = path.join(env.projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "镜头-004");
    mkdirSync(shot4Dir, { recursive: true });
    writeFileSync(
      path.join(shot4Dir, "分镜-01.md"),
      "# 分镜-01\n\n- 画面与动作：未整理第四镜独白画面。\n",
      "utf8",
    );

    // 填充 Step 7 让 00–03 超过 120 行，并在 04_封面文案.md 和新增 05_额外说明.md 写入改动
    const fillerLines = Array.from({ length: 45 }, (_, i) => `- 填充说明第 ${i + 1} 行：测试行`).join("\n");
    for (const fname of ["00_发布总表.md", "01_标题.md", "02_简介正文.md", "03_话题标签.md"]) {
      const p = path.join(env.projectRoot, "07_发布物料", fname);
      writeFileSync(p, `${readFileSync(p, "utf8").trimEnd()}\n\n${fillerLines}\n`, "utf8");
    }
    const coverCopyRel = "07_发布物料/04_封面文案.md";
    const coverCopyAbs = path.join(env.projectRoot, coverCopyRel);
    writeFileSync(coverCopyAbs, `${readFileSync(coverCopyAbs, "utf8").trimEnd()}\n- 封面大字更新：雨夜终局高光海报\n`, "utf8");
    const extraStep7Rel = "07_发布物料/05_额外说明.md";
    writeFileSync(path.join(env.projectRoot, extraStep7Rel), "# 额外说明\n\n- 投放备注：周五晚八点首发\n", "utf8");

    const pushed = await pushReviewBatch({
      projectRoot: env.projectRoot,
      title: "外部 AI 综合更新",
      summary: "增删镜头、改手工块与发布文案",
    });

    // (a) 无需手动刷新，直接速览新增的 shot-003 成功并高亮
    const peekShot3Res = await fetch(
      `${env.base}/api/review/peek?target=${encodeURIComponent("shot:shot-003")}&batchId=${encodeURIComponent(pushed.batch.batchId)}`,
      { headers },
    );
    const peekShot3 = (await peekShot3Res.json()) as { ok: boolean; data?: { exists: boolean; title: string } };
    expect(peekShot3.ok).toBe(true);
    expect(peekShot3.data?.exists).toBe(true);

    // (b) 已删除的 shot-002 与不存在的 scene/group 返回 ok: true, exists: false（不再报 peek-target-not-found 错误）
    for (const missingTarget of ["shot:shot-002", "scene:scn-999", "group:group-999"]) {
      const missingRes = await fetch(
        `${env.base}/api/review/peek?target=${encodeURIComponent(missingTarget)}&batchId=${encodeURIComponent(pushed.batch.batchId)}`,
        { headers },
      );
      const missingBody = (await missingRes.json()) as { ok: boolean; data?: { exists: boolean } };
      expect(missingBody.ok, missingTarget).toBe(true);
      expect(missingBody.data?.exists, missingTarget).toBe(false);
    }

    // (c) 未整理镜头 shot-004 速览从批次磁盘草稿回退展示，不报错
    const peekShot4Res = await fetch(
      `${env.base}/api/review/peek?target=${encodeURIComponent("shot:shot-004")}&batchId=${encodeURIComponent(pushed.batch.batchId)}`,
      { headers },
    );
    const peekShot4 = (await peekShot4Res.json()) as { ok: boolean; data?: { exists: boolean; sections: unknown[] } };
    expect(peekShot4.ok).toBe(true);
    expect(peekShot4.data?.exists).toBe(true);
    expect(JSON.stringify(peekShot4.data)).toContain("未整理第四镜独白画面");

    // (d) group:group-001 速览定位到镜头组总览并高亮改动行
    const peekGroupRes = await fetch(
      `${env.base}/api/review/peek?target=${encodeURIComponent("group:group-001")}&batchId=${encodeURIComponent(pushed.batch.batchId)}`,
      { headers },
    );
    const peekGroup = (await peekGroupRes.json()) as {
      ok: boolean;
      data?: {
        exists: boolean;
        sections: Array<{ kind: string; rows?: Array<{ label: string; touched?: boolean }>; lines?: Array<{ text: string; touched?: boolean }> }>;
      };
    };
    expect(peekGroup.ok).toBe(true);
    expect(peekGroup.data?.exists).toBe(true);
    expect(
      peekGroup.data?.sections.some(
        (s) => s.rows?.some((r) => r.label === "组内氛围" && r.touched) || s.lines?.some((l) => l.text.includes("冷雨霓虹强化版") && l.touched),
      ),
    ).toBe(true);

    // (e) A1-14: shot-001 已有 Step 4/5 提示词，仍保留 00_镜头-001.md 的手工块并标黄
    const peekShot1Res = await fetch(
      `${env.base}/api/review/peek?target=${encodeURIComponent("shot:shot-001")}&batchId=${encodeURIComponent(pushed.batch.batchId)}`,
      { headers },
    );
    const peekShot1 = (await peekShot1Res.json()) as {
      ok: boolean;
      data?: { sections: Array<{ kind: string; title?: string; lines?: Array<{ text: string; touched?: boolean }> }> };
    };
    expect(peekShot1.ok).toBe(true);
    const manualSec = peekShot1.data?.sections.find((s) => s.kind === "prose" && (s.title ?? "").includes("手工"));
    expect(manualSec).toBeDefined();
    expect(manualSec?.lines?.some((l) => l.text.includes("更新后的独特手工整镜说明") && l.touched === true)).toBe(true);

    // (f) A1-14: doc:publish 与 rel:07_发布物料/04_封面文案.md 不被 120 行截断隐藏，且包含新增 05_额外说明.md
    const peekPubRes = await fetch(
      `${env.base}/api/review/peek?target=doc:publish&batchId=${encodeURIComponent(pushed.batch.batchId)}`,
      { headers },
    );
    const peekPub = (await peekPubRes.json()) as {
      ok: boolean;
      data?: { sections: Array<{ kind: string; lines?: Array<{ text: string; touched?: boolean }> }> };
    };
    expect(peekPub.ok).toBe(true);
    expect(JSON.stringify(peekPub.data)).toContain("雨夜终局高光海报");
    expect(JSON.stringify(peekPub.data)).toContain("周五晚八点首发");
    expect(
      peekPub.data?.sections.some((s) => s.lines?.some((l) => l.text.includes("雨夜终局高光海报") && l.touched === true)),
    ).toBe(true);

    const peekSingleStep7Res = await fetch(
      `${env.base}/api/review/peek?target=${encodeURIComponent(`rel:${coverCopyRel}`)}&batchId=${encodeURIComponent(pushed.batch.batchId)}`,
      { headers },
    );
    const peekSingleStep7 = (await peekSingleStep7Res.json()) as {
      ok: boolean;
      data?: { targetKey: string; exists: boolean; sections: Array<{ lines?: Array<{ text: string; touched?: boolean }> }> };
    };
    expect(peekSingleStep7.ok).toBe(true);
    expect(peekSingleStep7.data?.targetKey).toBe(`rel:${coverCopyRel}`);
    expect(peekSingleStep7.data?.sections.some((s) => s.lines?.some((l) => l.text.includes("雨夜终局高光海报") && l.touched === true))).toBe(true);

    // (g) POST /api/review/external/keep 后自动刷新 session.dataSource.snapshot
    const keepRes = await fetch(`${env.base}/api/review/external/keep`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        batchId: pushed.batch.batchId,
        relPaths: pushed.batch.files.map((f) => f.relPath),
      }),
    });
    expect(keepRes.status).toBe(200);
    const updatedShot1InSnapshot = env.session.dataSource?.snapshot.shots.find((s) => s.shotId === "shot-001");
    expect(updatedShot1InSnapshot?.targetDuration).toContain("7");
  });

  it("A1-12: session.refreshProject() 立即失效外部审阅缓存", async () => {
    const env = await startFixtureServer("a1-12-refresh");
    invalidateExternalReviewCache(env.projectRoot);
    expect(await countPendingExternalReviewBatches(env.projectRoot)).toBe(0);

    // 在 2s TTL 内直接改盘产生未推送改动 -> 未失效前命中缓存 0，refreshProject 后立即回到 1
    const coreAbs = path.join(env.projectRoot, "01_概念策划", "故事内核.md");
    writeFileSync(coreAbs, `${readFileSync(coreAbs, "utf8").trimEnd()}\n- 缓存测试新增行\n`, "utf8");
    expect(await countPendingExternalReviewBatches(env.projectRoot)).toBe(0);

    const refreshed = await env.session.refreshProject();
    expect(refreshed.ok).toBe(true);
    expect(await countPendingExternalReviewBatches(env.projectRoot)).toBe(1);
  });

  it("A1-13: direct-edit-snapshots 拒绝 relPath='.'、并发 bindMemory 不丢 ID、回滚拒绝删除符号链接", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "r1b-a1-13-"));
    const outside = mkdtempSync(path.join(tmpdir(), "r1b-a1-13-out-"));
    createdRoots.push(root, outside);
    mkdirSync(path.join(root, "01_概念策划"), { recursive: true });
    const outsideFile = path.join(outside, "target.md");
    writeFileSync(outsideFile, "outside-secret", "utf8");

    // 1. 并发 bindMemoryToDirectEditSnapshot 必须保留两个 memoryId
    const saved = await saveDirectEditSnapshot({
      projectRoot: root,
      conversationId: "conv-1",
      turnId: "turn-1",
      title: "并发测试",
      summary: "并发绑定记忆",
      targets: [
        {
          relPath: "01_概念策划/新增.md",
          existedBefore: false,
          sha256Before: null,
          contentBefore: null,
          sha256After: sha256("hello"),
          contentAfter: "hello",
        },
      ],
    });
    await Promise.all([
      bindMemoryToDirectEditSnapshot(root, saved.directEditId, "mem-001"),
      bindMemoryToDirectEditSnapshot(root, saved.directEditId, "mem-002"),
    ]);
    const bound = await readDirectEditSnapshot(root, saved.directEditId);
    expect(bound?.boundMemoryIds.sort()).toEqual(["mem-001", "mem-002"]);

    // 2. relPath: "." 必须被 rollbackDirectEditSnapshot 拒绝
    const dotSnap = await saveDirectEditSnapshot({
      projectRoot: root,
      conversationId: "conv-1",
      turnId: "turn-2",
      title: "根路径测试",
      summary: "拒绝根目录",
      targets: [
        {
          relPath: ".",
          existedBefore: false,
          sha256Before: null,
          contentBefore: null,
          sha256After: sha256("x"),
          contentAfter: "x",
        },
      ],
    });
    await expect(
      rollbackDirectEditSnapshot({ projectRoot: root, directEditId: dotSnap.directEditId, force: true }),
    ).rejects.toBeInstanceOf(DirectEditSnapshotError);

    // 3. 回滚删除前发现目标是目录/符号链接（junction 逃逸父目录）必须拒绝且外部文件完好
    symlinkSync(
      outside,
      path.join(root, "01_概念策划", "escape-dir"),
      process.platform === "win32" ? "junction" : "dir",
    );
    const linkSnap = await saveDirectEditSnapshot({
      projectRoot: root,
      conversationId: "conv-1",
      turnId: "turn-3",
      title: "符号链接防护",
      summary: "拒绝删除逃逸目标",
      targets: [
        {
          relPath: "01_概念策划/escape-dir/target.md",
          existedBefore: false,
          sha256Before: null,
          contentBefore: null,
          sha256After: sha256("outside-secret"),
          contentAfter: "outside-secret",
        },
      ],
    });
    await expect(
      rollbackDirectEditSnapshot({ projectRoot: root, directEditId: linkSnap.directEditId, force: true }),
    ).rejects.toBeInstanceOf(DirectEditSnapshotError);
    expect(readFileSync(outsideFile, "utf8")).toBe("outside-secret");
  });

  it("U3-01 & U3-03: GET /api/proposals 返回 writeResultStatus 与 rolledBack；peek 仅提取当前 target 的 touchedHints 避免跨文件误高亮", async () => {
    const env = await startFixtureServer("u3-01-03");
    const headers = { authorization: `Bearer ${env.token}`, "content-type": "application/json" };
    const store = await createFileProposalStore(env.projectRoot);

    const shot1Rel = "03_分镜与镜头/场-001/镜头组-001/镜头-001/00_镜头-001.md";
    const shot1Disk = readFileSync(path.join(env.projectRoot, shot1Rel), "utf8");

    // 创建 3 条提案：1) 已采用写入；2) 已写入后撤回；3) 直接拒绝
    const pWritten = await store.save({
      origin: { userMessage: "改镜头1时长", agentRestatement: "将镜头 1 改为 6 秒" },
      targets: [
        {
          relPath: shot1Rel,
          anchor: { oldText: "- 目标时长：10秒" },
          newText: "- 目标时长：6秒",
          reason: "紧凑",
          baselineSha256: sha256(shot1Disk),
        },
      ],
      shotIds: ["shot-001"],
      requirements: { original: ["紧凑"], newGoal: "镜头 1 改为 6 秒", candidateKeeps: [], conflicts: [] },
    });

    // U3-03: 在提案仅改 shot-001 的「目标时长」时，速览 shot-002 不得误标黄 shot-002 的「目标时长」
    const peekShot1 = (await (
      await fetch(`${env.base}/api/review/peek?target=shot:shot-001&proposalId=${pWritten.id}`, { headers })
    ).json()) as {
      ok: boolean;
      data: { touchedHints: string[]; sections: Array<{ kind: string; rows?: Array<{ label: string; touched?: boolean }> }> };
    };
    expect(peekShot1.ok).toBe(true);
    expect(peekShot1.data.sections.find((s) => s.kind === "kv")?.rows?.find((r) => r.label === "目标时长")?.touched).toBe(true);

    const peekShot2 = (await (
      await fetch(`${env.base}/api/review/peek?target=shot:shot-002&proposalId=${pWritten.id}`, { headers })
    ).json()) as {
      ok: boolean;
      data: { touchedHints: string[]; sections: Array<{ kind: string; rows?: Array<{ label: string; touched?: boolean }> }> };
    };
    expect(peekShot2.ok).toBe(true);
    expect(peekShot2.data.touchedHints).toEqual([]);
    expect(peekShot2.data.sections.find((s) => s.kind === "kv")?.rows?.find((r) => r.label === "目标时长")?.touched).toBeUndefined();

    // 加固 5a: shot-1 与 shot-001 前导零归一化匹配
    const peekShotShortId = (await (
      await fetch(`${env.base}/api/review/peek?target=shot:shot-1&proposalId=${pWritten.id}`, { headers })
    ).json()) as {
      ok: boolean;
      data: { touchedHints: string[]; exists: boolean };
    };
    expect(peekShotShortId.ok).toBe(true);
    expect(peekShotShortId.data.touchedHints.some((h) => h.includes("目标时长"))).toBe(true);

    // 加固 5b: doc:publish 按文件过滤高亮时，仅改 03_分平台文案.md 不得将共享关键词回退标黄到 01_发布总览.md
    const pubDir = path.join(env.projectRoot, "07_发布物料");
    mkdirSync(pubDir, { recursive: true });
    writeFileSync(
      path.join(pubDir, "01_发布总览.md"),
      "# 发布总览\n\n- 宣传语：共享关键高亮短语旧版\n\n正文也提到共享关键高亮短语新版。\n",
      "utf8",
    );
    const pub03Rel = "07_发布物料/03_分平台文案.md";
    const pub03Raw = "# 分平台文案\n\n## 抖音\n\n共享关键高亮短语旧版\n";
    writeFileSync(path.join(env.projectRoot, pub03Rel), pub03Raw, "utf8");
    await env.session.refreshProject();
    const pPublish03 = await store.save({
      origin: { userMessage: "改分平台文案", agentRestatement: "仅改 03_分平台文案" },
      targets: [
        {
          relPath: pub03Rel,
          anchor: { oldText: "共享关键高亮短语旧版" },
          newText: "共享关键高亮短语新版",
          reason: "仅更新平台文案",
          baselineSha256: sha256(pub03Raw),
        },
      ],
      shotIds: [],
      requirements: { original: ["更新平台文案"], newGoal: "改 03_分平台文案", candidateKeeps: [], conflicts: [] },
    });
    const peekPublish = (await (
      await fetch(`${env.base}/api/review/peek?target=doc:publish&proposalId=${pPublish03.id}`, { headers })
    ).json()) as {
      ok: boolean;
      data: {
        sections: Array<{
          kind: string;
          title?: string;
          rows?: Array<{ key: string; label: string; value: string; touched?: boolean }>;
          lines?: Array<{ text: string; touched?: boolean }>;
        }>;
      };
    };
    expect(peekPublish.ok).toBe(true);
    const pubKv = peekPublish.data.sections.find((s) => s.kind === "kv");
    const pub01Row = pubKv?.rows?.find((r) => r.key.startsWith("01_发布总览.md-"));
    expect(pub01Row?.touched).toBeUndefined();
    const pub01Prose = peekPublish.data.sections.find((s) => s.kind === "prose" && s.title === "发布总览");
    expect(pub01Prose?.lines?.some((l) => l.touched === true)).toBe(false);
    const pub03Prose = peekPublish.data.sections.find((s) => s.kind === "prose" && s.title === "分平台文案");
    expect(pub03Prose?.lines?.some((l) => l.touched === true)).toBe(true);

    // 加固 6: 未整理草稿回退读盘严禁读取隐藏文件（如 .env / .secret.md）或非允许文本后缀（如 .bin），仅放行合法文本草稿
    const hiddenShotDir = path.join(env.projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "镜头-009");
    mkdirSync(hiddenShotDir, { recursive: true });
    writeFileSync(path.join(hiddenShotDir, ".env"), "HIDDEN_ENV_VALUE=must-not-leak\n", "utf8");
    writeFileSync(path.join(hiddenShotDir, ".secret.md"), "# 隐藏文档\n\nHIDDEN_MD_SECRET\n", "utf8");
    writeFileSync(path.join(hiddenShotDir, "payload.bin"), "RAW_BINARY_MUST_NOT_LEAK\n", "utf8");
    writeFileSync(path.join(hiddenShotDir, "分镜-01.md"), "# 分镜-01\n\n- 画面与动作：合法未整理草稿可见内容。\n", "utf8");
    const queueDir = path.join(env.projectRoot, ".avw", "review-queue");
    mkdirSync(queueDir, { recursive: true });
    const hiddenBatch = {
      schemaVersion: 1,
      batchId: "batch-hidden-check",
      createdAt: new Date().toISOString(),
      source: "external-ai",
      title: "含隐藏文件与二进制文件的未整理草稿批次",
      status: "pending",
      files: [
        {
          relPath: "03_分镜与镜头/场-001/镜头组-001/镜头-009/.env",
          changeType: "added",
          afterSha256: sha256("HIDDEN_ENV_VALUE=must-not-leak\n"),
          addedLines: 1,
          removedLines: 0,
          fieldDiffs: [],
          summary: "隐藏 env",
        },
        {
          relPath: "03_分镜与镜头/场-001/镜头组-001/镜头-009/.secret.md",
          changeType: "added",
          afterSha256: sha256("# 隐藏文档\n\nHIDDEN_MD_SECRET\n"),
          addedLines: 2,
          removedLines: 0,
          fieldDiffs: [],
          summary: "隐藏 md",
        },
        {
          relPath: "03_分镜与镜头/场-001/镜头组-001/镜头-009/payload.bin",
          changeType: "added",
          afterSha256: sha256("RAW_BINARY_MUST_NOT_LEAK\n"),
          addedLines: 1,
          removedLines: 0,
          fieldDiffs: [],
          summary: "非文本后缀",
        },
        {
          relPath: "03_分镜与镜头/场-001/镜头组-001/镜头-009/分镜-01.md",
          changeType: "added",
          afterSha256: sha256("# 分镜-01\n\n- 画面与动作：合法未整理草稿可见内容。\n"),
          addedLines: 3,
          removedLines: 0,
          fieldDiffs: [{ fieldLabel: "画面与动作", before: "", after: "合法未整理草稿可见内容。" }],
          summary: "合法草稿",
        },
      ],
      checks: { ok: true, verifyIssues: [], lintWarnings: [] },
      staleItems: [],
    };
    writeFileSync(path.join(queueDir, "batch-hidden-check.json"), JSON.stringify(hiddenBatch, null, 2), "utf8");
    const peekHiddenShot = (await (
      await fetch(`${env.base}/api/review/peek?target=shot:shot-009&batchId=batch-hidden-check`, { headers })
    ).json()) as {
      ok: boolean;
      data: { exists: boolean; sections: Array<{ text?: string }> };
    };
    expect(peekHiddenShot.ok, JSON.stringify(peekHiddenShot)).toBe(true);
    expect(peekHiddenShot.data.exists).toBe(true);
    const serializedHidden = JSON.stringify(peekHiddenShot.data);
    expect(serializedHidden).toContain("合法未整理草稿可见内容");
    expect(serializedHidden).not.toContain("HIDDEN_ENV_VALUE");
    expect(serializedHidden).not.toContain("HIDDEN_MD_SECRET");
    expect(serializedHidden).not.toContain("RAW_BINARY_MUST_NOT_LEAK");

    // U3-01: 分别构造 已采用 / 已撤回 / 已拒绝 三条 handled 提案并核对 GET /api/proposals 字段
    const confirmWritten = await env.session.confirmProposal(pWritten.id, [shot1Rel]);
    expect(confirmWritten.ok).toBe(true);
    const applyWritten = await env.session.applyProposal(pWritten.id);
    expect(applyWritten.ok).toBe(true);

    const shot1AfterFirst = readFileSync(path.join(env.projectRoot, shot1Rel), "utf8");
    const pRolledBack = await store.save({
      origin: { userMessage: "改镜头1时长为8秒", agentRestatement: "将镜头 1 改为 8 秒" },
      targets: [
        {
          relPath: shot1Rel,
          anchor: { oldText: "- 目标时长：6秒" },
          newText: "- 目标时长：8秒",
          reason: "略放缓",
          baselineSha256: sha256(shot1AfterFirst),
        },
      ],
      shotIds: ["shot-001"],
      requirements: { original: ["放缓"], newGoal: "镜头 1 改为 8 秒", candidateKeeps: [], conflicts: [] },
    });
    expect((await env.session.confirmProposal(pRolledBack.id, [shot1Rel])).ok).toBe(true);
    expect((await env.session.applyProposal(pRolledBack.id)).ok).toBe(true);
    expect((await env.session.rollbackProposal(pRolledBack.id)).ok).toBe(true);

    const pRejected = await store.save({
      origin: { userMessage: "忽略提案", agentRestatement: "测试拒绝" },
      targets: [
        {
          relPath: shot1Rel,
          anchor: { oldText: "- 目标时长：6秒" },
          newText: "- 目标时长：12秒",
          reason: "测试",
          baselineSha256: sha256(shot1AfterFirst),
        },
      ],
      shotIds: ["shot-001"],
      requirements: { original: ["拒绝"], newGoal: "测试拒绝", candidateKeeps: [], conflicts: [] },
    });
    expect((await env.session.rejectProposal(pRejected.id)).ok).toBe(true);

    const handledRes = await fetch(`${env.base}/api/proposals?status=handled`, { headers });
    expect(handledRes.status).toBe(200);
    const handledJson = (await handledRes.json()) as {
      ok: boolean;
      data: { proposals: Array<{ id: string; status: string; writeResultStatus: string | null; rolledBack: boolean }> };
    };
    expect(handledJson.ok).toBe(true);
    const byId = new Map(handledJson.data.proposals.map((item) => [item.id, item]));
    expect(byId.get(pWritten.id)).toMatchObject({
      status: "archived",
      writeResultStatus: "written",
      rolledBack: false,
    });
    expect(byId.get(pRolledBack.id)).toMatchObject({
      status: "archived",
      writeResultStatus: "written",
      rolledBack: true,
    });
    expect(byId.get(pRejected.id)).toMatchObject({
      status: "archived",
      writeResultStatus: null,
      rolledBack: false,
    });
  });
});
