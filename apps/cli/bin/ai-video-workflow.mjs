#!/usr/bin/env node
import { existsSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const rawScriptPath = fileURLToPath(import.meta.url);
let scriptPath = rawScriptPath;
try {
  scriptPath = realpathSync(rawScriptPath);
} catch {
  scriptPath = rawScriptPath;
}

const entryPath = path.resolve(path.dirname(scriptPath), "..", "dist", "index.js");
if (!existsSync(entryPath)) {
  console.error("CLI has not been built yet (missing apps/cli/dist/index.js). Run `pnpm build` first.");
  process.exit(1);
}

await import(pathToFileURL(entryPath).href);
