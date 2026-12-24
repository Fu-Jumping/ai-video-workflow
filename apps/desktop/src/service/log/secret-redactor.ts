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

const FIXED_SECRET_PATTERNS: readonly RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{8,}/giu,
  /\bAIza[A-Za-z0-9_-]{10,}/gu,
  /\bgh[pous]_[A-Za-z0-9]{10,}/gu,
  /-----BEGIN (?:RSA |DSA |EC |OPENSSH |ENCRYPTED |PGP )?PRIVATE KEY-----[\s\S]*?-----END (?:RSA |DSA |EC |OPENSSH |ENCRYPTED |PGP )?PRIVATE KEY-----/gu,
  /-----BEGIN (?:RSA |DSA |EC |OPENSSH |ENCRYPTED |PGP )?PRIVATE KEY-----/gu,
];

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
    /\b(Bearer\s+)(?!\[(?:凭据已隐藏|REDACTED)\])([^\s,;"}]+)/giu,
    (_match, prefix: string) => `${prefix}${placeholder}`,
  );
  result = result.replace(
    /([?&](?:key|api[-_]?key|access[-_]?key|x-access-key|x-secret-key|token|usertoken|access_token|refresh_token|client_secret|password|passwd|sig|signature|x-amz-signature|x-amz-security-token|x-oss-signature|x-tos-signature|secret|auth)=)(?!\[(?:凭据已隐藏|REDACTED)\])([^&\s"'<>]+)/giu,
    (_match, prefix: string) => `${prefix}${placeholder}`,
  );
  result = result.replace(
    /(https?:\/\/)([^/\s:@"'`<>]+:[^/\s:@"'`<>]+)@/giu,
    (_match, scheme: string) => `${scheme}${placeholder}@`,
  );
  return result;
}
