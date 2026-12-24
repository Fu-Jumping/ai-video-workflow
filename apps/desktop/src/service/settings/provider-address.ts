// 供应商 API 地址的唯一规则来源：设置保存、启用判定、模型目录、测试连接与聊天运行时共用。
// 旧盘数据可能存有更宽的地址（历史版本或手改），读盘时用 isHttpProviderUrl 宽松保留，
// 是否可用于保存/测试/聊天一律按 validateProviderAddress 执行主机、端口与传输安全策略。

import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

export type ProviderHostCategory = "loopback" | "lan" | "public" | "forbidden";

export type ProviderAddressRejectionCode =
  | "invalid-base-url"
  | "forbidden-host"
  | "forbidden-local-port"
  | "insecure-lan-confirmation-required"
  | "https-required";

export type ProviderAddressValidation =
  | { ok: true; url: URL; category: Exclude<ProviderHostCategory, "forbidden"> }
  | { ok: false; code: ProviderAddressRejectionCode; message: string };

export interface ValidateProviderAddressOptions {
  allowInsecureLan?: boolean;
  forbiddenPorts?: ReadonlySet<number>;
  /** 默认 true：要求不含 ?query 与 #hash（baseUrl 保存与解析阶段使用）。 */
  requireNoQueryOrHash?: boolean;
}

export function isHttpProviderUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

/** 聊天可用基础地址：http(s)，且不能带内嵌账号密码、查询参数或片段。 */
export function isSupportedProviderBaseUrl(value: string): boolean {
  if (!isHttpProviderUrl(value)) return false;
  const parsed = new URL(value);
  return parsed.username === "" && parsed.password === "" && parsed.search === "" && parsed.hash === "";
}

function parseIpv4Octets(host: string): [number, number, number, number] | null {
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

function classifyIpv4Octets([a, b, _c, _d]: [number, number, number, number]): ProviderHostCategory {
  if (a === 0) return "forbidden"; // 0.0.0.0/8
  if (a === 169 && b === 254) return "forbidden"; // 链路本地 & 云元数据 169.254.169.254
  if (a === 100 && b >= 64 && b <= 127) return "forbidden"; // CGNAT 100.64.0.0/10（含阿里云元数据 100.100.100.200）
  if (a >= 224) return "forbidden"; // 组播 224.0.0.0/4 与保留/广播段 240.0.0.0/4
  if (a === 127) return "loopback"; // 127.0.0.0/8
  if (a === 10) return "lan"; // 10.0.0.0/8
  if (a === 172 && b >= 16 && b <= 31) return "lan"; // 172.16.0.0/12
  if (a === 192 && b === 168) return "lan"; // 192.168.0.0/16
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

function classifyIpv6(inner: string): ProviderHostCategory {
  const groups = parseIpv6Groups(inner);
  if (groups === null) return "forbidden";
  const allZero = groups.every((group) => group === 0);
  if (allZero) return "forbidden"; // :: / ::0 未指定地址
  const isLoopback = groups.slice(0, 7).every((group) => group === 0) && groups[7] === 1;
  if (isLoopback) return "loopback"; // ::1

  // IPv4 映射 (::ffff:w.x.y.z)、IPv4 兼容 (::w.x.y.z)、IPv4 翻译 (::ffff:0:w.x.y.z) 与 NAT64 (64:ff9b::w.x.y.z)
  const isIpv4Mapped = groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff;
  const isIpv4Compatible = groups.slice(0, 6).every((group) => group === 0) && (groups[6] !== 0 || groups[7]! > 1);
  const isIpv4Translated = groups.slice(0, 4).every((group) => group === 0) && groups[4] === 0xffff && groups[5] === 0;
  const isNat64WellKnown =
    groups[0] === 0x0064
    && groups[1] === 0xff9b
    && groups[2] === 0
    && groups[3] === 0
    && groups[4] === 0
    && groups[5] === 0;
  if (isIpv4Mapped || isIpv4Compatible || isIpv4Translated || isNat64WellKnown) {
    const octets: [number, number, number, number] = [
      (groups[6]! >> 8) & 0xff,
      groups[6]! & 0xff,
      (groups[7]! >> 8) & 0xff,
      groups[7]! & 0xff,
    ];
    return classifyIpv4Octets(octets);
  }
  // 6to4 (2002::/16) 内嵌 IPv4 地址
  if (groups[0] === 0x2002) {
    const octets: [number, number, number, number] = [
      (groups[1]! >> 8) & 0xff,
      groups[1]! & 0xff,
      (groups[2]! >> 8) & 0xff,
      groups[2]! & 0xff,
    ];
    return classifyIpv4Octets(octets);
  }
  // 本地 NAT64 (64:ff9b:1::/48)
  if (groups[0] === 0x0064 && groups[1] === 0xff9b && groups[2] === 0x0001) {
    return "forbidden";
  }
  // 丢弃专用前缀 (100::/64)
  if (groups[0] === 0x0100 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0) {
    return "forbidden";
  }

  // 链路本地 fe80::/10
  if ((groups[0]! & 0xffc0) === 0xfe80) return "forbidden";
  // 弃用的站点本地地址 fec0::/10
  if ((groups[0]! & 0xffc0) === 0xfec0) return "forbidden";
  // Teredo 隧道地址 2001:0000::/32（内嵌经混淆的 IPv4 目标）
  if (groups[0] === 0x2001 && groups[1] === 0x0000) return "forbidden";
  // 组播 ff00::/8
  if ((groups[0]! & 0xff00) === 0xff00) return "forbidden";
  // AWS EC2 IPv6 元数据 fd00:ec2::254
  if (
    groups[0] === 0xfd00 &&
    groups[1] === 0x0ec2 &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    groups[5] === 0 &&
    groups[6] === 0 &&
    groups[7] === 0x0254
  ) {
    return "forbidden";
  }
  // ULA 私有网段 fc00::/7
  if ((groups[0]! & 0xfe00) === 0xfc00) return "lan";
  return "public";
}

export function classifyProviderHost(rawHostname: string): ProviderHostCategory {
  const host = rawHostname.trim().toLowerCase().replace(/\.$/u, "");
  if (host.length === 0) return "forbidden";
  if (host.startsWith("[") && host.endsWith("]")) {
    return classifyIpv6(host.slice(1, -1));
  }
  if (host === "localhost" || host.endsWith(".localhost")) {
    return "loopback";
  }
  if (host === "metadata.google.internal" || host === "metadata") {
    return "forbidden";
  }
  const octets = parseIpv4Octets(host);
  if (octets !== null) {
    return classifyIpv4Octets(octets);
  }
  return "public";
}

export function validateProviderAddress(
  value: string,
  options: ValidateProviderAddressOptions = {},
): ProviderAddressValidation {
  if (typeof value !== "string" || value.trim().length === 0) {
    return { ok: false, code: "invalid-base-url", message: "API 地址不能为空。" };
  }
  let parsed: URL;
  try {
    parsed = new URL(value.trim());
  } catch {
    return { ok: false, code: "invalid-base-url", message: "API 地址不是完整的 http:// 或 https:// 地址。" };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, code: "invalid-base-url", message: "API 地址只支持 http:// 或 https://。" };
  }
  const requireNoQueryOrHash = options.requireNoQueryOrHash ?? true;
  if (
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.hash !== "" ||
    (requireNoQueryOrHash && parsed.search !== "")
  ) {
    return {
      ok: false,
      code: "invalid-base-url",
      message: "API 地址必须是 http:// 或 https:// 开头的地址，且不能带查询参数、片段或内嵌账号密码",
    };
  }

  const category = classifyProviderHost(parsed.hostname);
  const effectivePort = parsed.port !== "" ? Number(parsed.port) : parsed.protocol === "https:" ? 443 : 80;
  if ((category === "loopback" || category === "forbidden") && options.forbiddenPorts?.has(effectivePort)) {
    return {
      ok: false,
      code: "forbidden-local-port",
      message: "不能将桌面本地服务或安全存储内部端口作为模型服务地址。",
    };
  }
  if (category === "forbidden") {
    return {
      ok: false,
      code: "forbidden-host",
      message: "该地址属于受保护的本地保留地址或云元数据地址，禁止访问。",
    };
  }
  if (category === "loopback") {
    return { ok: true, url: parsed, category };
  }
  if (category === "lan") {
    if (parsed.protocol === "https:" || options.allowInsecureLan === true) {
      return { ok: true, url: parsed, category };
    }
    return {
      ok: false,
      code: "insecure-lan-confirmation-required",
      message: "局域网地址使用明文 http:// 传输可能泄露 API Key，请改用 https:// 或显式确认允许不安全局域网连接。",
    };
  }
  if (parsed.protocol !== "https:") {
    return {
      ok: false,
      code: "https-required",
      message: "公网模型服务地址必须使用 https:// 加密连接，不支持明文 http://。",
    };
  }
  return { ok: true, url: parsed, category };
}

export interface AssertResolvedHostSafeOptions {
  allowLan?: boolean;
  allowLoopback?: boolean;
  lookupImpl?: (hostname: string) => Promise<Array<{ address: string; family: number }>>;
}

/**
 * 解析并校验域名经 DNS 解析后的实际 IP 是否落在受保护/内网地址段（防 DNS 重绑定 SSRF），
 * 返回已校验的地址记录供后续出站连接固定 IP（消除 TOCTOU 窗口）。
 * 对 localhost（且 allowLoopback=true）返回空数组，调用方如需建立连接应自行解析并固定回环记录。
 */
export async function resolveSafeHostRecords(
  rawUrlOrHostname: string,
  options: AssertResolvedHostSafeOptions = {},
): Promise<Array<{ address: string; family: number }>> {
  let hostname = rawUrlOrHostname.trim();
  if (hostname.includes("://")) {
    hostname = new URL(hostname).hostname;
  }
  const cleanHost = hostname.replace(/^\[|\]$/gu, "").replace(/\.$/u, "").toLowerCase();
  if (!cleanHost) {
    throw new Error("目标主机名为空，已拒绝访问。");
  }
  if (cleanHost === "localhost" || cleanHost.endsWith(".localhost")) {
    if (options.allowLoopback !== true) {
      throw new Error("目标地址属于本机回环地址，已拒绝访问。");
    }
    return [];
  }

  const directFamily = isIP(cleanHost);
  const records = directFamily !== 0
    ? [{ address: cleanHost, family: directFamily }]
    : await (options.lookupImpl
        ? options.lookupImpl(cleanHost)
        : lookup(cleanHost, { all: true, verbatim: true }));

  if (records.length === 0) {
    throw new Error("目标域名未解析出任何 IP 地址，已拒绝访问。");
  }

  for (const record of records) {
    const formatted = record.address.includes(":") ? `[${record.address}]` : record.address;
    const category = classifyProviderHost(formatted);
    if (category === "forbidden") {
      throw new Error("目标域名解析到了受保护保留地址、CGNAT、组播或云元数据地址，已拒绝访问。");
    }
    if (category === "loopback" && options.allowLoopback !== true) {
      throw new Error("目标域名解析到了本机回环地址（疑似 DNS 重绑定），已拒绝访问。");
    }
    if (category === "lan" && options.allowLan !== true) {
      throw new Error("目标域名解析到了私有局域网地址（疑似 DNS 重绑定），已拒绝访问。");
    }
  }
  return records.map((record) => ({ address: record.address, family: record.family }));
}

/**
 * 校验域名经 DNS 解析后的实际 IP 是否落在受保护/内网地址段（防 DNS 重绑定 SSRF）。
 */
export async function assertResolvedHostSafe(
  rawUrlOrHostname: string,
  options: AssertResolvedHostSafeOptions = {},
): Promise<void> {
  await resolveSafeHostRecords(rawUrlOrHostname, options);
}
