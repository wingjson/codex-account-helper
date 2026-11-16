/** 带超时和取消等待已有异步操作；输入 Promise/毫秒/中文错误/取消信号；返回结果；传播失败或超时。 */
export async function waitWithin<T>(
  work: Promise<T>,
  timeoutMs: number,
  message: string,
  signal?: AbortSignal,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abort: (() => void) | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        abort = () => reject(new Error("操作已取消。"));
        if (signal?.aborted) {
          abort();
          return;
        }
        signal?.addEventListener("abort", abort, { once: true });
        timer = setTimeout(() => reject(new Error(message)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
    if (abort) {
      signal?.removeEventListener("abort", abort);
    }
  }
}
