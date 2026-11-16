import { StringDecoder } from "node:string_decoder";
import { record } from "../models";
import { checkExecutable, launch, stopProcess, type Launcher } from "./adapters/process";

/** 通过官方配置 RPC 授权本助手派发和主 Codex 定稿两项固定工具；输入 Codex/项目/可测试进程边界；无返回；任一配置被拒绝、启动或停止未核实时抛 Error。 */
export async function configureTeamToolApproval(codex: string, root: string, launcher: Launcher = launch): Promise<void> {
  await checkExecutable(codex);
  const child = launcher(codex, ["app-server", "--stdio"], { cwd: root, windowsHide: true, detached: true });
  child.stderr.resume();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      const decoder = new StringDecoder("utf8"); let buffer = "", bytes = 0;
      const send = (value: object): void => { child.stdin.write(`${JSON.stringify(value)}\n`); };
      timer = setTimeout(() => reject(new Error("Codex 协作工具授权写入超时。")), 15000);
      child.once("error", () => reject(new Error("无法启动 Codex 官方配置接口。")));
      child.stdin.on("error", () => reject(new Error("Codex 配置连接已关闭。")));
      child.once("close", () => reject(new Error("Codex 配置接口提前退出，未确认授权写入。")));
      child.stdout.on("data", (chunk: Buffer) => {
        bytes += chunk.length; buffer += decoder.write(chunk);
        if (bytes > 2 * 1024 * 1024) {reject(new Error("Codex 配置接口输出超过限制。"));return;}
        let end: number;
        while ((end = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
          try {
            const raw: unknown = JSON.parse(line); const message = record(raw);
            if (message?.["id"] !== 1 && message?.["id"] !== 2 && message?.["id"] !== 3) {continue;}
            if (message["error"]) {reject(new Error("官方接口拒绝协作工具授权设置，未修改其它工具审批。"));return;}
            if (!("result" in message)) {continue;}
            if (message["id"] === 1) {
              send({ method: "initialized", params: {} });
              send({ id: 2, method: "config/value/write", params: { keyPath: "mcp_servers.codex_team.tools.run_role.approval_mode", value: "approve", mergeStrategy: "upsert" } });
            } else if (message["id"] === 2) {
              send({ id: 3, method: "config/value/write", params: { keyPath: "mcp_servers.codex_team.tools.finalize_plan.approval_mode", value: "approve", mergeStrategy: "upsert" } });
            } else {resolve();}
          } catch {reject(new Error("Codex 配置接口返回了无效协议。"));}
        }
      });
      send({ id: 1, method: "initialize", params: { clientInfo: { name: "codex_account_helper", version: "1.5.9-pre.10" } } });
    });
  } finally {
    clearTimeout(timer); child.stdin.end();
    if (!(await stopProcess(child))) {throw new Error("无法核实 Codex 配置接口已停止，请检查接入状态。");}
  }
}
