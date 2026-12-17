import { timingSafeEqual } from "node:crypto";
import { isIPv4, isIPv6 } from "node:net";
import { Router, type IRouter, type Request, type Response } from "express";
import { config } from "../config.js";
import { metricsRegistry } from "../lib/metrics.js";

const metricsRouter: IRouter = Router();

function ipv4ToBigInt(ip: string): bigint | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let value = 0n;
  for (const part of parts) {
    const num = Number(part);
    if (!Number.isInteger(num) || num < 0 || num > 255) return null;
    value = (value << 8n) | BigInt(num);
  }
  return value;
}

function ipv6ToBigInt(ip: string): bigint | null {
  let normalized = ip.toLowerCase();
  // Handle IPv4-embedded IPv6 suffix (e.g. ::ffff:127.0.0.1)
  const lastColon = normalized.lastIndexOf(":");
  if (lastColon !== -1 && normalized.slice(lastColon + 1).includes(".")) {
    const v4 = ipv4ToBigInt(normalized.slice(lastColon + 1));
    if (v4 === null) return null;
    const hi = Number((v4 >> 16n) & 0xffffn).toString(16);
    const lo = Number(v4 & 0xffffn).toString(16);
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
  for (const group of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
    value = (value << 16n) | BigInt(parseInt(group, 16));
  }
  return value;
}

function normalizeClientIp(rawIp: string | undefined): string {
  if (!rawIp) return "";
  const trimmed = rawIp.trim();
  // Strip IPv6 zone index (e.g. fe80::1%en0)
  const withoutZone = trimmed.split("%")[0] ?? trimmed;
  // Convert IPv4-mapped IPv6 addresses to pure IPv4 for consistent CIDR matching
  if (withoutZone.toLowerCase().startsWith("::ffff:")) {
    const maybeV4 = withoutZone.slice(7);
    if (isIPv4(maybeV4)) return maybeV4;
  }
  return withoutZone;
}

function matchSingleCidr(ip: string, cidr: string): boolean {
  const [networkRaw, prefixRaw] = cidr.trim().split("/");
  if (!networkRaw) return false;
  const network = normalizeClientIp(networkRaw);

  if (isIPv4(ip) && isIPv4(network)) {
    const prefix = prefixRaw === undefined ? 32 : Number(prefixRaw);
    if (!Number.isInteger(prefix) || prefix < 0 || prefix > 32) return false;
    const ipInt = ipv4ToBigInt(ip);
    const netInt = ipv4ToBigInt(network);
    if (ipInt === null || netInt === null) return false;
    if (prefix === 0) return true;
    const shift = BigInt(32 - prefix);
    return ipInt >> shift === netInt >> shift;
  }

  if (isIPv6(ip) && isIPv6(network)) {
    const prefix = prefixRaw === undefined ? 128 : Number(prefixRaw);
    if (!Number.isInteger(prefix) || prefix < 0 || prefix > 128) return false;
    const ipInt = ipv6ToBigInt(ip);
    const netInt = ipv6ToBigInt(network);
    if (ipInt === null || netInt === null) return false;
    if (prefix === 0) return true;
    const shift = BigInt(128 - prefix);
    return ipInt >> shift === netInt >> shift;
  }

  return false;
}

/**
 * Returns true if `rawIp` matches any CIDR in a comma-separated list.
 */
export function isIpAllowedByCidrs(
  rawIp: string | undefined,
  cidrsRaw: string | undefined,
): boolean {
  if (!cidrsRaw) return false;
  const ip = normalizeClientIp(rawIp);
  if (!ip) return false;

  const cidrs = cidrsRaw
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);

  return cidrs.some((cidr) => matchSingleCidr(ip, cidr));
}

function safeTokenEquals(provided: string | undefined, expected: string): boolean {
  if (!provided) return false;
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function extractBearerOrQueryToken(req: Request): string | undefined {
  const authHeader = req.headers.authorization;
  if (typeof authHeader === "string") {
    const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
    if (match?.[1]) return match[1].trim();
  }
  const queryToken = req.query["token"];
  if (typeof queryToken === "string" && queryToken.length > 0) {
    return queryToken;
  }
  return undefined;
}

/**
 * Evaluate `/metrics` access policy:
 * - If neither `METRICS_TOKEN` nor `METRICS_ALLOWED_CIDRS` is configured, allow scraping.
 * - If `METRICS_TOKEN` is set, allow requests supplying a matching Bearer token (or `?token=`)
 *   OR originating from an explicitly allowed internal CIDR (`METRICS_ALLOWED_CIDRS`).
 * - If only `METRICS_ALLOWED_CIDRS` is set, allow only matching client IPs.
 */
export function isMetricsRequestAuthorized(
  req: Request,
  opts: { token?: string; allowedCidrs?: string } = {
    token: config.METRICS_TOKEN,
    allowedCidrs: config.METRICS_ALLOWED_CIDRS,
  },
): boolean {
  const hasToken = Boolean(opts.token && opts.token.length > 0);
  const hasCidrs = Boolean(opts.allowedCidrs && opts.allowedCidrs.trim().length > 0);

  if (!hasToken && !hasCidrs) {
    return true;
  }

  if (hasToken) {
    const provided = extractBearerOrQueryToken(req);
    if (safeTokenEquals(provided, opts.token!)) {
      return true;
    }
  }

  if (hasCidrs) {
    const clientIp = req.ip ?? req.socket?.remoteAddress;
    if (isIpAllowedByCidrs(clientIp, opts.allowedCidrs)) {
      return true;
    }
  }

  return false;
}

metricsRouter.get("/metrics", async (req: Request, res: Response) => {
  if (!isMetricsRequestAuthorized(req)) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }

  const output = await metricsRegistry.metrics();
  res.set("Content-Type", metricsRegistry.contentType).send(output);
});

export default metricsRouter;
