// 模块 2D：零第三方依赖双屏实时项目文件监听引擎（仅用 Node 原生 fs.watch）。
// - 严格路径黑名单 + 白名单，屏蔽 .cranefilm/project.lock 10 秒心跳、锁文件、日志、任务、快照、缓存与临时文件；
// - 350ms 防抖聚合，输出脱敏相对 POSIX 路径（去重上限 30 条，绝不夹带绝对路径或正文）；
// - 耦合 project-write-lock 自写抑制计数 + 300ms 宽限期，防桌面端自写触发自我刷新循环；
// - 启动失败或触发 error 事件时安全关闭并静默回退，绝不崩溃或泄露 Windows 目录句柄。
import { watch as fsWatch, type FSWatcher } from "node:fs";
import path from "node:path";

import { isInternalProjectWriteSuppressed } from "./project-write-lock.js";

export type ProjectFilesChangedCategory =
  | "review-queue"
  | "annotations"
  | "baseline"
  | "content"
  | "config"
  | "media";

export interface ProjectFilesChangedEvent {
  /** 仅用于前端校验是否匹配当前打开项目，绝不写入对外日志。 */
  projectRoot: string;
  categories: ProjectFilesChangedCategory[];
  /** 统一相对 POSIX 路径，去重上限 30 条，绝不含绝对路径或正文内容。 */
  relPaths: string[];
  at: string;
}

export interface ProjectWatcherOptions {
  projectRoot: string;
  onChange: (event: ProjectFilesChangedEvent) => void;
  /** 合并防抖窗口（毫秒，默认 350）。 */
  debounceMs?: number;
  /** 连续事件时的最长等待上限（毫秒，默认 1500；<= 0 时不启用上限）。 */
  maxWaitMs?: number;
  /** 单次事件最多携带的去重相对路径数（默认 30）。 */
  maxRelPaths?: number;
  /** 自写抑制判定（默认耦合 project-write-lock 的按路径/前缀抑制与 300ms 宽限期）。 */
  isSuppressed?: (relPath: string) => boolean;
  /** 测试注入用 fs.watch 替身。 */
  watchImpl?: typeof fsWatch;
}

export interface ProjectWatcherHandle {
  readonly active: boolean;
  close(): void;
}

export const DEFAULT_WATCHER_DEBOUNCE_MS = 350;
export const DEFAULT_WATCHER_MAX_WAIT_MS = 1_500;
export const DEFAULT_WATCHER_MAX_REL_PATHS = 30;

const IGNORED_TOP_LEVEL_DIRS_LOWER: ReadonlySet<string> = new Set([
  ".tmp",
  ".git",
  "_views",
  ".obsidian",
  "node_modules",
]);

const IGNORED_ANY_SEGMENT_DIRS_LOWER: ReadonlySet<string> = new Set([
  ".tmp",
  ".git",
  "node_modules",
]);

const WATCHED_STEP_DIRS: ReadonlySet<string> = new Set([
  "00_前期研究",
  "01_概念策划",
  "02_世界设定",
  "03_分镜与镜头",
  "04_关键帧生成",
  "05_视频生成",
  "06_执行计划",
  "07_发布物料",
]);

const CATEGORY_ORDER: readonly ProjectFilesChangedCategory[] = [
  "review-queue",
  "annotations",
  "baseline",
  "content",
  "config",
  "media",
];

/**
 * 将 fs.watch 上报的文件名规范化为项目相对 POSIX 路径，并按严格黑/白名单判定是否放行及归类。
 * 忽略的路径返回 null。
 */
export function classifyProjectWatchedRelPath(
  rawFilename: string,
): { relPath: string; category: ProjectFilesChangedCategory } | null {
  if (typeof rawFilename !== "string") return null;
  const trimmed = rawFilename.trim();
  if (trimmed.length === 0 || trimmed.includes("\0")) return null;
  // 拒绝绝对路径（POSIX 根或 Windows 盘符 / UNC）
  if (trimmed.startsWith("/") || trimmed.startsWith("\\") || /^[A-Za-z]:/u.test(trimmed)) {
    return null;
  }

  const normalized = trimmed
    .replace(/\\/gu, "/")
    .replace(/^\.\/+/u, "")
    .replace(/\/+$/u, "");
  if (normalized.length === 0) return null;

  const segments = normalized.split("/");
  if (segments.some((seg) => seg.length === 0 || seg === "." || seg === "..")) {
    return null;
  }

  const top = segments[0]!;
  const lower = normalized.toLowerCase();
  const lowerSegments = lower.split("/");
  const lowerTop = lowerSegments[0]!;
  const lowerFileName = lowerSegments[lowerSegments.length - 1]!;

  // 1. 严格黑名单（先于白名单，零误放行）
  if (
    lowerFileName.endsWith(".tmp") ||
    lowerFileName.includes(".tmp.") ||
    lowerFileName.endsWith(".bak") ||
    IGNORED_TOP_LEVEL_DIRS_LOWER.has(lowerTop) ||
    lowerSegments.some((seg) => IGNORED_ANY_SEGMENT_DIRS_LOWER.has(seg)) ||
    top === "导出"
  ) {
    return null;
  }

  if (lowerTop === ".cranefilm") {
    // 忽略 .cranefilm 根目录本身事件及所有高频/内部文件
    if (lowerSegments.length < 2) return null;
    const second = lowerSegments[1]!;
    if (
      second.startsWith("project.lock") ||
      second.startsWith(".write.lock") ||
      second.startsWith(".review.lock") ||
      second === "session-events.jsonl" ||
      second.startsWith("session-events.") ||
      second.startsWith("tasks.") ||
      second === "snapshots" ||
      second === "cache"
    ) {
      return null;
    }

    // 2A. .cranefilm 白名单
    if (second === "review-queue") {
      // 仅放行 .cranefilm/review-queue/*.json，严格排除 archive/ 及临时文件
      if (lowerSegments.length === 3 && lowerFileName.endsWith(".json")) {
        return { relPath: normalized, category: "review-queue" };
      }
      return null;
    }
    if (lower === ".cranefilm/review-annotations.json") {
      return { relPath: normalized, category: "annotations" };
    }
    if (lower === ".cranefilm/review-baseline/manifest.json") {
      return { relPath: normalized, category: "baseline" };
    }
    if (second === "proposals" && lowerSegments.length >= 3) {
      return { relPath: normalized, category: "review-queue" };
    }
    if (lower === ".cranefilm/shot-overrides.json" || lower === ".cranefilm/sequence.json") {
      return { relPath: normalized, category: "content" };
    }
    if (lower === ".cranefilm/references.json") {
      return { relPath: normalized, category: "media" };
    }
    if (lower === ".cranefilm/dreamina-bindings.json") {
      return { relPath: normalized, category: "config" };
    }
    return null;
  }

  // 2B. 项目正式目录与配置白名单
  if (lower === "project.config.yaml" || lower === "deviations.yaml") {
    return { relPath: normalized, category: "config" };
  }
  if (normalized === "文档/智能体工作区/待返修批注.md") {
    return { relPath: normalized, category: "annotations" };
  }
  if (top === "素材记录" && segments.length >= 2) {
    return { relPath: normalized, category: "media" };
  }
  if (
    lowerTop === "assets" &&
    lowerSegments[1] === "library" &&
    lowerSegments[2] === "audio"
  ) {
    // 项目音频库（assets/library/audio/<file>）：过滤空目录本身与隐藏/临时文件，干净发射 media 类别变更。
    if (segments.length >= 4 && !lowerSegments.slice(3).some((seg) => seg.startsWith("."))) {
      return { relPath: normalized, category: "media" };
    }
    return null;
  }
  if (
    lowerTop === "assets" &&
    lowerSegments[1] === "library" &&
    segments.length >= 3 &&
    !lowerSegments.slice(2).some((seg) => seg.startsWith("."))
  ) {
    return { relPath: normalized, category: "media" };
  }
  if (WATCHED_STEP_DIRS.has(top) && segments.length >= 2) {
    return { relPath: normalized, category: "content" };
  }

  return null;
}

/** 启动单项目原生递归文件监听；失败时静默降级为非活跃句柄，绝不抛错崩溃。 */
export function createProjectWatcher(options: ProjectWatcherOptions): ProjectWatcherHandle {
  const resolvedRoot = path.resolve(options.projectRoot);
  const debounceMs = options.debounceMs ?? DEFAULT_WATCHER_DEBOUNCE_MS;
  const maxWaitMs = options.maxWaitMs ?? Math.max(DEFAULT_WATCHER_MAX_WAIT_MS, debounceMs);
  const maxRelPaths = options.maxRelPaths ?? DEFAULT_WATCHER_MAX_REL_PATHS;
  const isSuppressed = options.isSuppressed ?? ((relPath: string) => isInternalProjectWriteSuppressed(resolvedRoot, relPath));
  const watchImpl = options.watchImpl ?? fsWatch;

  let closed = false;
  let watcher: FSWatcher | null = null;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let maxWaitTimer: ReturnType<typeof setTimeout> | null = null;
  const pendingCategories = new Set<ProjectFilesChangedCategory>();
  const pendingRelPaths = new Set<string>();

  const clearDebounceTimer = (): void => {
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
  };

  const clearTimers = (): void => {
    clearDebounceTimer();
    if (maxWaitTimer !== null) {
      clearTimeout(maxWaitTimer);
      maxWaitTimer = null;
    }
  };

  const close = (): void => {
    if (closed) return;
    closed = true;
    clearTimers();
    pendingCategories.clear();
    pendingRelPaths.clear();
    const activeWatcher = watcher;
    watcher = null;
    if (activeWatcher !== null) {
      try {
        activeWatcher.close();
      } catch {
        // 静默忽略已关闭或系统级句柄关闭异常
      }
    }
  };

  const flush = (): void => {
    clearTimers();
    if (closed || pendingCategories.size === 0) return;
    const categories = CATEGORY_ORDER.filter((cat) => pendingCategories.has(cat));
    const relPaths = [...pendingRelPaths];
    pendingCategories.clear();
    pendingRelPaths.clear();
    if (categories.length === 0 || relPaths.length === 0) return;
    try {
      options.onChange({
        projectRoot: resolvedRoot,
        categories,
        relPaths,
        at: new Date().toISOString(),
      });
    } catch {
      // 上游消费回调异常绝不影响监听生命周期
    }
  };

  const handleRawEvent = (_eventType: string, rawFilename: string | Buffer | null): void => {
    if (closed || rawFilename === null || rawFilename === undefined) return;
    const filename = typeof rawFilename === "string" ? rawFilename : rawFilename.toString("utf8");
    const classified = classifyProjectWatchedRelPath(filename);
    if (classified === null) return;
    if (isSuppressed(classified.relPath)) return;

    const wasEmpty = pendingCategories.size === 0;
    pendingCategories.add(classified.category);
    if (pendingRelPaths.size < maxRelPaths) {
      pendingRelPaths.add(classified.relPath);
    }

    clearDebounceTimer();
    debounceTimer = setTimeout(flush, debounceMs);
    debounceTimer.unref?.();

    if (wasEmpty && maxWaitMs > 0 && maxWaitTimer === null) {
      maxWaitTimer = setTimeout(flush, maxWaitMs);
      maxWaitTimer.unref?.();
    }
  };

  try {
    watcher = watchImpl(resolvedRoot, { recursive: true }, handleRawEvent);
    watcher.on("error", () => {
      close();
    });
  } catch {
    closed = true;
    watcher = null;
  }

  return {
    get active(): boolean {
      return !closed && watcher !== null;
    },
    close,
  };
}
