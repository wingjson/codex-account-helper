import * as vscode from "vscode";
import { spawn } from "node:child_process";
import { request } from "node:http";
import { join } from "node:path";
import { record } from "./models";

/** 官方插件提供的本机服务地址和防跨站请求凭据，仅留在宿主内存。 */
interface Endpoint {
  /** 插件自身启动的本机 HTTP 端口，范围 1–65535。 */ port: number;
  /** 官方 activate() 返回的本机 CSRF 凭据。 */ csrf: string;
}

/** 一个模型组返回的单个额度窗口。 */
export interface AntigravityBucket {
  /** 官方窗口标签，五小时及每周映射为中文。 */ label: string;
  /** 剩余百分比，范围 0–100；额度以次数计时缺失。 */ remaining?: number;
  /** 官方给出的剩余次数，按比例计时缺失。 */ amount?: number;
  /** 该窗口的重置 Unix 秒；未知时缺失。 */ resetAt?: number;
}

/** 当前账号最后一次从官方取得的模型组额度。 */
export interface AntigravityQuota {
  /** 官方模型组及各自额度窗口。 */ groups: {name: string; buckets: AntigravityBucket[]}[];
  /** 成功读取额度的 Unix 毫秒。 */ checkedAt: number;
}

/** 从官方本机 RPC 的响应中提取额度展示字段，保留官方返回的 0 和缺失重置时间。 */
export function parseAntigravityQuota(value: unknown): AntigravityQuota {
  const groups = record(record(value)?.["response"])?.["groups"];
  if (!Array.isArray(groups)) {throw new Error("Antigravity 未返回模型额度。");}
  const result: AntigravityQuota["groups"] = [];
  for (const group of groups as unknown[]) {
    const row = record(group);
    const name = row?.["displayName"], buckets = row?.["buckets"];
    if (typeof name !== "string" || !name.trim() || !Array.isArray(buckets)) {continue;}
    const windows: AntigravityBucket[] = [];
    for (const bucket of buckets as unknown[]) {
      const item = record(bucket);
      if (!item || item["disabled"] === true) {continue;}
      const fraction = item["remainingFraction"], amount = item["remainingAmount"];
      const remaining = typeof fraction === "number" && Number.isFinite(fraction) && fraction >= 0 && fraction <= 1
        ? fraction * 100 : undefined;
      const rawCount = typeof amount === "string" && /^\d+$/.test(amount) ? Number(amount) : amount;
      const count = typeof rawCount === "number" && Number.isSafeInteger(rawCount) && rawCount >= 0 ? rawCount : undefined;
      if (remaining === undefined && count === undefined) {continue;}
      const window = item["window"], title = item["displayName"], reset = item["resetTime"];
      const resetAt = typeof reset === "string" ? Date.parse(reset) : NaN;
      windows.push({
        label: window === "5h" ? "五小时" : window === "weekly" ? "每周"
          : typeof title === "string" && title.trim() ? title.slice(0, 100) : "剩余额度",
        remaining, amount: remaining === undefined ? count : undefined,
        resetAt: Number.isFinite(resetAt) ? resetAt / 1000 : undefined,
      });
    }
    if (windows.length) {result.push({name: name.slice(0, 100), buckets: windows});}
  }
  if (!result.length) {throw new Error("Antigravity 未返回可用的额度窗口。");}
  return {groups: result, checkedAt: Date.now()};
}

/** Antigravity 当前原生登录状态，只包含展示数据。 */
export interface AntigravityStatus {
  /** 官方已确认的个人账号邮箱；未登录时缺失。 */ email?: string;
  /** 官方套餐名；账号状态未提供时缺失。 */ plan?: string;
  /** 本次取得的模型组额度；未查询或失败时缺失。 */ quota?: AntigravityQuota;
  /** 查询额度失败；已确认的登录身份仍然可用。 */ quotaUnavailable?: true;
}

/** 本机原生接口，便于隔离测试账号操作。 */
export interface AntigravityPort {
  /** 读取专属安全存储原文；返回 JSON 或不存在时 null；权限错误传播。 */ read(): Promise<string | null>;
  /** 条件替换原生凭据；expected 为刚读到的原文或 null；无返回；并发变化和写入失败抛 Error。 */ exchange(expected: string | null, value: string): Promise<void>;
  /** 查询当前身份及可选额度；includeQuota 默认 false；返回状态；身份读取错误传播。 */ status(includeQuota?: boolean): Promise<AntigravityStatus>;
  /** 核对本窗口任务和其它 AGY 进程；无输入；返回 void；有运行任务或未知状态时抛 Error。 */ assertIdle(): Promise<void>;
  /** 打开官方登录入口；无输入/返回；官方命令失败传播。 */ signIn(): Promise<void>;
  /** 调用官方退出命令；无输入/返回；官方命令失败传播。 */ signOut(): Promise<void>;
  /** 重载本窗口应用凭据；无输入/返回；VS Code 错误传播。 */ reload(): Promise<void>;
}

/** 对接 VS Code 版 Antigravity，使用官方导出的端口及精确的原生凭据槽。 */
export class AntigravityNative implements AntigravityPort {
  /** 输入助手安装目录回调及可选重载回调；默认执行 VS Code 重载；无返回，不启动插件或读取凭据，不抛约定异常。 */
  constructor(private readonly extensionRoot: () => string,
    private readonly reloadWindow: () => Promise<void> = async () => {await vscode.commands.executeCommand("workbench.action.reloadWindow");}) {}

  /** 激活已安装插件并校验公开本机地址；无输入；返回端点；缺失/格式错误抛脱敏 Error。 */
  private async endpoint(): Promise<Endpoint> {
    const extension = vscode.extensions.getExtension<unknown>("google.google-antigravity");
    if (!extension) {throw new Error("请先安装 VS Code 版 Google Antigravity。");}
    const api = record(await extension.activate());
    const port = api?.["port"], csrf = api?.["csrfToken"];
    if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535 ||
      typeof csrf !== "string" || !csrf || csrf.length > 1024) {
      throw new Error("Antigravity 本机服务尚未就绪或接口已变化，请先打开其侧栏。");
    }
    return { port, csrf };
  }

  /** 调用已核对的只读原生 RPC；输入端点与固定方法；返回 JSON 对象；超时/协议错误抛脱敏 Error。 */
  private rpc(endpoint: Endpoint, method: "GetAuthStatus" | "GetUserStatus" | "GetAllCascadeTrajectories" | "RetrieveUserQuotaSummary"): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      const fail = (): void => reject(new Error("无法读取 Antigravity 原生状态，请检查其侧栏并重试。"));
      const req = request({
        hostname: "127.0.0.1", port: endpoint.port,
        path: "/exa.language_server_pb.LanguageServerService/" + method, method: "POST",
        headers: { "Content-Type": "application/json", "Content-Length": "2", "x-codeium-csrf-token": endpoint.csrf },
      }, response => {
        let text = "";
        response.setEncoding("utf8");
        response.on("data", (chunk: string) => {
          text += chunk;
          if (text.length > 4 * 1024 * 1024) {response.destroy(); fail();}
        });
        response.on("error", fail);
        response.on("end", () => {
          if (response.statusCode !== 200) {fail(); return;}
          try {
            const result = record(JSON.parse(text) as unknown);
            if (!result) {fail(); return;}
            resolve(result);
          } catch {fail();}
        });
      });
      req.on("error", fail);
      req.setTimeout(12000, () => {req.destroy(); fail();});
      req.end("{}");
    });
  }

  /** 运行限于 Antigravity 槽的原生安全存储桥；输入结构化操作，经 stdin 传递凭据；返回结果；失败抛脱敏 Error。 */
  private keyring(input: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (process.platform !== "win32") {return Promise.reject(new Error("此 Antigravity 账号管理目前支持 Windows。"));}
    return new Promise((resolve, reject) => {
      const child = spawn("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
        "-File", join(this.extensionRoot(), "media", "antigravity-keyring.ps1")], { windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
      const fail = (): void => reject(new Error(input["action"] === "check"
        ? "无法确认本窗口的 Antigravity 进程。请打开官方侧栏，等加载完成后重试。"
        : "Antigravity 安全存储操作失败，请检查 Windows 凭据管理器。"));
      let text = "";
      const timer = setTimeout(() => {child.kill(); fail();}, 15000);
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {text += chunk; if (text.length > 256 * 1024) {child.kill(); fail();}});
      child.on("error", () => {clearTimeout(timer); fail();});
      child.stdin.on("error", fail);
      child.on("close", code => {
        clearTimeout(timer);
        if (code !== 0) {fail(); return;}
        try {
          const result = record(JSON.parse(text.replace(/^\uFEFF/, "")) as unknown);
          if (!result) {fail(); return;}
          if (result["error"] === "changed") {reject(new Error("Antigravity 登录已被另一进程更新，请刷新后重试。")); return;}
          if (result["error"] === "otherAgent") {reject(new Error("协作工具正在使用 Antigravity。请等任务结束或模型列表加载完成后重试，无需关闭当前窗口。")); return;}
          if (result["error"] === "otherWindow") {reject(new Error("另一个窗口正在使用 Antigravity。请等任务结束并关闭那个窗口后重试。")); return;}
          if (result["error"] === "busy") {reject(new Error("还有其他 Antigravity 进程。请等协作任务或命令结束后重试。如有其他窗口仍在使用它，请先关闭那些窗口。")); return;}
          if (input["action"] === "check" && result["ok"] !== true) {fail(); return;}
          if (result["error"]) {fail(); return;}
          resolve(result);
        } catch {fail();}
      });
      child.stdin.end(JSON.stringify(input));
    });
  }

  /** 读取当前专属凭据；无输入；返回原文或 null；安全存储与协议错误传播。 */
  async read(): Promise<string | null> {
    const value = (await this.keyring({ action: "read" }))["profile"];
    if (value !== null && typeof value !== "string") {throw new Error("Antigravity 安全存储响应格式无效。");}
    return value;
  }
  /** 在凭据未被更新时替换原生登录；输入预期旧值和目标原文；无返回；存储/并发错误传播。 */
  async exchange(expected: string | null, value: string): Promise<void> {
    await this.keyring({ action: "write", expected, profile: value });
  }
  /** 只读确认当前登录；可选查询官方额度；返回身份和套餐，额度失败单独标记；身份错误传播。 */
  async status(includeQuota = false): Promise<AntigravityStatus> {
    const endpoint = await this.endpoint();
    const reply = await this.rpc(endpoint, "GetAuthStatus");
    const value = reply["authResult"];
    // Protobuf JSON omits the default false boolean, including on a signed-out service.
    if (value === undefined) {return {};}
    const result = record(value);
    if (!result) {throw new Error("Antigravity 登录状态格式已变化。");}
    const valid = result["hasValidAuth"];
    if (valid === undefined || valid === false) {return {};}
    if (valid !== true) {throw new Error("Antigravity 尚未确认登录状态。");}
    const user = record((await this.rpc(endpoint, "GetUserStatus"))["userStatus"]);
    const email = user?.["email"];
    if (typeof email !== "string" || !email.trim()) {throw new Error("Antigravity 尚未提供当前账号身份。");}
    const plan = record(record(user?.["planStatus"])?.["planInfo"])?.["planName"];
    const status: AntigravityStatus = {email};
    if (typeof plan === "string" && plan.trim()) {status.plan = plan.trim().slice(0, 100);}
    if (!includeQuota) {return status;}
    try {
      status.quota = parseAntigravityQuota(await this.rpc(endpoint, "RetrieveUserQuotaSummary"));
    } catch {
      status.quotaUnavailable = true;
      return status;
    }
    const latest = record((await this.rpc(endpoint, "GetUserStatus"))["userStatus"])?.["email"];
    if (typeof latest !== "string" || latest.toLowerCase() !== email.toLowerCase()) {
      throw new Error("Antigravity 在查询中切换了账号，请刷新后重试。");
    }
    return status;
  }
  /** 核对本机其它进程和当前会话状态；无输入/返回；运行中或协议变化时拒绝切号。 */
  async assertIdle(): Promise<void> {
    const endpoint = await this.endpoint();
    await this.keyring({ action: "check", port: endpoint.port });
    const result = await this.rpc(endpoint, "GetAllCascadeTrajectories");
    const summaries = result["trajectorySummaries"];
    if (summaries === undefined) {return;}
    const rows = record(summaries);
    if (!rows) {throw new Error("无法确认 Antigravity 任务状态，请稍后重试。");}
    for (const value of Object.values(rows)) {
      const row = record(value), status = row?.["status"];
      if (!row || (status !== undefined && (typeof status !== "string" || !["CASCADE_RUN_STATUS_UNSPECIFIED", "CASCADE_RUN_STATUS_IDLE", "CASCADE_RUN_STATUS_RUNNING", "CASCADE_RUN_STATUS_CANCELING", "CASCADE_RUN_STATUS_BUSY"].includes(status)))) {
        throw new Error("Antigravity 任务状态格式已变化，暂时无法确认可安全切换。");
      }
      if ((typeof status === "string" && !["CASCADE_RUN_STATUS_UNSPECIFIED", "CASCADE_RUN_STATUS_IDLE"].includes(status)) ||
        row["notFullyIdle"] === true || row["hasRunningSubagents"] === true || row["hasActiveChildren"] === true ||
        (typeof row["backgroundTaskCount"] === "number" && row["backgroundTaskCount"] > 0)) {
        throw new Error("Antigravity 还有任务在运行，请先完成或停止任务，再切换账号。");
      }
    }
  }
  /** 打开官方个人账号登录界面；无输入/返回；命令错误传播。 */
  async signIn(): Promise<void> {await vscode.commands.executeCommand("antigravity.signIn");}
  /** 通过官方入口退出当前账号；无输入/返回；命令错误传播。 */
  async signOut(): Promise<void> {await vscode.commands.executeCommand("antigravity.signOut");}
  /** 重载本窗口以重新加载原生登录；无输入/返回；命令错误传播。 */
  async reload(): Promise<void> {await this.reloadWindow();}
}
