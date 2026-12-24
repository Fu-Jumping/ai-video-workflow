// E0 壳测试 —— 方式乙 supervisor（纯 Node 直测，无构建产物前置）：
// 用一个内联假子进程（同款 IPC 契约 + /api/health 同款响应）验证
// spawn→就绪回报→健康探针；崩溃感知（onExit）；手动 restart；autoRestart 策略；close 幂等。
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  SERVICE_CHILD_READY,
  SERVICE_CHILD_SHUTDOWN,
} from "../electron/service-child-protocol.js";
import {
  resolveServiceMode,
  SERVICE_MODE_ENV_VAR,
  startServiceChild,
  type ServiceChildExitInfo,
  type ServiceChildHandle,
} from "../electron/service-supervisor.js";

const workDir = mkdtempSync(join(tmpdir(), "avw-supervisor-test-"));

/** 假子进程：起一个 /api/health 同款 HTTP 服务，按契约回报端口，听停机指令。 */
const fakeChildSource = `
import { createServer } from "node:http";
const send = (message) => { try { process.send && process.send(message); } catch {} };
const server = createServer((_req, res) => {
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.end(JSON.stringify({ ok: true, service: "cranefilm-desktop" }));
});
server.listen(0, "127.0.0.1", () => {
  const port = server.address().port;
  send({ type: ${JSON.stringify(SERVICE_CHILD_READY)}, port, tokenSource: "internal" });
});
process.on("message", (message) => {
  if (message && message.type === ${JSON.stringify(SERVICE_CHILD_SHUTDOWN)}) process.exit(0);
});
process.on("disconnect", () => process.exit(0));
`;

/** 永不就绪的假子进程（验证就绪超时路径）。 */
const silentChildSource = `setTimeout(() => {}, 60_000);`;

const fakeChildPath = join(workDir, "fake-service-child.mjs");
const silentChildPath = join(workDir, "silent-service-child.mjs");
writeFileSync(fakeChildPath, fakeChildSource, "utf8");
writeFileSync(silentChildPath, silentChildSource, "utf8");

const handles: ServiceChildHandle[] = [];

async function startFake(extra = {}): Promise<ServiceChildHandle> {
  const handle = await startServiceChild({ childScript: fakeChildPath, ...extra });
  handles.push(handle);
  return handle;
}

async function waitUntil(predicate: () => boolean, timeoutMs = 8_000, stepMs = 100): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`waitUntil 超时（${timeoutMs}ms）`);
    await new Promise((resolve) => setTimeout(resolve, stepMs));
  }
}

afterAll(async () => {
  for (const handle of handles.splice(0)) {
    await handle.close().catch(() => undefined);
  }
  rmSync(workDir, { recursive: true, force: true });
});

describe("方式乙 supervisor（spawn → 就绪 → 感知 → 重启）", () => {
  it("spawn 假子进程：就绪回报端口 + 健康探针 200 + 句柄状态", async () => {
    const handle = await startFake();

    expect(handle.running).toBe(true);
    expect(handle.port).toBeGreaterThan(0);
    expect(handle.tokenSource).toBe("internal");
    expect(handle.child?.pid).toBeGreaterThan(0);

    const res = await fetch(`http://127.0.0.1:${handle.port}/api/health`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, service: "cranefilm-desktop" });
  });

  it("子进程被杀后能感知（onExit），手动 restart 后服务恢复", async () => {
    let captured: ServiceChildExitInfo | null = null;
    const handle = await startServiceChild({
      childScript: fakeChildPath,
      onExit: (info) => {
        captured = info;
      },
    });
    handles.push(handle);

    // 模拟崩溃：直接杀子进程（无 autoRestart，supervisor 只感知不自动重启）。
    handle.child?.kill();
    await waitUntil(() => captured !== null);
    expect(captured).not.toBeNull();
    expect(handle.running).toBe(false);

    // 手动重启：新实例就绪，健康探针 200。
    await handle.restart();
    expect(handle.running).toBe(true);
    expect(handle.port).toBeGreaterThan(0);
    const res = await fetch(`http://127.0.0.1:${handle.port}/api/health`);
    expect(res.status).toBe(200);
  });

  it("autoRestart：崩溃后自动拉起新实例并恢复健康（maxAttempts=1）", async () => {
    const handle = await startFake({ autoRestart: { maxAttempts: 1, delayMs: 80 } });
    const oldPid = handle.child?.pid;
    handle.child?.kill();

    await waitUntil(() => handle.running && handle.child !== null && handle.child.pid !== oldPid);
    expect(handle.running).toBe(true);
    const res = await fetch(`http://127.0.0.1:${handle.port}/api/health`);
    expect(res.status).toBe(200);
  });

  it("就绪后再次崩溃仍遵守自动重启上限，诊断观察者失败不阻断服务", async () => {
    const exits: ServiceChildExitInfo[] = [];
    const handle = await startServiceChild({ childScript: fakeChildPath, autoRestart: { maxAttempts: 1, delayMs: 30 }, onExit: (info) => exits.push(info), onDiagnostic: () => { throw new Error("日志故障"); } });
    handles.push(handle);
    const first = handle.child?.pid; handle.child?.kill();
    await waitUntil(() => handle.running && handle.child?.pid !== first);
    handle.child?.kill(); await waitUntil(() => exits.length === 2);
    expect(exits.map((info) => info.restartScheduled)).toEqual([true, false]);
    expect(handle.running).toBe(false);
  });

  it("close 后子进程退出、端口拒绝连接；close 幂等", async () => {
    const handle = await startFake();
    const port = handle.port;
    await handle.close();

    expect(handle.running).toBe(false);
    expect(handle.child).toBeNull();
    await expect(fetch(`http://127.0.0.1:${port}/api/health`)).rejects.toThrow();
    await expect(handle.close()).resolves.toBeUndefined();
  });

  it("子进程永不回报就绪时按 readyTimeoutMs 超时报错", async () => {
    await expect(
      startServiceChild({ childScript: silentChildPath, readyTimeoutMs: 900 }),
    ).rejects.toThrow(/就绪超时/);
  }, 20_000);

  it("spawn 不存在的脚本直接报错（产物缺失提示可诊断）", async () => {
    await expect(startServiceChild({ childScript: join(workDir, "no-such.mjs") })).rejects.toThrow(
      /不存在/,
    );
  });

  it("resolveServiceMode：仅 AVW_SERVICE_MODE=child 为乙，其余为甲", () => {
    expect(resolveServiceMode({})).toBe("甲-主进程内");
    expect(resolveServiceMode({ [SERVICE_MODE_ENV_VAR]: "child" })).toBe("乙-独立子进程");
    expect(resolveServiceMode({ [SERVICE_MODE_ENV_VAR]: "in-main" })).toBe("甲-主进程内");
    expect(resolveServiceMode({ [SERVICE_MODE_ENV_VAR]: "CHILD" })).toBe("甲-主进程内");
  });
});
