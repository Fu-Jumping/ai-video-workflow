import path from "node:path";
import { z } from "zod";

import { pushReviewBatch } from "../review-queue.js";
import type { Ide, VerificationIssue } from "../types.js";
import { verifyProject } from "../verify.js";
import { buildMcpContext, redactLocalPathsForMcp } from "./context.js";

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

const reviewPushInputSchema = {
  title: z.string().trim().min(1, "title must not be blank").describe("Short review batch title summarizing the change."),
  summary: z.string().trim().min(1, "summary must not be blank").describe("Intent summary for the director."),
  groupNote: z.string().optional().describe("Optional group note for this batch.")
};

export function buildMcpTools(options: BuildMcpToolsOptions): McpToolDefinition[] {
  const tools: McpToolDefinition[] = [
    {
      name: "get_project_summary",
      description: "Return the read-only MCP project summary.",
      readOnly: true,
      handler: async () => buildMcpContext({ projectRoot: options.projectRoot, pack: options.pack })
    },
    {
      name: "get_libtv_status",
      description: "Return read-only LibTV execution status from .libtv/state.json.",
      readOnly: true,
      handler: async () => {
        const context = await buildMcpContext({ projectRoot: options.projectRoot, pack: options.pack });
        return context.libtv;
      }
    },
    {
      name: "list_shots",
      description: "Return shot ids, titles, and source path references.",
      readOnly: true,
      handler: async () => {
        const context = await buildMcpContext({ projectRoot: options.projectRoot, pack: options.pack });
        return context.shots;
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
      handler: async () => {
        const result = await verifyProject({ projectRoot: options.projectRoot, ide: options.ide, pack: options.pack });
        const resolvedRoot = path.resolve(options.projectRoot);
        const normalizeCompare = (target: string): string =>
          process.platform === "win32" ? target.toLowerCase() : target;
        const rootVariants = [...new Set([resolvedRoot, resolvedRoot.replace(/\\/gu, "/")])].sort(
          (left, right) => right.length - left.length
        );
        const replaceProjectRoot = (text: string): string => {
          let next = text;
          const flags = process.platform === "win32" ? "giu" : "gu";
          for (const variant of rootVariants) {
            const escaped = variant.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
            next = next.replace(new RegExp(escaped, flags), ".");
          }
          return next;
        };
        const sanitizeIssuePath = (issuePath: string | undefined): string | undefined => {
          if (issuePath === undefined) return undefined;
          if (path.isAbsolute(issuePath)) {
            const resolvedIssuePath = path.resolve(issuePath);
            const cmpRoot = normalizeCompare(resolvedRoot);
            const cmpIssue = normalizeCompare(resolvedIssuePath);
            if (cmpIssue === cmpRoot) return ".";
            const cmpRel = path.relative(cmpRoot, cmpIssue);
            if (cmpRel.length > 0 && cmpRel !== ".." && !cmpRel.startsWith(`..${path.sep}`) && !path.isAbsolute(cmpRel)) {
              return path.relative(resolvedRoot, resolvedIssuePath).replace(/\\/gu, "/");
            }
            return redactLocalPathsForMcp(replaceProjectRoot(issuePath));
          }
          return redactLocalPathsForMcp(replaceProjectRoot(issuePath));
        };
        const sanitizeIssue = (issue: VerificationIssue): VerificationIssue => ({
          ...issue,
          ...(issue.path !== undefined ? { path: sanitizeIssuePath(issue.path) } : {}),
          message: redactLocalPathsForMcp(replaceProjectRoot(issue.message))
        });
        return {
          ...result,
          issues: result.issues.map(sanitizeIssue),
          ...(result.warnings ? { warnings: result.warnings.map(sanitizeIssue) } : {}),
          ...(result.acceptedDeviations ? { acceptedDeviations: result.acceptedDeviations.map(sanitizeIssue) } : {})
        };
      }
    },
    {
      name: "review_push",
      description:
        "Push formal file edits against .avw/review-baseline/ into .avw/review-queue/ with verify, prompt-linter, and freshness checks for Desktop review.",
      readOnly: false,
      inputSchema: reviewPushInputSchema,
      handler: async (input) => {
        const parsed = z.object(reviewPushInputSchema).parse(input ?? {});
        return pushReviewBatch({
          projectRoot: options.projectRoot,
          pack: options.pack,
          ide: options.ide,
          title: parsed.title,
          summary: parsed.summary,
          ...(parsed.groupNote ? { groupNote: parsed.groupNote } : {})
        });
      }
    }
  ];

  return tools.sort((a, b) => a.name.localeCompare(b.name));
}
