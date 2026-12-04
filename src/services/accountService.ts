import crypto from "node:crypto";
import type { Database } from "bun:sqlite";
import {
  PASSWORD_MAX_LENGTH,
  PASSWORD_MIN_LENGTH,
  USERNAME_MAX_LENGTH,
  USERNAME_MIN_LENGTH,
  USERNAME_REGEX,
  type AccountProfile,
} from "@zephren/common-tcg";

export const DEFAULT_SESSION_COOKIE_NAME = "tcg_session";
export const DEFAULT_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const SESSION_TOKEN_BYTES = 32;

interface AccountRow {
  id: number;
  username: string;
  password_hash: string;
  created_at: string;
  updated_at: string;
  last_login_at: string;
}

interface SessionAccountRow extends AccountRow {
  token_hash: string;
  expires_at: string;
}

/**
 * Optional configuration for `AccountService`.
 */
export interface AccountServiceOptions {
  sessionTtlMs?: number;
}

/**
 * Domain error raised by `AccountService` with an associated HTTP status code.
 */
export class AccountServiceError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = "AccountServiceError";
    this.status = status;
  }
}

function generateSessionToken(): string {
  return crypto.randomBytes(SESSION_TOKEN_BYTES).toString("hex");
}

function hashSessionToken(token: string): string {
  return crypto.createHash("sha256").update(token).digest("hex");
}

function validateUsername(raw: string): string {
  const trimmed = (raw || "").trim();
  if (!USERNAME_REGEX.test(trimmed)) {
    throw new AccountServiceError(
      `Username must be ${USERNAME_MIN_LENGTH}-${USERNAME_MAX_LENGTH} characters and contain only letters, numbers, underscores, or hyphens.`,
      400,
    );
  }
  return trimmed;
}

function validatePassword(raw: string): string {
  if (
    typeof raw !== "string" ||
    raw.length < PASSWORD_MIN_LENGTH ||
    raw.length > PASSWORD_MAX_LENGTH
  ) {
    throw new AccountServiceError(
      `Password must be between ${PASSWORD_MIN_LENGTH} and ${PASSWORD_MAX_LENGTH} characters.`,
      400,
    );
  }
  return raw;
}

function toAccountProfile(row: AccountRow): AccountProfile {
  return {
    id: row.id,
    username: row.username,
    createdAt: row.created_at,
    lastLoginAt: row.last_login_at,
  };
}

function isUniqueConstraintError(error: unknown): boolean {
  return (
    error instanceof Error &&
    error.message.toUpperCase().includes("UNIQUE CONSTRAINT FAILED")
  );
}

/**
 * Manages TCG player accounts, Argon2id password credentials, and HTTP session tokens.
 */
export class AccountService {
  private readonly sessionTtlMs: number;

  constructor(
    private readonly db: Database,
    options?: AccountServiceOptions,
  ) {
    this.sessionTtlMs = options?.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS;
  }

  /** Exposes the shared SQLite database handle for sibling account-scoped services. */
  getDatabase(): Database {
    return this.db;
  }

  private createSession(accountId: number, nowMs: number = Date.now()): string {
    const rawToken = generateSessionToken();
    const tokenHash = hashSessionToken(rawToken);
    const createdAt = new Date(nowMs).toISOString();
    const expiresAt = new Date(nowMs + this.sessionTtlMs).toISOString();

    this.db
      .query(
        `INSERT INTO account_sessions (token_hash, account_id, created_at, expires_at)
         VALUES (?, ?, ?, ?)`,
      )
      .run(tokenHash, accountId, createdAt, expiresAt);

    return rawToken;
  }

  /**
   * Registers a new player account and creates an active session token.
   */
  async register(
    rawUsername: string,
    rawPassword: string,
  ): Promise<{ account: AccountProfile; sessionToken: string }> {
    const username = validateUsername(rawUsername);
    const password = validatePassword(rawPassword);

    const existing = this.db
      .query<{ id: number }, [string]>(
        "SELECT id FROM accounts WHERE username = ? COLLATE NOCASE",
      )
      .get(username);

    if (existing) {
      throw new AccountServiceError("Username is already taken.", 409);
    }

    const passwordHash = await Bun.password.hash(password, {
      algorithm: "argon2id",
    });
    const now = new Date();
    const nowIso = now.toISOString();

    let insertedId: number;
    try {
      const result = this.db
        .query(
          `INSERT INTO accounts (username, password_hash, created_at, updated_at, last_login_at)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .run(username, passwordHash, nowIso, nowIso, nowIso);
      insertedId = Number(result.lastInsertRowid);
    } catch (error) {
      if (isUniqueConstraintError(error)) {
        throw new AccountServiceError("Username is already taken.", 409);
      }
      throw error;
    }

    const sessionToken = this.createSession(insertedId, now.getTime());
    return {
      account: {
        id: insertedId,
        username,
        createdAt: nowIso,
        lastLoginAt: nowIso,
      },
      sessionToken,
    };
  }

  /**
   * Verifies username + password credentials and issues a new session token.
   */
  async login(
    rawUsername: string,
    rawPassword: string,
  ): Promise<{ account: AccountProfile; sessionToken: string }> {
    const username = (rawUsername || "").trim();
    if (!username || typeof rawPassword !== "string" || !rawPassword) {
      throw new AccountServiceError("Invalid username or password.", 401);
    }

    const row = this.db
      .query<AccountRow, [string]>(
        "SELECT * FROM accounts WHERE username = ? COLLATE NOCASE",
      )
      .get(username);

    if (!row) {
      throw new AccountServiceError("Invalid username or password.", 401);
    }

    const verified = await Bun.password.verify(rawPassword, row.password_hash);
    if (!verified) {
      throw new AccountServiceError("Invalid username or password.", 401);
    }

    const now = new Date();
    const nowIso = now.toISOString();
    this.db
      .query("UPDATE accounts SET last_login_at = ?, updated_at = ? WHERE id = ?")
      .run(nowIso, nowIso, row.id);

    const sessionToken = this.createSession(row.id, now.getTime());
    return {
      account: {
        id: row.id,
        username: row.username,
        createdAt: row.created_at,
        lastLoginAt: nowIso,
      },
      sessionToken,
    };
  }

  /**
   * Resolves the account associated with a raw session cookie token, pruning expired sessions.
   */
  getSessionAccount(
    rawToken: string,
  ): { account: AccountProfile; tokenHash: string } | null {
    if (!rawToken) return null;

    const tokenHash = hashSessionToken(rawToken);
    const row = this.db
      .query<SessionAccountRow, [string]>(
        `SELECT s.token_hash, s.expires_at, a.*
         FROM account_sessions s
         INNER JOIN accounts a ON a.id = s.account_id
         WHERE s.token_hash = ?`,
      )
      .get(tokenHash);

    if (!row) return null;

    if (new Date(row.expires_at).getTime() <= Date.now()) {
      this.db
        .query("DELETE FROM account_sessions WHERE token_hash = ?")
        .run(tokenHash);
      return null;
    }

    return {
      account: toAccountProfile(row),
      tokenHash: row.token_hash,
    };
  }

  /**
   * Revokes the session matching a raw session cookie token.
   */
  logout(rawToken: string): void {
    if (!rawToken) return;
    const tokenHash = hashSessionToken(rawToken);
    this.db
      .query("DELETE FROM account_sessions WHERE token_hash = ?")
      .run(tokenHash);
  }

  /**
   * Updates an account's unique username while enforcing case-insensitive uniqueness.
   */
  updateUsername(accountId: number, rawUsername: string): AccountProfile {
    const username = validateUsername(rawUsername);

    const account = this.db
      .query<AccountRow, [number]>("SELECT * FROM accounts WHERE id = ?")
      .get(accountId);

    if (!account) {
      throw new AccountServiceError("Account not found.", 404);
    }

    const collision = this.db
      .query<{ id: number }, [string, number]>(
        "SELECT id FROM accounts WHERE username = ? COLLATE NOCASE AND id != ?",
      )
      .get(username, accountId);

    if (collision) {
      throw new AccountServiceError("Username is already taken.", 409);
    }

    const nowIso = new Date().toISOString();
    try {
      this.db
        .query("UPDATE accounts SET username = ?, updated_at = ? WHERE id = ?")
        .run(username, nowIso, accountId);
    } catch (error) {
      if (isUniqueConstraintError(error)) {
        throw new AccountServiceError("Username is already taken.", 409);
      }
      throw error;
    }

    return {
      id: account.id,
      username,
      createdAt: account.created_at,
      lastLoginAt: account.last_login_at,
    };
  }

  /**
   * Changes an account's password after verifying the current password,
   * and revokes any other active sessions (preserving the caller's session if supplied).
   */
  async changePassword(
    accountId: number,
    currentPassword: string,
    rawNewPassword: string,
    currentTokenHash?: string,
  ): Promise<void> {
    const newPassword = validatePassword(rawNewPassword);

    const account = this.db
      .query<AccountRow, [number]>("SELECT * FROM accounts WHERE id = ?")
      .get(accountId);

    if (!account) {
      throw new AccountServiceError("Account not found.", 404);
    }

    const verified = await Bun.password.verify(
      currentPassword || "",
      account.password_hash,
    );
    if (!verified) {
      throw new AccountServiceError("Current password is incorrect.", 401);
    }

    const newHash = await Bun.password.hash(newPassword, {
      algorithm: "argon2id",
    });
    const nowIso = new Date().toISOString();

    this.db
      .query("UPDATE accounts SET password_hash = ?, updated_at = ? WHERE id = ?")
      .run(newHash, nowIso, accountId);

    // Revoke other active sessions so rotated credentials take effect elsewhere
    if (currentTokenHash) {
      this.db
        .query(
          "DELETE FROM account_sessions WHERE account_id = ? AND token_hash != ?",
        )
        .run(accountId, currentTokenHash);
    } else {
      this.db
        .query("DELETE FROM account_sessions WHERE account_id = ?")
        .run(accountId);
    }
  }

  /**
   * Removes expired session rows from SQLite and returns the number of deleted rows.
   */
  cleanupExpiredSessions(nowMs: number = Date.now()): number {
    const cutoffIso = new Date(nowMs).toISOString();
    const result = this.db
      .query("DELETE FROM account_sessions WHERE expires_at <= ?")
      .run(cutoffIso);
    return Number(result.changes);
  }
}
