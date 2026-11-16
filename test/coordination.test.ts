import { it, expect } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { atomicJson, withLock } from "../src/coordination";

it("多个窗口的互斥写不丢更新，异常释放锁", async () => {
  const dir = await mkdtemp(join(tmpdir(), "helper-lock-test-"));
  const file = join(dir, "counter.json");
  await atomicJson(file, 0);
  try {
    await Promise.all(
      Array.from({ length: 8 }, () =>
        withLock(dir, "state", async () => {
          const value = JSON.parse(await readFile(file, "utf8")) as number;
          await atomicJson(file, value + 1);
        }),
      ),
    );
    expect(JSON.parse(await readFile(file, "utf8"))).toBe(8);
    await expect(
      withLock(dir, "state", async () => {
        throw new Error("test");
      }),
    ).rejects.toThrow("test");
    await withLock(dir, "state", async () => {
      await writeFile(join(dir, "released"), "ok");
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
