// 开发启动退出码回归 —— 主进程构建失败时，顶层 pnpm desktop:dev 必须返回非零。
// 只用临时夹具跑本机构建：不启动 Electron、不触网、不消耗生成额度、不写入真实 out/。
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const desktopRoot = fileURLToPath(new URL("..", import.meta.url));
const repoRoot = path.resolve(desktopRoot, "../..");

function killTree(child: ChildProcess): void {
  if (child.pid === undefined || child.exitCode !== null) return;
  if (process.platform === "win32") {
    const killer = spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
      stdio: "ignore",
      windowsHide: true,
    });
    killer.on("error", () => undefined);
  } else {
    child.kill("SIGKILL");
  }
}

function resolvePnpmInvocation(args: string[]): { command: string; args: string[] } {
  const npmExec = process.env.npm_execpath;
  if (npmExec && existsSync(npmExec) && /\.(?:c|m)?js$/iu.test(npmExec) && /pnpm/iu.test(npmExec)) {
    return { command: process.execPath, args: [npmExec, ...args] };
  }
  const pathEntries = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean);
  for (const dir of pathEntries) {
    for (const rel of [
      path.join("node_modules", "pnpm", "bin", "pnpm.mjs"),
      path.join("node_modules", "pnpm", "bin", "pnpm.cjs"),
      "pnpm.mjs",
      "pnpm.cjs",
    ]) {
      const candidate = path.join(dir, rel);
      if (existsSync(candidate)) {
        return { command: process.execPath, args: [candidate, ...args] };
      }
    }
  }
  if (process.platform === "win32") {
    for (const dir of pathEntries) {
      for (const rel of [path.join("node_modules", "pnpm", "pnpm.exe"), "pnpm.exe"]) {
        const candidate = path.join(dir, rel);
        if (existsSync(candidate)) {
          return { command: candidate, args };
        }
      }
    }
  }
  return { command: "pnpm", args };
}

describe("开发启动构建失败的退出码", () => {
  it("主进程构建失败时顶层 pnpm desktop:dev 返回非零", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "avw-dev-exit-"));
    const mainEntry = path.join(directory, "main.js");
    const configFile = path.join(directory, "electron.vite.config.mjs");
    const outDir = path.join(directory, "out");
    await writeFile(mainEntry, 'import "./missing-memory-module.js";\n', "utf8");
    await writeFile(
      configFile,
      `export default { main: { build: { rollupOptions: { input: ${JSON.stringify(mainEntry)} }, externalizeDeps: false } } };\n`,
      "utf8",
    );

    const env: NodeJS.ProcessEnv = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    delete env.NODE_OPTIONS;
    // 万一开发流程意外走到启动 Electron，让它 spawn 失败而不是弹出真窗口。
    env.ELECTRON_EXEC_PATH = path.join(directory, "no-electron-here");

    const invocation = resolvePnpmInvocation(["desktop:dev", "--config", configFile, "--outDir", outDir, "--ignoreConfigWarning"]);
    const child = spawn(invocation.command, invocation.args, {
      cwd: repoRoot,
      env,
      shell: false,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let output = "";
    child.stdout?.on("data", (chunk: Buffer) => { output += chunk.toString(); });
    child.stderr?.on("data", (chunk: Buffer) => { output += chunk.toString(); });

    try {
      const code = await new Promise<number | null>((resolve, reject) => {
        const timer = setTimeout(() => { killTree(child); reject(new Error(`开发启动退出码用例超时：\n${output}`)); }, 60000);
        child.once("error", (error) => { clearTimeout(timer); reject(error); });
        child.once("exit", (value) => { clearTimeout(timer); resolve(value); });
      });
      expect(output).toContain("Could not resolve");
      expect(output).toContain("missing-memory-module.js");
      expect(output).not.toContain("dev server running for the electron renderer process");
      expect(code).toBe(1);
    } finally {
      killTree(child);
      await rm(directory, { recursive: true, force: true });
    }
  }, 90000);
});
