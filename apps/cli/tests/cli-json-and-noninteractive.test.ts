import fs from "fs-extra";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";
import { build } from "tsup";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";

import {
  CliUserError,
  isNonInteractiveRuntime,
  runCliAction,
  runCliPrompt
} from "../src/lib/cli-errors.js";
import { assembleContentTree } from "../src/lib/content-assemble.js";
import { createProject } from "../src/lib/init.js";
import { initOrReadReviewBaseline } from "../src/lib/review-queue.js";
import { syncProject } from "../src/lib/sync.js";
import { verifyProject } from "../src/lib/verify.js";

const cliRoot = path.resolve(__dirname, "..");
const repoRoot = path.resolve(cliRoot, "..", "..");
const bundleOutDir = path.join(cliRoot, "dist-cli-json-test");
let cliEntry = "";

const tempRoots: string[] = [];
const runningServers: http.Server[] = [];

beforeAll(async () => {
  await fs.remove(bundleOutDir);
  await build({
    cwd: cliRoot,
    entry: ["src/index.ts"],
    format: ["esm"],
    dts: false,
    clean: true,
    outDir: bundleOutDir,
    silent: true,
    target: "es2022",
    tsconfig: "tsconfig.json"
  } as any);
  cliEntry = path.join(bundleOutDir, "index.js");
}, 60_000);

afterAll(async () => {
  await fs.remove(bundleOutDir);
});

afterEach(async () => {
  await Promise.all(
    runningServers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
          server.closeAllConnections?.();
        })
    )
  );
  await Promise.all(tempRoots.splice(0).map((dir) => fs.remove(dir)));
});

interface CliRunResult {
  code: number;
  stdout: string;
  stderr: string;
}

function runCli(
  args: string[],
  options?: {
    env?: NodeJS.ProcessEnv;
    cwd?: string;
    stdinText?: string;
    leaveStdinOpen?: boolean;
  }
): Promise<CliRunResult> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [cliEntry, ...args], {
      cwd: options?.cwd ?? repoRoot,
      env: options?.env ?? process.env,
      stdio: ["pipe", "pipe", "pipe"]
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    if (options?.stdinText !== undefined) {
      child.stdin.write(options.stdinText);
      child.stdin.end();
    } else if (!options?.leaveStdinOpen) {
      child.stdin.end();
    }
    child.on("close", (code) => {
      resolve({ code: code ?? 0, stdout, stderr });
    });
  });
}

const MINIMAL_PNG = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082",
  "hex"
);

async function seedRichContentProject(name: string): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "avw-cli-json-"));
  tempRoots.push(root);
  const projectRoot = await createProject({
    targetRoot: root,
    projectName: name,
    pack: "official-ai-video",
    ide: "codex",
    imagePlatform: "openai",
    videoPlatform: "seedance",
    startFrom: "research"
  });
  await syncProject({ repoRoot, projectRoot, ide: "codex", pack: "official-ai-video" });

  await fs.outputFile(
    path.join(projectRoot, "02_世界设定", "角色", "林青", "00_林青.md"),
    [
      "# 林青",
      "",
      "- ID：chr-000000000000000000000001",
      "- 主角色：是",
      "- 三视图引用：@林青三视图",
      ""
    ].join("\n"),
    "utf8"
  );
  await fs.outputFile(
    path.join(projectRoot, "02_世界设定", "场景", "早市", "00_早市.md"),
    [
      "# 早市",
      "",
      "- ID：scn-000000000000000000000001",
      "- 需要场景图：是",
      "- 场景图引用：@早市场景图",
      ""
    ].join("\n"),
    "utf8"
  );

  const shotDir = path.join(projectRoot, "03_分镜与镜头", "场-001_晨光早市", "镜头组-001_开摊", "镜头-001_推门见光");
  await fs.ensureDir(shotDir);
  await fs.writeFile(
    path.join(projectRoot, "03_分镜与镜头", "场-001_晨光早市", "00_场总览.md"),
    "# 场-001：晨光早市\n\n## 这一场讲什么\n\n清晨开摊。\n",
    "utf8"
  );
  await fs.writeFile(
    path.join(projectRoot, "03_分镜与镜头", "场-001_晨光早市", "镜头组-001_开摊", "00_镜头组总览.md"),
    "# 镜头组-001：开摊\n\n## 这一组讲什么\n\n推门见光。\n",
    "utf8"
  );
  await fs.writeFile(
    path.join(shotDir, "00_镜头-001_推门见光.md"),
    [
      "# 镜头 001：推门见光",
      "",
      "- 观看顺序：1",
      "- 目标时长：10秒",
      "",
      "## 一、分镜速览",
      "",
      "<!-- avw:auto:start name=分镜速览 -->",
      "<!-- avw:auto:end name=分镜速览 -->",
      "",
      "## 二、图片提示词",
      "",
      "<!-- avw:auto:start name=图片提示词 -->",
      "<!-- avw:auto:end name=图片提示词 -->",
      "",
      "## 三、完整视频提示词",
      "",
      "<!-- avw:manual:start name=视频提示词前段 -->",
      "参考 @林青三视图 与 @早市场景图。",
      "<!-- avw:manual:end name=视频提示词前段 -->",
      "",
      "<!-- avw:auto:start name=镜头段拼装 -->",
      "<!-- avw:auto:end name=镜头段拼装 -->",
      "",
      "<!-- avw:manual:start name=视频提示词后段 -->",
      "无配乐、无字幕。",
      "<!-- avw:manual:end name=视频提示词后段 -->",
      "",
      "<!-- avw:auto:start name=完整视频提示词预览 -->",
      "<!-- avw:auto:end name=完整视频提示词预览 -->",
      "",
      "## 自定义负面约束",
      "",
      "<!-- avw:manual:start name=自定义负面约束 -->",
      "- 画面中不出现现代广告牌",
      "<!-- avw:manual:end name=自定义负面约束 -->",
      ""
    ].join("\n"),
    "utf8"
  );
  await fs.writeFile(
    path.join(shotDir, "分镜-01.md"),
    [
      "# 分镜-01：推门见光",
      "",
      "## 一、本段正文（画面与动作）",
      "",
      "- 景别与视角：中景正面",
      "- 画面与动作：林青推开早市木门，晨光洒入。",
      "- 分镜时长：10秒",
      "",
      "## 二、关键帧",
      "",
      "#### 关键帧 01",
      "",
      "- 对应分镜：分镜 1",
      "- 关键时刻：推门瞬间",
      "",
      "```text",
      "林青推开早市木门，参考 @林青三视图 与 @早市场景图，晨光温暖，自然写实风格。",
      "```",
      "",
      "## 三、视频提示词片段",
      "",
      "```text",
      "镜头1：中景，林青推开早市木门，晨光洒入，环境风声清晰，无配乐、无字幕。",
      "```",
      ""
    ].join("\n"),
    "utf8"
  );

  await assembleContentTree(projectRoot, { force: true, skipBackup: true });
  await initOrReadReviewBaseline(projectRoot, { force: true });
  return projectRoot;
}

describe("cli-errors non-interactive & JSON envelope helpers", () => {
  test("isNonInteractiveRuntime respects explicit flag and AVW_NON_INTERACTIVE without reading CI", () => {
    const prevCi = process.env.CI;
    const prevAvw = process.env.AVW_NON_INTERACTIVE;
    const prevStdinTty = process.stdin.isTTY;
    const prevStdoutTty = process.stdout.isTTY;
    try {
      Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
      Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });
      process.env.CI = "true";
      delete process.env.AVW_NON_INTERACTIVE;

      expect(isNonInteractiveRuntime(false)).toBe(false);
      expect(isNonInteractiveRuntime(true)).toBe(true);

      process.env.AVW_NON_INTERACTIVE = "1";
      expect(isNonInteractiveRuntime(false)).toBe(true);

      process.env.AVW_NON_INTERACTIVE = "true";
      expect(isNonInteractiveRuntime(false)).toBe(true);
    } finally {
      if (prevCi === undefined) delete process.env.CI;
      else process.env.CI = prevCi;
      if (prevAvw === undefined) delete process.env.AVW_NON_INTERACTIVE;
      else process.env.AVW_NON_INTERACTIVE = prevAvw;
      Object.defineProperty(process.stdin, "isTTY", { value: prevStdinTty, configurable: true });
      Object.defineProperty(process.stdout, "isTTY", { value: prevStdoutTty, configurable: true });
    }
  });

  test("runCliPrompt rejects with non-interactive-prompt code and runCliAction outputs unified JSON errors", async () => {
    await expect(
      runCliPrompt(async () => "never", "blocked prompt", { nonInteractive: true })
    ).rejects.toMatchObject({
      name: "CliUserError",
      code: "non-interactive-prompt",
      message: "blocked prompt"
    });

    const logged: string[] = [];
    const origLog = console.log;
    const origExitCode = process.exitCode;
    console.log = (msg?: unknown) => {
      logged.push(String(msg ?? ""));
    };
    try {
      await runCliAction(
        async () => {
          throw new CliUserError("bad input", "pass --foo", "invalid-foo");
        },
        { debug: () => false, json: () => true }
      );
      expect(process.exitCode).toBe(1);
      expect(logged).toHaveLength(1);
      expect(JSON.parse(logged[0]!)).toEqual({
        ok: false,
        error: {
          code: "invalid-foo",
          message: "bad input",
          hint: "pass --foo"
        }
      });
    } finally {
      console.log = origLog;
      process.exitCode = origExitCode;
    }
  });
});

describe("CLI --json structured output across 12 commands & unified error envelopes", () => {
  test("verify / doctor / impact / content assemble & check / deviation list support leading & trailing --json", async () => {
    const projectRoot = await seedRichContentProject("json-core");

    // Lock shot-001 in .cranefilm/shot-overrides.json to verify locked visibility in JSON too
    await fs.outputFile(
      path.join(projectRoot, ".cranefilm", "shot-overrides.json"),
      JSON.stringify(
        {
          version: 1,
          shots: {
            "shot-001": {
              keyframes: [{ id: "keyframe-01", syncMode: "manual-locked", manualPrompt: "林青推开早市木门，参考 @林青三视图 与 @早市场景图，晨光温暖，自然写实风格。" }],
              video: {
                syncMode: "manual-locked",
                manualPrompt: "参考 @林青三视图 与 @早市场景图。\n\n镜头1：中景，林青推开早市木门，晨光洒入，环境风声清晰，无配乐、无字幕。"
              }
            }
          }
        },
        null,
        2
      ),
      "utf8"
    );

    // 1. content assemble --json (trailing --json)
    const assembleRes = await runCli(["content", "assemble", "--project", projectRoot, "--json"]);
    expect(assembleRes.code, assembleRes.stderr).toBe(0);
    const assembleJson = JSON.parse(assembleRes.stdout) as {
      ok: boolean;
      lockedOverrides?: Array<{ shotId: string; lockedKeyframeIds: string[]; videoPromptLocked: boolean }>;
    };
    expect(assembleJson.ok).toBe(true);
    expect(assembleJson.lockedOverrides).toEqual([
      { shotId: "shot-001", lockedKeyframeIds: ["keyframe-01"], videoPromptLocked: true }
    ]);

    // 2. content check --json (leading --json)
    const checkRes = await runCli(["--json", "content", "check", "--project", projectRoot]);
    expect(checkRes.code, checkRes.stderr).toBe(0);
    const checkJson = JSON.parse(checkRes.stdout) as { ok: boolean; issues: unknown[] };
    expect(checkJson).toEqual({ ok: true, issues: [] });

    // 3. verify --json (passing, and native verifyProject() remains clean)
    const nativeVerify = await verifyProject({ projectRoot, ide: "codex", pack: "official-ai-video" });
    expect(nativeVerify).toEqual({ ok: true, issues: [] });

    const verifyOkRes = await runCli(["verify", "--project", projectRoot, "--ide", "codex", "--json"]);
    expect(verifyOkRes.code, verifyOkRes.stderr).toBe(0);
    const verifyOkJson = JSON.parse(verifyOkRes.stdout) as { ok: boolean; issues: unknown[] };
    expect(verifyOkJson.ok).toBe(true);
    expect(verifyOkJson.issues).toEqual([]);

    // 4. impact --json (includes lockedAffectedShots) + missing target error envelope
    const impactRes = await runCli(["impact", "林青", "--project", projectRoot, "--json"]);
    expect(impactRes.code, impactRes.stderr).toBe(0);
    const impactJson = JSON.parse(impactRes.stdout) as {
      keyword: string;
      affectedShots: string[];
      lockedAffectedShots?: Array<{ shotId: string }>;
    };
    expect(impactJson.keyword).toBe("林青");
    expect(impactJson.affectedShots).toContain("shot-001");
    expect(impactJson.lockedAffectedShots?.[0]?.shotId).toBe("shot-001");

    const impactMissingArg = await runCli(["impact", "--project", projectRoot, "--json"]);
    expect(impactMissingArg.code).toBe(1);
    const impactErrJson = JSON.parse(impactMissingArg.stdout) as { ok: boolean; error: { code: string; message: string } };
    expect(impactErrJson.ok).toBe(false);
    expect(impactErrJson.error.code).toBe("missing-impact-target");

    // 5. doctor --freshness --json: stale-only exits 0
    const scriptPath = path.join(projectRoot, "01_概念策划", "剧本.md");
    const futureTime = new Date(Date.now() + 180_000);
    await fs.utimes(scriptPath, futureTime, futureTime);

    const doctorFreshRes = await runCli(["doctor", "--project", projectRoot, "--ide", "codex", "--freshness", "--json"]);
    expect(doctorFreshRes.code, doctorFreshRes.stderr).toBe(0);
    const doctorFreshJson = JSON.parse(doctorFreshRes.stdout) as {
      ok: boolean;
      summary: { issueCount: number; staleCount?: number };
      freshness?: { ok: boolean; staleItems: unknown[] };
    };
    expect(doctorFreshJson.ok).toBe(true);
    expect(doctorFreshJson.freshness?.ok).toBe(false);
    expect((doctorFreshJson.summary.staleCount ?? 0)).toBeGreaterThan(0);

    // 6. deviation list --json (valid & broken deviations.yaml)
    const devOkRes = await runCli(["deviation", "list", "--project", projectRoot, "--json"]);
    expect(devOkRes.code, devOkRes.stderr).toBe(0);
    const devOkJson = JSON.parse(devOkRes.stdout) as { ok: boolean; issues: unknown[] };
    expect(devOkJson.ok).toBe(true);
    expect(devOkJson.issues).toEqual([]);

    await fs.writeFile(path.join(projectRoot, "deviations.yaml"), "deviations:\n  - [broken\n", "utf8");
    const devBadRes = await runCli(["deviation", "list", "--project", projectRoot, "--json"]);
    expect(devBadRes.code).toBe(1);
    const devBadJson = JSON.parse(devBadRes.stdout) as { ok: boolean; issues: Array<{ code: string }> };
    expect(devBadJson.ok).toBe(false);
    expect(devBadJson.issues.length).toBeGreaterThan(0);

    // 7. verify --json & doctor --json on failing project (issues include group + advice)
    const verifyFailRes = await runCli(["verify", "--project", projectRoot, "--ide", "codex", "--json"]);
    expect(verifyFailRes.code).toBe(1);
    const verifyFailJson = JSON.parse(verifyFailRes.stdout) as {
      ok: boolean;
      issues: Array<{ code: string; group: string; advice: string[] }>;
    };
    expect(verifyFailJson.ok).toBe(false);
    expect(verifyFailJson.issues.length).toBeGreaterThan(0);
    expect(verifyFailJson.issues[0]?.group).toBe("Deviations");
    expect(verifyFailJson.issues[0]?.advice.length).toBeGreaterThan(0);

    const doctorFailRes = await runCli(["--json", "doctor", "--project", projectRoot, "--ide", "codex"]);
    expect(doctorFailRes.code).toBe(1);
    const doctorFailJson = JSON.parse(doctorFailRes.stdout) as {
      ok: boolean;
      groups: Array<{ group: string; items: Array<{ code: string; advice: string[] }> }>;
    };
    expect(doctorFailJson.ok).toBe(false);
    expect(doctorFailJson.groups.some((g) => g.group === "Deviations")).toBe(true);
  }, 60_000);

  test("media-list / media ingest / media import-batch / media prune / research ingest & inbox / review / libtv apply support --json", async () => {
    const projectRoot = await seedRichContentProject("json-media-research");

    // 1. media-list --json
    const mediaListRes = await runCli(["media-list", "--project", projectRoot, "--json"]);
    expect(mediaListRes.code, mediaListRes.stderr).toBe(0);
    const mediaListJson = JSON.parse(mediaListRes.stdout) as { ok: boolean; count: number; records: unknown[] };
    expect(mediaListJson.ok).toBe(true);
    expect(mediaListJson.count).toBe(0);
    expect(mediaListJson.records).toEqual([]);

    // 2. media ingest --dry-run --json (source file outside project)
    const externalDir = await fs.mkdtemp(path.join(os.tmpdir(), "avw-ingest-src-"));
    tempRoots.push(externalDir);
    const sampleImg = path.join(externalDir, "sample-src.png");
    await fs.outputFile(sampleImg, MINIMAL_PNG);
    const ingestRes = await runCli([
      "media", "ingest",
      "--project", projectRoot,
      "--target", "@林青三视图",
      "--file", sampleImg,
      "--dry-run",
      "--json"
    ]);
    expect(ingestRes.code, `${ingestRes.stdout}\n${ingestRes.stderr}`).toBe(0);
    const ingestJson = JSON.parse(ingestRes.stdout) as { items: unknown[] };
    expect(Array.isArray(ingestJson.items)).toBe(true);
    expect(ingestJson.items.length).toBe(1);

    // 3. media import-batch --dry-run --json
    const batchDir = await fs.mkdtemp(path.join(os.tmpdir(), "avw-batch-dir-"));
    tempRoots.push(batchDir);
    await fs.outputFile(path.join(batchDir, "林青_正面.png"), MINIMAL_PNG);
    const batchRes = await runCli([
      "media", "import-batch", batchDir,
      "--project", projectRoot,
      "--category", "character",
      "--dry-run",
      "--json"
    ]);
    expect(batchRes.code, `${batchRes.stdout}\n${batchRes.stderr}`).toBe(0);
    const batchJson = JSON.parse(batchRes.stdout) as { dryRun: boolean; items: unknown[] };
    expect(batchJson.dryRun).toBe(true);
    expect(Array.isArray(batchJson.items)).toBe(true);

    // 4. media prune --dry-run --json succeeds, and media prune --json without --yes/--dry-run fails cleanly with JSON error
    const pruneDryRes = await runCli(["media", "prune", "--project", projectRoot, "--dry-run", "--json"]);
    expect(pruneDryRes.code, `${pruneDryRes.stdout}\n${pruneDryRes.stderr}`).toBe(0);
    const pruneDryJson = JSON.parse(pruneDryRes.stdout) as { dryRun: boolean; items: unknown[] };
    expect(pruneDryJson.dryRun).toBe(true);
    expect(Array.isArray(pruneDryJson.items)).toBe(true);

    const pruneBlockedRes = await runCli(["media", "prune", "--project", projectRoot, "--json"]);
    expect(pruneBlockedRes.code).toBe(1);
    const pruneBlockedJson = JSON.parse(pruneBlockedRes.stdout) as { ok: boolean; error: { code: string; message: string } };
    expect(pruneBlockedJson.ok).toBe(false);
    expect(pruneBlockedJson.error.code).toBe("non-interactive-prompt");
    expect(pruneBlockedJson.error.message).toContain("--yes");

    // 5. research ingest --dry-run --json & research inbox --dry-run --json
    const researchNote = path.join(batchDir, "note.md");
    await fs.writeFile(researchNote, "# 调研笔记\n\n测试来源内容。\n", "utf8");
    const rIngestRes = await runCli([
      "research", "ingest",
      "--project", projectRoot,
      "--source", researchNote,
      "--dry-run",
      "--json"
    ]);
    expect(rIngestRes.code, rIngestRes.stderr).toBe(0);
    const rIngestJson = JSON.parse(rIngestRes.stdout) as { sourceId: string; dryRun: boolean };
    expect(rIngestJson.sourceId).toMatch(/^SRC-\d{4}$/u);
    expect(rIngestJson.dryRun).toBe(true);

    const rInboxRes = await runCli(["research", "inbox", "--project", projectRoot, "--dry-run", "--json"]);
    expect(rInboxRes.code, `${rInboxRes.stdout}\n${rInboxRes.stderr}`).toBe(0);
    const rInboxJson = JSON.parse(rInboxRes.stdout) as { dryRun: boolean; ingested: unknown[] };
    expect(rInboxJson.dryRun).toBe(true);
    expect(Array.isArray(rInboxJson.ingested)).toBe(true);

    // 6. Existing --json commands emit unified JSON error envelope on failure
    const missingBaselineErr = await runCli([
      "review", "baseline-init",
      "--project", path.join(projectRoot, "does-not-exist"),
      "--json"
    ]);
    expect(missingBaselineErr.code).toBe(1);
    expect(JSON.parse(missingBaselineErr.stdout)).toMatchObject({
      ok: false,
      error: { message: expect.stringContaining("Project root") }
    });

    const badPushErr = await runCli([
      "review", "push",
      "--project", projectRoot,
      "--title", "   ",
      "--summary", "ok",
      "--json"
    ]);
    expect(badPushErr.code).toBe(1);
    expect(JSON.parse(badPushErr.stdout)).toMatchObject({
      ok: false,
      error: { code: "review-invalid-argument" }
    });

    const libtvApplyErr = await runCli([
      "libtv", "apply",
      "--project", projectRoot,
      "--only", "keyframes",
      "--json"
    ]);
    expect(libtvApplyErr.code).toBe(1);
    expect(JSON.parse(libtvApplyErr.stdout)).toMatchObject({
      ok: false,
      error: { message: expect.stringContaining("--allow-generation") }
    });

    // 7. review push text mode surfaces locked override conflicts
    await fs.outputFile(
      path.join(projectRoot, ".cranefilm", "shot-overrides.json"),
      JSON.stringify(
        {
          version: 1,
          shots: {
            "shot-001": {
              video: { syncMode: "manual-locked", manualPrompt: "锁定视频提示词" }
            }
          }
        },
        null,
        2
      ),
      "utf8"
    );
    const sbPath = path.join(
      projectRoot,
      "03_分镜与镜头",
      "场-001_晨光早市",
      "镜头组-001_开摊",
      "镜头-001_推门见光",
      "分镜-01.md"
    );
    await fs.appendFile(sbPath, "\n补充镜头动作细节。\n", "utf8");
    const pushTextRes = await runCli([
      "review", "push",
      "--project", projectRoot,
      "--title", "修改第一镜",
      "--summary", "测试锁定冲突文案"
    ]);
    expect(pushTextRes.code, pushTextRes.stderr).toBe(0);
    expect(pushTextRes.stdout).toContain("lockedConflicts=1");
    expect(pushTextRes.stdout).toContain("锁定冲突");
    expect(pushTextRes.stdout).toContain("shot-001");
  }, 60_000);
});

describe("Anti-hang hardening: verify PTY default non-interactive, libtv login web --timeout, libtv node --stdin", () => {
  test("verify does NOT hang or prompt in a simulated PTY unless --interactive is explicitly passed", async () => {
    const projectRoot = await seedRichContentProject("pty-verify");
    // Break deviations.yaml so verify fails
    await fs.writeFile(path.join(projectRoot, "deviations.yaml"), "deviations:\n  - [broken\n", "utf8");

    const runInSimulatedPty = (argvArgs: string[], extraEnv?: NodeJS.ProcessEnv): Promise<CliRunResult> => {
      const harness = [
        'Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });',
        'Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });',
        'process.stdin.setRawMode = () => process.stdin;',
        `process.argv = [process.execPath, process.env.AVW_ENTRY, ...JSON.parse(process.env.AVW_ARGS)];`,
        'await import(process.env.AVW_ENTRY_URL);'
      ].join("\n");
      return new Promise((resolve) => {
        const child = spawn(process.execPath, ["--input-type=module", "-e", harness], {
          env: {
            ...process.env,
            ...extraEnv,
            AVW_ENTRY: cliEntry,
            AVW_ENTRY_URL: pathToFileURL(cliEntry).href,
            AVW_ARGS: JSON.stringify(argvArgs)
          },
          stdio: ["pipe", "pipe", "pipe"]
        });
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (chunk) => {
          stdout += String(chunk);
        });
        child.stderr.on("data", (chunk) => {
          stderr += String(chunk);
        });
        // Leave stdin open intentionally to detect any hang!
        child.on("close", (code) => resolve({ code: code ?? 0, stdout, stderr }));
      });
    };

    const defaultPtyRes = await runInSimulatedPty(["verify", "--project", projectRoot, "--ide", "codex"]);
    expect(defaultPtyRes.code).toBe(1);
    expect(defaultPtyRes.stderr).toContain("invalid-deviations-yaml");
    expect(defaultPtyRes.stdout).not.toContain("将以下问题登记为已接受偏离");

    const interactiveBlockedRes = await runInSimulatedPty(
      ["verify", "--project", projectRoot, "--ide", "codex", "--interactive"],
      { AVW_NON_INTERACTIVE: "1" }
    );
    expect(interactiveBlockedRes.code).toBe(1);
    expect(interactiveBlockedRes.stdout).not.toContain("将以下问题登记为已接受偏离");
  }, 30_000);

  test("libtv login web respects --timeout, --non-interactive, AVW_NON_INTERACTIVE, and --json error envelope", async () => {
    const invalidTimeout = await runCli(["libtv", "login", "web", "--timeout", "0"]);
    expect(invalidTimeout.code).toBe(1);
    expect(invalidTimeout.stderr).toContain("--timeout");

    const overflowTimeout = await runCli(["libtv", "login", "web", "--timeout", "86401"]);
    expect(overflowTimeout.code).toBe(1);
    expect(overflowTimeout.stderr).toContain("86400");

    const envBlocked = await runCli(["libtv", "login", "web", "--timeout", "5"], {
      env: { ...process.env, AVW_NON_INTERACTIVE: "1" }
    });
    expect(envBlocked.code).toBe(1);
    expect(envBlocked.stderr).toContain("非交互模式");

    const jsonBlocked = await runCli(["--json", "libtv", "login", "web", "--timeout", "5"]);
    expect(jsonBlocked.code).toBe(1);
    const jsonErr = JSON.parse(jsonBlocked.stdout) as { ok: boolean; error: { code: string; message: string } };
    expect(jsonErr.ok).toBe(false);
    expect(jsonErr.error.code).toBe("non-interactive-login-web");

    const timedOut = await runCli(["libtv", "login", "web", "--timeout", "1"]);
    expect(timedOut.code).toBe(1);
    expect(timedOut.stderr).toContain("超时");
  }, 30_000);

  test("libtv node ignores open stdin by default and reads NDJSON only when --stdin is passed", async () => {
    // 1. Default without --stdin exits immediately even when stdin is never closed
    const openPipeDefault = await runCli(
      ["libtv", "--mock", "node", "missing-node", "-p", "mock-project"],
      { leaveStdinOpen: true }
    );
    expect(openPipeDefault.code).toBe(1);
    expect(openPipeDefault.stderr).toContain("未找到节点");

    // 2. Local 127.0.0.1 HTTP stub verifies --stdin reads NDJSON nodeKey as left reference
    let receivedUpdateBody: unknown = null;
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const bodyText = Buffer.concat(chunks).toString("utf8");
        if ((req.url ?? "").includes("edit") || (req.url ?? "").includes("update")) {
          try {
            receivedUpdateBody = JSON.parse(bodyText);
          } catch {
            receivedUpdateBody = bodyText;
          }
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ code: 0, data: { nodeKey: "target-key", updated: true } }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            code: 0,
            data: {
              projectMeta: { uuid: "stub-proj", name: "Stub" },
              nodeList: [
                { nodeKey: "left-key-1", type: 2, name: "左节点", data: JSON.stringify({ url: ["https://cdn.example.com/a.png"] }) },
                { nodeKey: "target-key", type: 2, name: "目标节点", data: JSON.stringify({}) }
              ],
              connectionList: []
            }
          })
        );
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    runningServers.push(server);
    const { port } = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${port}`;
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      LIBTV_TOKEN: "stub-token",
      LIBTV_USER_UUID: "stub-user",
      LIBTV_API_BASE_URL: baseUrl,
      LIBTV_CANVAS_API_BASE_URL: baseUrl,
      LIBTV_ALLOW_INSECURE_LOCAL_HTTP: "1"
    };

    // Without --stdin, piped NDJSON is ignored and target node is simply queried (no update call)
    const noStdinRes = await runCli(["libtv", "node", "target-key", "-p", "stub-proj"], {
      env,
      stdinText: '{"nodeKey":"left-key-1"}\n'
    });
    expect(noStdinRes.code, noStdinRes.stderr).toBe(0);
    expect(JSON.parse(noStdinRes.stdout)).toMatchObject({ nodeKey: "target-key" });
    expect(receivedUpdateBody).toBeNull();

    // With --stdin and an unclosed pipe, AVW_STDIN_TIMEOUT_MS triggers clean timeout instead of hanging
    const stdinTimeoutRes = await runCli(["libtv", "node", "target-key", "-p", "stub-proj", "--stdin"], {
      env: { ...env, AVW_STDIN_TIMEOUT_MS: "250" },
      leaveStdinOpen: true
    });
    expect(stdinTimeoutRes.code).toBe(1);
    expect(stdinTimeoutRes.stderr).toContain("读取 stdin 超时");

    // With --stdin and valid NDJSON, left-key-1 is resolved and triggers update (or errors on missing left ref)
    const missingLeftRes = await runCli(["libtv", "node", "target-key", "-p", "stub-proj", "--stdin"], {
      env,
      stdinText: '{"nodeKey":"nonexistent-left-key"}\n'
    });
    expect(missingLeftRes.code).toBe(1);
    expect(missingLeftRes.stderr).toContain("未找到左侧节点: nonexistent-left-key");

    // With --stdin and multi-byte UTF-8 nodeKey, Buffer concat preserves UTF-8 cleanly
    const utf8LeftRes = await runCli(["libtv", "node", "target-key", "-p", "stub-proj", "--stdin"], {
      env,
      stdinText: '{"nodeKey":"中文节点-关键帧"}\n'
    });
    expect(utf8LeftRes.code).toBe(1);
    expect(utf8LeftRes.stderr).toContain("未找到左侧节点: 中文节点-关键帧");
  }, 30_000);
});

describe("Commander parse-time errors under --json emit unified JSON error envelopes", () => {
  test("missing required options/arguments and unknown options return valid JSON on stdout with clean stderr for leading & trailing --json", async () => {
    const cases: Array<{
      label: string;
      leading: string[];
      trailing: string[];
      expectedCode: string;
      expectedMessageSubstr: string;
    }> = [
      {
        label: "missing --project",
        leading: ["--json", "verify", "--ide", "codex"],
        trailing: ["verify", "--ide", "codex", "--json"],
        expectedCode: "commander.missingMandatoryOptionValue",
        expectedMessageSubstr: "--project"
      },
      {
        label: "missing --ide",
        leading: ["--json", "verify", "--project", "."],
        trailing: ["verify", "--project", ".", "--json"],
        expectedCode: "commander.missingMandatoryOptionValue",
        expectedMessageSubstr: "--ide"
      },
      {
        label: "missing --title",
        leading: ["--json", "review", "push", "--project", ".", "--summary", "ok"],
        trailing: ["review", "push", "--project", ".", "--summary", "ok", "--json"],
        expectedCode: "commander.missingMandatoryOptionValue",
        expectedMessageSubstr: "--title"
      },
      {
        label: "missing <dir>",
        leading: ["--json", "media", "import-batch", "--project", "."],
        trailing: ["media", "import-batch", "--project", ".", "--json"],
        expectedCode: "commander.missingArgument",
        expectedMessageSubstr: "dir"
      },
      {
        label: "unknown --unknown-flag",
        leading: ["--json", "verify", "--project", ".", "--ide", "codex", "--unknown-flag"],
        trailing: ["verify", "--project", ".", "--ide", "codex", "--unknown-flag", "--json"],
        expectedCode: "commander.unknownOption",
        expectedMessageSubstr: "--unknown-flag"
      }
    ];

    for (const item of cases) {
      for (const [position, args] of [
        ["leading", item.leading],
        ["trailing", item.trailing]
      ] as const) {
        const res = await runCli(args);
        expect(res.code, `${item.label} (${position}) exitCode`).not.toBe(0);
        expect(res.stderr.trim(), `${item.label} (${position}) stderr must be clean`).toBe("");
        const parsed = JSON.parse(res.stdout) as {
          ok: boolean;
          error: { code: string; message: string };
        };
        expect(parsed.ok, `${item.label} (${position}) ok`).toBe(false);
        expect(parsed.error.code, `${item.label} (${position}) error.code`).toBe(item.expectedCode);
        expect(parsed.error.message, `${item.label} (${position}) error.message`).toContain(item.expectedMessageSubstr);
        expect(parsed.error.message).not.toMatch(/^error:/iu);
      }
    }

    // --help --json / --json --help / --version --json retain standard help/version output and exit 0
    const helpWithJson = await runCli(["--help", "--json"]);
    expect(helpWithJson.code, helpWithJson.stderr).toBe(0);
    expect(helpWithJson.stderr).toBe("");
    expect(helpWithJson.stdout).toContain("Usage:");

    const subHelpWithJson = await runCli(["verify", "--json", "--help"]);
    expect(subHelpWithJson.code, subHelpWithJson.stderr).toBe(0);
    expect(subHelpWithJson.stderr).toBe("");
    expect(subHelpWithJson.stdout).toContain("--project");

    const versionWithJson = await runCli(["--version", "--json"]);
    expect(versionWithJson.code, versionWithJson.stderr).toBe(0);
    expect(versionWithJson.stderr).toBe("");
    expect(versionWithJson.stdout.trim()).toBe("0.1.0");

    // Non-JSON missing required option preserves standard stderr error and empty stdout
    const nonJsonMissing = await runCli(["verify", "--ide", "codex"]);
    expect(nonJsonMissing.code).not.toBe(0);
    expect(nonJsonMissing.stdout).toBe("");
    expect(nonJsonMissing.stderr).toContain("--project");
  }, 30_000);
});
