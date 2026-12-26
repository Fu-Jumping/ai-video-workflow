#!/usr/bin/env node
import { confirm, input, select } from "@inquirer/prompts";
import { Command, CommanderError } from "commander";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_PACK,
  DEFAULT_VIDEO_PLATFORM,
  PLATFORM_DISPLAY_NAMES,
  SUPPORTED_IDES,
  SUPPORTED_KEYFRAME_MODES,
  SUPPORTED_PLATFORMS,
  SUPPORTED_WORKFLOW_PROFILES
} from "./lib/constants.js";
import {
  addDeviation,
  readDeviations,
  removeDeviation,
  removeShotMode,
  renderDeviations,
  setShotMode,
  setWorkflowMode,
  WORKFLOW_MODES
} from "./lib/deviations.js";
import type { KeyframeMode, PromptLintRuleId, VerificationIssue, WorkflowMode, WorkflowProfile } from "./lib/types.js";
import {
  buildDoctorReport,
  checkProjectFreshness,
  DEFAULT_FRESHNESS_THRESHOLD_SECONDS,
  diagnoseProject,
  explainIssue,
  renderFreshnessReport
} from "./lib/doctor.js";
import { analyzeImpact, analyzeImageNodeImpact, renderImpactResult } from "./lib/impact.js";
import { createProject, renderInitNextSteps } from "./lib/init.js";
import { CliUserError, isCliUserError, isNonInteractiveRuntime, runCliAction, runCliPrompt } from "./lib/cli-errors.js";
import { PROMPT_LINT_RULE_SET, PROMPT_LINT_SUGGESTIONS } from "./lib/prompt-linter.js";
import { validateSafeDirectoryName } from "./lib/name-validation.js";
import { parseIde, parsePlatform, parseStartFrom } from "./lib/cli-options.js";
import {
  cleanInProjectObsidianView,
  parseCleanViewFilter,
  rebuildInProjectObsidianView,
  renderCleanViewSummary,
  renderRebuildViewSummary
} from "./lib/maintenance.js";
import { buildMcpContext } from "./lib/mcp/context.js";
import { assertMcpProjectRoot, startMcpServer } from "./lib/mcp/server.js";
import { createPackScaffold, assertCanCreatePackScaffold } from "./lib/new-pack.js";
import { exportObsidianVault } from "./lib/obsidian/export.js";
import type { ObsidianExportOperationStatus } from "./lib/obsidian/types.js";
import { verifyObsidianVault } from "./lib/obsidian/verify.js";
import { resolveRepoRoot } from "./lib/paths.js";
import { readProjectConfig } from "./lib/project-config.js";
import {
  ingestResearchInbox,
  ingestResearchSource,
  parseResearchPlatform,
  parseResearchRuntime,
  renderResearchInboxSummary,
  renderResearchIngestSummary
} from "./lib/research.js";
import {
  importProjectReference,
  listProjectReferences,
  normalizeReferenceTags,
  renderRefIngestSummary,
  renderRefListSummary,
  type SharedReferenceKind
} from "./lib/references-library.js";
import { syncProject } from "./lib/sync.js";
import { verifyProject } from "./lib/verify.js";
import { assertExistingNonSymlinkDirectory, assertNonSymlinkDirectoryIfExists } from "./lib/fs-utils.js";
import { assertCanInitializeProject, assertExistingDirectory } from "./lib/project-root.js";
import { assertSingleObsidianTarget, resolveInProjectObsidianView } from "./lib/view-layer.js";
import { registerLibTvCommands } from "./lib/libtv/register.js";
import {
  backupIssueKindLabels,
  createMediaBackup,
  inspectProjectReferences,
  restoreMediaBackup,
  verifyBackup
} from "./lib/media-backup.js";
import {
  listMediaRecords,
  markShotVideoProgress,
  renderMediaOverview,
  type ShotVideoProgressStatus
} from "./lib/media-records.js";
import {
  bindDreaminaCanvas,
  computeSafeLocalFileSha256,
  DREAMINA_BINDINGS_REL_PATH,
  normalizeDreaminaSha256,
  readDreaminaBindingsReadOnly,
  unbindDreaminaCanvas,
  upsertDreaminaReference
} from "./lib/dreamina-bindings.js";
import {
  importBatchMediaFiles,
  ingestMediaFiles,
  renderBatchImportSummary,
  renderMediaIngestSummary,
  type BatchMediaCategoryOption
} from "./lib/media-ingest.js";
import { pruneMediaFiles, renderMediaPruneSummary } from "./lib/media-prune.js";
import { assembleContentTree, checkContentConsistency, renderAssembleSummary } from "./lib/content-assemble.js";
import { withProjectFileLock } from "./lib/project-file-lock.js";
import { initReviewBaseline, listReviewAnnotations, pushReviewBatch } from "./lib/review-queue.js";
import { checkRoughCutPlan, exportMediaPack, refreshRoughCutPlan, renderRoughCutSummary } from "./lib/roughcut.js";
import {
  defaultJianyingIndexFilePath,
  discoverJianyingDir,
  draftsRootFromIndex,
  generateJianyingDraft,
  renderJianyingDraftSummary
} from "./lib/jianying-draft.js";

const moduleDir = path.dirname(fileURLToPath(import.meta.url));

async function readProjectPack(projectRoot: string): Promise<string> {
  const { config } = await readProjectConfig(projectRoot);
  return config?.pack ?? DEFAULT_PACK;
}

const program = new Command();
program.name("cranefilm").description("AI video workflow CLI");
program.version("0.1.0", "-V, --version", "显示版本号");
program.option("--debug", "Print internal stack traces for CLI errors", false);
program.option("--non-interactive", "Disable interactive prompts for scripted/AI agent runs", false);
program.option("--json", "Output structured JSON when supported (and structured JSON errors on failure)", false);
registerLibTvCommands(program);

function readGlobalOption(command: Command | undefined, key: string): unknown {
  let current: Command | null | undefined = command ?? program;
  let fallback: unknown = undefined;
  while (current) {
    const opts = current.opts() as Record<string, unknown>;
    const value = opts[key];
    if (value !== undefined && value !== false && !(Array.isArray(value) && value.length === 0)) {
      return value;
    }
    if (fallback === undefined && value !== undefined) {
      fallback = value;
    }
    current = current.parent;
  }
  return fallback;
}

function isDebugEnabled(command?: Command): boolean {
  return readGlobalOption(command, "debug") === true;
}

function isJsonEnabled(command?: Command): boolean {
  return readGlobalOption(command, "json") === true;
}

function isNonInteractiveEnabled(command?: Command): boolean {
  return readGlobalOption(command, "nonInteractive") === true;
}

function cliActionOptions(command?: Command): { debug: () => boolean; json: () => boolean } {
  return {
    debug: () => isDebugEnabled(command),
    json: () => isJsonEnabled(command)
  };
}

const INIT_PROMPT_CANCELLED_MESSAGE =
  "Interactive prompt was cancelled or is unavailable without a TTY. Re-run init with --name, --ide, --image, and --video to skip prompts.";

const obsidianOperationStatuses: ObsidianExportOperationStatus[] = [
  "created",
  "updated",
  "unchanged",
  "skipped-user-modified",
  "skipped-user-config-existing",
  "orphaned-generated"
];

function formatObsidianExportSummary(result: Awaited<ReturnType<typeof exportObsidianVault>>): string {
  const lines = ["Obsidian export operations:"];
  for (const status of obsidianOperationStatuses) {
    const matching = result.operations.filter((operation) => operation.status === status);
    lines.push(`- ${status}: ${matching.length}`);
    for (const operation of matching.slice(0, 5)) {
      lines.push(`  - ${operation.vaultPath}${operation.reason ? ` (${operation.reason})` : ""}`);
    }
    if (matching.length > 5) {
      lines.push(`  - ... ${matching.length - 5} more`);
    }
  }
  return lines.join("\n");
}

function collectRepeatedOption(value: string, previous: string[] | undefined): string[] {
  return [...(previous ?? []), value];
}

function parsePositiveInteger(value: string | undefined, label: string, defaultValue: number): number {
  if (value === undefined) {
    return defaultValue;
  }
  if (!/^\d+$/.test(value)) {
    throw new CliUserError(`Invalid ${label}: ${value}. Expected a positive integer.`);
  }
  const parsed = Number.parseInt(value, 10);
  if (parsed <= 0) {
    throw new CliUserError(`Invalid ${label}: ${value}. Expected a positive integer.`);
  }
  return parsed;
}

function parseNonNegativeInteger(value: string | undefined, label: string, defaultValue: number): number {
  if (value === undefined) {
    return defaultValue;
  }
  if (!/^\d+$/.test(value)) {
    throw new CliUserError(`Invalid ${label}: ${value}. Expected a non-negative integer.`);
  }
  const parsed = Number.parseInt(value, 10);
  if (parsed < 0) {
    throw new CliUserError(`Invalid ${label}: ${value}. Expected a non-negative integer.`);
  }
  return parsed;
}

function parseWorkflowMode(value: string | undefined): WorkflowMode | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!WORKFLOW_MODES.includes(value as WorkflowMode)) {
    throw new CliUserError(`Invalid workflow mode: ${value}. Expected one of: ${WORKFLOW_MODES.join(", ")}`);
  }
  return value as WorkflowMode;
}

const SUPPORTED_BATCH_MEDIA_CATEGORIES: readonly BatchMediaCategoryOption[] = [
  "auto",
  "character",
  "scene",
  "prop",
  "style",
  "transition"
];
const SUPPORTED_SHOT_VIDEO_STATUSES: readonly ShotVideoProgressStatus[] = ["passed", "generated", "failed"];
const ASPECT_RATIO_PATTERN = /^(\d+(?:\.\d+)?):(\d+(?:\.\d+)?)$/u;

function parseWorkflowProfileOption(value: string | undefined): WorkflowProfile | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!(SUPPORTED_WORKFLOW_PROFILES as readonly string[]).includes(value)) {
    throw new CliUserError(`Invalid profile: ${value}. Expected one of: ${SUPPORTED_WORKFLOW_PROFILES.join(", ")}.`);
  }
  return value as WorkflowProfile;
}

function parseKeyframeModeOption(value: string | undefined): KeyframeMode | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!(SUPPORTED_KEYFRAME_MODES as readonly string[]).includes(value)) {
    throw new CliUserError(`Invalid keyframe-mode: ${value}. Expected one of: ${SUPPORTED_KEYFRAME_MODES.join(", ")}.`);
  }
  return value as KeyframeMode;
}

function parseAspectRatioOption(value: string | undefined): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  const trimmed = value.trim();
  const match = trimmed.match(ASPECT_RATIO_PATTERN);
  if (!match) {
    throw new CliUserError(`Invalid aspect-ratio: ${value}. Expected a ratio such as 16:9 or 21:9.`);
  }
  const width = Number(match[1]);
  const height = Number(match[2]);
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    throw new CliUserError(`Invalid aspect-ratio: ${value}. Both width and height must be positive numbers.`);
  }
  return trimmed;
}

function parseBatchMediaCategory(value: string | undefined): BatchMediaCategoryOption {
  const normalized = value ?? "auto";
  if (!(SUPPORTED_BATCH_MEDIA_CATEGORIES as readonly string[]).includes(normalized)) {
    throw new CliUserError(
      `Invalid category: ${normalized}. Expected one of: ${SUPPORTED_BATCH_MEDIA_CATEGORIES.join(", ")}.`
    );
  }
  return normalized as BatchMediaCategoryOption;
}

function parseShotVideoStatus(value: string | undefined): ShotVideoProgressStatus {
  const normalized = value ?? "passed";
  if (!(SUPPORTED_SHOT_VIDEO_STATUSES as readonly string[]).includes(normalized)) {
    throw new CliUserError(
      `Invalid status: ${normalized}. Expected one of: ${SUPPORTED_SHOT_VIDEO_STATUSES.join(", ")}.`
    );
  }
  return normalized as ShotVideoProgressStatus;
}

function parseNonNegativeNumber(value: string | undefined, label: string): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  const trimmed = value.trim();
  if (!/^\d+(?:\.\d+)?$/u.test(trimmed)) {
    throw new CliUserError(`Invalid ${label}: ${value}. Expected a non-negative number.`);
  }
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new CliUserError(`Invalid ${label}: ${value}. Expected a non-negative number.`);
  }
  return parsed;
}

function parseOptionalPositiveVersion(value: string | undefined): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  const trimmed = value.trim();
  if (!/^\d+$/u.test(trimmed)) {
    throw new CliUserError(`Invalid version: ${value}. Expected an integer >= 1.`);
  }
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new CliUserError(`Invalid version: ${value}. Expected an integer >= 1.`);
  }
  return parsed;
}

function printVerificationWarnings(warnings: readonly VerificationIssue[]): void {
  if (warnings.length === 0) {
    return;
  }
  console.log(`Warnings (${warnings.length}, non-blocking):`);
  const promptLintWarnings = warnings.filter((warning) => PROMPT_LINT_RULE_SET.has(warning.code));
  const otherWarnings = warnings.filter((warning) => !PROMPT_LINT_RULE_SET.has(warning.code));

  for (const warning of otherWarnings) {
    console.log(`- ${warning.code}: ${warning.message}${warning.path ? ` (${warning.path})` : ""}`);
  }

  if (promptLintWarnings.length > 0) {
    const grouped = new Map<string, VerificationIssue[]>();
    for (const warning of promptLintWarnings) {
      const bucket = grouped.get(warning.code);
      if (bucket) {
        bucket.push(warning);
      } else {
        grouped.set(warning.code, [warning]);
      }
    }
    console.log(`Prompt Linter summary (${promptLintWarnings.length} warnings across ${grouped.size} rules):`);
    for (const [ruleId, items] of grouped.entries()) {
      const suggestion = PROMPT_LINT_SUGGESTIONS[ruleId as PromptLintRuleId];
      console.log(`- [${ruleId}] (${items.length})${suggestion ? ` 建议：${suggestion}` : ""}`);
      for (const item of items) {
        console.log(`  - ${item.path ? `${item.path}: ` : ""}${item.message}`);
      }
    }
  }
}

program
  .command("init")
  .description("Create a project with the official AI video workflow starter")
  .option("--name <name>", "Project directory name")
  .option("--ide <ide>", "AI IDE target")
  .option("--image <platform>", "Default image platform")
  .option("--video <platform>", "Default video platform")
  .option("--pack <pack>", "Workflow pack name under packs/ (default: official-ai-video)", DEFAULT_PACK)
  .option("--start-from <mode>", "Workflow start mode: research or script")
  .option("--profile <profile>", "Workflow profile: standard or agile")
  .option("--keyframe-mode <mode>", "Keyframe mode: all, on_demand, or skip")
  .option("--aspect-ratio <ratio>", "Default project aspect ratio, e.g. 16:9 or 21:9")
  .option("--force", "Explicitly allow initializing into an existing non-empty or .git directory", false)
  .option("--json", "Output initialization result as JSON", false)
  .action((options, command) => runCliAction(async () => {
    const jsonMode = isJsonEnabled(command);
    const parsedIde = parseIde(options.ide);
    const parsedImagePlatform = parsePlatform(options.image, "image platform");
    const parsedVideoPlatform = parsePlatform(options.video, "video platform");
    const parsedStartFrom = parseStartFrom(options.startFrom);
    const parsedProfile = parseWorkflowProfileOption(options.profile);
    const parsedKeyframeMode = parseKeyframeModeOption(options.keyframeMode);
    const parsedAspectRatio = parseAspectRatioOption(options.aspectRatio);
    const nonInteractive = isNonInteractiveEnabled(command) || isJsonEnabled(command);

    // Static target checks run before any interactive prompt so scripted runs
    // fail fast with a single readable error instead of entering prompts first.
    const targetRoot = process.cwd();
    const projectName = options.name
      ?? (await runCliPrompt(() => input({ message: "Project directory name", default: "my-ai-video-project" }), INIT_PROMPT_CANCELLED_MESSAGE, { nonInteractive }));
    await assertCanInitializeProject(targetRoot, validateSafeDirectoryName(projectName, "Project name"), options.force === true);

    const ide =
      parsedIde ??
      (await runCliPrompt(
        () => select({
          message: "Choose an AI IDE",
          choices: SUPPORTED_IDES.map((value) => ({ name: value, value }))
        }),
        INIT_PROMPT_CANCELLED_MESSAGE,
        { nonInteractive }
      ));
    const imagePlatform =
      parsedImagePlatform ??
      (await runCliPrompt(
        () => select({
          message: "Choose the default image platform",
          choices: SUPPORTED_PLATFORMS.map((value) => ({ name: PLATFORM_DISPLAY_NAMES[value] ?? value, value }))
        }),
        INIT_PROMPT_CANCELLED_MESSAGE,
        { nonInteractive }
      ));
    const videoPlatform =
      parsedVideoPlatform ??
      (await runCliPrompt(
        () => select({
          message: "Choose the default video platform",
          choices: SUPPORTED_PLATFORMS.map((value) => ({ name: PLATFORM_DISPLAY_NAMES[value] ?? value, value })),
          default: DEFAULT_VIDEO_PLATFORM
        }),
        INIT_PROMPT_CANCELLED_MESSAGE,
        { nonInteractive }
      ));
    const startFrom = parsedStartFrom ?? "research";
    const projectRoot = await createProject({
      targetRoot,
      projectName,
      pack: options.pack,
      ide,
      imagePlatform,
      videoPlatform,
      startFrom,
      ...(parsedProfile ? { profile: parsedProfile } : {}),
      ...(parsedKeyframeMode ? { keyframeMode: parsedKeyframeMode } : {}),
      ...(parsedAspectRatio ? { aspectRatio: parsedAspectRatio } : {}),
      force: options.force === true
    });
    if (jsonMode) {
      console.log(
        JSON.stringify(
          {
            ok: true,
            projectName,
            projectRoot,
            pack: options.pack,
            ide,
            imagePlatform,
            videoPlatform,
            startFrom
          },
          null,
          2
        )
      );
      return;
    }
    console.log(renderInitNextSteps({ projectName, projectRoot, ide, startFrom }));
  }, cliActionOptions(command)));

program
  .command("sync")
  .description("Sync pack runtime files into a project")
  .requiredOption("--project <path>")
  .requiredOption("--ide <ide>")
  .option("--json", "Output sync result as JSON", false)
  .action((options, command) => runCliAction(async () => {
    const jsonMode = isJsonEnabled(command);
    const ide = parseIde(options.ide);
    if (!ide) {
      throw new CliUserError("Missing --ide");
    }
    const projectRoot = path.resolve(options.project);
    await assertExistingNonSymlinkDirectory(projectRoot, "Project root");
    const syncResult = await withProjectFileLock(projectRoot, "project-write", async () =>
      syncProject({
        repoRoot: resolveRepoRoot(moduleDir),
        projectRoot,
        pack: await readProjectPack(projectRoot),
        ide
      })
    );
    if (jsonMode) {
      console.log(
        JSON.stringify(
          {
            ok: true,
            projectRoot,
            ide,
            skippedCustomHostPointers: syncResult.skippedCustomHostPointers
          },
          null,
          2
        )
      );
      return;
    }
    if (syncResult.skippedCustomHostPointers.length > 0) {
      console.log(`已保留用户自定义宿主文件（未覆盖）：${syncResult.skippedCustomHostPointers.join("、")}`);
    }
    console.log("Sync complete");
  }, cliActionOptions(command)));

program
  .command("verify")
  .description("Verify project structure and workflow contracts")
  .requiredOption("--project <path>")
  .requiredOption("--ide <ide>")
  .option("--step <n>", "Verify only completed steps up to N (0-7); skips checks that require artifacts from later steps")
  .option("--strict", "Ignore registered deviations in deviations.yaml and report all matching issues", false)
  .option("--interactive", "Interactively prompt to register each verification failure as an accepted deviation", false)
  .option("--json", "Output verification result as JSON", false)
  .action((options, command) => runCliAction(async () => {
    const jsonMode = isJsonEnabled(command);
    if (options.interactive === true && (options.strict === true || jsonMode)) {
      throw new CliUserError("Cannot combine --interactive with --strict or --json.");
    }
    const ide = parseIde(options.ide);
    if (!ide) {
      throw new CliUserError("Missing --ide");
    }
    let step: number | undefined;
    if (options.step !== undefined) {
      const parsed = Number.parseInt(options.step, 10);
      if (!/^\d+$/.test(options.step) || parsed < 0 || parsed > 7) {
        throw new CliUserError(`Invalid --step: ${options.step}. Expected 0-7.`);
      }
      step = parsed;
    }
    const projectRoot = path.resolve(options.project);
    const { config } = await readProjectConfig(projectRoot);
    const pack = config?.pack ?? DEFAULT_PACK;
    let result = await verifyProject({
      projectRoot,
      ide,
      pack,
      step,
      strict: options.strict === true
    });
    const allowInteractiveDeviation =
      options.interactive === true &&
      options.strict !== true &&
      !jsonMode &&
      !isNonInteractiveRuntime(isNonInteractiveEnabled(command));
    if (!result.ok && allowInteractiveDeviation) {
      const toAdd: Array<{ rule: string; scope?: string }> = [];
      for (const issue of result.issues) {
        const answer = await runCliPrompt(
          () => confirm({
            message: `将以下问题登记为已接受偏离？\n  ${issue.code}: ${issue.message}${issue.path ? ` (${issue.path})` : ""}`,
            default: false
          }),
          "交互提示已取消，未登记新的已接受偏离。"
        );
        if (answer) {
          toAdd.push({ rule: issue.code, scope: issue.path });
        }
      }
      if (toAdd.length > 0) {
        await assertExistingNonSymlinkDirectory(projectRoot, "Project root");
        await withProjectFileLock(projectRoot, "project-write", async () => {
          for (const entry of toAdd) {
            try {
              await addDeviation(projectRoot, {
                rule: entry.rule,
                scope: entry.scope,
                reason: "interactively accepted",
                confirmed_by: "user"
              });
            } catch (error) {
              if (isCliUserError(error) && error.code === "deviation-already-exists") {
                continue;
              }
              const detail = error instanceof Error ? error.message : String(error);
              console.error(`Warning: failed to save deviation for ${entry.rule}: ${detail}`);
            }
          }
        });
        result = await verifyProject({
          projectRoot,
          ide,
          pack,
          step,
          strict: false
        });
      }
    }
    if (jsonMode) {
      const explainOptions = {
        defaultVideoPlatform: config?.platforms.video.default,
        defaultVideoModel: config?.platforms.video.model
      };
      const payload = {
        ...result,
        issues: result.issues.map((issue) => ({
          ...issue,
          ...explainIssue(issue, explainOptions)
        }))
      };
      console.log(JSON.stringify(payload, null, 2));
      if (!result.ok) {
        process.exitCode = 1;
      }
      return;
    }
    if (result.acceptedDeviations?.length) {
      console.log(`Accepted deviations (${result.acceptedDeviations.length}):`);
      for (const issue of result.acceptedDeviations) {
        console.log(`- ${issue.code}: ${issue.message}${issue.path ? ` (${issue.path})` : ""}`);
      }
    }
    if (!result.ok) {
      for (const issue of result.issues) {
        console.error(`- ${issue.code}: ${issue.message}${issue.path ? ` (${issue.path})` : ""}`);
      }
      if (result.warnings?.length) {
        printVerificationWarnings(result.warnings);
      }
      if (!allowInteractiveDeviation) {
        console.error(
          `Hint: Run doctor --project ${projectRoot} --ide ${ide} to diagnose these issues, or register an accepted deviation with deviation add --rule <code>.`
        );
      }
      process.exitCode = 1;
      return;
    }
    if (result.warnings?.length) {
      printVerificationWarnings(result.warnings);
    }
    console.log("Verification passed");
  }, cliActionOptions(command)));

program
  .command("doctor")
  .description("Diagnose project verification failures")
  .requiredOption("--project <path>")
  .option("--ide <ide>", "AI IDE target (defaults to project.config.yaml)")
  .option("--freshness", "Also check upstream-to-downstream document freshness across the project", false)
  .option(
    "--threshold-seconds <n>",
    `Minimum mtime delta in seconds to report a downstream file as stale when using --freshness (default: ${DEFAULT_FRESHNESS_THRESHOLD_SECONDS})`
  )
  .option("--json", "Output diagnostic report as JSON", false)
  .action((options, command) => runCliAction(async () => {
    const jsonMode = isJsonEnabled(command);
    if (options.thresholdSeconds !== undefined && options.freshness !== true) {
      throw new CliUserError("--threshold-seconds requires --freshness.");
    }
    const thresholdSeconds = parseNonNegativeNumber(options.thresholdSeconds, "threshold-seconds");
    const projectRoot = path.resolve(options.project);
    const { config } = await readProjectConfig(projectRoot);
    const ide = parseIde(options.ide) ?? config?.ide ?? "codex";
    const result = await verifyProject({
      projectRoot,
      ide,
      pack: config?.pack ?? DEFAULT_PACK
    });
    const freshness =
      options.freshness === true
        ? await checkProjectFreshness(
            projectRoot,
            thresholdSeconds !== undefined ? { thresholdSeconds } : undefined
          )
        : undefined;
    if (jsonMode) {
      const report = buildDoctorReport({
        issues: result.issues,
        warnings: result.warnings,
        acceptedDeviations: result.acceptedDeviations,
        projectRoot,
        defaultVideoPlatform: config?.platforms.video.default,
        defaultVideoModel: config?.platforms.video.model,
        ...(freshness ? { freshness } : {})
      });
      console.log(JSON.stringify(report, null, 2));
      if (!result.ok) {
        process.exitCode = 1;
      }
      return;
    }
    console.log(
      await diagnoseProject({
        issues: result.issues,
        warnings: result.warnings,
        acceptedDeviations: result.acceptedDeviations,
        defaultVideoPlatform: config?.platforms.video.default,
        defaultVideoModel: config?.platforms.video.model
      })
    );
    if (freshness) {
      console.log("");
      console.log(renderFreshnessReport(freshness));
    }
    if (!result.ok) {
      process.exitCode = 1;
    }
  }, cliActionOptions(command)));

program
  .command("impact")
  .description("Find files likely affected by a keyword or a LibTV image node")
  .requiredOption("--project <path>")
  .option("--image <node>", "LibTV image node id to trace from .libtv/state.json to downstream Step 4/5 files")
  .option("--json", "Output impact analysis as JSON", false)
  .argument("[keyword]", "Keyword to search, e.g. a character name, scene, color, or motif")
  .action((keyword, options, command) => runCliAction(async () => {
    const jsonMode = isJsonEnabled(command);
    if (options.image && keyword) {
      throw new CliUserError("Cannot combine --image with a positional keyword; pass one or the other.");
    }
    const projectRoot = path.resolve(options.project);
    await assertExistingDirectory(projectRoot, "Project root");
    if (options.image) {
      const result = await analyzeImageNodeImpact(projectRoot, options.image);
      if (jsonMode) {
        console.log(JSON.stringify(result, null, 2));
        return;
      }
      console.log(renderImpactResult(result));
      return;
    }
    if (!keyword) {
      throw new CliUserError("Impact requires either a keyword or --image <node>.", undefined, "missing-impact-target");
    }
    const result = await analyzeImpact(projectRoot, keyword);
    if (jsonMode) {
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    console.log(renderImpactResult(result));
  }, cliActionOptions(command)));

const deviation = program.command("deviation").description("Manage accepted workflow deviations");

deviation
  .command("add")
  .description("Register an accepted deviation so verify does not treat it as a failure")
  .requiredOption("--project <path>")
  .requiredOption("--rule <code>", "Verification issue code to accept, e.g. missing-character-triview")
  .option("--scope <path>", "Project-relative file path, directory prefix, or path#anchor to narrow the deviation")
  .option("--reason <text>", "Why this deviation is accepted")
  .option("--by <text>", "Who confirmed the deviation")
  .action((options, command) => runCliAction(async () => {
    const projectRoot = path.resolve(options.project);
    await assertExistingNonSymlinkDirectory(projectRoot, "Project root");
    const deviations = await withProjectFileLock(projectRoot, "project-write", () =>
      addDeviation(projectRoot, {
        rule: options.rule,
        scope: options.scope,
        reason: options.reason,
        confirmed_by: options.by
      })
    );
    console.log(`Added deviation: ${options.rule}${options.scope ? ` [${options.scope}]` : ""}`);
    console.log(renderDeviations(deviations));
  }, cliActionOptions(command)));

deviation
  .command("remove")
  .description("Remove a previously accepted deviation")
  .requiredOption("--project <path>")
  .requiredOption("--rule <code>")
  .option("--scope <path>", "Must match the scope used when adding (omit to remove only the global/unscoped entry)")
  .option("--all-scopes", "Remove all deviations for this rule across every scope", false)
  .action((options, command) => runCliAction(async () => {
    const projectRoot = path.resolve(options.project);
    await assertExistingNonSymlinkDirectory(projectRoot, "Project root");
    const allScopes = options.allScopes === true;
    const deviations = await withProjectFileLock(projectRoot, "project-write", () =>
      removeDeviation(projectRoot, options.rule, options.scope, { allScopes })
    );
    console.log(
      `Removed deviation: ${options.rule}${options.scope ? ` [${options.scope}]` : allScopes ? " [all scopes]" : ""}`
    );
    console.log(renderDeviations(deviations));
  }, cliActionOptions(command)));

deviation
  .command("list")
  .description("List registered deviations")
  .requiredOption("--project <path>")
  .option("--json", "Output registered deviations as JSON", false)
  .action((options, command) => runCliAction(async () => {
    const jsonMode = isJsonEnabled(command);
    const projectRoot = path.resolve(options.project);
    await assertExistingDirectory(projectRoot, "Project root");
    const result = await readDeviations(projectRoot);
    if (jsonMode) {
      const ok = result.issues.length === 0;
      console.log(JSON.stringify({ ok, ...result }, null, 2));
      if (!ok) {
        process.exitCode = 1;
      }
      return;
    }
    for (const issue of result.issues) {
      console.error(`- ${issue.code}: ${issue.message}`);
      process.exitCode = 1;
    }
    if (result.issues.length > 0) {
      return;
    }
    console.log(renderDeviations(result));
  }, cliActionOptions(command)));

deviation
  .command("set-mode")
  .description("Set the project workflow mode: standard, scene-basis, minimal-video, or hybrid")
  .requiredOption("--project <path>")
  .requiredOption("--mode <mode>", "standard, scene-basis, minimal-video, or hybrid")
  .action((options, command) => runCliAction(async () => {
    const mode = parseWorkflowMode(options.mode);
    if (!mode) {
      throw new CliUserError("Missing --mode");
    }
    const projectRoot = path.resolve(options.project);
    await assertExistingNonSymlinkDirectory(projectRoot, "Project root");
    const result = await withProjectFileLock(projectRoot, "project-write", () =>
      setWorkflowMode(projectRoot, mode)
    );
    console.log(`Set workflow mode: ${mode}`);
    console.log(renderDeviations(result));
  }, cliActionOptions(command)));

deviation
  .command("set-shot-mode")
  .description("Set a per-shot workflow mode")
  .requiredOption("--project <path>")
  .requiredOption("--shot <id>", "Shot id such as shot-002")
  .requiredOption("--mode <mode>", "standard, scene-basis, minimal-video, or hybrid")
  .option("--reason <text>", "Why this shot uses a different mode")
  .action((options, command) => runCliAction(async () => {
    const mode = parseWorkflowMode(options.mode);
    if (!mode) {
      throw new CliUserError("Missing --mode");
    }
    const projectRoot = path.resolve(options.project);
    await assertExistingNonSymlinkDirectory(projectRoot, "Project root");
    const result = await withProjectFileLock(projectRoot, "project-write", () =>
      setShotMode(projectRoot, options.shot, mode, options.reason)
    );
    console.log(`Set shot mode: ${options.shot} -> ${mode}`);
    console.log(renderDeviations(result));
  }, cliActionOptions(command)));

deviation
  .command("remove-shot-mode")
  .description("Remove a per-shot workflow mode")
  .requiredOption("--project <path>")
  .requiredOption("--shot <id>")
  .action((options, command) => runCliAction(async () => {
    const projectRoot = path.resolve(options.project);
    await assertExistingNonSymlinkDirectory(projectRoot, "Project root");
    const result = await withProjectFileLock(projectRoot, "project-write", () =>
      removeShotMode(projectRoot, options.shot)
    );
    console.log(`Removed shot mode: ${options.shot}`);
    console.log(renderDeviations(result));
  }, cliActionOptions(command)));


program
  .command("mcp-context")
  .description("Print read-only MCP project context as JSON")
  .requiredOption("--project <path>")
  .action((options, command) => runCliAction(async () => {
    const context = await buildMcpContext({
      projectRoot: path.resolve(options.project),
      pack: await readProjectPack(path.resolve(options.project))
    });
    console.log(JSON.stringify(context, null, 2));
  }, cliActionOptions(command)));

program
  .command("mcp-server")
  .description("Start an MCP stdio server for a project (read-only context tools plus review_push into .cranefilm/review-queue/)")
  .requiredOption("--project <path>")
  .option("--ide <ide>", "AI IDE target (defaults to project.config.yaml)")
  .action((options, command) => runCliAction(async () => {
    const projectRoot = await assertMcpProjectRoot(options.project);
    const { config } = await readProjectConfig(projectRoot);
    const ide = parseIde(options.ide) ?? config?.ide ?? "codex";
    await startMcpServer({
      projectRoot,
      pack: config?.pack ?? DEFAULT_PACK,
      ide
    });
  }, { debug: () => isDebugEnabled(command), json: () => false }));

const research = program.command("research").description("Manage Step 0 research sources and local archive cards");

research
  .command("ingest")
  .description("Archive a URL or local file into Step 0 research source cards")
  .requiredOption("--project <path>")
  .requiredOption("--source <url-or-file>")
  .option("--platform <platform>", "auto, bilibili, douyin, xiaohongshu, weibo, kuaishou, tieba, zhihu, or web", "auto")
  .option("--runtime <runtime>", "auto, toolbox, or ide-inbox", "auto")
  .option("--with-comments", "Create an anonymized comment sample card", false)
  .option("--comment-limit <n>", "Maximum comment sample count", "10")
  .option("--title <text>", "Optional display title for the source card and index")
  .option("--note <text>", "Optional source note or creative usage note")
  .option("--url <url>", "Optional http/https reference URL associated with this source")
  .option("--tags <a,b>", "Optional comma-separated tags")
  .option("--dry-run", "Print planned research archive writes without creating files", false)
  .option("--json", "Output research ingest result as JSON", false)
  .action((options, command) => runCliAction(async () => {
    const jsonMode = isJsonEnabled(command);
    const platform = parseResearchPlatform(options.platform) ?? "auto";
    const runtime = parseResearchRuntime(options.runtime) ?? "auto";
    const commentLimit = parsePositiveInteger(options.commentLimit, "comment-limit", 10);
    const projectRoot = path.resolve(options.project);
    const dryRun = options.dryRun === true;
    const tags = normalizeReferenceTags(options.tags);
    const result = await ingestResearchSource({
      projectRoot,
      source: options.source,
      platform,
      runtime,
      withComments: options.withComments === true,
      commentLimit,
      dryRun,
      ...(options.title ? { title: options.title } : {}),
      ...(options.note ? { note: options.note } : {}),
      ...(options.url ? { url: options.url } : {}),
      ...(tags ? { tags } : {})
    });
    if (jsonMode) {
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    console.log(renderResearchIngestSummary(result));
  }, cliActionOptions(command)));

research
  .command("inbox")
  .description("Normalize manually collected Step 0 inbox files into source cards")
  .requiredOption("--project <path>")
  .option("--dry-run", "Print planned inbox archive writes without creating files", false)
  .option("--json", "Output research inbox result as JSON", false)
  .action((options, command) => runCliAction(async () => {
    const jsonMode = isJsonEnabled(command);
    const projectRoot = path.resolve(options.project);
    const dryRun = options.dryRun === true;
    const result = await ingestResearchInbox({
      projectRoot,
      dryRun
    });
    if (jsonMode) {
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    console.log(renderResearchInboxSummary(result));
  }, cliActionOptions(command)));

const SUPPORTED_REF_LIST_KINDS: readonly ("all" | SharedReferenceKind)[] = ["all", "image", "video", "document"];

const refCommand = program
  .command("ref")
  .description("收编外部参考图片、视频与文档并跨端同步至 .cranefilm/references.json");

refCommand
  .command("ingest")
  .description("将外部参考图片、视频或文档一键复制收编进项目并登记至 .cranefilm/references.json")
  .argument("<source>", "待收编的本地文件或单层目录路径")
  .option("--project <dir>", "项目根目录（默认当前工作目录）", ".")
  .option("--title <text>", "参考素材或文档标题")
  .option("--note <text>", "来源说明或使用备注")
  .option("--platform <text>", "来源平台（如 Midjourney / 即梦 / 网页等）")
  .option("--model <text>", "来源模型名称")
  .option("--prompt <text>", "生成该参考素材时使用的提示词")
  .option("--url <url>", "来源网址（仅允许 http/https）")
  .option("--tags <a,b>", "逗号分隔标签")
  .option("--batch-note <text>", "批次备注")
  .option("--json", "以 JSON 格式输出结果", false)
  .action((source, options, command) => runCliAction(async () => {
    const jsonMode = isJsonEnabled(command);
    const projectRoot = path.resolve(options.project ?? ".");
    const tags = normalizeReferenceTags(options.tags);
    const result = await importProjectReference(projectRoot, {
      source,
      ...(options.title ? { title: options.title } : {}),
      ...(options.note ? { sourceNote: options.note } : {}),
      ...(options.platform ? { sourcePlatform: options.platform } : {}),
      ...(options.model ? { sourceModel: options.model } : {}),
      ...(options.prompt ? { sourcePrompt: options.prompt } : {}),
      ...(options.url ? { sourceUrl: options.url } : {}),
      ...(tags ? { tags } : {}),
      ...(options.batchNote ? { batchNote: options.batchNote } : {})
    });
    if (jsonMode) {
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    console.log(renderRefIngestSummary(result));
  }, cliActionOptions(command)));

refCommand
  .command("list")
  .description("只读列出项目 .cranefilm/references.json 中已收编的参考素材与参考文档")
  .option("--project <dir>", "项目根目录（默认当前工作目录）", ".")
  .option("--kind <kind>", "筛选类型：all | image | video | document", "all")
  .option("--json", "以 JSON 格式输出结果", false)
  .action((options, command) => runCliAction(async () => {
    const jsonMode = isJsonEnabled(command);
    const rawKind = String(options.kind ?? "all").trim();
    if (!(SUPPORTED_REF_LIST_KINDS as readonly string[]).includes(rawKind)) {
      throw new CliUserError(`Invalid kind: ${rawKind}. Expected one of: ${SUPPORTED_REF_LIST_KINDS.join(", ")}.`);
    }
    const projectRoot = path.resolve(options.project ?? ".");
    const result = await listProjectReferences(projectRoot, {
      kind: rawKind as "all" | SharedReferenceKind
    });
    if (jsonMode) {
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    console.log(renderRefListSummary(result));
  }, cliActionOptions(command)));

program
  .command("export-obsidian")
  .description("Export a project into an Obsidian vault projection")
  .requiredOption("--project <path>")
  .option("--out <path>")
  .option("--in-project-view", "Use <project>/_views/obsidian as the Obsidian vault projection", false)
  .option("--force", "Overwrite the output directory if it already contains files", false)
  .option("--dry-run", "Print planned Obsidian export operations without writing files", false)
  .option("--include-obsidian-ui", "Include optional Obsidian UI suggestion files without overwriting existing user config", false)
  .option("--plugin-recipes", "Include optional community plugin recipe notes", false)
  .action((options, command) => runCliAction(async () => {
    assertSingleObsidianTarget({
      outRoot: options.out,
      inProjectView: options.inProjectView,
      targetLabel: "--out"
    });
    const projectRoot = path.resolve(options.project);
    const outRoot = options.inProjectView ? resolveInProjectObsidianView(projectRoot) : path.resolve(options.out);
    const dryRun = options.dryRun === true;
    const runExport = () =>
      exportObsidianVault({
        projectRoot,
        outRoot,
        force: options.force,
        includePluginRecipes: options.pluginRecipes === true,
        includeObsidianUi: options.includeObsidianUi,
        dryRun: options.dryRun,
        inProjectView: options.inProjectView
      });
    let result;
    if (!dryRun && options.inProjectView === true) {
      await assertExistingNonSymlinkDirectory(projectRoot, "Project root");
      result = await withProjectFileLock(projectRoot, "project-write", runExport);
    } else if (!dryRun) {
      await assertExistingNonSymlinkDirectory(projectRoot, "Project root");
      result = await runExport();
    } else {
      result = await runExport();
    }
    console.log(formatObsidianExportSummary(result));
    if (options.dryRun) {
      console.log(`Dry run complete for Obsidian vault projection at ${result.vaultRoot}; no files were written.`);
    } else {
      console.log(`Exported Obsidian vault projection to ${result.vaultRoot}`);
    }
  }, cliActionOptions(command)));

program
  .command("verify-obsidian")
  .description("Verify an Obsidian vault projection")
  .requiredOption("--project <path>")
  .option("--vault <path>")
  .option("--in-project-view", "Use <project>/_views/obsidian as the Obsidian vault projection", false)
  .option("--json", "Output verification result as JSON", false)
  .action((options, command) => runCliAction(async () => {
    const jsonMode = isJsonEnabled(command);
    assertSingleObsidianTarget({
      outRoot: options.vault,
      inProjectView: options.inProjectView,
      targetLabel: "--vault"
    });
    const projectRoot = path.resolve(options.project);
    const vaultRoot = options.inProjectView ? resolveInProjectObsidianView(projectRoot) : path.resolve(options.vault);
    const result = await verifyObsidianVault({
      projectRoot,
      vaultRoot
    });
    if (jsonMode) {
      console.log(JSON.stringify({ ok: result.ok, projectRoot, vaultRoot, issues: result.issues }, null, 2));
      if (!result.ok) {
        process.exitCode = 1;
      }
      return;
    }
    if (!result.ok) {
      for (const issue of result.issues) {
        console.error(`- ${issue.code}: ${issue.message}${issue.path ? ` (${issue.path})` : ""}`);
      }
      process.exitCode = 1;
      return;
    }
    console.log("Obsidian projection verification passed");
  }, cliActionOptions(command)));

program
  .command("clean-view")
  .description("Clean generated files from the in-project Obsidian viewing layer")
  .requiredOption("--project <path>")
  .option("--dry-run", "Print planned cleanup operations without deleting files", false)
  .option("--kind <kind>", "Only clean generated files by kind; repeat or comma-separate values", collectRepeatedOption)
  .option("--step <step>", "Only clean generated files for Step 0-7; repeat or comma-separate values", collectRepeatedOption)
  .option("--shot <shot>", "Only clean generated files for a shot such as shot-002 or 2; repeat or comma-separate values", collectRepeatedOption)
  .option("--dir <vault-path>", "Only clean generated files under a vault-relative directory; repeat or comma-separate values", collectRepeatedOption)
  .option("--property <field=value>", "Only clean generated Markdown whose frontmatter field equals value; repeat or comma-separate values", collectRepeatedOption)
  .action((options, command) => runCliAction(async () => {
    const filter = parseCleanViewFilter({
      kinds: options.kind,
      steps: options.step,
      shots: options.shot,
      dirs: options.dir,
      properties: options.property
    });
    const projectRoot = path.resolve(options.project);
    const dryRun = options.dryRun === true;
    const runClean = () =>
      cleanInProjectObsidianView({
        projectRoot,
        dryRun: options.dryRun,
        filter
      });
    let result;
    if (dryRun) {
      result = await runClean();
    } else {
      await assertExistingNonSymlinkDirectory(projectRoot, "Project root");
      result = await withProjectFileLock(projectRoot, "project-write", runClean);
    }
    console.log(renderCleanViewSummary(result));
    if (options.dryRun) {
      console.log("Dry run complete for in-project Obsidian view cleanup; no files were deleted.");
    }
  }, cliActionOptions(command)));

program
  .command("rebuild-view")
  .description("Rebuild the in-project Obsidian viewing layer")
  .requiredOption("--project <path>")
  .option("--ide <ide>", "AI IDE target to sync before rebuilding; defaults to project.config.yaml")
  .option("--dry-run", "Print planned cleanup and export operations without writing files", false)
  .option("--include-obsidian-ui", "Include optional Obsidian UI suggestion files without overwriting existing user config", false)
  .option("--plugin-recipes", "Include optional community plugin recipe notes", false)
  .option("--skip-sync", "Skip IDE runtime sync before rebuilding the view", false)
  .option("--kind <kind>", "Only rebuild generated files by kind; repeat or comma-separate values", collectRepeatedOption)
  .option("--step <step>", "Only rebuild generated files for Step 0-7; repeat or comma-separate values", collectRepeatedOption)
  .option("--shot <shot>", "Only rebuild generated files for a shot such as shot-002 or 2; repeat or comma-separate values", collectRepeatedOption)
  .option("--dir <vault-path>", "Only rebuild generated files under a vault-relative directory; repeat or comma-separate values", collectRepeatedOption)
  .option("--property <field=value>", "Only rebuild generated Markdown whose frontmatter field equals value; repeat or comma-separate values", collectRepeatedOption)
  .action((options, command) => runCliAction(async () => {
    const ide = parseIde(options.ide);
    const filter = parseCleanViewFilter({
      kinds: options.kind,
      steps: options.step,
      shots: options.shot,
      dirs: options.dir,
      properties: options.property
    });
    const projectRoot = path.resolve(options.project);
    const dryRun = options.dryRun === true;
    const runRebuild = () =>
      rebuildInProjectObsidianView({
        repoRoot: resolveRepoRoot(moduleDir),
        projectRoot,
        ide,
        dryRun: options.dryRun,
        includeObsidianUi: options.includeObsidianUi,
        includePluginRecipes: options.pluginRecipes === true,
        skipSync: options.skipSync,
        filter
      });
    let result;
    if (dryRun) {
      result = await runRebuild();
    } else {
      await assertExistingNonSymlinkDirectory(projectRoot, "Project root");
      result = await withProjectFileLock(projectRoot, "project-write", runRebuild);
    }
    console.log(renderRebuildViewSummary(result));
    if (options.dryRun) {
      console.log("Dry run complete for in-project Obsidian view rebuild; no files were written or deleted.");
    }
  }, cliActionOptions(command)));

program
  .command("media-list")
  .description("List media records with platform, download, review and selection states kept separate")
  .requiredOption("--project <path>")
  .option("--json", "Output media records as JSON", false)
  .action((options, command) => runCliAction(async () => {
    const jsonMode = isJsonEnabled(command);
    const records = await listMediaRecords(path.resolve(options.project));
    if (jsonMode) {
      console.log(JSON.stringify({ ok: true, count: records.length, records }, null, 2));
      return;
    }
    console.log(renderMediaOverview(records));
  }, cliActionOptions(command)));

const mediaCommand = program
  .command("media")
  .description("收编外部素材、查看四态记录并安全清理已废弃的大文件");

mediaCommand
  .command("ingest")
  .description("把手动下载的本地图片或视频按稳定编号收编进项目的对应实体目录或镜头目录（02_世界设定/、04_关键帧生成/、05_视频生成/）并写素材记录；--target reference 可直接收编至参考库")
  .requiredOption("--project <path>")
  .requiredOption("--target <target>", "目标对象，如 镜头-001/关键帧-01、镜头-001、@阿岚三视图、reference；可重复", collectRepeatedOption)
  .requiredOption("--file <path>", "本地源文件，可重复 2~3 个小批量", collectRepeatedOption)
  .option("--platform <text>", "外部生成平台（如 Midjourney / 即梦 / 可灵等）")
  .option("--model <text>", "外部生成模型名称")
  .option("--prompt <text>", "外部生成使用的提示词")
  .option("--note <text>", "写入候选说明的补充文字")
  .option("--source-url <url>", "外部来源链接（仅允许 http/https，禁止敏感签名或令牌参数）")
  .option("--dry-run", "只预览归档路径与记录，不复制文件、不写记录", false)
  .option("--json", "输出 JSON 结果", false)
  .action((options, command) => runCliAction(async () => {
    const jsonMode = isJsonEnabled(command);
    const resolvedFiles = (options.file as string[]).map((filePath) =>
      path.isAbsolute(filePath)
        ? filePath
        : fs.existsSync(path.resolve(filePath))
          ? path.resolve(filePath)
          : filePath
    );
    const projectRoot = path.resolve(options.project);
    const runIngest = () =>
      ingestMediaFiles({
        projectRoot,
        targets: options.target,
        files: resolvedFiles,
        dryRun: options.dryRun === true,
        ...(options.platform ? { platform: options.platform } : {}),
        ...(options.model ? { model: options.model } : {}),
        ...(options.prompt ? { prompt: options.prompt } : {}),
        ...(options.note ? { note: options.note } : {}),
        ...(options.sourceUrl ? { sourceUrl: options.sourceUrl } : {})
      });
    let result;
    if (options.dryRun === true) {
      result = await runIngest();
    } else {
      await assertExistingNonSymlinkDirectory(projectRoot, "Project root");
      result = await withProjectFileLock(projectRoot, "project-write", runIngest);
    }
    if (jsonMode) {
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    console.log(renderMediaIngestSummary(result));
    if (options.dryRun) {
      console.log("Dry run complete; no files were copied or written.");
    }
  }, cliActionOptions(command)));

mediaCommand
  .command("import-batch")
  .description("批量扫描本地图片目录（auto 模式同时识别显式镜头关键帧图片与显式镜头视频），自动归类并按单资产独立版本入库到对应实体目录、衔接帧目录或镜头目录，生成图文冲突对账清单")
  .argument("<dir>", "待批量导入的本地素材目录")
  .requiredOption("--project <path>")
  .option("--category <category>", "auto, character, scene, prop, style, or transition", "auto")
  .option("--approve", "将入库候选标为已审可用（accepted）", false)
  .option("--enable", "将图片入库候选写入多视角启用清单 active_variants[]（搭配 --approve 时标记 selected: true；镜头视频沿用单选，不经此开关自动选用）", false)
  .option("--platform <text>", "外部生成平台（如 Midjourney / 即梦 / 可灵等）")
  .option("--model <text>", "外部生成模型名称")
  .option("--note <text>", "写入候选与批次记录的来源备注")
  .option("--skip-duplicates", "同目标已存在相同 SHA-256 候选时跳过重复复制与记录", false)
  .option("--dry-run", "只预览归类、归档路径与对账清单，不复制文件、不写记录", false)
  .option("--report <path>", "指定对账清单输出路径")
  .option("--json", "输出 JSON 结果", false)
  .action((dir, options, command) => runCliAction(async () => {
    const jsonMode = isJsonEnabled(command);
    const category = parseBatchMediaCategory(options.category);
    const resolvedDir = path.isAbsolute(dir)
      ? dir
      : fs.existsSync(path.resolve(dir))
        ? path.resolve(dir)
        : dir;
    const projectRoot = path.resolve(options.project);
    const runImportBatch = () =>
      importBatchMediaFiles({
        projectRoot,
        sourceDir: resolvedDir,
        category,
        approve: options.approve === true,
        enable: options.enable === true,
        ...(options.platform ? { platform: options.platform } : {}),
        ...(options.model ? { model: options.model } : {}),
        ...(options.note ? { note: options.note } : {}),
        skipDuplicates: options.skipDuplicates === true,
        dryRun: options.dryRun === true,
        ...(options.report ? { reportPath: options.report } : {})
      });
    let result;
    if (options.dryRun === true) {
      result = await runImportBatch();
    } else {
      await assertExistingNonSymlinkDirectory(projectRoot, "Project root");
      result = await withProjectFileLock(projectRoot, "project-write", runImportBatch);
    }
    if (jsonMode) {
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    console.log(renderBatchImportSummary(result));
    if (options.dryRun) {
      console.log("Dry run complete; no files were copied or written.");
    }
  }, cliActionOptions(command)));

mediaCommand
  .command("mark-generated")
  .description("轻量回写镜头视频生成进度与积分消耗（无需复制大体积 MP4 文件）")
  .requiredOption("--project <path>")
  .requiredOption("--shot <id>", "镜头编号，如 shot-001、shot-007a、镜头-001")
  .option("--status <status>", "passed, generated, or failed", "passed")
  .option("--credits <n>", "本次生成的积分消耗（非负数字）")
  .option("--version <n>", "指定回写的版本号（>= 1 的整数）")
  .option("--note <text>", "写入候选说明的补充文字")
  .action((options, command) => runCliAction(async () => {
    const status = parseShotVideoStatus(options.status);
    const credits = parseNonNegativeNumber(options.credits, "credits");
    const version = parseOptionalPositiveVersion(options.version);
    const projectRoot = path.resolve(options.project);
    await assertExistingNonSymlinkDirectory(projectRoot, "Project root");
    const result = await withProjectFileLock(projectRoot, "project-write", () =>
      markShotVideoProgress({
        projectRoot,
        shot: options.shot,
        status,
        ...(credits !== undefined ? { credits } : {}),
        ...(version !== undefined ? { version } : {}),
        ...(options.note !== undefined ? { note: options.note } : {})
      })
    );
    console.log(result.summary);
  }, cliActionOptions(command)));

mediaCommand
  .command("prune")
  .description("只清理已审不可用且未选用的本地大文件，保留候选元数据与远端地址")
  .requiredOption("--project <path>")
  .option("--dry-run", "只预览待清理文件，不删除、不改写记录", false)
  .option("--yes", "确认执行删除；不使用此参数时需要交互式确认", false)
  .option("--keep-recent <n>", "每条记录保留最近 N 轮（默认 0）", "0")
  .option("--json", "输出 JSON 结果", false)
  .action((options, command) => runCliAction(async () => {
    const jsonMode = isJsonEnabled(command);
    const keepRecentVersions = parseNonNegativeInteger(options.keepRecent, "keep-recent", 0);
    const nonInteractive = isNonInteractiveEnabled(command) || jsonMode;
    if (options.dryRun !== true && options.yes !== true) {
      const confirmed = await runCliPrompt(
        () => confirm({ message: "确认删除符合条件的本地素材文件？", default: false }),
        "非交互环境必须显式传 --yes 或 --dry-run。",
        { nonInteractive }
      );
      if (!confirmed) {
        console.log("已取消清理。");
        return;
      }
    }
    const projectRoot = path.resolve(options.project);
    const runPrune = () =>
      pruneMediaFiles({
        projectRoot,
        dryRun: options.dryRun === true,
        keepRecentVersions
      });
    let result;
    if (options.dryRun === true) {
      result = await runPrune();
    } else {
      await assertExistingNonSymlinkDirectory(projectRoot, "Project root");
      result = await withProjectFileLock(projectRoot, "project-write", runPrune);
    }
    if (jsonMode) {
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    console.log(renderMediaPruneSummary(result));
    if (options.dryRun) {
      console.log("Dry run complete; no files were deleted and no records were changed.");
    }
  }, cliActionOptions(command)));

function resolveDreaminaInputFile(projectRoot: string, rawFile: string): string {
  if (path.isAbsolute(rawFile)) {
    return path.resolve(rawFile);
  }
  const fromCwd = path.resolve(rawFile);
  if (fs.existsSync(fromCwd)) {
    return fromCwd;
  }
  return path.resolve(projectRoot, rawFile);
}

function validateExplicitRelativePath(raw: string): string {
  const normalized = raw.trim().replaceAll("\\", "/");
  if (
    normalized.length === 0 ||
    normalized.length > 500 ||
    /[\u0000-\u001f\u007f]/u.test(normalized) ||
    normalized.startsWith("/") ||
    /^[a-zA-Z]:/u.test(normalized) ||
    normalized.split("/").some((segment) => segment === ".." || segment === ".")
  ) {
    throw new CliUserError(`相对路径不合法（禁止绝对路径、盘符或 .. 穿越）：${raw}`, undefined, "invalid-relative-path");
  }
  return normalized;
}

const dreaminaCommand = program
  .command("dreamina")
  .description("纯本地读写项目级即梦画布绑定与参考图指纹映射（.cranefilm/dreamina-bindings.json，零联网、零额度消耗）");

dreaminaCommand
  .command("status")
  .description("只读查看项目 .cranefilm/dreamina-bindings.json 的绑定状态与参考图映射数量（零写盘）")
  .option("--project <dir>", "项目根目录（默认当前工作目录）", ".")
  .option("--json", "以 JSON 格式输出结果", false)
  .action((options, command) => runCliAction(async () => {
    const jsonMode = isJsonEnabled(command);
    const projectRoot = path.resolve(options.project ?? ".");
    await assertExistingDirectory(projectRoot, "项目目录");
    const readRes = await readDreaminaBindingsReadOnly(projectRoot);
    if (!readRes.ok) {
      throw new CliUserError(readRes.error, undefined, "dreamina-bindings-corrupt");
    }
    const bindings = readRes.bindings;
    const referenceCount = bindings ? Object.keys(bindings.references).length : 0;
    const payload = {
      ok: true as const,
      projectRoot,
      bindingsPath: DREAMINA_BINDINGS_REL_PATH,
      exists: readRes.exists,
      bound: Boolean(bindings?.canvas),
      canvas: bindings?.canvas ?? null,
      referenceCount,
      updatedAt: bindings?.updatedAt ?? null
    };
    if (jsonMode) {
      console.log(JSON.stringify(payload, null, 2));
      return;
    }
    if (!payload.bound || !payload.canvas) {
      console.log(`即梦画布状态：尚未绑定（${DREAMINA_BINDINGS_REL_PATH}）`);
    } else {
      console.log(`即梦画布已绑定：${payload.canvas.title}（canvasId: ${payload.canvas.canvasId}）`);
      if (payload.canvas.webUrl) {
        console.log(`画布链接：${payload.canvas.webUrl}`);
      }
    }
    console.log(`已记录参考图上传指纹：${referenceCount} 条`);
  }, cliActionOptions(command)));

dreaminaCommand
  .command("bind")
  .description("在本地 .cranefilm/dreamina-bindings.json 中绑定项目即梦画布（纯本地写入，不联网）")
  .requiredOption("--canvas-id <id>", "即梦画布 ID")
  .option("--title <text>", "画布标题")
  .option("--web-url <url>", "即梦官方画布 https 公开链接（禁止签名/令牌参数）")
  .option("--project <dir>", "项目根目录（默认当前工作目录）", ".")
  .option("--json", "以 JSON 格式输出结果", false)
  .action((options, command) => runCliAction(async () => {
    const jsonMode = isJsonEnabled(command);
    const projectRoot = path.resolve(options.project ?? ".");
    await assertExistingNonSymlinkDirectory(projectRoot, "项目目录");
    const saved = await bindDreaminaCanvas(projectRoot, {
      canvasId: options.canvasId,
      ...(options.title !== undefined ? { title: options.title } : {}),
      ...(options.webUrl !== undefined ? { webUrl: options.webUrl } : {})
    });
    const payload = {
      ok: true as const,
      projectRoot,
      bindingsPath: DREAMINA_BINDINGS_REL_PATH,
      canvas: saved.canvas,
      referenceCount: Object.keys(saved.references).length,
      updatedAt: saved.updatedAt
    };
    if (jsonMode) {
      console.log(JSON.stringify(payload, null, 2));
      return;
    }
    console.log(`已绑定即梦画布：${saved.canvas?.title ?? ""}（${saved.canvas?.canvasId ?? ""}）`);
    if (saved.canvas?.webUrl) {
      console.log(`画布链接：${saved.canvas.webUrl}`);
    }
  }, cliActionOptions(command)));

dreaminaCommand
  .command("unbind")
  .description("解除项目 .cranefilm/dreamina-bindings.json 的画布绑定并清空参考图映射（纯本地写入，损坏文件阻断覆盖）")
  .option("--project <dir>", "项目根目录（默认当前工作目录）", ".")
  .option("--json", "以 JSON 格式输出结果", false)
  .action((options, command) => runCliAction(async () => {
    const jsonMode = isJsonEnabled(command);
    const projectRoot = path.resolve(options.project ?? ".");
    await assertExistingNonSymlinkDirectory(projectRoot, "项目目录");
    const saved = await unbindDreaminaCanvas(projectRoot);
    const payload = {
      ok: true as const,
      projectRoot,
      bindingsPath: DREAMINA_BINDINGS_REL_PATH,
      canvas: saved.canvas,
      referenceCount: Object.keys(saved.references).length,
      updatedAt: saved.updatedAt
    };
    if (jsonMode) {
      console.log(JSON.stringify(payload, null, 2));
      return;
    }
    console.log(`已解除项目即梦画布绑定（${DREAMINA_BINDINGS_REL_PATH}）。`);
  }, cliActionOptions(command)));

dreaminaCommand
  .command("lookup-upload")
  .description("按 sha256 或本地文件指纹只读查询已上传参考图映射（零写盘、不联网）")
  .option("--sha256 <hash>", "64 位小写十六进制 SHA-256 指纹（与 --file 二选一）")
  .option("--file <path>", "本地参考文件路径（与 --sha256 二选一）")
  .option("--canvas-id <id>", "限定查询的目标即梦画布 ID（默认按当前已绑定画布过滤）")
  .option("--require-node", "仅当已挂载画布节点 nodeId 时视为命中（未挂节点返回未命中）", false)
  .option("--project <dir>", "项目根目录（默认当前工作目录）", ".")
  .option("--json", "以 JSON 格式输出结果", false)
  .action((options, command) => runCliAction(async () => {
    const jsonMode = isJsonEnabled(command);
    const projectRoot = path.resolve(options.project ?? ".");
    await assertExistingDirectory(projectRoot, "项目目录");
    const hasSha = typeof options.sha256 === "string" && options.sha256.trim().length > 0;
    const hasFile = typeof options.file === "string" && options.file.trim().length > 0;
    if (hasSha === hasFile) {
      throw new CliUserError("请通过 --sha256 或 --file 二选一指定待查询素材。", undefined, "dreamina-lookup-args");
    }
    const sha256 = hasSha
      ? normalizeDreaminaSha256(options.sha256)
      : (await computeSafeLocalFileSha256(resolveDreaminaInputFile(projectRoot, options.file))).sha256;
    const readRes = await readDreaminaBindingsReadOnly(projectRoot);
    if (!readRes.ok) {
      throw new CliUserError(readRes.error, undefined, "dreamina-bindings-corrupt");
    }
    const requestedCanvasId =
      typeof options.canvasId === "string" && options.canvasId.trim().length > 0 ? options.canvasId.trim() : null;
    const expectedCanvasId = requestedCanvasId ?? readRes.bindings?.canvas?.canvasId ?? null;
    const requireNode = options.requireNode === true;
    const rawReference = readRes.bindings?.references[sha256] ?? null;
    const canvasMismatch =
      rawReference !== null && expectedCanvasId !== null && rawReference.canvasId !== expectedCanvasId;
    const canvasMatchedRef = canvasMismatch ? null : rawReference;
    const nodeReady = Boolean(canvasMatchedRef && canvasMatchedRef.nodeId.length > 0);
    const nodeMissing = canvasMatchedRef !== null && requireNode && !nodeReady;
    const reference = nodeMissing ? null : canvasMatchedRef;
    const payload = {
      ok: true as const,
      projectRoot,
      bindingsPath: DREAMINA_BINDINGS_REL_PATH,
      sha256,
      found: reference !== null,
      reference,
      nodeReady,
      ...(canvasMismatch
        ? {
            canvasMismatch: true as const,
            mismatchedCanvasId: rawReference.canvasId,
            expectedCanvasId
          }
        : {}),
      ...(nodeMissing ? { nodeMissing: true as const } : {}),
      canvas: readRes.bindings?.canvas ?? null
    };
    if (jsonMode) {
      console.log(JSON.stringify(payload, null, 2));
      return;
    }
    if (canvasMismatch) {
      console.log(
        `未命中当前画布上传记录：${sha256}（历史记录属于画布 ${rawReference.canvasId}，与目标画布 ${expectedCanvasId} 不一致）`
      );
      return;
    }
    if (nodeMissing) {
      console.log(
        `未命中可用画布节点：${sha256}（已上传 resourceId=${canvasMatchedRef.resourceId}，但尚未挂载画布节点 nodeId）`
      );
      return;
    }
    if (!reference) {
      console.log(`未命中上传记录：${sha256}`);
      return;
    }
    console.log(
      `命中上传记录：sha256=${reference.sha256} canvasId=${reference.canvasId} resourceId=${reference.resourceId}${
        reference.nodeId ? ` nodeId=${reference.nodeId}` : "（未挂画布节点 nodeId）"
      }`
    );
  }, cliActionOptions(command)));

dreaminaCommand
  .command("record-upload")
  .description("在本地 .cranefilm/dreamina-bindings.json 中登记参考图上传指纹与远端 ID 映射（纯本地写入，遵循 D61 安全守卫）")
  .option("--sha256 <hash>", "64 位小写十六进制 SHA-256 指纹（与 --file 二选一）")
  .option("--file <path>", "本地参考文件路径（与 --sha256 二选一）")
  .requiredOption("--resource-id <id>", "即梦远端素材 resourceId")
  .requiredOption("--canvas-id <id>", "即梦画布 ID")
  .option("--node-id <id>", "即梦画布节点 nodeId（可选）")
  .option("--media-type <type>", "媒体类型：image 或 video", "image")
  .option("--relative-path <rel>", "项目内相对路径（可选，禁止绝对路径或穿越）")
  .option("--project <dir>", "项目根目录（默认当前工作目录）", ".")
  .option("--json", "以 JSON 格式输出结果", false)
  .action((options, command) => runCliAction(async () => {
    const jsonMode = isJsonEnabled(command);
    const projectRoot = path.resolve(options.project ?? ".");
    await assertExistingNonSymlinkDirectory(projectRoot, "项目目录");
    const hasSha = typeof options.sha256 === "string" && options.sha256.trim().length > 0;
    const hasFile = typeof options.file === "string" && options.file.trim().length > 0;
    if (hasSha === hasFile) {
      throw new CliUserError("请通过 --sha256 或 --file 二选一指定素材指纹或文件。", undefined, "dreamina-record-args");
    }
    const rawMediaType = String(options.mediaType ?? "image").trim().toLowerCase();
    if (rawMediaType !== "image" && rawMediaType !== "video") {
      throw new CliUserError(`不支持的媒体类型「${rawMediaType}」，仅允许 image 或 video。`, undefined, "invalid-media-type");
    }
    const mediaType: "image" | "video" = rawMediaType;

    let sha256: string;
    let derivedRelativePath: string | undefined;
    if (hasSha) {
      sha256 = normalizeDreaminaSha256(options.sha256);
    } else {
      const fp = await computeSafeLocalFileSha256(resolveDreaminaInputFile(projectRoot, options.file));
      sha256 = fp.sha256;
      const rel = path.relative(projectRoot, fp.resolvedPath);
      if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
        derivedRelativePath = rel.split(path.sep).join("/");
      }
    }

    const relativePath =
      typeof options.relativePath === "string" && options.relativePath.trim().length > 0
        ? validateExplicitRelativePath(options.relativePath)
        : derivedRelativePath;

    const saved = await upsertDreaminaReference(projectRoot, {
      sha256,
      canvasId: options.canvasId,
      resourceId: options.resourceId,
      ...(options.nodeId !== undefined ? { nodeId: options.nodeId } : {}),
      mediaType,
      ...(relativePath !== undefined ? { relativePath } : {})
    });
    const reference = saved.references[sha256]!;
    const payload = {
      ok: true as const,
      projectRoot,
      bindingsPath: DREAMINA_BINDINGS_REL_PATH,
      reference,
      referenceCount: Object.keys(saved.references).length,
      updatedAt: saved.updatedAt
    };
    if (jsonMode) {
      console.log(JSON.stringify(payload, null, 2));
      return;
    }
    console.log(
      `已登记参考图上传记录：sha256=${reference.sha256} canvasId=${reference.canvasId} resourceId=${reference.resourceId}${reference.nodeId ? ` nodeId=${reference.nodeId}` : ""}`
    );
  }, cliActionOptions(command)));

program
  .command("backup-media")
  .description("Copy a project's media library, outputs and media records into a backup directory with a per-file hash manifest")
  .requiredOption("--project <path>")
  .requiredOption("--out <path>", "Backup directory; must be outside the project")
  .option("--allow-non-empty", "Allow writing backup into a non-empty target directory", false)
  .action((options, command) => runCliAction(async () => {
    const result = await createMediaBackup(path.resolve(options.project), path.resolve(options.out), {
      allowNonEmpty: options.allowNonEmpty === true
    });
    console.log("备份目录：" + result.backupRoot);
    console.log("清单文件：" + result.manifestPath);
    console.log("备份文件：" + result.manifest.entries.length + " 个，共 " + result.manifest.totalBytes + " 字节");
    if (result.missingRoots.length > 0) {
      console.log("项目里还不存在的内容：" + result.missingRoots.join("、") + "（不参与本次备份）");
    }
    if (result.excluded.length > 0) {
      console.log("按规则排除：" + result.excluded.length + " 项（缓存、依赖、临时目录、凭证类文件不进备份）");
    }
    if (result.skipped.length > 0) {
      console.log("跳过无法读取的条目：" + result.skipped.length + " 项");
      for (const item of result.skipped) console.log("  [跳过] " + item);
    }
  }, cliActionOptions(command)));

program
  .command("verify-media-backup")
  .description("Verify a media backup directory against its manifest")
  .requiredOption("--backup <path>")
  .action((options, command) => runCliAction(async () => {
    const report = await verifyBackup(path.resolve(options.backup));
    for (const line of report.lines) console.log(line);
    if (!report.ok) {
      for (const issue of report.issues) {
        console.error("- [" + backupIssueKindLabels[issue.kind] + "] " + issue.message);
      }
      process.exitCode = 1;
    }
  }, cliActionOptions(command)));

program
  .command("restore-media-backup")
  .description("Restore a media backup into a directory; verifies first and never overwrites existing files unless allowed")
  .requiredOption("--backup <path>")
  .requiredOption("--to <path>", "Target project directory to restore into")
  .option("--allow-overwrite", "Overwrite files that already exist in the target directory", false)
  .option("--no-rewrite-references", "Do not rewrite absolute paths in media records to the new location")
  .action((options, command) => runCliAction(async () => {
    const backupRoot = path.resolve(options.backup);
    const targetRoot = path.resolve(options.to);
    await assertNonSymlinkDirectoryIfExists(targetRoot, "Restore target");
    const report = await withProjectFileLock(targetRoot, "project-write", () =>
      restoreMediaBackup(backupRoot, targetRoot, {
        allowOverwrite: options.allowOverwrite === true,
        rewriteReferences: options.rewriteReferences !== false
      })
    );
    for (const line of report.lines) console.log(line);
    if (!report.ok) {
      process.exitCode = 1;
    }
  }, cliActionOptions(command)));

program
  .command("check-media-references")
  .description("Check whether the file references inside media records still resolve after moving a project")
  .requiredOption("--project <path>")
  .action((options, command) => runCliAction(async () => {
    const inspection = await inspectProjectReferences(path.resolve(options.project));
    for (const line of inspection.lines) console.log(line);
    if (!inspection.valid) {
      process.exitCode = 1;
    }
  }, cliActionOptions(command)));

const contentCommand = program
  .command("content")
  .description("Maintain the content tree (03_分镜与镜头/) that holds the canonical shot and storyboard text");

contentCommand
  .command("assemble")
  .description("Refresh the overviews (02/03), shot summaries and the 04/05 prompt dispatch sheets from 03_分镜与镜头/")
  .requiredOption("--project <path>")
  .option("--force", "Also overwrite auto blocks that were edited by hand (the old content is backed up first)", false)
  .option("--dry-run", "Only report what would change, do not write anything", false)
  .option("--json", "Output assemble result as JSON", false)
  .action((options, command) => runCliAction(async () => {
    const jsonMode = isJsonEnabled(command);
    const projectRoot = path.resolve(options.project);
    const runAssemble = () =>
      assembleContentTree(projectRoot, {
        force: options.force === true,
        dryRun: options.dryRun === true
      });
    let result;
    if (options.dryRun === true) {
      result = await runAssemble();
    } else {
      await assertExistingNonSymlinkDirectory(projectRoot, "Project root");
      result = await withProjectFileLock(projectRoot, "project-write", runAssemble);
    }
    if (jsonMode) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(renderAssembleSummary(result));
    }
    if (!result.ok) {
      process.exitCode = 1;
    }
  }, cliActionOptions(command)));

contentCommand
  .command("check")
  .description("Check that 03_分镜与镜头/, the overview tables and the 04/05 prompt dispatch sheets still agree")
  .requiredOption("--project <path>")
  .option("--json", "Output consistency check result as JSON", false)
  .action((options, command) => runCliAction(async () => {
    const jsonMode = isJsonEnabled(command);
    const result = await checkContentConsistency(path.resolve(options.project));
    if (jsonMode) {
      const ok = result.issues.length === 0;
      console.log(JSON.stringify({ ok, issues: result.issues }, null, 2));
      if (!ok) {
        process.exitCode = 1;
      }
      return;
    }
    if (result.issues.length === 0) {
      console.log("内容树、总表与执行文件一致。");
      return;
    }
    for (const issue of result.issues) {
      console.error(`[${issue.code}] ${issue.message}`);
    }
    process.exitCode = 1;
  }, cliActionOptions(command)));

const roughcutCommand = program
  .command("roughcut")
  .description("Rough-cut delivery: shot order and version selection (D1), media pack (D2), JianYing draft (D3)");

roughcutCommand
  .command("plan")
  .description("Create or refresh 06_执行计划/00_粗剪顺序表.md from the content tree and media records; the cut-order column may be edited by hand")
  .requiredOption("--project <path>")
  .option("--check", "Only validate the existing plan against the content tree and media records, do not write", false)
  .option("--json", "Output rough-cut plan result as JSON", false)
  .action((options, command) => runCliAction(async () => {
    const jsonMode = isJsonEnabled(command);
    const projectRoot = path.resolve(options.project);
    let result;
    if (options.check === true) {
      result = await checkRoughCutPlan(projectRoot);
    } else {
      await assertExistingNonSymlinkDirectory(projectRoot, "Project root");
      result = await withProjectFileLock(projectRoot, "project-write", () => refreshRoughCutPlan(projectRoot));
    }
    if (jsonMode) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(renderRoughCutSummary(result));
    }
    if (!result.ok) {
      process.exitCode = 1;
    }
  }, cliActionOptions(command)));

roughcutCommand
  .command("pack")
  .description("Export the media pack (D2): per-cut-order segment folders plus a top-level manifest; read-only snapshot, never overwrites")
  .requiredOption("--project <path>")
  .requiredOption("--out <path>")
  .action((options, command) => runCliAction(async () => {
    const result = await exportMediaPack(path.resolve(options.project), path.resolve(options.out));
    for (const segment of result.segments) {
      console.log("  " + segment.directoryName + "/  " + (segment.copiedFiles.join("、") || "（缺素材，已写说明）"));
    }
    console.log("素材包清单：" + result.manifestPath);
    if (result.issues.length > 0) {
      for (const issue of result.issues) {
        console.error("! [" + issue.code + "] " + issue.message);
      }
    } else {
      console.log("素材包导出完成（只读快照，未改动项目内任何原件）。");
    }
    if (!result.ok) {
      process.exitCode = 1;
    }
  }, cliActionOptions(command)));

roughcutCommand
  .command("draft")
  .description("Generate a native JianYing 11.6 draft (D3) from the rough-cut plan: fresh ids, encrypted via the bundled jycrypto tool, registered in root_meta_info.json")
  .requiredOption("--project <path>")
  .option("--name <name>", "Draft name shown in JianYing (default avw-draft-<timestamp>)")
  .option("--jianying-dir <path>", "JianYing version directory containing videoeditor.dll (default: auto-discover; override with AVW_JIANYING_DIR)")
  .option("--drafts-root <path>", "JianYing drafts root directory (default: derived from the draft index)")
  .option("--index-file <path>", "Path of root_meta_info.json (default: %LOCALAPPDATA%\\JianyingPro\\...\\root_meta_info.json)")
  .option("--jycrypto <path>", "Path of the bundled jycrypto.exe (default: vendor/win-x64 next to the CLI)")
  .action((options, command) => runCliAction(async () => {
    const jianyingDir = options.jianyingDir !== undefined ? path.resolve(options.jianyingDir) : discoverJianyingDir();
    if (jianyingDir === null) {
      throw new CliUserError(
        "没能自动找到剪映安装目录；请用 --jianying-dir 指定剪映版本目录（形如 …\\JianyingPro\\11.6.0.14552），或设置环境变量 AVW_JIANYING_DIR。",
        undefined,
        "jianying-draft-error"
      );
    }
    const indexFilePath = options.indexFile !== undefined ? path.resolve(options.indexFile) : defaultJianyingIndexFilePath();
    if (indexFilePath === "") {
      throw new CliUserError(
        "没有可用的剪映草稿索引路径（LOCALAPPDATA 未定义）；请用 --index-file 指定 root_meta_info.json。",
        undefined,
        "jianying-draft-error"
      );
    }
    const draftsRoot = options.draftsRoot !== undefined ? path.resolve(options.draftsRoot) : await draftsRootFromIndex(indexFilePath);
    if (draftsRoot === null) {
      throw new CliUserError(
        "没能从草稿索引推断草稿根目录；请用 --drafts-root 指定（剪映「全局设置」里的草稿位置）。",
        undefined,
        "jianying-draft-error"
      );
    }
    // 默认工具位置：随包分发的 <模块目录>/vendor；源码树运行（src 或未复制的 dist）回退 <上级>/vendor。
    const defaultJycrypto = path.join(moduleDir, "vendor", "win-x64", "jycrypto.exe");
    const fallbackJycrypto = path.join(moduleDir, "..", "vendor", "win-x64", "jycrypto.exe");
    const jycryptoPath = options.jycrypto !== undefined
      ? path.resolve(options.jycrypto)
      : fs.existsSync(defaultJycrypto) ? defaultJycrypto : fallbackJycrypto;
    const result = await generateJianyingDraft({
      projectRoot: path.resolve(options.project),
      jianyingDir,
      jycryptoPath,
      draftsRoot,
      indexFilePath,
      ...(options.name !== undefined ? { draftName: options.name } : {})
    });
    console.log(renderJianyingDraftSummary(result));
    if (!result.ok) {
      process.exitCode = 1;
    }
  }, cliActionOptions(command)));

const reviewCommand = program
  .command("review")
  .description("Manage external AI review baseline and push review batches to Desktop");

reviewCommand
  .command("baseline-init")
  .description("Initialize .cranefilm/review-baseline/ before editing legacy projects without a baseline (new projects auto-initialize)")
  .requiredOption("--project <path>")
  .option("--force", "Re-snapshot current formal files as the new baseline", false)
  .option("--json", "Output result as JSON", false)
  .action((options, command) => runCliAction(async () => {
    const jsonMode = isJsonEnabled(command);
    const projectRoot = path.resolve(options.project);
    await assertExistingNonSymlinkDirectory(projectRoot, "Project root");
    const result = await initReviewBaseline(projectRoot, { force: options.force === true });
    if (jsonMode) {
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    console.log(
      result.initialized
        ? `Initialized review baseline (${result.fileCount} files): ${result.manifestRelPath}`
        : `Review baseline already exists (${result.fileCount} files): ${result.manifestRelPath}`
    );
  }, cliActionOptions(command)));

reviewCommand
  .command("push")
  .description("Push changed formal files against .cranefilm/review-baseline/ into .cranefilm/review-queue/ for Desktop review")
  .requiredOption("--project <path>")
  .requiredOption("--title <title>", "Short title summarizing this review batch")
  .requiredOption("--summary <summary>", "Intent summary for the director")
  .option("--group-note <note>", "Optional group note for the files in this batch")
  .option("--resolves <id>", "Mark open revision annotation IDs (e.g. ANN-001) as resolved; repeat or comma-separate values", collectRepeatedOption)
  .option("--json", "Output result as JSON", false)
  .action((options, command) => runCliAction(async () => {
    const jsonMode = isJsonEnabled(command);
    const projectRoot = path.resolve(options.project);
    await assertExistingNonSymlinkDirectory(projectRoot, "Project root");
    const title = String(options.title ?? "").trim();
    const summary = String(options.summary ?? "").trim();
    if (!title) {
      throw new CliUserError("--title 不能为空或全空白。", undefined, "review-invalid-argument");
    }
    if (!summary) {
      throw new CliUserError("--summary 不能为空或全空白。", undefined, "review-invalid-argument");
    }
    const { config } = await readProjectConfig(projectRoot);
    const resolves = Array.isArray(options.resolves) ? (options.resolves as string[]) : undefined;
    const result = await pushReviewBatch({
      projectRoot,
      title,
      summary,
      ...(options.groupNote ? { groupNote: options.groupNote } : {}),
      ...(resolves && resolves.length > 0 ? { resolves } : {}),
      ...(config?.pack ? { pack: config.pack } : {}),
      ...(config?.ide ? { ide: config.ide } : {})
    });
    if (jsonMode) {
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    const { batch, batchRelPath, warning, resolvedAnnotationIds, annotationWarnings } = result;
    if (warning) {
      console.warn(`⚠️ 警告：${warning}`);
    }
    const lockedCount = batch.checks.lockedOverrideConflictCount ?? 0;
    console.log(`Pushed review batch ${batch.batchId} (${batch.files.length} changed files) -> ${batchRelPath}`);
    console.log(
      `Checks: verifyIssues=${batch.checks.verifyIssueCount}, lintWarnings=${batch.checks.lintWarningCount}, stale=${batch.checks.staleCount}${lockedCount > 0 ? `, lockedConflicts=${lockedCount}` : ""}`
    );
    if (resolvedAnnotationIds && resolvedAnnotationIds.length > 0) {
      console.log(`Resolved annotations: ${resolvedAnnotationIds.join(", ")}`);
    }
    if (annotationWarnings && annotationWarnings.length > 0) {
      for (const item of annotationWarnings) {
        console.warn(`⚠️ 返修工单提醒：${item}`);
      }
    }
    if (lockedCount > 0 && batch.checks.lockedOverrideConflicts) {
      console.log(`⚠️ 锁定冲突（${lockedCount} 个镜头已在桌面端手工锁定提示词，上游分镜改动不会自动覆盖锁定文案）：`);
      for (const conflict of batch.checks.lockedOverrideConflicts) {
        const parts: string[] = [];
        if (conflict.lockedKeyframeIds.length > 0) parts.push(`关键帧 ${conflict.lockedKeyframeIds.join("、")}`);
        if (conflict.videoPromptLocked) parts.push("视频提示词");
        console.log(`  - ${conflict.shotId}: ${parts.join("；")}（${conflict.relPaths.join(", ")}）`);
      }
    }
  }, cliActionOptions(command)));

reviewCommand
  .command("annotations")
  .description("List structured director revision annotations from .cranefilm/review-annotations.json")
  .requiredOption("--project <path>")
  .option("--all", "Include resolved annotations in addition to open ones", false)
  .option("--json", "Output result as JSON", false)
  .action((options, command) => runCliAction(async () => {
    const jsonMode = isJsonEnabled(command);
    const projectRoot = path.resolve(options.project);
    await assertExistingDirectory(projectRoot, "Project root");
    const includeResolved = options.all === true;
    const result = await listReviewAnnotations(projectRoot, { includeResolved });
    if (!result.ok) {
      throw new CliUserError(result.error.message, undefined, result.error.code);
    }
    if (jsonMode) {
      console.log(
        JSON.stringify(
          {
            ok: true,
            includeResolved,
            openCount: result.openCount,
            resolvedCount: result.resolvedCount,
            totalCount: result.totalCount,
            hasLegacyNotes: result.hasLegacyNotes,
            updatedAt: result.updatedAt,
            annotationsRelPath: result.annotationsRelPath,
            markdownRelPath: result.markdownRelPath,
            annotations: result.annotations
          },
          null,
          2
        )
      );
      return;
    }
    console.log(
      `Revision annotations: open=${result.openCount}, resolved=${result.resolvedCount}${result.hasLegacyNotes ? " (has legacy free-form notes in 待返修批注.md)" : ""}`
    );
    if (result.annotations.length === 0) {
      console.log(includeResolved ? "No revision annotations found." : "No open revision annotations.");
      return;
    }
    for (const item of result.annotations) {
      const targetPart = item.fieldLabel ? `${item.relPath} (${item.fieldLabel})` : item.relPath;
      const summaryLine = item.instruction.replace(/[\r\n]+/gu, " ").trim();
      const extra =
        item.status === "resolved" && item.resolvedByBatchId
          ? ` [resolved by ${item.resolvedByBatchId}]`
          : item.reopenCount && item.reopenCount > 0
            ? ` [reopened x${item.reopenCount}]`
            : "";
      console.log(`- [${item.id}] (${item.status}) ${targetPart}: ${summaryLine}${extra}`);
    }
  }, cliActionOptions(command)));

program
  .command("new-pack")
  .description("Create a workflow pack scaffold")
  .requiredOption("--name <name>")
  .option("--allow-in-tool-repo", "Explicitly allow creating the scaffold inside the cranefilm source tree (for official pack development)", false)
  .option("--json", "Output pack scaffold result as JSON", false)
  .action((options, command) => runCliAction(async () => {
    const jsonMode = isJsonEnabled(command);
    await assertCanCreatePackScaffold(process.cwd(), resolveRepoRoot(moduleDir), {
      allowInToolRepo: options.allowInToolRepo === true
    });
    await createPackScaffold({
      targetRoot: process.cwd(),
      packName: options.name
    });
    if (jsonMode) {
      console.log(
        JSON.stringify(
          {
            ok: true,
            packName: options.name,
            packRoot: path.resolve(process.cwd(), options.name)
          },
          null,
          2
        )
      );
      return;
    }
    console.log(`Created pack scaffold ${options.name}`);
  }, cliActionOptions(command)));

function findMatchingOptionInCommandChain(cmd: Command, flagToken: string): { consumesNextArg: boolean } | null {
  const eqIndex = flagToken.indexOf("=");
  const flagName = eqIndex >= 0 ? flagToken.slice(0, eqIndex) : flagToken;
  let current: Command | null = cmd;
  while (current) {
    for (const opt of current.options) {
      if (opt.long === flagName || opt.short === flagName) {
        const takesValue = Boolean(opt.required || opt.optional);
        return { consumesNextArg: takesValue && eqIndex < 0 };
      }
    }
    current = current.parent;
  }
  return null;
}

function argvHasJsonFlag(rootCommand: Command, argv: readonly string[]): boolean {
  let hasJson = false;
  let currentCmd: Command = rootCommand;
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (token === "--") {
      break;
    }
    if (token === "-h" || token === "--help" || token === "-V" || token === "--version") {
      return false;
    }
    if (token === "--json") {
      hasJson = true;
      continue;
    }
    if (token.startsWith("-") && token.length > 1) {
      const matchedOpt = findMatchingOptionInCommandChain(currentCmd, token);
      if (matchedOpt?.consumesNextArg && i + 1 < argv.length) {
        i += 1;
      }
      continue;
    }
    const sub = currentCmd.commands.find(
      (candidate) => candidate.name() === token || candidate.aliases().includes(token)
    );
    if (sub) {
      currentCmd = sub;
      if (currentCmd.name() === "mcp-server") {
        // MCP stdio servers must never write non-JSON-RPC payloads to stdout.
        return false;
      }
    }
  }
  return hasJson;
}

function configureCommandTreeForCli(root: Command, suppressStderr: boolean): void {
  const visit = (cmd: Command): void => {
    cmd.exitOverride();
    cmd.configureOutput({
      writeErr: (str) => {
        if (!suppressStderr) {
          process.stderr.write(str);
        }
      }
    });
    for (const sub of cmd.commands) {
      visit(sub);
    }
  };
  visit(root);
}

const jsonFromArgv = argvHasJsonFlag(program, process.argv.slice(2));
configureCommandTreeForCli(program, jsonFromArgv);

try {
  await program.parseAsync(process.argv);
} catch (error) {
  if (error instanceof CommanderError) {
    if (
      error.code === "commander.helpDisplayed" ||
      error.code === "commander.version" ||
      (error.code === "commander.help" && error.exitCode === 0)
    ) {
      process.exitCode = 0;
    } else {
      if (jsonFromArgv) {
        const message = error.message.replace(/^error:\s*/iu, "").trim() || error.message;
        console.log(
          JSON.stringify(
            {
              ok: false,
              error: {
                code: error.code || "cli-parse-error",
                message
              }
            },
            null,
            2
          )
        );
      }
      process.exitCode = error.exitCode || 1;
    }
  } else {
    const message = error instanceof Error ? error.message : String(error);
    if (jsonFromArgv) {
      const code =
        error && typeof error === "object" && "code" in error && typeof (error as { code?: unknown }).code === "string"
          ? ((error as { code: string }).code.trim() || "cli-error")
          : "cli-error";
      console.log(
        JSON.stringify(
          {
            ok: false,
            error: {
              code,
              message
            }
          },
          null,
          2
        )
      );
    } else {
      console.error(`Error: ${message}`);
    }
    process.exitCode = 1;
  }
}
