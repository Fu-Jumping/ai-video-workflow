import { CliUserError } from "./cli-errors.js";

export const MAX_SAFE_EXTERNAL_URL_LENGTH = 2000;
export const MAX_PERCENT_DECODE_ROUNDS = 4;

const URL_CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/u;

/**
 * 严禁持久化进项目文件的敏感 URL 查询/片段/矩阵参数精确全键名（经 `+` 转空格、`trim()` 与小写归一化后匹配）。
 * 显式排除泛 `/token$/` 匹配，避免误伤 `pageToken=`、`continuation_token=`、`design=`、`signal=`、`sid=` 等正常公开参数。
 */
export const FORBIDDEN_URL_PARAM_KEY_PATTERN =
  /^(?:token|usertoken|ms[-_]?token|csrf[-_]?token|xsrf[-_]?token|(?:access|refresh|id|auth|credit|session|security|oauth|api|user|login|verify|bearer|jwt)[-_]?token|signature|sign|sig|expires|policy|credential|credentials|x[-_]signature|x[-_]expires|x[-_]amz[-_](?:signature|security[-_]token|credential|expires|algorithm)|awsaccesskeyid|x[-_]oss[-_](?:signature|access[-_]key[-_]id|security[-_]token|expires)|ossaccesskeyid|x[-_]tos[-_](?:signature|security[-_]token|credential|expires|algorithm)|x[-_]goog[-_](?:signature|credential|algorithm|expires|security[-_]token)|q[-_](?:signature|ak|sign[-_]algorithm|key[-_]time|sign[-_]time)|auth|auth[-_]?key|authkey|authorization|bearer|api[-_]?key|access[-_]?key|secret[-_]?key|private[-_]?key|key|secret|client[-_]?secret|app[-_]?secret|jwt|session|session[-_]?id|sessionid|jsessionid|phpsessid|cookie|cookies|password|passwd)$/u;

/**
 * 严禁持久化进项目文件的敏感 URL 查询/片段参数键名（统一口径：dreamina-bindings / media-ingest / references-library / research）。
 */
export const FORBIDDEN_URL_PARAM_PATTERN =
  /(?:^|[?&#;])[+\s]*(?:token|usertoken|ms[-_]?token|csrf[-_]?token|xsrf[-_]?token|(?:access|refresh|id|auth|credit|session|security|oauth|api|user|login|verify|bearer|jwt)[-_]?token|signature|sign|sig|expires|policy|credential|credentials|x[-_]signature|x[-_]expires|x[-_]amz[-_](?:signature|security[-_]token|credential|expires|algorithm)|awsaccesskeyid|x[-_]oss[-_](?:signature|access[-_]key[-_]id|security[-_]token|expires)|ossaccesskeyid|x[-_]tos[-_](?:signature|security[-_]token|credential|expires|algorithm)|x[-_]goog[-_](?:signature|credential|algorithm|expires|security[-_]token)|q[-_](?:signature|ak|sign[-_]algorithm|key[-_]time|sign[-_]time)|auth|auth[-_]?key|authkey|authorization|bearer|api[-_]?key|access[-_]?key|secret[-_]?key|private[-_]?key|key|secret|client[-_]?secret|app[-_]?secret|jwt|session|session[-_]?id|sessionid|jsessionid|phpsessid|cookie|cookies|password|passwd)[+\s]*=/iu;

const BARE_JWT_PATTERN =
  /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}(?![A-Za-z0-9_-])/u;

const BARE_BEARER_PATTERN = /(?:^|[?&#;\s/])bearer(?:\s+|\+)[A-Za-z0-9._~+/=-]{6,}/iu;

const BARE_SK_KEY_PATTERN = /(?<![A-Za-z0-9_])sk-[A-Za-z0-9_-]{16,}(?![A-Za-z0-9_-])/u;

// 在 pathname 中对 `sk-` 密钥做 slug 保护：拦截已知厂商前缀或 16+ 纯字母数字密钥，不误伤 `sk-` 开头的连字符文章路径 slug。
const BARE_PATH_SK_KEY_PATTERN =
  /(?<![A-Za-z0-9_])sk-(?:(?:proj|ant|live|test|or-v1|svcacct)-[A-Za-z0-9_-]{12,}|[A-Za-z0-9]{16,})(?![A-Za-z0-9_-])/u;

function decodePercentSequencesBestEffort(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value.replace(/(?:%[0-9A-Fa-f]{2})+/gu, (seq) => {
      try {
        return decodeURIComponent(seq);
      } catch {
        return seq;
      }
    });
  }
}

/**
 * 多轮百分号解码至稳定（最多 maxRounds 轮），防御二次/多次编码绕过，同时对孤立畸形 `%` 序列保持容错。
 */
export function decodePercentSequencesIteratively(
  value: string,
  maxRounds = MAX_PERCENT_DECODE_ROUNDS
): string {
  let current = value;
  for (let round = 0; round < maxRounds; round += 1) {
    const next = decodePercentSequencesBestEffort(current);
    if (next === current) {
      break;
    }
    current = next;
  }
  return current;
}

function matchesBareSecret(text: string, strictPathSlug: boolean): boolean {
  if (BARE_JWT_PATTERN.test(text)) {
    return true;
  }
  if (BARE_BEARER_PATTERN.test(text)) {
    return true;
  }
  return strictPathSlug ? BARE_PATH_SK_KEY_PATTERN.test(text) : BARE_SK_KEY_PATTERN.test(text);
}

/**
 * 检测文本（含多轮百分号解码形态）是否裸露三段式 JWT、`Bearer <token>` 或 `sk-...` 密钥。
 */
export function hasForbiddenUrlSecretText(
  rawPart: string,
  options?: { strictPathSlug?: boolean }
): boolean {
  if (rawPart.length === 0) return false;
  const strictPathSlug = options?.strictPathSlug === true;
  let current = rawPart;
  for (let round = 0; round <= MAX_PERCENT_DECODE_ROUNDS; round += 1) {
    if (matchesBareSecret(current, strictPathSlug)) {
      return true;
    }
    const next = decodePercentSequencesBestEffort(current);
    if (next === current) {
      break;
    }
    current = next;
  }
  return false;
}

function hasForbiddenParamInSegments(text: string, delimiterPattern: RegExp): boolean {
  for (const segment of text.split(delimiterPattern)) {
    if (segment.length === 0) continue;
    const eqIdx = segment.indexOf("=");
    if (eqIdx === -1) continue;
    const rawKey = segment.slice(0, eqIdx);
    const normalizedKey = rawKey.replace(/\+/gu, " ").trim().toLowerCase();
    if (normalizedKey.length > 0 && FORBIDDEN_URL_PARAM_KEY_PATTERN.test(normalizedKey)) {
      return true;
    }
  }
  return false;
}

/**
 * 检测字符串（原始文本及最多 4 轮百分号解码文本）是否包含敏感签名/令牌 URL 参数或裸露密钥。
 */
export function hasForbiddenUrlParamText(rawPart: string): boolean {
  if (rawPart.length === 0) return false;
  let current = rawPart;
  for (let round = 0; round <= MAX_PERCENT_DECODE_ROUNDS; round += 1) {
    if (
      FORBIDDEN_URL_PARAM_PATTERN.test(current) ||
      hasForbiddenParamInSegments(current, /[?&#;]/u) ||
      matchesBareSecret(current, false)
    ) {
      return true;
    }
    const next = decodePercentSequencesBestEffort(current);
    if (next === current) {
      break;
    }
    current = next;
  }
  return false;
}

/**
 * 检测 URL 路径（pathname）是否包含矩阵/键值敏感参数（如 `/p;token=x`、`/app;jsessionid=1`）或裸露 JWT / `sk-...` 密钥。
 */
export function hasForbiddenUrlPathname(rawPathname: string): boolean {
  if (rawPathname.length === 0) return false;
  let current = rawPathname;
  for (let round = 0; round <= MAX_PERCENT_DECODE_ROUNDS; round += 1) {
    if (matchesBareSecret(current, true) || hasForbiddenParamInSegments(current, /[;/]/u)) {
      return true;
    }
    const next = decodePercentSequencesBestEffort(current);
    if (next === current) {
      break;
    }
    current = next;
  }
  return false;
}

/**
 * 检测 URL 的 query（search）或 fragment（hash）是否携带敏感签名/令牌参数。
 */
export function hasForbiddenUrlSearchOrHash(parsed: URL): boolean {
  return hasForbiddenUrlParamText(parsed.search) || hasForbiddenUrlParamText(parsed.hash);
}

/**
 * 检测 URL 的 pathname、query（search）或 fragment（hash）是否携带敏感参数或裸露密钥。
 */
export function hasForbiddenUrlComponents(parsed: URL): boolean {
  return hasForbiddenUrlPathname(parsed.pathname) || hasForbiddenUrlSearchOrHash(parsed);
}

/**
 * 统一校验并规范化外部参考/来源 http(s) URL：
 * - 长度 <= 2000、禁止控制字符；
 * - 仅允许 http: / https: 协议；
 * - 禁止内嵌 username / password；
 * - 拦截 pathname、search 与 hash 中的全部敏感签名/令牌参数与裸露密钥；
 * - 通过 `parsed.toString()` 返回规范化 URL。
 */
export function normalizeSafeExternalHttpUrl(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return undefined;
  if (trimmed.length > MAX_SAFE_EXTERNAL_URL_LENGTH || URL_CONTROL_CHAR_PATTERN.test(trimmed)) {
    throw new CliUserError("来源链接包含非法控制字符或超出长度上限。", undefined, "invalid-source-url");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new CliUserError("来源链接格式无效，仅允许 http:// 或 https:// 链接。", undefined, "invalid-source-url");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new CliUserError("来源链接仅支持 http:// 或 https:// 协议。", undefined, "invalid-source-url");
  }
  if (parsed.username.length > 0 || parsed.password.length > 0) {
    throw new CliUserError("来源链接禁止包含内嵌账号或密码。", undefined, "invalid-source-url");
  }
  if (hasForbiddenUrlComponents(parsed)) {
    throw new CliUserError("来源链接包含敏感签名或令牌参数，已拒绝记录。", undefined, "invalid-source-url");
  }
  return parsed.toString();
}
