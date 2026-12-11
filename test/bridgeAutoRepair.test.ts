import { beforeEach, expect, it, vi } from "vitest";
const ports = vi.hoisted(() => ({ commands: vi.fn(), activate: vi.fn(), install: vi.fn(), execute: vi.fn(), active: false }));
vi.mock("vscode", () => ({
  commands: { getCommands: ports.commands, executeCommand: ports.execute },
  extensions: { getExtension: (id: string) => id === "openai.chatgpt" ? { extensionPath: "official", isActive: ports.active, activate: ports.activate } : { extensionPath: "helper" } },
}));
vi.mock("../src/bridgePatch", () => ({ installOfficialBridge: ports.install }));
import { bridgeViews } from "../src/bridge";
beforeEach(() => {vi.resetAllMocks(); ports.active = false; ports.commands.mockResolvedValue([]);});
it("activates the newly patched provider before a manual switch continues", async () => {
  ports.activate.mockImplementation(() => ports.commands.mockResolvedValue(["codexAccountHelper.bridge"]));
  ports.execute.mockResolvedValue({version: 2, views: []});
  await expect(bridgeViews(true)).resolves.toEqual([]);
  expect(ports.install).toHaveBeenCalledWith("official", "helper");
});
it("keeps a loaded host pending reload and reports unsupported updates precisely", async () => {
  ports.active = true;
  await expect(bridgeViews(true)).rejects.toThrow(/重载/);
  ports.install.mockRejectedValueOnce(new Error("unsupported structure"));
  await expect(bridgeViews(true)).rejects.toThrow("unsupported structure");
  expect(ports.execute).not.toHaveBeenCalled();
});
it("does not trigger adapter writes from background checks", async () => {
  await expect(bridgeViews()).rejects.toThrow(/尚未连接/);
  expect(ports.install).not.toHaveBeenCalled();
});
