// Batch 3 Line 3B 服务端与服务层回归测试：
// 覆盖 F-P1-02 / F-P1-04 / F-P1-06 / F-P1-07 / F-P2-02 / F-P2-04。
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterAll, describe, expect, it } from "vitest";
import { assembleContentTree } from "ai-video-workflow/lib/content-assemble";
import { createProject } from "ai-video-workflow/lib/init";
import { initOrReadReviewBaseline, pushReviewBatch, REVISION_ANNOTATION_REL_PATH, UNPUSHED_BATCH_ID } from "ai-video-workflow/lib/review-queue";
import { verifyProject } from "ai-video-workflow/lib/verify";

import { createRequestHandler, type AccessConfig } from "../src/service/main.js";
import {
  applyExternalBatchPeekHighlights,
  countPendingExternalReviewBatches,
  invalidateExternalReviewCache,
  keepExternalReviewItems,
  listExternalReviewQueue,
  writeRevisionAnnotation,
} from "../src/service/project/external-review-service.js";
import { peekReviewTarget, sanitizeCreatorText } from "../src/service/project/review-peek-rebase.js";
import { createProjectSession } from "../src/service/project/session.js";

const createdRoots: string[] = [];
const runningServers: Array<{ server: Server; close(): Promise<void> }> = [];

afterAll(async () => {
  for (const item of runningServers.splice(0)) await item.close();
  while (createdRoots.length > 0) {
    rmSync(createdRoots.pop() as string, { recursive: true, force: true });
  }
});

function seedShot(projectRoot: string, shotNumber: string, suffix = "", refsLine = "- 引用参考：[@老陈三视图](ref:chr-001)"): void {
  const folderName = `镜头-${shotNumber}${suffix}`;
  const shotDir = path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", folderName);
  mkdirSync(shotDir, { recursive: true });
  writeFileSync(
    path.join(shotDir, `00_镜头-${shotNumber}.md`),
    [
      `# 镜头 ${shotNumber}：雨夜对峙`,
      "",
      "> 所属场与组：场-001 ｜ 镜头组-001",
      "",
      "- 目标时长：10秒",
      "- 正文指纹：fp-123456",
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
      refsLine,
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

async function createFixtureProject(name: string, options?: { shot1Suffix?: string }): Promise<{ projectRoot: string }> {
  const tempRoot = mkdtempSync(path.join(tmpdir(), `v6-r3b-${name}-`));
  createdRoots.push(tempRoot);
  const projectRoot = await createProject({
    targetRoot: tempRoot,
    projectName: `${name}-proj`,
    pack: "official-ai-video",
    ide: "codex",
    imagePlatform: "openai",
    videoPlatform: "seedance",
  });
  seedShot(projectRoot, "001", options?.shot1Suffix ?? "");
  seedShot(projectRoot, "002");
  await assembleContentTree(projectRoot, { skipBackup: true });
  return { projectRoot };
}

describe("Batch 3 Line 3B · 外部审阅服务与右栏速览修复", () => {
  it("F-P1-02：writeRevisionAnnotation 用自适应代码围栏包裹原句、保留原 CRLF 换行并安全转义 CLI 参数", async () => {
    const { projectRoot } = await createFixtureProject("fp102");
    const annAbs = path.join(projectRoot, REVISION_ANNOTATION_REL_PATH);
    mkdirSync(path.dirname(annAbs), { recursive: true });
    writeFileSync(annAbs, "# 待返修批注\r\n\r\n已有 CRLF 内容。\r\n", "utf8");

    const res = await writeRevisionAnnotation(projectRoot, {
      batchId: "batch-001",
      batchTitle: "第一行\n第二行",
      relPath: "03_分镜与镜头/场-001/镜头组-001/镜头-001/00_镜头-001.md",
      fieldLabel: '动作 "特写" $HOME `test`',
      originalExcerpt: "```text\n[分镜](./分镜-01.md)\n[越界](../../../02_世界设定/角色/老陈/ref.png)\n```",
      instruction: '改为 "8秒" $(calc) `whoami` \\path\n第二行要求',
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    const written = readFileSync(annAbs, "utf8");
    expect(written).toContain("\r\n");
    expect(written.replace(/\r\n/gu, "")).not.toContain("\n");
    // 原句内含有 ``` 时应自动升级为 ````text 围栏
    expect(written).toContain("````text\r\n```text");
    expect(written).toContain("\r\n````\r\n");

    const cliLine = res.data.clipboardText.split("\n").find((l) => l.startsWith("3. ")) ?? "";
    expect(cliLine).toContain("--title ");
    expect(cliLine).toContain("--summary ");
    expect(cliLine).not.toContain("\r");
    expect(cliLine).not.toContain("$(calc)");
    expect(cliLine).not.toContain("`");
    expect(cliLine).not.toContain("$HOME");
    // 双引号参数内部不得包含未转义的裸双引号
    const titleArgMatch = cliLine.match(/--title "([^"]*)" --summary "([^"]*)"$/u);
    expect(titleArgMatch).not.toBeNull();

    // 写入多行相对链接与嵌套反引号原句后，verifyProject 不得在 待返修批注.md 触发 broken-relative-link / absolute-path-link
    const verifyFixtureRes = await verifyProject({ projectRoot, ide: "codex", pack: "official-ai-video" });
    expect(
      verifyFixtureRes.issues.filter(
        (issue) => issue.code === "broken-relative-link" || issue.code === "absolute-path-link",
      ),
    ).toEqual([]);

    // 在干净标准项目上写入同款带多行相对链接与嵌套反引号的批注，整库 verifyProject 必须严格 ok === true
    const cleanTmp = mkdtempSync(path.join(tmpdir(), "v6-r3b-fp102-verify-"));
    createdRoots.push(cleanTmp);
    const cleanRoot = await createProject({
      targetRoot: cleanTmp,
      projectName: "fp102-clean-verify",
      pack: "official-ai-video",
      ide: "codex",
      imagePlatform: "openai",
      videoPlatform: "seedance",
    });
    const cleanAnnRes = await writeRevisionAnnotation(cleanRoot, {
      batchId: "batch-001",
      relPath: "01_概念策划/01_故事内核与立意.md",
      originalExcerpt: "```text\n[分镜](./分镜-01.md)\n[越界](../../../02_世界设定/角色/老陈/ref.png)\nC:\\Users\\example\\secret.png\n```",
      instruction: "补充故事核心冲突描述",
    });
    expect(cleanAnnRes.ok).toBe(true);
    const verifyResult = await verifyProject({ projectRoot: cleanRoot, ide: "codex", pack: "official-ai-video" });
    expect(verifyResult.issues).toEqual([]);
    expect(verifyResult.ok).toBe(true);
  });

  it("F-P1-04：基线 manifest.json 损坏时 listExternalReviewQueue 与路由显式报错而非静默返回空", async () => {
    const { projectRoot } = await createFixtureProject("fp104");
    const manifestAbs = path.join(projectRoot, ".avw", "review-baseline", "manifest.json");
    mkdirSync(path.dirname(manifestAbs), { recursive: true });
    writeFileSync(manifestAbs, "{corrupt-json", "utf8");

    invalidateExternalReviewCache(projectRoot);
    await expect(listExternalReviewQueue(projectRoot)).rejects.toThrow();
    await expect(countPendingExternalReviewBatches(projectRoot)).rejects.toThrow();

    const session = createProjectSession();
    const config: AccessConfig = { token: "tok-r3b-fp104", allowedOrigins: [] };
    const server = createServer(((req: unknown, res: unknown) => createRequestHandler(config, session)(req as never, res as never)) as never);
    const port = await new Promise<number>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve((server.address() as { port: number }).port));
    });
    runningServers.push({
      server,
      close: () =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        }),
    });
    const base = `http://127.0.0.1:${port}`;
    await fetch(`${base}/api/project/open`, {
      method: "POST",
      headers: { authorization: `Bearer ${config.token}`, "content-type": "application/json" },
      body: JSON.stringify({ path: projectRoot }),
    });
    const extRes = await fetch(`${base}/api/review/external/queue`, {
      headers: { authorization: `Bearer ${config.token}` },
    });
    expect(extRes.status).toBe(500);
    const extBody = (await extRes.json()) as { ok: boolean; error?: { message: string } };
    expect(extBody.ok).toBe(false);
  });

  it("F-P1-06 + F-P1-07 + F-P2-02：按文件作用域标黄（无20条截断与短子串误匹配）、Step4图片提示词速览、目录优先分类、含..文件名放行、ref引用脱敏与指纹透传", async () => {
    const { projectRoot } = await createFixtureProject("fp106");
    // 添加含双点的合法文件名
    const dottedRel = "01_概念策划/v1..2.md";
    writeFileSync(path.join(projectRoot, dottedRel), "# 故事草稿 v1..2\n\n- 正文指纹：fp-dotted\n", "utf8");

    // 建基线后同时改 00_镜头-001.md（含25+字段与参考图变更）与 00_镜头-002.md
    await initOrReadReviewBaseline(projectRoot);
    const shot1SummaryAbs = path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "镜头-001", "00_镜头-001.md");
    const extraFields = Array.from({ length: 24 }, (_, idx) => `- 参数${idx + 1}：新值${idx + 1}`).join("\n");
    writeFileSync(
      shot1SummaryAbs,
      [
        "# 镜头 001：雨夜对峙",
        "",
        "> 所属场与组：场-001 ｜ 镜头组-001",
        "",
        "- 目标时长：6秒",
        "- 引用参考：[@老陈三视图](ref:chr-001)",
        "- 镜头说明：雨夜街口对峙开场。",
        "- 正文指纹：fp-new-999",
        extraFields,
        "",
      ].join("\n"),
      "utf8",
    );
    const shot2SummaryAbs = path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "镜头-002", "00_镜头-002.md");
    writeFileSync(
      shot2SummaryAbs,
      readFileSync(shot2SummaryAbs, "utf8").replace("- 目标时长：10秒", "- 目标时长：15秒"),
      "utf8",
    );
    await assembleContentTree(projectRoot, { force: true, skipBackup: true });

    const pushed = await pushReviewBatch({
      projectRoot,
      title: "批量修改镜头1与镜头2",
      summary: "调整参数与参考引用",
    });

    const session = createProjectSession();
    const opened = await session.openProject(projectRoot);
    expect(opened.ok).toBe(true);

    // 1. Step 4 图片提示词纳入 shot: 速览，且正文指纹由前端控制（服务端不硬删）
    const peekShot1 = await peekReviewTarget(session, { target: "shot:shot-001" });
    expect(peekShot1.ok).toBe(true);
    if (!peekShot1.ok) return;
    expect(peekShot1.data.sections.some((s) => s.kind === "prose" && (s.title ?? "").includes("图片提示词"))).toBe(true);
    const kvSection = peekShot1.data.sections.find((s) => s.kind === "kv");
    expect(kvSection?.kind === "kv" && kvSection.rows.some((r) => r.label === "正文指纹")).toBe(true);

    // 2. applyExternalBatchPeekHighlights 按目标文件过滤，24+ 个字段都能标黄，参考图变更也标黄「引用参考」
    const highlightedShot1 = await applyExternalBatchPeekHighlights(session, pushed.batch.batchId, peekShot1.data);
    const shot1Kv = highlightedShot1.sections.find((s) => s.kind === "kv");
    expect(shot1Kv?.kind === "kv").toBe(true);
    if (shot1Kv?.kind === "kv") {
      expect(shot1Kv.rows.find((r) => r.label === "参数24")?.touched).toBe(true);
      expect(shot1Kv.rows.find((r) => r.label === "引用参考")?.touched).toBe(true);
    }

    // 3. 镜头2不会串色镜头1的参数24，且不含反向短子串误匹配（如「雨夜」被「雨夜街口对峙开场。」反向命中）
    const peekShot2 = await peekReviewTarget(session, { target: "shot:shot-002" });
    expect(peekShot2.ok).toBe(true);
    if (!peekShot2.ok) return;
    const highlightedShot2 = await applyExternalBatchPeekHighlights(session, pushed.batch.batchId, peekShot2.data);
    expect(highlightedShot2.touchedHints).not.toContain("参数24");
    expect(highlightedShot2.touchedHints).not.toContain("雨夜街口对峙开场。");

    // 4. 含双点的合法文件名 v1..2.md 允许速览，父级目录穿越仍被拒绝
    const dottedPeek = await peekReviewTarget(session, { target: `rel:${dottedRel}` });
    expect(dottedPeek.ok).toBe(true);
    if (dottedPeek.ok) {
      expect(dottedPeek.data.exists).toBe(true);
      const dottedKv = dottedPeek.data.sections.find((s) => s.kind === "kv");
      expect(dottedKv?.kind === "kv" && dottedKv.rows.some((r) => r.label === "正文指纹")).toBe(true);
    }
    const traversalPeek = await peekReviewTarget(session, { target: "rel:01_概念策划/../secret.txt" });
    expect(traversalPeek.ok).toBe(false);
    if (!traversalPeek.ok) {
      expect(traversalPeek.error.code).toBe("invalid-target");
    }

    // 5. F-P1-07: sanitizeCreatorText 先展开 [@名](ref:id) 再脱敏
    const cleaned = sanitizeCreatorText("角色 [@老陈三视图](ref:chr-001) 与 [@茶馆场景图](ref:scn-001) <!-- avw:generated-hash: xyz -->");
    expect(cleaned).toBe("角色 @老陈三视图 与 @茶馆场景图");
    expect(cleaned).not.toContain("ref:");
    expect(cleaned).not.toContain("<!--");
  });

  it("F-P2-04：countPendingExternalReviewBatches 与 keep/revert 缓存失效链路正常", async () => {
    const { projectRoot } = await createFixtureProject("fp204");
    await initOrReadReviewBaseline(projectRoot, { force: true });
    const shot1Abs = path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "镜头-001", "00_镜头-001.md");
    writeFileSync(shot1Abs, readFileSync(shot1Abs, "utf8").replace("- 目标时长：10秒", "- 目标时长：7秒"), "utf8");

    invalidateExternalReviewCache(projectRoot);
    const count1 = await countPendingExternalReviewBatches(projectRoot);
    expect(count1).toBe(1);

    const keepRes = await keepExternalReviewItems(projectRoot, {
      batchId: UNPUSHED_BATCH_ID,
      relPaths: ["03_分镜与镜头/场-001/镜头组-001/镜头-001/00_镜头-001.md"],
    });
    expect(keepRes.ok).toBe(true);
    // keep 后缓存应立即失效，计数回到 0
    const count2 = await countPendingExternalReviewBatches(projectRoot);
    expect(count2).toBe(0);
  });
});
