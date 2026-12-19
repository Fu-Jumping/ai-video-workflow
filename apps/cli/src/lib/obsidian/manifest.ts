import crypto from "node:crypto";
import fs from "fs-extra";
import path from "node:path";

import { CliUserError } from "../cli-errors.js";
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
  const manifestFile = path.join(vaultRoot, projectionManifestPath);
  if (!(await fs.pathExists(manifestFile))) {
    return null;
  }
  try {
    return (await fs.readJson(manifestFile)) as ObsidianProjectionManifest;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new CliUserError(`投影清单不是合法 JSON（${manifestFile}）：${message}`);
  }
}

export function renderProjectionManifest(manifest: ObsidianProjectionManifest): string {
  return `${JSON.stringify(manifest, null, 2)}\n`;
}
