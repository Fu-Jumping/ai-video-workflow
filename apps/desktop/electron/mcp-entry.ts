// 随包免安装 MCP stdio 独立启动入口（纯 Node ESM，严禁 import electron）。
// 可通过 `ELECTRON_RUN_AS_NODE=1 "<Desktop.exe>" "<.../out/main/mcp-entry.mjs>" --project "<项目目录>" [--ide <ide>]`
// 或 `node "<.../out/main/mcp-entry.mjs>" --project "<项目目录>" [--ide <ide>]` 直接拉起。
// 约定：stdout 仅承载 MCP JSON-RPC stdio 协议流量，任何提示或错误一律写往 stderr。
import { existsSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { DEFAULT_PACK, SUPPORTED_IDES } from "ai-video-workflow/lib/constants";
import { startMcpServer } from "ai-video-workflow/lib/mcp/server";
import { resolveRepoRoot } from "ai-video-workflow/lib/paths";
import { readProjectConfig } from "ai-video-workflow/lib/project-config";
import type { Ide } from "ai-video-workflow/lib/types";

interface ParsedMcpArgs {
  project?: string;
  ide?: Ide;
}

function fail(message: string): never {
  process.stderr.write(`[avw-mcp-entry] ${message}\n`);
  process.exit(1);
}

function parseIdeArg(raw: string): Ide {
  const trimmed = raw.trim() as Ide;
  if (!SUPPORTED_IDES.includes(trimmed)) {
    fail(`Invalid --ide value "${raw}". Supported values: ${SUPPORTED_IDES.join(", ")}.`);
  }
  return trimmed;
}

function parseArgs(argv: readonly string[]): ParsedMcpArgs {
  const parsed: ParsedMcpArgs = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (token === "--project") {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--") || value.trim().length === 0) {
        fail("Missing value for --project <path>.");
      }
      parsed.project = value;
      i += 1;
      continue;
    }
    if (token.startsWith("--project=")) {
      const value = token.slice("--project=".length);
      if (value.trim().length === 0) {
        fail("Missing value for --project=<path>.");
      }
      parsed.project = value;
      continue;
    }
    if (token === "--ide") {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--") || value.trim().length === 0) {
        fail(`Missing value for --ide <${SUPPORTED_IDES.join("|")}>.`);
      }
      parsed.ide = parseIdeArg(value);
      i += 1;
      continue;
    }
    if (token.startsWith("--ide=")) {
      const value = token.slice("--ide=".length);
      if (value.trim().length === 0) {
        fail(`Missing value for --ide=<${SUPPORTED_IDES.join("|")}>.`);
      }
      parsed.ide = parseIdeArg(value);
      continue;
    }
    if (token === "--help" || token === "-h") {
      fail(`Usage: mcp-entry.mjs --project <path> [--ide <${SUPPORTED_IDES.join("|")}>]`);
    }
    fail(`Unknown argument: ${token}. Expected --project <path> [--ide <${SUPPORTED_IDES.join("|")}>].`);
  }
  return parsed;
}

function probePackagedResourcesRoot(): string | null {
  const entryDir = path.dirname(fileURLToPath(import.meta.url));
  try {
    return resolveRepoRoot(entryDir);
  } catch {
    const resourcesPath = (process as { resourcesPath?: unknown }).resourcesPath;
    if (typeof resourcesPath === "string" && resourcesPath.trim().length > 0) {
      try {
        return resolveRepoRoot(resourcesPath);
      } catch {
        return null;
      }
    }
    return null;
  }
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (!args.project) {
    fail("Missing required argument: --project <path>.");
  }

  const projectRoot = path.resolve(args.project);
  if (!existsSync(projectRoot)) {
    fail(`Project directory does not exist: ${projectRoot}`);
  }
  try {
    if (!statSync(projectRoot).isDirectory()) {
      fail(`Project path is not a directory: ${projectRoot}`);
    }
  } catch (error: unknown) {
    fail(`Unable to inspect project directory: ${error instanceof Error ? error.message : String(error)}`);
  }

  const repoRoot = probePackagedResourcesRoot();
  if (repoRoot && !process.env.AVW_REPO_ROOT) {
    process.env.AVW_REPO_ROOT = repoRoot;
  }

  const { config } = await readProjectConfig(projectRoot);
  const ide: Ide = args.ide ?? config?.ide ?? "codex";
  const pack = config?.pack ?? DEFAULT_PACK;

  const stop = (): void => {
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);

  await startMcpServer({
    projectRoot,
    pack,
    ide,
  });
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`[avw-mcp-entry] Failed to start MCP server: ${message}\n`);
  process.exit(1);
});
