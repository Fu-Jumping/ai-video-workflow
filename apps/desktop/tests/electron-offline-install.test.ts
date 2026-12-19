import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";

it("F1 桌面安装生命周期调用 Electron 安装入口，离线时拒绝缓存缺失后的下载", () => {
  const packageJson = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  expect(packageJson.scripts.postinstall).toBe("node ./scripts/install-electron.mjs");

  const root = mkdtempSync(path.join(tmpdir(), "avw-electron-offline-"));
  try {
    const electron = path.join(root, "node_modules", "electron");
    mkdirSync(electron, { recursive: true });
    mkdirSync(path.join(root, "scripts"));
    const installer = path.join(root, "scripts", "install-electron.mjs");
    copyFileSync(new URL("../scripts/install-electron.mjs", import.meta.url), installer);
    writeFileSync(path.join(electron, "package.json"), "{}");
    writeFileSync(path.join(electron, "install.js"), `
      fetch("https://invalid.example")
        .catch(error => { console.error(error.message); process.exitCode = 1; });
    `);
    const fetchStub = "data:text/javascript," + encodeURIComponent("globalThis.fetch = async () => { throw new Error('下载入口已进入'); };");
    const result = spawnSync(process.execPath, ["--import", fetchStub, installer], {
      env: { ...process.env, npm_config_offline: "true" }, encoding: "utf8",
    });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Electron 二进制缓存不可用");
    expect(result.stderr).not.toContain("下载入口已进入");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
