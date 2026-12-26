import fs from "fs-extra";
import path from "node:path";

import { CliUserError } from "./cli-errors.js";
import { STEP_DIR_BY_NUMBER } from "./constants.js";
import { assertNoSymlinkInsideRoot, compareCodePoints, isSameOrInsidePath, writeTextAtomic } from "./fs-utils.js";
import { defaultNotesIndexContent } from "./obsidian/dashboard.js";
import { exportObsidianVault } from "./obsidian/export.js";
import { hashContent, projectionManifestPath, readProjectionManifest, renderProjectionManifest } from "./obsidian/manifest.js";
import { frontmatterValue } from "./obsidian/properties.js";
import { notesIndexPath, shotLookupDirectory, stageReviewPath, userNotesDirectory } from "./obsidian/routes.js";
import type { ObsidianExportResult, ObsidianProjectionManifest, ObsidianProjectionManifestEntry } from "./obsidian/types.js";
import { readWorkflowProjectConfig } from "./project-root.js";
import { syncProject } from "./sync.js";
import type { Ide, VerificationIssue } from "./types.js";
import { verifyObsidianVault } from "./obsidian/verify.js";
import { resolveInProjectObsidianView } from "./view-layer.js";

export type CleanViewKind = "workflow-notes" | "shot-pages" | "canvas" | "base" | "dashboard" | "obsidian-ui";
type CleanViewSummaryKind = CleanViewKind | "manifest" | "other";
export type CleanViewOperationStatus = "would-remove" | "removed" | "missing" | "skipped-user-modified";

export interface CleanViewPropertyFilter {
  key: string;
  value: string;
}

export interface CleanViewFilter {
  kinds?: CleanViewKind[];
  steps?: number[];
  shots?: string[];
  dirs?: string[];
  properties?: CleanViewPropertyFilter[];
}

export interface CleanViewFilterInput {
  kinds?: string[];
  steps?: string[];
  shots?: string[];
  dirs?: string[];
  properties?: string[];
}

export interface CleanViewOperation {
  status: CleanViewOperationStatus;
  vaultPath: string;
}

export interface CleanViewResult {
  projectRoot: string;
  vaultRoot: string;
  dryRun: boolean;
  filter: CleanViewFilter;
  noOpReason?: string;
  operations: CleanViewOperation[];
  preservedUntrackedFiles: string[];
  removedEmptyDirs: string[];
  manifestUpdated: boolean;
}

export interface RebuildViewOptions {
  repoRoot: string;
  projectRoot: string;
  ide?: Ide;
  dryRun?: boolean;
  includeObsidianUi?: boolean;
  includePluginRecipes?: boolean;
  skipSync?: boolean;
  filter?: CleanViewFilter;
}

export interface RebuildViewResult {
  projectRoot: string;
  vaultRoot: string;
  ide: Ide;
  dryRun: boolean;
  syncPlanned: boolean;
  syncRan: boolean;
  clean: CleanViewResult;
  exportResult: ObsidianExportResult;
  verificationIssues: VerificationIssue[];
}

const generatedViewPathExtensions = /\.(md|base|canvas|json)$/i;
const cleanViewKinds = ["workflow-notes", "shot-pages", "canvas", "base", "dashboard", "obsidian-ui"] as const;
const cleanViewKindLabels: Record<CleanViewSummaryKind, string> = {
  "workflow-notes": "workflow-notes",
  "shot-pages": "shot-pages",
  canvas: "canvas",
  base: "base",
  dashboard: "dashboard",
  "obsidian-ui": "obsidian-ui",
  manifest: "manifest",
  other: "other-generated"
};
const unsafeVaultPathPattern = /(^|[^A-Za-z])[A-Za-z]:[\\/]|^[a-z][a-z0-9+.-]*:/i;

function isSafeRelativeVaultPath(value: string): boolean {
  return (
    value.length > 0 &&
    !value.includes("\\") &&
    !value.startsWith("/") &&
    !path.isAbsolute(value) &&
    !unsafeVaultPathPattern.test(value) &&
    !value.startsWith("../") &&
    !value.includes("/../") &&
    !value.split("/").some((segment) => segment.length === 0 || segment === "." || segment === "..")
  );
}

function uniqueSorted<T extends string | number>(values: T[] | undefined): T[] | undefined {
  if (!values || values.length === 0) {
    return undefined;
  }
  return [...new Set(values)].sort((left, right) => compareCodePoints(String(left), String(right))) as T[];
}

function splitCsv(values: string[] | undefined): string[] {
  return (values ?? []).flatMap((value) => value.split(",")).map((value) => value.trim()).filter(Boolean);
}

function isCleanViewKind(value: string): value is CleanViewKind {
  return (cleanViewKinds as readonly string[]).includes(value);
}

function normalizeStep(value: string): number {
  if (!/^\d+$/.test(value.trim())) {
    throw new CliUserError(`Invalid clean-view step: ${value}. Expected a number from 0 to 7.`);
  }
  const step = Number.parseInt(value, 10);
  if (step < 0 || step > 7) {
    throw new CliUserError(`Invalid clean-view step: ${value}. Expected a number from 0 to 7.`);
  }
  return step;
}

function normalizeShotId(value: string): string {
  const trimmed = value.trim();
  const match = trimmed.match(/^(?:(?:shot|镜头)[-_ ]?)?(\d+)([a-z])?$/i);
  if (!match) {
    throw new CliUserError(`Invalid clean-view shot: ${value}. Expected shot-001, shot-001a or a number such as 1.`);
  }
  const shotNumber = Number.parseInt(match[1], 10);
  if (shotNumber < 1) {
    throw new CliUserError(`Invalid clean-view shot: ${value}. Expected shot-001, shot-001a or a number such as 1.`);
  }
  const suffix = (match[2] ?? "").toLowerCase();
  return `shot-${String(shotNumber).padStart(3, "0")}${suffix}`;
}

function normalizeVaultDir(value: string): string {
  const trimmed = value.trim().replace(/\/+$/g, "");
  if (!trimmed) {
    throw new CliUserError("Invalid clean-view dir: directory must not be empty.");
  }
  if (trimmed.includes("\\") || trimmed.startsWith("/") || unsafeVaultPathPattern.test(trimmed)) {
    throw new CliUserError(`Invalid clean-view dir: ${value}. Use a vault-relative path with forward slashes.`);
  }
  const segments = trimmed.split("/");
  if (segments.some((segment) => segment.length === 0 || segment === "." || segment === "..")) {
    throw new CliUserError(`Invalid clean-view dir: ${value}. Path segments must not be empty, . or ...`);
  }
  return segments.join("/");
}

function normalizePropertyFilter(value: string): CleanViewPropertyFilter {
  const separatorIndex = value.indexOf("=");
  if (separatorIndex <= 0) {
    throw new CliUserError(`Invalid clean-view property filter: ${value}. Expected 字段=值.`);
  }
  const key = value.slice(0, separatorIndex).trim();
  const propertyValue = value.slice(separatorIndex + 1).trim();
  if (!key || !propertyValue) {
    throw new CliUserError(`Invalid clean-view property filter: ${value}. Field and value must both be present.`);
  }
  return { key, value: propertyValue };
}

export function parseCleanViewFilter(input: CleanViewFilterInput = {}): CleanViewFilter {
  const kinds = splitCsv(input.kinds).map((kind) => {
    if (!isCleanViewKind(kind)) {
      throw new CliUserError(`Invalid clean-view kind: ${kind}. Expected one of: ${cleanViewKinds.join(", ")}.`);
    }
    return kind;
  });
  return {
    kinds: uniqueSorted(kinds),
    steps: uniqueSorted(splitCsv(input.steps).map(normalizeStep)),
    shots: uniqueSorted(splitCsv(input.shots).map(normalizeShotId)),
    dirs: uniqueSorted(splitCsv(input.dirs).map(normalizeVaultDir)),
    properties: splitCsv(input.properties).map(normalizePropertyFilter)
  };
}

function hasActiveFilter(filter: CleanViewFilter | undefined): boolean {
  return Boolean(
    filter?.kinds?.length || filter?.steps?.length || filter?.shots?.length || filter?.dirs?.length || filter?.properties?.length
  );
}

function renderFilterSummary(filter: CleanViewFilter): string[] {
  const lines: string[] = [];
  if (filter.kinds?.length) {
    lines.push(`  - kind: ${filter.kinds.join(", ")}`);
  }
  if (filter.steps?.length) {
    lines.push(`  - step: ${filter.steps.join(", ")}`);
  }
  if (filter.shots?.length) {
    lines.push(`  - shot: ${filter.shots.join(", ")}`);
  }
  if (filter.dirs?.length) {
    lines.push(`  - dir: ${filter.dirs.join(", ")}`);
  }
  if (filter.properties?.length) {
    lines.push(`  - property: ${filter.properties.map((item) => `${item.key}=${item.value}`).join(", ")}`);
  }
  return lines;
}

function quoteCliArg(value: string): string {
  return `"${value.replace(/"/g, "\\\"")}"`;
}

function cleanViewFilterArgs(filter: CleanViewFilter): string[] {
  const args: string[] = [];
  for (const value of filter.kinds ?? []) {
    args.push("--kind", value);
  }
  for (const value of filter.steps ?? []) {
    args.push("--step", String(value));
  }
  for (const value of filter.shots ?? []) {
    args.push("--shot", value);
  }
  for (const value of filter.dirs ?? []) {
    args.push("--dir", quoteCliArg(value));
  }
  for (const value of filter.properties ?? []) {
    args.push("--property", quoteCliArg(`${value.key}=${value.value}`));
  }
  return args;
}

function normalizeCleanViewFilter(filter: CleanViewFilter | undefined): CleanViewFilter {
  const kinds = filter?.kinds?.map((kind) => {
    if (!isCleanViewKind(kind)) {
      throw new CliUserError(`Invalid clean-view kind: ${kind}. Expected one of: ${cleanViewKinds.join(", ")}.`);
    }
    return kind;
  });
  return {
    kinds: uniqueSorted(kinds),
    steps: uniqueSorted(filter?.steps?.map((step) => normalizeStep(String(step)))),
    shots: uniqueSorted(filter?.shots?.map(normalizeShotId)),
    dirs: uniqueSorted(filter?.dirs?.map(normalizeVaultDir)),
    properties: filter?.properties?.map((property) => normalizePropertyFilter(`${property.key}=${property.value}`)) ?? []
  };
}

function vaultFsPath(vaultRoot: string, vaultPath: string): string {
  if (!isSafeRelativeVaultPath(vaultPath)) {
    throw new CliUserError(`Unsafe Obsidian view path in projection manifest: ${vaultPath}`);
  }
  const resolvedRoot = path.resolve(vaultRoot);
  const resolvedPath = path.resolve(resolvedRoot, ...vaultPath.split("/"));
  const relative = path.relative(resolvedRoot, resolvedPath);
  if (relative.length === 0 || relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new CliUserError(`Unsafe Obsidian view path in projection manifest: ${vaultPath}`);
  }
  return resolvedPath;
}

async function listFiles(root: string, current = root): Promise<string[]> {
  if (!(await fs.pathExists(current))) {
    return [];
  }
  const entries = await fs.readdir(current, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const fullPath = path.join(current, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await listFiles(root, fullPath)));
    } else if (entry.isFile()) {
      files.push(path.relative(root, fullPath).replace(/\\/g, "/"));
    }
  }
  return files.sort(compareCodePoints);
}

function normalizeTemplateText(text: string): string {
  return text.replace(/^\uFEFF/u, "").replace(/\r\n/gu, "\n").trim();
}

async function containsGitDirectory(root: string): Promise<boolean> {
  if (!(await fs.pathExists(root))) {
    return false;
  }
  const rootStat = await fs.lstat(root).catch(() => null);
  if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    return false;
  }
  const entries = await fs.readdir(root, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name.toLowerCase() === ".git") {
      return true;
    }
    if (entry.isSymbolicLink() || !entry.isDirectory()) {
      continue;
    }
    if (await containsGitDirectory(path.join(root, entry.name))) {
      return true;
    }
  }
  return false;
}

function assertManifestShape(manifest: ObsidianProjectionManifest | null, vaultRoot: string): ObsidianProjectionManifest {
  if (!manifest) {
    throw new CliUserError(
      `Cannot clean Obsidian view without ${projectionManifestPath}: ${vaultRoot}`,
      "Run incremental export, or inspect the directory manually before using destructive cleanup."
    );
  }
  if (manifest.generator !== "cranefilm" || !Array.isArray(manifest.files)) {
    throw new CliUserError(`Invalid Obsidian projection manifest: ${path.join(vaultRoot, projectionManifestPath)}`);
  }
  for (const entry of manifest.files) {
    if (!entry.vaultPath || !isSafeRelativeVaultPath(entry.vaultPath) || (entry.sourcePath && !isSafeRelativeVaultPath(entry.sourcePath))) {
      throw new CliUserError(`Invalid Obsidian projection manifest entry path: ${path.join(vaultRoot, projectionManifestPath)}`);
    }
  }
  return manifest;
}

function cleanableManifestEntries(manifest: ObsidianProjectionManifest): ObsidianProjectionManifestEntry[] {
  const entries = new Map<string, ObsidianProjectionManifestEntry>();
  for (const entry of manifest.files) {
    if (entry.vaultPath && generatedViewPathExtensions.test(entry.vaultPath)) {
      entries.set(entry.vaultPath, entry);
    }
  }
  return [...entries.values()].sort((left, right) => compareCodePoints(left.vaultPath, right.vaultPath));
}

function kindForVaultPath(vaultPath: string): CleanViewKind | undefined {
  if (vaultPath.endsWith(".canvas")) {
    return "canvas";
  }
  if (vaultPath.endsWith(".base")) {
    return "base";
  }
  if (vaultPath.startsWith(".obsidian/")) {
    return "obsidian-ui";
  }
  if (vaultPath.startsWith("01_阶段审核/") && vaultPath.endsWith(".md")) {
    return "workflow-notes";
  }
  if (vaultPath.startsWith(`${shotLookupDirectory}/单镜头/`) && vaultPath.endsWith(".md")) {
    return "shot-pages";
  }
  if (vaultPath.endsWith(".md") && !vaultPath.startsWith(`${userNotesDirectory}/`)) {
    return "dashboard";
  }
  return undefined;
}

function entryKind(entry: ObsidianProjectionManifestEntry): CleanViewKind | undefined {
  return kindForVaultPath(entry.vaultPath);
}

function summaryKindForVaultPath(vaultPath: string): CleanViewSummaryKind {
  if (vaultPath === projectionManifestPath) {
    return "manifest";
  }
  return kindForVaultPath(vaultPath) ?? "other";
}

function pathMatchesShot(value: string | undefined, shotId: string): boolean {
  if (!value) {
    return false;
  }
  const escapedShotId = shotId.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  if (new RegExp(`(?:^|[^A-Za-z0-9])${escapedShotId}(?:$|[^A-Za-z0-9])`, "i").test(value)) {
    return true;
  }
  const match = shotId.match(/(\d+)([a-z]?)$/i);
  const shotNumber = match?.[1] ?? "";
  if (!shotNumber) return false;
  const suffix = (match?.[2] ?? "").toLowerCase();
  const numeric = String(Number.parseInt(shotNumber, 10));
  return new RegExp(`(?:^|[^A-Za-z0-9])(?:shot|镜头)[-_ ]?0*${numeric}${suffix}(?:[^A-Za-z0-9]|$)`, "i").test(value);
}

function entryMatchesStep(entry: ObsidianProjectionManifestEntry, step: number): boolean {
  const sourceDir = STEP_DIR_BY_NUMBER[step];
  return Boolean(
    (sourceDir && entry.sourcePath?.startsWith(`${sourceDir}/`)) ||
      entry.vaultPath.startsWith(`${stageReviewPath(step)}/`)
  );
}

function entryMatchesDir(entry: ObsidianProjectionManifestEntry, dir: string): boolean {
  return entry.vaultPath === dir || entry.vaultPath.startsWith(`${dir}/`);
}

function unquoteYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).replace(/\\(["\\])/gu, "$1");
  }
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replace(/''/gu, "'");
  }
  return trimmed;
}

function readFrontmatter(content: string): Record<string, string> | null {
  const normalized = content.replace(/^\uFEFF/u, "").replace(/\r\n/g, "\n");
  if (!normalized.startsWith("---\n")) {
    return null;
  }
  const closeMatch = normalized.slice(4).match(/\n---(?:\n|$)/u);
  if (!closeMatch || closeMatch.index === undefined) {
    return null;
  }
  const frontmatter = normalized.slice(4, 4 + closeMatch.index);
  const values: Record<string, string> = {};
  for (const line of frontmatter.split("\n")) {
    const match = line.match(/^([^:\n]+):\s*(.*)$/u);
    if (match) {
      values[match[1].trim()] = unquoteYamlScalar(match[2]);
    }
  }
  return values;
}

async function entryFrontmatter(vaultRoot: string, entry: ObsidianProjectionManifestEntry): Promise<Record<string, string> | null> {
  if (!entry.vaultPath.endsWith(".md")) {
    return null;
  }
  const fullPath = vaultFsPath(vaultRoot, entry.vaultPath);
  await assertNoSymlinkInsideRoot(vaultRoot, fullPath, "Obsidian 投影文件");
  const stat = await fs.lstat(fullPath).catch((err: unknown) => {
    if ((err as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return null;
    throw err;
  });
  if (!stat || stat.isSymbolicLink() || !stat.isFile()) {
    return null;
  }
  return readFrontmatter(await fs.readFile(fullPath, "utf8"));
}

async function entryMatchesShot(vaultRoot: string, entry: ObsidianProjectionManifestEntry, shotId: string): Promise<boolean> {
  if (pathMatchesShot(entry.vaultPath, shotId) || pathMatchesShot(entry.sourcePath, shotId)) {
    return true;
  }
  const frontmatter = await entryFrontmatter(vaultRoot, entry);
  return frontmatterValue(frontmatter ?? {}, "shotId") === shotId;
}

async function entryMatchesProperties(vaultRoot: string, entry: ObsidianProjectionManifestEntry, properties: CleanViewPropertyFilter[] | undefined): Promise<boolean> {
  if (!properties || properties.length === 0) {
    return true;
  }
  const frontmatter = await entryFrontmatter(vaultRoot, entry);
  if (!frontmatter) {
    return false;
  }
  return properties.every((property) => frontmatter[property.key] === property.value);
}

async function filterCleanableEntries(
  vaultRoot: string,
  entries: ObsidianProjectionManifestEntry[],
  filter: CleanViewFilter
): Promise<ObsidianProjectionManifestEntry[]> {
  const filtered: ObsidianProjectionManifestEntry[] = [];
  for (const entry of entries) {
    const kind = entryKind(entry);
    if (filter.kinds?.length && (!kind || !filter.kinds.includes(kind))) {
      continue;
    }
    if (filter.steps?.length && !filter.steps.some((step) => entryMatchesStep(entry, step))) {
      continue;
    }
    if (filter.shots?.length && !(await Promise.all(filter.shots.map((shot) => entryMatchesShot(vaultRoot, entry, shot)))).some(Boolean)) {
      continue;
    }
    if (filter.dirs?.length && !filter.dirs.some((dir) => entryMatchesDir(entry, dir))) {
      continue;
    }
    if (!(await entryMatchesProperties(vaultRoot, entry, filter.properties))) {
      continue;
    }
    filtered.push(entry);
  }
  return filtered;
}

function parentDirsForVaultPaths(vaultRoot: string, vaultPaths: string[]): string[] {
  const resolvedVaultRoot = path.resolve(vaultRoot);
  const dirs = new Set<string>();
  for (const vaultPath of vaultPaths) {
    let current = path.dirname(vaultFsPath(resolvedVaultRoot, vaultPath));
    while (isSameOrInsidePath(resolvedVaultRoot, current)) {
      dirs.add(current);
      if (path.resolve(current) === resolvedVaultRoot) {
        break;
      }
      const parent = path.dirname(current);
      if (parent === current) break;
      current = parent;
    }
  }
  return [...dirs].sort((left, right) => right.length - left.length);
}

async function removeEmptyDirs(vaultRoot: string, vaultPaths: string[]): Promise<string[]> {
  const removed: string[] = [];
  for (const dir of parentDirsForVaultPaths(vaultRoot, vaultPaths)) {
    try {
      await assertNoSymlinkInsideRoot(vaultRoot, dir, "Obsidian 投影目录");
    } catch {
      continue;
    }
    const stat = await fs.lstat(dir).catch(() => null);
    if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) {
      continue;
    }
    try {
      await fs.rmdir(dir);
      removed.push(path.relative(vaultRoot, dir).replace(/\\/g, "/") || ".");
    } catch {
      // Directory still contains user-authored or preserved files.
    }
  }
  return removed;
}

async function readCleanManifest(vaultRoot: string): Promise<ObsidianProjectionManifest> {
  try {
    return assertManifestShape(await readProjectionManifest(vaultRoot), vaultRoot);
  } catch (error) {
    if (error instanceof CliUserError) {
      throw error;
    }
    const message = error instanceof Error ? error.message : String(error);
    throw new CliUserError(`Cannot read Obsidian projection manifest: ${message}`);
  }
}

export async function cleanInProjectObsidianView({
  projectRoot,
  dryRun = false,
  filter
}: {
  projectRoot: string;
  dryRun?: boolean;
  filter?: CleanViewFilter;
}): Promise<CleanViewResult> {
  const resolvedProjectRoot = path.resolve(projectRoot);
  const normalizedFilter = normalizeCleanViewFilter(filter);
  await readWorkflowProjectConfig(resolvedProjectRoot);
  const vaultRoot = resolveInProjectObsidianView(resolvedProjectRoot);
  try {
    await assertNoSymlinkInsideRoot(resolvedProjectRoot, vaultRoot, "Obsidian view");
  } catch {
    throw new CliUserError(`Obsidian view must be a non-symlink directory: ${vaultRoot}`);
  }
  if (!(await fs.pathExists(vaultRoot))) {
    return {
      projectRoot: resolvedProjectRoot,
      vaultRoot,
      dryRun,
      filter: normalizedFilter,
      noOpReason: "Obsidian view does not exist",
      operations: [],
      preservedUntrackedFiles: [],
      removedEmptyDirs: [],
      manifestUpdated: false
    };
  }
  const stat = await fs.lstat(vaultRoot);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new CliUserError(`Obsidian view path must be a non-symlink directory: ${vaultRoot}`);
  }
  if (await containsGitDirectory(vaultRoot)) {
    throw new CliUserError("Refusing to clean an Obsidian view containing .git");
  }

  const manifest = await readCleanManifest(vaultRoot);
  const activeFilter = hasActiveFilter(normalizedFilter);
  const allCleanableEntries = cleanableManifestEntries(manifest);
  const matchedEntries = activeFilter ? await filterCleanableEntries(vaultRoot, allCleanableEntries, normalizedFilter) : allCleanableEntries;
  const normalizeVaultKey = (rel: string): string => (process.platform === "win32" ? rel.toLowerCase() : rel);
  const allGeneratedPathSet = new Set(
    [...allCleanableEntries.map((entry) => entry.vaultPath), projectionManifestPath].map(normalizeVaultKey)
  );
  const existingFiles = await listFiles(vaultRoot);
  const preservedUntrackedFiles = existingFiles.filter((file) => !allGeneratedPathSet.has(normalizeVaultKey(file)));
  const operations: CleanViewOperation[] = [];

  if (activeFilter && matchedEntries.length === 0) {
    return {
      projectRoot: resolvedProjectRoot,
      vaultRoot,
      dryRun,
      filter: normalizedFilter,
      noOpReason: "No generated files matched the clean filters",
      operations: [],
      preservedUntrackedFiles,
      removedEmptyDirs: [],
      manifestUpdated: false
    };
  }

  const normalizedDefaultNotesIndex = normalizeTemplateText(defaultNotesIndexContent);
  const removedVaultPaths: string[] = [];
  const skippedModifiedEntries: ObsidianProjectionManifestEntry[] = [];

  for (const entry of matchedEntries) {
    const vaultPath = entry.vaultPath;
    const fullPath = vaultFsPath(vaultRoot, vaultPath);
    await assertNoSymlinkInsideRoot(vaultRoot, fullPath, "Obsidian 投影文件");
    const entryStat = await fs.lstat(fullPath).catch((err: unknown) => {
      if ((err as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return null;
      throw err;
    });
    if (!entryStat) {
      operations.push({ status: "missing", vaultPath });
      continue;
    }
    if (entryStat.isSymbolicLink()) {
      throw new CliUserError(`Refusing to remove symlink inside Obsidian view: ${fullPath}`);
    }
    if (!entryStat.isFile()) {
      throw new CliUserError(`Refusing to remove non-regular file inside Obsidian view: ${fullPath}`);
    }
    const currentContent = await fs.readFile(fullPath, "utf8");
    const isUserModifiedNotesIndex =
      vaultPath === notesIndexPath && normalizeTemplateText(currentContent) !== normalizedDefaultNotesIndex;
    const isHashMismatch = Boolean(entry.contentHash) && hashContent(currentContent) !== entry.contentHash;
    if (isUserModifiedNotesIndex || isHashMismatch) {
      operations.push({ status: "skipped-user-modified", vaultPath });
      skippedModifiedEntries.push(entry);
      continue;
    }
    operations.push({ status: dryRun ? "would-remove" : "removed", vaultPath });
    removedVaultPaths.push(vaultPath);
    if (!dryRun) {
      await fs.unlink(fullPath);
    }
  }

  const skippedNonNotesEntries = skippedModifiedEntries.filter((entry) => entry.vaultPath !== notesIndexPath);
  let manifestUpdated = false;
  const manifestFullPath = vaultFsPath(vaultRoot, projectionManifestPath);

  if (!activeFilter) {
    if (skippedNonNotesEntries.length === 0) {
      await assertNoSymlinkInsideRoot(vaultRoot, manifestFullPath, "Obsidian 投影清单");
      const manifestStat = await fs.lstat(manifestFullPath).catch((err: unknown) => {
        if ((err as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return null;
        throw err;
      });
      if (!manifestStat) {
        operations.push({ status: "missing", vaultPath: projectionManifestPath });
      } else if (manifestStat.isSymbolicLink()) {
        throw new CliUserError(`Refusing to remove symlink inside Obsidian view: ${manifestFullPath}`);
      } else if (!manifestStat.isFile()) {
        throw new CliUserError(`Refusing to remove non-regular file inside Obsidian view: ${manifestFullPath}`);
      } else {
        operations.push({ status: dryRun ? "would-remove" : "removed", vaultPath: projectionManifestPath });
        removedVaultPaths.push(projectionManifestPath);
        if (!dryRun) {
          await fs.unlink(manifestFullPath);
        }
      }
    } else if (!dryRun) {
      const nextManifest: ObsidianProjectionManifest = {
        ...manifest,
        files: skippedNonNotesEntries
      };
      await assertNoSymlinkInsideRoot(vaultRoot, manifestFullPath, "Obsidian 投影清单");
      await writeTextAtomic(manifestFullPath, renderProjectionManifest(nextManifest));
      manifestUpdated = true;
    }
  }

  const removedEmptyDirs = dryRun ? [] : await removeEmptyDirs(vaultRoot, removedVaultPaths);
  if (activeFilter && !dryRun) {
    const dropFromManifestSet = new Set([
      ...operations
        .filter((operation) => operation.status === "removed" || operation.status === "missing")
        .map((operation) => operation.vaultPath),
      ...skippedModifiedEntries
        .filter((entry) => entry.vaultPath === notesIndexPath)
        .map((entry) => entry.vaultPath)
    ]);
    const nextManifest: ObsidianProjectionManifest = {
      ...manifest,
      files: manifest.files.filter((entry) => !dropFromManifestSet.has(entry.vaultPath))
    };
    await assertNoSymlinkInsideRoot(vaultRoot, manifestFullPath, "Obsidian 投影清单");
    await writeTextAtomic(manifestFullPath, renderProjectionManifest(nextManifest));
    manifestUpdated = true;
  }
  return {
    projectRoot: resolvedProjectRoot,
    vaultRoot,
    dryRun,
    filter: normalizedFilter,
    operations,
    preservedUntrackedFiles,
    removedEmptyDirs,
    manifestUpdated
  };
}

function formatCount(label: string, count: number): string {
  return `- ${label}: ${count}`;
}

function groupedOperationLines(operations: CleanViewOperation[]): string[] {
  const groups = new Map<CleanViewSummaryKind, string[]>();
  for (const operation of operations) {
    const kind = summaryKindForVaultPath(operation.vaultPath);
    groups.set(kind, [...(groups.get(kind) ?? []), operation.vaultPath]);
  }
  const lines = ["- matched generated files by type:"];
  const sortedGroups = [...groups.entries()].sort((left, right) => compareCodePoints(cleanViewKindLabels[left[0]], cleanViewKindLabels[right[0]]));
  for (const [kind, paths] of sortedGroups) {
    lines.push(`  - ${cleanViewKindLabels[kind]}: ${paths.length}`);
    for (const vaultPath of paths.slice(0, 5)) {
      lines.push(`    - ${vaultPath}`);
    }
    if (paths.length > 5) {
      lines.push(`    - ... ${paths.length - 5} more`);
    }
  }
  return lines;
}

function renderCleanViewNextCommand(result: CleanViewResult): string {
  return [
    "cranefilm",
    "clean-view",
    "--project",
    quoteCliArg(result.projectRoot),
    ...cleanViewFilterArgs(result.filter)
  ].join(" ");
}

export function renderCleanViewSummary(result: CleanViewResult): string {
  const lines = [
    result.dryRun ? "Obsidian view clean dry-run:" : "Obsidian view clean:",
    `- vault: ${result.vaultRoot}`
  ];
  if (hasActiveFilter(result.filter)) {
    lines.push("- filters:", ...renderFilterSummary(result.filter));
  }
  if (result.noOpReason) {
    lines.push(`- no-op: ${result.noOpReason}`);
    return lines.join("\n");
  }
  const wouldRemove = result.operations.filter((operation) => operation.status === "would-remove").length;
  const removed = result.operations.filter((operation) => operation.status === "removed").length;
  const missing = result.operations.filter((operation) => operation.status === "missing").length;
  const skippedModified = result.operations.filter((operation) => operation.status === "skipped-user-modified").length;
  lines.push(formatCount(result.dryRun ? "would remove generated files" : "removed generated files", result.dryRun ? wouldRemove : removed));
  lines.push(formatCount("missing manifest entries", missing));
  if (skippedModified > 0) {
    lines.push(formatCount("skipped user-modified files", skippedModified));
  }
  lines.push(formatCount("preserved untracked files", result.preservedUntrackedFiles.length));
  if (result.dryRun && wouldRemove > 0) {
    lines.push("- cleanup risk: low; only manifest-tracked generated files are targeted");
    lines.push("- boundary: source Step files and untracked notes are preserved");
    lines.push(...groupedOperationLines(result.operations.filter((operation) => operation.status === "would-remove")));
    lines.push(`- next command: ${renderCleanViewNextCommand(result)}`);
  }
  if (result.manifestUpdated) {
    lines.push("- manifest: updated for partial clean");
  }
  if (result.preservedUntrackedFiles.length > 0) {
    for (const file of result.preservedUntrackedFiles.slice(0, 5)) {
      lines.push(`  - ${file}`);
    }
    if (result.preservedUntrackedFiles.length > 5) {
      lines.push(`  - ... ${result.preservedUntrackedFiles.length - 5} more`);
    }
  }
  if (result.removedEmptyDirs.length > 0) {
    lines.push(formatCount("removed empty directories", result.removedEmptyDirs.length));
  }
  return lines.join("\n");
}

export function renderRebuildViewSummary(result: RebuildViewResult): string {
  const lines = [
    result.dryRun ? "Obsidian view rebuild dry-run:" : "Obsidian view rebuild:",
    `- project: ${result.projectRoot}`,
    `- vault: ${result.vaultRoot}`,
    `- ide: ${result.ide}`,
    `- sync: ${result.syncRan ? "ran" : result.syncPlanned ? "planned" : "skipped"}`,
    renderCleanViewSummary(result.clean),
    result.dryRun ? "Obsidian export dry-run operations against the current view:" : "Obsidian export operations:"
  ];
  const statuses = ["created", "updated", "unchanged", "skipped-user-modified", "skipped-user-config-existing", "orphaned-generated"] as const;
  for (const status of statuses) {
    lines.push(formatCount(status, result.exportResult.operations.filter((operation) => operation.status === status).length));
  }
  if (result.verificationIssues.length === 0) {
    lines.push(result.dryRun ? "- verification: skipped in dry-run" : "- verification: passed");
  } else {
    lines.push(`- verification issues: ${result.verificationIssues.length}`);
  }
  if (result.dryRun) {
    lines.push("- dry-run note: cleanup and export are previewed separately; no post-clean filesystem is simulated.");
  }
  return lines.join("\n");
}

export async function rebuildInProjectObsidianView(options: RebuildViewOptions): Promise<RebuildViewResult> {
  const projectRoot = path.resolve(options.projectRoot);
  const config = await readWorkflowProjectConfig(projectRoot);
  const ide = options.ide ?? config.ide;
  const vaultRoot = resolveInProjectObsidianView(projectRoot);
  const dryRun = options.dryRun === true;
  const syncPlanned = options.skipSync !== true;

  if (syncPlanned && !dryRun) {
    await syncProject({
      repoRoot: options.repoRoot,
      projectRoot,
      pack: config.pack,
      ide
    });
  }

  const clean = await cleanInProjectObsidianView({ projectRoot, dryRun, filter: options.filter });
  const exportResult = await exportObsidianVault({
    projectRoot,
    outRoot: vaultRoot,
    force: false,
    includePluginRecipes: options.includePluginRecipes === true,
    includeObsidianUi: options.includeObsidianUi === true,
    dryRun,
    inProjectView: true
  });
  const verification = dryRun
    ? { ok: true, issues: [] }
    : await verifyObsidianVault({
        projectRoot,
        vaultRoot
      });
  if (!verification.ok) {
    const firstIssue = verification.issues[0];
    throw new CliUserError(`Obsidian view rebuild failed verification: ${firstIssue.code}: ${firstIssue.message}`);
  }
  return {
    projectRoot,
    vaultRoot,
    ide,
    dryRun,
    syncPlanned,
    syncRan: syncPlanned && !dryRun,
    clean,
    exportResult,
    verificationIssues: verification.issues
  };
}
