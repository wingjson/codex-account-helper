import { access, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, delimiter, dirname, join, relative } from "node:path";
import { record } from "../models";
import type { ToolId } from "./contracts";
import { checkExecutable, metadata } from "./adapters/process";

export interface ToolPaths {
  /** 原生 Node 22.13+，与 Electron 扩展宿主分开。 */ node: string | null;
  /** 当前安装工具的原生入口，缺失时为空。 */ codex: string | null; claude: string | null; grok: string | null;
  /** Antigravity 插件下载或 PATH 中的原生 CLI，缺失时为空。 */ antigravity: string | null;
  "claude-cage"?: string | null;
}
/** 选择存在的可执行文件；输入有序候选；返回路径或空值；不启动、不安装任何程序。 */
async function first(paths: string[]): Promise<string | null> {
  for (const path of paths) { try { await access(path); return path; } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") {throw error;} } }
  return null;
}
/** 仅更新官方扩展内的原生入口。输入工具、保存路径与可选的当前入口，返回可执行路径。自定义路径保留，缺少安装记录或入口时抛 Error。 */
export async function resolveExtensionCommand(tool: ToolId, command: string, detected?: string | null): Promise<string> {
  if (tool !== "codex" && tool !== "claude") {return command;}
  const claude = tool === "claude";
  const name = claude ? "Claude Code" : "Codex";
  const identifier = claude ? "anthropic.claude-code" : "openai.chatgpt";
  const folder = claude ? /^anthropic\.claude-code-\d[^\\/]*$/i : /^openai\.chatgpt-\d[^\\/]*$/i;
  const binary = claude ? "resources/native-binary/claude.exe" : "bin/windows-x86_64/codex.exe";
  const extensionOf = (path: string): string => dirname(dirname(dirname(path)));
  const managed = (path: string): boolean => folder.test(basename(extensionOf(path))) && relative(extensionOf(path), path).replace(/\\/g, "/").toLowerCase() === binary;
  if (!managed(command)) {return command;}
  // Discovery also searches PATH. Do not replace a managed Claude login with an unrelated CLI.
  if (claude && detected && !managed(detected)) {return command;}
  if (detected) {await checkExecutable(detected); return detected;}
  const directory = dirname(extensionOf(command));
  const registry = await readFile(join(directory, "extensions.json"), "utf8").catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") {return null;} throw error; });
  if (registry === null) {throw new Error("未找到 VS Code 的 " + name + " 安装记录，请重新安装官方扩展或选择自定义工具路径。");}
  const entries: unknown = JSON.parse(registry);
  if (!Array.isArray(entries)) {throw new Error("VS Code 扩展安装记录格式无效，无法确认当前 " + name + " 入口。");}
  const candidates: string[] = [];
  for (const entry of entries) {
    const row = record(entry), location = row?.["relativeLocation"];
    if (record(row?.["identifier"])?.["id"] === identifier && typeof location === "string" && location === basename(location) && folder.test(location)) {candidates.push(join(directory, location, binary));}
  }
  const current = await first(candidates);
  if (!current) {throw new Error("未找到当前安装的官方 " + name + " 可执行文件，请重新安装官方扩展或选择自定义工具路径。");}
  return current;
}
/** 探测本机原生工具路径；输入已安装扩展目录与可选显式 Node；返回路径；显式 Node 无效时抛 Error，不换入口。 */
export async function discoverPaths(official?: string, claude?: string, configuredNode?: string, configuredCage?: string): Promise<ToolPaths> {
  const path = (process.env["PATH"] ?? "").split(delimiter).filter(Boolean);
  let requested = configuredNode?.trim();
  if (requested === "") { requested = undefined; }
  const node = requested ?? await first(path.map(part => join(part, process.platform === "win32" ? "node.exe" : "node")));
  if (node) {
    await checkExecutable(node); const version = (await metadata(node, ["--version"])).trim(); const match = /^v(\d+)\.(\d+)\.\d+$/.exec(version);
    if (!match || Number(match[1]) < 22 || (Number(match[1]) === 22 && Number(match[2]) < 13)) {throw new Error("协作宿主需要原生 Node 22.13 或更高版本；不能使用 VS Code/Electron 作为 Node。");}
  }
  return {
    node: node ?? null,
    codex: await first([
      ...(official ? [join(official, "bin", "windows-x86_64", "codex.exe")] : []),
      ...(node ? [join(dirname(node), "node_modules", "@openai", "codex", "node_modules", "@openai", "codex-win32-x64", "vendor", "x86_64-pc-windows-msvc", "codex", "codex.exe")] : []),
    ]),
    claude: await first([...(claude ? [join(claude, "resources", "native-binary", "claude.exe")] : []), ...path.map(part => join(part, "claude.exe"))]),
    "claude-cage": await first(process.platform === "win32" ? [
      ...(configuredCage?.trim() ? [configuredCage.trim()] : []),
      ...(process.env["LOCALAPPDATA"] ? [join(process.env["LOCALAPPDATA"], "Programs", "Cage", "resources", "cage.exe")] : []),
      ...path.map(part => join(part, "cage.exe")),
    ] : []),
    grok: await first([join(homedir(), ".grok", "bin", "grok.exe"), ...path.map(part => join(part, "grok.exe"))]),
    antigravity: await first([join(homedir(), ".gemini", "bin", process.platform === "win32" ? "agy.exe" : "agy"), ...path.map(part => join(part, process.platform === "win32" ? "agy.exe" : "agy"))]),
  };
}
