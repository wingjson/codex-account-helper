// Verified against the official Rspack distribution. Each edit requires the original file hash.
export const rspackVersion = "26.1201.41126";

/** Generate the same route reporting code for a verified webview API binding. */
export function routeReporter(api: string): string {
  return api + "=acquireVsCodeApi(),globalThis.__codexHelperReportRoute=(path,requestId)=>{if(typeof path!==\"string\")return;path=/^\\/(?:local\\/[a-f0-9-]{36}|first-run|extension\\/panel\\/new)?$/i.test(path)?path:\"/\";if(!requestId&&globalThis.__codexHelperLastRoute===path)return;globalThis.__codexHelperLastRoute=path;" + api + ".postMessage({type:\"codex-helper-view-route\",path,requestId,visible:!document.hidden,shellReady:[...document.querySelectorAll(\"button\")].some(el=>el.getClientRects().length>0),composerReady:[...document.querySelectorAll('.ProseMirror[contenteditable=\"true\"],textarea:not([disabled])')].some(el=>el.getClientRects().length>0)})}";
}

export const rspackPatches = [
  {
    path: "webview/assets/348410.770663f5ac.js",
    sha256: "92531c3d239f506a3d2ea7efb73b7b164dd0280ffcb1fe0018e67f82683eedfd",
    anchor: "let d=acquireVsCodeApi();",
    replacement: "let d;" + routeReporter("d") + ";",
    additionalPatches: [{
      // Handle probes after the native origin check and complete message reassembly.
      anchor: "r=e.message}return null==r||\"object\"!=typeof r||\"string\"!=typeof r.type?null:r}",
      replacement: "r=e.message}if(r?.type===\"codex-helper-probe\"){globalThis.__codexHelperReportRoute?.(globalThis.__codexHelperLastRoute,r.requestId);return null}return null==r||\"object\"!=typeof r||\"string\"!=typeof r.type?null:r}",
    }],
  },
  {
    path: "webview/assets/async/58959.0becb53355.js",
    sha256: "b73688f0b2ed44f5a7293cac80248df81d436d9fdec61fa60b45de3600767ecd",
    anchor: "function tg(){return R(ty(),\"useLocation() may be used only in the context of a <Router> component.\"),c.useContext(th).location}",
    replacement: "function tg(){R(ty(),\"useLocation() may be used only in the context of a <Router> component.\");let location=c.useContext(th).location;queueMicrotask(()=>globalThis.__codexHelperReportRoute?.(location.pathname));return location;}",
  },
  {
    path: "out/extension.js",
    sha256: "82db78badbfdb3d977cbb2f0e7e3e3f6d754e67685498f4044a59cf35b0b038a",
    anchor: "fr.window.registerWebviewViewProvider(jg.viewType,j,{webviewOptions:{retainContextWhenHidden:!0}})",
    replacement: "(require(\"./codex-helper-bridge.cjs\").install(j,fr,e,true),fr.window.registerWebviewViewProvider(jg.viewType,j,{webviewOptions:{retainContextWhenHidden:!0}}))",
  },
];
