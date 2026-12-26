// V6-R6B 回归：F-P1-48 (app.asar 扫描 + --require-ffmpeg-binaries 13 项强门禁)、F-P2-17 (LibTV LAN/CGNAT/组播/DNS 重绑定)、F-P2-19 (元数据/凭据权限/子进程回收站)。
import { execFileSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

import { auditReleaseDirectory } from "../electron/packaging-audit.js";
import { startServiceChild } from "../electron/service-supervisor.js";
import { testLibTvConnection, validateLibTvEndpointUrl } from "../src/service/settings/libtv-connection.js";

const desktopRoot = fileURLToPath(new URL("../", import.meta.url));
const tempDirs: string[] = [];

afterAll(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function writeTestAsar(asarPath: string, entries: Record<string, string>): Promise<void> {
  const filesMap: Record<string, { size: number; offset: string }> = {};
  const chunks: Buffer[] = [];
  let offset = 0;
  for (const [relPath, content] of Object.entries(entries)) {
    const buf = Buffer.from(content, "utf8");
    const parts = relPath.split("/");
    let cursor: Record<string, unknown> = filesMap;
    for (let i = 0; i < parts.length - 1; i += 1) {
      const dirName = parts[i]!;
      if (!cursor[dirName]) {
        cursor[dirName] = { files: {} };
      }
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

const PRODUCTION_UI_HTML = [
  "<!doctype html>",
  '<html lang="zh-CN"><head>',
  '<meta http-equiv="Content-Security-Policy" content="default-src \'self\'; script-src \'self\'; style-src \'self\' \'unsafe-inline\'; font-src \'self\' data:; img-src \'self\' data: avw-media:; media-src \'self\' avw-media: blob:; frame-src \'none\'; object-src \'none\'; base-uri \'none\'; form-action \'none\'; connect-src \'self\'" />',
  "</head><body>CraneFilm</body></html>\n",
].join("");

async function seedTempRelease(
  rootDir: string,
  options: { withFfmpegBinaries?: boolean; asarEntries?: Record<string, string> } = {},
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
  const baseBuildConfig = await readFile(path.join(desktopRoot, "resources", "ffmpeg", "win32-x64", "BUILD_CONFIG.txt"), "utf8");
  await writeFile(
    path.join(rootDir, "resources", "ffmpeg", "win32-x64", "BUILD_CONFIG.txt"),
    options.withFfmpegBinaries
      ? baseBuildConfig.replace("STATUS=ci-staged-at-release", "STATUS=ci-built-shared-lgpl")
      : baseBuildConfig,
    "utf8",
  );
  await writeTestAsar(
    path.join(rootDir, "resources", "app.asar"),
    options.asarEntries ?? {
      "package.json": JSON.stringify({ name: "cranefilm-desktop", version: "0.1.0" }),
      "out/preload/preload.cjs": "module.exports = {};\n",
      "out/renderer/ui/index.html": PRODUCTION_UI_HTML,
      "out/renderer/assets/ui.js": "export const placeholder = 'C:\\\\Users\\\\example\\\\demo';\n",
    },
  );
  if (options.withFfmpegBinaries) {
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

describe("F-P1-48 & U-141: app.asar 内容扫描与 --require-ffmpeg-binaries 18 项强制门禁", () => {
  it("缺失 FFmpeg/DLL/字体与占位 STATUS 时 --require-ffmpeg-binaries 精确报出 18 项问题并退出非零", async () => {
    const missingDir = await makeTempDir("avw-r6b-missing-ffmpeg-");
    await seedTempRelease(missingDir, { withFfmpegBinaries: false });
    const audit = await auditReleaseDirectory(missingDir, { requireFfmpegBinaries: true, verifyFfmpegRuntime: false });
    expect(audit.problems).toHaveLength(18);
    expect(audit.problems.join("\n")).toContain("STATUS=ci-staged-at-release");
    expect(audit.problems.join("\n")).toContain("ffmpeg.exe");
    expect(audit.problems.join("\n")).toContain("avcodec-*.dll");
    expect(audit.problems.join("\n")).toContain("libxml2-*.dll");
    expect(audit.problems.join("\n")).toContain("fonts/*.otf|*.ttf");

    const scriptPath = path.join(desktopRoot, "scripts", "run-packaging-audit.mjs");
    expect(() =>
      execFileSync(process.execPath, [scriptPath, "--dir", missingDir, "--require-ffmpeg-binaries", "--skip-ffmpeg-runtime-probe"], { stdio: "pipe" }),
    ).toThrow();
  });

  it("隔离临时目录补齐全部 17 项二进制/字体 + 洁净 app.asar 时 --require-ffmpeg-binaries 返回退出码 0", async () => {
    const completeDir = await makeTempDir("avw-r6b-complete-ffmpeg-");
    await seedTempRelease(completeDir, { withFfmpegBinaries: true });
    const audit = await auditReleaseDirectory(completeDir, { requireFfmpegBinaries: true, verifyFfmpegRuntime: false });
    expect(audit.problems).toEqual([]);
    expect(audit.asarFiles).toContain("out/renderer/ui/index.html");

    const scriptPath = path.join(desktopRoot, "scripts", "run-packaging-audit.mjs");
    expect(() =>
      execFileSync(process.execPath, [scriptPath, "--dir", completeDir, "--require-ffmpeg-binaries", "--skip-ffmpeg-runtime-probe"], { stdio: "pipe" }),
    ).not.toThrow();

    // P1-1: 缺失解包后的 out/main/mcp-entry.mjs 时发布审计必须阻断
    await rm(path.join(completeDir, "resources", "app.asar.unpacked", "out", "main", "mcp-entry.mjs"));
    const missingMcpAudit = await auditReleaseDirectory(completeDir, { requireFfmpegBinaries: true, verifyFfmpegRuntime: false });
    expect(missingMcpAudit.problems.join("\n")).toContain("resources/app.asar.unpacked/out/main/mcp-entry.mjs");
  });

  it("拦截 app.asar 内部的个人用户路径泄漏、禁用目录/文件与调试页", async () => {
    const leakyAsarDir = await makeTempDir("avw-r6b-leaky-asar-");
    const winUserLeak = ["C:", "Us" + "ers", "realdeveloper", "secret"].join("\\");
    const unixUserLeak = ["", "Us" + "ers", "alice", "token"].join("/");
    await seedTempRelease(leakyAsarDir, {
      withFfmpegBinaries: true,
      asarEntries: {
        "package.json": JSON.stringify({ name: "cranefilm-desktop" }),
        "out/preload/preload.cjs": "module.exports = {};\n",
        "out/renderer/ui/index.html": `<html><body>${winUserLeak}</body></html>`,
        "out/renderer/assets/app.js": `const p = "${unixUserLeak}";`,
        "out/renderer/renderer/index.html": "<html>debug</html>",
        "out/main/index.js.map": "{}",
      },
    });
    const audit = await auditReleaseDirectory(leakyAsarDir, { requireFfmpegBinaries: true, verifyFfmpegRuntime: false });
    expect(audit.problems.length).toBeGreaterThanOrEqual(4);
    expect(audit.problems.join("\n")).toContain("resources/app.asar/out/renderer/ui/index.html");
    expect(audit.problems.join("\n")).toContain("resources/app.asar/out/renderer/assets/app.js");
    expect(audit.problems.join("\n")).toContain("resources/app.asar/out/renderer/renderer/index.html");
    expect(audit.problems.join("\n")).toContain("resources/app.asar/out/main/index.js.map");
  });
});

describe("F-P2-17: LibTV 严格拒绝私网 HTTPS、CGNAT、组播与 DNS 重绑定", () => {
  it("validateLibTvEndpointUrl 拒绝 https 私有网段、CGNAT 与组播", () => {
    for (const url of [
      "https://10.0.0.1/api",
      "https://172.16.8.9/api",
      "https://192.168.1.20/api",
      "https://[fc00::1]/api",
      "https://100.64.0.1/api",
      "https://224.0.0.1/api",
      "https://[ff02::1]/api",
    ]) {
      const res = validateLibTvEndpointUrl(url, { allowInsecureLocalHttp: true });
      expect(res.ok, `expected blocked: ${url}`).toBe(false);
    }
  });

  it("testLibTvConnection 拦截 DNS 重绑定至内网或保留地址", async () => {
    const res = await testLibTvConnection(
      { accountBaseUrl: "https://rebind.example.com", canvasBaseUrl: "https://api.liblib.tv", usertoken: "ut-demo" },
      { credentials: null, error: null },
      {
        lookupImpl: async () => [{ address: "10.0.0.1", family: 4 }],
        fetchImpl: async () => {
          throw new Error("should not reach fetch");
        },
      },
    );
    expect(res.ok).toBe(false);
    expect(res.code).toBe("forbidden-host");
  });
});

describe("F-P2-18 & F-P2-19: 包元数据、Q5 清理与方式乙子进程 trashItem IPC 通道", () => {
  it("apps/desktop/package.json 已升级为 V6 正式描述、移除 build:q5-exp-a 并默认强检 FFmpeg", async () => {
    const pkg = JSON.parse(await readFile(path.join(desktopRoot, "package.json"), "utf8")) as {
      description: string;
      scripts: Record<string, string>;
    };
    expect(pkg.description).not.toContain("E0 调试阶段");
    expect(pkg.description).toContain("CraneFilm");
    expect(pkg.scripts["build:q5-exp-a"]).toBeUndefined();
    expect(pkg.scripts["desktop:audit-package"]).toContain("--require-ffmpeg-binaries");
    expect(pkg.scripts["desktop:dist"]).toContain("--require-ffmpeg-binaries");
    expect(pkg.scripts["desktop:dist:dir"]).toContain("--require-ffmpeg-binaries");
  });

  it("service-supervisor 与子进程支持 avw-service-trash-request IPC 往返", async () => {
    const tmp = await makeTempDir("avw-r6b-supervisor-trash-");
    const fakeChildScript = path.join(tmp, "fake-child.mjs");
    const requestedPaths: string[] = [];
    await writeFile(
      fakeChildScript,
      `
      process.on("message", (msg) => {
        if (msg?.type === "avw-service-child-shutdown") process.exit(0);
      });
      import { createServer } from "node:http";
      const srv = createServer((_req, res) => {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ ok: true, service: "cranefilm-desktop" }));
      });
      srv.listen(0, "127.0.0.1", () => {
        const port = srv.address().port;
        process.send({ type: "avw-service-child-ready", port, tokenSource: "internal" });
        process.send({ type: "avw-service-trash-request", id: "req-1", path: "demo-file.png" });
      });
      `,
      "utf8",
    );

    const handle = await startServiceChild({
      childScript: fakeChildScript,
      trashItem: async (absPath) => {
        requestedPaths.push(absPath);
        return true;
      },
    });
    try {
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(requestedPaths).toEqual(["demo-file.png"]);
    } finally {
      await handle.close();
    }
    const statRes = await stat(fakeChildScript);
    expect(statRes.isFile()).toBe(true);
  });
});
