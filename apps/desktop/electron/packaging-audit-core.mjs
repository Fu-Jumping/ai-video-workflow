import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { lstat, open, readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const REQUIRED_LICENSE_FILES = [
  "LGPL-2.1.txt",
  "FFMPEG-SOURCES-AND-BUILD.md",
  "FreeType-FTL.txt",
  "libass-ISC.txt",
  "HarfBuzz-MIT.txt",
  "libxml2-MIT.txt",
  "OpenH264-BSD-2-Clause.txt",
  "SIL-OFL-1.1.txt",
  "THIRD_PARTY_NOTICES.md",
];

const FORBIDDEN_UNPACKED_PATH_RE =
  /(?:^|\/)(?:tests?|__tests__|fixtures?|node_modules|src|\.tmp)(?:\/|$)|\.map$|\.tsx?$|\.tmp$|renderer\/renderer\/index\.html$|(?:^|\/)assets\/debug-/iu;
const FORBIDDEN_EXECUTABLE_RE = /(?:^|\/)jycrypto\.exe$/iu;

const FORBIDDEN_CODEC_BINARY_RE =
  /(?:lib)?x264|(?:lib)?x265|libfdk[-_]?aac|fdk-aac|libvidstab|(?:lib)?postproc|(?:lib)?xvid|(?:lib)?faac/iu;
const FORBIDDEN_BUILD_CONFIG_PATTERNS = [
  /--enable-gpl\b/iu,
  /--enable-nonfree\b/iu,
  /--enable-libx264\b/iu,
  /--enable-libx265\b/iu,
  /--enable-libfdk[-_]?aac\b/iu,
  /--enable-postproc\b/iu,
  /\blibx264\b/iu,
  /\blibx265\b/iu,
  /\bx264\b/iu,
  /\bx265\b/iu,
  /\blibfdk_aac\b/iu,
  /\bfdk-aac\b/iu,
  /\blibvidstab\b/iu,
  /\b(?:lib)?postproc\b/iu,
  /\blibxvid\b/iu,
  /\blibfaac\b/iu,
];
const FORBIDDEN_RUNTIME_ENCODER_RE = /\b(?:libx264|libx265|libfdk_aac|libxvid|libfaac)\b/iu;
const CSP_DEV_ORIGIN_RE = /(?:ws|http):\/\/(?:127\.0\.0\.1|localhost|\[::1\])/iu;
const CSP_FRAME_SRC_NONE_RE = /(?:^|;)\s*frame-src\s+'none'\s*(?:;|$)/iu;
const CSP_OBJECT_SRC_NONE_RE = /(?:^|;)\s*object-src\s+'none'\s*(?:;|$)/iu;
const CSP_BASE_URI_NONE_RE = /(?:^|;)\s*base-uri\s+'none'\s*(?:;|$)/iu;
const CSP_FORM_ACTION_NONE_RE = /(?:^|;)\s*form-action\s+'none'\s*(?:;|$)/iu;

const SAFE_PLACEHOLDER_USERS = new Set([
  "example",
  "person",
  "someone",
  "user",
  "username",
  "name",
  "u",
  "xxx",
  "public",
  "default",
  "all",
  "runner",
  "runneradmin",
  "yourname",
  "your-name",
  "your_name",
  "demo",
  "test",
  "用户名",
  "你的用户名",
  "示例",
]);

const USERS_TOKEN = "Us" + "ers";
const HOME_TOKEN = "ho" + "me";

// Dynamically compose forbidden leak regexes so this source file complies cleanly with release text checks.
const PERSONAL_PATH_PATTERNS = [
  {
    label: "个人目录标记",
    regex: new RegExp(["de" + "velop", "G"].join("-"), "iu"),
  },
  {
    label: "个人剪映版本路径",
    regex: new RegExp(
      `(?:[A-Za-z]:|${["me" + "dia", "jian" + "ying"].join("(?:\\\\\\\\|[\\\\/])")})(?:\\\\\\\\|[\\\\/])[^"'\\r\\n]{0,120}${["JianyingPro", "11\\.6"].join("(?:\\\\\\\\|[\\\\/])")}`,
      "iu",
    ),
  },
  {
    label: "本机工程或工具盘符路径",
    regex: new RegExp(
      `[A-Za-z]:(?:\\\\\\\\|[\\\\/])(?:${["pro" + "ject", "soft" + "ware", "work" + "tree"].join("|")})(?=$|[^A-Za-z0-9_-])`,
      "iu",
    ),
  },
  {
    label: "本地研发文档目录",
    regex: new RegExp(["docs", "local-only"].join("(?:\\\\\\\\|[\\\\/])"), "iu"),
  },
  {
    label: "个人源码路径",
    regex: new RegExp(["jycrypto", "cpp"].join("\\."), "iu"),
  },
];

const USER_CAPTURE = "((?:\\$\\{[A-Za-z_][A-Za-z0-9_]*\\}|[^\\s\\\\/\"'<>:|?*`()\\[\\]{},;，。！？、：；]+))";

const USERS_DIR_PATTERNS = [
  {
    label: "个人用户目录路径",
    regex: new RegExp(
      `(?:[A-Za-z]:(?:\\\\\\\\|[\\\\/])|(?<![A-Za-z0-9_.-])\\/)${USERS_TOKEN}(?:\\\\\\\\|[\\\\/])${USER_CAPTURE}`,
      "giu",
    ),
  },
  {
    label: "个人用户目录路径",
    regex: new RegExp(
      `(?:^|[^A-Za-z0-9_.-])${USERS_TOKEN}(?:\\\\\\\\|[\\\\/])${USER_CAPTURE}`,
      "gu",
    ),
  },
  {
    label: "个人宿主目录路径",
    regex: new RegExp(
      `(?<![A-Za-z0-9_.-])\\/${HOME_TOKEN}\\/${USER_CAPTURE}`,
      "giu",
    ),
  },
];

const TEXT_SCAN_EXTENSIONS = new Set([
  ".txt",
  ".md",
  ".yaml",
  ".yml",
  ".json",
  ".js",
  ".mjs",
  ".cjs",
  ".html",
  ".css",
]);

function shouldScanFileForLeaks(relPath) {
  const ext = path.posix.extname(relPath).toLowerCase();
  if (!TEXT_SCAN_EXTENSIONS.has(ext)) return false;
  return relPath.startsWith("resources/");
}

function findPersonalPathLeaks(content, relPath, problems) {
  for (const rule of PERSONAL_PATH_PATTERNS) {
    if (rule.regex.test(content)) {
      problems.push(`随包文件包含未脱敏${rule.label}：${relPath}`);
    }
  }
  const reportedLabels = new Set();
  for (const rule of USERS_DIR_PATTERNS) {
    for (const match of content.matchAll(rule.regex)) {
      const rawUser = match[1] ?? "";
      const user = rawUser.replace(/\.+$/u, "").toLowerCase();
      if (!user || SAFE_PLACEHOLDER_USERS.has(user)) continue;
      if (
        /^%[^%]+%$/u.test(rawUser)
        || /^\$(?:\{[A-Za-z_][A-Za-z0-9_]*\}|[A-Za-z_][A-Za-z0-9_]*)$/u.test(rawUser)
      ) {
        continue;
      }
      if (!reportedLabels.has(rule.label)) {
        reportedLabels.add(rule.label);
        problems.push(`随包文件包含未脱敏${rule.label}：${relPath}`);
      }
      break;
    }
  }
}

const MAX_ASAR_HEADER_BYTES = 64 * 1024 * 1024;
const MAX_ASAR_TEXT_FILE_BYTES = 64 * 1024 * 1024;

function collectAsarEntries(node, prefix, out) {
  if (!node || typeof node !== "object") return;
  const filesMap = node.files;
  if (!filesMap || typeof filesMap !== "object") return;
  for (const [name, entry] of Object.entries(filesMap)) {
    if (!entry || typeof entry !== "object") continue;
    const rel = prefix ? `${prefix}/${name}` : name;
    if (entry.files && typeof entry.files === "object") {
      collectAsarEntries(entry, rel, out);
    } else {
      out.push({
        relPath: rel,
        unpacked: entry.unpacked === true,
        size: typeof entry.size === "number" ? entry.size : Number(entry.size),
        offset: entry.offset !== undefined ? Number(entry.offset) : 0,
        link: typeof entry.link === "string" ? entry.link : undefined,
      });
    }
  }
}

function extractMetaCspContent(html) {
  for (const match of html.matchAll(/<meta\b[^>]*>/giu)) {
    const tag = match[0];
    if (!/\bhttp-equiv\s*=\s*(?:"Content-Security-Policy"|'Content-Security-Policy')/iu.test(tag)) {
      continue;
    }
    const contentMatch = tag.match(/\bcontent\s*=\s*(?:"([^"]*)"|'([^']*)')/iu);
    if (contentMatch) {
      return contentMatch[1] ?? contentMatch[2] ?? "";
    }
  }
  return null;
}

function auditProductionUiCsp(html, displayRel, problems) {
  const csp = extractMetaCspContent(html);
  if (csp === null || csp.trim().length === 0) {
    problems.push(`生产入口页面缺少 Content-Security-Policy 声明：${displayRel}`);
    return;
  }
  if (CSP_DEV_ORIGIN_RE.test(csp)) {
    problems.push(`生产入口页面 CSP 仍包含本地研发服务器连接源：${displayRel}`);
  }
  if (!CSP_FRAME_SRC_NONE_RE.test(csp)) {
    problems.push(`生产入口页面 CSP 缺少 frame-src 'none'：${displayRel}`);
  }
  if (!CSP_OBJECT_SRC_NONE_RE.test(csp)) {
    problems.push(`生产入口页面 CSP 缺少 object-src 'none'：${displayRel}`);
  }
  if (!CSP_BASE_URI_NONE_RE.test(csp)) {
    problems.push(`生产入口页面 CSP 缺少 base-uri 'none'：${displayRel}`);
  }
  if (!CSP_FORM_ACTION_NONE_RE.test(csp)) {
    problems.push(`生产入口页面 CSP 缺少 form-action 'none'：${displayRel}`);
  }
}

async function scanAsarArchive(asarPath, problems) {
  const asarFiles = [];
  const capturedTexts = new Map();
  let handle;
  try {
    const fileStat = await stat(asarPath);
    if (!fileStat.isFile() || fileStat.size < 16) {
      problems.push(`app.asar 文件无效或过小：${asarPath}`);
      return { asarFiles, capturedTexts };
    }
    handle = await open(asarPath, "r");
    const sizeBuf = Buffer.alloc(8);
    const sizeRead = await handle.read(sizeBuf, 0, 8, 0);
    if (sizeRead.bytesRead !== 8) {
      problems.push("app.asar 无法读取头部长度");
      return { asarFiles, capturedTexts };
    }
    const sizePayloadLen = sizeBuf.readUInt32LE(0);
    const headerSize = sizeBuf.readUInt32LE(4);
    if (
      sizePayloadLen !== 4 ||
      headerSize < 8 ||
      headerSize > MAX_ASAR_HEADER_BYTES ||
      8 + headerSize > fileStat.size
    ) {
      problems.push("app.asar 头部长度非法或已截断");
      return { asarFiles, capturedTexts };
    }

    const headerBuf = Buffer.alloc(headerSize);
    const headerRead = await handle.read(headerBuf, 0, headerSize, 8);
    if (headerRead.bytesRead !== headerSize) {
      problems.push("app.asar 无法读取完整头部");
      return { asarFiles, capturedTexts };
    }
    const jsonSize = headerBuf.readUInt32LE(4);
    if (jsonSize < 2 || 8 + jsonSize > headerSize) {
      problems.push("app.asar 头部 JSON 长度非法");
      return { asarFiles, capturedTexts };
    }

    let headerJson;
    try {
      headerJson = JSON.parse(headerBuf.subarray(8, 8 + jsonSize).toString("utf8"));
    } catch {
      problems.push("app.asar 头部 JSON 解析失败");
      return { asarFiles, capturedTexts };
    }

    const dataBaseOffset = 8 + headerSize;
    const entries = [];
    collectAsarEntries(headerJson, "", entries);

    for (const entry of entries) {
      const displayRel = `resources/app.asar/${entry.relPath}`;
      asarFiles.push(entry.relPath);

      if (FORBIDDEN_UNPACKED_PATH_RE.test(entry.relPath)) {
        problems.push(`禁止随包分发的文件或目录：${displayRel}`);
      }
      if (FORBIDDEN_EXECUTABLE_RE.test(entry.relPath)) {
        problems.push(`禁止随包分发的外部可执行文件：${displayRel}`);
      }
      if (FORBIDDEN_CODEC_BINARY_RE.test(path.posix.basename(entry.relPath))) {
        problems.push(`禁止随包包含非 LGPL 编解码器文件：${displayRel}`);
      }
      if (entry.link !== undefined) {
        problems.push(`禁止随包包含符号链接或损坏链接：${displayRel}`);
        continue;
      }

      if (entry.unpacked) continue;
      const ext = path.posix.extname(entry.relPath).toLowerCase();
      if (!TEXT_SCAN_EXTENSIONS.has(ext) || entry.size <= 0) continue;

      if (
        !Number.isSafeInteger(entry.size) ||
        !Number.isSafeInteger(entry.offset) ||
        entry.size < 0 ||
        entry.offset < 0 ||
        dataBaseOffset + entry.offset + entry.size > fileStat.size
      ) {
        problems.push(`app.asar 内条目偏移越界：${displayRel}`);
        continue;
      }
      if (entry.size > MAX_ASAR_TEXT_FILE_BYTES) continue;

      const contentBuf = Buffer.alloc(entry.size);
      const contentRead = await handle.read(contentBuf, 0, entry.size, dataBaseOffset + entry.offset);
      if (contentRead.bytesRead !== entry.size) {
        problems.push(`app.asar 内条目读取不完整：${displayRel}`);
        continue;
      }
      if (contentBuf.includes(0)) continue;
      const content = contentBuf.toString("utf8");
      if (entry.relPath === "out/renderer/ui/index.html") {
        capturedTexts.set(entry.relPath, content);
      }
      findPersonalPathLeaks(content, displayRel, problems);
    }
  } catch (error) {
    problems.push(`app.asar 解析失败：${error instanceof Error ? error.message : String(error)}`);
  } finally {
    if (handle !== undefined) {
      await handle.close().catch(() => undefined);
    }
  }
  return { asarFiles, capturedTexts };
}

const CORE_FFMPEG_DLL_GROUPS = [
  ["avcodec-"],
  ["avformat-"],
  ["avutil-"],
  ["avfilter-"],
  ["swscale-"],
  ["swresample-"],
  ["openh264"],
  ["libass-", "ass-"],
  ["libfreetype-", "freetype"],
  ["libfribidi-", "fribidi"],
  ["libharfbuzz-", "harfbuzz"],
  ["libxml2-"],
  ["libwinpthread-"],
  ["libgcc_s_seh-"],
  ["libstdc++-"],
];

async function defaultExecFfmpeg(exePath, args) {
  const { stdout, stderr } = await execFileAsync(exePath, args, {
    timeout: 10_000,
    maxBuffer: 4 * 1024 * 1024,
    windowsHide: true,
  });
  return `${stdout ?? ""}\n${stderr ?? ""}`;
}

/**
 * 审计解包运行目录 / 安装包目录。
 * 保持与既有 `auditUnpackedRuntime(directory)` 单参数调用向后兼容：
 * 默认只检查违规产物与服务子进程入口；完整发布门禁使用 `auditReleaseDirectory()`。
 */
export async function auditUnpackedRuntime(directory, options = {}) {
  const requireReleaseResources = options.requireReleaseResources === true;
  const requireLicenses = options.requireLicenses === true;
  const requireFfmpegConfig = options.requireFfmpegConfig === true;
  const requireFfmpegBinaries = options.requireFfmpegBinaries === true;
  const verifyFfmpegRuntime =
    options.verifyFfmpegRuntime ?? (requireFfmpegBinaries && process.platform === "win32");
  const execFfmpeg = options.execFfmpeg ?? defaultExecFfmpeg;

  if (!existsSync(directory)) {
    return {
      bytes: 0,
      files: [],
      asarFiles: [],
      problems: [`待审计目录不存在：${directory}`],
    };
  }

  const files = [];
  const problems = [];
  let bytes = 0;

  async function walk(current) {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const target = path.join(current, entry.name);
      const rel = path.relative(directory, target).replaceAll("\\", "/");
      let entryStat;
      try {
        entryStat = await lstat(target);
      } catch (error) {
        problems.push(`无法读取发布目录条目：${rel}（${error instanceof Error ? error.message : String(error)}）`);
        continue;
      }
      if (entryStat.isSymbolicLink()) {
        problems.push(`禁止随包包含符号链接或损坏链接：${rel}`);
        continue;
      }
      if (entryStat.isDirectory()) {
        await walk(target);
      } else {
        files.push(rel);
        bytes += entryStat.size;
      }
    }
  }

  await walk(directory);

  const fileSet = new Set(files);

  for (const file of files) {
    if (FORBIDDEN_UNPACKED_PATH_RE.test(file)) {
      problems.push(`禁止随包分发的文件或目录：${file}`);
    }
    if (FORBIDDEN_EXECUTABLE_RE.test(file)) {
      problems.push(`禁止随包分发的外部可执行文件：${file}`);
    }
    if (FORBIDDEN_CODEC_BINARY_RE.test(path.posix.basename(file))) {
      problems.push(`禁止随包包含非 LGPL 编解码器文件：${file}`);
    }
  }

  if (requireReleaseResources) {
    for (const requiredFile of [
      "resources/app.asar",
      "resources/app.asar.unpacked/out/main/main.js",
      "resources/app.asar.unpacked/out/main/service-child.mjs",
      "resources/app.asar.unpacked/out/main/mcp-entry.mjs",
      "resources/icon.png",
      "resources/packs/official-ai-video/pack.yaml",
      "resources/WORKFLOW_OVERVIEW.md",
    ]) {
      if (!fileSet.has(requiredFile)) {
        problems.push(`缺少发布必需资源：${requiredFile}`);
      }
    }
  } else {
    if (!files.some((file) => file.endsWith("out/main/service-child.mjs"))) {
      problems.push("缺少服务子进程入口");
    }
    if (!files.some((file) => file.endsWith("out/main/mcp-entry.mjs"))) {
      problems.push("缺少随包 MCP 入口");
    }
  }

  let asarFiles = [];
  let asarCapturedTexts = new Map();
  if (fileSet.has("resources/app.asar")) {
    const scanResult = await scanAsarArchive(path.join(directory, "resources", "app.asar"), problems);
    asarFiles = scanResult.asarFiles;
    asarCapturedTexts = scanResult.capturedTexts;
    if (requireReleaseResources) {
      const asarFileSet = new Set(asarFiles);
      for (const requiredAsarEntry of [
        "package.json",
        "out/preload/preload.cjs",
        "out/renderer/ui/index.html",
      ]) {
        if (!asarFileSet.has(requiredAsarEntry)) {
          problems.push(`app.asar 缺少必需发布产物：resources/app.asar/${requiredAsarEntry}`);
        }
      }
      const uiIndexHtml = asarCapturedTexts.get("out/renderer/ui/index.html");
      if (uiIndexHtml !== undefined) {
        auditProductionUiCsp(uiIndexHtml, "resources/app.asar/out/renderer/ui/index.html", problems);
      }
    }
  }

  if (requireLicenses) {
    for (const licenseFile of REQUIRED_LICENSE_FILES) {
      const rel = `resources/LICENSES/${licenseFile}`;
      if (!fileSet.has(rel)) {
        problems.push(`缺少法定许可文件：${rel}`);
        continue;
      }
      const content = await readFile(path.join(directory, rel), "utf8");
      if (content.trim().length === 0) {
        problems.push(`许可文件内容为空：${rel}`);
        continue;
      }
      if (licenseFile === "FreeType-FTL.txt" && !content.includes("The FreeType Project")) {
        problems.push(`FreeType 许可缺少官方版权声明（The FreeType Project）：${rel}`);
      }
      if (
        licenseFile === "FFMPEG-SOURCES-AND-BUILD.md" &&
        (!content.includes("FFmpeg") || !content.includes("--disable-gpl"))
      ) {
        problems.push(`FFMPEG-SOURCES-AND-BUILD.md 缺少 FFmpeg 或 --disable-gpl 声明：${rel}`);
      }
      if (licenseFile === "LGPL-2.1.txt" && !content.includes("GNU LESSER GENERAL PUBLIC LICENSE")) {
        problems.push(`LGPL-2.1.txt 缺少 GNU LESSER GENERAL PUBLIC LICENSE 正文：${rel}`);
      }
      if (licenseFile === "libxml2-MIT.txt" && !content.includes("Daniel Veillard")) {
        problems.push(`libxml2-MIT.txt 缺少官方版权声明（Daniel Veillard）：${rel}`);
      }
    }
  }

  if (requireFfmpegConfig) {
    const buildConfigRel = "resources/ffmpeg/win32-x64/BUILD_CONFIG.txt";
    if (!fileSet.has(buildConfigRel)) {
      problems.push(`缺少 FFmpeg 构建配置清单：${buildConfigRel}`);
    } else {
      const configText = await readFile(path.join(directory, buildConfigRel), "utf8");
      for (const requiredFlag of ["--disable-gpl", "--disable-nonfree", "--enable-shared", "--disable-static"]) {
        if (!configText.includes(requiredFlag)) {
          problems.push(`BUILD_CONFIG.txt 缺少必需纯 LGPL 编译参数 ${requiredFlag}`);
        }
      }
      for (const forbiddenPattern of FORBIDDEN_BUILD_CONFIG_PATTERNS) {
        if (forbiddenPattern.test(configText)) {
          problems.push(`BUILD_CONFIG.txt 检测到禁止的 GPL/nonfree 标记（${forbiddenPattern.source}）`);
        }
      }
    }

    for (const rel of files) {
      if (rel.startsWith("resources/ffmpeg/") && (rel.endsWith(".txt") || rel.endsWith(".md"))) {
        if (rel === buildConfigRel) continue;
        const text = await readFile(path.join(directory, rel), "utf8");
        for (const forbiddenPattern of FORBIDDEN_BUILD_CONFIG_PATTERNS) {
          if (forbiddenPattern.test(text)) {
            problems.push(`${rel} 检测到禁止的 GPL/nonfree 标记（${forbiddenPattern.source}）`);
          }
        }
      }
    }
  }

  if (requireReleaseResources || requireLicenses || requireFfmpegConfig) {
    for (const rel of files) {
      if (!shouldScanFileForLeaks(rel)) continue;
      const content = await readFile(path.join(directory, rel), "utf8");
      findPersonalPathLeaks(content, rel, problems);
    }
  }

  if (requireFfmpegBinaries) {
    const binPrefix = "resources/ffmpeg/win32-x64/bin/";
    const fontsPrefix = "resources/ffmpeg/win32-x64/fonts/";
    const buildConfigRel = "resources/ffmpeg/win32-x64/BUILD_CONFIG.txt";
    if (fileSet.has(buildConfigRel)) {
      const configText = await readFile(path.join(directory, buildConfigRel), "utf8");
      if (/^\s*STATUS\s*=\s*ci-staged-at-release\s*$/imu.test(configText)) {
        problems.push(`BUILD_CONFIG.txt 仍为未构建占位状态（STATUS=ci-staged-at-release），不可随正式 FFmpeg 二进制发布：${buildConfigRel}`);
      }
    }
    const hasFfmpegExe = fileSet.has(`${binPrefix}ffmpeg.exe`);
    if (!hasFfmpegExe) {
      problems.push(`缺少随包 FFmpeg 可执行文件：${binPrefix}ffmpeg.exe`);
    }
    const binDllNames = files
      .filter((rel) => rel.startsWith(binPrefix) && rel.toLowerCase().endsWith(".dll"))
      .map((rel) => path.posix.basename(rel).toLowerCase());

    for (const group of CORE_FFMPEG_DLL_GROUPS) {
      if (!binDllNames.some((name) => group.some((prefix) => name.startsWith(prefix)))) {
        problems.push(`缺少随包 FFmpeg/字幕核心共享库（${group.map((prefix) => `${prefix}*.dll`).join(" / ")}）`);
      }
    }
    for (const dllName of binDllNames) {
      if (FORBIDDEN_CODEC_BINARY_RE.test(dllName) || /(?:^|[^a-z])gpl(?:[^a-z]|$)/iu.test(dllName)) {
        problems.push(`bin/ 包含疑似 GPL 或受限编解码动态库：${dllName}`);
      }
    }
    const hasBundledFont = files.some(
      (rel) => rel.startsWith(fontsPrefix) && (rel.toLowerCase().endsWith(".otf") || rel.toLowerCase().endsWith(".ttf")),
    );
    if (!hasBundledFont) {
      problems.push(`缺少随包中文字体文件（${fontsPrefix}*.otf|*.ttf）`);
    }
    if (verifyFfmpegRuntime && hasFfmpegExe) {
      const ffmpegExePath = path.join(directory, "resources", "ffmpeg", "win32-x64", "bin", "ffmpeg.exe");
      try {
        const buildconfOut = await execFfmpeg(ffmpegExePath, ["-hide_banner", "-buildconf"]);
        if (!buildconfOut.includes("--disable-gpl") || !buildconfOut.includes("--disable-nonfree")) {
          problems.push("随包 ffmpeg.exe -buildconf 缺少必需纯 LGPL 编译参数（--disable-gpl / --disable-nonfree）");
        }
        for (const forbiddenPattern of FORBIDDEN_BUILD_CONFIG_PATTERNS) {
          if (forbiddenPattern.test(buildconfOut)) {
            problems.push(`随包 ffmpeg.exe -buildconf 检测到禁止的 GPL/nonfree 标记（${forbiddenPattern.source}）`);
          }
        }
        const encodersOut = await execFfmpeg(ffmpegExePath, ["-hide_banner", "-encoders"]);
        if (FORBIDDEN_RUNTIME_ENCODER_RE.test(encodersOut)) {
          problems.push("随包 ffmpeg.exe -encoders 检测到禁止的非 LGPL 编码器（libx264/libx265/libfdk_aac/libxvid/libfaac）");
        }
      } catch (error) {
        problems.push(
          `随包 ffmpeg.exe 运行时纯 LGPL 核验失败：${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }

  return { bytes, files, asarFiles, problems };
}

/** 发布级强门禁：默认同时校验发布目录结构、9 份 LICENSES 与 BUILD_CONFIG.txt。 */
export async function auditReleaseDirectory(unpackedDir, options = {}) {
  return auditUnpackedRuntime(unpackedDir, {
    requireReleaseResources: true,
    requireLicenses: true,
    requireFfmpegConfig: true,
    requireFfmpegBinaries: false,
    ...options,
  });
}
