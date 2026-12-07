import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createServer, type Server, type Socket } from "node:net";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

const ports = vi.hoisted(() => ({ endpoint: "" }));
vi.mock("node:net", async importOriginal => {
  const actual = await importOriginal<typeof import("node:net")>();
  return { ...actual, createConnection: () => actual.createConnection(ports.endpoint) };
});
import { readNativeCodexSessionRunning, startNativeCodexSessionTurn, disposeNativeCodexSessionStatus } from "../src/services/codexNativeSessionStatus";

const id = "aaaaaaaa-1111-2222-3333-bbbbbbbbbbbb";
let root = "", server: Server;
let version = 13, revision = 0, initialStatus = "idle";
const clients = new Set<Socket>();
const requests: { method?: string; version?: number }[] = [];

function send(socket: Socket, value: object): void {
  const body = Buffer.from(JSON.stringify(value)), frame = Buffer.alloc(4 + body.length);
  frame.writeUInt32LE(body.length); body.copy(frame, 4); socket.write(frame);
}
function snapshot(socket: Socket, type = "idle"): void {
  send(socket, { type: "broadcast", method: "thread-stream-state-changed", version, sourceClientId: "fixture-owner",
    params: { hostId: "local", conversationId: id, change: { type: "snapshot", revision: ++revision,
      conversationState: { id, rolloutPath: join(root, "rollout.jsonl"), threadRuntimeStatus: { type } } } } });
}
function patchStatus(socket: Socket, type: string): void {
  const baseRevision = revision++;
  send(socket, { type: "broadcast", method: "thread-stream-state-changed", version, sourceClientId: "fixture-owner",
    params: { hostId: "local", conversationId: id, change: { type: "patches", baseRevision, revision,
      patches: [{ op: "replace", path: ["threadRuntimeStatus"], value: { type } }] } } });
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "helper-native-status-"));
  await mkdir(join(root, "ipc"), { mode: 0o700 });
  ports.endpoint = process.platform === "win32" ? `\\\\.\\pipe\\helper-native-${randomUUID()}` : join(root, "ipc", "ipc.sock");
  version = 13; revision = 0; initialStatus = "idle"; requests.length = 0;
  server = createServer(socket => {
    clients.add(socket); socket.on("close", () => clients.delete(socket));
    let buffered = Buffer.alloc(0);
    socket.on("data", data => {
      buffered = Buffer.concat([buffered, data]);
      while (buffered.length >= 4 && buffered.length >= 4 + buffered.readUInt32LE(0)) {
        const length = buffered.readUInt32LE(0);
        const message = JSON.parse(buffered.subarray(4, 4 + length).toString("utf8")) as {
          type: string; method: string; version: number; requestId?: string; params?: { following?: boolean };
        };
        buffered = buffered.subarray(4 + length);
        if (message.method === "initialize") send(socket, { type: "response", method: "initialize", result: { clientId: "fixture-client" } });
        else if (message.method === "thread-stream-following-changed" && message.params?.following) snapshot(socket, initialStatus);
        else if (message.method === "thread-follower-start-turn") {
          requests.push(message);
          send(socket, { type: "response", requestId: message.requestId, resultType: "success", result: { result: { turn: { id: "accepted-summary" } } } });
        }
      }
    });
  });
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(ports.endpoint, resolve); });
});
afterEach(async () => {
  disposeNativeCodexSessionStatus();
  for (const socket of clients) socket.destroy();
  clients.clear();
  await new Promise<void>(resolve => server.close(() => resolve()));
  await rm(root, { recursive: true, force: true });
});

it("reads the installed official v13 idle/active states and submits a summary through its confirmed owner", async () => {
  expect(await readNativeCodexSessionRunning(root, id)).toBe(false);
  for (const socket of clients) patchStatus(socket, "active");
  await vi.waitFor(async () => expect(await readNativeCodexSessionRunning(root, id)).toBe(true));
  for (const socket of clients) patchStatus(socket, "idle");
  await vi.waitFor(async () => expect(await readNativeCodexSessionRunning(root, id)).toBe(false));
  const accepted = vi.fn();
  expect(await startNativeCodexSessionTurn(root, id, { threadId: id }, undefined, accepted)).toBe(true);
  expect(accepted).toHaveBeenCalledExactlyOnceWith("accepted-summary");
  expect(requests).toHaveLength(1);
  expect(requests[0]).toMatchObject({ method: "thread-follower-start-turn", version: 2 });
});

it("distinguishes a loading native owner from a request whose result is unknown", async () => {
  initialStatus = "notLoaded";
  expect(await readNativeCodexSessionRunning(root, id)).toBe(false);
  await expect(startNativeCodexSessionTurn(root, id, { threadId: id })).rejects.toMatchObject({ name: "NativeTurnNotSent" });
  expect(requests).toHaveLength(0);
  for (const socket of clients) patchStatus(socket, "idle");
  const accepted = vi.fn();
  await vi.waitFor(async () => {
    expect(await startNativeCodexSessionTurn(root, id, { threadId: id }, undefined, accepted)).toBe(true);
  });
  expect(accepted).toHaveBeenCalledExactlyOnceWith("accepted-summary");
  expect(requests).toHaveLength(1);
});

it.each([11, 14])("keeps unreviewed stream version %s unknown and sends no turn", async streamVersion => {
  version = streamVersion;
  expect(await readNativeCodexSessionRunning(root, id)).toBeUndefined();
  expect(requests).toHaveLength(0);
});
