import { build } from "esbuild";
import { rm, mkdir } from "node:fs/promises";
import { buildGuard } from "./build-guard.mjs";
await rm("out", { recursive: true, force: true });
await mkdir("out", { recursive: true });
await buildGuard("out");
await build({
  entryPoints: ["src/extension.ts"],
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node22",
  external: ["vscode", "node:*"],
  outfile: "out/extension.js",
  legalComments: "eof",
});

await build({
  entryPoints: ["src/bridgePatch.ts"],
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node22",
  external: ["node:*"],
  outfile: "out/bridge-patch.cjs",
});

for (const [entry, outfile] of [["src/agents/host.ts", "out/agent-host.cjs"], ["src/agents/mcp.ts", "out/agent-mcp.cjs"]]) {
  await build({ entryPoints: [entry], bundle: true, platform: "node", format: "cjs", target: "node22", external: ["node:*"], outfile, legalComments: "eof" });
}
