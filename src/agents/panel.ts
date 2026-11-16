import { basename, relative } from "node:path";
import { z } from "zod";
import { record } from "../models";
import { withLock } from "../coordination";
import { AgentClient } from "./client";
import { editableConfigSchema, toolSchema, type ProjectConfig, type ToolId } from "./contracts";
import { checkExecutable, diagnostic } from "./adapters/process";
import { applyProjectIntegration, projectIntegrationChanges } from "./integration";
import { resolveCodexCommand, type ToolPaths } from "./paths";

export interface ProjectOption { /** 由工作区或用户文件选择器提供的目录和展示名称。 */ root: string; label: string }
export interface AgentPanelOptions {
  /** 可选项目；不把任意 webview 路径当作已授权项目。 */ roots(): ProjectOption[];
  /** 惰性工具发现，账号页不启动协作服务。 */ paths(): Promise<ToolPaths>;
  /** 固定的项目 Skill 模板。 */ templatePath: string;
  /** 注册自己持有的 MCP 条目；返回是否首次接入。 */ register(paths: ToolPaths, root: string): Promise<boolean>;
  /** 用户通过原生对话框选择目录/工具；取消为空值。 */ chooseProject?(): Promise<ProjectOption | null>; chooseTool?(tool: ToolId): Promise<string | null>;
  /** 记住当前工作区的项目选择。 */ selectedRoot?: string; onSelect?(root: string): Promise<void>;
}
export interface AgentPanelState {
  /** 面板消息和当前项目。 */ type: "team_state"; roots: ProjectOption[]; root: string;
  /** 已保存的设置与本机入口。 */ config: ProjectConfig | null; paths: ToolPaths | null;
  /** 只供展示的最近任务摘要，不包括原始提示和事件历史。 */ tasks: { id: string; goal: string; state: string; reason: string; run: { id:string; role: string; tool: string; state: string; model: string | null; actualModel: string | null; effort: string | null; result: string } | null }[];
  /** 操作结果，不掩盖错误。 */ message: string;
}

/** 生成静态协作配置布局；无输入；返回不含用户数据的 HTML；不抛异常。 */
export function teamMarkup(): string {
  const roles = [
    { role: "planReviewer", title: "规划互审", description: "只读审查方案，提供意见；由主 Codex 反审并定稿", empty: "留空沿用代码审查者" },
    { role: "executor", title: "执行", description: "实现需求，运行验证，处理必要返工", empty: "请选择执行工具" },
    { role: "reviewer", title: "代码审查", description: "按验收条件检查结果，提供有证据的意见", empty: "由主 Codex 检查，不另开审查者" },
  ].map(({ role, title, description, empty }, index) => `<article class="team-role"><div class="team-role-title"><span class="team-number">0${index + 1}</span><div><h3>${title}</h3><p>${description}</p></div></div><label>工具<select id="team-${role}-tool"><option value="">${empty}</option><option value="codex">Codex</option><option value="grok">Grok</option><option value="antigravity">Antigravity</option><option value="claude">Claude Code · 沿用现有服务商</option></select></label><div class="team-model-row"><label>模型<input id="team-${role}-model" list="team-${role}-models" placeholder="沿用工具默认" maxlength="160"><datalist id="team-${role}-models"></datalist></label><label>思考等级<select id="team-${role}-effort"><option value="">沿用工具默认</option></select></label></div><p id="team-${role}-capability" class="hint">选择工具后读取可用模型与等级；不会启动模型任务。</p><label>补充职责 <span class="hint">可选</span><textarea id="team-${role}-instructions" rows="2" maxlength="4000" placeholder="例如：只审查本次需求与相关缺陷，不扩展功能"></textarea></label></article>`).join("");
  return `<section id="team-pane" hidden><div class="team-intro"><span class="eyebrow">CODEX 主导 · 按需协作</span><h2>分工由你配置，任务交给 Codex</h2><p>继续在官方 Codex 对话提需求。小任务由它直接完成；需要设计时由 Codex 起草方案、按需互审并定稿，再执行、代码审查和必要返工。</p></div><div class="team-project-bar"><label>项目<select id="team-project"><option value="">选择项目目录</option></select></label><button id="team-choose-project" class="secondary">选择其他目录…</button><button id="team-refresh" class="secondary">重新加载</button></div><p id="team-project-path" class="hint team-path"></p><div id="team-notice" class="team-notice" role="status">正在读取配置…</div><fieldset id="team-fields"><label class="switch-row team-enabled"><span>允许 Codex 按需求分工<small>保留角色配置，不要求每个任务都启动协作</small></span><input id="team-enabled" type="checkbox"></label><article class="team-planner"><span class="team-planner-symbol">◎</span><div><span class="eyebrow">总规划</span><h3>当前官方 Codex 对话</h3><p>理解需求 · 总体规划 · 判断互审与分工 · 反审并定稿 · 最终验收</p></div><span class="local-badge">当前对话模型</span></article><div class="team-role-grid">${roles}</div><details class="team-advanced"><summary>运行限制与工具位置</summary><p class="hint">默认不限时（填 0）。只有主动设置分钟数才会到时停止；时限在新任务开始时固定。思考等级按工具能力提供。</p><div class="team-limits"><label>最多返工<input id="team-reworks" type="number" min="0" max="5"> 轮</label><label>单次时限<input id="team-run-minutes" type="number" min="0" max="120"> 分钟</label><label>任务累计<input id="team-task-minutes" type="number" min="0" max="240"> 分钟</label></div>${["codex", "claude", "grok", "antigravity"].map(tool => `<label class="team-tool-path">${tool === "claude" ? "Claude Code" : tool === "codex" ? "Codex" : tool === "antigravity" ? "Antigravity" : "Grok"}<span><input id="team-path-${tool}" placeholder="未找到原生可执行文件"><button type="button" class="secondary" data-team-tool="${tool}">选择…</button></span></label>`).join("")}<p id="team-node" class="hint team-path"></p></details><details class="team-integration"><summary>项目接入文件预览</summary><p class="hint">保存启用时更新助手自己的项目规则与 Skill，并授权 codex_team 的派发工具自动运行所选角色；其它工具审批不变，不修改全局 AGENTS 或记忆。</p><div id="team-preview"></div></details></fieldset><div class="team-save-bar"><p id="team-draft" class="hint">设置按项目保存，新对话继续使用。</p><button id="team-save">保存设置并接入 Codex</button></div><section class="team-runs"><div class="heading"><div><h2>当前项目任务</h2><p class="hint">执行与交接在官方 Codex 对话中自动进行；这里查看状态或取消。</p></div></div><div id="team-tasks"></div></section></section>`;
}

/** 只配置与展示，不在面板决定调度。 */
export class AgentPanel {
  private root = "";
  private message = "配置执行与可选审查角色后保存；仍在官方 Codex 对话提需求。";
  /** 输入客户端和受信 UI 边界；无返回；不启动服务或模型。 */
  constructor(readonly client: AgentClient, private readonly options: AgentPanelOptions) { this.root = options.selectedRoot ?? ""; }
  /** 校验请求目录来自当前项目选择；输入目录；返回目录；未选择/伪造路径抛 Error。 */
  private selected(root: string): string {
    if (!root || root !== this.root || !this.options.roots().some(project => project.root === root)) {throw new Error("项目目录已变化或尚未选择，请重新读取配置。");}
    return root;
  }
  /** 读取受信路径并配置下一次宿主启动；无输入；返回路径；工具发现错误传播。 */
  private async paths(): Promise<ToolPaths> { const paths = await this.options.paths(); this.client.node = paths.node ?? ""; return paths; }
  /** 发布精简状态；无输入；返回当前项目状态；存储/能力错误传播，不假报已保存。 */
  async state(): Promise<AgentPanelState> {
    const roots = this.options.roots();
    if (!roots.some(project => project.root === this.root)) {this.root = roots.length === 1 ? roots[0]?.root ?? "" : "";}
    if (!this.root) {return { type: "team_state", roots, root: "", config: null, paths: null, tasks: [], message: "请选择本次要配置的项目目录。" };}
    const paths = await this.paths();
    const config = await this.client.getProjectConfig(this.root);
    if (config?.settings.tools.codex) {config.settings.tools.codex = await resolveCodexCommand(config.settings.tools.codex, paths.codex);}
    const tasks = (await this.client.listTasks(this.root)).slice(0, 10).map(task => {
      const run = task.runs.at(-1);
      return { id: task.id, goal: task.goal.slice(0, 800), state: task.state, reason: task.reason, run: run ? { id:run.id, role: run.role, tool: run.binding.tool, state: run.state, model: run.binding.model, actualModel: run.actualModel, effort: run.binding.effort, result: (run.reason || run.resultPreview).slice(0, 3000) } : null };
    });
    return { type: "team_state", roots, root: this.root, config, paths, tasks, message: this.message };
  }
  /** 处理受限配置消息；输入未知 webview 数据；返回展示消息；校验/文件/注册错误传播。 */
  async handle(value: unknown): Promise<object> {
    const message = record(value); const type = message?.["type"];
    if (type === "team_ready" || type === "team_refresh") {return this.state();}
    if (type === "team_select") {
      const p = z.object({ type: z.literal("team_select"), root: z.string() }).strict().parse(value);
      if (!this.options.roots().some(project => project.root === p.root)) {throw new Error("该项目不在目录选择器中。");}
      this.root = p.root; await this.options.onSelect?.(this.root); return this.state();
    }
    if (type === "team_choose_project") { const chosen = await this.options.chooseProject?.(); if (chosen) { this.root = chosen.root; await this.options.onSelect?.(this.root); } return this.state(); }
    if (type === "team_pick_tool") {
      const p = z.object({ type: z.literal("team_pick_tool"), tool: toolSchema }).strict().parse(value);
      const path = await this.options.chooseTool?.(p.tool); if (path) {await checkExecutable(path);}
      return { type: "team_tool_path", tool: p.tool, path };
    }
    if (type === "team_capabilities") {
      const p = z.object({ type: z.literal("team_capabilities"), tool: toolSchema, command: z.string(), requestId: z.string().max(160) }).strict().parse(value);
      try { await this.paths(); return { type: "team_capabilities", requestId: p.requestId, tool: p.tool, capabilities: await this.client.capabilities(p.tool, p.command) }; }
      catch (error) { return { type: "team_capabilities", requestId: p.requestId, tool: p.tool, error: diagnostic(String(error)) }; }
    }
    if (type === "team_preview") {
      const p = z.object({ type: z.literal("team_preview"), root: z.string(), enabled: z.boolean() }).strict().parse(value);
      this.selected(p.root);
      const changes = await projectIntegrationChanges(p.root, p.enabled, this.options.templatePath);
      return { type: "team_preview", root: p.root, changes: changes.map(change => ({ path: relative(p.root, change.path), operation: change.before === null ? "新增" : change.after === null ? "移除助手文件" : "更新助手区块", preview: basename(change.path) === "AGENTS.md" ? change.after?.match(/<!-- codex-account-helper:team:start -->[\s\S]*?<!-- codex-account-helper:team:end -->/)?.[0] ?? "仅移除助手协作区块，保留其他规则。" : change.after ?? "移除助手生成的 Skill。" })) };
    }
    if (type === "team_save") {
      const p = z.object({ type: z.literal("team_save"), root: z.string(), settings: editableConfigSchema, expectedRevision: z.number().int().nonnegative() }).strict().parse(value);
      this.selected(p.root); const paths = await this.paths();
      if (p.settings.tools.codex) {p.settings.tools.codex = await resolveCodexCommand(p.settings.tools.codex, paths.codex);}
      for (const binding of [p.settings.planReviewer, p.settings.executor, p.settings.reviewer]) {if (binding) { const path = p.settings.tools[binding.tool]; if (!path) {throw new Error(`请先选择 ${binding.tool} 原生工具路径。`);} await checkExecutable(path); }}
      await withLock(this.client.directory, `agent-integrate-${p.root}`, async () => {
        const current = await this.client.getProjectConfig(p.root);
        if ((current?.revision ?? 0) !== p.expectedRevision) {throw new Error("配置已变化，请重新加载后再保存。");}
        const registered = p.settings.enabled ? await this.options.register(paths, p.root) : false;
        await applyProjectIntegration(p.root, p.settings.enabled, this.options.templatePath);
        await this.client.saveProjectConfig(p.root, p.settings, p.expectedRevision);
        this.message = registered ? "配置和项目规则已保存，协作入口已注册或更新。重启一次 Codex 后使用新入口；以后改角色无需重载。" : "配置已保存。新对话沿用本项目设置，由 Codex 按需求决定是否分工；正在运行的调用保持原配置。";
      });
      return { ...await this.state(), type: "team_saved" };
    }
    if (type === "team_cancel") {
      const p = z.object({ type: z.literal("team_cancel"), taskId: z.string().uuid() }).strict().parse(value);
      if (!(await this.client.listTasks(this.selected(this.root))).some(task => task.id === p.taskId)) {throw new Error("任务不属于当前选中项目。");}
      await this.client.cancelTask(p.taskId); this.message = "已取消；不会自动启动下一轮。"; return this.state();
    }
    if (type === "team_reconcile") {
      const p=z.object({type:z.literal("team_reconcile"),taskId:z.string().uuid(),runId:z.string().uuid()}).strict().parse(value);
      if (!(await this.client.listTasks(this.selected(this.root))).some(task=>task.id===p.taskId&&task.runs.some(run=>run.id===p.runId))) {throw new Error("任务或运行不属于当前项目。");}
      await this.client.reconcileUnknown(p.taskId,p.runId);this.message="已按原运行身份核实停止，并记为未完成；没有自动重跑。";return this.state();
    }
    throw new Error("不支持的协作界面操作。");
  }
}
