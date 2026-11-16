import { it, expect, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type * as vscode from "vscode";
vi.mock("vscode", () => ({ workspace: { workspaceFolders: [] } }));
import { Store } from "../src/store";
it("保存轮换顺序后重新读取仍保持顺序，停用账号不丢失，非法位置不改文件", async () => {
  const directory = await mkdtemp(join(tmpdir(), "codex-order-"));
  const context = {
    globalStorageUri: { fsPath: directory },
  } as unknown as vscode.ExtensionContext;
  const store = new Store(context);
  try {
    await store.update(() => ({
      accounts: ["1", "2", "3", "4"].map((id) => ({
        id,
        accountId: id,
        email: `${id}@example.invalid`,
        enabled: id !== "2",
      })),
    }));
    await store.moveAccount("4", 0);
    expect(
      (await new Store(context).state()).accounts.map((a) => a.id),
    ).toEqual(["4", "1", "2", "3"]);
    expect((await store.state()).accounts[2]?.enabled).toBe(false);
    await expect(store.moveAccount("missing", 0)).rejects.toThrow();
    await expect(store.moveAccount("1", 9)).rejects.toThrow();
    expect((await store.state()).accounts.map((a) => a.id)).toEqual([
      "4",
      "1",
      "2",
      "3",
    ]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
