import { defineConfig } from "vitest/config";

const workerExecArgv = process.allowedNodeEnvironmentFlags?.has("--no-experimental-webstorage")
  ? ["--no-experimental-webstorage"]
  : [];

export default defineConfig({
  test: {
    environment: "node",
    setupFiles: ["./tests/vitest-setup.ts"],
    include: ["tests/**/*.test.ts", "tests/**/*.test.tsx"],
    // jsdom 仅组件测试用（tests/ui/** 每文件以 // @vitest-environment jsdom 声明）。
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
