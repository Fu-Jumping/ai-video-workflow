import { CliUserError } from "./cli-errors.js";

export const MAX_SAFE_EXTERNAL_URL_LENGTH = 2000;

const URL_CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/u;

/**
 * 严禁持久化进项目文件的敏感 URL 查询/片段参数键名（统一口径：dreamina-bindings / media-ingest / references-library / research）。
 */
export const FORBIDDEN_URL_PARAM_PATTERN =
  /(?:^|[?&#])(?:token|access[-_]?token|refresh[-_]?token|id[-_]?token|auth[-_]?token|credit[-_]?token|signature|sig|expires|policy|credential|x-amz-signature|x-amz-security-token|x-amz-credential|x-amz-expires|x-oss-signature|x-oss-access-key-id|x-oss-security-token|ossaccesskeyid|awsaccesskeyid|x-tos-signature|x-tos-security-token|auth|api[-_]?key|key|secret|session[-_]?id)=/iu;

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
 * 检测字符串（原始文本及其百分号解码文本）是否包含敏感签名/令牌 URL 参数。
 */
export function hasForbiddenUrlParamText(rawPart: string): boolean {
  if (rawPart.length === 0) return false;
  if (FORBIDDEN_URL_PARAM_PATTERN.test(rawPart)) {
    return true;
  }
  for (const segment of rawPart.split(/[?&#]/u)) {
    if (segment.length === 0) continue;
    const decoded = decodePercentSequencesBestEffort(segment);
    if (decoded !== segment && FORBIDDEN_URL_PARAM_PATTERN.test(decoded)) {
      return true;
    }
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
 * 统一校验并规范化外部参考/来源 http(s) URL：
 * - 长度 <= 2000、禁止控制字符；
 * - 仅允许 http: / https: 协议；
 * - 禁止内嵌 username / password；
 * - 拦截 search 与 hash 中的全部敏感签名/令牌参数；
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
  if (hasForbiddenUrlSearchOrHash(parsed)) {
    throw new CliUserError("来源链接包含敏感签名或令牌参数，已拒绝记录。", undefined, "invalid-source-url");
  }
  return parsed.toString();
}
