import { record } from "../../models";
import { createHash } from "node:crypto";

const cutoff = 80;
const maxAgeSeconds = 75;

export type CageAllowance = "available" | "reserved" | "unknown";

export interface CageAccount {
  /** Cage roster identity used to refresh and monitor this exact account. */
  id: string;
  /** Guest login profile; managed profiles use 24 hex characters, default uses its literal name. */
  profileId: string;
  /** Hash of the confirmed Claude email/organization; pins live usage checks without passing personal details as arguments. */
  identity: string | undefined;
  /** Whether Cage obtained actual usage readings for this account. */
  usageStatus: unknown;
  /** Untrusted usage windows, validated separately before use. */
  quota: unknown;
}

/** Select the unique ready account, or retain a previously selected identity; invalid/ambiguous replies return undefined. */
export function cageAccount(reply: unknown, accountId?: string): CageAccount | undefined {
  const message = record(reply);
  const data = record(message?.["data"]);
  const accounts = data?.["accounts"];
  if (message?.["status"] !== "completed" || !Array.isArray(accounts)) { return undefined; }
  const ready: CageAccount[] = [];
  for (const item of accounts.map(record)) {
    if (item?.["enabled"] !== true || item["status"] !== "ready") { continue; }
    const id = item["id"];
    const managedProfile = item["profile_id"];
    const profileId = item["source"] === "managed" && typeof managedProfile === "string" && /^[0-9a-f]{24}$/.test(managedProfile) ? managedProfile
      : item["source"] === "default" && data?.["detection_status"] === "ready" ? "default" : undefined;
    if (typeof id !== "string" || !/^[0-9a-f]{24}$/.test(id) || typeof profileId !== "string" ||
        !(profileId === "default" || /^[0-9a-f]{24}$/.test(profileId))) { continue; }
    const email = item["email"], organization = item["organization"];
    const identity = typeof email === "string" && email.trim() && typeof organization === "string"
      ? createHash("sha256").update(email.trim().toLowerCase() + "\n" + organization.trim()).digest("hex") : undefined;
    if (!accountId || accountId === id) { ready.push({ id, profileId, identity, usageStatus: item["usage_status"], quota: item["quota"] }); }
  }
  return ready.length === 1 ? ready[0] : undefined;
}

export function cageAllowance(reply: unknown, now = Date.now() / 1000, accountId?: string): CageAllowance {
  return cageAccountAllowance(cageAccount(reply, accountId), now);
}

/** Validate both windows for an already pinned account; inputs are the account and current seconds; returns its allowance, without throwing. */
export function cageAccountAllowance(account: CageAccount | undefined, now = Date.now() / 1000): CageAllowance {
  if (account?.usageStatus !== "reported") { return "unknown"; }
  const quota = record(account.quota);
  const usage: number[] = [];
  for (const label of ["five_hour", "seven_day"]) {
    const window = record(quota?.[label]);
    const used = window?.["used_percentage"];
    const observed = window?.["observed_at"] ?? quota?.["observed_at"];
    const expires = window?.["resets_at"];
    if (typeof used !== "number" || used < 0 || used > 100 || !Number.isFinite(used) ||
        typeof observed !== "number" || !Number.isFinite(observed) || now - observed > maxAgeSeconds || observed > now + 5 ||
        typeof expires !== "number" || !Number.isFinite(expires) || (expires <= now && !(used === 0 && expires === 0))) { return "unknown"; }
    usage.push(used);
  }
  return usage.some(used => used >= cutoff) ? "reserved" : "available";
}

export function cageStreamReachedReserve(value: unknown): boolean {
  const event = record(value);
  if (event?.["type"] !== "rate_limit_event" && event?.["type"] !== "rate_limit_info") { return false; }
  const info = record(event["rate_limit_info"]);
  const utilization = info?.["utilization"];
  const interval = info?.["rateLimitType"];
  return typeof utilization === "number" && utilization >= cutoff / 100 && typeof interval === "string" && /^(five_hour|seven_day)(?:_|$)/.test(interval);
}
