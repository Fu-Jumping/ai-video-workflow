// M3 补充测试 —— startDesktopService 的 options.port（方式乙端口覆盖的最小支撑）：
// 指定端口时服务绑定该端口；端口被占用时启动失败；缺省仍为随机端口（向后兼容）。
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, describe, expect, it } from "vitest";
import { startDesktopService, type RunningService } from "../src/service/main.js";
import { getFreePort } from "./helpers/net.js";

describe("startDesktopService 指定端口（方式乙端口覆盖支撑）", () => {
  const running: RunningService[] = [];

  afterAll(async () => {
    for (const service of running.splice(0)) {
      await service.close();
    }
  });

  it("options.port 指定后服务绑定该端口，健康探针 200", async () => {
    const port = await getFreePort();
    const service = await startDesktopService({ announce: false, port });
    running.push(service);

    expect(service.port).toBe(port);
    const res = await fetch(`http://127.0.0.1:${port}/api/health`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, service: "cranefilm-desktop" });
  });

  it("端口被占用时启动失败（EADDRINUSE 上抛）", async () => {
    const blocker = createServer();
    await new Promise<void>((resolve) => blocker.listen(0, "127.0.0.1", resolve));
    const busyPort = (blocker.address() as AddressInfo).port;
    try {
      await expect(startDesktopService({ announce: false, port: busyPort })).rejects.toThrow();
    } finally {
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
    }
  });

  it("缺省仍为随机端口（向后兼容：不传 port 时行为不变）", async () => {
    const service = await startDesktopService({ announce: false });
    running.push(service);
    expect(service.port).toBeGreaterThan(0);
    const res = await fetch(`http://127.0.0.1:${service.port}/api/health`);
    expect(res.status).toBe(200);
  });
});
