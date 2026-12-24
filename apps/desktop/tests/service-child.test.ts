// E0 壳测试 —— 方式乙真子进程（构建产物 out/main/service-child.mjs）：
// supervisor 拉起真实服务子进程，验证端口回报、健康探针、AVW_SERVICE_PORT 端口覆盖、
// 非法请求行（GET //）返回 400 不崩溃，以及子进程显式终止后 onExit 感知与 restart 恢复。
// 前置：desktop:build 产物；缺失则整组跳过（与 electron-smoke 同一口径）。
import { connect } from "node:net";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import {
  SERVICE_PORT_ENV_VAR,
} from "../electron/service-child-protocol.js";
import {
  startServiceChild,
  type ServiceChildHandle,
} from "../electron/service-supervisor.js";
import { getFreePort } from "./helpers/net.js";

const childScript = fileURLToPath(new URL("../out/main/service-child.mjs", import.meta.url));
const runnable = existsSync(childScript);

const handles: ServiceChildHandle[] = [];

async function startReal(extra = {}): Promise<ServiceChildHandle> {
  const handle = await startServiceChild({ childScript, ...extra });
  handles.push(handle);
  return handle;
}

async function waitUntil(predicate: () => boolean, timeoutMs = 10_000, stepMs = 100): Promise<void> {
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
});

describe.skipIf(!runnable)("方式乙真子进程（构建产物直拉）", () => {
  it("真实起服：就绪回报端口 + 健康探针 200 + 令牌来源回报", async () => {
    const handle = await startReal();

    expect(handle.running).toBe(true);
    expect(handle.port).toBeGreaterThan(0);
    expect(handle.tokenSource).toBe("internal");

    const res = await fetch(`http://127.0.0.1:${handle.port}/api/health`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, service: "cranefilm-desktop" });
  });

  it("AVW_SERVICE_PORT 环境变量覆盖监听端口", async () => {
    const fixedPort = await getFreePort();
    const handle = await startReal({ env: { [SERVICE_PORT_ENV_VAR]: String(fixedPort) } });

    expect(handle.port).toBe(fixedPort);
    const res = await fetch(`http://127.0.0.1:${fixedPort}/api/health`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, service: "cranefilm-desktop" });
  });

  it("F-P1-45: 非法请求行 GET // 返回 400 不崩溃子进程；显式终止子进程后 onExit 感知并 restart 恢复", async () => {
    let sensed = false;
    const handle = await startReal({
      onExit: () => {
        sensed = true;
      },
    });
    const port = handle.port;

    // 1) 非法请求行 GET // HTTP/1.1 必须被 try/catch 折叠为 HTTP 400，严禁击穿服务进程。
    const rawResponse = await new Promise<string>((resolve, reject) => {
      let received = "";
      const socket = connect(port, "127.0.0.1");
      socket.setTimeout(3_000);
      socket.once("connect", () => {
        socket.write("GET // HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n");
      });
      socket.on("data", (chunk) => {
        received += chunk.toString("utf8");
      });
      socket.once("timeout", () => {
        socket.destroy();
        reject(new Error("GET // 请求超时"));
      });
      socket.once("error", (err) => {
        socket.destroy();
        reject(err);
      });
      socket.once("end", () => resolve(received));
    });
    expect(rawResponse).toMatch(/^HTTP\/1\.1 400 /u);
    expect(handle.running).toBe(true);
    expect(sensed).toBe(false);

    const healthyBeforeKill = await fetch(`http://127.0.0.1:${port}/api/health`);
    expect(healthyBeforeKill.status).toBe(200);

    // 2) 通过显式信号终止子进程模拟进程崩溃，验证 onExit 感知与 restart 恢复。
    expect(handle.child).not.toBeNull();
    handle.child?.kill();
    await waitUntil(() => sensed && !handle.running);
    expect(handle.running).toBe(false);

    // 主进程侧重启：新子进程就绪，健康探针恢复 200。
    await handle.restart();
    expect(handle.running).toBe(true);
    const res = await fetch(`http://127.0.0.1:${handle.port}/api/health`);
    expect(res.status).toBe(200);
  }, 30_000);
});
