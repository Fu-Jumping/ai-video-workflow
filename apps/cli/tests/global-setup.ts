import fs from "fs-extra";
import os from "node:os";
import path from "node:path";

import { syncProject } from "../src/lib/sync.js";

const GENERATED_EXAMPLE_ENTRIES = new Set([
  ".agents",
  ".claude",
  ".clinerules",
  ".codex",
  ".cursor",
  ".github",
  ".tmp",
  ".trae",
  ".windsurfrules",
  "GEMINI.md",
  "_views"
]);

/**
 * Runs once before the whole vitest suite. Several test files verify or export the official
 * example project, which requires its `.codex/` runtime mirror. Rather than mutating the
 * git-tracked `examples/官方示例-云上早市` directory in place, clone it into an isolated temp
 * directory, sync only inside the clone, expose its path via `AVW_TEST_SYNCED_EXAMPLE_ROOT`,
 * and remove the clone during teardown.
 */
export default async function globalSetup(): Promise<() => Promise<void>> {
  const repoRoot = path.resolve(__dirname, "..", "..", "..");
  const sourceExampleRoot = path.join(repoRoot, "examples", "官方示例-云上早市");
  const rawTempBaseRoot = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-synced-example-"));
  const tempBaseRoot = await fs.realpath(rawTempBaseRoot);
  const syncedProjectRoot = path.join(tempBaseRoot, "官方示例-云上早市");

  try {
    await fs.copy(sourceExampleRoot, syncedProjectRoot, {
      filter: (srcPath) => {
        const rel = path.relative(sourceExampleRoot, srcPath);
        if (!rel) return true;
        const topSegment = rel.split(path.sep)[0] ?? "";
        return !GENERATED_EXAMPLE_ENTRIES.has(topSegment);
      }
    });
    await syncProject({
      repoRoot,
      projectRoot: syncedProjectRoot,
      pack: "official-ai-video",
      ide: "codex"
    });
    process.env.AVW_TEST_SYNCED_EXAMPLE_ROOT = syncedProjectRoot;
  } catch (error) {
    delete process.env.AVW_TEST_SYNCED_EXAMPLE_ROOT;
    await fs.remove(tempBaseRoot);
    throw error;
  }

  return async () => {
    delete process.env.AVW_TEST_SYNCED_EXAMPLE_ROOT;
    await fs.remove(tempBaseRoot);
  };
}
