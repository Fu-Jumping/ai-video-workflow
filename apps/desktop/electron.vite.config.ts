// E0 壳 —— electron-vite 三段构建配置。
// 布局：主进程与预加载源码在 electron/，渲染层两个页面同根 src/——
//   renderer/：E0 原生 HTML 调试页；ui/：E1 React 正式界面（Tailwind + shadcn 风格组件）。
// 打包策略：不 externalize 应用依赖（ai/@ai-sdk 等全部随主进程捆绑进 out/main/index.js），
// 打包时 asar 内只需 out/**，规避 pnpm 工作区软链（cranefilm）进包的问题。
// B0-B 升级：预加载脚本强制输出 CommonJS（out/preload/preload.cjs）以支持 BrowserWindow sandbox: true；
// 生产构建阶段通过 renderer 插件收紧 out/renderer/**/index.html 的 CSP（剥离 dev server 连接源，保留 avw-media:）。
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "electron-vite";

function resolveDesktopVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync(resolve(import.meta.dirname, "package.json"), "utf8")) as { version?: unknown };
    return typeof pkg.version === "string" && pkg.version.trim().length > 0 ? pkg.version.trim() : "0.1.0";
  } catch {
    return "0.1.0";
  }
}

const DESKTOP_VERSION = resolveDesktopVersion();

function resolveGitShortSha(): string {
  try {
    const sha = execFileSync("git", ["rev-parse", "--short", "HEAD"], { stdio: ["ignore", "pipe", "ignore"] })
      .toString()
      .trim();
    return /^[0-9a-f]{4,40}$/iu.test(sha) ? sha : "unknown";
  } catch {
    return "unknown";
  }
}

export function tightenCspContent(content: string): string {
  const directives = content
    .replace(/(?:^|\s+)(?:ws|http):\/\/(?:127\.0\.0\.1|localhost|\[::1\]):(?:\*|\d+)/gu, "")
    .split(";")
    .map((part) => part.replace(/\s{2,}/gu, " ").trim())
    .filter((part) => part.length > 0);
  if (!directives.some((part) => /^frame-src\b/iu.test(part))) {
    directives.push("frame-src 'none'");
  }
  if (!directives.some((part) => /^object-src\b/iu.test(part))) {
    directives.push("object-src 'none'");
  }
  if (!directives.some((part) => /^base-uri\b/iu.test(part))) {
    directives.push("base-uri 'none'");
  }
  if (!directives.some((part) => /^form-action\b/iu.test(part))) {
    directives.push("form-action 'none'");
  }
  return directives.join("; ");
}

function tightenProductionCspPlugin() {
  return {
    name: "avw:tighten-production-csp",
    apply: "build" as const,
    transformIndexHtml(html: string): string {
      return html.replace(
        /(<meta\b[^>]*\bhttp-equiv=(?:"Content-Security-Policy"|'Content-Security-Policy')[^>]*\bcontent=)(?:"([^"]*)"|'([^']*)')/iu,
        (_full, prefix: string, dqValue: string | undefined, sqValue: string | undefined) => {
          const quote = dqValue !== undefined ? '"' : "'";
          const rawValue = dqValue ?? sqValue ?? "";
          return `${prefix}${quote}${tightenCspContent(rawValue)}${quote}`;
        },
      );
    },
  };
}

export function filterRendererRollupWarning(
  warning: { code?: string; message?: string; id?: string },
  warn: (warning: { code?: string; message?: string; id?: string }) => void,
): void {
  const idOrMsg = `${warning.id ?? ""} ${warning.message ?? ""}`;
  if (
    warning.code === "MODULE_LEVEL_DIRECTIVE"
    && typeof warning.message === "string"
    && warning.message.includes('"use client"')
    && /(?:^|[/"'\\])lucide-react(?:[/"'\\]|$)/u.test(idOrMsg)
  ) {
    return;
  }
  warn(warning);
}

export function resolveRendererManualChunk(id: string): string | undefined {
  const norm = id.replace(/\\/gu, "/");
  if (norm.endsWith(".css")) return undefined;
  if (norm.includes("/src/shared/i18n/catalogs/") || norm.endsWith("/src/shared/i18n/patterns-data.json")) {
    return "i18n-data";
  }
  if (/\/node_modules\/(?:react|react-dom|scheduler)\//u.test(norm)) {
    return "vendor-react";
  }
  if (/\/node_modules\/lucide-react\//u.test(norm)) {
    return "vendor-icons";
  }
  if (
    /\/node_modules\/(?:react-markdown|remark-|rehype-|unified|mdast-|micromark|hast-|unist-|vfile|property-information|comma-separated-tokens|space-separated-tokens|decode-named-character-reference|character-entities)/u.test(
      norm,
    )
  ) {
    return "vendor-markdown";
  }
  if (/\/node_modules\/zod\//u.test(norm)) {
    return "vendor-zod";
  }
  return undefined;
}

export default defineConfig({
  main: {
    define: {
      __AVW_DESKTOP_VERSION__: JSON.stringify(DESKTOP_VERSION),
    },
    build: {
      // 三入口：main=壳主进程；service-child=方式乙独立服务子进程；mcp-entry=随包免安装 MCP stdio 入口（纯 Node，无 electron 依赖）。
      rollupOptions: {
        input: {
          main: resolve("electron/main.ts"),
          "service-child": resolve("electron/service-child.ts"),
          "mcp-entry": resolve("electron/mcp-entry.ts"),
        },
        output: {
          // 子进程、MCP 入口及共享 chunk 统一固定 .mjs：打包后从 app.asar.unpacked 以真实文件运行，
          // 附近没有 type:module 的 package.json，靠扩展名保证按 ESM 加载且零 [MODULE_TYPELESS_PACKAGE_JSON] 告警。
          entryFileNames: (chunk) =>
            chunk.name === "service-child" || chunk.name === "mcp-entry" ? `${chunk.name}.mjs` : "[name].js",
          chunkFileNames: "chunks/[name]-[hash].mjs",
        },
      },
      // 依赖全部捆绑（electron 与 node 内置仍外置）：
      // 打包时 asar 内只需 out/**，运行期不再依赖 node_modules，
      // 规避 pnpm 工作区软链依赖（cranefilm）进包的问题。
      externalizeDeps: false,
    },
  },
  preload: {
    build: {
      // package.json 为 "type": "module"，预加载显式输出 CommonJS (.cjs) 以适配沙箱 sandbox: true。
      rollupOptions: {
        input: {
          preload: resolve("electron/preload.ts"),
        },
        output: {
          format: "cjs",
          entryFileNames: "[name].cjs",
          chunkFileNames: "[name]-[hash].cjs",
        },
      },
      externalizeDeps: false,
    },
  },
  renderer: {
    // 双页面共用根 src：构建产物 out/renderer/{renderer,ui}/index.html，
    // 主进程 app.ts 的入口解析与之对位（UI_INDEX / DEBUG_INDEX）。
    root: "src",
    define: {
      __AVW_BUILD_TIME__: JSON.stringify(new Date().toISOString()),
      __AVW_GIT_SHA__: JSON.stringify(resolveGitShortSha()),
    },
    // dev server 显式绑 IPv4：vite 默认 localhost 在本机实测只听 [::1]，
    // 而 Chromium 访问 [::1] 报 ERR_NETWORK_ACCESS_DENIED（Windows 环境所致），
    // 渲染层首载必然失败；绑 127.0.0.1 后与 Chromium 的 localhost 解析一致。
    server: { host: "127.0.0.1" },
    plugins: [tailwindcss(), tightenProductionCspPlugin()],
    build: {
      rollupOptions: {
        input: {
          debug: resolve("src/renderer/index.html"),
          ui: resolve("src/ui/index.html"),
        },
        onwarn(warning, warn) {
          filterRendererRollupWarning(warning, warn as (w: { code?: string; message?: string; id?: string }) => void);
        },
        output: {
          manualChunks: resolveRendererManualChunk,
        },
      },
    },
  },
});
