import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { installOfficialHistory } from "../src/historyPatch";
import { installOfficialBridge } from "../src/bridgePatch";

const failure = vi.hoisted(() => ({ target: "" }));
vi.mock("node:fs/promises", async original => {
  const fs = await original<typeof import("node:fs/promises")>();
  return { ...fs, rename: async (from: string, to: string) => {
    if (to === failure.target) throw new Error("controlled history rename failure");
    return fs.rename(from, to);
  } };
});

const workspace = resolve(".superpowers/sdd/2026-11-13-auto-history");
const fixtures = [
  { version: "26.1106.51428", root: resolve(".superpowers/sdd/2026-11-12-official-bridge/upstream"),
    page: "new-thread-panel-page-b6935aa08a6a.js", wrapper: "header-5c551ad78912.js", core: "header-e1c620b8857f.js", children: "u,S", announcements: "codex-home-announcements-a284b0a5ef00.js" },
  { version: "26.1111.21308", root: resolve(".superpowers/sdd/2026-11-13-official-history/upstream"),
    page: "new-thread-panel-page-fe43df61b3f4.js", wrapper: "header-4710c519c2f0.js", core: "header-1b03ac258797.js", children: "d,S", announcements: "codex-home-announcements-97d6a59f35b5.js" },
];
const roots: string[] = [];

async function fixture(which = 1) {
  const source = fixtures[which]!;
  await mkdir(workspace, { recursive: true });
  const root = await mkdtemp(join(workspace, "history-test-"));
  roots.push(root);
  const assets = join(root, "webview/assets");
  await mkdir(assets, { recursive: true });
  await cp(join(source.root, "package.json"), join(root, "package.json"));
  for (const file of [source.page, source.wrapper, source.core]) {
    await cp(join(source.root, "webview/assets", file), join(assets, file));
  }
  return { ...source, root, assets, pagePath: join(assets, source.page) };
}

afterEach(async () => {
  failure.target = "";
  for (const root of roots.splice(0)) {
    if (!root.startsWith(workspace + sep)) throw new Error("Unsafe test cleanup target");
    await rm(root, { recursive: true, force: true });
  }
});

describe.skipIf(fixtures.some(item => !existsSync(join(item.root, "webview/assets", item.core))))("structural native history installation", { timeout: 60_000 }, () => {
  it.each([0, 1])("reuses the native wrapper on real artifact %s without a version table", async which => {
    const f = await fixture(which);
    const original = await readFile(f.pagePath, "utf8");
    const header = await readFile(join(f.assets, f.core), "utf8");
    const wrapper = await readFile(join(f.assets, f.wrapper), "utf8");
    expect(await installOfficialHistory(f.root)).toBe(true);
    const patched = await readFile(f.pagePath, "utf8");
    const expected = original.replace(`from"./${f.announcements}";`, `from"./${f.announcements}";import{Header as codexHelperNativeHeader}from"./${f.wrapper}";`)
      .replace(`children:[${f.children}]`, `children:[(0,F.jsx)(codexHelperNativeHeader,{}),${f.children}]`);
    expect(patched).toBe(expected);
    expect(await readFile(join(f.assets, f.core), "utf8")).toBe(header);
    expect(await readFile(join(f.assets, f.wrapper), "utf8")).toBe(wrapper);
    expect(await readFile(join(f.root, ".codex-helper-backup/webview/assets", f.page), "utf8")).toBe(original);
    expect(await installOfficialHistory(f.root)).toBe(false);
    expect(await readFile(f.pagePath, "utf8")).toBe(patched);
  });

  it("handles a later version with renamed assets and minified JSX variables", async () => {
    const f = await fixture();
    const oldPage = await readFile(f.pagePath, "utf8");
    const renamedPage = "new-thread-panel-page-abcdef012345.js";
    const renamedHeader = "header-012345abcdef.js";
    await writeFile(join(f.assets, renamedPage), oldPage.replaceAll("F.jsx", "K.jsx").replaceAll("F.jsxs", "K.jsxs").replace("children:[d,S]", "children:[mainBody,footer]"));
    await rm(f.pagePath);
    await cp(join(f.assets, f.wrapper), join(f.assets, renamedHeader));
    await rm(join(f.assets, f.wrapper));
    const pkg = JSON.parse(await readFile(join(f.root, "package.json"), "utf8"));
    pkg.version = "99.2000.12345";
    await writeFile(join(f.root, "package.json"), JSON.stringify(pkg));
    expect(await installOfficialHistory(f.root)).toBe(true);
    const output = await readFile(join(f.assets, renamedPage), "utf8");
    expect(output).toContain(`import{Header as codexHelperNativeHeader}from"./${renamedHeader}";`);
    expect(output).toContain("children:[(0,K.jsx)(codexHelperNativeHeader,{}),mainBody,footer]");
  });

  it("keeps complete installer and automatic history outputs identical", async () => {
    const f = await fixture();
    for (const file of ["out/extension.js", "webview/assets/app-initial-4f253310bfcc.js", "webview/assets/app-initial-2d019a54be8b.js"]) {
      await mkdir(join(f.root, file, ".."), { recursive: true });
      await cp(join(fixtures[1]!.root, file), join(f.root, file));
    }
    await installOfficialHistory(f.root);
    const before = await readFile(f.pagePath, "utf8");
    await installOfficialBridge(f.root, process.cwd());
    expect(await readFile(f.pagePath, "utf8")).toBe(before);
    expect(await installOfficialHistory(f.root)).toBe(false);
  });

  it.each(["wrapper", "core"])("does not add a second Header when a future upstream page renders it through its %s", async kind => {
    const f = await fixture();
    const imported = kind === "wrapper" ? `Header as existingNativeHeader}from"./${f.wrapper}";`
      : `t as existingNativeHeader}from"./${f.core}";`;
    const nativePage = `import{${imported}` + (await readFile(f.pagePath, "utf8"))
      .replace("children:[s,", "children:[(0,F.jsx)(existingNativeHeader,{}),s,");
    await writeFile(f.pagePath, nativePage);
    expect(await installOfficialHistory(f.root)).toBe(false);
    expect(await readFile(f.pagePath, "utf8")).toBe(nativePage);
    expect(existsSync(join(f.root, ".codex-helper-backup"))).toBe(false);
  });

  it("refuses an ambiguous page without creating a backup", async () => {
    const f = await fixture();
    const original = await readFile(f.pagePath, "utf8");
    await cp(f.pagePath, join(f.assets, "new-thread-panel-page-abcdef123456.js"));
    await expect(installOfficialHistory(f.root)).rejects.toThrow(/唯一|multiple|ambiguous/i);
    expect(await readFile(f.pagePath, "utf8")).toBe(original);
    expect(existsSync(join(f.root, ".codex-helper-backup"))).toBe(false);
  });

  it("refuses an ambiguous Header wrapper", async () => {
    const f = await fixture();
    await cp(join(f.assets, f.wrapper), join(f.assets, "header-abcdef123456.js"));
    await expect(installOfficialHistory(f.root)).rejects.toThrow(/唯一|multiple|ambiguous/i);
    expect(existsSync(join(f.root, ".codex-helper-backup"))).toBe(false);
  });

  it("refuses a Header without the native history contract", async () => {
    const f = await fixture();
    await writeFile(join(f.assets, f.core), "export{something as t};");
    await expect(installOfficialHistory(f.root)).rejects.toThrow(/原生历史/);
    expect(existsSync(join(f.root, ".codex-helper-backup"))).toBe(false);
  });

  it("leaves a changed root structure untouched", async () => {
    const f = await fixture();
    const changed = (await readFile(f.pagePath, "utf8")).replace("children:[d,S]", "children:[anotherNativeHeader,d,S]");
    await writeFile(f.pagePath, changed);
    await expect(installOfficialHistory(f.root)).rejects.toThrow(/页面结构/);
    expect(await readFile(f.pagePath, "utf8")).toBe(changed);
  });

  it("preserves a foreign edit after installation", async () => {
    const f = await fixture();
    await installOfficialHistory(f.root);
    const edited = (await readFile(f.pagePath, "utf8")) + "\n// another local edit";
    await writeFile(f.pagePath, edited);
    await expect(installOfficialHistory(f.root)).rejects.toThrow(/修改|edited/i);
    expect(await readFile(f.pagePath, "utf8")).toBe(edited);
  });

  it("refuses an unowned partial patch without an original backup", async () => {
    const f = await fixture();
    const edited = `import{Header as codexHelperNativeHeader}from"./${f.wrapper}";` + await readFile(f.pagePath, "utf8");
    await writeFile(f.pagePath, edited);
    await expect(installOfficialHistory(f.root)).rejects.toThrow(/备份|backup/i);
    expect(await readFile(f.pagePath, "utf8")).toBe(edited);
  });

  it("keeps the page intact and cleans the temporary file when replacement fails", async () => {
    const f = await fixture();
    const before = await readFile(f.pagePath, "utf8");
    failure.target = f.pagePath;
    await expect(installOfficialHistory(f.root)).rejects.toThrow("controlled history rename failure");
    expect(await readFile(f.pagePath, "utf8")).toBe(before);
    expect((await readdir(f.assets)).some(file => file.endsWith(".tmp"))).toBe(false);
  });
});
