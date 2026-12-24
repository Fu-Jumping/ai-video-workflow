import fs from "fs-extra";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";

import { assembleContentTree, stampGeneratedFile } from "../src/lib/content-assemble.js";
import { createProject } from "../src/lib/init.js";
import {
  UNPUSHED_BATCH_ID,
  applyPartialReviewFile,
  assessFilePartialCapability,
  computeFileFieldDiffs,
  computePartialFieldMerge,
  detectUnpushedChanges,
  diffMarkdownFields,
  extractMarkdownFieldSpans,
  extractMarkdownFields,
  initOrReadReviewBaseline,
  isReviewQueueError,
  listExternalReviewBatches,
  pushReviewBatch,
  readBaselineSnapshotText
} from "../src/lib/review-queue.js";
import { syncProject } from "../src/lib/sync.js";
import { verifyProject } from "../src/lib/verify.js";

const tempRoots: string[] = [];
const repoRoot = path.resolve(__dirname, "..", "..", "..");

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((dir) => fs.remove(dir)));
});

async function seedShotProject(options: { crlf?: boolean } = {}): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "avw-2b-partial-"));
  tempRoots.push(root);
  const projectRoot = await createProject({
    targetRoot: root,
    projectName: "partial-review-test",
    pack: "official-ai-video",
    ide: "codex",
    imagePlatform: "openai",
    videoPlatform: "seedance",
    startFrom: "script"
  });
  await syncProject({ repoRoot, projectRoot, ide: "codex", pack: "official-ai-video" });

  const nl = options.crlf ? "\r\n" : "\n";
  const groupDir = path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001");
  const shotDir = path.join(groupDir, "镜头-001");
  await fs.ensureDir(shotDir);
  await fs.outputFile(path.join(projectRoot, "03_分镜与镜头", "场-001", "00_场总览.md"), `# 场-001 场总览${nl}`, "utf8");
  await fs.outputFile(path.join(groupDir, "00_镜头组总览.md"), `# 镜头组-001 镜头组总览${nl}`, "utf8");
  await fs.outputFile(
    path.join(shotDir, "00_镜头-001.md"),
    [
      "# 镜头 001：雨夜开场",
      "",
      "- 观看顺序：1",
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
      "@林青三视图，雨夜青石巷。",
      "<!-- avw:manual:end name=视频提示词前段 -->",
      "",
      "<!-- avw:auto:start name=镜头段拼装 -->",
      "（待拼装）",
      "<!-- avw:auto:end name=镜头段拼装 -->",
      "",
      "<!-- avw:manual:start name=视频提示词后段 -->",
      "电影写实光影，无配乐、无字幕。",
      "<!-- avw:manual:end name=视频提示词后段 -->",
      "",
      "### 完整视频提示词预览（自动生成）",
      "",
      "<!-- avw:auto:start name=完整视频提示词预览 -->",
      "（待拼装）",
      "<!-- avw:auto:end name=完整视频提示词预览 -->",
      ""
    ].join(nl),
    "utf8"
  );
  await fs.outputFile(
    path.join(shotDir, "分镜-01.md"),
    [
      "# 分镜-01：雨夜开场",
      "",
      "## 一、本段正文（画面与动作）",
      "",
      "- **景别与视角**：中景平视",
      "- **画面与动作**：林青推开木门望向街口。",
      "- **分镜时长**：10 秒",
      "",
      "## 二、关键帧",
      "",
      "无。",
      "",
      "## 三、视频提示词片段",
      "",
      "```text",
      "镜头1：中景，林青推开木门望向街口。",
      "```",
      ""
    ].join(nl),
    "utf8"
  );

  await assembleContentTree(projectRoot, { force: true });
  await fs.remove(path.join(projectRoot, ".cranefilm", "review-baseline"));
  await initOrReadReviewBaseline(projectRoot);
  return projectRoot;
}

describe("模块 2B：单文件字段级局部保留 / 撤回与 4 道护栏合并引擎", () => {
  test("extractMarkdownFieldSpans 与 extractMarkdownFields 语义完全等价，并准确标注行号与 inAutoBlock", () => {
    const md = [
      "\uFEFF# 镜头 001：雨夜开场",
      "",
      "- 观看顺序：1",
      "- **目标时长**：10 秒",
      "  - 子说明：含片头停顿",
      "",
      "## 一、分镜速览",
      "",
      "<!-- avw:auto:start name=分镜速览 -->",
      "<!-- avw:auto:hash=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef -->",
      "- 摘要：自动生成的速览字段",
      "<!-- avw:auto:end name=分镜速览 -->",
      "",
      "## 林青",
      "- 常见服装：深灰布衣",
      "",
      "## 老陈",
      "- 常见服装：藏青棉袄",
      ""
    ].join("\r\n");

    const doc = extractMarkdownFieldSpans(md, "03_分镜与镜头/场-001/镜头组-001/镜头-001/00_镜头-001.md");
    const fields = extractMarkdownFields(md);

    expect(doc.hasBom).toBe(true);
    expect(doc.eol).toBe("\r\n");
    expect(doc.hasTrailingNewline).toBe(true);
    expect(doc.blockIssues).toEqual([]);
    expect(doc.hasUnclosedFence).toBe(false);

    expect(fields).toEqual(
      doc.spans.map((s) => ({
        fieldKey: s.key,
        fieldLabel: s.label,
        value: s.normalizedValue
      }))
    );

    // 校验行号与 inAutoBlock
    const durationSpan = doc.spanByKey.get("kv:目标时长")!;
    expect(durationSpan.startLine).toBe(3);
    expect(durationSpan.endLine).toBe(4);
    expect(durationSpan.inAutoBlock).toBe(false);
    expect(durationSpan.rawLines).toEqual(["- **目标时长**：10 秒", "  - 子说明：含片头停顿"]);

    const autoField = doc.spanByKey.get("kv:一、分镜速览::摘要")!;
    expect(autoField.inAutoBlock).toBe(true);

    // 校验 A1-09 同名字段跨 H2 消歧保持不变
    expect(doc.spanByKey.get("kv:林青::常见服装")?.label).toBe("林青 · 常见服装");
    expect(doc.spanByKey.get("kv:老陈::常见服装")?.label).toBe("老陈 · 常见服装");
  });

  test("多处字段局部保留/撤回完整保留 BOM、CRLF、末尾换行与隐藏技术指纹，且支持新增/删除字段精准恢复", () => {
    const beforeMd = [
      "\uFEFF# 故事内核",
      "",
      "## 基本设定",
      "",
      "- 一句话前提：旧前提",
      "- 目标时长：10 秒",
      "- 视觉基调：冷蓝雨夜",
      "- 正文指纹：fp-old-111",
      ""
    ].join("\r\n");

    const afterMd = [
      "\uFEFF# 故事内核",
      "",
      "## 基本设定",
      "",
      "- 一句话前提：新前提（更紧凑）",
      "- 视觉基调：暖金黄昏",
      "- 补充风格：胶片颗粒",
      "- 正文指纹：fp-new-222",
      ""
    ].join("\r\n");

    const relPath = "01_概念策划/故事内核.md";
    const cap = assessFilePartialCapability(beforeMd, afterMd, relPath, "modified");
    expect(cap.partialCapable).toBe(true);
    expect(cap.editableFieldKeys).toEqual([
      "kv:基本设定::一句话前提",
      "kv:基本设定::视觉基调",
      "kv:基本设定::补充风格",
      "kv:基本设定::目标时长"
    ]);
    // 隐藏技术指纹绝不进入可编辑字段集合
    expect(cap.nonEditableFieldKeys).toContain("kv:基本设定::正文指纹");

    // 保留「一句话前提」与「补充风格」，撤回「视觉基调」的修改并恢复被删的「目标时长」
    const merged = computePartialFieldMerge(beforeMd, afterMd, relPath, {
      keepFieldKeys: ["kv:基本设定::一句话前提", "kv:基本设定::补充风格"],
      revertFieldKeys: ["kv:基本设定::视觉基调", "kv:基本设定::目标时长"]
    });
    expect(merged.ok).toBe(true);
    if (!merged.ok) return;
    expect(merged.mode).toBe("partial");

    // 严格保留 BOM、CRLF 与末尾换行
    expect(merged.mergedText.charCodeAt(0)).toBe(0xfeff);
    expect(merged.mergedText.endsWith("\r\n")).toBe(true);
    expect(merged.mergedText.replace(/\r\n/gu, "")).not.toContain("\n");

    // 精确验证保留字段、撤回字段、被恢复的删除字段及未触碰的技术指纹
    expect(merged.mergedText).toContain("- 一句话前提：新前提（更紧凑）");
    expect(merged.mergedText).toContain("- 补充风格：胶片颗粒");
    expect(merged.mergedText).toContain("- 视觉基调：冷蓝雨夜");
    expect(merged.mergedText).toContain("- 目标时长：10 秒");
    expect(merged.mergedText).toContain("- 正文指纹：fp-new-222");

    // 反向验证：撤回新增字段时应彻底删掉该新增行
    const revertAdded = computePartialFieldMerge(beforeMd, afterMd, relPath, {
      keepFieldKeys: ["kv:基本设定::一句话前提", "kv:基本设定::视觉基调", "kv:基本设定::目标时长"],
      revertFieldKeys: ["kv:基本设定::补充风格"]
    });
    expect(revertAdded.ok).toBe(true);
    if (revertAdded.ok) {
      expect(revertAdded.mergedText).not.toContain("补充风格");
      expect(revertAdded.mergedText).toContain("新前提（更紧凑）");
      expect(revertAdded.mergedText).toContain("暖金黄昏");
    }

    // 护栏 1：禁止将隐藏技术指纹放入 revertFieldKeys，禁止重叠或不完整分区
    const badTech = computePartialFieldMerge(beforeMd, afterMd, relPath, {
      keepFieldKeys: cap.editableFieldKeys,
      revertFieldKeys: ["kv:基本设定::正文指纹"]
    });
    expect(badTech.ok).toBe(false);
    if (!badTech.ok) expect(badTech.code).toBe("review-partial-invalid-selection");

    const badOverlap = computePartialFieldMerge(beforeMd, afterMd, relPath, {
      keepFieldKeys: ["kv:基本设定::一句话前提", "kv:基本设定::视觉基调"],
      revertFieldKeys: ["kv:基本设定::视觉基调", "kv:基本设定::补充风格", "kv:基本设定::目标时长"]
    });
    expect(badOverlap.ok).toBe(false);
    if (!badOverlap.ok) expect(badOverlap.code).toBe("review-partial-invalid-selection");

    const badIncomplete = computePartialFieldMerge(beforeMd, afterMd, relPath, {
      keepFieldKeys: ["kv:基本设定::一句话前提"],
      revertFieldKeys: ["kv:基本设定::视觉基调"]
    });
    expect(badIncomplete.ok).toBe(false);
    if (!badIncomplete.ok) expect(badIncomplete.code).toBe("review-partial-invalid-selection");
  });

  test("7 类透明降级场景矩阵：全部准确降级为 partialCapable: false 并给出清晰中文原因", () => {
    const baseTwoFields = "# 剧本\n\n- 字段A：旧A\n- 字段B：旧B\n";
    const modTwoFields = "# 剧本\n\n- 字段A：新A\n- 字段B：新B\n";

    // 1) 新增 / 删除文件
    const addedCap = assessFilePartialCapability("", modTwoFields, "01_概念策划/新文件.md", "added");
    expect(addedCap.partialCapable).toBe(false);
    expect(addedCap.partialBlockedReason).toContain("新增");

    const deletedCap = assessFilePartialCapability(baseTwoFields, "", "01_概念策划/旧文件.md", "deleted");
    expect(deletedCap.partialCapable).toBe(false);
    expect(deletedCap.partialBlockedReason).toContain("移除");

    // 2) 非 .md 文件
    const yamlCap = assessFilePartialCapability("a: 1\nb: 2\n", "a: 3\nb: 4\n", "project.config.yaml", "modified");
    expect(yamlCap.partialCapable).toBe(false);
    expect(yamlCap.partialBlockedReason).toContain("非 Markdown");

    // 3) 二进制内容与超 1MB 文件
    const binCap = assessFilePartialCapability("hello\0world", "hello\0new", "01_概念策划/a.md", "modified");
    expect(binCap.partialCapable).toBe(false);
    expect(binCap.partialBlockedReason).toContain("1MB");

    const hugeBefore = `# 巨型文稿\n\n- A：${"x".repeat(1024 * 1024 + 32)}\n- B：1\n`;
    const hugeAfter = `# 巨型文稿\n\n- A：${"y".repeat(1024 * 1024 + 32)}\n- B：2\n`;
    const hugeCap = assessFilePartialCapability(hugeBefore, hugeAfter, "01_概念策划/huge.md", "modified");
    expect(hugeCap.partialCapable).toBe(false);
    expect(hugeCap.partialBlockedReason).toContain("1MB");

    // 4) 整文件自动生成汇总总单（带 avw:auto:hash）
    const genBefore = stampGeneratedFile("# 图片发片提示词总单\n\n- 镜头1：旧\n- 镜头2：旧\n");
    const genAfter = stampGeneratedFile("# 图片发片提示词总单\n\n- 镜头1：新\n- 镜头2：新\n");
    const genCap = assessFilePartialCapability(genBefore, genAfter, "04_关键帧生成/00_图片发片提示词总单.md", "modified");
    expect(genCap.partialCapable).toBe(false);
    expect(genCap.partialBlockedReason).toContain("汇总总单");

    // 5) 退化或单处对比（仅 CRLF/BOM 差异、仅 1 处可编辑改动、1 可编辑 + 1 自动区）
    const eolCap = assessFilePartialCapability(baseTwoFields, baseTwoFields.replace(/\n/gu, "\r\n"), "01_概念策划/a.md", "modified");
    expect(eolCap.partialCapable).toBe(false);
    expect(eolCap.partialBlockedReason).toContain("编码");

    const singleCap = assessFilePartialCapability(baseTwoFields, "# 剧本\n\n- 字段A：新A\n- 字段B：旧B\n", "01_概念策划/a.md", "modified");
    expect(singleCap.partialCapable).toBe(false);
    expect(singleCap.editableFieldKeys).toHaveLength(1);

    const autoPlusOneBefore = [
      "# 镜头 001",
      "- 目标时长：10秒",
      "<!-- avw:auto:start name=速览 -->",
      "<!-- avw:auto:hash=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa -->",
      "- 自动项：旧",
      "<!-- avw:auto:end name=速览 -->",
      ""
    ].join("\n");
    const autoPlusOneAfter = [
      "# 镜头 001",
      "- 目标时长：8秒",
      "<!-- avw:auto:start name=速览 -->",
      "<!-- avw:auto:hash=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb -->",
      "- 自动项：新",
      "<!-- avw:auto:end name=速览 -->",
      ""
    ].join("\n");
    const autoPlusOneCap = assessFilePartialCapability(autoPlusOneBefore, autoPlusOneAfter, "03_分镜与镜头/00_镜头-001.md", "modified");
    expect(autoPlusOneCap.partialCapable).toBe(false);
    expect(autoPlusOneCap.editableFieldKeys).toEqual(["kv:目标时长"]);
    expect(autoPlusOneCap.autoBlockFieldKeys).toEqual(["kv:自动项"]);

    // 6) 未闭合/损坏自动区块标记 + 未闭合代码块围栏
    const brokenBlock = "# 镜头\n- A：新A\n- B：新B\n<!-- avw:auto:start name=坏块 -->\n未闭合内容\n";
    const brokenBlockCap = assessFilePartialCapability(baseTwoFields, brokenBlock, "01_概念策划/a.md", "modified");
    expect(brokenBlockCap.partialCapable).toBe(false);
    expect(brokenBlockCap.partialBlockedReason).toContain("自动区块标记");

    const unclosedFence = "# 剧本\n\n- 字段A：新A\n- 字段B：新B\n\n```text\n未闭合围栏\n";
    const fenceCap = assessFilePartialCapability(baseTwoFields, unclosedFence, "01_概念策划/a.md", "modified");
    expect(fenceCap.partialCapable).toBe(false);
    expect(fenceCap.partialBlockedReason).toContain("代码块围栏");

    // 7) 骨架漂移（标题层级增删 / 标题重命名 / 重复段落序号漂移）
    const headingBefore = "# 角色\n\n## 第一节\n- A：旧A\n- B：旧B\n";
    const headingRenamed = "# 角色\n\n## 第一节（改名）\n- A：新A\n- B：新B\n";
    const headingDriftCap = assessFilePartialCapability(headingBefore, headingRenamed, "02_世界设定/角色.md", "modified");
    expect(headingDriftCap.partialCapable).toBe(false);
    expect(headingDriftCap.partialBlockedReason).toContain("骨架漂移");

    const headingAdded = "# 角色\n\n## 第一节\n- A：新A\n- B：新B\n\n## 新增空节\n";
    const headingAddCap = assessFilePartialCapability(headingBefore, headingAdded, "02_世界设定/角色.md", "modified");
    expect(headingAddCap.partialCapable).toBe(false);
    expect(headingAddCap.partialBlockedReason).toContain("骨架漂移");

    const proseShiftBefore = "# 文档\n\n## 正文\n\n- 景别：近景\n\n原始自由段落。\n";
    const proseShiftAfter = "# 文档\n\n## 正文\n\n新插自由段落。\n\n- 景别：特写\n\n原始自由段落。\n";
    const proseShiftCap = assessFilePartialCapability(proseShiftBefore, proseShiftAfter, "01_概念策划/剧本.md", "modified");
    expect(proseShiftCap.partialCapable).toBe(false);
    expect(proseShiftCap.partialBlockedReason).toContain("骨架漂移");
  });

  test("护栏 4 内存往返自证失败立即中止写盘（磁盘、基线与批次文件零改动）", async () => {
    const projectRoot = await seedShotProject();
    const docRel = "01_概念策划/故事内核.md";
    const docAbs = path.join(projectRoot, ...docRel.split("/"));

    const v0 = ["# 故事内核", "", "## 段落", "", "- 字段A：旧A", "原始说明段落", "- 字段B：旧B", ""].join("\n");
    await fs.writeFile(docAbs, v0, "utf8");
    await fs.remove(path.join(projectRoot, ".cranefilm", "review-baseline"));
    await initOrReadReviewBaseline(projectRoot);

    // 构造真实 Markdown 语法捕获陷阱：V0 中「字段A」位于「原始说明段落（section:段落）」正上方；
    // V1 删掉「字段A」并把「原始说明段落」改为缩进子项 `  - 独立子项`（无上文 KV 时解析为 section:段落）；
    // 若局部撤回「字段A」的删除并保留 `section:段落`，精确锚点会把 `- 字段A：旧A` 恢复到 `  - 独立子项` 正上方，
    // 导致再次解析时 `- 字段A：旧A` 吞并 `  - 独立子项`、section:段落 消失 —— 护栏 4 必须在落盘前拦截！
    const v1 = ["# 故事内核", "", "## 段落", "", "  - 独立子项", "- 字段B：新B", ""].join("\n");
    await fs.writeFile(docAbs, v1, "utf8");
    const pushed = await pushReviewBatch({
      projectRoot,
      title: "语法陷阱测试",
      summary: "验证护栏 4 往返自证中止写盘"
    });

    const directMerge = computePartialFieldMerge(v0, v1, docRel, {
      keepFieldKeys: ["section:段落", "kv:段落::字段B"],
      revertFieldKeys: ["kv:段落::字段A"]
    });
    expect(directMerge.ok).toBe(false);
    if (!directMerge.ok) {
      expect(directMerge.code).toBe("review-partial-merge-conflict");
    }

    const batchAbs = path.join(projectRoot, ".cranefilm", "review-queue", `${pushed.batch.batchId}.json`);
    const batchBefore = await fs.readFile(batchAbs, "utf8");

    try {
      await applyPartialReviewFile(projectRoot, {
        batchId: pushed.batch.batchId,
        relPath: docRel,
        keepFieldKeys: ["section:段落", "kv:段落::字段B"],
        revertFieldKeys: ["kv:段落::字段A"]
      });
      expect.unreachable("applyPartialReviewFile should reject on round-trip verification failure");
    } catch (error) {
      expect(isReviewQueueError(error)).toBe(true);
      if (isReviewQueueError(error)) {
        expect(error.code).toBe("review-partial-merge-conflict");
        expect(error.httpStatus).toBe(409);
      }
    }

    // 严守零写盘红线：磁盘文稿、基线快照与批次 JSON 均逐字节不变
    expect(await fs.readFile(docAbs, "utf8")).toBe(v1);
    expect(await readBaselineSnapshotText(projectRoot, docRel)).toBe(v0);
    expect(await fs.readFile(batchAbs, "utf8")).toBe(batchBefore);
  });

  test("分镜 00_镜头-001.md 局部保留后自动重拼并同步完整视频提示词预览基线，杜绝 __unpushed__ 幽灵改动", async () => {
    const projectRoot = await seedShotProject();
    const shotRel = "03_分镜与镜头/场-001/镜头组-001/镜头-001/00_镜头-001.md";
    const shotAbs = path.join(projectRoot, ...shotRel.split("/"));

    const original = await fs.readFile(shotAbs, "utf8");
    const edited = original
      .replace("- 观看顺序：1", "- 观看顺序：2")
      .replace("- 目标时长：10 秒", "- 目标时长：6 秒")
      .replace("@林青三视图，雨夜青石巷。", "@林青三视图，倾盆大雨青石巷。")
      .replace("电影写实光影，无配乐、无字幕。", "赛博霓虹光影，快切转场。");
    expect(edited).not.toBe(original);
    await fs.writeFile(shotAbs, edited, "utf8");
    await assembleContentTree(projectRoot, { force: false });

    const pushed = await pushReviewBatch({
      projectRoot,
      title: "调整镜头 001 参数与前后段提示词",
      summary: "修改顺序、时长以及视频提示词前段与后段"
    });
    const shotEntry = pushed.batch.files.find((f) => f.relPath === shotRel);
    expect(shotEntry).toBeDefined();

    const afterAssembleText = await fs.readFile(shotAbs, "utf8");
    const beforeSnapText = (await readBaselineSnapshotText(projectRoot, shotRel))!;
    const cap = assessFilePartialCapability(beforeSnapText, afterAssembleText, shotRel, "modified");
    expect(cap.partialCapable).toBe(true);
    // 自动预览区块被识别为 autoBlockFieldKeys，绝不可编辑
    expect(cap.autoBlockFieldKeys.length).toBeGreaterThan(0);
    expect(cap.editableFieldKeys).toEqual(
      expect.arrayContaining(["kv:观看顺序", "kv:目标时长"])
    );
    const frontPromptKey = cap.editableFieldKeys.find((k) => {
      const diff = computeFileFieldDiffs(beforeSnapText, afterAssembleText).find((d) => d.fieldKey === k);
      return diff?.after.includes("倾盆大雨青石巷");
    });
    const backPromptKey = cap.editableFieldKeys.find((k) => {
      const diff = computeFileFieldDiffs(beforeSnapText, afterAssembleText).find((d) => d.fieldKey === k);
      return diff?.after.includes("赛博霓虹光影");
    });
    expect(frontPromptKey).toBeDefined();
    expect(backPromptKey).toBeDefined();

    // 局部保留「观看顺序」与「视频提示词前段」，撤回「目标时长」与「视频提示词后段」
    const keepKeys = ["kv:观看顺序", frontPromptKey!];
    const revertKeys = cap.editableFieldKeys.filter((k) => !keepKeys.includes(k));
    expect(revertKeys).toContain("kv:目标时长");
    expect(revertKeys).toContain(backPromptKey!);

    const applied = await applyPartialReviewFile(projectRoot, {
      batchId: pushed.batch.batchId,
      relPath: shotRel,
      keepFieldKeys: keepKeys,
      revertFieldKeys: revertKeys,
      expectedBaselineSha256: shotEntry!.baselineSha256,
      expectedDiskSha256: shotEntry!.currentSha256
    });
    expect(applied.mode).toBe("partially-kept");
    expect(applied.reassembled).toBe(true);
    expect(applied.keptFieldKeys).toEqual(keepKeys);
    expect(applied.revertedFieldKeys).toEqual(revertKeys);
    expect(applied.syncedAutoPreviewRelPaths).toContain(shotRel);

    const finalDisk = await fs.readFile(shotAbs, "utf8");
    expect(finalDisk).toContain("- 观看顺序：2");
    expect(finalDisk).toContain("- 目标时长：10 秒");
    expect(finalDisk).toContain("@林青三视图，倾盆大雨青石巷。");
    expect(finalDisk).toContain("电影写实光影，无配乐、无字幕。");
    expect(finalDisk).not.toContain("赛博霓虹光影");

    // 完整视频提示词预览自动区块应同步刷新为混合后的前段+后段，且已同步进基线快照
    const previewBlockStart = finalDisk.indexOf("<!-- avw:auto:start name=完整视频提示词预览 -->");
    const previewBlockEnd = finalDisk.indexOf("<!-- avw:auto:end name=完整视频提示词预览 -->");
    expect(previewBlockStart).toBeGreaterThan(-1);
    const previewBody = finalDisk.slice(previewBlockStart, previewBlockEnd);
    expect(previewBody).toContain("倾盆大雨青石巷");
    expect(previewBody).toContain("电影写实光影，无配乐、无字幕。");
    expect(previewBody).not.toContain("赛博霓虹光影");

    // 基线快照与当前磁盘完全一致，00_镜头-001.md 绝不冒出 __unpushed__ 幽灵改动
    expect(await readBaselineSnapshotText(projectRoot, shotRel)).toBe(finalDisk);
    const unpushedAfter = await detectUnpushedChanges(projectRoot, { includeChecks: false });
    expect(unpushedAfter?.files.some((f) => f.relPath === shotRel) ?? false).toBe(false);

    // 批次 JSON 中该文件记录 resolution: "partially-kept" 及 partialDetail
    const batches = await listExternalReviewBatches(projectRoot);
    const updatedBatch = batches.find((b) => b.batchId === pushed.batch.batchId)!;
    const updatedShotEntry = updatedBatch.files.find((f) => f.relPath === shotRel)!;
    expect(updatedShotEntry.resolution).toBe("partially-kept");
    expect(updatedShotEntry.partialDetail).toEqual({
      keptFieldKeys: keepKeys,
      revertedFieldKeys: revertKeys
    });

    // 若同批无其他未审文件，或仅剩派生总单，verifyProject 不应出现自动区块漂移
    const verified = await verifyProject({ projectRoot, ide: "codex", pack: "official-ai-video" });
    expect(verified.issues.some((issue) => issue.code === "content-summary-manual-drift")).toBe(false);
  });

  test("跨批次 superseded 收敛与 __unpushed__ 虚拟批次红线保护（及双 SHA256 乐观锁拦截）", async () => {
    const projectRoot = await seedShotProject();
    const kernelRel = "01_概念策划/故事内核.md";
    const kernelAbs = path.join(projectRoot, ...kernelRel.split("/"));

    await fs.writeFile(kernelAbs, "# 故事内核\n\n- 核心主题：主题 V0\n- 目标受众：受众 V0\n", "utf8");
    await fs.remove(path.join(projectRoot, ".cranefilm", "review-baseline"));
    await initOrReadReviewBaseline(projectRoot);

    // Push B1 -> 再改 -> Push B2
    await fs.writeFile(kernelAbs, "# 故事内核\n\n- 核心主题：主题 V1\n- 目标受众：受众 V1\n", "utf8");
    const b1 = await pushReviewBatch({ projectRoot, title: "批次 B1", summary: "V0->V1" });

    await fs.writeFile(kernelAbs, "# 故事内核\n\n- 核心主题：主题 V2\n- 目标受众：受众 V2\n", "utf8");
    const b2 = await pushReviewBatch({ projectRoot, title: "批次 B2", summary: "V0->V2" });

    // 错误的 expectedDiskSha256 触发 409 review-file-drifted
    try {
      await applyPartialReviewFile(projectRoot, {
        batchId: b2.batch.batchId,
        relPath: kernelRel,
        keepFieldKeys: ["kv:核心主题"],
        revertFieldKeys: ["kv:目标受众"],
        expectedDiskSha256: "0".repeat(64)
      });
      expect.unreachable("should reject stale expectedDiskSha256");
    } catch (error) {
      expect(isReviewQueueError(error)).toBe(true);
      if (isReviewQueueError(error)) {
        expect(error.code).toBe("review-file-drifted");
        expect(error.httpStatus).toBe(409);
      }
    }

    // 对显式批次 B2 执行局部保留 -> B2 标 partially-kept 完结，B1 按 A1-01 收敛为 superseded 完结
    const resB2 = await applyPartialReviewFile(projectRoot, {
      batchId: b2.batch.batchId,
      relPath: kernelRel,
      keepFieldKeys: ["kv:核心主题"],
      revertFieldKeys: ["kv:目标受众"]
    });
    expect(resB2.mode).toBe("partially-kept");
    expect(resB2.resolvedBatchIds).toEqual(expect.arrayContaining([b1.batch.batchId, b2.batch.batchId]));
    expect(await fs.readFile(kernelAbs, "utf8")).toBe("# 故事内核\n\n- 核心主题：主题 V2\n- 目标受众：受众 V0\n");

    const batchesAfterB2 = await listExternalReviewBatches(projectRoot);
    expect(batchesAfterB2.find((b) => b.batchId === b2.batch.batchId)?.files[0]?.resolution).toBe("partially-kept");
    expect(batchesAfterB2.find((b) => b.batchId === b1.batch.batchId)?.files[0]?.resolution).toBe("superseded");
    expect(batchesAfterB2.find((b) => b.batchId === b1.batch.batchId)?.status).toBe("resolved");
    await expect(detectUnpushedChanges(projectRoot, { includeChecks: false })).resolves.toBeNull();

    // 红线验证：对 __unpushed__ 执行局部保留绝不能消掉显式待审批次 B3
    await fs.writeFile(kernelAbs, "# 故事内核\n\n- 核心主题：主题 B3\n- 目标受众：受众 B3\n", "utf8");
    const b3 = await pushReviewBatch({ projectRoot, title: "批次 B3", summary: "显式待审" });

    await fs.writeFile(kernelAbs, "# 故事内核\n\n- 核心主题：主题 未推\n- 目标受众：受众 未推\n", "utf8");
    const resUnpushed = await applyPartialReviewFile(projectRoot, {
      batchId: UNPUSHED_BATCH_ID,
      relPath: kernelRel,
      keepFieldKeys: ["kv:核心主题"],
      revertFieldKeys: ["kv:目标受众"]
    });
    expect(resUnpushed.mode).toBe("partially-kept");
    expect(await fs.readFile(kernelAbs, "utf8")).toBe("# 故事内核\n\n- 核心主题：主题 未推\n- 目标受众：受众 V0\n");

    const batchesAfterUnpushed = await listExternalReviewBatches(projectRoot);
    const b3After = batchesAfterUnpushed.find((b) => b.batchId === b3.batch.batchId)!;
    expect(b3After.status).toBe("pending");
    expect(b3After.files[0]?.resolution).toBeUndefined();
  });

  test("全留与全撤请求安全路由至整文件保留/撤销路径", async () => {
    const projectRoot = await seedShotProject();
    const kernelRel = "01_概念策划/故事内核.md";
    const kernelAbs = path.join(projectRoot, ...kernelRel.split("/"));

    const v0 = "# 故事内核\n\n- 核心主题：原始主题\n- 目标受众：原始受众\n";
    await fs.writeFile(kernelAbs, v0, "utf8");
    await fs.remove(path.join(projectRoot, ".cranefilm", "review-baseline"));
    await initOrReadReviewBaseline(projectRoot);

    const v1 = "# 故事内核\n\n- 核心主题：改后主题\n- 目标受众：改后受众\n";
    await fs.writeFile(kernelAbs, v1, "utf8");
    const b1 = await pushReviewBatch({ projectRoot, title: "全留路由", summary: "测试全留" });
    const keepAllRes = await applyPartialReviewFile(projectRoot, {
      batchId: b1.batch.batchId,
      relPath: kernelRel,
      keepFieldKeys: ["kv:核心主题", "kv:目标受众"],
      revertFieldKeys: []
    });
    expect(keepAllRes.mode).toBe("kept");
    expect(await fs.readFile(kernelAbs, "utf8")).toBe(v1);

    const v2 = "# 故事内核\n\n- 核心主题：再次改后主题\n- 目标受众：再次改后受众\n";
    await fs.writeFile(kernelAbs, v2, "utf8");
    const b2 = await pushReviewBatch({ projectRoot, title: "全撤路由", summary: "测试全撤" });
    const revertAllRes = await applyPartialReviewFile(projectRoot, {
      batchId: b2.batch.batchId,
      relPath: kernelRel,
      keepFieldKeys: [],
      revertFieldKeys: ["kv:核心主题", "kv:目标受众"]
    });
    expect(revertAllRes.mode).toBe("reverted");
    expect(await fs.readFile(kernelAbs, "utf8")).toBe(v1);
    expect(diffMarkdownFields(v1, await fs.readFile(kernelAbs, "utf8"))).toEqual([]);
  });

  test("P0-1: 存在其他脏上游（镜头-002/分镜-01.md 或同镜脏分镜）时，局部保留绝不把脏上游派生文件污染进基线", async () => {
    const projectRoot = await seedShotProject();
    const groupDir = path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001");
    const shot1Rel = "03_分镜与镜头/场-001/镜头组-001/镜头-001/00_镜头-001.md";
    const shot1SbRel = "03_分镜与镜头/场-001/镜头组-001/镜头-001/分镜-01.md";
    const shot2Dir = path.join(groupDir, "镜头-002");
    const shot2Rel = "03_分镜与镜头/场-001/镜头组-001/镜头-002/00_镜头-002.md";
    const shot2SbRel = "03_分镜与镜头/场-001/镜头组-001/镜头-002/分镜-01.md";
    const videoPromptRel = "05_视频生成/00_视频发片提示词总单.md";

    await fs.ensureDir(shot2Dir);
    await fs.outputFile(
      path.join(shot2Dir, "00_镜头-002.md"),
      [
        "# 镜头 002：街口灯光",
        "",
        "- 观看顺序：2",
        "- 目标时长：6 秒",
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
        "街口路灯在水洼中倒映。",
        "<!-- avw:manual:end name=视频提示词前段 -->",
        "",
        "<!-- avw:auto:start name=镜头段拼装 -->",
        "（待拼装）",
        "<!-- avw:auto:end name=镜头段拼装 -->",
        "",
        "<!-- avw:manual:start name=视频提示词后段 -->",
        "胶片质感，无字幕。",
        "<!-- avw:manual:end name=视频提示词后段 -->",
        "",
        "### 完整视频提示词预览（自动生成）",
        "",
        "<!-- avw:auto:start name=完整视频提示词预览 -->",
        "（待拼装）",
        "<!-- avw:auto:end name=完整视频提示词预览 -->",
        ""
      ].join("\n"),
      "utf8"
    );
    await fs.outputFile(
      path.join(shot2Dir, "分镜-01.md"),
      [
        "# 分镜-01：街口水洼",
        "",
        "## 一、本段正文（画面与动作）",
        "",
        "- **景别与视角**：特写俯拍",
        "- **画面与动作**：雨滴打碎路灯倒影。",
        "- **分镜时长**：6 秒",
        "",
        "## 二、关键帧",
        "",
        "无。",
        "",
        "## 三、视频提示词片段",
        "",
        "```text",
        "镜头1：特写，雨滴打碎路灯倒影。",
        "```",
        ""
      ].join("\n"),
      "utf8"
    );

    await assembleContentTree(projectRoot, { force: true });
    await fs.remove(path.join(projectRoot, ".cranefilm", "review-baseline"));
    await initOrReadReviewBaseline(projectRoot);

    const videoBaselineBefore = (await readBaselineSnapshotText(projectRoot, videoPromptRel))!;
    const shot2BaselineBefore = (await readBaselineSnapshotText(projectRoot, shot2Rel))!;

    // 场景 A：制造 镜头-002/分镜-01.md 未推改动（未重拼，因此视频总单与 00_镜头-002.md 相对基线均仍干净）
    const shot2SbAbs = path.join(projectRoot, ...shot2SbRel.split("/"));
    const shot2SbOrig = await fs.readFile(shot2SbAbs, "utf8");
    await fs.writeFile(
      shot2SbAbs,
      shot2SbOrig.replace("雨滴打碎路灯倒影。", "未审新动作：电车划过积水溅起水花。"),
      "utf8"
    );

    // 修改 镜头-001 的两个字段（未重拼）并在 __unpushed__ 执行局部保留
    const shot1Abs = path.join(projectRoot, ...shot1Rel.split("/"));
    const shot1Orig = await fs.readFile(shot1Abs, "utf8");
    await fs.writeFile(
      shot1Abs,
      shot1Orig
        .replace("- 观看顺序：1", "- 观看顺序：9")
        .replace("- 目标时长：10 秒", "- 目标时长：7 秒"),
      "utf8"
    );

    const partialRes = await applyPartialReviewFile(projectRoot, {
      batchId: UNPUSHED_BATCH_ID,
      relPath: shot1Rel,
      keepFieldKeys: ["kv:观看顺序"],
      revertFieldKeys: ["kv:目标时长"]
    });
    expect(partialRes.mode).toBe("partially-kept");
    expect(partialRes.reassembled).toBe(true);

    // 严禁把 05_视频生成/00_视频发片提示词总单.md 与 00_镜头-002.md 同步进基线！
    expect(partialRes.syncedAutoPreviewRelPaths ?? []).not.toContain(videoPromptRel);
    expect(partialRes.syncedAutoPreviewRelPaths ?? []).not.toContain(shot2Rel);
    expect(await readBaselineSnapshotText(projectRoot, videoPromptRel)).toBe(videoBaselineBefore);
    expect(await readBaselineSnapshotText(projectRoot, shot2Rel)).toBe(shot2BaselineBefore);

    // 仍能完整检出 镜头-002/分镜-01.md、00_镜头-002.md 与 05_视频生成/00_视频发片提示词总单.md 的未审差异
    const unpushedA = await detectUnpushedChanges(projectRoot, { includeChecks: false });
    const unpushedPathsA = unpushedA?.files.map((f) => f.relPath) ?? [];
    expect(unpushedPathsA).toContain(shot2SbRel);
    expect(unpushedPathsA).toContain(shot2Rel);
    expect(unpushedPathsA).toContain(videoPromptRel);

    // 场景 B：同镜头 镜头-001/分镜-01.md 也有未审改动时，连 00_镜头-001.md 自身的自动预览块也不得同步回基线
    const shot1SbAbs = path.join(projectRoot, ...shot1SbRel.split("/"));
    const shot1SbOrig = await fs.readFile(shot1SbAbs, "utf8");
    await fs.writeFile(
      shot1SbAbs,
      shot1SbOrig.replace("林青推开木门望向街口。", "同镜未审新动作：林青撑伞步入雨巷。"),
      "utf8"
    );
    const shot1Curr = await fs.readFile(shot1Abs, "utf8");
    await fs.writeFile(
      shot1Abs,
      shot1Curr
        .replace("- 观看顺序：9", "- 观看顺序：3")
        .replace("- 目标时长：10 秒", "- 目标时长：12 秒"),
      "utf8"
    );

    const partialSameShotDirty = await applyPartialReviewFile(projectRoot, {
      batchId: UNPUSHED_BATCH_ID,
      relPath: shot1Rel,
      keepFieldKeys: ["kv:观看顺序"],
      revertFieldKeys: ["kv:目标时长"]
    });
    expect(partialSameShotDirty.syncedAutoPreviewRelPaths ?? []).not.toContain(shot1Rel);
    const shot1BaselineAfterB = (await readBaselineSnapshotText(projectRoot, shot1Rel))!;
    expect(shot1BaselineAfterB).not.toContain("同镜未审新动作");
    const unpushedB = await detectUnpushedChanges(projectRoot, { includeChecks: false });
    expect(unpushedB?.files.some((f) => f.relPath === shot1Rel)).toBe(true);
    expect(unpushedB?.files.some((f) => f.relPath === shot1SbRel)).toBe(true);
  });

  test("P2-1 & P2-2: structuralHeadings 跳过自动区内部标题保证 headingOrdinal 一致；~~~ 与 4+ 反引号围栏透明降级", () => {
    // P2-1: 自动区块内部标题数量变化（新增 ### 关键帧 02），不得影响后续人工小节的 headingOrdinal 与删字段精确恢复
    const beforeWithAutoHeadings = [
      "# 镜头 001：雨夜",
      "",
      "## 二、图片提示词",
      "",
      "<!-- avw:auto:start name=图片提示词 -->",
      "<!-- avw:auto:hash=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa -->",
      "### 关键帧 01",
      "- 提示词：旧帧一",
      "<!-- avw:auto:end name=图片提示词 -->",
      "",
      "## 五、对应剧本与设定",
      "",
      "- 人物设定：林青",
      "- 场景设定：青石巷",
      "- 道具设定：油纸伞",
      ""
    ].join("\n");

    const afterWithAutoHeadings = [
      "# 镜头 001：雨夜",
      "",
      "## 二、图片提示词",
      "",
      "<!-- avw:auto:start name=图片提示词 -->",
      "<!-- avw:auto:hash=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb -->",
      "### 关键帧 01",
      "- 提示词：新帧一",
      "### 关键帧 02",
      "- 提示词：新帧二",
      "<!-- avw:auto:end name=图片提示词 -->",
      "",
      "## 五、对应剧本与设定",
      "",
      "- 人物设定：林青（改后）",
      "- 道具设定：油纸伞（改后）",
      ""
    ].join("\n");

    const docBefore = extractMarkdownFieldSpans(beforeWithAutoHeadings, "03_分镜与镜头/00_镜头-001.md");
    const docAfter = extractMarkdownFieldSpans(afterWithAutoHeadings, "03_分镜与镜头/00_镜头-001.md");
    expect(docBefore.structuralHeadings.map((h) => h.text)).toEqual(["## 二、图片提示词", "## 五、对应剧本与设定"]);
    expect(docAfter.structuralHeadings.map((h) => h.text)).toEqual(["## 二、图片提示词", "## 五、对应剧本与设定"]);
    expect(docBefore.spanByKey.get("kv:五、对应剧本与设定::人物设定")?.headingOrdinal).toBe(1);
    expect(docAfter.spanByKey.get("kv:五、对应剧本与设定::人物设定")?.headingOrdinal).toBe(1);

    // 保留人物设定改动，撤回被删的场景设定与道具设定改动 -> 精准在 ## 五、对应剧本与设定 中恢复场景设定
    const mergedAutoHeadings = computePartialFieldMerge(
      beforeWithAutoHeadings,
      afterWithAutoHeadings,
      "03_分镜与镜头/00_镜头-001.md",
      {
        keepFieldKeys: ["kv:五、对应剧本与设定::人物设定"],
        revertFieldKeys: ["kv:五、对应剧本与设定::场景设定", "kv:五、对应剧本与设定::道具设定"]
      }
    );
    expect(mergedAutoHeadings.ok).toBe(true);
    if (mergedAutoHeadings.ok) {
      expect(mergedAutoHeadings.mergedText).toContain("- 人物设定：林青（改后）");
      expect(mergedAutoHeadings.mergedText).toContain("- 场景设定：青石巷");
      expect(mergedAutoHeadings.mergedText).toContain("- 道具设定：油纸伞");
    }

    // P2-2: 含 ~~~ 围栏或 >= 4 反引号围栏的文档必须透明降级为整文件审核
    const tildeBefore = "# 剧本\n\n- 字段A：旧A\n- 字段B：旧B\n\n~~~text\n片段\n~~~\n";
    const tildeAfter = "# 剧本\n\n- 字段A：新A\n- 字段B：新B\n\n~~~text\n片段\n~~~\n";
    const tildeCap = assessFilePartialCapability(tildeBefore, tildeAfter, "01_概念策划/剧本.md", "modified");
    expect(tildeCap.partialCapable).toBe(false);
    expect(tildeCap.partialBlockedReason).toContain("围栏");

    const quadTickBefore = "# 剧本\n\n- 字段A：旧A\n- 字段B：旧B\n\n````text\n```nested```\n````\n";
    const quadTickAfter = "# 剧本\n\n- 字段A：新A\n- 字段B：新B\n\n````text\n```nested```\n````\n";
    const quadCap = assessFilePartialCapability(quadTickBefore, quadTickAfter, "01_概念策划/剧本.md", "modified");
    expect(quadCap.partialCapable).toBe(false);
    expect(quadCap.partialBlockedReason).toContain("围栏");
  });
});
