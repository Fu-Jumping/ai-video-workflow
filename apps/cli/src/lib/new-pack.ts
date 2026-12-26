import fs from "fs-extra";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { CliUserError } from "./cli-errors.js";
import {
  assertNoSymlinkInsideRoot,
  assertNonSymlinkDirectoryIfExists,
  copyDirectory,
  isStrictlyInsidePath,
  writeTextAtomic
} from "./fs-utils.js";
import { resolveRepoRoot, validatePackName } from "./paths.js";
import {
  findContainingProjectRoot,
  findContainingToolRepositoryRoot,
  isToolRepositoryRoot,
  resolveDeepestExistingRealPath
} from "./project-root.js";
import { stringifyYaml } from "./yaml.js";

const moduleDir = path.dirname(fileURLToPath(import.meta.url));

function sameNormalizedPath(left: string, right: string): boolean {
  const resolvedLeft = path.resolve(left);
  const resolvedRight = path.resolve(right);
  return process.platform === "win32"
    ? resolvedLeft.toLowerCase() === resolvedRight.toLowerCase()
    : resolvedLeft === resolvedRight;
}

// Guards matching init/sync: refuse the tool repository root and existing creative projects
// outright, and refuse any directory inside the tool repository unless official pack
// development is explicitly requested via --allow-in-tool-repo.
export async function assertCanCreatePackScaffold(
  targetRoot: string,
  repoRoot: string,
  options: { allowInToolRepo?: boolean } = {}
): Promise<void> {
  const resolvedTarget = path.resolve(targetRoot);
  const canonicalTarget = await resolveDeepestExistingRealPath(resolvedTarget);
  const canonicalRepoRoot = await resolveDeepestExistingRealPath(repoRoot);

  if (
    (await isToolRepositoryRoot(resolvedTarget)) ||
    (await isToolRepositoryRoot(canonicalTarget)) ||
    sameNormalizedPath(canonicalTarget, canonicalRepoRoot)
  ) {
    throw new CliUserError(
      "Pack target is the cranefilm tool repository, not a pack workspace. Run new-pack from a directory outside the tool repository."
    );
  }

  const containingProject =
    (await findContainingProjectRoot(resolvedTarget)) ??
    (await findContainingProjectRoot(canonicalTarget));
  if (containingProject) {
    throw new CliUserError(
      `Pack target is inside an existing cranefilm project: ${containingProject}. Choose a directory outside any creative project.`
    );
  }

  const containingToolRepo =
    (await findContainingToolRepositoryRoot(resolvedTarget)) ??
    (await findContainingToolRepositoryRoot(canonicalTarget));
  const insideRepoRoot =
    Boolean(containingToolRepo) ||
    isStrictlyInsidePath(repoRoot, resolvedTarget) ||
    isStrictlyInsidePath(canonicalRepoRoot, canonicalTarget);
  if (insideRepoRoot && options.allowInToolRepo !== true) {
    throw new CliUserError(
      "Pack target is inside the cranefilm tool repository. Pass --allow-in-tool-repo to explicitly create an official pack scaffold here."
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

  await assertNoSymlinkInsideRoot(resolvedTargetRoot, packRoot, "Pack target");
  await copyDirectory(scaffoldRoot, packRoot, resolvedTargetRoot);
  await writeTextAtomic(
    path.join(packRoot, "pack.yaml"),
    stringifyYaml({ name: safePackName, version: "0.1.0", displayName: safePackName })
  );
}
