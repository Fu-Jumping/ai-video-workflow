// Wave 3A（Step 1 策划剧本 & Step 3 分镜）独立服务端客户端与纯解析工具：
// - 封装 /api/project/planning/* 与 /api/project/storyboard/setting-ref；
// - 提供与 Node sha256Of 等价的 UTF-8 SHA-256 指纹计算及故事内核结构化卡片解析。
import type { ApiRequestMethod } from "../../../electron/ipc-contract.js";
import type {
  PlanningCreateInput,
  PlanningCreateResult,
  PlanningImpactInput,
  PlanningImpactResult,
  PlanningResolveConflictInput,
  PlanningResolveConflictResult,
  PlanningSaveConflictResult,
  PlanningSaveInput,
  PlanningSaveResult,
  StoryCoreFieldsPatch,
} from "../../service/project/planning-service.js";
import type {
  StoryboardSettingRefInput,
  StoryboardSettingRefResult,
} from "../../service/project/storyboard-write.js";
import { ApiError } from "./api-client.js";
import { getDesktopBridge } from "./desktop.js";
import type { EndpointBody } from "./types.js";

export type {
  PlanningCreateInput,
  PlanningCreateResult,
  PlanningImpactInput,
  PlanningImpactResult,
  PlanningResolveConflictInput,
  PlanningResolveConflictResult,
  PlanningSaveConflictResult,
  PlanningSaveInput,
  PlanningSaveResult,
  StoryCoreFieldsPatch,
  StoryboardSettingRefInput,
  StoryboardSettingRefResult,
};

export interface StoryCoreFormState {
  projectName: string;
  projectType: string;
  targetDuration: string;
  outputSpec: string;
  logline: string;
  coreTheme: string;
  coreConflict: string;
  protagonistGoal: string;
  mainObstacle: string;
  endingIntent: string;
  stateCurve: string;
  artDirection: string;
  visualConstraints: string;
  cameraLanguage: string;
  colorConstraints: string;
  avoidProblems: string;
  anchorBegin: string;
  anchorDevelop: string;
  anchorClimax: string;
  anchorEnding: string;
}

export interface ScriptHeaderFormState {
  title: string;
  workType: string;
  logline: string;
}

export const EMPTY_STORY_CORE_FORM: StoryCoreFormState = {
  projectName: "",
  projectType: "",
  targetDuration: "",
  outputSpec: "",
  logline: "",
  coreTheme: "",
  coreConflict: "",
  protagonistGoal: "",
  mainObstacle: "",
  endingIntent: "",
  stateCurve: "",
  artDirection: "",
  visualConstraints: "",
  cameraLanguage: "",
  colorConstraints: "",
  avoidProblems: "",
  anchorBegin: "",
  anchorDevelop: "",
  anchorClimax: "",
  anchorEnding: "",
};

const SHA256_K = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
] as const;

const rotr = (value: number, bits: number): number => ((value >>> bits) | (value << (32 - bits))) >>> 0;

/** 纯 JS 计算与 Node sha256Of 等价的 UTF-8 SHA-256（64 位小写 hex）。 */
export function sha256HexSync(text: string): string {
  const bytes = new TextEncoder().encode(text);
  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  const hiBits = Math.floor(bitLen / 0x100000000);
  const loBits = bitLen >>> 0;
  view.setUint32(paddedLen - 8, hiBits, false);
  view.setUint32(paddedLen - 4, loBits, false);

  const hash = [
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
    0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ];
  const w = new Uint32Array(64);

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i += 1) {
      const s0 = rotr(w[i - 15]!, 7) ^ rotr(w[i - 15]!, 18) ^ (w[i - 15]! >>> 3);
      const s1 = rotr(w[i - 2]!, 17) ^ rotr(w[i - 2]!, 19) ^ (w[i - 2]! >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }

    let [a, b, c, d, e, f, g, h] = hash as [number, number, number, number, number, number, number, number];
    for (let i = 0; i < 64; i += 1) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    hash[0] = (hash[0]! + a) >>> 0;
    hash[1] = (hash[1]! + b) >>> 0;
    hash[2] = (hash[2]! + c) >>> 0;
    hash[3] = (hash[3]! + d) >>> 0;
    hash[4] = (hash[4]! + e) >>> 0;
    hash[5] = (hash[5]! + f) >>> 0;
    hash[6] = (hash[6]! + g) >>> 0;
    hash[7] = (hash[7]! + h) >>> 0;
  }

  return hash.map((word) => word.toString(16).padStart(8, "0")).join("");
}

const STORY_CORE_LABELS: ReadonlyArray<[keyof StoryCoreFormState, string]> = [
  ["projectName", "项目名称"],
  ["projectType", "项目类型"],
  ["targetDuration", "目标时长"],
  ["outputSpec", "输出规格"],
  ["logline", "一句话梗概"],
  ["coreTheme", "核心主题"],
  ["coreConflict", "核心冲突"],
  ["protagonistGoal", "主角目标"],
  ["mainObstacle", "主要阻碍"],
  ["endingIntent", "结尾意图"],
  ["stateCurve", "状态变化曲线"],
  ["artDirection", "美术方向"],
  ["visualConstraints", "视觉约束策略"],
  ["cameraLanguage", "镜头语言"],
  ["colorConstraints", "色彩约束"],
  ["avoidProblems", "必须避免的问题"],
  ["anchorBegin", "开端"],
  ["anchorDevelop", "发展"],
  ["anchorClimax", "高潮"],
  ["anchorEnding", "结局"],
];

export function parseStoryCoreFields(markdown: string): StoryCoreFormState {
  const result: StoryCoreFormState = { ...EMPTY_STORY_CORE_FORM };
  const lines = markdown.replace(/\r\n/gu, "\n").split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const bullet = line.match(/^\s*[-*]\s*([^：:]+?)\s*[：:]\s*(.*)$/u);
    if (bullet) {
      const label = bullet[1]!.trim();
      const val = bullet[2]!.trim();
      const hit = STORY_CORE_LABELS.find(([, defLabel]) => defLabel === label);
      if (hit) result[hit[0]] = val;
      continue;
    }
    const h2 = line.match(/^##\s+(?:[一二三四五六七八九十]+[、.]\s*)?(.+?)\s*$/u);
    if (h2) {
      const heading = h2[1]!.trim();
      const hit = STORY_CORE_LABELS.find(([, defLabel]) => heading === defLabel || heading.includes(defLabel));
      if (hit && result[hit[0]].length === 0) {
        const bodyLines: string[] = [];
        for (let j = i + 1; j < lines.length; j += 1) {
          if (/^#{1,6}\s/u.test(lines[j]!)) break;
          const trimmed = lines[j]!.trim();
          if (trimmed.length > 0 && !trimmed.startsWith("-") && !trimmed.startsWith("*")) {
            bodyLines.push(trimmed);
          }
        }
        if (bodyLines.length > 0) result[hit[0]] = bodyLines.join(" ");
      }
    }
  }
  return result;
}

export function parseScriptHeaderFields(markdown: string, fallbackTitle = "剧本"): ScriptHeaderFormState {
  const lines = markdown.replace(/\r\n/gu, "\n").split("\n");
  let title = fallbackTitle;
  let workType = "";
  let logline = "";

  const firstBound = lines.findIndex((line) =>
    /^\s{0,3}#{2,3}\s+(?:第\s*[零〇一二三四五六七八九十百\d]+\s*场|场景\s*[零〇一二三四五六七八九十百\d]+)/u.test(line)
    || /^##\s+(?:主要人物|剧本)\s*$/u.test(line.trim()),
  );
  const headLines = firstBound >= 0 ? lines.slice(0, firstBound) : lines;

  const readSection = (name: string): string => {
    const idx = headLines.findIndex((line) => new RegExp(`^##\\s+${name}\\s*$`, "u").test(line.trim()));
    if (idx < 0) return "";
    for (let i = idx + 1; i < headLines.length; i += 1) {
      const trimmed = headLines[i]!.trim();
      if (/^#{1,6}\s+/u.test(trimmed)) break;
      if (trimmed.length > 0) return trimmed;
    }
    return "";
  };

  for (const line of headLines) {
    const h1 = line.match(/^#\s+(.+?)\s*$/u);
    if (h1) {
      title = h1[1]!.trim();
      break;
    }
  }

  workType = readSection("类型");
  logline = readSection("一句话故事");

  for (const line of headLines) {
    if (workType.length === 0) {
      const typeLine = line.match(/^\s*[-*]\s*(?:作品类型|项目类型|类型)\s*[：:]\s*(.*)$/u);
      if (typeLine) workType = typeLine[1]!.trim();
    }
    if (logline.length === 0) {
      const loglineLine = line.match(/^\s*[-*]\s*(?:一句话梗概|一句话故事)\s*[：:]\s*(.*)$/u);
      if (loglineLine) logline = loglineLine[1]!.trim();
    }
  }
  return { title, workType, logline };
}

export function splitSceneHeadingPrefix(rawHeading: string): { prefix: string; title: string } {
  const clean = rawHeading.replace(/^\s*#{1,6}\s*/u, "").trim();
  const m = clean.match(/^((?:第\s*[零〇一二三四五六七八九十百\d]+\s*场|场景\s*[零〇一二三四五六七八九十百\d]+\s*[场次]?)(?:\s*[:：])?)\s*(.*)$/u);
  if (m) {
    return { prefix: m[1]!.trim(), title: m[2]!.trim() };
  }
  return { prefix: "", title: clean };
}

export function combineSceneHeadingPrefix(prefix: string, title: string): string {
  const cleanTitle = title.trim();
  if (prefix.length === 0) return cleanTitle;
  const sep = prefix.endsWith("：") || prefix.endsWith(":") ? "" : " ";
  return cleanTitle.length > 0 ? `${prefix}${sep}${cleanTitle}` : prefix;
}

function isStructuredError(body: unknown): body is { ok: false; error: { code: string; message: string } } {
  return (
    typeof body === "object"
    && body !== null
    && (body as { ok?: unknown }).ok === false
    && typeof (body as { error?: unknown }).error === "object"
    && (body as { error: { code?: unknown } }).error.code !== undefined
  );
}

async function call<T>(method: ApiRequestMethod, endpoint: string, body?: unknown): Promise<T> {
  let result: { status: number; body: unknown };
  try {
    result = await getDesktopBridge().apiRequest(method, endpoint, body);
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    throw new ApiError("bridge-unavailable", message, 0);
  }
  if (isStructuredError(result.body)) {
    throw new ApiError(result.body.error.code, result.body.error.message, result.status);
  }
  const payload = result.body as EndpointBody<T> | null;
  if (payload !== null && typeof payload === "object" && payload.ok === true) {
    return payload.data;
  }
  throw new ApiError("unexpected-response", `服务响应异常（${result.status}）`, result.status);
}

export interface DecisionChecklistItem {
  id: string;
  label: string;
  checked: boolean;
  priority: "P0" | "P1" | "other";
}

export function parseDecisionLogChecklist(markdown: string): {
  items: DecisionChecklistItem[];
  p0Total: number;
  p0Done: number;
} {
  const items: DecisionChecklistItem[] = [];
  const lines = markdown.replace(/\r\n/gu, "\n").split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const matched = lines[i]!.match(/^\s*-\s+\[([ xX])\]\s+(.+)$/u);
    if (!matched?.[2]) continue;
    const checked = matched[1]!.toLowerCase() === "x";
    const label = matched[2].trim();
    const priority: DecisionChecklistItem["priority"] = /\bP0\b/i.test(label)
      ? "P0"
      : /\bP1\b/i.test(label)
        ? "P1"
        : "other";
    items.push({ id: `decision-${i}`, label, checked, priority });
  }
  const p0Items = items.filter((item) => item.priority === "P0");
  return {
    items,
    p0Total: p0Items.length,
    p0Done: p0Items.filter((item) => item.checked).length,
  };
}

export const steps13Client = {
  savePlanning: (input: PlanningSaveInput): Promise<PlanningSaveResult> =>
    call("POST", "/api/project/planning/save", input),
  resolvePlanningConflict: (input: PlanningResolveConflictInput): Promise<PlanningResolveConflictResult> =>
    call("POST", "/api/project/planning/resolve-conflict", input),
  createPlanningItem: (input: PlanningCreateInput): Promise<PlanningCreateResult> =>
    call("POST", "/api/project/planning/create", input),
  toggleResearch: (enabled: boolean): Promise<{ researchEnabled: boolean }> =>
    call("PUT", "/api/project/planning/research-toggle", { enabled }),
  analyzeImpact: (input: PlanningImpactInput): Promise<PlanningImpactResult> =>
    call("POST", "/api/project/planning/impact", input),
  updateStoryboardSettingRef: (input: StoryboardSettingRefInput): Promise<StoryboardSettingRefResult> =>
    call("POST", "/api/project/storyboard/setting-ref", input),
};
