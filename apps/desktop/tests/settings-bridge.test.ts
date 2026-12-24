// V6-M1 设置经 Electron 壳桥接层代理测试（纯 Node，不启动 Electron）：
// 1. 方式甲：桥接层按注入目录建设置运行时交给服务，设置页端点经既有代理通道可读写；
// 2. 不泄露注入设置目录绝对路径；
// 3. 状态快照报外部智能体模式（requestedModelId: "external-agent", modelReady: true）；
// 4. 关闭后按同一目录再起，设置（写入档位 / 主题 / 默认工作目录 / 外部 FFmpeg）完整恢复；
// 5. V6-M1 已移除的 /api/settings/api-key 端点明确返回 404/405。
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import { startShellBridge, type ShellBridge } from "../electron/bridge.js";
import { createAesGcmSecretCodec } from "../src/service/settings/secret-codec.js";
import { SETTINGS_FILE_NAME } from "../src/service/settings/store.js";

const TEST_KEY = randomBytes(32);

const roots: string[] = [];
const bridges: ShellBridge[] = [];

async function temporary(): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), "avw-settings-bridge-"));
  roots.push(directory);
  return directory;
}

async function openBridge(directory: string): Promise<ShellBridge> {
  const bridge = await startShellBridge({
    announce: false,
    env: {},
    settings: { directory, secretCodec: createAesGcmSecretCodec(TEST_KEY) },
  });
  bridges.push(bridge);
  return bridge;
}

afterAll(async () => {
  for (const bridge of bridges.splice(0)) await bridge.close().catch(() => undefined);
  await Promise.all(roots.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

type SettingsBody = {
  ok?: boolean;
  data?: {
    writeMode?: { value?: string; source?: string };
    themeMode?: string;
    externalFfmpegPath?: string | null;
    defaultWorkspaceDir?: string | null;
    storage?: { persistent?: boolean };
  };
};

async function getSettings(bridge: ShellBridge): Promise<{ status: number; body: SettingsBody }> {
  const result = await bridge.apiRequest("GET", "/api/settings");
  return { status: result.status, body: result.body as SettingsBody };
}

describe("设置经桥接层代理（方式甲：主进程内服务）", () => {
  it("默认视图：审批档 / 深色主题，设置目录不泄露且状态快照一致", async () => {
    const directory = await temporary();
    const bridge = await openBridge(directory);

    const { status, body } = await getSettings(bridge);
    expect(status).toBe(200);
    expect(body.ok).toBe(true);
    expect(body.data?.writeMode).toMatchObject({ value: "approval", source: "default" });
    expect(body.data?.themeMode).toBe("dark");
    expect(body.data?.externalFfmpegPath).toBeNull();
    expect(body.data?.defaultWorkspaceDir).toBeNull();
    expect(body.data?.storage).toMatchObject({ persistent: true });
    expect(JSON.stringify(body)).not.toContain(directory);

    const snapshot = await bridge.getStatus();
    expect(snapshot.servicePort).toBe(bridge.port);
    expect(snapshot.health).toEqual({ ok: true, service: "cranefilm-desktop" });
    expect(snapshot).toMatchObject({
      requestedModelId: "external-agent",
      modelReady: true,
    });
  });

  it("保存写入档位、主题与默认创作目录后落盘，重启按同目录完整恢复", async () => {
    const directory = await temporary();
    const first = await openBridge(directory);

    const saved = await first.apiRequest("PUT", "/api/settings", {
      writeMode: "direct",
      themeMode: "light",
      defaultWorkspaceDir: "D:\\Works\\Projects",
    });
    expect(saved.status).toBe(200);
    expect(saved.body).toMatchObject({
      ok: true,
      data: {
        writeMode: { value: "direct", source: "settings" },
        themeMode: "light",
        defaultWorkspaceDir: "D:\\Works\\Projects",
      },
    });
    await first.close();

    const settingsRaw = await readFile(path.join(directory, SETTINGS_FILE_NAME), "utf8");
    expect(settingsRaw).toContain("direct");

    const second = await openBridge(directory);
    const { body } = await getSettings(second);
    expect(body.data?.writeMode).toMatchObject({ value: "direct", source: "settings" });
    expect(body.data?.themeMode).toBe("light");
    expect(body.data?.defaultWorkspaceDir).toBe("D:\\Works\\Projects");
  });

  it("已撤除的 /api/settings/api-key 与 /api/settings/custom-providers 路由返回 404/405", async () => {
    const directory = await temporary();
    const bridge = await openBridge(directory);

    const keyRes = await bridge.apiRequest("PUT", "/api/settings/api-key", {
      provider: "deepseek",
      apiKey: "sk-test-only",
    });
    expect([404, 405]).toContain(keyRes.status);

    const customRes = await bridge.apiRequest("PUT", "/api/settings/custom-providers", {
      providers: [],
    });
    expect([404, 405]).toContain(customRes.status);
  });
});
