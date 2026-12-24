import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    setupFiles: ["./tests/vitest-setup.ts"],
    include: ["tests/**/*.test.ts", "tests/**/*.test.tsx"],
    // jsdom 仅组件测试用（tests/ui/** 每文件以 // @vitest-environment jsdom 声明）。
    testTimeout: 30000,
  },
});
