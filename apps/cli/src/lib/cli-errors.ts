export class CliUserError extends Error {
  constructor(
    message: string,
    readonly hint?: string,
    readonly code: string = "cli-user-error"
  ) {
    super(message);
    this.name = "CliUserError";
  }
}

export function isCliUserError(error: unknown): error is CliUserError {
  return error instanceof CliUserError;
}

/**
 * 统一判定当前 CLI 是否处于非交互运行态。
 *
 * 判定顺序：显式开关（如 `--non-interactive` / `--json`）> `AVW_NON_INTERACTIVE=1|true` > 非 TTY 终端。
 * 刻意不读取 `process.env.CI`，避免破坏在 CI 下模拟 TTY 交互取消的既有单测。
 */
export function isNonInteractiveRuntime(explicitFlag?: boolean): boolean {
  if (explicitFlag === true) {
    return true;
  }
  const envValue = process.env.AVW_NON_INTERACTIVE?.trim().toLowerCase();
  if (envValue === "1" || envValue === "true") {
    return true;
  }
  return !(process.stdin.isTTY && process.stdout.isTTY);
}

// Wraps an @inquirer prompt. Non-interactive runs never enter the prompt: an EOF stdin
// would leave the internal prompt promise pending forever and crash the process
// with an "unsettled top-level await" warning. In TTY runs, a cancelled prompt
// (Ctrl+C / closed stdin) surfaces as a readable CliUserError instead of leaking
// the internal ExitPromptError shape.
export async function runCliPrompt<T>(
  prompt: () => Promise<T>,
  cancelMessage: string,
  options?: { nonInteractive?: boolean }
): Promise<T> {
  if (isNonInteractiveRuntime(options?.nonInteractive)) {
    throw new CliUserError(cancelMessage, undefined, "non-interactive-prompt");
  }
  try {
    return await prompt();
  } catch (error) {
    if (error instanceof Error && error.name === "ExitPromptError") {
      throw new CliUserError(cancelMessage, undefined, "prompt-cancelled");
    }
    throw error;
  }
}

export interface CliActionOptions {
  debug: () => boolean;
  json?: () => boolean;
}

export interface CliJsonErrorEnvelope {
  ok: false;
  error: {
    code: string;
    message: string;
    hint?: string;
  };
}

function resolveCliErrorCode(error: unknown): string {
  if (isCliUserError(error)) {
    return error.code || "cli-user-error";
  }
  if (error && typeof error === "object" && "code" in error && typeof (error as { code?: unknown }).code === "string") {
    const raw = (error as { code: string }).code.trim();
    if (raw.length > 0) {
      return raw;
    }
  }
  return "cli-error";
}

export async function runCliAction(
  action: () => Promise<void>,
  optionsOrDebug: (() => boolean) | CliActionOptions
): Promise<void> {
  const debug = typeof optionsOrDebug === "function" ? optionsOrDebug : optionsOrDebug.debug;
  const json = typeof optionsOrDebug === "function" ? () => false : (optionsOrDebug.json ?? (() => false));
  try {
    await action();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (json()) {
      const payload: CliJsonErrorEnvelope = {
        ok: false,
        error: {
          code: resolveCliErrorCode(error),
          message,
          ...(isCliUserError(error) && error.hint ? { hint: error.hint } : {})
        }
      };
      console.log(JSON.stringify(payload, null, 2));
      if (debug() && error instanceof Error && error.stack) {
        console.error(error.stack);
      }
      process.exitCode = 1;
      return;
    }
    console.error(`Error: ${message}`);
    if (isCliUserError(error) && error.hint) {
      console.error(`Hint: ${error.hint}`);
    }
    if (debug() && error instanceof Error && error.stack) {
      console.error(error.stack);
    }
    process.exitCode = 1;
  }
}
