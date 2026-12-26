#!/usr/bin/env node
import path from "node:path";
import { fileURLToPath } from "node:url";
import { auditReleaseDirectory } from "../electron/packaging-audit-core.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const desktopRoot = path.resolve(__dirname, "..");

const args = process.argv.slice(2);
let targetDir = path.join(desktopRoot, "release", "win-unpacked");
let requireFfmpegBinaries = false;
let skipFfmpegRuntimeProbe = false;

for (let i = 0; i < args.length; i += 1) {
  const token = args[i];
  if (token === "--dir") {
    const next = args[i + 1];
    if (!next || next.startsWith("--")) {
      console.error("[packaging-audit] --dir 参数缺少有效路径");
      process.exit(1);
    }
    targetDir = path.resolve(next);
    i += 1;
  } else if (token === "--require-ffmpeg-binaries") {
    requireFfmpegBinaries = true;
  } else if (token === "--skip-ffmpeg-runtime-probe") {
    skipFfmpegRuntimeProbe = true;
  } else {
    console.error(`[packaging-audit] 未知参数：${token}`);
    process.exit(1);
  }
}

const result = await auditReleaseDirectory(targetDir, {
  requireFfmpegBinaries,
  ...(skipFfmpegRuntimeProbe ? { verifyFfmpegRuntime: false } : {}),
});
console.log(
  `[packaging-audit] 目录=${targetDir} | 磁盘文件数=${result.files.length} | app.asar内文件数=${result.asarFiles.length} | 总字节=${result.bytes} | FFmpeg二进制强制=${requireFfmpegBinaries ? "是" : "否"}`,
);

if (result.problems.length > 0) {
  console.error(`[packaging-audit] 失败，共 ${result.problems.length} 项问题：`);
  for (const problem of result.problems) {
    console.error(`  - ${problem}`);
  }
  process.exit(1);
}

console.log("[packaging-audit] 全部打包合规核验通过。");
