import crypto from "node:crypto";
import fs from "fs-extra";
import os from "node:os";
import path from "node:path";

import { renderBaseFiles } from "./bases.js";
import { renderReviewMapCanvas, renderShotPipelineCanvas, renderShotReviewCanvases, renderWorkflowCanvas } from "./canvas.js";
import { defaultNotesIndexContent, renderDashboardFiles } from "./dashboard.js";
import {
  hashContent,
  manifestEntryForFile,
  projectionManifestPath,
  readProjectionManifest,
  renderProjectionManifest
} from "./manifest.js";
import { renderGeneratedWorkflowNote, wikiLinkTargetForVaultPath, workflowVaultPath } from "./markdown.js";
import { buildMediaReviewDisplay, renderMediaReviewFiles, type MediaReviewAsset } from "./media-viewer.js";
import { hasGeneratedFrontmatterMarker } from "./properties.js";
import { sourcePathToFsPath } from "./paths.js";
import { mediaReviewDirectory, notesIndexPath } from "./routes.js";
import { scanProjectForObsidian } from "./scan.js";
import type {
  ObsidianExportOperation,
  ObsidianExportOptions,
  ObsidianExportResult,
  ObsidianGeneratedFile,
  ObsidianProjectionManifest,
  ObsidianProjectionManifestEntry
} from "./types.js";
import { isDirectObsidianUiConfigPath, renderObsidianUiConfigFiles } from "./ui-config.js";
import { resolveInProjectObsidianView } from "../view-layer.js";
import { CliUserError } from "../cli-errors.js";
import { assertNoSymlinkInsideRoot } from "../fs-utils.js";
import { readDeviations } from "../deviations.js";
import { effectiveKeyframeMode } from "../constants.js";
import { readState } from "../libtv/project-binding.js";
import { readProjectConfig } from "../project-config.js";
import { assertExistingDirectory } from "../project-root.js";
import { parseSettingDocument } from "../setting-models.js";
import { readShotOverridesForAssemble } from "../content-assemble.js";
import { parseStoryboardDocument, resolveContentMode, sceneIdFromDirectory } from "../content-tree.js";
import { verifyProject } from "../verify.js";

const legacyUserNotesDirectory = "笔记";
const userNotesDirectory = "04_个人笔记";
// 素材副本的 vault 内子树（页面目录 05_素材审阅/关键帧 等存放页面，副本另起 _素材/）。
const mediaReviewAssetsVaultDirectory = `${mediaReviewDirectory}/_素材`;

function isInsidePath(child: string, parent: string): boolean {
  const resolvedParent = path.resolve(parent);
  const resolvedChild = path.resolve(child);
  const normParent = process.platform === "win32" ? resolvedParent.toLowerCase() : resolvedParent;
  const normChild = process.platform === "win32" ? resolvedChild.toLowerCase() : resolvedChild;
  const relative = path.relative(normParent, normChild);
  return relative.length > 0 && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function isSafeVaultRelativePath(vaultPath: string): boolean {
  if (
    vaultPath.length === 0 ||
    vaultPath.includes("\0") ||
    vaultPath.includes("\\") ||
    vaultPath.startsWith("/") ||
    /^[A-Za-z]:/u.test(vaultPath) ||
    path.isAbsolute(vaultPath)
  ) {
    return false;
  }
  const segments = vaultPath.split("/");
  return segments.every((segment) => segment.length > 0 && segment !== "." && segment !== "..");
}

function resolveSafeVaultPath(outRoot: string, vaultPath: string): string | null {
  if (!isSafeVaultRelativePath(vaultPath)) {
    return null;
  }
  const fullPath = vaultFsPath(outRoot, vaultPath);
  return isInsidePath(fullPath, outRoot) ? fullPath : null;
}

function isSameOrInsidePath(child: string, parent: string): boolean {
  return sameFsPath(child, parent) || isInsidePath(child, parent);
}

function normalizeTemplateText(text: string): string {
  return text.replace(/^\uFEFF/u, "").replace(/\r\n/gu, "\n").trim();
}

async function hasSymlinkAncestor(root: string, targetPath: string): Promise<boolean> {
  const resolvedRoot = path.resolve(root);
  const rootStat = await fs.lstat(resolvedRoot).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (rootStat && (rootStat.isSymbolicLink() || !rootStat.isDirectory())) {
    return true;
  }
  const resolvedTarget = path.resolve(targetPath);
  const relative = path.relative(resolvedRoot, resolvedTarget);
  const segments = relative.split(path.sep).filter((segment) => segment.length > 0 && segment !== ".");
  let cursor = resolvedRoot;
  for (const segment of segments) {
    cursor = path.join(cursor, segment);
    const stat = await fs.lstat(cursor).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (!stat) {
      return false;
    }
    if (stat.isSymbolicLink()) {
      return true;
    }
  }
  return false;
}

async function isVaultTargetPathSafe(
  outRoot: string,
  vaultPath: string
): Promise<{ safe: true; fullPath: string } | { safe: false; reason: string }> {
  const fullPath = resolveSafeVaultPath(outRoot, vaultPath);
  if (!fullPath) {
    return { safe: false, reason: UNSAFE_MANIFEST_VAULT_PATH_REASON };
  }
  const outRootStat = await fs.lstat(outRoot).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (outRootStat) {
    if (outRootStat.isSymbolicLink() || !outRootStat.isDirectory()) {
      return { safe: false, reason: NON_REGULAR_OR_SYMLINK_MANIFEST_PATH_REASON };
    }
    const realOutRoot = await fs.realpath(outRoot).catch(() => null);
    if (!realOutRoot) {
      return { safe: false, reason: NON_REGULAR_OR_SYMLINK_MANIFEST_PATH_REASON };
    }
    if (await hasSymlinkAncestor(outRoot, fullPath)) {
      return { safe: false, reason: NON_REGULAR_OR_SYMLINK_MANIFEST_PATH_REASON };
    }
    const targetStat = await fs.lstat(fullPath).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (targetStat && (targetStat.isSymbolicLink() || !targetStat.isFile())) {
      return { safe: false, reason: NON_REGULAR_OR_SYMLINK_MANIFEST_PATH_REASON };
    }
    const relSegments = path.relative(path.resolve(outRoot), path.resolve(fullPath)).split(path.sep).filter(Boolean);
    let cursor = path.resolve(outRoot);
    let deepestExisting = cursor;
    for (const segment of relSegments) {
      cursor = path.join(cursor, segment);
      const stat = await fs.lstat(cursor).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return null;
        throw error;
      });
      if (!stat) {
        break;
      }
      if (stat.isSymbolicLink()) {
        return { safe: false, reason: NON_REGULAR_OR_SYMLINK_MANIFEST_PATH_REASON };
      }
      deepestExisting = cursor;
    }
    const realDeepest = await fs.realpath(deepestExisting).catch(() => null);
    if (!realDeepest || !isSameOrInsidePath(realDeepest, realOutRoot)) {
      return { safe: false, reason: NON_REGULAR_OR_SYMLINK_MANIFEST_PATH_REASON };
    }
  }
  return { safe: true, fullPath };
}

async function assertSafeVaultWriteTarget(outRoot: string, vaultPath: string): Promise<string> {
  const check = await isVaultTargetPathSafe(outRoot, vaultPath);
  if (!check.safe) {
    throw new CliUserError(`Refusing to write unsafe or symlinked Obsidian vault path (${vaultPath}): ${check.reason}`);
  }
  return check.fullPath;
}

async function renameWithWindowsRetry(tempPath: string, targetPath: string): Promise<void> {
  const retryDelays = [20, 40, 80, 160, 250];
  for (let attempt = 0; attempt <= retryDelays.length; attempt += 1) {
    try {
      await fs.rename(tempPath, targetPath);
      return;
    } catch (error: unknown) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      const retryable = code === "EPERM" || code === "EBUSY" || code === "EACCES";
      if (!retryable || attempt === retryDelays.length) {
        throw error;
      }
      await new Promise<void>((resolve) => {
        setTimeout(resolve, retryDelays[attempt]!);
      });
    }
  }
}

async function writeFileAtomic(targetPath: string, content: string | Buffer, outRoot?: string): Promise<void> {
  const dir = path.dirname(targetPath);
  await fs.ensureDir(dir);
  if (outRoot) {
    const outRootStat = await fs.lstat(outRoot).catch(() => null);
    if (!outRootStat || outRootStat.isSymbolicLink() || !outRootStat.isDirectory()) {
      throw new CliUserError(`Obsidian export output must be a non-symlink directory: ${outRoot}`);
    }
    if (await hasSymlinkAncestor(outRoot, targetPath)) {
      throw new CliUserError(`Refusing to write through symlink inside Obsidian vault: ${targetPath}`);
    }
    const realOutRoot = await fs.realpath(outRoot);
    const realDir = await fs.realpath(dir);
    if (!isSameOrInsidePath(realDir, realOutRoot)) {
      throw new CliUserError(`Refusing to write outside Obsidian vault: ${targetPath}`);
    }
  }
  const existingTarget = await fs.lstat(targetPath).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (existingTarget && (existingTarget.isSymbolicLink() || !existingTarget.isFile())) {
    throw new CliUserError(`Refusing to overwrite symlink or non-regular file: ${targetPath}`);
  }
  const tempPath = path.join(dir, `.${path.basename(targetPath)}.${process.pid}.${Date.now()}.${crypto.randomUUID()}.tmp`);
  try {
    if (Buffer.isBuffer(content)) {
      await fs.writeFile(tempPath, content);
    } else {
      await fs.writeFile(tempPath, content, "utf8");
    }
    await renameWithWindowsRetry(tempPath, targetPath);
  } catch (error) {
    await fs.remove(tempPath).catch(() => undefined);
    throw error;
  }
}

async function assertExportableProject(projectRoot: string): Promise<void> {
  await assertExistingDirectory(projectRoot, "Project root");
  const { config, issues } = await readProjectConfig(projectRoot);
  if (!config) {
    throw new CliUserError(issues[0]?.message ?? "Project root is missing valid project.config.yaml");
  }
  const verification = await verifyProject({
    projectRoot,
    ide: config.ide,
    pack: config.pack
  });
  if (!verification.ok) {
    const firstIssue = verification.issues[0];
    throw new CliUserError(`Project must pass verify before exporting Obsidian projection: ${firstIssue.code}: ${firstIssue.message}`);
  }
}

async function assertSafeOutput(projectRoot: string, outRoot: string, inProjectView: boolean): Promise<void> {
  const resolvedProject = path.resolve(projectRoot);
  const resolvedOut = path.resolve(outRoot);
  if (sameFsPath(resolvedOut, resolvedProject)) {
    throw new CliUserError("Obsidian export output cannot be the project root");
  }
  if (path.parse(resolvedOut).root === resolvedOut || isInsidePath(resolvedProject, resolvedOut)) {
    throw new CliUserError("Obsidian export output must be a dedicated directory, not a filesystem root or project parent");
  }
  const expectedInProjectView = resolveInProjectObsidianView(resolvedProject);
  if (isInsidePath(resolvedOut, resolvedProject)) {
    if (!inProjectView || !sameFsPath(resolvedOut, expectedInProjectView)) {
      throw new CliUserError("Obsidian export output inside a project must use --in-project-view for _views/obsidian.");
    }
  }
  const outStat = await fs.lstat(resolvedOut).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (outStat) {
    if (outStat.isSymbolicLink()) {
      throw new CliUserError(`Obsidian export output must be a non-symlink directory: ${resolvedOut}`);
    }
    if (!outStat.isDirectory()) {
      throw new CliUserError(`Obsidian export output must be a directory: ${resolvedOut}`);
    }
  }
}

async function containsGitDirectory(root: string): Promise<boolean> {
  const rootStat = await fs.lstat(root).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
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

async function assertSafeForceOutput(outRoot: string): Promise<void> {
  const outStat = await fs.lstat(outRoot).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (!outStat) {
    return;
  }
  if (outStat.isSymbolicLink() || !outStat.isDirectory()) {
    throw new CliUserError(`Refusing to force-remove a symlink or non-directory Obsidian output: ${outRoot}`);
  }
  if (await containsGitDirectory(outRoot)) {
    throw new CliUserError("Refusing to force-remove an Obsidian output directory containing .git");
  }
  const entries = await fs.readdir(outRoot);
  const manifestStat = await fs.lstat(vaultFsPath(outRoot, projectionManifestPath)).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  const hasManifest = Boolean(manifestStat && !manifestStat.isSymbolicLink() && manifestStat.isFile());
  if (entries.length > 0 && !hasManifest) {
    throw new CliUserError(`Refusing to force-remove a non-empty Obsidian output directory without ${projectionManifestPath}`);
  }
}

const currentVaultTopDirectories = ["00_开始审阅", "01_阶段审核", "02_按镜头联查", "03_审阅工具", "04_个人笔记", "05_素材审阅"] as const;

function isCurrentVaultLayout(manifest: ObsidianProjectionManifest | null): boolean {
  return (manifest?.files ?? []).some((entry) =>
    currentVaultTopDirectories.some(
      (dir) => entry.vaultPath === dir || entry.vaultPath.startsWith(`${dir}/`)
    )
  );
}

async function assertVaultOwnership(projectRoot: string, outRoot: string, inProjectView: boolean): Promise<void> {
  // The in-project view is owned by the project itself by construction.
  if (inProjectView) {
    return;
  }
  const manifest = await readProjectionManifest(outRoot);
  // Only block cross-project reuse of a CURRENT-layout vault. Legacy-layout vaults (旧目录
  // like 流程/ or 笔记/) are an explicit migration path and may carry a stale projectName.
  if (
    manifest?.projectName &&
    manifest.projectName !== path.basename(projectRoot) &&
    isCurrentVaultLayout(manifest)
  ) {
    throw new CliUserError(
      `Refusing to export into an Obsidian vault owned by another project (${manifest.projectName}). ` +
        "Choose a dedicated output directory for each project."
    );
  }
}

function exportLockPath(outRoot: string): string {
  return path.join(path.dirname(path.resolve(outRoot)), `${path.basename(outRoot)}.cranefilm-export.lock`);
}

const EXPORT_LOCK_HEARTBEAT_MS = 5_000;
const EXPORT_LOCK_STALE_MS = 60_000;
const EXPORT_LOCK_LEGACY_STALE_MS = 10 * 60_000;

interface ExportLockPayload {
  projectName?: string;
  pid?: number;
  host?: string;
  token?: string;
  heartbeatMs?: number;
  startedAt?: string;
}

function isExportLockPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    return code === "EPERM";
  }
}

function isExportLockStale(parsed: ExportLockPayload | null, ageMs: number, localHost: string): boolean {
  if (!parsed) {
    return ageMs > EXPORT_LOCK_STALE_MS;
  }
  if (parsed.host === localHost) {
    if (typeof parsed.pid === "number" && !isExportLockPidAlive(parsed.pid)) {
      return true;
    }
    if (typeof parsed.heartbeatMs === "number" && parsed.heartbeatMs > 0) {
      return ageMs > Math.max(EXPORT_LOCK_STALE_MS, parsed.heartbeatMs * 6);
    }
    return ageMs > EXPORT_LOCK_LEGACY_STALE_MS;
  }
  if (parsed.host === undefined) {
    if (ageMs <= EXPORT_LOCK_STALE_MS) {
      return false;
    }
    if (typeof parsed.pid !== "number" || !isExportLockPidAlive(parsed.pid)) {
      return true;
    }
    return ageMs > EXPORT_LOCK_LEGACY_STALE_MS;
  }
  return ageMs > EXPORT_LOCK_LEGACY_STALE_MS;
}

async function acquireExportLock(outRoot: string, projectName: string): Promise<() => Promise<void>> {
  const lockPath = exportLockPath(outRoot);
  await fs.ensureDir(path.dirname(lockPath));
  const localHost = os.hostname();
  const token = crypto.randomUUID();
  const payload: ExportLockPayload = {
    projectName,
    pid: process.pid,
    host: localHost,
    token,
    heartbeatMs: EXPORT_LOCK_HEARTBEAT_MS,
    startedAt: new Date().toISOString()
  };

  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      const handle = await fs.promises.open(lockPath, "wx");
      try {
        await handle.writeFile(JSON.stringify(payload), "utf8");
      } finally {
        await handle.close();
      }
      let released = false;
      const heartbeatTimer = setInterval(() => {
        if (released) return;
        const now = new Date();
        void fs.promises.utimes(lockPath, now, now).catch(() => undefined);
      }, EXPORT_LOCK_HEARTBEAT_MS);
      heartbeatTimer.unref?.();

      return async () => {
        if (released) return;
        released = true;
        clearInterval(heartbeatTimer);
        try {
          const stat = await fs.lstat(lockPath).catch(() => null);
          if (!stat || stat.isSymbolicLink() || !stat.isFile()) {
            return;
          }
          const current = JSON.parse(await fs.readFile(lockPath, "utf8")) as ExportLockPayload;
          if (current?.token === token) {
            await fs.unlink(lockPath);
          }
        } catch {
          // ignore cleanup failures
        }
      };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") {
        throw error;
      }
      const lockStat = await fs.lstat(lockPath).catch((statErr: unknown) => {
        if ((statErr as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return null;
        throw statErr;
      });
      if (!lockStat) {
        continue;
      }
      if (lockStat.isSymbolicLink() || !lockStat.isFile()) {
        throw new CliUserError(`Refusing to use symlink or non-regular Obsidian export lock file: ${lockPath}`);
      }
      let parsed: ExportLockPayload | null = null;
      try {
        const raw = JSON.parse(await fs.readFile(lockPath, "utf8")) as unknown;
        if (raw && typeof raw === "object" && !Array.isArray(raw)) {
          parsed = raw as ExportLockPayload;
        }
      } catch {
        parsed = null;
      }
      const ageMs = Math.max(0, Date.now() - lockStat.mtimeMs);
      if (attempt < 3 && isExportLockStale(parsed, ageMs, localHost)) {
        const tombstone = `${lockPath}.stale.${process.pid}.${crypto.randomUUID()}`;
        try {
          await fs.rename(lockPath, tombstone);
          await fs.unlink(tombstone).catch(() => undefined);
          continue;
        } catch (renameErr) {
          if ((renameErr as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
            continue;
          }
        }
      }
      const owner = typeof parsed?.projectName === "string" ? parsed.projectName : "";
      throw new CliUserError(
        `Another Obsidian export is already running for this output directory${owner ? ` (project ${owner})` : ""}. ` +
          `If no export is running, remove the stale lock file: ${lockPath}`
      );
    }
  }
  throw new CliUserError(`Unable to acquire Obsidian export lock after stale recovery retries: ${lockPath}`);
}

function vaultFsPath(outRoot: string, vaultPath: string): string {
  return path.join(outRoot, ...vaultPath.split("/"));
}

async function currentFileHash(fullPath: string): Promise<string | null> {
  const stat = await fs.lstat(fullPath).catch(() => null);
  if (!stat || stat.isSymbolicLink() || !stat.isFile()) {
    return null;
  }
  return hashContent(await fs.readFile(fullPath, "utf8"));
}

async function isKnownGeneratedFileWithoutManifest(fullPath: string): Promise<boolean> {
  const stat = await fs.lstat(fullPath).catch(() => null);
  if (!stat || stat.isSymbolicLink() || !stat.isFile()) {
    return false;
  }
  if (/\.(base|canvas)$/.test(fullPath)) {
    return true;
  }
  if (!fullPath.endsWith(".md")) {
    return false;
  }
  const content = await fs.readFile(fullPath, "utf8");
  return hasGeneratedFrontmatterMarker(content);
}

function manifestByVaultPath(manifest: ObsidianProjectionManifest | null): Map<string, ObsidianProjectionManifestEntry> {
  const entries = new Map<string, ObsidianProjectionManifestEntry>();
  for (const entry of manifest?.files ?? []) {
    entries.set(entry.vaultPath, entry);
  }
  return entries;
}

function sameFsPath(left: string, right: string): boolean {
  const resolvedLeft = path.resolve(left);
  const resolvedRight = path.resolve(right);
  if (process.platform === "win32") {
    return resolvedLeft.toLowerCase() === resolvedRight.toLowerCase();
  }
  return resolvedLeft === resolvedRight;
}

interface UserNoteBackup {
  sourcePath: string;
  destinationPath: string;
  content: Buffer;
}

async function listRegularFiles(
  root: string,
  current = root,
  realRoot?: string,
  excludedDirNames: ReadonlySet<string> = new Set([".git", "node_modules"])
): Promise<string[]> {
  const resolvedRoot = realRoot ?? (await (async () => {
    const rootStat = await fs.lstat(root).catch(() => null);
    if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      return null;
    }
    return fs.realpath(root).catch(() => null);
  })());
  if (!resolvedRoot) {
    return [];
  }
  const currentStat = await fs.lstat(current).catch(() => null);
  if (!currentStat || currentStat.isSymbolicLink() || !currentStat.isDirectory()) {
    return [];
  }
  const realCurrent = await fs.realpath(current).catch(() => null);
  if (!realCurrent || !isSameOrInsidePath(realCurrent, resolvedRoot)) {
    return [];
  }
  const entries = await fs.readdir(current, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    if (excludedDirNames.has(entry.name)) {
      continue;
    }
    const fullPath = path.join(current, entry.name);
    const entryStat = await fs.lstat(fullPath).catch(() => null);
    if (!entryStat || entryStat.isSymbolicLink()) {
      continue;
    }
    if (entryStat.isDirectory()) {
      files.push(...await listRegularFiles(root, fullPath, resolvedRoot, excludedDirNames));
    } else if (entryStat.isFile()) {
      const realFile = await fs.realpath(fullPath).catch(() => null);
      if (!realFile || !isInsidePath(realFile, resolvedRoot)) {
        continue;
      }
      files.push(path.relative(root, fullPath).replace(/\\/g, "/"));
    }
  }
  return files;
}

async function collectUserNoteBackups(outRoot: string, previousManifest: ObsidianProjectionManifest | null): Promise<UserNoteBackup[]> {
  const outRootStat = await fs.lstat(outRoot).catch(() => null);
  if (!outRootStat || outRootStat.isSymbolicLink() || !outRootStat.isDirectory()) {
    return [];
  }
  const realOutRoot = await fs.realpath(outRoot).catch(() => null);
  if (!realOutRoot) {
    return [];
  }
  const tracked = manifestByVaultPath(previousManifest);
  const normalizedDefaultNotesIndex = normalizeTemplateText(defaultNotesIndexContent);
  const backups: UserNoteBackup[] = [];
  for (const directory of [userNotesDirectory, legacyUserNotesDirectory]) {
    const dirFullPath = vaultFsPath(outRoot, directory);
    const dirStat = await fs.lstat(dirFullPath).catch(() => null);
    if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      continue;
    }
    const realDir = await fs.realpath(dirFullPath).catch(() => null);
    if (!realDir || !isInsidePath(realDir, realOutRoot)) {
      continue;
    }
    for (const relativePath of await listRegularFiles(dirFullPath, dirFullPath, realDir)) {
      const sourcePath = `${directory}/${relativePath}`;
      const isNotesIndex = relativePath === "说明.md";
      const check = await isVaultTargetPathSafe(outRoot, sourcePath);
      if (!check.safe) {
        continue;
      }
      const fileStat = await fs.lstat(check.fullPath).catch(() => null);
      if (!fileStat || fileStat.isSymbolicLink() || !fileStat.isFile()) {
        continue;
      }
      const realFile = await fs.realpath(check.fullPath).catch(() => null);
      if (!realFile || !isInsidePath(realFile, realDir)) {
        continue;
      }
      const contentBuf = await fs.readFile(check.fullPath);
      if (isNotesIndex) {
        // 先判断内容是否偏离默认模板，不再因 tracked.has(04_个人笔记/说明.md) 提前跳过导致用户意见被清掉。
        if (normalizeTemplateText(contentBuf.toString("utf8")) === normalizedDefaultNotesIndex) {
          continue;
        }
      } else {
        const previousEntry = tracked.get(sourcePath);
        if (previousEntry && hashContent(contentBuf.toString("utf8")) === previousEntry.contentHash) {
          continue;
        }
      }
      const destinationPath = directory === legacyUserNotesDirectory
        ? `${userNotesDirectory}/${relativePath}`
        : sourcePath;
      backups.push({ sourcePath, destinationPath, content: contentBuf });
    }
  }
  return backups;
}

async function collectObsidianUserConfigBackups(outRoot: string): Promise<UserNoteBackup[]> {
  const outRootStat = await fs.lstat(outRoot).catch(() => null);
  if (!outRootStat || outRootStat.isSymbolicLink() || !outRootStat.isDirectory()) {
    return [];
  }
  const realOutRoot = await fs.realpath(outRoot).catch(() => null);
  if (!realOutRoot) {
    return [];
  }
  const obsidianDir = vaultFsPath(outRoot, ".obsidian");
  const dirStat = await fs.lstat(obsidianDir).catch(() => null);
  if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    return [];
  }
  const realDir = await fs.realpath(obsidianDir).catch(() => null);
  if (!realDir || !isInsidePath(realDir, realOutRoot)) {
    return [];
  }
  const backups: UserNoteBackup[] = [];
  const excluded = new Set([".git", "node_modules", "cranefilm-suggested"]);
  for (const relativePath of await listRegularFiles(obsidianDir, obsidianDir, realDir, excluded)) {
    const sourcePath = `.obsidian/${relativePath}`;
    const check = await isVaultTargetPathSafe(outRoot, sourcePath);
    if (!check.safe) {
      continue;
    }
    const fileStat = await fs.lstat(check.fullPath).catch(() => null);
    if (!fileStat || fileStat.isSymbolicLink() || !fileStat.isFile()) {
      continue;
    }
    const realFile = await fs.realpath(check.fullPath).catch(() => null);
    if (!realFile || !isInsidePath(realFile, realDir)) {
      continue;
    }
    const contentBuf = await fs.readFile(check.fullPath);
    backups.push({ sourcePath, destinationPath: sourcePath, content: contentBuf });
  }
  return backups;
}

async function restoreUserNoteBackups(
  outRoot: string,
  backups: UserNoteBackup[],
  dryRun: boolean,
  operations: ObsidianExportOperation[]
): Promise<void> {
  if (backups.length === 0) {
    return;
  }
  const restoredDestinations = new Set<string>();
  for (const backup of backups) {
    const sourceCheck = await isVaultTargetPathSafe(outRoot, backup.sourcePath);
    const destinationCheck = await isVaultTargetPathSafe(outRoot, backup.destinationPath);
    if (!sourceCheck.safe || !destinationCheck.safe) {
      operations.push({
        status: "skipped-user-modified",
        vaultPath: backup.sourcePath,
        reason: NON_REGULAR_OR_SYMLINK_MANIFEST_PATH_REASON
      });
      continue;
    }
    const sourceFullPath = sourceCheck.fullPath;
    const destinationFullPath = destinationCheck.fullPath;
    const destinationWasRestored = restoredDestinations.has(backup.destinationPath);
    const destinationStat = await fs.lstat(destinationFullPath).catch(() => null);
    if (backup.sourcePath !== backup.destinationPath && (destinationWasRestored || destinationStat !== null)) {
      operations.push({
        status: "skipped-user-modified",
        vaultPath: backup.sourcePath,
        reason: `user note migration target already exists: ${backup.destinationPath}`
      });
      if (!dryRun) {
        await writeFileAtomic(sourceFullPath, backup.content, outRoot);
      }
      continue;
    }
    if (dryRun) {
      continue;
    }
    await writeFileAtomic(destinationFullPath, backup.content, outRoot);
    restoredDestinations.add(backup.destinationPath);
    if (backup.sourcePath !== backup.destinationPath) {
      const latestSourceCheck = await isVaultTargetPathSafe(outRoot, backup.sourcePath);
      if (latestSourceCheck.safe) {
        const sourceStat = await fs.lstat(latestSourceCheck.fullPath).catch(() => null);
        if (sourceStat && !sourceStat.isSymbolicLink() && sourceStat.isFile()) {
          await fs.unlink(latestSourceCheck.fullPath);
        }
      }
    }
  }
}

async function removeSafeOrphanedGeneratedFiles(outRoot: string, operations: ObsidianExportOperation[], dryRun: boolean): Promise<void> {
  if (dryRun) {
    return;
  }
  const realOutRoot = await fs.realpath(outRoot).catch(() => null);
  if (!realOutRoot) {
    return;
  }
  for (const operation of operations.filter((candidate) => candidate.status === "orphaned-generated")) {
    const fullPath = resolveSafeVaultPath(outRoot, operation.vaultPath);
    if (!fullPath) {
      continue;
    }
    if (await hasSymlinkAncestor(outRoot, fullPath)) {
      continue;
    }
    const stat = await fs.lstat(fullPath).catch(() => null);
    if (!stat || stat.isSymbolicLink() || !stat.isFile()) {
      continue;
    }
    const realParent = await fs.realpath(path.dirname(fullPath)).catch(() => null);
    if (!realParent || (!sameFsPath(realParent, realOutRoot) && !isInsidePath(realParent, realOutRoot))) {
      continue;
    }
    await fs.unlink(fullPath);
  }
}

/**
 * 规划生成文件的写入操作。
 *
 * forceRebuild（--force）时磁盘还住在原状（删除发生在规划之后）：照常读真实哈希、
 * 对照真实旧清单分类，报告才能区分 created／updated／unchanged；与普通导出的差别是
 * 被手改的文件不跳过（--force 语义即覆盖重建，跳过会让删除后的 vault 缺文件），
 * UI 配置也不再当作本地用户状态保留。
 */
const UNSAFE_MANIFEST_VAULT_PATH_REASON = "previous manifest vaultPath is unsafe and will not be touched";
const NON_REGULAR_OR_SYMLINK_MANIFEST_PATH_REASON =
  "previous manifest path is a directory, symlink, or behind a symlink and will not be removed";

async function planGeneratedFiles(
  outRoot: string,
  files: ObsidianGeneratedFile[],
  previousManifest: ObsidianProjectionManifest | null,
  forceRebuild: boolean,
  preservedUserNotePaths: ReadonlySet<string> = new Set()
): Promise<ObsidianExportOperation[]> {
  const operations: ObsidianExportOperation[] = [];
  const previousEntries = manifestByVaultPath(previousManifest);
  const nextPaths = new Set(files.map((file) => file.vaultPath));

  for (const file of files) {
    const targetCheck = await isVaultTargetPathSafe(outRoot, file.vaultPath);
    if (!targetCheck.safe) {
      operations.push({
        status: "skipped-user-modified",
        vaultPath: file.vaultPath,
        sourcePath: file.sourcePath,
        reason: targetCheck.reason
      });
      continue;
    }
    if (file.vaultPath === notesIndexPath && preservedUserNotePaths.has(notesIndexPath)) {
      operations.push({
        status: "skipped-user-modified",
        vaultPath: file.vaultPath,
        sourcePath: file.sourcePath,
        reason: "user-edited personal notes index is preserved"
      });
      continue;
    }
    const fullPath = targetCheck.fullPath;
    const nextHash = hashContent(file.content);
    const currentHash = await currentFileHash(fullPath);
    const previousEntry = previousEntries.get(file.vaultPath);

    if (currentHash === null) {
      operations.push({ status: "created", vaultPath: file.vaultPath, sourcePath: file.sourcePath });
      continue;
    }
    if (isDirectObsidianUiConfigPath(file.vaultPath)) {
      if (forceRebuild && currentHash === nextHash) {
        operations.push({ status: "unchanged", vaultPath: file.vaultPath, sourcePath: file.sourcePath });
      } else {
        operations.push({
          status: "skipped-user-config-existing",
          vaultPath: file.vaultPath,
          sourcePath: file.sourcePath,
          reason: "existing Obsidian UI config is local user state"
        });
      }
      continue;
    }
    if (currentHash === nextHash) {
      operations.push({ status: "unchanged", vaultPath: file.vaultPath, sourcePath: file.sourcePath });
      continue;
    }
    if (forceRebuild) {
      operations.push({
        status: "updated",
        vaultPath: file.vaultPath,
        sourcePath: file.sourcePath,
        reason:
          previousEntry && currentHash !== previousEntry.contentHash
            ? "force rebuild overwrites a locally modified generated file"
            : "content differs from the current projection"
      });
      continue;
    }
    if (!previousEntry) {
      if (await isKnownGeneratedFileWithoutManifest(fullPath)) {
        operations.push({ status: "updated", vaultPath: file.vaultPath, sourcePath: file.sourcePath, reason: "generated file without previous manifest" });
      } else {
        operations.push({
          status: "skipped-user-modified",
          vaultPath: file.vaultPath,
          sourcePath: file.sourcePath,
          reason: "existing file is not recorded in the projection manifest"
        });
      }
      continue;
    }
    if (currentHash !== previousEntry.contentHash) {
      operations.push({
        status: "skipped-user-modified",
        vaultPath: file.vaultPath,
        sourcePath: file.sourcePath,
        reason: "current file hash differs from previous manifest"
      });
      continue;
    }
    operations.push({ status: "updated", vaultPath: file.vaultPath, sourcePath: file.sourcePath });
  }

  for (const entry of previousEntries.values()) {
    if (!nextPaths.has(entry.vaultPath)) {
      const safeFullPath = resolveSafeVaultPath(outRoot, entry.vaultPath);
      if (!safeFullPath) {
        operations.push({
          status: "skipped-user-modified",
          vaultPath: entry.vaultPath,
          sourcePath: entry.sourcePath,
          reason: UNSAFE_MANIFEST_VAULT_PATH_REASON
        });
        continue;
      }
      const orphanStat = await fs.lstat(safeFullPath).catch(() => null);
      if ((orphanStat && (orphanStat.isSymbolicLink() || !orphanStat.isFile())) || (await hasSymlinkAncestor(outRoot, safeFullPath))) {
        operations.push({
          status: "skipped-user-modified",
          vaultPath: entry.vaultPath,
          sourcePath: entry.sourcePath,
          reason: NON_REGULAR_OR_SYMLINK_MANIFEST_PATH_REASON
        });
        continue;
      }
      if (!forceRebuild) {
        const currentHash = await currentFileHash(safeFullPath);
        if (currentHash !== null && currentHash !== entry.contentHash) {
          operations.push({
            status: "skipped-user-modified",
            vaultPath: entry.vaultPath,
            sourcePath: entry.sourcePath,
            reason: "old generated file was modified and is retained for manual migration"
          });
          continue;
        }
      }
      operations.push({
        status: "orphaned-generated",
        vaultPath: entry.vaultPath,
        sourcePath: entry.sourcePath,
        reason: "recorded in previous manifest but not generated this run"
      });
    }
  }
  return operations;
}

/**
 * 素材审阅（B3）：把 05_素材审阅 页面里引用的素材文件复制进 vault。
 *
 * 外部 vault 里没有项目的 outputs/ 目录，页面必须嵌入 vault 内的副本，
 * 否则 Obsidian 显示不出图片。源文件缺失时跳过复制：页面那边已经写成
 * 「文件缺失：<原相对路径>」，导出不因此失败。
 */
async function assertSafeMediaSource(projectRoot: string, asset: MediaReviewAsset): Promise<void> {
  if (!asset.exists) {
    return;
  }
  if (sameFsPath(asset.sourcePath, projectRoot)) {
    throw new CliUserError(`Refusing media asset pointing to project root: ${asset.relativePath}`);
  }
  await assertNoSymlinkInsideRoot(projectRoot, asset.sourcePath, "素材源文件");
  const srcStat = await fs.lstat(asset.sourcePath).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (!srcStat || srcStat.isSymbolicLink() || !srcStat.isFile()) {
    throw new CliUserError(`Refusing to copy symlink or non-regular media source: ${asset.relativePath}`);
  }
}

async function copyMediaReviewAssets(projectRoot: string, outRoot: string, assets: MediaReviewAsset[]): Promise<void> {
  const mediaReviewRoot = vaultFsPath(outRoot, mediaReviewDirectory);
  const assetsRoot = vaultFsPath(outRoot, mediaReviewAssetsVaultDirectory);
  for (const asset of assets) {
    if (!asset.exists) {
      continue;
    }
    await assertSafeMediaSource(projectRoot, asset);
    if (!isSafeVaultRelativePath(asset.vaultPath)) {
      throw new CliUserError(`Refusing unsafe media asset vaultPath: ${asset.vaultPath}`);
    }
    const destinationPath = vaultFsPath(outRoot, asset.vaultPath);
    if (!isInsidePath(destinationPath, assetsRoot)) {
      throw new CliUserError(`Refusing media asset outside ${mediaReviewAssetsVaultDirectory}: ${asset.vaultPath}`);
    }
    const outRootStat = await fs.lstat(outRoot).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (outRootStat && (outRootStat.isSymbolicLink() || !outRootStat.isDirectory())) {
      throw new CliUserError(`Refusing to copy media assets into symlink or non-directory vault root: ${outRoot}`);
    }
    const realOutRoot = outRootStat ? await fs.realpath(outRoot) : path.resolve(outRoot);
    const mediaReviewStat = await fs.lstat(mediaReviewRoot).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (mediaReviewStat) {
      if (mediaReviewStat.isSymbolicLink() || !mediaReviewStat.isDirectory()) {
        throw new CliUserError(`Refusing to copy media assets through symlink or non-directory: ${mediaReviewDirectory}`);
      }
      const realMediaReviewRoot = await fs.realpath(mediaReviewRoot);
      if (!isInsidePath(realMediaReviewRoot, realOutRoot)) {
        throw new CliUserError(`Media review directory escapes output vault: ${mediaReviewDirectory}`);
      }
    }
    const assetsRootStat = await fs.lstat(assetsRoot).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (assetsRootStat) {
      if (assetsRootStat.isSymbolicLink() || !assetsRootStat.isDirectory()) {
        throw new CliUserError(`Refusing to copy media assets through symlink or non-directory: ${mediaReviewAssetsVaultDirectory}`);
      }
      const realAssetsRoot = await fs.realpath(assetsRoot);
      if (!isInsidePath(realAssetsRoot, realOutRoot)) {
        throw new CliUserError(`Media assets root escapes output vault: ${mediaReviewAssetsVaultDirectory}`);
      }
      const relSegments = path.relative(path.resolve(assetsRoot), path.resolve(destinationPath)).split(path.sep).filter(Boolean);
      let cursor = assetsRoot;
      let deepestExisting = assetsRoot;
      for (const segment of relSegments) {
        cursor = path.join(cursor, segment);
        const stat = await fs.lstat(cursor).catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return null;
          throw error;
        });
        if (!stat) {
          break;
        }
        if (stat.isSymbolicLink()) {
          throw new CliUserError(`Refusing to copy media asset onto symlink path: ${asset.vaultPath}`);
        }
        deepestExisting = cursor;
      }
      const realDeepest = await fs.realpath(deepestExisting);
      if (!sameFsPath(realDeepest, realAssetsRoot) && !isInsidePath(realDeepest, realAssetsRoot)) {
        throw new CliUserError(`Media asset destination escapes ${mediaReviewAssetsVaultDirectory}: ${asset.vaultPath}`);
      }
    }
    await fs.ensureDir(path.dirname(destinationPath));
    await fs.copy(asset.sourcePath, destinationPath, { dereference: false });
  }
}

/**
 * 素材审阅（B3）：清理 vault 里已经没有对应素材记录的旧副本。
 *
 * 复制只增不删，素材记录里删掉某个候选后 vault 会留下孤儿副本。清理范围严格限定在
 * 05_素材审阅/_素材 这一棵子树内：先递归列出该目录下的所有文件，凡是 vault 路径
 * （POSIX 形式）不在本次计划清单里的就删除，删完把空目录一并收掉。目录不存在或路径
 * 包含符号链接/越界时直接返回，不做任何删除。05_素材审阅 下的页面 md 与 04_个人笔记
 * 等其它目录不在遍历起点之内，不会被碰到。
 */
export async function removeOrphanedMediaAssets(outRoot: string, plannedAssets: MediaReviewAsset[]): Promise<void> {
  const outRootStat = await fs.lstat(outRoot).catch(() => null);
  if (!outRootStat || outRootStat.isSymbolicLink() || !outRootStat.isDirectory()) {
    return;
  }
  const realOutRoot = await fs.realpath(outRoot).catch(() => null);
  if (!realOutRoot) {
    return;
  }
  const mediaReviewRoot = vaultFsPath(outRoot, mediaReviewDirectory);
  const mediaReviewStat = await fs.lstat(mediaReviewRoot).catch(() => null);
  if (!mediaReviewStat || mediaReviewStat.isSymbolicLink() || !mediaReviewStat.isDirectory()) {
    return;
  }
  const realMediaReviewRoot = await fs.realpath(mediaReviewRoot).catch(() => null);
  if (!realMediaReviewRoot || !isInsidePath(realMediaReviewRoot, realOutRoot)) {
    return;
  }
  const assetsRoot = vaultFsPath(outRoot, mediaReviewAssetsVaultDirectory);
  const assetsRootStat = await fs.lstat(assetsRoot).catch(() => null);
  if (!assetsRootStat || assetsRootStat.isSymbolicLink() || !assetsRootStat.isDirectory()) {
    return;
  }
  const realAssetsRoot = await fs.realpath(assetsRoot).catch(() => null);
  if (!realAssetsRoot || !isInsidePath(realAssetsRoot, realOutRoot)) {
    return;
  }
  const normalizeKey = (targetPath: string): string => {
    const resolved = path.resolve(targetPath);
    return process.platform === "win32" ? resolved.toLowerCase() : resolved;
  };
  const plannedFullPaths = new Set(plannedAssets.map((asset) => normalizeKey(vaultFsPath(outRoot, asset.vaultPath))));
  const removedDirectories: string[] = [];

  const walk = async (current: string): Promise<void> => {
    const currentStat = await fs.lstat(current).catch(() => null);
    if (!currentStat || currentStat.isSymbolicLink() || !currentStat.isDirectory()) {
      return;
    }
    const realCurrent = await fs.realpath(current).catch(() => null);
    if (!realCurrent || !isSameOrInsidePath(realCurrent, realAssetsRoot)) {
      return;
    }
    const entries = await fs.readdir(current, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(current, entry.name);
      const entryStat = await fs.lstat(fullPath).catch(() => null);
      if (!entryStat || entryStat.isSymbolicLink()) {
        continue;
      }
      if (entryStat.isDirectory()) {
        const realDir = await fs.realpath(fullPath).catch(() => null);
        if (!realDir || !isInsidePath(realDir, realAssetsRoot)) {
          continue;
        }
        await walk(fullPath);
        removedDirectories.push(fullPath);
        continue;
      }
      if (!entryStat.isFile()) {
        continue;
      }
      // 安全边界：只删 _素材 子树内的非符号链接普通文件，且只删这次没有计划到的。
      if (!isInsidePath(fullPath, assetsRoot)) {
        continue;
      }
      const realParent = await fs.realpath(path.dirname(fullPath)).catch(() => null);
      if (!realParent || !isSameOrInsidePath(realParent, realAssetsRoot)) {
        continue;
      }
      if (plannedFullPaths.has(normalizeKey(fullPath))) {
        continue;
      }
      await fs.unlink(fullPath);
    }
  };

  await walk(assetsRoot);
  // 由深到浅收掉空目录（walk 是后序收集，_素材 本身排在最后）；非空目录保留。
  for (const directory of [...removedDirectories, assetsRoot]) {
    if (!isSameOrInsidePath(directory, assetsRoot)) {
      continue;
    }
    const dirStat = await fs.lstat(directory).catch(() => null);
    if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      continue;
    }
    const realDir = await fs.realpath(directory).catch(() => null);
    if (!realDir || !isSameOrInsidePath(realDir, realAssetsRoot)) {
      continue;
    }
    const remaining = await fs.readdir(directory);
    if (remaining.length === 0) {
      await fs.rmdir(directory);
    }
  }
}

async function writeGeneratedFiles(
  outRoot: string,
  files: ObsidianGeneratedFile[],
  operations: ObsidianExportOperation[],
  forceRebuild: boolean
): Promise<void> {
  const writablePaths = forceRebuild
    ? new Set(
        operations
          .filter(
            (operation) =>
              operation.status === "created" ||
              operation.status === "updated" ||
              operation.status === "unchanged"
          )
          .map((operation) => operation.vaultPath)
      )
    : new Set(
        operations
          .filter((operation) => operation.status === "created" || operation.status === "updated")
          .map((operation) => operation.vaultPath)
      );
  for (const file of files.filter((generatedFile) => writablePaths.has(generatedFile.vaultPath))) {
    const fullPath = await assertSafeVaultWriteTarget(outRoot, file.vaultPath);
    await writeFileAtomic(fullPath, file.content, outRoot);
  }
}

function createManifest(
  projectRoot: string,
  outRoot: string,
  projectName: string,
  files: ObsidianGeneratedFile[],
  operations: ObsidianExportOperation[],
  previousManifest: ObsidianProjectionManifest | null,
  preservedUserNotePaths: ReadonlySet<string> = new Set()
): ObsidianProjectionManifest {
  const skippedPaths = new Set(operations.filter((operation) => operation.status === "skipped-user-modified").map((operation) => operation.vaultPath));
  const previousEntries = manifestByVaultPath(previousManifest);
  const nextEntries = files
    .filter(
      (file) =>
        !skippedPaths.has(file.vaultPath) &&
        !isDirectObsidianUiConfigPath(file.vaultPath) &&
        !(file.vaultPath === notesIndexPath && preservedUserNotePaths.has(notesIndexPath))
    )
    .map((file) => manifestEntryForFile(file));
  const droppedUnsafePaths = new Set(
    operations
      .filter(
        (operation) =>
          operation.status === "skipped-user-modified" &&
          (operation.reason === UNSAFE_MANIFEST_VAULT_PATH_REASON ||
            operation.reason === NON_REGULAR_OR_SYMLINK_MANIFEST_PATH_REASON)
      )
      .map((operation) => operation.vaultPath)
  );
  for (const vaultPath of skippedPaths) {
    if (droppedUnsafePaths.has(vaultPath)) {
      continue;
    }
    // 用户手改过的 04_个人笔记/说明.md 转为纯用户笔记，不再回写旧模板哈希到清单，避免 verify-obsidian 报哈希冲突。
    if (vaultPath === notesIndexPath && preservedUserNotePaths.has(notesIndexPath)) {
      continue;
    }
    const previousEntry = previousEntries.get(vaultPath);
    if (previousEntry && isSafeVaultRelativePath(vaultPath)) {
      nextEntries.push(previousEntry);
    }
  }
  const viewMode = sameFsPath(outRoot, resolveInProjectObsidianView(projectRoot)) ? "in-project-view" : "external-vault";
  return {
    schemaVersion: 2,
    generator: "cranefilm",
    generatedAt: new Date().toISOString(),
    projectName,
    projectRoot: ".",
    ...(viewMode === "in-project-view" ? { projectRootRelativePath: "../.." } : {}),
    viewMode,
    files: nextEntries.sort((left, right) => left.vaultPath.localeCompare(right.vaultPath))
  };
}

export async function exportObsidianVault(options: ObsidianExportOptions): Promise<ObsidianExportResult> {
  const projectRoot = path.resolve(options.projectRoot);
  const outRoot = path.resolve(options.outRoot);
  await assertExportableProject(projectRoot);
  await assertSafeOutput(projectRoot, outRoot, options.inProjectView === true);
  await assertVaultOwnership(projectRoot, outRoot, options.inProjectView === true);
  const projectName = path.basename(projectRoot);
  // The concurrency lock guards EXTERNAL vault exports, where multiple projects may target one
  // shared output directory. In-project views are per-project and deterministic, so no lock is
  // needed (and a shared lock path would let unrelated concurrent exports interfere).
  const inProjectView = options.inProjectView === true;
  const releaseLock = options.dryRun || inProjectView ? async () => {} : await acquireExportLock(outRoot, projectName);
  try {
    const previousManifest = await readProjectionManifest(outRoot);
    const userNoteBackups = await collectUserNoteBackups(outRoot, previousManifest);
    const obsidianUiBackups = options.force ? await collectObsidianUserConfigBackups(outRoot) : [];
    const preservedUserNotePaths = new Set(userNoteBackups.map((backup) => backup.destinationPath));
    if (options.force) {
      await assertSafeForceOutput(outRoot);
    }

    const sourceFiles = await scanProjectForObsidian(projectRoot);
    if (sourceFiles.length === 0) {
      throw new CliUserError("Project has no Step markdown source files to export to Obsidian.");
    }
    const workflowFiles: ObsidianGeneratedFile[] = [];
    const vaultPathOwners = new Map<string, string>();
    const originalContents = new Map<string, string>();
    const entityTargets = new Map<string, string>();
    for (const sourceFile of sourceFiles) {
      const originalContent = await fs.readFile(sourcePathToFsPath(projectRoot, sourceFile.sourcePath), "utf8");
      originalContents.set(sourceFile.sourcePath, originalContent);
      const vaultPath = workflowVaultPath(sourceFile);
      const previousOwner = vaultPathOwners.get(vaultPath);
      if (previousOwner !== undefined) {
        throw new CliUserError(
          `Obsidian projection collision: ${vaultPath} is generated from both ${previousOwner} and ${sourceFile.sourcePath}. ` +
            "Rename one of the source files so each source file projects to a unique vault path."
        );
      }
      vaultPathOwners.set(vaultPath, sourceFile.sourcePath);
      const targetBase = wikiLinkTargetForVaultPath(vaultPath);
      const formatEntityTarget = (headingRaw: string | undefined): string => {
        const heading = headingRaw?.trim() ?? "";
        if (!heading || /[\[\]|#\r\n]/u.test(heading)) {
          return targetBase;
        }
        return `${targetBase}#${heading}`;
      };
      if (sourceFile.sourceKind === "setting") {
        const parsed = parseSettingDocument(originalContent, sourceFile.sourcePath);
        for (const item of parsed.items) {
          if (item.id.length > 0) {
            const heading = item.raw.split(/\r?\n/u)[0]?.replace(/^#{1,6}\s+/u, "").trim() || item.name;
            entityTargets.set(item.id, formatEntityTarget(heading));
          }
          for (const child of item.children) {
            if (child.id.length > 0) {
              const childHeading = child.raw.split(/\r?\n/u)[0]?.replace(/^#{1,6}\s+/u, "").trim() || child.name;
              entityTargets.set(child.id, formatEntityTarget(childHeading));
            }
          }
        }
      }
      if (sourceFile.shotId && sourceFile.sourceKind === "storyboard" && /(?:^|\/)(?:00_)?镜头[-_ ]?\d+[a-z]?(?:[_-][^/]+)?\.md$/iu.test(sourceFile.sourcePath)) {
        entityTargets.set(sourceFile.shotId, targetBase);
      }
      if (sourceFile.shotGroupId && path.posix.basename(sourceFile.sourcePath) === "00_镜头组总览.md") {
        entityTargets.set(sourceFile.shotGroupId, targetBase);
      }
      const sceneDirMatch = sourceFile.sourcePath.match(/(?:^|\/)(场[-_ ]?\d+(?:[_-][^/]+)?)\/00_场总览\.md$/u);
      if (sceneDirMatch) {
        const sceneId = sceneIdFromDirectory(sceneDirMatch[1]!);
        if (sceneId) {
          entityTargets.set(sceneId, targetBase);
        }
      }
    }
    for (const sourceFile of sourceFiles) {
      const originalContent = originalContents.get(sourceFile.sourcePath) ?? "";
      const vaultPath = workflowVaultPath(sourceFile);
      workflowFiles.push({
        vaultPath,
        content: renderGeneratedWorkflowNote(
          sourceFile,
          originalContent,
          projectName,
          sourceFiles,
          entityTargets,
          projectRoot
        ),
        sourcePath: sourceFile.sourcePath,
        sourceContent: originalContent
      });
    }

    const { config: projectConfig } = await readProjectConfig(projectRoot);
    const keyframeMode = effectiveKeyframeMode(projectConfig);
    const contentMode = await resolveContentMode(projectRoot);
    const isContentTreeMode = contentMode.supported && contentMode.mode === "content-tree";
    const deviationContext = await readDeviations(projectRoot);
    const libtvState = await readState(projectRoot);
    const shotOverrides = await readShotOverridesForAssemble(projectRoot);
    // 素材审阅（B3／C3）：读一次记录、算一次哈希，素材页、镜头页与分镜页共用这份展示数据。
    // 项目里没有素材记录时 records 为空，导出结果与之前完全一致。
    const mediaDisplay = await buildMediaReviewDisplay(projectRoot);
    const mediaReviewFiles =
      mediaDisplay.records.length > 0 ? await renderMediaReviewFiles(projectRoot, mediaDisplay) : [];
    const mediaReviewAssets = [...mediaDisplay.assets.values()];
    if (!options.dryRun) {
      for (const asset of mediaReviewAssets) {
        await assertSafeMediaSource(projectRoot, asset);
      }
    }
    const promptedKeyframeIdsBySourcePath = new Map<string, Set<string>>();
    if (isContentTreeMode && keyframeMode === "skip") {
      for (const sourceFile of sourceFiles) {
        if (!sourceFile.keyframeIds || sourceFile.keyframeIds.length === 0) {
          continue;
        }
        const raw = originalContents.get(sourceFile.sourcePath) ?? "";
        const parsed = parseStoryboardDocument(sourceFile.sourcePath, raw);
        const prompted = new Set<string>();
        for (const kf of parsed.keyframes) {
          if (Boolean(kf.prompt?.trim()) || Boolean(kf.copyablePrompt?.trim())) {
            prompted.add(kf.id);
          }
        }
        promptedKeyframeIdsBySourcePath.set(sourceFile.sourcePath, prompted);
      }
    }
    const files = [
      ...workflowFiles,
      ...renderDashboardFiles(
        projectName,
        sourceFiles,
        options.includePluginRecipes,
        deviationContext,
        libtvState,
        mediaReviewFiles.length > 0,
        mediaDisplay,
        keyframeMode,
        isContentTreeMode,
        projectConfig?.ide ?? "codex",
        promptedKeyframeIdsBySourcePath,
        shotOverrides
      ),
      ...mediaReviewFiles,
      ...renderBaseFiles(),
      renderWorkflowCanvas(sourceFiles),
      renderShotPipelineCanvas(sourceFiles),
      ...renderShotReviewCanvases(sourceFiles, keyframeMode, promptedKeyframeIdsBySourcePath, shotOverrides),
      renderReviewMapCanvas(),
      ...(options.includeObsidianUi ? renderObsidianUiConfigFiles() : [])
    ];
    // 统一做全集 vaultPath 碰撞校验，防止任意模块间生成重名页面静默覆写或写入重复清单条目。
    const seenVaultPaths = new Map<string, string>();
    for (const file of files) {
      const normalizedKey = process.platform === "win32" ? file.vaultPath.toLowerCase() : file.vaultPath;
      const existing = seenVaultPaths.get(normalizedKey);
      if (existing !== undefined) {
        throw new CliUserError(
          `Obsidian projection collision: duplicate vaultPath "${file.vaultPath}" (conflicts with "${existing}").`
        );
      }
      seenVaultPaths.set(normalizedKey, file.vaultPath);
    }
    // --force 的目录删除放在规划之后：规划要靠旧清单与磁盘真实哈希区分 created／updated／unchanged，
    // 删除后再全量重写（报告为 unchanged 的文件也要写回，否则重建后的 vault 缺文件）。
    const operations = await planGeneratedFiles(
      outRoot,
      files,
      previousManifest,
      Boolean(options.force),
      preservedUserNotePaths
    );
    const manifest = createManifest(
      projectRoot,
      outRoot,
      projectName,
      files,
      operations,
      previousManifest,
      preservedUserNotePaths
    );
    const allBackups = [...userNoteBackups, ...obsidianUiBackups];
    if (!options.dryRun) {
      let forceWiped = false;
      let backupsRestored = false;
      try {
        if (options.force) {
          await fs.remove(outRoot);
          forceWiped = true;
        }
        await fs.ensureDir(outRoot);
        await writeGeneratedFiles(outRoot, files, operations, Boolean(options.force));
        await copyMediaReviewAssets(projectRoot, outRoot, mediaReviewAssets);
        // 素材记录被删掉或候选被移除后，vault 里对应的旧副本要跟着清理（dryRun 分支不会走到这里）。
        await removeOrphanedMediaAssets(outRoot, mediaReviewAssets);
        if (!options.force) {
          await removeSafeOrphanedGeneratedFiles(outRoot, operations, false);
        }
        await restoreUserNoteBackups(outRoot, allBackups, false, operations);
        backupsRestored = true;
        const manifestFullPath = await assertSafeVaultWriteTarget(outRoot, projectionManifestPath);
        await writeFileAtomic(manifestFullPath, renderProjectionManifest(manifest), outRoot);
      } finally {
        if (forceWiped && !backupsRestored) {
          try {
            await fs.ensureDir(outRoot);
            await restoreUserNoteBackups(outRoot, allBackups, false, operations);
          } catch {
            // Preserve the original failure while attempting best-effort recovery.
          }
        }
      }
    } else {
      await restoreUserNoteBackups(outRoot, userNoteBackups, true, operations);
    }
    return { vaultRoot: outRoot, manifestPath: projectionManifestPath, files, operations };
  } finally {
    await releaseLock();
  }
}
