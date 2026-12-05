import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { join } from "node:path";
import type { OAuthTokens } from "./oauth.js";
import { refreshTokens } from "./oauth.js";

interface KeychainCredentials {
  claudeAiOauth: {
    accessToken: string;
    refreshToken: string;
    expiresAt: number;
    scopes?: string[];
    subscriptionType?: string;
    rateLimitTier?: string;
  };
}

interface GetClaudeTokensOptions {
  refreshExpired?: boolean;
  logRefreshFailures?: boolean;
}

// MCP-only items can share the service name with Claude's OAuth credentials.
export function selectClaudeCredentials(
  candidates: Array<KeychainCredentials | null>,
): KeychainCredentials | null {
  for (const candidate of candidates) {
    if (candidate?.claudeAiOauth) return candidate;
  }
  return null;
}

function readKeychainItem(account?: string): KeychainCredentials | null {
  const args = ["find-generic-password", "-s", "Claude Code-credentials"];
  if (account) args.push("-a", account);
  args.push("-w");
  try {
    const raw = execFileSync("security", args, {
      encoding: "utf8",
      timeout: 5000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return raw ? JSON.parse(raw) as KeychainCredentials : null;
  } catch {
    return null;
  }
}

/**
 * Read Claude CLI credentials from macOS Keychain.
 * Falls back to ~/.claude/.credentials.json on other platforms.
 */
export function readClaudeCredentials(): KeychainCredentials | null {
  if (process.platform === "darwin") {
    let account: string | undefined;
    try {
      account = userInfo().username;
    } catch {
      // A passwd entry may be absent for this uid.
    }
    const scoped = account ? selectClaudeCredentials([readKeychainItem(account)]) : null;
    const found = scoped ?? selectClaudeCredentials([readKeychainItem()]);
    if (found) return found;
  }

  // Fallback: credentials file
  try {
    const credPath = join(homedir(), ".claude", ".credentials.json");
    const raw = readFileSync(credPath, "utf8");
    return JSON.parse(raw) as KeychainCredentials;
  } catch {
    return null;
  }
}

/**
 * Get valid OAuth tokens from Claude CLI.
 * If expired, attempts to refresh via curl.
 */
export function getClaudeTokens(options: GetClaudeTokensOptions = {}): OAuthTokens | null {
  const refreshExpired = options.refreshExpired ?? true;
  const logRefreshFailures = options.logRefreshFailures ?? true;
  const creds = readClaudeCredentials();
  if (!creds?.claudeAiOauth) return null;

  const { accessToken, refreshToken, expiresAt } = creds.claudeAiOauth;

  // Token still valid (60s buffer)
  if (expiresAt > Date.now() + 60_000) {
    return {
      access: accessToken,
      refresh: refreshToken,
      expires: expiresAt,
    };
  }

  // Expired — try refresh only when the caller explicitly wants side effects.
  // Login/bootstrap paths use this in read-only mode so stale Claude CLI
  // keychain refresh tokens do not produce invalid_grant noise before a fresh
  // OAuth login starts.
  if (!refreshExpired) return null;

  if (refreshToken) {
    try {
      console.error("[opencode-oauth] Claude CLI token expired, refreshing...");
      return refreshTokens(refreshToken);
    } catch (err) {
      if (logRefreshFailures) console.error(`[opencode-oauth] Keychain refresh failed: ${err}`);
    }
  }

  return null;
}
