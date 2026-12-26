#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_ROOT_DIR = path.resolve(__dirname, "..");

export const ROOT_OPENSOURCE_FILES = [
  "LICENSE",
  "README.md",
  "README.zh-CN.md",
  "CONTRIBUTING.md",
  "CONTRIBUTING.zh-CN.md",
  "CODE_OF_CONDUCT.md",
  "SECURITY.md",
  "THIRD-PARTY-NOTICES.md",
  "CHANGELOG.md",
];

const IGNORED_FILE_NAMES = new Set([".DS_Store", "Thumbs.db", "desktop.ini"]);

export const DOCS_PARITY_EXTENSIONS = new Set([
  ".md",
  ".svg",
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
]);

const SYMLINK_SCAN_ROOTS = [
  "docs",
  ".github",
  "packs",
  "apps",
  "scripts",
  "scaffolds",
  "schemas",
  "examples",
  "test-projects",
];
const SYMLINK_SCAN_ROOT_SET = new Set(SYMLINK_SCAN_ROOTS);
const ROOT_SYMLINK_SKIP_NAMES = new Set([".git", "node_modules", ".tmp", "tmp", ...IGNORED_FILE_NAMES]);
const SYMLINK_SKIP_DIR_NAMES = new Set(["node_modules"]);
const MIN_SUBSTANTIVE_DOC_CHARS = 60;
const MIN_SINGLE_FILE_SECTION_CHARS = 20;
const SINGLE_FILE_BILINGUAL_DOCS = ["CODE_OF_CONDUCT.md", "SECURITY.md"];

function toPosix(relPath) {
  return relPath.split(path.sep).join("/");
}

function addError(errors, { rule, file, message }) {
  errors.push({ rule, file: toPosix(file), message });
}

function lstatOrNull(targetPath) {
  try {
    return fs.lstatSync(targetPath);
  } catch (err) {
    if (err && typeof err === "object" && err.code === "ENOENT") {
      return null;
    }
    throw err;
  }
}

function stripUnquotedYamlInlineComment(text) {
  const match = text.match(/^([\s\S]*?)[ \t]+#[\s\S]*$/);
  return match ? match[1].trimEnd() : text;
}

function unquoteYamlScalar(rawValue) {
  const trimmed = rawValue.trim();
  if (!trimmed) return "";

  if (trimmed.startsWith('"')) {
    let escaped = false;
    let out = "";
    for (let i = 1; i < trimmed.length; i += 1) {
      const ch = trimmed[i];
      if (escaped) {
        out += ch;
        escaped = false;
        continue;
      }
      if (ch === "\\") {
        escaped = true;
        continue;
      }
      if (ch === '"') {
        const tail = trimmed.slice(i + 1).trim();
        if (tail === "" || tail.startsWith("#")) {
          return out.trim();
        }
        break;
      }
      out += ch;
    }
    return stripUnquotedYamlInlineComment(trimmed).trim();
  }

  if (trimmed.startsWith("'")) {
    let out = "";
    for (let i = 1; i < trimmed.length; i += 1) {
      const ch = trimmed[i];
      if (ch === "'") {
        if (trimmed[i + 1] === "'") {
          out += "'";
          i += 1;
          continue;
        }
        const tail = trimmed.slice(i + 1).trim();
        if (tail === "" || tail.startsWith("#")) {
          return out.trim();
        }
        break;
      }
      out += ch;
    }
    return stripUnquotedYamlInlineComment(trimmed).trim();
  }

  return stripUnquotedYamlInlineComment(trimmed).trim();
}

export function stripFrontmatter(markdown) {
  const clean = markdown.replace(/^\uFEFF/, "");
  const fmMatch = clean.match(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/);
  if (!fmMatch) return clean;
  return clean.slice(fmMatch[0].length);
}

export function extractSubstantiveBody(markdown) {
  const body = stripFrontmatter(markdown).replace(/<!--[\s\S]*?-->/g, "");
  const keptLines = [];
  for (const rawLine of body.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    // Strip ATX headings (# .. ######)
    if (/^#{1,6}(?:\s+.*)?$/.test(trimmed)) continue;
    // Strip horizontal rules and setext underlines
    if (/^(?:[-*_]\s*){3,}$/.test(trimmed) || /^={3,}$/.test(trimmed)) continue;
    // Strip table separator rows and empty table rows (e.g. "| --- | --- |", "| | |", "--- | ---")
    if (/^\|[\s|:-]*\|?$/.test(trimmed) || /^[\s|:-]*\|[\s|:-]*$/.test(trimmed)) continue;
    keptLines.push(trimmed);
  }
  return keptLines.join("\n").trim();
}

export function parseFrontmatter(markdown) {
  const clean = markdown.replace(/^\uFEFF/, "");
  const fmMatch = clean.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!fmMatch) {
    return { valid: false, data: {}, error: "缺少合法 YAML frontmatter（须以 --- 开头并闭合）" };
  }

  const lines = fmMatch[1].split(/\r?\n/);
  const data = {};
  let idx = 0;

  while (idx < lines.length) {
    const rawLine = lines[idx];
    if (!rawLine.trim() || rawLine.trim().startsWith("#")) {
      idx += 1;
      continue;
    }

    if (/^[ \t]+/.test(rawLine)) {
      return {
        valid: false,
        data,
        error: `YAML frontmatter 存在未归属顶层键的缩进行: ${rawLine.trim().slice(0, 80)}`,
      };
    }

    const kvMatch = rawLine.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
    if (!kvMatch) {
      return {
        valid: false,
        data,
        error: `YAML frontmatter 存在无法解析的顶层行: ${rawLine.trim().slice(0, 80)}`,
      };
    }

    const key = kvMatch[1];
    const rest = kvMatch[2].trim();

    if (/^[|>][+-]?(?:[ \t]+#.*)?$/.test(rest)) {
      const blockLines = [];
      idx += 1;
      while (idx < lines.length) {
        const nextLine = lines[idx];
        if (nextLine.trim() === "") {
          blockLines.push("");
          idx += 1;
          continue;
        }
        if (/^[ \t]+/.test(nextLine)) {
          blockLines.push(nextLine.trim());
          idx += 1;
          continue;
        }
        break;
      }
      data[key] = blockLines.join(" ").trim();
      continue;
    }

    // Nested YAML block (indented mapping / nested structure) or sequence (- item)
    if (rest === "" || rest.startsWith("#")) {
      const nestedLines = [];
      idx += 1;
      while (idx < lines.length) {
        const nextLine = lines[idx];
        if (!nextLine.trim() || nextLine.trim().startsWith("#")) {
          idx += 1;
          continue;
        }
        if (/^[ \t]+/.test(nextLine) || /^-(?:\s+.*)?$/.test(nextLine)) {
          nestedLines.push(nextLine);
          idx += 1;
          continue;
        }
        break;
      }

      if (nestedLines.length === 0) {
        data[key] = "";
        continue;
      }

      const isSequence = nestedLines.every((line) => /^[ \t]*-(?:\s+.*)?$/.test(line));
      if (isSequence) {
        data[key] = nestedLines.map((line) => unquoteYamlScalar(line.replace(/^[ \t]*-\s*/, "")));
      } else {
        const nestedObj = {};
        for (const line of nestedLines) {
          const trimmed = line.trim();
          if (trimmed.startsWith("-")) {
            if (!Array.isArray(nestedObj._items)) nestedObj._items = [];
            nestedObj._items.push(unquoteYamlScalar(trimmed.replace(/^-\s*/, "")));
            continue;
          }
          const subKv = trimmed.match(/^([A-Za-z0-9_.-]+)\s*:\s*(.*)$/);
          if (subKv) {
            nestedObj[subKv[1]] = unquoteYamlScalar(subKv[2]);
          }
        }
        data[key] = nestedObj;
      }
      continue;
    }

    const valueParts = [unquoteYamlScalar(rest)];
    idx += 1;
    while (idx < lines.length) {
      const nextLine = lines[idx];
      if (/^[ \t]+/.test(nextLine) && nextLine.trim() && !nextLine.trim().startsWith("#")) {
        const cleaned = stripUnquotedYamlInlineComment(nextLine.trim()).trim();
        if (cleaned) valueParts.push(cleaned);
        idx += 1;
        continue;
      }
      break;
    }
    data[key] = valueParts.join(" ").trim();
  }

  return { valid: true, data };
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

function normalizeLinkTarget(rawTarget) {
  let target = rawTarget.trim();
  if (target.startsWith("<") && target.endsWith(">")) {
    target = target.slice(1, -1).trim();
  } else {
    target = target.replace(/\s+(?:"[^"]*"|'[^']*')\s*$/, "").trim();
  }
  return target.split("#")[0].split("?")[0].replace(/^\.\//, "");
}

function extractInlineMarkdownTargets(line) {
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
    if (cursor >= line.length) break;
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
      if (target) targets.push(target);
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
      if (target) targets.push(target);
    }
    i = Math.max(cursor, i + 1);
  }
  return targets;
}

function normalizeRefLabel(label) {
  return label.trim().replace(/\s+/g, " ").toLowerCase();
}

function extractAnchorHrefTargets(tagText) {
  const targets = [];
  for (const match of tagText.matchAll(
    /(?:^|\s)href\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s"'=<>`]+))/gi
  )) {
    const rawHref = (match[1] ?? match[2] ?? match[3] ?? "").trim();
    if (rawHref) targets.push(rawHref);
  }
  return targets;
}

export function hasRealCrossLink(markdown, targetFile) {
  const lines = stripFrontmatter(markdown).split(/\r?\n/);
  const nonFenceLines = [];
  const refDefs = new Map();
  let inFence = false;
  let fenceMarker = "";
  let fenceLength = 0;

  for (const line of lines) {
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
        continue;
      }
    }

    const refDefMatch = line.match(/^[ ]{0,3}\[([^\]]+)\]:[ \t]*(?:<([^>\r\n]+)>|([^\s\r\n]+))/);
    if (refDefMatch) {
      const label = normalizeRefLabel(refDefMatch[1]);
      const dest = (refDefMatch[2] ?? refDefMatch[3] ?? "").trim();
      if (label && dest && !refDefs.has(label)) {
        refDefs.set(label, dest);
      }
      continue;
    }

    nonFenceLines.push(line);
  }

  let anchorTagBuf = null;
  for (const line of nonFenceLines) {
    const sanitized = stripInlineCodeSpansLine(line);

    for (const rawTarget of extractInlineMarkdownTargets(sanitized)) {
      if (normalizeLinkTarget(rawTarget) === targetFile) return true;
    }

    if (refDefs.size > 0) {
      // Full & collapsed reference links: [text][ref] or [ref][]
      for (const match of sanitized.matchAll(/\[([^\]\r\n]+)\]\[([^\]\r\n]*)\]/g)) {
        const refKey = normalizeRefLabel(match[2] ? match[2] : match[1]);
        const dest = refDefs.get(refKey);
        if (dest && normalizeLinkTarget(dest) === targetFile) return true;
      }
      // Shortcut reference links: [ref] (not immediately followed by `(`, `[`, or `:`)
      for (const match of sanitized.matchAll(/\[([^\]\r\n]+)\](?![(\[:])/g)) {
        const refKey = normalizeRefLabel(match[1]);
        const dest = refDefs.get(refKey);
        if (dest && normalizeLinkTarget(dest) === targetFile) return true;
      }
    }

    let cursor = 0;
    while (cursor < sanitized.length) {
      if (anchorTagBuf !== null) {
        const closeIdx = sanitized.indexOf(">", cursor);
        if (closeIdx === -1) {
          anchorTagBuf += " " + sanitized.slice(cursor);
          break;
        }
        anchorTagBuf += " " + sanitized.slice(cursor, closeIdx + 1);
        for (const rawHref of extractAnchorHrefTargets(anchorTagBuf)) {
          if (normalizeLinkTarget(rawHref) === targetFile) return true;
        }
        anchorTagBuf = null;
        cursor = closeIdx + 1;
        continue;
      }

      const tail = sanitized.slice(cursor);
      const openMatch = tail.match(/<a(?=\s|>|$)/i);
      if (!openMatch || openMatch.index === undefined) break;
      const openIdx = cursor + openMatch.index;
      const closeIdx = sanitized.indexOf(">", openIdx);
      if (closeIdx === -1) {
        anchorTagBuf = sanitized.slice(openIdx);
        break;
      }
      const tagText = sanitized.slice(openIdx, closeIdx + 1);
      for (const rawHref of extractAnchorHrefTargets(tagText)) {
        if (normalizeLinkTarget(rawHref) === targetFile) return true;
      }
      cursor = closeIdx + 1;
    }
  }

  return false;
}

function checkRootPair(errors, rootDir, { enFile, zhFile, minBodyChars, rule }) {
  const enPath = path.join(rootDir, enFile);
  const zhPath = path.join(rootDir, zhFile);

  const enStat = lstatOrNull(enPath);
  const zhStat = lstatOrNull(zhPath);

  if (!enStat) {
    addError(errors, { rule, file: enFile, message: `缺少英文根文档 ${enFile}` });
  }
  if (!zhStat) {
    addError(errors, { rule, file: zhFile, message: `缺少中文根文档 ${zhFile}` });
  }
  if (!enStat || !zhStat) return;

  if (enStat.isSymbolicLink() || zhStat.isSymbolicLink()) {
    // Reported by checkZeroSymlinks; never read through symlinks.
    return;
  }
  if (!enStat.isFile() || !zhStat.isFile()) return;

  const enContent = fs.readFileSync(enPath, "utf8");
  const zhContent = fs.readFileSync(zhPath, "utf8");

  const enBodyLen = extractSubstantiveBody(enContent).length;
  const zhBodyLen = extractSubstantiveBody(zhContent).length;

  if (enBodyLen <= minBodyChars) {
    addError(errors, {
      rule,
      file: enFile,
      message: `实质正文过短（${enBodyLen} 字符，要求 > ${minBodyChars} 字符）`,
    });
  }
  if (zhBodyLen <= minBodyChars) {
    addError(errors, {
      rule,
      file: zhFile,
      message: `实质正文过短（${zhBodyLen} 字符，要求 > ${minBodyChars} 字符）`,
    });
  }

  if (!hasRealCrossLink(enContent, zhFile)) {
    addError(errors, {
      rule,
      file: enFile,
      message: `未包含指向中文版本的有效切换链接（需使用 Markdown 链接或 HTML href 指向 ${zhFile}）`,
    });
  }
  if (!hasRealCrossLink(zhContent, enFile)) {
    addError(errors, {
      rule,
      file: zhFile,
      message: `未包含指向英文版本的有效切换链接（需使用 Markdown 链接或 HTML href 指向 ${enFile}）`,
    });
  }
}

function collectFilesRecursively(baseDir, currentDir = baseDir, acc = []) {
  const dirStat = lstatOrNull(currentDir);
  if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) return acc;

  const entries = fs.readdirSync(currentDir);
  for (const name of entries) {
    if (IGNORED_FILE_NAMES.has(name)) continue;
    const fullPath = path.join(currentDir, name);
    const stat = lstatOrNull(fullPath);
    if (!stat) continue;
    if (stat.isSymbolicLink()) {
      // Symlinks are reported separately by checkZeroSymlinks; never traverse into them.
      continue;
    }
    if (stat.isDirectory()) {
      collectFilesRecursively(baseDir, fullPath, acc);
    } else if (stat.isFile()) {
      acc.push(toPosix(path.relative(baseDir, fullPath)));
    }
  }
  return acc;
}

function checkDocsParity(errors, rootDir) {
  const enDir = path.join(rootDir, "docs", "en");
  const zhDir = path.join(rootDir, "docs", "zh");

  const enDirStat = lstatOrNull(enDir);
  const zhDirStat = lstatOrNull(zhDir);

  if (!enDirStat) {
    addError(errors, { rule: "BILINGUAL-DOCS", file: "docs/en", message: "缺少 docs/en 目录" });
    return { enCount: 0, zhCount: 0 };
  }
  if (!zhDirStat) {
    addError(errors, { rule: "BILINGUAL-DOCS", file: "docs/zh", message: "缺少 docs/zh 目录" });
    return { enCount: 0, zhCount: 0 };
  }
  if (enDirStat.isSymbolicLink() || zhDirStat.isSymbolicLink()) {
    return { enCount: 0, zhCount: 0 };
  }
  if (!enDirStat.isDirectory()) {
    addError(errors, { rule: "BILINGUAL-DOCS", file: "docs/en", message: "docs/en 必须为目录" });
    return { enCount: 0, zhCount: 0 };
  }
  if (!zhDirStat.isDirectory()) {
    addError(errors, { rule: "BILINGUAL-DOCS", file: "docs/zh", message: "docs/zh 必须为目录" });
    return { enCount: 0, zhCount: 0 };
  }

  const enFiles = collectFilesRecursively(enDir)
    .filter((f) => DOCS_PARITY_EXTENSIONS.has(path.extname(f).toLowerCase()))
    .sort();
  const zhFiles = collectFilesRecursively(zhDir)
    .filter((f) => DOCS_PARITY_EXTENSIONS.has(path.extname(f).toLowerCase()))
    .sort();

  const enSet = new Set(enFiles);
  const zhSet = new Set(zhFiles);

  for (const rel of enFiles) {
    if (!zhSet.has(rel)) {
      addError(errors, {
        rule: "BILINGUAL-DOCS",
        file: `docs/en/${rel}`,
        message: `存在仅英文孤儿文件，缺少对应中文文件 docs/zh/${rel}`,
      });
    }
  }

  for (const rel of zhFiles) {
    if (!enSet.has(rel)) {
      addError(errors, {
        rule: "BILINGUAL-DOCS",
        file: `docs/zh/${rel}`,
        message: `存在仅中文孤儿文件，缺少对应英文文件 docs/en/${rel}`,
      });
    }
  }

  for (const [lang, files, baseDir] of [
    ["en", enFiles, enDir],
    ["zh", zhFiles, zhDir],
  ]) {
    for (const rel of files) {
      const fullPath = path.join(baseDir, ...rel.split("/"));
      const stat = lstatOrNull(fullPath);
      if (!stat || stat.isSymbolicLink() || !stat.isFile()) continue;

      if (rel.toLowerCase().endsWith(".md")) {
        const raw = fs.readFileSync(fullPath, "utf8");
        const bodyLen = extractSubstantiveBody(raw).length;
        if (bodyLen <= MIN_SUBSTANTIVE_DOC_CHARS) {
          addError(errors, {
            rule: "BILINGUAL-DOCS",
            file: `docs/${lang}/${rel}`,
            message: `文档剥离 frontmatter、纯标题、分隔线与空表格行后实质正文过短（${bodyLen} 字符，要求 > ${MIN_SUBSTANTIVE_DOC_CHARS} 字符，禁止空壳页）`,
          });
        }
      } else if (stat.size <= 0) {
        addError(errors, {
          rule: "BILINGUAL-DOCS",
          file: `docs/${lang}/${rel}`,
          message: "媒体/图示资产为空文件（0 字节），请替换为有效资源",
        });
      }
    }
  }

  return { enCount: enFiles.length, zhCount: zhFiles.length };
}

function isSkippedBuildOutputDir(relPath) {
  return (
    /^apps\/[^/]+\/(?:dist|out|release)(?:\/|$)/.test(relPath) ||
    relPath === "docs/.vitepress/cache" ||
    relPath === "docs/.vitepress/dist" ||
    relPath === "docs/.vitepress/.temp" ||
    relPath === ".vitepress/cache" ||
    relPath === ".vitepress/dist" ||
    relPath === ".vitepress/.temp" ||
    relPath.endsWith("/.vitepress/cache") ||
    relPath.endsWith("/.vitepress/dist") ||
    relPath.endsWith("/.vitepress/.temp")
  );
}

function scanSymlinksInTree(errors, rootDir, startDir) {
  const rootStat = lstatOrNull(startDir);
  if (!rootStat) return;

  if (rootStat.isSymbolicLink()) {
    addError(errors, {
      rule: "ZERO-SYMLINK",
      file: path.relative(rootDir, startDir),
      message: "检测到禁止的符号链接（Windows 克隆与打包红线）",
    });
    return;
  }
  if (!rootStat.isDirectory()) return;

  const entries = fs.readdirSync(startDir);
  for (const name of entries) {
    if (SYMLINK_SKIP_DIR_NAMES.has(name)) continue;
    const fullPath = path.join(startDir, name);
    const relPath = toPosix(path.relative(rootDir, fullPath));
    if (isSkippedBuildOutputDir(relPath)) continue;

    const stat = lstatOrNull(fullPath);
    if (!stat) continue;

    if (stat.isSymbolicLink()) {
      addError(errors, {
        rule: "ZERO-SYMLINK",
        file: relPath,
        message: "检测到禁止的符号链接（Windows 克隆与打包红线）",
      });
      continue;
    }
    if (stat.isDirectory()) {
      scanSymlinksInTree(errors, rootDir, fullPath);
    }
  }
}

function checkRootGovernanceAndSymlinks(errors, rootDir) {
  const reportedRootSymlinks = new Set();

  for (const rootFile of ROOT_OPENSOURCE_FILES) {
    const fullPath = path.join(rootDir, rootFile);
    const stat = lstatOrNull(fullPath);
    if (!stat) {
      addError(errors, {
        rule: "ROOT-GOVERNANCE",
        file: rootFile,
        message: `缺少必需的根目录开源治理文件 ${rootFile}`,
      });
      continue;
    }
    if (stat.isSymbolicLink()) {
      reportedRootSymlinks.add(rootFile);
      addError(errors, {
        rule: "ZERO-SYMLINK",
        file: rootFile,
        message: "根目录开源规范文件不得为符号链接",
      });
      continue;
    }
    if (!stat.isFile()) {
      addError(errors, {
        rule: "ROOT-GOVERNANCE",
        file: rootFile,
        message: `根目录开源治理文件 ${rootFile} 必须为普通文件`,
      });
      continue;
    }
    if (stat.size <= 0) {
      addError(errors, {
        rule: "ROOT-GOVERNANCE",
        file: rootFile,
        message: `根目录开源治理文件 ${rootFile} 不能为空文件（0 字节）`,
      });
    }
  }

  const rootDirStat = lstatOrNull(rootDir);
  if (rootDirStat && !rootDirStat.isSymbolicLink() && rootDirStat.isDirectory()) {
    for (const entryName of fs.readdirSync(rootDir)) {
      if (
        ROOT_SYMLINK_SKIP_NAMES.has(entryName) ||
        SYMLINK_SCAN_ROOT_SET.has(entryName) ||
        reportedRootSymlinks.has(entryName)
      ) {
        continue;
      }
      const stat = lstatOrNull(path.join(rootDir, entryName));
      if (stat && stat.isSymbolicLink()) {
        addError(errors, {
          rule: "ZERO-SYMLINK",
          file: entryName,
          message: "检测到禁止的符号链接（Windows 克隆与打包红线）",
        });
      }
    }
  }

  for (const scanRoot of SYMLINK_SCAN_ROOTS) {
    scanSymlinksInTree(errors, rootDir, path.join(rootDir, scanRoot));
  }
}

function extractH2SectionsOutsideFences(markdown) {
  const lines = stripFrontmatter(markdown).split(/\r?\n/);
  const sections = new Map();
  let currentKey = null;
  let currentLines = [];
  let inFence = false;
  let fenceMarker = "";
  let fenceLength = 0;

  const flush = () => {
    if (currentKey !== null) {
      sections.set(currentKey, currentLines.join("\n"));
    }
  };

  for (const line of lines) {
    if (inFence) {
      const closeMatch = line.match(/^[ ]{0,3}(`{3,}|~{3,})[ \t]*$/);
      if (closeMatch && closeMatch[1][0] === fenceMarker && closeMatch[1].length >= fenceLength) {
        inFence = false;
        fenceMarker = "";
        fenceLength = 0;
      }
      if (currentKey !== null) currentLines.push(line);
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
        if (currentKey !== null) currentLines.push(line);
        continue;
      }
    }
    const h2Match = line.match(/^##[ \t]+(.+?)[ \t]*#*[ \t]*$/);
    if (h2Match) {
      flush();
      currentKey = h2Match[1].trim();
      currentLines = [];
      continue;
    }
    if (currentKey !== null) {
      currentLines.push(line);
    }
  }
  flush();
  return sections;
}

function checkSingleFileBilingualSections(errors, rootDir) {
  for (const relFile of SINGLE_FILE_BILINGUAL_DOCS) {
    const fullPath = path.join(rootDir, relFile);
    const stat = lstatOrNull(fullPath);
    if (!stat || stat.isSymbolicLink() || !stat.isFile()) continue;

    const raw = fs.readFileSync(fullPath, "utf8");
    const sections = extractH2SectionsOutsideFences(raw);
    const enBody = [...sections.entries()].find(([heading]) => /^english$/i.test(heading))?.[1];
    const zhBody = sections.get("简体中文");

    if (enBody === undefined) {
      addError(errors, {
        rule: "BILINGUAL-SINGLE-FILE",
        file: relFile,
        message: "单文件双语规范缺少 `## English` 章节",
      });
    } else if (extractSubstantiveBody(enBody).length <= MIN_SINGLE_FILE_SECTION_CHARS) {
      addError(errors, {
        rule: "BILINGUAL-SINGLE-FILE",
        file: relFile,
        message: `单文件双语规范的 \`## English\` 章节实质内容过短（要求 > ${MIN_SINGLE_FILE_SECTION_CHARS} 字符）`,
      });
    }

    if (zhBody === undefined) {
      addError(errors, {
        rule: "BILINGUAL-SINGLE-FILE",
        file: relFile,
        message: "单文件双语规范缺少 `## 简体中文` 章节",
      });
    } else if (extractSubstantiveBody(zhBody).length <= MIN_SINGLE_FILE_SECTION_CHARS) {
      addError(errors, {
        rule: "BILINGUAL-SINGLE-FILE",
        file: relFile,
        message: `单文件双语规范的 \`## 简体中文\` 章节实质内容过短（要求 > ${MIN_SINGLE_FILE_SECTION_CHARS} 字符）`,
      });
    }
  }
}

function extractBalancedArrayBlock(source, declPattern) {
  const match = source.match(declPattern);
  if (!match || match.index === undefined) return null;
  const openBracketIdx = source.indexOf("[", match.index);
  if (openBracketIdx === -1) return null;

  let depth = 0;
  let quote = null;
  let escaped = false;
  let inLineComment = false;
  let inBlockComment = false;

  for (let i = openBracketIdx; i < source.length; i += 1) {
    const ch = source[i];
    const next = source[i + 1];

    if (inLineComment) {
      if (ch === "\n") inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        inBlockComment = false;
        i += 1;
      }
      continue;
    }
    if (quote !== null) {
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === "\\") {
        escaped = true;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }

    if (ch === "/" && next === "/") {
      inLineComment = true;
      i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      inBlockComment = true;
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === "[") {
      depth += 1;
    } else if (ch === "]") {
      depth -= 1;
      if (depth === 0) {
        return source.slice(openBracketIdx, i + 1);
      }
    }
  }
  return null;
}

function stripJsCommentsPreserveStrings(source) {
  let out = "";
  let quote = null;
  let escaped = false;
  let inLineComment = false;
  let inBlockComment = false;

  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    const next = source[i + 1];

    if (inLineComment) {
      if (ch === "\n") {
        inLineComment = false;
        out += ch;
      }
      continue;
    }
    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        inBlockComment = false;
        i += 1;
      }
      continue;
    }
    if (quote !== null) {
      out += ch;
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === "\\") {
        escaped = true;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }

    if (ch === "/" && next === "/") {
      inLineComment = true;
      i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      inBlockComment = true;
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
    }
    out += ch;
  }
  return out;
}

function extractSidebarLinks(arrayBlock) {
  const cleaned = stripJsCommentsPreserveStrings(arrayBlock);
  const links = [];
  for (const match of cleaned.matchAll(/\blink\s*:\s*(?:"([^"]+)"|'([^']+)')/g)) {
    const link = (match[1] ?? match[2] ?? "").trim();
    if (link) links.push(link);
  }
  return links;
}

function checkVitePressSidebarParity(errors, rootDir) {
  const configRel = "docs/.vitepress/config.ts";
  const configPath = path.join(rootDir, "docs", ".vitepress", "config.ts");
  const stat = lstatOrNull(configPath);
  if (!stat || stat.isSymbolicLink() || !stat.isFile()) return;

  const source = fs.readFileSync(configPath, "utf8");
  const enBlock = extractBalancedArrayBlock(source, /\bconst\s+enSidebar\s*=/);
  const zhBlock = extractBalancedArrayBlock(source, /\bconst\s+zhSidebar\s*=/);

  if (!enBlock || !zhBlock) {
    addError(errors, {
      rule: "BILINGUAL-SIDEBAR",
      file: configRel,
      message: "未能从 docs/.vitepress/config.ts 同时解析 enSidebar 与 zhSidebar 定义",
    });
    return;
  }

  const enLinks = extractSidebarLinks(enBlock);
  const zhLinks = extractSidebarLinks(zhBlock);
  if (enLinks.length === 0 || zhLinks.length === 0) {
    addError(errors, {
      rule: "BILINGUAL-SIDEBAR",
      file: configRel,
      message: `VitePress 侧边栏链接不能为空（enSidebar=${enLinks.length}, zhSidebar=${zhLinks.length}）`,
    });
    return;
  }

  for (const link of enLinks) {
    if (!link.startsWith("/en/")) {
      addError(errors, {
        rule: "BILINGUAL-SIDEBAR",
        file: configRel,
        message: `enSidebar 包含非 /en/ 前缀链接: ${link}`,
      });
    }
  }
  for (const link of zhLinks) {
    if (!link.startsWith("/zh/")) {
      addError(errors, {
        rule: "BILINGUAL-SIDEBAR",
        file: configRel,
        message: `zhSidebar 包含非 /zh/ 前缀链接: ${link}`,
      });
    }
  }

  const normEn = enLinks.map((l) => l.replace(/^\/en\//, "/"));
  const normZh = zhLinks.map((l) => l.replace(/^\/zh\//, "/"));
  const enSet = new Set(normEn);
  const zhSet = new Set(normZh);

  for (const rel of normEn) {
    if (!zhSet.has(rel)) {
      addError(errors, {
        rule: "BILINGUAL-SIDEBAR",
        file: configRel,
        message: `enSidebar 包含 /en${rel}，但 zhSidebar 缺少对应 /zh${rel}`,
      });
    }
  }
  for (const rel of normZh) {
    if (!enSet.has(rel)) {
      addError(errors, {
        rule: "BILINGUAL-SIDEBAR",
        file: configRel,
        message: `zhSidebar 包含 /zh${rel}，但 enSidebar 缺少对应 /en${rel}`,
      });
    }
  }
  if (enSet.size === zhSet.size && normEn.length === normZh.length) {
    for (let i = 0; i < normEn.length; i += 1) {
      if (normEn[i] !== normZh[i]) {
        addError(errors, {
          rule: "BILINGUAL-SIDEBAR",
          file: configRel,
          message: `enSidebar 与 zhSidebar 第 ${i + 1} 项顺序不一致（en: /en${normEn[i]} vs zh: /zh${normZh[i]}）`,
        });
        break;
      }
    }
  }
}

function checkGithubSkills(errors, rootDir) {
  const skillsDir = path.join(rootDir, ".github", "skills");
  const skillsDirStat = lstatOrNull(skillsDir);
  if (!skillsDirStat) {
    addError(errors, {
      rule: "GITHUB-SKILLS",
      file: ".github/skills",
      message: "缺少 .github/skills 目录",
    });
    return { skillCount: 0 };
  }
  if (skillsDirStat.isSymbolicLink()) {
    return { skillCount: 0 };
  }
  if (!skillsDirStat.isDirectory()) {
    addError(errors, {
      rule: "GITHUB-SKILLS",
      file: ".github/skills",
      message: ".github/skills 必须为目录",
    });
    return { skillCount: 0 };
  }

  const skillsReadmeRel = ".github/skills/README.md";
  const skillsReadmePath = path.join(skillsDir, "README.md");
  const readmeStat = lstatOrNull(skillsReadmePath);
  if (!readmeStat) {
    addError(errors, {
      rule: "GITHUB-SKILLS",
      file: skillsReadmeRel,
      message: "缺少 .github/skills/README.md 索引说明文档",
    });
  } else if (readmeStat.isSymbolicLink()) {
    // Reported by checkRootGovernanceAndSymlinks; never read through symlink.
  } else if (!readmeStat.isFile()) {
    addError(errors, {
      rule: "GITHUB-SKILLS",
      file: skillsReadmeRel,
      message: ".github/skills/README.md 必须为普通文件",
    });
  } else {
    const readmeContent = fs.readFileSync(skillsReadmePath, "utf8");
    if (extractSubstantiveBody(readmeContent).length === 0) {
      addError(errors, {
        rule: "GITHUB-SKILLS",
        file: skillsReadmeRel,
        message: ".github/skills/README.md 不能为空文件或仅含标题壳",
      });
    }
  }

  const entries = fs.readdirSync(skillsDir).sort();
  const skillDirs = [];
  for (const name of entries) {
    const fullPath = path.join(skillsDir, name);
    const stat = lstatOrNull(fullPath);
    if (!stat || stat.isSymbolicLink()) continue;
    if (stat.isDirectory()) {
      skillDirs.push(name);
    }
  }

  if (skillDirs.length === 0) {
    addError(errors, {
      rule: "GITHUB-SKILLS",
      file: ".github/skills",
      message: ".github/skills 下未找到任何技能目录",
    });
    return { skillCount: 0 };
  }

  for (const dirName of skillDirs) {
    const skillRel = `.github/skills/${dirName}/SKILL.md`;
    const skillPath = path.join(skillsDir, dirName, "SKILL.md");
    const stat = lstatOrNull(skillPath);
    if (!stat) {
      addError(errors, {
        rule: "GITHUB-SKILLS",
        file: skillRel,
        message: `技能目录 ${dirName} 缺少 SKILL.md`,
      });
      continue;
    }

    if (stat.isSymbolicLink()) {
      // Reported by checkRootGovernanceAndSymlinks; never read through symlink.
      continue;
    }
    if (!stat.isFile()) {
      addError(errors, {
        rule: "GITHUB-SKILLS",
        file: skillRel,
        message: `${skillRel} 必须为普通文件`,
      });
      continue;
    }

    const content = fs.readFileSync(skillPath, "utf8");
    const parsed = parseFrontmatter(content);
    if (!parsed.valid) {
      addError(errors, {
        rule: "GITHUB-SKILLS",
        file: skillRel,
        message: parsed.error ?? "YAML frontmatter 不合法",
      });
      continue;
    }

    const skillName = typeof parsed.data.name === "string" ? parsed.data.name.trim() : "";
    const description = typeof parsed.data.description === "string" ? parsed.data.description.trim() : "";

    if (skillName !== dirName) {
      addError(errors, {
        rule: "GITHUB-SKILLS",
        file: skillRel,
        message: `frontmatter.name ("${skillName}") 必须严格匹配目录名 ("${dirName}")`,
      });
    }
    if (!description) {
      addError(errors, {
        rule: "GITHUB-SKILLS",
        file: skillRel,
        message: "frontmatter.description 不能为空",
      });
    }
  }

  return { skillCount: skillDirs.length };
}

export function checkBilingualDocs(rootDirOrOptions = DEFAULT_ROOT_DIR) {
  const rawRoot =
    typeof rootDirOrOptions === "string"
      ? rootDirOrOptions
      : (rootDirOrOptions?.rootDir ?? DEFAULT_ROOT_DIR);
  const rootDir = path.resolve(rawRoot);
  const errors = [];

  checkRootGovernanceAndSymlinks(errors, rootDir);
  checkSingleFileBilingualSections(errors, rootDir);

  checkRootPair(errors, rootDir, {
    enFile: "README.md",
    zhFile: "README.zh-CN.md",
    minBodyChars: 500,
    rule: "BILINGUAL-README",
  });

  checkRootPair(errors, rootDir, {
    enFile: "CONTRIBUTING.md",
    zhFile: "CONTRIBUTING.zh-CN.md",
    minBodyChars: 200,
    rule: "BILINGUAL-CONTRIBUTING",
  });

  const docsSummary = checkDocsParity(errors, rootDir);
  checkVitePressSidebarParity(errors, rootDir);
  const skillsSummary = checkGithubSkills(errors, rootDir);

  return {
    ok: errors.length === 0,
    rootDir,
    enDocCount: docsSummary.enCount,
    zhDocCount: docsSummary.zhCount,
    githubSkillCount: skillsSummary.skillCount,
    errors,
  };
}

function runCli() {
  const args = process.argv.slice(2);
  const jsonMode = args.includes("--json");
  let rootDir = DEFAULT_ROOT_DIR;
  const rootFlagIndex = args.indexOf("--root");
  if (rootFlagIndex !== -1 && args[rootFlagIndex + 1]) {
    rootDir = path.resolve(args[rootFlagIndex + 1]);
  }

  const result = checkBilingualDocs(rootDir);

  if (jsonMode) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(
      `[docs:check-bilingual] docs/en=${result.enDocCount} | docs/zh=${result.zhDocCount} | .github/skills=${result.githubSkillCount}`
    );
    if (result.errors.length > 0) {
      console.error(`[FAIL] 发现 ${result.errors.length} 项双语文档或协作技能门禁问题：`);
      for (const err of result.errors) {
        console.error(`  [${err.rule}] ${err.file} — ${err.message}`);
      }
    } else {
      console.log("[PASS] 中英双语文档 1:1 对等、零符号链接与 .github/skills 校验全部通过。");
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
