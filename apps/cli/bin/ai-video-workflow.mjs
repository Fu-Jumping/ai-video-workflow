#!/usr/bin/env node
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const entryPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "dist", "index.js");
if (!existsSync(entryPath)) {
  console.error("CLI has not been built yet (missing apps/cli/dist/index.js). Run `pnpm build` first.");
  process.exit(1);
}

await import(pathToFileURL(entryPath).href);
