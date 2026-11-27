#!/usr/bin/env node
import { confirm, input, select } from "@inquirer/prompts";
import { Command } from "commander";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { DEFAULT_PACK, DEFAULT_VIDEO_PLATFORM, PLATFORM_DISPLAY_NAMES, SUPPORTED_IDES, SUPPORTED_PLATFORMS } from "./lib/constants.js";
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
import type { WorkflowMode } from "./lib/types.js";
import { diagnoseProject } from "./lib/doctor.js";
import { analyzeImpact, analyzeImageNodeImpact, renderImpactResult } from "./lib/impact.js";
import { createProject, renderInitNextSteps } from "./lib/init.js";
import { runCliAction, runCliPrompt } from "./lib/cli-errors.js";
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
import { startMcpServer } from "./lib/mcp/server.js";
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
import { syncProject } from "./lib/sync.js";
import { verifyProject } from "./lib/verify.js";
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
import { listMediaRecords, renderMediaOverview } from "./lib/media-records.js";
import { ingestMediaFiles, renderMediaIngestSummary } from "./lib/media-ingest.js";
import { pruneMediaFiles, renderMediaPruneSummary } from "./lib/media-prune.js";
import { assembleContentTree, checkContentConsistency, renderAssembleSummary } from "./lib/content-assemble.js";
import { checkRoughCutPlan, exportMediaPack, refreshRoughCutPlan, renderRoughCutSummary } from "./lib/roughcut.js";
import {
  defaultJianyingIndexFilePath,
  discoverJianyingDir,
  draftsRootFromIndex,
  generateJianyingDraft,
  renderJianyingDraftSummary
} from "./lib/jianying-draft.js";
import { buildMigrationPreview, renderMigrationPreview } from "./lib/migration-preview.js";

const moduleDir = path.dirname(fileURLToPath(import.meta.url));

async function readProjectPack(projectRoot: string): Promise<string> {
  const { config } = await readProjectConfig(projectRoot);
  return config?.pack ?? DEFAULT_PACK;
}

const program = new Command();
program.name("ai-video-workflow").description("AI video workflow CLI");
program.version("0.1.0", "-V, --version", "显示版本号");
program.option("--debug", "Print internal stack traces for CLI errors", false);
registerLibTvCommands(program);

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
    throw new Error(`Invalid ${label}: ${value}. Expected a positive integer.`);
  }
  const parsed = Number.parseInt(value, 10);
  if (parsed < 0) {
    throw new Error(`Invalid ${label}: ${value}. Expected a positive integer.`);
  }
  return parsed;
}

function parseWorkflowMode(value: string | undefined): WorkflowMode | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!WORKFLOW_MODES.includes(value as WorkflowMode)) {
    throw new Error(`Invalid workflow mode: ${value}. Expected one of: ${WORKFLOW_MODES.join(", ")}`);
  }
  return value as WorkflowMode;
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
  .option("--force", "Explicitly allow initializing into an existing non-empty or .git directory", false)
  .action((options) => runCliAction(async () => {
    const parsedIde = parseIde(options.ide);
    const parsedImagePlatform = parsePlatform(options.image, "image platform");
    const parsedVideoPlatform = parsePlatform(options.video, "video platform");
    const parsedStartFrom = parseStartFrom(options.startFrom);

    // Static target checks run before any interactive prompt so scripted runs
    // fail fast with a single readable error instead of entering prompts first.
    const targetRoot = process.cwd();
    const projectName = options.name
      ?? (await runCliPrompt(() => input({ message: "Project directory name", default: "my-ai-video-project" }), INIT_PROMPT_CANCELLED_MESSAGE));
    await assertCanInitializeProject(targetRoot, validateSafeDirectoryName(projectName, "Project name"), options.force === true);

    const ide =
      parsedIde ??
      (await runCliPrompt(
        () => select({
          message: "Choose an AI IDE",
          choices: SUPPORTED_IDES.map((value) => ({ name: value, value }))
        }),
        INIT_PROMPT_CANCELLED_MESSAGE
      ));
    const imagePlatform =
      parsedImagePlatform ??
      (await runCliPrompt(
        () => select({
          message: "Choose the default image platform",
          choices: SUPPORTED_PLATFORMS.map((value) => ({ name: PLATFORM_DISPLAY_NAMES[value] ?? value, value }))
        }),
        INIT_PROMPT_CANCELLED_MESSAGE
      ));
    const videoPlatform =
      parsedVideoPlatform ??
      (await runCliPrompt(
        () => select({
          message: "Choose the default video platform",
          choices: SUPPORTED_PLATFORMS.map((value) => ({ name: PLATFORM_DISPLAY_NAMES[value] ?? value, value })),
          default: DEFAULT_VIDEO_PLATFORM
        }),
        INIT_PROMPT_CANCELLED_MESSAGE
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
      force: options.force === true
    });
    console.log(renderInitNextSteps({ projectName, projectRoot, ide, startFrom }));
  }, () => program.opts<{ debug?: boolean }>().debug === true));

program
  .command("sync")
  .description("Sync pack runtime files into a project")
  .requiredOption("--project <path>")
  .requiredOption("--ide <ide>")
  .action((options) => runCliAction(async () => {
    const ide = parseIde(options.ide);
    if (!ide) {
      throw new Error("Missing --ide");
    }
    await syncProject({
      repoRoot: resolveRepoRoot(moduleDir),
      projectRoot: path.resolve(options.project),
      pack: await readProjectPack(path.resolve(options.project)),
      ide
    });
    console.log("Sync complete");
  }, () => program.opts<{ debug?: boolean }>().debug === true));

program
  .command("verify")
  .description("Verify project structure and workflow contracts")
  .requiredOption("--project <path>")
  .requiredOption("--ide <ide>")
  .option("--step <n>", "Verify only completed steps up to N (0-7); skips checks that require artifacts from later steps")
  .option("--strict", "Ignore registered deviations in deviations.yaml and report all matching issues", false)
  .action((options) => runCliAction(async () => {
    const ide = parseIde(options.ide);
    if (!ide) {
      throw new Error("Missing --ide");
    }
    let step: number | undefined;
    if (options.step !== undefined) {
      const parsed = Number.parseInt(options.step, 10);
      if (!/^\d+$/.test(options.step) || parsed < 0 || parsed > 7) {
        throw new Error(`Invalid --step: ${options.step}. Expected 0-7.`);
      }
      step = parsed;
    }
    const projectRoot = path.resolve(options.project);
    let result = await verifyProject({
      projectRoot,
      ide,
      pack: await readProjectPack(projectRoot),
      step,
      strict: options.strict === true
    });
    if (!result.ok && !options.strict && process.stdin.isTTY && process.stdout.isTTY) {
      const toAdd: Array<{ rule: string; scope?: string }> = [];
      for (const issue of result.issues) {
        const answer = await confirm({
          message: `将以下问题登记为已接受偏离？\n  ${issue.code}: ${issue.message}${issue.path ? ` (${issue.path})` : ""}`,
          default: false
        });
        if (answer) {
          toAdd.push({ rule: issue.code, scope: issue.path });
        }
      }
      if (toAdd.length > 0) {
        for (const entry of toAdd) {
          try {
            await addDeviation(projectRoot, {
              rule: entry.rule,
              scope: entry.scope,
              reason: "interactively accepted",
              confirmed_by: "user"
            });
          } catch {
            // Ignore duplicates or race conditions; re-verify below will reflect the final state.
          }
        }
        result = await verifyProject({
          projectRoot,
          ide,
          pack: await readProjectPack(projectRoot),
          step,
          strict: false
        });
      }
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
      if (!(process.stdin.isTTY && process.stdout.isTTY)) {
        console.error(
          `Hint: Run doctor --project ${projectRoot} --ide ${ide} to diagnose these issues, or register an accepted deviation with deviation add --rule <code>.`
        );
      }
      process.exitCode = 1;
      return;
    }
    if (result.warnings?.length) {
      console.log(`Warnings (${result.warnings.length}, non-blocking):`);
      for (const warning of result.warnings) {
        console.log(`- ${warning.code}: ${warning.message}${warning.path ? ` (${warning.path})` : ""}`);
      }
    }
    console.log("Verification passed");
  }, () => program.opts<{ debug?: boolean }>().debug === true));

program
  .command("doctor")
  .description("Diagnose project verification failures")
  .requiredOption("--project <path>")
  .requiredOption("--ide <ide>")
  .action((options) => runCliAction(async () => {
    const ide = parseIde(options.ide);
    if (!ide) {
      throw new Error("Missing --ide");
    }
    const result = await verifyProject({
      projectRoot: path.resolve(options.project),
      ide,
      pack: await readProjectPack(path.resolve(options.project))
    });
    const { config } = await readProjectConfig(path.resolve(options.project));
    console.log(await diagnoseProject({ issues: result.issues, warnings: result.warnings, defaultVideoPlatform: config?.platforms.video.default }));
    if (!result.ok) {
      process.exitCode = 1;
    }
  }, () => program.opts<{ debug?: boolean }>().debug === true));

program
  .command("impact")
  .description("Find files likely affected by a keyword or a LibTV image node")
  .requiredOption("--project <path>")
  .option("--image <node>", "LibTV image node id to trace from .libtv/state.json to downstream Step 4/5 files")
  .argument("[keyword]", "Keyword to search, e.g. a character name, scene, color, or motif")
  .action((keyword, options) => runCliAction(async () => {
    const projectRoot = path.resolve(options.project);
    await assertExistingDirectory(projectRoot, "Project root");
    if (options.image) {
      const result = await analyzeImageNodeImpact(projectRoot, options.image);
      console.log(renderImpactResult(result));
      return;
    }
    if (!keyword) {
      throw new Error("Impact requires either a keyword or --image <node>.");
    }
    const result = await analyzeImpact(projectRoot, keyword);
    console.log(renderImpactResult(result));
  }, () => program.opts<{ debug?: boolean }>().debug === true));

const deviation = program.command("deviation").description("Manage accepted workflow deviations");

deviation
  .command("add")
  .description("Register an accepted deviation so verify does not treat it as a failure")
  .requiredOption("--project <path>")
  .requiredOption("--rule <code>", "Verification issue code to accept, e.g. missing-character-triview")
  .option("--scope <path>", "Project-relative file path, directory prefix, or path#anchor to narrow the deviation")
  .option("--reason <text>", "Why this deviation is accepted")
  .option("--by <text>", "Who confirmed the deviation")
  .action((options) => runCliAction(async () => {
    const projectRoot = path.resolve(options.project);
    await assertExistingDirectory(projectRoot, "Project root");
    const deviations = await addDeviation(projectRoot, {
      rule: options.rule,
      scope: options.scope,
      reason: options.reason,
      confirmed_by: options.by
    });
    console.log(`Added deviation: ${options.rule}${options.scope ? ` [${options.scope}]` : ""}`);
    console.log(renderDeviations(deviations));
  }, () => program.opts<{ debug?: boolean }>().debug === true));

deviation
  .command("remove")
  .description("Remove a previously accepted deviation")
  .requiredOption("--project <path>")
  .requiredOption("--rule <code>")
  .option("--scope <path>", "Must match the scope used when adding")
  .action((options) => runCliAction(async () => {
    const projectRoot = path.resolve(options.project);
    await assertExistingDirectory(projectRoot, "Project root");
    const deviations = await removeDeviation(projectRoot, options.rule, options.scope);
    console.log(`Removed deviation: ${options.rule}${options.scope ? ` [${options.scope}]` : ""}`);
    console.log(renderDeviations(deviations));
  }, () => program.opts<{ debug?: boolean }>().debug === true));

deviation
  .command("list")
  .description("List registered deviations")
  .requiredOption("--project <path>")
  .action((options) => runCliAction(async () => {
    const projectRoot = path.resolve(options.project);
    await assertExistingDirectory(projectRoot, "Project root");
    const result = await readDeviations(projectRoot);
    for (const issue of result.issues) {
      console.error(`- ${issue.code}: ${issue.message}`);
      process.exitCode = 1;
    }
    if (result.issues.length > 0) {
      return;
    }
    console.log(renderDeviations(result));
  }, () => program.opts<{ debug?: boolean }>().debug === true));

deviation
  .command("set-mode")
  .description("Set the project workflow mode: standard, scene-basis, minimal-video, or hybrid")
  .requiredOption("--project <path>")
  .requiredOption("--mode <mode>", "standard, scene-basis, minimal-video, or hybrid")
  .action((options) => runCliAction(async () => {
    const mode = parseWorkflowMode(options.mode);
    if (!mode) {
      throw new Error("Missing --mode");
    }
    const projectRoot = path.resolve(options.project);
    await assertExistingDirectory(projectRoot, "Project root");
    const result = await setWorkflowMode(projectRoot, mode);
    console.log(`Set workflow mode: ${mode}`);
    console.log(renderDeviations(result));
  }, () => program.opts<{ debug?: boolean }>().debug === true));

deviation
  .command("set-shot-mode")
  .description("Set a per-shot workflow mode")
  .requiredOption("--project <path>")
  .requiredOption("--shot <id>", "Shot id such as shot-002")
  .requiredOption("--mode <mode>", "standard, scene-basis, minimal-video, or hybrid")
  .option("--reason <text>", "Why this shot uses a different mode")
  .action((options) => runCliAction(async () => {
    const mode = parseWorkflowMode(options.mode);
    if (!mode) {
      throw new Error("Missing --mode");
    }
    const projectRoot = path.resolve(options.project);
    await assertExistingDirectory(projectRoot, "Project root");
    const result = await setShotMode(projectRoot, options.shot, mode, options.reason);
    console.log(`Set shot mode: ${options.shot} -> ${mode}`);
    console.log(renderDeviations(result));
  }, () => program.opts<{ debug?: boolean }>().debug === true));

deviation
  .command("remove-shot-mode")
  .description("Remove a per-shot workflow mode")
  .requiredOption("--project <path>")
  .requiredOption("--shot <id>")
  .action((options) => runCliAction(async () => {
    const projectRoot = path.resolve(options.project);
    await assertExistingDirectory(projectRoot, "Project root");
    const result = await removeShotMode(projectRoot, options.shot);
    console.log(`Removed shot mode: ${options.shot}`);
    console.log(renderDeviations(result));
  }, () => program.opts<{ debug?: boolean }>().debug === true));


program
  .command("mcp-context")
  .description("Print read-only MCP project context as JSON")
  .requiredOption("--project <path>")
  .action((options) => runCliAction(async () => {
    const context = await buildMcpContext({
      projectRoot: path.resolve(options.project),
      pack: await readProjectPack(path.resolve(options.project))
    });
    console.log(JSON.stringify(context, null, 2));
  }, () => program.opts<{ debug?: boolean }>().debug === true));

program
  .command("mcp-server")
  .description("Start a read-only MCP stdio server for a project")
  .requiredOption("--project <path>")
  .action((options) => runCliAction(async () => {
    await startMcpServer({
      projectRoot: path.resolve(options.project),
      pack: await readProjectPack(path.resolve(options.project)),
      ide: "codex"
    });
  }, () => program.opts<{ debug?: boolean }>().debug === true));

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
  .option("--dry-run", "Print planned research archive writes without creating files", false)
  .action((options) => runCliAction(async () => {
    const platform = parseResearchPlatform(options.platform) ?? "auto";
    const runtime = parseResearchRuntime(options.runtime) ?? "auto";
    const commentLimit = parsePositiveInteger(options.commentLimit, "comment-limit", 10);
    const result = await ingestResearchSource({
      projectRoot: path.resolve(options.project),
      source: options.source,
      platform,
      runtime,
      withComments: options.withComments === true,
      commentLimit,
      dryRun: options.dryRun === true
    });
    console.log(renderResearchIngestSummary(result));
  }, () => program.opts<{ debug?: boolean }>().debug === true));

research
  .command("inbox")
  .description("Normalize manually collected Step 0 inbox files into source cards")
  .requiredOption("--project <path>")
  .option("--dry-run", "Print planned inbox archive writes without creating files", false)
  .action((options) => runCliAction(async () => {
    const result = await ingestResearchInbox({
      projectRoot: path.resolve(options.project),
      dryRun: options.dryRun === true
    });
    console.log(renderResearchInboxSummary(result));
  }, () => program.opts<{ debug?: boolean }>().debug === true));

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
  .action((options) => runCliAction(async () => {
    assertSingleObsidianTarget({
      outRoot: options.out,
      inProjectView: options.inProjectView,
      targetLabel: "--out"
    });
    const projectRoot = path.resolve(options.project);
    const outRoot = options.inProjectView ? resolveInProjectObsidianView(projectRoot) : path.resolve(options.out);
    const result = await exportObsidianVault({
      projectRoot,
      outRoot,
      force: options.force,
      includePluginRecipes: options.pluginRecipes === true,
      includeObsidianUi: options.includeObsidianUi,
      dryRun: options.dryRun,
      inProjectView: options.inProjectView
    });
    console.log(formatObsidianExportSummary(result));
    if (options.dryRun) {
      console.log(`Dry run complete for Obsidian vault projection at ${result.vaultRoot}; no files were written.`);
    } else {
      console.log(`Exported Obsidian vault projection to ${result.vaultRoot}`);
    }
  }, () => program.opts<{ debug?: boolean }>().debug === true));

program
  .command("verify-obsidian")
  .description("Verify an Obsidian vault projection")
  .requiredOption("--project <path>")
  .option("--vault <path>")
  .option("--in-project-view", "Use <project>/_views/obsidian as the Obsidian vault projection", false)
  .action((options) => runCliAction(async () => {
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
    if (!result.ok) {
      for (const issue of result.issues) {
        console.error(`- ${issue.code}: ${issue.message}${issue.path ? ` (${issue.path})` : ""}`);
      }
      process.exitCode = 1;
      return;
    }
    console.log("Obsidian projection verification passed");
  }, () => program.opts<{ debug?: boolean }>().debug === true));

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
  .action((options) => runCliAction(async () => {
    const filter = parseCleanViewFilter({
      kinds: options.kind,
      steps: options.step,
      shots: options.shot,
      dirs: options.dir,
      properties: options.property
    });
    const result = await cleanInProjectObsidianView({
      projectRoot: path.resolve(options.project),
      dryRun: options.dryRun,
      filter
    });
    console.log(renderCleanViewSummary(result));
    if (options.dryRun) {
      console.log("Dry run complete for in-project Obsidian view cleanup; no files were deleted.");
    }
  }, () => program.opts<{ debug?: boolean }>().debug === true));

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
  .action((options) => runCliAction(async () => {
    const ide = parseIde(options.ide);
    const filter = parseCleanViewFilter({
      kinds: options.kind,
      steps: options.step,
      shots: options.shot,
      dirs: options.dir,
      properties: options.property
    });
    const result = await rebuildInProjectObsidianView({
      repoRoot: resolveRepoRoot(moduleDir),
      projectRoot: path.resolve(options.project),
      ide,
      dryRun: options.dryRun,
      includeObsidianUi: options.includeObsidianUi,
      includePluginRecipes: options.pluginRecipes === true,
      skipSync: options.skipSync,
      filter
    });
    console.log(renderRebuildViewSummary(result));
    if (options.dryRun) {
      console.log("Dry run complete for in-project Obsidian view rebuild; no files were written or deleted.");
    }
  }, () => program.opts<{ debug?: boolean }>().debug === true));

program
  .command("media-list")
  .description("List media records with platform, download, review and selection states kept separate")
  .requiredOption("--project <path>")
  .action((options) => runCliAction(async () => {
    const records = await listMediaRecords(path.resolve(options.project));
    console.log(renderMediaOverview(records));
  }, () => program.opts<{ debug?: boolean }>().debug === true));

const mediaCommand = program
  .command("media")
  .description("收编外部素材、查看四态记录并安全清理已废弃的大文件");

mediaCommand
  .command("ingest")
  .description("把手动下载的本地图片或视频按稳定编号收编进项目的 _媒体/ 并写素材记录")
  .requiredOption("--project <path>")
  .requiredOption("--target <target>", "目标对象，如 镜头-001/关键帧-01、镜头-001、@阿岚三视图；可重复", collectRepeatedOption)
  .requiredOption("--file <path>", "本地源文件，可重复 2~3 个小批量", collectRepeatedOption)
  .option("--note <text>", "写入候选说明的补充文字")
  .option("--dry-run", "只预览归档路径与记录，不复制文件、不写记录", false)
  .action((options) => runCliAction(async () => {
    const result = await ingestMediaFiles({
      projectRoot: path.resolve(options.project),
      targets: options.target,
      files: options.file,
      dryRun: options.dryRun === true,
      ...(options.note ? { note: options.note } : {})
    });
    console.log(renderMediaIngestSummary(result));
    if (options.dryRun) {
      console.log("Dry run complete; no files were copied or written.");
    }
  }, () => program.opts<{ debug?: boolean }>().debug === true));

mediaCommand
  .command("prune")
  .description("只清理已审不可用且未选用的本地大文件，保留候选元数据与远端地址")
  .requiredOption("--project <path>")
  .option("--dry-run", "只预览待清理文件，不删除、不改写记录", false)
  .option("--yes", "确认执行删除；不使用此参数时需要交互式确认", false)
  .option("--keep-recent <n>", "每条记录保留最近 N 轮（默认 0）", "0")
  .action((options) => runCliAction(async () => {
    if (options.dryRun !== true && options.yes !== true) {
      await runCliPrompt(
        () => confirm({ message: "确认删除符合条件的本地素材文件？", default: false }),
        "非交互环境必须显式传 --yes 或 --dry-run。"
      );
    }
    const result = await pruneMediaFiles({
      projectRoot: path.resolve(options.project),
      dryRun: options.dryRun === true,
      keepRecentVersions: parsePositiveInteger(options.keepRecent, "keep-recent", 0)
    });
    console.log(renderMediaPruneSummary(result));
    if (options.dryRun) {
      console.log("Dry run complete; no files were deleted and no records were changed.");
    }
  }, () => program.opts<{ debug?: boolean }>().debug === true));

program
  .command("backup-media")
  .description("Copy a project's media library, outputs and media records into a backup directory with a per-file hash manifest")
  .requiredOption("--project <path>")
  .requiredOption("--out <path>", "Backup directory; must be outside the project")
  .action((options) => runCliAction(async () => {
    const result = await createMediaBackup(path.resolve(options.project), path.resolve(options.out));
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
  }, () => program.opts<{ debug?: boolean }>().debug === true));

program
  .command("verify-media-backup")
  .description("Verify a media backup directory against its manifest")
  .requiredOption("--backup <path>")
  .action((options) => runCliAction(async () => {
    const report = await verifyBackup(path.resolve(options.backup));
    for (const line of report.lines) console.log(line);
    if (!report.ok) {
      for (const issue of report.issues) {
        console.error("- [" + backupIssueKindLabels[issue.kind] + "] " + issue.message);
      }
      process.exitCode = 1;
    }
  }, () => program.opts<{ debug?: boolean }>().debug === true));

program
  .command("restore-media-backup")
  .description("Restore a media backup into a directory; verifies first and never overwrites existing files unless allowed")
  .requiredOption("--backup <path>")
  .requiredOption("--to <path>", "Target project directory to restore into")
  .option("--allow-overwrite", "Overwrite files that already exist in the target directory", false)
  .option("--no-rewrite-references", "Do not rewrite absolute paths in media records to the new location")
  .action((options) => runCliAction(async () => {
    const report = await restoreMediaBackup(path.resolve(options.backup), path.resolve(options.to), {
      allowOverwrite: options.allowOverwrite === true,
      rewriteReferences: options.rewriteReferences !== false
    });
    for (const line of report.lines) console.log(line);
    if (!report.ok) {
      process.exitCode = 1;
    }
  }, () => program.opts<{ debug?: boolean }>().debug === true));

program
  .command("check-media-references")
  .description("Check whether the file references inside media records still resolve after moving a project")
  .requiredOption("--project <path>")
  .action((options) => runCliAction(async () => {
    const inspection = await inspectProjectReferences(path.resolve(options.project));
    for (const line of inspection.lines) console.log(line);
    if (!inspection.valid) {
      process.exitCode = 1;
    }
  }, () => program.opts<{ debug?: boolean }>().debug === true));

const contentCommand = program
  .command("content")
  .description("Maintain the content tree (内容/) that holds the canonical shot and storyboard text");

contentCommand
  .command("assemble")
  .description("Refresh the shot overview, storyboard overview, shot summaries and the 04/05 execution files from 内容/")
  .requiredOption("--project <path>")
  .option("--force", "Also overwrite auto blocks that were edited by hand (the old content is backed up first)", false)
  .option("--dry-run", "Only report what would change, do not write anything", false)
  .action((options) => runCliAction(async () => {
    const result = await assembleContentTree(path.resolve(options.project), {
      force: options.force === true,
      dryRun: options.dryRun === true
    });
    console.log(renderAssembleSummary(result));
    if (!result.ok) {
      process.exitCode = 1;
    }
  }, () => program.opts<{ debug?: boolean }>().debug === true));

contentCommand
  .command("check")
  .description("Check that the content tree, the overview tables and the 04/05 execution files still agree")
  .requiredOption("--project <path>")
  .action((options) => runCliAction(async () => {
    const result = await checkContentConsistency(path.resolve(options.project));
    if (result.issues.length === 0) {
      console.log("内容树、总表与执行文件一致。");
      return;
    }
    for (const issue of result.issues) {
      console.log(`[${issue.code}] ${issue.message}`);
    }
    process.exitCode = 1;
  }, () => program.opts<{ debug?: boolean }>().debug === true));

contentCommand
  .command("migrate")
  .description("Move legacy 03/04/05 text into the content tree and keep a read-only snapshot of the old files")
  .requiredOption("--project <path>")
  .option("--preview", "Only show the per-file migration plan, write nothing", false)
  .option("--apply", "Write the migration (requires --yes)", false)
  .option("--yes", "Confirm the migration described by the preview", false)
  .action((options) => runCliAction(async () => {
    const projectRoot = path.resolve(options.project);
    const preview = await buildMigrationPreview(projectRoot);
    console.log(renderMigrationPreview(preview));
    // 不认识的格式版本属于「拒绝」，不是「可预览的问题」：命令必须报错退出，
    // 不能降级猜测，也不能让调用方以为拿到了可执行的迁移计划。
    if (preview.issues.some((issue) => issue.code === "unsupported-content-format")) {
      console.error("项目声明了本工具还不支持的内容树格式版本，迁移不会执行。请升级工具或改回受支持的版本。");
      process.exitCode = 1;
      return;
    }
    if (options.apply === true) {
      if (options.yes !== true) {
        console.error("迁移会写入文件。确认无误后请加 --yes 再执行。");
        process.exitCode = 1;
        return;
      }
      if (preview.issues.length > 0) {
        console.error("预览里还有冲突或问题，先处理完再执行迁移。");
        process.exitCode = 1;
        return;
      }
      const { applyMigration } = await import("./lib/migration-preview.js");
      const applied = await applyMigration(projectRoot, preview);
      console.log(applied.summary);
      if (!applied.ok) process.exitCode = 1;
    }
  }, () => program.opts<{ debug?: boolean }>().debug === true));

const roughcutCommand = program
  .command("roughcut")
  .description("Rough-cut delivery: shot order and version selection (D1), media pack (D2), JianYing draft (D3)");

roughcutCommand
  .command("plan")
  .description("Create or refresh 06_执行计划/00_粗剪顺序表.md from the content tree and media records; the cut-order column may be edited by hand")
  .requiredOption("--project <path>")
  .option("--check", "Only validate the existing plan against the content tree and media records, do not write", false)
  .action((options) => runCliAction(async () => {
    const projectRoot = path.resolve(options.project);
    const result = options.check === true ? await checkRoughCutPlan(projectRoot) : await refreshRoughCutPlan(projectRoot);
    console.log(renderRoughCutSummary(result));
    if (!result.ok) {
      process.exitCode = 1;
    }
  }, () => program.opts<{ debug?: boolean }>().debug === true));

roughcutCommand
  .command("pack")
  .description("Export the media pack (D2): per-cut-order segment folders plus a top-level manifest; read-only snapshot, never overwrites")
  .requiredOption("--project <path>")
  .requiredOption("--out <path>")
  .action((options) => runCliAction(async () => {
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
  }, () => program.opts<{ debug?: boolean }>().debug === true));

roughcutCommand
  .command("draft")
  .description("Generate a native JianYing 11.6 draft (D3) from the rough-cut plan: fresh ids, encrypted via the bundled jycrypto tool, registered in root_meta_info.json")
  .requiredOption("--project <path>")
  .option("--name <name>", "Draft name shown in JianYing (default avw-draft-<timestamp>)")
  .option("--jianying-dir <path>", "JianYing version directory containing videoeditor.dll (default: auto-discover; override with AVW_JIANYING_DIR)")
  .option("--drafts-root <path>", "JianYing drafts root directory (default: derived from the draft index)")
  .option("--index-file <path>", "Path of root_meta_info.json (default: %LOCALAPPDATA%\\JianyingPro\\...\\root_meta_info.json)")
  .option("--jycrypto <path>", "Path of the bundled jycrypto.exe (default: vendor/win-x64 next to the CLI)")
  .action((options) => runCliAction(async () => {
    const jianyingDir = options.jianyingDir !== undefined ? path.resolve(options.jianyingDir) : discoverJianyingDir();
    if (jianyingDir === null) {
      console.error("! [jianying-draft-error] 没能自动找到剪映安装目录；请用 --jianying-dir 指定剪映版本目录（形如 …\\JianyingPro\\11.6.0.14552），或设置环境变量 AVW_JIANYING_DIR。");
      process.exitCode = 1;
      return;
    }
    const indexFilePath = options.indexFile !== undefined ? path.resolve(options.indexFile) : defaultJianyingIndexFilePath();
    if (indexFilePath === "") {
      console.error("! [jianying-draft-error] 没有可用的剪映草稿索引路径（LOCALAPPDATA 未定义）；请用 --index-file 指定 root_meta_info.json。");
      process.exitCode = 1;
      return;
    }
    const draftsRoot = options.draftsRoot !== undefined ? path.resolve(options.draftsRoot) : await draftsRootFromIndex(indexFilePath);
    if (draftsRoot === null) {
      console.error("! [jianying-draft-error] 没能从草稿索引推断草稿根目录；请用 --drafts-root 指定（剪映「全局设置」里的草稿位置）。");
      process.exitCode = 1;
      return;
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
  }, () => program.opts<{ debug?: boolean }>().debug === true));

program
  .command("new-pack")
  .description("Create a workflow pack scaffold")
  .requiredOption("--name <name>")
  .option("--allow-in-tool-repo", "Explicitly allow creating the scaffold inside the ai-video-workflow source tree (for official pack development)", false)
  .action((options) => runCliAction(async () => {
    await assertCanCreatePackScaffold(process.cwd(), resolveRepoRoot(moduleDir), {
      allowInToolRepo: options.allowInToolRepo === true
    });
    await createPackScaffold({
      targetRoot: process.cwd(),
      packName: options.name
    });
    console.log(`Created pack scaffold ${options.name}`);
  }, () => program.opts<{ debug?: boolean }>().debug === true));

await program.parseAsync(process.argv);
