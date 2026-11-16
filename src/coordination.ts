import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { randomUUID, createHash } from "node:crypto";
import { createRequire } from "node:module";
import { setTimeout as delay } from "node:timers/promises";

/** 同目录写入、刷盘再替换；输入文件路径和 JSON 数据；完成返回 void；传播文件系统异常。 */
export async function atomicJson(file: string, value: unknown): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    const handle = await open(temporary, "wx", 0o600);
    try {
      await handle.writeFile(JSON.stringify(value, null, 2), "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temporary, file);
  } finally {
    await rm(temporary, { force: true });
  }
}

/** 只把缺失视为默认值；输入 JSON 文件和默认值；返回数据；格式/权限错误向上传播。 */
export async function readJson<T>(file: string, empty: T): Promise<T> {
  try {
    return JSON.parse(await readFile(file, "utf8")) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return empty;
    }
    throw error;
  }
}

interface LockDatabase {
  exec(sql: string): void;
  close(): void;
}
// 沿用项目内置 SQLite 能力：进程退出由操作系统释放事务锁，不自行删除“过期”锁文件。
const sqlite = createRequire(__filename)("node:sqlite") as {
  DatabaseSync: new (path: string) => LockDatabase;
};

/** 用 SQLite 事务串行化一个本机资源；输入目录/资源名/操作；返回结果；超时/文件错误抛 Error。 */
export async function withLock<T>(
  directory: string,
  name: string,
  action: () => Promise<T>,
  timeout = 25000,
): Promise<T> {
  await mkdir(directory, { recursive: true });
  const target = join(
    directory,
    `lock-${createHash("sha256").update(name).digest("hex").slice(0, 24)}.sqlite`,
  );
  const deadline = Date.now() + timeout;
  let owned: LockDatabase | undefined;
  while (true) {
    const connection = new sqlite.DatabaseSync(target);
    try {
      connection.exec(
        "PRAGMA busy_timeout=0; CREATE TABLE IF NOT EXISTS helper_lock(id INTEGER PRIMARY KEY); BEGIN IMMEDIATE",
      );
      owned = connection;
      break;
    } catch (error) {
      connection.close();
      const message = error instanceof Error ? error.message : "";
      if (!/database is locked|database is busy/i.test(message)) {
        throw error;
      }
      if (Date.now() >= deadline) {
        throw new Error("另一个窗口正在操作账号，请稍后重试。");
      }
      await delay(40);
    }
  }
  try {
    return await action();
  } finally {
    try {
      owned.exec("ROLLBACK");
    } finally {
      owned.close();
    }
  }
}
