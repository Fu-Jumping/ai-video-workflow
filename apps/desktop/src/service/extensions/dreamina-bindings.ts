// 项目级即梦画布与参考图映射持久化（<projectRoot>/.cranefilm/dreamina-bindings.json，已签核 D61）：
// - 复用 CLI 共享核心（cranefilm/lib/dreamina-bindings），跨端共享同一份 schema、安全护栏与跨进程 Level 1 写锁；
// - 桌面端写操作统一注入 withProjectWriteLock 以保持自写抑制宽限期与进程内串行排队。
import { realpathSync } from "node:fs";
import path from "node:path";
import {
  bindDreaminaCanvas as bindDreaminaCanvasShared,
  readDreaminaBindings as readDreaminaBindingsShared,
  readDreaminaBindingsReadOnly as readDreaminaBindingsReadOnlyShared,
  unbindDreaminaCanvas as unbindDreaminaCanvasShared,
  upsertDreaminaReference as upsertDreaminaReferenceShared,
  writeDreaminaBindings as writeDreaminaBindingsShared,
  type DreaminaProjectBindings,
  type DreaminaReferenceBinding,
  type ReadDreaminaBindingsReadOnlyResult,
} from "cranefilm/lib/dreamina-bindings";
import { withProjectWriteLock } from "../project/project-write-lock.js";

function canonicalizeCliProjectRoot(projectRoot: string): string {
  try {
    return realpathSync(projectRoot);
  } catch {
    return path.resolve(projectRoot);
  }
}

export {
  ALLOWED_DREAMINA_WEB_HOSTS,
  CorruptDreaminaBindingsError,
  DREAMINA_BINDINGS_FILE_NAME,
  DREAMINA_BINDINGS_REL_PATH,
  DREAMINA_BINDINGS_SCHEMA_VERSION,
  assertNoForbiddenBindingFields,
  computeSafeLocalFileSha256,
  dreaminaBindingsPath,
  emptyDreaminaBindings,
  getCachedDreaminaReference,
  normalizeDreaminaSha256,
  sanitizeDreaminaBindingsForPersistence,
  type DreaminaBindingsLockRunner,
  type DreaminaBindingsWriteOptions,
  type DreaminaCanvasBinding,
  type DreaminaProjectBindings,
  type DreaminaReferenceBinding,
  type LocalFileFingerprint,
  type ReadDreaminaBindingsReadOnlyResult,
} from "cranefilm/lib/dreamina-bindings";

export function readDreaminaBindings(projectRoot: string): Promise<DreaminaProjectBindings> {
  return readDreaminaBindingsShared(canonicalizeCliProjectRoot(projectRoot));
}

export function readDreaminaBindingsReadOnly(projectRoot: string): Promise<ReadDreaminaBindingsReadOnlyResult> {
  return readDreaminaBindingsReadOnlyShared(canonicalizeCliProjectRoot(projectRoot));
}

export function writeDreaminaBindings(
  projectRoot: string,
  bindings: DreaminaProjectBindings,
): Promise<DreaminaProjectBindings> {
  return writeDreaminaBindingsShared(canonicalizeCliProjectRoot(projectRoot), bindings, { withLock: withProjectWriteLock });
}

export function bindDreaminaCanvas(
  projectRoot: string,
  canvas: { canvasId: string; title: string; webUrl?: string | null },
): Promise<DreaminaProjectBindings> {
  return bindDreaminaCanvasShared(canonicalizeCliProjectRoot(projectRoot), canvas, { withLock: withProjectWriteLock });
}

export function unbindDreaminaCanvas(projectRoot: string): Promise<DreaminaProjectBindings> {
  return unbindDreaminaCanvasShared(canonicalizeCliProjectRoot(projectRoot), { withLock: withProjectWriteLock });
}

export function upsertDreaminaReference(
  projectRoot: string,
  entry: Omit<DreaminaReferenceBinding, "uploadedAt" | "nodeId"> & { nodeId?: string; uploadedAt?: string },
): Promise<DreaminaProjectBindings> {
  return upsertDreaminaReferenceShared(canonicalizeCliProjectRoot(projectRoot), entry, { withLock: withProjectWriteLock });
}
