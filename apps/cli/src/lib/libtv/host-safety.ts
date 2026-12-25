import { CliUserError } from "../cli-errors.js";

export type LibTvHostCategory = "loopback" | "lan" | "forbidden" | "public";

const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/u;

export function parseIpv4Octets(host: string): [number, number, number, number] | null {
  const parts = host.split(".");
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/u.test(part)) return null;
    const num = Number(part);
    if (!Number.isInteger(num) || num < 0 || num > 255) return null;
    octets.push(num);
  }
  return [octets[0]!, octets[1]!, octets[2]!, octets[3]!];
}

export function classifyIpv4Octets([a, b, c]: [number, number, number, number]): LibTvHostCategory {
  if (a === 0) return "forbidden"; // 0.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return "forbidden"; // 100.64.0.0/10 CGNAT + 100.100.100.200 metadata
  if (a === 169 && b === 254) return "forbidden"; // 169.254.0.0/16 link-local + 169.254.169.254 metadata
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return "forbidden"; // 192.0.0.0/24, 192.0.2.0/24
  if (a === 198 && (b === 18 || b === 19)) return "forbidden"; // 198.18.0.0/15
  if (a === 198 && b === 51 && c === 100) return "forbidden"; // 198.51.100.0/24
  if (a === 203 && b === 0 && c === 113) return "forbidden"; // 203.0.113.0/24
  if (a >= 224) return "forbidden"; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved
  if (a === 127) return "loopback"; // 127.0.0.0/8 loopback
  if (a === 10) return "lan"; // 10.0.0.0/8 private
  if (a === 172 && b >= 16 && b <= 31) return "lan"; // 172.16.0.0/12 private
  if (a === 192 && b === 168) return "lan"; // 192.168.0.0/16 private
  return "public";
}

function parseIpv6Half(part: string): { groups: number[]; hadIpv4: boolean } | null {
  if (part === "") return { groups: [], hadIpv4: false };
  const pieces = part.split(":");
  const groups: number[] = [];
  let hadIpv4 = false;
  for (let index = 0; index < pieces.length; index += 1) {
    const piece = pieces[index]!;
    if (piece.includes(".")) {
      if (index !== pieces.length - 1) return null;
      const octets = parseIpv4Octets(piece);
      if (octets === null) return null;
      groups.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]);
      hadIpv4 = true;
    } else {
      if (!/^[0-9a-f]{1,4}$/iu.test(piece)) return null;
      groups.push(Number.parseInt(piece, 16));
    }
  }
  return { groups, hadIpv4 };
}

function parseIpv6Groups(rawInner: string): number[] | null {
  if (rawInner.includes("%")) return null;
  const halves = rawInner.split("::");
  if (halves.length > 2) return null;
  if (halves.length === 1) {
    const full = parseIpv6Half(halves[0]!);
    if (full === null || full.groups.length !== 8) return null;
    return full.groups;
  }
  const left = parseIpv6Half(halves[0]!);
  const right = parseIpv6Half(halves[1]!);
  if (left === null || right === null || left.hadIpv4) return null;
  const missing = 8 - (left.groups.length + right.groups.length);
  if (missing < 1) return null;
  return [...left.groups, ...Array<number>(missing).fill(0), ...right.groups];
}

function classifyIpv6(inner: string): LibTvHostCategory {
  const groups = parseIpv6Groups(inner);
  if (groups === null) return "forbidden";
  if (groups.every((group) => group === 0)) return "forbidden"; // :: / ::0
  if (groups.slice(0, 7).every((group) => group === 0) && groups[7] === 1) return "loopback"; // ::1

  const isIpv4Mapped = groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff;
  const isIpv4Compatible =
    groups.slice(0, 6).every((group) => group === 0) && (groups[6] !== 0 || groups[7]! > 1);
  if (isIpv4Mapped || isIpv4Compatible) {
    const octets: [number, number, number, number] = [
      (groups[6]! >> 8) & 0xff,
      groups[6]! & 0xff,
      (groups[7]! >> 8) & 0xff,
      groups[7]! & 0xff
    ];
    // Never treat IPv4-mapped/compatible loopback as canonical loopback opt-in;
    // only public IPv4 targets remain "public", everything else is "forbidden".
    return classifyIpv4Octets(octets) === "public" ? "public" : "forbidden";
  }

  const isNat64WellKnown =
    groups[0] === 0x0064 && groups[1] === 0xff9b && groups.slice(2, 6).every((group) => group === 0);
  if (isNat64WellKnown) return "forbidden"; // 64:ff9b::/96 NAT64
  const isNat64LocalUse = groups[0] === 0x0064 && groups[1] === 0xff9b && groups[2] === 0x0001;
  if (isNat64LocalUse) return "forbidden"; // 64:ff9b:1::/48 NAT64 local-use
  const isIpv4Translated =
    groups.slice(0, 4).every((group) => group === 0) && groups[4] === 0xffff && groups[5] === 0;
  if (isIpv4Translated) return "forbidden"; // ::ffff:0:0:0/96 IPv4-translated
  const isTeredo = groups[0] === 0x2001 && groups[1] === 0x0000;
  if (isTeredo) return "forbidden"; // 2001:0000::/32 Teredo
  if (groups[0] === 0x2002) return "forbidden"; // 2002::/16 6to4
  if (groups[0] === 0x0100 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0) {
    return "forbidden"; // 100::/64 discard-only
  }
  if ((groups[0]! & 0xffc0) === 0xfe80) return "forbidden"; // fe80::/10 link-local
  if ((groups[0]! & 0xffc0) === 0xfec0) return "forbidden"; // fec0::/10 deprecated site-local
  if ((groups[0]! & 0xff00) === 0xff00) return "forbidden"; // ff00::/8 multicast
  if ((groups[0]! & 0xfe00) === 0xfc00) return "lan"; // fc00::/7 ULA (incl. fd00:ec2::254)
  return "public";
}

export function classifyLibTvHost(rawHostname: string): LibTvHostCategory {
  const host = rawHostname.trim().toLowerCase().replace(/\.$/u, "");
  if (host.length === 0) return "forbidden";
  if (host.startsWith("[") && host.endsWith("]")) {
    return classifyIpv6(host.slice(1, -1));
  }
  if (host.includes(":")) {
    return classifyIpv6(host);
  }
  if (host === "localhost" || host.endsWith(".localhost")) {
    return "loopback";
  }
  if (
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host === "metadata"
  ) {
    return "forbidden";
  }
  const octets = parseIpv4Octets(host);
  if (octets !== null) {
    return classifyIpv4Octets(octets);
  }
  return "public";
}

export function isBlockedDownloadHost(rawHostname: string): boolean {
  return classifyLibTvHost(rawHostname) !== "public";
}

export function isInsecureLocalHttpEnvEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = env.LIBTV_ALLOW_INSECURE_LOCAL_HTTP?.trim().toLowerCase();
  return value === "1" || value === "true";
}

export interface ValidatedLibTvBaseUrl {
  url: URL;
  normalized: string;
  baseWithTrailingSlash: string;
  basePathPrefix: string;
  category: "public" | "loopback";
}

export interface ValidateLibTvBaseUrlOptions {
  allowInsecureLocalHttp?: boolean;
  label?: string;
}

/**
 * 校验 LibTV API 服务基址：
 * - 拒绝空值、控制字符、非法格式、内嵌账号密码、查询串与片段；
 * - 恒拒绝私有局域网、CGNAT、链路本地、云元数据及保留地址（无论 http 或 https）；
 * - 公网域名强制 https://；
 * - 仅在显式开启 allowInsecureLocalHttp（或环境变量 LIBTV_ALLOW_INSECURE_LOCAL_HTTP=1|true）时，
 *   允许访问本机回环地址（127.0.0.0/8、localhost、[::1]）；
 * - 保留并规范化基址中的子路径前缀（如 https://proxy.example.com/libtv）。
 */
export function validateLibTvBaseUrl(
  rawUrl: string,
  options: ValidateLibTvBaseUrlOptions = {}
): ValidatedLibTvBaseUrl {
  const label = options.label ?? "LibTV API 地址";
  if (typeof rawUrl !== "string" || rawUrl.trim().length === 0) {
    throw new CliUserError(`${label}不能为空。`, undefined, "invalid-libtv-base-url");
  }
  if (CONTROL_CHAR_PATTERN.test(rawUrl)) {
    throw new CliUserError(`${label}包含非法控制字符，已拒绝。`, undefined, "invalid-libtv-base-url");
  }
  const trimmed = rawUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new CliUserError(`${label}格式无效：${trimmed}`, undefined, "invalid-libtv-base-url");
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new CliUserError(`${label}仅支持 https://（本机调试开启开关时支持回环 http://）：${parsed.protocol}`, undefined, "invalid-libtv-base-url");
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new CliUserError(`${label}禁止包含内嵌账号或密码。`, undefined, "invalid-libtv-base-url");
  }
  if (parsed.search !== "" || parsed.hash !== "") {
    throw new CliUserError(`${label}不能包含查询参数或片段（? / #）。`, undefined, "invalid-libtv-base-url");
  }

  const category = classifyLibTvHost(parsed.hostname);
  if (category === "forbidden" || category === "lan") {
    throw new CliUserError(
      `${label}指向受保护的内网、私有网段或云元数据主机，已拒绝：${parsed.hostname}`,
      undefined,
      "forbidden-libtv-host"
    );
  }
  if (category === "loopback") {
    if (options.allowInsecureLocalHttp !== true) {
      throw new CliUserError(
        `${label}指向本机回环地址（${parsed.hostname}），默认已拒绝；仅限本机测试时可通过设置 LIBTV_ALLOW_INSECURE_LOCAL_HTTP=1 或传入 allowInsecureLocalHttp: true 显式开启。`,
        undefined,
        "insecure-local-http-not-allowed"
      );
    }
  } else if (parsed.protocol !== "https:") {
    throw new CliUserError(
      `${label}必须使用 https:// 加密协议以防 token 明文泄露，已拒绝：${parsed.protocol}//${parsed.host}`,
      undefined,
      "https-required"
    );
  }

  const trimmedPath = parsed.pathname.replace(/\/+$/u, "");
  const normalized = `${parsed.origin}${trimmedPath}`;
  const baseWithTrailingSlash = `${parsed.origin}${trimmedPath}/`;
  const basePathPrefix = trimmedPath === "" ? "/" : `${trimmedPath}/`;

  return {
    url: new URL(normalized),
    normalized,
    baseWithTrailingSlash,
    basePathPrefix,
    category
  };
}
