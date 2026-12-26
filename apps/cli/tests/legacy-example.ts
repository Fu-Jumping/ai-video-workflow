import fs from "fs-extra";
import os from "node:os";
import path from "node:path";

import { parseYaml, stringifyYaml } from "../src/lib/yaml.js";

const sharedRoots: string[] = [];
let legacyExampleCache: string | null = null;

/** 官方示例的同步副本路径（global-setup 注入的临时副本优先，避免测试写入仓库 examples/）。 */
export function officialExampleRoot(): string {
  const syncedRoot = process.env.AVW_TEST_SYNCED_EXAMPLE_ROOT?.trim();
  if (syncedRoot) {
    return syncedRoot;
  }
  return path.resolve(__dirname, "..", "..", "..", "examples", "官方示例-云上早市");
}

async function listFilesRecursive(root: string, prefix = ""): Promise<string[]> {
  const entries = await fs.readdir(path.join(root, prefix), { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const rel = prefix ? path.posix.join(prefix, entry.name) : entry.name;
    if (entry.isDirectory()) {
      files.push(...(await listFilesRecursive(root, rel)));
    } else {
      files.push(rel);
    }
  }
  return files;
}

/** 取某个二级标题下的正文行（到下一个二级标题为止）。 */
function sectionBody(content: string, heading: string): string[] {
  const lines = content.split(/\r?\n/u);
  const start = lines.findIndex((line) => line.trim() === heading);
  if (start < 0) return [];
  const body: string[] = [];
  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    if (/^##\s/u.test(line)) break;
    body.push(line);
  }
  return body;
}

/**
 * 旧格式 03 靠 `00_镜头组说明.md` 提供镜头组描述；内容树模式把这份信息放在
 * `03_分镜与镜头/…/00_镜头组总览.md`，示例项目按内容树口径不再在旧 03 留原件。
 * 所以旧口径副本从总览派生出这份说明，让旧格式覆盖继续有效。
 */
async function writeLegacyShotGroupDescription(root: string): Promise<void> {
  // 内容树目录带人读短标题（场-001_云上早市 / 镜头组-001_清晨邀约），也可能仍是裸编号；
  // 这里只按文件名定位总览，避免把短标题写死在测试夹具里。
  if (!(await fs.pathExists(path.join(root, "03_分镜与镜头")))) return;
  const overviewRel = (await listFilesRecursive(root, "03_分镜与镜头"))
    .find((rel) => path.basename(rel) === "00_镜头组总览.md");
  if (!overviewRel) return;
  const overviewAbs = path.join(root, overviewRel);
  const overview = await fs.readFile(overviewAbs, "utf8");

  const metaLines: string[] = [];
  for (const line of sectionBody(overview, "## 这一组讲什么")) {
    if (line.trimStart().startsWith("<!--")) break;
    const trimmed = line.trim();
    if (trimmed.length > 0) metaLines.push("- " + trimmed);
  }

  const shotOrder: string[] = [];
  for (const line of overview.split(/\r?\n/u)) {
    const row = line.match(/^\|\s*(\d+)\s*\|\s*(镜头-\d+)\s*\|\s*([^|]+?)\s*\|/u);
    if (!row) continue;
    shotOrder.push(row[1] + ". `shot-" + row[2]!.replace(/^镜头-/u, "") + "`：" + row[3]!.trim());
  }

  const continuity = sectionBody(overview, "## 连续性")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  const target = path.join(root, "03_分镜与镜头", "镜头组-001", "00_镜头组说明.md");
  if (await fs.pathExists(target)) return;
  // 展示名是迁移前的原样：内容树里镜头组展示名没有独立字段，只影响投影标题、不参与校验。
  const lines = [
    "# 镜头组 001：从邀请到出发",
    "",
    "## 元信息",
    "",
    "- 镜头组编号：group-001",
    ...metaLines,
    ""
  ];
  if (shotOrder.length > 0) lines.push("## 镜头顺序", "", ...shotOrder, "");
  if (continuity.length > 0) lines.push("## 连续性", "", ...continuity, "");
  await fs.ensureDir(path.dirname(target));
  await fs.writeFile(target, lines.join("\n") + "\n", "utf8");
}

/**
 * 官方示例已经是 D64 内容树项目。需要非内容树口径（无 `content.format_version`，使用 D64 目录名
 * `03_分镜与镜头` / `04_关键帧生成` / `05_视频生成`）的用例用这份临时副本：
 * 先从 `03_分镜与镜头/` 派生 `00_镜头组说明.md`，再删掉 D64 内容树目录并去掉 content.format_version，
 * 最后把「已迁移」快照按 D64 步骤目录名放回并同步改写内部相对链接。
 * 同一个测试文件内共享一份副本，afterAll 里调用 disposeLegacyExampleRoots 清理。
 */
export async function legacyExampleRoot(): Promise<string> {
  if (legacyExampleCache) {
    return legacyExampleCache;
  }
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-legacy-example-"));
  sharedRoots.push(root);
  await fs.copy(officialExampleRoot(), root);
  // 必须在删「03_分镜与镜头/」之前派生：镜头组描述只存在于内容树总览里。
  await writeLegacyShotGroupDescription(root);
  // 先把派生的 00_镜头组说明.md 暂存，再清空内容树目录，避免误删。
  const tempGroupNote = path.join(root, ".tmp-group-note.md");
  const groupNoteSrc = path.join(root, "03_分镜与镜头", "镜头组-001", "00_镜头组说明.md");
  const hasGroupNote = await fs.pathExists(groupNoteSrc);
  if (hasGroupNote) {
    await fs.copy(groupNoteSrc, tempGroupNote);
  }
  await fs.remove(path.join(root, "03_分镜与镜头"));
  await fs.remove(path.join(root, "04_关键帧生成"));
  await fs.remove(path.join(root, "05_视频生成"));
  if (hasGroupNote) {
    await fs.ensureDir(path.dirname(groupNoteSrc));
    await fs.move(tempGroupNote, groupNoteSrc, { overwrite: true });
  }
  const configPath = path.join(root, "project.config.yaml");
  const config = parseYaml(await fs.readFile(configPath, "utf8")) as Record<string, unknown>;
  delete config.content;
  // 已迁移/ 旧版 Step 4 快照按早期默认 openai 编写（不含 gpt-image-2 专属平台执行参数区块），
  // 旧口径副本显式恢复 platforms.image.default = "openai" 以匹配旧快照。
  const platforms = (config.platforms && typeof config.platforms === "object"
    ? config.platforms
    : {}) as Record<string, unknown>;
  const image = (platforms.image && typeof platforms.image === "object"
    ? platforms.image
    : {}) as Record<string, unknown>;
  image.default = "openai";
  platforms.image = image;
  config.platforms = platforms;
  await fs.writeFile(configPath, stringifyYaml(config), "utf8");
  const mapLegacyRel = (rel: string): string =>
    rel
      .replace(/^03_分镜脚本\//u, "03_分镜与镜头/")
      .replace(/^04_图片提示词\//u, "04_关键帧生成/")
      .replace(/^05_视频提示词\//u, "05_视频生成/");
  const mapLegacyLinks = (text: string): string =>
    text
      .replace(/03_分镜脚本\//gu, "03_分镜与镜头/")
      .replace(/04_图片提示词\//gu, "04_关键帧生成/")
      .replace(/05_视频提示词\//gu, "05_视频生成/");
  const snapshotRoot = path.join(root, "已迁移");
  for (const rel of await listFilesRecursive(snapshotRoot)) {
    const raw = await fs.readFile(path.join(snapshotRoot, rel), "utf8");
    const lines = raw.split(/\r?\n/u);
    while (lines.length > 0 && (lines[0].startsWith("> 已迁移") || lines[0].trim() === "")) {
      lines.shift();
    }
    const targetRel = mapLegacyRel(rel);
    const body = targetRel.endsWith(".md") ? mapLegacyLinks(lines.join("\n")) : lines.join("\n");
    await fs.ensureDir(path.dirname(path.join(root, targetRel)));
    await fs.writeFile(path.join(root, targetRel), body, "utf8");
  }
  await fs.remove(snapshotRoot);
  await fs.ensureDir(path.join(root, "04_关键帧生成"));
  await fs.ensureDir(path.join(root, "05_视频生成"));
  legacyExampleCache = root;
  return root;
}

export async function disposeLegacyExampleRoots(): Promise<void> {
  legacyExampleCache = null;
  await Promise.all(sharedRoots.splice(0).map((dir) => fs.remove(dir)));
}
