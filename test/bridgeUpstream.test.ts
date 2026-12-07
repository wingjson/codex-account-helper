import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { runInNewContext } from "node:vm";
import { installOfficialBridge } from "../src/bridgePatch";

const failure = vi.hoisted(() => ({ target: "", fired: false }));
vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  return {
    ...fs,
    rename: async (from: string, to: string) => {
      if (to === failure.target && !failure.fired) {
        failure.fired = true;
        throw Object.assign(new Error("controlled rename failure"), { code: "EACCES" });
      }
      return fs.rename(from, to);
    },
  };
});

const workspace = resolve(".superpowers/sdd/2026-11-13-official-history");
const upstream = process.env["CODEX_BRIDGE_UPSTREAM"] ?? join(workspace, "upstream");
const provider = "out/extension.js";
const bus = "webview/assets/app-initial-4f253310bfcc.js";
const router = "webview/assets/app-initial-2d019a54be8b.js";
const preloader = "webview/assets/app-initial-b08bdfd65b1f.js";
const newPage = "webview/assets/new-thread-panel-page-fe43df61b3f4.js";
const queue = "webview/assets/app-initial-e6da8d1cfed0.js";
const files = [provider, bus, router, newPage];
const bridgePath = "out/codex-helper-bridge.cjs";

// Upstream artifacts stay outside git; an explicitly supplied invalid fixture must fail.
// Three install/restore passes take ~27s on the Windows filesystem; keep the unit-suite budget unchanged.
describe.skipIf(!process.env["CODEX_BRIDGE_UPSTREAM"] && !existsSync(join(upstream, provider)))("verified official 26.1111.21308 artifacts", { timeout: 60_000 }, () => {
  let root = "";
  beforeEach(async () => {
    failure.target = "";
    failure.fired = false;
    await mkdir(workspace, { recursive: true });
    root = await mkdtemp(join(workspace, "bridge-test-"));
    for (const name of ["package.json", ...files, preloader]) {
      await mkdir(join(root, name, ".."), { recursive: true });
      await cp(join(upstream, name), join(root, name));
    }
  });
  afterEach(async () => {
    failure.target = "";
    await rm(root, { recursive: true, force: true });
  });

  it("installs against the actual new bundle, preserves originals and is idempotent", async () => {
    expect(await installOfficialBridge(root, process.cwd())).toBe(true);
    for (const file of files) {
      const original = await readFile(join(upstream, file));
      expect((await readFile(join(root, ".codex-helper-backup", file))).equals(original)).toBe(true);
      expect((await readFile(join(root, file))).equals(original)).toBe(false);
    }
    expect((await readFile(join(root, bridgePath))).equals(await readFile("media/official-bridge.cjs"))).toBe(true);
    expect(await installOfficialBridge(root, process.cwd())).toBe(false);
    // The documented removal path reinstalls the official artifacts; no private remove API.
    for (const file of files) await cp(join(upstream, file), join(root, file));
    await rm(join(root, bridgePath));
    for (const file of files) expect((await readFile(join(root, file))).equals(await readFile(join(upstream, file)))).toBe(true);
    expect(await installOfficialBridge(root, process.cwd())).toBe(true);
  });

  it.each(["26.1021.22027", "26.51021.22027"])("rejects unsupported version %s without touching artifacts", async (version) => {
    await writeFile(join(root, "package.json"), JSON.stringify({ version }));
    await expect(installOfficialBridge(root, process.cwd())).rejects.toThrow(/版本/);
    expect(existsSync(join(root, bridgePath))).toBe(false);
    expect(existsSync(join(root, ".codex-helper-backup"))).toBe(false);
  });

  it("validates every artifact before creating backups or writing bridge files", async () => {
    await writeFile(join(root, router), (await readFile(join(root, router), "utf8")) + "// foreign edit");
    await expect(installOfficialBridge(root, process.cwd())).rejects.toThrow(/修改|版本/);
    expect(existsSync(join(root, bridgePath))).toBe(false);
    expect(existsSync(join(root, ".codex-helper-backup"))).toBe(false);
    expect((await readFile(join(root, provider))).equals(await readFile(join(upstream, provider)))).toBe(true);
  });

  it("refuses a conflicting backup and preserves the prior bridge", async () => {
    await mkdir(join(root, ".codex-helper-backup/out"), { recursive: true });
    await writeFile(join(root, ".codex-helper-backup", provider), "unowned backup");
    await writeFile(join(root, bridgePath), "prior bridge");
    await expect(installOfficialBridge(root, process.cwd())).rejects.toThrow();
    expect(await readFile(join(root, bridgePath), "utf8")).toBe("prior bridge");
    expect(await readFile(join(root, ".codex-helper-backup", provider), "utf8")).toBe("unowned backup");
    for (const file of files) expect((await readFile(join(root, file))).equals(await readFile(join(upstream, file)))).toBe(true);
  });

  it.each([false, true])("restores all files after the final rename fails, prior bridge=%s", async (prior) => {
    if (prior) await writeFile(join(root, bridgePath), "prior bridge");
    failure.target = join(root, newPage);
    await expect(installOfficialBridge(root, process.cwd())).rejects.toThrow("controlled rename failure");
    expect(failure.fired).toBe(true);
    for (const file of files) {
      const original = await readFile(join(upstream, file));
      expect((await readFile(join(root, file))).equals(original)).toBe(true);
      expect((await readFile(join(root, ".codex-helper-backup", file))).equals(original)).toBe(true);
    }
    if (prior) expect(await readFile(join(root, bridgePath), "utf8")).toBe("prior bridge");
    else expect(existsSync(join(root, bridgePath))).toBe(false);
    expect(await installOfficialBridge(root, process.cwd())).toBe(true);
  });

  it("rejects unknown edits to an already-installed artifact without overwriting them", async () => {
    await installOfficialBridge(root, process.cwd());
    const edited = (await readFile(join(root, bus), "utf8")) + "// user change";
    await writeFile(join(root, bus), edited);
    await expect(installOfficialBridge(root, process.cwd())).rejects.toThrow(/修改/);
    expect(await readFile(join(root, bus), "utf8")).toBe(edited);
  });

  it("preserves the new native preloader with its existing linear link lookup", async () => {
    const original = await readFile(join(root, preloader), "utf8");
    await installOfficialBridge(root, process.cwd());
    expect(await readFile(join(root, preloader), "utf8")).toBe(original);
    expect(original).toContain("e={all:new Set,styles:new Set}");
    expect(original).toContain("if((i?e.styles:e.all).has(r.href))return");
  });

  it.each([false, true])("renders one official history header above the unchanged new-panel composer, compact=%s", async compact => {
    await installOfficialBridge(root, process.cwd());
    const text = await readFile(join(root, newPage), "utf8");
    const begin = text.indexOf("function j(){");
    const end = text.indexOf("function M(", begin);
    expect(begin).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(begin);
    interface Element {
      type: unknown;
      props: { children?: Element | Element[]; selectedProject?: object };
    }
    const nativeHeader = Symbol("official Header");
    const composer = Symbol("official composer");
    const project = { id: "fixture-project" };
    const context = {
      P: { c: (size: number) => Array<unknown>(size).fill(Symbol.for("react.memo_cache_sentinel")) },
      t: () => ({ formatMessage: () => "Main content" }),
      n: () => project, _: {}, T: () => compact, m: {},
      g: { isRecording: () => false }, x: Symbol("first paint"), N: () => {},
      o: (...values: string[]) => values.join(" "), w: "native-footer",
      b: Symbol("page frame"), A: Symbol("native announcements"), u: Symbol("composer context"),
      O: composer, M: () => {}, codexHelperNativeHeader: nativeHeader,
      F: {
        jsx: (type: unknown, props: Element["props"]): Element => ({ type, props }),
        jsxs: (type: unknown, props: Element["props"]): Element => ({ type, props }),
      },
      result: undefined as Element | undefined,
    };
    // Execute the actual patched page, replacing only React and application hook boundaries.
    runInNewContext(text.slice(begin, end) + "\nglobalThis.result=j();", context);
    const elements: Element[] = [];
    const visit = (value: Element | Element[] | undefined): void => {
      if (!value) return;
      if (Array.isArray(value)) { value.forEach(visit); return; }
      elements.push(value);
      visit(value.props.children);
    };
    visit(context.result);
    expect(elements.filter(element => element.type === nativeHeader)).toHaveLength(1);
    expect(elements.filter(element => element.type === composer)).toHaveLength(1);
    expect(elements.find(element => element.type === composer)?.props.selectedProject).toBe(project);
    const headerContainer = elements.find(element => Array.isArray(element.props.children)
      && element.props.children[0]?.type === nativeHeader);
    expect(headerContainer).toBeDefined();
    expect(text).toContain('import{Header as codexHelperNativeHeader}from"./header-4710c519c2f0.js";');
  });

  it("executes patched upstream Router and message bus with fresh route/readiness probes", async () => {
    await installOfficialBridge(root, process.cwd());
    const text = await readFile(join(root, bus), "utf8");
    const routerText = await readFile(join(root, router), "utf8");
    const init = text.slice(text.indexOf("function dg(){"), text.indexOf("function Iot("));
    const delivery = text.slice(text.indexOf("deliverOrBufferMessage(e){"), text.indexOf("handleMessage(e){", text.indexOf("deliverOrBufferMessage(e){")));
    const location = routerText.slice(routerText.indexOf("function YJ(){"), routerText.indexOf("function tJt(){"));
    const messages: Record<string, unknown>[] = [];
    const forwarded: unknown[] = [];
    let path = "/first-run";
    let visible = false;
    let composer = false;
    const context = {
      acquireVsCodeApi: () => ({ postMessage: (message: Record<string, unknown>) => messages.push(message) }),
      e: (initialize: () => void) => { let initialized = false; return () => { if (!initialized) { initialized = true; initialize(); } }; },
      document: {
        hidden: false,
        querySelectorAll: (selector: string) => [{ getClientRects: () => (selector === "button" ? visible : composer) ? [{}] : [] }],
      },
      queueMicrotask: (callback: () => void) => callback(),
      ug: undefined,
      iY: { useContext: () => ({ location: { pathname: path } }) },
      AY: {},
      JJ: () => true,
      xJ: (condition: boolean) => { if (!condition) throw Error("outside Router"); },
      Qot: new Set(),
      reportError: (error: unknown) => { throw error; },
      forwarded,
    };
    // Execute the real patched upstream methods, with only browser/React boundaries supplied.
    runInNewContext(`var ug;${init};dg();globalThis.bus=new class{hostMessageInterceptors=new Set;handlers=new Map;handledBufferedMessages=new WeakSet;bufferedMessages=new Map;${delivery}deliverMessage(type,message){forwarded.push({type,message})}}`, context);
    const probe = (requestId: string) => runInNewContext(`bus.deliverOrBufferMessage({type:"codex-helper-probe",requestId:${JSON.stringify(requestId)}})`, context);
    const reportLocation = () => runInNewContext(`(()=>{const c=(condition)=>{if(!condition)throw Error("outside Router")};${location};return YJ()})()`, context);
    reportLocation();
    probe("loading");
    expect(messages.at(-1)).toMatchObject({ path: "/first-run", requestId: "loading", shellReady: false, composerReady: false });
    path = "/local/aaaaaaaa-1111-2222-3333-bbbbbbbbbbbb";
    visible = true;
    composer = true;
    reportLocation();
    probe("ready");
    expect(messages.at(-1)).toMatchObject({ path, requestId: "ready", visible: true, shellReady: true, composerReady: true });
    composer = false;
    probe("fresh");
    expect(messages.at(-1)).toMatchObject({ path, requestId: "fresh", composerReady: false });
    runInNewContext('bus.deliverOrBufferMessage({type:"ordinary",value:7})', context);
    expect(forwarded).toEqual([{ type: "ordinary", message: { type: "ordinary", value: 7 } }]);
  });

  it("slow startup retains the live HTML without marking a renderer ready", async () => {
    await installOfficialBridge(root, process.cwd());
    const text = await readFile(join(root, provider), "utf8");
    const begin = text.indexOf("let s=new E2(");
    const end = text.indexOf(";this.registerClientCoordinationForWebview", begin);
    let timeout: (value: object) => void = () => { throw Error("missing timeout callback"); };
    const page = { html: "live upstream page" };
    const errors: unknown[] = [];
    const context = {
      E2: class { constructor(callback: typeof timeout) { timeout = callback; } },
      r: "sidebar",
      e: page,
      logger: { error: (...args: unknown[]) => errors.push(args) },
      extensionVersion: "26.1111.21308",
    };
    runInNewContext(`(function(){${text.slice(begin, end)}}).call(this)`, context);
    timeout({ timeoutMs: 30000 });
    expect(page.html).toBe("live upstream page");
    expect(errors).toHaveLength(1);
  });
});

const currentUpstream = process.env["CODEX_BRIDGE_UPSTREAM_CURRENT"];

it.skipIf(!currentUpstream)("restores route probes on the reviewed official 26.1117.41037 bundle", async () => {
  const currentBus = "webview/assets/app-initial-83cfc9b74f22.js";
  const currentRouter = "webview/assets/app-initial-30fc13281a3b.js";
  const assets = [provider, currentBus, currentRouter];
  await mkdir(workspace, { recursive: true });
  const root = await mkdtemp(join(workspace, "bridge-current-"));
  try {
    for (const file of ["package.json", ...assets]) {
      await mkdir(join(root, file, ".."), { recursive: true });
      await cp(join(currentUpstream!, file), join(root, file));
    }
    expect(await installOfficialBridge(root, process.cwd())).toBe(true);
    expect(await installOfficialBridge(root, process.cwd())).toBe(false);
    for (const file of assets) {
      expect((await readFile(join(root, ".codex-helper-backup", file))).equals(await readFile(join(currentUpstream!, file)))).toBe(true);
    }
    const host = await readFile(join(root, provider), "utf8");
    const setup = 'require("./codex-helper-bridge.cjs").install(H,Rr,e);let te=new Y$(H,q);';
    const start = host.indexOf(setup);
    expect(start).toBeGreaterThan(0);
    expect(start).toBeLessThan(host.indexOf("registerWebviewViewProvider(Hy.viewType,H", start));
    const installed = vi.fn();
    const bindings = { H: {}, Rr: {}, e: { subscriptions: [] }, Y$: class {}, q: {}, require: () => ({ install: installed }) };
    runInNewContext(setup, bindings);
    expect(installed).toHaveBeenCalledExactlyOnceWith(bindings.H, bindings.Rr, bindings.e);

    const busText = await readFile(join(root, currentBus), "utf8");
    const installStart = busText.indexOf("function xg(){");
    const installEnd = busText.indexOf("function Glt(", installStart);
    const messageStart = busText.indexOf("deliverOrBufferMessage(e){");
    const messageEnd = busText.indexOf("handleMessage(e){", messageStart);
    const router = await readFile(join(root, currentRouter), "utf8");
    const routerStart = router.indexOf("function xJ(){");
    const routerEnd = router.indexOf("function JYt(){", routerStart);
    expect(installStart).toBeGreaterThan(0);
    expect(messageStart).toBeGreaterThan(0);
    expect(routerStart).toBeGreaterThan(0);
    expect(installEnd).toBeGreaterThan(installStart);
    expect(messageEnd).toBeGreaterThan(messageStart);
    expect(routerEnd).toBeGreaterThan(routerStart);

    const postMessage = vi.fn();
    const passThrough = vi.fn();
    const pathname = "/local/00000000-0000-0000-0000-000000000001";
    let composer = false;
    const webview = {
      acquireVsCodeApi: () => ({ postMessage }),
      e: (callback: () => void) => callback,
      document: { hidden: false, querySelectorAll: (selector: string) => [{ getClientRects: () => selector === "button" || composer ? [{}] : [] }] },
      AJ: { useContext: () => ({ location: { pathname } }) }, rY: {}, qq: vi.fn(), bJ: () => true,
      queueMicrotask: (callback: () => void) => callback(),
      out: new Set<string>(), passThrough,
    };
    const delivery = busText.slice(messageStart, messageEnd);
    const initialize = busText.slice(installStart, installEnd);
    const routeFunction = router.slice(routerStart, routerEnd);
    runInNewContext("var bg; " + initialize + "xg(); " + routeFunction + "xJ(); globalThis.bus = new class {hostMessageInterceptors=new Set; " + delivery + "deliverMessage(type,message){passThrough(type,message)}};", webview);
    expect(postMessage).toHaveBeenCalledWith(expect.objectContaining({ path: pathname, shellReady: true, composerReady: false }));
    composer = true;
    runInNewContext('bus.deliverOrBufferMessage({type:"codex-helper-probe",requestId:"after-mount"});', webview);
    expect(postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ path: pathname, requestId: "after-mount", composerReady: true }));
    runInNewContext('bus.deliverOrBufferMessage({type:"official-message"});', webview);
    expect(passThrough).toHaveBeenCalledWith("official-message", { type: "official-message" });
  } finally {
    const target = await realpath(root);
    if (!target.startsWith(join(await realpath(workspace), "bridge-current-"))) throw new Error("Unsafe bridge test cleanup target");
    await rm(target, { recursive: true, force: true });
  }
}, 60_000);
