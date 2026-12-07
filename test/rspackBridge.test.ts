import { expect, it } from "vitest";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { installOfficialBridge } from "../src/bridgePatch";
import { installOfficialHistory } from "../src/historyPatch";
import { rspackPatches } from "../src/rspackBridge";

const source = process.env["CODEX_RSPACK_UPSTREAM"];
it.skipIf(!source).each([false, true])("repairs the reviewed Rspack files, including across version changes (changed=%s)", async changedVersion => {
  const root = await mkdtemp(join(tmpdir(), "helper-rspack-test-"));
  const page = "webview/assets/async/154740.1bc16292e3.js";
  const header = "webview/assets/async/118527.a9c43be0f9.js";
  try {
    for (const file of ["package.json", ...rspackPatches.map(patch => patch.path), page, header]) {
      await mkdir(join(root, dirname(file)), { recursive: true });
      await cp(join(source!, file), join(root, file));
    }
    if (changedVersion) {
      const manifest = join(root, "package.json");
      const pkg = JSON.parse(await readFile(manifest, "utf8"));
      await writeFile(manifest, JSON.stringify({ ...pkg, version: "99.1.2" }));
    }
    expect(await installOfficialHistory(root)).toBe(true);
    expect(await installOfficialBridge(root, process.cwd())).toBe(true);
    const patched = await readFile(join(root, page), "utf8");
    expect(patched).toContain('n.e(118527).then(()=>n("WjL2"))).Header');
    expect(patched).toContain("children:[(0,r.jsx)(codexHelperNativeHeader,{}),c,M]");
    const nativeHeader = await readFile(join(root, header), "utf8");
    expect(nativeHeader).toContain("codex.recentTasksMenu.tooltip");
    expect(nativeHeader).toContain('addEventListener("open-recent-tasks-menu"');
    expect(await installOfficialHistory(root)).toBe(false);
    expect(await installOfficialBridge(root, process.cwd())).toBe(false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);
