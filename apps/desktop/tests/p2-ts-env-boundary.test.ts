import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const TESTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(TESTS_DIR, "..");
const REPO_ROOT = path.resolve(DESKTOP_ROOT, "..", "..");

const PURE_JS_SERVICE_ALLOWLIST = new Set<string>([
  "apps/desktop/src/service/publish/types.ts",
  "apps/desktop/src/service/publish/leak-scan.ts",
  "apps/desktop/src/service/log/secret-redactor.ts",
]);

const NODE_BUILTINS = new Set<string>([
  "assert",
  "buffer",
  "child_process",
  "cluster",
  "crypto",
  "dgram",
  "dns",
  "events",
  "fs",
  "fs/promises",
  "http",
  "http2",
  "https",
  "module",
  "net",
  "os",
  "path",
  "perf_hooks",
  "process",
  "querystring",
  "readline",
  "stream",
  "string_decoder",
  "timers",
  "tls",
  "tty",
  "url",
  "util",
  "vm",
  "worker_threads",
  "zlib",
]);

const FORBIDDEN_UI_GLOBALS = new Set<string>([
  "process",
  "Buffer",
  "require",
  "__dirname",
  "__filename",
]);

const FORBIDDEN_NODE_DOM_IDENTIFIERS = new Set<string>([
  "RequestInfo",
  "HTMLElement",
  "HTMLVideoElement",
  "HTMLAudioElement",
  "HTMLInputElement",
  "HTMLDivElement",
  "localStorage",
  "sessionStorage",
]);

function toPosixRepoRel(absPath: string): string {
  return path.relative(REPO_ROOT, absPath).replace(/\\/gu, "/");
}

function walkCodeFiles(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkCodeFiles(abs, out);
    } else if (/\.(?:ts|tsx|mts|js|mjs)$/u.test(entry.name) && !entry.name.endsWith(".d.ts")) {
      out.push(abs);
    }
  }
  return out;
}

function resolveLocalTsImport(fromFile: string, specifier: string): string | null {
  if (!specifier.startsWith(".")) return null;
  const baseDir = path.dirname(fromFile);
  const raw = path.resolve(baseDir, specifier);
  const candidates = [
    raw,
    raw.replace(/\.js$/u, ".ts"),
    raw.replace(/\.js$/u, ".tsx"),
    raw.replace(/\.mjs$/u, ".mts"),
    `${raw}.ts`,
    `${raw}.tsx`,
    path.join(raw, "index.ts"),
    path.join(raw, "index.tsx"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function isNodeOrElectronSpecifier(specifier: string): boolean {
  return (
    specifier.startsWith("node:") ||
    specifier === "electron" ||
    specifier.startsWith("electron/") ||
    NODE_BUILTINS.has(specifier)
  );
}

function isPropertyOrDeclarationName(node: ts.Identifier): boolean {
  const parent = node.parent;
  return (
    (ts.isPropertyAccessExpression(parent) && parent.name === node) ||
    (ts.isPropertyAssignment(parent) && parent.name === node) ||
    (ts.isPropertySignature(parent) && parent.name === node) ||
    (ts.isMethodDeclaration(parent) && parent.name === node) ||
    (ts.isMethodSignature(parent) && parent.name === node) ||
    (ts.isGetAccessorDeclaration(parent) && parent.name === node) ||
    (ts.isSetAccessorDeclaration(parent) && parent.name === node) ||
    (ts.isBindingElement(parent) && parent.propertyName === node) ||
    (ts.isImportSpecifier(parent) && (parent.name === node || parent.propertyName === node)) ||
    (ts.isExportSpecifier(parent) && (parent.name === node || parent.propertyName === node)) ||
    (ts.isParameter(parent) && parent.name === node) ||
    (ts.isVariableDeclaration(parent) && parent.name === node) ||
    (ts.isFunctionDeclaration(parent) && parent.name === node) ||
    (ts.isClassDeclaration(parent) && parent.name === node) ||
    (ts.isEnumMember(parent) && parent.name === node) ||
    (ts.isLabeledStatement(parent) && parent.label === node)
  );
}

function isInsideTypePosition(node: ts.Node): boolean {
  let cur: ts.Node | undefined = node.parent;
  while (cur !== undefined) {
    if (
      ts.isTypeNode(cur) ||
      ts.isInterfaceDeclaration(cur) ||
      ts.isTypeAliasDeclaration(cur) ||
      ts.isTypeParameterDeclaration(cur)
    ) {
      return true;
    }
    cur = cur.parent;
  }
  return false;
}

interface BoundaryScanResult {
  runtimeSpecifiers: Array<{ file: string; specifier: string; resolvedRepoRel: string | null }>;
  disallowedGlobals: Array<{ file: string; line: number; name: string }>;
}

function scanRuntimeBoundary(
  files: readonly string[],
  forbiddenGlobals: ReadonlySet<string>,
  options: { includeTypePositionsForGlobals?: boolean } = {},
): BoundaryScanResult {
  const runtimeSpecifiers: BoundaryScanResult["runtimeSpecifiers"] = [];
  const disallowedGlobals: BoundaryScanResult["disallowedGlobals"] = [];

  for (const absFile of files) {
    const repoRel = toPosixRepoRel(absFile);
    const sourceText = readFileSync(absFile, "utf8");
    const scriptKind = absFile.endsWith(".tsx")
      ? ts.ScriptKind.TSX
      : absFile.endsWith(".js") || absFile.endsWith(".mjs")
        ? ts.ScriptKind.JS
        : ts.ScriptKind.TS;
    const sf = ts.createSourceFile(absFile, sourceText, ts.ScriptTarget.Latest, true, scriptKind);

    const visit = (node: ts.Node): void => {
      if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
        const clause = node.importClause;
        const isTypeOnly = Boolean(
          clause &&
            (clause.isTypeOnly ||
              (!clause.name &&
                clause.namedBindings &&
                ts.isNamedImports(clause.namedBindings) &&
                clause.namedBindings.elements.length > 0 &&
                clause.namedBindings.elements.every((el) => el.isTypeOnly))),
        );
        if (!isTypeOnly) {
          const specifier = node.moduleSpecifier.text;
          const resolved = resolveLocalTsImport(absFile, specifier);
          runtimeSpecifiers.push({
            file: repoRel,
            specifier,
            resolvedRepoRel: resolved === null ? null : toPosixRepoRel(resolved),
          });
        }
      } else if (
        ts.isExportDeclaration(node) &&
        node.moduleSpecifier &&
        ts.isStringLiteral(node.moduleSpecifier) &&
        !node.isTypeOnly
      ) {
        const specifier = node.moduleSpecifier.text;
        const resolved = resolveLocalTsImport(absFile, specifier);
        runtimeSpecifiers.push({
          file: repoRel,
          specifier,
          resolvedRepoRel: resolved === null ? null : toPosixRepoRel(resolved),
        });
      } else if (
        ts.isCallExpression(node) &&
        node.expression.kind === ts.SyntaxKind.ImportKeyword &&
        node.arguments.length > 0 &&
        ts.isStringLiteral(node.arguments[0]!)
      ) {
        const specifier = node.arguments[0]!.text;
        const resolved = resolveLocalTsImport(absFile, specifier);
        runtimeSpecifiers.push({
          file: repoRel,
          specifier,
          resolvedRepoRel: resolved === null ? null : toPosixRepoRel(resolved),
        });
      } else if (ts.isIdentifier(node) && forbiddenGlobals.has(node.text)) {
        if (!isPropertyOrDeclarationName(node)) {
          if (options.includeTypePositionsForGlobals || !isInsideTypePosition(node)) {
            const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
            disallowedGlobals.push({ file: repoRel, line, name: node.text });
          }
        }
      }
      ts.forEachChild(node, visit);
    };

    visit(sf);
  }

  return { runtimeSpecifiers, disallowedGlobals };
}

function readJson<T>(absPath: string): T {
  return JSON.parse(readFileSync(absPath, "utf8")) as T;
}

describe("U-188: TypeScript Node/Web/Tests/Docs environment boundaries", () => {
  it("declares split tsconfigs covering Desktop Node, Desktop Web, Desktop Tests, CLI vitest config, and Docs VitePress", () => {
    const unified = readJson<{ compilerOptions: Record<string, unknown>; include: string[] }>(
      path.join(DESKTOP_ROOT, "tsconfig.json"),
    );
    expect(unified.compilerOptions.noEmit).toBe(true);
    expect(unified.include).toEqual(expect.arrayContaining(["src", "tests", "electron"]));

    const nodeCfg = readJson<{ compilerOptions: { lib?: string[]; types?: string[]; noEmit?: boolean }; include: string[] }>(
      path.join(DESKTOP_ROOT, "tsconfig.node.json"),
    );
    expect(nodeCfg.compilerOptions.noEmit).toBe(true);
    expect(nodeCfg.compilerOptions.lib).toEqual(["ES2022"]);
    expect(nodeCfg.compilerOptions.types).toEqual(["node"]);
    expect(nodeCfg.include).toEqual(
      expect.arrayContaining(["electron", "src/service", "src/shared", "electron.vite.config.ts", "vitest.config.ts"]),
    );

    const webCfg = readJson<{
      compilerOptions: { lib?: string[]; types?: string[]; jsx?: string; noEmit?: boolean };
      include: string[];
    }>(path.join(DESKTOP_ROOT, "tsconfig.web.json"));
    expect(webCfg.compilerOptions.noEmit).toBe(true);
    expect(webCfg.compilerOptions.jsx).toBe("react-jsx");
    expect(webCfg.compilerOptions.lib).toEqual(expect.arrayContaining(["ES2022", "DOM", "DOM.Iterable"]));
    expect(webCfg.compilerOptions.types).toEqual([]);
    expect(webCfg.include).toEqual(expect.arrayContaining(["src/ui", "src/renderer", "src/shared"]));

    const testsCfg = readJson<{ compilerOptions: { noEmit?: boolean }; include: string[] }>(
      path.join(DESKTOP_ROOT, "tsconfig.tests.json"),
    );
    expect(testsCfg.compilerOptions.noEmit).toBe(true);
    expect(testsCfg.include).toEqual(expect.arrayContaining(["tests", "src/ui/env.d.ts"]));

    const cliCfg = readJson<{ include: string[] }>(path.join(REPO_ROOT, "apps", "cli", "tsconfig.json"));
    expect(cliCfg.include).toEqual(expect.arrayContaining(["src", "tests", "vitest.config.ts"]));

    const docsCfg = readJson<{ compilerOptions: { noEmit?: boolean }; include: string[] }>(
      path.join(REPO_ROOT, "docs", "tsconfig.json"),
    );
    expect(docsCfg.compilerOptions.noEmit).toBe(true);
    expect(docsCfg.include).toContain(".vitepress/**/*.ts");

    const ci = readFileSync(path.join(REPO_ROOT, ".github", "workflows", "ci.yml"), "utf8");
    expect(ci).toContain("pnpm exec tsc -p docs/tsconfig.json --noEmit");
    expect(ci).toContain("pnpm --filter cranefilm-desktop exec tsc --noEmit");
    expect(ci).toContain("pnpm --filter cranefilm-desktop exec tsc -p tsconfig.node.json --noEmit");
    expect(ci).toContain("pnpm --filter cranefilm-desktop exec tsc -p tsconfig.web.json --noEmit");
    expect(ci).toContain("pnpm --filter cranefilm-desktop exec tsc -p tsconfig.tests.json --noEmit");
  });

  it("enforces zero Node/Electron runtime imports and zero bare Node globals across src/ui, src/renderer, and allowlisted pure-JS helpers", () => {
    const uiFiles = [
      ...walkCodeFiles(path.join(DESKTOP_ROOT, "src", "ui")),
      ...walkCodeFiles(path.join(DESKTOP_ROOT, "src", "renderer")),
    ];
    expect(uiFiles.length).toBeGreaterThan(20);

    const uiScan = scanRuntimeBoundary(uiFiles, FORBIDDEN_UI_GLOBALS);
    const forbiddenUiImports = uiScan.runtimeSpecifiers.filter((item) => {
      if (isNodeOrElectronSpecifier(item.specifier)) return true;
      if (item.resolvedRepoRel?.startsWith("apps/desktop/src/service/")) {
        return !PURE_JS_SERVICE_ALLOWLIST.has(item.resolvedRepoRel);
      }
      if (item.resolvedRepoRel?.startsWith("apps/desktop/electron/")) return true;
      return false;
    });
    expect(forbiddenUiImports).toEqual([]);
    expect(uiScan.disallowedGlobals).toEqual([]);

    // Verify every allowlisted pure-JS service helper and its transitive local imports stay 100% Node/Electron-free
    const visited = new Set<string>();
    const queue = Array.from(PURE_JS_SERVICE_ALLOWLIST).map((rel) => path.join(REPO_ROOT, ...rel.split("/")));
    while (queue.length > 0) {
      const current = queue.shift()!;
      const rel = toPosixRepoRel(current);
      if (visited.has(rel)) continue;
      visited.add(rel);
      const scan = scanRuntimeBoundary([current], FORBIDDEN_UI_GLOBALS);
      const badImports = scan.runtimeSpecifiers.filter((item) => isNodeOrElectronSpecifier(item.specifier));
      expect(badImports).toEqual([]);
      expect(scan.disallowedGlobals).toEqual([]);
      for (const imp of scan.runtimeSpecifiers) {
        if (imp.resolvedRepoRel !== null && !visited.has(imp.resolvedRepoRel)) {
          expect(PURE_JS_SERVICE_ALLOWLIST.has(imp.resolvedRepoRel)).toBe(true);
          queue.push(path.join(REPO_ROOT, ...imp.resolvedRepoRel.split("/")));
        }
      }
    }
  });

  it("enforces zero UI/renderer runtime imports and zero DOM-only globals in src/service and electron", () => {
    const nodeFiles = [
      ...walkCodeFiles(path.join(DESKTOP_ROOT, "src", "service")),
      ...walkCodeFiles(path.join(DESKTOP_ROOT, "electron")),
    ];
    expect(nodeFiles.length).toBeGreaterThan(30);

    const nodeScan = scanRuntimeBoundary(nodeFiles, FORBIDDEN_NODE_DOM_IDENTIFIERS, {
      includeTypePositionsForGlobals: true,
    });
    const forbiddenNodeImports = nodeScan.runtimeSpecifiers.filter(
      (item) =>
        item.resolvedRepoRel?.startsWith("apps/desktop/src/ui/") ||
        item.resolvedRepoRel?.startsWith("apps/desktop/src/renderer/"),
    );
    expect(forbiddenNodeImports).toEqual([]);
    expect(nodeScan.disallowedGlobals).toEqual([]);
  });
});

describe("U-190 (Q7 Option 1): package governance, engines.node, --publish never, and unused devDep hygiene", () => {
  it("pins Node >=24.0.0 across all workspace manifests, marks CLI private, removes unused devDeps, and guards electron-builder with --publish never", () => {
    interface PkgManifest {
      private?: boolean;
      engines?: { node?: string };
      exports?: Record<string, unknown>;
      scripts?: Record<string, string>;
      devDependencies?: Record<string, string>;
    }

    const rootPkg = readJson<PkgManifest>(path.join(REPO_ROOT, "package.json"));
    const cliPkg = readJson<PkgManifest>(path.join(REPO_ROOT, "apps", "cli", "package.json"));
    const desktopPkg = readJson<PkgManifest>(path.join(DESKTOP_ROOT, "package.json"));

    expect(rootPkg.engines?.node).toBe(">=24.0.0");
    expect(cliPkg.engines?.node).toBe(">=24.0.0");
    expect(desktopPkg.engines?.node).toBe(">=24.0.0");

    expect(cliPkg.private).toBe(true);
    expect(cliPkg.exports?.["./lib/*"]).toBe("./src/lib/*.ts");

    expect(rootPkg.devDependencies?.["@types/fs-extra"]).toBeUndefined();
    expect(rootPkg.devDependencies?.["vitest"]).toBeUndefined();
    expect(desktopPkg.devDependencies?.["tsup"]).toBeUndefined();

    expect(rootPkg.scripts?.["typecheck"]).toContain("pnpm exec tsc -p docs/tsconfig.json --noEmit");
    expect(desktopPkg.scripts?.["typecheck"]).toContain("tsc -p tsconfig.node.json --noEmit");
    expect(desktopPkg.scripts?.["typecheck"]).toContain("tsc -p tsconfig.web.json --noEmit");
    expect(desktopPkg.scripts?.["typecheck"]).toContain("tsc -p tsconfig.tests.json --noEmit");

    for (const scriptName of ["desktop:dist", "desktop:dist:dir", "desktop:dist:dev-no-ffmpeg"] as const) {
      const cmd = desktopPkg.scripts?.[scriptName] ?? "";
      const segments = cmd.split("&&").map((part) => part.trim());
      const builderSegments = segments.filter((part) => part.startsWith("electron-builder "));
      expect(builderSegments.length).toBeGreaterThan(0);
      for (const seg of builderSegments) {
        expect(seg).toContain("--publish never");
      }
    }
  });
});
