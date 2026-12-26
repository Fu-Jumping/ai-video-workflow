import { createRequire } from "node:module";
import { dirname, join } from "node:path";

const require = createRequire(import.meta.url);

function isTruthyEnvFlag(value) {
  return /^(?:1|true)$/iu.test(String(value ?? "").trim());
}

if (isTruthyEnvFlag(process.env.ELECTRON_SKIP_BINARY_DOWNLOAD)) {
  process.exit(0);
}

let electronPkgPath;
try {
  electronPkgPath = require.resolve("electron/package.json");
} catch (error) {
  if (error && typeof error === "object" && error.code === "MODULE_NOT_FOUND") {
    // electron is declared in devDependencies; `--prod` / `--omit=dev` installs omit it intentionally.
    console.warn("[cranefilm-desktop] electron package is not installed; skipping Electron binary install.");
    process.exit(0);
  }
  throw error;
}

if (isTruthyEnvFlag(process.env.npm_config_offline)) {
  // Electron 45 verifies cached archives before its fetch-based downloader runs.
  // Keep pnpm's offline setting in effect on cache misses and checksum failures.
  globalThis.fetch = async () => {
    throw new Error("Electron 二进制缓存不可用，离线安装无法下载。请准备匹配版本和平台的 Electron 缓存后重试。");
  };
}

require(join(dirname(electronPkgPath), "install.js"));
