#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_ROOT_DIR = path.resolve(__dirname, "..");

export const REGISTERED_ASSETS = {
  ".github/assets/banner.png": {
    attribution: "project-authored",
    license: "Repository license",
    purpose: "English repository README hero banner",
  },
  ".github/assets/banner-zh.png": {
    attribution: "project-authored",
    license: "Repository license",
    purpose: "Simplified Chinese repository README hero banner",
  },
  ".github/assets/logo.png": {
    attribution: "project-authored",
    license: "Repository license",
    purpose: "Repository emblem and social preview logo",
  },
  "apps/desktop/build/icon.png": {
    attribution: "project-authored",
    license: "Repository license",
    purpose: "CraneFilm Desktop application window and installer icon",
  },
  "apps/desktop/build/icon.ico": {
    attribution: "project-authored",
    license: "Repository license",
    purpose: "CraneFilm Desktop Windows application and NSIS installer icon",
  },
  "apps/desktop/src/ui/assets/logo.svg": {
    attribution: "project-authored",
    license: "Repository license",
    purpose: "CraneFilm Desktop vector brand emblem",
  },
  "apps/desktop/src/ui/assets/all-references-fan.png": {
    attribution: "project-authored",
    license: "Repository license",
    purpose: "Desktop workbench reference fan illustration",
  },
  "apps/desktop/src/ui/assets/empty-reference-frame.png": {
    attribution: "project-authored",
    license: "Repository license",
    purpose: "Desktop workbench empty reference frame illustration",
  },
  "docs/public/logo.svg": {
    attribution: "project-authored",
    license: "Repository license",
    purpose: "VitePress documentation site vector logo",
  },
  "docs/en/contributors/assets/cranefilm-detailed-process.svg": {
    attribution: "project-authored",
    license: "Repository license",
    purpose: "Public English contributor documentation workflow diagram",
  },
  "docs/zh/contributors/assets/cranefilm-detailed-process.svg": {
    attribution: "project-authored",
    license: "Repository license",
    purpose: "Public contributor documentation workflow diagram",
  },
};

const BINARY_EXTENSIONS = new Set([
  ".exe",
  ".dll",
  ".dylib",
  ".so",
  ".dmg",
  ".nsis",
  ".msi",
  ".pkg",
  ".node",
  ".wasm",
  ".appimage",
  ".deb",
  ".rpm",
  ".jar",
  ".mp4",
  ".mov",
  ".mp3",
  ".wav",
  ".zip",
  ".gz",
  ".pdf",
]);

const ASSET_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".gif",
  ".ico",
  ".icns",
  ".ttf",
  ".otf",
  ".woff",
  ".woff2",
  ".eot",
  ".svg",
]);

const SKIP_TEXT_EXTENSIONS = new Set([
  ...BINARY_EXTENSIONS,
  ...[...ASSET_EXTENSIONS].filter((ext) => ext !== ".svg"),
]);

const PUB02_WHITELIST = new Set([
  ".gitignore",
  "packs/official-ai-video/checks/link-rules.yaml",
  "scripts/audit-public-release.mjs",
  "scripts/audit-public-release.test.mjs",
]);

const PUB05_WHITELIST = new Set([
  "scripts/audit-public-release.mjs",
  "scripts/audit-public-release.test.mjs",
]);

const TEST_PLACEHOLDER_USERS = new Set([
  "example",
  "person",
  "someone",
  "user",
  "u",
  "xxx",
]);

const PLACEHOLDER_HOSTS = new Set([
  "localhost",
  "127.0.0.1",
  "0.0.0.0",
  "::1",
  "example.com",
  "example.org",
  "example.net",
  "example.invalid",
]);

const KNOWN_TEXT_EXTENSIONS = new Set([
  ".md",
  ".txt",
  ".js",
  ".mjs",
  ".cjs",
  ".ts",
  ".tsx",
  ".jsx",
  ".json",
  ".yaml",
  ".yml",
  ".toml",
  ".xml",
  ".svg",
  ".html",
  ".htm",
  ".css",
  ".scss",
  ".sh",
  ".bash",
  ".zsh",
  ".ps1",
  ".bat",
  ".cmd",
  ".py",
  ".rs",
  ".go",
  ".sql",
  ".csv",
  ".tsv",
  ".ini",
  ".cfg",
  ".conf",
  ".env",
]);

const WINDOWS_DRIVE_PERSONAL_RE =
  /(?:^|[^A-Za-z0-9+.-])([A-Za-z]:(?:\\\\|[\\/](?!\/))(?:project|develop-G|software|Users|worktree)(?=$|[^A-Za-z0-9_-]))/gi;
const WINDOWS_DRIVE_DEV_DIR_RE =
  /(?:^|[^A-Za-z0-9+.-])([A-Za-z]:(?:\\\\|[\\/](?!\/))(?:workspace|dev|code|repos?|projects)(?=$|[^A-Za-z0-9_-]))/gi;
const UNIX_HOME_RE = /(?:^|[^A-Za-z0-9_.-])((?:\/Users\/|\/home\/)[A-Za-z0-9._-]+)/gi;
const WSL_HOME_RE = /(?:^|[^A-Za-z0-9_.-])(\/mnt\/[a-z]\/(?:Users|home)\/[A-Za-z0-9._-]+)/gi;
const UNIX_ROOT_RE = /(?:^|[^A-Za-z0-9_.-])(\/root\/[A-Za-z0-9._-]+)/gi;
const WINDOWS_APPDATA_RE = /AppData(?:\\\\|[\\/])(?:Local|Roaming)/gi;

const SVG_ACTIVE_CONTENT_RE = /(?:<script\b|\bjavascript:|\bon(?:load|error|click|mouseover|focus)\s*=)/i;

const PUB02_TEXT_RE =
  /(?:docs(?:\\\\|[\\/])local-only|(?:ai-video-workflow|cranefilm)-worktree|desktop-discussion|EchoFrame|DokiTV|Mimosa)/gi;

const OPENAI_KEY_RE = /\bsk-(?:proj-|svcacct-|ant-)?[A-Za-z0-9_-]{20,}/g;
const GOOGLE_KEY_RE = /\bAIza[0-9A-Za-z\-_]{30,}/g;
const GITHUB_TOKEN_RE = /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g;
const PRIVATE_KEY_RE = /-----BEGIN (?:[A-Z0-9 ]*PRIVATE KEY|PGP PRIVATE KEY BLOCK)-----/g;
const CREDENTIAL_URL_RE =
  /(?:https?|postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|rediss?|ftp|ftps|ssh|git|wss?|amqps?):\/\/[^/\s:@"'`<>]+:[^/\s@"'`<>]+@([A-Za-z0-9.-]+|\[[0-9A-Fa-f:]+\])/gi;

const PUB05_PATTERNS = [
  { label: "Invoke-Expression", regex: /\bInvoke-Expression\b/i },
  { label: "PowerShell iex", regex: /(?<![A-Za-z0-9_])iex(?:\s+|\()/i },
  {
    label: "remote pipe shell",
    regex: /\b(?:curl|wget)\b[^\r\n]*\|[^\r\n]*\b(?:sh|bash|zsh|dash|ksh|ash|pwsh|powershell)\b/i,
  },
  {
    label: "PowerShell web-to-iex pipe",
    regex: /\b(?:Invoke-WebRequest|iwr|irm)\b[^\r\n]*\|[^\r\n]*\b(?:iex|Invoke-Expression)\b/i,
  },
];

function toPosix(relPath) {
  return relPath.split(path.sep).join("/");
}

export function isDevDeferredPath(relPath) {
  const normalized = toPosix(relPath);
  return normalized === "AGENTS.md" || normalized.startsWith("docs/context-engineering/");
}

function isTestFile(relPath) {
  const normalized = toPosix(relPath);
  return /\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(normalized);
}

function isPlaceholderHost(rawHost) {
  const host = rawHost.toLowerCase().replace(/^\[|\]$/g, "");
  if (PLACEHOLDER_HOSTS.has(host)) return true;
  return (
    host.endsWith(".example.com") ||
    host.endsWith(".example.org") ||
    host.endsWith(".example.net") ||
    host.endsWith(".example") ||
    host.endsWith(".invalid") ||
    host.endsWith(".test") ||
    host.endsWith(".localhost")
  );
}

export function resolveGitBinary(env = process.env) {
  if (env.GIT_BIN?.trim()) return env.GIT_BIN.trim();
  try {
    execFileSync("git", ["--version"], { stdio: "ignore" });
    return "git";
  } catch {
    if (process.platform === "win32") {
      const candidates = [
        env.ProgramFiles && path.join(env.ProgramFiles, "Git", "cmd", "git.exe"),
        env["ProgramFiles(x86)"] && path.join(env["ProgramFiles(x86)"], "Git", "cmd", "git.exe"),
        env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, "Programs", "Git", "cmd", "git.exe"),
      ].filter(Boolean);
      for (const candidate of candidates) {
        if (fs.existsSync(candidate)) return candidate;
      }
    }
    throw new Error("未找到 git 可执行文件；请确认 git 在 PATH 中或通过环境变量 GIT_BIN 指定。");
  }
}

export function listTrackedFiles(rootDir, env = process.env) {
  const gitBin = resolveGitBinary(env);
  const raw = execFileSync(gitBin, ["ls-files", "-z"], {
    cwd: rootDir,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
  return raw
    .split("\0")
    .filter(Boolean)
    .map((entry) => toPosix(entry));
}

function decodeUtf16Be(buf) {
  const usable = buf.length - (buf.length % 2);
  const swapped = Buffer.allocUnsafe(usable);
  for (let i = 0; i < usable; i += 2) {
    swapped[i] = buf[i + 1];
    swapped[i + 1] = buf[i];
  }
  return swapped.toString("utf16le");
}

function readTextIfNotBinary(fullPath, relPath) {
  const ext = path.extname(relPath).toLowerCase();
  if (SKIP_TEXT_EXTENSIONS.has(ext)) return { text: null, unexpectedNul: false };
  let stat;
  try {
    stat = fs.lstatSync(fullPath);
  } catch {
    return { text: null, unexpectedNul: false };
  }
  if (stat.isSymbolicLink() || !stat.isFile()) return { text: null, unexpectedNul: false };
  const buf = fs.readFileSync(fullPath);
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return { text: buf.subarray(2).toString("utf16le").replace(/\0/g, ""), unexpectedNul: false };
  }
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    return { text: decodeUtf16Be(buf.subarray(2)).replace(/\0/g, ""), unexpectedNul: false };
  }
  if (buf.includes(0)) {
    if (KNOWN_TEXT_EXTENSIONS.has(ext)) {
      return { text: buf.toString("utf8").replace(/\0/g, ""), unexpectedNul: true };
    }
    return { text: null, unexpectedNul: false };
  }
  return { text: buf.toString("utf8"), unexpectedNul: false };
}

function addFinding(findings, { rule, file, line = null, message, snippet = null }, strict) {
  const deferred = !strict && isDevDeferredPath(file);
  findings.push({
    rule,
    file,
    line,
    message,
    snippet,
    severity: deferred ? "deferred" : "blocking",
  });
}

function checkPub01(findings, relPath, lines, strict) {
  const inTest = isTestFile(relPath);

  for (let idx = 0; idx < lines.length; idx += 1) {
    const lineText = lines[idx];
    const lineNum = idx + 1;

    for (const match of lineText.matchAll(WINDOWS_DRIVE_PERSONAL_RE)) {
      const token = match[1];
      const matchStart = (match.index ?? 0) + match[0].indexOf(token);
      if (inTest && /Users$/i.test(token)) {
        const tail = lineText.slice(matchStart);
        const userMatch = tail.match(/^[A-Za-z]:(?:\\\\|[\\/])Users(?:\\\\|[\\/])([A-Za-z0-9._-]+)/i);
        if (userMatch && TEST_PLACEHOLDER_USERS.has(userMatch[1].toLowerCase())) {
          continue;
        }
      }
      addFinding(
        findings,
        {
          rule: "PUB-01",
          file: relPath,
          line: lineNum,
          message: `命中本机盘符/个人目录路径 (${token})`,
          snippet: lineText.trim().slice(0, 160),
        },
        strict
      );
      break;
    }

    if (!inTest) {
      for (const match of lineText.matchAll(WINDOWS_DRIVE_DEV_DIR_RE)) {
        const token = match[1];
        addFinding(
          findings,
          {
            rule: "PUB-01",
            file: relPath,
            line: lineNum,
            message: `命中本机盘符开发目录路径 (${token})`,
            snippet: lineText.trim().slice(0, 160),
          },
          strict
        );
        break;
      }
    }

    for (const match of lineText.matchAll(UNIX_HOME_RE)) {
      const token = match[1];
      if (inTest) {
        const userMatch = token.match(/^\/(?:Users|home)\/([A-Za-z0-9._-]+)/i);
        if (userMatch && TEST_PLACEHOLDER_USERS.has(userMatch[1].toLowerCase())) {
          continue;
        }
      }
      addFinding(
        findings,
        {
          rule: "PUB-01",
          file: relPath,
          line: lineNum,
          message: `命中本机宿主目录路径 (${token})`,
          snippet: lineText.trim().slice(0, 160),
        },
        strict
      );
      break;
    }

    for (const match of lineText.matchAll(WSL_HOME_RE)) {
      const token = match[1];
      if (inTest) {
        const userMatch = token.match(/^\/mnt\/[a-z]\/(?:Users|home)\/([A-Za-z0-9._-]+)/i);
        if (userMatch && TEST_PLACEHOLDER_USERS.has(userMatch[1].toLowerCase())) {
          continue;
        }
      }
      addFinding(
        findings,
        {
          rule: "PUB-01",
          file: relPath,
          line: lineNum,
          message: `命中本机 WSL 宿主目录路径 (${token})`,
          snippet: lineText.trim().slice(0, 160),
        },
        strict
      );
      break;
    }

    for (const match of lineText.matchAll(UNIX_ROOT_RE)) {
      const token = match[1];
      addFinding(
        findings,
        {
          rule: "PUB-01",
          file: relPath,
          line: lineNum,
          message: `命中本机 root 宿主目录路径 (${token})`,
          snippet: lineText.trim().slice(0, 160),
        },
        strict
      );
      break;
    }

    for (const match of lineText.matchAll(WINDOWS_APPDATA_RE)) {
      const matchStart = match.index ?? 0;
      if (inTest) {
        const prefix = lineText.slice(0, matchStart);
        const placeholderPrefix = prefix.match(
          /[A-Za-z]:(?:\\\\|[\\/])Users(?:\\\\|[\\/])([A-Za-z0-9._-]+)(?:\\\\|[\\/])$/i
        );
        if (placeholderPrefix && TEST_PLACEHOLDER_USERS.has(placeholderPrefix[1].toLowerCase())) {
          continue;
        }
      }
      addFinding(
        findings,
        {
          rule: "PUB-01",
          file: relPath,
          line: lineNum,
          message: `命中本机 AppData 目录路径 (${match[0]})`,
          snippet: lineText.trim().slice(0, 160),
        },
        strict
      );
      break;
    }
  }
}

const FORBIDDEN_SENSITIVE_BASENAMES = new Set([
  "open_source_product_build_plan.md",
  "soul.md",
  "user.md",
  "desktop.ini",
  ".ds_store",
  "thumbs.db",
]);

function checkPub02Path(findings, relPath, strict) {
  const lowerRel = relPath.toLowerCase();
  const baseName = path.posix.basename(lowerRel);
  if (
    lowerRel.startsWith(".cranefilm/") ||
    lowerRel.includes("/.cranefilm/") ||
    lowerRel.startsWith(".avw/") ||
    lowerRel.includes("/.avw/") ||
    lowerRel.startsWith(".libtv/") ||
    lowerRel.includes("/.libtv/") ||
    lowerRel.startsWith(".mimosa/") ||
    lowerRel.includes("/.mimosa/") ||
    lowerRel.startsWith("docs/local-only/") ||
    lowerRel.startsWith("docs/plans/") ||
    lowerRel.startsWith("docs/context-engineering/record/")
  ) {
    addFinding(
      findings,
      {
        rule: "PUB-02",
        file: relPath,
        message: "受跟踪路径落在私有/本地状态或内部规划目录",
      },
      strict
    );
    return;
  }

  if (FORBIDDEN_SENSITIVE_BASENAMES.has(baseName)) {
    addFinding(
      findings,
      {
        rule: "PUB-02",
        file: relPath,
        message: `禁止提交内部草稿或系统杂项文件 (${baseName})`,
      },
      strict
    );
    return;
  }

  if (lowerRel.endsWith(".pem") || lowerRel.endsWith(".key")) {
    addFinding(
      findings,
      {
        rule: "PUB-02",
        file: relPath,
        message: `禁止提交私钥或证书文件 (${baseName})`,
      },
      strict
    );
    return;
  }

  if (
    (baseName === ".env" || baseName.startsWith(".env.")) &&
    !/\.(?:example|sample|template)$/i.test(baseName)
  ) {
    addFinding(
      findings,
      {
        rule: "PUB-02",
        file: relPath,
        message: `禁止提交环境密钥文件 (${baseName})`,
      },
      strict
    );
  }
}

function checkPub02Text(findings, relPath, lines, strict) {
  if (PUB02_WHITELIST.has(relPath)) return;
  for (let idx = 0; idx < lines.length; idx += 1) {
    const lineText = lines[idx];
    const matches = [...lineText.matchAll(PUB02_TEXT_RE)];
    if (matches.length > 0) {
      addFinding(
        findings,
        {
          rule: "PUB-02",
          file: relPath,
          line: idx + 1,
          message: `命中私有黑名单引用 (${matches[0][0]})`,
          snippet: lineText.trim().slice(0, 160),
        },
        strict
      );
    }
  }
}

function checkPub03(findings, relPath, lines, strict) {
  for (let idx = 0; idx < lines.length; idx += 1) {
    const lineText = lines[idx];
    const lineNum = idx + 1;

    for (const [label, regex] of [
      ["OpenAI/API Key (sk-...)", OPENAI_KEY_RE],
      ["Google API Key (AIza...)", GOOGLE_KEY_RE],
      ["GitHub Token (gh*)", GITHUB_TOKEN_RE],
      ["私钥块 (PRIVATE KEY)", PRIVATE_KEY_RE],
    ]) {
      const hits = [...lineText.matchAll(regex)];
      if (hits.length > 0) {
        addFinding(
          findings,
          {
            rule: "PUB-03",
            file: relPath,
            line: lineNum,
            message: `疑似敏感凭据或私钥模式: ${label}`,
            snippet: lineText.trim().slice(0, 120),
          },
          strict
        );
      }
    }

    for (const match of lineText.matchAll(CREDENTIAL_URL_RE)) {
      const host = match[1];
      if (!isPlaceholderHost(host)) {
        addFinding(
          findings,
          {
            rule: "PUB-03",
            file: relPath,
            line: lineNum,
            message: `命中含口令凭据 URL (host: ${host})`,
            snippet: lineText.trim().slice(0, 120),
          },
          strict
        );
      }
    }
  }
}

function checkPub04(findings, relPath, strict) {
  const ext = path.extname(relPath).toLowerCase();
  if (BINARY_EXTENSIONS.has(ext)) {
    addFinding(
      findings,
      {
        rule: "PUB-04",
        file: relPath,
        message: `禁止提交预编译二进制文件 (${ext})`,
      },
      strict
    );
  }
  const lowerRel = relPath.toLowerCase();
  if (lowerRel === "fix_plan.md" || lowerRel.startsWith("apps/desktop/docs/")) {
    addFinding(
      findings,
      {
        rule: "PUB-04",
        file: relPath,
        message: "内部修复计划或阶段自测稿不得保留在公开仓库跟踪中",
      },
      strict
    );
  }
}

function checkSvgSafety(findings, relPath, lines, strict) {
  if (path.extname(relPath).toLowerCase() !== ".svg") return;
  for (let idx = 0; idx < lines.length; idx += 1) {
    const lineText = lines[idx];
    const match = lineText.match(SVG_ACTIVE_CONTENT_RE);
    if (match) {
      addFinding(
        findings,
        {
          rule: "PUB-05",
          file: relPath,
          line: idx + 1,
          message: `SVG 资产禁止包含可执行脚本或内联事件处理器 (${match[0]})`,
          snippet: lineText.trim().slice(0, 160),
        },
        strict
      );
    }
  }
}

function checkPub05(findings, relPath, lines, strict) {
  if (PUB05_WHITELIST.has(relPath)) return;
  const isPsFile = /\.(?:ps1|psm1|psd1)$/i.test(relPath);
  const isMarkdown = /\.(?:md|mdx|markdown)$/i.test(relPath);
  let inFence = false;
  let fenceMarker = "";
  let fenceLength = 0;
  let inPowerShellFence = false;

  const isFenceCloseLine = (line) => {
    if (!inFence) return false;
    const closeMatch = line.match(/^[ ]{0,3}(`{3,}|~{3,})[ \t]*$/);
    return Boolean(closeMatch && closeMatch[1][0] === fenceMarker && closeMatch[1].length >= fenceLength);
  };

  let idx = 0;
  while (idx < lines.length) {
    const startLineNum = idx + 1;
    const rawLine = lines[idx];

    if (isMarkdown) {
      if (inFence) {
        if (isFenceCloseLine(rawLine)) {
          inFence = false;
          fenceMarker = "";
          fenceLength = 0;
          inPowerShellFence = false;
          idx += 1;
          continue;
        }
      } else {
        const openMatch = rawLine.match(/^[ ]{0,3}(`{3,}|~{3,})(.*)$/);
        if (openMatch) {
          const markerChar = openMatch[1][0];
          const info = openMatch[2] ?? "";
          if (markerChar === "~" || !info.includes("`")) {
            inFence = true;
            fenceMarker = markerChar;
            fenceLength = openMatch[1].length;
            inPowerShellFence = /^\s*(?:powershell|pwsh)(?:\s|$)/i.test(info);
            idx += 1;
            continue;
          }
        }
      }
    }

    const allowBacktickContinuation = isPsFile || inPowerShellFence;
    const continuationRe = allowBacktickContinuation ? /(?:\\|`)[ \t]*$/ : /\\[ \t]*$/;

    let combined = rawLine;
    while (continuationRe.test(combined) && idx + 1 < lines.length) {
      if (isMarkdown && inFence && isFenceCloseLine(lines[idx + 1])) {
        break;
      }
      idx += 1;
      combined = combined.replace(continuationRe, " ") + lines[idx].trimStart();
    }
    for (const pattern of PUB05_PATTERNS) {
      if (pattern.regex.test(combined)) {
        addFinding(
          findings,
          {
            rule: "PUB-05",
            file: relPath,
            line: startLineNum,
            message: `命中无校验远程管道安装/执行语法 (${pattern.label})`,
            snippet: combined.trim().slice(0, 160),
          },
          strict
        );
        break;
      }
    }
    idx += 1;
  }
}

const PUBLIC_ROOT_DOCS = new Set([
  "README.md",
  "README.zh-CN.md",
  "CONTRIBUTING.md",
  "CONTRIBUTING.zh-CN.md",
  "CODE_OF_CONDUCT.md",
  "SECURITY.md",
  "THIRD-PARTY-NOTICES.md",
  "CHANGELOG.md",
  "WORKFLOW_OVERVIEW.md",
  ".github/PULL_REQUEST_TEMPLATE.md",
  "docs/index.md",
]);

const PUBLIC_ROOT_DOCS_LOWER = new Set([...PUBLIC_ROOT_DOCS].map((docPath) => docPath.toLowerCase()));

function isPublicDoc(relPath) {
  const lowerRel = relPath.toLowerCase();
  if (lowerRel.startsWith("docs/.vitepress/") || lowerRel.includes("/.vitepress/")) {
    return false;
  }
  if (PUBLIC_ROOT_DOCS_LOWER.has(lowerRel)) return true;
  if (!lowerRel.endsWith(".md")) return false;
  return (
    lowerRel.startsWith("docs/zh/") ||
    lowerRel.startsWith("docs/en/") ||
    lowerRel.startsWith(".github/skills/") ||
    lowerRel.startsWith("packs/") ||
    lowerRel.startsWith("examples/")
  );
}

function stripInlineCodeSpansLine(line) {
  let result = "";
  let segStart = 0;
  let i = 0;
  while (i < line.length) {
    if (line[i] === "\\" && i + 1 < line.length && (line[i + 1] === "\\" || line[i + 1] === "`")) {
      i += 2;
      continue;
    }
    if (line[i] !== "`") {
      i += 1;
      continue;
    }
    const openStart = i;
    while (i < line.length && line[i] === "`") {
      i += 1;
    }
    const runLen = i - openStart;
    let search = i;
    let closeEnd = -1;
    while (search < line.length) {
      if (line[search] !== "`") {
        search += 1;
        continue;
      }
      const closeStart = search;
      while (search < line.length && line[search] === "`") {
        search += 1;
      }
      if (search - closeStart === runLen) {
        closeEnd = search;
        break;
      }
    }
    if (closeEnd !== -1) {
      if (openStart > segStart) {
        result += line.slice(segStart, openStart);
      }
      i = closeEnd;
      segStart = closeEnd;
    }
  }
  if (segStart < line.length) {
    result += line.slice(segStart);
  }
  return result;
}

function extractInlineMarkdownLinkTargets(line) {
  const targets = [];
  let sawOpenBracket = false;
  let i = 0;
  while (i < line.length) {
    if (line[i] === "\\" && i + 1 < line.length) {
      i += 2;
      continue;
    }
    if (line[i] === "[") {
      sawOpenBracket = true;
      i += 1;
      continue;
    }
    if (line[i] !== "]" || !sawOpenBracket) {
      i += 1;
      continue;
    }
    if (line[i + 1] !== "(") {
      i += 1;
      continue;
    }
    let cursor = i + 2;
    while (cursor < line.length && (line[cursor] === " " || line[cursor] === "\t")) {
      cursor += 1;
    }
    if (cursor >= line.length) {
      break;
    }
    let target = "";
    if (line[cursor] === "<") {
      cursor += 1;
      const destStart = cursor;
      while (cursor < line.length) {
        if (line[cursor] === "\\" && cursor + 1 < line.length) {
          cursor += 2;
          continue;
        }
        if (line[cursor] === ">") {
          target = line.slice(destStart, cursor).trim();
          cursor += 1;
          break;
        }
        cursor += 1;
      }
      if (target) {
        targets.push(target);
      }
      i = cursor;
      continue;
    }
    const destStart = cursor;
    let parenDepth = 0;
    let destEnd = -1;
    while (cursor < line.length) {
      const ch = line[cursor];
      if (ch === "\\" && cursor + 1 < line.length) {
        cursor += 2;
        continue;
      }
      if (ch === "(") {
        parenDepth += 1;
        cursor += 1;
        continue;
      }
      if (ch === ")") {
        if (parenDepth === 0) {
          destEnd = cursor;
          cursor += 1;
          break;
        }
        parenDepth -= 1;
        cursor += 1;
        continue;
      }
      if (ch === " " || ch === "\t") {
        destEnd = cursor;
        cursor += 1;
        break;
      }
      cursor += 1;
    }
    if (destEnd > destStart) {
      target = line.slice(destStart, destEnd).trim();
      if (target) {
        targets.push(target);
      }
    }
    i = Math.max(cursor, i + 1);
  }
  return targets;
}

function extractHtmlTagTargets(tagText) {
  const targets = [];
  for (const match of tagText.matchAll(
    /(?:^|\s)(?:href|src)\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s"'=<>`]+))/gi
  )) {
    const target = (match[1] ?? match[2] ?? match[3] ?? "").trim();
    if (target) targets.push(target);
  }
  return targets;
}

function extractDocLinks(content) {
  const lines = content.split(/\r?\n/);
  const links = [];
  let inFence = false;
  let fenceMarker = "";
  let fenceLength = 0;
  let htmlTagBuf = null;
  let htmlTagStartLine = 0;

  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx];
    if (inFence) {
      const closeMatch = line.match(/^[ ]{0,3}(`{3,}|~{3,})[ \t]*$/);
      if (closeMatch && closeMatch[1][0] === fenceMarker && closeMatch[1].length >= fenceLength) {
        inFence = false;
        fenceMarker = "";
        fenceLength = 0;
      }
      continue;
    }
    const openMatch = line.match(/^[ ]{0,3}(`{3,}|~{3,})(.*)$/);
    if (openMatch) {
      const markerChar = openMatch[1][0];
      const info = openMatch[2] ?? "";
      if (markerChar === "~" || !info.includes("`")) {
        inFence = true;
        fenceMarker = markerChar;
        fenceLength = openMatch[1].length;
        htmlTagBuf = null;
        continue;
      }
    }

    // Strip CommonMark inline code spans (handling escaped backticks and matched run lengths).
    const sanitized = stripInlineCodeSpansLine(line);
    for (const target of extractInlineMarkdownLinkTargets(sanitized)) {
      links.push({ line: idx + 1, target });
    }
    const refDefMatch = sanitized.match(/^[ ]{0,3}\[(?!\^)[^\]\r\n]+\]:[ \t]*(?:<([^>\r\n]+)>|([^\s\r\n]+))/);
    if (refDefMatch) {
      const target = (refDefMatch[1] ?? refDefMatch[2] ?? "").trim();
      if (target) links.push({ line: idx + 1, target });
    }

    // Extract single-line and multiline HTML <a ...> / <img ...> href/src targets.
    let scanPos = 0;
    while (scanPos < sanitized.length) {
      if (htmlTagBuf !== null) {
        const closeIdx = sanitized.indexOf(">", scanPos);
        if (closeIdx === -1) {
          htmlTagBuf += ` ${sanitized.slice(scanPos)}`;
          break;
        }
        htmlTagBuf += ` ${sanitized.slice(scanPos, closeIdx + 1)}`;
        for (const target of extractHtmlTagTargets(htmlTagBuf)) {
          links.push({ line: htmlTagStartLine, target });
        }
        htmlTagBuf = null;
        scanPos = closeIdx + 1;
        continue;
      }
      const rest = sanitized.slice(scanPos);
      const tagStartMatch = rest.match(/<(?:a|img)(?=\s|$)/i);
      if (!tagStartMatch || tagStartMatch.index === undefined) break;
      const absStart = scanPos + tagStartMatch.index;
      const closeIdx = sanitized.indexOf(">", absStart + tagStartMatch[0].length);
      if (closeIdx !== -1) {
        const tagSlice = sanitized.slice(absStart, closeIdx + 1);
        for (const target of extractHtmlTagTargets(tagSlice)) {
          links.push({ line: idx + 1, target });
        }
        scanPos = closeIdx + 1;
      } else {
        htmlTagBuf = sanitized.slice(absStart);
        htmlTagStartLine = idx + 1;
        break;
      }
    }
  }

  return links;
}

function isOutsideDir(anchorDir, targetPath) {
  const relFromAnchor = path.relative(anchorDir, targetPath);
  return (
    relFromAnchor === ".." ||
    relFromAnchor.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relFromAnchor)
  );
}

function isForbiddenDocTarget(relToRoot) {
  const lowerRel = relToRoot.toLowerCase();
  return (
    lowerRel === "docs/local-only" ||
    lowerRel.startsWith("docs/local-only/") ||
    lowerRel === "docs/context-engineering" ||
    lowerRel.startsWith("docs/context-engineering/") ||
    lowerRel === "docs/plans" ||
    lowerRel.startsWith("docs/plans/") ||
    lowerRel === "apps/desktop/docs" ||
    lowerRel.startsWith("apps/desktop/docs/") ||
    lowerRel === "fix_plan.md" ||
    lowerRel === ".cranefilm" ||
    lowerRel.startsWith(".cranefilm/") ||
    lowerRel === ".avw" ||
    lowerRel.startsWith(".avw/") ||
    lowerRel === ".libtv" ||
    lowerRel.startsWith(".libtv/")
  );
}

function hasSymlinkComponent(baseDir, targetPath) {
  const rel = path.relative(baseDir, targetPath);
  if (!rel || rel === "." || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    return false;
  }
  const parts = rel.split(path.sep);
  let current = baseDir;
  for (const part of parts) {
    current = path.join(current, part);
    let stat;
    try {
      stat = fs.lstatSync(current);
    } catch {
      return false;
    }
    if (stat.isSymbolicLink()) {
      return true;
    }
  }
  return false;
}

function resolveDocTarget(rootDir, docRelPath, rawTarget, trackedSet = null, trackedList = null) {
  let decoded = rawTarget;
  try {
    decoded = decodeURIComponent(rawTarget);
  } catch {
    decoded = rawTarget;
  }

  if (/^[A-Za-z]:(?:\\\\|[\\/])/.test(decoded)) {
    return { escapesRoot: true, exists: false, resolvedRelPath: decoded };
  }

  const isVitePressDoc = docRelPath.toLowerCase().startsWith("docs/");
  const docsDir = path.resolve(rootDir, "docs");
  const docsPublicDir = path.resolve(rootDir, "docs", "public");

  const anchorEntries = [];
  if (decoded.startsWith("/")) {
    const sub = decoded.replace(/^\/+/, "");
    if (isVitePressDoc) {
      anchorEntries.push({ anchorDir: docsDir, baseCandidate: path.resolve(docsDir, sub) });
      anchorEntries.push({ anchorDir: docsPublicDir, baseCandidate: path.resolve(docsPublicDir, sub) });
    } else {
      anchorEntries.push({ anchorDir: rootDir, baseCandidate: path.resolve(rootDir, sub) });
    }
  } else {
    anchorEntries.push({
      anchorDir: rootDir,
      baseCandidate: path.resolve(rootDir, path.dirname(docRelPath), decoded),
    });
  }

  let sawEscape = false;
  let escapedRelPath = "";
  let sawForbidden = false;
  let forbiddenRelPath = "";
  let sawSymlink = false;
  let symlinkRelPath = "";
  let sawUntrackedOrCaseMismatch = false;
  let untrackedRelPath = "";

  for (const { anchorDir, baseCandidate } of anchorEntries) {
    if (isOutsideDir(anchorDir, baseCandidate) || isOutsideDir(rootDir, baseCandidate)) {
      sawEscape = true;
      escapedRelPath = toPosix(path.relative(anchorDir, baseCandidate));
      continue;
    }

    const relToRoot = toPosix(path.relative(rootDir, baseCandidate));
    if (isForbiddenDocTarget(relToRoot)) {
      sawForbidden = true;
      forbiddenRelPath = relToRoot;
      continue;
    }

    const candidates = [
      baseCandidate,
      `${baseCandidate}.md`,
      path.join(baseCandidate, "index.md"),
    ];
    for (const candidate of candidates) {
      if (isOutsideDir(anchorDir, candidate) || isOutsideDir(rootDir, candidate)) {
        continue;
      }
      const candidateRelToRoot = toPosix(path.relative(rootDir, candidate));
      if (isForbiddenDocTarget(candidateRelToRoot)) {
        sawForbidden = true;
        forbiddenRelPath = candidateRelToRoot;
        continue;
      }
      if (hasSymlinkComponent(rootDir, candidate)) {
        sawSymlink = true;
        symlinkRelPath = candidateRelToRoot;
        continue;
      }
      let stat;
      try {
        stat = fs.lstatSync(candidate);
      } catch {
        continue;
      }
      if (stat.isSymbolicLink()) {
        sawSymlink = true;
        symlinkRelPath = candidateRelToRoot;
        continue;
      }
      if (stat.isFile()) {
        if (!trackedSet || trackedSet.has(candidateRelToRoot)) {
          return {
            exists: true,
            resolvedRelPath: candidateRelToRoot,
          };
        }
        sawUntrackedOrCaseMismatch = true;
        untrackedRelPath = candidateRelToRoot;
        continue;
      }
      if (
        candidate === baseCandidate &&
        !isVitePressDoc &&
        decoded.endsWith("/") &&
        stat.isDirectory()
      ) {
        const dirPrefix = `${candidateRelToRoot}/`;
        if (!trackedList || trackedList.some((entry) => entry.startsWith(dirPrefix))) {
          return {
            exists: true,
            resolvedRelPath: candidateRelToRoot,
          };
        }
        sawUntrackedOrCaseMismatch = true;
        untrackedRelPath = candidateRelToRoot;
      }
    }
  }

  if (sawSymlink) {
    return { symlinkTarget: true, exists: false, resolvedRelPath: symlinkRelPath };
  }
  if (sawForbidden) {
    return { forbiddenTarget: true, exists: false, resolvedRelPath: forbiddenRelPath };
  }
  if (sawEscape) {
    return { escapesRoot: true, exists: false, resolvedRelPath: escapedRelPath };
  }
  if (sawUntrackedOrCaseMismatch) {
    return { untrackedTarget: true, exists: false, resolvedRelPath: untrackedRelPath };
  }

  return {
    exists: false,
    resolvedRelPath: toPosix(path.relative(rootDir, anchorEntries[0].baseCandidate)),
  };
}

function checkPub06(findings, rootDir, relPath, content, strict, trackedSet = null, trackedList = null) {
  if (!isPublicDoc(relPath)) return;
  const links = extractDocLinks(content);
  for (const { line, target } of links) {
    if (
      target.startsWith("#") ||
      /^mailto:/i.test(target) ||
      /^https?:\/\//i.test(target)
    ) {
      continue;
    }

    if (/^file:\/\//i.test(target)) {
      addFinding(
        findings,
        {
          rule: "PUB-06",
          file: relPath,
          line,
          message: `对外文档禁止 file:// 链接 (${target})`,
        },
        strict
      );
      continue;
    }

    if (/^(?:vscode|cursor):\/\//i.test(target)) {
      addFinding(
        findings,
        {
          rule: "PUB-06",
          file: relPath,
          line,
          message: `对外文档禁止 IDE 专属 URI (${target})`,
        },
        strict
      );
      continue;
    }

    if (/^[A-Za-z]:(?:\\\\|[\\/])/.test(target)) {
      addFinding(
        findings,
        {
          rule: "PUB-06",
          file: relPath,
          line,
          message: `对外文档禁止盘符绝对路径链接 (${target})`,
        },
        strict
      );
      continue;
    }

    if (/^\/?docs\/local-only(?:\/|$)|^\/?local-only(?:\/|$)/i.test(target)) {
      addFinding(
        findings,
        {
          rule: "PUB-06",
          file: relPath,
          line,
          message: `对外文档禁止引用私有文档 (${target})`,
        },
        strict
      );
      continue;
    }

    const pathOnly = target.split("#")[0].split("?")[0].trim();
    if (!pathOnly) continue;

    const resolved = resolveDocTarget(rootDir, relPath, pathOnly, trackedSet, trackedList);
    if (resolved.escapesRoot) {
      addFinding(
        findings,
        {
          rule: "PUB-06",
          file: relPath,
          line,
          message: `对外文档链接越出仓库根目录 (${target})`,
        },
        strict
      );
      continue;
    }
    if (resolved.forbiddenTarget) {
      addFinding(
        findings,
        {
          rule: "PUB-06",
          file: relPath,
          line,
          message: `对外文档链接指向内部/已移出文档 (${target} -> ${resolved.resolvedRelPath})`,
        },
        strict
      );
      continue;
    }
    if (resolved.symlinkTarget) {
      addFinding(
        findings,
        {
          rule: "PUB-06",
          file: relPath,
          line,
          message: `对外文档禁止链接指向符号链接目标 (${target} -> ${resolved.resolvedRelPath})`,
        },
        strict
      );
      continue;
    }
    if (resolved.untrackedTarget) {
      addFinding(
        findings,
        {
          rule: "PUB-06",
          file: relPath,
          line,
          message: `对外文档相对链接目标未受 Git 跟踪或大小写不一致 (${target} -> ${resolved.resolvedRelPath})`,
        },
        strict
      );
      continue;
    }
    if (!resolved.exists) {
      addFinding(
        findings,
        {
          rule: "PUB-06",
          file: relPath,
          line,
          message: `对外文档相对链接目标不存在 (${target})`,
        },
        strict
      );
    }
  }
}

function checkPub07(findings, relPath, registeredAssets, strict) {
  const ext = path.extname(relPath).toLowerCase();
  if (!ASSET_EXTENSIONS.has(ext)) return;
  if (!Object.prototype.hasOwnProperty.call(registeredAssets, relPath)) {
    addFinding(
      findings,
      {
        rule: "PUB-07",
        file: relPath,
        message: "受跟踪媒体/字体/图示资产未在资产归属清单 (REGISTERED_ASSETS) 中登记",
      },
      strict
    );
  }
}

export function auditPublicRelease(options = {}) {
  const rootDir = path.resolve(options.rootDir ?? DEFAULT_ROOT_DIR);
  const strict = Boolean(options.strict);
  const env = options.env ?? process.env;
  const registeredAssets = options.registeredAssets ?? REGISTERED_ASSETS;
  const trackedFiles = options.trackedFiles ?? listTrackedFiles(rootDir, env);
  const normalizedTrackedFiles = trackedFiles.map((entry) => toPosix(entry));
  const trackedSet = new Set(normalizedTrackedFiles);

  const findings = [];
  let realRootDir = null;
  try {
    realRootDir = fs.realpathSync(rootDir);
  } catch {
    realRootDir = null;
  }

  for (const relPath of normalizedTrackedFiles) {
    checkPub02Path(findings, relPath, strict);
    checkPub04(findings, relPath, strict);
    checkPub07(findings, relPath, registeredAssets, strict);

    const fullPath = path.join(rootDir, ...relPath.split("/"));
    let entryStat = null;
    try {
      entryStat = fs.lstatSync(fullPath);
    } catch {
      entryStat = null;
    }
    let escapesRealRoot = false;
    if (realRootDir !== null && entryStat !== null) {
      try {
        escapesRealRoot = isOutsideDir(realRootDir, fs.realpathSync(fullPath));
      } catch {
        escapesRealRoot = true;
      }
    }
    if (entryStat?.isSymbolicLink() || hasSymlinkComponent(rootDir, fullPath) || escapesRealRoot) {
      addFinding(
        findings,
        {
          rule: "ZERO-SYMLINK",
          file: relPath,
          message: "受跟踪路径不得为符号链接（拒绝跟随读取）",
        },
        strict
      );
      continue;
    }

    const { text, unexpectedNul } = readTextIfNotBinary(fullPath, relPath);
    if (unexpectedNul) {
      addFinding(
        findings,
        {
          rule: "PUB-02",
          file: relPath,
          message: "已知文本文件包含意外 NUL 字节，已阻断以避免绕过扫描",
        },
        strict
      );
    }
    if (text === null) continue;

    const lines = text.split(/\r?\n/);
    checkPub01(findings, relPath, lines, strict);
    checkPub02Text(findings, relPath, lines, strict);
    checkPub03(findings, relPath, lines, strict);
    checkSvgSafety(findings, relPath, lines, strict);
    checkPub05(findings, relPath, lines, strict);
    checkPub06(findings, rootDir, relPath, text, strict, trackedSet, normalizedTrackedFiles);
  }

  const blocking = findings.filter((item) => item.severity === "blocking");
  const deferred = findings.filter((item) => item.severity === "deferred");

  return {
    ok: blocking.length === 0,
    strict,
    rootDir,
    scannedCount: trackedFiles.length,
    blocking,
    deferred,
    findings,
  };
}

function formatFinding(item) {
  const loc = item.line ? `${item.file}:${item.line}` : item.file;
  const tag = item.severity === "deferred" ? "DEFERRED(研发期暂缓)" : "BLOCK";
  return `  [${tag}] [${item.rule}] ${loc} — ${item.message}`;
}

function runCli() {
  const args = process.argv.slice(2);
  if (args.includes("--self-test")) {
    const testFiles = fs
      .readdirSync(__dirname)
      .filter((name) => name.endsWith(".test.mjs"))
      .sort()
      .map((name) => path.join(__dirname, name));
    execFileSync(process.execPath, ["--test", ...testFiles], { stdio: "inherit" });
    return;
  }

  const strict = args.includes("--strict");
  const jsonMode = args.includes("--json");
  let rootDir = DEFAULT_ROOT_DIR;
  const rootFlagIndex = args.indexOf("--root");
  if (rootFlagIndex !== -1 && args[rootFlagIndex + 1]) {
    rootDir = path.resolve(args[rootFlagIndex + 1]);
  }

  const result = auditPublicRelease({ rootDir, strict });

  if (jsonMode) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(
      `[audit:public-release] 模式=${strict ? "strict(零豁免)" : "default(研发期暂缓 AGENTS.md 与 docs/context-engineering/**)"} | 扫描受跟踪文件=${result.scannedCount}`
    );

    if (result.deferred.length > 0) {
      const deferredFiles = [...new Set(result.deferred.map((item) => item.file))];
      console.log(
        `[提醒] 以下研发期协作文件存在 ${result.deferred.length} 条待清理项（将在公开前 B4/R-4 清理；传入 --strict 时阻断）：`
      );
      for (const f of deferredFiles) {
        const count = result.deferred.filter((item) => item.file === f).length;
        console.log(`  [DEFERRED] ${f} (${count} 项)`);
      }
    }

    if (result.blocking.length > 0) {
      console.error(`[FAIL] 发现 ${result.blocking.length} 条阻断项：`);
      for (const item of result.blocking) {
        console.error(formatFinding(item));
      }
    } else {
      console.log("[PASS] 公开合规阻断项为 0。");
    }
  }

  if (!result.ok) {
    process.exitCode = 1;
  }
}

const isEntrypoint =
  process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isEntrypoint) {
  runCli();
}
