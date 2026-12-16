import { tokenizer } from "acorn";
import { createHash, randomUUID } from "node:crypto";
import { readFile, readdir, realpath, writeFile, mkdir, rename, rm } from "node:fs/promises";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { withLock } from "./coordination";
import { routeReporter, rspackPatches, rspackVersion } from "./rspackBridge";
import { record } from "./models";

interface BridgePatch {
  path: string;
  sha256: string;
  anchor: string;
  replacement: string;
  additionalPatches?: { anchor: string; replacement: string }[];
}


/** Handle probes before delivering ordinary official messages. */
function withRouteProbe(anchor: string, message: string): string {
  return anchor + 'if(' + message + '?.type==="codex-helper-probe"){globalThis.__codexHelperReportRoute?.(globalThis.__codexHelperLastRoute,' + message + '.requestId);return;}';
}

/** Older reviewed vendor build retained for installations on that release. */
const legacyPatches: BridgePatch[] = [
  {
    path: "out/extension.js",
    sha256: "aa93a1b5aaa79746f3b583133355c659a0f059ff98d1956adf9da0e4afbcf817",
    anchor: 'We=new G2(',
    replacement: 'require("./codex-helper-bridge.cjs").install(Ct,Et,t);We=new G2(',
    additionalPatches: [{
      anchor: "let s=new E2(l=>{this.logger.error(\"Webview renderer did not become ready\",{safe:{stage:\"renderer\",reason:\"renderer_ready_timeout\",role:r,extensionVersion:this.extensionVersion,...l},sensitive:{}}),e.html=`<!doctype html>\n<html lang=\"en\">\n  <head>\n    <meta charset=\"UTF-8\" />\n    <meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none';\" />\n    <meta name=\"viewport\" content=\"width=device-width, initial-scale=1.0\" />\n    <title>Codex could not start</title>\n  </head>\n  <body>\n    <h1>Codex could not start</h1>\n    <p>The extension could not start its user interface.</p>\n  </body>\n</html>`,ze.window.showErrorMessage(\"Codex could not start its user interface.\")});",
      replacement: 'let s=new E2(l=>{this.logger.error("Webview renderer startup is slow; retaining live page",{safe:{stage:"renderer",reason:"renderer_ready_timeout",role:r,extensionVersion:this.extensionVersion,...l},sensitive:{}})});',
    }],
  },
  {
    path: "webview/assets/app-initial-4f253310bfcc.js",
    sha256: "d194a520632b7272edb4e67acc25f0ffa31662b20a99919ccebba09299320fb3",
    anchor: "ug=acquireVsCodeApi()",
    replacement: routeReporter("ug"),
    additionalPatches: [{
      anchor: "deliverOrBufferMessage(e){",
      replacement: withRouteProbe("deliverOrBufferMessage(e){", "e"),
    }],
  },
  {
    path: "webview/assets/app-initial-2d019a54be8b.js",
    sha256: "12dd47f0bd9b7ef49bfba7212a03a37178077124b92bd17a9713c27f01e5cd66",
    anchor: "function YJ(){return xJ(JJ(),`useLocation() may be used only in the context of a <Router> component.`),iY.useContext(AY).location}",
    replacement: "function YJ(){xJ(JJ(),`useLocation() may be used only in the context of a <Router> component.`);let location=iY.useContext(AY).location;queueMicrotask(()=>globalThis.__codexHelperReportRoute?.(location.pathname));return location;}",
  },
  {
    // The new-panel route omits the official header; reuse its native history popover.
    path: "webview/assets/new-thread-panel-page-fe43df61b3f4.js",
    sha256: "951ac768e804130d64177b0e9f3a2d911750ee4288cb9d647fc8f74c83628c9c",
    anchor: 'import{r as k,t as A}from"./codex-home-announcements-97d6a59f35b5.js";',
    replacement: 'import{r as k,t as A}from"./codex-home-announcements-97d6a59f35b5.js";import{Header as codexHelperNativeHeader}from"./header-4710c519c2f0.js";',
    additionalPatches: [{
      anchor: "children:[d,S]",
      replacement: "children:[(0,F.jsx)(codexHelperNativeHeader,{}),d,S]",
    }],
  },
];

/** Windows x64 vendor build reviewed against the installed release artifacts. */
const currentPatches: BridgePatch[] = [
  {
    path: "out/extension.js",
    sha256: "aa08689ac78ced0ea47ed11a6af67a62a9997963991a1cfaa65ea1fabaca726d",
    anchor: "let te=new Y$(H,q);",
    replacement: "require(\"./codex-helper-bridge.cjs\").install(H,Rr,e);let te=new Y$(H,q);",
    additionalPatches: [{
      anchor: "let s=new P$(l=>{this.logger.error(\"Webview renderer did not become ready\",{safe:{stage:\"renderer\",reason:\"renderer_ready_timeout\",role:r,extensionVersion:this.extensionVersion,...l},sensitive:{}}),t.html=`<!doctype html>\n<html lang=\"en\">\n  <head>\n    <meta charset=\"UTF-8\" />\n    <meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none';\" />\n    <meta name=\"viewport\" content=\"width=device-width, initial-scale=1.0\" />\n    <title>Codex could not start</title>\n  </head>\n  <body>\n    <h1>Codex could not start</h1>\n    <p>The extension could not start its user interface.</p>\n  </body>\n</html>`,St.window.showErrorMessage(\"Codex could not start its user interface.\")});",
      replacement: "let s=new P$(l=>{this.logger.error(\"Webview renderer startup is slow; retaining live page\",{safe:{stage:\"renderer\",reason:\"renderer_ready_timeout\",role:r,extensionVersion:this.extensionVersion,...l},sensitive:{}})});",
    }],
  },
  {
    path: "webview/assets/app-initial-83cfc9b74f22.js",
    sha256: "01d9e4b52f4d4d4b610af97a92899db2b198ce8825cf3341dbe5739ab414b8a6",
    anchor: "bg=acquireVsCodeApi()",
    replacement: routeReporter("bg"),
    additionalPatches: [{
      anchor: "deliverOrBufferMessage(e){",
      replacement: withRouteProbe("deliverOrBufferMessage(e){", "e"),
    }],
  },
  {
    path: "webview/assets/app-initial-30fc13281a3b.js",
    sha256: "b5fc78710228dcb18e3fa96674829e6f07175d1ff8fb72b71c642f0494f37055",
    anchor: "function xJ(){return qq(bJ(),`useLocation() may be used only in the context of a <Router> component.`),AJ.useContext(rY).location}",
    replacement: "function xJ(){qq(bJ(),`useLocation() may be used only in the context of a <Router> component.`);let location=AJ.useContext(rY).location;queueMicrotask(()=>globalThis.__codexHelperReportRoute?.(location.pathname));return location;}",
  },
];

const patchesByVersion = new Map<string, readonly BridgePatch[]>([
  ["26.1111.21308", legacyPatches],
  ["26.1117.41037", currentPatches],
  [rspackVersion, rspackPatches],
]);


const identifier = "[A-Za-z_$][\\w$]*";

/** Match the primary native view registration and verify it uses the matching provider and activation context. */
function discoverHost(text: string, version: string): BridgePatch {
  const registration = new RegExp("(" + identifier + ")\\.window\\.registerWebviewViewProvider\\((" + identifier + ")\\.viewType,(" + identifier + "),\\{webviewOptions:\\{retainContextWhenHidden:!0\\}\\}\\)", "g");
  const views = [...text.matchAll(registration)];
  const methods = ["resolveWebviewView", "resolveCustomEditor", "handleMessage", "removePanel", "getWebviewForPanel",
    "postMessageToWebview", "sendMessageToPanel", "getAuthStatus", "registerProvider", "sendRequest"];
  if (views.length !== 1 || methods.some(method => !text.includes(method + "("))) {
    throw new Error("官方 Codex " + version + " 的侧边栏接口已变化，未安装页面适配。");
  }
  const [anchor, api, providerClass, provider] = views[0]!;
  const beforeRegistration = text.slice(0, views[0]!.index);
  const constructors = [...beforeRegistration.matchAll(new RegExp("(?<![\\w$.])(" + identifier + ")=new (" + identifier + ")\\((" + identifier + ")\\.extensionUri,", "g"))]
    .filter(match => match[1] === provider && match[2] === providerClass);
  const context = constructors[0]?.[3];
  const constructorAt = constructors[0]?.index ?? 0;
  const beforeConstructor = beforeRegistration.slice(Math.max(0, constructorAt - 16_384), constructorAt);
  const activations = [...beforeConstructor.matchAll(new RegExp("async function " + identifier + "\\((" + identifier + ")\\)\\{(?:const|let|var)\\{subscriptions:" + identifier + "\\}=(" + identifier + ");", "g"))]
    .filter(match => match[1] === context && match[2] === context);
  if (constructors.length !== 1 || !context || activations.length !== 1
    || !text.includes(api + ".window.registerCustomEditorProvider(" + providerClass + ".customEditorViewType," + provider + ",")) {
    throw new Error("官方 Codex " + version + " 的侧边栏绑定无法唯一确认，未安装页面适配。");
  }
  return {
    path: "out/extension.js", sha256: hash(text), anchor,
    replacement: '(require("./codex-helper-bridge.cjs").install(' + provider + "," + api + "," + context + ",true)," + anchor + ")",
  };
}

/** Read the immutable input used for discovery, including backups from a prior install of the same files. */
async function discoverySource(root: string, file: string): Promise<string> {
  try {
    return await readFile(join(root, ".codex-helper-backup", file), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {throw error;}
    return readFile(join(root, file), "utf8");
  }
}

/** Discover the Rspack API export and its trusted decoded-message receiver; inputs are one immutable asset/file/version; returns a patch or undefined for other assets; ambiguous or changed trust checks throw Error. */
function discoverRspackBus(text: string, file: string, version: string): BridgePatch | undefined {
  if (!/\/\d+\.[a-f0-9]+\.js$/.test(file) || !text.includes("__webpack_modules__") || !text.includes("acquireVsCodeApi()")) { return undefined; }
  const bindings = [...text.matchAll(new RegExp("(?:let|const|var) (" + identifier + ")=acquireVsCodeApi\\(\\);(?=" +
    identifier + "\\.d\\(" + identifier + ",\\{\\},\\{" + identifier + ":\\1\\}\\)\\})", "g"))];
  const receivers = [...text.matchAll(new RegExp("(" + identifier + ")=(" + identifier + ")\\.message\\}return null==\\1\\|\\|\"object\"!=typeof \\1\\|\\|\"string\"!=typeof \\1\\.type\\?null:\\1\\}", "g"))];
  const receiver = receivers[0];
  const message = receiver?.[1], transfer = receiver?.[2];
  const before = text.slice(Math.max(0, (receiver?.index ?? 0) - 2048), receiver?.index ?? 0);
  const guards = [...before.matchAll(new RegExp("let (" + identifier + ")=(" + identifier + ")\\.location\\.origin,(" + identifier + ")=!1;if\\((" + identifier + ")\\.origin===\\1&&\\(\\3=!0\\),!\\3\\)return null;let (" + identifier + ")=\\4\\.data;", "g"))];
  if (bindings.length !== 1 || receivers.length !== 1 || guards.at(-1)?.[5] !== message || !message || !transfer ||
    !before.includes(".receive(" + message + ")") || !before.includes('"pending"===' + transfer + ".type)return null;")) {
    throw new Error("官方 Codex " + version + " 的页面消息来源或分片校验无法唯一确认，未安装页面适配。");
  }
  const api = bindings[0]![1]!;
  const anchor = receiver[0];
  return { path: file, sha256: hash(text), anchor: bindings[0]![0], replacement: "let " + api + ";" + routeReporter(api) + ";",
    additionalPatches: [{ anchor, replacement: anchor.replace("}return", '}if(' + message + '?.type==="codex-helper-probe"){globalThis.__codexHelperReportRoute?.(globalThis.__codexHelperLastRoute,' + message + '.requestId);return null}return') }] };
}

/** Build edits only when each known integration point occurs in exactly one place. Missing or ambiguous structures are errors. */
async function discoverOfficialBridge(root: string, version: string): Promise<BridgePatch[]> {
  const hostSource = await discoverySource(root, "out/extension.js");
  // 官方经常只更新 CLI 或其他资源。前端文件相同时沿用已核验的适配。
  const knownHost = rspackPatches.find(patch => patch.path === "out/extension.js" && patch.sha256 === hash(hostSource));
  const host = knownHost ?? discoverHost(hostSource, version);
  const reviewedAssets = rspackPatches.filter(patch => patch.path !== "out/extension.js");
  try {
    const matches = await Promise.all(reviewedAssets.map(async patch =>
      hash(await discoverySource(root, patch.path)) === patch.sha256));
    if (matches.every(Boolean)) {return [...reviewedAssets, host];}
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {throw error;}
  }
  const assetDir = "webview/assets";
  const assets = await readdir(join(root, assetDir), { withFileTypes: true });
  const buses: BridgePatch[] = [];
  const routers: BridgePatch[] = [];
  const receiver = new RegExp("deliverOrBufferMessage\\((" + identifier + ")\\)\\{(?=for\\(let\\{intercept:)", "g");
  const location = new RegExp("(function " + identifier + "\\(\\)\\{)return (" + identifier +
    "\\(" + identifier + "\\(\\),[\"\x60]useLocation\\(\\) may be used only in the context of a <Router> component\\.[\"\x60]\\)),(" +
    identifier + "\\.useContext\\(" + identifier + "\\)\\.location)\\}", "g");
  const files = assets.filter(entry => entry.isFile() && /^(?:app-initial-[a-f0-9]+|\d+\.[a-f0-9]+)\.js$/.test(entry.name))
    .map(entry => assetDir + "/" + entry.name);
  if (assets.some(entry => entry.name === "async" && entry.isDirectory())) {
    const chunks = await readdir(join(root, assetDir, "async"), { withFileTypes: true });
    files.push(...chunks.filter(entry => entry.isFile() && /^\d+\.[a-f0-9]+\.js$/.test(entry.name))
      .map(entry => assetDir + "/async/" + entry.name));
  }
  // Scan all chunks for ambiguity, but only parse possible bus and router files.
  // Bound open handles as in the native history scan.
  const sources: { file: string; text: string }[] = [];
  for (let offset = 0; offset < files.length; offset += 16) {
    const batch = await Promise.all(files.slice(offset, offset + 16).map(async file =>
      ({ file, text: await discoverySource(root, file) })));
    sources.push(...batch.filter(({ text }) => text.includes("acquireVsCodeApi()") || text.includes("useLocation() may be used only")));
  }
  for (const { file, text } of sources) {
    const rspackBus = discoverRspackBus(text, file, version);
    if (rspackBus) { buses.push(rspackBus); }
    if (text.includes("=acquireVsCodeApi()") && text.includes("deliverOrBufferMessage(")) {
      const bindings = [...text.matchAll(new RegExp("(?<![\\w$.])(" + identifier + ")=acquireVsCodeApi\\(\\)", "g"))];
      const deliveries = [...text.matchAll(receiver)];
      const api = bindings[0]?.[1];
      if (bindings.length !== 1 || deliveries.length !== 1 || !api || !text.includes(api + ".postMessage(")) {
        throw new Error("官方 Codex " + version + " 的页面消息入口无法唯一确认，未安装页面适配。");
      }
      const [anchor, message] = deliveries[0]!;
      buses.push({ path: file, sha256: hash(text), anchor: bindings[0]![0],
        replacement: routeReporter(api),
        additionalPatches: [{ anchor, replacement: withRouteProbe(anchor, message!) }] });
    }
    const candidates = [...text.matchAll(location)];
    if (!candidates.length) {continue;}
    // Guest dashboards may embed another complete router inside a string.
    const positions = new Set(candidates.map(candidate => candidate.index));
    const functions = new Set<number>();
    for (const token of tokenizer(text, { ecmaVersion: "latest", sourceType: "module" })) {
      if (positions.has(token.start) && token.type.keyword === "function") {functions.add(token.start);}
    }
    for (const match of candidates) {
      if (!functions.has(match.index)) {continue;}
      const [anchor, start, guard, lookup] = match;
      routers.push({ path: file, sha256: hash(text), anchor,
        replacement: start! + guard! + ";let location=" + lookup! +
          ";queueMicrotask(()=>globalThis.__codexHelperReportRoute?.(location.pathname));return location;}" });
    }
  }
  if (buses.length !== 1 || routers.length !== 1 || buses[0]!.path === routers[0]!.path) {
    throw new Error("官方 Codex " + version + " 的页面消息或路由无法唯一确认，未安装页面适配。");
  }
  return [buses[0]!, routers[0]!, host];
}

/** 文件哈希；输入原始 UTF-8 文本；返回 SHA256；不抛约定异常。 */
function hash(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}
/** 只修改经过版本校验且唯一的注入点；输入原文/预期哈希/锚点/替换；返回新文；校验失败抛 Error。 */
export function patchVerifiedText(
  text: string,
  expectedHash: string,
  anchor: string,
  replacement: string,
): string {
  if (hash(text) !== expectedHash) {
    throw new Error("官方 Codex 文件版本校验不符，未修改，请保留当前扩展。");
  }
  if (text.split(anchor).length !== 2) {
    throw new Error("官方 Codex 注入点不唯一，未修改。");
  }
  return text.replace(anchor, () => replacement);
}
/** 生成一个已验证文件的全部适配；输入原文及固定注入定义；返回新文；校验/唯一性失败抛 Error。 */
function patchedFile(text: string, patch: BridgePatch): string {
  let next = patchVerifiedText(
    text,
    patch.sha256,
    patch.anchor,
    patch.replacement,
  );
  for (const additional of patch.additionalPatches ?? []) {
    if (next.split(additional.anchor).length !== 2) {
      throw new Error("官方 Codex 消息适配注入点不唯一。");
    }
    next = next.replace(additional.anchor, () => additional.replacement);
  }
  return next;
}

/** 同目录原子替换文本；输入路径和正文；无返回；文件系统失败传播。 */
async function atomicText(path: string, text: string): Promise<void> {
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, text, "utf8");
    await rename(temp, path);
  } finally {
    await rm(temp, { force: true });
  }
}
/** 安装本机路由桥接；输入官方根和助手根目录；返回是否新安装；接口不匹配、文件改动或读写失败时抛错，写入失败尝试恢复原文件。 */
export async function installOfficialBridge(
  officialRoot: string,
  helperRoot: string,
): Promise<boolean> {
  const root = await realpath(officialRoot);
  const key = process.platform === "win32" ? root.toLowerCase() : root;
  return withLock(join(tmpdir(), "codex-account-helper-patch-locks"), key, () => installBridgeFiles(root, helperRoot));
}

/** Validate every source first, then back up and replace only the reviewed integration points. */
async function installBridgeFiles(officialRoot: string, helperRoot: string): Promise<boolean> {
  const pkg = record(
    JSON.parse(
      await readFile(join(officialRoot, "package.json"), "utf8"),
    ) as unknown,
  );
  const version = pkg?.["version"];
  if (pkg?.["name"] !== "chatgpt" || pkg["publisher"] !== "openai" || pkg["main"] !== "./out/extension.js"
    || typeof version !== "string" || !/^\d+\.\d+\.\d+$/.test(version)) {
    throw new Error("目标目录不是可验证的官方 Codex 版本，未修改官方文件。");
  }
  const patches = patchesByVersion.get(version) ?? await discoverOfficialBridge(officialRoot, version);
  const source = await readFile(
    join(helperRoot, "media", "official-bridge.cjs"),
    "utf8",
  );
  const originals: {
    file: string;
    old: string;
    next: string;
    relative: string;
  }[] = [];
  for (const patch of patches) {
    const file = join(officialRoot, patch.path);
    const old = await readFile(file, "utf8");
    const backup = join(officialRoot, ".codex-helper-backup", patch.path);
    if (hash(old) !== patch.sha256) {
      const saved = await readFile(backup, "utf8").catch(() => undefined);
      if (
        !saved ||
        hash(saved) !== patch.sha256 ||
        old !== patchedFile(saved, patch)
      ) {
        throw new Error(
          "官方 Codex 文件已被其它工具修改或版本变化，拒绝覆盖。",
        );
      }
      continue;
    }
    originals.push({
      file,
      old,
      next: patchedFile(old, patch),
      relative: patch.path,
    });
  }
  const target = join(officialRoot, "out", "codex-helper-bridge.cjs");
  const priorBridge = await readFile(target, "utf8").catch(() => undefined);
  if (!originals.length && priorBridge === source) {
    return false;
  }
  for (const item of originals) {
    const backup = join(officialRoot, ".codex-helper-backup", item.relative);
    await mkdir(dirname(backup), { recursive: true });
    try {
      await writeFile(backup, item.old, { encoding: "utf8", flag: "wx" });
    } catch (error) {
      if (
        (error as NodeJS.ErrnoException).code !== "EEXIST" ||
        (await readFile(backup, "utf8")) !== item.old
      ) {
        throw error;
      }
    }
  }
  const written: typeof originals = [];
  try {
    await atomicText(target, source);
    for (const item of originals) {
      const latest = await readFile(item.file, "utf8");
      if (latest === item.next) {continue;}
      if (latest !== item.old) {throw new Error("官方 Codex 文件在适配期间变化，已停止写入。");}
      await atomicText(item.file, item.next);
      written.push(item);
    }
  } catch (error) {
    for (const item of written.reverse()) {
      await atomicText(item.file, item.old);
    }
    if (priorBridge !== undefined) {
      await atomicText(target, priorBridge);
    } else {
      await rm(target, { force: true });
    }
    throw error;
  }
  return true;
}
