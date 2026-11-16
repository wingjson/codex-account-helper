import { createHash } from "node:crypto";
import { realpath, stat, readdir } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { atomicJson, readJson, withLock } from "../coordination";
import { configSchema, editableConfigSchema, taskSchema, type ProjectIdentity, type ProjectConfig, type TaskRecord } from "./contracts";

/** 解析实际项目根目录；输入已有绝对目录；返回跨窗口一致的身份；目录无效时抛文件错误或 Error。 */
export async function resolveProject(root: string): Promise<ProjectIdentity> {
  if (!isAbsolute(root)) {throw new Error("项目必须使用绝对目录。");}
  const physical = await realpath(resolve(root));
  if (!(await stat(physical)).isDirectory()) {throw new Error("项目根路径不是目录。");}
  const canonical = process.platform === "win32" ? physical.toLowerCase() : physical;
  return { id: createHash("sha256").update(canonical).digest("hex").slice(0, 32), root: physical };
}

/** 协作私有存储，与账号和窗口恢复数据分离。 */
export class AgentStore {
  /** 输入协作数据目录；不创建进程或读取认证；无返回；不抛约定异常。 */
  constructor(readonly directory: string) {}

  /** 输入项目根目录；返回已验证配置或空值；格式、权限和路径错误传播。 */
  async getProjectConfig(root: string): Promise<ProjectConfig | null> {
    const project = await resolveProject(root);
    const value = await readJson<unknown>(join(this.directory, "projects", `${project.id}.json`), null);
    if (value === null) {return null;}
    const parsed = configSchema.parse(value);
    if (parsed.project.id !== project.id) {throw new Error("项目配置归属不一致。");}
    return { ...parsed, project };
  }

  /** 按预期版本保存项目设置；输入目录、未知设置和旧版本；返回新版本；校验/版本冲突/文件错误抛出。 */
  async saveProjectConfig(root: string, value: unknown, expectedRevision: number): Promise<ProjectConfig> {
    const settings = editableConfigSchema.parse(value);
    const project = await resolveProject(root);
    return withLock(this.directory, `agent-config-${project.id}`, async () => {
      const current = await this.getProjectConfig(root);
      if ((current?.revision ?? 0) !== expectedRevision) {throw new Error("配置已被其他窗口修改，请重新读取。");}
      const config: ProjectConfig = { schemaVersion: 1, project, revision: expectedRevision + 1, settings };
      await atomicJson(join(this.directory, "projects", `${project.id}.json`), config);
      return config;
    });
  }

  /** 根据 UUID 读取任务；输入 taskId；返回已验证记录；不存在或损坏时抛 Error/文件错误。 */
  async task(id: string): Promise<TaskRecord> {
    if (!/^[a-f0-9-]{36}$/.test(id)) {throw new Error("任务 ID 无效。");}
    const value = await readJson<unknown>(join(this.directory, "tasks", `${id}.json`), null);
    if (!value) {throw new Error("任务不存在。");}
    const task = taskSchema.parse(value);
    if (task.id !== id) {throw new Error("任务记录归属不一致。");}
    return task;
  }

  /** 原子保存完整任务；输入任务；无返回；结构/文件错误传播。 */
  async saveTask(task: TaskRecord): Promise<void> {
    taskSchema.parse(task);
    await atomicJson(join(this.directory, "tasks", `${task.id}.json`), task);
  }

  /** 列出任务，按更新时间倒序；可选项目 ID 过滤；返回记录；格式/权限错误传播。 */
  async *scanTasks(): AsyncGenerator<TaskRecord> {
    const names = await readdir(join(this.directory, "tasks")).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") {return [];}
      throw error;
    });
    for (const name of names) {
      if (!name.endsWith(".json")) {continue;}
      yield await this.task(name.slice(0, -5));
    }
  }
  /** 列出任务记录；输入可选项目 ID；返回完整数据；仅供明确归档读取，正常 UI 使用摘要。 */
  async tasks(projectId?: string): Promise<TaskRecord[]> {
    const tasks: TaskRecord[] = [];
    for await (const task of this.scanTasks()) {if (!projectId || task.project.id === projectId) {tasks.push(task);}}
    return tasks.sort((a, b) => b.updatedAt - a.updatedAt);
  }
  /** 发现已保存的项目；无输入；返回已验证配置；损坏记录报错，不读取认证。 */
  async projectConfigs(): Promise<ProjectConfig[]> {
    const names = await readdir(join(this.directory, "projects")).catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") {return [];} throw error; });
    const configs: ProjectConfig[] = [];
    for (const name of names.sort((a,b) => a.localeCompare(b))) {if (/^[a-f0-9]{32}\.json$/.test(name)) {configs.push(configSchema.parse(await readJson<unknown>(join(this.directory, "projects", name), null)));}}
    return configs;
  }
}
