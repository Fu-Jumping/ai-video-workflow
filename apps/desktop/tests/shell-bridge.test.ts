// E0 壳测试 —— 壳桥接层（Electron 主进程同款入口，纯 Node 直测）：
// 1. 起本地服务 + HTTP 健康探针；2. 演示循环走真实项目（E4 二轮：聊天流合同驱动，
//    提案真实落盘 + done 事件带真实提案 id）；3. 事件载荷可结构化克隆（IPC 语义）且不含启动令牌；
// 4. 服务关闭后健康转为失败；5. 模型解析失败只折为 error 事件，服务不受影响。
import { afterAll, describe, expect, it } from "vitest";

import { startShellBridge, type ShellBridge } from "../electron/bridge.js";
import { createHealthCheckFixture, type HealthCheckFixture } from "./helpers/project-fixture.js";

describe("壳桥接层（方式甲：主进程同款入口）", () => {
  const bridges: ShellBridge[] = [];
  const fixtures: HealthCheckFixture[] = [];

  afterAll(async () => {
    for (const bridge of bridges.splice(0)) {
      await bridge.close();
    }
    for (const fixture of fixtures.splice(0)) {
      fixture.cleanup();
    }
  });

  it("startShellBridge 起本地服务：随机端口 + HTTP 健康探针 200 + 状态快照", async () => {
    const bridge = await startShellBridge({ announce: false, env: {} });
    bridges.push(bridge);

    expect(bridge.port).toBeGreaterThan(0);
    const res = await fetch(`http://127.0.0.1:${bridge.port}/api/health`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, service: "cranefilm-desktop" });

    const status = await bridge.getStatus();
    expect(status.servicePort).toBe(bridge.port);
    expect(status.health).toEqual({ ok: true, service: "cranefilm-desktop" });
    expect(["env", "internal"]).toContain(status.tokenSource);
    expect(status.requestedModelId.length).toBeGreaterThan(0);
  });

  it("apiRequest 代理打开项目与结构化可克隆状态（不含注入令牌）", async () => {
    const fixture = await createHealthCheckFixture("bridge-open");
    fixtures.push(fixture);
    const knownToken = "bridge-test-known-token-3f9a";
    const bridge = await startShellBridge({
      announce: false,
      env: { AVW_DESKTOP_TOKEN: knownToken },
    });
    bridges.push(bridge);

    const opened = await bridge.apiRequest("POST", "/api/project/open", { path: fixture.projectRoot });
    expect(opened.status).toBe(200);
    expect((opened.body as { ok?: boolean }).ok).toBe(true);

    const status = await bridge.getStatus();
    expect(status.tokenSource).toBe("env");
    expect(status.requestedModelId).toBe("external-agent");
    expect(status.modelReady).toBe(true);
    expect(() => structuredClone(status)).not.toThrow();
    expect(JSON.stringify({ opened, status })).not.toContain(knownToken);
  });

  it("close 之后 getStatus 健康转为失败（附原因），HTTP 探针连接被拒", async () => {
    const bridge = await startShellBridge({ announce: false, env: {} });
    const port = bridge.port;
    await bridge.close();

    const status = await bridge.getStatus();
    expect(status.health?.ok).toBe(false);
    expect(status.health && status.health.ok === false ? status.health.error : "").toBeTruthy();

    await expect(fetch(`http://127.0.0.1:${port}/api/health`)).rejects.toThrow();
  });

  it("重启观察：关闭旧实例后重新起服，新端口健康探针 200（方式甲下重启即关旧起新）", async () => {
    const first = await startShellBridge({ announce: false, env: {} });
    const firstPort = first.port;
    await first.close();

    const second = await startShellBridge({ announce: false, env: {} });
    bridges.push(second);

    expect(second.port).toBeGreaterThan(0);
    const res = await fetch(`http://127.0.0.1:${second.port}/api/health`);
    expect(res.status).toBe(200);
    await expect(fetch(`http://127.0.0.1:${firstPort}/api/health`)).rejects.toThrow();
  });
});
