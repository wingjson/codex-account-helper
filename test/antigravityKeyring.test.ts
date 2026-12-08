import { afterAll, beforeAll, expect, it, vi } from "vitest";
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
beforeAll(async () => {
  if (process.platform !== "win32") {return;}
  root = await mkdtemp(join(tmpdir(), "helper-keyring-test-"));
  await mkdir(join(root,"media"));
  // Change the hard-coded target in an isolated copy. The production script only accepts its native slot.
  let source = await readFile("media/antigravity-keyring.ps1","utf8");
  source = source.replace('const string Target = "gemini:antigravity";', `const string Target = "${target}";`);
  source = source.replace("    // Read only the native Antigravity slot.", `
    [DllImport("advapi32.dll", EntryPoint="CredDeleteW", CharSet=CharSet.Unicode)] static extern bool CredDelete(string target,int type,int flags);
    public static void DeleteFixture(){CredDelete(Target,1,0);}
    // Read only the native Antigravity slot.`);
  source = source.replace("  if ($request.action -eq 'read') {", "  if ($request.action -eq 'test_delete') { [AntigravityKeyring]::DeleteFixture(); [Console]::Write('{}') } elseif ($request.action -eq 'read') {");
  await writeFile(join(root,"media","antigravity-keyring.ps1"),source);
});
afterAll(async () => {
  if (!root) {return;}
  const result = spawnSync("powershell.exe",["-NoLogo","-NoProfile","-NonInteractive","-ExecutionPolicy","Bypass","-File",join(root,"media","antigravity-keyring.ps1")],
    {input:JSON.stringify({action:"test_delete"}),encoding:"utf8",windowsHide:true,timeout:15000});
  expect(result.status).toBe(0);
  await rm(root,{recursive:true,force:true});
});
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
