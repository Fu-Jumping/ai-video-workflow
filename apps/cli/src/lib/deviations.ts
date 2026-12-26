import fs from "fs-extra";
import path from "node:path";
import { z } from "zod";

import { CliUserError } from "./cli-errors.js";
import { assertExistingNonSymlinkDirectory, assertNoSymlinkInsideRoot, writeTextAtomic } from "./fs-utils.js";
import type { VerificationIssue, WorkflowDeviation, WorkflowMode, WorkflowShotMode } from "./types.js";
import { parseYaml, stringifyYaml } from "./yaml.js";

export const DEVIATIONS_FILE = "deviations.yaml";
export const WORKFLOW_MODES: WorkflowMode[] = ["standard", "scene-basis", "minimal-video", "hybrid"];

const deviationSchema = z.object({
  rule: z.string().min(1, { message: "rule must be a non-empty string" }),
  scope: z.string().optional(),
  reason: z.string().optional(),
  confirmed_by: z.string().optional(),
  confirmed_at: z.string().optional()
});

const shotModeSchema = z.object({
  id: z.string().min(1, { message: "shot id must be a non-empty string" }),
  mode: z.enum(WORKFLOW_MODES as [WorkflowMode, ...WorkflowMode[]]),
  reason: z.string().optional()
});

const deviationsFileSchema = z.union([
  z.array(deviationSchema),
  z.object({
    mode: z.enum(WORKFLOW_MODES as [WorkflowMode, ...WorkflowMode[]]).optional(),
    deviations: z.array(deviationSchema).optional(),
    shots: z.array(shotModeSchema).optional()
  })
]);

export interface DeviationsReadResult {
  mode: WorkflowMode;
  deviations: WorkflowDeviation[];
  shots: WorkflowShotMode[];
  issues: VerificationIssue[];
}

function normalizePath(value: string | undefined): string {
  return (value ?? "").replace(/\\/g, "/");
}

function splitPathAndAnchor(value: string): { basePath: string; anchor: string } {
  const normalized = normalizePath(value).trim();
  const hashIndex = normalized.indexOf("#");
  const rawBase = hashIndex === -1 ? normalized : normalized.slice(0, hashIndex);
  const rawAnchor = hashIndex === -1 ? "" : normalized.slice(hashIndex + 1);
  return {
    basePath: rawBase.trim().replace(/^\.\//u, "").replace(/\/+$/u, ""),
    anchor: rawAnchor.trim()
  };
}

function normalizeBaseForCompare(basePath: string): string {
  return process.platform === "win32" ? basePath.toLowerCase() : basePath;
}

function normalizeScopeForCompare(scope: string | undefined): string {
  if (!scope || scope.trim() === "") {
    return "";
  }
  const { basePath, anchor } = splitPathAndAnchor(scope);
  if (!basePath) {
    return "";
  }
  const comparableBase = normalizeBaseForCompare(basePath);
  return anchor ? `${comparableBase}#${anchor}` : comparableBase;
}

/**
 * 规范化镜头编号：兼容 `shot-002`、`SHOT-002`、`镜头-002`、`镜头 2`、`2`、`shot-002a` 等输入，统一转为 `shot-NNN[a-z]`。
 */
export function normalizeDeviationShotId(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }
  const matched = trimmed.match(/^(?:(?:shot|镜头)[-_ ]?)?(\d+)([a-z])?$/iu);
  if (!matched) {
    return null;
  }
  const digits = Number.parseInt(matched[1]!, 10);
  if (!Number.isFinite(digits) || digits <= 0) {
    return null;
  }
  const padded = String(digits).padStart(3, "0");
  const suffix = matched[2] ? matched[2].toLowerCase() : "";
  return `shot-${padded}${suffix}`;
}

/**
 * A deviation scope can be a project-relative file path, a directory prefix, or
 * `path#anchor`. Anchor-scoped entries match the exact path and anchor; file or
 * directory scopes match all issues (including anchored issues) under that path.
 */
export function deviationScopeMatches(scope: string | undefined, issuePath: string | undefined): boolean {
  if (!scope || scope.trim() === "") {
    return true;
  }
  if (!issuePath) {
    return false;
  }
  const { basePath: scopeBase, anchor: scopeAnchor } = splitPathAndAnchor(scope);
  if (!scopeBase) {
    return false;
  }
  const { basePath: issueBase, anchor: issueAnchor } = splitPathAndAnchor(issuePath);
  if (!issueBase) {
    return false;
  }
  const comparableScopeBase = normalizeBaseForCompare(scopeBase);
  const comparableIssueBase = normalizeBaseForCompare(issueBase);
  if (scopeAnchor) {
    return comparableIssueBase === comparableScopeBase && issueAnchor === scopeAnchor;
  }
  return comparableIssueBase === comparableScopeBase || comparableIssueBase.startsWith(`${comparableScopeBase}/`);
}

const sceneBasisCodes = new Set([
  "missing-character-triview",
  "invalid-keyframe-mapping",
  "missing-step3-step4-link",
  "broken-step3-step4-link",
  "missing-step4-reference-asset",
  "missing-step5-reference-asset"
]);

const minimalVideoCodes = new Set([
  "invalid-keyframe-mapping",
  "missing-step3-step4-link",
  "broken-step3-step4-link",
  "missing-step4-reference-asset",
  "missing-step5-reference-asset"
]);

export function modeSuppressesIssue(mode: WorkflowMode | undefined, code: string): boolean {
  if (mode === "scene-basis") {
    return sceneBasisCodes.has(code);
  }
  if (mode === "minimal-video") {
    return minimalVideoCodes.has(code);
  }
  return false;
}

export function applyAcceptedDeviations(
  issues: VerificationIssue[],
  deviations: WorkflowDeviation[],
  strict: boolean,
  mode: WorkflowMode = "standard",
  shotModes: WorkflowShotMode[] = [],
  shotByPath: Map<string, string> = new Map()
): { issues: VerificationIssue[]; acceptedDeviations: VerificationIssue[] } {
  if (strict) {
    return { issues, acceptedDeviations: [] };
  }
  const acceptedDeviations: VerificationIssue[] = [];
  const remaining: VerificationIssue[] = [];
  for (const issue of issues) {
    const explicit = deviations.find(
      (deviation) => deviation.rule === issue.code && deviationScopeMatches(deviation.scope, issue.path)
    );
    const normalizedPath = normalizePath(issue.path);
    const shotId = shotByPath.get(normalizedPath);
    const normalizedShotId = shotId ? (normalizeDeviationShotId(shotId) ?? shotId) : undefined;
    const shotMode = normalizedShotId
      ? shotModes.find((candidate) => (normalizeDeviationShotId(candidate.id) ?? candidate.id) === normalizedShotId)
      : undefined;
    const suppressed =
      explicit !== undefined ||
      modeSuppressesIssue(mode, issue.code) ||
      (shotMode !== undefined && modeSuppressesIssue(shotMode.mode, issue.code));
    if (suppressed) {
      acceptedDeviations.push(issue);
    } else {
      remaining.push(issue);
    }
  }
  return { issues: remaining, acceptedDeviations };
}

export async function readDeviations(projectRoot: string): Promise<DeviationsReadResult> {
  const resolvedRoot = path.resolve(projectRoot);
  const filePath = path.join(resolvedRoot, DEVIATIONS_FILE);
  const fileStat = await fs.lstat(filePath).catch((error: unknown) => {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT") {
      return null;
    }
    throw error;
  });
  if (!fileStat) {
    return { mode: "standard", deviations: [], shots: [], issues: [] };
  }
  if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
    return {
      mode: "standard",
      deviations: [],
      shots: [],
      issues: [
        {
          code: "invalid-deviations-yaml",
          message: `${DEVIATIONS_FILE} must be a regular non-symlink file`,
          path: DEVIATIONS_FILE
        }
      ]
    };
  }

  let parsed: unknown;
  try {
    parsed = parseYaml<unknown>(await fs.readFile(filePath, "utf8"));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      mode: "standard",
      deviations: [],
      shots: [],
      issues: [
        {
          code: "invalid-deviations-yaml",
          message: `${DEVIATIONS_FILE} is not valid YAML: ${message}`,
          path: DEVIATIONS_FILE
        }
      ]
    };
  }

  if (parsed === null || parsed === undefined) {
    return { mode: "standard", deviations: [], shots: [], issues: [] };
  }

  const result = deviationsFileSchema.safeParse(parsed);
  if (!result.success) {
    return {
      mode: "standard",
      deviations: [],
      shots: [],
      issues: [
        {
          code: "invalid-deviation-entry",
          message: `${DEVIATIONS_FILE} must be an array of deviations or an object with mode/deviations/shots: ${result.error.issues
            .map((issue) => issue.path.join(".") || "(root)")
            .join(", ")}`,
          path: DEVIATIONS_FILE
        }
      ]
    };
  }

  if (Array.isArray(result.data)) {
    return { mode: "standard", deviations: result.data, shots: [], issues: [] };
  }

  return {
    mode: result.data.mode ?? "standard",
    deviations: result.data.deviations ?? [],
    shots: result.data.shots ?? [],
    issues: []
  };
}

export async function writeDeviations(
  projectRoot: string,
  deviations: WorkflowDeviation[],
  mode: WorkflowMode = "standard",
  shots: WorkflowShotMode[] = []
): Promise<void> {
  const resolvedRoot = path.resolve(projectRoot);
  const filePath = path.join(resolvedRoot, DEVIATIONS_FILE);
  await assertExistingNonSymlinkDirectory(resolvedRoot, "Project root");
  await assertNoSymlinkInsideRoot(resolvedRoot, filePath, DEVIATIONS_FILE);
  const data = { mode, deviations, shots };
  await writeTextAtomic(filePath, stringifyYaml(data));
}

export async function addDeviation(
  projectRoot: string,
  input: Pick<WorkflowDeviation, "rule" | "scope" | "reason" | "confirmed_by">
): Promise<{ mode: WorkflowMode; deviations: WorkflowDeviation[]; shots: WorkflowShotMode[] }> {
  const current = await readDeviations(projectRoot);
  if (current.issues.length > 0) {
    throw new CliUserError(`${current.issues[0].code}: ${current.issues[0].message}`, undefined, current.issues[0].code);
  }
  const next: WorkflowDeviation = {
    rule: input.rule.trim(),
    ...(input.scope?.trim() ? { scope: input.scope.trim() } : {}),
    ...(input.reason?.trim() ? { reason: input.reason.trim() } : {}),
    ...(input.confirmed_by?.trim() ? { confirmed_by: input.confirmed_by.trim() } : {}),
    confirmed_at: new Date().toISOString()
  };
  if (!next.rule) {
    throw new CliUserError("Deviation rule must not be empty");
  }
  const alreadyExists = current.deviations.some(
    (deviation) =>
      deviation.rule === next.rule &&
      normalizeScopeForCompare(deviation.scope) === normalizeScopeForCompare(next.scope)
  );
  if (alreadyExists) {
    throw new CliUserError(
      `Deviation already exists: ${next.rule}${next.scope ? ` (${next.scope})` : ""}`,
      undefined,
      "deviation-already-exists"
    );
  }
  const deviations = [...current.deviations, next];
  await writeDeviations(projectRoot, deviations, current.mode, current.shots);
  return { mode: current.mode, deviations, shots: current.shots };
}

export interface RemoveDeviationOptions {
  /** 为 true 时清空该 rule 下所有作用域的偏离记录；默认 false 仅精确匹配指定 scope（未传 scope 时仅删全局无作用域条目）。 */
  allScopes?: boolean;
}

export async function removeDeviation(
  projectRoot: string,
  rule: string,
  scope?: string,
  options: RemoveDeviationOptions = {}
): Promise<{ mode: WorkflowMode; deviations: WorkflowDeviation[]; shots: WorkflowShotMode[] }> {
  const allScopes = options.allScopes === true;
  const trimmedScope = scope?.trim();
  if (allScopes && trimmedScope) {
    throw new CliUserError("Cannot combine --scope with --all-scopes when removing a deviation");
  }
  const current = await readDeviations(projectRoot);
  if (current.issues.length > 0) {
    throw new CliUserError(`${current.issues[0].code}: ${current.issues[0].message}`, undefined, current.issues[0].code);
  }
  const targetScopeKey = normalizeScopeForCompare(trimmedScope);
  const deviations = current.deviations.filter((deviation) => {
    if (deviation.rule !== rule) {
      return true;
    }
    if (allScopes) {
      return false;
    }
    return normalizeScopeForCompare(deviation.scope) !== targetScopeKey;
  });
  if (deviations.length === current.deviations.length) {
    throw new CliUserError(
      `Deviation not found: ${rule}${trimmedScope ? ` (${trimmedScope})` : allScopes ? " (all scopes)" : " (global/unscoped)"}`
    );
  }
  await writeDeviations(projectRoot, deviations, current.mode, current.shots);
  return { mode: current.mode, deviations, shots: current.shots };
}

export async function setWorkflowMode(projectRoot: string, mode: WorkflowMode): Promise<DeviationsReadResult> {
  const current = await readDeviations(projectRoot);
  if (current.issues.length > 0) {
    throw new CliUserError(`${current.issues[0].code}: ${current.issues[0].message}`, undefined, current.issues[0].code);
  }
  await writeDeviations(projectRoot, current.deviations, mode, current.shots);
  return { ...current, mode };
}

export async function setShotMode(
  projectRoot: string,
  shotId: string,
  mode: WorkflowMode,
  reason?: string
): Promise<DeviationsReadResult> {
  const current = await readDeviations(projectRoot);
  if (current.issues.length > 0) {
    throw new CliUserError(`${current.issues[0].code}: ${current.issues[0].message}`, undefined, current.issues[0].code);
  }
  const trimmedShotId = shotId.trim();
  if (!trimmedShotId) {
    throw new CliUserError("Shot id must not be empty");
  }
  const normalizedShotId = normalizeDeviationShotId(trimmedShotId);
  if (!normalizedShotId) {
    throw new CliUserError(`Invalid shot id: ${trimmedShotId}. Expected shot-002, SHOT-002, 镜头-002, or 2.`);
  }
  const without = current.shots.filter(
    (shot) => (normalizeDeviationShotId(shot.id) ?? shot.id) !== normalizedShotId
  );
  const shots = [...without, { id: normalizedShotId, mode, ...(reason?.trim() ? { reason: reason.trim() } : {}) }];
  await writeDeviations(projectRoot, current.deviations, current.mode, shots);
  return { ...current, shots };
}

export async function removeShotMode(projectRoot: string, shotId: string): Promise<DeviationsReadResult> {
  const current = await readDeviations(projectRoot);
  if (current.issues.length > 0) {
    throw new CliUserError(`${current.issues[0].code}: ${current.issues[0].message}`, undefined, current.issues[0].code);
  }
  const trimmedShotId = shotId.trim();
  const normalizedTarget = normalizeDeviationShotId(trimmedShotId) ?? trimmedShotId;
  const shots = current.shots.filter(
    (shot) => (normalizeDeviationShotId(shot.id) ?? shot.id) !== normalizedTarget
  );
  if (shots.length === current.shots.length) {
    throw new CliUserError(`Shot mode not found: ${shotId}`);
  }
  await writeDeviations(projectRoot, current.deviations, current.mode, shots);
  return { ...current, shots };
}

export function renderDeviations(result: Pick<DeviationsReadResult, "mode" | "deviations" | "shots">): string {
  const lines: string[] = [`Mode: ${result.mode}`];
  if (result.deviations.length === 0) {
    lines.push("No deviations registered.");
  } else {
    lines.push("Deviations:");
    for (const [index, deviation] of result.deviations.entries()) {
      lines.push(
        `${index + 1}. ${deviation.rule}${deviation.scope ? ` [${deviation.scope}]` : ""}${deviation.reason ? ` — ${deviation.reason}` : ""}${deviation.confirmed_at ? ` (${deviation.confirmed_at})` : ""}`
      );
    }
  }
  if (result.shots.length > 0) {
    lines.push("Shot modes:");
    for (const shot of result.shots) {
      lines.push(`- ${shot.id}: ${shot.mode}${shot.reason ? ` — ${shot.reason}` : ""}`);
    }
  }
  return lines.join("\n");
}
