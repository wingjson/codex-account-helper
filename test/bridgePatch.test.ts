import { it, expect } from "vitest";
import { createHash } from "node:crypto";
import { patchVerifiedText } from "../src/bridgePatch";
it("官方文件哈希不符时拒绝注入，避免修改用户已改过或升级后的扩展", () => {
  expect(() =>
    patchVerifiedText("custom source", "0000", "source", "bridge"),
  ).toThrow(/版本|校验/);
});
it("只在校验通过且注入点唯一时修改", () => {
  const text = "before ANCHOR after";
  const hash = createHash("sha256").update(text).digest("hex");
  expect(patchVerifiedText(text, hash, "ANCHOR", "BRIDGE")).toBe(
    "before BRIDGE after",
  );
  const repeated = "ANCHOR ANCHOR";
  const repeatedHash = createHash("sha256").update(repeated).digest("hex");
  expect(() =>
    patchVerifiedText(repeated, repeatedHash, "ANCHOR", "BRIDGE"),
  ).toThrow(/唯一/);
});
