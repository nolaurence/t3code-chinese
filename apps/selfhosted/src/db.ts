// @effect-diagnostics nodeBuiltinImport:off globalDate:off - self-hosted storage uses Node built-in sqlite and crypto.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import {
  createPool,
  type Pool,
  type PoolConnection,
  type RowDataPacket,
  type ResultSetHeader,
} from "mysql2/promise";

export interface StoredUserRecord {
  readonly id: string;
  readonly email: string;
  readonly username: string;
  readonly displayName: string;
  readonly passwordHash: string;
  readonly createdAt: string;
}

export interface StoredSessionRecord {
  readonly id: string;
  readonly userId: string;
  readonly refreshTokenHash: string;
  readonly label: string;
  readonly userAgent: string | null;
  readonly createdAt: string;
  readonly lastUsedAt: string;
  readonly expiresAt: string;
  readonly revokedAt: string | null;
}

export interface StoredEnvironmentLinkRecord {
  readonly userId: string;
  readonly environmentId: string;
  readonly environmentPublicKey: string;
  readonly label: string;
  readonly httpBaseUrl: string;
  readonly wsBaseUrl: string;
  readonly providerKind: "manual" | "cloudflare_tunnel" | "t3_relay";
  readonly notificationsEnabled: boolean;
  readonly liveActivitiesEnabled: boolean;
  readonly managedTunnelsEnabled: boolean;
  readonly linkedAt: string;
  readonly updatedAt: string;
}

export interface StoredTunnelAllocationRecord {
  readonly tunnelId: string;
  readonly userId: string;
  readonly environmentId: string;
  readonly tunnelName: string;
  readonly connectorSecretHash: string;
  readonly localHttpHost: string;
  readonly localHttpPort: number;
  readonly httpBaseUrl: string;
  readonly wsBaseUrl: string;
  readonly recoveryEnabled: boolean;
  readonly releasedAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface StoredServerKeyPair {
  readonly keyId: string;
  readonly publicKeyPem: string;
  readonly privateKeyPem: string;
}

export interface StoredMobileDeviceRecord {
  readonly userId: string;
  readonly deviceId: string;
  readonly platform: "ios" | "android";
  readonly label: string;
  readonly pushJson: string;
  readonly notificationsJson: string;
  readonly liveActivitiesJson: string;
  readonly updatedAt: string;
}

export function sha256Hex(value: string): string {
  return NodeCrypto.createHash("sha256").update(value, "utf8").digest("hex");
}

export async function hashPassword(password: string): Promise<string> {
  const salt = NodeCrypto.randomBytes(16).toString("hex");
  const derived = await new Promise<Buffer>((resolve, reject) => {
    NodeCrypto.scrypt(password, salt, 64, (error, key) => {
      if (error) reject(error);
      else resolve(key);
    });
  });
  return `scrypt$${salt}$${derived.toString("hex")}`;
}

export async function verifyPassword(password: string, storedHash: string): Promise<boolean> {
  const parts = storedHash.split("$");
  if (parts.length !== 3 || parts[0] !== "scrypt") {
    return false;
  }
  const salt = parts[1];
  const expectedHex = parts[2];
  if (!salt || !expectedHex) {
    return false;
  }
  const expected = Buffer.from(expectedHex, "hex");
  const actual = await new Promise<Buffer>((resolve, reject) => {
    NodeCrypto.scrypt(password, salt, expected.length, (error, key) => {
      if (error) reject(error);
      else resolve(key);
    });
  });
  return actual.length === expected.length && NodeCrypto.timingSafeEqual(actual, expected);
}

function generateEd25519PemPair(): {
  readonly publicKeyPem: string;
  readonly privateKeyPem: string;
} {
  const { publicKey, privateKey } = NodeCrypto.generateKeyPairSync("ed25519", {
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  return { publicKeyPem: publicKey, privateKeyPem: privateKey };
}

type Parameter = string | number | null;
type Row = Record<string, unknown>;

export function isDuplicateKey(error: unknown): boolean {
  return (
    error instanceof Error &&
    (("code" in error && error.code === "ER_DUP_ENTRY") ||
      ("errcode" in error && (error.errcode === 1555 || error.errcode === 2067)))
  );
}

export class SelfHostedDatabase {
  private readonly driver: NodeSqlite.DatabaseSync | Pool | PoolConnection;

  private constructor(driver: NodeSqlite.DatabaseSync | Pool | PoolConnection) {
    this.driver = driver;
  }

  static async open(databasePath: string, mysqlUrl?: string) {
    let db: SelfHostedDatabase;
    if (mysqlUrl) {
      if (!mysqlUrl.startsWith("mysql://")) throw new Error("Expected a mysql:// database URL.");
      db = new SelfHostedDatabase(
        createPool({
          uri: mysqlUrl,
          charset: "utf8mb4",
          connectionLimit: 8,
          queueLimit: 128,
          connectTimeout: 5000,
        }),
      );
    } else {
      if (databasePath !== ":memory:") {
        NodeFS.mkdirSync(NodePath.dirname(databasePath), { recursive: true });
      }
      const sqlite = new NodeSqlite.DatabaseSync(databasePath);
      sqlite.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
      db = new SelfHostedDatabase(sqlite);
    }
    try {
      await db.migrate();
      return db;
    } catch (error) {
      await db.close();
      throw error;
    }
  }

  async close() {
    if (this.driver instanceof NodeSqlite.DatabaseSync) this.driver.close();
    else await this.driver.end();
  }

  async ping() {
    return (await this.get("SELECT 1 AS ok"))?.ok === 1;
  }

  private async all(sql: string, ...params: Parameter[]): Promise<Row[]> {
    if (this.driver instanceof NodeSqlite.DatabaseSync)
      return this.driver.prepare(sql).all(...params);
    const [rows] = await this.driver.execute<RowDataPacket[]>(sql, params);
    return rows;
  }

  private async get(sql: string, ...params: Parameter[]): Promise<Row | undefined> {
    return (await this.all(sql, ...params))[0];
  }

  private async run(sql: string, ...params: Parameter[]): Promise<number> {
    if (this.driver instanceof NodeSqlite.DatabaseSync)
      return Number(this.driver.prepare(sql).run(...params).changes);
    const [result] = await this.driver.execute<ResultSetHeader>(sql, params);
    return result.affectedRows;
  }

  private upsert(keys: string, columns: string[]) {
    const sqlite = this.driver instanceof NodeSqlite.DatabaseSync;
    const prefix = sqlite
      ? `ON CONFLICT(${keys}) DO UPDATE SET`
      : "AS incoming ON DUPLICATE KEY UPDATE";
    return (
      prefix +
      " " +
      columns
        .map((column) => `${column} = ${sqlite ? "excluded" : "incoming"}.${column}`)
        .join(", ")
    );
  }

  async withUserTransaction<T>(
    userId: string,
    work: (tx: SelfHostedDatabase) => Promise<T>,
  ): Promise<T> {
    if (this.driver instanceof NodeSqlite.DatabaseSync) {
      this.driver.exec("BEGIN IMMEDIATE");
      try {
        const value = await work(this);
        this.driver.exec("COMMIT");
        return value;
      } catch (error) {
        this.driver.exec("ROLLBACK");
        throw error;
      }
    }
    if (!("getConnection" in this.driver)) throw new Error("Nested transaction");
    const connection = await this.driver.getConnection();
    try {
      await connection.beginTransaction();
      const tx = new SelfHostedDatabase(connection);
      await tx.get("SELECT id FROM users WHERE id = ? FOR UPDATE", userId);
      const value = await work(tx);
      await connection.commit();
      return value;
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
  }

  private async migrate() {
    const mysql = !(this.driver instanceof NodeSqlite.DatabaseSync);
    const schema = `
      CREATE TABLE IF NOT EXISTS server_keys (
        key_id VARCHAR(128) PRIMARY KEY,
        public_key_pem TEXT NOT NULL,
        private_key_pem TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS users (
        id VARCHAR(128) PRIMARY KEY,
        email VARCHAR(320) NOT NULL UNIQUE,
        username VARCHAR(320) NOT NULL UNIQUE,
        display_name TEXT NOT NULL,
        password_hash TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS auth_sessions (
        id VARCHAR(128) PRIMARY KEY,
        user_id VARCHAR(128) NOT NULL,
        refresh_token_hash VARCHAR(128) NOT NULL UNIQUE,
        label TEXT NOT NULL,
        user_agent TEXT,
        created_at TEXT NOT NULL,
        last_used_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        revoked_at TEXT,
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS replay_nonces (
        replay_key VARCHAR(768) PRIMARY KEY,
        expires_at_ms BIGINT NOT NULL${mysql ? ", INDEX idx_nonce_expiry (expires_at_ms)" : ""}
      );

      CREATE TABLE IF NOT EXISTS environment_links (
        user_id VARCHAR(128) NOT NULL,
        environment_id VARCHAR(320) NOT NULL,
        environment_public_key TEXT NOT NULL,
        label TEXT NOT NULL,
        http_base_url TEXT NOT NULL,
        ws_base_url TEXT NOT NULL,
        provider_kind TEXT NOT NULL,
        notifications_enabled INTEGER NOT NULL,
        live_activities_enabled INTEGER NOT NULL,
        managed_tunnels_enabled INTEGER NOT NULL,
        linked_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (user_id, environment_id),
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS environment_credentials (
        token_hash VARCHAR(128) PRIMARY KEY,
        user_id VARCHAR(128) NOT NULL,
        environment_id VARCHAR(320) NOT NULL,
        environment_public_key TEXT NOT NULL,
        created_at TEXT NOT NULL,
        revoked_at TEXT,
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS tunnel_allocations (
        tunnel_id VARCHAR(128) PRIMARY KEY,
        user_id VARCHAR(128) NOT NULL,
        environment_id VARCHAR(320) NOT NULL,
        tunnel_name TEXT NOT NULL,
        connector_secret_hash TEXT NOT NULL,
        local_http_host TEXT NOT NULL,
        local_http_port INTEGER NOT NULL,
        http_base_url TEXT NOT NULL,
        ws_base_url TEXT NOT NULL,
        recovery_enabled INTEGER NOT NULL DEFAULT 0,
        released_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (user_id, environment_id),
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS mobile_devices (
        user_id VARCHAR(128) NOT NULL,
        device_id VARCHAR(320) NOT NULL,
        platform TEXT NOT NULL,
        label TEXT NOT NULL,
        push_json ${mysql ? "MEDIUMTEXT" : "TEXT"} NOT NULL,
        notifications_json ${mysql ? "MEDIUMTEXT" : "TEXT"} NOT NULL,
        live_activities_json ${mysql ? "MEDIUMTEXT" : "TEXT"} NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (user_id, device_id),
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
      );
    `;
    if (this.driver instanceof NodeSqlite.DatabaseSync) {
      this.driver.exec(
        schema +
          "CREATE INDEX IF NOT EXISTS idx_auth_sessions_user_id ON auth_sessions(user_id); CREATE INDEX IF NOT EXISTS idx_nonce_expiry ON replay_nonces(expires_at_ms);",
      );
    } else {
      for (const statement of schema.split(";")) {
        if (statement.trim())
          await this.driver.query(
            statement + " ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin",
          );
      }
    }
  }

  async getOrCreateKeyPair(
    keyId: string,
    override?: { readonly publicKeyPem?: string; readonly privateKeyPem?: string },
  ): Promise<StoredServerKeyPair> {
    if (override?.publicKeyPem && override?.privateKeyPem) {
      return {
        keyId,
        publicKeyPem: override.publicKeyPem,
        privateKeyPem: override.privateKeyPem,
      };
    }
    const existing = (await this.get(
      "SELECT public_key_pem, private_key_pem FROM server_keys WHERE key_id = ?",
      keyId,
    )) as { public_key_pem: string; private_key_pem: string } | undefined;
    if (existing) {
      return {
        keyId,
        publicKeyPem: existing.public_key_pem,
        privateKeyPem: existing.private_key_pem,
      };
    }
    const generated = generateEd25519PemPair();
    await this.run(
      "INSERT INTO server_keys (key_id, public_key_pem, private_key_pem, created_at) VALUES (?, ?, ?, ?)",
      keyId,
      generated.publicKeyPem,
      generated.privateKeyPem,
      new Date().toISOString(),
    );
    return {
      keyId,
      publicKeyPem: generated.publicKeyPem,
      privateKeyPem: generated.privateKeyPem,
    };
  }

  async countUsers(): Promise<number> {
    const row = (await this.get("SELECT COUNT(*) AS count FROM users")) as {
      count: number;
    };
    return Number(row.count);
  }

  async createUser(input: {
    readonly id: string;
    readonly email: string;
    readonly username: string;
    readonly displayName: string;
    readonly passwordHash: string;
    readonly createdAt: string;
  }): Promise<StoredUserRecord> {
    await this.run(
      `INSERT INTO users (id, email, username, display_name, password_hash, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      input.id,
      input.email.toLowerCase(),
      input.username.toLowerCase(),
      input.displayName,
      input.passwordHash,
      input.createdAt,
    );
    return {
      ...input,
      email: input.email.toLowerCase(),
      username: input.username.toLowerCase(),
    };
  }

  async findUserById(userId: string): Promise<StoredUserRecord | null> {
    const row = await this.get(
      "SELECT id, email, username, display_name, password_hash, created_at FROM users WHERE id = ?",
      userId,
    );
    return row ? mapUserRow(row) : null;
  }

  async findUserByIdentifier(identifier: string): Promise<StoredUserRecord | null> {
    const normalized = identifier.trim().toLowerCase();
    const row = await this.get(
      `SELECT id, email, username, display_name, password_hash, created_at
         FROM users WHERE email = ? OR username = ?`,
      normalized,
      normalized,
    );
    return row ? mapUserRow(row) : null;
  }

  async createSession(input: {
    readonly id: string;
    readonly userId: string;
    readonly refreshTokenHash: string;
    readonly label: string;
    readonly userAgent: string | null;
    readonly createdAt: string;
    readonly expiresAt: string;
  }): Promise<StoredSessionRecord> {
    await this.run(
      `INSERT INTO auth_sessions
         (id, user_id, refresh_token_hash, label, user_agent, created_at, last_used_at, expires_at, revoked_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
      input.id,
      input.userId,
      input.refreshTokenHash,
      input.label,
      input.userAgent,
      input.createdAt,
      input.createdAt,
      input.expiresAt,
    );
    return {
      ...input,
      lastUsedAt: input.createdAt,
      revokedAt: null,
    };
  }

  async findSessionById(sessionId: string): Promise<StoredSessionRecord | null> {
    const row = await this.get(
      `SELECT id, user_id, refresh_token_hash, label, user_agent, created_at, last_used_at, expires_at, revoked_at
         FROM auth_sessions WHERE id = ?`,
      sessionId,
    );
    return row ? mapSessionRow(row) : null;
  }

  async findSessionByRefreshHash(refreshTokenHash: string): Promise<StoredSessionRecord | null> {
    const row = await this.get(
      `SELECT id, user_id, refresh_token_hash, label, user_agent, created_at, last_used_at, expires_at, revoked_at
         FROM auth_sessions WHERE refresh_token_hash = ?`,
      refreshTokenHash,
    );
    return row ? mapSessionRow(row) : null;
  }

  async rotateSessionRefreshToken(input: {
    readonly sessionId: string;
    readonly previousRefreshTokenHash: string;
    readonly nextRefreshTokenHash: string;
    readonly lastUsedAt: string;
    readonly nextExpiresAt: string;
  }): Promise<boolean> {
    const changed = await this.run(
      `UPDATE auth_sessions
         SET refresh_token_hash = ?, last_used_at = ?, expires_at = ?
         WHERE id = ? AND revoked_at IS NULL AND refresh_token_hash = ?`,
      input.nextRefreshTokenHash,
      input.lastUsedAt,
      input.nextExpiresAt,
      input.sessionId,
      input.previousRefreshTokenHash,
    );
    return changed === 1;
  }

  async listActiveSessionsForUser(
    userId: string,
    nowIso: string,
  ): Promise<ReadonlyArray<StoredSessionRecord>> {
    const rows = await this.all(
      `SELECT id, user_id, refresh_token_hash, label, user_agent, created_at, last_used_at, expires_at, revoked_at
         FROM auth_sessions
         WHERE user_id = ? AND revoked_at IS NULL AND expires_at > ?
         ORDER BY last_used_at DESC`,
      userId,
      nowIso,
    );
    return rows.map(mapSessionRow);
  }

  async revokeSession(
    sessionId: string,
    userId: string | null,
    revokedAt: string,
  ): Promise<boolean> {
    const result =
      userId === null
        ? await this.run(
            "UPDATE auth_sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL",
            revokedAt,
            sessionId,
          )
        : await this.run(
            "UPDATE auth_sessions SET revoked_at = ? WHERE id = ? AND user_id = ? AND revoked_at IS NULL",
            revokedAt,
            sessionId,
            userId,
          );
    return result > 0;
  }

  async consumeReplayNonce(
    replayKey: string,
    expiresAtMillis: number,
    nowMillis: number,
  ): Promise<boolean> {
    await this.run("DELETE FROM replay_nonces WHERE expires_at_ms <= ?", nowMillis);
    try {
      await this.run(
        "INSERT INTO replay_nonces (replay_key, expires_at_ms) VALUES (?, ?)",
        replayKey,
        expiresAtMillis,
      );
      return true;
    } catch (error) {
      if (!isDuplicateKey(error)) throw error;
      return false;
    }
  }

  async listEnvironmentLinks(userId: string): Promise<ReadonlyArray<StoredEnvironmentLinkRecord>> {
    const rows = await this.all(
      `SELECT * FROM environment_links
         WHERE user_id = ?
         ORDER BY linked_at DESC`,
      userId,
    );
    return rows.map(mapEnvironmentLinkRow);
  }

  async getEnvironmentLink(
    userId: string,
    environmentId: string,
  ): Promise<StoredEnvironmentLinkRecord | null> {
    const row = await this.get(
      "SELECT * FROM environment_links WHERE user_id = ? AND environment_id = ?",
      userId,
      environmentId,
    );
    return row ? mapEnvironmentLinkRow(row) : null;
  }

  async upsertEnvironmentLink(record: StoredEnvironmentLinkRecord): Promise<void> {
    await this.run(
      `INSERT INTO environment_links (
           user_id, environment_id, environment_public_key, label,
           http_base_url, ws_base_url, provider_kind,
           notifications_enabled, live_activities_enabled, managed_tunnels_enabled,
           linked_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ${this.upsert("user_id, environment_id", ["environment_public_key", "label", "http_base_url", "ws_base_url", "provider_kind", "notifications_enabled", "live_activities_enabled", "managed_tunnels_enabled", "updated_at"])}`,
      record.userId,
      record.environmentId,
      record.environmentPublicKey,
      record.label,
      record.httpBaseUrl,
      record.wsBaseUrl,
      record.providerKind,
      record.notificationsEnabled ? 1 : 0,
      record.liveActivitiesEnabled ? 1 : 0,
      record.managedTunnelsEnabled ? 1 : 0,
      record.linkedAt,
      record.updatedAt,
    );
  }

  async deleteEnvironmentLink(userId: string, environmentId: string): Promise<boolean> {
    const result = await this.run(
      "DELETE FROM environment_links WHERE user_id = ? AND environment_id = ?",
      userId,
      environmentId,
    );
    return result > 0;
  }

  async createEnvironmentCredential(input: {
    readonly tokenHash: string;
    readonly userId: string;
    readonly environmentId: string;
    readonly environmentPublicKey: string;
    readonly createdAt: string;
  }): Promise<void> {
    await this.run(
      `INSERT INTO environment_credentials
         (token_hash, user_id, environment_id, environment_public_key, created_at, revoked_at)
         VALUES (?, ?, ?, ?, ?, NULL)`,
      input.tokenHash,
      input.userId,
      input.environmentId,
      input.environmentPublicKey,
      input.createdAt,
    );
  }

  async authenticateEnvironmentCredential(tokenHash: string): Promise<{
    readonly userId: string;
    readonly environmentId: string;
    readonly environmentPublicKey: string;
  } | null> {
    const row = (await this.get(
      `SELECT user_id, environment_id, environment_public_key
         FROM environment_credentials
         WHERE token_hash = ? AND revoked_at IS NULL`,
      tokenHash,
    )) as { user_id: string; environment_id: string; environment_public_key: string } | undefined;
    if (!row) return null;
    return {
      userId: row.user_id,
      environmentId: row.environment_id,
      environmentPublicKey: row.environment_public_key,
    };
  }

  async revokeEnvironmentCredentials(
    userId: string,
    environmentId: string,
    revokedAt: string,
  ): Promise<void> {
    await this.run(
      `UPDATE environment_credentials
         SET revoked_at = ?
         WHERE user_id = ? AND environment_id = ? AND revoked_at IS NULL`,
      revokedAt,
      userId,
      environmentId,
    );
  }

  async getTunnelAllocation(
    userId: string,
    environmentId: string,
  ): Promise<StoredTunnelAllocationRecord | null> {
    const row = await this.get(
      "SELECT * FROM tunnel_allocations WHERE user_id = ? AND environment_id = ?",
      userId,
      environmentId,
    );
    return row ? mapTunnelAllocationRow(row) : null;
  }

  async getTunnelAllocationById(tunnelId: string): Promise<StoredTunnelAllocationRecord | null> {
    const row = await this.get("SELECT * FROM tunnel_allocations WHERE tunnel_id = ?", tunnelId);
    return row ? mapTunnelAllocationRow(row) : null;
  }

  async upsertTunnelAllocation(record: StoredTunnelAllocationRecord): Promise<void> {
    await this.run(
      `INSERT INTO tunnel_allocations (
           tunnel_id, user_id, environment_id, tunnel_name, connector_secret_hash,
           local_http_host, local_http_port, http_base_url, ws_base_url,
           recovery_enabled, released_at, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ${this.upsert("user_id, environment_id", ["tunnel_id", "tunnel_name", "connector_secret_hash", "local_http_host", "local_http_port", "http_base_url", "ws_base_url", "recovery_enabled", "released_at", "updated_at"])}`,
      record.tunnelId,
      record.userId,
      record.environmentId,
      record.tunnelName,
      record.connectorSecretHash,
      record.localHttpHost,
      record.localHttpPort,
      record.httpBaseUrl,
      record.wsBaseUrl,
      record.recoveryEnabled ? 1 : 0,
      record.releasedAt,
      record.createdAt,
      record.updatedAt,
    );
  }

  async setTunnelRecoveryEnabled(
    userId: string,
    environmentId: string,
    tunnelId: string,
    updatedAt: string,
  ): Promise<boolean> {
    const result = await this.run(
      `UPDATE tunnel_allocations
         SET recovery_enabled = 1, updated_at = ?
         WHERE user_id = ? AND environment_id = ? AND tunnel_id = ?`,
      updatedAt,
      userId,
      environmentId,
      tunnelId,
    );
    return result > 0;
  }

  async markTunnelReleased(
    userId: string,
    environmentId: string,
    releasedAt: string,
  ): Promise<string | null> {
    const existing = await this.getTunnelAllocation(userId, environmentId);
    if (!existing) return null;
    await this.run(
      `UPDATE tunnel_allocations
         SET released_at = ?, updated_at = ?
         WHERE user_id = ? AND environment_id = ?`,
      releasedAt,
      releasedAt,
      userId,
      environmentId,
    );
    return existing.tunnelId;
  }

  async deleteTunnelAllocation(userId: string, environmentId: string): Promise<string | null> {
    const existing = await this.getTunnelAllocation(userId, environmentId);
    if (!existing) return null;
    await this.run(
      "DELETE FROM tunnel_allocations WHERE user_id = ? AND environment_id = ?",
      userId,
      environmentId,
    );
    return existing.tunnelId;
  }

  async upsertMobileDevice(record: StoredMobileDeviceRecord): Promise<void> {
    await this.run(
      `INSERT INTO mobile_devices
         (user_id, device_id, platform, label, push_json, notifications_json, live_activities_json, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ${this.upsert("user_id, device_id", ["platform", "label", "push_json", "notifications_json", "live_activities_json", "updated_at"])}`,
      record.userId,
      record.deviceId,
      record.platform,
      record.label,
      record.pushJson,
      record.notificationsJson,
      record.liveActivitiesJson,
      record.updatedAt,
    );
  }

  async listMobileDevices(userId: string): Promise<ReadonlyArray<StoredMobileDeviceRecord>> {
    const rows = await this.all(
      "SELECT * FROM mobile_devices WHERE user_id = ? ORDER BY updated_at DESC",
      userId,
    );
    return rows.map((row) => ({
      userId: String(row.user_id),
      deviceId: String(row.device_id),
      platform: row.platform === "android" ? "android" : "ios",
      label: String(row.label),
      pushJson: String(row.push_json),
      notificationsJson: String(row.notifications_json),
      liveActivitiesJson: String(row.live_activities_json),
      updatedAt: String(row.updated_at),
    }));
  }

  async deleteMobileDevice(userId: string, deviceId: string): Promise<void> {
    await this.run(
      "DELETE FROM mobile_devices WHERE user_id = ? AND device_id = ?",
      userId,
      deviceId,
    );
  }
}

function mapUserRow(row: Record<string, unknown>): StoredUserRecord {
  return {
    id: String(row.id),
    email: String(row.email),
    username: String(row.username),
    displayName: String(row.display_name),
    passwordHash: String(row.password_hash),
    createdAt: String(row.created_at),
  };
}

function mapSessionRow(row: Record<string, unknown>): StoredSessionRecord {
  return {
    id: String(row.id),
    userId: String(row.user_id),
    refreshTokenHash: String(row.refresh_token_hash),
    label: String(row.label),
    userAgent: typeof row.user_agent === "string" ? row.user_agent : null,
    createdAt: String(row.created_at),
    lastUsedAt: String(row.last_used_at),
    expiresAt: String(row.expires_at),
    revokedAt: typeof row.revoked_at === "string" ? row.revoked_at : null,
  };
}

function mapEnvironmentLinkRow(row: Record<string, unknown>): StoredEnvironmentLinkRecord {
  const provider = String(row.provider_kind);
  return {
    userId: String(row.user_id),
    environmentId: String(row.environment_id),
    environmentPublicKey: String(row.environment_public_key),
    label: String(row.label),
    httpBaseUrl: String(row.http_base_url),
    wsBaseUrl: String(row.ws_base_url),
    providerKind: provider === "cloudflare_tunnel" || provider === "t3_relay" ? provider : "manual",
    notificationsEnabled: Number(row.notifications_enabled) !== 0,
    liveActivitiesEnabled: Number(row.live_activities_enabled) !== 0,
    managedTunnelsEnabled: Number(row.managed_tunnels_enabled) !== 0,
    linkedAt: String(row.linked_at),
    updatedAt: String(row.updated_at),
  };
}

function mapTunnelAllocationRow(row: Record<string, unknown>): StoredTunnelAllocationRecord {
  return {
    tunnelId: String(row.tunnel_id),
    userId: String(row.user_id),
    environmentId: String(row.environment_id),
    tunnelName: String(row.tunnel_name),
    connectorSecretHash: String(row.connector_secret_hash),
    localHttpHost: String(row.local_http_host),
    localHttpPort: Number(row.local_http_port),
    httpBaseUrl: String(row.http_base_url),
    wsBaseUrl: String(row.ws_base_url),
    recoveryEnabled: Number(row.recovery_enabled) !== 0,
    releasedAt: typeof row.released_at === "string" ? row.released_at : null,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}
