import fs from "node:fs";
import path from "node:path";

import { CliUserError } from "./cli-errors.js";
import { TRANSITION_FRAMES_DIR } from "./constants.js";
import { validateSafeDirectoryName } from "./name-validation.js";

export function resolveRepoRoot(fromDir: string): string {
  let current = path.resolve(fromDir);

  while (true) {
    if (fs.existsSync(path.join(current, "packs", "official-ai-video", "pack.yaml"))) {
      return current;
    }

    const parent = path.dirname(current);
    if (parent === current) {
      throw new Error(`Unable to resolve ai-video-workflow repository root from ${fromDir}`);
    }
    current = parent;
  }
}

export function validatePackName(pack: string): string {
  const safe = validateSafeDirectoryName(pack, "Pack name");
  if (safe.startsWith(".")) {
    throw new CliUserError(`Pack name must not start with ".": ${pack}`);
  }
  return safe;
}

export function resolvePackRoot(repoRoot: string, pack = "official-ai-video"): string {
  const safePack = validatePackName(pack);
  return path.join(repoRoot, "packs", safePack);
}

export function packRootExists(repoRoot: string, pack: string): boolean {
  const safePack = validatePackName(pack);
  return fs.existsSync(path.join(repoRoot, "packs", safePack, "pack.yaml"));
}

export function transitionFramesDir(projectRoot: string): string {
  return path.join(projectRoot, ...TRANSITION_FRAMES_DIR.split("/"));
}
