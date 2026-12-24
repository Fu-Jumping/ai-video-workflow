import fs from "fs-extra";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";

import { createProject } from "../src/lib/init.js";
import {
  ingestResearchInbox,
  ingestResearchSource,
  normalizeSafeHttpUrl,
  renderResearchInboxSummary,
  renderResearchIngestSummary
} from "../src/lib/research.js";

const tempRoots: string[] = [];

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((dir) => fs.remove(dir)));
});

async function seedResearchProject(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-research-"));
  tempRoots.push(root);
  await createProject({
    targetRoot: root,
    projectName: "research-project",
    pack: "official-ai-video",
    ide: "codex",
    imagePlatform: "openai",
    videoPlatform: "runway"
  });
  return path.join(root, "research-project");
}

describe("research ingest", () => {
  test("dry-run reports a planned URL archive without writing files", async () => {
    const projectRoot = await seedResearchProject();

    const result = await ingestResearchSource({
      projectRoot,
      source: "https://www.bilibili.com/video/BV1xx411c7mD",
      platform: "auto",
      runtime: "auto",
      withComments: true,
      commentLimit: 5,
      dryRun: true
    });

    expect(result.dryRun).toBe(true);
    expect(result.sourceId).toBe("SRC-0001");
    expect(result.platform).toBe("bilibili");
    expect(result.runtime).toBe("toolbox");
    expect(result.createdFiles.map((file) => file.kind)).toEqual(["metadata", "source-card", "comment-sample"]);
    expect(result.toolboxCommand).toContain("<research-toolbox>");
    expect(result.toolboxCommand).not.toMatch(/[A-Z]:\\/);
    await expect(fs.pathExists(path.join(projectRoot, result.sourceRoot))).resolves.toBe(false);
    expect(renderResearchIngestSummary(result)).toContain("Research ingest dry-run");
  });

  test("writes metadata and source card for URL sources", async () => {
    const projectRoot = await seedResearchProject();

    const result = await ingestResearchSource({
      projectRoot,
      source: "https://example.com/report",
      platform: "web",
      runtime: "toolbox",
      withComments: false,
      commentLimit: 0
    });

    const sourceRoot = path.join(projectRoot, result.sourceRoot);
    await expect(fs.pathExists(path.join(sourceRoot, "metadata.json"))).resolves.toBe(true);
    await expect(fs.pathExists(path.join(sourceRoot, "source-card.md"))).resolves.toBe(true);
    await expect(fs.pathExists(path.join(sourceRoot, "comment-sample.md"))).resolves.toBe(false);

    const metadata = await fs.readJson(path.join(sourceRoot, "metadata.json"));
    expect(metadata).toEqual(expect.objectContaining({ source_id: "SRC-0001", source_kind: "url", platform: "web" }));
    await expect(fs.readFile(path.join(sourceRoot, "source-card.md"), "utf8")).resolves.toContain("SRC-0001 来源卡");
  });

  test("writes anonymized comment samples without raw usernames", async () => {
    const projectRoot = await seedResearchProject();

    const result = await ingestResearchSource({
      projectRoot,
      source: "https://www.zhihu.com/question/123",
      platform: "zhihu",
      runtime: "toolbox",
      withComments: true,
      commentLimit: 2
    });

    const sample = await fs.readFile(path.join(projectRoot, result.sourceRoot, "comment-sample.md"), "utf8");
    expect(sample).toContain("user_");
    expect(sample).toContain("样本上限：2");
    expect(sample).not.toContain("alice");
  });

  test("copies local files into gitignored raw storage", async () => {
    const projectRoot = await seedResearchProject();
    const sourceFile = path.join(path.dirname(projectRoot), "local-source.md");
    await fs.writeFile(sourceFile, "# Local Source\n", "utf8");

    const result = await ingestResearchSource({
      projectRoot,
      source: sourceFile,
      platform: "web",
      runtime: "ide-inbox",
      withComments: false,
      commentLimit: 0
    });

    const rawCopy = result.createdFiles.find((file) => file.kind === "raw-copy");
    expect(result.source).toBe("00_前期研究/_资料库/SRC-0001/raw/local-source.md");
    expect(rawCopy?.path).toBe("00_前期研究/_资料库/SRC-0001/raw/local-source.md");
    await expect(fs.readFile(path.join(projectRoot, rawCopy?.path ?? ""), "utf8")).resolves.toContain("Local Source");

    const metadata = await fs.readJson(path.join(projectRoot, result.sourceRoot, "metadata.json"));
    expect(metadata.source).toBe("00_前期研究/_资料库/SRC-0001/raw/local-source.md");
    expect(metadata.original_file_name).toBe("local-source.md");
    const sourceCard = await fs.readFile(path.join(projectRoot, result.sourceRoot, "source-card.md"), "utf8");
    expect(sourceCard).not.toContain(sourceFile);

    const gitignore = await fs.readFile(path.join(projectRoot, ".gitignore"), "utf8");
    expect(gitignore).toContain("00_前期研究/_资料库/*/raw/");
  });

  test("normalizes inbox files into source cards and skips unsupported files", async () => {
    const projectRoot = await seedResearchProject();
    const inboxRoot = path.join(projectRoot, "00_前期研究", "_inbox");
    await fs.ensureDir(inboxRoot);
    await fs.writeFile(path.join(inboxRoot, "manual-note.md"), "# Manual\n", "utf8");
    await fs.writeFile(path.join(inboxRoot, "ignore.exe"), "binary\n", "utf8");

    const result = await ingestResearchInbox({ projectRoot });

    expect(result.ingested).toHaveLength(1);
    expect(result.ingested[0]?.sourceId).toBe("SRC-0001");
    expect(result.skipped).toEqual(["00_前期研究/_inbox/ignore.exe"]);
    await expect(fs.pathExists(path.join(projectRoot, "00_前期研究", "_资料库", "SRC-0001", "source-card.md"))).resolves.toBe(true);
    expect(renderResearchInboxSummary(result)).toContain("ingested: 1");
  });

  test("inbox dry-run allocates unique planned source IDs", async () => {
    const projectRoot = await seedResearchProject();
    const inboxRoot = path.join(projectRoot, "00_前期研究", "_inbox");
    await fs.ensureDir(inboxRoot);
    await fs.writeFile(path.join(inboxRoot, "first.md"), "# First\n", "utf8");
    await fs.writeFile(path.join(inboxRoot, "second.txt"), "Second\n", "utf8");

    const result = await ingestResearchInbox({ projectRoot, dryRun: true });

    expect(result.ingested.map((item) => item.sourceId)).toEqual(["SRC-0001", "SRC-0002"]);
    await expect(fs.pathExists(path.join(projectRoot, "00_前期研究", "_资料库", "SRC-0001"))).resolves.toBe(false);
    await expect(fs.pathExists(path.join(projectRoot, "00_前期研究", "_资料库", "SRC-0002"))).resolves.toBe(false);
  });
});

describe("本地文件来源的 platform 记 local（I7）", () => {
  test("inbox 导入的来源卡 platform 为 local，不再记 web", async () => {
    const projectRoot = await seedResearchProject();
    const inboxRoot = path.join(projectRoot, "00_前期研究", "_inbox");
    await fs.ensureDir(inboxRoot);
    await fs.writeFile(path.join(inboxRoot, "manual-note.md"), "# Manual\n", "utf8");

    const result = await ingestResearchInbox({ projectRoot });
    expect(result.ingested[0]?.platform).toBe("local");

    const metadata = await fs.readJson(path.join(projectRoot, "00_前期研究", "_资料库", "SRC-0001", "metadata.json"));
    expect(metadata.source_kind).toBe("local-file");
    expect(metadata.platform).toBe("local");
    const sourceCard = await fs.readFile(path.join(projectRoot, "00_前期研究", "_资料库", "SRC-0001", "source-card.md"), "utf8");
    expect(sourceCard).toContain("平台：local");
    expect(sourceCard).not.toContain("平台：web");
  });

  test("显式 ingest 本地文件且 platform auto 时也标 local；URL 来源仍按域名识别", async () => {
    const projectRoot = await seedResearchProject();
    const sourceFile = path.join(path.dirname(projectRoot), "local-source.md");
    await fs.writeFile(sourceFile, "# Local Source\n", "utf8");

    const localResult = await ingestResearchSource({
      projectRoot,
      source: sourceFile,
      platform: "auto",
      runtime: "ide-inbox",
      withComments: false,
      commentLimit: 0
    });
    const localMetadata = await fs.readJson(path.join(projectRoot, localResult.sourceRoot, "metadata.json"));
    expect(localMetadata.platform).toBe("local");

    const webResult = await ingestResearchSource({
      projectRoot,
      source: "https://example.com/article",
      platform: "auto",
      runtime: "ide-inbox",
      withComments: false,
      commentLimit: 0
    });
    const webMetadata = await fs.readJson(path.join(projectRoot, webResult.sourceRoot, "metadata.json"));
    expect(webMetadata.platform).toBe("web");
  });
});

describe("自动编号避开资料索引手工占号（K3）", () => {
  /** 资料库里建出 SRC-0001 目录，并在资料索引里手工登记给定的占号（有索引行、无目录）。 */
  async function seedLibraryAndManualIds(projectRoot: string, manualIds: string[]): Promise<void> {
    await fs.ensureDir(path.join(projectRoot, "00_前期研究", "_资料库", "SRC-0001"));
    const rows = manualIds.map((id) => `| ${id} | 本地文件 | 手工登记占号 | 待补 | 待核验 |`).join("\n");
    await fs.appendFile(
      path.join(projectRoot, "00_前期研究", "01_资料索引.md"),
      `\n## 手工登记\n\n| 来源 ID | 来源类型 | 标题 | 可复查位置 | 可信度 |\n| --- | --- | --- | --- | --- |\n${rows}\n`,
      "utf8"
    );
  }

  async function ingestPlannedId(projectRoot: string): Promise<string> {
    const result = await ingestResearchSource({
      projectRoot,
      source: "https://example.com/next-source",
      platform: "web",
      runtime: "toolbox",
      withComments: false,
      commentLimit: 0,
      dryRun: true
    });
    return result.sourceId;
  }

  test("索引里手工占号 SRC-0002 而资料库只有 SRC-0001 时，下一个编号为 SRC-0003", async () => {
    const projectRoot = await seedResearchProject();
    await seedLibraryAndManualIds(projectRoot, ["SRC-0002"]);

    expect(await ingestPlannedId(projectRoot)).toBe("SRC-0003");
  });

  test("下一个编号取索引占号与现有目录的最大值加一（索引占号 SRC-0003 → SRC-0004）", async () => {
    const projectRoot = await seedResearchProject();
    await seedLibraryAndManualIds(projectRoot, ["SRC-0003"]);

    expect(await ingestPlannedId(projectRoot)).toBe("SRC-0004");
  });

  test("inbox 预演分配同样避开索引占号", async () => {
    const projectRoot = await seedResearchProject();
    await seedLibraryAndManualIds(projectRoot, ["SRC-0002"]);
    const inboxRoot = path.join(projectRoot, "00_前期研究", "_inbox");
    await fs.ensureDir(inboxRoot);
    await fs.writeFile(path.join(inboxRoot, "first.md"), "# First\n", "utf8");
    await fs.writeFile(path.join(inboxRoot, "second.txt"), "Second\n", "utf8");

    const result = await ingestResearchInbox({ projectRoot, dryRun: true });

    expect(result.ingested.map((item) => item.sourceId)).toEqual(["SRC-0003", "SRC-0004"]);
  });
});

describe("P1-5 & P1-6 & P2-4 回归：URL 严格校验、_inbox/projectRoot 软链拦截、资料索引节内去重保留行尾与 dry-run 批内去重", () => {
  test("P1-5：research ingest 拒绝凭据 URL 与签名/令牌参数（含 --url 与 --source URL）", async () => {
    const projectRoot = await seedResearchProject();
    const credUrl = ["https://", "user", ":", "pass", "@example.com/article"].join("");
    expect(() => normalizeSafeHttpUrl(credUrl)).toThrow(/内嵌账号或密码/u);
    expect(() => normalizeSafeHttpUrl("https://example.com/doc?credit_token=ct1")).toThrow(/敏感签名或令牌/u);
    expect(() => normalizeSafeHttpUrl("https://example.com/doc#session_id=sid1")).toThrow(/敏感签名或令牌/u);

    const localDoc = path.join(path.dirname(projectRoot), "valid-doc.md");
    await fs.writeFile(localDoc, "# 合法研究文稿\n", "utf8");

    await expect(
      ingestResearchSource({
        projectRoot,
        source: localDoc,
        url: credUrl,
        platform: "auto",
        runtime: "ide-inbox",
        withComments: false,
        commentLimit: 0
      })
    ).rejects.toThrow(/内嵌账号或密码/u);

    await expect(
      ingestResearchSource({
        projectRoot,
        source: "https://example.com/report?sig=abc&expires=99999",
        platform: "web",
        runtime: "toolbox",
        withComments: false,
        commentLimit: 0
      })
    ).rejects.toThrow(/敏感签名或令牌/u);
  });

  test("P1-6：写锁前拦截软链 projectRoot 不建 .cranefilm/，且 ingestResearchInbox 拦截软链 _inbox 目录", async () => {
    const projectRoot = await seedResearchProject();
    const sandbox = path.dirname(projectRoot);

    // 1. 软链 projectRoot 写锁前被拒且目标无 .cranefilm/
    const freshTarget = path.join(sandbox, "fresh-research-target");
    await fs.ensureDir(freshTarget);
    const linkProject = path.join(sandbox, "link-research-project");
    await fs.symlink(freshTarget, linkProject, process.platform === "win32" ? "junction" : "dir");
    await expect(ingestResearchInbox({ projectRoot: linkProject })).rejects.toThrow(/non-symlink directory/iu);
    expect(await fs.pathExists(path.join(freshTarget, ".cranefilm"))).toBe(false);

    // 2. 软链 00_前期研究/_inbox 被 assertNoSymlinkInsideRoot 拦截
    const outsideInbox = path.join(sandbox, "outside-inbox");
    await fs.ensureDir(outsideInbox);
    await fs.writeFile(path.join(outsideInbox, "secret.md"), "# Secret\n", "utf8");
    const inboxPath = path.join(projectRoot, "00_前期研究", "_inbox");
    await fs.remove(inboxPath);
    await fs.symlink(outsideInbox, inboxPath, process.platform === "win32" ? "junction" : "dir");

    await expect(ingestResearchInbox({ projectRoot })).rejects.toThrow(/符号链接/u);
  });

  test("P2-4：资料索引仅在 ## 资料索引 节内判重并保留 CRLF 行尾；inbox --dry-run 对批内重复文件准确预演去重", async () => {
    const projectRoot = await seedResearchProject();
    const indexPath = path.join(projectRoot, "00_前期研究", "01_资料索引.md");

    // 1. 写入带 CRLF 行尾、且在 ## 访问限制 中已提及 SRC-0001（但 ## 资料索引 中尚未登记）的索引文件
    const crlfIndex = [
      "# 资料索引",
      "",
      "## 资料索引",
      "",
      "| 来源 ID | 来源类型 | 标题 | 作者/机构 | 平台 | 发布日期 | 采集日期 | 链接或相对路径 | 可信度 | 创作用途 |",
      "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
      "",
      "## 访问限制",
      "",
      "| 来源 ID | 限制类型 | 说明 | 对创作的影响 |",
      "| --- | --- | --- | --- |",
      "| SRC-0001 | 公开 | 历史预留说明 | 无 |",
      ""
    ].join("\r\n");
    await fs.writeFile(indexPath, crlfIndex, "utf8");

    const sourceFile = path.join(path.dirname(projectRoot), "crlf-note.md");
    await fs.writeFile(sourceFile, "# CRLF 校验资料\n", "utf8");
    // 注意：allocateSourceId 会避开索引中已占号 SRC-0001，所以给 SRC-0002；为了测节内判重，我们预建 SRC-0002 仅在 ## 访问限制 中出现但目录里不存在？
    // 更直接：让 ## 访问限制 提到 SRC-0002 文本但先校验 SRC-0002 被 allocateSourceId 避开，而是测试重复调用或直接把非 SRC-xxxx 前缀的同号放访问限制：
    // 等等：indexReservedSourceIds 扫描整文件 SRC-\d{4}，因此新分配的号是 SRC-0002；我们先让第一次写入正常落盘并验证保留 CRLF。
    const firstRes = await ingestResearchSource({
      projectRoot,
      source: sourceFile,
      platform: "local",
      runtime: "ide-inbox",
      withComments: false,
      commentLimit: 0,
      title: "CRLF 保留测试"
    });
    expect(firstRes.sourceId).toBe("SRC-0002");
    expect(firstRes.indexUpdated).toBe(true);
    const updatedIndex = await fs.readFile(indexPath, "utf8");
    expect(updatedIndex).toContain("\r\n");
    expect(updatedIndex.replace(/\r\n/gu, "")).not.toContain("\n");
    expect(updatedIndex).toContain("| SRC-0002 | 本地文件 | CRLF 保留测试 |");

    // 模拟历史已归档 SRC-0001（磁盘已有但 ## 资料索引 缺行，仅 ## 访问限制 有 SRC-0001），再次导入同文件去重命中时应补齐 ## 资料索引 行！
    const dupSrc1File = path.join(path.dirname(projectRoot), "src1-existing.md");
    await fs.writeFile(dupSrc1File, "# 已归档 SRC-0001 原文\n", "utf8");
    const src1Dir = path.join(projectRoot, "00_前期研究", "_资料库", "SRC-0001");
    await fs.ensureDir(path.join(src1Dir, "raw"));
    await fs.copyFile(dupSrc1File, path.join(src1Dir, "raw", "src1-existing.md"));
    await fs.writeJson(path.join(src1Dir, "metadata.json"), {
      source_id: "SRC-0001",
      source: "00_前期研究/_资料库/SRC-0001/raw/src1-existing.md",
      source_kind: "local-file",
      platform: "local",
      runtime: "ide-inbox"
    });
    const backfillRes = await ingestResearchSource({
      projectRoot,
      source: dupSrc1File,
      platform: "local",
      runtime: "ide-inbox",
      withComments: false,
      commentLimit: 0,
      title: "补回资料索引节"
    });
    expect(backfillRes.deduplicated).toBe(true);
    expect(backfillRes.sourceId).toBe("SRC-0001");
    expect(backfillRes.indexUpdated).toBe(true);
    const afterBackfill = await fs.readFile(indexPath, "utf8");
    expect(afterBackfill).toContain("| SRC-0001 | 本地文件 | 补回资料索引节 |");
    expect(afterBackfill.replace(/\r\n/gu, "")).not.toContain("\n");

    // 2. inbox --dry-run 批内重复文件预演去重
    const inboxRoot = path.join(projectRoot, "00_前期研究", "_inbox");
    await fs.ensureDir(inboxRoot);
    await fs.writeFile(path.join(inboxRoot, "01-dup-a.md"), "# Same Content Batch\n", "utf8");
    await fs.writeFile(path.join(inboxRoot, "02-dup-b.md"), "# Same Content Batch\n", "utf8");
    await fs.writeFile(path.join(inboxRoot, "03-unique.md"), "# Unique Content Batch\n", "utf8");

    const dryInbox = await ingestResearchInbox({ projectRoot, dryRun: true });
    expect(dryInbox.ingested).toHaveLength(3);
    expect(dryInbox.ingested[0]?.sourceId).toBe("SRC-0003");
    expect(dryInbox.ingested[0]?.deduplicated).toBe(false);
    expect(dryInbox.ingested[1]?.sourceId).toBe("SRC-0003");
    expect(dryInbox.ingested[1]?.deduplicated).toBe(true);
    expect(dryInbox.ingested[2]?.sourceId).toBe("SRC-0004");
    expect(dryInbox.ingested[2]?.deduplicated).toBe(false);
    await expect(fs.pathExists(path.join(projectRoot, "00_前期研究", "_资料库", "SRC-0003"))).resolves.toBe(false);
  });
});
