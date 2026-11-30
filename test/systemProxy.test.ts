import { expect, it } from "vitest";
import { parseWindowsProxy } from "../src/systemProxy";

const registry = (server: string, enabled = "0x1") => `ProxyEnable    REG_DWORD    ${enabled}\r\nProxyServer    REG_SZ    ${server}\r\n`;
it("uses the enabled Windows mixed HTTP proxy for HTTPS requests", () => {
  expect(parseWindowsProxy(registry("127.0.0.1:7897"))).toBe("http://127.0.0.1:7897/");
});
it("selects the HTTPS destination mapping without mistaking it for TLS to the proxy", () => {
  expect(parseWindowsProxy(registry("http=localhost:80;https=localhost:7897;socks=localhost:1080"))).toBe("http://localhost:7897/");
});
it("ignores disabled, malformed, or SOCKS-only settings", () => {
  expect(parseWindowsProxy(registry("localhost:7897", "0x0"))).toBeUndefined();
  expect(parseWindowsProxy(registry("socks=localhost:1080"))).toBeUndefined();
  expect(parseWindowsProxy(registry("socks5://localhost:1080"))).toBeUndefined();
  expect(parseWindowsProxy(registry("http://["))).toBeUndefined();
});
