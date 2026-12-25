import {
  FIXED_SECRET_PATTERNS,
  listRedactedSecrets,
  maskSecretToken,
  PRIVATE_KEY_HEADER_PATTERN,
  URL_AUTH_PARAM_PATTERN,
  URL_USERINFO_PATTERN,
} from "../log/secret-redactor.js";
import { PUBLISH_PLATFORM_IDS, type PublishBundle, type PublishPlatformId } from "./types.js";

export type PublishLeakKind =
  | "secret"
  | "internal-code"
  | "placeholder"
  | "path"
  | "deprecated-label";

export interface PublishLeakHit {
  id: string;
  platformId: PublishPlatformId | "cover";
  field: string;
  token: string;
  message: string;
  kind?: PublishLeakKind;
}

export const INTERNAL_CODE_REGEX =
  /(?:(?<![A-Za-z0-9_])(?:chr|scn|sta|ang|prop|sty|style|shot|scene|group|grp|seg)-(?:[0-9a-f]{24}|\d+[a-z]?)(?:[-_](?:[0-9a-f]{24}|v\d+|c\d+|\d+[a-z]?))*(?![A-Za-z0-9])|(?:镜头|分镜|角色|场景|道具|风格|状态|视角|关键帧|衔接帧|批次|素材|段落|场次)-\d+[a-z]?(?:[-_](?:v\d+|c\d+|\d+[a-z]?))*(?![A-Za-z0-9])|(?<![A-Za-z0-9_])(?:ref|crop|bgm|sfx|vo|task|batch)_[0-9a-f]{6,32}(?![A-Za-z0-9_])|(?<![A-Za-z0-9_])(?:SRC|DOC|ANN|TASK|BATCH)-\d{3,8}(?![A-Za-z0-9])|(?<![A-Za-z0-9_])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![A-Za-z0-9_]))/giu;

export const SEARCH_KEYWORD_LABEL_REGEX = /搜索关键词\s*[：:]/gu;

export const PLACEHOLDER_LEAK_REGEX =
  /\{\{\s*(?:Image|Video|Audio|Mixed|Ref|Frame|Character|Scene)\s*\d+\s*\}\}|<\/?untrusted_content>|(?:\[|【)\s*(?:待填写|待补充|待定|待完善|未填写|占位符|TODO|TBD|FIXME)\s*(?:\]|】)|[（(]\s*(?:未填写|待填写|待补充|未选定|未导出|未记录)\s*[）)]/giu;

export const CASE_SENSITIVE_TODO_REGEX =
  /(?<![A-Za-z0-9_])(?:TODO|TBD|FIXME)(?:\s*[：:])?(?![A-Za-z0-9_])/gu;

export const PROJECT_RELATIVE_PATH_REGEX =
  /(?<![A-Za-z0-9:/._-])(?:\.cranefilm\/[^\s"'<>|，。；、！？：（）【】《》]+|(?:0[0-7]_(?:前期研究|概念策划|世界设定|分镜与镜头|关键帧生成|视频生成|执行计划|成片制作|发布物料)|assets\/library|素材记录|工作记录|_views)\/[^\s"'<>|，。；、！？：（）【】《》]+)/gu;

export const LOCAL_PATH_REGEX =
  /(?:file:\/\/[^\s"'<>|，。；、！？：（）【】《》]+|[\\/]{2}[?.][\\/](?:UNC[\\/])?[^\s"'<>|，。；、！？：（）【】《》]+|(?<![A-Za-z0-9+.-])[A-Za-z]:[\\/][^\s"'<>|，。；、！？：（）【】《》]+|\\\\[^\s"'<>|，。；、！？：（）【】《》]+|(?<![A-Za-z0-9:/._-])(?:\/(?:private\/(?:var|tmp)|Users|home|tmp|var|root|Volumes|mnt)|~)\/[^\s"'<>|，。；、！？：（）【】《》]+)/gu;

const LEAK_PEM_PRIVATE_KEY_PATTERN =
  /-----BEGIN (?:RSA |DSA |EC |OPENSSH |ENCRYPTED |PGP )?PRIVATE KEY-----(?:[\s\S]*?-----END (?:RSA |DSA |EC |OPENSSH |ENCRYPTED |PGP )?PRIVATE KEY-----)?/gu;

const LEAK_BEARER_TOKEN_PATTERN =
  /\bBearer\s+(?!\[(?:凭据已隐藏|REDACTED)\])([A-Za-z0-9._~+/=-]{8,})/giu;

const NON_PEM_FIXED_SECRET_PATTERNS: readonly RegExp[] = FIXED_SECRET_PATTERNS.filter(
  (pattern) => !pattern.source.includes("PRIVATE KEY"),
);

const LOCAL_PATH_PREFIX_REGEX =
  /(?:file:\/\/|[\\/]{2}[?.][\\/](?:UNC[\\/])?|(?<![A-Za-z0-9+.-])[A-Za-z]:[\\/]|\\\\(?=[^\s\\/"'<>|，。；、！？：（）【】《》]+\\)|(?<![A-Za-z0-9:/._-])(?:\/(?:private\/(?:var|tmp)|Users|home|tmp|var|root|Volumes|mnt)|~)\/)/gu;

const PATH_HARD_STOP_REGEX = /[\r\n"'<>|，。；、！？：（）【】《》]/u;
const NEW_PATH_OR_URL_START_REGEX =
  /(?:https?:\/\/|file:\/\/|[\\/]{2}[?.][\\/]|(?<![A-Za-z0-9+.-])[A-Za-z]:[\\/]|\\\\[^\s\\/"'<>|，。；、！？：（）【】《》]+\\|(?<![A-Za-z0-9:/._-])(?:\/(?:private\/(?:var|tmp)|Users|home|tmp|var|root|Volumes|mnt)|~)\/)/u;
const SPACE_CONTINUATION_STOP_WORDS_REGEX =
  /^(?:和|与|及|以及|还有|参考|或者|或|见|到|在|请|查看|删除|测试)(?:[\s"'<>|，。；、！？：（）【】《》]|$)/u;
const FILE_EXTENSION_TAIL_REGEX = /\.[A-Za-z0-9]{1,8}$/u;

interface TextSpan {
  start: number;
  end: number;
  raw: string;
}

function advanceNonSpacePathChunk(text: string, from: number): number {
  let idx = from;
  while (idx < text.length) {
    const ch = text[idx]!;
    if (ch === " " || ch === "\t" || PATH_HARD_STOP_REGEX.test(ch)) break;
    idx += 1;
  }
  return idx;
}

function boundLookaheadWindow(text: string, start: number, maxLen = 200): string {
  const rawWindow = text.slice(start, Math.min(text.length, start + maxLen));
  let cut = rawWindow.length;
  const hardIdx = rawWindow.search(PATH_HARD_STOP_REGEX);
  if (hardIdx >= 0 && hardIdx < cut) cut = hardIdx;
  const nextPathIdx = rawWindow.search(NEW_PATH_OR_URL_START_REGEX);
  if (nextPathIdx >= 0 && nextPathIdx < cut) cut = nextPathIdx;
  return rawWindow.slice(0, cut);
}

/**
 * 线性时间扫描本机绝对路径（含带空格的目录名与文件名），避免回溯爆炸且不误吞相邻 URL 或中文正文。
 */
export function findLocalPathSpans(text: string): TextSpan[] {
  const spans: TextSpan[] = [];
  if (!text) return spans;
  let lastEnd = 0;

  for (const match of text.matchAll(LOCAL_PATH_PREFIX_REGEX)) {
    const start = match.index ?? -1;
    if (start < 0 || start < lastEnd) continue;
    const prefixEnd = start + match[0].length;
    let end = advanceNonSpacePathChunk(text, prefixEnd);
    if (end <= prefixEnd) continue;

    // 尝试向右线性合并含空格的合法路径段：
    // 1) 后方在硬边界前仍出现路径分隔符（/ 或 \），如含空格的本机目录段；
    // 2) 当前末段尚无扩展名，且空格后紧跟带扩展名的文件名（如 `my secret clip.mp4`）。
    while (end < text.length && text[end] === " ") {
      const lookahead = boundLookaheadWindow(text, end + 1);
      if (lookahead.length === 0 || lookahead.startsWith(" ")) break;
      if (SPACE_CONTINUATION_STOP_WORDS_REGEX.test(lookahead)) break;

      const sepIdx = lookahead.search(/[\\/]/u);
      if (sepIdx >= 0) {
        // 含路径分隔符：推进至分隔符后紧接的非空路径块并继续检查下一段
        const afterSepPos = end + 1 + sepIdx + 1;
        end = advanceNonSpacePathChunk(text, afterSepPos);
        continue;
      }

      const currentSlice = text.slice(prefixEnd, end);
      const lastSep = Math.max(currentSlice.lastIndexOf("/"), currentSlice.lastIndexOf("\\"));
      const lastSegment = lastSep >= 0 ? currentSlice.slice(lastSep + 1) : currentSlice;
      if (!FILE_EXTENSION_TAIL_REGEX.test(lastSegment)) {
        const extMatch = lookahead.match(/^([^\s]+(?:\s+[^\s]+){0,3}\.[A-Za-z0-9]{1,8})(?=\s|$)/u);
        if (extMatch && !SPACE_CONTINUATION_STOP_WORDS_REGEX.test(extMatch[1]!)) {
          end = end + 1 + extMatch[1]!.length;
          break;
        }
      }
      break;
    }

    const raw = text.slice(start, end);
    if (raw.length > match[0].length) {
      spans.push({ start, end, raw });
      lastEnd = end;
    }
  }
  return spans;
}

interface SecretSpan {
  start: number;
  end: number;
  raw: string;
  masked: string;
}

function collectSecretSpans(text: string): SecretSpan[] {
  const rawSpans: SecretSpan[] = [];
  if (!text) return rawSpans;

  // 1. 运行期动态注册的明文凭据黑名单（精确子串匹配）
  for (const secret of listRedactedSecrets()) {
    let searchFrom = 0;
    while (searchFrom < text.length) {
      const found = text.indexOf(secret, searchFrom);
      if (found < 0) break;
      rawSpans.push({
        start: found,
        end: found + secret.length,
        raw: secret,
        masked: maskSecretToken(secret),
      });
      searchFrom = found + secret.length;
    }
  }

  // 2. PEM 私钥块/私钥头（单正则合一避免同一私钥重复告警）
  for (const match of text.matchAll(LEAK_PEM_PRIVATE_KEY_PATTERN)) {
    const start = match.index ?? -1;
    if (start < 0) continue;
    rawSpans.push({
      start,
      end: start + match[0].length,
      raw: match[0],
      masked: maskSecretToken(match[0]),
    });
  }

  // 3. 固定特征 API 密钥 / JWT / AccessKey
  for (const pattern of NON_PEM_FIXED_SECRET_PATTERNS) {
    for (const match of text.matchAll(pattern)) {
      const start = match.index ?? -1;
      if (start < 0) continue;
      rawSpans.push({
        start,
        end: start + match[0].length,
        raw: match[0],
        masked: maskSecretToken(match[0]),
      });
    }
  }

  // 4. Bearer Token（至少 8 位凭据字符，避免误伤普通英文 "bearer of..."）
  for (const match of text.matchAll(LEAK_BEARER_TOKEN_PATTERN)) {
    const start = match.index ?? -1;
    if (start < 0) continue;
    rawSpans.push({
      start,
      end: start + match[0].length,
      raw: match[0],
      masked: maskSecretToken(match[0]),
    });
  }

  // 5. URL 鉴权查询参数（仅标出鉴权参数本身，不误伤干净普通 URL）
  for (const match of text.matchAll(URL_AUTH_PARAM_PATTERN)) {
    const start = match.index ?? -1;
    if (start < 0) continue;
    rawSpans.push({
      start,
      end: start + match[0].length,
      raw: match[0],
      masked: maskSecretToken(match[0]),
    });
  }

  // 6. URL 内嵌账号密码（scheme + userinfo + @）
  for (const match of text.matchAll(URL_USERINFO_PATTERN)) {
    const start = match.index ?? -1;
    if (start < 0) continue;
    rawSpans.push({
      start,
      end: start + match[0].length,
      raw: match[0],
      masked: maskSecretToken(match[0]),
    });
  }

  // 按起点升序、跨度降序去重合并重叠区间
  rawSpans.sort((a, b) => (a.start !== b.start ? a.start - b.start : b.end - a.end));
  const merged: SecretSpan[] = [];
  for (const span of rawSpans) {
    const prev = merged[merged.length - 1];
    if (prev && span.start < prev.end) continue;
    merged.push(span);
  }
  return merged;
}

function scanTextField(
  hits: PublishLeakHit[],
  platformId: PublishPlatformId | "cover",
  field: string,
  text: string,
): void {
  if (!text) return;

  const secretSpans = collectSecretSpans(text);
  for (const span of secretSpans) {
    hits.push({
      id: `${platformId}-${field}-secret-${hits.length + 1}`,
      platformId,
      field,
      token: span.masked,
      kind: "secret",
      message: `检测到敏感凭据或密钥「${span.masked}」，严禁发布到对外文案。`,
    });
  }

  const overlapsSecret = (start: number, end: number): boolean =>
    secretSpans.some((span) => start < span.end && end > span.start);

  for (const match of text.matchAll(INTERNAL_CODE_REGEX)) {
    const start = match.index ?? 0;
    const end = start + match[0].length;
    if (overlapsSecret(start, end)) continue;
    hits.push({
      id: `${platformId}-${field}-${hits.length + 1}`,
      platformId,
      field,
      token: match[0],
      kind: "internal-code",
      message: `检测到内部生产编号「${match[0]}」，发布对外文案前建议清除。`,
    });
  }

  for (const match of text.matchAll(SEARCH_KEYWORD_LABEL_REGEX)) {
    hits.push({
      id: `${platformId}-${field}-kw-${hits.length + 1}`,
      platformId,
      field,
      token: match[0],
      kind: "deprecated-label",
      message: "检测到残留字段标签「搜索关键词：」，该字段已废弃且不应写入对外文案。",
    });
  }

  for (const match of text.matchAll(PLACEHOLDER_LEAK_REGEX)) {
    hits.push({
      id: `${platformId}-${field}-ph-${hits.length + 1}`,
      platformId,
      field,
      token: match[0],
      kind: "placeholder",
      message: `检测到残留模板占位符「${match[0]}」，发布前请替换为正式内容。`,
    });
  }

  for (const match of text.matchAll(CASE_SENSITIVE_TODO_REGEX)) {
    const start = match.index ?? 0;
    const end = start + match[0].length;
    // 已被 [TODO] / 【TBD】 捕获的片段不重复报
    const wrappedByBracket =
      start > 0 && end < text.length && (text[start - 1] === "[" || text[start - 1] === "【");
    if (wrappedByBracket) continue;
    hits.push({
      id: `${platformId}-${field}-todo-${hits.length + 1}`,
      platformId,
      field,
      token: match[0],
      kind: "placeholder",
      message: `检测到残留模板占位符「${match[0]}」，发布前请替换为正式内容。`,
    });
  }

  const localPathSpans = findLocalPathSpans(text);
  for (const span of localPathSpans) {
    if (overlapsSecret(span.start, span.end)) continue;
    hits.push({
      id: `${platformId}-${field}-path-${hits.length + 1}`,
      platformId,
      field,
      token: span.raw,
      kind: "path",
      message: `检测到本机个人目录路径「${span.raw}」，请清除后再发布。`,
    });
  }

  for (const match of text.matchAll(PROJECT_RELATIVE_PATH_REGEX)) {
    const start = match.index ?? 0;
    const end = start + match[0].length;
    if (overlapsSecret(start, end)) continue;
    if (localPathSpans.some((span) => start < span.end && end > span.start)) continue;
    hits.push({
      id: `${platformId}-${field}-relpath-${hits.length + 1}`,
      platformId,
      field,
      token: match[0],
      kind: "path",
      message: `检测到项目内部目录路径「${match[0]}」，请清除后再发布。`,
    });
  }
}

/** 扫描全部 6 个平台及封面文案中的敏感凭据、内部编号、占位符、项目相对路径与本机路径（快手勾选同抖音时不重复告警）。 */
export function scanPublishBundleLeaks(bundle: PublishBundle): PublishLeakHit[] {
  const hits: PublishLeakHit[] = [];
  for (const platformId of PUBLISH_PLATFORM_IDS) {
    const rawCopy = bundle.platforms[platformId];
    if (platformId === "kuaishou" && rawCopy.sameAsDouyin) {
      // 抖音已纳入全平台扫描，快手同步抖音时不再重复产出完全相同的继承告警，也不扫描快手隐藏旧字段。
      continue;
    }
    scanTextField(hits, platformId, "title", rawCopy.title);
    rawCopy.titleCandidates.forEach((cand, idx) => scanTextField(hits, platformId, `titleCandidates[${idx}]`, cand));
    scanTextField(hits, platformId, "body", rawCopy.body);
    scanTextField(hits, platformId, "mainTopic", rawCopy.mainTopic);
    rawCopy.tags.forEach((tag, idx) => scanTextField(hits, platformId, `tags[${idx}]`, tag));
  }
  scanTextField(hits, "cover", "coverTitles.main", bundle.cover.coverTitles.main);
  scanTextField(hits, "cover", "coverTitles.sub", bundle.cover.coverTitles.sub);
  return hits;
}

function stripLocalPathsLinear(text: string): string {
  const spans = findLocalPathSpans(text);
  if (spans.length === 0) return text;
  let out = "";
  let cursor = 0;
  for (const span of spans) {
    out += text.slice(cursor, span.start);
    cursor = span.end;
  }
  out += text.slice(cursor);
  return out;
}

function stripSecretsFromPublishText(text: string): string {
  let result = text;
  for (const secret of listRedactedSecrets()) {
    if (result.includes(secret)) {
      result = result.split(secret).join("");
    }
  }
  result = result.replace(LEAK_PEM_PRIVATE_KEY_PATTERN, "");
  for (const pattern of NON_PEM_FIXED_SECRET_PATTERNS) {
    result = result.replace(pattern, "");
  }
  result = result.replace(LEAK_BEARER_TOKEN_PATTERN, "");
  // 仅剥离 URL 中的鉴权查询参数，保留合法公开网址及后续普通参数
  result = result.replace(URL_AUTH_PARAM_PATTERN, (full, _prefix, _val, offset: number, source: string) => {
    const afterIdx = offset + full.length;
    if (full.startsWith("?") && source[afterIdx] === "&") {
      return "?";
    }
    return "";
  });
  result = result.replace(/\?&+/gu, "?");
  result = result.replace(/(https?:\/\/[^\s"'<>，。；、！？（）【】《》]+)\?(?=[\s"'<>，。；、！？（）【】《》]|$)/giu, "$1");
  // 剥离 URL 内嵌账号密码，保留公开协议与主机路径
  result = result.replace(URL_USERINFO_PATTERN, "$1");
  return result;
}

/** 净化单段对外文案中的敏感凭据、内部编号、废弃标签、占位符及本机/项目路径。 */
export function stripPublishLeaksFromText(text: string): string {
  if (!text) return "";
  let result = stripSecretsFromPublishText(text);
  result = stripLocalPathsLinear(result);
  result = result
    .replace(PROJECT_RELATIVE_PATH_REGEX, "")
    .replace(INTERNAL_CODE_REGEX, "")
    .replace(SEARCH_KEYWORD_LABEL_REGEX, "")
    .replace(PLACEHOLDER_LEAK_REGEX, "")
    .replace(CASE_SENSITIVE_TODO_REGEX, "")
    .replace(/[ \t]{2,}/gu, " ")
    .replace(/\n{3,}/gu, "\n\n")
    .trim();
  // 防御嵌套/拼接残留（如 `sk-` 被剥除后邻接字符再次构成敏感模式）
  if (PRIVATE_KEY_HEADER_PATTERN.test(result)) {
    result = result.replace(LEAK_PEM_PRIVATE_KEY_PATTERN, "").trim();
  }
  return result;
}

/** 一键净化全部 6 个平台及封面文案中的敏感凭据、内部编号、占位符、废弃前缀与路径。 */
export function cleanPublishBundleLeaks(bundle: PublishBundle): PublishBundle {
  const next: PublishBundle = structuredClone(bundle);
  for (const platformId of PUBLISH_PLATFORM_IDS) {
    const copy = next.platforms[platformId];
    copy.title = stripPublishLeaksFromText(copy.title);
    copy.titleCandidates = copy.titleCandidates.map(stripPublishLeaksFromText).filter((item) => item.length > 0);
    copy.body = stripPublishLeaksFromText(copy.body);
    copy.mainTopic = stripPublishLeaksFromText(copy.mainTopic);
    copy.tags = copy.tags.map(stripPublishLeaksFromText).filter((item) => item.length > 0);
  }
  if (next.platforms.kuaishou.sameAsDouyin) {
    next.platforms.kuaishou = {
      ...structuredClone(next.platforms.douyin),
      enabled: next.platforms.kuaishou.enabled,
      sameAsDouyin: true,
    };
  }
  next.cover.coverTitles.main = stripPublishLeaksFromText(next.cover.coverTitles.main);
  next.cover.coverTitles.sub = stripPublishLeaksFromText(next.cover.coverTitles.sub);
  return next;
}
