// Stage 4 Wave A3 (S4-3) regression tests for U-204, U-205, U-207.
import { spawnSync } from "node:child_process";
import type { EventEmitter } from "node:events";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm, symlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, describe, expect, it, vi } from "vitest";
import { createProject } from "cranefilm/lib/init";

import { tightenCspContent } from "../electron.vite.config.js";
import { atomicWriteFile, buildAtomicTempFileName } from "../src/service/project/atomic-write.js";
import { createProjectSession } from "../src/service/project/session.js";
import {
  applySettingRename,
  clearSettingRenamePreviewCache,
  createStep2SettingEntry,
  previewSettingRename,
  SETTING_RENAME_PREVIEW_TTL_MS,
  SettingRenameError,
} from "../src/service/project/setting-rename.js";

const desktopRoot = fileURLToPath(new URL("../", import.meta.url));
const electronMockState = vi.hoisted(() => ({
  logsDir: "",
  isPackaged: false,
}));

vi.mock("electron", () => ({
  app: {
    get isPackaged() {
      return electronMockState.isPackaged;
    },
    getVersion: () => "test",
    getPath: () => electronMockState.logsDir || os.tmpdir(),
    getAppPath: () => process.cwd(),
    whenReady: () => new Promise<void>(() => {}),
    commandLine: { hasSwitch: () => false, appendSwitch: () => {} },
    on: () => {},
    requestSingleInstanceLock: () => true,
    quit: () => {},
    exit: () => {},
  },
  BrowserWindow: class {
    static getAllWindows() {
      return [];
    }
  },
  crashReporter: { start: () => {} },
  dialog: { showMessageBox: vi.fn(), showOpenDialog: vi.fn(), showErrorBox: vi.fn() },
  ipcMain: { handle: vi.fn() },
  nativeTheme: { shouldUseDarkColors: true, themeSource: "dark" },
  net: { fetch: vi.fn() },
  powerMonitor: { on: vi.fn() },
  protocol: { registerSchemesAsPrivileged: vi.fn(), handle: vi.fn() },
  safeStorage: {},
  shell: { openPath: vi.fn(), openExternal: vi.fn() },
}));

vi.mock("../electron/bridge.js", () => ({
  startShellBridge: vi.fn(),
}));

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterAll(async () => {
  clearSettingRenamePreviewCache();
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })));
});

async function importElectronAppModule(): Promise<typeof import("../electron/app.js")> {
  electronMockState.logsDir = await makeTempDir("avw-p3-electron-logs-");
  const events = ["uncaughtException", "unhandledRejection"] as const;
  const before = events.map((event) => (process as EventEmitter).listeners(event));
  try {
    return await import("../electron/app.js");
  } finally {
    for (const [index, event] of events.entries()) {
      for (const listener of (process as EventEmitter).listeners(event)) {
        if (!before[index]?.includes(listener)) {
          process.removeListener(event, listener as (...args: unknown[]) => void);
        }
      }
    }
  }
}

describe("U-204: CSP hardening (base-uri, form-action, IPv6 dev-origin strip, and onHeadersReceived)", () => {
  it("HTML entry pages declare base-uri 'none', form-action 'none', frame-src 'none', and object-src 'none'", async () => {
    const uiHtml = await readFile(path.join(desktopRoot, "src", "ui", "index.html"), "utf8");
    const debugHtml = await readFile(path.join(desktopRoot, "src", "renderer", "index.html"), "utf8");

    for (const html of [uiHtml, debugHtml]) {
      expect(html).toContain("frame-src 'none'");
      expect(html).toContain("object-src 'none'");
      expect(html).toContain("base-uri 'none'");
      expect(html).toContain("form-action 'none'");
    }
  });

  it("tightenCspContent strips IPv4/localhost/IPv6 [::1] dev origins (wildcard & explicit ports) and injects missing directives once", () => {
    const raw =
      "default-src 'self'; connect-src 'self' ws://127.0.0.1:* http://localhost:5173 ws://[::1]:* http://[::1]:5173";
    const tightened = tightenCspContent(raw);

    expect(tightened).toContain("connect-src 'self'");
    expect(tightened).not.toContain("127.0.0.1");
    expect(tightened).not.toContain("localhost");
    expect(tightened).not.toContain("[::1]");
    expect(tightened).toContain("frame-src 'none'");
    expect(tightened).toContain("object-src 'none'");
    expect(tightened).toContain("base-uri 'none'");
    expect(tightened).toContain("form-action 'none'");

    // Idempotent: existing directives are not duplicated.
    const tightenedTwice = tightenCspContent(tightened);
    expect(tightenedTwice).toBe(tightened);
  });

  it("buildResponseHeaderCsp and hardenSessionPermissions inject document-only response-header CSP with frame-ancestors 'none'", async () => {
    const appMod = await importElectronAppModule();

    const prodHeader = appMod.buildResponseHeaderCsp(false);
    expect(prodHeader).toContain("frame-ancestors 'none'");
    expect(prodHeader).toContain("base-uri 'none'");
    expect(prodHeader).toContain("form-action 'none'");
    expect(prodHeader).toContain("frame-src 'none'");
    expect(prodHeader).toContain("object-src 'none'");
    expect(prodHeader).toContain("connect-src 'self'");
    expect(prodHeader).not.toContain("127.0.0.1");
    expect(prodHeader).not.toContain("localhost");
    expect(prodHeader).not.toContain("[::1]");

    const devHeader = appMod.buildResponseHeaderCsp(true);
    expect(devHeader).toContain("frame-ancestors 'none'");
    expect(devHeader).toContain("ws://127.0.0.1:*");
    expect(devHeader).toContain("ws://[::1]:*");
    expect(devHeader).toContain("http://[::1]:*");

    type HeaderListener = (
      details: { resourceType: string; responseHeaders?: Record<string, string[]> },
      cb: (resp: { responseHeaders?: Record<string, string | string[]> }) => void,
    ) => void;

    let registeredListener: HeaderListener | null = null;
    const fakeSession = {
      setPermissionRequestHandler: vi.fn(),
      setPermissionCheckHandler: vi.fn(),
      setDevicePermissionHandler: vi.fn(),
      webRequest: {
        onHeadersReceived: vi.fn((listener: HeaderListener) => {
          registeredListener = listener;
        }),
      },
    };

    appMod.hardenSessionPermissions(fakeSession as never, undefined, { allowDevLoopback: false });
    expect(registeredListener).not.toBeNull();

    // mainFrame receives tightened CSP header and deduplicates lowercase content-security-policy.
    const mainResp = vi.fn();
    registeredListener!(
      {
        resourceType: "mainFrame",
        responseHeaders: {
          "content-security-policy": ["default-src *"],
          "X-Custom": ["keep-me"],
        },
      },
      mainResp,
    );
    expect(mainResp).toHaveBeenCalledTimes(1);
    const mainHeaders = mainResp.mock.calls[0]?.[0]?.responseHeaders as Record<string, string[]>;
    expect(mainHeaders["content-security-policy"]).toBeUndefined();
    expect(mainHeaders["X-Custom"]).toEqual(["keep-me"]);
    expect(mainHeaders["Content-Security-Policy"]).toEqual([prodHeader]);

    // Non-document subresources (e.g., avw-media images/media) pass through unmodified.
    const mediaResp = vi.fn();
    const origMediaHeaders = { "Content-Type": ["image/png"] };
    registeredListener!({ resourceType: "image", responseHeaders: origMediaHeaders }, mediaResp);
    expect(mediaResp).toHaveBeenCalledWith({ responseHeaders: origMediaHeaders });

    // Sessions without webRequest (unit-test mocks) do not throw.
    const minimalSession = {
      setPermissionRequestHandler: vi.fn(),
      setPermissionCheckHandler: vi.fn(),
      setDevicePermissionHandler: vi.fn(),
    };
    expect(() => appMod.hardenSessionPermissions(minimalSession as never)).not.toThrow();
  });
});

describe("U-205: install-electron.mjs (--prod / skip-download / offline=1) & dev-exit-guard.mjs (inherited env)", () => {
  const installScriptSource = path.join(desktopRoot, "scripts", "install-electron.mjs");
  const devGuardPath = path.join(desktopRoot, "scripts", "dev-exit-guard.mjs");

  it("install-electron.mjs exits 0 on ELECTRON_SKIP_BINARY_DOWNLOAD=1/true and on missing electron (--prod)", () => {
    const sandbox = mkdtempSync(path.join(os.tmpdir(), "avw-p3-install-"));
    try {
      mkdirSync(path.join(sandbox, "scripts"), { recursive: true });
      const copiedInstaller = path.join(sandbox, "scripts", "install-electron.mjs");
      copyFileSync(installScriptSource, copiedInstaller);

      // Strip pnpm-injected NODE_PATH (case-insensitively on Windows) so the isolated sandbox
      // never resolves the workspace's real electron package.
      const cleanEnv: NodeJS.ProcessEnv = {};
      for (const [key, value] of Object.entries(process.env)) {
        if (key.toLowerCase() === "node_path") continue;
        cleanEnv[key] = value;
      }

      // 1. Missing node_modules/electron (--prod / --omit=dev): graceful exit 0.
      const prodRes = spawnSync(process.execPath, [copiedInstaller], {
        cwd: sandbox,
        env: { ...cleanEnv, ELECTRON_SKIP_BINARY_DOWNLOAD: "", npm_config_offline: "" },
        encoding: "utf8",
      });
      expect(prodRes.error).toBeUndefined();
      expect(prodRes.status).toBe(0);
      expect(prodRes.stderr).toContain("skipping Electron binary install");

      // Create a failing stub electron/install.js to confirm skip flag bypasses it completely.
      const electronDir = path.join(sandbox, "node_modules", "electron");
      mkdirSync(electronDir, { recursive: true });
      writeFileSync(path.join(electronDir, "package.json"), "{}");
      writeFileSync(
        path.join(electronDir, "install.js"),
        'throw new Error("install.js should not have executed");\n',
      );

      for (const flagValue of ["1", "true", " TRUE "]) {
        const skipRes = spawnSync(process.execPath, [copiedInstaller], {
          cwd: sandbox,
          env: { ...cleanEnv, ELECTRON_SKIP_BINARY_DOWNLOAD: flagValue },
          encoding: "utf8",
        });
        expect(skipRes.error).toBeUndefined();
        expect(skipRes.status).toBe(0);
        expect(skipRes.stderr).not.toContain("install.js should not have executed");
      }

      // Genuine errors thrown inside electron/install.js MUST still fail non-zero.
      const failRes = spawnSync(process.execPath, [copiedInstaller], {
        cwd: sandbox,
        env: { ...cleanEnv, ELECTRON_SKIP_BINARY_DOWNLOAD: "0", npm_config_offline: "" },
        encoding: "utf8",
      });
      expect(failRes.error).toBeUndefined();
      expect(failRes.status).not.toBe(0);
      expect(failRes.stderr).toContain("install.js should not have executed");

      // Numeric npm_config_offline=1 blocks download identically to "true".
      writeFileSync(
        path.join(electronDir, "install.js"),
        'fetch("https://invalid.example").catch((e) => { console.error(e.message); process.exitCode = 1; });\n',
      );
      const offlineOneRes = spawnSync(process.execPath, [copiedInstaller], {
        cwd: sandbox,
        env: { ...cleanEnv, ELECTRON_SKIP_BINARY_DOWNLOAD: "", npm_config_offline: "1" },
        encoding: "utf8",
      });
      expect(offlineOneRes.error).toBeUndefined();
      expect(offlineOneRes.status).toBe(1);
      expect(offlineOneRes.stderr).toContain("Electron 二进制缓存不可用");
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  });

  it("dev-exit-guard.mjs clears inherited ELECTRON_RENDERER_URL so failed dev builds still exit 1", () => {
    const devGuardUrl = pathToFileURL(devGuardPath).href;
    // 1. Inherited ELECTRON_RENDERER_URL must NOT bypass the beforeExit failure guard.
    const bypassAttempt = spawnSync(
      process.execPath,
      ["--import", devGuardUrl, "-e", "/* simulates electron-vite failing before setting ELECTRON_RENDERER_URL */"],
      {
        env: { ...process.env, ELECTRON_RENDERER_URL: "http://127.0.0.1:9999" },
        encoding: "utf8",
      },
    );
    expect(bypassAttempt.error).toBeUndefined();
    expect(bypassAttempt.status).toBe(1);

    // 2. When electron-vite itself sets ELECTRON_RENDERER_URL during the run, exit remains 0.
    const healthyRun = spawnSync(
      process.execPath,
      ["--import", devGuardUrl, "-e", 'process.env.ELECTRON_RENDERER_URL = "http://127.0.0.1:5173";'],
      {
        env: { ...process.env, ELECTRON_RENDERER_URL: "http://127.0.0.1:9999" },
        encoding: "utf8",
      },
    );
    expect(healthyRun.error).toBeUndefined();
    expect(healthyRun.status).toBe(0);
  });
});

describe("U-207: setting-rename previewCache TTL and project-scoped session switch/close cleanup", () => {
  async function seedProjectWithCharacter(parentDir: string, projectName: string, charName: string): Promise<{
    projectRoot: string;
    entityId: string;
  }> {
    await createProject({
      targetRoot: parentDir,
      projectName,
      pack: "official-ai-video",
      ide: "codex",
      imagePlatform: "openai",
      videoPlatform: "seedance",
    });
    const projectRoot = path.join(parentDir, projectName);
    const created = await createStep2SettingEntry(projectRoot, {
      category: "character",
      name: charName,
      overview: "测试角色概述",
    });
    return { projectRoot, entityId: created.entity.entityId };
  }

  async function expectPreviewExpired(promise: Promise<unknown>): Promise<void> {
    let caught: unknown;
    try {
      await promise;
    } catch (error: unknown) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(SettingRenameError);
    expect((caught as SettingRenameError).code).toBe("preview-expired");
  }

  it("expires cached rename previews after SETTING_RENAME_PREVIEW_TTL_MS", async () => {
    const sandbox = await makeTempDir("avw-p3-rename-ttl-");
    const { projectRoot, entityId } = await seedProjectWithCharacter(sandbox, "TTL测试项目", "林甲");

    const baseNow = Date.now();
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(baseNow);
    try {
      const preview = await previewSettingRename(projectRoot, { entityId, newName: "林乙" });
      nowSpy.mockReturnValue(baseNow + SETTING_RENAME_PREVIEW_TTL_MS);

      await expectPreviewExpired(
        applySettingRename(projectRoot, {
          previewId: preview.previewId,
          expectedFingerprints: Object.fromEntries(preview.files.map((file) => [file.relPath, file.beforeSha256])),
        }),
      );
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("session.close() evicts only the closed project's previews without disturbing another session's project", async () => {
    const sandbox = await makeTempDir("avw-p3-rename-close-");
    const projA = await seedProjectWithCharacter(sandbox, "项目甲", "沈甲");
    const projB = await seedProjectWithCharacter(sandbox, "项目乙", "周甲");

    const sessionA = createProjectSession();
    const sessionB = createProjectSession();
    try {
      expect((await sessionA.openProject(projA.projectRoot)).ok).toBe(true);
      expect((await sessionB.openProject(projB.projectRoot)).ok).toBe(true);

      const previewA = await previewSettingRename(projA.projectRoot, { entityId: projA.entityId, newName: "沈乙" });
      const previewB = await previewSettingRename(projB.projectRoot, { entityId: projB.entityId, newName: "周乙" });

      await sessionA.close();

      // Project A's cached preview is evicted on sessionA.close().
      await expectPreviewExpired(
        applySettingRename(projA.projectRoot, {
          previewId: previewA.previewId,
          expectedFingerprints: Object.fromEntries(previewA.files.map((file) => [file.relPath, file.beforeSha256])),
        }),
      );

      // Project B's cached preview remains intact and applies cleanly.
      const appliedB = await applySettingRename(projB.projectRoot, {
        previewId: previewB.previewId,
        expectedFingerprints: Object.fromEntries(previewB.files.map((file) => [file.relPath, file.beforeSha256])),
      });
      expect(appliedB.newName).toBe("周乙");
    } finally {
      await sessionA.close().catch(() => undefined);
      await sessionB.close().catch(() => undefined);
    }
  });

  it("session.openProject() evicts the previous project's previews on switch (including symlink/junction roots)", async () => {
    const sandbox = await makeTempDir("avw-p3-rename-switch-");
    const projA = await seedProjectWithCharacter(sandbox, "切换源项目", "顾甲");
    const projB = await seedProjectWithCharacter(sandbox, "切换目标项目", "许甲");

    const linkA = path.join(sandbox, "linked-proj-a");
    await symlink(projA.projectRoot, linkA, process.platform === "win32" ? "junction" : "dir");

    const session = createProjectSession();
    try {
      expect((await session.openProject(linkA)).ok).toBe(true);
      const previewA = await previewSettingRename(projA.projectRoot, { entityId: projA.entityId, newName: "顾乙" });

      // Switching to Project B must evict Project A's preview even when Project A was opened via symlink/junction.
      expect((await session.openProject(projB.projectRoot)).ok).toBe(true);

      await expectPreviewExpired(
        applySettingRename(projA.projectRoot, {
          previewId: previewA.previewId,
          expectedFingerprints: Object.fromEntries(previewA.files.map((file) => [file.relPath, file.beforeSha256])),
        }),
      );
    } finally {
      await session.close().catch(() => undefined);
    }
  });
});

describe("Cross-OS atomic temp filename length guard (Linux NAME_MAX 255B)", () => {
  it("caps long CJK temp filenames at <= 185 UTF-8 bytes and writes 65-CJK-char targets cleanly", async () => {
    const tempName = buildAtomicTempFileName(`${"长".repeat(65)}_三视图_v001_c01.png`);
    expect(tempName.startsWith(".")).toBe(true);
    expect(tempName.endsWith(".tmp")).toBe(true);
    expect(tempName).not.toContain("\uFFFD");
    expect(Buffer.byteLength(tempName, "utf8")).toBeLessThanOrEqual(185);

    const sandbox = await makeTempDir("avw-cross-os-atomic-");
    const targetName = `${"长".repeat(65)}.md`;
    const targetPath = path.join(sandbox, targetName);
    await atomicWriteFile(targetPath, "cross-os-ok", { allowedRoot: sandbox });

    expect(await readFile(targetPath, "utf8")).toBe("cross-os-ok");
    expect(await readdir(sandbox)).toEqual([targetName]);
  });
});
