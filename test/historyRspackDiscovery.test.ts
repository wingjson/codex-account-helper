import { afterEach, expect, it } from "vitest";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Script } from "node:vm";
import { copyCurrentOfficial } from "./currentOfficialFixture";
import { readdir } from "node:fs/promises";
import { installOfficialHistory } from "../src/historyPatch";

const prefix = join(tmpdir(), "helper-history-discovery-");
const roots: string[] = [];

async function fixture() {
  const root = await mkdtemp(prefix);
  roots.push(root);
  const assets = join(root, "webview/assets/async");
  await mkdir(assets, { recursive: true });
  await writeFile(join(root, "package.json"), JSON.stringify({ publisher: "openai", name: "chatgpt", version: "99.1.2" }));
  const page = join(assets, "501.abc123.js");
  await writeFile(page, 'export const __rspack_esm_ids=[501];export const __webpack_modules__={Page(e,t,q){var j=q("renamedJSX");const body=(0,j.jsx)("main",{});q.d(t,{},{NewThreadPanelPage:function(){return {children:(0,j.jsxs)("div",{className:"relative flex h-full flex-col",children:[body,footer]})}}})}};');
  await writeFile(join(assets, "71.def456.js"), 'export const __rspack_esm_ids=[71];export const __webpack_modules__={Hdr0(e,t,q){q.d(t,{Header:()=>Header});const markers=["codex.recentTasksMenu.tooltip","open-recent-tasks-menu","Chat history"];function Header(){return markers}}};');
  await writeFile(join(assets, "901.aaa111.js"), 'export const __webpack_modules__={Home(e,t,q){var s=q("Bbed");const T=(0,s._)(async()=>(await q.e(71).then(()=>q("Hdr0"))).Header,{propagateLoadError:!0})}};');
  return { root, assets, page };
}

afterEach(async () => {
  for (const root of roots.splice(0)) {
    if (!resolve(root).startsWith(resolve(prefix))) {throw new Error("Invalid test cleanup path");}
    await rm(root, { recursive: true, force: true });
  }
});

it("discovers changed chunk names and bindings, preserves originals and is idempotent", async () => {
  const f = await fixture();
  const original = await readFile(f.page, "utf8");
  expect(await installOfficialHistory(f.root)).toBe(true);
  const next = await readFile(f.page, "utf8");
  expect(next).toContain('q.e(71).then(()=>q("Hdr0"))).Header');
  expect(next).toContain('children:[(0,j.jsx)(codexHelperNativeHeader,{}),body,footer]');
  expect(await readFile(join(f.root, ".codex-helper-backup/webview/assets/async/501.abc123.js"), "utf8")).toBe(original);
  expect(await installOfficialHistory(f.root)).toBe(false);
  await writeFile(f.page, next + "/* foreign edit */");
  await expect(installOfficialHistory(f.root)).rejects.toThrow();
  expect(await readFile(f.page, "utf8")).toBe(next + "/* foreign edit */");
});

it("recognizes a direct lazy call with the import bound inside the same home module", async () => {
  const f = await fixture();
  const file = join(f.assets, "901.aaa111.js");
  const source = (await readFile(file, "utf8")).replace("(0,s._)", "s._");
  await writeFile(file, source.replace('var s=q("Bbed");', 'var s=q("other");')
    .replace("Home(e,t,q)", 'Other(e,t,q){var s=q("Bbed")},Home(e,t,q)'));
  await expect(installOfficialHistory(f.root)).rejects.toThrow(/加载器/);
  await writeFile(file, source);
  expect(await installOfficialHistory(f.root)).toBe(true);
  expect(await readFile(f.page, "utf8")).toContain('q.e(71).then(()=>q("Hdr0"))).Header');
  expect(await installOfficialHistory(f.root)).toBe(false);
});

it.each(["page", "header", "loader", "layout", "partial"])("refuses ambiguous or changed %s without writing the page", async kind => {
  const f = await fixture();
  if (kind === "page") {await cp(f.page, join(f.assets, "502.aaa222.js"));}
  if (kind === "header") {await cp(join(f.assets, "71.def456.js"), join(f.assets, "72.aaa222.js"));}
  if (kind === "loader") {await writeFile(join(f.assets, "901.aaa111.js"), "export const changed=true;");}
  if (kind === "layout") {await writeFile(f.page, (await readFile(f.page, "utf8")).replace("children:[body,footer]", "children:[other,body,footer]"));}
  if (kind === "partial") {await writeFile(f.page, (await readFile(f.page, "utf8")) + "/* codexHelperNativeHeader */");}
  const original = await readFile(f.page, "utf8");
  await expect(installOfficialHistory(f.root)).rejects.toThrow();
  expect(await readFile(f.page, "utf8")).toBe(original);
});

it("selects the native lazy-loaded Header when another entry point bundles a duplicate module", async () => {
  const f = await fixture();
  const header = await readFile(join(f.assets, "71.def456.js"), "utf8");
  await writeFile(join(f.assets, "72.bbb222.js"), header.replace("__rspack_esm_ids=[71]", "__rspack_esm_ids=[72]"));
  expect(await installOfficialHistory(f.root)).toBe(true);
  expect(await readFile(f.page, "utf8")).toContain('q.e(71).then(()=>q("Hdr0"))).Header');
});

const upstream = process.env["CODEX_HISTORY_UPSTREAM"];
it.skipIf(!upstream)("repairs the current actual Rspack artifacts and preserves the upstream page body", async () => {
  const root = await mkdtemp(prefix);
  roots.push(root);
  await copyCurrentOfficial(upstream!, root);
  expect(await installOfficialHistory(root)).toBe(true);
  const folder = "webview/assets/async";
  const backups = await readdir(join(root, ".codex-helper-backup", folder));
  expect(backups).toHaveLength(1);
  const page = join(folder, backups[0]!);
  const original = await readFile(join(root, ".codex-helper-backup", page), "utf8");
  const patched = await readFile(join(root, page), "utf8");
  expect(patched).toContain(").Header,{propagateLoadError:!0}");
  expect(() => new Script(patched.replaceAll("export const ", "const "))).not.toThrow();
  expect(patched.replace(/const codexHelperNativeHeader=.*?;(?=[\w$]+\.d\()/, "")
    .replace(/children:\[\(0,[\w$]+\.jsx\)\(codexHelperNativeHeader,\{\}\),/, "children:[")).toBe(original);
  expect(await installOfficialHistory(root)).toBe(false);
}, 120_000);
