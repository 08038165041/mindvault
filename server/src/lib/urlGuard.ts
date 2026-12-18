import { lookup as dnsLookup } from "node:dns/promises";
import { isIPv4, isIPv6 } from "node:net";

export type UrlGuardErrorCode =
  | "INVALID_URL"
  | "UNSUPPORTED_PROTOCOL"
  | "CREDENTIALS_NOT_ALLOWED"
  | "BLOCKED_HOSTNAME"
  | "PRIVATE_IP_BLOCKED"
  | "DNS_RESOLUTION_FAILED";

export class UrlGuardError extends Error {
  readonly code: UrlGuardErrorCode;

  constructor(code: UrlGuardErrorCode, message: string) {
    super(message);
    this.name = "UrlGuardError";
    this.code = code;
  }
}

export interface DnsAddressRecord {
  address: string;
  family: number;
}

export type DnsLookupFn = (hostname: string) => Promise<DnsAddressRecord[]>;

const defaultDnsLookup: DnsLookupFn = async (hostname: string) => {
  const results = await dnsLookup(hostname, { all: true, verbatim: true });
  return results.map((r) => ({ address: r.address, family: r.family }));
};

const BLOCKED_HOSTNAMES = new Set([
  "localhost",
  "localhost.localdomain",
  "ip6-localhost",
  "ip6-loopback",
  "metadata.google.internal",
  "metadata",
  "0.0.0.0",
]);

const BLOCKED_HOST_SUFFIXES = [".localhost", ".local", ".internal", ".arpa"];

function parseIpv4(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d+$/.test(part)) return null;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    value = (value << 8) | n;
  }
  return value >>> 0;
}

function inIpv4Cidr(ipNum: number, base: string, prefix: number): boolean {
  const baseNum = parseIpv4(base);
  if (baseNum === null) return false;
  if (prefix === 0) return true;
  const mask = (~0 << (32 - prefix)) >>> 0;
  return (ipNum & mask) === (baseNum & mask);
}

const BLOCKED_IPV4_CIDRS: Array<[string, number]> = [
  ["0.0.0.0", 8], // "This" network (RFC 1122)
  ["10.0.0.0", 8], // RFC 1918 private
  ["100.64.0.0", 10], // CGNAT (RFC 6598)
  ["127.0.0.0", 8], // Loopback
  ["169.254.0.0", 16], // Link-local & cloud metadata (169.254.169.254)
  ["172.16.0.0", 12], // RFC 1918 private
  ["192.0.0.0", 24], // IETF protocol assignments
  ["192.0.2.0", 24], // TEST-NET-1
  ["192.168.0.0", 16], // RFC 1918 private
  ["198.18.0.0", 15], // Benchmarking
  ["198.51.100.0", 24], // TEST-NET-2
  ["203.0.113.0", 24], // TEST-NET-3
  ["224.0.0.0", 4], // Multicast
  ["240.0.0.0", 4], // Reserved / Broadcast
];

function parseIpv6(ip: string): bigint | null {
  let normalized = ip.toLowerCase().split("%")[0] ?? ip.toLowerCase();
  const lastColon = normalized.lastIndexOf(":");
  if (lastColon !== -1 && normalized.slice(lastColon + 1).includes(".")) {
    const v4 = parseIpv4(normalized.slice(lastColon + 1));
    if (v4 === null) return null;
    const hi = ((v4 >>> 16) & 0xffff).toString(16);
    const lo = (v4 & 0xffff).toString(16);
    normalized = `${normalized.slice(0, lastColon)}:${hi}:${lo}`;
  }

  const halves = normalized.split("::");
  if (halves.length > 2) return null;

  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves[1] ? halves[1].split(":") : [];
  const missing = 8 - (left.length + right.length);
  if (halves.length === 1 && left.length !== 8) return null;
  if (halves.length === 2 && missing < 0) return null;

  const groups =
    halves.length === 2 ? [...left, ...Array<string>(missing).fill("0"), ...right] : left;
  if (groups.length !== 8) return null;

  let value = 0n;
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    value = (value << 16n) | BigInt(parseInt(g, 16));
  }
  return value;
}

function inIpv6Cidr(ipNum: bigint, base: string, prefix: number): boolean {
  const baseNum = parseIpv6(base);
  if (baseNum === null) return false;
  if (prefix === 0) return true;
  const shift = BigInt(128 - prefix);
  return ipNum >> shift === baseNum >> shift;
}

const BLOCKED_IPV6_CIDRS: Array<[string, number]> = [
  ["::", 128], // Unspecified
  ["::1", 128], // Loopback
  ["100::", 64], // Discard-Only
  ["64:ff9b::", 96], // NAT64
  ["2001:db8::", 32], // Documentation
  ["fc00::", 7], // Unique local (ULA)
  ["fe80::", 10], // Link-local
  ["ff00::", 8], // Multicast
];

/**
 * Returns true if an IPv4 or IPv6 address belongs to a private, loopback,
 * link-local, metadata, multicast, or otherwise non-publicly-routable range.
 */
export function isPrivateOrReservedIp(rawIp: string): boolean {
  const ip =
    rawIp
      .trim()
      .replace(/^\[|\]$/g, "")
      .split("%")[0] ?? "";

  if (isIPv4(ip)) {
    const num = parseIpv4(ip);
    if (num === null) return true;
    return BLOCKED_IPV4_CIDRS.some(([base, prefix]) => inIpv4Cidr(num, base, prefix));
  }

  if (isIPv6(ip)) {
    const num = parseIpv6(ip);
    if (num === null) return true;

    // Check IPv4-mapped IPv6 (::ffff:0:0/96) against IPv4 blocklist
    if (inIpv6Cidr(num, "::ffff:0:0", 96)) {
      const v4Num = Number(num & 0xffffffffn) >>> 0;
      return BLOCKED_IPV4_CIDRS.some(([base, prefix]) => inIpv4Cidr(v4Num, base, prefix));
    }

    return BLOCKED_IPV6_CIDRS.some(([base, prefix]) => inIpv6Cidr(num, base, prefix));
  }

  // Unparseable IP is treated as unsafe.
  return true;
}

export interface AssertSafeUrlOptions {
  /** Custom DNS resolver (primarily for deterministic unit testing). */
  lookup?: DnsLookupFn;
  /** Allow plain http:// URLs (defaults to false — HTTPS required). */
  allowHttp?: boolean;
}

/**
 * Validate a webhook target URL against SSRF vectors:
 * - Enforces HTTPS (unless `allowHttp` is explicitly enabled)
 * - Rejects embedded credentials (`user:pass@host`)
 * - Blocks localhost, internal domains, and IP literals in private/reserved ranges
 * - Resolves DNS and rejects if any returned A/AAAA record is private/reserved
 */
export async function assertSafeWebhookUrl(
  rawUrl: string,
  options: AssertSafeUrlOptions = {},
): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new UrlGuardError("INVALID_URL", "Webhook URL must be a valid URL");
  }

  const allowedProtocols = options.allowHttp ? new Set(["https:", "http:"]) : new Set(["https:"]);
  if (!allowedProtocols.has(parsed.protocol)) {
    throw new UrlGuardError(
      "UNSUPPORTED_PROTOCOL",
      options.allowHttp
        ? "Webhook URL must use http or https protocol"
        : "Webhook URL must use https protocol",
    );
  }

  if (parsed.username || parsed.password) {
    throw new UrlGuardError("CREDENTIALS_NOT_ALLOWED", "Webhook URL must not contain credentials");
  }

  const rawHost = parsed.hostname.toLowerCase().replace(/\.$/, "");
  const unwrappedHost = rawHost.replace(/^\[|\]$/g, "");

  if (
    !unwrappedHost ||
    BLOCKED_HOSTNAMES.has(unwrappedHost) ||
    BLOCKED_HOST_SUFFIXES.some((suffix) => unwrappedHost.endsWith(suffix))
  ) {
    throw new UrlGuardError(
      "BLOCKED_HOSTNAME",
      `Webhook hostname "${unwrappedHost}" is not allowed`,
    );
  }

  // Direct IP literal check
  if (isIPv4(unwrappedHost) || isIPv6(unwrappedHost)) {
    if (isPrivateOrReservedIp(unwrappedHost)) {
      throw new UrlGuardError(
        "PRIVATE_IP_BLOCKED",
        `Webhook target IP "${unwrappedHost}" is in a private or reserved range`,
      );
    }
    return parsed;
  }

  // Resolve DNS and inspect every returned record to prevent dual-stack / rebinding bypasses
  const resolveFn = options.lookup ?? defaultDnsLookup;
  let records: DnsAddressRecord[];
  try {
    records = await resolveFn(unwrappedHost);
  } catch {
    throw new UrlGuardError(
      "DNS_RESOLUTION_FAILED",
      `Failed to resolve webhook hostname "${unwrappedHost}"`,
    );
  }

  if (!records || records.length === 0) {
    throw new UrlGuardError(
      "DNS_RESOLUTION_FAILED",
      `Webhook hostname "${unwrappedHost}" did not resolve to any IP address`,
    );
  }

  for (const record of records) {
    if (isPrivateOrReservedIp(record.address)) {
      throw new UrlGuardError(
        "PRIVATE_IP_BLOCKED",
        `Webhook hostname "${unwrappedHost}" resolved to private or reserved IP "${record.address}"`,
      );
    }
  }

  return parsed;
}
