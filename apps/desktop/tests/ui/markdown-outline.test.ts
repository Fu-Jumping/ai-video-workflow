// 文档目录抽取（markdownOutline）：只认 ATX 标题、跳过围栏代码块、行号与源文档对齐（1 基）。
import { describe, expect, it } from "vitest";

import { markdownOutline } from "../../src/ui/lib/markdown-outline.js";

describe("markdownOutline", () => {
  it("按层级与出现顺序抽取标题，行号是源文档 1 基行号", () => {
    const content = ["# 总标题", "", "## 分节", "正文", "### 细项", "", "#### 再深一层"].join("\n");
    expect(markdownOutline(content)).toEqual([
      { level: 1, text: "总标题", line: 1 },
      { level: 2, text: "分节", line: 3 },
      { level: 3, text: "细项", line: 5 },
      { level: 4, text: "再深一层", line: 7 },
    ]);
  });

  it("围栏代码块里的 # 不是标题（``` 与 ~~~ 都按开闭配对）", () => {
    const content = [
      "# 真标题",
      "```bash",
      "# 这是 shell 注释",
      "```",
      "~~~md",
      "## 也不是标题",
      "~~~",
      "## 又一个真标题",
    ].join("\n");
    expect(markdownOutline(content).map((entry) => entry.text)).toEqual(["真标题", "又一个真标题"]);
  });

  it("标题里的行内标记被去掉，只留人读文字；空标题不入目录", () => {
    const content = ["## **加粗**与 `代码`", "### [链接](https://example.com)", "#### ", "#### ###"].join("\n");
    expect(markdownOutline(content).map((entry) => entry.text)).toEqual(["加粗与 代码", "链接"]);
  });

  it("Setext 写法与 #hashtag（无空格）不算标题", () => {
    const content = ["大标题", "===", "#没有空格", "## 正常标题"].join("\n");
    expect(markdownOutline(content)).toEqual([{ level: 2, text: "正常标题", line: 4 }]);
  });
});
