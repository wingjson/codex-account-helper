import { afterEach, describe, expect, it, vi } from "vitest";
import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseAuth } from "../src/accounts";
import { CockpitCredentials } from "../src/cockpitCredentials";

interface Detail {
  id: string;
  email: string;
  account_id: string;
  organization_id?: string | null;
  auth_mode: string;
  tokens: { id_token: string; access_token: string; refresh_token: string };
  token_generation: number;
  token_updated_at: number;
  token_source_mode: string;
}

const roots: string[] = [];
const timestamp = 1770000000;
const storageId = `codex_${"a".repeat(32)}`;
const otherStorageId = `codex_${"b".repeat(32)}`;
const jwt = (claims: Record<string, unknown>): string =>
  `e30.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.invalid`;

function detail(id = storageId, workspace = "workspace-a", organization = "org-a"): Detail {
  return {
    id, email: "reader@example.invalid", account_id: workspace,
    organization_id: organization, auth_mode: "oauth",
    tokens: {
      id_token: jwt({ email: "reader@example.invalid", "https://api.openai.com/auth": {
        chatgpt_account_id: workspace, organization_id: organization,
      } }),
      access_token: jwt({ exp: timestamp + 3600, aud: "reader.example.invalid" }),
      refresh_token: "fixture-refresh-reader.invalid",
    },
    token_generation: 7, token_updated_at: timestamp, token_source_mode: "managed",
  };
}

function expectedAuth(value: Detail) {
  return {
    auth_mode: "chatgpt" as const, OPENAI_API_KEY: null,
    tokens: { ...value.tokens, account_id: value.account_id },
    last_refresh: "2026-02-02T02:40:00.000Z",
  };
}

function envelope(value: unknown, key: Buffer): Record<string, unknown> {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(value), "utf8"), cipher.final(), cipher.getAuthTag()]);
  return {
    version: 1, kind: "codex", algorithm: "AES-256-GCM",
    key_id: "local-secure-account-storage-v1", nonce: nonce.toString("base64"),
    ciphertext: ciphertext.toString("base64"), encrypted_at: timestamp,
  };
}

async function temporary(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "helper-cockpit-reader-"));
  roots.push(root);
  return root;
}

async function fixture(values: Detail[] = [detail()]) {
  const root = await temporary();
  const key = randomBytes(32);
  await mkdir(join(root, "codex_accounts"));
  await writeFile(join(root, "secure-account-storage.key"), key.toString("base64"));
  await writeFile(join(root, "codex_accounts.json"), JSON.stringify({ accounts: values.map(value => ({ id: value.id, email: value.email })) }));
  for (const value of values) {
    await writeFile(join(root, "codex_accounts", `${value.id}.json`), JSON.stringify(envelope(value, key)));
  }
  await writeFile(join(root, "config.json"), JSON.stringify({ token_keeper_enabled: true }));
  await writeFile(join(root, "server.json"), JSON.stringify({ pid: 4242 }));
  const account = parseAuth(expectedAuth(values[0]!)).account;
  return { root, key, values, account, reader: new CockpitCredentials(root, pid => pid === 4242) };
}

async function hashes(root: string): Promise<Record<string, string>> {
  const result: Record<string, string> = {};
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) {
      const nested = await hashes(path);
      for (const [name, digest] of Object.entries(nested)) result[`${entry.name}/${name}`] = digest;
    } else {
      result[entry.name] = createHash("sha256").update(await readFile(path)).digest("hex");
    }
  }
  return result;
}

async function expectSanitized(action: Promise<unknown>, root: string, value = detail()): Promise<void> {
  let failure: unknown;
  try { await action; } catch (error) { failure = error; }
  expect(failure).toBeInstanceOf(Error);
  if (!(failure instanceof Error)) return;
  expect(failure.message).toMatch(/Cockpit/);
  expect(failure.message).not.toContain(root);
  expect(failure.message).not.toContain(value.tokens.id_token);
  expect(failure.message).not.toContain(value.tokens.access_token);
  expect(failure.message).not.toContain(value.tokens.refresh_token);
  expect(failure.cause).toBeUndefined();
}

afterEach(async () => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

describe("passive Cockpit encrypted credentials", () => {
  it("does not create an absent profile, index, account, or key", async () => {
    const root = await temporary();
    const account = parseAuth(expectedAuth(detail())).account;
    expect(await new CockpitCredentials(join(root, "absent"), () => false).load(account)).toBeUndefined();
    expect(await new CockpitCredentials(root, () => false).load(account)).toBeUndefined();
    await writeFile(join(root, "codex_accounts.json"), JSON.stringify({ accounts: [] }));
    const before = await hashes(root);
    expect(await new CockpitCredentials(root, () => false).load(account)).toBeUndefined();
    expect(await hashes(root)).toEqual(before);
    expect(Object.keys(before)).toEqual(["codex_accounts.json"]);
  });

  it("ignores an unrelated email without reading its missing encrypted detail or key", async () => {
    const root = await temporary();
    await writeFile(join(root, "codex_accounts.json"), JSON.stringify({ accounts: [{ id: storageId, email: "other@example.invalid" }] }));
    const before = await hashes(root);
    expect(await new CockpitCredentials(root, () => false).load(parseAuth(expectedAuth(detail())).account)).toBeUndefined();
    expect(await hashes(root)).toEqual(before);
  });

  it("decrypts the exact account and recognizes a live managed token keeper without changing any bytes", async () => {
    const { root, account, reader, values } = await fixture();
    const before = await hashes(root);
    expect(await reader.load(account)).toEqual({ auth: expectedAuth(values[0]!), renewalManaged: true });
    expect(await hashes(root)).toEqual(before);
  });

  it("maps the Cockpit OAuth detail with organization metadata and no ID-token organization claim", async () => {
    const value = detail();
    value.tokens.id_token = jwt({ email: value.email, "https://api.openai.com/auth": { chatgpt_account_id: value.account_id } });
    value.tokens.access_token = jwt({ "https://api.openai.com/auth": { chatgpt_account_id: value.account_id } });
    const { root, account, reader } = await fixture([value]);
    expect(account.organizationId).toBeUndefined();
    const before = await hashes(root);
    expect(await reader.load(account)).toEqual({ auth: expectedAuth(value), renewalManaged: true });
    expect(await hashes(root)).toEqual(before);
  });

  it("rejects chatgpt as a Cockpit detail authentication mode", async () => {
    const value = detail();
    value.auth_mode = "chatgpt";
    const { root, account, reader } = await fixture([value]);
    await expectSanitized(reader.load(account), root);
  });

  it.each(["stopped", "disabled", "unmanaged", "missing-config", "missing-server"])("does not assign renewal ownership when the keeper is %s", async mode => {
    const value = detail();
    if (mode === "unmanaged") value.token_source_mode = "manual";
    const { root, account } = await fixture([value]);
    if (mode === "disabled") await writeFile(join(root, "config.json"), JSON.stringify({ token_keeper_enabled: false }));
    if (mode === "missing-config") await rm(join(root, "config.json"));
    if (mode === "missing-server") await rm(join(root, "server.json"));
    const result = await new CockpitCredentials(root, () => mode !== "stopped").load(account);
    expect(result).toEqual({ auth: expectedAuth(value), renewalManaged: false });
  });

  it("recognizes ESRCH as a stopped keeper using the default process probe", async () => {
    const { root, account } = await fixture();
    vi.spyOn(process, "kill").mockImplementation(() => { throw Object.assign(new Error("fixture stopped"), { code: "ESRCH" }); });
    expect(await new CockpitCredentials(root).load(account)).toEqual({ auth: expectedAuth(detail()), renewalManaged: false });
  });

  it.each(["EPERM", "EACCES"])("fails closed on %s instead of releasing renewal ownership", async code => {
    const { root, account } = await fixture();
    vi.spyOn(process, "kill").mockImplementation(() => { throw Object.assign(new Error(detail().tokens.refresh_token), { code }); });
    await expectSanitized(new CockpitCredentials(root).load(account), root);
  });

  it("finds the exact workspace among duplicate email entries", async () => {
    const first = detail(storageId, "wrong-workspace", "wrong-org");
    const second = detail(otherStorageId);
    const { root } = await fixture([first, second]);
    expect(await new CockpitCredentials(root, () => true).load(parseAuth(expectedAuth(second)).account))
      .toEqual({ auth: expectedAuth(second), renewalManaged: true });
  });

  it.each(["workspace", "organization"])("does not adopt valid credentials for another %s", async mismatch => {
    const source = mismatch === "workspace" ? detail(storageId, "other-workspace") : detail(storageId, "workspace-a", "other-org");
    const { root } = await fixture([source]);
    expect(await new CockpitCredentials(root, () => true).load(parseAuth(expectedAuth(detail())).account)).toBeUndefined();
  });

  it.each([null, ""])("accepts an absent organization represented as %s", async organization => {
    const value = detail();
    value.organization_id = organization;
    value.tokens.id_token = jwt({ email: value.email, "https://api.openai.com/auth": {
      chatgpt_account_id: value.account_id, organization_id: organization,
    } });
    const { reader, account } = await fixture([value]);
    expect(await reader.load(account)).toEqual({ auth: expectedAuth(value), renewalManaged: true });
  });

  it.each(["id", "email", "organization"])("rejects inconsistent decrypted %s metadata", async mismatch => {
    const { root, key, account } = await fixture();
    const value = detail();
    if (mismatch === "id") value.id = otherStorageId;
    if (mismatch === "email") value.email = "spoofed@example.invalid";
    if (mismatch === "organization") value.organization_id = "spoofed-org";
    await writeFile(join(root, "codex_accounts", `${storageId}.json`), JSON.stringify(envelope(value, key)));
    await expectSanitized(new CockpitCredentials(root, () => true).load(account), root);
  });

  it.each(["id-token", "access-token-chatgpt-account", "access-token-account"])("rejects another workspace hidden by detail metadata in %s", async mismatch => {
    const { root, key, account, reader } = await fixture();
    const value = detail();
    if (mismatch === "id-token") {
      value.tokens.id_token = detail(storageId, "workspace-b").tokens.id_token;
    } else {
      const field = mismatch === "access-token-chatgpt-account" ? "chatgpt_account_id" : "account_id";
      value.tokens.access_token = jwt({ "https://api.openai.com/auth": { [field]: "workspace-b" } });
    }
    await writeFile(join(root, "codex_accounts", `${storageId}.json`), JSON.stringify(envelope(value, key)));
    await expectSanitized(reader.load(account), root, value);
  });

  it.each(["opaque-fixture.invalid", jwt({ exp: timestamp + 3600 })])("accepts an access token without explicit workspace claims", async accessToken => {
    const value = detail();
    value.tokens.access_token = accessToken;
    const { account, reader } = await fixture([value]);
    expect(await reader.load(account)).toEqual({ auth: expectedAuth(value), renewalManaged: true });
  });

  it.each(["missing-detail", "unreadable-detail", "missing-key", "wrong-key", "invalid-key", "oversized-key"])("rejects %s for a matching candidate without replacing key or files", async damage => {
    const { root, account, reader } = await fixture();
    const file = join(root, "codex_accounts", `${storageId}.json`);
    if (damage === "missing-detail" || damage === "unreadable-detail") await rm(file);
    if (damage === "unreadable-detail") await mkdir(file);
    if (damage === "missing-key") await rm(join(root, "secure-account-storage.key"));
    if (damage === "wrong-key") await writeFile(join(root, "secure-account-storage.key"), randomBytes(32).toString("base64"));
    if (damage === "invalid-key") await writeFile(join(root, "secure-account-storage.key"), "fixture-invalid-key.invalid");
    if (damage === "oversized-key") await writeFile(join(root, "secure-account-storage.key"), "a".repeat(4097));
    const before = await hashes(root);
    await expectSanitized(reader.load(account), root);
    expect(await hashes(root)).toEqual(before);
  });

  it.each(["version", "algorithm", "kind", "key_id", "nonce", "tag", "json", "plaintext", "oversized"])("rejects an unsupported or corrupt %s account envelope", async damage => {
    const { root, key, account, reader } = await fixture();
    const secured = envelope(detail(), key);
    if (damage === "version") secured["version"] = 2;
    if (damage === "algorithm") secured["algorithm"] = "AES-128-GCM";
    if (damage === "kind") secured["kind"] = "other";
    if (damage === "key_id") secured["key_id"] = "unknown-key";
    if (damage === "nonce") secured["nonce"] = randomBytes(13).toString("base64");
    if (damage === "tag") {
      const bytes = Buffer.from(String(secured["ciphertext"]), "base64");
      bytes[bytes.length - 1] = (bytes[bytes.length - 1] ?? 0) ^ 1;
      secured["ciphertext"] = bytes.toString("base64");
    }
    const content = damage === "json" ? `invalid-${detail().tokens.refresh_token}`
      : damage === "plaintext" ? JSON.stringify(detail())
      : damage === "oversized" ? " ".repeat(1048577)
      : JSON.stringify(secured);
    await writeFile(join(root, "codex_accounts", `${storageId}.json`), content);
    await expectSanitized(reader.load(account), root);
  });

  it.each(["index-json", "index-shape", "index-size", "config-json", "config-shape", "server-json", "server-shape", "server-pid"])("redacts malformed existing %s metadata", async damage => {
    const { root, account, reader } = await fixture();
    const name = damage.startsWith("index") ? "codex_accounts.json" : damage.startsWith("config") ? "config.json" : "server.json";
    const content = damage.endsWith("json") ? `invalid-${detail().tokens.access_token}`
      : damage.endsWith("size") ? " ".repeat(1048577)
      : damage === "index-shape" ? JSON.stringify({ accounts: "invalid" })
      : damage === "server-pid" ? JSON.stringify({ pid: -1 })
      : "[]";
    await writeFile(join(root, name), content);
    await expectSanitized(reader.load(account), root);
  });

  it("rejects a traversal account id before looking outside the accounts directory", async () => {
    const { root, account, reader } = await fixture();
    await writeFile(join(root, "codex_accounts.json"), JSON.stringify({ accounts: [{ id: "../outside", email: account.email }] }));
    await writeFile(join(root, "outside.json"), JSON.stringify(detail()));
    const before = await hashes(root);
    await expectSanitized(reader.load(account), root);
    expect(await hashes(root)).toEqual(before);
  });

  it("accepts a UTF-8 BOM in JSON files and surrounding key whitespace", async () => {
    const { root, account, reader, key } = await fixture();
    for (const name of ["codex_accounts.json", "config.json", "server.json", `codex_accounts/${storageId}.json`]) {
      const file = join(root, name);
      await writeFile(file, `\uFEFF${await readFile(file, "utf8")}`);
    }
    await writeFile(join(root, "secure-account-storage.key"), `\uFEFF ${key.toString("base64")}\r\n`);
    expect(await reader.load(account)).toEqual({ auth: expectedAuth(detail()), renewalManaged: true });
  });
});
