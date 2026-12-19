import { createRequire } from "node:module";
import { dirname, join } from "node:path";

const require = createRequire(import.meta.url);

if (process.env.npm_config_offline === "true") {
  // Electron 45 verifies cached archives before its fetch-based downloader runs.
  // Keep pnpm's offline setting in effect on cache misses and checksum failures.
  globalThis.fetch = async () => {
    throw new Error("Electron 二进制缓存不可用，离线安装无法下载。请准备匹配版本和平台的 Electron 缓存后重试。");
  };
}

require(join(dirname(require.resolve("electron/package.json")), "install.js"));
