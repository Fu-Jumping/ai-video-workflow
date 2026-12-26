// Stage 3 Wave C1 (S3-6) regression tests for U-140, U-141, U-144.
import { execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

import { auditReleaseDirectory } from "../electron/packaging-audit.js";

const desktopRoot = fileURLToPath(new URL("../", import.meta.url));
const builtMcpEntryPath = path.join(desktopRoot, "out", "main", "mcp-entry.mjs");
const auditScriptPath = path.join(desktopRoot, "scripts", "run-packaging-audit.mjs");
const tempDirs: string[] = [];

afterAll(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const VALID_CSP_HTML = [
  "<!doctype html>",
  '<html lang="zh-CN"><head>',
  '<meta http-equiv="Content-Security-Policy" content="default-src \'self\'; script-src \'self\'; style-src \'self\' \'unsafe-inline\'; font-src \'self\' data:; img-src \'self\' data: avw-media:; media-src \'self\' avw-media: blob:; frame-src \'none\'; object-src \'none\'; base-uri \'none\'; form-action \'none\'; connect-src \'self\'" />',
  "</head><body>CraneFilm</body></html>\n",
].join("");

async function writeSyntheticAsar(asarPath: string, entries: Record<string, string>): Promise<void> {
  const filesMap: Record<string, { size: number; offset: string }> = {};
  const chunks: Buffer[] = [];
  let offset = 0;
  for (const [relPath, content] of Object.entries(entries)) {
    const buf = Buffer.from(content, "utf8");
    const parts = relPath.split("/");
    let cursor: Record<string, unknown> = filesMap;
    for (let i = 0; i < parts.length - 1; i += 1) {
      const dirName = parts[i]!;
      if (!cursor[dirName]) cursor[dirName] = { files: {} };
      cursor = (cursor[dirName] as { files: Record<string, unknown> }).files;
    }
    cursor[parts.at(-1)!] = { size: buf.length, offset: String(offset) };
    chunks.push(buf);
    offset += buf.length;
  }
  const headerJsonBuf = Buffer.from(JSON.stringify({ files: filesMap }), "utf8");
  const alignedJsonLen = Math.ceil(headerJsonBuf.length / 4) * 4;
  const headerBuf = Buffer.alloc(8 + alignedJsonLen);
  headerBuf.writeUInt32LE(4 + alignedJsonLen, 0);
  headerBuf.writeUInt32LE(headerJsonBuf.length, 4);
  headerJsonBuf.copy(headerBuf, 8);
  const sizeBuf = Buffer.alloc(8);
  sizeBuf.writeUInt32LE(4, 0);
  sizeBuf.writeUInt32LE(headerBuf.length, 4);
  await writeFile(asarPath, Buffer.concat([sizeBuf, headerBuf, ...chunks]));
}

async function seedFullReleaseDir(
  rootDir: string,
  options: {
    withBinaries?: boolean;
    keepPlaceholderStatus?: boolean;
    asarEntries?: Record<string, string>;
  } = {},
): Promise<void> {
  await mkdir(path.join(rootDir, "resources", "app.asar.unpacked", "out", "main"), { recursive: true });
  await writeFile(path.join(rootDir, "resources", "app.asar.unpacked", "out", "main", "main.js"), "export {};\n", "utf8");
  await writeFile(path.join(rootDir, "resources", "app.asar.unpacked", "out", "main", "service-child.mjs"), "export {};\n", "utf8");
  await writeFile(path.join(rootDir, "resources", "app.asar.unpacked", "out", "main", "mcp-entry.mjs"), "export {};\n", "utf8");
  await writeFile(path.join(rootDir, "resources", "icon.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  await mkdir(path.join(rootDir, "resources", "packs", "official-ai-video"), { recursive: true });
  await writeFile(path.join(rootDir, "resources", "packs", "official-ai-video", "pack.yaml"), "id: official-ai-video\n", "utf8");
  await writeFile(path.join(rootDir, "resources", "WORKFLOW_OVERVIEW.md"), "# Workflow\n", "utf8");
  await cp(path.join(desktopRoot, "resources", "LICENSES"), path.join(rootDir, "resources", "LICENSES"), { recursive: true });
  await mkdir(path.join(rootDir, "resources", "ffmpeg", "win32-x64"), { recursive: true });
  const baseCfg = await readFile(path.join(desktopRoot, "resources", "ffmpeg", "win32-x64", "BUILD_CONFIG.txt"), "utf8");
  await writeFile(
    path.join(rootDir, "resources", "ffmpeg", "win32-x64", "BUILD_CONFIG.txt"),
    options.withBinaries && !options.keepPlaceholderStatus
      ? baseCfg.replace("STATUS=ci-staged-at-release", "STATUS=ci-built-shared-lgpl")
      : baseCfg,
    "utf8",
  );
  await writeSyntheticAsar(
    path.join(rootDir, "resources", "app.asar"),
    options.asarEntries ?? {
      "package.json": JSON.stringify({ name: "cranefilm-desktop", version: "0.1.0" }),
      "out/preload/preload.cjs": "module.exports = {};\n",
      "out/renderer/ui/index.html": VALID_CSP_HTML,
    },
  );
  if (options.withBinaries) {
    const binDir = path.join(rootDir, "resources", "ffmpeg", "win32-x64", "bin");
    const fontsDir = path.join(rootDir, "resources", "ffmpeg", "win32-x64", "fonts");
    await mkdir(binDir, { recursive: true });
    await mkdir(fontsDir, { recursive: true });
    await writeFile(path.join(binDir, "ffmpeg.exe"), "MZ-stub", "utf8");
    for (const dll of [
      "avcodec-61.dll",
      "avformat-61.dll",
      "avutil-59.dll",
      "avfilter-10.dll",
      "swscale-8.dll",
      "swresample-5.dll",
      "openh264-2.6.0-win64.dll",
      "libass-9.dll",
      "libfreetype-6.dll",
      "libfribidi-0.dll",
      "libharfbuzz-0.dll",
      "libxml2-2.dll",
      "libwinpthread-1.dll",
      "libgcc_s_seh-1.dll",
      "libstdc++-6.dll",
    ]) {
      await writeFile(path.join(binDir, dll), "dll-stub", "utf8");
    }
    await writeFile(path.join(fontsDir, "NotoSansCJKsc-Regular.otf"), "otf-stub", "utf8");
  }
}

function runMcpEntryCli(
  args: string[],
  options: { closeStdinImmediately?: boolean } = {},
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [builtMcpEntryPath, ...args], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`mcp-entry timed out for args=${JSON.stringify(args)}. stderr=${stderr}`));
    }, 10_000);
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
    if (options.closeStdinImmediately) {
      child.stdin.end();
    }
  });
}

describe("U-140: mcp-entry.mjs config validation, symlink rejection & clean stdin EOF shutdown", () => {
  it("rejects non-project dirs, corrupt project.config.yaml, future-version projects, and symlink roots with exit 1 and zero stdout", async () => {
    expect(existsSync(builtMcpEntryPath)).toBe(true);

    // 1. Non-project empty directory -> exit 1, zero .cranefilm created.
    const emptyDir = await makeTempDir("avw-p2-mcp-empty-");
    const emptyRes = await runMcpEntryCli(["--project", emptyDir]);
    expect(emptyRes.code).toBe(1);
    expect(emptyRes.stdout).toBe("");
    expect(emptyRes.stderr).toContain("missing-config");
    expect(existsSync(path.join(emptyDir, ".cranefilm"))).toBe(false);

    // 2. Corrupt YAML -> exit 1, zero stdout.
    const corruptDir = await makeTempDir("avw-p2-mcp-corrupt-");
    await writeFile(path.join(corruptDir, "project.config.yaml"), "pack: [unterminated\n", "utf8");
    const corruptRes = await runMcpEntryCli(["--project", corruptDir]);
    expect(corruptRes.code).toBe(1);
    expect(corruptRes.stdout).toBe("");
    expect(corruptRes.stderr).toContain("invalid-project-config-yaml");

    // 3. Future/higher-version content format -> exit 1, zero stdout.
    const futureDir = await makeTempDir("avw-p2-mcp-future-");
    await writeFile(
      path.join(futureDir, "project.config.yaml"),
      [
        "pack: official-ai-video",
        "ide: codex",
        "platforms:",
        "  image:",
        "    default: gpt-image-2",
        "  video:",
        "    default: seedance",
        "workflow:",
        "  enhanced_flow:",
        "    enabled: true",
        "content:",
        "  format_version: 999",
        "",
      ].join("\n"),
      "utf8",
    );
    const futureRes = await runMcpEntryCli(["--project", futureDir]);
    expect(futureRes.code).toBe(1);
    expect(futureRes.stdout).toBe("");
    expect(futureRes.stderr).toContain("unsupported-content-format");

    // 4. Symlink/Junction project root -> exit 1, zero .cranefilm created.
    const realValidDir = await makeTempDir("avw-p2-mcp-real-");
    await writeFile(
      path.join(realValidDir, "project.config.yaml"),
      [
        "pack: official-ai-video",
        "ide: codex",
        "platforms:",
        "  image:",
        "    default: gpt-image-2",
        "  video:",
        "    default: seedance",
        "workflow:",
        "  enhanced_flow:",
        "    enabled: true",
        "",
      ].join("\n"),
      "utf8",
    );
    const linkParent = await makeTempDir("avw-p2-mcp-link-");
    const linkProj = path.join(linkParent, "linked-project");
    await symlink(realValidDir, linkProj, process.platform === "win32" ? "junction" : "dir");
    const linkRes = await runMcpEntryCli(["--project", linkProj]);
    expect(linkRes.code).toBe(1);
    expect(linkRes.stdout).toBe("");
    expect(linkRes.stderr).toMatch(/non-symlink/iu);
    expect(existsSync(path.join(realValidDir, ".cranefilm"))).toBe(false);

    // 5. Valid project exits cleanly (code 0) when stdin reaches EOF (no zombie process).
    const eofRes = await runMcpEntryCli(["--project", realValidDir], { closeStdinImmediately: true });
    expect(eofRes.code).toBe(0);
    expect(eofRes.stdout).toBe("");
  });
});

describe("U-141: packaging-audit-core & run-packaging-audit strengthened release & LGPL gates", () => {
  it("blocks missing core artifacts, leaked debug assets, dev CSP origins, and missing frame-src/object-src", async () => {
    const missingCoreDir = await makeTempDir("avw-p2-audit-core-");
    await seedFullReleaseDir(missingCoreDir, {
      withBinaries: false,
      asarEntries: {
        "out/renderer/ui/index.html":
          '<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="default-src \'self\'; connect-src \'self\' ws://127.0.0.1:*" /></head><body>UI</body></html>',
        "out/renderer/assets/debug-panel.js": "export const debug = true;\n",
      },
    });
    await rm(path.join(missingCoreDir, "resources", "app.asar.unpacked", "out", "main", "main.js"));
    await rm(path.join(missingCoreDir, "resources", "icon.png"));

    const res = await auditReleaseDirectory(missingCoreDir, { requireFfmpegBinaries: false });
    const joined = res.problems.join("\n");
    expect(joined).toContain("resources/app.asar.unpacked/out/main/main.js");
    expect(joined).toContain("resources/icon.png");
    expect(joined).toContain("resources/app.asar/package.json");
    expect(joined).toContain("resources/app.asar/out/preload/preload.cjs");
    expect(joined).toContain("assets/debug-panel.js");
    expect(joined).toContain("本地研发服务器连接源");
    expect(joined).toContain("frame-src 'none'");
    expect(joined).toContain("object-src 'none'");
    expect(joined).toContain("base-uri 'none'");
    expect(joined).toContain("form-action 'none'");
  });

  it("blocks placeholder STATUS, missing libxml2/MinGW DLLs, GPL codecs (postproc/xvid/faac), and failed runtime LGPL probes", async () => {
    const dir = await makeTempDir("avw-p2-audit-lgpl-");
    await seedFullReleaseDir(dir, { withBinaries: true, keepPlaceholderStatus: true });
    await rm(path.join(dir, "resources", "ffmpeg", "win32-x64", "bin", "libxml2-2.dll"));
    await rm(path.join(dir, "resources", "ffmpeg", "win32-x64", "bin", "libwinpthread-1.dll"));
    await rm(path.join(dir, "resources", "ffmpeg", "win32-x64", "bin", "libgcc_s_seh-1.dll"));
    await rm(path.join(dir, "resources", "ffmpeg", "win32-x64", "bin", "libstdc++-6.dll"));
    await writeFile(path.join(dir, "resources", "ffmpeg", "win32-x64", "bin", "postproc-58.dll"), "gpl", "utf8");
    await writeFile(path.join(dir, "resources", "ffmpeg", "win32-x64", "bin", "libxvidcore.dll"), "gpl", "utf8");

    const res = await auditReleaseDirectory(dir, {
      requireFfmpegBinaries: true,
      verifyFfmpegRuntime: true,
      execFfmpeg: async (_exe, args) => {
        if (args.includes("-buildconf")) return "  configuration:\n    --enable-gpl --enable-libx264\n";
        return " V..... libx264 H.264\n";
      },
    });
    const joined = res.problems.join("\n");
    expect(joined).toContain("STATUS=ci-staged-at-release");
    expect(joined).toContain("libxml2-*.dll");
    expect(joined).toContain("libwinpthread-*.dll");
    expect(joined).toContain("libgcc_s_seh-*.dll");
    expect(joined).toContain("libstdc++-*.dll");
    expect(joined).toContain("postproc-58.dll");
    expect(joined).toContain("libxvidcore.dll");
    expect(joined).toContain("ffmpeg.exe -buildconf");
    expect(joined).toContain("ffmpeg.exe -encoders");

    // Clean bundle with passing injected LGPL probe succeeds with zero problems.
    const cleanDir = await makeTempDir("avw-p2-audit-clean-");
    await seedFullReleaseDir(cleanDir, { withBinaries: true });
    const cleanRes = await auditReleaseDirectory(cleanDir, {
      requireFfmpegBinaries: true,
      verifyFfmpegRuntime: true,
      execFfmpeg: async (_exe, args) => {
        if (args.includes("-buildconf")) return "  configuration:\n    --disable-gpl --disable-nonfree --enable-shared\n";
        return " V..... libopenh264 Cisco OpenH264\n V..... h264_mf MediaFoundation\n";
      },
    });
    expect(cleanRes.problems).toEqual([]);
  });

  it("run-packaging-audit.mjs rejects flag passed as --dir value", () => {
    expect(() =>
      execFileSync(process.execPath, [auditScriptPath, "--dir", "--require-ffmpeg-binaries"], { stdio: "pipe" }),
    ).toThrow();
  });
});

describe("U-144 (Q6 Option 1): electron-builder.yml embeds exe icon/metadata and drops hardcoded third-party mirror", () => {
  it("enables rcedit metadata embedding without forced code signing and removes npmmirror.com", async () => {
    const yml = await readFile(path.join(desktopRoot, "electron-builder.yml"), "utf8");
    expect(yml).toContain("icon: build/icon.ico");
    expect(yml).toContain("forceCodeSigning: false");
    expect(yml).not.toMatch(/^\s*signAndEditExecutable\s*:\s*false\s*$/mu);
    expect(yml).not.toContain("npmmirror.com");
    expect(yml).not.toMatch(/^\s*electronDownload\s*:/mu);
  });
});
