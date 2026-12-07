import { createHash } from "node:crypto";
import { isIPv4 } from "node:net";
import { record } from "../../models";

function data(reply: unknown): Record<string, unknown> | undefined {
  const envelope = record(reply);
  return envelope?.["protocol"] === 1 && envelope["status"] === "completed" ? record(envelope["data"]) : undefined;
}

export function matchesCageExit(pin: string, proxyReply: unknown, statusReply: unknown, settingsReply: unknown, now = Date.now()): boolean {
  const proxy = data(proxyReply);
  const status = data(statusReply);
  const policy = record(data(settingsReply)?.["exit_policy"]);
  const safety = record(status?.["safety"]);
  const gate = record(safety?.["gate"]);
  const location = record(status?.["location"]);
  const ip = policy?.["ip"];
  const selected = proxy?.["selected"];
  if (typeof ip !== "string" || !isIPv4(ip) || typeof selected !== "string" || !selected ||
      policy?.["mode"] !== "static" || policy["country_code"] !== "TW" ||
      proxy?.["network_open"] !== true || gate?.["mode"] !== "open" || gate["policy_verified"] !== true || gate["fault"] !== false ||
      location?.["country_code"] !== "TW" || location["ip"] !== ip || safety?.["exit_ip"] !== ip) { return false; }
  const verified = Date.parse(String(safety["verified_at"]));
  const until = Date.parse(String(gate["until"]));
  return Number.isFinite(verified) && verified <= now + 5000 && now - verified <= 90000 && until > now &&
    createHash("sha256").update(JSON.stringify([selected, ip])).digest("hex") === pin;
}
