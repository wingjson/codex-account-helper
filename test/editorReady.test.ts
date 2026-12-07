import { it, expect, vi } from "vitest";
const state = vi.hoisted(() => ({
  loaded: false,
  id: "11111111-2222-3333-4444-555555555555",
}));
vi.mock("vscode", () => ({
  window: {
    tabGroups: {
      all: [
        {
          tabs: [
            {
              input: {
                viewType: "chatgpt.conversationEditor",
                uri: {
                  scheme: "openai-codex",
                  authority: "route",
                  path: `/local/${state.id}`,
                },
              },
            },
          ],
        },
      ],
    },
  },
  extensions: { getExtension: () => ({ activate: async () => undefined }) },
  Uri: {
    file: (path: string) => ({
      with: (values: object) => ({ path, ...values }),
    }),
  },
  commands: {
    executeCommand: async (
      name: string,
      uri: { path?: string },
      view: string,
      options: { preserveFocus?: boolean },
    ) => {
      state.loaded =
        name === "vscode.openWith" &&
        uri.path === `/local/${state.id}` &&
        view === "chatgpt.conversationEditor" &&
        options.preserveFocus === false;
    },
  },
}));
vi.mock("../src/bridge", () => ({
  waitForWindowSessionReady: async () => state.loaded,
  bridgeViews: async () =>
    state.loaded
      ? [
          {
            surface: "editor",
            path: `/local/${state.id}`,
            column: 1,
            composerReady: true,
          },
        ]
      : [],
}));
vi.mock("../src/services/codexNativeSessionStatus", () => ({
  waitForNativeCodexSessionReady: async () => state.loaded,
}));
import { openSession } from "../src/sessions";
it("已有标签可能尚未加载，恢复时仍须激活原编辑器再等待官方就绪", async () => {
  await expect(openSession(state.id)).resolves.toBeUndefined();
});
