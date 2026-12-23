#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_ROOT_DIR = path.resolve(__dirname, "..");

const ROOT_OPENSOURCE_FILES = [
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

const IGNORED_FILE_NAMES = new Set([".DS_Store", "Thumbs.db"]);
const DOCS_PARITY_EXTENSIONS = new Set([".md", ".svg"]);

function toPosix(relPath) {
  return relPath.split(path.sep).join("/");
}

function addError(errors, { rule, file, message }) {
  errors.push({ rule, file: toPosix(file), message });
}

function unquoteYamlScalar(rawValue) {
  const trimmed = rawValue.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

export function stripFrontmatter(markdown) {
  const clean = markdown.replace(/^\uFEFF/, "");
  const fmMatch = clean.match(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/);
  if (!fmMatch) return clean;
  return clean.slice(fmMatch[0].length);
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

    if (rest === "|" || rest === ">" || rest === "|-" || rest === ">-" || rest === "|+" || rest === ">+") {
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

    data[key] = unquoteYamlScalar(rest);
    idx += 1;
  }

  return { valid: true, data };
}

function checkRootPair(errors, rootDir, { enFile, zhFile, minBodyChars, rule }) {
  const enPath = path.join(rootDir, enFile);
  const zhPath = path.join(rootDir, zhFile);

  const enExists = fs.existsSync(enPath);
  const zhExists = fs.existsSync(zhPath);

  if (!enExists) {
    addError(errors, { rule, file: enFile, message: `缺少英文根文档 ${enFile}` });
  }
  if (!zhExists) {
    addError(errors, { rule, file: zhFile, message: `缺少中文根文档 ${zhFile}` });
  }
  if (!enExists || !zhExists) return;

  const enContent = fs.readFileSync(enPath, "utf8");
  const zhContent = fs.readFileSync(zhPath, "utf8");

  const enBodyLen = stripFrontmatter(enContent).trim().length;
  const zhBodyLen = stripFrontmatter(zhContent).trim().length;

  if (enBodyLen <= minBodyChars) {
    addError(errors, {
      rule,
      file: enFile,
      message: `正文过短（${enBodyLen} 字符，要求 > ${minBodyChars} 字符）`,
    });
  }
  if (zhBodyLen <= minBodyChars) {
    addError(errors, {
      rule,
      file: zhFile,
      message: `正文过短（${zhBodyLen} 字符，要求 > ${minBodyChars} 字符）`,
    });
  }

  if (!enContent.includes(zhFile)) {
    addError(errors, {
      rule,
      file: enFile,
      message: `未包含指向中文版本的切换链接 (${zhFile})`,
    });
  }
  if (!zhContent.includes(enFile)) {
    addError(errors, {
      rule,
      file: zhFile,
      message: `未包含指向英文版本的切换链接 (${enFile})`,
    });
  }
}

function collectFilesRecursively(baseDir, currentDir = baseDir, acc = []) {
  if (!fs.existsSync(currentDir)) return acc;
  const entries = fs.readdirSync(currentDir, { withFileTypes: true });
  for (const entry of entries) {
    if (IGNORED_FILE_NAMES.has(entry.name)) continue;
    const fullPath = path.join(currentDir, entry.name);
    let stat;
    try {
      stat = fs.lstatSync(fullPath);
    } catch {
      continue;
    }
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

  if (!fs.existsSync(enDir)) {
    addError(errors, { rule: "BILINGUAL-DOCS", file: "docs/en", message: "缺少 docs/en 目录" });
    return { enCount: 0, zhCount: 0 };
  }
  if (!fs.existsSync(zhDir)) {
    addError(errors, { rule: "BILINGUAL-DOCS", file: "docs/zh", message: "缺少 docs/zh 目录" });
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
      if (!rel.toLowerCase().endsWith(".md")) continue;
      const fullPath = path.join(baseDir, ...rel.split("/"));
      const raw = fs.readFileSync(fullPath, "utf8");
      const bodyLen = stripFrontmatter(raw).trim().length;
      if (bodyLen <= 80) {
        addError(errors, {
          rule: "BILINGUAL-DOCS",
          file: `docs/${lang}/${rel}`,
          message: `文档剥离 frontmatter 后正文过短（${bodyLen} 字符，要求 > 80 字符，禁止空壳页）`,
        });
      }
    }
  }

  return { enCount: enFiles.length, zhCount: zhFiles.length };
}

function scanSymlinksInTree(errors, rootDir, startDir) {
  if (!fs.existsSync(startDir)) return;
  let rootStat;
  try {
    rootStat = fs.lstatSync(startDir);
  } catch {
    return;
  }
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
    const fullPath = path.join(startDir, name);
    const relPath = toPosix(path.relative(rootDir, fullPath));
    if (relPath === "docs/.vitepress/cache" || relPath === "docs/.vitepress/dist") {
      continue;
    }
    let stat;
    try {
      stat = fs.lstatSync(fullPath);
    } catch {
      continue;
    }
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

function checkZeroSymlinks(errors, rootDir) {
  for (const rootFile of ROOT_OPENSOURCE_FILES) {
    const fullPath = path.join(rootDir, rootFile);
    if (!fs.existsSync(fullPath)) continue;
    try {
      if (fs.lstatSync(fullPath).isSymbolicLink()) {
        addError(errors, {
          rule: "ZERO-SYMLINK",
          file: rootFile,
          message: "根目录开源规范文件不得为符号链接",
        });
      }
    } catch {
      // Ignore vanished file
    }
  }

  scanSymlinksInTree(errors, rootDir, path.join(rootDir, "docs"));
  scanSymlinksInTree(errors, rootDir, path.join(rootDir, ".github"));
}

function checkGithubSkills(errors, rootDir) {
  const skillsDir = path.join(rootDir, ".github", "skills");
  if (!fs.existsSync(skillsDir)) {
    addError(errors, {
      rule: "GITHUB-SKILLS",
      file: ".github/skills",
      message: "缺少 .github/skills 目录",
    });
    return { skillCount: 0 };
  }

  const entries = fs.readdirSync(skillsDir).sort();
  const skillDirs = [];
  for (const name of entries) {
    const fullPath = path.join(skillsDir, name);
    let stat;
    try {
      stat = fs.lstatSync(fullPath);
    } catch {
      continue;
    }
    if (stat.isSymbolicLink()) continue;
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
    if (!fs.existsSync(skillPath)) {
      addError(errors, {
        rule: "GITHUB-SKILLS",
        file: skillRel,
        message: `技能目录 ${dirName} 缺少 SKILL.md`,
      });
      continue;
    }

    const stat = fs.lstatSync(skillPath);
    if (stat.isSymbolicLink() || !stat.isFile()) {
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

    const skillName = (parsed.data.name ?? "").trim();
    const description = (parsed.data.description ?? "").trim();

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

export function checkBilingualDocs(options = {}) {
  const rootDir = path.resolve(options.rootDir ?? DEFAULT_ROOT_DIR);
  const errors = [];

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
  checkZeroSymlinks(errors, rootDir);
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

  const result = checkBilingualDocs({ rootDir });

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
