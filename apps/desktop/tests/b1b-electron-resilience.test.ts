// B1-B Electron 主进程守护、阶梯退避与 60s 稳定清零、resume 探活、桥接 45s 空闲超时守卫。
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

import { probeAndRecoverAfterResume } from "../electron/resume-recovery.js";
import { SERVICE_CHILD_READY, SERVICE_CHILD_SHUTDOWN } from "../electron/service-child-protocol.js";
import {
  DEFAULT_RESTART_BACKOFF_MS,
  DEFAULT_STEADY_RESET_MS,
  resolveRestartDelayMs,
  startServiceChild,
  type ServiceChildExitInfo,
  type ServiceChildHandle,
} from "../electron/service-supervisor.js";

const workDir = mkdtempSync(path.join(tmpdir(), "avw-b1b-resilience-"));
const handles: ServiceChildHandle[] = [];

async function waitUntil(predicate: () => boolean, timeoutMs = 8_000, stepMs = 40): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`waitUntil 超时（${timeoutMs}ms）`);
    await new Promise((resolve) => setTimeout(resolve, stepMs));
  }
}

afterEach(async () => {
  while (handles.length > 0) {
    await handles.pop()?.close().catch(() => undefined);
  }
});

afterAll(async () => {
  try {
    rmSync(workDir, { recursive: true, force: true });
  } catch {
    await rm(workDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(() => undefined);
  }
});

describe("B1-B service-supervisor 阶梯退避、稳定清零与就绪前失败退出通知", () => {
  it("默认 1s -> 2s -> 4s 阶梯退避与 60 秒稳定窗口配置", () => {
    expect(DEFAULT_RESTART_BACKOFF_MS).toEqual([1_000, 2_000, 4_000]);
    expect(DEFAULT_STEADY_RESET_MS).toBe(60_000);
    expect(resolveRestartDelayMs({ maxAttempts: 3 }, 1)).toBe(1_000);
    expect(resolveRestartDelayMs({ maxAttempts: 3 }, 2)).toBe(2_000);
    expect(resolveRestartDelayMs({ maxAttempts: 3 }, 3)).toBe(4_000);
    expect(resolveRestartDelayMs({ maxAttempts: 5 }, 4)).toBe(4_000);
    expect(resolveRestartDelayMs({ maxAttempts: 3, backoffMs: [50, 100, 200] }, 2)).toBe(100);
  });

  it("重拉起连续在就绪前失败并耗尽次数时，必须调用 onExit(restartScheduled=false)", async () => {
    const modeFile = path.join(workDir, "fail-after-first.txt");
    writeFileSync(modeFile, "ready", "utf8");
    const flakyChild = path.join(workDir, "flaky-child.mjs");
    writeFileSync(
      flakyChild,
      `
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
const mode = readFileSync(${JSON.stringify(modeFile)}, "utf8").trim();
if (mode !== "ready") {
  process.stderr.write("pre-ready crash\\n");
  process.exit(2);
}
const server = createServer((_req, res) => {
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify({ ok: true, service: "cranefilm-desktop" }));
});
server.listen(0, "127.0.0.1", () => {
  process.send?.({ type: ${JSON.stringify(SERVICE_CHILD_READY)}, port: server.address().port, tokenSource: "internal" });
});
process.on("message", (msg) => {
  if (msg?.type === ${JSON.stringify(SERVICE_CHILD_SHUTDOWN)}) process.exit(0);
});
      `,
      "utf8",
    );

    const exits: ServiceChildExitInfo[] = [];
    const diagnostics: string[] = [];
    const handle = await startServiceChild({
      childScript: flakyChild,
      readyTimeoutMs: 5_000,
      autoRestart: { maxAttempts: 2, backoffMs: [30, 60], steadyResetMs: 5_000 },
      onExit: (info) => exits.push(info),
      onDiagnostic: (event) => diagnostics.push(event),
    });
    handles.push(handle);

    // 切换为就绪前崩溃并击毙初次已就绪的子进程
    writeFileSync(modeFile, "fail", "utf8");
    handle.child?.kill();

    await waitUntil(() => exits.some((item) => item.restartScheduled === false), 8_000);
    expect(exits[0]?.restartScheduled).toBe(true);
    expect(exits.at(-1)).toEqual({ code: null, signal: null, restartScheduled: false, uptimeMs: 0 });
    expect(diagnostics).toContain("service-restart-exhausted");
  });

  it("稳定运行满 steadyResetMs 后自动重置重启次数并可再次自动重启", async () => {
    const crashCountChild = path.join(workDir, "steady-child.mjs");
    writeFileSync(
      crashCountChild,
      `
import { createServer } from "node:http";
const server = createServer((_req, res) => {
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify({ ok: true, service: "cranefilm-desktop" }));
});
server.listen(0, "127.0.0.1", () => {
  process.send?.({ type: ${JSON.stringify(SERVICE_CHILD_READY)}, port: server.address().port, tokenSource: "internal" });
});
process.on("message", (msg) => {
  if (msg?.type === ${JSON.stringify(SERVICE_CHILD_SHUTDOWN)}) process.exit(0);
});
      `,
      "utf8",
    );

    const diagnostics: string[] = [];
    const exits: ServiceChildExitInfo[] = [];
    const handle = await startServiceChild({
      childScript: crashCountChild,
      readyTimeoutMs: 5_000,
      autoRestart: { maxAttempts: 1, backoffMs: [30], steadyResetMs: 80 },
      onExit: (info) => exits.push(info),
      onDiagnostic: (event) => diagnostics.push(event),
    });
    handles.push(handle);

    // 第 1 次崩溃（用完 1/1 额度）
    handle.child?.kill();
    await waitUntil(() => diagnostics.filter((item) => item === "service-ready").length >= 2, 8_000);
    // 等待稳定重置计数
    await waitUntil(() => diagnostics.includes("service-steady-reset"), 5_000);
    // 重置后第 2 次崩溃仍能继续自动重启（不会耗尽）
    handle.child?.kill();
    await waitUntil(() => diagnostics.filter((item) => item === "service-ready").length >= 3, 8_000);
    expect(exits.every((item) => item.restartScheduled)).toBe(true);
  });

  it("固定端口 EADDRINUSE 退出时转为大白话端口占用报错", async () => {
    const busyChild = path.join(workDir, "eaddrinuse-child.mjs");
    writeFileSync(
      busyChild,
      `
process.stderr.write("Error: listen EADDRINUSE: address already in use 127.0.0.1:41999\\n");
process.exit(1);
      `,
      "utf8",
    );

    await expect(
      startServiceChild({
        childScript: busyChild,
        env: { AVW_SERVICE_PORT: "41999" },
        readyTimeoutMs: 3_000,
      }),
    ).rejects.toThrow(/EADDRINUSE|占用/);
  });
});

describe("B1-B powerMonitor 休眠恢复探活", () => {
  it("probeAndRecoverAfterResume：健康跳过重启；假死触发自动重启；重启失败安全返回", async () => {
    const restartOk = vi.fn(async () => undefined);
    const logs: string[] = [];
    const healthyRes = await probeAndRecoverAfterResume({
      port: 41000,
      delayMs: 0,
      sleep: async () => undefined,
      probeHealth: async () => true,
      restartService: restartOk,
      onLog: (_level, event) => logs.push(event),
    });
    expect(healthyRes).toEqual({ healthy: true, recovered: false });
    expect(restartOk).not.toHaveBeenCalled();

    const recoveredRes = await probeAndRecoverAfterResume({
      port: 41000,
      delayMs: 0,
      sleep: async () => undefined,
      probeHealth: async () => false,
      restartService: restartOk,
      onLog: (_level, event) => logs.push(event),
    });
    expect(recoveredRes).toEqual({ healthy: false, recovered: true });
    expect(restartOk).toHaveBeenCalledTimes(1);
    expect(logs).toContain("power-resume-service-unhealthy");
    expect(logs).toContain("power-resume-service-restarted");

    const failedRes = await probeAndRecoverAfterResume({
      port: 41000,
      delayMs: 0,
      sleep: async () => undefined,
      probeHealth: async () => false,
      restartService: async () => {
        throw new Error("restart boom");
      },
      onLog: (_level, event) => logs.push(event),
    });
    expect(failedRes).toEqual({ healthy: false, recovered: false, error: "restart boom" });
  });

  it("electron/app.ts 已接入单实例锁、crashReporter 本地模式与 before-quit 关桥释放", () => {
    const desktopRoot = path.resolve(import.meta.dirname, "..");
    const appSource = readFileSync(path.join(desktopRoot, "electron", "app.ts"), "utf8");
    expect(appSource).toContain("app.requestSingleInstanceLock()");
    expect(appSource).toContain('app.on("second-instance"');
    expect(appSource).toContain("AVW_DESKTOP_ALLOW_MULTI_INSTANCE");
    expect(appSource).toContain('crashReporter?.start?.({ submitURL: "", uploadToServer: false })');
    expect(appSource).toContain('powerMonitor?.on?.("resume"');
    expect(appSource).toContain("shutdownShellResources()");
  });
});
