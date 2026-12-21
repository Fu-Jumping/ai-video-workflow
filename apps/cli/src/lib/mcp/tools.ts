import { z } from "zod";

import { explainIssue, type ExplainIssueOptions } from "../doctor.js";
import { readProjectConfig } from "../project-config.js";
import { listReviewAnnotations, pushReviewBatch } from "../review-queue.js";
import type { Ide, VerificationIssue } from "../types.js";
import { verifyProject } from "../verify.js";
import {
  buildMcpContext,
  buildMcpLibtvContext,
  createMcpPathSanitizer,
  type McpShotContext,
  type McpShotOverridesSummary
} from "./context.js";
import { buildMcpProjectSummary } from "./resources.js";

export interface BuildMcpToolsOptions {
  projectRoot: string;
  pack: string;
  ide: Ide;
}

export interface McpToolDefinition {
  name: string;
  description: string;
  readOnly: boolean;
  inputSchema?: Record<string, z.ZodTypeAny>;
  handler: (input?: Record<string, unknown>) => Promise<unknown>;
}

export interface McpShotListSummaryItem {
  id: string;
  sceneId?: string;
  groupId: string;
  title: string;
  storyboardCount: number;
  keyframeCount: number;
  storyboardPath: string;
  effectiveKeyframeSkipped?: boolean;
  overrides?: McpShotOverridesSummary;
}

export interface McpListShotsResult {
  total: number;
  offset: number;
  limit: number;
  hasMore: boolean;
  items: Array<McpShotListSummaryItem | McpShotContext>;
}

const listShotsInputSchema = {
  sceneId: z.string().trim().optional().describe("Optional scene id filter such as scene-001."),
  groupId: z.string().trim().optional().describe("Optional shot group id filter such as group-001."),
  query: z.string().trim().optional().describe("Optional case-insensitive substring match against shot id or title."),
  hasOverrides: z.boolean().optional().describe("Optional filter for shots with Desktop overrides or manual prompt locks."),
  offset: z.number().int().min(0).optional().describe("Pagination offset (default 0)."),
  limit: z.number().int().min(1).max(200).optional().describe("Page size (default 50, max 200)."),
  detail: z.enum(["summary", "full"]).optional().describe("Item detail mode: 'summary' (default) or 'full'.")
};

const runProjectVerifyInputSchema = {
  step: z.number().int().min(0).max(7).optional().describe("Optional step filter 0-7 to verify up to that step."),
  strict: z.boolean().optional().describe("When true, ignore accepted deviations in deviations.yaml."),
  includeAdvice: z.boolean().optional().describe("When true, attach doctor issue group and actionable advice to each issue.")
};

const listOpenAnnotationsInputSchema = {
  includeResolved: z
    .boolean()
    .optional()
    .describe("When true, include resolved annotations in addition to open ones (default false).")
};

const reviewPushInputSchema = {
  title: z.string().trim().min(1, "title must not be blank").describe("Short review batch title summarizing the change."),
  summary: z.string().trim().min(1, "summary must not be blank").describe("Intent summary for the director."),
  groupNote: z.string().optional().describe("Optional group note for this batch."),
  resolves: z
    .array(z.string().trim().min(1))
    .optional()
    .describe("Optional revision annotation IDs (e.g. ['ANN-001']) resolved by this batch.")
};

function toShotSummaryItem(shot: McpShotContext): McpShotListSummaryItem {
  const storyboardCount = shot.storyboards ? shot.storyboards.length : 0;
  const keyframeCount = shot.storyboards
    ? shot.storyboards.reduce((sum, sb) => sum + sb.keyframes.length, 0)
    : shot.sourcePaths.imagePrompts.length;
  return {
    id: shot.id,
    ...(shot.sceneId ? { sceneId: shot.sceneId } : {}),
    groupId: shot.groupId,
    title: shot.title,
    storyboardCount,
    keyframeCount,
    storyboardPath: shot.sourcePaths.storyboard,
    ...(shot.effectiveKeyframeSkipped ? { effectiveKeyframeSkipped: shot.effectiveKeyframeSkipped } : {}),
    ...(shot.overrides ? { overrides: shot.overrides } : {})
  };
}

export function buildMcpTools(options: BuildMcpToolsOptions): McpToolDefinition[] {
  const tools: McpToolDefinition[] = [
    {
      name: "get_project_summary",
      description: "Return the lightweight read-only MCP project summary matching ai-video-workflow://project/summary.",
      readOnly: true,
      handler: async () => {
        const context = await buildMcpContext({ projectRoot: options.projectRoot, pack: options.pack });
        return buildMcpProjectSummary(context);
      }
    },
    {
      name: "get_libtv_status",
      description: "Return read-only LibTV execution status from .libtv/state.json.",
      readOnly: true,
      handler: async () => buildMcpLibtvContext(options.projectRoot)
    },
    {
      name: "list_shots",
      description: "List project shots with optional filtering, pagination, and summary/full detail views.",
      readOnly: true,
      inputSchema: listShotsInputSchema,
      handler: async (input): Promise<McpListShotsResult> => {
        const parsed = z.object(listShotsInputSchema).parse(input ?? {});
        const context = await buildMcpContext({ projectRoot: options.projectRoot, pack: options.pack });

        const sceneFilter = parsed.sceneId?.toLowerCase();
        const groupFilter = parsed.groupId?.toLowerCase();
        const queryFilter = parsed.query?.toLowerCase();

        const filtered = context.shots.filter((shot) => {
          if (sceneFilter && shot.sceneId?.toLowerCase() !== sceneFilter) {
            return false;
          }
          if (groupFilter && shot.groupId.toLowerCase() !== groupFilter) {
            return false;
          }
          if (
            queryFilter &&
            !shot.id.toLowerCase().includes(queryFilter) &&
            !shot.title.toLowerCase().includes(queryFilter)
          ) {
            return false;
          }
          if (parsed.hasOverrides !== undefined && Boolean(shot.overrides) !== parsed.hasOverrides) {
            return false;
          }
          return true;
        });

        const total = filtered.length;
        const offset = parsed.offset ?? 0;
        const limit = parsed.limit ?? 50;
        const detail = parsed.detail ?? "summary";
        const page = filtered.slice(offset, offset + limit);
        const hasMore = offset + page.length < total;
        const items = detail === "full" ? page : page.map(toShotSummaryItem);

        return { total, offset, limit, hasMore, items };
      }
    },
    {
      name: "get_shot_context",
      description: "Return read-only context for one shot.",
      readOnly: true,
      inputSchema: {
        shotId: z.string().describe("Shot id such as shot-001.")
      },
      handler: async (input) => {
        const shotId = typeof input?.shotId === "string" ? input.shotId : "";
        const context = await buildMcpContext({ projectRoot: options.projectRoot, pack: options.pack });
        const shot = context.shots.find((candidate) => candidate.id === shotId);
        if (!shot) {
          throw new Error(`Unknown shotId: ${shotId}`);
        }
        return shot;
      }
    },
    {
      name: "run_project_verify",
      description: "Run project verification and return issues without repairing files.",
      readOnly: true,
      inputSchema: runProjectVerifyInputSchema,
      handler: async (input) => {
        const parsed = z.object(runProjectVerifyInputSchema).parse(input ?? {});
        const result = await verifyProject({
          projectRoot: options.projectRoot,
          ide: options.ide,
          pack: options.pack,
          ...(parsed.step !== undefined ? { step: parsed.step } : {}),
          ...(parsed.strict !== undefined ? { strict: parsed.strict } : {})
        });
        const sanitizer = createMcpPathSanitizer(options.projectRoot);
        const includeAdvice = parsed.includeAdvice === true;
        let explainOptions: ExplainIssueOptions | undefined;
        if (includeAdvice) {
          const { config } = await readProjectConfig(options.projectRoot);
          if (config?.platforms?.video) {
            explainOptions = {
              defaultVideoPlatform: config.platforms.video.default,
              ...(config.platforms.video.model ? { defaultVideoModel: config.platforms.video.model } : {})
            };
          }
        }
        const sanitizeIssue = (
          issue: VerificationIssue
        ): VerificationIssue & { group?: string; advice?: string[] } => {
          const base: VerificationIssue = {
            ...issue,
            ...(issue.path !== undefined ? { path: sanitizer.sanitizePath(issue.path) } : {}),
            message: sanitizer.sanitizeText(issue.message)
          };
          if (!includeAdvice) {
            return base;
          }
          const explanation = explainIssue(base, explainOptions);
          return {
            ...base,
            group: sanitizer.sanitizeText(explanation.group),
            advice: explanation.advice.map((line) => sanitizer.sanitizeText(line))
          };
        };
        return {
          ...result,
          issues: result.issues.map(sanitizeIssue),
          ...(result.warnings ? { warnings: result.warnings.map(sanitizeIssue) } : {}),
          ...(result.acceptedDeviations ? { acceptedDeviations: result.acceptedDeviations.map(sanitizeIssue) } : {})
        };
      }
    },
    {
      name: "list_open_annotations",
      description:
        "Read structured director revision annotations directly from .avw/review-annotations.json without scanning the content tree.",
      readOnly: true,
      inputSchema: listOpenAnnotationsInputSchema,
      handler: async (input) => {
        const parsed = z.object(listOpenAnnotationsInputSchema).parse(input ?? {});
        const listed = await listReviewAnnotations(options.projectRoot, {
          includeResolved: parsed.includeResolved === true
        });
        if (!listed.ok) {
          throw new Error(listed.error.message);
        }
        const sanitizer = createMcpPathSanitizer(options.projectRoot);
        return sanitizer.sanitizeUnknownDeep({
          openCount: listed.openCount,
          resolvedCount: listed.resolvedCount,
          totalCount: listed.totalCount,
          hasLegacyNotes: listed.hasLegacyNotes,
          updatedAt: listed.updatedAt,
          annotationsRelPath: listed.annotationsRelPath,
          markdownRelPath: listed.markdownRelPath,
          annotations: listed.annotations
        });
      }
    },
    {
      name: "review_push",
      description:
        "Push formal file edits against .avw/review-baseline/ into .avw/review-queue/ with verify, prompt-linter, and freshness checks for Desktop review; optionally mark matching open revision annotations resolved via resolves.",
      readOnly: false,
      inputSchema: reviewPushInputSchema,
      handler: async (input) => {
        const parsed = z.object(reviewPushInputSchema).parse(input ?? {});
        const result = await pushReviewBatch({
          projectRoot: options.projectRoot,
          pack: options.pack,
          ide: options.ide,
          title: parsed.title,
          summary: parsed.summary,
          ...(parsed.groupNote ? { groupNote: parsed.groupNote } : {}),
          ...(parsed.resolves && parsed.resolves.length > 0 ? { resolves: parsed.resolves } : {})
        });
        const sanitizer = createMcpPathSanitizer(options.projectRoot);
        return sanitizer.sanitizeUnknownDeep(result);
      }
    }
  ];

  return tools.sort((a, b) => a.name.localeCompare(b.name));
}
