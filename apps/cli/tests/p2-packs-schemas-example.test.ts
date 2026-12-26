import fs from "fs-extra";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";

import { CliUserError } from "../src/lib/cli-errors.js";
import { STEP7_FILES, SUPPORTED_IDES, SUPPORTED_PLATFORMS } from "../src/lib/constants.js";
import { createProject } from "../src/lib/init.js";
import { IDE_RUNTIME_REQUIREMENTS, LEGACY_BRAND_MIRROR_DIRS, syncProject } from "../src/lib/sync.js";
import { verifyProject } from "../src/lib/verify.js";
import { parseYaml } from "../src/lib/yaml.js";

const repoRoot = path.resolve(__dirname, "..", "..", "..");
const packRoot = path.join(repoRoot, "packs", "official-ai-video");
const exampleRoot = path.join(repoRoot, "examples", "官方示例-云上早市");

const tempRoots: string[] = [];

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((dir) => fs.remove(dir).catch(() => undefined)));
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

describe("U-177: quality-gates.md & workflow-spec.md Step 3/5 contract alignment", () => {
  test("removes retired 00_镜头组说明.md & 开场参考/首帧参考 rules and aligns Step 5 markers + 5 reference asset kinds", async () => {
    const qualityGates = await fs.readFile(path.join(packRoot, "workflow", "quality-gates.md"), "utf8");
    const workflowSpec = await fs.readFile(path.join(packRoot, "workflow", "workflow-spec.md"), "utf8");

    expect(qualityGates).not.toContain("00_镜头组说明.md");
    expect(qualityGates).not.toContain("开场参考");
    expect(qualityGates).not.toContain("首帧参考");
    expect(qualityGates).toContain("00_镜头组总览.md");
    expect(qualityGates).toContain("@xx道具图");
    expect(qualityGates).toContain("@xx风格图");
    expect(qualityGates).toContain("@xx衔接帧");
    for (const marker of ["默认视频平台", "目标时长", "画幅", "参考素材", "素材上传顺序", "负面约束"]) {
      expect(qualityGates, `quality-gates.md missing ${marker}`).toContain(marker);
      expect(workflowSpec, `workflow-spec.md missing ${marker}`).toContain(marker);
    }
    expect(workflowSpec).not.toContain("开场参考");
  });
});

describe("U-178: platform-dreamina-canvas, capability-index, execution-mode & source-mapping parity", () => {
  test("documents D67 dreamina bindings & ingest flags, 2-line footer, Step 6 Chinese files + pruned state, and Step 7 film-publisher", async () => {
    const dreamina = await fs.readFile(path.join(packRoot, "workflow", "indexes", "platform-dreamina-canvas.md"), "utf8");
    expect(dreamina).toContain(".cranefilm/dreamina-bindings.json");
    expect(dreamina).toContain("cranefilm dreamina status|bind|unbind|lookup-upload|record-upload");
    expect(dreamina).toContain("get_dreamina_status");
    expect(dreamina).toContain("@风格名风格图");
    expect(dreamina).toContain("--target reference");
    expect(dreamina).toContain("--skip-duplicates");
    expect(dreamina).not.toContain("不在创作事实源或本参考文档中写死未定型的本地绑定文件名或私有字段");

    const capabilityIndex = await fs.readFile(path.join(packRoot, "workflow", "indexes", "capability-index.md"), "utf8");
    expect(capabilityIndex).toContain("> **【当前】**");
    expect(capabilityIndex).toContain("> **【下一步】**");
    expect(capabilityIndex).not.toContain("紧凑版状态回报");

    const executionMode = await fs.readFile(path.join(packRoot, "workflow", "execution-mode.md"), "utf8");
    expect(executionMode).not.toContain("00_execution_plan.md");
    expect(executionMode).not.toContain("01_image_execution_plan.md");
    expect(executionMode).not.toContain("02_video_execution_plan.md");
    expect(executionMode).toContain("06_执行计划/00_执行计划.md");
    expect(executionMode).toContain("06_执行计划/01_图片执行计划.md");
    expect(executionMode).toContain("06_执行计划/02_视频执行计划.md");
    expect(executionMode).toContain("06_执行计划/03_剪映后期剪辑清单.md");
    expect(executionMode).toContain("06_执行计划/包装物料/");
    expect(executionMode).toContain("已清理（未本地保留）");

    const sourceMapping = await fs.readFile(path.join(packRoot, "workflow", "indexes", "source-mapping.md"), "utf8");
    expect(sourceMapping).toContain("packs/official-ai-video/skills-longform/film-publisher.md");
  });
});

describe("U-179: ide-integrations/*/README.md unified structure & sync/verify parity", () => {
  test("all 4 IDE READMEs share ## 8. Adapter Contract, cover IDE_RUNTIME_REQUIREMENTS, and drop fictional cranefilm/ dir", async () => {
    for (const ide of SUPPORTED_IDES) {
      const readmePath = path.join(packRoot, "ide-integrations", ide, "README.md");
      const content = await fs.readFile(readmePath, "utf8");

      expect(content, `${ide}/README.md missing ## 8. Adapter Contract`).toContain("## 8. Adapter Contract");
      expect(content, `${ide}/README.md should not have old ## 5.0`).not.toContain("## 5.0 Adapter Contract");
      expect(content, `${ide}/README.md should not cite fictional cranefilm/ dir`).not.toMatch(/(?<![./a-zA-Z0-9_-])`cranefilm\/`/u);
      expect(content, `${ide}/README.md should cite D65 review annotations`).toContain("cranefilm review annotations");
      expect(content, `${ide}/README.md should cite review/annotations resource`).toContain("review/annotations");

      for (const req of IDE_RUNTIME_REQUIREMENTS[ide]) {
        expect(content, `${ide}/README.md missing required path ${req.path}`).toContain(req.path);
      }
    }

    const claudeReadme = await fs.readFile(path.join(packRoot, "ide-integrations", "claude-code", "README.md"), "utf8");
    expect(claudeReadme).not.toContain("如果团队只愿意维护一个入口，则优先维护 `CLAUDE.md`");

    const codexReadme = await fs.readFile(path.join(packRoot, "ide-integrations", "codex", "README.md"), "utf8");
    expect(codexReadme).not.toContain("cranefilm/README.md");
    const codexContract = codexReadme.slice(codexReadme.indexOf("## 8. Adapter Contract"));
    expect(codexContract).toContain(".codex/README.md");
    expect(codexContract).toContain(".codex/agent-rules.md");
    expect(codexContract).toContain(".codex/repo-context.md");

    const cursorReadme = await fs.readFile(path.join(packRoot, "ide-integrations", "cursor", "README.md"), "utf8");
    expect(cursorReadme).not.toContain("step1-7/*.mdc");
    expect(cursorReadme).toContain("step0-7/*.mdc");

    const traeReadme = await fs.readFile(path.join(packRoot, "ide-integrations", "trae", "README.md"), "utf8");
    expect(traeReadme).toContain("- `.trae/rules/`");
  });
});

describe("U-180: schemas/*.schema.json parity with CLI Zod, pack.yaml, starter & example configs", () => {
  test("all 4 JSON schemas enforce strict additionalProperties, exact enums, semver & positive aspect_ratio regexes", async () => {
    const packSchema = await fs.readJson(path.join(repoRoot, "schemas", "workflow-pack.schema.json"));
    const configSchema = await fs.readJson(path.join(repoRoot, "schemas", "project-config.schema.json"));
    const platformSchema = await fs.readJson(path.join(repoRoot, "schemas", "generation-platform.schema.json"));
    const ideSchema = await fs.readJson(path.join(repoRoot, "schemas", "ide-target.schema.json"));

    // 1. workflow-pack.schema.json validates pack.yaml
    expect(packSchema.additionalProperties).toBe(false);
    expect(packSchema.properties.defaultVideoPlatform.enum).toEqual([...SUPPORTED_PLATFORMS]);
    const packYaml = parseYaml(await fs.readFile(path.join(packRoot, "pack.yaml"), "utf8")) as Record<string, unknown>;
    const packNameRe = new RegExp(packSchema.properties.name.pattern, "u");
    const packVerRe = new RegExp(packSchema.properties.version.pattern, "u");
    for (const key of Object.keys(packYaml)) {
      expect(packSchema.properties[key], `pack.yaml key ${key} missing in workflow-pack.schema.json`).toBeDefined();
    }
    expect(packNameRe.test(String(packYaml.name))).toBe(true);
    expect(packNameRe.test("../evil")).toBe(false);
    expect(packNameRe.test(".hidden")).toBe(false);
    expect(packVerRe.test(String(packYaml.version))).toBe(true);
    expect(packVerRe.test("0.1.0-rc.1+build.1")).toBe(true);
    expect(packSchema.properties.defaultVideoPlatform.enum).toContain(packYaml.defaultVideoPlatform);

    // 2. project-config.schema.json strictness & regex parity
    expect(configSchema.additionalProperties).toBe(false);
    expect(configSchema.properties.platforms.additionalProperties).toBe(false);
    expect(configSchema.properties.platforms.properties.image.additionalProperties).toBe(false);
    expect(configSchema.properties.platforms.properties.video.additionalProperties).toBe(false);
    expect(configSchema.properties.workflow.additionalProperties).toBe(false);
    expect(configSchema.properties.lint.additionalProperties).toBe(false);
    expect(configSchema.properties.content.additionalProperties).toBe(false);
    expect(configSchema.properties.libtv.additionalProperties).toBe(false);

    const minVerRe = new RegExp(configSchema.properties.minAppVersion.pattern, "u");
    expect(minVerRe.test("0.1.0")).toBe(true);
    expect(minVerRe.test("0.1.0-rc.1+build.1")).toBe(true);
    expect(minVerRe.test("v0.1.0")).toBe(false);

    const aspectRe = new RegExp(configSchema.properties.aspect_ratio.pattern, "u");
    expect(aspectRe.test("16:9")).toBe(true);
    expect(aspectRe.test("21:9")).toBe(true);
    expect(aspectRe.test("2.39:1")).toBe(true);
    expect(aspectRe.test("0:0")).toBe(false);
    expect(aspectRe.test("0:9")).toBe(false);
    expect(aspectRe.test("16:0")).toBe(false);

    const cfgPackRe = new RegExp(configSchema.properties.pack.pattern, "u");
    expect(cfgPackRe.test("official-ai-video")).toBe(true);
    expect(cfgPackRe.test("../escape")).toBe(false);

    // Validate real starter & example configs against top-level schema keys
    for (const cfgPath of [
      path.join(packRoot, "starters", "solo-director-project", "project.config.yaml"),
      path.join(exampleRoot, "project.config.yaml")
    ]) {
      const cfg = parseYaml(await fs.readFile(cfgPath, "utf8")) as Record<string, unknown>;
      for (const reqKey of configSchema.required as string[]) {
        expect(cfg[reqKey], `${cfgPath} missing required ${reqKey}`).toBeDefined();
      }
      for (const key of Object.keys(cfg)) {
        expect(configSchema.properties[key], `${cfgPath} unexpected key ${key}`).toBeDefined();
      }
    }

    // 3. generation-platform.schema.json & ide-target.schema.json
    expect(platformSchema.additionalProperties).toBe(false);
    expect(platformSchema.properties.name.enum).toEqual([...SUPPORTED_PLATFORMS]);
    expect(ideSchema.additionalProperties).toBe(false);
    expect(ideSchema.properties.ide.enum).toEqual([...SUPPORTED_IDES]);
    const syncRules = parseYaml(await fs.readFile(path.join(packRoot, "checks", "sync-rules.yaml"), "utf8")) as {
      syncTargets: Record<string, Record<string, string>>;
    };
    for (const [ide, target] of Object.entries(syncRules.syncTargets)) {
      expect(ideSchema.properties.ide.enum).toContain(ide);
      for (const field of Object.keys(target)) {
        expect(ideSchema.properties[field], `ide-target.schema.json missing field ${field}`).toBeDefined();
      }
    }
  });
});

describe("U-181 (Q2 Option 1): official example internal consistency & sync.ts legacy brand mirror cleanup", () => {
  test("official example has aligned Step 0-7 facts, canonical Step 3 fields with 分镜时长, and passes verify with 0 warnings", async () => {
    const decisionLog = await fs.readFile(path.join(exampleRoot, "01_概念策划", "00_决策记录.md"), "utf8");
    expect(decisionLog).toContain("约 45 秒");
    expect(decisionLog).toContain("gpt-image-2");
    expect(decisionLog).toContain("SRC-0001");
    expect(decisionLog).not.toContain("约 90 秒");
    expect(decisionLog).not.toContain("图片 openai");
    expect(decisionLog).not.toContain("无 SRC 需求");

    const kernel = await fs.readFile(path.join(exampleRoot, "01_概念策划", "故事内核.md"), "utf8");
    expect(kernel).toContain("约 45 秒");
    expect(kernel).toContain("步骤四图片提示词默认平台：gpt-image-2");
    expect(kernel).toContain("SRC-0001");

    const scriptPath = path.join(exampleRoot, "01_概念策划", "剧本.md");
    expect(await fs.pathExists(scriptPath)).toBe(true);

    // Complete 5-file Step 7 publish materials
    for (const file of STEP7_FILES) {
      expect(await fs.pathExists(path.join(exampleRoot, "07_发布物料", file)), `missing 07_发布物料/${file}`).toBe(true);
    }

    // Step 3 scene/group/storyboards upgraded to canonical fields with 分镜时长
    const sceneOverview = await fs.readFile(
      path.join(exampleRoot, "03_分镜与镜头", "场-001_云上早市", "00_场总览.md"),
      "utf8"
    );
    expect(sceneOverview).toContain("# 场 001 总览：云上早市");
    expect(sceneOverview).not.toContain("（写这一场在故事里的位置与作用。）");

    const groupOverview = await fs.readFile(
      path.join(exampleRoot, "03_分镜与镜头", "场-001_云上早市", "镜头组-001_清晨邀约", "00_镜头组总览.md"),
      "utf8"
    );
    expect(groupOverview).toContain("# 镜头组-001 镜头组总览：清晨邀约");

    for (const shotDirName of ["镜头-001_清晨前的邀请", "镜头-002_云上早市的黑伞", "镜头-003_翻牌后的远行"]) {
      for (const sbName of ["分镜-01.md", "分镜-02.md"]) {
        const sbText = await fs.readFile(
          path.join(exampleRoot, "03_分镜与镜头", "场-001_云上早市", "镜头组-001_清晨邀约", shotDirName, sbName),
          "utf8"
        );
        expect(sbText).toContain("## 一、本段正文（画面与动作）");
        expect(sbText).toContain("## 二、关键帧");
        expect(sbText).toContain("## 三、视频提示词片段");
        expect(sbText).toContain("- **分镜时长**：");
      }
    }

    // Fresh copy verifies cleanly with zero issues and zero warnings
    const tempRoot = await makeTempDir("avw-u181-example-");
    const copyRoot = path.join(tempRoot, "官方示例-云上早市");
    await fs.copy(exampleRoot, copyRoot, {
      filter: (p) => !p.includes(`${path.sep}.codex${path.sep}`) && !p.includes(`${path.sep}_views${path.sep}`)
    });
    await syncProject({ repoRoot, projectRoot: copyRoot, pack: "official-ai-video", ide: "codex" });
    const verifyRes = await verifyProject({ projectRoot: copyRoot, pack: "official-ai-video", ide: "codex" });
    expect(verifyRes).toMatchObject({ ok: true, issues: [] });
    expect(verifyRes.warnings ?? []).toEqual([]);
  });

  test("syncProject auto-removes regular non-symlink pre-D69 legacy mirror dirs and refuses symlinked legacy dirs", async () => {
    const tempRoot = await makeTempDir("avw-u181-sync-");
    const projectRoot = await createProject({
      targetRoot: tempRoot,
      projectName: "legacy-mirror-cleanup",
      pack: "official-ai-video",
      ide: "codex",
      imagePlatform: "gpt-image-2",
      videoPlatform: "seedance"
    });

    // 1) Regular pre-D69 .codex/ai-video-workflow directory is cleaned up automatically
    const legacyCodexDir = path.join(projectRoot, ".codex", "ai-video-workflow");
    await fs.ensureDir(legacyCodexDir);
    await fs.writeFile(path.join(legacyCodexDir, "old.md"), "# retired template\n", "utf8");

    const res = await syncProject({ repoRoot, projectRoot, pack: "official-ai-video", ide: "codex" });
    expect(res.cleanedLegacyMirrorDirs).toEqual([...LEGACY_BRAND_MIRROR_DIRS.codex]);
    expect(await fs.pathExists(legacyCodexDir)).toBe(false);

    // 2) Symlinked/junctioned .codex/ai-video-workflow pointing outside project MUST NOT be deleted
    const outsideDir = await makeTempDir("avw-u181-outside-");
    const sentinelFile = path.join(outsideDir, "keep-me.txt");
    await fs.writeFile(sentinelFile, "safe", "utf8");
    let linkCreated = false;
    try {
      await fs.symlink(outsideDir, legacyCodexDir, process.platform === "win32" ? "junction" : "dir");
      linkCreated = true;
    } catch {
      // ignore if OS denies symlink/junction privilege
    }
    if (linkCreated) {
      await expect(
        syncProject({ repoRoot, projectRoot, pack: "official-ai-video", ide: "codex" })
      ).rejects.toThrow(CliUserError);
      expect(await fs.readFile(sentinelFile, "utf8")).toBe("safe");
    }
  });
});
