import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { join } from "node:path";
import { AgentClient } from "./client";
import { finalizePlanInputSchema, runInputSchema, taskInputSchema, evidenceSchema, taskSchema, type TaskRecord, type TaskSummary } from "./contracts";
import { diagnostic } from "./adapters/process";

/** MCP 仅返回需要的任务身份/状态，不复制完整工作日志和提示；输入任务类对象；返回精简元数据。 */
function taskSummary(task: TaskRecord | TaskSummary): object {
  return { taskId: task.id, project: task.project, state: task.state, goal: task.goal, scope:task.scope, criteria: task.criteria, limits: task.limits, reason: task.reason, planReview: task.planReview, planApproval: task.planApproval, runs: task.runs.map(run => ({ runId: run.id, stepKey: run.stepKey, role: run.role, state: run.state, tool: run.binding.tool, sessionId: run.sessionId, configRevision: run.configRevision })) };
}
/** 创建官方 Codex 可发现的工具；输入本机客户端；返回 MCP server；不启动任何模型任务。 */
export function createTeamServer(local: AgentClient): McpServer {
  const server = new McpServer({ name: "codex-team", version: "1.0.0" }, { instructions: "For each coding request identify the target project, using list_projects for multi-project workspaces, then read get_project_config before deciding delegation. Official Codex owns planning, evaluates peer feedback, finalizes the plan and performs final acceptance. Small tasks may be done directly. For substantial design use configured read-only planReviewer (or reviewer) with planReview:true, then finalize_plan before executor; at most two planning rounds. Use saved execution/code-review roles only when useful and follow results and bounded rework automatically. Check current requirement evidence, reuse, module ownership and actual changes; scope is not a filesystem sandbox. Keep taskId/runId/stepKey/cursors. Never replay unknown submissions or create tasks to bypass limits. Delegated workers must not call this dispatcher." });
  const result = async (operation: () => Promise<unknown>) => {
    try { return { content: [{ type: "text" as const, text: JSON.stringify(await operation()) }] }; }
    catch (error) { return { isError: true, content: [{ type: "text" as const, text: diagnostic(error instanceof Error ? error.message : String(error)) }] }; }
  };
  server.registerTool("list_projects",{description:"Discover saved project roots in a multi-project workspace. Choose the root matching the requested files/goal, not merely the VS Code window directory; ask when ambiguous. Returns no credentials.",inputSchema:{},annotations:{readOnlyHint:true,idempotentHint:true}},()=>result(()=>local.listProjects()));
  server.registerTool("get_project_config", { description: "Read the latest saved executor, code reviewer and optional read-only planReviewer. Null planReviewer reuses reviewer; both absent means no independent planning review. Null/disabled config means handle the task directly. Roles are choices, not a requirement to delegate.", inputSchema: { root: z.string().describe("Current project's absolute root; do not guess among workspace folders") }, annotations: { readOnlyHint: true, idempotentHint: true } }, ({ root }) => result(() => local.getProjectConfig(root)));
  server.registerTool("create_task", { description: "Create one scoped collaboration task only when delegation is useful. For substantial design set planReview:true to require a read-only peer review and parent finalization before execution; absent/false preserves small-task behavior. No worker starts yet. Keep returned taskId; do not create another task after timeouts or to bypass a limit.", inputSchema: taskInputSchema.shape, annotations: { destructiveHint: false, openWorldHint: false } }, input => result(async () => taskSummary(await local.createTask(input))));
  server.registerTool("run_role", { description: "Start the saved executor, reviewer or read-only planReviewer and return runId promptly. For planReviewer pass the parent draft in prompt; no afterRunId is required, at most two rounds, and execution stays blocked until finalize_plan. Code reviewer requires an executor afterRunId. Use one stable stepKey per invocation; identical retries are idempotent. Poll automatically; resumeRunId must refer to the exact same task/tool/model/role.", inputSchema: runInputSchema.shape, annotations: { destructiveHint: false, openWorldHint: true } }, input => result(async () => {
    const run = await local.runRole(input);
    return { taskId: run.taskId, runId: run.id, state: run.state, role: run.role, binding: run.binding, configRevision: run.configRevision };
  }));
  server.registerTool("finalize_plan", { description: "Parent Codex explicitly finalizes the plan after considering the latest successful planReviewer run. Supply finalPlan and concrete adoption/rejection reasons in decisionNotes, referencing each blocking criterion ID with evidence. Records the decision without starting a worker. Identical submissions are idempotent; stale/conflicting decisions are rejected. New review invalidates approval; planning freezes when execution starts.", inputSchema: finalizePlanInputSchema.shape, annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: false } }, input => result(async () => taskSummary(await local.finalizePlan(input))));
  server.registerTool("get_run", { description: "Get progress and reliable terminal result by taskId/runId. Reuse returned cursor; waitMs up to 20000 avoids busy polling. Process success is not business acceptance. Unknown means stop and reconcile, never resend.", inputSchema: { taskId: z.string().uuid(), runId: z.string().uuid(), cursor: z.number().int().nonnegative().default(0), waitMs: z.number().int().min(0).max(20000).default(0) }, annotations: { readOnlyHint: true, idempotentHint: true } }, p => result(() => local.getRun(p.taskId, p.runId, p.cursor, p.waitMs)));
  server.registerTool("list_tasks", { description: "List identities and states for explicit recovery. A new conversation inherits settings, not old tasks. Ask when task identity is ambiguous; never pick the most recent automatically.", inputSchema: { root: z.string() }, annotations: { readOnlyHint: true, idempotentHint: true } }, ({ root }) => result(async () => (await local.listTasks(root)).map(taskSummary)));
  server.registerTool("cancel_task", { description: "Cancel the specified collaboration task and verify owned workers stop. Does not start replacement work. An unknown old process cannot be reported as safely stopped.", inputSchema: { taskId: z.string().uuid() }, annotations: { destructiveHint: false, idempotentHint: true } }, ({ taskId }) => result(async () => taskSummary(await local.cancelTask(taskId))));
  server.registerTool("close_task", { description: "Record the parent's evidence for every acceptance criterion. Use incomplete when a required test/user acceptance was not done. Explain rejected blocking review findings in reviewNotes. This records your assessment, not independent proof.", inputSchema: { taskId: z.string().uuid(), status: z.enum(["succeeded", "incomplete"]), evidence: z.array(evidenceSchema), reviewNotes: z.string().max(8000).optional() }, annotations: { destructiveHint: false, openWorldHint: false } }, p => result(async () => taskSummary(taskSchema.parse(await local.request("close_task", p)))));
  return server;
}

/** 独立 stdio 入口；读取目录参数；连接关闭只释放客户端；配置错误传播。 */
async function main(): Promise<void> {
  const index = process.argv.indexOf("--data"), directory = process.argv[index + 1];
  if (index < 0 || !directory) {throw new Error("缺少协作数据目录。");}
  const local = new AgentClient(directory, process.execPath, join(__dirname, "agent-host.cjs"));
  const server = createTeamServer(local);
  const transport = new StdioServerTransport();
  server.server.onclose = () => { local.dispose(); };
  await server.connect(transport);
  process.stdin.once("end", () => { local.dispose(); void server.close(); });
}
if (require.main === module) {void main().catch(error => { process.stderr.write(`${diagnostic(String(error))}\n`); process.exitCode = 1; });}
