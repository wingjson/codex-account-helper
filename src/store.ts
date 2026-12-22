import * as vscode from "vscode";
import { mkdir, copyFile } from "node:fs/promises";
import { join } from "node:path";
import { recoveryWorkspaceKey } from "../media/official-bridge.cjs";
import { parseAuth } from "./accounts";
import type { Account, AuthFile, RecoveryRecord, ViewSnapshot } from "./models";
import { atomicJson, readJson, withLock } from "./coordination";

/** 非敏感本机索引；跨本助手的窗口共享。 */
export interface LocalState {
  /** 账号展示元数据，绝不存 token。 */ accounts: Account[];
  /** 已提交的切号标识。 */ generation?: string;
  /** 当前选择的账号。 */ activeId?: string;
  /** 本次切号提交时间。 */ switchedAt?: number;
}

/** 调用方持有账号锁。删除指定安全存储键并执行索引更新，失败时尝试恢复原凭据。无返回，存储错误传播。 */
export async function deleteSavedCredential(
  secrets: vscode.SecretStorage, key: string, updateIndex: () => Promise<void>,
): Promise<void> {
  const saved = await secrets.get(key);
  if (saved === undefined) {return updateIndex();}
  await secrets.delete(key);
  try {
    await updateIndex();
  } catch (error) {
    try {await secrets.store(key, saved);}
    catch {throw new Error("账号列表更新失败，凭据也未能恢复，请重新导入或保存该账号。");}
    throw error;
  }
}

export class Store {
  readonly directory: string;
  /** 输入当前扩展上下文；隔离账号库目录；无返回；不抛约定异常。 */
  constructor(private readonly context: vscode.ExtensionContext) {
    this.directory = context.globalStorageUri.fsPath;
  }
  /** 读本机元数据；无输入；返回索引；格式或权限错误传播。 */
  async state(): Promise<LocalState> {
    const value = await readJson<LocalState>(
      join(this.directory, "accounts.json"),
      { accounts: [] },
    );
    if (!value || !Array.isArray(value.accounts)) {
      throw new Error("账号索引损坏，请保留文件后重新导入。");
    }
    return value;
  }
  /** 调整账号在轮换队列中的位置；输入账号 ID 和目标零基索引；返回 void；未知账号或越界抛 Error，存储错误传播。 */
  async moveAccount(id: string, position: number): Promise<void> {
    await this.update((state) => {
      const index = state.accounts.findIndex((item) => item.id === id);
      if (
        index < 0 ||
        !Number.isInteger(position) ||
        position < 0 ||
        position >= state.accounts.length
      ) {
        throw new Error("账号顺序无效，请刷新列表后重试。");
      }
      const accounts = [...state.accounts];
      const account = accounts.splice(index, 1)[0]!;
      accounts.splice(position, 0, account);
      return { ...state, accounts };
    });
  }
  /** 按导入、切号的加锁顺序删除指定 ID 的本地 Codex 账号。无返回，账号不存在或存储失败时抛错。 */
  async deleteAccount(id: string): Promise<void> {
    await withLock(this.directory, `credential-${id}`, () => withLock(this.directory, "switch", async () => {
      if (!(await this.state()).accounts.some(item => item.id === id)) {throw new Error("账号已不存在，请刷新列表。");}
      await deleteSavedCredential(this.context.secrets, `account.${id}`, () =>
        this.update(state => ({
          ...state,
          activeId: state.activeId === id ? undefined : state.activeId,
          accounts: state.accounts.filter(item => item.id !== id),
        })),
      );
    }));
  }
  /** 串行更新本机索引；输入纯元数据更新函数；返回 void；传播读写错误。 */
  async update(
    action: (state: LocalState) => LocalState | Promise<LocalState>,
  ): Promise<void> {
    await withLock(this.directory, "metadata", async () =>
      atomicJson(
        join(this.directory, "accounts.json"),
        await action(await this.state()),
      ),
    );
  }
  /** 读取一个账号的安全存储凭据；输入账号标识；返回认证文件；缺失/无效时抛中文 Error。 */
  async auth(id: string): Promise<AuthFile> {
    const raw = await this.context.secrets.get(`account.${id}`);
    if (!raw) {
      throw new Error("账号凭据不存在，请重新导入 auth.json。");
    }
    try {
      return parseAuth(JSON.parse(raw) as unknown).auth;
    } catch {
      throw new Error("安全存储中的凭据无效，请重新导入 auth.json。");
    }
  }
  /** 保存轮换后的凭据；输入账号和认证文件；无返回；安全存储失败向上传播。 */
  async saveAuth(id: string, auth: AuthFile): Promise<void> {
    await this.context.secrets.store(`account.${id}`, JSON.stringify(auth));
  }
  /** 读取本工作区恢复队列；输入工作区键；返回记录数组；格式/权限错误传播。 */
  async recovery(workspace: string): Promise<RecoveryRecord[]> {
    return readJson(join(this.directory, `recovery-${workspace}.json`), []);
  }
  /** 原子保存本工作区恢复队列；输入工作区和记录；无返回；文件错误传播。 */
  async saveRecovery(
    workspace: string,
    items: RecoveryRecord[],
  ): Promise<void> {
    await atomicJson(join(this.directory, `recovery-${workspace}.json`), items);
  }
  /** 读取当前窗口页面快照；输入窗口键；返回快照；读写格式错误传播。 */
  async views(window: string): Promise<ViewSnapshot> {
    return readJson(join(this.directory, `views-${window}.json`), {
      pending: false,
      items: [],
    });
  }
  /** 保存当前窗口页面快照；输入窗口键和快照；返回 void；文件错误传播。 */
  async saveViews(window: string, snapshot: ViewSnapshot): Promise<void> {
    await atomicJson(join(this.directory, `views-${window}.json`), snapshot);
  }
  /** 在第一次真实切号前备份官方凭据；输入官方 home；返回备份路径；复制失败抛错误。 */
  async backupAuth(home: string): Promise<string> {
    await mkdir(this.directory, { recursive: true });
    const backup = join(this.directory, "auth-before-helper.json");
    try {
      await copyFile(join(home, "auth.json"), backup, 1);
    } catch (error) {
      if (
        (error as NodeJS.ErrnoException).code !== "EEXIST" &&
        (error as NodeJS.ErrnoException).code !== "ENOENT"
      ) {
        throw error;
      }
    }
    return backup;
  }
}

/** 将工作区和 Codex home 绑定为非明文存储键；输入路径集合；返回 SHA256 前 24 位；不抛异常。 */
export function workspaceKey(home: string, logDirectory: string): string {
  return recoveryWorkspaceKey(home, logDirectory, vscode.workspace.workspaceFile?.toString() ?? "",
    (vscode.workspace.workspaceFolders ?? []).map(folder => folder.uri.fsPath));
}
