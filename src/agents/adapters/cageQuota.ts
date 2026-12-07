import { record } from "../../models";

const cutoff = 80;
const maxAgeSeconds = 75;

export type CageAllowance = "available" | "reserved" | "unknown";

export function cageDefaultAccount(reply: unknown): Record<string, unknown> | undefined {
  const message = record(reply);
  const data = record(message?.["data"]);
  const accounts = data?.["accounts"];
  if (message?.["status"] !== "completed" || data?.["detection_status"] !== "ready" || !Array.isArray(accounts)) { return undefined; }
  return accounts.map(record).find(item => item?.["source"] === "default" && item["enabled"] === true && item["status"] === "ready") ?? undefined;
}

export function cageAllowance(reply: unknown, now = Date.now() / 1000): CageAllowance {
  const account = cageDefaultAccount(reply);
  if (account?.["usage_status"] !== "reported") { return "unknown"; }
  const quota = record(account["quota"]);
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
