import { createRequire } from "node:module";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const bridge = createRequire(import.meta.url)("../media/official-bridge.cjs");
beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

// Mirror the official per-webview timer. Only renderer_ready or disposal ends startup.
function startupFixture(visible: boolean, chat = true) {
  const listeners = new Set<() => void>();
  const panel = {
    visible, active: false,
    onDidChangeViewState(listener: () => void) {
      listeners.add(listener);
      return { dispose: () => listeners.delete(listener) };
    },
  };
  const startup = {
    disposed: false,
    timeout: undefined as NodeJS.Timeout | undefined,
    onTimeout: vi.fn(),
    start() {
      if (this.disposed || this.timeout != null) return;
      this.timeout = setTimeout(() => {
        this.timeout = undefined;
        this.onTimeout({ timeoutMs: 30000 });
      }, 30000);
    },
    handleStartupPhase(phase: string) { if (phase === "renderer_ready") this.dispose(); },
    dispose() { this.disposed = true; clearTimeout(this.timeout); this.timeout = undefined; },
  };
  const failure = startup.onTimeout;
  const register = vi.fn();
  const provider = {
    editorPanels: new Map([[panel, { isChat: chat, ready: false }]]),
    handleMessage: vi.fn(), registerClientCoordinationForWebview: register,
  };
  const subscriptions: { dispose(): void }[] = [];
  bridge.install(provider, { commands: { registerCommand: vi.fn() } }, { subscriptions });
  provider.registerClientCoordinationForWebview(panel, startup);
  expect(register).toHaveBeenCalledExactlyOnceWith(panel, startup);
  startup.start();
  return {
    startup, failure, listeners,
    show(value: boolean) {
      panel.visible = value;
      for (const listener of listeners) listener();
    },
    uninstall() {
      subscriptions.at(-1)!.dispose();
      expect(provider.registerClientCoordinationForWebview).toBe(register);
    },
  };
}

it("does not time out a background chat restored alongside a working editor", () => {
  const front = startupFixture(true);
  const back = startupFixture(false);
  vi.advanceTimersByTime(6000);
  front.startup.handleStartupPhase("renderer_ready");
  vi.advanceTimersByTime(60000);
  expect(front.failure).not.toHaveBeenCalled();
  expect(back.failure).not.toHaveBeenCalled();
  expect(back.startup.disposed).toBe(false);
  back.show(true);
  vi.advanceTimersByTime(6000);
  back.startup.handleStartupPhase("renderer_ready");
  vi.advanceTimersByTime(30000);
  expect(back.failure).not.toHaveBeenCalled();
  expect(back.listeners.size).toBe(0);
  back.uninstall();
});

it("gives a revealed chat the native startup interval and still reports a real timeout once", () => {
  const chat = startupFixture(true);
  vi.advanceTimersByTime(29000);
  chat.show(false);
  vi.advanceTimersByTime(60000);
  chat.show(true);
  vi.advanceTimersByTime(29999);
  chat.show(true); // focus changes in a visible split do not restart its deadline
  expect(chat.failure).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(chat.failure).toHaveBeenCalledExactlyOnceWith({ timeoutMs: 30000 });
  expect(chat.listeners.size).toBe(0);
});

it("does not revive a hidden chat after disposal or change unrelated panel timeouts", () => {
  const chat = startupFixture(false);
  const other = startupFixture(false, false);
  chat.startup.dispose();
  expect(chat.listeners.size).toBe(0);
  chat.show(true);
  vi.advanceTimersByTime(30000);
  expect(chat.failure).not.toHaveBeenCalled();
  expect(other.failure).toHaveBeenCalledOnce();
});
