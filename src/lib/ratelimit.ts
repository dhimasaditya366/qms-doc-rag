import { createHash } from "node:crypto";
import { db } from "./db";

export const PER_IP_PER_HOUR = Number(process.env.RATE_LIMIT_PER_HOUR || 10);
export const DAILY_CAP = Number(process.env.DAILY_CAP || 300);

/** Client IP as seen by Vercel's edge (first x-forwarded-for hop). */
export function clientIp(headers: Headers): string {
  return headers.get("x-forwarded-for")?.split(",")[0]?.trim() || headers.get("x-real-ip") || "unknown";
}

/** IPs are never stored raw: salted SHA-256, truncated. */
export function hashIp(ip: string): string {
  const salt = process.env.IP_HASH_SALT || "dev-salt";
  return createHash("sha256").update(`${salt}:${ip}`).digest("hex").slice(0, 24);
}

/**
 * Counts this IP's questions in the last hour and everyone's questions today
 * (UTC) from the request log itself, so there is no extra store to run.
 * Not atomic: a burst of parallel requests can overshoot by a few, which is
 * acceptable for a demo whose goal is to cap free-tier spend.
 */
export async function checkRateLimit(ipHash: string): Promise<
  { ok: true; remaining: number } | { ok: false; reason: "ip" | "daily"; retryAfterSec: number }
> {
  const { rows } = await db().query(
    `select
        count(*) filter (where ip_hash = $1 and created_at > now() - interval '1 hour') as ip_hour,
        count(*) filter (where created_at >= date_trunc('day', now() at time zone 'utc') at time zone 'utc') as day_total,
        min(created_at) filter (where ip_hash = $1 and created_at > now() - interval '1 hour') as ip_oldest
       from rag.request_logs
      where source = 'web' and created_at >= least(now() - interval '1 hour', date_trunc('day', now() at time zone 'utc') at time zone 'utc')`,
    [ipHash]
  );
  const ipHour = Number(rows[0].ip_hour);
  const dayTotal = Number(rows[0].day_total);
  if (dayTotal >= DAILY_CAP) {
    const now = new Date();
    const midnight = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
    return { ok: false, reason: "daily", retryAfterSec: Math.ceil((midnight - now.getTime()) / 1000) };
  }
  if (ipHour >= PER_IP_PER_HOUR) {
    const oldest = new Date(rows[0].ip_oldest).getTime();
    return { ok: false, reason: "ip", retryAfterSec: Math.max(1, Math.ceil((oldest + 3_600_000 - Date.now()) / 1000)) };
  }
  return { ok: true, remaining: PER_IP_PER_HOUR - ipHour - 1 };
}
