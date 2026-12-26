// Stage 4 Wave B1 (S4-6) Node 环境回归测试：U-215 (Q3=1) 与 U-224 (Q1=1)。
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

import { filterRendererRollupWarning, resolveRendererManualChunk } from "../electron.vite.config.js";
import { buildMacAppMenuTemplate, MAIN_PROCESS_STRINGS } from "../electron/i18n-main.js";
import { createRuntimeLog, readRuntimeIncident, recordRuntimeIncident } from "../electron/runtime-log.js";
import { SUPPORTED_LOCALES } from "../src/shared/i18n/locales.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(HERE, "..");
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Stage 4 Wave B1 (S4-6): U-215 & U-224 Node regressions", () => {
  it("U-215: macOS menu template localizes all 6 locales with standard roles and recordRuntimeIncident persists localized message", async () => {
    for (const locale of SUPPORTED_LOCALES) {
      const strings = MAIN_PROCESS_STRINGS[locale];
      const template = buildMacAppMenuTemplate(strings);
      expect(template.map((item) => item.label)).toEqual([
        "CraneFilm",
        strings.menuEdit,
        strings.menuView,
        strings.menuWindow,
      ]);
      const editRoles = template[1]?.submenu?.map((item) => item.role).filter(Boolean);
      expect(editRoles).toEqual(["undo", "redo", "cut", "copy", "paste", "selectAll"]);
    }

    const dir = makeTempDir("p3-runtime-incident-");
    const log = createRuntimeLog(dir);
    const localizedMsg = MAIN_PROCESS_STRINGS.en.runtimeIncidentRecordedMessage;
    const written = await recordRuntimeIncident(log, "renderer-gone", new Error("boom"), true, localizedMsg);
    expect(written.message).toBe(localizedMsg);
    const readBack = await readRuntimeIncident(dir);
    expect(readBack?.message).toBe(localizedMsg);

    const electronAppSrc = readFileSync(path.join(DESKTOP_ROOT, "electron/app.ts"), "utf8");
    expect(electronAppSrc).toContain("syncApplicationMenu()");
    expect(electronAppSrc).toContain("getMainStrings().runtimeIncidentRecordedMessage");
    expect(electronAppSrc).toContain('typeof Menu?.buildFromTemplate !== "function"');
  });

  it("U-224: renderer Rollup config splits chunks cleanly, suppresses only lucide-react 'use client', and preserves U-204 CSP", () => {
    const warnSpy = vi.fn();
    filterRendererRollupWarning(
      {
        code: "MODULE_LEVEL_DIRECTIVE",
        message: 'Module level directives cause errors when bundled, "use client" in ".../lucide-react/dist/esm/context.mjs" was ignored.',
        id: "/repo/node_modules/lucide-react/dist/esm/context.mjs",
      },
      warnSpy,
    );
    expect(warnSpy).not.toHaveBeenCalled();

    // Unrelated warnings MUST still pass through to warn()
    filterRendererRollupWarning(
      {
        code: "MODULE_LEVEL_DIRECTIVE",
        message: 'Module level directives cause errors when bundled, "use client" in ".../other-pkg/index.js" was ignored.',
        id: "/repo/node_modules/other-pkg/index.js",
      },
      warnSpy,
    );
    filterRendererRollupWarning({ code: "CIRCULAR_DEPENDENCY", message: "Circular dependency" }, warnSpy);
    expect(warnSpy).toHaveBeenCalledTimes(2);

    expect(resolveRendererManualChunk("/repo/apps/desktop/src/shared/i18n/catalogs/en.json")).toBe("i18n-data");
    expect(resolveRendererManualChunk("/repo/apps/desktop/src/shared/i18n/patterns-data.json")).toBe("i18n-data");
    expect(resolveRendererManualChunk("/repo/node_modules/react-dom/client.js")).toBe("vendor-react");
    expect(resolveRendererManualChunk("/repo/node_modules/lucide-react/dist/esm/icons/home.js")).toBe("vendor-icons");
    expect(resolveRendererManualChunk("/repo/node_modules/react-markdown/index.js")).toBe("vendor-markdown");
    expect(resolveRendererManualChunk("/repo/node_modules/zod/index.js")).toBe("vendor-zod");
    expect(resolveRendererManualChunk("/repo/apps/desktop/src/ui/design/tokens.css")).toBeUndefined();

    const viteCfgSrc = readFileSync(path.join(DESKTOP_ROOT, "electron.vite.config.ts"), "utf8");
    expect(viteCfgSrc).toContain("base-uri 'none'");
    expect(viteCfgSrc).toContain("form-action 'none'");
    expect(viteCfgSrc).toContain("manualChunks: resolveRendererManualChunk");

    const appSrc = readFileSync(path.join(DESKTOP_ROOT, "src/ui/app.tsx"), "utf8");
    expect(appSrc).toContain('import { OpenProjectPage } from "./pages/open-project-page.js";');
    expect(appSrc).toContain("const SequencePage = lazy(");
    expect(appSrc).toContain("clearReadingPositions()");
  });
});
