import { describe, it, type TestContext } from "node:test";
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";

process.env.ANTHROPIC_CLIENT_SECRET = "fixture-secret +&=";
process.env.ANTHROPIC_CLI_VERSION = "2.1.98";
// Constants capture environment at module load; import only after setting fixture values.
const { exchangeCodeForTokens, refreshTokens, getTokenRetryDelayMs } = await import("./oauth.js");

type Reply = { status: number; body: string } | Error;
const ok = { status: 200, body: JSON.stringify({ access_token: "new-access", refresh_token: "new-refresh", expires_in: 3600 }) };
const overloaded = (seconds: number): Reply => ({ status: 529, body: JSON.stringify({ error: { message: "Overloaded" }, retry_after: seconds }) });

function endpoint(t: TestContext, replies: Reply[]) {
  const calls: string[][] = [];
  const waits: number[] = [];
  t.mock.method(childProcess, "execFileSync", ((file: string, args: string[]) => {
    assert.equal(file, "curl");
    const reply = replies[Math.min(calls.length, replies.length - 1)];
    calls.push(args);
    if (reply instanceof Error) throw reply;
    return `${reply.body}\n__HTTP_STATUS__${reply.status}`;
  }) as typeof childProcess.execFileSync);
  t.mock.method(Atomics, "wait", (_array: unknown, _index: number, _value: number, timeout: number) => {
    waits.push(timeout);
    return "ok" as const;
  });
  t.mock.method(console, "error", () => {});
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  return { calls, waits };
}

function form(args: string[]): URLSearchParams {
  assert.ok(args.includes("Content-Type: application/x-www-form-urlencoded"));
  return new URLSearchParams(args[args.indexOf("-d") + 1]);
}

describe("OAuth token requests", () => {
  it("form-encodes authorization codes, PKCE, redirect URI, and optional secret", (t) => {
    const { calls } = endpoint(t, [ok]);
    const before = Date.now();
    const result = exchangeCodeForTokens("code +&=/#", "verifier +&=", "http://localhost:1234/callback?a=b&c=d");
    assert.equal(result.access, "new-access");
    assert.equal(result.refresh, "new-refresh");
    assert.ok(result.expires >= before + 3600000);
    const payload = form(calls[0]);
    assert.equal(payload.get("grant_type"), "authorization_code");
    assert.equal(payload.get("code"), "code +&=/#");
    assert.equal(payload.get("code_verifier"), "verifier +&=");
    assert.equal(payload.get("redirect_uri"), "http://localhost:1234/callback?a=b&c=d");
    assert.equal(payload.get("client_secret"), "fixture-secret +&=");
  });

  it("form-encodes refresh tokens and the optional secret", (t) => {
    const { calls } = endpoint(t, [ok]);
    assert.equal(refreshTokens("refresh +&=").access, "new-access");
    const payload = form(calls[0]);
    assert.equal(payload.get("grant_type"), "refresh_token");
    assert.equal(payload.get("refresh_token"), "refresh +&=");
    assert.equal(payload.get("client_secret"), "fixture-secret +&=");
  });

  it("omits client_secret from both grants for a public client", () => {
    const code = `
      import assert from 'node:assert/strict';
      import cp from 'node:child_process';
      import { syncBuiltinESMExports } from 'node:module';
      const calls = [];
      cp.execFileSync = (file, args) => {
        assert.equal(file, 'curl');
        calls.push(args);
        return '${ok.body}\\n__HTTP_STATUS__200';
      };
      syncBuiltinESMExports();
      const { exchangeCodeForTokens, refreshTokens } = await import(${JSON.stringify(new URL("./oauth.js", import.meta.url).href)});
      exchangeCodeForTokens('code', 'verifier');
      refreshTokens('refresh');
      assert.equal(calls.length, 2);
      for (const args of calls) {
        const body = new URLSearchParams(args[args.indexOf('-d') + 1]);
        assert.equal(body.has('client_secret'), false);
        assert.ok(body.get('client_id'));
      }
    `;
    childProcess.execFileSync(process.execPath, ["--input-type=module", "-e", code], {
      env: { ...process.env, ANTHROPIC_CLIENT_SECRET: "", ANTHROPIC_CLI_VERSION: "2.1.98" },
    });
  });
});

describe("token endpoint retries", () => {
  for (const status of [429, 529]) {
    it(`retries ${status} and honors nested retry_after`, (t) => {
      const { calls, waits } = endpoint(t, [{ status, body: '{"error":{"retry_after":"0"}}' }, ok]);
      assert.equal(refreshTokens("fixture-refresh").access, "new-access");
      assert.equal(calls.length, 2);
      assert.deepEqual(waits, [0]);
    });
  }

  it("preserves the real last error when all three attempts fail", (t) => {
    const { calls, waits } = endpoint(t, [overloaded(0)]);
    assert.throws(() => refreshTokens("fixture-refresh"), /Token refresh failed \(529\): Overloaded/);
    assert.equal(calls.length, 3);
    assert.deepEqual(waits, [0, 0]);
  });

  it("returns long waits to OpenCode without blocking or retrying", (t) => {
    const { calls, waits } = endpoint(t, [overloaded(600), ok]);
    assert.throws(() => refreshTokens("fixture-refresh"), /failed \(529\): Overloaded/);
    assert.equal(calls.length, 1);
    assert.deepEqual(waits, []);
  });

  it("does not retry invalid grants", (t) => {
    const { calls, waits } = endpoint(t, [{ status: 400, body: '{"error":"invalid_grant"}' }, ok]);
    assert.throws(() => refreshTokens("fixture-refresh"), /failed \(400\): invalid_grant/);
    assert.equal(calls.length, 1);
    assert.deepEqual(waits, []);
  });

  it("retries curl failures and preserves the final exception", (t) => {
    const failure = new Error("curl failed");
    const { calls, waits } = endpoint(t, [failure]);
    assert.throws(() => refreshTokens("fixture-refresh"), (error) => error === failure);
    assert.equal(calls.length, 3);
    assert.equal(waits.length, 2);
  });

  it("honors numeric and nested delays, capped at ten seconds", () => {
    assert.equal(getTokenRetryDelayMs(529, '{"retry_after":2}', 0), 2000);
    assert.equal(getTokenRetryDelayMs(429, '{"error":{"retry_after":"3"}}', 0), 3000);
    assert.equal(getTokenRetryDelayMs(529, '{"retry_after":10}', 0), 10000);
    assert.equal(getTokenRetryDelayMs(529, '{"retry_after":10.001}', 0), null);
  });

  it("uses bounded backoff for missing or invalid retry_after", () => {
    assert.equal(getTokenRetryDelayMs(529, "not json", 0), 2000);
    assert.equal(getTokenRetryDelayMs(529, "{}", 3), 8000);
    assert.equal(getTokenRetryDelayMs(429, "{}", 1, 0.5), 2500);
    assert.equal(getTokenRetryDelayMs(529, '{"retry_after":-1}', 0), 2000);
  });
});
