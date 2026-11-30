import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";

/** 读取 Windows 已启用的静态系统代理；不更改系统设置，不猜测端口，不执行 PAC。 */
export async function windowsSystemProxy(): Promise<string | undefined> {
  if (process.platform !== "win32") {return undefined;}
  try {
    const { stdout } = await promisify(execFile)(join(process.env["SystemRoot"] ?? "C:\\Windows", "System32", "reg.exe"),
      ["query", "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings"],
      { windowsHide: true, timeout: 3000, maxBuffer: 64 * 1024 });
    return parseWindowsProxy(stdout);
  } catch {return undefined;}
}

/** 从注册表输出选取 HTTPS 适用的 HTTP CONNECT 代理；保留禁用和不支持协议的直连行为。 */
export function parseWindowsProxy(output: string): string | undefined {
  if (!/^\s*ProxyEnable\s+REG_DWORD\s+0x1\s*$/im.test(output)) {return undefined;}
  const server = /^\s*ProxyServer\s+REG_SZ\s+(.+)$/im.exec(output)?.[1]?.trim();
  if (!server) {return undefined;}
  const selected = server.includes("=")
    ? server.split(";").map(item => /^\s*https\s*=\s*(.+)$/i.exec(item)?.[1]).find(Boolean)
    : server;
  if (!selected) {return undefined;}
  try {
    const url = new URL(selected.includes("://") ? selected : `http://${selected}`);
    if (url.protocol !== "http:" && url.protocol !== "https:") {return undefined;}
    return url.href;
  } catch {return undefined;}
}
