const persistentSecrets = new Set<string>();
const scopedLeaseCounts = new Map<string, number>();

const MIN_SECRET_LENGTH = 4;

function normalizeSecretForms(secret: string | null | undefined): string[] {
  if (typeof secret !== "string") return [];
  const forms: string[] = [];
  const trimmed = secret.trim();
  if (trimmed.length >= MIN_SECRET_LENGTH) {
    forms.push(trimmed);
  }
  if (secret !== trimmed && secret.length >= MIN_SECRET_LENGTH) {
    forms.push(secret);
  }
  return forms;
}

/** 登记进程内明文凭据持久黑名单（仅驻留内存，绝不落盘）。 */
export function registerRedactedSecret(secret: string | null | undefined): void {
  for (const value of normalizeSecretForms(secret)) {
    persistentSecrets.add(value);
  }
}

/** 密钥被更换或清除时从持久黑名单移除（若有活跃临时租约仍会继续兜底脱敏直到租约释放）。 */
export function unregisterRedactedSecret(secret: string | null | undefined): void {
  if (typeof secret !== "string") return;
  const trimmed = secret.trim();
  if (trimmed.length > 0) persistentSecrets.delete(trimmed);
  if (secret.length > 0) persistentSecrets.delete(secret);
}

/**
 * 为在途操作申请临时脱敏租约（独立引用计数，幂等释放函数）：
 * 仅当所有并发租约释放且密钥不在持久黑名单时才停止脱敏，彻底避免跨通道竞态。
 */
export function acquireTemporaryRedactedSecret(secret: string | null | undefined): () => void {
  const forms = normalizeSecretForms(secret);
  for (const value of forms) {
    scopedLeaseCounts.set(value, (scopedLeaseCounts.get(value) ?? 0) + 1);
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    for (const value of forms) {
      const remaining = (scopedLeaseCounts.get(value) ?? 1) - 1;
      if (remaining <= 0) {
        scopedLeaseCounts.delete(value);
      } else {
        scopedLeaseCounts.set(value, remaining);
      }
    }
  };
}

/** 返回当前登记的脱敏黑名单（持久层与临时租约取并集，较长串排前，避免短前缀抢先截断）。 */
export function listRedactedSecrets(): string[] {
  const merged = new Set<string>(persistentSecrets);
  for (const key of scopedLeaseCounts.keys()) {
    merged.add(key);
  }
  return [...merged].sort((left, right) => right.length - left.length);
}

export const PRIVATE_KEY_HEADER_PATTERN = /-----BEGIN (?:RSA |DSA |EC |OPENSSH |ENCRYPTED |PGP )?PRIVATE KEY-----/u;

export const FIXED_SECRET_PATTERNS: readonly RegExp[] = [
  /\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{8,}/giu,
  /\bAIza[A-Za-z0-9_-]{10,}/gu,
  /\bgh[pous]_[A-Za-z0-9]{10,}/gu,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/gu,
  /\bAKIA[0-9A-Z]{16}\b/gu,
  /\bLTAI[A-Za-z0-9]{12,}\b/gu,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/gu,
  /-----BEGIN (?:RSA |DSA |EC |OPENSSH |ENCRYPTED |PGP )?PRIVATE KEY-----[\s\S]*?-----END (?:RSA |DSA |EC |OPENSSH |ENCRYPTED |PGP )?PRIVATE KEY-----/gu,
  /-----BEGIN (?:RSA |DSA |EC |OPENSSH |ENCRYPTED |PGP )?PRIVATE KEY-----/gu,
];

export const BEARER_TOKEN_PATTERN =
  /\b(Bearer\s+)(?!\[(?:凭据已隐藏|REDACTED)\])([^\s,;"}]+)/giu;

export const URL_AUTH_PARAM_PATTERN =
  /([?&](?:key|api[-_]?key|access[-_]?key|x-access-key|x-secret-key|token|usertoken|access_token|refresh_token|client_secret|password|passwd|sig|signature|x-amz-signature|x-amz-security-token|x-amz-credential|x-oss-signature|x-oss-access-key-id|x-tos-signature|x-tos-credential|x-goog-signature|x-goog-credential|q-signature|q-ak|secret|auth|auth[-_]?key)=)(?!\[(?:凭据已隐藏|REDACTED)\])([^&\s"'<>，。；、！？（）【】《》]+)/giu;

export const URL_USERINFO_PATTERN =
  /(https?:\/\/)([^/\s:@"'`<>]+:[^/\s:@"'`<>]+)@/giu;

/** 对命中的凭据片段做不可逆脱敏展示，严禁在界面或接口返回值中回显明文密钥。 */
export function maskSecretToken(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return "***";
  if (PRIVATE_KEY_HEADER_PATTERN.test(trimmed)) {
    return "[私钥已隐藏]";
  }
  const urlParamMatch = trimmed.match(/^([?&][A-Za-z0-9_-]+=)(.+)$/u);
  if (urlParamMatch) {
    return `${urlParamMatch[1]}***`;
  }
  const userInfoMatch = trimmed.match(/^(https?:\/\/)([^/\s:@"'`<>]+:[^/\s:@"'`<>]+)@$/iu);
  if (userInfoMatch) {
    return `${userInfoMatch[1]}***@`;
  }
  const bearerMatch = trimmed.match(/^(Bearer\s+)(.+)$/iu);
  if (bearerMatch) {
    const tokenPart = bearerMatch[2]!.trim();
    return tokenPart.length >= 12 ? `Bearer ***${tokenPart.slice(-4)}` : "Bearer ***";
  }
  if (trimmed.length <= 8) return "***";
  if (trimmed.length <= 14) return `${trimmed.slice(0, 2)}***${trimmed.slice(-2)}`;
  return `${trimmed.slice(0, 4)}***${trimmed.slice(-4)}`;
}

/** 对字符串执行值级黑名单精确替换与固定特征凭据正则脱敏。 */
export function redactSecrets(text: string, placeholder = "[凭据已隐藏]"): string {
  if (text.length === 0) return text;
  let result = text;
  for (const secret of listRedactedSecrets()) {
    if (result.includes(secret)) {
      result = result.split(secret).join(placeholder);
    }
  }
  for (const pattern of FIXED_SECRET_PATTERNS) {
    result = result.replace(pattern, () => placeholder);
  }
  result = result.replace(
    BEARER_TOKEN_PATTERN,
    (_match, prefix: string) => `${prefix}${placeholder}`,
  );
  result = result.replace(
    URL_AUTH_PARAM_PATTERN,
    (_match, prefix: string) => `${prefix}${placeholder}`,
  );
  result = result.replace(
    URL_USERINFO_PATTERN,
    (_match, scheme: string) => `${scheme}${placeholder}@`,
  );
  return result;
}
