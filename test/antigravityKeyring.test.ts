import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
vi.mock("vscode", () => ({}));
import { AntigravityNative } from "../src/antigravityNative";

let root = "";
const target = "codex-account-helper-test-" + randomUUID();
const profile = JSON.stringify({fixture: "dummy-credential-中文"});
beforeEach(async () => {
  if (process.platform !== "win32") {return;}
  root = await mkdtemp(join(tmpdir(), "helper-keyring-test-"));
  await mkdir(join(root,"media"));
  await mkdir(join(root, ".gemini"));
  // Isolate both fixed credential names and the migration marker before running the fixture.
  let source = await readFile("media/antigravity-keyring.ps1","utf8");
  source = source.replaceAll("gemini:antigravity", target)
    .replace("Environment.GetFolderPath(Environment.SpecialFolder.UserProfile)", `@"${root}"`);
  expect(source).not.toContain("gemini:antigravity");
  expect(source).toContain(`"${target}"`);
  expect(source).toContain(`"${target}-unified"`);
  expect(source).toContain(`@"${root}"`);
  source = source.replace("    // Read only the native Antigravity slot.", `
    [DllImport("advapi32.dll", EntryPoint="CredDeleteW", CharSet=CharSet.Unicode)] static extern bool CredDelete(string target,int type,int flags);
    public static void DeleteFixture(){CredDelete("${target}",1,0);CredDelete("${target}-unified",1,0);}
    // Read only the native Antigravity slot.`);
  source = source.replace("  if ($request.action -eq 'read') {", "  if ($request.action -eq 'test_delete') { [AntigravityKeyring]::DeleteFixture(); [Console]::Write('{}') } elseif ($request.action -eq 'read') {");
  await writeFile(join(root,"media","antigravity-keyring.ps1"),source);
});
afterEach(async () => {
  if (!root) {return;}
  const result = spawnSync("powershell.exe",["-NoLogo","-NoProfile","-NonInteractive","-ExecutionPolicy","Bypass","-File",join(root,"media","antigravity-keyring.ps1")],
    {input:JSON.stringify({action:"test_delete"}),encoding:"utf8",windowsHide:true,timeout:15000});
  expect(result.status).toBe(0);
  await rm(root,{recursive:true,force:true});
});
it.skipIf(process.platform !== "win32")("checks the exact hub and explains competing processes without disclosing their arguments", async () => {
  const file = join(root, "media", "antigravity-keyring.ps1");
  const source = await readFile(file, "utf8");
  const inventory = `Get-CimInstance Win32_Process -Filter "Name='agy.exe'"`;
  expect(source).toContain(inventory);
  const native = new AntigravityNative(() => root);
  const rpc = vi.fn(async () => ({}));
  Object.assign(native, {endpoint: async () => ({port: 4242}), rpc});
  const hub = "agy.exe --hub --hub-port=4242";
  const agent = '"C:\\Test Folder\\agy.exe" acp --app-data-dir antigravity';
  const cases: [Array<string | null>, string][] = [
    [[], "无法确认本窗口"], [["agy.exe --hub --hub-port=42420"], "无法确认本窗口"],
    [[hub, hub], "无法确认本窗口"], [[hub, agent], "协作工具"], [[hub, "agy.exe acp"], "协作工具"],
    [[hub, "agy.exe --hub --hub-port 1234"], "另一个窗口"],
    [[hub, "agy.exe --print"], "其他 Antigravity 进程"], [[hub, null], "其他 Antigravity 进程"],
    [[hub, agent, "agy.exe --hub --hub-port=1234"], "其他 Antigravity 进程"], [[hub], ""],
  ];
  for (const [lines, reason] of cases) {
    rpc.mockClear();
    const fixture = lines.map(line => ({CommandLine: line && line + " private-fixture"}));
    await writeFile(file, source.replace(inventory, `foreach ($item in ('${JSON.stringify(fixture)}' | ConvertFrom-Json)) { $item }`));
    if (!reason) {
      await native.assertIdle();
      expect(rpc).toHaveBeenCalledExactlyOnceWith({port: 4242}, "GetAllCascadeTrajectories");
    } else {
      const result = native.assertIdle();
      await expect(result).rejects.toThrow(reason);
      await expect(result).rejects.not.toThrow("private-fixture");
      expect(rpc).not.toHaveBeenCalled();
    }
  }
}, 30000);

it.skipIf(process.platform !== "win32")("round-trips UTF-8 fixture credentials, checks concurrent updates and preserves the existing record on conflict", async () => {
  const native = new AntigravityNative(() => root);
  expect(await native.read()).toBeNull();
  await native.exchange(null,profile);
  expect(await native.read()).toBe(profile);
  await expect(native.exchange(null,"other")).rejects.toThrow("已被另一进程更新");
  await expect(native.exchange("stale","other")).rejects.toThrow("已被另一进程更新");
  expect(await native.read()).toBe(profile);
  const next = JSON.stringify({fixture:"second-dummy-credential"});
  await native.exchange(profile,next);
  expect(await native.read()).toBe(next);
},15000);

it.skipIf(process.platform !== "win32")("uses the unified login after migration and never overwrites or falls back to the old login", async () => {
  const native = new AntigravityNative(() => root);
  const marker = join(root, ".gemini", "antigravity-unified-session");
  const old = JSON.stringify({ token: null, aicode_scope_sign_out_attempted_at: 1 });
  await native.exchange(null, old);
  await writeFile(marker, "");
  expect(await native.read()).toBeNull();
  await expect(native.exchange(old, profile)).rejects.toThrow("已被另一进程更新");
  await native.exchange(null, profile);
  expect(await native.read()).toBe(profile);
  await rm(marker);
  await mkdir(marker);
  await expect(native.exchange(old, profile)).rejects.toThrow("安全存储操作失败");
  await rm(marker, { recursive: true });
  expect(await native.read()).toBe(old);
},15000);
