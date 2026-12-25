// 桌面端「外部 AI 协作」后端服务（方向 3 切片 1 + 方向 4 切片 1）：
// - getCollabStatus：严格只读零写入，聚合项目规格、4 宿主 IDE 同步状态、开放标准入口状态、随包/全局 MCP 启动器探测、
//   11 家客户端可直接复制的 MCP 配置片段（5 常用 + 6 更多）与协作只读计数；
// - syncCollabIdes：受 withProjectWriteLock 跨进程写锁保护，按勾选批量同步多宿主 IDE 运行镜像、按需切换主 IDE，
//   同步刷新审阅基线与会话快照；
// - buildStepHandoffPrompt：严格只读零写入，按 12 个工作场景与可选 shotId/relPath 生成精准交接提示词，
//   自动附带项目规格、开放返修工单（ANN-xxx）、.cranefilm/shot-overrides.json 手工锁定镜头提醒与收尾命令。
import { existsSync, statSync } from "node:fs";
import { lstat, realpath } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_PACK,
  SETTING_OVERVIEW_REL_PATH,
  STEP4_PROMPT_SHEET_REL_PATH,
  STEP5_PROMPT_SHEET_REL_PATH,
  SUPPORTED_IDES,
  effectiveKeyframeMode,
  effectiveMaxShotSeconds,
  effectiveWorkflowProfile,
  researchStepEnabled,
} from "cranefilm/lib/constants";
import {
  collectLockedPromptOverrides,
  readShotOverridesForAssemble,
  type LockedShotOverrideSummary,
} from "cranefilm/lib/content-assemble";
import {
  DEFAULT_IMAGE_MODEL_KEY,
  DEFAULT_VIDEO_MODEL_KEY,
  resolveLegacyVideoModelKey,
} from "cranefilm/lib/libtv/model-catalog";
import { step6EdlRelPath } from "cranefilm/lib/jianying-edl";
import { resolveRepoRoot } from "cranefilm/lib/paths";
import { PROJECT_CONFIG_DEFAULTS, readProjectConfig, type ExtendedProjectConfig } from "cranefilm/lib/project-config";
import {
  detectUnpushedChanges,
  listExternalReviewBatches,
  listReviewAnnotations,
  readReviewBaselineStatus,
  safeResolveProjectPath,
  toSafeInlineCode,
  UNPUSHED_BATCH_ID,
  type ReviewAnnotationRecord,
} from "cranefilm/lib/review-queue";
import {
  inspectProjectIdeSyncStatus,
  syncProjectIdes,
  type ProjectIdeSyncSummary,
} from "cranefilm/lib/sync";
import type { Ide, KeyframeMode, WorkflowProfile } from "cranefilm/lib/types";

import { syncBaselineAfterDesktopWrite } from "./external-review-service.js";
import { videoDurationCapability } from "./model-duration.js";
import { withProjectWriteLock } from "./project-write-lock.js";
import type { ShotMaterial } from "./read-model.js";
import type { StructuredToolResult } from "./read-types.js";
import { notOpenError, type ProjectSession } from "./session.js";

export type CollabClientTier = "primary" | "more";
export type CollabClientId =
  | "cursor"
  | "claude-code"
  | "codex"
  | "trae"
  | "antigravity"
  | "windsurf"
  | "cline"
  | "gemini-cli"
  | "vscode-copilot"
  | "opencode"
  | "cherry-studio";
export type CollabMcpMode = "bundled" | "global-cli";

export const COLLAB_HANDOFF_TARGETS = [
  "onboarding",
  "overview",
  "step0",
  "step1",
  "step2",
  "step3",
  "step4",
  "step5",
  "step6",
  "step7",
  "darkroom",
  "review",
] as const;

export type CollabHandoffTarget = (typeof COLLAB_HANDOFF_TARGETS)[number];

export interface CollabMcpLauncherInfo {
  bundled: {
    available: boolean;
    execPath: string;
    entryPath: string | null;
    env: Record<string, string>;
  };
  globalCli: {
    available: boolean;
    command: string;
    resolvedPath: string | null;
    source: "path" | "workspace-dist" | "unavailable";
  };
  recommendedMode: CollabMcpMode;
}

export interface CollabMcpFields {
  name: string;
  type: "stdio";
  command: string;
  args: string[];
  env?: Record<string, string>;
}

export interface CollabMcpSnippetVariant {
  mode: CollabMcpMode;
  available: boolean;
  format: "json" | "toml" | "cli" | "fields";
  label: string;
  configPathHint: string;
  snippet: string;
  cliCommand?: string;
  fields?: CollabMcpFields;
}

export interface CollabClientMcpConfig {
  client: CollabClientId;
  label: string;
  tier: CollabClientTier;
  ideSyncId: Ide | null;
  bundled: CollabMcpSnippetVariant;
  globalCli: CollabMcpSnippetVariant;
}

export interface CollabOverviewCounts {
  openAnnotationCount: number;
  pendingBatchCount: number;
  unpushedFileCount: number;
  lockedShotCount: number;
  baselineStatus: "ready" | "missing";
  baselineCorrupt?: boolean;
  baselineError?: string;
}

export interface CollabProjectSpecSummary {
  projectName: string;
  projectRoot: string;
  pack: string;
  primaryIde: Ide;
  workflowProfile: WorkflowProfile;
  keyframeMode: KeyframeMode;
  researchStepEnabled: boolean;
  aspectRatio: string;
  fps: number;
  imageModel: string;
  videoModel: string;
  maxShotSeconds: number;
}

export interface CollabStatusView {
  project: CollabProjectSpecSummary;
  ideSync: ProjectIdeSyncSummary;
  mcp: {
    launcher: CollabMcpLauncherInfo;
    clients: CollabClientMcpConfig[];
  };
  overview: CollabOverviewCounts;
}

export interface SyncCollabIdesInput {
  ides: Ide[];
  primaryIde?: Ide;
}

export interface BuildStepHandoffInput {
  target: CollabHandoffTarget;
  shotId?: string;
  relPath?: string;
}

export interface CollabHandoffPromptView {
  target: CollabHandoffTarget;
  title: string;
  summary: string;
  promptText: string;
  openAnnotationIds: string[];
  lockedShotIds: string[];
  baselineMissing: boolean;
  baselineCorrupt?: boolean;
}

export interface ProbeMcpLaunchersOptions {
  execPath?: string;
  resourcesPath?: string | null;
  searchBaseDir?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  repoRoot?: string | null;
}

const MCP_SERVER_NAME = "cranefilm";
const BUNDLED_PLACEHOLDER_ENTRY = "<desktop-app>/resources/app.asar.unpacked/out/main/mcp-entry.mjs";
const SAFE_SHOT_ID_PATTERN = /^[A-Za-z0-9\u4e00-\u9fff_-]{1,64}$/u;
const MAX_HANDOFF_REL_PATH_LENGTH = 512;
const FORBIDDEN_REL_PATH_CONTROL_RE = /[\r\n\t\x00-\x1f\x7f]/u;
const FORBIDDEN_HANDOFF_DIR_PREFIXES = [
  ".cranefilm",
  ".git",
  ".libtv",
  ".agents",
  ".github",
  ".codex",
  ".cursor",
  ".claude",
  ".trae",
  "_views",
  ".obsidian",
] as const;

const FORBIDDEN_HANDOFF_ROOT_FILES = [
  "gemini.md",
  "soul.md",
  "user.md",
  ".windsurfrules",
  ".clinerules",
] as const;

const STEP6_EDL_REL_PATH = step6EdlRelPath();

function isForbiddenHandoffRelPath(relPosix: string): boolean {
  const normalized = relPosix.replace(/\\/gu, "/").toLowerCase();
  const strippedRoot = normalized.replace(/[. ]+$/u, "");
  if ((FORBIDDEN_HANDOFF_ROOT_FILES as readonly string[]).includes(strippedRoot)) {
    return true;
  }
  const firstSegment = (normalized.split("/")[0] ?? "").replace(/[. ]+$/u, "");
  return FORBIDDEN_HANDOFF_DIR_PREFIXES.some(
    (prefix) => firstSegment === prefix,
  );
}

const CLIENT_DESCRIPTORS: ReadonlyArray<{
  client: CollabClientId;
  label: string;
  tier: CollabClientTier;
  ideSyncId: Ide | null;
}> = [
  { client: "cursor", label: "Cursor", tier: "primary", ideSyncId: "cursor" },
  { client: "claude-code", label: "Claude Code", tier: "primary", ideSyncId: "claude-code" },
  { client: "codex", label: "Codex", tier: "primary", ideSyncId: "codex" },
  { client: "trae", label: "Trae", tier: "primary", ideSyncId: "trae" },
  { client: "antigravity", label: "Antigravity", tier: "primary", ideSyncId: null },
  { client: "windsurf", label: "Windsurf", tier: "more", ideSyncId: null },
  { client: "cline", label: "Cline", tier: "more", ideSyncId: null },
  { client: "gemini-cli", label: "Gemini CLI", tier: "more", ideSyncId: null },
  { client: "vscode-copilot", label: "VS Code (Copilot)", tier: "more", ideSyncId: null },
  { client: "opencode", label: "OpenCode", tier: "more", ideSyncId: null },
  { client: "cherry-studio", label: "Cherry Studio", tier: "more", ideSyncId: null },
];

/** 将包含独立 app.asar 路径段的虚拟归档路径规范转换为真实解包路径 app.asar.unpacked（跳过 app.asar.unpacked 与非独立段）。 */
export function normalizeUnpackedAsarPath(candidate: string): string {
  return candidate.replace(/(^|[\\/])app\.asar(?=[\\/])/giu, "$1app.asar.unpacked");
}

function isExistingRegularFile(filePath: string): boolean {
  try {
    return existsSync(filePath) && statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function isExecutableFile(filePath: string, platform: NodeJS.Platform): boolean {
  try {
    const stat = statSync(filePath);
    if (!stat.isFile()) return false;
    if (platform === "win32") return true;
    return (stat.mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

function tryResolveRepoRoot(fromDir?: string): string | null {
  const startDir = fromDir ?? path.dirname(fileURLToPath(import.meta.url));
  try {
    return resolveRepoRoot(startDir);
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

function resolveCollabRepoRootOrThrow(): string {
  const resolved = tryResolveRepoRoot();
  if (resolved === null) {
    throw new Error("无法定位工作流模板目录（packs/official-ai-video），请检查桌面端安装完整性。");
  }
  return resolved;
}

function resolveBundledMcpEntryPath(options?: ProbeMcpLaunchersOptions): string | null {
  const candidates: string[] = [];
  const rawResourcesPath =
    options?.resourcesPath !== undefined
      ? options.resourcesPath
      : typeof (process as { resourcesPath?: unknown }).resourcesPath === "string"
        ? ((process as { resourcesPath: string }).resourcesPath)
        : null;

  if (rawResourcesPath && rawResourcesPath.trim().length > 0) {
    candidates.push(path.join(rawResourcesPath, "app.asar.unpacked", "out", "main", "mcp-entry.mjs"));
    candidates.push(path.join(rawResourcesPath, "app.asar", "out", "main", "mcp-entry.mjs"));
  }

  let dir = path.resolve(options?.searchBaseDir ?? path.dirname(fileURLToPath(import.meta.url)));
  for (let depth = 0; depth < 6; depth += 1) {
    candidates.push(path.join(dir, "mcp-entry.mjs"));
    candidates.push(path.join(dir, "out", "main", "mcp-entry.mjs"));
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }

  const platform = options?.platform ?? process.platform;
  const seen = new Set<string>();
  for (const rawCandidate of candidates) {
    const normalized = normalizeUnpackedAsarPath(rawCandidate);
    const dedupeKey = platform === "win32" ? normalized.toLowerCase() : normalized;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    if (isExistingRegularFile(normalized)) {
      return normalized;
    }
  }
  return null;
}

function probeGlobalCliOnPath(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): string | null {
  const pathRaw = env.PATH ?? env.Path ?? "";
  if (pathRaw.trim().length === 0) return null;
  const separator = platform === "win32" ? ";" : ":";
  const dirs = pathRaw
    .split(separator)
    .map((entry) => entry.trim().replace(/^"+|"+$/gu, ""))
    .filter((entry) => entry.length > 0);

  const extensions: string[] = [];
  if (platform === "win32") {
    const rawPathext = env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD";
    const parsed = rawPathext
      .split(";")
      .map((ext) => ext.trim().toLowerCase())
      .filter((ext) => ext.length > 0)
      .map((ext) => (ext.startsWith(".") ? ext : `.${ext}`));
    for (const preferred of [".cmd", ".exe", ".bat", ...parsed]) {
      if (!extensions.includes(preferred)) {
        extensions.push(preferred);
      }
    }
  } else {
    extensions.push("");
  }

  const visitedDirs = new Set<string>();
  for (const dir of dirs) {
    const key = platform === "win32" ? dir.toLowerCase() : dir;
    if (visitedDirs.has(key)) continue;
    visitedDirs.add(key);
    for (const ext of extensions) {
      const candidate = path.join(dir, `${MCP_SERVER_NAME}${ext}`);
      if (isExecutableFile(candidate, platform)) {
        return candidate;
      }
    }
  }
  return null;
}

/**
 * 纯只读探测随包 MCP 入口与全局/开发态 CLI 可用性（零 spawn、零写盘、零阻塞）。
 */
export function probeMcpLaunchers(options: ProbeMcpLaunchersOptions = {}): CollabMcpLauncherInfo {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const execPath = options.execPath ?? process.execPath;

  const entryPath = resolveBundledMcpEntryPath(options);
  const bundledAvailable = entryPath !== null;

  const pathHit = probeGlobalCliOnPath(env, platform);
  let globalCli: CollabMcpLauncherInfo["globalCli"];
  if (pathHit !== null) {
    globalCli = {
      available: true,
      command: MCP_SERVER_NAME,
      resolvedPath: pathHit,
      source: "path",
    };
  } else {
    const repoRoot = options.repoRoot !== undefined ? options.repoRoot : tryResolveRepoRoot(options.searchBaseDir);
    const workspaceDist = repoRoot ? path.join(repoRoot, "apps", "cli", "dist", "index.js") : null;
    if (workspaceDist && isExistingRegularFile(workspaceDist)) {
      globalCli = {
        available: true,
        command: "node",
        resolvedPath: workspaceDist,
        source: "workspace-dist",
      };
    } else {
      globalCli = {
        available: false,
        command: MCP_SERVER_NAME,
        resolvedPath: null,
        source: "unavailable",
      };
    }
  }

  return {
    bundled: {
      available: bundledAvailable,
      execPath,
      entryPath,
      env: { ELECTRON_RUN_AS_NODE: "1" },
    },
    globalCli,
    recommendedMode: bundledAvailable ? "bundled" : "global-cli",
  };
}

/** 转为合法 TOML v1.0 基础字符串字面量（安全转义反斜杠、双引号与 0x00-0x1F/0x7F 控制字符）。 */
function toTomlBasicString(value: string): string {
  return JSON.stringify(value).replace(/\u007f/gu, "\\u007F");
}

/**
 * 将命令行参数安全包裹为可粘贴的目标平台参数串：
 * - 清理 \r/\n/\0 防止换行与空字节注入；
 * - POSIX 下使用单引号（内部 ' 转为 '\''），Windows（PowerShell）优先使用单引号（内部 ' 转为 ''），
 *   彻底免疫 $var、反引号、$(...) 展开与内部引号/尾部反斜杠断裂。
 */
export function quoteShellToken(value: string, options: { platform?: NodeJS.Platform } = {}): string {
  const cleaned = value.replace(/[\r\n\0]+/gu, "");
  const platform = options.platform ?? process.platform;
  if (platform === "win32") {
    if (cleaned.length > 0 && /^[A-Za-z0-9._:/\\=-]+$/u.test(cleaned) && !cleaned.endsWith("\\")) {
      return cleaned;
    }
    return `'${cleaned.replace(/['\u2018\u2019\u201a\u201b]/gu, (ch) => ch + ch)}'`;
  }
  if (cleaned.length > 0 && /^[A-Za-z0-9._:/=-]+$/u.test(cleaned)) {
    return cleaned;
  }
  return `'${cleaned.replace(/'/gu, "'\\''")}'`;
}

function renderMcpJsonSnippet(spec: {
  includeType?: boolean;
  command: string;
  args: string[];
  env?: Record<string, string>;
}): string {
  const serverEntry: Record<string, unknown> = {
    ...(spec.includeType ? { type: "stdio" } : {}),
    command: spec.command,
    args: spec.args,
    ...(spec.env && Object.keys(spec.env).length > 0 ? { env: spec.env } : {}),
  };
  return JSON.stringify(
    {
      mcpServers: {
        [MCP_SERVER_NAME]: serverEntry,
      },
    },
    null,
    2,
  );
}

function renderCodexTomlSnippet(spec: {
  command: string;
  args: string[];
  env?: Record<string, string>;
}): string {
  const lines: string[] = [
    `[mcp_servers.${MCP_SERVER_NAME}]`,
    `command = ${toTomlBasicString(spec.command)}`,
    `args = [${spec.args.map(toTomlBasicString).join(", ")}]`,
  ];
  if (spec.env && Object.keys(spec.env).length > 0) {
    lines.push("");
    lines.push(`[mcp_servers.${MCP_SERVER_NAME}.env]`);
    for (const [key, val] of Object.entries(spec.env)) {
      lines.push(`${key} = ${toTomlBasicString(val)}`);
    }
  }
  return lines.join("\n");
}

function renderClaudeCliCommand(
  spec: {
    command: string;
    args: string[];
    env?: Record<string, string>;
  },
  platform: NodeJS.Platform,
): string {
  const envFlags = spec.env
    ? Object.entries(spec.env).flatMap(([key, val]) => ["-e", quoteShellToken(`${key}=${val}`, { platform })])
    : [];
  const tokens = [
    "claude",
    "mcp",
    "add",
    MCP_SERVER_NAME,
    ...envFlags,
    "--",
    quoteShellToken(spec.command, { platform }),
    ...spec.args.map((arg) => quoteShellToken(arg, { platform })),
  ];
  return tokens.join(" ");
}

function renderCodexCliCommand(
  spec: {
    command: string;
    args: string[];
    env?: Record<string, string>;
  },
  platform: NodeJS.Platform,
): string {
  const envFlags = spec.env
    ? Object.entries(spec.env).flatMap(([key, val]) => ["--env", quoteShellToken(`${key}=${val}`, { platform })])
    : [];
  const tokens = [
    "codex",
    "mcp",
    "add",
    MCP_SERVER_NAME,
    ...envFlags,
    "--",
    quoteShellToken(spec.command, { platform }),
    ...spec.args.map((arg) => quoteShellToken(arg, { platform })),
  ];
  return tokens.join(" ");
}

function renderVsCodeMcpJsonSnippet(spec: {
  command: string;
  args: string[];
  env?: Record<string, string>;
}): string {
  const serverEntry: Record<string, unknown> = {
    type: "stdio",
    command: spec.command,
    args: spec.args,
    ...(spec.env && Object.keys(spec.env).length > 0 ? { env: spec.env } : {}),
  };
  return JSON.stringify(
    {
      servers: {
        [MCP_SERVER_NAME]: serverEntry,
      },
    },
    null,
    2,
  );
}

function renderOpenCodeMcpJsonSnippet(spec: {
  command: string;
  args: string[];
  env?: Record<string, string>;
}): string {
  const serverEntry: Record<string, unknown> = {
    type: "local",
    command: [spec.command, ...spec.args],
    ...(spec.env && Object.keys(spec.env).length > 0 ? { environment: spec.env } : {}),
    disabled: false,
  };
  return JSON.stringify(
    {
      $schema: "https://opencode.ai/config.json",
      mcp: {
        servers: {
          [MCP_SERVER_NAME]: serverEntry,
        },
      },
    },
    null,
    2,
  );
}

function renderGeminiCliCommand(
  spec: {
    command: string;
    args: string[];
    env?: Record<string, string>;
  },
  platform: NodeJS.Platform,
): string {
  const envFlags = spec.env
    ? Object.entries(spec.env).flatMap(([key, val]) => ["-e", quoteShellToken(`${key}=${val}`, { platform })])
    : [];
  const tokens = [
    "gemini",
    "mcp",
    "add",
    ...envFlags,
    MCP_SERVER_NAME,
    quoteShellToken(spec.command, { platform }),
    "--",
    ...spec.args.map((arg) => quoteShellToken(arg, { platform })),
  ];
  return tokens.join(" ");
}

function renderOpenCodeCliCommand(
  spec: {
    command: string;
    args: string[];
  },
  platform: NodeJS.Platform,
): string {
  const tokens = [
    "opencode",
    "mcp",
    "add",
    MCP_SERVER_NAME,
    "--",
    quoteShellToken(spec.command, { platform }),
    ...spec.args.map((arg) => quoteShellToken(arg, { platform })),
  ];
  return tokens.join(" ");
}

function withWindowsPowerShellHint(baseHint: string, platform: NodeJS.Platform, hasCliCommand: boolean): string {
  if (platform === "win32" && hasCliCommand) {
    return `${baseHint}；终端命令请在 PowerShell 中执行`;
  }
  return baseHint;
}

function buildVariantForClient(
  client: CollabClientId,
  mode: CollabMcpMode,
  available: boolean,
  spec: { command: string; args: string[]; env?: Record<string, string> },
  platform: NodeJS.Platform,
): CollabMcpSnippetVariant {
  const modeLabel = mode === "bundled" ? "桌面端随包免安装（推荐）" : "全局 CLI 命令";
  switch (client) {
    case "cursor":
      return {
        mode,
        available,
        format: "json",
        label: modeLabel,
        configPathHint: ".cursor/mcp.json（项目内）或 ~/.cursor/mcp.json（全局）",
        snippet: renderMcpJsonSnippet(spec),
      };
    case "claude-code":
      return {
        mode,
        available,
        format: "json",
        label: modeLabel,
        configPathHint: withWindowsPowerShellHint(".mcp.json（项目根目录）", platform, true),
        snippet: renderMcpJsonSnippet({ ...spec, includeType: true }),
        cliCommand: renderClaudeCliCommand(spec, platform),
      };
    case "codex":
      return {
        mode,
        available,
        format: "toml",
        label: modeLabel,
        configPathHint: withWindowsPowerShellHint("~/.codex/config.toml", platform, true),
        snippet: renderCodexTomlSnippet(spec),
        cliCommand: renderCodexCliCommand(spec, platform),
      };
    case "trae":
      return {
        mode,
        available,
        format: "json",
        label: modeLabel,
        configPathHint: "Trae 设置 → MCP → 手动添加（mcp.json）",
        snippet: renderMcpJsonSnippet(spec),
      };
    case "antigravity":
      return {
        mode,
        available,
        format: "json",
        label: modeLabel,
        configPathHint: "~/.gemini/antigravity/mcp_config.json（或 Agent 面板右上角菜单 → Manage MCP Servers → View raw config）",
        snippet: renderMcpJsonSnippet(spec),
      };
    case "windsurf":
      return {
        mode,
        available,
        format: "json",
        label: modeLabel,
        configPathHint: "~/.codeium/windsurf/mcp_config.json（或 Cascade 面板 → 外部工具图标 → Configure）",
        snippet: renderMcpJsonSnippet(spec),
      };
    case "cline":
      return {
        mode,
        available,
        format: "json",
        label: modeLabel,
        configPathHint: "Cline 面板 → MCP Servers → Configure MCP Servers（cline_mcp_settings.json）",
        snippet: renderMcpJsonSnippet(spec),
      };
    case "gemini-cli":
      return {
        mode,
        available,
        format: "json",
        label: modeLabel,
        configPathHint: withWindowsPowerShellHint(".gemini/settings.json（项目内）或 ~/.gemini/settings.json（全局）", platform, true),
        snippet: renderMcpJsonSnippet(spec),
        cliCommand: renderGeminiCliCommand(spec, platform),
      };
    case "vscode-copilot":
      return {
        mode,
        available,
        format: "json",
        label: modeLabel,
        configPathHint: ".vscode/mcp.json（工作区）或 VS Code 用户配置 mcp.json",
        snippet: renderVsCodeMcpJsonSnippet(spec),
      };
    case "opencode": {
      const hasEnv = Boolean(spec.env && Object.keys(spec.env).length > 0);
      const hasCli = mode === "global-cli" && !hasEnv;
      return {
        mode,
        available,
        format: "json",
        label: modeLabel,
        configPathHint: withWindowsPowerShellHint(
          "opencode.json（项目根目录）或 ~/.config/opencode/opencode.json（全局）",
          platform,
          hasCli,
        ),
        snippet: renderOpenCodeMcpJsonSnippet(spec),
        ...(hasCli ? { cliCommand: renderOpenCodeCliCommand(spec, platform) } : {}),
      };
    }
    case "cherry-studio":
      return {
        mode,
        available,
        format: "fields",
        label: modeLabel,
        configPathHint: "Cherry Studio 设置 → MCP 服务器 → 添加服务器（STDIO）",
        snippet: renderMcpJsonSnippet(spec),
        fields: {
          name: MCP_SERVER_NAME,
          type: "stdio",
          command: spec.command,
          args: [...spec.args],
          ...(spec.env && Object.keys(spec.env).length > 0 ? { env: { ...spec.env } } : {}),
        },
      };
  }
}

/** 为 11 家外部 AI 客户端生成随包免安装与全局 CLI 两套可直接复制的 MCP 配置片段。 */
export function buildClientMcpConfigs(
  projectRoot: string,
  primaryIde: Ide,
  launcher: CollabMcpLauncherInfo,
  options: { platform?: NodeJS.Platform } = {},
): CollabClientMcpConfig[] {
  const platform = options.platform ?? process.platform;
  const canonicalProjectRoot = path.resolve(projectRoot);
  const bundledEntry = launcher.bundled.entryPath ?? BUNDLED_PLACEHOLDER_ENTRY;

  return CLIENT_DESCRIPTORS.map(({ client, label, tier, ideSyncId }) => {
    const ideArg: Ide = ideSyncId ?? primaryIde;
    const bundledSpec = {
      command: launcher.bundled.execPath,
      args: [bundledEntry, "--project", canonicalProjectRoot, "--ide", ideArg],
      env: { ...launcher.bundled.env },
    };

    const globalSpec =
      launcher.globalCli.source === "workspace-dist" && launcher.globalCli.resolvedPath
        ? {
            command: "node",
            args: [launcher.globalCli.resolvedPath, "mcp-server", "--project", canonicalProjectRoot, "--ide", ideArg],
          }
        : {
            command: MCP_SERVER_NAME,
            args: ["mcp-server", "--project", canonicalProjectRoot, "--ide", ideArg],
          };

    return {
      client,
      label,
      tier,
      ideSyncId,
      bundled: buildVariantForClient(client, "bundled", launcher.bundled.available, bundledSpec, platform),
      globalCli: buildVariantForClient(client, "global-cli", launcher.globalCli.available, globalSpec, platform),
    };
  });
}

function buildProjectSpecSummary(
  projectRoot: string,
  fallbackName: string,
  config: ExtendedProjectConfig | null,
): CollabProjectSpecSummary {
  const resolvedVideo = config?.libtv?.video_model
    ? resolveLegacyVideoModelKey(config.libtv.video_model)
    : DEFAULT_VIDEO_MODEL_KEY;
  const videoCap = videoDurationCapability(resolvedVideo);
  const capMax =
    videoCap.kind === "range"
      ? videoCap.max
      : videoCap.kind === "discrete" && videoCap.values.length > 0
        ? Math.max(...videoCap.values)
        : null;
  const explicitMax = config?.platforms?.video?.max_shot_seconds;
  const maxShotSeconds =
    explicitMax !== undefined
      ? Math.max(1, capMax !== null ? Math.min(capMax, explicitMax) : explicitMax)
      : (capMax ?? effectiveMaxShotSeconds(config));

  return {
    projectName: config?.projectName?.trim() || fallbackName || path.basename(projectRoot),
    projectRoot: path.resolve(projectRoot),
    pack: config?.pack ?? DEFAULT_PACK,
    primaryIde: config?.ide ?? "codex",
    workflowProfile: effectiveWorkflowProfile(config),
    keyframeMode: effectiveKeyframeMode(config),
    researchStepEnabled: config ? researchStepEnabled(config) : false,
    aspectRatio: config?.aspect_ratio?.trim() || PROJECT_CONFIG_DEFAULTS.aspect_ratio,
    fps:
      typeof config?.fps === "number" && Number.isFinite(config.fps) && config.fps > 0
        ? config.fps
        : PROJECT_CONFIG_DEFAULTS.fps,
    imageModel: config?.libtv?.image_model?.trim() || DEFAULT_IMAGE_MODEL_KEY,
    videoModel: resolvedVideo,
    maxShotSeconds,
  };
}

interface BaselineProbeState {
  baselineStatus: "ready" | "missing";
  baselineCorrupt: boolean;
  baselineError?: string;
}

async function probeBaselineState(projectRoot: string): Promise<BaselineProbeState> {
  try {
    const info = await readReviewBaselineStatus(projectRoot);
    return { baselineStatus: info.baselineStatus, baselineCorrupt: false };
  } catch (error: unknown) {
    return {
      baselineStatus: "missing",
      baselineCorrupt: true,
      baselineError: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * 读取当前已打开项目的外部 AI 协作状态（严格只读、零写盘、零子进程）。
 */
export async function getCollabStatus(
  session: ProjectSession,
  probeOptions?: ProbeMcpLaunchersOptions,
): Promise<StructuredToolResult<CollabStatusView>> {
  const source = session.dataSource;
  if (source === null) {
    return notOpenError();
  }
  const projectRoot = source.snapshot.projectRoot;
  const canonicalRoot = await realpath(projectRoot).catch(() => path.resolve(projectRoot));

  try {
    const [configResult, annotationsResult, batches, unpushed, baselineState, overrides] = await Promise.all([
      readProjectConfig(canonicalRoot),
      listReviewAnnotations(canonicalRoot, { includeResolved: false }),
      listExternalReviewBatches(canonicalRoot).catch(() => []),
      detectUnpushedChanges(canonicalRoot, { includeChecks: false }).catch(() => null),
      probeBaselineState(canonicalRoot),
      readShotOverridesForAssemble(canonicalRoot).catch(() => null),
    ]);

    const projectSpec = buildProjectSpecSummary(projectRoot, source.snapshot.projectName, configResult.config);
    const ideSync = await inspectProjectIdeSyncStatus(canonicalRoot, projectSpec.primaryIde);
    const launcher = probeMcpLaunchers(probeOptions);
    const clients = buildClientMcpConfigs(projectRoot, projectSpec.primaryIde, launcher, {
      platform: probeOptions?.platform,
    });

    const openAnnotationCount = annotationsResult.ok ? annotationsResult.openCount : 0;
    const pendingBatchCount = batches.filter(
      (batch) => batch.status === "pending" && batch.batchId !== UNPUSHED_BATCH_ID,
    ).length;
    const unpushedFileCount = unpushed ? unpushed.files.length : 0;
    const lockedShotCount = collectLockedPromptOverrides(overrides).length;

    return {
      ok: true,
      data: {
        project: projectSpec,
        ideSync,
        mcp: {
          launcher,
          clients,
        },
        overview: {
          openAnnotationCount,
          pendingBatchCount,
          unpushedFileCount,
          lockedShotCount,
          baselineStatus: baselineState.baselineStatus,
          ...(baselineState.baselineCorrupt
            ? {
                baselineCorrupt: true,
                ...(baselineState.baselineError ? { baselineError: baselineState.baselineError } : {}),
              }
            : {}),
        },
      },
    };
  } catch (error: unknown) {
    return {
      ok: false,
      error: {
        code: "collab-status-failed",
        message: error instanceof Error ? error.message : String(error),
      },
    };
  }
}

/**
 * 批量同步一个或多个外部宿主 IDE 的运行镜像（可选同步切换主 IDE），
 * 写入过程受跨进程写锁保护，主 IDE 变更时同步推进 project.config.yaml 审阅基线。
 */
export async function syncCollabIdes(
  session: ProjectSession,
  input: SyncCollabIdesInput,
  probeOptions?: ProbeMcpLaunchersOptions,
): Promise<StructuredToolResult<CollabStatusView>> {
  const source = session.dataSource;
  if (source === null) {
    return notOpenError();
  }
  const projectRoot = source.snapshot.projectRoot;

  for (const ide of input.ides) {
    if (!SUPPORTED_IDES.includes(ide)) {
      return {
        ok: false,
        error: { code: "invalid-input", message: `不支持的 IDE 类型：${String(ide)}` },
      };
    }
  }
  if (input.primaryIde !== undefined && !SUPPORTED_IDES.includes(input.primaryIde)) {
    return {
      ok: false,
      error: { code: "invalid-input", message: `不支持的主 IDE 类型：${String(input.primaryIde)}` },
    };
  }

  try {
    const repoRoot = resolveCollabRepoRootOrThrow();
    const canonicalRoot = await realpath(projectRoot).catch(() => path.resolve(projectRoot));
    await withProjectWriteLock(canonicalRoot, async () => {
      const result = await syncProjectIdes({
        repoRoot,
        projectRoot: canonicalRoot,
        ides: input.ides,
        ...(input.primaryIde !== undefined ? { primaryIde: input.primaryIde } : {}),
      });
      if (result.configUpdated) {
        await syncBaselineAfterDesktopWrite(canonicalRoot, ["project.config.yaml"]);
      }
    });
    if (session.dataSource === source) {
      await session.refreshProject().catch(() => undefined);
    }
    return getCollabStatus(session, probeOptions);
  } catch (error: unknown) {
    return {
      ok: false,
      error: {
        code: "collab-sync-failed",
        message: error instanceof Error ? error.message : String(error),
      },
    };
  }
}

interface HandoffTargetDescriptor {
  title: string;
  summary: string;
  editableScope: string[];
  readonlyGuardrails: string[];
  taskGuidance: string[];
  annotationPathPrefixes: string[];
  showLockedShotReminder: boolean;
}

const HANDOFF_TARGET_DESCRIPTORS: Record<CollabHandoffTarget, HandoffTargetDescriptor> = {
  onboarding: {
    title: "新对话建联 · 全局规则与项目导入",
    summary: "把当前项目的事实源边界、规格参数、MCP 工具与收尾校验约定一次性同步给新开的外部 AI 对话。",
    editableScope: [
      "按需编辑已启用步骤的正式 Markdown 源文件（00_前期研究/ ~ 07_发布物料/，其中分镜与提示词正文唯一事实源在 03_分镜与镜头/）",
    ],
    readonlyGuardrails: [
      `严禁手改 4 份自动生成只读总单：${SETTING_OVERVIEW_REL_PATH}、${STEP4_PROMPT_SHEET_REL_PATH}、${STEP5_PROMPT_SHEET_REL_PATH}、${STEP6_EDL_REL_PATH}`,
      "严禁篡改 .cranefilm/shot-overrides.json、.cranefilm/review-baseline/、.cranefilm/review-queue/ 与 IDE 运行镜像目录（.codex/、.cursor/、.claude/、.trae/）",
      "不要把 _views/obsidian/ 观看层或平台记忆当作上游创作事实源",
    ],
    taskGuidance: [
      "先阅读 project.config.yaml、AGENTS.md、文档/智能体工作区/入口说明.md 与 文档/智能体工作区/边界与交接.md。",
      "若已接入本项目 MCP 服务，可直接调用 get_project_summary、list_shots、list_open_annotations、get_review_queue_status、list_media_status、get_dreamina_status、analyze_impact、lint_project_prompts、check_project_freshness 与 run_project_verify 获取实时只读上下文。",
      "完成与用户的确认后再落盘修改正式步骤文件，并在正文保留 [@显示名](ref:实体编号) 双向引用标签。",
    ],
    annotationPathPrefixes: [],
    showLockedShotReminder: true,
  },
  overview: {
    title: "全片总览 · 项目进度与协作调度",
    summary: "核对全片步骤完成度、开放返修工单、未审改稿与锁定镜头状态，推进当前阻塞环节。",
    editableScope: [
      "依据当前阻塞环节，仅编辑对应步骤的正式事实源文稿（00_前期研究/ ~ 07_发布物料/）",
    ],
    readonlyGuardrails: [
      `严禁手改 4 份自动只读总单（${SETTING_OVERVIEW_REL_PATH}、${STEP4_PROMPT_SHEET_REL_PATH}、${STEP5_PROMPT_SHEET_REL_PATH}、${STEP6_EDL_REL_PATH}）`,
      "严禁篡改 .cranefilm/shot-overrides.json 及运行态内部记录",
    ],
    taskGuidance: [
      "先检查当前项目开放的返修工单与最近改动，向导演确认本轮优先推进的步骤与范围。",
      "保持跨步骤引用一致：世界设定实体编号、分镜镜头号与后续执行/发布清单保持一一对应。",
    ],
    annotationPathPrefixes: [],
    showLockedShotReminder: true,
  },
  step0: {
    title: "第 0 步 · 前期研究与资料归档",
    summary: "在 00_前期研究/ 中整理参考选题、资料索引、摘录卡片、主题归纳与创作简报。",
    editableScope: [
      "00_前期研究/00_研究总览.md、01_资料索引.md、02_摘录卡片.md、03_主题归纳.md、04_创作简报.md",
      "通过 CLI `cranefilm research ingest` / `research inbox` 归档进 00_前期研究/_资料库/SRC-xxxx/",
    ],
    readonlyGuardrails: [
      "严禁在项目文本中保存任何 cookie、token、authorization、手机号或私信原文",
      "不得引用项目外的本机绝对路径，所有参考资料必须先收编至项目内相对路径",
    ],
    taskGuidance: [
      "保持 00_前期研究/_资料库/ 下资料源目录严格按 SRC-0001 格式编号。",
      "在 04_创作简报.md 沉淀可直接进入 Step 1 的视觉风格、叙事参考与避坑约束。",
    ],
    annotationPathPrefixes: ["00_前期研究/"],
    showLockedShotReminder: false,
  },
  step1: {
    title: "第 1 步 · 概念策划与剧本",
    summary: "在 01_概念策划/ 中维护决策访谈记录、故事内核与按场完整剧本。",
    editableScope: [
      "01_概念策划/00_决策记录.md、故事内核.md、剧本.md 及同目录下经确认的策划文档",
    ],
    readonlyGuardrails: [
      "动笔改写故事内核或剧本前，先核对 01_概念策划/00_决策记录.md 中已确认的 P0 创作决策，未获导演同意不得静默推翻",
      "不要直接修改下游自动生成的只读总单",
    ],
    taskGuidance: [
      "确保故事内核包含清晰的一句话梗概、主角目标、冲突与情绪弧线。",
      "确保剧本分场清晰、角色与场景命名稳定，方便下游 Step 2 实体拆解与 Step 3 分镜对齐。",
    ],
    annotationPathPrefixes: ["01_概念策划/"],
    showLockedShotReminder: false,
  },
  step2: {
    title: "第 2 步 · 世界设定（角色 / 场景 / 道具 / 风格）",
    summary: "在 02_世界设定/{角色,场景,道具,风格}/<对象名>/ 下维护单实体设定文档与参考图。",
    editableScope: [
      "02_世界设定/{角色,场景,道具,风格}/<对象名>/00_<对象名>.md 及同实体目录下状态/多视角附属设定",
    ],
    readonlyGuardrails: [
      `严禁手改自动只读总单 ${SETTING_OVERVIEW_REL_PATH}（改完单实体文档后运行 content assemble 自动刷新）`,
      "严禁随意篡改已有实体 ID（如 char-001、scene-001），以免破坏分镜中的 [@显示名](ref:实体编号) 引用",
    ],
    taskGuidance: [
      "每个实体独立成目录，描述坚持纯视觉可见事实，避免抽象评价语。",
      "新增角色三视图、场景参考图或风格参考图时，务必使用 `cranefilm media ingest` / `media import-batch` 收编入库。",
    ],
    annotationPathPrefixes: ["02_世界设定/"],
    showLockedShotReminder: false,
  },
  step3: {
    title: "第 3 步 · 分镜与镜头（唯一正文事实源）",
    summary: "在 03_分镜与镜头/ 内容树中维护场、镜头组、镜头汇总与逐分镜的画面、关键帧和视频提示词。",
    editableScope: [
      "03_分镜与镜头/<场-NNN>/<镜头组-NNN>/<镜头-NNN>/00_镜头-NNN.md 与 分镜-NN.md",
      "03_分镜与镜头/00_镜头总表.md、01_分镜总表.md、00_场总览.md、00_镜头组总览.md 中的人工区块",
    ],
    readonlyGuardrails: [
      `严禁手改只读总单 ${STEP4_PROMPT_SHEET_REL_PATH} 与 ${STEP5_PROMPT_SHEET_REL_PATH}`,
      "严禁手改带自动哈希注释的自动区块，也严禁篡改 .cranefilm/shot-overrides.json",
    ],
    taskGuidance: [
      "保留所有 [@显示名](ref:实体编号) 双向实体引用标签，遵守当前项目单镜头时长上限与分镜段数上限（1–6 段）。",
      "改完后必须运行 `content assemble` 同步刷新总表与 04/05 发片提示词总单，并留意终端返回的锁定冲突提示。",
      "若已接入 MCP，改稿前可用 `analyze_impact` 追踪关键词影响面，改完后可用 `lint_project_prompts` 与 `check_project_freshness` 做只读自查。",
    ],
    annotationPathPrefixes: ["03_分镜与镜头/"],
    showLockedShotReminder: true,
  },
  step4: {
    title: "第 4 步 · 关键帧提示词与出图准备",
    summary: "通过修改 03_分镜与镜头/ 对应镜头的关键帧段落优化图片提示词，再组装刷新第 4 步发片总单。",
    editableScope: [
      "03_分镜与镜头/ 对应镜头/分镜文档中的「本段关键帧」段落（作为关键帧提示词事实源）",
      "必要时同步完善 02_世界设定/<类别>/<对象名>/ 中的设定锚点描述",
    ],
    readonlyGuardrails: [
      `严禁直接编辑自动只读总单 ${STEP4_PROMPT_SHEET_REL_PATH}（由 content assemble 自动汇总）`,
      "严禁篡改 .cranefilm/shot-overrides.json；若镜头已在桌面端手工锁定关键帧提示词，请在修改摘要中明确说明由导演决定是否解锁重同步",
    ],
    taskGuidance: [
      "关键帧提示词保持纯视觉可拍事实，写清主体、构图、景别、光线与材质，避免导演解释性元语言。",
      "遵循当前项目关键帧模式（keyframe_mode）与默认生图模型参数要求，收编外部生图产物一律走 `media ingest`。",
      "若已接入 MCP，可调用 `lint_project_prompts({ step: 4 })`、`list_media_status` 与 `get_dreamina_status` 只读核查提示词规范、候选状态与即梦画布绑定。",
    ],
    annotationPathPrefixes: ["04_关键帧生成/", "03_分镜与镜头/"],
    showLockedShotReminder: true,
  },
  step5: {
    title: "第 5 步 · 视频提示词与镜头动态",
    summary: "通过修改 03_分镜与镜头/ 对应镜头的视频提示词段落优化运镜、动作与声画约束，再组装刷新第 5 步发片总单。",
    editableScope: [
      "03_分镜与镜头/ 对应镜头/分镜文档中的「视频提示词」与「自定义负面约束」段落",
    ],
    readonlyGuardrails: [
      `严禁直接编辑自动只读总单 ${STEP5_PROMPT_SHEET_REL_PATH}（由 content assemble 自动汇总）`,
      "严禁在视频提示词中混入 Midjourney 生图参数（如 --v 8.2、--ar、--style raw、--stylize）",
      "严禁篡改 .cranefilm/shot-overrides.json；如命中桌面端手工锁定镜头请保留锁定提示供导演核定",
    ],
    taskGuidance: [
      "确保视频提示词包含具体镜头动作、运镜节奏、环境声与单镜专属负面约束，严格遵守单镜头时长上限。",
      "外部下载的成片视频候选请通过 `media ingest` 或 `media mark-generated` 回写，不直接破坏素材记录结构。",
      "若已接入 MCP，可调用 `lint_project_prompts({ step: 5 })`、`list_media_status` 与 `get_dreamina_status` 只读核查槽位/方言提醒、视频候选与即梦画布绑定。",
    ],
    annotationPathPrefixes: ["05_视频生成/", "03_分镜与镜头/"],
    showLockedShotReminder: true,
  },
  step6: {
    title: "第 6 步 · 执行计划与后期交付",
    summary: "在 06_执行计划/ 中维护图片/视频执行计划与后期包装物料，并核对自动生成的剪映后期剪辑清单。",
    editableScope: [
      "06_执行计划/00_执行计划.md、01_图片执行计划.md、02_视频执行计划.md 及 06_执行计划/包装物料/",
    ],
    readonlyGuardrails: [
      "严禁手改自动生成汇总单 06_执行计划/03_剪映后期剪辑清单.md（该文件由 `content assemble` 自动生成，请勿直接手改）",
      "不得伪造未实际生成的媒体状态或篡改 素材记录/ 里的哈希与选用标记",
      "如涉及剪辑顺序表 00_粗剪顺序表.md，仅调整人工剪辑顺序列，结构同步交由 `roughcut plan` 刷新",
    ],
    taskGuidance: [
      "核对图片与视频执行计划的批次、优先级、依赖素材和转场衔接帧需求。",
      "如需调整剪映后期剪辑清单中的画面观看顺序、转场/黑场或镜头说明，请回到 03_分镜与镜头/ 修改对应镜头源文件后运行 `content assemble` 自动刷新 06_执行计划/03_剪映后期剪辑清单.md。",
      "字幕片名、花字、封面底图与片尾说明等后期包装物料统一归入 06_执行计划/包装物料/ 目录维护。",
    ],
    annotationPathPrefixes: ["06_执行计划/"],
    showLockedShotReminder: false,
  },
  step7: {
    title: "第 7 步 · 发布物料",
    summary: "在 07_发布物料/ 中编写多平台发布总表、标题、简介正文、话题标签与封面文案。",
    editableScope: [
      "07_发布物料/00_发布总表.md、01_标题.md、02_简介正文.md、03_话题标签.md、04_封面文案.md",
    ],
    readonlyGuardrails: [
      "严格保留 00_发布总表.md 的「## 一、平台清单与规格」与「## 四、发布前核对清单」结构",
      "01~04 四份物料须包含「## 来源亮点」、至少一个平台分节（抖音/快手、B站、小红书、视频号、YouTube）及「## 避免：」小节",
    ],
    taskGuidance: [
      "基于成片内容提炼差异化平台标题与封面钩子，避免与成片画面不符的夸大承诺。",
    ],
    annotationPathPrefixes: ["07_发布物料/"],
    showLockedShotReminder: false,
  },
  darkroom: {
    title: "暗房选片 · 素材复盘与精准改词",
    summary: "对照暗房选片结果定位画面/动态偏差，回到 03_分镜与镜头/ 或 02_世界设定/ 精准修订提示词。",
    editableScope: [
      "根据选片问题回到对应事实源修订：设定偏差改 02_世界设定/<类别>/<对象名>/00_<对象名>.md；画面与动态偏差改 03_分镜与镜头/ 对应镜头与分镜",
    ],
    readonlyGuardrails: [
      `严禁手改 4 份自动只读总单（${SETTING_OVERVIEW_REL_PATH}、${STEP4_PROMPT_SHEET_REL_PATH}、${STEP5_PROMPT_SHEET_REL_PATH}、${STEP6_EDL_REL_PATH}）`,
      "严禁直接修改 .cranefilm/shot-overrides.json 或手动篡改 素材记录/ 审核四态",
    ],
    taskGuidance: [
      "先查看当前镜头的关键帧/视频提示词与选片缺陷，精准定位需要微调的视觉事实或负面约束。",
      "若在外部工具新出了候选图或视频，使用 `cranefilm media ingest` 收编入库后再由导演在暗房审核选用。",
      "若已接入 MCP，可先调用 `list_media_status`、`get_dreamina_status` 与 `analyze_impact` 只读核对候选启用状态与改词影响面。",
    ],
    annotationPathPrefixes: ["03_分镜与镜头/", "04_关键帧生成/", "05_视频生成/"],
    showLockedShotReminder: true,
  },
  review: {
    title: "集中审核 · 按工单返修与重推",
    summary: "读取导演登记的待返修工单（ANN-xxx），逐条完成修订并通过 review push 闭环回推审核。",
    editableScope: [
      "按每条 ANN-xxx 工单指向的正式事实源路径精准修改（若工单指向总单问题，须修改上游事实源后重跑 content assemble）",
    ],
    readonlyGuardrails: [
      "优先读取 文档/智能体工作区/待返修批注.md 或调用 MCP `list_open_annotations` 核对完整工单原文",
      "严禁直接手改 .cranefilm/review-annotations.json 或 .cranefilm/review-queue/；工单消项必须通过 `review push --resolves <ANN-xxx>`（或 MCP `review_push`）完成",
      `严禁手改 4 份自动只读总单（${SETTING_OVERVIEW_REL_PATH}、${STEP4_PROMPT_SHEET_REL_PATH}、${STEP5_PROMPT_SHEET_REL_PATH}、${STEP6_EDL_REL_PATH}）`,
    ],
    taskGuidance: [
      "逐条对照每条未解决工单的修改指令，确认修改完整且未引入回归问题。",
      "推送审核批次时务必通过 `--resolves ANN-xxx`（或 MCP `review_push` 的 `resolves` 数组）声明本次已解决的工单编号。",
      "若已接入 MCP，可调用 `get_review_queue_status`、`check_project_freshness` 与 `lint_project_prompts` 只读核对队列与未推送改动摘要。",
    ],
    annotationPathPrefixes: [],
    showLockedShotReminder: true,
  },
};

function shotDirectoryNameOf(shot: ShotMaterial): string {
  const normalized = shot.summaryRelPath.replace(/\\/gu, "/");
  return path.posix.basename(path.posix.dirname(normalized));
}

function findShotInSnapshot(shots: readonly ShotMaterial[], rawShotId: string): ShotMaterial | null {
  const trimmed = rawShotId.trim();
  const lower = trimmed.toLowerCase();
  const numericMatch = trimmed.match(/^(?:shot-|镜头-)?(\d+)([a-z])?$/iu);
  const canonicalFromNum = numericMatch
    ? `shot-${numericMatch[1]!.padStart(3, "0")}${(numericMatch[2] ?? "").toLowerCase()}`
    : null;

  for (const shot of shots) {
    const dirName = shotDirectoryNameOf(shot);
    if (
      shot.shotId.toLowerCase() === lower
      || dirName.toLowerCase() === lower
      || (canonicalFromNum !== null && shot.shotId.toLowerCase() === canonicalFromNum)
    ) {
      return shot;
    }
  }
  return null;
}

interface SelectedAnnotationsResult {
  matched: ReviewAnnotationRecord[];
  fallback: ReviewAnnotationRecord[];
}

function selectRelevantAnnotations(
  annotations: readonly ReviewAnnotationRecord[],
  target: CollabHandoffTarget,
  descriptor: HandoffTargetDescriptor,
  anchorRelPath: string | null,
  anchorShot: ShotMaterial | null,
): SelectedAnnotationsResult {
  if (annotations.length === 0) return { matched: [], fallback: [] };
  const isGlobalTarget = target === "onboarding" || target === "overview" || target === "review";
  if (isGlobalTarget && anchorRelPath === null && anchorShot === null) {
    return { matched: [...annotations], fallback: [] };
  }
  const matched = annotations.filter((item) => {
    const norm = item.relPath.replace(/\\/gu, "/");
    if (anchorRelPath && norm.toLowerCase() === anchorRelPath.toLowerCase()) {
      return true;
    }
    if (anchorShot) {
      const shotDirName = shotDirectoryNameOf(anchorShot);
      const shotPaths = new Set([
        anchorShot.summaryRelPath.toLowerCase(),
        ...anchorShot.storyboards.map((sb) => sb.relPath.toLowerCase()),
      ]);
      if (shotPaths.has(norm.toLowerCase()) || (shotDirName.length > 0 && norm.includes(`/${shotDirName}/`))) {
        return true;
      }
    }
    if (!isGlobalTarget && descriptor.annotationPathPrefixes.some((prefix) => norm.startsWith(prefix))) {
      return true;
    }
    return false;
  });
  if (matched.length > 0) {
    return { matched, fallback: [] };
  }
  // 目标步骤/焦点暂无直接命中工单时，仅作全局兜底提醒，绝不自动拼入收尾 --resolves。
  return { matched: [], fallback: [...annotations] };
}

function formatLockedShotLine(item: LockedShotOverrideSummary): string {
  const parts: string[] = [];
  if (item.lockedKeyframeIds.length > 0) {
    parts.push(`关键帧已锁定（${item.lockedKeyframeIds.join("、")}）`);
  }
  if (item.videoPromptLocked) {
    parts.push("视频提示词已锁定");
  }
  return `- ${item.shotId}：${parts.join("；")}`;
}

/**
 * 严格只读零写入：按当前项目实时规格、工单与锁定状态生成指定步骤/场景的外部 AI 交接提示词。
 */
export async function buildStepHandoffPrompt(
  session: ProjectSession,
  input: BuildStepHandoffInput,
): Promise<StructuredToolResult<CollabHandoffPromptView>> {
  const source = session.dataSource;
  if (source === null) {
    return notOpenError();
  }
  if (!COLLAB_HANDOFF_TARGETS.includes(input.target)) {
    return {
      ok: false,
      error: {
        code: "invalid-input",
        message: `不支持的交接目标 target：${String(input.target)}`,
      },
    };
  }

  const projectRoot = source.snapshot.projectRoot;
  const canonicalRoot = await realpath(projectRoot).catch(() => path.resolve(projectRoot));

  let anchorShot: ShotMaterial | null = null;
  if (input.shotId !== undefined) {
    const trimmedShotId = input.shotId.trim();
    if (!SAFE_SHOT_ID_PATTERN.test(trimmedShotId) || trimmedShotId.includes("..")) {
      return {
        ok: false,
        error: {
          code: "invalid-input",
          message: `shotId 格式不合法：${input.shotId}`,
        },
      };
    }
    anchorShot = findShotInSnapshot(source.snapshot.shots, trimmedShotId);
    if (anchorShot === null) {
      return {
        ok: false,
        error: {
          code: "invalid-input",
          message: `当前项目中未找到指定镜头：${trimmedShotId}`,
        },
      };
    }
  }

  let anchorRelPath: string | null = null;
  if (input.relPath !== undefined) {
    if (input.relPath.length > MAX_HANDOFF_REL_PATH_LENGTH) {
      return {
        ok: false,
        error: {
          code: "invalid-input",
          message: `relPath 长度超出上限（最多 ${MAX_HANDOFF_REL_PATH_LENGTH} 个字符）。`,
        },
      };
    }
    if (FORBIDDEN_REL_PATH_CONTROL_RE.test(input.relPath) || input.relPath.includes("`")) {
      return {
        ok: false,
        error: {
          code: "invalid-input",
          message: "relPath 包含非法控制字符或反引号。",
        },
      };
    }
    const safePath = await safeResolveProjectPath(canonicalRoot, input.relPath);
    if (!safePath.ok) {
      return {
        ok: false,
        error: {
          code: "invalid-input",
          message: `relPath 校验未通过：${safePath.reason}`,
        },
      };
    }
    if (isForbiddenHandoffRelPath(safePath.relPosixPath)) {
      return {
        ok: false,
        error: {
          code: "invalid-input",
          message: `禁止将工具内部状态或运行镜像路径作为交接目标：${safePath.relPosixPath}`,
        },
      };
    }

    const relSegments = safePath.relPosixPath.split("/").filter(Boolean);
    let cursor = path.resolve(projectRoot);
    let deepestExisting = cursor;
    for (const segment of relSegments) {
      cursor = path.join(cursor, segment);
      const segStat = await lstat(cursor).catch((error: unknown) => {
        if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
          return null;
        }
        throw error;
      });
      if (segStat === null) {
        break;
      }
      if (segStat.isSymbolicLink()) {
        return {
          ok: false,
          error: {
            code: "invalid-input",
            message: `禁止将符号链接路径作为交接目标：${safePath.relPosixPath}`,
          },
        };
      }
      deepestExisting = cursor;
    }

    if (existsSync(projectRoot)) {
      const realRoot = await realpath(projectRoot);
      const realDeepest = await realpath(deepestExisting);
      const realRel = path.relative(realRoot, realDeepest).split(path.sep).join("/");
      if (
        realRel === ".."
        || realRel.startsWith("../")
        || path.isAbsolute(realRel)
        || (realRel.length > 0 && isForbiddenHandoffRelPath(realRel))
      ) {
        return {
          ok: false,
          error: {
            code: "invalid-input",
            message: `禁止将工具内部或越界路径作为交接目标：${safePath.relPosixPath}`,
          },
        };
      }
    }

    anchorRelPath = safePath.relPosixPath;
  }

  try {
    const [configResult, annotationsResult, baselineState, overrides] = await Promise.all([
      readProjectConfig(canonicalRoot),
      listReviewAnnotations(canonicalRoot, { includeResolved: false }),
      probeBaselineState(canonicalRoot),
      readShotOverridesForAssemble(canonicalRoot).catch(() => null),
    ]);

    const spec = buildProjectSpecSummary(projectRoot, source.snapshot.projectName, configResult.config);
    const descriptor = HANDOFF_TARGET_DESCRIPTORS[input.target];
    const openAnnotations = annotationsResult.ok ? annotationsResult.annotations : [];
    const { matched: matchedAnnotations, fallback: fallbackAnnotations } = selectRelevantAnnotations(
      openAnnotations,
      input.target,
      descriptor,
      anchorRelPath,
      anchorShot,
    );
    const matchedAnnotationIds = [...new Set(matchedAnnotations.map((item) => item.id))];
    const fallbackAnnotationIds = [...new Set(fallbackAnnotations.map((item) => item.id))];
    const openAnnotationIds = [...new Set([...matchedAnnotationIds, ...fallbackAnnotationIds])];

    const allLocked = collectLockedPromptOverrides(overrides);
    const relevantLocked = anchorShot
      ? allLocked.filter((item) => item.shotId.toLowerCase() === anchorShot!.shotId.toLowerCase())
      : allLocked;
    const lockedToReport = descriptor.showLockedShotReminder ? relevantLocked : [];
    const lockedShotIds = lockedToReport.map((item) => item.shotId);
    const baselineCorrupt = baselineState.baselineCorrupt;
    const baselineMissing = !baselineCorrupt && baselineState.baselineStatus === "missing";

    const workflowProfileLabel = spec.workflowProfile === "agile" ? "敏捷模式（agile）" : "标准模式（standard）";
    const keyframeModeLabel =
      spec.keyframeMode === "skip"
        ? "跳过关键帧（skip）"
        : spec.keyframeMode === "on_demand"
          ? "按需关键帧（on_demand）"
          : "全量关键帧（all）";
    const quotedRoot = quoteShellToken(spec.projectRoot);
    const resolvesFlag =
      matchedAnnotationIds.length > 0 ? ` --resolves ${matchedAnnotationIds.join(",")}` : "";
    const mcpResolvesNote =
      matchedAnnotationIds.length > 0
        ? ` 并传入 \`resolves: ${JSON.stringify(matchedAnnotationIds)}\``
        : fallbackAnnotationIds.length > 0
          ? "；若顺带解决了上方全局提醒工单，再按需补充 `--resolves <ANN-xxx>`（仅携带本轮实际解决的编号）"
          : "";

    const lines: string[] = [
      `# 外部 AI 协作交接指令｜${descriptor.title}`,
      "",
      "## 一、当前项目信息与规格",
      `- 项目名称：${spec.projectName}`,
      `- 项目根目录：${toSafeInlineCode(spec.projectRoot)}`,
      `- 主协作 IDE：\`${spec.primaryIde}\``,
      `- 流程模式：${workflowProfileLabel}｜前期研究：${spec.researchStepEnabled ? "已开启（Step 0–7）" : "关闭（Step 1–7）"}`,
      `- 关键帧模式：${keyframeModeLabel}`,
      `- 画幅与帧率：${spec.aspectRatio} @ ${spec.fps} fps`,
      `- 默认模型：生图 \`${spec.imageModel}\`｜生视频 \`${spec.videoModel}\`｜单镜时长上限 ${spec.maxShotSeconds} 秒`,
      "",
      "## 二、本轮聚焦范围与目标文件",
      `- 当前场景：${descriptor.title}（${descriptor.summary}）`,
    ];

    if (anchorShot) {
      const shotTitle = anchorShot.displayName?.trim() || anchorShot.shotId;
      lines.push(
        `- 指定焦点镜头：${toSafeInlineCode(anchorShot.shotId)}（${shotTitle}，汇总文件：${toSafeInlineCode(anchorShot.summaryRelPath)}）`,
      );
      if (anchorShot.storyboards.length > 0) {
        lines.push(
          `- 该镜头分镜源文件：${anchorShot.storyboards.map((sb) => toSafeInlineCode(sb.relPath)).join("、")}`,
        );
      }
    }
    if (anchorRelPath) {
      lines.push(`- 指定焦点文件：${toSafeInlineCode(anchorRelPath)}`);
    }

    lines.push("- 允许编辑范围：");
    for (const item of descriptor.editableScope) {
      lines.push(`  - ${item}`);
    }
    lines.push("- 只读与安全红线：");
    for (const item of descriptor.readonlyGuardrails) {
      lines.push(`  - ${item}`);
    }
    lines.push("- 执行要点：");
    for (const item of descriptor.taskGuidance) {
      lines.push(`  - ${item}`);
    }

    if (matchedAnnotations.length > 0) {
      lines.push("");
      lines.push(`## 三、待返修工单提醒（本步骤/焦点命中 ${matchedAnnotations.length} 条开放工单）`);
      lines.push(
        "以下为命中当前步骤/焦点范围的未解决返修意见（同步位于 `文档/智能体工作区/待返修批注.md`），修改完成后请在推送时通过 `--resolves` 消项（仅携带本轮实际解决的编号）：",
      );
      for (const ann of matchedAnnotations) {
        const targetText = ann.fieldLabel ? `${ann.relPath}（${ann.fieldLabel}）` : ann.relPath;
        const summaryText = ann.instruction.replace(/[\r\n]+/gu, " ").trim();
        lines.push(`- [${ann.id}] ${toSafeInlineCode(targetText)}：${summaryText}`);
      }
    } else if (fallbackAnnotations.length > 0) {
      lines.push("");
      lines.push(`## 三、项目其余待返修工单提醒（全局兜底共 ${fallbackAnnotations.length} 条开放工单）`);
      lines.push(
        "当前步骤/焦点暂无直接命中的返修工单；以下为项目其他步骤尚待处理的全局开放工单（同步位于 `文档/智能体工作区/待返修批注.md`），仅供知悉与联动核对——默认不自动拼入收尾 `--resolves`，如本轮顺带修订请**仅携带本轮实际解决的编号**：",
      );
      for (const ann of fallbackAnnotations) {
        const targetText = ann.fieldLabel ? `${ann.relPath}（${ann.fieldLabel}）` : ann.relPath;
        const summaryText = ann.instruction.replace(/[\r\n]+/gu, " ").trim();
        lines.push(`- [${ann.id}] ${toSafeInlineCode(targetText)}：${summaryText}`);
      }
    }

    if (lockedToReport.length > 0) {
      lines.push("");
      lines.push(`## 桌面端手工锁定镜头提醒（共 ${lockedToReport.length} 个镜头）`);
      lines.push(
        "以下镜头在桌面端启用了提示词手工锁定，**严禁篡改 `.cranefilm/shot-overrides.json`**；改动上游 `03_分镜与镜头/` 不会自动覆盖锁定文案，如确需变更请在推送摘要里告知导演在桌面端决定是否解锁：",
      );
      for (const locked of lockedToReport) {
        lines.push(formatLockedShotLine(locked));
      }
    }

    if (baselineCorrupt) {
      lines.push("");
      lines.push("## 重要告警：审阅基线文件已损坏");
      lines.push(
        `检测到 \`.cranefilm/review-baseline/manifest.json\` 读取或校验失败（已损坏，并非未初始化${baselineState.baselineError ? `：${baselineState.baselineError}` : ""}）。**动手改稿前**请勿静默覆盖，先与导演确认并备份现有 \`.cranefilm/review-baseline/\`，核对无待审改动后再执行 \`cranefilm review baseline-init --project ${quotedRoot} --force\` 重建审阅基线。`,
      );
    } else if (baselineMissing) {
      lines.push("");
      lines.push("## 重要前提：先初始化审阅基线");
      lines.push(
        `当前项目尚未建立 \`.cranefilm/review-baseline/\` 审阅基线。**动手改稿前**请先执行：\`cranefilm review baseline-init --project ${quotedRoot}\`，以便桌面端集中审核准确对比你的全部改稿。`,
      );
    }

    lines.push("");
    lines.push("## 外部参考资料与改稿收尾要求");
    lines.push(
      "- 外部参考资料规则：凡采纳外部参考资料（参考图、视频、文案或研究资料），必须先复制或通过 `cranefilm media ingest` / `research ingest` 收编进本项目对应目录，**绝不在正文写入本机绝对路径**（一律使用项目内相对链接）。",
    );
    lines.push("- 改稿完成后，请严格按顺序执行以下三步收尾：");
    lines.push(`  1. 刷新自动总表与发片总单：\`cranefilm content assemble --project ${quotedRoot}\``);
    lines.push(`  2. 校验结构与规则合同：\`cranefilm verify --project ${quotedRoot} --ide ${spec.primaryIde}\``);
    lines.push(
      `  3. 推送集中审核批次：\`cranefilm review push --project ${quotedRoot} --title "<简短标题>" --summary "<改稿摘要>"${resolvesFlag}\`（如已接入 MCP，可直接调用工具 \`review_push\`${mcpResolvesNote}）`,
    );

    return {
      ok: true,
      data: {
        target: input.target,
        title: descriptor.title,
        summary: descriptor.summary,
        promptText: lines.join("\n"),
        openAnnotationIds,
        lockedShotIds,
        baselineMissing,
        ...(baselineCorrupt ? { baselineCorrupt: true } : {}),
      },
    };
  } catch (error: unknown) {
    return {
      ok: false,
      error: {
        code: "collab-handoff-failed",
        message: error instanceof Error ? error.message : String(error),
      },
    };
  }
}
