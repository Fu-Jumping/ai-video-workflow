import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "fs-extra";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, test } from "vitest";

import {
  bindDreaminaCanvas,
  computeSafeLocalFileSha256,
  CorruptDreaminaBindingsError,
  DREAMINA_BINDINGS_REL_PATH,
  dreaminaBindingsPath,
  getCachedDreaminaReference,
  hasForbiddenBindingKey,
  readDreaminaBindings,
  readDreaminaBindingsReadOnly,
  sanitizeDreaminaBindingsForPersistence,
  unbindDreaminaCanvas,
  upsertDreaminaReference,
  writeDreaminaBindings
} from "../src/lib/dreamina-bindings.js";

const execFileAsync = promisify(execFile);
const CLI_DIST = path.resolve(import.meta.dirname, "..", "dist", "index.js");

const tempRoots: string[] = [];

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((dir) => fs.remove(dir)));
});

async function makeTempProject(prefix = "avw-dreamina-bindings-"): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

async function runCli(args: string[], cwd: string): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [CLI_DIST, ...args], {
      cwd,
      env: { ...process.env, AVW_NON_INTERACTIVE: "1" },
      windowsHide: true
    });
    return { code: 0, stdout, stderr };
  } catch (error: unknown) {
    const err = error as { code?: number; stdout?: string; stderr?: string };
    return {
      code: typeof err.code === "number" ? err.code : 1,
      stdout: err.stdout ?? "",
      stderr: err.stderr ?? ""
    };
  }
}

describe("模块 4D：即梦 .cranefilm/dreamina-bindings.json 跨端共享核心与 D61 安全护栏", () => {
  test("D61 严格拒绝凭据字段、签名参数、非 https、非白名单域名、punycode/IDN 与非标准端口", async () => {
    const projectRoot = await makeTempProject();

    expect(() =>
      sanitizeDreaminaBindingsForPersistence(
        { schemaVersion: 1, canvas: null, references: {}, creditToken: "leaked" },
        { rejectForbidden: true }
      )
    ).toThrow(/敏感字段/u);

    expect(() =>
      sanitizeDreaminaBindingsForPersistence(
        { schemaVersion: 1, canvas: null, references: {}, accessToken: "leaked" },
        { rejectForbidden: true }
      )
    ).toThrow(/敏感字段/u);

    expect(() =>
      sanitizeDreaminaBindingsForPersistence(
        { schemaVersion: 1, canvas: null, references: {}, cookie: "sid=123" },
        { rejectForbidden: true }
      )
    ).toThrow(/敏感字段/u);

    expect(() =>
      sanitizeDreaminaBindingsForPersistence(
        { schemaVersion: 1, canvas: null, references: {}, signedUrl: "https://example.com/a" },
        { rejectForbidden: true }
      )
    ).toThrow(/敏感字段/u);

    await expect(
      writeDreaminaBindings(projectRoot, {
        schemaVersion: 1,
        canvas: {
          canvasId: "canvas-001",
          title: "测试画布",
          webUrl: "https://jimeng.jianying.com/ai-tool/canvas/1?token=secret",
          boundAt: "2026-12-22T00:00:00.000Z",
          updatedAt: "2026-12-22T00:00:00.000Z"
        },
        references: {},
        updatedAt: null
      })
    ).rejects.toThrow(/严禁持久化|安全拦截/u);

    const badUrls = [
      "http://jimeng.jianying.com/ai-tool/canvas/1",
      "https://evil.example.com/canvas/1",
      "https://xn--jimeng-abc.jianying.com/canvas/1",
      "https://即梦.jianying.com/canvas/1",
      ["https://", "user", ":", "pass", "@jimeng.jianying.com/canvas/1"].join(""),
      "https://jimeng.jianying.com:8443/canvas/1",
      "https://jimeng.jianying.com/canvas/1?x-amz-signature=abc"
    ];
    for (const badUrl of badUrls) {
      await expect(
        bindDreaminaCanvas(projectRoot, {
          canvasId: "canvas-bad",
          title: "非法链接",
          webUrl: badUrl
        })
      ).rejects.toThrow();
    }

    const bound = await bindDreaminaCanvas(projectRoot, {
      canvasId: "canvas-ok",
      title: "雨夜短片画布",
      webUrl: "https://dreamina.capcut.com/ai-tool/canvas/canvas-ok"
    });
    expect(bound.canvas?.canvasId).toBe("canvas-ok");
    expect(bound.canvas?.webUrl).toBe("https://dreamina.capcut.com/ai-tool/canvas/canvas-ok");

    // 读盘容错路径自动剥离被篡改写入的敏感字段
    const filePath = dreaminaBindingsPath(projectRoot);
    await fs.writeJson(filePath, {
      schemaVersion: 1,
      cookie: "stolen-cookie",
      canvas: bound.canvas,
      references: {},
      updatedAt: bound.updatedAt
    });
    const tolerated = await readDreaminaBindings(projectRoot);
    expect(JSON.stringify(tolerated)).not.toContain("stolen-cookie");
  });

  test("readDreaminaBindingsReadOnly 严格零写盘：不存在不建 .cranefilm/，坏文件与非法字段绝不写 .corrupt-*.bak", async () => {
    const projectRoot = await makeTempProject();
    const avwDir = path.join(projectRoot, ".cranefilm");

    // 1. 项目没有 .cranefilm/ 目录时
    const missingRes = await readDreaminaBindingsReadOnly(projectRoot);
    expect(missingRes).toEqual({
      ok: true,
      exists: false,
      corrupt: false,
      bindings: null
    });
    expect(await fs.pathExists(avwDir)).toBe(false);

    // 2. 写入损坏 JSON 后只读读取 -> 返回 corrupt 且绝不产生 .bak 或锁文件
    const bindingsFile = dreaminaBindingsPath(projectRoot);
    await fs.ensureDir(avwDir);
    await fs.writeFile(bindingsFile, "{bad json", "utf8");

    const corruptRes = await readDreaminaBindingsReadOnly(projectRoot);
    expect(corruptRes.ok).toBe(false);
    expect(corruptRes.exists).toBe(true);
    expect(corruptRes.corrupt).toBe(true);
    expect(corruptRes.bindings).toBeNull();
    const entriesAfterReadOnly = await fs.readdir(avwDir);
    expect(entriesAfterReadOnly).toEqual(["dreamina-bindings.json"]);

    // 3. 写入含违禁字段的 JSON -> 只读读取判为非法且仍零写盘
    await fs.writeJson(bindingsFile, {
      schemaVersion: 1,
      accessToken: "must-reject",
      canvas: null,
      references: {},
      updatedAt: null
    });
    const forbiddenRes = await readDreaminaBindingsReadOnly(projectRoot);
    expect(forbiddenRes.ok).toBe(false);
    expect(forbiddenRes.corrupt).toBe(true);
    expect(await fs.readdir(avwDir)).toEqual(["dreamina-bindings.json"]);

    // 4. 对比：写入/兼容读路径 readDreaminaBindings 对损坏 JSON 仍按 D61 原子备份 .corrupt-*.bak
    await fs.writeFile(bindingsFile, "{broken again", "utf8");
    await expect(readDreaminaBindings(projectRoot)).rejects.toBeInstanceOf(CorruptDreaminaBindingsError);
    const entriesAfterBackup = await fs.readdir(avwDir);
    expect(entriesAfterBackup.some((name) => name.startsWith("dreamina-bindings.json.corrupt-") && name.endsWith(".bak"))).toBe(true);
  });

  test("upsertDreaminaReference 支持可选 nodeId，Desktop 缓存复用要求非空 nodeId", async () => {
    const projectRoot = await makeTempProject();
    const sha = "a".repeat(64);
    await bindDreaminaCanvas(projectRoot, { canvasId: "canvas-1", title: "画布1" });
    await upsertDreaminaReference(projectRoot, {
      sha256: sha,
      canvasId: "canvas-1",
      resourceId: "res-without-node",
      mediaType: "image"
    });
    const readOnly = await readDreaminaBindingsReadOnly(projectRoot);
    expect(readOnly.ok).toBe(true);
    if (readOnly.ok && readOnly.bindings) {
      expect(readOnly.bindings.references[sha]?.resourceId).toBe("res-without-node");
      expect(readOnly.bindings.references[sha]?.nodeId).toBe("");
    }
    // nodeId 为空时不返回给桌面端 --ref 复用
    expect(await getCachedDreaminaReference(projectRoot, "canvas-1", sha)).toBeNull();

    // 补齐 nodeId 后桌面端可命中复用
    await upsertDreaminaReference(projectRoot, {
      sha256: sha,
      canvasId: "canvas-1",
      resourceId: "res-with-node",
      nodeId: "node-77",
      mediaType: "image",
      relativePath: "assets/library/references/ref_01.png"
    });
    const cached = await getCachedDreaminaReference(projectRoot, "canvas-1", sha);
    expect(cached).toMatchObject({
      sha256: sha,
      canvasId: "canvas-1",
      resourceId: "res-with-node",
      nodeId: "node-77",
      relativePath: "assets/library/references/ref_01.png"
    });
  });

  test("computeSafeLocalFileSha256 准确计算普通文件指纹并拦截符号链接", async () => {
    const projectRoot = await makeTempProject();
    const realFile = path.join(projectRoot, "sample.png");
    const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
    await fs.writeFile(realFile, bytes);

    const fp = await computeSafeLocalFileSha256(realFile);
    expect(fp.sha256).toBe(createHash("sha256").update(bytes).digest("hex"));
    expect(fp.bytes).toBe(bytes.length);

    const linkPath = path.join(projectRoot, "link.png");
    let symlinkCreated = false;
    try {
      await fs.symlink(realFile, linkPath);
      symlinkCreated = true;
    } catch {
      symlinkCreated = false;
    }
    if (symlinkCreated) {
      await expect(computeSafeLocalFileSha256(linkPath)).rejects.toThrow(/符号链接/u);
    }
  });

  test("CLI dreamina status|bind|unbind|lookup-upload|record-upload --json 纯本地全流程（零写盘/零联网/D61 守卫）", async () => {
    const projectRoot = await makeTempProject();
    const refDir = path.join(projectRoot, "assets", "library", "references");
    await fs.ensureDir(refDir);
    const sampleImg = path.join(refDir, "hero.png");
    const sampleBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 8, 7]);
    await fs.writeFile(sampleImg, sampleBytes);
    const expectedSha = createHash("sha256").update(sampleBytes).digest("hex");

    // 1. status（空项目零写盘，不建 .cranefilm/）
    const status0 = await runCli(["dreamina", "status", "--project", projectRoot, "--json"], projectRoot);
    expect(status0.code).toBe(0);
    const status0Json = JSON.parse(status0.stdout) as Record<string, unknown>;
    expect(status0Json).toMatchObject({
      ok: true,
      bindingsPath: DREAMINA_BINDINGS_REL_PATH,
      exists: false,
      bound: false,
      canvas: null,
      referenceCount: 0
    });
    expect(await fs.pathExists(path.join(projectRoot, ".cranefilm"))).toBe(false);

    // 2. bind
    const bindRes = await runCli(
      [
        "dreamina",
        "bind",
        "--canvas-id",
        "canvas-cli-01",
        "--title",
        "雨夜短片画布",
        "--web-url",
        "https://jimeng.jianying.com/ai-tool/canvas/canvas-cli-01",
        "--project",
        projectRoot,
        "--json"
      ],
      projectRoot
    );
    expect(bindRes.code).toBe(0);
    const bindJson = JSON.parse(bindRes.stdout) as { ok: boolean; canvas: { canvasId: string; title: string; webUrl: string } };
    expect(bindJson.ok).toBe(true);
    expect(bindJson.canvas).toMatchObject({
      canvasId: "canvas-cli-01",
      title: "雨夜短片画布",
      webUrl: "https://jimeng.jianying.com/ai-tool/canvas/canvas-cli-01"
    });

    // 3. bind 拒绝带 token 参数或非白名单链接
    const badBind = await runCli(
      [
        "dreamina",
        "bind",
        "--canvas-id",
        "canvas-bad",
        "--web-url",
        "https://jimeng.jianying.com/ai-tool/canvas/x?token=leaked",
        "--project",
        projectRoot,
        "--json"
      ],
      projectRoot
    );
    expect(badBind.code).toBe(1);
    expect(JSON.parse(badBind.stdout)).toMatchObject({ ok: false });

    // 4. record-upload（通过 --file 自动计算 sha256 与相对路径）
    const recordRes = await runCli(
      [
        "dreamina",
        "record-upload",
        "--file",
        sampleImg,
        "--resource-id",
        "res-cli-01",
        "--canvas-id",
        "canvas-cli-01",
        "--node-id",
        "node-cli-01",
        "--media-type",
        "image",
        "--project",
        projectRoot,
        "--json"
      ],
      projectRoot
    );
    expect(recordRes.code).toBe(0);
    const recordJson = JSON.parse(recordRes.stdout) as {
      ok: boolean;
      reference: { sha256: string; resourceId: string; nodeId: string; relativePath?: string };
    };
    expect(recordJson.ok).toBe(true);
    expect(recordJson.reference).toMatchObject({
      sha256: expectedSha,
      resourceId: "res-cli-01",
      nodeId: "node-cli-01",
      relativePath: "assets/library/references/hero.png"
    });

    // 5. record-upload D61 守卫：拒绝签名参数
    const badRecord = await runCli(
      [
        "dreamina",
        "record-upload",
        "--sha256",
        "b".repeat(64),
        "--resource-id",
        "https://cdn.example.com/img?x-amz-signature=leaked",
        "--canvas-id",
        "canvas-cli-01",
        "--project",
        projectRoot,
        "--json"
      ],
      projectRoot
    );
    expect(badRecord.code).toBe(1);
    expect(JSON.parse(badRecord.stdout)).toMatchObject({ ok: false });

    // 6. lookup-upload（--file 命中，--sha256 未命中）
    const lookupHit = await runCli(
      ["dreamina", "lookup-upload", "--file", sampleImg, "--project", projectRoot, "--json"],
      projectRoot
    );
    expect(lookupHit.code).toBe(0);
    expect(JSON.parse(lookupHit.stdout)).toMatchObject({
      ok: true,
      found: true,
      sha256: expectedSha,
      reference: {
        resourceId: "res-cli-01",
        nodeId: "node-cli-01"
      }
    });

    const lookupMiss = await runCli(
      ["dreamina", "lookup-upload", "--sha256", "c".repeat(64), "--project", projectRoot, "--json"],
      projectRoot
    );
    expect(lookupMiss.code).toBe(0);
    expect(JSON.parse(lookupMiss.stdout)).toMatchObject({
      ok: true,
      found: false,
      reference: null
    });

    // 7. status 显示已绑定与 1 条参考图映射
    const status1 = await runCli(["dreamina", "status", "--project", projectRoot, "--json"], projectRoot);
    expect(status1.code).toBe(0);
    expect(JSON.parse(status1.stdout)).toMatchObject({
      ok: true,
      exists: true,
      bound: true,
      referenceCount: 1
    });

    // 8. unbind 清空画布与映射
    const unbindRes = await runCli(["dreamina", "unbind", "--project", projectRoot, "--json"], projectRoot);
    expect(unbindRes.code).toBe(0);
    expect(JSON.parse(unbindRes.stdout)).toMatchObject({
      ok: true,
      canvas: null,
      referenceCount: 0
    });

    // 9. 坏文件时 status 返回错误且绝不写 .corrupt-*.bak
    await fs.writeFile(dreaminaBindingsPath(projectRoot), "{corrupt", "utf8");
    const statusCorrupt = await runCli(["dreamina", "status", "--project", projectRoot, "--json"], projectRoot);
    expect(statusCorrupt.code).toBe(1);
    expect(JSON.parse(statusCorrupt.stdout)).toMatchObject({
      ok: false,
      error: { code: "dreamina-bindings-corrupt" }
    });
    const avwEntries = await fs.readdir(path.join(projectRoot, ".cranefilm"));
    expect(avwEntries.some((name) => name.includes(".corrupt-"))).toBe(false);
  });

  test("P0-1 & P1-6 回归：拦截 hash/扩展签名参数与驼峰敏感键名，且写锁前阻断软链/缺失 projectRoot 不建 .cranefilm/", async () => {
    const sandbox = await makeTempProject("avw-dreamina-p0p1-");
    const realProject = path.join(sandbox, "real-project");
    await fs.ensureDir(realProject);

    // 1. 扩展 URL 查询参数与 hash 凭据片段全部拒绝
    const forbiddenUrls = [
      "https://jimeng.jianying.com/ai-tool/canvas/1?sig=abc",
      "https://jimeng.jianying.com/ai-tool/canvas/1?expires=1899999999",
      "https://jimeng.jianying.com/ai-tool/canvas/1?policy=base64policy",
      "https://jimeng.jianying.com/ai-tool/canvas/1?credential=cred123",
      "https://jimeng.jianying.com/ai-tool/canvas/1?credit_token=ct1",
      "https://jimeng.jianying.com/ai-tool/canvas/1?credit-token=ct2",
      "https://jimeng.jianying.com/ai-tool/canvas/1?session_id=sid1",
      "https://jimeng.jianying.com/ai-tool/canvas/1?x-amz-credential=ak",
      "https://jimeng.jianying.com/ai-tool/canvas/1?x-oss-access-key-id=ossak",
      "https://jimeng.jianying.com/ai-tool/canvas/1#access_token=hashTok",
      "https://jimeng.jianying.com/ai-tool/canvas/1#foo=1&sig=hashSig",
      "https://jimeng.jianying.com/ai-tool/canvas/1#credit_token=hashCredit",
      "https://jimeng.jianying.com/ai-tool/canvas/1#Bearer%20secretValue",
      "https://jimeng.jianying.com/ai-tool/canvas/1#eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.sigValue1234"
    ];
    for (const url of forbiddenUrls) {
      await expect(
        bindDreaminaCanvas(realProject, { canvasId: "canvas-bad", title: "测试", webUrl: url })
      ).rejects.toThrow(/严禁持久化|安全拦截/u);
    }

    // 无害空 `#` 自动剥离规范化
    const cleanBound = await bindDreaminaCanvas(realProject, {
      canvasId: "canvas-clean",
      title: "清理空锚点",
      webUrl: "https://jimeng.jianying.com/ai-tool/canvas/c1#"
    });
    expect(cleanBound.canvas?.webUrl).toBe("https://jimeng.jianying.com/ai-tool/canvas/c1");

    // 2. 驼峰/蛇形/中划线敏感键名全覆盖拦截，同时不误伤合法字段
    const forbiddenKeys = [
      "api_key",
      "apiKey",
      "api-key",
      "private_key",
      "privateKey",
      "authToken",
      "idToken",
      "clientSecret",
      "csrfToken",
      "userPassword",
      "sessionCookie",
      "awsCredential"
    ];
    for (const badKey of forbiddenKeys) {
      expect(hasForbiddenBindingKey(badKey), `should reject ${badKey}`).toBe(true);
      expect(() =>
        sanitizeDreaminaBindingsForPersistence(
          { schemaVersion: 1, canvas: null, references: {}, [badKey]: "leaked" },
          { rejectForbidden: true }
        )
      ).toThrow(/敏感字段/u);
    }

    const allowedKeys = [
      "canvasId",
      "resourceId",
      "nodeId",
      "mediaType",
      "relativePath",
      "uploadedAt",
      "schemaVersion",
      "updatedAt",
      "boundAt",
      "title",
      "webUrl",
      "sha256",
      "uploads",
      "canvas",
      "references"
    ];
    for (const safeKey of allowedKeys) {
      expect(hasForbiddenBindingKey(safeKey), `should allow ${safeKey}`).toBe(false);
    }

    // 3. CLI dreamina bind 拒绝 #access_token= / ?sig= / ?credit_token=
    for (const badUrl of [
      "https://jimeng.jianying.com/ai-tool/canvas/1#access_token=abc",
      "https://jimeng.jianying.com/ai-tool/canvas/1?sig=abc",
      "https://jimeng.jianying.com/ai-tool/canvas/1?credit_token=abc"
    ]) {
      const cliRes = await runCli(
        ["dreamina", "bind", "--canvas-id", "c-bad", "--web-url", badUrl, "--project", realProject, "--json"],
        realProject
      );
      expect(cliRes.code).toBe(1);
    }

    // 4. P1-6: 写锁前拦截符号链接/缺失 projectRoot，绝不向目标创建 .cranefilm/
    const freshTarget = path.join(sandbox, "fresh-target");
    await fs.ensureDir(freshTarget);
    const symlinkProject = path.join(sandbox, "symlink-project");
    await fs.symlink(freshTarget, symlinkProject, process.platform === "win32" ? "junction" : "dir");
    const missingProject = path.join(sandbox, "missing-project");

    await expect(
      bindDreaminaCanvas(symlinkProject, { canvasId: "c1", title: "软链拦截" })
    ).rejects.toThrow(/non-symlink directory/iu);
    await expect(unbindDreaminaCanvas(symlinkProject)).rejects.toThrow(/non-symlink directory/iu);
    await expect(
      upsertDreaminaReference(symlinkProject, {
        sha256: "d".repeat(64),
        canvasId: "c1",
        resourceId: "res-1",
        mediaType: "image"
      })
    ).rejects.toThrow(/non-symlink directory/iu);
    await expect(
      writeDreaminaBindings(symlinkProject, { schemaVersion: 1, canvas: null, references: {}, updatedAt: null })
    ).rejects.toThrow(/non-symlink directory/iu);
    expect(await fs.pathExists(path.join(freshTarget, ".cranefilm"))).toBe(false);

    await expect(
      bindDreaminaCanvas(missingProject, { canvasId: "c1", title: "缺失目录" })
    ).rejects.toThrow(/does not exist/iu);
    expect(await fs.pathExists(missingProject)).toBe(false);
  });

  test("U-001 回归：assertCleanPublicUrl 与 assertNoForbiddenBindingFields 拦截多轮编码、CDN 签名、路径矩阵与裸密钥", async () => {
    const projectRoot = await makeTempProject("avw-dreamina-u001-");
    const fakeJwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyMSJ9.sigValue1234";
    const fakeSk = ["sk", "proj", "abcdef1234567890ghij"].join("-");

    const bypassUrls = [
      "https://jimeng.jianying.com/ai-tool/canvas/1?%2574oken=secret",
      "https://jimeng.jianying.com/ai-tool/canvas/1?msToken=byte123",
      "https://jimeng.jianying.com/ai-tool/canvas/1?x-expires=1899999999&x-signature=abc",
      "https://jimeng.jianying.com/ai-tool/canvas/1?X-Goog-Signature=abc",
      "https://jimeng.jianying.com/ai-tool/canvas/1?q-signature=abc&q-ak=ak1",
      "https://jimeng.jianying.com/ai-tool/canvas/1?%20token%20=secret",
      "https://jimeng.jianying.com/ai-tool/canvas/1?;token=secret",
      "https://jimeng.jianying.com/ai-tool/canvas/1;token=secret",
      `https://jimeng.jianying.com/ai-tool/canvas/${fakeJwt}`,
      `https://jimeng.jianying.com/ai-tool/canvas/${fakeSk}`,
      "https://jimeng.jianying.com/ai-tool/canvas/1#Bearer%2520secretValue123"
    ];
    for (const badUrl of bypassUrls) {
      await expect(
        bindDreaminaCanvas(projectRoot, { canvasId: "canvas-u001-bad", title: "测试", webUrl: badUrl }),
        badUrl
      ).rejects.toThrow(/严禁持久化|安全拦截/u);
    }

    // assertNoForbiddenBindingFields 拦截嵌入在任意字符串字段中的裸 JWT / sk- / 路径矩阵参数
    for (const leakedValue of [
      fakeJwt,
      fakeSk,
      "https://cdn.example.com/a.png?msToken=leaked",
      "https://cdn.example.com/a;token=leaked"
    ]) {
      await expect(
        upsertDreaminaReference(projectRoot, {
          sha256: "e".repeat(64),
          canvasId: "canvas-u001",
          resourceId: leakedValue,
          mediaType: "image"
        })
      ).rejects.toThrow(/严禁持久化|安全拦截/u);
    }

    // 合法含非敏感查询参数的即梦画布链接允许落盘
    const clean = await bindDreaminaCanvas(projectRoot, {
      canvasId: "canvas-u001-ok",
      title: "合法画布",
      webUrl: "https://jimeng.jianying.com/ai-tool/canvas/canvas-u001-ok?design=film&pageToken=p1"
    });
    expect(clean.canvas?.webUrl).toBe(
      "https://jimeng.jianying.com/ai-tool/canvas/canvas-u001-ok?design=film&pageToken=p1"
    );
  });
});
