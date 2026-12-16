import { parse } from "acorn";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { record } from "./models";

const binding = "[A-Za-z_$][\\w$]*";
const alias = "codexHelperNativeHeader";

interface NativeHistoryHeader {
  /** 会先执行原生初始化的 Header 包装文件名。 */
  file: string;
  /** 包装所委托的官方 Header 实现文件名。 */
  core: string;
  /** 实现模块对外导出的 Header 绑定名，用于识别官方已挂载的组件。 */
  coreExport: string;
}

/** 读取可选原件备份；输入文件路径；缺失返回 undefined；权限及其它文件错误传播。 */
async function optionalText(file: string): Promise<string | undefined> {
  try { return await readFile(file, "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {return undefined;}
    throw error;
  }
}

/** 查找唯一的官方 Header 包装；输入资源目录及普通文件名；返回包装和实现的导出信息；结构歧义或文件错误抛 Error。 */
async function nativeHeader(assets: string, files: string[]): Promise<NativeHistoryHeader> {
  const candidates: { name: string; text: string }[] = [];
  for (const name of files.filter(file => /^header-[a-f0-9]+\.js$/.test(file))) {
    const text = await readFile(join(assets, name), "utf8");
    if (new RegExp(`export\\{${binding} as Header\\};`).test(text)) {candidates.push({ name, text });}
  }
  if (candidates.length !== 1) {throw new Error("官方历史 Header 包装不唯一，未修改文件。");}
  const candidate = candidates[0]!;
  // The wrapper imports the application runtime and initializes the native Header before exporting it.
  const wrapper = new RegExp(`^import"\\./app-initial-[a-f0-9]+\\.js";import\\{([^}]+)\\}from"\\./(header-[a-f0-9]+\\.js)";(${binding})\\(\\);export\\{(${binding}) as Header\\};\\s*$`);
  const match = wrapper.exec(candidate.text);
  if (!match) {throw new Error("官方原生历史 Header 初始化结构已变化，未修改文件。");}
  const imported = match[1]!.split(",").map(item => new RegExp(`^(${binding})(?: as (${binding}))?$`).exec(item));
  const names = imported.map(item => item?.[2] ?? item?.[1]);
  if (imported.some(item => !item) || !names.includes(match[3]) || !names.includes(match[4]) || match[3] === match[4]) {
    throw new Error("官方原生历史 Header 导入不匹配，未修改文件。");
  }
  const core = await readFile(join(assets, match[2]!), "utf8");
  if (!["codex.recentTasksMenu.tooltip", "Chat history", "open-recent-tasks-menu"].every(text => core.includes(text))) {
    throw new Error("官方 Header 不再包含已识别的原生历史弹窗，未修改文件。");
  }
  return { file: candidate.name, core: match[2]!, coreExport: imported[names.indexOf(match[4])]![1]! };
}

/** 检查页面是否已经导入并渲染同一个原生 Header；输入 ESM 原文及 Header 来源；返回检测结果；未知相关导入结构抛 Error。 */
function hasNativeHeader(original: string, header: NativeHistoryHeader): boolean {
  const imports = Array.from(original.matchAll(/import\{([^}]+)\}from"\.\/(header-[a-f0-9]+\.js)";/g));
  for (const file of [header.file, header.core]) {
    const related = imports.filter(item => item[2] === file);
    if (original.includes(file) && related.length === 0) {
      throw new Error("官方 Header 页面导入结构已变化，未修改文件。");
    }
    for (const item of related) {
      for (const imported of item[1]!.split(",")) {
        const entry = new RegExp(`^(${binding})(?: as (${binding}))?$`).exec(imported);
        if (!entry) {throw new Error("官方 Header 页面导入结构已变化，未修改文件。");}
        const exported = file === header.file ? "Header" : header.coreExport;
        if (entry[1] !== exported) {continue;}
        const local = (entry[2] ?? entry[1]).replace(/\$/g, "\\$");
        if (new RegExp(`\\(0,${binding}\\.jsxs?\\)\\(${local},`).test(original)) {return true;}
      }
    }
  }
  return false;
}

/** 在已识别的新建页中插入原生 Header；输入原件及 Header 来源；返回新 ESM，已原生挂载时返回原文；布局或绑定歧义抛 Error。 */
function historyPage(original: string, header: NativeHistoryHeader): string {
  if (original.includes(alias)) {throw new Error("历史页面含未确认的适配，缺少可用原件备份。");}
  if (Array.from(original.matchAll(new RegExp(`export\\{${binding} as NewThreadPanelPage\\}`, "g"))).length !== 1) {
    throw new Error("官方新建页面结构已变化，未修改文件。");
  }
  if (hasNativeHeader(original, header)) {return original;}
  const imports = Array.from(original.matchAll(/import\{[^}]+\}from"\.\/codex-home-announcements-[a-f0-9]+\.js";/g));
  const roots = Array.from(original.matchAll(new RegExp('"data-vscode-context":`\\{"chatgpt\\.supportsNewChatMenu": true\\}`,children:\\(0,(' + binding + ')\\.jsxs\\)\\(`div`,\\{className:`relative flex h-full flex-col`,children:\\[(' + binding + '),(' + binding + ')\\]\\}\\)', "g")));
  if (imports.length !== 1 || roots.length !== 1 || roots[0]![2] === roots[0]![3]) {
    throw new Error("官方新建页面结构不唯一或已变化，未修改文件。");
  }
  const root = roots[0]!;
  const children = `children:[${root[2]},${root[3]}]`;
  const nextRoot = root[0].replace(children, `children:[(0,${root[1]}.jsx)(${alias},{}),${root[2]},${root[3]}]`);
  return original.replace(root[0], nextRoot)
    .replace(imports[0]![0], imports[0]![0] + `import{Header as ${alias}}from"./${header.file}";`);
}

/** Locate the factory that owns the page export or a lazy loader before checking its imports. */
function pageFactory(source: string, offset: number): string {
  const program = parse(source, { ecmaVersion: "latest", sourceType: "module" });
  for (const statement of program.body) {
    if (statement.type !== "ExportNamedDeclaration" || statement.declaration?.type !== "VariableDeclaration") {continue;}
    for (const variable of statement.declaration.declarations) {
      if (variable.id.type !== "Identifier" || variable.id.name !== "__webpack_modules__" || variable.init?.type !== "ObjectExpression") {continue;}
      for (const property of variable.init.properties) {
        if (property.type === "Property" && property.value.type === "FunctionExpression" && property.start <= offset && offset < property.end) {
          return source.slice(property.start, property.end);
        }
      }
    }
  }
  throw new Error("官方历史页面模块无法确认，未修改文件。");
}

/** Discover a unique Rspack new-panel page and reuse its verified native Header loader. */
async function rspackHistory(root: string): Promise<{ page: string; next: string }> {
  const assets = join(root, "webview", "assets");
  const directory = join(assets, "async");
  const files = (await readdir(directory, { withFileTypes: true }))
    .filter(entry => entry.isFile() && /^\d+\.[a-f0-9]+\.js$/.test(entry.name));
  const sources: { page: string; text: string }[] = [];
  // Large releases have more chunks than Windows can open simultaneously.
  for (let offset = 0; offset < files.length; offset += 16) {
    const batch = await Promise.all(files.slice(offset, offset + 16).map(async entry => {
      const page = "async/" + entry.name;
      const text = await optionalText(join(root, ".codex-helper-backup", "webview", "assets", page))
        ?? await readFile(join(assets, page), "utf8");
      return { page, text };
    }));
    sources.push(...batch.filter(({ text }) => text.includes("NewThreadPanelPage:function") || text.includes("Header:()=>") || text.includes(").Header")));
  }
  const pages = sources.filter(source => source.text.includes("NewThreadPanelPage:function"));
  const headers = sources.filter(source => source.text.includes("Header:()=>")
    && ["codex.recentTasksMenu.tooltip", "open-recent-tasks-menu", "Chat history"].every(marker => source.text.includes(marker)));
  if (pages.length !== 1) {throw new Error("官方 Rspack 历史页面不唯一，未修改文件。");}
  // Other entry points can bundle another copy of Header. Select only the
  // chunk actually used by the native lazy loader, rather than the first copy.
  const loadedHeaders: { chunk: string; module: string }[] = [];
  for (const header of headers) {
    const chunk = /__rspack_esm_ids=\[(\d+)\]/.exec(header.text)?.[1];
    const module = new RegExp("(?:[,{])(" + binding + ")\\((" + binding + "),(" + binding + "),(" + binding + ")\\)\\{\\4\\.d\\(\\3,\\{Header:\\(\\)=>").exec(header.text)?.[1];
    if (!chunk || !module) {continue;}
    // The bundler emits both (0,s._)(...) and s._(...). The binding must
    // belong to this factory, even when another module reuses its local name.
    const loader = new RegExp("(?:\\(0,(" + binding + ")\\._\\)|(?<![\\w$.])(" + binding + ")\\._)"
      + "\\(async\\(\\)=>\\(await (" + binding + ")\\.e\\(" + chunk + "\\)\\.then\\(\\(\\)=>\\3\\(\""
      + module.replaceAll("$", "\\$") + "\"\\)\\)\\)\\.Header,\\{propagateLoadError:!0\\}\\)");
    if (sources.some(source => {
      if (!source.text.includes(").Header,{propagateLoadError:!0}")) {return false;}
      const match = loader.exec(source.text);
      if (!match) {return false;}
      const factory = pageFactory(source.text, match.index);
      return [...factory.matchAll(/(?<![\w$.])([\w$]+)=([\w$]+)\("Bbed"\)/g)]
        .some(item => item[1] === (match[1] ?? match[2]) && item[2] === match[3]);
    })) {loadedHeaders.push({ chunk, module });}
  }
  if (loadedHeaders.length !== 1) {throw new Error("官方原生历史加载器无法唯一确认，未修改文件。");}
  const { chunk, module } = loadedHeaders[0]!;
  const { page, text } = pages[0]!;
  if (text.includes(alias) || text.includes(").Header")) {throw new Error("历史页面存在未确认的页头，请保留原件备份。");}
  const exports = [...text.matchAll(new RegExp("(" + binding + ")\\.d\\((" + binding + "),\\{\\},\\{NewThreadPanelPage:function\\(", "g"))];
  const roots = [...text.matchAll(new RegExp('children:\\(0,(' + binding + ')\\.jsxs\\)\\("div",\\{className:"relative flex h-full flex-col",children:\\[(' + binding + '),(' + binding + ')\\]\\}\\)', "g"))];
  if (exports.length !== 1 || roots.length !== 1) {throw new Error("官方 Rspack 新建页面结构已变化，未修改文件。");}
  const require = exports[0]![1]!;
  const [anchor, jsx, body, footer] = roots[0]!;
  const factory = pageFactory(text, exports[0]!.index);
  const imports = [...factory.matchAll(/(?<![\w$.])([\w$]+)=([\w$]+)\("[\w$]+"\)/g)]
    .filter(match => match[1] === jsx && match[2] === require);
  if (imports.length !== 1 || !factory.includes(anchor) || !factory.includes("(0," + jsx + ".jsx)(") || body === footer) {
    throw new Error("官方页面 JSX 绑定无法确认，未修改文件。");
  }
  const declaration = "const " + alias + '=(0,' + require + '("Bbed")._)(async()=>(await ' + require
    + ".e(" + chunk + ').then(()=>' + require + '("' + module + '"))).Header,{propagateLoadError:!0});';
  const next = text.replace(exports[0]![0], declaration + exports[0]![0])
    .replace(anchor, anchor.replace("children:[" + body + "," + footer + "]", "children:[(0," + jsx + ".jsx)(" + alias + ",{})," + body + "," + footer + "]"));
  return { page, next };
}

/** 补回官方新建页的原生历史入口；输入当前官方扩展目录；返回是否写入；结构、备份或文件异常传播。 */
export async function installOfficialHistory(officialRoot: string): Promise<boolean> {
  const pkg = record(JSON.parse(await readFile(join(officialRoot, "package.json"), "utf8")) as unknown);
  if (pkg?.["publisher"] !== "openai" || pkg["name"] !== "chatgpt") {
    throw new Error("目标目录不是官方 Codex 扩展，未修改文件。");
  }
  const assets = join(officialRoot, "webview", "assets");
  const files = (await readdir(assets, { withFileTypes: true })).filter(entry => entry.isFile()).map(entry => entry.name);
  const pages = files.filter(file => /^new-thread-panel-page-[a-f0-9]+\.js$/.test(file));
  // 同一份原生页面也可能随不同版本发布。核对页头和页面内容，再复用适配。
  const header = pages.length ? undefined : await optionalText(join(assets, "async/118527.a9c43be0f9.js"));
  const rspack = header !== undefined && createHash("sha256").update(header).digest("hex") ===
    "830e7c7698509f5a9b26c4870f5cf6c1b4f0fa15d7da2d71dcd282ce4457dd20";
  const discovered = !rspack && pages.length === 0 ? await rspackHistory(officialRoot) : undefined;
  if (!rspack && !discovered && pages.length !== 1) {throw new Error("官方新建历史页面不唯一，未修改文件。");}
  const page = discovered?.page ?? (rspack ? "async/154740.1bc16292e3.js" : pages[0]!);
  const file = join(assets, page);
  const current = await readFile(file, "utf8");
  const backup = join(officialRoot, ".codex-helper-backup", "webview", "assets", page);
  const saved = await optionalText(backup);
  const original = saved ?? current;
  let next: string;
  if (discovered) {
    next = discovered.next;
  } else if (rspack) {
    if (createHash("sha256").update(original).digest("hex") !== "7a4ffdc1ddaf3413b7babbe8faafc7f1ce17a08c8e7b6b77c8a374c2f87ba952") {
      throw new Error("官方新建页面与已验证版本不同，未修改文件。");
    }
    // Use the same lazy Header loader as the native home page in this release.
    next = original.replace("function v(e){return(0,r.jsx)(c.u,{awaitingGptContinuation", 'const ' + alias + '=(0,n("Bbed")._)(async()=>(await n.e(118527).then(()=>n("WjL2"))).Header,{propagateLoadError:!0});function v(e){return(0,r.jsx)(c.u,{awaitingGptContinuation')
      .replace('className:"relative flex h-full flex-col",children:[c,M]', 'className:"relative flex h-full flex-col",children:[(0,r.jsx)(' + alias + ',{}),c,M]');
  } else {
    next = historyPage(original, await nativeHeader(assets, files));
  }
  if (saved !== undefined && current !== original && current !== next) {
    throw new Error("官方历史页面已有其它修改，拒绝覆盖。");
  }
  if (current === next) {return false;}
  await mkdir(dirname(backup), { recursive: true });
  try { await writeFile(backup, original, { encoding: "utf8", flag: "wx" }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST" || await readFile(backup, "utf8") !== original) {throw error;}
  }
  const latest = await readFile(file, "utf8");
  if (latest === next) {return false;} // Another VS Code window completed the same repair.
  if (latest !== current) {throw new Error("历史页面在适配期间被修改，已停止写入。");}
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, next, "utf8");
    await rename(temp, file);
  } finally { await rm(temp, { force: true }); }
  return true;
}
