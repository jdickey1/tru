const HEXTET_PATTERN = /^[0-9a-f]{1,4}$/;
const IPV4_OCTET_PATTERN = /^\d{1,3}$/;
const CANONICAL_IPV6_64_PATTERN =
  /^[0-9a-f]{4}:[0-9a-f]{4}:[0-9a-f]{4}:[0-9a-f]{4}::\/64$/;

export const DEFAULT_MAX_RATE_LIMIT_ENTRIES = 10_000;
const CAPACITY_SWEEP_THROTTLE_MS = 1_000;

interface RateLimitEntry {
  count: number;
  resetTime: number;
}

const rateLimitMap = new Map<string, RateLimitEntry>();
let nextCapacitySweepAt = 0;
let nextCapacityLogAt = 0;

function parseIpv4Octets(input: string): number[] | null {
  const parts = input.split(".");
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!IPV4_OCTET_PATTERN.test(part)) return null;
    if (part.length > 1 && part.startsWith("0")) return null;
    const value = Number(part);
    if (!Number.isInteger(value) || value < 0 || value > 255) return null;
    octets.push(value);
  }
  return octets;
}

function parseIpv6Segment(segment: string, allowTrailingIpv4: boolean): number[] | null {
  if (segment === "") return [];
  const parts = segment.split(":");
  const out: number[] = [];
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!;
    if (allowTrailingIpv4 && i === parts.length - 1 && part.includes(".")) {
      const octets = parseIpv4Octets(part);
      if (!octets) return null;
      out.push((octets[0]! << 8) | octets[1]!, (octets[2]! << 8) | octets[3]!);
    } else {
      if (!HEXTET_PATTERN.test(part)) return null;
      out.push(parseInt(part, 16));
    }
  }
  return out;
}

function parseIpv6Hextets(input: string): number[] | null {
  const doubleColonParts = input.split("::");
  if (doubleColonParts.length > 2) return null;

  if (doubleColonParts.length === 1) {
    const hextets = parseIpv6Segment(doubleColonParts[0]!, true);
    return hextets && hextets.length === 8 ? hextets : null;
  }

  const left = parseIpv6Segment(doubleColonParts[0]!, false);
  const right = parseIpv6Segment(doubleColonParts[1]!, true);
  if (!left || !right) return null;

  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;

  return [...left, ...Array<number>(missing).fill(0), ...right];
}

function ipv4FromMappedHextets(hextets: number[]): string | null {
  const isIpv4Mapped =
    hextets[0] === 0 &&
    hextets[1] === 0 &&
    hextets[2] === 0 &&
    hextets[3] === 0 &&
    hextets[4] === 0 &&
    hextets[5] === 0xffff;
  if (!isIpv4Mapped) return null;
  return [
    hextets[6]! >> 8,
    hextets[6]! & 0xff,
    hextets[7]! >> 8,
    hextets[7]! & 0xff,
  ].join(".");
}

export function normalizeClientIp(raw: string | null | undefined): string {
  const trimmed = raw?.trim();
  if (!trimmed || trimmed.length > 128) return "unknown";

  const withoutZone = trimmed.split("%")[0]?.trim().toLowerCase() ?? "";
  if (!withoutZone) return "unknown";

  if (CANONICAL_IPV6_64_PATTERN.test(withoutZone)) {
    return withoutZone;
  }

  if (!withoutZone.includes(":")) {
    const octets = parseIpv4Octets(withoutZone);
    return octets ? octets.join(".") : "unknown";
  }

  const hextets = parseIpv6Hextets(withoutZone);
  if (!hextets) return "unknown";

  const mappedIpv4 = ipv4FromMappedHextets(hextets);
  if (mappedIpv4) return mappedIpv4;

  const prefix = hextets
    .slice(0, 4)
    .map((h) => h.toString(16).padStart(4, "0"))
    .join(":");
  return `${prefix}::/64`;
}

function sweepExpired(now: number): void {
  for (const [key, value] of rateLimitMap) {
    if (now > value.resetTime) rateLimitMap.delete(key);
  }
}

const cleanupTimer = setInterval(() => {
  sweepExpired(Date.now());
}, 60_000);
if (typeof cleanupTimer.unref === "function") {
  cleanupTimer.unref();
}

export function resetRateLimitStore(): void {
  rateLimitMap.clear();
  nextCapacitySweepAt = 0;
  nextCapacityLogAt = 0;
}

export function rateLimitStoreSize(): number {
  return rateLimitMap.size;
}

export function rateLimit(
  key: string,
  limit: number,
  windowMs: number,
  maxEntries: number = DEFAULT_MAX_RATE_LIMIT_ENTRIES
): { success: boolean; remaining: number } {
  const now = Date.now();
  const entry = rateLimitMap.get(key);

  if (entry && now <= entry.resetTime) {
    if (entry.count >= limit) {
      return { success: false, remaining: 0 };
    }
    entry.count++;
    return { success: true, remaining: limit - entry.count };
  }

  if (entry) {
    rateLimitMap.delete(key);
  }

  if (rateLimitMap.size >= maxEntries && now >= nextCapacitySweepAt) {
    sweepExpired(now);
    nextCapacitySweepAt = now + CAPACITY_SWEEP_THROTTLE_MS;
  }

  if (rateLimitMap.size >= maxEntries) {
    if (now >= nextCapacityLogAt) {
      nextCapacityLogAt = now + windowMs;
      console.error(
        JSON.stringify({
          event: "rate_limit_capacity_reached",
          size: rateLimitMap.size,
          max_entries: maxEntries,
        })
      );
    }
    return { success: false, remaining: 0 };
  }

  rateLimitMap.set(key, { count: 1, resetTime: now + windowMs });
  return { success: true, remaining: limit - 1 };
}

export function rateLimitByIP(
  request: Request,
  endpoint: string,
  limit: number = 10,
  windowMs: number = 60_000,
  maxEntries: number = DEFAULT_MAX_RATE_LIMIT_ENTRIES
): { success: boolean; remaining: number } {
  const ip = normalizeClientIp(request.headers.get("x-real-ip"));
  return rateLimit(`${endpoint}:${ip}`, limit, windowMs, maxEntries);
}
