import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { createSettingsRuntime, SETTINGS_FILE_NAME } from "../src/service/settings/store.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("Settings localeMode persistence & validation (D69)", () => {
  it("defaults localeMode to system and persists en / zh-CN / system cleanly", async () => {
    const dir = makeTempDir("cranefilm-locale-");
    const runtime = createSettingsRuntime({ directory: dir });

    expect(runtime.localeMode()).toBe("system");
    expect((await runtime.load()).localeMode).toBe("system");

    const savedEn = await runtime.save({ localeMode: "en" });
    expect(savedEn.ok).toBe(true);
    if (savedEn.ok) {
      expect(savedEn.view.localeMode).toBe("en");
    }
    expect(runtime.localeMode()).toBe("en");

    // Re-read in a fresh runtime instance
    const reloaded = createSettingsRuntime({ directory: dir });
    expect(reloaded.localeMode()).toBe("en");
    expect((await reloaded.load()).localeMode).toBe("en");

    const savedZh = await reloaded.save({ localeMode: "zh-CN" });
    expect(savedZh.ok).toBe(true);
    expect(reloaded.localeMode()).toBe("zh-CN");

    const savedSys = await reloaded.save({ localeMode: "system" });
    expect(savedSys.ok).toBe(true);
    expect(reloaded.localeMode()).toBe("system");
  });

  it("rejects invalid localeMode values without altering persisted state", async () => {
    const dir = makeTempDir("cranefilm-locale-invalid-");
    const runtime = createSettingsRuntime({ directory: dir });
    await runtime.save({ localeMode: "en" });

    const res = await runtime.save({ localeMode: "fr-FR" as never });
    expect(res).toMatchObject({ ok: false, code: "settings-invalid" });
    expect(runtime.localeMode()).toBe("en");
  });

  it("gracefully defaults localeMode to system when reading legacy settings.json without localeMode", async () => {
    const dir = makeTempDir("cranefilm-locale-legacy-");
    writeFileSync(
      path.join(dir, SETTINGS_FILE_NAME),
      JSON.stringify({ version: 5, writeMode: "direct", themeMode: "light" }, null, 2),
      "utf8",
    );

    const runtime = createSettingsRuntime({ directory: dir });
    const view = await runtime.load();
    expect(view.localeMode).toBe("system");
    expect(view.themeMode).toBe("light");
    expect(view.writeMode.value).toBe("direct");
  });
});
