import { it, expect } from "vitest";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

async function futureBundle() {
  const scratch = await realpath(tmpdir());
  const root = await mkdtemp(join(scratch, "helper-adaptive-"));
  const extension = join(root, "official");
  const helper = join(root, "helper");
  const assets = join(extension, "webview", "assets");
  const host = join(extension, "out", "extension.js");
  const bus = join(assets, "app-initial-abad1dea.js");
  const router = join(assets, "app-initial-cafef00d.js");
  const version = "99.1121.804";
  await mkdir(join(extension, "out"), { recursive: true });
  await mkdir(assets, { recursive: true });
  await mkdir(join(helper, "media"), { recursive: true });
  await writeFile(join(extension, "package.json"), JSON.stringify({ name: "chatgpt", publisher: "openai", main: "./out/extension.js", version }));
  await writeFile(join(helper, "media", "official-bridge.cjs"), "exports.install=()=>{};");
  await writeFile(host, "class Native$ {resolveWebviewView(){}resolveCustomEditor(){}handleMessage(){}removePanel(){}getWebviewForPanel(){}postMessageToWebview(){}sendMessageToPanel(){}getAuthStatus(){}registerProvider(){}sendRequest(){}}" +
    "async function boot$(ctx$){let{subscriptions:s$}=ctx$;let p$=new Native$(ctx$.extensionUri,null);s$.push(api$.window.registerWebviewViewProvider(Native$.viewType,p$,{webviewOptions:{retainContextWhenHidden:!0}}));" +
    "s$.push(api$.window.registerCustomEditorProvider(Native$.customEditorViewType,p$,{}));}");
  await writeFile(bus, "let sender$;function init$(){sender$=acquireVsCodeApi()}function send$(e){sender$.postMessage(e)}" +
    "class Bus$ {deliverOrBufferMessage(packet$){for(let{intercept:check$}of this.hostMessageInterceptors){if(check$(packet$))return}}}");
  await writeFile(router, "function route$(){return assert$(ready$(),\x60useLocation() may be used only in the context of a <Router> component.\x60),React$.useContext(Context$).location}");
  return { root, scratch, extension, helper, host, bus, router, version, assets };
}

async function cleanup(fixture: Awaited<ReturnType<typeof futureBundle>>) {
  const target = await realpath(fixture.root);
  if (!target.startsWith(join(fixture.scratch, "helper-adaptive-"))) throw Error("Unsafe fixture cleanup target");
  await rm(target, { recursive: true, force: true });
}

it("installs and reuses an adapter for a new release with renamed files and bindings", async () => {
  const f = await futureBundle();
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
