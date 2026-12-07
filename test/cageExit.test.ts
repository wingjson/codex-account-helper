import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { matchesCageExit } from "../src/agents/adapters/cageExit";

it("requires the original Taiwan node, address and an unexpired verified network gate", () => {
  const now = Date.now();
  const ip = "192.0.2.1";
  const node = "fixture";
  const pin = createHash("sha256").update(JSON.stringify([node, ip])).digest("hex");
  const reply = (data: object) => ({ protocol: 1, status: "completed", data });
  const settings = { exit_policy: { mode: "static", ip, country_code: "TW" } };
  const gate = { mode: "open", policy_verified: true, fault: false, until: new Date(now + 30000).toISOString() };
  const safety = { gate, exit_ip: ip, verified_at: new Date(now).toISOString() };
  const status = { safety, location: { country_code: "TW", ip } };
  const proxy = { selected: node, network_open: true };
  const ok = (p = proxy, s = status, c = settings) => matchesCageExit(pin, reply(p), reply(s), reply(c), now);
  expect(ok()).toBe(true);
  expect(ok({ ...proxy, network_open: false })).toBe(false);
  expect(ok({ ...proxy, selected: "other-tw" })).toBe(false);
  expect(ok(proxy, { ...status, location: { ip, country_code: "US" } })).toBe(false);
  expect(ok(proxy, { ...status, safety: { ...safety, exit_ip: "192.0.2.2" } })).toBe(false);
  expect(ok(proxy, { ...status, safety: { ...safety, verified_at: new Date(now - 90001).toISOString() } })).toBe(false);
  expect(ok(proxy, { ...status, safety: { ...safety, gate: { ...gate, until: new Date(now).toISOString() } } })).toBe(false);
  expect(ok(proxy, status, { exit_policy: { ...settings.exit_policy, mode: "dynamic" } })).toBe(false);
  expect(matchesCageExit(pin, null, reply(status), reply(settings), now)).toBe(false);
});
