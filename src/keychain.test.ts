import { describe, it, type TestContext } from "node:test";
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import { syncBuiltinESMExports } from "node:module";

process.env.ANTHROPIC_CLI_VERSION = "2.1.98";
// Constants capture environment at module load; import only after setting fixture values.
const { readClaudeCredentials, selectClaudeCredentials, getClaudeTokens } = await import("./keychain.js");
const real = { claudeAiOauth: { accessToken: "fixture-access", refreshToken: "fixture-refresh", expiresAt: Date.now() + 3600000 } };
const mcpOnly = { mcpOAuth: { fixture: "token" } };

function keychain(t: TestContext, replies: unknown[], file: unknown = null) {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { value: "darwin" });
  const calls: string[][] = [];
  let fileReads = 0;
  t.mock.method(os, "userInfo", (() => ({ username: "user '$(fixture)'" })) as typeof os.userInfo);
  t.mock.method(childProcess, "execFileSync", ((command: string, args: string[]) => {
    assert.equal(command, "security");
    const reply = replies[calls.length];
    calls.push(args);
    if (reply instanceof Error) throw reply;
    return JSON.stringify(reply);
  }) as typeof childProcess.execFileSync);
  t.mock.method(fs, "readFileSync", ((): string | Buffer => {
    fileReads++;
    return JSON.stringify(file);
  }) as typeof fs.readFileSync);
  syncBuiltinESMExports();
  t.after(() => {
    Object.defineProperty(process, "platform", platform);
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  return { calls, fileReads: () => fileReads };
}

describe("Claude credential selection", () => {
  it("skips MCP-only and failed lookups and keeps the first OAuth item", () => {
    const other = { claudeAiOauth: { ...real.claudeAiOauth, accessToken: "other" } };
    assert.equal(selectClaudeCredentials([null, mcpOnly as never, real, other]), real);
    assert.equal(selectClaudeCredentials([null, mcpOnly as never]), null);
  });

  it("scopes to the current account without shell interpolation or another lookup", (t) => {
    const mock = keychain(t, [real]);
    assert.deepEqual(readClaudeCredentials(), real);
    assert.deepEqual(mock.calls, [["find-generic-password", "-s", "Claude Code-credentials", "-a", "user '$(fixture)'", "-w"]]);
    assert.equal(mock.fileReads(), 0);
  });

  it("uses the historical lookup when the scoped item only has MCP tokens", (t) => {
    const mock = keychain(t, [mcpOnly, real]);
    assert.deepEqual(readClaudeCredentials(), real);
    assert.deepEqual(mock.calls[1], ["find-generic-password", "-s", "Claude Code-credentials", "-w"]);
    assert.equal(mock.fileReads(), 0);
  });

  it("falls back to the credential file when neither item has OAuth", (t) => {
    const mock = keychain(t, [mcpOnly, mcpOnly], real);
    assert.deepEqual(readClaudeCredentials(), real);
    assert.equal(mock.calls.length, 2);
    assert.equal(mock.fileReads(), 1);
  });

  it("falls back to the credential file when the Keychain is unavailable", (t) => {
    const mock = keychain(t, [new Error("unavailable"), new Error("unavailable")], real);
    assert.deepEqual(readClaudeCredentials(), real);
    assert.equal(mock.fileReads(), 1);
  });

  it("uses the historical lookup when no passwd entry exists", (t) => {
    const mock = keychain(t, [real]);
    t.mock.method(os, "userInfo", () => { throw new Error("no passwd entry"); });
    syncBuiltinESMExports();
    assert.deepEqual(readClaudeCredentials(), real);
    assert.deepEqual(mock.calls, [["find-generic-password", "-s", "Claude Code-credentials", "-w"]]);
  });

  it("returns valid CLI tokens without refreshing", (t) => {
    const mock = keychain(t, [real]);
    assert.deepEqual(getClaudeTokens({ refreshExpired: false }), {
      access: real.claudeAiOauth.accessToken,
      refresh: real.claudeAiOauth.refreshToken,
      expires: real.claudeAiOauth.expiresAt,
    });
    assert.equal(mock.calls.length, 1);
  });
});
