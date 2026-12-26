// E0 壳测试 —— Electron 真窗口冒烟（方式乙）：spawn electron（构建产物 + 乙模式冒烟环境变量），
// 主进程以 AVW_SERVICE_MODE=child 拉独立服务子进程；等「子进程就绪」与「壳冒烟就绪」两个标记，
// 断言端口后等其自行退出。前置：desktop:build 产物与 electron 二进制；缺失则整组跳过。
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);

let electronBinary: string | null = null;
try {
  const resolved: unknown = require("electron");
  // 在纯 Node 里 require('electron') 返回可执行文件路径字符串（而非 API 对象）。
  if (typeof resolved === "string" && existsSync(resolved)) electronBinary = resolved;
} catch {
  electronBinary = null;
}

const mainEntry = fileURLToPath(new URL("../out/main/main.js", import.meta.url));
const childEntry = fileURLToPath(new URL("../out/main/service-child.mjs", import.meta.url));
const hasDisplay =
  process.platform !== "linux" ||
  Boolean(process.env.DISPLAY?.trim() || process.env.WAYLAND_DISPLAY?.trim());
const smokeRunnable =
  electronBinary !== null && existsSync(mainEntry) && existsSync(childEntry) && hasDisplay;

/** 以「应用」方式启动 Electron：剔除本机 node 垫片注入的 ELECTRON_RUN_AS_NODE（否则会退化成纯 Node）。 */
function electronAppEnv(extra: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const next: NodeJS.ProcessEnv = { ...process.env, ...extra };
  delete next.ELECTRON_RUN_AS_NODE;
  return next;
}

describe.skipIf(!smokeRunnable)("Electron 真窗口冒烟（方式乙：服务在独立子进程）", () => {
  it("AVW_SERVICE_MODE=child：子进程就绪标记 + 壳冒烟就绪标记先后出现，进程退出码 0", async () => {
    const child: ChildProcess = spawn(
      electronBinary as string,
      [mainEntry],
      {
        env: electronAppEnv({ AVW_DESKTOP_SMOKE: "1", AVW_SERVICE_MODE: "child" }),
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      },
    );

    const stdoutText = await new Promise<string>((resolvePromise, rejectPromise) => {
      let collected = "";
      const timer = setTimeout(() => {
        killTree(child);
        rejectPromise(new Error(`乙模式冒烟超时：未收齐就绪标记，已收集输出：${collected}`));
      }, 30_000);
      child.stdout?.on("data", (chunk: Buffer) => {
        collected += chunk.toString("utf8");
        if (collected.includes("服务子进程已就绪：port=") && collected.includes("[smoke] ready port=")) {
          clearTimeout(timer);
          resolvePromise(collected);
        }
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        collected += chunk.toString("utf8");
      });
      child.on("error", (error) => {
        clearTimeout(timer);
        rejectPromise(error);
      });
    });

    // 子进程与壳各自回报端口（乙模式下两者端口语义一致，均非零即可）。
    const childReady = /服务子进程已就绪：port=(\d+)/.exec(stdoutText);
    const shellReady = /\[smoke\] ready port=(\d+)/.exec(stdoutText);
    expect(childReady).not.toBeNull();
    expect(shellReady).not.toBeNull();
    expect(Number(childReady?.[1])).toBeGreaterThan(0);
    expect(Number(shellReady?.[1])).toBeGreaterThan(0);

    const code = await new Promise<number | null>((resolvePromise) => {
      const timer = setTimeout(() => {
        killTree(child);
        resolvePromise(null);
      }, 15_000);
      child.on("exit", (exitCode) => {
        clearTimeout(timer);
        resolvePromise(exitCode);
      });
    });
    expect(code).toBe(0);
  }, 60_000);
});

/** Windows 下按进程树强杀（electron 主进程退出不保证子进程跟随）。 */
function killTree(child: ChildProcess): void {
  if (child.pid === undefined || child.exitCode !== null) return;
  if (process.platform === "win32") {
    spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
  } else {
    child.kill("SIGKILL");
  }
}
