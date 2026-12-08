import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
const ports = vi.hoisted(() => ({ extension: vi.fn() }));
vi.mock("vscode", () => ({ extensions: {getExtension: ports.extension}, commands: {executeCommand: vi.fn()} }));
import { AntigravityNative } from "../src/antigravityNative";

let server: Server;
let responses: Record<string, unknown>;
let status = 200;
beforeEach(async () => {
  responses = {GetAuthStatus: {authResult: {hasValidAuth: true}}, GetUserStatus: {userStatus: {email: "fixture@example.invalid"}}, GetAllCascadeTrajectories: {}};
  status = 200;
  server = createServer((request, response) => {
    expect(request.headers["x-codeium-csrf-token"]).toBe("fixture-csrf");
    const method = request.url!.split("/").at(-1)!;
    response.writeHead(status, {"Content-Type":"application/json"});
    response.end(JSON.stringify(responses[method]));
  });
  await new Promise<void>(resolve => server.listen(0,"127.0.0.1",resolve));
  ports.extension.mockReturnValue({activate: async () => ({port: (server.address() as AddressInfo).port, csrfToken: "fixture-csrf"})});
});
afterEach(async () => {await new Promise<void>(resolve => server.close(() => resolve()));});

it("only returns the identity confirmed by the native login and user status", async () => {
  const native = new AntigravityNative(() => "");
  expect(await native.status()).toEqual({email:"fixture@example.invalid"});
  responses["GetAuthStatus"] = {authResult: {hasValidAuth:false}};
  expect(await native.status()).toEqual({});
  responses["GetAuthStatus"] = {authResult:{}};
  expect(await native.status()).toEqual({});
  responses["GetAuthStatus"] = {};
  expect(await native.status()).toEqual({});
});

it("reads real-shaped plan and quota buckets including zero and an unknown reset time", async () => {
  const native = new AntigravityNative(() => "");
  responses["GetUserStatus"] = {userStatus: {email: "fixture@example.invalid", planStatus: {planInfo: {planName: "Pro"}}}};
  const reset = "2099-01-07T10:00:00Z";
  responses["RetrieveUserQuotaSummary"] = {response: {groups: [{displayName: "Gemini Models", buckets: [
    {window: "5h", remainingFraction: 0, resetTime: reset},
    {window: "weekly", remainingFraction: 0.75},
    {displayName: "Extra", remainingAmount: "2"},
    {window: "ignored", remainingFraction: 1, disabled: true},
  ]}]}};
  expect(await native.status(true)).toMatchObject({
    email: "fixture@example.invalid", plan: "Pro", quota: {checkedAt: expect.any(Number), groups: [
      {name: "Gemini Models", buckets: [
        {label: "五小时", remaining: 0, resetAt: Date.parse(reset) / 1000},
        {label: "每周", remaining: 75, resetAt: undefined},
        {label: "Extra", amount: 2},
      ]},
    ]},
  });
  responses["RetrieveUserQuotaSummary"] = {error: "unavailable"};
  expect(await native.status(true)).toEqual({email: "fixture@example.invalid", plan: "Pro", quotaUnavailable: true});
});

it("rejects unsupported or unavailable native authentication without exposing responses", async () => {
  const native = new AntigravityNative(() => "");
  responses["GetAuthStatus"] = {authResult: {hasValidAuth:"fixture-do-not-show"}};
  await expect(native.status()).rejects.toThrow("尚未确认");
  status = 403;
  await expect(native.status()).rejects.toThrow("原生状态");
  ports.extension.mockReturnValue(undefined);
  await expect(native.status()).rejects.toThrow("先安装");
});

it.each([
 {status:"CASCADE_RUN_STATUS_RUNNING"},
 {status:"CASCADE_RUN_STATUS_CANCELING"},
 {status:"CASCADE_RUN_STATUS_BUSY"},
 {status:"CASCADE_RUN_STATUS_IDLE",notFullyIdle:true},
 {status:"CASCADE_RUN_STATUS_IDLE",backgroundTaskCount:1},
 {status:"CASCADE_RUN_STATUS_IDLE",hasActiveChildren:true},
 {status:"CASCADE_RUN_STATUS_IDLE",hasRunningSubagents:true},
])("prevents switching while the native trajectory contains active work %o", async summary => {
  const native = new AntigravityNative(() => "");
  // Keep the native task RPC real; isolate the unrelated Windows process inventory.
  Object.assign(native, {keyring: vi.fn().mockResolvedValue({ok:true})});
  responses["GetAllCascadeTrajectories"] = {trajectorySummaries:{fixture:summary}};
  await expect(native.assertIdle()).rejects.toThrow("任务");
});

it("accepts an empty or fully idle native session and rejects unknown future status enums", async () => {
  const native = new AntigravityNative(() => "");
  Object.assign(native,{keyring:vi.fn().mockResolvedValue({ok:true})});
  await native.assertIdle();
  responses["GetAllCascadeTrajectories"] = {trajectorySummaries:{fixture:{status:"CASCADE_RUN_STATUS_IDLE"}}};
  await native.assertIdle();
  responses["GetAllCascadeTrajectories"] = {trajectorySummaries:{fixture:{status:"FUTURE_STATUS"}}};
  await expect(native.assertIdle()).rejects.toThrow("格式已变化");
});
