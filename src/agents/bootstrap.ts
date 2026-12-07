import * as vscode from "vscode";
import { basename, join } from "node:path";
import { AgentClient } from "./client";
import { AgentPanel, type ProjectOption } from "./panel";
import { discoverPaths } from "./paths";
import { registerTeamMcp } from "./integration";

/** 装配惰性配置 UI 与现有宿主协调客户端；输入扩展上下文；返回组件；不启动服务/模型或更改项目。 */
export function createAgents(context: vscode.ExtensionContext): { client: AgentClient; panel: AgentPanel } {
  const directory = join(context.globalStorageUri.fsPath, "agents");
  const client = new AgentClient(directory, "", join(context.extensionUri.fsPath, "out", "agent-host.cjs"));
  const roots = (): ProjectOption[] => {
    const current = (vscode.workspace.workspaceFolders ?? []).filter(folder => folder.uri.scheme === "file").map(folder => ({ root: folder.uri.fsPath, label: folder.name }));
    const recent = context.globalState.get<string[]>("teamProjects", []).filter(path => typeof path === "string").map(root => ({ root, label: basename(root) }));
    return [...current, ...recent].filter((project, index, all) => all.findIndex(other => other.root.toLowerCase() === project.root.toLowerCase()) === index);
  };
  const panel = new AgentPanel(client, {
    roots,
    selectedRoot: context.workspaceState.get<string>("teamProject", ""),
    onSelect: async root => { await context.workspaceState.update("teamProject", root); },
    templatePath: join(context.extensionUri.fsPath, "media", "codex-team", "SKILL.md"),
    paths: () => discoverPaths(vscode.extensions.getExtension("openai.chatgpt")?.extensionPath, vscode.extensions.getExtension("anthropic.claude-code")?.extensionPath, vscode.workspace.getConfiguration("codexAccountHelper").get<string>("nodeExecutable", ""), vscode.workspace.getConfiguration("codexAccountHelper").get<string>("cageExecutable", "")),
    register: async (paths, root) => {
      if (!paths.codex || !paths.node) {throw new Error("接入官方 Codex 需要本机 Codex 与原生 Node 22.13+。");}
      return registerTeamMcp(paths.codex, paths.node, join(context.extensionUri.fsPath, "out", "agent-mcp.cjs"), directory, root);
    },
    chooseProject: async () => {
      const picked = await vscode.window.showOpenDialog({ canSelectFiles: false, canSelectFolders: true, canSelectMany: false, openLabel: "配置这个项目" });
      const root = picked?.[0]?.fsPath; if (!root) {return null;}
      await context.globalState.update("teamProjects", [root, ...context.globalState.get<string[]>("teamProjects", []).filter(path => path !== root)].slice(0, 20));
      return { root, label: basename(root) };
    },
    chooseTool: async tool => {
      const picked = await vscode.window.showOpenDialog({ canSelectFiles: true, canSelectFolders: false, canSelectMany: false, filters: { "原生可执行文件": ["exe"] }, openLabel: `选择 ${tool} 工具` });
      return picked?.[0]?.fsPath ?? null;
    },
  });
  return { client, panel };
}
