import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { CliUserError } from "cranefilm/lib/cli-errors";
import { writeFileIfMissing } from "cranefilm/lib/fs-utils";
import { validateSafeDirectoryName } from "cranefilm/lib/name-validation";

// Q5 方式B：CLI 包补 exports 后，desktop 以工作区依赖
// （"cranefilm": "workspace:*"）按普通 import 引用。
// 注意：exports 模式 "./lib/*": "./src/lib/*.ts" 的 * 是字面替换，
// 带扩展名写 ".../name-validation.js" 会被解析成 ".../name-validation.js.ts"，
// 因此子路径导入必须不带扩展名（vite 会自动加载并转换 .ts 源码）。
// 上面三个导入全部走包说明符 + exports 子路径，不出现任何相对路径。
describe("Q5 方式B：workspace 依赖按 exports 子路径普通 import", () => {
  it("CLI 纯逻辑函数经包说明符导入可用且行为一致", () => {
    expect(validateSafeDirectoryName("my-demo", "项目名")).toBe("my-demo");
    expect(() => validateSafeDirectoryName("CON", "项目名")).toThrow(CliUserError);
    expect(() => validateSafeDirectoryName(" my-demo", "项目名")).toThrow(CliUserError);
  });

  it("CLI 内部错误类型 CliUserError 身份正确（instanceof 可判）", () => {
    try {
      validateSafeDirectoryName("CON", "项目名");
      expect.unreachable("应当抛出 CliUserError");
    } catch (error) {
      expect(error).toBeInstanceOf(CliUserError);
    }
  });

  it("依赖 CLI npm 依赖（fs-extra）的模块运行正常且保持 write-if-missing 语义", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "q5-exp-b-"));
    try {
      const target = path.join(tempDir, "nested", "demo.txt");
      await writeFileIfMissing(target, "first");
      await writeFileIfMissing(target, "second");
      await expect(fs.readFile(target, "utf8")).resolves.toBe("first");
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });
});
