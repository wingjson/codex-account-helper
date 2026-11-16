import { it, expect, vi } from "vitest";
vi.mock("vscode", () => ({
  workspace: { workspaceFolders: [{ uri: { fsPath: "C:/work" } }] },
}));
import { workspaceKey } from "../src/store";
it("相同项目的不同窗口隔离恢复队列，重载后的同窗口保留归属", () => {
  const a = workspaceKey("C:/home", "C:/logs/session/window1/exthost/helper");
  const b = workspaceKey("C:/home", "C:/logs/session/window2/exthost/helper");
  expect(a).not.toBe(b);
  expect(a).toBe(
    workspaceKey("C:/home", "C:/logs/session/window1/exthost/helper"),
  );
});
