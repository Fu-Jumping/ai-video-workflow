import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, lstatSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";
import {
  SERVICE_CHILD_ERROR,
  SERVICE_CHILD_PROJECT_EVENT,
  SERVICE_CHILD_READY,
  SERVICE_CHILD_SHUTDOWN,
  SERVICE_PORT_ENV_VAR,
  type ServiceChildReadyMessage,
  type ServiceParentShutdownMessage,
} from "./service-child-protocol.js";
import type { ProjectFilesChangedCategory, ProjectFilesChangedEvent, ServiceMode } from "./ipc-contract.js";

const VALID_PROJECT_EVENT_CATEGORIES: ReadonlySet<string> = new Set<ProjectFilesChangedCategory>([
  "review-queue",
  "annotations",
  "baseline",
  "content",
  "config",
  "media",
]);
const MAX_FORWARDED_REL_PATHS = 30;

function sanitizeForwardedProjectEvent(raw: unknown): ProjectFilesChangedEvent | null {
  if (raw === null || typeof raw !== "object") return null;
  const candidate = raw as {
    projectRoot?: unknown;
    categories?: unknown;
    relPaths?: unknown;
    at?: unknown;
  };
  if (
    typeof candidate.projectRoot !== "string" ||
    candidate.projectRoot.trim().length === 0 ||
    typeof candidate.at !== "string" ||
    candidate.at.trim().length === 0 ||
    !Array.isArray(candidate.categories) ||
    !Array.isArray(candidate.relPaths)
  ) {
    return null;
  }
  const categories: ProjectFilesChangedCategory[] = [];
  const seenCat = new Set<string>();
  for (const item of candidate.categories) {
    if (typeof item === "string" && VALID_PROJECT_EVENT_CATEGORIES.has(item) && !seenCat.has(item)) {
      seenCat.add(item);
      categories.push(item as ProjectFilesChangedCategory);
    }
  }
  if (categories.length === 0) return null;

  const relPaths: string[] = [];
  const seenRel = new Set<string>();
  for (const item of candidate.relPaths) {
    if (relPaths.length >= MAX_FORWARDED_REL_PATHS) break;
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (
      trimmed.length === 0 ||
      trimmed.includes("\0") ||
      trimmed.startsWith("/") ||
      trimmed.startsWith("\\") ||
      /^[A-Za-z]:/u.test(trimmed)
    ) {
      continue;
    }
    const normalized = trimmed.replace(/\\/gu, "/").replace(/^\.\/+/u, "").replace(/\/+$/u, "");
    if (normalized.length === 0) continue;
    const segments = normalized.split("/");
    if (segments.some((seg) => seg.length === 0 || seg === "." || seg === "..")) continue;
    if (!seenRel.has(normalized)) {
      seenRel.add(normalized);
      relPaths.push(normalized);
    }
  }
  if (candidate.relPaths.length > 0 && relPaths.length === 0) return null;

  return {
    projectRoot: candidate.projectRoot,
    categories,
    relPaths,
    at: candidate.at,
  };
}

export const SERVICE_MODE_ENV_VAR = "AVW_SERVICE_MODE";
export const SERVICE_MODE_VALUE_CHILD = "child";

export const DEFAULT_RESTART_BACKOFF_MS = [1_000, 2_000, 4_000] as const;
export const DEFAULT_STEADY_RESET_MS = 60_000;

export function resolveServiceMode(env: NodeJS.ProcessEnv = process.env): ServiceMode {
  return env[SERVICE_MODE_ENV_VAR] === SERVICE_MODE_VALUE_CHILD ? "乙-独立子进程" : "甲-主进程内";
}

export interface ServiceChildExitInfo {
  code: number | null;
  signal: NodeJS.Signals | null;
  restartScheduled: boolean;
  uptimeMs: number;
}

export interface AutoRestartPolicy {
  maxAttempts: number;
  delayMs?: number;
  backoffMs?: readonly number[];
  steadyResetMs?: number;
}

export interface ServiceChildOptions {
  onDiagnostic?: (event: string, details?: unknown) => void;
  childScript?: string;
  env?: NodeJS.ProcessEnv;
  readyTimeoutMs?: number;
  onExit?: (info: ServiceChildExitInfo) => void;
  autoRestart?: AutoRestartPolicy;
  trashItem?: (absolutePath: string) => Promise<boolean | void>;
  getAllowedTrashRoot?: () => string | null;
  /** 子进程转发的项目文件外部变更事件回调（方式乙）。 */
  onProjectEvent?: (event: ProjectFilesChangedEvent) => void;
}

export interface ServiceChildHandle {
  readonly port: number;
  readonly tokenSource: "env" | "internal";
  readonly running: boolean;
  readonly child: ChildProcess | null;
  restart(): Promise<void>;
  close(): Promise<void>;
}

const DEFAULT_READY_TIMEOUT_MS = 15_000;

export function resolveRestartDelayMs(policy: AutoRestartPolicy, attemptNumber: number): number {
  const index = Math.max(0, attemptNumber - 1);
  if (policy.backoffMs && policy.backoffMs.length > 0) {
    return policy.backoffMs[Math.min(index, policy.backoffMs.length - 1)]!;
  }
  if (policy.delayMs !== undefined) {
    return policy.delayMs;
  }
  return DEFAULT_RESTART_BACKOFF_MS[Math.min(index, DEFAULT_RESTART_BACKOFF_MS.length - 1)]!;
}

function formatChildStartupFailure(rawMessage: string, stderrSnippet: string, configuredPort?: string): string {
  const combined = `${rawMessage}\n${stderrSnippet}`;
  if (/EADDRINUSE/iu.test(combined)) {
    const portHint = configuredPort && configuredPort.trim().length > 0 ? `（端口 ${configuredPort.trim()}）` : "";
    return `本地服务固定端口${portHint}已被其他程序占用，请关闭占用端口的程序后重试（EADDRINUSE）。`;
  }
  return `服务子进程启动失败：${rawMessage}`;
}

export async function startServiceChild(
  options: ServiceChildOptions = {},
): Promise<ServiceChildHandle> {
  const handle = new ManagedServiceChild(options);
  await handle.start();
  return handle;
}

class ManagedServiceChild implements ServiceChildHandle {
  private diagnostic(event: string, details?: unknown): void {
    try {
      this.options.onDiagnostic?.(event, details);
    } catch {
      /* 日志不能影响监督器。 */
    }
  }

  private readonly options: ServiceChildOptions;
  private readonly readyTimeoutMs: number;
  private childProcess: ChildProcess | null = null;
  private lastPort = 0;
  private lastTokenSource: "env" | "internal" = "internal";
  private readyAt: number | null = null;
  private closing = false;
  private starting = false;
  private restarting = false;
  private manualStopping = false;
  private lifecycleGeneration = 0;
  private activeStartPromise: Promise<void> | null = null;
  private activeRestartPromise: Promise<void> | null = null;
  private activeAutoRestartPromise: Promise<void> | null = null;
  private restartAttempts = 0;
  private restartTimer: NodeJS.Timeout | null = null;
  private steadyTimer: NodeJS.Timeout | null = null;

  constructor(options: ServiceChildOptions) {
    this.options = options;
    this.readyTimeoutMs = options.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS;
  }

  get port(): number {
    return this.lastPort;
  }

  get tokenSource(): "env" | "internal" {
    return this.lastTokenSource;
  }

  get running(): boolean {
    return this.childProcess !== null && this.readyAt !== null;
  }

  get child(): ChildProcess | null {
    return this.childProcess;
  }

  private clearSteadyTimer(): void {
    if (this.steadyTimer !== null) {
      clearTimeout(this.steadyTimer);
      this.steadyTimer = null;
    }
  }

  private armSteadyTimer(): void {
    this.clearSteadyTimer();
    const policy = this.options.autoRestart;
    if (!policy) return;
    const steadyMs = policy.steadyResetMs ?? DEFAULT_STEADY_RESET_MS;
    if (steadyMs <= 0) {
      this.restartAttempts = 0;
      return;
    }
    this.steadyTimer = setTimeout(() => {
      this.steadyTimer = null;
      if (this.running) {
        this.restartAttempts = 0;
        this.diagnostic("service-steady-reset", { steadyResetMs: steadyMs });
      }
    }, steadyMs);
    this.steadyTimer.unref();
  }

  async start(): Promise<void> {
    if (this.starting || this.activeStartPromise !== null) {
      throw new Error("服务子进程正在启动中，请勿并发启动");
    }
    const startGen = this.lifecycleGeneration;
    this.starting = true;
    const run = (async (): Promise<void> => {
      const childScript = this.options.childScript ?? resolveDefaultChildScript();
      if (!existsSync(childScript)) {
        throw new Error(
          `服务子进程脚本不存在：${childScript}（先执行 desktop:build，或显式传入 childScript）`,
        );
      }
      const { ready, child } = await this.spawnAndAwaitReady(childScript);
      try {
        await this.probeHealthUntilReady(ready.port, child);
        if (this.closing || this.manualStopping || this.childProcess !== child || this.lifecycleGeneration !== startGen) {
          throw new Error("服务子进程在就绪前已停止");
        }
      } catch (err) {
        await this.killChildAwait(child).catch(() => undefined);
        throw err;
      }
      this.lastPort = ready.port;
      this.lastTokenSource = ready.tokenSource;
      this.readyAt = Date.now();
      this.armSteadyTimer();
      this.diagnostic("service-ready", { port: ready.port });
      console.log(
        `[cranefilm-desktop] 服务子进程已就绪：port=${ready.port}（令牌来源：` +
          `${ready.tokenSource === "env" ? "环境变量" : "内部随机生成"}；令牌值不经子进程回报）`,
      );
    })().finally(() => {
      this.starting = false;
      if (this.activeStartPromise === run) {
        this.activeStartPromise = null;
      }
    });
    this.activeStartPromise = run;
    return run;
  }

  async restart(): Promise<void> {
    this.diagnostic("service-restart");
    if (this.closing) throw new Error("服务子进程已关闭，无法重启");
    // D3-13 & U-056: 串行合并并发 restart() 请求，推进生命周期代际号，
    // 等待在途 start() 与 executeAutoRestart() 彻底退出后再拉起新实例，杜绝旧自动重启误杀新健康进程。
    if (this.activeRestartPromise !== null) {
      return this.activeRestartPromise;
    }
    const runRestart = (async (): Promise<void> => {
      this.lifecycleGeneration += 1;
      if (this.restartTimer !== null) {
        clearTimeout(this.restartTimer);
        this.restartTimer = null;
      }
      this.clearSteadyTimer();
      this.restartAttempts = 0;
      this.manualStopping = true;
      try {
        await this.killChildAwait();
        if (this.activeStartPromise !== null) {
          await this.activeStartPromise.catch(() => undefined);
        }
        if (this.activeAutoRestartPromise !== null) {
          await this.activeAutoRestartPromise.catch(() => undefined);
        }
        this.restarting = false;
        await this.killChildAwait();
      } finally {
        this.manualStopping = false;
      }
      if (this.closing) throw new Error("服务子进程已关闭，无法重启");
      await this.start();
    })().finally(() => {
      if (this.activeRestartPromise === runRestart) {
        this.activeRestartPromise = null;
      }
    });
    this.activeRestartPromise = runRestart;
    return runRestart;
  }

  async close(): Promise<void> {
    if (
      this.closing
      && this.childProcess === null
      && this.activeStartPromise === null
      && this.activeAutoRestartPromise === null
      && this.activeRestartPromise === null
    ) {
      return;
    }
    this.closing = true;
    this.lifecycleGeneration += 1;
    if (this.restartTimer !== null) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    this.clearSteadyTimer();
    await this.killChildAwait();
    if (this.activeStartPromise !== null) {
      await this.activeStartPromise.catch(() => undefined);
    }
    if (this.activeAutoRestartPromise !== null) {
      await this.activeAutoRestartPromise.catch(() => undefined);
    }
    if (this.activeRestartPromise !== null) {
      await this.activeRestartPromise.catch(() => undefined);
    }
    this.restarting = false;
    await this.killChildAwait();
  }

  private spawnAndAwaitReady(childScript: string): Promise<{ ready: ServiceChildReadyMessage; child: ChildProcess }> {
    const mergedEnv: NodeJS.ProcessEnv = { ...process.env, ELECTRON_RUN_AS_NODE: "1", ...this.options.env };
    const configuredPort = mergedEnv[SERVICE_PORT_ENV_VAR];
    const child = spawn(process.execPath, [childScript], {
      stdio: ["ignore", "pipe", "pipe", "ipc"],
      env: mergedEnv,
      windowsHide: true,
    });
    this.childProcess = child;
    const stderrDecoder = new StringDecoder("utf8");
    let stderrSnippet = "";
    let stderrDecoderEnded = false;
    const appendStderr = (text: string): void => {
      if (text.length > 0 && stderrSnippet.length < 4096) {
        stderrSnippet += text.slice(0, 4096 - stderrSnippet.length);
      }
    };
    const flushStderrDecoder = (): void => {
      if (stderrDecoderEnded) return;
      stderrDecoderEnded = true;
      appendStderr(stderrDecoder.end());
    };
    child.stdout?.on("data", (chunk: Buffer) => {
      this.diagnostic("service-stdout", { bytes: chunk.byteLength });
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      appendStderr(stderrDecoder.write(chunk));
      this.diagnostic("service-stderr", { bytes: chunk.byteLength });
    });
    child.on("exit", (code, signal) => {
      this.handleExit(child, code, signal);
    });
    child.on("close", () => {
      flushStderrDecoder();
    });
    child.on("error", () => {
      flushStderrDecoder();
    });
    child.on("message", (message: unknown) => {
      if (
        message &&
        typeof message === "object" &&
        (message as { type?: unknown }).type === SERVICE_CHILD_PROJECT_EVENT
      ) {
        const sanitized = sanitizeForwardedProjectEvent((message as { event?: unknown }).event);
        if (sanitized !== null) {
          try {
            this.options.onProjectEvent?.(sanitized);
          } catch {
            /* 转发失败不影响子进程监督器 */
          }
        }
        return;
      }
      if (
        message &&
        typeof message === "object" &&
        (message as { type?: unknown }).type === "avw-service-trash-request"
      ) {
        const req = message as { id?: unknown; path?: unknown };
        if (typeof req.id === "string" && typeof req.path === "string") {
          void resolveSupervisorTrashItem(
            this.options.trashItem,
            req.path,
            this.options.getAllowedTrashRoot ? this.options.getAllowedTrashRoot() : undefined,
          ).then((ok) => {
            try {
              if (child.connected) {
                child.send({ type: "avw-service-trash-response", id: req.id, ok });
              }
            } catch {
              /* 通道已断开 */
            }
          });
        }
      }
    });

    return new Promise<{ ready: ServiceChildReadyMessage; child: ChildProcess }>((resolve, reject) => {
      const timer = setTimeout(() => {
        cleanup();
        void this.killChildAwait(child);
        reject(new Error(`服务子进程就绪超时（${this.readyTimeoutMs}ms）：未收到端口回报`));
      }, this.readyTimeoutMs);
      const onMessage = (message: unknown): void => {
        const ready = message as ServiceChildReadyMessage | null;
        if (ready?.type === SERVICE_CHILD_READY) {
          cleanup();
          resolve({ ready, child });
        } else if ((message as { type?: string } | null)?.type === SERVICE_CHILD_ERROR) {
          cleanup();
          void this.killChildAwait(child);
          const rawMessage = (message as { message?: string }).message ?? "未知原因";
          reject(new Error(formatChildStartupFailure(rawMessage, stderrSnippet, configuredPort)));
        }
      };
      const onClose = (code: number | null, signal: NodeJS.Signals | null): void => {
        flushStderrDecoder();
        cleanup();
        if (/EADDRINUSE/iu.test(stderrSnippet)) {
          reject(new Error(formatChildStartupFailure("EADDRINUSE", stderrSnippet, configuredPort)));
          return;
        }
        reject(new Error(`服务子进程在就绪前退出：code=${code} signal=${signal ?? "-"}`));
      };
      const onError = (error: Error): void => {
        flushStderrDecoder();
        cleanup();
        reject(error);
      };
      function cleanup(): void {
        clearTimeout(timer);
        child.off("message", onMessage);
        child.off("close", onClose);
        child.off("error", onError);
      }
      child.on("message", onMessage);
      child.once("close", onClose);
      child.once("error", onError);
    });
  }

  private async probeHealthUntilReady(port: number, child: ChildProcess): Promise<void> {
    const deadline = Date.now() + this.readyTimeoutMs;
    const probeAbort = new AbortController();
    const checkBailout = (): Error | null => {
      if (this.closing || this.manualStopping) {
        return new Error("服务子进程已关闭或正在停止，取消健康探针");
      }
      if (this.childProcess !== child || child.exitCode !== null || child.signalCode !== null) {
        return new Error(`服务子进程在健康探针完成前退出：code=${child.exitCode} signal=${child.signalCode ?? "-"}`);
      }
      return null;
    };
    const onChildExit = (): void => {
      probeAbort.abort();
    };
    child.once("exit", onChildExit);
    try {
      for (;;) {
        const bail = checkBailout();
        if (bail !== null) throw bail;
        try {
          const timeoutSignal = AbortSignal.timeout(2_000);
          const combinedSignal =
            typeof AbortSignal.any === "function"
              ? AbortSignal.any([probeAbort.signal, timeoutSignal])
              : timeoutSignal;
          const res = await fetch(`http://127.0.0.1:${port}/api/health`, {
            signal: combinedSignal,
          });
          if (res.ok) {
            const body = (await res.json()) as { ok?: boolean; service?: string };
            if (body.ok === true && body.service === "cranefilm-desktop") return;
          }
        } catch {
          /* 尚未就绪或子进程已退出，立即核验是否需要早退 */
        }
        const postBail = checkBailout();
        if (postBail !== null) throw postBail;
        if (Date.now() > deadline) {
          throw new Error(`服务子进程健康探针超时（port=${port}）`);
        }
        await new Promise<void>((resolveTimeout) => {
          if (probeAbort.signal.aborted) {
            resolveTimeout();
            return;
          }
          const timer = setTimeout(() => {
            probeAbort.signal.removeEventListener("abort", onAbortWait);
            resolveTimeout();
          }, 120);
          const onAbortWait = (): void => {
            clearTimeout(timer);
            resolveTimeout();
          };
          probeAbort.signal.addEventListener("abort", onAbortWait, { once: true });
        });
      }
    } finally {
      child.off("exit", onChildExit);
    }
  }

  private scheduleAutoRestart(delayMs: number, attempt: number, maxAttempts: number, expectedGen: number): void {
    if (this.closing || this.manualStopping || this.activeRestartPromise !== null || expectedGen !== this.lifecycleGeneration) {
      return;
    }
    if (this.restartTimer !== null) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      void this.executeAutoRestart(attempt, maxAttempts, expectedGen);
    }, delayMs);
  }

  private async executeAutoRestart(attempt: number, maxAttempts: number, expectedGen: number): Promise<void> {
    if (
      this.closing
      || this.starting
      || this.manualStopping
      || this.activeRestartPromise !== null
      || expectedGen !== this.lifecycleGeneration
    ) {
      return;
    }
    this.restarting = true;
    let autoRun: Promise<void> | undefined;
    autoRun = (async (): Promise<void> => {
      try {
        await this.start();
      } catch (error: unknown) {
        // U-056: 代际号已推进或手动 restart/close 已接管时立刻收手，严禁无参 killChildAwait 误杀新健康进程。
        if (
          expectedGen !== this.lifecycleGeneration
          || this.closing
          || this.manualStopping
          || this.activeRestartPromise !== null
        ) {
          return;
        }
        await this.killChildAwait().catch(() => undefined);
        if (
          expectedGen !== this.lifecycleGeneration
          || this.closing
          || this.manualStopping
          || this.activeRestartPromise !== null
        ) {
          return;
        }
        this.diagnostic("service-restart-failed", {
          attempt,
          maxAttempts,
          message: error instanceof Error ? error.message : String(error),
        });
        console.error(`[cranefilm-desktop] 服务子进程第 ${attempt}/${maxAttempts} 次自动重启失败。`);
        const policy = this.options.autoRestart;
        if (policy && this.restartAttempts < policy.maxAttempts) {
          this.restartAttempts += 1;
          const nextAttempt = this.restartAttempts;
          const nextDelay = resolveRestartDelayMs(policy, nextAttempt);
          this.diagnostic("service-restart-scheduled", { attempt: nextAttempt, maxAttempts: policy.maxAttempts, delayMs: nextDelay });
          this.scheduleAutoRestart(nextDelay, nextAttempt, policy.maxAttempts, expectedGen);
          return;
        }
        this.diagnostic("service-restart-exhausted", { attempts: this.restartAttempts });
        console.error("[cranefilm-desktop] 服务子进程自动重启已耗尽全部次数，请查看文件日志并重新打开应用。");
        this.options.onExit?.({ code: null, signal: null, restartScheduled: false, uptimeMs: 0 });
      } finally {
        if (expectedGen === this.lifecycleGeneration) {
          this.restarting = false;
        }
        if (this.activeAutoRestartPromise === autoRun) {
          this.activeAutoRestartPromise = null;
        }
      }
    })();
    this.activeAutoRestartPromise = autoRun;
    return autoRun;
  }

  private handleExit(child: ChildProcess, code: number | null, signal: NodeJS.Signals | null): void {
    if (this.childProcess !== child) return;
    this.childProcess = null;
    this.clearSteadyTimer();
    const wasReady = this.readyAt !== null;
    this.diagnostic("service-exit", { code, signal, wasReady });
    const uptimeMs = wasReady ? Date.now() - (this.readyAt as number) : 0;
    this.readyAt = null;
    if (this.closing || this.manualStopping || this.restarting || this.activeRestartPromise !== null) return;
    if (!wasReady) return;

    const policy = this.options.autoRestart;
    if (policy && this.restartAttempts < policy.maxAttempts) {
      this.restartAttempts += 1;
      const attempt = this.restartAttempts;
      const delayMs = resolveRestartDelayMs(policy, attempt);
      const gen = this.lifecycleGeneration;
      console.error(
        `[cranefilm-desktop] 服务子进程退出（code=${code} signal=${signal ?? "-"}，存活 ${uptimeMs}ms）；` +
          `${delayMs}ms 后第 ${attempt}/${policy.maxAttempts} 次自动重启`,
      );
      this.scheduleAutoRestart(delayMs, attempt, policy.maxAttempts, gen);
      this.options.onExit?.({ code, signal, restartScheduled: true, uptimeMs });
      return;
    }
    console.error(
      `[cranefilm-desktop] 服务子进程退出（code=${code} signal=${signal ?? "-"}，存活 ${uptimeMs}ms）；` +
        `已达重启上限，不再自动重启`,
    );
    this.options.onExit?.({ code, signal, restartScheduled: false, uptimeMs });
  }

  private async killChildAwait(targetChild: ChildProcess | null = this.childProcess): Promise<void> {
    const child = targetChild;
    if (child === null || child.exitCode !== null) {
      if (this.childProcess === child) this.childProcess = null;
      return;
    }
    try {
      const shutdownMessage: ServiceParentShutdownMessage = { type: SERVICE_CHILD_SHUTDOWN };
      child.send(shutdownMessage, () => undefined);
    } catch {
      /* 通道可能已断开，直接走强杀兜底 */
    }
    const graceful = await waitForExit(child, 3_000);
    if (graceful.code === null && graceful.signal === null) {
      forceKill(child);
      await waitForExit(child, 3_000);
    }
    if (this.childProcess === child) {
      this.childProcess = null;
    }
  }
}

function waitForExit(
  child: ChildProcess,
  timeoutMs: number,
): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve({ code: child.exitCode, signal: child.signalCode });
      return;
    }
    const timer = setTimeout(() => {
      child.off("exit", onExit);
      resolve({ code: null, signal: null });
    }, timeoutMs);
    const onExit = (code: number | null, signal: NodeJS.Signals | null): void => {
      clearTimeout(timer);
      resolve({ code, signal });
    };
    child.once("exit", onExit);
  });
}

function forceKill(child: ChildProcess): void {
  if (child.pid === undefined || child.exitCode !== null) return;
  if (process.platform === "win32") {
    const killer = spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
      stdio: "ignore",
      windowsHide: true,
    });
    killer.on("error", () => undefined);
  } else {
    child.kill("SIGKILL");
  }
}

async function resolveSupervisorTrashItem(
  override: ((absolutePath: string) => Promise<boolean | void>) | undefined,
  absolutePath: string,
  allowedRoot: string | null | undefined,
): Promise<boolean> {
  try {
    if (allowedRoot === null) {
      // 配置了项目边界钩子但当前未打开任何项目：严格拒绝回收站请求（fail-closed）。
      return false;
    }
    if (allowedRoot !== undefined) {
      if (typeof absolutePath !== "string" || !absolutePath.trim() || /[\u0000-\u001f\u007f]/u.test(absolutePath)) {
        return false;
      }
      if (/^[\\/]{2}[?.][\\/]/u.test(absolutePath.trim())) {
        return false;
      }
      const rootResolved = resolve(allowedRoot);
      const targetResolved = resolve(absolutePath);
      const rootInfo = statSync(rootResolved);
      if (!rootInfo.isDirectory()) return false;
      const realRoot = realpathSync(rootResolved);
      const normPath = (value: string): string => (process.platform === "win32" ? value.toLowerCase() : value);
      const normRoot = normPath(realRoot);
      const relativeIfStrictlyInside = (baseDir: string, candidate: string): string | null => {
        const rel = relative(normPath(baseDir), normPath(candidate));
        if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
          return null;
        }
        return relative(baseDir, candidate);
      };
      // 同时兼容已由 trash.ts 经 realpath 规范化的路径，以及相对联结/软链项目根构造的路径。
      const relFromBase =
        relativeIfStrictlyInside(realRoot, targetResolved)
        ?? relativeIfStrictlyInside(rootResolved, targetResolved);
      if (relFromBase === null) {
        return false;
      }
      const segments = relFromBase.split(sep).filter(Boolean);
      if (segments.length === 0) return false;
      let cursor = realRoot;
      let finalStat: ReturnType<typeof lstatSync> | null = null;
      for (const seg of segments) {
        cursor = join(cursor, seg);
        const st = lstatSync(cursor);
        if (st.isSymbolicLink()) return false;
        finalStat = st;
      }
      if (finalStat === null || !finalStat.isFile()) return false;
      const realTarget = realpathSync(cursor);
      const normRealTarget = normPath(realTarget);
      const relReal = relative(normRoot, normRealTarget);
      if (!relReal || relReal === ".." || relReal.startsWith(`..${sep}`) || isAbsolute(relReal)) {
        return false;
      }
      absolutePath = realTarget;
    }
    if (override !== undefined) {
      const outcome = await override(absolutePath);
      return outcome !== false;
    }
    if ((process as { type?: string }).type === "browser") {
      const electronMod = await import("electron");
      const shell = electronMod?.shell;
      if (shell && typeof shell.trashItem === "function") {
        await shell.trashItem(absolutePath);
        return true;
      }
    }
  } catch {
    return false;
  }
  return false;
}

function resolveDefaultChildScript(): string {
  let dir = dirname(fileURLToPath(import.meta.url));
  const fallback = join(dir, "service-child.mjs");
  for (let depth = 0; depth < 6; depth += 1) {
    const candidate = join(dir, "service-child.mjs");
    if (candidate.includes(`app.asar${sep}`) && !candidate.includes("app.asar.unpacked")) {
      const unpacked = candidate.replace(`app.asar${sep}`, `app.asar.unpacked${sep}`);
      if (existsSync(unpacked)) return unpacked;
    } else if (existsSync(candidate)) {
      return candidate;
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return fallback;
}
