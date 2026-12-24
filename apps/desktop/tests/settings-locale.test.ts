import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { createSettingsRuntime, SETTINGS_FILE_NAME } from "../src/service/settings/store.js";
import type { LocaleMode } from "../src/service/settings/types.js";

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

describe("Settings localeMode persistence & validation (6-language i18n)", () => {
  it("defaults localeMode to system and persists system / zh-CN / zh-TW / en / ja / fr / es cleanly", async () => {
    const dir = makeTempDir("cranefilm-locale-");
    const runtime = createSettingsRuntime({ directory: dir });

    expect(runtime.localeMode()).toBe("system");
    expect((await runtime.load()).localeMode).toBe("system");

    const modes: LocaleMode[] = ["zh-TW", "en", "ja", "fr", "es", "zh-CN", "system"];
    for (const mode of modes) {
      const saved = await runtime.save({ localeMode: mode });
      expect(saved.ok).toBe(true);
      if (saved.ok) {
        expect(saved.view.localeMode).toBe(mode);
      }
      expect(runtime.localeMode()).toBe(mode);

      // Re-read in a fresh runtime instance to verify on-disk persistence
      const reloaded = createSettingsRuntime({ directory: dir });
      expect(reloaded.localeMode()).toBe(mode);
      expect((await reloaded.load()).localeMode).toBe(mode);
    }
  });

  it("rejects invalid localeMode values without altering persisted state", async () => {
    const dir = makeTempDir("cranefilm-locale-invalid-");
    const runtime = createSettingsRuntime({ directory: dir });
    await runtime.save({ localeMode: "ja" });

    for (const bad of ["fr-FR", "de", "ko", "", 123]) {
      const res = await runtime.save({ localeMode: bad as never });
      expect(res).toMatchObject({ ok: false, code: "settings-invalid" });
      expect(runtime.localeMode()).toBe("ja");
    }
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
