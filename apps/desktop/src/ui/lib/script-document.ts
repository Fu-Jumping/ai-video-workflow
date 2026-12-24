// 剧本阅读的纯解析：只从正式 Markdown 正文识别片名、导语与场次，不写回、不补造事实。
// 两种场标题都认：官方「## 第 N 场 <场名>」与测试稿「### 场景一：内景，地点，时间」。
// 无法可靠识别的段落原样保留，不会被丢弃或改写。

export interface ScriptParagraph {
  /** 源文档 1 基行号，用作两视图共用的定位锚点。 */
  line: number;
  key: string;
  text: string;
  kind: "dialogue" | "text";
  speaker?: string;
  speech?: string;
}

export interface ScriptScene {
  anchor: string;
  number: string;
  place: string;
  setting: string | null;
  time: string | null;
  title: string;
  line: number;
  endLine: number;
  paragraphs: ScriptParagraph[];
}

export interface ScriptDocument {
  title: string;
  type: string | null;
  logline: string | null;
  cast: string[];
  scenes: ScriptScene[];
}

const DIGITS: Record<string, number> = {
  零: 0, 〇: 0, 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9,
};

function chineseNumber(raw: string): number | null {
  if (/^\d+$/u.test(raw)) return Number(raw);
  const source = raw.trim();
  if (/^[零〇一二三四五六七八九十百]+$/u.test(source) === false) return null;
  if (source === "十") return 10;
  let total = 0;
  let section = 0;
  let digit = 0;
  for (const char of source) {
    if (char === "百") { section += (digit === 0 ? 1 : digit) * 100; digit = 0; }
    else if (char === "十") { section += (digit === 0 ? 1 : digit) * 10; digit = 0; }
    else digit = DIGITS[char] ?? 0;
  }
  return total + section + digit || null;
}

function stripInline(markdown: string): string {
  return markdown
    .replace(/^#{1,6}\s+/u, "")
    .replace(/^[>-]\s+/u, "")
    .replace(/\*\*(.+?)\*\*/gu, "$1")
    .replace(/`([^`]*)`/gu, "$1")
    .trim();
}

interface SceneHeading {
  level: number;
  line: number;
  title: string;
}

/** 只把明确像场标题的标题当场；普通「## 类型」「## 剧本」等仍可按原文阅读。 */
function sceneHeading(raw: string): { number: string; place: string; setting: string | null; time: string | null } | null {
  const heading = stripInline(raw);
  const standard = heading.match(/^场景\s*([零〇一二三四五六七八九十百\d]+)\s*[场次]?\s*[:：]?\s*(.*)$/u);
  const official = heading.match(/^第\s*([零〇一二三四五六七八九十百\d]+)\s*场\s*[:：]?\s*(.*)$/u);
  const match = standard ?? official;
  if (match === null) return null;
  const value = chineseNumber(match[1]!);
  if (value === null || value < 1) return null;
  const rest = (match[2] ?? "").trim();
  const parts = rest.split(/\s*[,，]\s*/u).filter((part) => part.length > 0);
  const number = String(value).padStart(2, "0");
  if (parts.length >= 3) {
    return { number, setting: parts[0]!, place: parts[1]!, time: parts.slice(2).join("，") };
  }
  if (parts.length === 2) {
    return { number, setting: parts[0]!, place: parts[1]!, time: null };
  }
  return { number, place: rest.length > 0 ? rest : `第 ${number} 场`, setting: null, time: null };
}

function sectionValue(lines: readonly string[], name: string): string | null {
  const index = lines.findIndex((line) => new RegExp(`^##\\s+${name}\\s*$`, "u").test(line.trim()));
  if (index < 0) return null;
  for (let at = index + 1; at < lines.length; at += 1) {
    const line = lines[at]!.trim();
    if (/^#{1,6}\s+/u.test(line)) break;
    if (line.length > 0) return stripInline(line);
  }
  return null;
}

function castNames(lines: readonly string[]): string[] {
  const index = lines.findIndex((line) => /^##\s+(?:主要人物|出场人物|人物表|角色表)\s*$/u.test(line.trim()));
  if (index < 0) return [];
  const names: string[] = [];
  for (let at = index + 1; at < lines.length; at += 1) {
    const line = lines[at]!.trim();
    if (/^#{1,6}\s+/u.test(line)) break;
    const item = line.match(/^[-*+]\s+(.+)$/u);
    if (item === null) continue;
    const name = item[1]!.split(/[：:]/u)[0]?.trim() ?? "";
    if (name.length > 0) names.push(name);
  }
  return names;
}

const NON_SPEAKER_META_LABELS = new Set([
  "类型", "题材", "一句话梗概", "一句话故事", "主题", "核心主题", "地点", "场景",
  "时间", "备注", "说明", "提示", "镜头", "分镜", "画面", "动作", "声音", "音效",
  "台词", "对白", "旁白说明", "人物处境", "与前后场的衔接", "情绪", "氛围", "说话方式",
  "外貌", "服装", "道具", "状态", "角度", "来源", "目标", "重点",
]);

/** 剥离说话人尾部的语气/动作括号修饰（如「阿汐（轻声）」→「阿汐」），用于与人物表匹配与去重计数。 */
export function normalizeSpeakerName(raw: string): string {
  return raw.replace(/(?:\s*[（(][^）)]*[）)])+\s*$/u, "").trim();
}

/** 无人物表时仅对带明确语气/动作括号修饰的规范剧本对白行（如「阿汐（轻声）：…」）做安全识别，避免把普通「标签：内容」或未知叙述误判为对白。 */
function isParentheticalStageDialogueSpeaker(speaker: string, normalizedSpeaker: string): boolean {
  if (speaker === normalizedSpeaker) return false;
  if (normalizedSpeaker.length < 1 || normalizedSpeaker.length > 12) return false;
  if (/[，。！？；、,.!?;：:\s]/u.test(normalizedSpeaker)) return false;
  if (NON_SPEAKER_META_LABELS.has(normalizedSpeaker)) return false;
  return true;
}

/** 把场标题的源行号与下一场之前的内容切成段落；空行不产生段落，行号保留原位置。 */
function sceneParagraphs(lines: readonly string[], from: number, to: number, cast: readonly string[]): ScriptParagraph[] {
  const normalizedCast = new Set(cast.map((name) => normalizeSpeakerName(name) || name));
  const isKnownSpeaker = (speaker: string): boolean => {
    const normalizedSpeaker = normalizeSpeakerName(speaker);
    const knownInCast =
      normalizedSpeaker.length > 0
      && normalizedSpeaker.length <= 16
      && (cast.includes(speaker) || cast.includes(normalizedSpeaker) || normalizedCast.has(normalizedSpeaker));
    return knownInCast || (cast.length === 0 && isParentheticalStageDialogueSpeaker(speaker, normalizedSpeaker));
  };
  const paragraphs: ScriptParagraph[] = [];
  let pending: string[] = [];
  let pendingLine = 0;
  const flush = (): void => {
    if (pending.length === 0) return;
    const text = pending.join("\n").trim();
    const dialogue = text.match(/^([^：:\n]{1,28})[：:]\s*(.+)$/su);
    const speaker = dialogue?.[1]?.trim() ?? "";
    const known = dialogue !== null && isKnownSpeaker(speaker);
    paragraphs.push(known
      ? { line: pendingLine, key: `line-${pendingLine}`, text, kind: "dialogue", speaker, speech: dialogue![2]!.trim() }
      : { line: pendingLine, key: `line-${pendingLine}`, text, kind: "text" });
    pending = [];
    pendingLine = 0;
  };
  for (let at = from; at < to; at += 1) {
    const line = lines[at]!;
    if (line.trim().length === 0) { flush(); continue; }
    const cleaned = stripInline(line);
    if (pending.length > 0) {
      const nextDialogue = cleaned.match(/^([^：:\n]{1,28})[：:]\s*(.+)$/u);
      if (nextDialogue !== null && isKnownSpeaker(nextDialogue[1]!.trim())) {
        flush();
      }
    }
    if (pending.length === 0) pendingLine = at + 1;
    pending.push(cleaned);
  }
  flush();
  return paragraphs;
}

export function parseScriptDocument(content: string): ScriptDocument {
  const lines = content.split(/\r?\n/u);
  const headings: SceneHeading[] = [];
  lines.forEach((line, index) => {
    const marker = line.match(/^\s{0,3}(#{2,4})\s+(.+?)\s*$/u);
    if (marker === null || sceneHeading(marker[2]!) === null) return;
    headings.push({ level: marker[1]!.length, line: index + 1, title: marker[2]! });
  });
  const cast = castNames(lines);
  const scenes: ScriptScene[] = headings.map((heading, index) => {
    const info = sceneHeading(heading.title)!;
    const endLine = headings[index + 1]?.line ?? lines.length + 1;
    return {
      anchor: `s${index + 1}`,
      number: info.number,
      place: info.place,
      setting: info.setting,
      time: info.time,
      title: stripInline(heading.title),
      line: heading.line,
      endLine,
      paragraphs: sceneParagraphs(lines, heading.line, endLine - 1, cast),
    };
  });
  const title = lines.find((line) => /^#\s+/u.test(line))?.replace(/^#\s+/u, "").trim() ?? "剧本";
  return {
    title,
    type: sectionValue(lines, "类型"),
    logline: sectionValue(lines, "一句话故事"),
    cast,
    scenes,
  };
}
