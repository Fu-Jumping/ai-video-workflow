import fs from "fs-extra";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";

import {
  CONTENT_FORMAT_VERSION,
  DEFAULT_MIN_APP_VERSION,
  PROJECT_FORMAT_VERSION
} from "../src/lib/constants.js";
import { createProject } from "../src/lib/init.js";
import {
  contentFormatVersion,
  isMinAppVersionSupported,
  isSupportedContentFormatVersion,
  isSupportedProjectFormatVersion,
  projectFormatVersion,
  readProjectConfig
} from "../src/lib/project-config.js";
import { syncProject } from "../src/lib/sync.js";
import { verifyProject } from "../src/lib/verify.js";

const tempRoots: string[] = [];
const repoRoot = path.resolve(__dirname, "../../..");

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((dir) => fs.remove(dir)));
});

async function createProjectRoot(name: string): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "avw-content-format-"));
  tempRoots.push(root);
  await createProject({
    targetRoot: root,
    projectName: name,
    pack: "official-ai-video",
    ide: "codex",
    imagePlatform: "openai",
    videoPlatform: "seedance"
  });
  const projectRoot = path.join(root, name);
  await syncProject({ repoRoot, projectRoot, ide: "codex", pack: "official-ai-video" });
  return projectRoot;
}

async function rewriteConfig(projectRoot: string, mutate: (config: Record<string, unknown>) => void): Promise<void> {
  const { parseYaml, stringifyYaml } = await import("../src/lib/yaml.js");
  const configPath = path.join(projectRoot, "project.config.yaml");
  const parsed = parseYaml<Record<string, unknown>>(await fs.readFile(configPath, "utf8"));
  mutate(parsed);
  await fs.writeFile(configPath, stringifyYaml(parsed), "utf8");
}

describe("内容树格式版本", () => {
  test("新建项目在配置里写下格式版本", async () => {
    const projectRoot = await createProjectRoot("version-written");
    const raw = await fs.readFile(path.join(projectRoot, "project.config.yaml"), "utf8");
    expect(raw).toContain("format_version: " + String(CONTENT_FORMAT_VERSION));
    const { config, issues } = await readProjectConfig(projectRoot);
    expect(issues).toEqual([]);
    expect(contentFormatVersion(config)).toBe(CONTENT_FORMAT_VERSION);
  });

  test("缺 content.format_version 的早期项目按旧格式兼容读取且不修改原文件", async () => {
    const projectRoot = await createProjectRoot("legacy-project");
    await rewriteConfig(projectRoot, (config) => {
      delete config.content;
    });
    const rawBefore = await fs.readFile(path.join(projectRoot, "project.config.yaml"), "utf8");
    const { config, issues } = await readProjectConfig(projectRoot);
    expect(contentFormatVersion(config)).toBeNull();
    expect(isSupportedContentFormatVersion(null)).toBe(true);
    expect(issues.map((issue) => issue.code)).not.toContain("unsupported-content-format");
    const result = await verifyProject({ projectRoot, ide: "codex", pack: "official-ai-video" });
    expect(result.issues.map((issue) => issue.code)).not.toContain("unsupported-content-format");
    expect(await fs.readFile(path.join(projectRoot, "project.config.yaml"), "utf8")).toBe(rawBefore);
  });

  test("声明了不认识的格式版本或更高软件版本时校验报错并说清怎么处理", async () => {
    const projectRoot = await createProjectRoot("future-format");
    await rewriteConfig(projectRoot, (config) => {
      config.content = { format_version: 99 };
    });
    const { config, issues } = await readProjectConfig(projectRoot);
    expect(config).toBeNull();
    expect(isSupportedContentFormatVersion(99)).toBe(false);
    expect(issues.map((issue) => issue.code)).toContain("unsupported-content-format");
    const result = await verifyProject({ projectRoot, ide: "codex", pack: "official-ai-video" });
    const issue = result.issues.find((candidate) => candidate.code === "unsupported-content-format");
    expect(issue).toBeDefined();
    expect(issue?.path).toBe("project.config.yaml");
    expect(issue?.message).toContain("99");

    await rewriteConfig(projectRoot, (cfg) => {
      cfg.formatVersion = 2;
      cfg.minAppVersion = "9.9.9";
      cfg.content = { format_version: 1 };
    });
    const futureResult = await readProjectConfig(projectRoot);
    expect(futureResult.config).toBeNull();
    expect(isSupportedProjectFormatVersion(2)).toBe(false);
    expect(isSupportedProjectFormatVersion(PROJECT_FORMAT_VERSION)).toBe(true);
    expect(isMinAppVersionSupported("9.9.9", DEFAULT_MIN_APP_VERSION)).toBe(false);
    expect(futureResult.issues.map((candidate) => candidate.code)).toContain("unsupported-content-format");
  });

  test("缺顶层 formatVersion 但声明 content.format_version: 1 时保持兼容读取", async () => {
    const projectRoot = await createProjectRoot("missing-top-format");
    await rewriteConfig(projectRoot, (config) => {
      delete config.formatVersion;
    });
    const { config, issues } = await readProjectConfig(projectRoot);
    expect(config).not.toBeNull();
    expect(issues).toEqual([]);
    expect(projectFormatVersion(config)).toBeNull();
    expect(isSupportedProjectFormatVersion(null)).toBe(true);
  });

  test("格式版本写成非整数时按配置无效处理", async () => {
    const projectRoot = await createProjectRoot("bad-format");
    await rewriteConfig(projectRoot, (config) => {
      config.content = { format_version: 1.5 };
    });
    const { config, issues } = await readProjectConfig(projectRoot);
    expect(config).toBeNull();
    expect(issues.map((issue) => issue.code)).toContain("invalid-project-config");
  });
});
