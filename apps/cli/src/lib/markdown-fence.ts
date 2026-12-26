/* ------------------------------------------------------------------ *
 * CommonMark 代码围栏工具：动态选围栏长度 + 围栏感知提取，避免正文含
 * 三反引号（```）或 Markdown 标题行（##/###/####）时截断代码块或发片总单。
 * ------------------------------------------------------------------ */

export interface CodeFenceState {
  char: "`" | "~";
  len: number;
}

function normalizeMarkdownLf(value: string): string {
  const withoutBom = value.charCodeAt(0) === 0xfeff ? value.slice(1) : value;
  return withoutBom.replace(/\r\n/gu, "\n").replace(/\r/gu, "\n");
}

/** 按 CommonMark §4.5 逐行更新代码围栏状态。 */
export function updateCodeFenceState(
  line: string,
  current: CodeFenceState | null
): { next: CodeFenceState | null; isFenceLine: boolean } {
  const matched = line.match(/^[ ]{0,3}(`{3,}|~{3,})(.*)$/u);
  if (!matched) {
    return { next: current, isFenceLine: false };
  }
  const marker = matched[1]!;
  const char = marker[0] as "`" | "~";
  const len = marker.length;
  const rest = matched[2] ?? "";
  if (!current) {
    if (char === "`" && rest.includes("`")) {
      return { next: null, isFenceLine: false };
    }
    return { next: { char, len }, isFenceLine: true };
  }
  if (char === current.char && len >= current.len && rest.trim().length === 0) {
    return { next: null, isFenceLine: true };
  }
  return { next: current, isFenceLine: false };
}

/** 选一条比正文里任意连续反引号串都更长的反引号围栏（最短 3 个），避免正文内的 ``` 提前闭合代码块。 */
export function chooseBacktickFence(text: string): string {
  let maxRun = 0;
  for (const matched of text.matchAll(/`+/gu)) {
    const runLen = matched[0].length;
    if (runLen > maxRun) {
      maxRun = runLen;
    }
  }
  return "`".repeat(Math.max(3, maxRun + 1));
}

/** 用动态长度反引号围栏包裹代码块，返回 [开围栏, 正文, 闭围栏] 三行数组。 */
export function renderFencedCodeBlockLines(text: string, info = "text"): [string, string, string] {
  const fence = chooseBacktickFence(text);
  return [fence + info, text, fence];
}

/** 用动态长度反引号围栏包裹代码块并拼为字符串。 */
export function renderFencedCodeBlock(text: string, info = "text"): string {
  return renderFencedCodeBlockLines(text, info).join("\n");
}

/**
 * 围栏感知地提取首个完整闭合的围栏代码块正文（支持任意长度 `` ` `` 或 `~` 围栏）；
 * 无闭合围栏代码块时返回 null。
 */
export function extractFirstFencedBlock(sectionText: string): string | null {
  const lines = normalizeMarkdownLf(sectionText).split("\n");
  let fence: CodeFenceState | null = null;
  let capturing = false;
  const buffer: string[] = [];

  for (const line of lines) {
    const updated = updateCodeFenceState(line, fence);
    const wasInFence = fence !== null;
    fence = updated.next;

    if (!capturing) {
      if (!wasInFence && updated.isFenceLine && updated.next !== null) {
        capturing = true;
      }
      continue;
    }

    if (wasInFence && updated.isFenceLine && updated.next === null) {
      return buffer.join("\n");
    }
    buffer.push(line);
  }

  return null;
}

/**
 * 围栏感知地提取匹配 `headingPattern` 标题后的小节正文（直到下一个围栏外 Markdown 标题为止）。
 */
export function extractSectionAfterHeadingPattern(content: string, headingPattern: RegExp): string | null {
  const lines = normalizeMarkdownLf(content).split("\n");
  let headingIndex = -1;
  let fence: CodeFenceState | null = null;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const updated = updateCodeFenceState(line, fence);
    const wasInFence = fence !== null;
    fence = updated.next;
    if (updated.isFenceLine || wasInFence) {
      continue;
    }
    if (headingPattern.test(line)) {
      headingIndex = i;
      break;
    }
  }

  if (headingIndex === -1) {
    return null;
  }

  const body: string[] = [];
  fence = null;
  for (const line of lines.slice(headingIndex + 1)) {
    const updated = updateCodeFenceState(line, fence);
    const wasInFence = fence !== null;
    fence = updated.next;
    if (!updated.isFenceLine && !wasInFence && /^#{1,6}\s/u.test(line)) {
      break;
    }
    body.push(line);
  }
  return body.join("\n");
}

/** 围栏感知地提取「## / ### / #### 可复制提示词」小节内首个完整代码块正文。 */
export function extractCopyablePromptFromMarkdown(content: string): string | null {
  const section = extractSectionAfterHeadingPattern(content, /^#{2,4}\s*可复制提示词\s*$/u);
  if (section === null) {
    return null;
  }
  const fenced = extractFirstFencedBlock(section);
  return fenced === null ? null : fenced.replace(/\n+$/u, "");
}
