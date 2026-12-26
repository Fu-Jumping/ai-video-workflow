import crypto from "node:crypto";
import fs from "fs-extra";
import path from "node:path";

import { CliUserError } from "../cli-errors.js";
import { isStrictlyInsidePath } from "../fs-utils.js";
import type { ObsidianGeneratedFile, ObsidianProjectionManifest, ObsidianProjectionManifestEntry } from "./types.js";

export const projectionManifestPath = "投影清单.json";

export function hashContent(content: string): string {
  return crypto.createHash("sha256").update(content, "utf8").digest("hex");
}

export function manifestEntryForFile(file: ObsidianGeneratedFile): ObsidianProjectionManifestEntry {
  return {
    vaultPath: file.vaultPath,
    contentHash: hashContent(file.content),
    sourcePath: file.sourcePath,
    sourceContentHash: file.sourceContent ? hashContent(file.sourceContent) : undefined
  };
}

export async function readProjectionManifest(vaultRoot: string): Promise<ObsidianProjectionManifest | null> {
  const resolvedVaultRoot = path.resolve(vaultRoot);
  const vaultStat = await fs.lstat(resolvedVaultRoot).catch((error: unknown) => {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT") return null;
    throw error;
  });
  if (!vaultStat) {
    return null;
  }
  if (vaultStat.isSymbolicLink() || !vaultStat.isDirectory()) {
    throw new CliUserError(`投影目录不是普通非符号链接目录：${resolvedVaultRoot}`);
  }

  const manifestFile = path.join(resolvedVaultRoot, projectionManifestPath);
  const manifestStat = await fs.lstat(manifestFile).catch((error: unknown) => {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT") return null;
    throw error;
  });
  if (!manifestStat) {
    return null;
  }
  if (manifestStat.isSymbolicLink() || !manifestStat.isFile()) {
    throw new CliUserError(`投影清单必须是普通非符号链接文件：${manifestFile}`);
  }
  const realVaultRoot = await fs.realpath(resolvedVaultRoot);
  const realManifestFile = await fs.realpath(manifestFile);
  if (!isStrictlyInsidePath(realVaultRoot, realManifestFile)) {
    throw new CliUserError(`投影清单解析后超出投影目录：${manifestFile}`);
  }
  try {
    return (await fs.readJson(realManifestFile)) as ObsidianProjectionManifest;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new CliUserError(`投影清单不是合法 JSON（${manifestFile}）：${message}`);
  }
}

export function renderProjectionManifest(manifest: ObsidianProjectionManifest): string {
  return `${JSON.stringify(manifest, null, 2)}\n`;
}
