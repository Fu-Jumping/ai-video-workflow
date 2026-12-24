// V6 精简设置存储测试：默认值、保存/恢复、损坏恢复、旧版设置容错迁移、优先级、写盘失败与不落项目目录。
import { afterEach, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createSettingsRuntime, resolveSettingsDirectory, SETTINGS_FILE_NAME } from "../src/service/settings/store.js";
import { SETTINGS_DIR_ENV_VAR } from "../src/service/settings/types.js";

const roots: string[] = [];
async function temporary(): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), "avw-settings-"));
  roots.push(directory);
  return directory;
}
afterEach(async () => {
  await Promise.all(roots.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

function runtimeAt(directory: string | null, env: NodeJS.ProcessEnv = {}) {
  return createSettingsRuntime({ directory, env, now: () => 1_700_000_000_000 });
}

describe("本机设置存储", () => {
  it("内存模式：默认审批档、dark 主题、空 FFmpeg 与默认工作区，明确标注不落盘", async () => {
    const runtime = runtimeAt(null);
    const view = await runtime.load();
    expect(view.writeMode).toMatchObject({ value: "approval", source: "default" });
    expect(view.themeMode).toBe("dark");
    expect(view.externalFfmpegPath).toBeNull();
    expect(view.defaultWorkspaceDir).toBeNull();
    expect(view.storage.persistent).toBe(false);
    expect(view.notes.join(" ")).toContain("未落盘");
  });

  it("落盘后保存与回读一致，且不把设置写进任何项目目录", async () => {
    const directory = await temporary();
    const runtime = runtimeAt(directory);
    const saved = await runtime.save({
      writeMode: "direct",
      themeMode: "light",
      externalFfmpegPath: "/usr/bin/ffmpeg",
      defaultWorkspaceDir: "/tmp/avw-ws",
    });
    expect(saved.ok).toBe(true);
    const reopened = runtimeAt(directory);
    const view = await reopened.load();
    expect(view.writeMode.value).toBe("direct");
    expect(view.writeMode.source).toBe("settings");
    expect(view.themeMode).toBe("light");
    expect(view.externalFfmpegPath).toBe("/usr/bin/ffmpeg");
    expect(view.defaultWorkspaceDir).toBe("/tmp/avw-ws");
    expect(view.storage).toEqual({ persistent: true });
    // 哨兵：设置视图（会经 HTTP/桥接下发）不得携带设置目录绝对路径。
    expect(JSON.stringify(view)).not.toContain(directory);
    expect(view.savedAt).not.toBeNull();
    // 文件落在指定目录，目录内只有设置文件（没有 .tmp 残留）。
    const files = await readdir(directory);
    expect(files).toEqual([SETTINGS_FILE_NAME]);
    const raw = await readFile(path.join(directory, SETTINGS_FILE_NAME), "utf8");
    expect(raw).not.toMatch(/apiKey/iu);
  });

  it("损坏或非法设置文件回落到默认值并阻断静默覆盖，确认重置后先备份再写入", async () => {
    const directory = await temporary();
    await writeFile(path.join(directory, SETTINGS_FILE_NAME), "{ not json", "utf8");
    const runtime = runtimeAt(directory);
    const view = await runtime.load();
    expect(view.themeMode).toBe("dark");
    expect(view.notes.join(" ")).toContain("回落");
    // 默认保存必须阻断，原损坏文件不得被静默覆写
    const blocked = await runtime.save({ themeMode: "system" });
    expect(blocked).toMatchObject({ ok: false, code: "settings-corrupt" });
    expect(await readFile(path.join(directory, SETTINGS_FILE_NAME), "utf8")).toBe("{ not json");

    // 显式确认重置后：先原子备份 .corrupt-<timestamp>.bak，再落盘新配置
    const saved = await runtime.save({ themeMode: "system", resetCorrupt: true } as never);
    expect(saved.ok).toBe(true);
    const files = await readdir(directory);
    const backup = files.find((name) => name.startsWith(`${SETTINGS_FILE_NAME}.corrupt-`) && name.endsWith(".bak"));
    expect(backup).toBeDefined();
    expect(await readFile(path.join(directory, backup!), "utf8")).toBe("{ not json");

    const reread = await runtimeAt(directory).load();
    expect(reread.themeMode).toBe("system");
    expect(reread.notes.join(" ")).not.toContain("回落");
  });

  it("非法值被拒绝且不改变已保存内容", async () => {
    const directory = await temporary();
    const runtime = runtimeAt(directory);
    expect(await runtime.save({ writeMode: "auto" as never })).toMatchObject({ ok: false, code: "settings-invalid" });
    expect(await runtime.save({ themeMode: "neon" as never })).toMatchObject({ ok: false, code: "settings-invalid" });
    expect(await runtime.save({ defaultWorkspaceDir: "bad\u0000dir" })).toMatchObject({ ok: false, code: "settings-invalid" });
    expect(await runtime.save({ externalFfmpegPath: "x".repeat(501) })).toMatchObject({ ok: false, code: "settings-invalid" });
    const view = await runtime.load();
    expect(view.writeMode.value).toBe("approval");
    expect(view.themeMode).toBe("dark");
  });

  it("设置优先于环境变量，未保存的字段沿用环境变量", async () => {
    const directory = await temporary();
    const env: NodeJS.ProcessEnv = { AVW_DESKTOP_WRITE_MODE: "direct" };
    const runtime = runtimeAt(directory, env);
    const before = await runtime.load();
    expect(before.writeMode).toMatchObject({ value: "direct", source: "env" });
    await runtime.save({ writeMode: "approval" });
    const after = await runtime.load();
    expect(after.writeMode).toMatchObject({ value: "approval", source: "settings" });
    expect(after.notes.join(" ")).toContain("AVW_DESKTOP_WRITE_MODE");
    expect(after.notes.join(" ")).toContain("优先");
  });

  it("旧版含冗余 AI/LibTV 字段的 settings.json 读盘容错并保留有效字段", async () => {
    const directory = await temporary();
    await writeFile(
      path.join(directory, SETTINGS_FILE_NAME),
      JSON.stringify({
        version: 3,
        writeMode: "readonly",
        themeMode: "system",
        externalFfmpegPath: "/opt/bin/ffmpeg",
        ai: { provider: "deepseek", model: "deepseek-chat" },
        generationConcurrency: 6,
        generationPlatform: { activePlatform: "libtv" },
      }),
      "utf8",
    );
    const runtime = runtimeAt(directory);
    const view = await runtime.load();
    expect(view.writeMode.value).toBe("readonly");
    expect(view.themeMode).toBe("system");
    expect(view.externalFfmpegPath).toBe("/opt/bin/ffmpeg");
    expect(view.notes.join(" ")).not.toContain("回落");
  });
});

describe("设置目录解析", () => {
  it("环境变量覆盖优先，其次按平台缺省", () => {
    const override = path.resolve("/custom/settings");
    expect(resolveSettingsDirectory({ [SETTINGS_DIR_ENV_VAR]: "/custom/settings" }, "win32")).toBe(override);
    expect(resolveSettingsDirectory({ APPDATA: "C:\\Users\\u\\AppData\\Roaming" }, "win32")).toBe(
      path.join("C:\\Users\\u\\AppData\\Roaming", "cranefilm-desktop", "settings"),
    );
    expect(resolveSettingsDirectory({ HOME: "/home/u" }, "darwin")).toBe(path.join("/home/u", "Library", "Application Support", "cranefilm-desktop", "settings"));
    expect(resolveSettingsDirectory({ HOME: "/home/u", XDG_CONFIG_HOME: "/home/u/.config" }, "linux")).toBe(
      path.join("/home/u/.config", "cranefilm-desktop", "settings"),
    );
    expect(resolveSettingsDirectory({}, "linux")).toBeNull();
  });
});

describe("落盘失败与内存模式", () => {
  it("设置文件无法写入时结构化失败，不谎报保存成功", async () => {
    const directory = await temporary();
    // 把 settings.json 变成一个目录：原子 rename 目标不可写。
    await mkdir(path.join(directory, SETTINGS_FILE_NAME));
    const runtime = runtimeAt(directory);
    const result = await runtime.save({ themeMode: "light" });
    expect(result).toMatchObject({ ok: false, code: "settings-save-failed" });
    if (!result.ok) expect(result.message).toContain("权限");
    // 失败不改变内存里的已保存值（仍是默认）。
    expect((await runtime.load()).themeMode).toBe("dark");
  });
});
