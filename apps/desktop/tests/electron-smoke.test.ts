// E0 壳测试 —— Electron 真窗口冒烟：spawn electron（构建产物 + 冒烟环境变量），
// 等主进程输出就绪标记（服务已起、窗口已载入），断言端口后等待其自行退出。
// 前置：desktop:build 产物 out/main/index.js 与 electron 二进制；缺失则整组跳过。
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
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
const hasDisplay =
  process.platform !== "linux" ||
  Boolean(process.env.DISPLAY?.trim() || process.env.WAYLAND_DISPLAY?.trim());
const smokeRunnable = electronBinary !== null && existsSync(mainEntry) && hasDisplay;

/**
 * 以「应用」方式启动 Electron 的子进程环境。
 * 本机 node 可能是 Electron 的 Node 模式垫片（DSH 运行时），会强制注入 ELECTRON_RUN_AS_NODE=1；
 * 若透传给 electron 主进程，会被当成纯 Node 运行（报 electron 模块无 BrowserWindow 导出），
 * 冒烟就测不到真窗口。这里显式剔除，保证 spawn 的是 GUI 主进程。
 */
function electronAppEnv(extra: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const next: NodeJS.ProcessEnv = { ...process.env, ...extra };
  delete next.ELECTRON_RUN_AS_NODE;
  return next;
}

describe.skipIf(!smokeRunnable)("Electron 真窗口冒烟（spawn → 就绪标记 → 自行退出）", () => {
  it.each(["main-exception", "unhandled-rejection", "renderer-load", "renderer-gone", "service-exit"])("真实进程 %s 留异常回执和文件日志", async (kind) => {
    const directory = await mkdtemp(path.join(tmpdir(), "avw-v4-smoke-"));
    const child = spawn(electronBinary as string, [mainEntry], {
      env: electronAppEnv({ AVW_DESKTOP_SMOKE: "1", AVW_DESKTOP_SMOKE_FAULT: kind, AVW_DESKTOP_LOG_DIR: directory, AVW_DESKTOP_TOKEN: "smoke-private-token", AVW_SERVICE_MODE: kind === "service-exit" ? "child" : "in-process" }),
      stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
    });
    let output = ""; child.stdout?.on("data", (chunk: Buffer) => { output += chunk.toString(); }); child.stderr?.on("data", (chunk: Buffer) => { output += chunk.toString(); });
    try {
      const code = await new Promise<number | null>((resolve, reject) => {
        const timer = setTimeout(() => { killTree(child); reject(new Error("异常烟测超时")); }, 35000);
        child.once("error", (error) => { clearTimeout(timer); reject(error); });
        child.once("exit", (value) => { clearTimeout(timer); resolve(value); });
      });
      expect(code).toBe(kind === "main-exception" ? 1 : 0);
      expect(JSON.parse(await readFile(path.join(directory, "last-incident.json"), "utf8"))).toMatchObject({ kind, recoverable: kind !== "main-exception" });
      const logs = await readFile(path.join(directory, "application.jsonl"), "utf8");
      expect(logs).toContain(kind); expect(logs).not.toContain("smoke-private-token"); expect(output).not.toContain("smoke-private-token");
      if (kind === "service-exit") expect((output.match(/服务子进程已就绪/g) ?? []).length).toBe(2);
    } finally { killTree(child); await rm(directory, { recursive: true, force: true }); }
  }, 45000);

  it("主进程内起服务并开窗：就绪标记携带非零端口，进程退出码 0", async () => {
    const child: ChildProcess = spawn(electronBinary as string, [mainEntry], {
      env: electronAppEnv({ AVW_DESKTOP_SMOKE: "1" }),
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });

    const stdoutText = await new Promise<string>((resolvePromise, rejectPromise) => {
      let collected = "";
      const timer = setTimeout(() => {
        killTree(child);
        rejectPromise(new Error(`冒烟超时：未在限时内收到就绪标记，已收集输出：${collected}`));
      }, 25_000);
      child.stdout?.on("data", (chunk: Buffer) => {
        collected += chunk.toString("utf8");
        if (collected.includes("[smoke] ready port=")) {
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

    const match = /\[smoke\] ready port=(\d+)/.exec(stdoutText);
    expect(match).not.toBeNull();
    const port = Number(match?.[1]);
    expect(port).toBeGreaterThan(0);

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
  }, 45_000);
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
