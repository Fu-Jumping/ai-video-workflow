import { defineConfig } from "vitest/config";

const workerExecArgv = process.allowedNodeEnvironmentFlags?.has("--no-experimental-webstorage")
  ? ["--no-experimental-webstorage"]
  : [];

export default defineConfig({
  test: {
    environment: "node",
    setupFiles: ["./tests/vitest-setup.ts"],
    include: ["tests/**/*.test.ts", "tests/**/*.test.tsx"],
    // jsdom 按文件显式声明（// @vitest-environment jsdom）：覆盖 tests/ui/** 以及顶层 tests/v6-*.test.ts(x) 组件测试。
    testTimeout: 60000,
    hookTimeout: 60000,
    teardownTimeout: 30000,
    maxWorkers: process.platform === "win32" ? 1 : 2,
    minWorkers: 1,
    ...(workerExecArgv.length > 0
      ? {
          poolOptions: {
            forks: { execArgv: workerExecArgv },
            threads: { execArgv: workerExecArgv },
          },
        }
      : {}),
  },
});
