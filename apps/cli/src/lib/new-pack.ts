import fs from "fs-extra";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { CliUserError } from "./cli-errors.js";
import { assertNonSymlinkDirectoryIfExists, copyDirectory, writeTextAtomic } from "./fs-utils.js";
import { resolveRepoRoot, validatePackName } from "./paths.js";
import { isSourceSubtree, isToolRepositoryRoot } from "./project-root.js";
import { stringifyYaml } from "./yaml.js";

const moduleDir = path.dirname(fileURLToPath(import.meta.url));

// Guards matching init/sync: refuse the tool repository root outright, and refuse
// the source subtree unless official pack development is explicitly requested via
// --allow-in-tool-repo.
export async function assertCanCreatePackScaffold(
  targetRoot: string,
  repoRoot: string,
  options: { allowInToolRepo?: boolean } = {}
): Promise<void> {
  if (await isToolRepositoryRoot(targetRoot)) {
    throw new CliUserError(
      "Pack target is the cranefilm tool repository, not a pack workspace. Run new-pack from a directory outside the tool repository."
    );
  }
  if (isSourceSubtree(targetRoot, repoRoot) && options.allowInToolRepo !== true) {
    throw new CliUserError(
      "Pack target is inside the cranefilm source tree. Pass --allow-in-tool-repo to explicitly create an official pack scaffold here."
    );
  }
}

export async function createPackScaffold({
  targetRoot,
  packName
}: {
  targetRoot: string;
  packName: string;
}): Promise<void> {
  const safePackName = validatePackName(packName);
  const resolvedTargetRoot = path.resolve(targetRoot);
  await assertNonSymlinkDirectoryIfExists(resolvedTargetRoot, "Pack target root");
  const packRoot = path.join(resolvedTargetRoot, safePackName);
  const existingStat = await fs.lstat(packRoot).catch((error: unknown) => {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT") {
      return null;
    }
    throw error;
  });
  if (existingStat) {
    if (existingStat.isSymbolicLink()) {
      throw new CliUserError(`Pack target must not be a symbolic link: ${packRoot}`);
    }
    if (!existingStat.isDirectory()) {
      throw new CliUserError(`Pack target already exists but is not a directory: ${packRoot}`);
    }
    const entries = await fs.readdir(packRoot);
    if (entries.length > 0) {
      throw new CliUserError(`Pack target is not empty. Choose an empty directory or a new pack name: ${packRoot}`);
    }
  }

  const scaffoldRoot = path.join(resolveRepoRoot(moduleDir), "scaffolds", "workflow-pack");
  if (!(await fs.pathExists(path.join(scaffoldRoot, "pack.yaml")))) {
    throw new CliUserError(`Workflow pack scaffold is missing: ${scaffoldRoot}`);
  }

  await copyDirectory(scaffoldRoot, packRoot, resolvedTargetRoot);
  await writeTextAtomic(
    path.join(packRoot, "pack.yaml"),
    stringifyYaml({ name: safePackName, version: "0.1.0", displayName: safePackName })
  );
}
