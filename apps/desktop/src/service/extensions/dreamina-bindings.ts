// 项目级即梦画布与参考图映射持久化（<projectRoot>/.avw/dreamina-bindings.json，已签核 D61）：
// - 复用 CLI 共享核心（ai-video-workflow/lib/dreamina-bindings），跨端共享同一份 schema、安全护栏与跨进程 Level 1 写锁；
// - 桌面端写操作统一注入 withProjectWriteLock 以保持自写抑制宽限期与进程内串行排队。
import {
  bindDreaminaCanvas as bindDreaminaCanvasShared,
  unbindDreaminaCanvas as unbindDreaminaCanvasShared,
  upsertDreaminaReference as upsertDreaminaReferenceShared,
  writeDreaminaBindings as writeDreaminaBindingsShared,
  type DreaminaProjectBindings,
  type DreaminaReferenceBinding,
} from "ai-video-workflow/lib/dreamina-bindings";
import { withProjectWriteLock } from "../project/project-write-lock.js";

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
  readDreaminaBindings,
  readDreaminaBindingsReadOnly,
  sanitizeDreaminaBindingsForPersistence,
  type DreaminaBindingsLockRunner,
  type DreaminaBindingsWriteOptions,
  type DreaminaCanvasBinding,
  type DreaminaProjectBindings,
  type DreaminaReferenceBinding,
  type LocalFileFingerprint,
  type ReadDreaminaBindingsReadOnlyResult,
} from "ai-video-workflow/lib/dreamina-bindings";

export function writeDreaminaBindings(
  projectRoot: string,
  bindings: DreaminaProjectBindings,
): Promise<DreaminaProjectBindings> {
  return writeDreaminaBindingsShared(projectRoot, bindings, { withLock: withProjectWriteLock });
}

export function bindDreaminaCanvas(
  projectRoot: string,
  canvas: { canvasId: string; title: string; webUrl?: string | null },
): Promise<DreaminaProjectBindings> {
  return bindDreaminaCanvasShared(projectRoot, canvas, { withLock: withProjectWriteLock });
}

export function unbindDreaminaCanvas(projectRoot: string): Promise<DreaminaProjectBindings> {
  return unbindDreaminaCanvasShared(projectRoot, { withLock: withProjectWriteLock });
}

export function upsertDreaminaReference(
  projectRoot: string,
  entry: Omit<DreaminaReferenceBinding, "uploadedAt" | "nodeId"> & { nodeId?: string; uploadedAt?: string },
): Promise<DreaminaProjectBindings> {
  return upsertDreaminaReferenceShared(projectRoot, entry, { withLock: withProjectWriteLock });
}
