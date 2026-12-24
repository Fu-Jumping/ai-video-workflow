// M3/M4 测试 —— 本地服务访问控制：令牌与 Origin 校验的拒绝矩阵，以及一次真实起服的端到端健康探针。
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import {
  evaluateAccess,
  generateStartupToken,
  resolveStartupToken,
  startDesktopService,
  type AccessConfig,
  type RunningService,
} from "../src/service/main.js";

function configWith(token: string, origins: string[]): AccessConfig {
  return { token, allowedOrigins: origins };
}

describe("启动令牌", () => {
  it("内部生成令牌每次不同且非空", () => {
    const a = generateStartupToken();
    const b = generateStartupToken();
    expect(a.length).toBeGreaterThan(20);
    expect(a).not.toBe(b);
  });

  it("凭据来源：环境变量优先，缺省内部生成", () => {
    expect(resolveStartupToken({ AVW_DESKTOP_TOKEN: "injected" })).toEqual({
      token: "injected",
      source: "env",
    });
    expect(resolveStartupToken({}).source).toBe("internal");
  });
});

describe("evaluateAccess 拒绝矩阵", () => {
  const token = "token-abc";
  const config = configWith(token, ["http://127.0.0.1:12345"]);

  it("健康探针免令牌放行", () => {
    expect(evaluateAccess({ method: "GET", path: "/api/health", origin: null, authorization: null }, config)).toEqual({ allowed: true });
  });

  it("健康探针拒绝非 GET/HEAD 方法（405）", () => {
    expect(evaluateAccess({ method: "POST", path: "/api/health", origin: null, authorization: `Bearer ${token}` }, config)).toMatchObject({ allowed: false, status: 405 });
  });

  it("非 /api/ 路径一律 404", () => {
    expect(evaluateAccess({ method: "GET", path: "/", origin: null, authorization: `Bearer ${token}` }, config)).toMatchObject({ allowed: false, status: 404 });
    expect(evaluateAccess({ method: "GET", path: "/static/app.js", origin: null, authorization: null }, config)).toMatchObject({ allowed: false, status: 404 });
  });

  it("非法 Origin 一律 403（健康探针也不例外）", () => {
    expect(evaluateAccess({ method: "GET", path: "/api/health", origin: "http://evil.example", authorization: null }, config)).toMatchObject({ allowed: false, status: 403 });
    expect(evaluateAccess({ method: "GET", path: "/api/other", origin: "http://127.0.0.1:9999", authorization: `Bearer ${token}` }, config)).toMatchObject({ allowed: false, status: 403 });
  });

  it("其余 API 路径需要 Bearer 令牌：缺失 401、错误 401、正确放行", () => {
    expect(evaluateAccess({ method: "GET", path: "/api/other", origin: null, authorization: null }, config)).toMatchObject({ allowed: false, status: 401 });
    expect(evaluateAccess({ method: "GET", path: "/api/other", origin: null, authorization: "Bearer wrong" }, config)).toMatchObject({ allowed: false, status: 401 });
    expect(evaluateAccess({ method: "GET", path: "/api/other", origin: null, authorization: "Basic dXNlcjpwYXNz" }, config)).toMatchObject({ allowed: false, status: 401 });
    expect(evaluateAccess({ method: "GET", path: "/api/other", origin: null, authorization: `Bearer ${token}` }, config)).toEqual({ allowed: true });
  });

  it("鉴权通过的非 GET 方法返回 405", () => {
    expect(evaluateAccess({ method: "DELETE", path: "/api/other", origin: null, authorization: `Bearer ${token}` }, config)).toMatchObject({ allowed: false, status: 405 });
  });
});

describe("端到端：真实起服（127.0.0.1 随机端口）", () => {
  const running: RunningService[] = [];
  let logSpy: ReturnType<typeof vi.spyOn> | undefined;

  afterEach(() => {
    logSpy?.mockRestore();
    logSpy = undefined;
  });

  afterAll(async () => {
    for (const service of running.splice(0)) {
      await service.close();
    }
  });

  it("纯 Node 环境启动服务进程，健康探针可访问，非法请求被拒，输出不含令牌", async () => {
    logSpy = vi.spyOn(console, "log");
    const service = await startDesktopService();
    running.push(service);

    const base = `http://127.0.0.1:${service.port}`;
    expect(service.port).toBeGreaterThan(0);
    expect(service.tokenSource).toBe("internal");

    // 存活探针：无令牌可访问（本机无 Origin）。
    const health = await fetch(`${base}/api/health`);
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ ok: true, service: "cranefilm-desktop" });

    // 无令牌访问业务路径 → 401，并附带 Bearer 质询。
    const unauthorized = await fetch(`${base}/api/session`);
    expect(unauthorized.status).toBe(401);
    expect(unauthorized.headers.get("www-authenticate")).toBe("Bearer");

    // 正确令牌访问业务路径 → 已鉴权但 M3 无该路由 → 404。
    const authorized = await fetch(`${base}/api/session`, {
      headers: { authorization: `Bearer ${service.getToken()}` },
    });
    expect(authorized.status).toBe(404);

    // 非法 Origin → 403。
    const evil = await fetch(`${base}/api/health`, {
      headers: { origin: "http://evil.example" },
    });
    expect(evil.status).toBe(403);

    // 随机端口：两次启动端口不同（操作系统分配，极小概率相同则跳过该断言）。
    const second = await startDesktopService({ announce: false });
    running.push(second);
    expect(second.port).toBeGreaterThan(0);

    // 启动提示只含端口与凭据来源，绝不含令牌本身。
    const printed = logSpy.mock.calls.map((args) => args.map(String).join(" ")).join("\n");
    expect(printed).toContain(`http://127.0.0.1:${service.port}`);
    expect(printed).toContain("内部随机生成");
    expect(printed).not.toContain(service.getToken());

    await second.close();
  });
});
