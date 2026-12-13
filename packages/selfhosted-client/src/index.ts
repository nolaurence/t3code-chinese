// @effect-diagnostics extendsNativeError:off globalTimers:off -- Framework-agnostic fetch SDK used outside the Effect runtime.
import { normalizeSelfHostedRelayUrl } from "@t3tools/shared/relayUrl";

export interface KeyValueStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface SelfHostedUser {
  readonly id: string;
  readonly email: string;
  readonly username: string;
  readonly displayName: string;
  readonly createdAt: string;
}

export interface SelfHostedAuthSession {
  readonly serverUrl: string;
  readonly user: SelfHostedUser;
  readonly accessToken: string;
  readonly accessTokenExpiresAt: number;
  readonly refreshToken: string;
  readonly refreshTokenExpiresAt: number;
  readonly sessionId: string;
  readonly rememberMe: boolean;
}

export interface SelfHostedSessionDevice {
  readonly sessionId: string;
  readonly label: string;
  readonly userAgent: string | null;
  readonly createdAt: string;
  readonly lastUsedAt: string;
  readonly expiresAt: string;
  readonly current: boolean;
}

export interface SelfHostedServerPublicConfig {
  readonly ok: true;
  readonly service: "t3-selfhosted" | "relay";
  readonly allowRegistration: boolean;
  readonly serverName: string;
  readonly version: string;
}

export type SelfHostedApiErrorCode =
  | "invalid_server_url"
  | "invalid_input"
  | "invalid_credentials"
  | "account_exists"
  | "registration_disabled"
  | "unauthorized"
  | "not_found"
  | "network_error"
  | "server_error";

export class SelfHostedApiError extends Error {
  readonly code: SelfHostedApiErrorCode;
  readonly status: number | null;

  constructor(input: {
    readonly code: SelfHostedApiErrorCode;
    readonly message: string;
    readonly status?: number | null;
  }) {
    super(input.message);
    this.name = "SelfHostedApiError";
    this.code = input.code;
    this.status = input.status ?? null;
  }
}

export interface SelfHostedConnectionTestResult {
  readonly ok: boolean;
  readonly serverUrl: string | null;
  readonly allowRegistration: boolean;
  readonly serverName: string | null;
  readonly latencyMs: number;
  readonly errorCode?: SelfHostedApiErrorCode;
  readonly errorMessage?: string;
}

export interface SelfHostedLoginInput {
  readonly identifier: string;
  readonly password: string;
  readonly rememberMe?: boolean;
  readonly deviceLabel?: string;
}

export interface SelfHostedRegisterInput {
  readonly email: string;
  readonly username?: string;
  readonly displayName?: string;
  readonly password: string;
  readonly rememberMe?: boolean;
  readonly deviceLabel?: string;
}

export interface SelfHostedAuthSnapshot {
  readonly serverUrl: string | null;
  readonly isLoaded: boolean;
  readonly session: SelfHostedAuthSession | null;
}

interface SelfHostedAuthResponsePayload {
  readonly user: SelfHostedUser;
  readonly sessionId: string;
  readonly accessToken: string;
  readonly accessTokenExpiresAt: number;
  readonly refreshToken: string;
  readonly refreshTokenExpiresAt: number;
}

const SESSION_STORAGE_KEY_PREFIX = "t3code:selfhosted:session:v1:";
const ACCESS_TOKEN_REFRESH_SKEW_MS = 30_000;
const CONNECTION_TEST_TIMEOUT_MS = 8_000;

export function createMemoryStorage(): KeyValueStorage {
  const entries = new Map<string, string>();
  return {
    getItem: (key) => entries.get(key) ?? null,
    setItem: (key, value) => {
      entries.set(key, value);
    },
    removeItem: (key) => {
      entries.delete(key);
    },
  };
}

function defaultPersistentStorage(): KeyValueStorage {
  if (typeof window !== "undefined") {
    try {
      if (window.localStorage) return window.localStorage;
    } catch {}
  }
  return createMemoryStorage();
}

function defaultVolatileStorage(): KeyValueStorage {
  if (typeof window !== "undefined") {
    try {
      if (window.sessionStorage) return window.sessionStorage;
    } catch {}
  }
  return createMemoryStorage();
}

export function normalizeSelfHostedServerUrl(raw: string): string | null {
  return normalizeSelfHostedRelayUrl(raw);
}

export function selfHostedSessionStorageKey(serverUrl: string): string {
  const normalized = normalizeSelfHostedServerUrl(serverUrl);
  if (normalized === null) {
    throw new SelfHostedApiError({
      code: "invalid_server_url",
      message: "Invalid self-hosted server URL.",
    });
  }
  return `${SESSION_STORAGE_KEY_PREFIX}${encodeURIComponent(normalized)}`;
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function parseUser(raw: unknown): SelfHostedUser | null {
  if (!isObjectRecord(raw)) return null;
  if (
    typeof raw.id !== "string" ||
    typeof raw.email !== "string" ||
    typeof raw.username !== "string" ||
    typeof raw.displayName !== "string" ||
    typeof raw.createdAt !== "string"
  ) {
    return null;
  }
  return {
    id: raw.id,
    email: raw.email,
    username: raw.username,
    displayName: raw.displayName,
    createdAt: raw.createdAt,
  };
}

function parseAuthResponsePayload(raw: unknown): SelfHostedAuthResponsePayload | null {
  if (!isObjectRecord(raw)) return null;
  const user = parseUser(raw.user);
  if (
    user === null ||
    typeof raw.sessionId !== "string" ||
    typeof raw.accessToken !== "string" ||
    typeof raw.accessTokenExpiresAt !== "number" ||
    typeof raw.refreshToken !== "string" ||
    typeof raw.refreshTokenExpiresAt !== "number"
  ) {
    return null;
  }
  return {
    user,
    sessionId: raw.sessionId,
    accessToken: raw.accessToken,
    accessTokenExpiresAt: raw.accessTokenExpiresAt,
    refreshToken: raw.refreshToken,
    refreshTokenExpiresAt: raw.refreshTokenExpiresAt,
  };
}

function parseStoredSession(
  rawText: string | null,
  expectedServerUrl: string,
  rememberMe: boolean,
): SelfHostedAuthSession | null {
  if (!rawText) return null;
  try {
    const parsed: unknown = JSON.parse(rawText);
    if (!isObjectRecord(parsed) || parsed.serverUrl !== expectedServerUrl) {
      return null;
    }
    const payload = parseAuthResponsePayload(parsed);
    if (payload === null) return null;
    return {
      serverUrl: expectedServerUrl,
      ...payload,
      rememberMe,
    };
  } catch {
    return null;
  }
}

function mapApiErrorCode(code: unknown, status: number): SelfHostedApiErrorCode {
  if (
    code === "invalid_input" ||
    code === "invalid_credentials" ||
    code === "account_exists" ||
    code === "registration_disabled" ||
    code === "unauthorized" ||
    code === "not_found"
  ) {
    return code;
  }
  if (status === 401 || status === 403) return "unauthorized";
  if (status === 404) return "not_found";
  if (status === 409) return "account_exists";
  if (status >= 400 && status < 500) return "invalid_input";
  return "server_error";
}

async function readErrorFromResponse(response: Response): Promise<SelfHostedApiError> {
  let body: unknown = null;
  try {
    body = await response.json();
  } catch {}
  const record = isObjectRecord(body) ? body : null;
  const code = mapApiErrorCode(record?.code, response.status);
  const message =
    typeof record?.message === "string" && record.message.trim().length > 0
      ? record.message
      : `Request failed with HTTP ${response.status}.`;
  return new SelfHostedApiError({
    code,
    message,
    status: response.status,
  });
}

export async function testSelfHostedConnection(
  rawServerUrl: string,
  options?: {
    readonly fetchFn?: typeof globalThis.fetch;
    readonly now?: () => number;
  },
): Promise<SelfHostedConnectionTestResult> {
  const fetchFn = options?.fetchFn ?? globalThis.fetch;
  const now = options?.now ?? Date.now;
  const startedAt = now();
  const serverUrl = normalizeSelfHostedServerUrl(rawServerUrl);
  if (serverUrl === null) {
    return {
      ok: false,
      serverUrl: null,
      allowRegistration: false,
      serverName: null,
      latencyMs: 0,
      errorCode: "invalid_server_url",
      errorMessage: "Server URL must be an absolute HTTP or HTTPS origin.",
    };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CONNECTION_TEST_TIMEOUT_MS);
  try {
    const configResponse = await fetchFn(`${serverUrl}/v1/auth/config`, {
      method: "GET",
      headers: { accept: "application/json" },
      signal: controller.signal,
    });
    if (configResponse.ok) {
      const data: unknown = await configResponse.json();
      if (isObjectRecord(data) && data.ok === true) {
        return {
          ok: true,
          serverUrl,
          allowRegistration: data.allowRegistration !== false,
          serverName: typeof data.serverName === "string" ? data.serverName : serverUrl,
          latencyMs: Math.max(0, now() - startedAt),
        };
      }
    }
    const healthResponse = await fetchFn(`${serverUrl}/health`, {
      method: "GET",
      headers: { accept: "application/json" },
      signal: controller.signal,
    });
    if (!healthResponse.ok) {
      const apiError = await readErrorFromResponse(healthResponse);
      return {
        ok: false,
        serverUrl,
        allowRegistration: false,
        serverName: null,
        latencyMs: Math.max(0, now() - startedAt),
        errorCode: apiError.code,
        errorMessage: apiError.message,
      };
    }
    const healthData: unknown = await healthResponse.json();
    if (isObjectRecord(healthData) && healthData.ok === true) {
      return {
        ok: true,
        serverUrl,
        allowRegistration: true,
        serverName: serverUrl,
        latencyMs: Math.max(0, now() - startedAt),
      };
    }
    return {
      ok: false,
      serverUrl,
      allowRegistration: false,
      serverName: null,
      latencyMs: Math.max(0, now() - startedAt),
      errorCode: "server_error",
      errorMessage: "Unexpected server health response.",
    };
  } catch (cause) {
    return {
      ok: false,
      serverUrl,
      allowRegistration: false,
      serverName: null,
      latencyMs: Math.max(0, now() - startedAt),
      errorCode: "network_error",
      errorMessage: cause instanceof Error ? cause.message : "Could not reach self-hosted server.",
    };
  } finally {
    clearTimeout(timer);
  }
}

export interface SelfHostedAuthClientOptions {
  readonly initialServerUrl?: string | null;
  readonly persistentStorage?: KeyValueStorage;
  readonly volatileStorage?: KeyValueStorage;
  readonly fetchFn?: typeof globalThis.fetch;
  readonly now?: () => number;
}

export class SelfHostedAuthClient {
  private readonly persistentStorage: KeyValueStorage;
  private readonly volatileStorage: KeyValueStorage;
  private readonly fetchFn: typeof globalThis.fetch;
  private readonly now: () => number;
  private readonly listeners = new Set<() => void>();
  private snapshot: SelfHostedAuthSnapshot;
  private pendingRefresh: {
    readonly serverUrl: string;
    readonly promise: Promise<SelfHostedAuthSession | null>;
  } | null = null;

  constructor(options: SelfHostedAuthClientOptions = {}) {
    this.persistentStorage = options.persistentStorage ?? defaultPersistentStorage();
    this.volatileStorage = options.volatileStorage ?? defaultVolatileStorage();
    this.fetchFn = options.fetchFn ?? globalThis.fetch;
    this.now = options.now ?? Date.now;
    const initialUrl = options.initialServerUrl
      ? normalizeSelfHostedServerUrl(options.initialServerUrl)
      : null;
    this.snapshot = {
      serverUrl: initialUrl,
      isLoaded: true,
      session: initialUrl ? this.loadStoredSession(initialUrl) : null,
    };
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  readonly getSnapshot = (): SelfHostedAuthSnapshot => this.snapshot;

  setServerUrl(rawServerUrl: string | null): void {
    const normalized = rawServerUrl ? normalizeSelfHostedServerUrl(rawServerUrl) : null;
    if (normalized === this.snapshot.serverUrl) return;
    this.pendingRefresh = null;
    this.snapshot = {
      serverUrl: normalized,
      isLoaded: true,
      session: normalized ? this.loadStoredSession(normalized) : null,
    };
    this.emit();
  }

  async testConnection(rawServerUrl?: string): Promise<SelfHostedConnectionTestResult> {
    const candidate = rawServerUrl ?? this.snapshot.serverUrl ?? "";
    return await testSelfHostedConnection(candidate, {
      fetchFn: this.fetchFn,
      now: this.now,
    });
  }

  async register(
    input: SelfHostedRegisterInput & { readonly serverUrl?: string },
  ): Promise<SelfHostedAuthSession> {
    const serverUrl = this.requireServerUrl(input.serverUrl);
    const rememberMe = input.rememberMe ?? true;
    const payload = await this.postJson(serverUrl, "/v1/auth/register", {
      email: input.email.trim(),
      ...(input.username?.trim() ? { username: input.username.trim() } : {}),
      ...(input.displayName?.trim() ? { displayName: input.displayName.trim() } : {}),
      password: input.password,
      ...(input.deviceLabel?.trim() ? { deviceLabel: input.deviceLabel.trim() } : {}),
    });
    const parsed = parseAuthResponsePayload(payload);
    if (!parsed) {
      throw new SelfHostedApiError({
        code: "server_error",
        message: "Server returned an invalid registration payload.",
      });
    }
    const session: SelfHostedAuthSession = {
      serverUrl,
      ...parsed,
      rememberMe,
    };
    this.saveSession(session);
    return session;
  }

  async login(
    input: SelfHostedLoginInput & { readonly serverUrl?: string },
  ): Promise<SelfHostedAuthSession> {
    const serverUrl = this.requireServerUrl(input.serverUrl);
    const rememberMe = input.rememberMe ?? true;
    const payload = await this.postJson(serverUrl, "/v1/auth/login", {
      identifier: input.identifier.trim(),
      password: input.password,
      ...(input.deviceLabel?.trim() ? { deviceLabel: input.deviceLabel.trim() } : {}),
    });
    const parsed = parseAuthResponsePayload(payload);
    if (!parsed) {
      throw new SelfHostedApiError({
        code: "server_error",
        message: "Server returned an invalid login payload.",
      });
    }
    const session: SelfHostedAuthSession = {
      serverUrl,
      ...parsed,
      rememberMe,
    };
    this.saveSession(session);
    return session;
  }

  async getValidAccessToken(options?: { readonly skipCache?: boolean }): Promise<string | null> {
    const session = this.snapshot.session;
    if (!session) return null;
    const nowMillis = this.now();
    if (
      !options?.skipCache &&
      session.accessTokenExpiresAt > nowMillis + ACCESS_TOKEN_REFRESH_SKEW_MS
    ) {
      return session.accessToken;
    }
    const refreshed = await this.refresh();
    return refreshed?.accessToken ?? null;
  }

  async refresh(): Promise<SelfHostedAuthSession | null> {
    const current = this.snapshot.session;
    if (!current) return null;
    if (current.refreshTokenExpiresAt <= this.now()) {
      this.clearSessionForServer(current.serverUrl);
      return null;
    }
    if (this.pendingRefresh?.serverUrl === current.serverUrl) {
      return await this.pendingRefresh.promise;
    }

    const operation = (async (): Promise<SelfHostedAuthSession | null> => {
      try {
        const payload = await this.postJson(current.serverUrl, "/v1/auth/refresh", {
          refreshToken: current.refreshToken,
        });
        const parsed = parseAuthResponsePayload(payload);
        if (!parsed) {
          throw new SelfHostedApiError({
            code: "server_error",
            message: "Server returned an invalid token refresh payload.",
          });
        }
        const nextSession: SelfHostedAuthSession = {
          serverUrl: current.serverUrl,
          ...parsed,
          rememberMe: current.rememberMe,
        };
        this.saveSession(nextSession);
        return nextSession;
      } catch (error) {
        if (error instanceof SelfHostedApiError && error.code === "unauthorized") {
          this.clearSessionForServer(current.serverUrl);
          return null;
        }
        throw error;
      }
    })();

    this.pendingRefresh = { serverUrl: current.serverUrl, promise: operation };
    try {
      return await operation;
    } finally {
      if (this.pendingRefresh?.promise === operation) {
        this.pendingRefresh = null;
      }
    }
  }

  async fetchCurrentUser(): Promise<SelfHostedUser | null> {
    const session = this.snapshot.session;
    if (!session) return null;
    const accessToken = await this.getValidAccessToken();
    if (!accessToken) return null;
    const payload = await this.requestJson(session.serverUrl, "/v1/auth/me", {
      method: "GET",
      headers: { authorization: `Bearer ${accessToken}` },
    });
    const user = isObjectRecord(payload) ? parseUser(payload.user) : null;
    if (!user) return null;
    const active = this.snapshot.session;
    if (active && active.serverUrl === session.serverUrl) {
      this.saveSession({ ...active, user });
    }
    return user;
  }

  async listDevices(): Promise<ReadonlyArray<SelfHostedSessionDevice>> {
    const session = this.snapshot.session;
    if (!session) return [];
    const accessToken = await this.getValidAccessToken();
    if (!accessToken) return [];
    const payload = await this.requestJson(session.serverUrl, "/v1/auth/devices", {
      method: "GET",
      headers: { authorization: `Bearer ${accessToken}` },
    });
    if (!isObjectRecord(payload) || !Array.isArray(payload.devices)) {
      return [];
    }
    const devices: Array<SelfHostedSessionDevice> = [];
    for (const item of payload.devices) {
      if (
        isObjectRecord(item) &&
        typeof item.sessionId === "string" &&
        typeof item.label === "string" &&
        typeof item.createdAt === "string" &&
        typeof item.lastUsedAt === "string" &&
        typeof item.expiresAt === "string"
      ) {
        devices.push({
          sessionId: item.sessionId,
          label: item.label,
          userAgent: typeof item.userAgent === "string" ? item.userAgent : null,
          createdAt: item.createdAt,
          lastUsedAt: item.lastUsedAt,
          expiresAt: item.expiresAt,
          current: item.sessionId === session.sessionId || item.current === true,
        });
      }
    }
    return devices;
  }

  async revokeDevice(sessionId: string): Promise<void> {
    const session = this.snapshot.session;
    if (!session) return;
    const accessToken = await this.getValidAccessToken();
    if (!accessToken) return;
    await this.requestJson(session.serverUrl, `/v1/auth/devices/${encodeURIComponent(sessionId)}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${accessToken}` },
    });
    if (sessionId === session.sessionId) {
      this.clearSessionForServer(session.serverUrl);
    }
  }

  async logout(): Promise<void> {
    const session = this.snapshot.session;
    if (!session) return;
    this.clearSessionForServer(session.serverUrl);
    try {
      await this.postJson(session.serverUrl, "/v1/auth/logout", {
        refreshToken: session.refreshToken,
      });
    } catch {}
  }

  private requireServerUrl(explicit?: string): string {
    const target = explicit ?? this.snapshot.serverUrl ?? "";
    const normalized = normalizeSelfHostedServerUrl(target);
    if (normalized === null) {
      throw new SelfHostedApiError({
        code: "invalid_server_url",
        message: "Server URL must be an absolute HTTP or HTTPS origin.",
      });
    }
    return normalized;
  }

  private loadStoredSession(serverUrl: string): SelfHostedAuthSession | null {
    const key = selfHostedSessionStorageKey(serverUrl);
    const volatile = parseStoredSession(this.volatileStorage.getItem(key), serverUrl, false);
    if (volatile && volatile.refreshTokenExpiresAt > this.now()) {
      return volatile;
    }
    const persistent = parseStoredSession(this.persistentStorage.getItem(key), serverUrl, true);
    if (persistent && persistent.refreshTokenExpiresAt > this.now()) {
      return persistent;
    }
    this.volatileStorage.removeItem(key);
    this.persistentStorage.removeItem(key);
    return null;
  }

  private saveSession(session: SelfHostedAuthSession): void {
    const key = selfHostedSessionStorageKey(session.serverUrl);
    const serialized = JSON.stringify(session);
    if (session.rememberMe) {
      this.persistentStorage.setItem(key, serialized);
      this.volatileStorage.removeItem(key);
    } else {
      this.volatileStorage.setItem(key, serialized);
      this.persistentStorage.removeItem(key);
    }
    this.snapshot = {
      serverUrl: session.serverUrl,
      isLoaded: true,
      session,
    };
    this.emit();
  }

  private clearSessionForServer(serverUrl: string): void {
    const key = selfHostedSessionStorageKey(serverUrl);
    this.persistentStorage.removeItem(key);
    this.volatileStorage.removeItem(key);
    if (this.snapshot.serverUrl === serverUrl) {
      this.snapshot = {
        serverUrl,
        isLoaded: true,
        session: null,
      };
      this.emit();
    }
  }

  private emit(): void {
    for (const listener of this.listeners) {
      listener();
    }
  }

  private async postJson(
    serverUrl: string,
    pathname: string,
    body: Record<string, unknown>,
  ): Promise<unknown> {
    return await this.requestJson(serverUrl, pathname, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  private async requestJson(
    serverUrl: string,
    pathname: string,
    init: RequestInit,
  ): Promise<unknown> {
    let response: Response;
    try {
      response = await this.fetchFn(`${serverUrl}${pathname}`, {
        ...init,
        headers: {
          accept: "application/json",
          ...init.headers,
        },
      });
    } catch (cause) {
      throw new SelfHostedApiError({
        code: "network_error",
        message: cause instanceof Error ? cause.message : "Network request failed.",
      });
    }
    if (!response.ok) {
      throw await readErrorFromResponse(response);
    }
    return await response.json();
  }
}
