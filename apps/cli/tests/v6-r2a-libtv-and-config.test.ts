import fs from "fs-extra";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { CURRENT_APP_VERSION, DEFAULT_MIN_APP_VERSION } from "../src/lib/constants.js";
import { createProject } from "../src/lib/init.js";
import {
  isBlockedDownloadHost,
  sanitizeMediaExtension,
  sanitizeMediaFileNameBase,
  saveNodeOutput,
  saveUrlOutput,
  validateDownloadUrl
} from "../src/lib/libtv/download.js";
import {
  buildLibTvLoginBrowserCommand,
  openLibTvLoginUrl,
  validateLibTvLoginWebUrl
} from "../src/lib/libtv/register.js";
import {
  detectUnsupportedProjectFormat,
  isMinAppVersionSupported,
  readProjectConfig,
  setLibtvTargetOverride,
  validateProjectConfigData
} from "../src/lib/project-config.js";
import { readWorkflowProjectConfig } from "../src/lib/project-root.js";
import type { LibTvFetchLike } from "../src/lib/libtv/types.js";
import { stringifyYaml } from "../src/lib/yaml.js";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fs.remove(dir)));
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

describe("F-P1-41 · libtv login web URL 校验与非 Shell 启动", () => {
  it("严格拒绝非 https、内嵌凭据、引号与控制字符", () => {
    for (const bad of [
      "",
      "http://www.liblib.tv/zh",
      "javascript:alert(1)",
      "file:///etc/passwd",
      `${"https://"}${"demoUser"}:${"demoValue"}@www.liblib.tv/zh`,
      "https://www.liblib.tv/zh?a=\"&calc.exe\"",
      "https://www.liblib.tv/zh?a='foo'",
      "https://www.liblib.tv/zh?a=`whoami`",
      "https://www.liblib.tv/zh\nstart calc",
      "https://www.liblib.tv/zh\0bad"
    ]) {
      expect(() => validateLibTvLoginWebUrl(bad), `应拒绝: ${JSON.stringify(bad)}`).toThrow();
    }

    const valid = validateLibTvLoginWebUrl("https://www.liblib.tv/zh?callback_url=http%3A%2F%2F127.0.0.1%3A9999%2Fcallback");
    expect(valid.protocol).toBe("https:");
  });

  it("Windows 走 rundll32.exe 参数数组且禁用 shell，macOS/Linux 走 open/xdg-open", () => {
    const url = validateLibTvLoginWebUrl("https://www.liblib.tv/zh?callback_url=http%3A%2F%2F127.0.0.1%3A4321%2Fcallback");
    const winSpec = buildLibTvLoginBrowserCommand(url, "win32");
    expect(winSpec.file).toBe("rundll32.exe");
    expect(winSpec.args).toEqual(["url.dll,FileProtocolHandler", url.toString()]);
    expect(winSpec.options).toMatchObject({ shell: false, windowsHide: true });

    const macSpec = buildLibTvLoginBrowserCommand(url, "darwin");
    expect(macSpec.file).toBe("open");
    expect(macSpec.args).toEqual([url.toString()]);
    expect(macSpec.options).toMatchObject({ shell: false });

    const linuxSpec = buildLibTvLoginBrowserCommand(url, "linux");
    expect(linuxSpec.file).toBe("xdg-open");
    expect(linuxSpec.args).toEqual([url.toString()]);
    expect(linuxSpec.options).toMatchObject({ shell: false });

    const launched: Array<{ file: string; args: string[]; shell?: boolean }> = [];
    openLibTvLoginUrl(
      url.toString(),
      (file, args, options) => {
        launched.push({ file, args, shell: typeof options.shell === "boolean" ? options.shell : undefined });
      },
      "win32"
    );
    expect(launched).toEqual([
      {
        file: "rundll32.exe",
        args: ["url.dll,FileProtocolHandler", url.toString()],
        shell: false
      }
    ]);
  });

  it("register.ts 源码不再导入或调用 child_process.exec", async () => {
    const registerSource = await fs.readFile(path.resolve(__dirname, "../src/lib/libtv/register.ts"), "utf8");
    expect(registerSource).not.toMatch(/\bexec\s*\(/u);
    expect(registerSource).not.toMatch(/\bexecSync\s*\(/u);
  });
});

describe("F-P1-44 · LibTV 下载 SSRF 防护、重定向拦截、流式上限与路径清洗", () => {
  it("强制 https 且拦截回环、私网、链路本地、CGNAT 与云元数据 IP/域名", () => {
    const blockedUrls = [
      "http://cdn.example.com/a.png",
      "file:///etc/passwd",
      "https://user:secret@cdn.example.com/a.png",
      "https://127.0.0.1/a.png",
      "https://localhost/a.png",
      "https://sub.localhost/a.png",
      "https://[::1]/a.png",
      "https://10.0.0.1/a.png",
      "https://172.16.0.1/a.png",
      "https://192.168.1.1/a.png",
      "https://169.254.169.254/latest/meta-data/",
      "https://100.64.0.1/a.png",
      "https://100.100.100.200/latest/meta-data/",
      "https://[fe80::1]/a.png",
      "https://[fd00:ec2::254]/a.png",
      "https://[::ffff:127.0.0.1]/a.png",
      "https://[::ffff:169.254.169.254]/a.png",
      "https://metadata.google.internal/a.png"
    ];

    for (const raw of blockedUrls) {
      expect(() => validateDownloadUrl(raw), `应拦截 SSRF/不安全 URL: ${raw}`).toThrow();
    }
    expect(isBlockedDownloadHost("8.8.8.8")).toBe(false);
    expect(isBlockedDownloadHost("cdn.example.com")).toBe(false);
    expect(validateDownloadUrl("https://cdn.example.com/media/shot-01.png").hostname).toBe("cdn.example.com");
  });

  it("严格清洗远端文件名与扩展名，拦截危险后缀与路径穿越", () => {
    expect(sanitizeMediaFileNameBase("../../.ssh/authorized_keys")).toBe("____.ssh_authorized_keys");
    expect(sanitizeMediaFileNameBase("CON")).toBe("media");
    expect(sanitizeMediaFileNameBase("..")).toBe("media");
    expect(sanitizeMediaFileNameBase("正常镜头-01")).toBe("正常镜头-01");

    expect(sanitizeMediaExtension(new URL("https://cdn.example.com/out/image.PNG?token=1"))).toBe(".png");
    expect(sanitizeMediaExtension(new URL("https://cdn.example.com/out/noext"))).toBe(".bin");
    for (const badUrl of [
      "https://cdn.example.com/evil.exe",
      "https://cdn.example.com/evil.bat",
      "https://cdn.example.com/evil.ps1",
      "https://cdn.example.com/evil.html",
      "https://cdn.example.com/evil.svg",
      "https://cdn.example.com/evil.js",
      "https://cdn.example.com/evil.png%00.png"
    ]) {
      expect(() => sanitizeMediaExtension(new URL(badUrl)), `应拒绝: ${badUrl}`).toThrow();
    }
  });

  it("拦截 3xx 重定向、流式体积超限、fileNameBase 穿越以及目标符号链接", async () => {
    const outDir = await makeTempDir("avw-libtv-dl-");

    const redirectFetch = (async () => ({
      ok: false,
      status: 302,
      type: "opaqueredirect",
      async arrayBuffer() {
        return new ArrayBuffer(0);
      }
    })) as unknown as LibTvFetchLike;
    const redirRes = await saveUrlOutput("https://cdn.example.com/a.png", {
      outputDir: outDir,
      fileNameBase: "clip-1",
      fetchImpl: redirectFetch
    });
    expect(redirRes.status).toBe("failed");
    if (redirRes.status === "failed") {
      expect(redirRes.error).toContain("重定向");
    }

    // 流式读取超过 maxBytes 时立即中止
    const streamFetch = (async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ "content-length": "9999999" }),
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(2048));
          controller.close();
        }
      }),
      async arrayBuffer() {
        return new Uint8Array(2048).buffer;
      }
    })) as unknown as LibTvFetchLike;
    const tooLarge = await saveUrlOutput("https://cdn.example.com/a.png", {
      outputDir: outDir,
      fileNameBase: "clip-big",
      maxBytes: 1024,
      fetchImpl: streamFetch
    });
    expect(tooLarge.status).toBe("failed");
    if (tooLarge.status === "failed") {
      expect(tooLarge.error).toContain("大小");
    }

    // 没有 content-length 时通过流式分块拦截超限
    const chunkedFetch = (async () => ({
      ok: true,
      status: 200,
      headers: new Headers(),
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(600));
          controller.enqueue(new Uint8Array(600));
          controller.close();
        }
      }),
      async arrayBuffer() {
        return new Uint8Array(1200).buffer;
      }
    })) as unknown as LibTvFetchLike;
    const chunkOverflow = await saveUrlOutput("https://cdn.example.com/a.png", {
      outputDir: outDir,
      fileNameBase: "clip-stream",
      maxBytes: 1024,
      fetchImpl: chunkedFetch
    });
    expect(chunkOverflow.status).toBe("failed");
    if (chunkOverflow.status === "failed") {
      expect(chunkOverflow.error).toContain("上限");
    }

    // fileNameBase 穿越拒绝
    const goodFetch: LibTvFetchLike = async () => ({
      ok: true,
      status: 200,
      async arrayBuffer() {
        return new Uint8Array([0x89, 0x50, 0x4e, 0x47]).buffer;
      }
    });
    const traversal = await saveNodeOutput(
      { data: { url: ["https://cdn.example.com/a.png"] } },
      { outputDir: outDir, fileNameBase: "../../evil", fetchImpl: goodFetch }
    );
    expect(traversal.status).toBe("failed");

    // 符号链接目标禁止覆盖
    const outsideFile = path.join(await makeTempDir("avw-libtv-outside-"), "secret.png");
    await fs.writeFile(outsideFile, "keep-secret", "utf8");
    const linkTarget = path.join(outDir, "linked.png");
    let symlinkCreated = false;
    try {
      await fs.symlink(outsideFile, linkTarget, "file");
      symlinkCreated = true;
    } catch {
      // ignore if OS lacks symlink privilege
    }
    if (symlinkCreated) {
      const symRes = await saveUrlOutput("https://cdn.example.com/a.png", {
        outputDir: outDir,
        fileNameBase: "linked",
        fetchImpl: goodFetch
      });
      expect(symRes.status).toBe("failed");
      expect(await fs.readFile(outsideFile, "utf8")).toBe("keep-secret");
    }
  });
});

describe("F-P1-50 & F-P1-52 · CLI 版本支持与 project.config.yaml 原子写并发", () => {
  it("默认当前版本为 0.1.0 并支持传参覆盖 currentAppVersion", async () => {
    expect(CURRENT_APP_VERSION).toBe("0.1.0");
    expect(isMinAppVersionSupported("0.1.0")).toBe(true);
    expect(isMinAppVersionSupported("0.1.1")).toBe(false);
    expect(isMinAppVersionSupported("0.2.0")).toBe(false);
    expect(isMinAppVersionSupported("0.2.0", "0.3.0")).toBe(true);
    expect(isMinAppVersionSupported("0.3.0", "0.2.0")).toBe(false);
    expect(isMinAppVersionSupported("0.2.0", DEFAULT_MIN_APP_VERSION)).toBe(false);

    const root = await makeTempDir("avw-cli-ver-");
    const projectRoot = await createProject({
      targetRoot: root,
      projectName: "ver-proj",
      pack: "official-ai-video",
      ide: "codex",
      imagePlatform: "openai",
      videoPlatform: "seedance"
    });
    const defaultRead = await readProjectConfig(projectRoot);
    expect(defaultRead.issues).toEqual([]);
    expect(defaultRead.config?.minAppVersion).toBe("0.1.0");

    const configPath = path.join(projectRoot, "project.config.yaml");
    const rawText = await fs.readFile(configPath, "utf8");
    await fs.writeFile(configPath, rawText.replace(/minAppVersion:\s*["']?0\.1\.0["']?/u, 'minAppVersion: "0.3.0"'), "utf8");

    const defaultBlocked = await readProjectConfig(projectRoot);
    expect(defaultBlocked.config).toBeNull();
    expect(defaultBlocked.issues[0]?.code).toBe("unsupported-content-format");

    const okRead = await readProjectConfig(projectRoot, "0.3.0");
    expect(okRead.issues).toEqual([]);
    expect(okRead.config?.minAppVersion).toBe("0.3.0");

    const oldAppBlocked = await readProjectConfig(projectRoot, "0.2.0");
    expect(oldAppBlocked.config).toBeNull();
    expect(oldAppBlocked.issues[0]?.code).toBe("unsupported-content-format");

    await expect(readWorkflowProjectConfig(projectRoot, "0.2.0")).rejects.toThrow(/0\.3\.0/);
    const wfOk = await readWorkflowProjectConfig(projectRoot, "0.3.0");
    expect(wfOk.minAppVersion).toBe("0.3.0");

    const validatedFuture = validateProjectConfigData(
      {
        formatVersion: 1,
        minAppVersion: "0.4.0",
        pack: "official-ai-video",
        ide: "codex",
        platforms: { image: { default: "openai" }, video: { default: "seedance" } },
        workflow: { enhanced_flow: { enabled: true } }
      },
      "0.3.0"
    );
    expect(validatedFuture.config).toBeNull();
    expect(detectUnsupportedProjectFormat(okRead.config!, "0.2.9")?.code).toBe("unsupported-content-format");
  });

  it("setLibtvTargetOverride 并发写入不丢更新且无 .tmp 残留", async () => {
    const dir = await makeTempDir("avw-cfg-concurrent-");
    await fs.writeFile(
      path.join(dir, "project.config.yaml"),
      stringifyYaml({
        formatVersion: 1,
        minAppVersion: "0.1.0",
        pack: "official-ai-video",
        ide: "codex",
        platforms: { image: { default: "openai" }, video: { default: "seedance" } },
        workflow: { enhanced_flow: { enabled: true } },
        content: { format_version: 1 }
      }),
      "utf8"
    );

    const results = await Promise.all([
      setLibtvTargetOverride(dir, "base:chr-1", { model: "mj-v8.2" }),
      setLibtvTargetOverride(dir, "base:chr-2", { model: "lib-image-2" }),
      setLibtvTargetOverride(dir, "prop:prp-1", { model: "lib-prism" })
    ]);
    for (const res of results) {
      expect(res.issues).toEqual([]);
    }
    const finalCfg = await readProjectConfig(dir);
    expect(finalCfg.issues).toEqual([]);
    expect(finalCfg.config?.libtv?.targets).toEqual({
      "base:chr-1": { model: "mj-v8.2" },
      "base:chr-2": { model: "lib-image-2" },
      "prop:prp-1": { model: "lib-prism" }
    });
    const entries = await fs.readdir(dir);
    expect(entries.some((name) => name.endsWith(".tmp"))).toBe(false);
  });
});
