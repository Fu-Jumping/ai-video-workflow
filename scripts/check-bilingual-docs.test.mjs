import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, test } from "node:test";
import {
  checkBilingualDocs,
  extractSubstantiveBody,
  hasRealCrossLink,
  parseFrontmatter,
} from "./check-bilingual-docs.mjs";

const tempDirs = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const LONG_EN_PROSE =
  "CraneFilm provides a structured, file-first film production studio uniting a desktop workbench, CLI, MCP server, and bilingual documentation. ".repeat(
    6
  );
const LONG_ZH_PROSE =
  "CraneFilm 提供文件优先的短片制片工作流，贯通桌面工作台、命令行工具、本地 MCP 服务与完整中英双语文档体系。".repeat(
    12
  );

function buildValidFixtureFiles(overrides = {}) {
  const base = {
    LICENSE: "MIT License\n\nCopyright (c) 2026 Contributors\n",
    "README.md": `<p><a href="README.zh-CN.md">简体中文</a></p>\n\n# CraneFilm\n\n${LONG_EN_PROSE}\n`,
    "README.zh-CN.md": `<p><a href="README.md">English</a></p>\n\n# CraneFilm\n\n${LONG_ZH_PROSE}\n`,
    "CONTRIBUTING.md": `# Contributing\n\nSee [简体中文](CONTRIBUTING.zh-CN.md).\n\n${LONG_EN_PROSE}\n`,
    "CONTRIBUTING.zh-CN.md": `# 参与贡献\n\n详见 [English](./CONTRIBUTING.md)。\n\n${LONG_ZH_PROSE}\n`,
    "CODE_OF_CONDUCT.md": [
      "# Code of Conduct",
      "",
      "## English",
      "",
      "Be welcoming, respectful, and constructive in every collaboration.",
      "",
      "## 简体中文",
      "",
      "请保持友善、尊重与建设性的开源社区协作方式。",
      "",
    ].join("\n"),
    "SECURITY.md": [
      "# Security Policy",
      "",
      "## English",
      "",
      "Report security vulnerabilities privately through Security Advisories.",
      "",
      "## 简体中文",
      "",
      "请通过私密安全公告渠道向维护者报告潜在安全漏洞。",
      "",
    ].join("\n"),
    "THIRD-PARTY-NOTICES.md": "# Third-Party Notices\n\nMIT and LGPL notices.\n",
    "CHANGELOG.md": "# Changelog\n\n## [Unreleased]\n\n- Initial release.\n",
    "docs/en/index.md": `# English Docs\n\n${LONG_EN_PROSE}\n`,
    "docs/zh/index.md": `# 中文文档\n\n${LONG_ZH_PROSE}\n`,
    "docs/en/assets/diagram.svg": '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"></svg>\n',
    "docs/zh/assets/diagram.svg": '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"></svg>\n',
    "docs/en/assets/preview.png": Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    "docs/zh/assets/preview.png": Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    ".github/skills/README.md": "# Contributor Skills\n\nIndex of repository contributor skills.\n",
    ".github/skills/contrib-demo/SKILL.md": [
      "---",
      "name: contrib-demo",
      "description: Validate contributor workflow steps cleanly.",
      "---",
      "",
      "# contrib-demo",
      "",
      "Workflow steps for contributors.",
      "",
    ].join("\n"),
    "packs/official-ai-video/README.md": "# Official Pack\n",
    "apps/cli/package.json": '{"name":"cli"}\n',
  };

  for (const [key, value] of Object.entries(overrides)) {
    if (value === null) {
      delete base[key];
    } else {
      base[key] = value;
    }
  }
  return base;
}

function createTempFixture(overrides = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "avw-bilingual-check-"));
  tempDirs.push(dir);
  const files = buildValidFixtureFiles(overrides);
  for (const [relPath, content] of Object.entries(files)) {
    const absPath = path.join(dir, ...relPath.split("/"));
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    fs.writeFileSync(absPath, content);
  }
  return dir;
}

function createBrokenSymlink(linkPath, missingTarget) {
  try {
    fs.symlinkSync(missingTarget, linkPath, "file");
    return true;
  } catch {
    try {
      fs.symlinkSync(missingTarget, linkPath, "junction");
      return true;
    } catch {
      return false;
    }
  }
}

describe("check-bilingual-docs", () => {
  test("clean repository passes with both string rootDir and options object", () => {
    const dir = createTempFixture();
    const resFromStr = checkBilingualDocs(dir);
    assert.equal(resFromStr.ok, true);
    assert.equal(resFromStr.errors.length, 0);
    assert.equal(resFromStr.enDocCount, 3);
    assert.equal(resFromStr.zhDocCount, 3);
    assert.equal(resFromStr.githubSkillCount, 1);

    const resFromObj = checkBilingualDocs({ rootDir: dir });
    assert.equal(resFromObj.ok, true);
    assert.equal(resFromObj.errors.length, 0);
  });

  test("blocks dangling (broken) symlinks in docs/, .github/, packs/, apps/, and root files while skipping node_modules/dist/out", () => {
    const dir = createTempFixture();
    const missingTarget = path.join(dir, "does-not-exist-target");

    // Create dangling symlinks across all required scan areas
    const targets = [
      path.join(dir, "docs", "en", "dangling.md"),
      path.join(dir, ".github", "dangling-link"),
      path.join(dir, "packs", "official-ai-video", "dangling-pack-link"),
      path.join(dir, "apps", "cli", "dangling-app-link"),
    ];

    let createdCount = 0;
    for (const linkPath of targets) {
      if (createBrokenSymlink(linkPath, missingTarget)) {
        createdCount += 1;
      }
    }

    // Replace LICENSE with a broken symlink to ensure root governance dangling symlink is also caught
    fs.rmSync(path.join(dir, "LICENSE"));
    const createdRootLink = createBrokenSymlink(path.join(dir, "LICENSE"), missingTarget);
    if (createdRootLink) createdCount += 1;

    // Symlink inside skipped build/dependency directories should NOT trigger errors
    fs.mkdirSync(path.join(dir, "apps", "cli", "node_modules"), { recursive: true });
    fs.mkdirSync(path.join(dir, "apps", "cli", "dist"), { recursive: true });
    fs.mkdirSync(path.join(dir, "apps", "desktop", "out"), { recursive: true });
    fs.mkdirSync(path.join(dir, "docs", ".vitepress", "dist"), { recursive: true });
    fs.mkdirSync(path.join(dir, "docs", ".vitepress", "cache"), { recursive: true });
    createBrokenSymlink(path.join(dir, "apps", "cli", "node_modules", "pkg-link"), missingTarget);
    createBrokenSymlink(path.join(dir, "apps", "cli", "dist", "out-link"), missingTarget);
    createBrokenSymlink(path.join(dir, "apps", "desktop", "out", "out-link"), missingTarget);
    createBrokenSymlink(path.join(dir, "docs", ".vitepress", "dist", "vp-link"), missingTarget);
    createBrokenSymlink(path.join(dir, "docs", ".vitepress", "cache", "vp-cache-link"), missingTarget);

    assert.equal(createdCount, 5, "Expected symlink/junction creation to succeed in temp fixture");

    const res = checkBilingualDocs(dir);
    assert.equal(res.ok, false);
    const symErrors = res.errors.filter((e) => e.rule === "ZERO-SYMLINK");
    assert.deepEqual(
      new Set(symErrors.map((e) => e.file)),
      new Set([
        "LICENSE",
        "docs/en/dangling.md",
        ".github/dangling-link",
        "packs/official-ai-video/dangling-pack-link",
        "apps/cli/dangling-app-link",
      ])
    );
  });

  test("blocks orphan .md and orphan .png files across docs/en and docs/zh", () => {
    const dir = createTempFixture({
      "docs/en/orphan-guide.md": `# Orphan\n\n${LONG_EN_PROSE}\n`,
      "docs/zh/assets/only-zh.png": Buffer.from([0x89, 0x50, 0x4e, 0x47]),
    });

    const res = checkBilingualDocs(dir);
    assert.equal(res.ok, false);
    const docErrors = res.errors.filter((e) => e.rule === "BILINGUAL-DOCS");
    assert.deepEqual(
      new Set(docErrors.map((e) => e.file)),
      new Set(["docs/en/orphan-guide.md", "docs/zh/assets/only-zh.png"])
    );
  });

  test("blocks zero-byte .svg and media files under docs/en and docs/zh", () => {
    const dir = createTempFixture({
      "docs/en/assets/diagram.svg": "",
      "docs/zh/assets/preview.png": Buffer.alloc(0),
    });

    const res = checkBilingualDocs(dir);
    assert.equal(res.ok, false);
    const docErrors = res.errors.filter((e) => e.rule === "BILINGUAL-DOCS");
    assert.deepEqual(
      new Set(docErrors.map((e) => e.file)),
      new Set(["docs/en/assets/diagram.svg", "docs/zh/assets/preview.png"])
    );
  });

  test("blocks missing root open-source governance files (all 9 required)", () => {
    const dir = createTempFixture({
      LICENSE: null,
      "SECURITY.md": null,
      "THIRD-PARTY-NOTICES.md": null,
      "CHANGELOG.md": null,
    });

    const res = checkBilingualDocs(dir);
    assert.equal(res.ok, false);
    const govErrors = res.errors.filter((e) => e.rule === "ROOT-GOVERNANCE");
    assert.deepEqual(
      new Set(govErrors.map((e) => e.file)),
      new Set(["LICENSE", "SECURITY.md", "THIRD-PARTY-NOTICES.md", "CHANGELOG.md"])
    );
  });

  test("blocks missing or empty .github/skills/README.md", () => {
    const missingDir = createTempFixture({
      ".github/skills/README.md": null,
    });
    const missingRes = checkBilingualDocs(missingDir);
    assert.equal(missingRes.ok, false);
    assert.equal(
      missingRes.errors.some((e) => e.rule === "GITHUB-SKILLS" && e.file === ".github/skills/README.md"),
      true
    );

    const emptyDir = createTempFixture({
      ".github/skills/README.md": "# Only a heading\n---\n",
    });
    const emptyRes = checkBilingualDocs(emptyDir);
    assert.equal(emptyRes.ok, false);
    assert.equal(
      emptyRes.errors.some((e) => e.rule === "GITHUB-SKILLS" && e.file === ".github/skills/README.md"),
      true
    );
  });

  test("allows valid nested YAML blocks and YAML arrays in SKILL.md frontmatter", () => {
    const dir = createTempFixture({
      ".github/skills/contrib-demo/SKILL.md": [
        "---",
        "name: contrib-demo",
        "description: |",
        "  Multi-line contributor workflow skill with nested YAML metadata",
        "  and sequence fields.",
        "metadata:",
        "  owner: maintainers",
        "  scope: repository",
        "  nested:",
        "    strict: true",
        "tags:",
        "  - governance",
        "  - ci",
        "triggers:",
        "- pull-request",
        "- release-audit",
        "---",
        "",
        "# contrib-demo",
        "",
        "Body instructions.",
        "",
      ].join("\n"),
    });

    const parsed = parseFrontmatter(
      fs.readFileSync(path.join(dir, ".github", "skills", "contrib-demo", "SKILL.md"), "utf8")
    );
    assert.equal(parsed.valid, true);
    assert.equal(parsed.data.name, "contrib-demo");
    assert.deepEqual(parsed.data.tags, ["governance", "ci"]);
    assert.deepEqual(parsed.data.triggers, ["pull-request", "release-audit"]);
    assert.equal(typeof parsed.data.metadata, "object");

    const res = checkBilingualDocs(dir);
    assert.equal(res.ok, true);
    assert.equal(res.errors.length, 0);
  });

  test("blocks mismatched frontmatter.name, missing description, and malformed top-level YAML", () => {
    const dir = createTempFixture({
      ".github/skills/contrib-demo/SKILL.md": [
        "---",
        "name: wrong-name",
        "description: Some description",
        "---",
        "",
        "# body",
      ].join("\n"),
      ".github/skills/contrib-empty-desc/SKILL.md": [
        "---",
        "name: contrib-empty-desc",
        "description:",
        "  - not-a-scalar",
        "---",
        "",
        "# body",
      ].join("\n"),
      ".github/skills/contrib-bad-yaml/SKILL.md": [
        "---",
        "name: contrib-bad-yaml",
        "invalid top level line without colon",
        "---",
        "",
        "# body",
      ].join("\n"),
    });

    const res = checkBilingualDocs(dir);
    assert.equal(res.ok, false);
    const skillErrors = res.errors.filter((e) => e.rule === "GITHUB-SKILLS");
    assert.deepEqual(
      new Set(skillErrors.map((e) => e.file)),
      new Set([
        ".github/skills/contrib-demo/SKILL.md",
        ".github/skills/contrib-empty-desc/SKILL.md",
        ".github/skills/contrib-bad-yaml/SKILL.md",
      ])
    );
  });

  test("blocks stub pages padded only with headings, horizontal rules, and empty markdown tables", () => {
    const stubDoc = [
      "---",
      "title: Very Long Frontmatter Title That Should Not Count As Substantive Body",
      "---",
      "",
      "# Extremely Long Heading Title Exceeding Eighty Characters To Try Bypassing Naive Length Checks",
      "## Secondary Long Heading With Plenty Of Padding Characters Here Too",
      "",
      "---",
      "",
      "| | | |",
      "| --- | :---: | ---: |",
      "| | | |",
      "--- | ---",
      "",
      "Short stub note.",
      "",
    ].join("\n");

    assert.equal(extractSubstantiveBody(stubDoc), "Short stub note.");

    const dir = createTempFixture({
      "docs/en/stub.md": stubDoc,
      "docs/zh/stub.md": stubDoc,
    });

    const res = checkBilingualDocs(dir);
    assert.equal(res.ok, false);
    const stubErrors = res.errors.filter((e) => e.rule === "BILINGUAL-DOCS");
    assert.deepEqual(
      new Set(stubErrors.map((e) => e.file)),
      new Set(["docs/en/stub.md", "docs/zh/stub.md"])
    );
  });

  test("blocks root pairs that only mention the counterpart filename in plain text or code fences without a real link", () => {
    const dir = createTempFixture({
      "README.md": [
        "# CraneFilm",
        "",
        "Plain text mention of README.zh-CN.md without an actual link.",
        "Inline code mention `README.zh-CN.md`.",
        "",
        "```markdown",
        "[Fake link in fence](README.zh-CN.md)",
        "```",
        "",
        LONG_EN_PROSE,
      ].join("\n"),
      "CONTRIBUTING.zh-CN.md": [
        "# 参与贡献",
        "",
        "纯文本提到 CONTRIBUTING.md，但没有真实 Markdown 或 HTML 链接。",
        "",
        LONG_ZH_PROSE,
      ].join("\n"),
    });

    const res = checkBilingualDocs(dir);
    assert.equal(res.ok, false);
    assert.equal(
      res.errors.some((e) => e.rule === "BILINGUAL-README" && e.file === "README.md"),
      true
    );
    assert.equal(
      res.errors.some((e) => e.rule === "BILINGUAL-CONTRIBUTING" && e.file === "CONTRIBUTING.zh-CN.md"),
      true
    );
  });

  test("U-187: ignores desktop.ini, skips apps/*/release & docs/.vitepress/.temp, and catches root & fixture symlinks", () => {
    const dir = createTempFixture({
      "desktop.ini": "[.ShellClassInfo]\n",
      "docs/en/desktop.ini": "[.ShellClassInfo]\n",
      "apps/desktop/tests/fixtures/sample.md": "# Sample\n",
    });
    const missingTarget = path.join(dir, "missing-target");

    // Build output dirs that MUST be skipped during symlink scanning
    fs.mkdirSync(path.join(dir, "apps", "desktop", "release", "win-unpacked"), { recursive: true });
    fs.mkdirSync(path.join(dir, "docs", ".vitepress", ".temp"), { recursive: true });
    createBrokenSymlink(path.join(dir, "apps", "desktop", "release", "win-unpacked", "skip-link"), missingTarget);
    createBrokenSymlink(path.join(dir, "docs", ".vitepress", ".temp", "skip-link"), missingTarget);

    // Clean pass with desktop.ini and skipped build outputs
    const cleanRes = checkBilingualDocs(dir);
    assert.equal(cleanRes.ok, true, JSON.stringify(cleanRes.errors));

    // Symlinks on non-governance root file and inside apps/desktop/tests/fixtures/ MUST be caught
    const rootLink = createBrokenSymlink(path.join(dir, "AGENTS.md"), missingTarget);
    const fixtureLink = createBrokenSymlink(
      path.join(dir, "apps", "desktop", "tests", "fixtures", "bad-link.md"),
      missingTarget
    );
    assert.equal(rootLink && fixtureLink, true, "Expected symlink/junction creation to succeed in temp fixture");

    const badRes = checkBilingualDocs(dir);
    assert.equal(badRes.ok, false);
    const symFiles = new Set(badRes.errors.filter((e) => e.rule === "ZERO-SYMLINK").map((e) => e.file));
    assert.equal(symFiles.has("AGENTS.md"), true);
    assert.equal(symFiles.has("apps/desktop/tests/fixtures/bad-link.md"), true);
    assert.equal(symFiles.has("apps/desktop/release/win-unpacked/skip-link"), false);
    assert.equal(symFiles.has("docs/.vitepress/.temp/skip-link"), false);
  });

  test("U-187: parseFrontmatter strips inline YAML comments on quoted, unquoted, and block scalars while keeping # inside quotes and URLs", () => {
    const md = [
      "---",
      'name: "contrib-demo" # quoted inline comment',
      "alias: 'single-quoted # keep' # single-quoted inline comment",
      "description: Validate workflow steps # unquoted inline comment",
      "homepage: https://example.com/#anchor # trailing comment after URL",
      "notes: | # block scalar inline comment",
      "  Line one of notes.",
      "---",
      "",
      "# contrib-demo",
    ].join("\n");

    const parsed = parseFrontmatter(md);
    assert.equal(parsed.valid, true);
    assert.equal(parsed.data.name, "contrib-demo");
    assert.equal(parsed.data.alias, "single-quoted # keep");
    assert.equal(parsed.data.description, "Validate workflow steps");
    assert.equal(parsed.data.homepage, "https://example.com/#anchor");
    assert.equal(parsed.data.notes, "Line one of notes.");

    const dir = createTempFixture({
      ".github/skills/contrib-demo/SKILL.md": md,
    });
    const res = checkBilingualDocs(dir);
    assert.equal(res.ok, true, JSON.stringify(res.errors));
  });

  test("U-187: hasRealCrossLink supports reference-style links, multiline HTML anchors, escaped backticks, and rejects multi-backtick code spans", () => {
    assert.equal(
      hasRealCrossLink("Read [简体中文][zh-doc].\n\n[zh-doc]: ./README.zh-CN.md#top\n", "README.zh-CN.md"),
      true
    );
    assert.equal(
      hasRealCrossLink("Read [README.zh-CN.md][].\n\n[README.zh-CN.md]: README.zh-CN.md\n", "README.zh-CN.md"),
      true
    );
    assert.equal(
      hasRealCrossLink('<p>\n  <a\n    class="lang"\n    href="./README.zh-CN.md">\n    中文\n  </a>\n</p>\n', "README.zh-CN.md"),
      true
    );
    assert.equal(
      hasRealCrossLink("\\` [简体中文](README.zh-CN.md) \\`\n", "README.zh-CN.md"),
      true
    );
    assert.equal(
      hasRealCrossLink("Example ``[简体中文](README.zh-CN.md)`` only.\n", "README.zh-CN.md"),
      false
    );
    assert.equal(
      hasRealCrossLink("Unused definition only.\n\n[unused]: README.zh-CN.md\n", "README.zh-CN.md"),
      false
    );
  });

  test("U-187: checks single-file bilingual headings in CODE_OF_CONDUCT.md and SECURITY.md", () => {
    const dir = createTempFixture({
      "CODE_OF_CONDUCT.md": "# Code of Conduct\n\n## English\n\nOnly English text is present here without Chinese section.\n",
      "SECURITY.md": "# Security Policy\n\n## English\n\nShort.\n\n## 简体中文\n\n请通过私密安全公告渠道向维护者报告潜在安全漏洞。\n",
    });

    const res = checkBilingualDocs(dir);
    assert.equal(res.ok, false);
    const singleErrors = res.errors.filter((e) => e.rule === "BILINGUAL-SINGLE-FILE");
    assert.equal(singleErrors.some((e) => e.file === "CODE_OF_CONDUCT.md"), true);
    assert.equal(singleErrors.some((e) => e.file === "SECURITY.md"), true);
  });

  test("U-187: validates docs/.vitepress/config.ts enSidebar and zhSidebar symmetry when present", () => {
    const symmetricConfig = [
      "const enSidebar = [",
      '  { text: "Start", items: [{ text: "Home", link: "/en/" }, { text: "Guide", link: "/en/guide" }] }',
      '  // { text: "Ignored", items: [{ text: "Old", link: "/en/commented" }] }',
      "];",
      "const zhSidebar = [",
      '  { text: "开始", items: [{ text: "首页", link: "/zh/" }, { text: "指南", link: "/zh/guide" }] }',
      "];",
      "export default {};",
    ].join("\n");

    const okDir = createTempFixture({
      "docs/.vitepress/config.ts": symmetricConfig,
    });
    const okRes = checkBilingualDocs(okDir);
    assert.equal(okRes.ok, true, JSON.stringify(okRes.errors));

    const asymmetricConfig = [
      "const enSidebar = [",
      '  { text: "Start", items: [{ text: "Home", link: "/en/" }, { text: "Extra", link: "/en/extra" }] }',
      "];",
      "const zhSidebar = [",
      '  { text: "开始", items: [{ text: "首页", link: "/zh/" }] }',
      "];",
      "export default {};",
    ].join("\n");

    const badDir = createTempFixture({
      "docs/.vitepress/config.ts": asymmetricConfig,
    });
    const badRes = checkBilingualDocs(badDir);
    assert.equal(badRes.ok, false);
    assert.equal(
      badRes.errors.some((e) => e.rule === "BILINGUAL-SIDEBAR" && e.file === "docs/.vitepress/config.ts"),
      true
    );
  });
});
