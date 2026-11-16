import { EventEmitter } from "node:events";
/** 当前进程内官方运行状态通知，不存储对话正文。 */
export const nativeEvents = new EventEmitter();
/** 转发上游 IPC 的运行状态；输入官方目录/会话/运行状态；无返回；不抛约定异常。 */
export function recordNativeSessionStatus(
  home: string,
  id: string,
  running: boolean | undefined,
): void {
  nativeEvents.emit("status", { home, id, running });
}
