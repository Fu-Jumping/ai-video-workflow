import { copyFile, lstat, mkdir, mkdtemp, readdir, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { assembleContentTree } from "ai-video-workflow/lib/content-assemble";
import { atomicWriteFile } from "./atomic-write.js";
import { structureStorePath } from "../persist/structure-edit-store.js";
import type { StructureFileChange } from "./structure-file-plan.js";

async function readOptional(root: string, relPath: string): Promise<string | null> {
  const candidate = await structureStorePath(root, relPath);
  try {
    const info = await lstat(candidate);
    if (!info.isFile()) throw new Error("目标不是普通文件。");
    return await readFile(candidate, "utf8");
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return null;
    throw error;
  }
}

const SKIP_BINARY_MEDIA_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".gif",
  ".bmp",
  ".avif",
  ".tiff",
  ".tif",
  ".heic",
  ".heif",
  ".svg",
  ".ico",
  ".mp4",
  ".mov",
  ".webm",
  ".mkv",
  ".avi",
  ".m4v",
  ".wmv",
  ".wav",
  ".mp3",
  ".flac",
  ".m4a",
  ".ogg",
  ".opus",
  ".aac",
  ".pdf",
  ".zip",
  ".psd",
]);

async function copyEntryIntoStage(from: string, to: string): Promise<void> {
  const info = await lstat(from);
  if (!info.isFile() && !info.isDirectory()) {
    throw new Error("结构相关目录含符号链接或特殊文件，拒绝复制进预览沙盒。");
  }
  if (info.isDirectory()) {
    await mkdir(to, { recursive: true });
    for (const entry of await readdir(from)) {
      await copyEntryIntoStage(path.join(from, entry), path.join(to, entry));
    }
    return;
  }
  await mkdir(path.dirname(to), { recursive: true });
  if (SKIP_BINARY_MEDIA_EXTENSIONS.has(path.extname(from).toLowerCase())) {
    await writeFile(to, "");
    return;
  }
  await copyFile(from, to);
}

async function copyIfExists(root: string, stage: string, relPath: string): Promise<void> {
  const from = await structureStorePath(root, relPath);
  try { await lstat(from); }
  catch (error) { if ((error as { code?: string }).code === "ENOENT") return; throw error; }
  const target = path.join(stage, relPath);
  await copyEntryIntoStage(from, target);
}

export async function projectStructureFiles(root: string, primary: StructureFileChange[]): Promise<StructureFileChange[]> {
  const baseline = await assembleContentTree(root, { dryRun: true });
  if (!baseline.ok || baseline.issues.some((issue) => issue.code !== "content-tree-pending") || baseline.changes.some((change) => change.kind !== "unchanged")) {
    throw new Error(`现有内容树或生成投影未处于干净一致状态；结构编辑不覆盖外部差异：${[
      ...baseline.issues.filter((issue) => issue.code !== "content-tree-pending").map((issue) => issue.message),
      ...baseline.changes.filter((change) => change.kind !== "unchanged").map((change) => `${change.relPath}：${change.kind}`),
    ].join("；")}`);
  }
  const stage = await mkdtemp(path.join(tmpdir(), "avw-structure-preview-"));
  try {
    for (const relPath of [
      "project.config.yaml",
      "02_世界设定",
      "03_分镜与镜头",
      "04_关键帧生成",
      "05_视频生成",
      "06_执行计划",
      "素材记录",
      "outputs",
      "assets",
      ".avw/shot-overrides.json",
    ]) {
      await copyIfExists(root, stage, relPath);
    }
    for (const change of primary) {
      const destination = path.join(stage, change.relPath);
      if (change.after === null) await unlink(destination);
      else await atomicWriteFile(destination, change.after, { allowedRoot: stage });
    }
    const projected = await assembleContentTree(stage, { skipBackup: true });
    if (!projected.ok || projected.issues.some((issue) => issue.code !== "content-tree-pending") || projected.writeFailures.length > 0) {
      throw new Error(`结构投影存在冲突：${[...projected.issues.filter((issue) => issue.code !== "content-tree-pending").map((issue) => issue.message), ...projected.writeFailures.map((failure) => failure.message)].join("；")}`);
    }
    const scope = new Set([...primary.map((item) => item.relPath), ...projected.changes.filter((item) => item.kind !== "unchanged").map((item) => item.relPath)]);
    const plan: StructureFileChange[] = [];
    for (const relPath of [...scope].sort()) {
      const before = await readOptional(root, relPath);
      const after = await readOptional(stage, relPath);
      if (before !== after) plan.push({ relPath, before, after });
    }
    return plan;
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}
