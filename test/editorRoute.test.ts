import { it, expect, vi } from "vitest";
const ports = vi.hoisted(() => ({
  snapshot: vi.fn(),
  ready: vi.fn(async () => true),
}));
vi.mock("vscode", () => ({
  extensions: { getExtension: () => ({ activate: async () => {} }) },
  commands: { executeCommand: async () => true },
}));
vi.mock("../src/bridge", () => ({ bridgeViews: ports.snapshot }));
vi.mock("../src/services/codexNativeSessionStatus", () => ({
  waitForNativeCodexSessionReady: ports.ready,
}));
import { openSession } from "../src/sessions";
it("后台 owner 已存在也不能将未加载的编辑器误报为页面恢复成功", async () => {
  vi.useFakeTimers();
  ports.snapshot.mockResolvedValue([
    { surface: "editor", column: 2, path: undefined },
  ]);
  try {
    const result = expect(
      openSession("aaaaaaaa-1111-2222-3333-bbbbbbbbbbbb", { column: 2 }),
    ).rejects.toThrow(/页面.*就绪/);
    await vi.advanceTimersByTimeAsync(125000);
    await result;
    expect(ports.ready).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

it("编辑器只有路由、没有输入框时不能解除待恢复标记", async () => {
  vi.useFakeTimers();
  ports.ready.mockClear();
  const id = "aaaaaaaa-1111-2222-3333-bbbbbbbbbbbb";
  ports.snapshot.mockResolvedValue([
    {
      surface: "editor",
      column: 2,
      path: `/local/${id}`,
      composerReady: false,
    },
  ]);
  try {
    const result = expect(openSession(id, { column: 2 })).rejects.toThrow(
      /输入框|页面.*就绪/,
    );
    await vi.advanceTimersByTimeAsync(125000);
    await result;
    expect(ports.ready).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});
