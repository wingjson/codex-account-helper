import { beforeEach, it, expect, vi } from "vitest";
import type * as vscode from "vscode";
vi.mock("../src/cockpitCredentials", () => ({ CockpitCredentials: class { load = () => Promise.resolve(undefined); } }));
const ports = vi.hoisted(() => ({
  inUse: false,
  pending: false,
  command: vi.fn(async () => {}),
  capture: vi.fn(async () => {}),
  cancel: vi.fn(async () => {}),
  write: vi.fn(async () => {}),
  snapshot: vi.fn(async () => []),
  trace: vi.fn(),
}));
vi.mock("../src/bridge", () => ({ bridgeViews: ports.snapshot, refreshOfficialAuth: async () => {} }));
vi.mock("vscode", () => ({
  commands: { executeCommand: ports.command },
  EventEmitter: class {
    event = () => ({ dispose() {} });
    fire() {}
    dispose() {}
  },
  workspace: {
    workspaceFolders: [],
    getConfiguration: () => ({ get: (_key: string, value: unknown) => value }),
    onDidChangeConfiguration: () => ({ dispose() {} }),
  },
}));
vi.mock("../src/views", () => ({
  WindowViews: class {
    inUse = async () => ports.inUse;
    hasPendingRestore = async () => ports.pending;
    capture = ports.capture;
    cancelReload = ports.cancel;
    restore = async () => 0;
  },
}));
vi.mock("../src/coordination", () => ({
  withLock: async (
    _directory: string,
    _key: string,
    action: () => Promise<unknown>,
  ) => action(),
  atomicJson: ports.write,
}));
vi.mock("../src/sessions", () => ({
  codexHome: () => "C:/fixture-only-no-credentials",
}));
import { Runtime } from "../src/runtime";
import { parseAuth } from "../src/accounts";
const target = parseAuth({ tokens: { id_token: `e30.${Buffer.from(JSON.stringify({ email: "test@example.invalid" })).toString("base64url")}.fixture`, access_token: "fixture-access", account_id: "target" } });

function instance(jobs?: {prepareCodexAuthSwitch(home:string):Promise<{id:string;home:string}|null>;finishCodexAuthSwitch(barrier:{id:string;home:string}):Promise<void>}): Runtime {
  const runtime = new Runtime({
    globalStorageUri: { fsPath: "C:/fixture-only" },
    logUri: { fsPath: "C:/logs/window1/exthost/helper" },
    workspaceState: { update: async () => {} },
    subscriptions: [],
  } as unknown as vscode.ExtensionContext,jobs,ports.trace);
  vi.spyOn(runtime.store, "state").mockResolvedValue({
    accounts: [],
    generation: "new",
    activeId: "new",
  });
  vi.spyOn(runtime, "activeId").mockResolvedValue("new");
  vi.spyOn(runtime.recovery, "prepareReload").mockResolvedValue();
  return runtime;
}
beforeEach(() => {
  ports.inUse = false;
  ports.pending = false;
  vi.clearAllMocks();
  ports.snapshot.mockReset().mockResolvedValue([]);
  ports.capture.mockImplementation(async (prepare?: boolean) => {
    if (prepare) ports.pending = true;
  });
  ports.cancel.mockImplementation(async () => {
    ports.pending = false;
  });
});
it.each([[undefined, "手动切换"], ["new", "自动切换"]] as const)(
  "任务核对失败时记录触发方式和中断步骤，不记录凭据或错误正文 %s", async (expected, source) => {
    ports.inUse = true;
    const runtime = instance();
    vi.mocked(runtime.recovery.prepareReload).mockRejectedValue(new Error("private fixture text"));
    try {
      await expect(runtime.switchAccount(target.account.id, expected)).rejects.toThrow("private fixture text");
      expect(ports.trace.mock.calls.map(([message]) => message)).toEqual([
        `${source}开始。`, `${source}已保存原页面，开始核对原任务。`, `${source}失败，最后一步为“核对并保存原任务”。`,
      ]);
      expect(ports.write).not.toHaveBeenCalled();
    } finally {runtime.dispose();}
  },
);
it("侧栏桥接缺失时，手动切号在写入认证和切换标记前失败", async () => {
  const runtime = instance();
  const update = vi.spyOn(runtime.store, "update").mockResolvedValue();
  vi.spyOn(runtime.store, "state").mockResolvedValue({ accounts: [target.account], generation: "unchanged" });
  vi.spyOn(runtime.store, "auth").mockResolvedValue(target.auth);
  vi.spyOn(runtime.store, "backupAuth").mockResolvedValue("fixture");
  ports.snapshot.mockRejectedValue(new Error("官方 Codex 侧边栏适配尚未生效"));
  try {
    await expect(runtime.switchAccount(target.account.id)).rejects.toThrow(/适配尚未生效/);
    expect(ports.write).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    expect(ports.command).not.toHaveBeenCalled();
  } finally { runtime.dispose(); }
});
it("协作任务无法停止时不写入新的认证", async () => {
  const runtime=instance({prepareCodexAuthSwitch:async()=>{throw new Error('worker still running');},finishCodexAuthSwitch:async()=>{}});
  vi.spyOn(runtime.store,'state').mockResolvedValue({accounts:[target.account]});
  vi.spyOn(runtime.store,'auth').mockResolvedValue(target.auth);
  vi.spyOn(runtime.store,'backupAuth').mockResolvedValue('fixture');vi.spyOn(runtime.store,'update').mockResolvedValue();
  try{await expect(runtime.switchAccount(target.account.id)).rejects.toThrow('worker still running');expect(ports.write).not.toHaveBeenCalled();}finally{runtime.dispose();}
});

it("显式强制切号在桥接未就绪时仍保存记录并重载，普通切号保护保留", async () => {
  const runtime = instance();
  ports.snapshot.mockRejectedValue(new Error("页面仍在加载"));
  const update = vi.spyOn(runtime.store, "update").mockResolvedValue();
  vi.spyOn(runtime.store, "state").mockResolvedValue({ accounts: [target.account] });
  vi.spyOn(runtime.store, "auth").mockResolvedValue(target.auth);
  vi.spyOn(runtime.store, "backupAuth").mockResolvedValue("fixture");
  try {
    expect(await runtime.switchAccount(target.account.id, undefined, true)).toBe(true);
    expect(ports.capture).toHaveBeenCalledWith(true, true);
    expect(ports.write).toHaveBeenCalledOnce(); expect(update).toHaveBeenCalledOnce();
    expect(ports.command).toHaveBeenCalledWith("workbench.action.reloadWindow");
  } finally { runtime.dispose(); }
});

it("自动切号不能携带强制标记绕过页面检查", async () => {
  const runtime = instance();
  try {
    await expect(runtime.switchAccount(target.account.id, "new", true)).rejects.toThrow(/手动|强制/);
    expect(ports.write).not.toHaveBeenCalled(); expect(ports.capture).not.toHaveBeenCalled();
  } finally { runtime.dispose(); }
});

it("强制切号仍须核实协作任务暂停，不覆盖无法停止的运行", async () => {
  const runtime = instance({prepareCodexAuthSwitch:async()=>{throw new Error('worker still running');},finishCodexAuthSwitch:async()=>{}});
  vi.spyOn(runtime.store, "state").mockResolvedValue({ accounts: [target.account] });
  vi.spyOn(runtime.store, "auth").mockResolvedValue(target.auth);
  try {
    await expect(runtime.switchAccount(target.account.id, undefined, true)).rejects.toThrow('worker still running');
    expect(ports.write).not.toHaveBeenCalled(); expect(ports.command).not.toHaveBeenCalled();
  } finally { runtime.dispose(); }
});

it("强制切号不会忽略原恢复记录的落盘错误", async () => {
  const runtime = instance(); ports.capture.mockRejectedValueOnce(new Error('EACCES saved views'));
  try {
    await expect(runtime.switchAccount(target.account.id, undefined, true)).rejects.toThrow('EACCES');
    expect(ports.write).not.toHaveBeenCalled();
  } finally { runtime.dispose(); }
});

it("强制操作在其它窗口已切到目标账号时仍重载本窗口", async () => {
  const runtime = instance(); vi.spyOn(runtime, "activeId").mockResolvedValue(target.account.id);
  try {
    expect(await runtime.switchAccount(target.account.id, undefined, true)).toBe(false);
    expect(ports.write).not.toHaveBeenCalled();
    expect(ports.command).toHaveBeenCalledWith("workbench.action.reloadWindow");
  } finally { runtime.dispose(); }
});

it("原对话恢复失败不再阻止显式强制操作，旧错误提示由本轮切换状态替换", async () => {
  const runtime=instance(); const failed=Promise.reject(new Error('有 2 个原对话未打开，记录已保留。'));
  void failed.catch(()=>{}); Object.assign(runtime,{restoringWork:failed,recoveryFailure:'有 2 个原对话未打开，记录已保留。'});
  vi.spyOn(runtime.store,'state').mockResolvedValue({accounts:[target.account]});
  vi.spyOn(runtime.store,'auth').mockResolvedValue(target.auth);vi.spyOn(runtime.store,'backupAuth').mockResolvedValue('fixture');vi.spyOn(runtime.store,'update').mockResolvedValue();
  try {
    expect(await runtime.switchAccount(target.account.id,undefined,true)).toBe(true);
    expect(runtime.message).toContain('账号已切换');
    expect(ports.command).toHaveBeenCalledWith('workbench.action.reloadWindow');
  } finally {runtime.dispose();}
});

it("强制操作仍在原任务暂停结果未确认时停止，不先改登录", async () => {
  const runtime=instance();vi.spyOn(runtime.recovery,'prepareReload').mockRejectedValue(new Error('原任务暂停结果未确认'));
  const auth=vi.spyOn(runtime.store,'auth');
  try {
    await expect(runtime.switchAccount(target.account.id,undefined,true)).rejects.toThrow('暂停结果未确认');
    expect(auth).not.toHaveBeenCalled();expect(ports.write).not.toHaveBeenCalled();
  } finally {runtime.dispose();}
});

it("只用Claude/Grok的窗口启动不自动打开旧Codex对话", async () => {
  const runtime = instance();
  const restore = vi.spyOn(runtime, "restoreTasks").mockResolvedValue();
  try {
    await runtime.start();
    expect(restore).not.toHaveBeenCalled();
  } finally {
    runtime.dispose();
  }
});
it("助手已明确准备的待恢复Codex窗口仍可在页面加载前恢复", async () => {
  ports.pending = true;
  const runtime = instance();
  const restore = vi.spyOn(runtime, "restoreTasks").mockResolvedValue();
  try {
    await runtime.start();
    expect(restore).toHaveBeenCalledOnce();
  } finally {
    runtime.dispose();
  }
});
it("非Codex窗口跳过监控；之后打开Codex仍能处理错过的换号事件", async () => {
  const runtime = instance();
  Object.assign(runtime, {
    initializing: false,
    currentId: "old",
    seenGeneration: "old",
  });
  const reload = vi.spyOn(runtime, "reload").mockResolvedValue();
  const refresh = vi.spyOn(runtime, "refreshAll").mockResolvedValue();
  const tick = (runtime as unknown as { tick(): Promise<void> }).tick.bind(
    runtime,
  );
  try {
    await tick();
    expect(reload).not.toHaveBeenCalled();
    expect(refresh).not.toHaveBeenCalled();
    expect(ports.capture).not.toHaveBeenCalled();
    ports.inUse = true;
    await tick();
    expect(reload).toHaveBeenCalledOnce();
  } finally {
    runtime.dispose();
  }
});
it("没有Codex页面时，即使收到重载请求也不执行整窗重载", async () => {
  const runtime = instance();
  try {
    await runtime.reload();
    expect(ports.capture).not.toHaveBeenCalled();
    expect(ports.command).not.toHaveBeenCalledWith(
      "workbench.action.reloadWindow",
    );
  } finally {
    runtime.dispose();
  }
});
it("准备期间关闭最后的Codex页面后不重载Claude/Grok窗口", async () => {
  const runtime = instance();
  vi.spyOn(runtime.views, "inUse")
    .mockResolvedValueOnce(true)
    .mockResolvedValue(false);
  try {
    await runtime.reload();
    expect(ports.command).not.toHaveBeenCalledWith(
      "workbench.action.reloadWindow",
    );
    expect(ports.pending).toBe(false);
    const next = instance();
    const restore = vi.spyOn(next, "restoreTasks").mockResolvedValue();
    try {
      await next.start();
      expect(restore).not.toHaveBeenCalled();
    } finally {
      next.dispose();
    }
  } finally {
    runtime.dispose();
  }
});
it("自动切号在页面已关闭时不读取或写入凭据，显式手动切号仍允许", async () => {
  const runtime = instance();
  const auth = vi.spyOn(runtime.store, "auth").mockResolvedValue(target.auth);
  vi.spyOn(runtime.store, "backupAuth").mockResolvedValue("fixture");
  vi.spyOn(runtime.store, "update").mockResolvedValue();
  vi.spyOn(runtime.store, "state").mockResolvedValue({
    accounts: [{ ...target.account, id: "new" }, target.account],
  });
  try {
    expect(await runtime.switchAccount(target.account.id, "new")).toBe(false);
    expect(auth).not.toHaveBeenCalled();
    expect(ports.write).not.toHaveBeenCalled();
    ports.inUse = true;
    vi.spyOn(runtime.store, "backupAuth").mockImplementation(async () => {
      ports.inUse = false;
      return "fixture";
    });
    expect(await runtime.switchAccount(target.account.id, "new")).toBe(false);
    expect(runtime.store.backupAuth).toHaveBeenCalledOnce();
    expect(ports.write).not.toHaveBeenCalled();
    expect(ports.pending).toBe(false);
    auth.mockClear();
    expect(await runtime.switchAccount(target.account.id)).toBe(true);
    expect(auth).toHaveBeenCalledWith(target.account.id);
    expect(ports.command).not.toHaveBeenCalledWith(
      "workbench.action.reloadWindow",
    );
  } finally {
    runtime.dispose();
  }
});

it("等待中的原恢复失败不会覆盖强制切换的新状态", async () => {
  const runtime = instance();
  let finishRestore: () => void = () => { throw new Error("恢复尚未等待"); };
  const restoring = new Promise<void>((_resolve, reject) => {
    finishRestore = () => {
      Object.assign(runtime, { recoveryFailure: "原侧边栏会话尚未就绪" });
      reject(new Error("原侧边栏会话尚未就绪"));
    };
  });
  void restoring.catch(() => {});
  Object.assign(runtime, { restoringWork: restoring });
  vi.spyOn(runtime.store, "state").mockResolvedValue({ accounts: [target.account] });
  vi.spyOn(runtime.store, "auth").mockResolvedValue(target.auth);
  vi.spyOn(runtime.store, "backupAuth").mockResolvedValue("fixture");
  vi.spyOn(runtime.store, "update").mockResolvedValue();
  try {
    const switching = runtime.switchAccount(target.account.id, undefined, true);
    await vi.waitFor(() => expect(runtime.message).toContain("正在强制切换"));
    finishRestore();
    expect(await switching).toBe(true);
    expect(runtime.message).toContain("账号已切换");
    expect(ports.command).toHaveBeenCalledWith("workbench.action.reloadWindow");
  } finally { runtime.dispose(); }
});
