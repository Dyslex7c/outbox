import dns from "node:dns/promises";
import net from "node:net";

export class SsrfBlockedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SsrfBlockedError";
  }
}

export interface LookupAddress {
  address: string;
  family: number;
}

export type LookupFn = (
  hostname: string,
  options: { all: true; verbatim: true },
) => Promise<LookupAddress[]>;

function isBlockedIpv4(ip: string): boolean {
  const parts = ip.split(".").map((n) => Number.parseInt(n, 10));
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b, c] = parts;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8 (RFC1918)
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
  if (a === 127) return true; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local / cloud metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 (RFC1918)
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24
  if (a === 192 && b === 0 && c === 2) return true; // TEST-NET-1
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 (RFC1918)
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking
  if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
  if (a >= 224) return true; // multicast + reserved
  return false;
}

function expandIpv6(ip: string): number[] | null {
  const withoutZone = ip.split("%")[0].toLowerCase();
  // Convert trailing dotted IPv4 (e.g. ::ffff:127.0.0.1) to two hex hextets
  let normalized = withoutZone;
  const lastColon = normalized.lastIndexOf(":");
  if (lastColon !== -1 && normalized.slice(lastColon + 1).includes(".")) {
    const v4 = normalized.slice(lastColon + 1).split(".").map((n) => Number.parseInt(n, 10));
    if (v4.length !== 4 || v4.some((n) => Number.isNaN(n) || n < 0 || n > 255)) {
      return null;
    }
    const hi = ((v4[0] << 8) | v4[1]).toString(16);
    const lo = ((v4[2] << 8) | v4[3]).toString(16);
    normalized = `${normalized.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const halves = normalized.split("::");
  if (halves.length > 2) return null;

  const left = halves[0] ? halves[0].split(":").filter(Boolean) : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":").filter(Boolean) : [];
  const missing = halves.length === 2 ? 8 - left.length - right.length : 0;
  if (missing < 0 || (halves.length === 1 && left.length !== 8)) return null;

  const full = [...left, ...Array<string>(missing).fill("0"), ...right];
  if (full.length !== 8) return null;
  const hextets = full.map((h) => Number.parseInt(h, 16));
  if (hextets.some((n) => Number.isNaN(n) || n < 0 || n > 0xffff)) return null;
  return hextets;
}

function isBlockedIpv6(ip: string): boolean {
  const h = expandIpv6(ip);
  if (!h) return true;

  // :: unspecified or ::1 loopback
  const firstSevenZero = h.slice(0, 7).every((x) => x === 0);
  if (firstSevenZero && (h[7] === 0 || h[7] === 1)) return true;

  // IPv4-mapped (::ffff:0:0/96) or IPv4-compatible (::/96)
  const mappedV4 =
    h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && (h[5] === 0xffff || h[5] === 0);
  if (mappedV4) {
    const v4 = `${(h[6] >> 8) & 0xff}.${h[6] & 0xff}.${(h[7] >> 8) & 0xff}.${h[7] & 0xff}`;
    return isBlockedIpv4(v4);
  }

  // NAT64 well-known/local-use (64:ff9b::/96, 64:ff9b:1::/48)
  if (h[0] === 0x0064 && h[1] === 0xff9b) return true;
  // 6to4 (2002::/16) can embed private IPv4 addresses
  if (h[0] === 0x2002) return true;
  // Documentation prefix (2001:db8::/32)
  if (h[0] === 0x2001 && h[1] === 0x0db8) return true;
  // Unique local fc00::/7
  if ((h[0] & 0xfe00) === 0xfc00) return true;
  // Link-local fe80::/10
  if ((h[0] & 0xffc0) === 0xfe80) return true;
  // Multicast ff00::/8
  if ((h[0] & 0xff00) === 0xff00) return true;

  return false;
}

export function isBlockedIp(ip: string): boolean {
  const clean = ip.replace(/^\[|\]$/g, "").split("%")[0];
  const family = net.isIP(clean);
  if (family === 4) return isBlockedIpv4(clean);
  if (family === 6) return isBlockedIpv6(clean);
  return true;
}

function getSimBaseUrl(): string {
  const raw =
    process.env.INTERNAL_SIM_BASE_URL ||
    process.env.APP_BASE_URL ||
    "http://localhost:3000";
  return raw.replace(/\/+$/, "");
}

export function resolveOutboundUrl(endpoint: {
  id: string;
  url: string;
  is_simulated: boolean;
}): string {
  if (endpoint.is_simulated) {
    return `${getSimBaseUrl()}/sim/receiver/${endpoint.id}`;
  }
  return endpoint.url;
}

export function resolveProbeUrl(endpoint: {
  id: string;
  url: string;
  probe_url: string | null;
  is_simulated: boolean;
}): string {
  if (endpoint.is_simulated) {
    return `${getSimBaseUrl()}/sim/receiver/${endpoint.id}`;
  }
  return endpoint.probe_url || endpoint.url;
}

export async function assertSafeOutboundUrl(
  rawUrl: string,
  options: {
    isSimulated?: boolean;
    endpointId?: string;
    allowedSimBaseUrl?: string;
    allowPrivateHosts?: boolean;
    lookupFn?: LookupFn;
  } = {},
): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new SsrfBlockedError(`Invalid URL: ${rawUrl}`);
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new SsrfBlockedError(`Disallowed URL scheme: ${parsed.protocol}`);
  }
  if (parsed.username || parsed.password) {
    throw new SsrfBlockedError("URLs with embedded credentials are not allowed");
  }

  // Strictly scoped allowance for built-in simulator receivers only.
  if (options.isSimulated && options.endpointId) {
    const simBase = new URL(options.allowedSimBaseUrl ?? getSimBaseUrl());
    const expectedPath = `/sim/receiver/${options.endpointId}`;
    if (
      parsed.origin === simBase.origin &&
      parsed.pathname === expectedPath &&
      !parsed.search &&
      !parsed.hash
    ) {
      return parsed;
    }
    throw new SsrfBlockedError(
      "Simulated endpoint URL must point to its own /sim/receiver/<endpointId> route",
    );
  }

  if (options.allowPrivateHosts) {
    return parsed;
  }

  const host = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (
    !host ||
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal")
  ) {
    throw new SsrfBlockedError(`Disallowed internal hostname: ${host}`);
  }

  if (net.isIP(host) !== 0) {
    if (isBlockedIp(host)) {
      throw new SsrfBlockedError(`Blocked private/reserved IP address: ${host}`);
    }
    return parsed;
  }

  const lookupFn = options.lookupFn ?? dns.lookup;
  let addresses: LookupAddress[];
  try {
    const resolved = await lookupFn(host, { all: true, verbatim: true });
    addresses = Array.isArray(resolved) ? resolved : [resolved];
  } catch (err) {
    throw new SsrfBlockedError(
      `Failed to resolve hostname ${host}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (!addresses || addresses.length === 0) {
    throw new SsrfBlockedError(`Hostname resolved to no addresses: ${host}`);
  }
  for (const addr of addresses) {
    if (isBlockedIp(addr.address)) {
      throw new SsrfBlockedError(
        `Hostname ${host} resolves to blocked IP ${addr.address}`,
      );
    }
  }

  return parsed;
}
