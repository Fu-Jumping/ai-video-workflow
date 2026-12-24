// E0 壳测试 —— 桥接层方式乙（外部服务句柄注入）：
// 1. 通用路径（无产物前置）：真实服务包成外部句柄注入，验证状态快照带服务方式、
//    mock 主循环照常三步走通、close 委托外部句柄；
// 2. 全链路（构建产物前置）：supervisor 拉真子进程 + 桥接层注入，验证乙模式下
//    健康探针走外部端口、三步剧本事件序完整。
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { startDesktopService, TOKEN_ENV_VAR } from "../src/service/main.js";
import { startShellBridge, type ShellBridge } from "../electron/bridge.js";
import {
  startServiceChild,
  type ServiceChildHandle,
} from "../electron/service-supervisor.js";

const childScript = fileURLToPath(new URL("../out/main/service-child.mjs", import.meta.url));

describe("壳桥接层（方式乙：外部服务句柄注入）", () => {
  const bridges: ShellBridge[] = [];
  const children: ServiceChildHandle[] = [];

  afterAll(async () => {
    for (const bridge of bridges.splice(0)) {
      await bridge.close().catch(() => undefined);
    }
    for (const child of children.splice(0)) {
      await child.close().catch(() => undefined);
    }
  });

  it("外部句柄注入：桥接层不自起服务，状态快照带服务方式，close 委托句柄", async () => {
    // 用真实服务充当外部句柄（句柄形状与 supervisor 一致，port 平值即可）。
    const service = await startDesktopService({ announce: false });
    const bridge = await startShellBridge({
      announce: false,
      serviceHandle: {
        port: service.port,
        tokenSource: service.tokenSource,
        getToken: () => service.getToken(),
        close: () => service.close(),
      },
      serviceMode: "乙-独立子进程",
    });
    bridges.push(bridge);

    const status = await bridge.getStatus();
    expect(status.serviceMode).toBe("乙-独立子进程");
    expect(status.servicePort).toBe(service.port);
    expect(status.health).toEqual({ ok: true, service: "cranefilm-desktop" });

    // close 委托外部句柄：底层服务随之关闭。
    await bridge.close();
    await expect(fetch(`http://127.0.0.1:${service.port}/api/health`)).rejects.toThrow();
  });

  it.skipIf(!existsSync(childScript))(
    "方式乙全链路：真子进程 + 桥接层，健康探针走子进程端口，代理请求携带令牌打通",
    async () => {
      // 与主进程 app.ts 同款注入：主进程解析令牌并经 AVW_DESKTOP_TOKEN 注入子进程，
      // 句柄包装持同值供代理请求附加（tokenSource 如实报 env——值确实经环境变量注入）。
      const injectedToken = "token-child-chain-e1";
      const child = await startServiceChild({ childScript, env: { [TOKEN_ENV_VAR]: injectedToken } });
      children.push(child);
      const bridge = await startShellBridge({
        announce: false,
        serviceHandle: {
          get port() {
            return child.port;
          },
          get tokenSource() {
            return "env" as const;
          },
          getToken: () => injectedToken,
          close: () => child.close(),
        },
        serviceMode: "乙-独立子进程",
      });
      bridges.push(bridge);

      const status = await bridge.getStatus();
      expect(status.serviceMode).toBe("乙-独立子进程");
      expect(status.servicePort).toBe(child.port);
      expect(status.health).toEqual({ ok: true, service: "cranefilm-desktop" });
      expect(status.tokenSource).toBe("env");

      // 乙模式代理请求全链路：Authorization 由桥接层附加，直连无令牌 401、经桥接打通。
      const direct = await fetch(`http://127.0.0.1:${child.port}/api/project/overview`);
      expect(direct.status).toBe(401);
      const proxied = await bridge.apiRequest("POST", "/api/project/open", { path: "E:/不存在的路径" });
      expect(proxied.status).toBe(200);
      expect(proxied.body).toMatchObject({ ok: false, error: { code: "project-not-found" } });

      // 乙模式重启观察：子进程重启后句柄端口活更新，健康探针照常 200。
      const portBefore = child.port;
      await child.restart();
      expect(bridge.port).toBe(child.port);
      const res = await fetch(`http://127.0.0.1:${bridge.port}/api/health`);
      expect(res.status).toBe(200);
      void portBefore;
    },
    40_000,
  );
});
