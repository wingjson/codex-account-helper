import { spawn } from "node:child_process";
import { join } from "node:path";

// The script is constant: runtime paths and the scoped environment travel only on stdin.
// WMI creates the host outside the client ancestry and inherited Job; detaching/unref alone cannot.
const launcherScript = `
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)
try {
  $payload = [Console]::In.ReadToEnd() | ConvertFrom-Json
  $startup = ([WMIClass]'Win32_ProcessStartup').CreateInstance()
  $startup.ShowWindow = 0
  $startup.CreateFlags = 0x09000000
  $startup.EnvironmentVariables = [string[]]@($payload.environment)
  $result = ([WMIClass]'Win32_Process').Create([string]$payload.commandLine, [string]$payload.currentDirectory, $startup)
  if ($result.ReturnValue -ne 0 -or $result.ProcessId -le 0) { exit 1 }
  [Console]::Out.Write([string]$result.ProcessId)
} catch { exit 1 }
`;
const encodedLauncher = Buffer.from(launcherScript, "utf16le").toString("base64");

/** Quote literal Windows CRT argv; input may contain spaces, quotes or trailing backslashes; returns one quoted argument; does not throw. */
function quoteArgument(value: string): string {
  return `"${value.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/g, "$1$1")}"`;
}

/** Start the host through WMI outside the client tree/Job; inputs are literal executable/argv, explicit cwd and scoped environment; returns its PID; throws a sanitized Error on launcher failure or uncertain timeout, without retrying. */
export async function startWindowsAgentHost(command: string, args: string[], cwd: string, environment: NodeJS.ProcessEnv): Promise<number> {
  const systemRoot = process.env["SystemRoot"];
  if (!systemRoot) {throw new Error("独立 Node 宿主启动器不可用：缺少系统目录。");}
  const payload = JSON.stringify({ commandLine: [command, ...args].map(quoteArgument).join(" "), currentDirectory: cwd,
    environment: Object.entries(environment).flatMap(([key, value]) => value === undefined ? [] : [`${key}=${value}`]),
  });
  return new Promise<number>((resolve, reject) => {
    const child = spawn(join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", encodedLauncher], { windowsHide: true, stdio: "pipe" });
    let output = "";
    const failed = (): void => { reject(new Error("无法确认独立 Node 宿主启动结果；宿主可能已启动，请先查询现有服务或原 taskId/stepKey。未重复启动或重发请求。")); };
    const timer = setTimeout(() => { child.kill(); reject(new Error("独立 Node 宿主启动确认超时；宿主可能已启动，请先查询现有服务或原 taskId/stepKey。未重复启动或重发请求。")); }, 15_000);
    child.stdout.on("data", (chunk: Buffer) => { if (output.length + chunk.length > 64) { child.kill(); failed(); } else {output += chunk.toString("utf8");} });
    child.stderr.resume();
    child.once("error", () => { clearTimeout(timer); failed(); });
    child.once("close", code => {
      clearTimeout(timer);
      const pid = Number(output.trim());
      if (code !== 0 || !/^\d+$/.test(output.trim()) || !Number.isSafeInteger(pid) || pid <= 0) { failed(); return; }
      resolve(pid);
    });
    child.stdin.on("error", () => { /* Process close/error reports failure without replaying the payload. */ });
    child.stdin.end(payload, "utf8");
  });
}
