// 随包免安装 MCP stdio 独立启动入口（纯 Node ESM，严禁 import electron）。
// 可通过 `ELECTRON_RUN_AS_NODE=1 "<Desktop.exe>" "<.../out/main/mcp-entry.mjs>" --project "<项目目录>" [--ide <ide>]`
// 或 `node "<.../out/main/mcp-entry.mjs>" --project "<项目目录>" [--ide <ide>]` 直接拉起。
// 约定：stdout 仅承载 MCP JSON-RPC stdio 协议流量，任何提示或错误一律写往 stderr。
import { existsSync, lstatSync, realpathSync } from "node:fs";
import path from "node:path";

import { DEFAULT_PACK, SUPPORTED_IDES } from "cranefilm/lib/constants";
import { startMcpServer } from "cranefilm/lib/mcp/server";
import { readProjectConfig } from "cranefilm/lib/project-config";
import type { Ide } from "cranefilm/lib/types";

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
      process.stderr.write(`[avw-mcp-entry] Usage: mcp-entry.mjs --project <path> [--ide <${SUPPORTED_IDES.join("|")}>]\n`);
      process.exit(0);
    }
    fail(`Unknown argument: ${token}. Expected --project <path> [--ide <${SUPPORTED_IDES.join("|")}>].`);
  }
  return parsed;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (!args.project) {
    fail("Missing required argument: --project <path>.");
  }

  const resolvedRoot = path.resolve(args.project);
  if (!existsSync(resolvedRoot)) {
    fail(`Project directory does not exist: ${resolvedRoot}`);
  }
  let projectRoot: string;
  try {
    const rootStat = lstatSync(resolvedRoot);
    if (rootStat.isSymbolicLink()) {
      fail(`Project directory must be a non-symlink directory: ${resolvedRoot}`);
    }
    if (!rootStat.isDirectory()) {
      fail(`Project path is not a directory: ${resolvedRoot}`);
    }
    projectRoot = realpathSync(resolvedRoot);
  } catch (error: unknown) {
    fail(`Unable to inspect project directory: ${error instanceof Error ? error.message : String(error)}`);
  }

  const { config, issues } = await readProjectConfig(projectRoot);
  if (config === null || issues.length > 0) {
    const detail =
      issues.length > 0
        ? issues.map((issue) => `${issue.code}: ${issue.message}`).join("; ")
        : "project.config.yaml is missing or invalid";
    fail(`Refusing to start MCP server for invalid or incompatible project (${detail}).`);
  }

  const ide: Ide = args.ide ?? config.ide ?? "codex";
  const pack = config.pack ?? DEFAULT_PACK;

  let activeServer: { close?: () => Promise<void> } | null = null;
  let stopping = false;
  const gracefulStop = (exitCode: number): void => {
    if (stopping) return;
    stopping = true;
    const forceTimer = setTimeout(() => {
      process.exit(exitCode);
    }, 1500);
    forceTimer.unref?.();
    const serverToClose = activeServer;
    activeServer = null;
    void Promise.resolve(serverToClose?.close?.())
      .catch(() => undefined)
      .finally(() => {
        clearTimeout(forceTimer);
        process.exit(exitCode);
      });
  };

  process.on("SIGINT", () => gracefulStop(0));
  process.on("SIGTERM", () => gracefulStop(0));
  process.stdin.once("end", () => gracefulStop(0));
  process.stdin.once("close", () => gracefulStop(0));
  process.stdout.on("error", (error: NodeJS.ErrnoException) => {
    if (error?.code === "EPIPE") {
      gracefulStop(0);
      return;
    }
    process.stderr.write(`[avw-mcp-entry] stdout error: ${error?.message ?? String(error)}\n`);
    gracefulStop(1);
  });

  const server = await startMcpServer({
    projectRoot,
    pack,
    ide,
  });
  if (stopping) {
    await server.close().catch(() => undefined);
    process.exit(0);
  }
  activeServer = server;
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`[avw-mcp-entry] Failed to start MCP server: ${message}\n`);
  process.exit(1);
});
