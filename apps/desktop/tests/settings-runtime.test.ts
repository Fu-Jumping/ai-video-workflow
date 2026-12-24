// V6 精简设置运行时直测 —— 优先级、默认值、目录解析与内存模式：
// 1. 设置页保存值优先于环境变量（写入档位）；
// 2. 未保存时环境变量照旧生效（写入档位来源如实标 env）；
// 3. resolveSettingsDirectory 的平台/环境变量分支；
// 4. 内存模式 persistent=false（不落盘，也不读写真实用户数据目录）；
// 5. externalFfmpegPath 与 defaultWorkspaceDir 持久化与清空。
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import { createProjectSession } from "../src/service/project/session.js";
import { createSettingsRuntime, resolveSettingsDirectory } from "../src/service/settings/store.js";
import { SETTINGS_DIR_ENV_VAR, type SettingsRuntime } from "../src/service/settings/types.js";

const temporaryRoots: string[] = [];
afterAll(async () => {
  await Promise.all(temporaryRoots.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), "avw-settings-runtime-"));
  temporaryRoots.push(directory);
  return directory;
}

function runtimeAt(directory: string | null, env: NodeJS.ProcessEnv = {}): SettingsRuntime {
  return createSettingsRuntime({
    directory,
    env,
    now: () => 1_700_000_000_000,
  });
}

describe("设置优先于环境变量", () => {
  it("已保存写入档位接管环境变量，未保存时环境变量生效", async () => {
    const directory = await temporaryDirectory();
    const runtime = runtimeAt(directory, { AVW_DESKTOP_WRITE_MODE: "direct" });
    expect(runtime.writeMode()).toBe("direct");
    expect(runtime.writeModeInfo()).toMatchObject({ value: "direct", source: "env", envValue: "direct" });

    await runtime.save({ writeMode: "approval" });
    expect(runtime.writeMode()).toBe("approval");
    // 来源标 settings，同时如实带回环境变量原值供界面说明。
    expect(runtime.writeModeInfo()).toMatchObject({ value: "approval", source: "settings", envVar: "AVW_DESKTOP_WRITE_MODE", envValue: "direct" });

    await runtime.save({ writeMode: "direct" });
    expect(runtime.writeMode()).toBe("direct");
    expect(runtime.writeModeInfo().source).toBe("settings");
  });

  it("未保存任何设置时保持缺省：审批档（来源标 default）+ dark + 空路径", async () => {
    const runtime = runtimeAt(null);
    expect(runtime.writeMode()).toBe("approval");
    expect(runtime.writeModeInfo()).toMatchObject({ source: "default" });
    expect(runtime.themeMode()).toBe("dark");
    expect(runtime.externalFfmpegPath()).toBeNull();
    expect(runtime.defaultWorkspaceDir()).toBeNull();
    expect(runtime.generationConcurrency()).toBe(2);
  });

  it("externalFfmpegPath 与 defaultWorkspaceDir 可保存、读取并置空", async () => {
    const directory = await temporaryDirectory();
    const runtime = runtimeAt(directory);
    const saved = await runtime.save({
      externalFfmpegPath: "/opt/ffmpeg/bin/ffmpeg",
      defaultWorkspaceDir: "/tmp/workspaces",
      themeMode: "system",
    });
    expect(saved.ok).toBe(true);
    expect(runtime.externalFfmpegPath()).toBe("/opt/ffmpeg/bin/ffmpeg");
    expect(runtime.defaultWorkspaceDir()).toBe("/tmp/workspaces");
    expect(runtime.themeMode()).toBe("system");

    const reloaded = runtimeAt(directory);
    expect(reloaded.externalFfmpegPath()).toBe("/opt/ffmpeg/bin/ffmpeg");
    expect(reloaded.defaultWorkspaceDir()).toBe("/tmp/workspaces");
    expect(reloaded.themeMode()).toBe("system");

    await reloaded.save({ externalFfmpegPath: null, defaultWorkspaceDir: null });
    expect(reloaded.externalFfmpegPath()).toBeNull();
    expect(reloaded.defaultWorkspaceDir()).toBeNull();
  });
});

describe("会话缺省装配", () => {
  it("不注入设置时建内存运行时（不落盘）：绝不默认读写真实应用数据目录", () => {
    const session = createProjectSession({ env: {} });
    expect(session.settings.persistent).toBe(false);
    expect(session.settings.directory).toBe("");
    // 档位与来源走同一份设置：未保存、无环境变量 → 缺省审批档。
    expect(session.writeMode).toBe("approval");
    expect(session.writeModeInfo).toMatchObject({ mode: "approval", source: "default", envVar: "AVW_DESKTOP_WRITE_MODE" });
  });

  it("注入磁盘运行时后，设置页保存值立即改变会话档位（不需要重启）", async () => {
    const directory = await temporaryDirectory();
    const session = createProjectSession({ env: {}, settings: runtimeAt(directory) });
    expect(session.writeMode).toBe("approval");
    await session.settings.save({ writeMode: "direct" });
    expect(session.writeMode).toBe("direct");
    expect(session.writeModeInfo).toMatchObject({ mode: "direct", source: "settings" });
  });
});

describe("设置目录解析", () => {
  it("环境变量覆盖优先，其次按平台缺省，都解析不了返回 null", () => {
    expect(resolveSettingsDirectory({ [SETTINGS_DIR_ENV_VAR]: "/custom/settings" }, "win32")).toBe(path.resolve("/custom/settings"));
    expect(resolveSettingsDirectory({ APPDATA: "C:\\Users\\u\\AppData\\Roaming" }, "win32")).toBe(
      path.join("C:\\Users\\u\\AppData\\Roaming", "cranefilm-desktop", "settings"),
    );
    expect(resolveSettingsDirectory({ HOME: "/home/u" }, "darwin")).toBe(
      path.join("/home/u", "Library", "Application Support", "cranefilm-desktop", "settings"),
    );
    expect(resolveSettingsDirectory({ HOME: "/home/u", XDG_CONFIG_HOME: "/home/u/.config" }, "linux")).toBe(
      path.join("/home/u/.config", "cranefilm-desktop", "settings"),
    );
    expect(resolveSettingsDirectory({ HOME: "/home/u" }, "linux")).toBe(path.join("/home/u/.config", "cranefilm-desktop", "settings"));
    expect(resolveSettingsDirectory({}, "linux")).toBeNull();
    // 空白覆盖值视为未设置（回落平台缺省），不把空串当成目录。
    expect(resolveSettingsDirectory({ [SETTINGS_DIR_ENV_VAR]: "   ", APPDATA: "C:\\Users\\u\\AppData\\Roaming" }, "win32")).toBe(
      path.join("C:\\Users\\u\\AppData\\Roaming", "cranefilm-desktop", "settings"),
    );
  });

  it("显式 null 是内存模式：目录为空、persistent=false、视图如实标注未落盘", async () => {
    const memory = runtimeAt(null);
    expect(memory.directory).toBe("");
    expect(memory.persistent).toBe(false);
    const view = await memory.load();
    expect(view.storage).toEqual({ persistent: false });
    expect(view.notes.join(" ")).toContain("未落盘");
  });
});
