import { lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { randomUUID } from "node:crypto";
import { record } from "../models";
import { resolveProject } from "./store";
import { metadata } from "./adapters/process";
import { configureTeamToolApproval } from "./approval";

const start = "<!-- codex-account-helper:team:start -->";
const end = "<!-- codex-account-helper:team:end -->";
const ownedSkill = "<!-- codex-account-helper:managed-team-skill -->";
const block = `${start}\n## AI账号助手可配置协作\n每个新的编程需求先读取 codex_team MCP 的 get_project_config（当前项目根目录）。\n已设置 settings.scriptExecutor 时，父对话使用 run_script 运行计划内的项目脚本并用 get_run 获取结果。读取 settings.coordinator 选择总负责人；空值沿用当前对话。所选总负责人负责总体规划、反审意见、定稿和最终验收；小任务直接完成，大功能或跨模块设计按需只读规划互审，定稿后再执行和审查。按项目最新设置返工，验收通过或反复失败且没有进展时停止。\n使用本项目 .agents/skills/codex-team/SKILL.md；用户本次指示优先，不写死厂商职责，不要求用户逐步交接。\n新增接口、字段、表、配置或跨模块调用必须有当前需求依据；先验证复用，确需修改他人业务代码时先说明原因、影响和验证方式。\n互审任务创建时设置 planReview:true，按 task.planReviewRoles 依次只读审查（旧任务使用 planReviewer）；总负责人汇总意见后调用 finalize_plan，再派发 executor。最多两次，不启用所有任务互审。\n使用 Claude Cage 时，由所选 Codex 或 Antigravity 先润色台湾日常口吻的繁体中文脱敏摘要，宿主复查后发送，省略用户位置、时区、身份及本机信息。向用户汇报统一用简体中文。\n验收检查本次完整实际差异与职责边界，保留已有未提交修改；task.scope 不等于文件系统写权限白名单。\n保留 taskId/runId/stepKey；断连先查原任务，不重复提交，不新建任务绕过上限。当前对话在委派写入时不要同时改同一工作树。\n作为委派 worker 时不要再次调用调度器。项目未启用、权限阻塞或结果未知时不强行派发。\n${end}`;
export interface FileChange { /** 目标路径及精确前后内容；空值表示不存在。 */ path: string; before: string | null; after: string | null }

/** 读取可能不存在的文本；输入路径；返回正文或空值；权限等其他错误传播。 */
async function text(path: string): Promise<string | null> { return readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") {return null;} throw error; }); }
/** 禁止沿项目元数据链接写出根目录；输入根目录/目标；无返回；链接或越界抛 Error。 */
async function checkPath(root: string, path: string): Promise<void> {
  const parts = relative(root, path).split(sep);
  if (parts.includes("..")) {throw new Error("项目接入路径超出范围。");}
  let current = root;
  for (const part of parts) { current = join(current, part); const info = await lstat(current).catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") {return null;} throw error; }); if (info?.isSymbolicLink()) {throw new Error("项目接入目录不能经过符号链接或 junction。");} }
}
/** 生成可审阅变更，不写文件；输入根目录/启用状态/模板路径；返回差异；既有技能冲突或规则损坏时抛 Error。 */
export async function projectIntegrationChanges(root: string, enabled: boolean, templatePath: string): Promise<FileChange[]> {
  const project = await resolveProject(root);
  const agentsPath = join(project.root, "AGENTS.md"), skillPath = join(project.root, ".agents", "skills", "codex-team", "SKILL.md");
  await checkPath(project.root, agentsPath); await checkPath(project.root, skillPath);
  const agents = await text(agentsPath), skill = await text(skillPath);
  if (enabled && skill !== null && !skill.includes(ownedSkill)) {throw new Error("已有同名用户技能，不能覆盖 codex-team/SKILL.md。");}
  const original = agents ?? "";
  const begins = original.split(start).length - 1, endings = original.split(end).length - 1;
  if (begins !== endings || begins > 1) {throw new Error("已有协作规则区块损坏或重复，请先核对。");}
  const eol = original.includes("\r\n") ? "\r\n" : "\n";
  const formatted = block.replace("（当前项目根目录）", `（root 参数必须为 ${JSON.stringify(project.root)}）`).replace(/\n/g, eol);
  let updated = original;
  if (begins) {
    const from = original.indexOf(start), to = original.indexOf(end) + end.length;
    updated = enabled ? original.slice(0, from) + formatted + original.slice(to) : original.slice(0, from) + original.slice(to).replace(/^\r?\n/, "");
  } else if (enabled) {updated = original + (original && !original.endsWith("\n") ? eol : "") + formatted + eol;}
  const desiredSkill = enabled ? await readFile(templatePath, "utf8") : skill?.includes(ownedSkill) ? null : skill;
  const changes: FileChange[] = [];
  if (skill !== desiredSkill) {changes.push({ path: skillPath, before: skill, after: desiredSkill });}
  if (updated !== original) {changes.push({ path: agentsPath, before: agents, after: updated });}
  return changes;
}
/** 原子替换受管理文本；输入路径/正文，空值仅删除该文件；无返回；文件错误传播。 */
async function replace(path: string, value: string | null): Promise<void> {
  if (value === null) { await rm(path, { force: true }); return; }
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try { await writeFile(temporary, value, { encoding: "utf8", mode: 0o600 }); await rename(temporary, path); }
  finally { await rm(temporary, { force: true }); }
}
/** 应用并在失败时精确回滚本次改动；输入根目录/启用/模板；返回变更路径；并发编辑/文件错误传播。 */
export async function applyProjectIntegration(root: string, enabled: boolean, templatePath: string): Promise<string[]> {
  const changes = await projectIntegrationChanges(root, enabled, templatePath);
  const applied: FileChange[] = [];
  try {
    for (const change of changes) {
      if (await text(change.path) !== change.before) {throw new Error("项目规则刚被其他程序修改，请重新预览。");}
      await replace(change.path, change.after); applied.push(change);
    }
    return changes.map(change => change.path);
  } catch (error) {
    for (const change of applied.reverse()) { if (await text(change.path) === change.after) {await replace(change.path, change.before);} }
    throw error;
  }
}

/** 比较本机绝对路径，Windows 忽略大小写；输入未知旧值和目标路径；返回是否同路径；不抛约定异常。 */
function samePath(previous: unknown, current: string): boolean {
  if (typeof previous !== "string") {return false;}
  const normalized = resolve(previous), desired = resolve(current);
  return process.platform === "win32" ? normalized.toLowerCase() === desired.toLowerCase() : normalized === desired;
}

/** 识别同一扩展安装目录下本助手的版本入口；输入旧脚本和当前脚本；返回是否属于助手自身升级；不执行旧脚本，不抛约定异常。 */
function ownedVersionEntry(previous: string, current: string): boolean {
  const oldRoot = dirname(dirname(previous)), currentRoot = dirname(dirname(current));
  const installedName = /^local-tools\.codex-account-helper-\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/;
  return installedName.test(basename(oldRoot)) && installedName.test(basename(currentRoot))
    && samePath(dirname(oldRoot), dirname(currentRoot))
    && samePath(previous, join(oldRoot, "out", "agent-mcp.cjs"))
    && samePath(current, join(currentRoot, "out", "agent-mcp.cjs"));
}

/** 比较本助手已发布的正式版/pre 数字版本；输入已确认归属的两个入口；返回当前入口是否较新；未知版本返回 false，不抛约定异常。 */
function newerVersionEntry(previous: string, current: string): boolean {
  const version = (path: string): number[] | undefined => {
    const match = /^local-tools\.codex-account-helper-(\d+)\.(\d+)\.(\d+)(?:-pre\.(\d+))?$/.exec(basename(dirname(dirname(path))));
    return match ? [Number(match[1]), Number(match[2]), Number(match[3]), match[4] === undefined ? Infinity : Number(match[4])] : undefined;
  };
  const before = version(previous), after = version(current);
  if (!before || !after) { return false; }
  for (let index = 0; index < before.length; index++) {
    if (before[index] !== after[index]) { return after[index]! > before[index]!; }
  }
  return false;
}

/** 注册或更新本助手 MCP 条目；输入原生入口/私有目录/项目，existingOnly 仅升级已启用的旧版且不新增授权；返回是否写入；名字占用或 CLI 失败抛 Error。 */
export async function registerTeamMcp(codex: string, node: string, entry: string, directory: string, root: string, existingOnly = false): Promise<boolean> {
  const data: unknown = JSON.parse(await metadata(codex, ["mcp", "list", "--json"], root));
  if (!Array.isArray(data)) {throw new Error("不能读取现有 MCP 注册信息。");}
  const existing: unknown = data.find(value => record(value)?.["name"] === "codex_team");
  if (existingOnly && (!existing || record(existing)?.["enabled"] === false)) { return false; }
  const args = [resolve(entry), "--data", resolve(directory)];
  if (existing) {
    const transport = record(record(existing)?.["transport"]);
    const previous = transport?.["args"];
    if (!samePath(transport?.["command"], node) || !Array.isArray(previous) || previous.length !== 3
      || typeof previous[0] !== "string" || previous[1] !== "--data" || !samePath(previous[2], directory)
      || (!samePath(previous[0], entry) && !ownedVersionEntry(previous[0], entry))) {throw new Error("MCP 名称 codex_team 已被其他配置占用，未覆盖。");}
    if (existingOnly && !newerVersionEntry(previous[0], entry)) { return false; }
    if (samePath(previous[0], entry) && record(existing)?.["enabled"] !== false) {await configureTeamToolApproval(codex, root);return false;}
  }
  await metadata(codex, ["mcp", "add", "codex_team", "--", node, ...args], root);
  if (!existingOnly) { await configureTeamToolApproval(codex, root); }
  return true;
}
