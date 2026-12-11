import { it, expect } from "vitest";
import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { copyCurrentOfficial } from "./currentOfficialFixture";
import { readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { transform } from "esbuild";
import { installOfficialBridge, patchVerifiedText } from "../src/bridgePatch";
it("官方文件哈希不符时拒绝注入，避免修改用户已改过或升级后的扩展", () => {
  expect(() =>
    patchVerifiedText("custom source", "0000", "source", "bridge"),
  ).toThrow(/版本|校验/);
});
it("只在校验通过且注入点唯一时修改", () => {
  const text = "before ANCHOR after";
  const hash = createHash("sha256").update(text).digest("hex");
  expect(patchVerifiedText(text, hash, "ANCHOR", "BRIDGE")).toBe(
    "before BRIDGE after",
  );
  const repeated = "ANCHOR ANCHOR";
  const repeatedHash = createHash("sha256").update(repeated).digest("hex");
  expect(() =>
    patchVerifiedText(repeated, repeatedHash, "ANCHOR", "BRIDGE"),
  ).toThrow(/唯一/);
});

async function futureBundle(layout = "vite") {
  const scratch = await realpath(tmpdir());
  const root = await mkdtemp(join(scratch, "helper-adaptive-"));
  const extension = join(root, "official");
  const helper = join(root, "helper");
  const assets = join(extension, "webview", "assets");
  const host = join(extension, "out", "extension.js");
  const bus = join(assets, layout === "rspack" ? "348410.975e5ff797.js" : "app-initial-abad1dea.js");
  const router = join(assets, layout === "rspack" ? "async/757097.f354b4f05f.js" : "app-initial-cafef00d.js");
  const version = "99.1121.804";
  await mkdir(join(extension, "out"), { recursive: true });
  await mkdir(assets, { recursive: true });
  if (layout === "rspack") { await mkdir(join(assets, "async")); }
  await mkdir(join(helper, "media"), { recursive: true });
  await writeFile(join(extension, "package.json"), JSON.stringify({ name: "chatgpt", publisher: "openai", main: "./out/extension.js", version }));
  await writeFile(join(helper, "media", "official-bridge.cjs"), "exports.install=()=>{};");
  await writeFile(host, "class Native$ {resolveWebviewView(){}resolveCustomEditor(){}handleMessage(){}removePanel(){}getWebviewForPanel(){}postMessageToWebview(){}sendMessageToPanel(){}getAuthStatus(){}registerProvider(){}sendRequest(){}}" +
    "async function boot$(ctx$){let{subscriptions:s$}=ctx$;let p$=new Native$(ctx$.extensionUri,null);s$.push(api$.window.registerWebviewViewProvider(Native$.viewType,p$,{webviewOptions:{retainContextWhenHidden:!0}}));" +
    "s$.push(api$.window.registerCustomEditorProvider(Native$.customEditorViewType,p$,{}));}");
  await writeFile(bus, "let sender$;function init$(){sender$=acquireVsCodeApi()}function send$(e){sender$.postMessage(e)}" +
    "class Bus$ {deliverOrBufferMessage(packet$){for(let{intercept:check$}of this.hostMessageInterceptors){if(check$(packet$))return}}}");
  if (layout === "rspack") { await writeFile(bus,
    'var modules={Api(e$,a$,q$){let sender$=acquireVsCodeApi();q$.d(a$,{},{F:sender$})},Bus(e$,a$,q$){' +
    'function chunk(value){return value?.fragment===true}function assembler(){return{receive(value){return value.stage==="pending"?{type:"pending"}:{type:"complete",message:value.message}}}}' +
    'function unwrap(event$,view$){let origin$=view$.location.origin,allowed$=!1;if(event$.origin===origin$&&(allowed$=!0),!allowed$)return null;let packet$=event$.data;' +
    'if(chunk(packet$)){let decoded$=assembler(view$).receive(packet$);if("pending"===decoded$.type)return null;packet$=decoded$.message}' +
    'return null==packet$||"object"!=typeof packet$||"string"!=typeof packet$.type?null:packet$}' +
    'q$.d(a$,{},{receive:unwrap})}};export{modules as __webpack_modules__}'); }
  await writeFile(router, "function route$(){return assert$(ready$(),\x60useLocation() may be used only in the context of a <Router> component.\x60),React$.useContext(Context$).location}");
  return { root, scratch, extension, helper, host, bus, router, version, assets };
}

async function cleanup(fixture: Awaited<ReturnType<typeof futureBundle>>) {
  const target = await realpath(fixture.root);
  if (!target.startsWith(join(fixture.scratch, "helper-adaptive-"))) throw Error("Unsafe fixture cleanup target");
  await rm(target, { recursive: true, force: true });
}

it.each(["vite", "rspack"])("installs and reuses an adapter for a new %s release with renamed files and bindings", async layout => {
  const f = await futureBundle(layout);
  try {
    const results = await Promise.all([installOfficialBridge(f.extension, f.helper), installOfficialBridge(f.extension, f.helper)]);
    expect(results.filter(changed => changed)).toHaveLength(1);
    expect(await installOfficialBridge(f.extension, f.helper)).toBe(false);
    expect(await readFile(f.host, "utf8")).toContain('.install(p$,api$,ctx$,true)');
    expect(await readFile(f.bus, "utf8")).toContain('packet$?.type==="codex-helper-probe"');
    expect(await readFile(f.bus, "utf8")).toContain('sender$.postMessage({type:"codex-helper-view-route"');
    expect(await readFile(f.router, "utf8")).toContain("let location=React$.useContext(Context$).location");
    const changed = (await readFile(f.host, "utf8")) + "\n// foreign edit";
    await writeFile(f.host, changed);
    await expect(installOfficialBridge(f.extension, f.helper)).rejects.toThrow(/拒绝覆盖/);
    expect(await readFile(f.host, "utf8")).toBe(changed);
  } finally {
    await cleanup(f);
  }
});

it.each(["origin", "fragment", "api", "duplicate"])("leaves all files untouched when the Rspack %s contract changes", async kind => {
  const f = await futureBundle("rspack");
  try {
    let text = await readFile(f.bus, "utf8");
    if (kind === "origin") { text = text.replace('if(event$.origin===origin$&&(allowed$=!0),!allowed$)return null;', ''); }
    if (kind === "fragment") { text = text.replace('if("pending"===decoded$.type)return null;', ''); }
    if (kind === "api") { text = text.replace('F:sender$', 'F:otherSender'); }
    await writeFile(f.bus, text);
    if (kind === "duplicate") { await cp(f.bus, join(f.assets, "348411.123abc.js")); }
    const host = await readFile(f.host, "utf8");
    await expect(installOfficialBridge(f.extension, f.helper)).rejects.toThrow(/页面消息/);
    expect(await readFile(f.host, "utf8")).toBe(host);
    expect(await readFile(f.bus, "utf8")).toBe(text);
    await expect(stat(join(f.extension, ".codex-helper-backup"))).rejects.toMatchObject({ code: "ENOENT" });
  } finally { await cleanup(f); }
});

it("handles probes only after native origin and fragment validation and preserves ordinary messages", async () => {
  const f = await futureBundle("rspack");
  try {
    await installOfficialBridge(f.extension, f.helper);
    const text = (await readFile(f.bus, "utf8")).replace('export{modules as __webpack_modules__}', '');
    const source = text + ';const target={};modules.Bus(null,target,{d:(out,_unused,values)=>Object.assign(out,values)});target.receive;';
    const reports: unknown[] = [];
    const receive = runInNewContext(source, { globalThis: { __codexHelperReportRoute: (...args: unknown[]) => reports.push(args), __codexHelperLastRoute: "/" } }) as (event: object, view: object) => unknown;
    const view = { location: { origin: "vscode-webview://fixture" } };
    const probe = { type: "codex-helper-probe", requestId: "probe" };
    expect(receive({ origin: "other", data: probe }, view)).toBeNull();
    expect(receive({ origin: view.location.origin, data: { fragment: true, stage: "pending", message: probe } }, view)).toBeNull();
    expect(reports).toHaveLength(0);
    expect(receive({ origin: view.location.origin, data: { fragment: true, message: probe } }, view)).toBeNull();
    expect(reports).toEqual([["/", "probe"]]);
    const ordinary = { type: "ordinary" };
    expect(receive({ origin: view.location.origin, data: ordinary }, view)).toBe(ordinary);
  } finally { await cleanup(f); }
});

const currentUpstream = process.env["CODEX_CURRENT_BRIDGE_UPSTREAM"];
it.skipIf(!currentUpstream)("adapts the current installed official Rspack host, message bus and lazy router", async () => {
  const f = await futureBundle("rspack");
  try {
    await Promise.all([rm(f.bus), rm(f.router)]);
    await copyCurrentOfficial(currentUpstream!, f.extension);
    expect(await installOfficialBridge(f.extension, f.helper)).toBe(true);
    const backup = join(f.extension, ".codex-helper-backup");
    const files = (await readdir(backup, { recursive: true })).filter(file => file.endsWith(".js"));
    expect(files).toHaveLength(3);
    const contents = await Promise.all(files.map(file => readFile(join(f.extension, file), "utf8")));
    expect(contents.some(text => text.includes('require("./codex-helper-bridge.cjs").install('))).toBe(true);
    expect(contents.some(text => text.includes('?.type==="codex-helper-probe"'))).toBe(true);
    expect(contents.some(text => text.includes("__codexHelperReportRoute?.(location.pathname)"))).toBe(true);
    for (const text of contents) {await transform(text, { loader: "js", format: "esm", target: "esnext" });}
    expect(await installOfficialBridge(f.extension, f.helper)).toBe(false);
  } finally { await cleanup(f); }
}, 120_000);

it("ignores a second router shipped as guest page source text", async () => {
  const f = await futureBundle("rspack");
  try {
    const guest = join(f.assets, "async/700.abc123.js");
    const original = "export const guest=" + JSON.stringify(await readFile(f.router, "utf8"));
    await writeFile(guest, original);
    expect(await installOfficialBridge(f.extension, f.helper)).toBe(true);
    expect(await readFile(guest, "utf8")).toBe(original);
    expect(await readFile(f.router, "utf8")).toContain("__codexHelperReportRoute");
  } finally { await cleanup(f); }
});

it.each(["missing", "ambiguous"])("preserves an official bundle when the route point is %s", async condition => {
  const f = await futureBundle();
  try {
    const router = await readFile(f.router, "utf8");
    if (condition === "missing") {
      await writeFile(f.router, router.replace("a <Router>", "a different router"));
    } else {
      await writeFile(join(f.assets, "app-initial-ccccdddd.js"), router);
    }
    const before = await readFile(f.host, "utf8");
    await expect(installOfficialBridge(f.extension, f.helper)).rejects.toThrow(new RegExp(f.version.replaceAll(".", "\\.") + ".*路由"));
    expect(await readFile(f.host, "utf8")).toBe(before);
    await expect(readFile(join(f.extension, "out", "codex-helper-bridge.cjs"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(stat(join(f.extension, ".codex-helper-backup"))).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await cleanup(f);
  }
});
