import { spawn } from "node:child_process";
import { join } from "node:path";
import { z } from "zod";
import { metadata } from "./adapters/process";

/** 按原 run UUID 核实并停止命名 Job，不根据磁盘 PID 杀进程；输入 UUID/是否要求现存 Job；无返回；非 Windows、身份或停止失败抛 Error。 */
export async function stopWorkerJob(runId: string, requireExisting: boolean): Promise<void> {
  z.string().uuid().parse(runId);
  if (process.platform !== "win32") {throw new Error("本版仅支持 Windows 原进程树核实。");}
  const output = await metadata(join(__dirname, "worker-guard.exe"), ["--stop-job", runId, ...(requireExisting ? ["--require-existing"] : [])], undefined, (cmd,args,options) => spawn(cmd,args,{...options,stdio:"pipe"}));
  const result: unknown = JSON.parse(output);
  z.object({id:z.literal(runId),stopped:z.literal(true)}).strict().parse(result);
}
