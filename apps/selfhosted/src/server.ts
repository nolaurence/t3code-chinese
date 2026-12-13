// @effect-diagnostics nodeBuiltinImport:off globalDate:off - standalone Node HTTP/WebSocket self-hosted relay server.
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";
import type * as NodeStream from "node:stream";

import {
  type RelayClientDeviceRecord,
  RelayAccessTokenType,
  type RelayDpopAccessTokenScope,
  RelayEnvironmentConnectScope,
  RelayEnvironmentHealthResponse,
  RelayEnvironmentHealthResponseProofPayload,
  RelayEnvironmentLinkProofPayload,
  RelayEnvironmentMintResponse,
  RelayEnvironmentMintResponseProofPayload,
  RelayEnvironmentStatusScope,
  RelayManagedEndpointRecoveryProofPayload,
  RelayMobileRegistrationScope,
} from "@t3tools/contracts/relay";
import { type DpopVerificationFailureCode, verifyDpopProof } from "@t3tools/shared/dpop";
import { encodeOAuthScope, parseOAuthScope } from "@t3tools/shared/oauthScope";
import {
  decodeRelayJwt,
  normalizeRelayIssuer,
  RELAY_HEALTH_REQUEST_TYP,
  RELAY_HEALTH_RESPONSE_TYP,
  RELAY_LINK_PROOF_TYP,
  RELAY_MANAGED_TUNNEL_RECOVERY_TYP,
  RELAY_MINT_REQUEST_TYP,
  RELAY_MINT_RESPONSE_TYP,
  signRelayJwt,
  verifyRelayJwt,
} from "@t3tools/shared/relayJwt";
import { stableStringify } from "@t3tools/shared/relaySigning";
import { encodeT3RelayConnectorToken } from "@t3tools/shared/t3RelayTunnel";
import * as NodePlatformCrypto from "@effect/platform-node/NodeCrypto";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  hashPassword,
  SelfHostedDatabase,
  isDuplicateKey,
  sha256Hex,
  type StoredTunnelAllocationRecord,
  type StoredUserRecord,
  verifyPassword,
} from "./db.ts";
import { createCasdoorLogin, type CasdoorConfig } from "./casdoor.ts";
import { SelfHostedTunnelHub } from "./tunnelHub.ts";

const SELFHOSTED_USER_TOKEN_TYP = "t3-selfhosted-auth+jwt";
const SELFHOSTED_DPOP_TOKEN_TYP = "t3-relay-dpop+jwt";
const SELFHOSTED_LINK_CHALLENGE_TYP = "t3-relay-link-challenge+jwt";

const USER_ACCESS_TOKEN_TTL_SECONDS = 3_600;
const USER_REFRESH_TOKEN_TTL_MS = 30 * 24 * 3_600 * 1_000;
const RELAY_DPOP_ACCESS_TOKEN_TTL_SECONDS = 900;
const LINK_CHALLENGE_TTL_SECONDS = 300;
const TUNNEL_RPC_TIMEOUT_MS = 10_000;
const MAX_JSON_BODY_BYTES = 1_048_576;

const SUPPORTED_DPOP_SCOPES = new Set<string>([
  RelayEnvironmentConnectScope,
  RelayEnvironmentStatusScope,
  RelayMobileRegistrationScope,
]);

const SelfHostedUserJwtClaims = Schema.Struct({
  sub: Schema.String,
  sid: Schema.String,
  email: Schema.String,
  username: Schema.String,
  iat: Schema.Number,
  exp: Schema.Number,
});

const SelfHostedDpopJwtClaims = Schema.Struct({
  sub: Schema.String,
  scope: Schema.String,
  cnf: Schema.Struct({
    jkt: Schema.String,
  }),
  jti: Schema.String,
  iat: Schema.Number,
  exp: Schema.Number,
});

const SelfHostedLinkChallengeClaims = Schema.Struct({
  sub: Schema.String,
  jti: Schema.String,
  notificationsEnabled: Schema.Boolean,
  liveActivitiesEnabled: Schema.Boolean,
  managedTunnelsEnabled: Schema.Boolean,
  iat: Schema.Number,
  exp: Schema.Number,
});

const decodeEnvironmentHealthResponse = Schema.decodeUnknownEffect(RelayEnvironmentHealthResponse);
const decodeEnvironmentMintResponse = Schema.decodeUnknownEffect(RelayEnvironmentMintResponse);
const decodeLinkProofPayload = Schema.decodeUnknownEffect(RelayEnvironmentLinkProofPayload);

export interface SelfHostedServerConfig {
  readonly host?: string;
  readonly port?: number;
  readonly casdoor?: CasdoorConfig;
  readonly databasePath?: string;
  readonly mysqlUrl?: string;
  readonly publicUrl?: string;
  readonly tunnelBaseDomain?: string;
  readonly serverName?: string;
  readonly allowRegistration?: boolean;
  readonly corsOrigin?: string;
  readonly maxTunnelsPerUser?: number;
  readonly bootstrapAdmin?: {
    readonly email: string;
    readonly password: string;
    readonly username?: string;
    readonly displayName?: string;
  };
  readonly cloudMintKeys?: {
    readonly publicKeyPem: string;
    readonly privateKeyPem: string;
  };
}

export interface RunningSelfHostedServer {
  readonly port: number;
  readonly publicUrl: string;
  readonly relayIssuer: string;
  readonly cloudMintPublicKey: string;
  readonly db: SelfHostedDatabase;
  readonly tunnelHub: SelfHostedTunnelHub;
  readonly close: () => Promise<void>;
}

interface TunnelRouteMatch {
  readonly tunnelId: string;
  readonly prefix: string | null;
  readonly targetPath: string;
  readonly publicHost: string;
  readonly publicProtocol: "http" | "https";
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function makeTraceId(): string {
  return NodeCrypto.randomBytes(16).toString("hex");
}

function mapDpopCodeToFailureReason(code: DpopVerificationFailureCode) {
  switch (code) {
    case "time_window":
      return "time_window" as const;
    case "key_mismatch":
      return "key_mismatch" as const;
    case "method_mismatch":
    case "url_mismatch":
      return "request_mismatch" as const;
    case "access_token_hash_mismatch":
      return "token_mismatch" as const;
    default:
      return "invalid_proof" as const;
  }
}

function deriveUsernameFromEmail(email: string): string {
  const localPart = email.split("@")[0] ?? "user";
  const cleaned = localPart.toLowerCase().replace(/[^a-z0-9._-]/gu, "");
  return cleaned.length >= 2
    ? cleaned.slice(0, 32)
    : `user_${NodeCrypto.randomBytes(3).toString("hex")}`;
}

async function readRequestBodyText(req: NodeHttp.IncomingMessage): Promise<string> {
  const chunks: Array<Buffer> = [];
  let totalBytes = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    totalBytes += buf.byteLength;
    if (totalBytes > MAX_JSON_BODY_BYTES) {
      throw new Error("Request body too large.");
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function readJsonBody(req: NodeHttp.IncomingMessage): Promise<Record<string, unknown>> {
  const text = await readRequestBodyText(req);
  if (text.trim().length === 0) return {};
  const parsed: unknown = JSON.parse(text);
  return isObjectRecord(parsed) ? parsed : {};
}

async function readFormOrJsonBody(req: NodeHttp.IncomingMessage): Promise<Record<string, string>> {
  const text = await readRequestBodyText(req);
  if (text.trim().length === 0) return {};
  const contentType = (req.headers["content-type"] ?? "").toLowerCase();
  if (contentType.includes("application/json")) {
    const parsed: unknown = JSON.parse(text);
    if (!isObjectRecord(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === "string") out[key] = value;
    }
    return out;
  }
  const params = new URLSearchParams(text);
  const out: Record<string, string> = {};
  for (const [key, value] of params.entries()) {
    out[key] = value;
  }
  return out;
}

function sendJson(
  res: NodeHttp.ServerResponse,
  status: number,
  body: unknown,
  extraHeaders?: Readonly<Record<string, string>>,
): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": String(Buffer.byteLength(payload)),
    "cache-control": "no-store",
    pragma: "no-cache",
    ...extraHeaders,
  });
  res.end(payload);
}

function sendRelayTaggedError(
  res: NodeHttp.ServerResponse,
  status: number,
  tag: string,
  fields: Record<string, unknown>,
  extraHeaders?: Readonly<Record<string, string>>,
): void {
  sendJson(
    res,
    status,
    {
      _tag: tag,
      traceId: makeTraceId(),
      ...fields,
    },
    extraHeaders,
  );
}

function parseBearerToken(headerValue: string | undefined): string | null {
  if (!headerValue) return null;
  const match = /^Bearer\s+(.+)$/iu.exec(headerValue.trim());
  return match?.[1]?.trim() || null;
}

function parseDpopAuthToken(headerValue: string | undefined): string | null {
  if (!headerValue) return null;
  const match = /^DPoP\s+(.+)$/iu.exec(headerValue.trim());
  return match?.[1]?.trim() || null;
}

function serializePublicUser(user: StoredUserRecord) {
  return {
    id: user.id,
    email: user.email,
    username: user.username,
    displayName: user.displayName,
    createdAt: user.createdAt,
  };
}

function runSignedJwt(input: {
  readonly privateKey: string;
  readonly typ: string;
  readonly payload: Readonly<Record<string, unknown>>;
}): Promise<string> {
  return Effect.runPromise(
    signRelayJwt(input).pipe(Effect.provide(NodePlatformCrypto.layerSignature)),
  );
}

async function runVerifyJwt<A>(
  schema: Schema.ConstraintDecoder<A>,
  input: {
    readonly publicKey: string;
    readonly token: string;
    readonly typ: string;
    readonly issuer: string;
    readonly audience: string;
    readonly maxTokenAge?: `${number} minutes` | `${number} hours` | `${number} days`;
  },
): Promise<A | null> {
  const result = await Effect.runPromise(
    verifyRelayJwt(schema, input).pipe(
      Effect.provide(NodePlatformCrypto.layerSignature),
      Effect.option,
    ),
  );
  return result._tag === "Some" ? result.value : null;
}

function isLoopbackOrigin(origin: {
  readonly localHttpHost: string;
  readonly localHttpPort: number;
}): boolean {
  const host = origin.localHttpHost
    .trim()
    .toLowerCase()
    .replace(/^\[(.*)\]$/u, "$1");
  return (
    (host === "127.0.0.1" || host === "::1" || host === "localhost") &&
    Number.isInteger(origin.localHttpPort) &&
    origin.localHttpPort > 0 &&
    origin.localHttpPort <= 65_535
  );
}

export async function startSelfHostedServer(
  config: SelfHostedServerConfig = {},
): Promise<RunningSelfHostedServer> {
  const host = config.host ?? "0.0.0.0";
  const requestedPort = config.port ?? 8788;
  const databasePath = config.databasePath ?? ":memory:";
  const serverName = config.serverName?.trim() || "T3 Code Self-Hosted";
  const allowRegistration = !config.casdoor && (config.allowRegistration ?? true);
  const corsOrigin = config.corsOrigin?.trim() || "*";
  const maxTunnelsPerUser = config.maxTunnelsPerUser ?? 50;
  const tunnelBaseDomain =
    config.tunnelBaseDomain
      ?.trim()
      .toLowerCase()
      .replace(/^\.+|\.+$/gu, "") || undefined;

  const db = await SelfHostedDatabase.open(databasePath, config.mysqlUrl);
  const casdoorLogin = config.casdoor ? await createCasdoorLogin(config.casdoor, db) : null;
  const authKeys = await db.getOrCreateKeyPair("selfhosted-auth-ed25519");
  const cloudMintKeys = await db.getOrCreateKeyPair(
    "selfhosted-cloud-mint-ed25519",
    config.cloudMintKeys,
  );
  const tunnelHub = new SelfHostedTunnelHub(db);

  if (!config.casdoor && config.bootstrapAdmin?.email && config.bootstrapAdmin?.password) {
    const existing = await db.findUserByIdentifier(config.bootstrapAdmin.email);
    if (!existing) {
      const email = config.bootstrapAdmin.email.trim().toLowerCase();
      const username = (
        config.bootstrapAdmin.username?.trim() || deriveUsernameFromEmail(email)
      ).toLowerCase();
      const passwordHash = await hashPassword(config.bootstrapAdmin.password);
      await db.createUser({
        id: `usr_${NodeCrypto.randomUUID().replaceAll("-", "")}`,
        email,
        username,
        displayName: config.bootstrapAdmin.displayName?.trim() || username,
        passwordHash,
        createdAt: new Date().toISOString(),
      });
    }
  }

  let resolvedPublicUrl = config.publicUrl ? normalizeRelayIssuer(config.publicUrl) : "";

  const currentPublicUrl = () => resolvedPublicUrl;
  const currentRelayIssuer = () => normalizeRelayIssuer(resolvedPublicUrl);

  const resolvePublicProtocolAndHost = (req: NodeHttp.IncomingMessage) => {
    const configured = new URL(currentPublicUrl());
    const forwardedProto = req.headers["x-forwarded-proto"];
    const protoRaw = Array.isArray(forwardedProto) ? forwardedProto[0] : forwardedProto;
    const publicProtocol: "http" | "https" =
      protoRaw === "https" || configured.protocol === "https:" ? "https" : "http";
    const forwardedHost = req.headers["x-forwarded-host"];
    const hostHeader =
      (Array.isArray(forwardedHost) ? forwardedHost[0] : forwardedHost) ??
      req.headers.host ??
      configured.host;
    return {
      publicProtocol,
      publicHost: hostHeader,
    };
  };

  const matchTunnelRequest = (req: NodeHttp.IncomingMessage): TunnelRouteMatch | null => {
    const rawUrl = req.url ?? "/";
    const { publicProtocol, publicHost } = resolvePublicProtocolAndHost(req);
    const hostname = (publicHost.split(":")[0] ?? "").toLowerCase();

    if (tunnelBaseDomain && hostname.endsWith(`.${tunnelBaseDomain}`)) {
      const prefixLabel = hostname.slice(0, -(tunnelBaseDomain.length + 1));
      if (prefixLabel.length > 0 && !prefixLabel.includes(".")) {
        return {
          tunnelId: prefixLabel,
          prefix: null,
          targetPath: rawUrl,
          publicHost,
          publicProtocol,
        };
      }
    }

    const pathMatch = /^\/t\/([a-zA-Z0-9_-]+)(\/.*|\?.*)?$/u.exec(rawUrl);
    if (!pathMatch?.[1]) {
      return null;
    }
    const tunnelId = pathMatch[1];
    const remainder = pathMatch[2] ?? "/";
    const targetPath = remainder.startsWith("?") ? `/${remainder}` : remainder;
    return {
      tunnelId,
      prefix: `/t/${tunnelId}`,
      targetPath,
      publicHost,
      publicProtocol,
    };
  };

  const buildTunnelEndpointUrls = (tunnelId: string) => {
    const pub = new URL(currentPublicUrl());
    const isSecure = pub.protocol === "https:";
    const wsScheme = isSecure ? "wss:" : "ws:";
    const connectUrl = `${wsScheme}//${pub.host}/v1/tunnel/connect`;
    if (tunnelBaseDomain) {
      const portSuffix = pub.port ? `:${pub.port}` : "";
      return {
        httpBaseUrl: `${pub.protocol}//${tunnelId}.${tunnelBaseDomain}${portSuffix}/`,
        wsBaseUrl: `${wsScheme}//${tunnelId}.${tunnelBaseDomain}${portSuffix}/`,
        publicProtocol: (isSecure ? "https" : "http") as "http" | "https",
        publicHost: `${tunnelId}.${tunnelBaseDomain}${portSuffix}`,
        prefix: null as string | null,
        connectUrl,
      };
    }
    return {
      httpBaseUrl: `${pub.origin}/t/${tunnelId}/`,
      wsBaseUrl: `${wsScheme}//${pub.host}/t/${tunnelId}/`,
      publicProtocol: (isSecure ? "https" : "http") as "http" | "https",
      publicHost: pub.host,
      prefix: `/t/${tunnelId}`,
      connectUrl,
    };
  };

  const provisionTunnelForEnvironment = async (
    tx: SelfHostedDatabase,
    input: {
      readonly userId: string;
      readonly environmentId: string;
      readonly localHttpHost: string;
      readonly localHttpPort: number;
    },
  ): Promise<{
    readonly allocation: StoredTunnelAllocationRecord;
    readonly connectorToken: string;
  }> => {
    const existing = await tx.getTunnelAllocation(input.userId, input.environmentId);
    const tunnelId = existing?.tunnelId ?? `tun_${NodeCrypto.randomBytes(10).toString("hex")}`;
    const tunnelName = existing?.tunnelName ?? `t3-env-${input.environmentId}`;
    const secret = NodeCrypto.randomBytes(32).toString("base64url");
    const urls = buildTunnelEndpointUrls(tunnelId);
    const nowIso = new Date().toISOString();
    const allocation: StoredTunnelAllocationRecord = {
      tunnelId,
      userId: input.userId,
      environmentId: input.environmentId,
      tunnelName,
      connectorSecretHash: sha256Hex(secret),
      localHttpHost: input.localHttpHost,
      localHttpPort: input.localHttpPort,
      httpBaseUrl: urls.httpBaseUrl,
      wsBaseUrl: urls.wsBaseUrl,
      recoveryEnabled: existing?.recoveryEnabled ?? false,
      releasedAt: null,
      createdAt: existing?.createdAt ?? nowIso,
      updatedAt: nowIso,
    };
    await tx.upsertTunnelAllocation(allocation);
    const connectorToken = encodeT3RelayConnectorToken({
      v: 1,
      tunnelId,
      secret,
      connectUrl: urls.connectUrl,
      endpointUrl: urls.httpBaseUrl,
    });
    return { allocation, connectorToken };
  };

  const issueUserAuthSession = async (input: {
    readonly user: StoredUserRecord;
    readonly label: string;
    readonly userAgent: string | null;
  }) => {
    const nowMs = Date.now();
    const nowSec = Math.floor(nowMs / 1_000);
    const nowIso = new Date(nowMs).toISOString();
    const sessionId = `ses_${NodeCrypto.randomUUID().replaceAll("-", "")}`;
    const refreshToken = `t3sh_rt_${NodeCrypto.randomBytes(32).toString("base64url")}`;
    const refreshExpiresAtMs = nowMs + USER_REFRESH_TOKEN_TTL_MS;
    const accessExpiresAtSec = nowSec + USER_ACCESS_TOKEN_TTL_SECONDS;

    await db.createSession({
      id: sessionId,
      userId: input.user.id,
      refreshTokenHash: sha256Hex(refreshToken),
      label: input.label,
      userAgent: input.userAgent,
      createdAt: nowIso,
      expiresAt: new Date(refreshExpiresAtMs).toISOString(),
    });

    const issuer = currentRelayIssuer();
    const accessToken = await runSignedJwt({
      privateKey: authKeys.privateKeyPem,
      typ: SELFHOSTED_USER_TOKEN_TYP,
      payload: {
        iss: issuer,
        aud: issuer,
        sub: input.user.id,
        sid: sessionId,
        email: input.user.email,
        username: input.user.username,
        iat: nowSec,
        exp: accessExpiresAtSec,
      },
    });

    return {
      user: serializePublicUser(input.user),
      sessionId,
      accessToken,
      accessTokenExpiresAt: accessExpiresAtSec * 1_000,
      refreshToken,
      refreshTokenExpiresAt: refreshExpiresAtMs,
    };
  };

  const authenticateUserBearer = async (
    token: string | null,
  ): Promise<{ readonly user: StoredUserRecord; readonly sessionId: string } | null> => {
    if (!token) return null;
    const issuer = currentRelayIssuer();
    const claims = await runVerifyJwt(SelfHostedUserJwtClaims, {
      publicKey: authKeys.publicKeyPem,
      token,
      typ: SELFHOSTED_USER_TOKEN_TYP,
      issuer,
      audience: issuer,
      maxTokenAge: "24 hours",
    });
    if (!claims) return null;
    const session = await db.findSessionById(claims.sid);
    if (!session || session.revokedAt !== null || Date.parse(session.expiresAt) <= Date.now()) {
      return null;
    }
    const user = await db.findUserById(claims.sub);
    if (!user) return null;
    return { user, sessionId: session.id };
  };

  const setCorsHeaders = (res: NodeHttp.ServerResponse) => {
    res.setHeader("access-control-allow-origin", corsOrigin);
    res.setHeader("access-control-allow-methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
    res.setHeader(
      "access-control-allow-headers",
      "authorization, b3, traceparent, content-type, dpop",
    );
    res.setHeader("access-control-expose-headers", "traceparent, www-authenticate");
    res.setHeader("access-control-max-age", "86400");
  };

  const authenticateRelayDpopRequest = async (
    req: NodeHttp.IncomingMessage,
    res: NodeHttp.ServerResponse,
    requiredScope: RelayDpopAccessTokenScope,
    requestFullUrl: string,
  ): Promise<{
    readonly userId: string;
    readonly thumbprint: string;
    readonly token: string;
  } | null> => {
    const token = parseDpopAuthToken(req.headers.authorization);
    if (!token) {
      sendRelayTaggedError(
        res,
        401,
        "RelayAuthInvalidError",
        { code: "auth_invalid", reason: "invalid_bearer" },
        { "www-authenticate": "DPoP" },
      );
      return null;
    }
    const issuer = currentRelayIssuer();
    const claims = await runVerifyJwt(SelfHostedDpopJwtClaims, {
      publicKey: authKeys.publicKeyPem,
      token,
      typ: SELFHOSTED_DPOP_TOKEN_TYP,
      issuer,
      audience: issuer,
      maxTokenAge: "60 minutes",
    });
    if (!claims) {
      sendRelayTaggedError(
        res,
        401,
        "RelayAuthInvalidError",
        { code: "auth_invalid", reason: "invalid_bearer" },
        { "www-authenticate": "DPoP" },
      );
      return null;
    }
    const scopes = parseOAuthScope(claims.scope) ?? [];
    if (!scopes.includes(requiredScope)) {
      sendRelayTaggedError(
        res,
        401,
        "RelayAuthInvalidError",
        { code: "auth_invalid", reason: "not_authorized" },
        { "www-authenticate": "DPoP" },
      );
      return null;
    }
    const rawProof = req.headers.dpop;
    const proof = Array.isArray(rawProof) ? rawProof[0] : rawProof;
    const nowMillis = Date.now();
    const verifiedProof = verifyDpopProof({
      proof,
      method: req.method ?? "POST",
      url: requestFullUrl,
      nowEpochSeconds: Math.floor(nowMillis / 1_000),
      expectedThumbprint: claims.cnf.jkt,
      expectedAccessToken: token,
    });
    if (!verifiedProof.ok) {
      sendRelayTaggedError(
        res,
        401,
        "RelayAuthInvalidError",
        {
          code: "auth_invalid",
          reason: "invalid_dpop",
          dpopFailureReason: mapDpopCodeToFailureReason(verifiedProof.code),
        },
        { "www-authenticate": "DPoP" },
      );
      return null;
    }
    const consumed = await db.consumeReplayNonce(
      `dpop:${verifiedProof.thumbprint}:${verifiedProof.jti}`,
      nowMillis + 10 * 60_000,
      nowMillis,
    );
    if (!consumed) {
      sendRelayTaggedError(
        res,
        401,
        "RelayAuthInvalidError",
        {
          code: "auth_invalid",
          reason: "invalid_dpop",
          dpopFailureReason: "replay",
        },
        { "www-authenticate": "DPoP" },
      );
      return null;
    }
    return {
      userId: claims.sub,
      thumbprint: claims.cnf.jkt,
      token,
    };
  };

  const handleHttpRequest = async (
    req: NodeHttp.IncomingMessage,
    res: NodeHttp.ServerResponse,
  ): Promise<void> => {
    const tunnelMatch = matchTunnelRequest(req);
    if (tunnelMatch !== null) {
      if (!tunnelHub.hasConnectedTunnel(tunnelMatch.tunnelId)) {
        setCorsHeaders(res);
        if (req.method === "OPTIONS") {
          res.writeHead(204);
          res.end();
          return;
        }
      }
      tunnelHub.proxyHttpRequest({
        tunnelId: tunnelMatch.tunnelId,
        targetPath: tunnelMatch.targetPath,
        prefix: tunnelMatch.prefix,
        publicProtocol: tunnelMatch.publicProtocol,
        publicHost: tunnelMatch.publicHost,
        req,
        res,
      });
      return;
    }

    setCorsHeaders(res);
    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    const method = req.method ?? "GET";
    const parsedUrl = new URL(req.url ?? "/", currentPublicUrl());
    const pathname = parsedUrl.pathname;
    const issuer = currentRelayIssuer();
    const requestFullUrl = `${issuer}${pathname}${parsedUrl.search}`;

    // 1. Health & OAuth discovery
    if (method === "GET" && pathname === "/health") {
      if (!(await db.ping().catch(() => false))) {
        sendRelayTaggedError(res, 500, "RelayInternalError", {
          code: "internal_error",
          reason: "database_unavailable",
        });
        return;
      }
      sendJson(res, 200, { ok: true, service: "relay" });
      return;
    }

    if (method === "GET" && pathname === "/.well-known/oauth-authorization-server") {
      sendJson(res, 200, {
        issuer,
        token_endpoint: `${issuer}/v1/client/dpop-token`,
        grant_types_supported: ["urn:ietf:params:oauth:grant-type:token-exchange"],
        token_endpoint_auth_methods_supported: ["none"],
        dpop_signing_alg_values_supported: ["ES256"],
        scopes_supported: [...SUPPORTED_DPOP_SCOPES],
      });
      return;
    }

    if (method === "GET" && pathname === "/.well-known/oauth-protected-resource") {
      sendJson(res, 200, {
        resource: issuer,
        authorization_servers: [issuer],
        scopes_supported: [...SUPPORTED_DPOP_SCOPES],
        dpop_bound_access_tokens_required: true,
        dpop_signing_alg_values_supported: ["ES256"],
      });
      return;
    }

    // 2. Self-hosted User Auth API (/v1/auth/*)
    if (method === "GET" && pathname === "/v1/auth/config") {
      sendJson(res, 200, {
        ok: true,
        service: "t3-selfhosted",
        allowRegistration,
        serverName,
        version: "0.1.0",
      });
      return;
    }

    if (method === "POST" && pathname === "/v1/auth/register") {
      if (!allowRegistration) {
        sendJson(res, 403, {
          code: "registration_disabled",
          message: "Account registration is disabled on this self-hosted server.",
        });
        return;
      }
      const body = await readJsonBody(req);
      const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
      const password = typeof body.password === "string" ? body.password : "";
      const rawUsername =
        typeof body.username === "string" ? body.username.trim().toLowerCase() : "";
      const username = rawUsername || deriveUsernameFromEmail(email);
      const displayName =
        (typeof body.displayName === "string" ? body.displayName.trim() : "") || username;
      const deviceLabel =
        (typeof body.deviceLabel === "string" ? body.deviceLabel.trim() : "") || "T3 Code Client";

      if (
        !email.includes("@") ||
        email.length < 4 ||
        email.length > 320 ||
        username.length > 320 ||
        password.length < 8
      ) {
        sendJson(res, 400, {
          code: "invalid_input",
          message: "Provide a valid email address and a password of at least 8 characters.",
        });
        return;
      }
      if ((await db.findUserByIdentifier(email)) || (await db.findUserByIdentifier(username))) {
        sendJson(res, 409, {
          code: "account_exists",
          message: "An account with this email or username already exists.",
        });
        return;
      }
      const passwordHash = await hashPassword(password);
      let user: StoredUserRecord;
      try {
        user = await db.createUser({
          id: `usr_${NodeCrypto.randomUUID().replaceAll("-", "")}`,
          email,
          username,
          displayName,
          passwordHash,
          createdAt: new Date().toISOString(),
        });
      } catch (error) {
        if (!isDuplicateKey(error)) throw error;
        sendJson(res, 409, {
          code: "account_exists",
          message: "An account with this email or username already exists.",
        });
        return;
      }
      const sessionPayload = await issueUserAuthSession({
        user,
        label: deviceLabel,
        userAgent: typeof req.headers["user-agent"] === "string" ? req.headers["user-agent"] : null,
      });
      sendJson(res, 201, sessionPayload);
      return;
    }

    if (method === "POST" && pathname === "/v1/auth/login") {
      const body = await readJsonBody(req);
      const identifier = typeof body.identifier === "string" ? body.identifier.trim() : "";
      const password = typeof body.password === "string" ? body.password : "";
      const deviceLabel =
        (typeof body.deviceLabel === "string" ? body.deviceLabel.trim() : "") || "T3 Code Client";
      if (!identifier || !password) {
        sendJson(res, 400, {
          code: "invalid_input",
          message: "Username/email and password are required.",
        });
        return;
      }
      let user: StoredUserRecord | null;
      if (casdoorLogin) {
        try {
          user = await casdoorLogin(identifier, password, issuer);
        } catch {
          sendJson(res, 503, {
            code: "identity_provider_unavailable",
            message: "Casdoor authentication unavailable.",
          });
          return;
        }
      } else {
        user = await db.findUserByIdentifier(identifier);
        if (user && !(await verifyPassword(password, user.passwordHash))) user = null;
      }
      if (!user) {
        sendJson(res, 401, {
          code: "invalid_credentials",
          message: "Invalid username/email or password.",
        });
        return;
      }
      const sessionPayload = await issueUserAuthSession({
        user,
        label: deviceLabel,
        userAgent: typeof req.headers["user-agent"] === "string" ? req.headers["user-agent"] : null,
      });
      sendJson(res, 200, sessionPayload);
      return;
    }

    if (method === "POST" && pathname === "/v1/auth/refresh") {
      const body = await readJsonBody(req);
      const refreshToken = typeof body.refreshToken === "string" ? body.refreshToken.trim() : "";
      if (!refreshToken) {
        sendJson(res, 401, { code: "unauthorized", message: "Missing refresh token." });
        return;
      }
      const session = await db.findSessionByRefreshHash(sha256Hex(refreshToken));
      const nowMs = Date.now();
      if (!session || session.revokedAt !== null || Date.parse(session.expiresAt) <= nowMs) {
        sendJson(res, 401, { code: "unauthorized", message: "Refresh token expired or revoked." });
        return;
      }
      const user = await db.findUserById(session.userId);
      if (!user) {
        sendJson(res, 401, { code: "unauthorized", message: "Account no longer exists." });
        return;
      }
      const nextRefreshToken = `t3sh_rt_${NodeCrypto.randomBytes(32).toString("base64url")}`;
      const nextRefreshExpiresAtMs = nowMs + USER_REFRESH_TOKEN_TTL_MS;
      const nowSec = Math.floor(nowMs / 1_000);
      const accessExpiresAtSec = nowSec + USER_ACCESS_TOKEN_TTL_SECONDS;
      const rotated = await db.rotateSessionRefreshToken({
        previousRefreshTokenHash: session.refreshTokenHash,
        sessionId: session.id,
        nextRefreshTokenHash: sha256Hex(nextRefreshToken),
        lastUsedAt: new Date(nowMs).toISOString(),
        nextExpiresAt: new Date(nextRefreshExpiresAtMs).toISOString(),
      });
      if (!rotated) {
        sendJson(res, 401, { code: "unauthorized", message: "Refresh token expired or revoked." });
        return;
      }
      const accessToken = await runSignedJwt({
        privateKey: authKeys.privateKeyPem,
        typ: SELFHOSTED_USER_TOKEN_TYP,
        payload: {
          iss: issuer,
          aud: issuer,
          sub: user.id,
          sid: session.id,
          email: user.email,
          username: user.username,
          iat: nowSec,
          exp: accessExpiresAtSec,
        },
      });
      sendJson(res, 200, {
        user: serializePublicUser(user),
        sessionId: session.id,
        accessToken,
        accessTokenExpiresAt: accessExpiresAtSec * 1_000,
        refreshToken: nextRefreshToken,
        refreshTokenExpiresAt: nextRefreshExpiresAtMs,
      });
      return;
    }

    if (method === "POST" && pathname === "/v1/auth/logout") {
      const body = await readJsonBody(req);
      const refreshToken = typeof body.refreshToken === "string" ? body.refreshToken.trim() : "";
      if (refreshToken) {
        const session = await db.findSessionByRefreshHash(sha256Hex(refreshToken));
        if (session) {
          await db.revokeSession(session.id, session.userId, new Date().toISOString());
        }
      }
      const bearer = await authenticateUserBearer(parseBearerToken(req.headers.authorization));
      if (bearer) {
        await db.revokeSession(bearer.sessionId, bearer.user.id, new Date().toISOString());
      }
      sendJson(res, 200, { ok: true });
      return;
    }

    if (method === "GET" && pathname === "/v1/auth/me") {
      const principal = await authenticateUserBearer(parseBearerToken(req.headers.authorization));
      if (!principal) {
        sendJson(res, 401, { code: "unauthorized", message: "Invalid or expired session." });
        return;
      }
      sendJson(res, 200, { user: serializePublicUser(principal.user) });
      return;
    }

    if (method === "GET" && pathname === "/v1/auth/devices") {
      const principal = await authenticateUserBearer(parseBearerToken(req.headers.authorization));
      if (!principal) {
        sendJson(res, 401, { code: "unauthorized", message: "Invalid or expired session." });
        return;
      }
      const sessions = await db.listActiveSessionsForUser(
        principal.user.id,
        new Date().toISOString(),
      );
      sendJson(res, 200, {
        devices: sessions.map((item) => ({
          sessionId: item.id,
          label: item.label,
          userAgent: item.userAgent,
          createdAt: item.createdAt,
          lastUsedAt: item.lastUsedAt,
          expiresAt: item.expiresAt,
          current: item.id === principal.sessionId,
        })),
      });
      return;
    }

    const authDeviceDeleteMatch = /^\/v1\/auth\/devices\/([^/]+)$/u.exec(pathname);
    if (method === "DELETE" && authDeviceDeleteMatch?.[1]) {
      const principal = await authenticateUserBearer(parseBearerToken(req.headers.authorization));
      if (!principal) {
        sendJson(res, 401, { code: "unauthorized", message: "Invalid or expired session." });
        return;
      }
      const targetSessionId = decodeURIComponent(authDeviceDeleteMatch[1]);
      await db.revokeSession(targetSessionId, principal.user.id, new Date().toISOString());
      sendJson(res, 200, { ok: true });
      return;
    }

    // 3. Relay OAuth Token Exchange (/v1/client/dpop-token)
    if (method === "POST" && pathname === "/v1/client/dpop-token") {
      const form = await readFormOrJsonBody(req);
      const subjectToken = form.subject_token ?? "";
      const requestedScopeRaw = form.scope ?? "";
      const requestedResource = normalizeRelayIssuer(form.resource ?? "");
      const principal = await authenticateUserBearer(subjectToken);
      if (!principal) {
        sendRelayTaggedError(
          res,
          401,
          "RelayAuthInvalidError",
          { code: "auth_invalid", reason: "invalid_bearer" },
          { "www-authenticate": "DPoP" },
        );
        return;
      }
      if (requestedResource !== issuer) {
        sendRelayTaggedError(
          res,
          401,
          "RelayAuthInvalidError",
          { code: "auth_invalid", reason: "not_authorized" },
          { "www-authenticate": "DPoP" },
        );
        return;
      }
      const scopes = parseOAuthScope(requestedScopeRaw) ?? [];
      if (scopes.length === 0 || scopes.some((scope) => !SUPPORTED_DPOP_SCOPES.has(scope))) {
        sendRelayTaggedError(
          res,
          401,
          "RelayAuthInvalidError",
          { code: "auth_invalid", reason: "not_authorized" },
          { "www-authenticate": "DPoP" },
        );
        return;
      }
      const rawProof = req.headers.dpop;
      const proof = Array.isArray(rawProof) ? rawProof[0] : rawProof;
      const nowMillis = Date.now();
      const verifiedProof = verifyDpopProof({
        proof,
        method: "POST",
        url: requestFullUrl,
        nowEpochSeconds: Math.floor(nowMillis / 1_000),
      });
      if (!verifiedProof.ok) {
        sendRelayTaggedError(
          res,
          401,
          "RelayAuthInvalidError",
          {
            code: "auth_invalid",
            reason: "invalid_dpop",
            dpopFailureReason: mapDpopCodeToFailureReason(verifiedProof.code),
          },
          { "www-authenticate": "DPoP" },
        );
        return;
      }
      const consumed = await db.consumeReplayNonce(
        `dpop:${verifiedProof.thumbprint}:${verifiedProof.jti}`,
        nowMillis + 10 * 60_000,
        nowMillis,
      );
      if (!consumed) {
        sendRelayTaggedError(
          res,
          401,
          "RelayAuthInvalidError",
          {
            code: "auth_invalid",
            reason: "invalid_dpop",
            dpopFailureReason: "replay",
          },
          { "www-authenticate": "DPoP" },
        );
        return;
      }
      const nowSec = Math.floor(nowMillis / 1_000);
      const grantedScope = encodeOAuthScope(scopes);
      const dpopAccessToken = await runSignedJwt({
        privateKey: authKeys.privateKeyPem,
        typ: SELFHOSTED_DPOP_TOKEN_TYP,
        payload: {
          iss: issuer,
          aud: issuer,
          sub: principal.user.id,
          scope: grantedScope,
          cnf: { jkt: verifiedProof.thumbprint },
          jti: NodeCrypto.randomUUID(),
          iat: nowSec,
          exp: nowSec + RELAY_DPOP_ACCESS_TOKEN_TTL_SECONDS,
        },
      });
      sendJson(res, 200, {
        access_token: dpopAccessToken,
        issued_token_type: RelayAccessTokenType,
        token_type: "DPoP",
        expires_in: RELAY_DPOP_ACCESS_TOKEN_TTL_SECONDS,
        scope: grantedScope,
      });
      return;
    }

    // 4. Relay DPoP Client Endpoints (/v1/environments/:id/status, /connect, /v1/mobile/*)
    const envStatusMatch = /^\/v1\/environments\/([^/]+)\/status$/u.exec(pathname);
    if (method === "POST" && envStatusMatch?.[1]) {
      const environmentId = decodeURIComponent(envStatusMatch[1]);
      const dpopPrincipal = await authenticateRelayDpopRequest(
        req,
        res,
        RelayEnvironmentStatusScope,
        requestFullUrl,
      );
      if (!dpopPrincipal) return;

      const link = await db.getEnvironmentLink(dpopPrincipal.userId, environmentId);
      const allocation = await db.getTunnelAllocation(dpopPrincipal.userId, environmentId);
      if (!link) {
        sendRelayTaggedError(res, 403, "RelayEnvironmentConnectNotAuthorizedError", {
          code: "environment_connect_not_authorized",
          reason: "environment_link_not_found",
        });
        return;
      }
      if (link.providerKind !== "t3_relay" && link.providerKind !== "cloudflare_tunnel") {
        sendRelayTaggedError(res, 403, "RelayEnvironmentConnectNotAuthorizedError", {
          code: "environment_connect_not_authorized",
          reason: "endpoint_provider_not_managed",
        });
        return;
      }
      if (!allocation) {
        sendRelayTaggedError(res, 403, "RelayEnvironmentConnectNotAuthorizedError", {
          code: "environment_connect_not_authorized",
          reason: "managed_endpoint_allocation_not_found",
        });
        return;
      }

      const endpoint = {
        providerKind: link.providerKind,
        httpBaseUrl: allocation.httpBaseUrl,
        wsBaseUrl: allocation.wsBaseUrl,
      };
      const checkedAt = new Date().toISOString();
      if (allocation.releasedAt !== null || !tunnelHub.hasConnectedTunnel(allocation.tunnelId)) {
        sendJson(res, 200, {
          environmentId: link.environmentId,
          endpoint,
          status: "offline",
          checkedAt,
          error: "Managed tunnel is offline.",
          endpointFailure: "tunnel_down",
          ...(allocation.releasedAt !== null ? { offlineReason: "tunnel_released" } : {}),
          traceId: makeTraceId(),
        });
        return;
      }

      const nowSec = Math.floor(Date.now() / 1_000);
      const nonce = NodeCrypto.randomUUID();
      const healthRequestProof = await runSignedJwt({
        privateKey: cloudMintKeys.privateKeyPem,
        typ: RELAY_HEALTH_REQUEST_TYP,
        payload: {
          iss: issuer,
          aud: `t3-env:${link.environmentId}`,
          sub: dpopPrincipal.userId,
          jti: NodeCrypto.randomUUID(),
          iat: nowSec,
          exp: nowSec + 120,
          environmentId: link.environmentId,
          nonce,
          scope: ["environment:status"],
        },
      });

      const urls = buildTunnelEndpointUrls(allocation.tunnelId);
      const tunnelResult = await tunnelHub.invokeInternalJson({
        tunnelId: allocation.tunnelId,
        path: "/api/t3-connect/health",
        payload: { proof: healthRequestProof },
        publicProtocol: urls.publicProtocol,
        publicHost: urls.publicHost,
        prefix: urls.prefix,
        timeoutMs: TUNNEL_RPC_TIMEOUT_MS,
      });

      if (tunnelResult._tag === "TimedOut") {
        sendJson(res, 200, {
          environmentId: link.environmentId,
          endpoint,
          status: "offline",
          checkedAt,
          error: "Managed endpoint health request timed out.",
          endpointFailure: "timeout",
          traceId: makeTraceId(),
        });
        return;
      }
      if (
        tunnelResult._tag !== "Response" ||
        tunnelResult.status < 200 ||
        tunnelResult.status >= 300
      ) {
        sendJson(res, 200, {
          environmentId: link.environmentId,
          endpoint,
          status: "offline",
          checkedAt,
          error: "Managed endpoint health request failed.",
          endpointFailure:
            tunnelResult._tag === "TunnelDown" ? "tunnel_down" : "origin_unreachable",
          ...(tunnelResult._tag === "Response" ? { endpointStatus: tunnelResult.status } : {}),
          traceId: makeTraceId(),
        });
        return;
      }

      let decodedHealth: RelayEnvironmentHealthResponse;
      try {
        decodedHealth = await Effect.runPromise(
          decodeEnvironmentHealthResponse(JSON.parse(tunnelResult.bodyText)),
        );
      } catch {
        sendRelayTaggedError(res, 502, "RelayEnvironmentEndpointUnavailableError", {
          code: "environment_endpoint_unavailable",
          reason: "endpoint_response_invalid",
          endpointFailure: "invalid_response",
        });
        return;
      }

      const verifiedHealthProof = await runVerifyJwt(RelayEnvironmentHealthResponseProofPayload, {
        publicKey: link.environmentPublicKey,
        token: decodedHealth.proof,
        typ: RELAY_HEALTH_RESPONSE_TYP,
        issuer: `t3-env:${link.environmentId}`,
        audience: issuer,
      });
      if (
        !verifiedHealthProof ||
        verifiedHealthProof.environmentId !== link.environmentId ||
        verifiedHealthProof.requestNonce !== nonce ||
        verifiedHealthProof.checkedAt !== decodedHealth.checkedAt ||
        stableStringify(verifiedHealthProof.descriptor) !==
          stableStringify(decodedHealth.descriptor)
      ) {
        sendRelayTaggedError(res, 502, "RelayEnvironmentEndpointUnavailableError", {
          code: "environment_endpoint_unavailable",
          reason: "endpoint_response_invalid",
          endpointFailure: "invalid_response",
        });
        return;
      }

      sendJson(res, 200, {
        environmentId: link.environmentId,
        endpoint,
        status: "online",
        checkedAt: decodedHealth.checkedAt,
        descriptor: decodedHealth.descriptor,
      });
      return;
    }

    const envConnectMatch = /^\/v1\/environments\/([^/]+)\/connect$/u.exec(pathname);
    if (method === "POST" && envConnectMatch?.[1]) {
      const environmentId = decodeURIComponent(envConnectMatch[1]);
      const dpopPrincipal = await authenticateRelayDpopRequest(
        req,
        res,
        RelayEnvironmentConnectScope,
        requestFullUrl,
      );
      if (!dpopPrincipal) return;

      const body = await readJsonBody(req);
      const clientProofKeyThumbprint =
        (typeof body.clientProofKeyThumbprint === "string" &&
          body.clientProofKeyThumbprint.trim()) ||
        (typeof body.clientKeyThumbprint === "string" && body.clientKeyThumbprint.trim()) ||
        dpopPrincipal.thumbprint;
      const deviceId = typeof body.deviceId === "string" ? body.deviceId.trim() : undefined;

      if (!clientProofKeyThumbprint) {
        sendRelayTaggedError(res, 403, "RelayEnvironmentConnectNotAuthorizedError", {
          code: "environment_connect_not_authorized",
          reason: "client_proof_key_thumbprint_missing",
        });
        return;
      }

      const link = await db.getEnvironmentLink(dpopPrincipal.userId, environmentId);
      const allocation = await db.getTunnelAllocation(dpopPrincipal.userId, environmentId);
      if (!link) {
        sendRelayTaggedError(res, 403, "RelayEnvironmentConnectNotAuthorizedError", {
          code: "environment_connect_not_authorized",
          reason: "environment_link_not_found",
        });
        return;
      }
      if (!allocation) {
        sendRelayTaggedError(res, 403, "RelayEnvironmentConnectNotAuthorizedError", {
          code: "environment_connect_not_authorized",
          reason: "managed_endpoint_allocation_not_found",
        });
        return;
      }
      if (allocation.releasedAt !== null || !tunnelHub.hasConnectedTunnel(allocation.tunnelId)) {
        sendRelayTaggedError(res, 502, "RelayEnvironmentEndpointUnavailableError", {
          code: "environment_endpoint_unavailable",
          reason: "endpoint_request_failed",
          endpointFailure: "tunnel_down",
        });
        return;
      }

      const nowSec = Math.floor(Date.now() / 1_000);
      const nonce = NodeCrypto.randomUUID();
      const mintRequestProof = await runSignedJwt({
        privateKey: cloudMintKeys.privateKeyPem,
        typ: RELAY_MINT_REQUEST_TYP,
        payload: {
          iss: issuer,
          aud: `t3-env:${link.environmentId}`,
          sub: dpopPrincipal.userId,
          jti: NodeCrypto.randomUUID(),
          iat: nowSec,
          exp: nowSec + 120,
          environmentId: link.environmentId,
          clientProofKeyThumbprint,
          cnf: { jkt: clientProofKeyThumbprint },
          ...(deviceId ? { deviceId } : {}),
          nonce,
          scope: ["environment:connect"],
        },
      });

      const urls = buildTunnelEndpointUrls(allocation.tunnelId);
      const tunnelResult = await tunnelHub.invokeInternalJson({
        tunnelId: allocation.tunnelId,
        path: "/api/t3-connect/mint-credential",
        payload: { proof: mintRequestProof },
        publicProtocol: urls.publicProtocol,
        publicHost: urls.publicHost,
        prefix: urls.prefix,
        timeoutMs: TUNNEL_RPC_TIMEOUT_MS,
      });

      if (tunnelResult._tag === "TimedOut") {
        sendRelayTaggedError(res, 504, "RelayEnvironmentEndpointTimedOutError", {
          code: "environment_endpoint_timed_out",
        });
        return;
      }
      if (
        tunnelResult._tag !== "Response" ||
        tunnelResult.status < 200 ||
        tunnelResult.status >= 300
      ) {
        sendRelayTaggedError(res, 502, "RelayEnvironmentEndpointUnavailableError", {
          code: "environment_endpoint_unavailable",
          reason: "endpoint_request_failed",
          endpointFailure:
            tunnelResult._tag === "TunnelDown" ? "tunnel_down" : "origin_unreachable",
          ...(tunnelResult._tag === "Response" ? { endpointStatus: tunnelResult.status } : {}),
        });
        return;
      }

      let decodedMint: RelayEnvironmentMintResponse;
      try {
        decodedMint = await Effect.runPromise(
          decodeEnvironmentMintResponse(JSON.parse(tunnelResult.bodyText)),
        );
      } catch {
        sendRelayTaggedError(res, 502, "RelayEnvironmentEndpointUnavailableError", {
          code: "environment_endpoint_unavailable",
          reason: "endpoint_response_invalid",
          endpointFailure: "invalid_response",
        });
        return;
      }

      const verifiedMintProof = await runVerifyJwt(RelayEnvironmentMintResponseProofPayload, {
        publicKey: link.environmentPublicKey,
        token: decodedMint.proof,
        typ: RELAY_MINT_RESPONSE_TYP,
        issuer: `t3-env:${link.environmentId}`,
        audience: issuer,
      });
      const expiresAtMs = Date.parse(decodedMint.expiresAt);
      if (
        !verifiedMintProof ||
        verifiedMintProof.environmentId !== link.environmentId ||
        verifiedMintProof.requestNonce !== nonce ||
        verifiedMintProof.clientProofKeyThumbprint !== clientProofKeyThumbprint ||
        verifiedMintProof.credential !== decodedMint.credential ||
        Number.isNaN(expiresAtMs) ||
        Math.floor(expiresAtMs / 1_000) !== verifiedMintProof.exp
      ) {
        sendRelayTaggedError(res, 502, "RelayEnvironmentEndpointUnavailableError", {
          code: "environment_endpoint_unavailable",
          reason: "endpoint_response_invalid",
          endpointFailure: "invalid_response",
        });
        return;
      }

      sendJson(res, 200, {
        environmentId: link.environmentId,
        endpoint: {
          providerKind: link.providerKind,
          httpBaseUrl: allocation.httpBaseUrl,
          wsBaseUrl: allocation.wsBaseUrl,
        },
        credential: decodedMint.credential,
        expiresAt: decodedMint.expiresAt,
      });
      return;
    }

    if (pathname.startsWith("/v1/mobile/")) {
      const dpopPrincipal = await authenticateRelayDpopRequest(
        req,
        res,
        RelayMobileRegistrationScope,
        requestFullUrl,
      );
      if (!dpopPrincipal) return;

      if (method === "POST" && pathname === "/v1/mobile/devices") {
        const body = await readJsonBody(req);
        const deviceId = typeof body.deviceId === "string" ? body.deviceId.trim() : "";
        const label = typeof body.label === "string" ? body.label.trim() : "Mobile Device";
        const platform = body.platform === "android" ? "android" : "ios";
        if (deviceId) {
          await db.upsertMobileDevice({
            userId: dpopPrincipal.userId,
            deviceId,
            platform,
            label,
            pushJson: JSON.stringify(body.push ?? { kind: "none" }),
            notificationsJson: JSON.stringify(body.notifications ?? { enabled: false }),
            liveActivitiesJson: JSON.stringify(body.liveActivities ?? { enabled: false }),
            updatedAt: new Date().toISOString(),
          });
        }
        sendJson(res, 200, { ok: true });
        return;
      }
      if (method === "POST" && pathname === "/v1/mobile/live-activities") {
        sendJson(res, 200, { ok: true });
        return;
      }
      if (method === "GET" && pathname === "/v1/mobile/agent-activity") {
        sendJson(res, 200, { aggregate: null });
        return;
      }
      const mobileDeleteMatch = /^\/v1\/mobile\/devices\/([^/]+)$/u.exec(pathname);
      if (method === "DELETE" && mobileDeleteMatch?.[1]) {
        await db.deleteMobileDevice(dpopPrincipal.userId, decodeURIComponent(mobileDeleteMatch[1]));
        sendJson(res, 200, { ok: true });
        return;
      }
    }

    // 5. Relay Client Bearer Endpoints (/v1/environments, /v1/client/*, /v2/client/*)
    if (
      pathname === "/v1/environments" ||
      pathname.startsWith("/v1/client/") ||
      pathname.startsWith("/v2/client/")
    ) {
      const token = parseBearerToken(req.headers.authorization);
      const principal = await authenticateUserBearer(token);
      if (!principal) {
        sendRelayTaggedError(res, 401, "RelayAuthInvalidError", {
          code: "auth_invalid",
          reason: token ? "invalid_bearer" : "missing_bearer",
        });
        return;
      }

      if (method === "GET" && pathname === "/v1/environments") {
        const links = await db.listEnvironmentLinks(principal.user.id);
        sendJson(res, 200, {
          environments: links.map((item) => ({
            environmentId: item.environmentId,
            label: item.label,
            endpoint: {
              providerKind: item.providerKind,
              httpBaseUrl: item.httpBaseUrl,
              wsBaseUrl: item.wsBaseUrl,
            },
            linkedAt: item.linkedAt,
          })),
        });
        return;
      }

      if (
        method === "GET" &&
        (pathname === "/v1/client/devices" || pathname === "/v2/client/devices")
      ) {
        const mobileRows = await db.listMobileDevices(principal.user.id);
        const devices: Array<RelayClientDeviceRecord> = mobileRows.map((row) => ({
          deviceId: row.deviceId,
          platform: row.platform,
          label: row.label,
          iosMajorVersion: null,
          appVersion: null,
          notifications: JSON.parse(
            row.notificationsJson,
          ) as RelayClientDeviceRecord["notifications"],
          liveActivities: JSON.parse(
            row.liveActivitiesJson,
          ) as RelayClientDeviceRecord["liveActivities"],
          updatedAt: row.updatedAt,
        }));
        sendJson(res, 200, {
          devices:
            pathname === "/v1/client/devices"
              ? devices.filter((device) => device.platform === "ios")
              : devices,
        });
        return;
      }

      if (method === "POST" && pathname === "/v1/client/environment-link-challenges") {
        const body = await readJsonBody(req);
        const nowMillis = Date.now();
        const nowSec = Math.floor(nowMillis / 1_000);
        const expSec = nowSec + LINK_CHALLENGE_TTL_SECONDS;
        const challenge = await runSignedJwt({
          privateKey: authKeys.privateKeyPem,
          typ: SELFHOSTED_LINK_CHALLENGE_TYP,
          payload: {
            iss: issuer,
            aud: issuer,
            sub: principal.user.id,
            jti: NodeCrypto.randomUUID(),
            notificationsEnabled: Boolean(body.notificationsEnabled),
            liveActivitiesEnabled: Boolean(body.liveActivitiesEnabled),
            managedTunnelsEnabled: Boolean(body.managedTunnelsEnabled),
            iat: nowSec,
            exp: expSec,
          },
        });
        sendJson(res, 200, {
          challenge,
          expiresAt: new Date(expSec * 1_000).toISOString(),
        });
        return;
      }

      if (method === "POST" && pathname === "/v1/client/environment-links") {
        const body = await readJsonBody(req);
        const rawProof = typeof body.proof === "string" ? body.proof : "";
        const notificationsEnabled = Boolean(body.notificationsEnabled);
        const liveActivitiesEnabled = Boolean(body.liveActivitiesEnabled);
        const managedTunnelsEnabled = Boolean(body.managedTunnelsEnabled);

        const decodedOption = await Effect.runPromise(decodeRelayJwt(rawProof).pipe(Effect.option));
        if (decodedOption._tag === "None") {
          sendRelayTaggedError(res, 400, "RelayEnvironmentLinkProofInvalidError", {
            code: "environment_link_proof_invalid",
            reason: "invalid_signature_or_scope",
          });
          return;
        }
        let candidate: RelayEnvironmentLinkProofPayload;
        try {
          candidate = await Effect.runPromise(decodeLinkProofPayload(decodedOption.value));
        } catch {
          sendRelayTaggedError(res, 400, "RelayEnvironmentLinkProofInvalidError", {
            code: "environment_link_proof_invalid",
            reason: "invalid_signature_or_scope",
          });
          return;
        }

        const nowMillis = Date.now();
        const nowSec = Math.floor(nowMillis / 1_000);
        if (candidate.exp <= nowSec) {
          sendRelayTaggedError(res, 401, "RelayEnvironmentLinkProofExpiredError", {
            code: "environment_link_proof_expired",
          });
          return;
        }

        const verified = await runVerifyJwt(RelayEnvironmentLinkProofPayload, {
          publicKey: candidate.environmentPublicKey,
          token: rawProof,
          typ: RELAY_LINK_PROOF_TYP,
          issuer: `t3-env:${candidate.environmentId}`,
          audience: issuer,
        });
        if (!verified || verified.sub !== verified.environmentId) {
          sendRelayTaggedError(res, 400, "RelayEnvironmentLinkProofInvalidError", {
            code: "environment_link_proof_invalid",
            reason: "invalid_signature_or_scope",
          });
          return;
        }

        const scopes = new Set(verified.scopes);
        if (
          (managedTunnelsEnabled && !scopes.has("managed_tunnels")) ||
          ((notificationsEnabled || liveActivitiesEnabled) &&
            !scopes.has("agent_activity_notifications"))
        ) {
          sendRelayTaggedError(res, 400, "RelayEnvironmentLinkProofInvalidError", {
            code: "environment_link_proof_invalid",
            reason: "invalid_signature_or_scope",
          });
          return;
        }

        if (verified.descriptor.environmentId !== verified.environmentId) {
          sendRelayTaggedError(res, 400, "RelayEnvironmentLinkProofInvalidError", {
            code: "environment_link_proof_invalid",
            reason: "descriptor_mismatch",
          });
          return;
        }

        const verifiedChallenge = await runVerifyJwt(SelfHostedLinkChallengeClaims, {
          publicKey: authKeys.publicKeyPem,
          token: verified.challenge,
          typ: SELFHOSTED_LINK_CHALLENGE_TYP,
          issuer,
          audience: issuer,
        });
        if (
          !verifiedChallenge ||
          verifiedChallenge.sub !== principal.user.id ||
          verifiedChallenge.notificationsEnabled !== notificationsEnabled ||
          verifiedChallenge.liveActivitiesEnabled !== liveActivitiesEnabled ||
          verifiedChallenge.managedTunnelsEnabled !== managedTunnelsEnabled
        ) {
          sendRelayTaggedError(res, 400, "RelayEnvironmentLinkProofInvalidError", {
            code: "environment_link_proof_invalid",
            reason: "challenge_invalid",
          });
          return;
        }

        const proofConsumed = await db.consumeReplayNonce(
          `link-proof:${verified.environmentPublicKey}:${verified.jti}`,
          verified.exp * 1_000,
          nowMillis,
        );
        if (!proofConsumed) {
          sendRelayTaggedError(res, 400, "RelayEnvironmentLinkProofInvalidError", {
            code: "environment_link_proof_invalid",
            reason: "replayed_nonce",
          });
          return;
        }
        const challengeConsumed = await db.consumeReplayNonce(
          `link-challenge:${verifiedChallenge.jti}`,
          verifiedChallenge.exp * 1_000,
          nowMillis,
        );
        if (!challengeConsumed) {
          sendRelayTaggedError(res, 400, "RelayEnvironmentLinkProofInvalidError", {
            code: "environment_link_proof_invalid",
            reason: "challenge_invalid",
          });
          return;
        }

        if (managedTunnelsEnabled && !isLoopbackOrigin(verified.origin)) {
          sendRelayTaggedError(res, 400, "RelayEnvironmentLinkProofInvalidError", {
            code: "environment_link_proof_invalid",
            reason: "origin_not_allowed",
          });
          return;
        }

        const linked = await db.withUserTransaction(principal.user.id, async (tx) => {
          const existingLink = await tx.getEnvironmentLink(
            principal.user.id,
            verified.environmentId,
          );
          if (
            existingLink !== null &&
            existingLink.environmentPublicKey !== verified.environmentPublicKey
          ) {
            sendRelayTaggedError(res, 400, "RelayEnvironmentLinkProofInvalidError", {
              code: "environment_link_proof_invalid",
              reason: "environment_key_mismatch",
            });
            return;
          }

          if (managedTunnelsEnabled && existingLink === null) {
            const activeManagedCount = (await tx.listEnvironmentLinks(principal.user.id)).filter(
              (item) => item.managedTunnelsEnabled,
            ).length;
            if (activeManagedCount >= maxTunnelsPerUser) {
              sendRelayTaggedError(res, 403, "RelayEnvironmentLinkLimitExceededError", {
                code: "environment_link_limit_exceeded",
                maxTunnels: maxTunnelsPerUser,
              });
              return;
            }
          }

          let removedTunnelId: string | null = null;
          let endpoint = verified.endpoint;
          let endpointRuntime: {
            readonly providerKind: "t3_relay";
            readonly connectorToken: string;
            readonly tunnelId: string;
            readonly tunnelName: string;
          } | null = null;

          if (managedTunnelsEnabled) {
            const provisioned = await provisionTunnelForEnvironment(tx, {
              userId: principal.user.id,
              environmentId: verified.environmentId,
              localHttpHost: verified.origin.localHttpHost,
              localHttpPort: verified.origin.localHttpPort,
            });
            endpoint = {
              providerKind: "t3_relay",
              httpBaseUrl: provisioned.allocation.httpBaseUrl,
              wsBaseUrl: provisioned.allocation.wsBaseUrl,
            };
            endpointRuntime = {
              providerKind: "t3_relay",
              connectorToken: provisioned.connectorToken,
              tunnelId: provisioned.allocation.tunnelId,
              tunnelName: provisioned.allocation.tunnelName,
            };
          } else {
            removedTunnelId = await tx.deleteTunnelAllocation(
              principal.user.id,
              verified.environmentId,
            );
          }

          const nowIso = new Date(nowMillis).toISOString();
          await tx.upsertEnvironmentLink({
            userId: principal.user.id,
            environmentId: verified.environmentId,
            environmentPublicKey: verified.environmentPublicKey,
            label: verified.descriptor.label,
            httpBaseUrl: endpoint.httpBaseUrl,
            wsBaseUrl: endpoint.wsBaseUrl,
            providerKind: endpoint.providerKind,
            notificationsEnabled,
            liveActivitiesEnabled,
            managedTunnelsEnabled,
            linkedAt: existingLink?.linkedAt ?? nowIso,
            updatedAt: nowIso,
          });

          const environmentCredential = `t3sh_env_${NodeCrypto.randomBytes(32).toString("base64url")}`;
          await tx.createEnvironmentCredential({
            tokenHash: sha256Hex(environmentCredential),
            userId: principal.user.id,
            environmentId: verified.environmentId,
            environmentPublicKey: verified.environmentPublicKey,
            createdAt: nowIso,
          });

          return { endpoint, endpointRuntime, environmentCredential, removedTunnelId };
        });
        if (!linked) return;
        const { endpoint, endpointRuntime, environmentCredential, removedTunnelId } = linked;
        if (removedTunnelId) tunnelHub.disconnectTunnel(removedTunnelId);
        sendJson(res, 200, {
          ok: true,
          cloudUserId: principal.user.id,
          environmentId: verified.environmentId,
          endpoint,
          endpointRuntime,
          relayIssuer: issuer,
          environmentCredential,
          cloudMintPublicKey: cloudMintKeys.publicKeyPem,
        });
        return;
      }

      const releaseTunnelMatch = /^\/v1\/client\/environment-links\/([^/]+)\/tunnel$/u.exec(
        pathname,
      );
      if (method === "DELETE" && releaseTunnelMatch?.[1]) {
        const environmentId = decodeURIComponent(releaseTunnelMatch[1]);
        const releasedTunnelId = await db.withUserTransaction(principal.user.id, (tx) =>
          tx.markTunnelReleased(principal.user.id, environmentId, new Date().toISOString()),
        );
        if (releasedTunnelId) {
          tunnelHub.disconnectTunnel(releasedTunnelId);
        }
        sendJson(res, 200, { ok: true });
        return;
      }

      const unlinkMatch = /^\/v1\/client\/environment-links\/([^/]+)$/u.exec(pathname);
      if (method === "DELETE" && unlinkMatch?.[1]) {
        const environmentId = decodeURIComponent(unlinkMatch[1]);
        const nowIso = new Date().toISOString();
        const removedTunnelId = await db.withUserTransaction(principal.user.id, async (tx) => {
          await tx.deleteEnvironmentLink(principal.user.id, environmentId);
          await tx.revokeEnvironmentCredentials(principal.user.id, environmentId, nowIso);
          return tx.deleteTunnelAllocation(principal.user.id, environmentId);
        });
        if (removedTunnelId) {
          tunnelHub.disconnectTunnel(removedTunnelId);
        }
        sendJson(res, 200, { ok: true });
        return;
      }

      if (method === "GET" && pathname === "/v1/client/t3chat-link") {
        sendJson(res, 200, {
          available: false,
          link: null,
          maxTunnelsOverride: maxTunnelsPerUser,
        });
        return;
      }

      if (method === "POST" && pathname === "/v1/client/t3chat-link-requests") {
        sendJson(res, 200, { url: currentPublicUrl() });
        return;
      }

      if (method === "DELETE" && pathname === "/v1/client/t3chat-link") {
        sendJson(res, 200, { ok: true });
        return;
      }
    }

    // 6. Environment-Authenticated Server Endpoints (/v1/environments/:id/*)
    const envServerMatch = /^\/v1\/environments\/([^/]+)\/(.+)$/u.exec(pathname);
    if (envServerMatch?.[1] && envServerMatch[2]) {
      const environmentId = decodeURIComponent(envServerMatch[1]);
      const subRoute = envServerMatch[2];
      const rawToken = parseBearerToken(req.headers.authorization);
      const envAuth = rawToken
        ? await db.authenticateEnvironmentCredential(sha256Hex(rawToken))
        : null;
      if (!envAuth || envAuth.environmentId !== environmentId) {
        sendRelayTaggedError(res, 401, "RelayAuthInvalidError", {
          code: "auth_invalid",
          reason: "not_authorized",
        });
        return;
      }

      if (method === "POST" && subRoute === "tunnel/recovery") {
        const body = await readJsonBody(req);
        const rawProof = typeof body.proof === "string" ? body.proof : "";
        const tunnelId = typeof body.tunnelId === "string" ? body.tunnelId : "";
        const origin = isObjectRecord(body.origin) ? body.origin : null;
        const verified = await runVerifyJwt(RelayManagedEndpointRecoveryProofPayload, {
          publicKey: envAuth.environmentPublicKey,
          token: rawProof,
          typ: RELAY_MANAGED_TUNNEL_RECOVERY_TYP,
          issuer: `t3-env:${environmentId}`,
          audience: issuer,
        });
        if (
          !verified ||
          verified.action !== "register" ||
          verified.environmentId !== environmentId ||
          verified.cloudUserId !== envAuth.userId ||
          verified.tunnelId !== tunnelId ||
          !origin ||
          verified.origin.localHttpHost !== origin.localHttpHost ||
          verified.origin.localHttpPort !== origin.localHttpPort
        ) {
          sendRelayTaggedError(res, 401, "RelayAuthInvalidError", {
            code: "auth_invalid",
            reason: "not_authorized",
          });
          return;
        }
        const allocation = await db.getTunnelAllocation(envAuth.userId, environmentId);
        if (!allocation || allocation.releasedAt !== null || allocation.tunnelId !== tunnelId) {
          sendJson(res, 200, { status: "recovery_required" });
          return;
        }
        await db.setTunnelRecoveryEnabled(
          envAuth.userId,
          environmentId,
          tunnelId,
          new Date().toISOString(),
        );
        sendJson(res, 200, { status: "ready" });
        return;
      }

      if (method === "POST" && subRoute === "tunnel") {
        const body = await readJsonBody(req);
        const rawProof = typeof body.proof === "string" ? body.proof : "";
        const origin = isObjectRecord(body.origin) ? body.origin : null;
        const verified = await runVerifyJwt(RelayManagedEndpointRecoveryProofPayload, {
          publicKey: envAuth.environmentPublicKey,
          token: rawProof,
          typ: RELAY_MANAGED_TUNNEL_RECOVERY_TYP,
          issuer: `t3-env:${environmentId}`,
          audience: issuer,
        });
        if (
          !verified ||
          verified.action !== "recover" ||
          verified.environmentId !== environmentId ||
          verified.cloudUserId !== envAuth.userId ||
          !origin ||
          verified.origin.localHttpHost !== origin.localHttpHost ||
          verified.origin.localHttpPort !== origin.localHttpPort
        ) {
          sendRelayTaggedError(res, 401, "RelayAuthInvalidError", {
            code: "auth_invalid",
            reason: "not_authorized",
          });
          return;
        }
        const provisioned = await db.withUserTransaction(envAuth.userId, async (tx) => {
          if (!rawToken || !(await tx.authenticateEnvironmentCredential(sha256Hex(rawToken))))
            return null;
          const result = await provisionTunnelForEnvironment(tx, {
            userId: envAuth.userId,
            environmentId,
            localHttpHost: verified.origin.localHttpHost,
            localHttpPort: verified.origin.localHttpPort,
          });
          await tx.setTunnelRecoveryEnabled(
            envAuth.userId,
            environmentId,
            result.allocation.tunnelId,
            new Date().toISOString(),
          );
          return result;
        });
        if (!provisioned) {
          sendRelayTaggedError(res, 401, "RelayAuthInvalidError", {
            code: "auth_invalid",
            reason: "not_authorized",
          });
          return;
        }
        sendJson(res, 200, {
          endpoint: {
            providerKind: "t3_relay",
            httpBaseUrl: provisioned.allocation.httpBaseUrl,
            wsBaseUrl: provisioned.allocation.wsBaseUrl,
          },
          endpointRuntime: {
            providerKind: "t3_relay",
            connectorToken: provisioned.connectorToken,
            tunnelId: provisioned.allocation.tunnelId,
            tunnelName: provisioned.allocation.tunnelName,
          },
        });
        return;
      }

      if (method === "POST" && /^threads\/[^/]+\/agent-activity$/u.test(subRoute)) {
        sendJson(res, 200, { ok: true, deliveries: [] });
        return;
      }

      if (method === "POST" && subRoute === "link-preferences") {
        const body = await readJsonBody(req);
        sendJson(res, 200, {
          holdWebhooksWhileOffline: Boolean(body.holdWebhooksWhileOffline),
        });
        return;
      }

      if (method === "POST" && subRoute === "live-activity-preference") {
        sendJson(res, 200, { ok: true });
        return;
      }

      if (method === "POST" && subRoute === "hooks/wake") {
        sendJson(res, 200, { pending: false });
        return;
      }
    }

    sendJson(res, 404, { code: "not_found", message: "Not found." });
  };

  const httpServer = NodeHttp.createServer((req, res) => {
    void handleHttpRequest(req, res).catch((cause) => {
      if (!res.headersSent) {
        sendRelayTaggedError(res, 500, "RelayInternalError", {
          code: "internal_error",
          reason: "internal_error",
        });
      } else {
        res.destroy(cause instanceof Error ? cause : undefined);
      }
    });
  });

  httpServer.on(
    "upgrade",
    (req: NodeHttp.IncomingMessage, socket: NodeStream.Duplex, head: Buffer) => {
      const rawUrl = req.url ?? "/";
      if (rawUrl === "/v1/tunnel/connect" || rawUrl.startsWith("/v1/tunnel/connect?")) {
        const onError = () => socket.destroy();
        socket.once("error", onError);
        void tunnelHub
          .handleHostConnectUpgrade(req, socket, head)
          .catch(onError)
          .finally(() => socket.off("error", onError));
        return;
      }
      const tunnelMatch = matchTunnelRequest(req);
      if (tunnelMatch !== null) {
        tunnelHub.proxyWebSocketUpgrade({
          tunnelId: tunnelMatch.tunnelId,
          targetPath: tunnelMatch.targetPath,
          prefix: tunnelMatch.prefix,
          publicProtocol: tunnelMatch.publicProtocol,
          publicHost: tunnelMatch.publicHost,
          req,
          socket,
          head,
        });
        return;
      }
      socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
      socket.destroy();
    },
  );

  await new Promise<void>((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(requestedPort, host, () => {
      httpServer.off("error", reject);
      resolve();
    });
  });

  const address = httpServer.address() as NodeNet.AddressInfo;
  const boundPort = address.port;
  if (!resolvedPublicUrl) {
    const advertisedHost = host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;
    resolvedPublicUrl = `http://${advertisedHost}:${boundPort}`;
  }

  return {
    port: boundPort,
    publicUrl: resolvedPublicUrl,
    relayIssuer: currentRelayIssuer(),
    cloudMintPublicKey: cloudMintKeys.publicKeyPem,
    db,
    tunnelHub,
    close: async () => {
      tunnelHub.closeAll();
      await new Promise<void>((resolve) => {
        httpServer.close(() => resolve());
      });
      await db.close();
    },
  };
}
