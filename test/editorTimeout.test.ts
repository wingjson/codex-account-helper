import { it, expect, vi } from "vitest";
vi.mock("vscode", () => ({
  extensions: { getExtension: () => ({ activate: async () => {} }) },
  Uri: {
    file: (path: string) => ({ with: (extra: object) => ({ path, ...extra }) }),
  },
  commands: {
    executeCommand: async (name: string) =>
      name === "codexAccountHelper.bridge" ? false : new Promise(() => {}),
  },
}));
vi.mock("../src/services/codexNativeSessionStatus", () => ({
  waitForNativeCodexSessionReady: async () => true,
}));
import { openSession } from "../src/sessions";
it("官方打开编辑器不响应时返回明确超时，恢复器不无限等待", async () => {
  vi.useFakeTimers();
  try {
    const result = expect(
      openSession("aaaaaaaa-1111-2222-3333-bbbbbbbbbbbb"),
    ).rejects.toThrow(/超时/);
    await vi.advanceTimersByTimeAsync(41000);
    await result;
  } finally {
    vi.useRealTimers();
  }
});
