// V6-M5 生成扩展设置存储、LibTV 密文槽、旧版配置兼容与动态平台切换专项测试。
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { redactSecrets } from "../src/service/log/secret-redactor.js";
import { createProjectSession } from "../src/service/project/session.js";
import { createAesGcmSecretCodec, createUnavailableSecretCodec } from "../src/service/settings/secret-codec.js";
import { createSettingsRuntime, SECRETS_DIR_NAME, SETTINGS_FILE_NAME } from "../src/service/settings/store.js";
import {
  DEFAULT_DREAMINA_PROFILE,
  DEFAULT_LIBTV_ACCOUNT_BASE_URL,
  DEFAULT_LIBTV_CANVAS_BASE_URL,
  GENERATION_PLATFORM_IDS,
} from "../src/service/settings/types.js";

const tempDirs: string[] = [];
const TEST_KEY = randomBytes(32);

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterAll(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("V6-M5 生成扩展设置存储与密文凭据隔离", () => {
  it("默认关闭扩展（enabled: false, provider: dreamina），GENERATION_PLATFORM_IDS 包含 mock/libtv/dreamina", async () => {
    expect(GENERATION_PLATFORM_IDS).toEqual(["mock", "libtv", "dreamina"]);
    const runtime = createSettingsRuntime({ directory: null });
    const view = await runtime.load();

    expect(view.generationExtension).toEqual({
      enabled: false,
      provider: "dreamina",
      dreaminaCliPath: null,
      dreaminaProfile: DEFAULT_DREAMINA_PROFILE,
      libtvAccountBaseUrl: DEFAULT_LIBTV_ACCOUNT_BASE_URL,
      libtvCanvasBaseUrl: DEFAULT_LIBTV_CANVAS_BASE_URL,
      libtvCanvasId: null,
      libtvAllowInsecureLocalHttp: false,
      libtvCredentialsConfigured: false,
    });
    expect(runtime.generationExtension()).toEqual(view.generationExtension);
    expect(runtime.generationPlatformConfig().activePlatform).toBe("mock");
  });

  it("开启扩展并在 dreamina / libtv / mock 之间持久化切换，会话与注册表免重启立即生效", async () => {
    const dir = await makeTempDir("avw-ext-settings-switch-");
    const codec = createAesGcmSecretCodec(TEST_KEY);
    const runtime = createSettingsRuntime({ directory: dir, secretCodec: codec });
    const session = createProjectSession({ settings: runtime, env: {} });

    // 关闭态：外部创作模式
    expect(session.generationExtension.isEnabled()).toBe(false);
    expect(session.generationExtension.resolveActivePlatform()).toBeNull();
    expect(await session.generationExtension.provider.getPlatformStatus()).toMatchObject({
      mounted: false,
      available: false,
      providerId: null,
      displayName: "外部创作模式",
    });

    // 切至 mock 并开启
    const resMock = await runtime.save({
      generationExtension: {
        enabled: true,
        provider: "mock",
        dreaminaProfile: "studio-a",
      },
    });
    expect(resMock.ok).toBe(true);
    expect(session.generationExtension.isEnabled()).toBe(true);
    expect(session.generationExtension.getActiveProviderId()).toBe("mock");
    expect(session.generationExtension.resolveActivePlatform()?.platformId).toBe("mock");
    expect(await session.generationExtension.provider.getPlatformStatus()).toMatchObject({
      mounted: true,
      available: true,
      providerId: "mock",
    });

    // 切至 libtv（尚未保存凭据时 mounted=true, available=false）
    const resLibtv = await runtime.save({
      generationExtension: {
        provider: "libtv",
        libtvAllowInsecureLocalHttp: true,
        libtvAccountBaseUrl: "http://127.0.0.1:18080",
        libtvCanvasBaseUrl: "http://127.0.0.1:18081",
        libtvCanvasId: "canvas-001",
      },
    });
    expect(resLibtv.ok).toBe(true);
    expect(session.generationExtension.getActiveProviderId()).toBe("libtv");
    expect(await session.generationExtension.provider.getPlatformStatus()).toMatchObject({
      mounted: true,
      available: false,
      providerId: "libtv",
    });

    // 加密保存 LibTV 凭据后立刻就绪（available=true）
    const savedCred = await runtime.saveLibTvCredentials({
      usertoken: "ut_v6_m5_secret_token_998877",
      activeAccountId: 42,
    });
    expect(savedCred.ok).toBe(true);
    expect(await session.generationExtension.provider.getPlatformStatus()).toMatchObject({
      mounted: true,
      available: true,
      providerId: "libtv",
      canvasId: "canvas-001",
    });

    // 切至 dreamina
    const resDreamina = await runtime.save({ generationExtension: { provider: "dreamina" } });
    expect(resDreamina.ok).toBe(true);
    expect(session.generationExtension.getActiveProviderId()).toBe("dreamina");
    expect(session.generationExtension.resolveActivePlatform()?.platformId).toBe("dreamina");

    // 重启新实例回读持久化配置与加密凭据
    const reloaded = createSettingsRuntime({ directory: dir, secretCodec: codec });
    const reloadedView = await reloaded.load();
    expect(reloadedView.generationExtension).toEqual({
      enabled: true,
      provider: "dreamina",
      dreaminaCliPath: null,
      dreaminaProfile: "studio-a",
      libtvAccountBaseUrl: "http://127.0.0.1:18080",
      libtvCanvasBaseUrl: "http://127.0.0.1:18081",
      libtvCanvasId: "canvas-001",
      libtvAllowInsecureLocalHttp: true,
      libtvCredentialsConfigured: true,
    });
    expect(reloaded.generationPlatformCredential("libtv")).toEqual({
      platform: "libtv",
      credentials: { usertoken: "ut_v6_m5_secret_token_998877", activeAccountId: 42 },
      error: null,
    });

    // 关闭扩展立即回到外部创作模式
    await runtime.save({ generationExtension: { enabled: false } });
    expect(await session.generationExtension.provider.getPlatformStatus()).toMatchObject({
      mounted: false,
      available: false,
      providerId: null,
      displayName: "外部创作模式",
    });
  });

  it("LibTV 凭据加密存取：settings.json、视图与密文文件均零明文，清除后同步注销脱敏黑名单", async () => {
    const dir = await makeTempDir("avw-ext-libtv-secret-");
    const codec = createAesGcmSecretCodec(TEST_KEY);
    const runtime = createSettingsRuntime({ directory: dir, secretCodec: codec });
    const token = "ut_strictly_encrypted_secret_abc12345";
    const secretKey = "sk_libtv_hmac_secret_xyz98765";

    const saved = await runtime.saveLibTvCredentials({
      usertoken: token,
      accessKey: "ak_public_id_001",
      secretKey,
    });
    expect(saved.ok).toBe(true);
    if (!saved.ok) return;

    expect(saved.configured).toBe(true);
    expect(saved.view.generationExtension.libtvCredentialsConfigured).toBe(true);
    // 公开视图零明文
    const serializedView = JSON.stringify(saved.view);
    expect(serializedView).not.toContain(token);
    expect(serializedView).not.toContain(secretKey);

    // 保存普通设置后核验 settings.json 零明文
    await runtime.save({ generationExtension: { enabled: true, provider: "libtv" } });
    const settingsJson = await readFile(path.join(dir, SETTINGS_FILE_NAME), "utf8");
    expect(settingsJson).not.toContain(token);
    expect(settingsJson).not.toContain(secretKey);

    // 密文文件存在且不含明文
    const secretFile = path.join(dir, SECRETS_DIR_NAME, "generation-platform-libtv.bin");
    expect(existsSync(secretFile)).toBe(true);
    const encryptedBytes = await readFile(secretFile);
    expect(encryptedBytes.toString("utf8")).not.toContain(token);
    expect(encryptedBytes.toString("utf8")).not.toContain(secretKey);

    // 已登记进全局日志脱敏黑名单
    expect(redactSecrets(`error with ${token} and ${secretKey}`)).toBe("error with [凭据已隐藏] and [凭据已隐藏]");

    // 清除凭据后删除密文文件并更新标志
    const cleared = await runtime.clearLibTvCredentials();
    expect(cleared.ok).toBe(true);
    if (cleared.ok) {
      expect(cleared.configured).toBe(false);
      expect(cleared.view.generationExtension.libtvCredentialsConfigured).toBe(false);
    }
    expect(existsSync(secretFile)).toBe(false);
    expect(runtime.generationPlatformCredential("libtv").credentials).toBeNull();
    expect(redactSecrets(token)).toBe(token);
  });

  it("安全存储不可用时拒绝明文落盘 LibTV 凭据", async () => {
    const dir = await makeTempDir("avw-ext-no-codec-");
    const runtime = createSettingsRuntime({
      directory: dir,
      secretCodec: createUnavailableSecretCodec("安全存储未启用"),
    });
    const res = await runtime.saveLibTvCredentials({ usertoken: "ut_should_not_save_plaintext" });
    expect(res).toMatchObject({ ok: false, code: "secret-storage-unavailable" });
    expect(existsSync(path.join(dir, SECRETS_DIR_NAME))).toBe(false);
    expect(runtime.generationExtension().libtvCredentialsConfigured).toBe(false);
  });

  it("严格校验非法输入并兼容读取旧版 v3/v4 settings.json（保持默认关闭扩展）", async () => {
    const dir = await makeTempDir("avw-ext-compat-");

    // 旧版 v4 settings.json（无 generationExtension 字段）
    await writeFile(
      path.join(dir, SETTINGS_FILE_NAME),
      JSON.stringify({
        version: 4,
        writeMode: "direct",
        themeMode: "light",
        externalFfmpegPath: "/usr/bin/ffmpeg",
        defaultWorkspaceDir: "/tmp/ws",
        updatedAt: "2026-12-16T00:00:00.000Z",
      }),
      "utf8",
    );
    const runtime = createSettingsRuntime({ directory: dir });
    const view = await runtime.load();
    expect(view.writeMode.value).toBe("direct");
    expect(view.themeMode).toBe("light");
    expect(view.generationExtension.enabled).toBe(false);
    expect(view.generationExtension.provider).toBe("dreamina");
    expect(view.notes.join(" ")).not.toContain("回落");

    // 拒绝未知密钥字段塞进 generationExtension
    expect(
      await runtime.save({
        generationExtension: { usertoken: "leak" } as never,
      }),
    ).toMatchObject({ ok: false, code: "settings-invalid" });

    // 拒绝非法控制字符与非法 profile
    expect(
      await runtime.save({
        generationExtension: { dreaminaCliPath: "bad\npath" },
      }),
    ).toMatchObject({ ok: false, code: "settings-invalid" });
    expect(
      await runtime.save({
        generationExtension: { dreaminaProfile: "bad profile!" },
      }),
    ).toMatchObject({ ok: false, code: "settings-invalid" });

    // 未开启 libtvAllowInsecureLocalHttp 时拒绝 http://127.0.0.1
    expect(
      await runtime.save({
        generationExtension: { libtvAccountBaseUrl: "http://127.0.0.1:9999" },
      }),
    ).toMatchObject({ ok: false, code: "settings-invalid" });

    // 公网明文 http:// 始终拒绝
    expect(
      await runtime.save({
        generationExtension: {
          libtvAllowInsecureLocalHttp: true,
          libtvAccountBaseUrl: "http://example.com",
        },
      }),
    ).toMatchObject({ ok: false, code: "settings-invalid" });
  });
});
