import { createHash, randomUUID } from "node:crypto";
import { readFile, writeFile, mkdir, rename, rm } from "node:fs/promises";
import { join, dirname } from "node:path";
import { rspackPatches, rspackVersion } from "./rspackBridge";
import { record } from "./models";

/** 固定版本已审查的注入点，不匹配时停止，不猜测新版本内部结构。 */
/** 已逐项审查原生桥接的官方版本；历史独立适配不依赖此版本号。 */
export const officialBridgeVersion = "26.1111.21308";

const patches: {
  path: string;
  sha256: string;
  anchor: string;
  replacement: string;
  additionalPatches?: { anchor: string; replacement: string }[];
}[] = [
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
    replacement: "ug=acquireVsCodeApi(),globalThis.__codexHelperReportRoute=(path,requestId)=>{if(typeof path!==\"string\")return;path=/^\\/(?:local\\/[a-f0-9-]{36}|first-run|extension\\/panel\\/new)?$/i.test(path)?path:\"/\";if(!requestId&&globalThis.__codexHelperLastRoute===path)return;globalThis.__codexHelperLastRoute=path;ug.postMessage({type:\"codex-helper-view-route\",path,requestId,visible:!document.hidden,shellReady:[...document.querySelectorAll(\"button\")].some(el=>el.getClientRects().length>0),composerReady:[...document.querySelectorAll('.ProseMirror[contenteditable=\"true\"],textarea:not([disabled])')].some(el=>el.getClientRects().length>0)})}",
    additionalPatches: [{
      anchor: "deliverOrBufferMessage(e){",
      replacement: 'deliverOrBufferMessage(e){if(e?.type==="codex-helper-probe"){globalThis.__codexHelperReportRoute?.(globalThis.__codexHelperLastRoute,e.requestId);return;}',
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
  return text.replace(anchor, replacement);
}
/** 生成一个已验证文件的全部适配；输入原文及固定注入定义；返回新文；校验/唯一性失败抛 Error。 */
function patchedFile(text: string, patch: (typeof patches)[number]): string {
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
    next = next.replace(additional.anchor, additional.replacement);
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
/** 安装固定官方版本的本机路由桥接；输入官方根和助手根目录；返回是否新安装；未知版本/用户改动/读写错误传播，写入失败尝试恢复原文件。 */
export async function installOfficialBridge(
  officialRoot: string,
  helperRoot: string,
): Promise<boolean> {
  const pkg = record(
    JSON.parse(
      await readFile(join(officialRoot, "package.json"), "utf8"),
    ) as unknown,
  );
  const version = pkg?.["version"];
  if (version !== officialBridgeVersion && version !== rspackVersion) {
    throw new Error("当前官方 Codex 版本尚未适配侧边栏恢复，未修改官方文件。");
  }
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
  for (const patch of version === rspackVersion ? rspackPatches : patches) {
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
