// @effect-diagnostics nodeBuiltinImport:off globalFetch:off globalDate:off - standalone Node authentication adapter.
import * as NodeCrypto from "node:crypto";
import { importX509, jwtVerify } from "jose";
import { isDuplicateKey, type SelfHostedDatabase, sha256Hex } from "./db.ts";

export interface CasdoorConfig {
  readonly issuer: string;
  readonly application: string;
  readonly organization: string;
  readonly clientId: string;
  readonly clientSecret: string;
  readonly certificate: string;
}

export async function createCasdoorLogin(config: CasdoorConfig, db: SelfHostedDatabase) {
  const { issuer, application, organization, clientId, clientSecret } = config;
  const key = await importX509(config.certificate, "RS256");
  if (new URL(issuer).origin !== issuer) throw new Error("Expected Casdoor origin without a path");
  return async (identifier: string, password: string, relayOrigin: string) => {
    const verifier = NodeCrypto.randomBytes(48).toString("base64url");
    const nonce = NodeCrypto.randomBytes(24).toString("base64url");
    const redirectUri = relayOrigin + "/v1/auth/casdoor/callback";
    const query = new URLSearchParams({
      clientId,
      redirectUri,
      responseType: "code",
      scope: "openid profile email",
      state: NodeCrypto.randomBytes(24).toString("base64url"),
      nonce,
      code_challenge_method: "S256",
      code_challenge: NodeCrypto.createHash("sha256").update(verifier).digest("base64url"),
    });
    const signal = AbortSignal.timeout(8000);
    const login = await fetch(issuer + "/api/login?" + query.toString(), {
      method: "POST",
      redirect: "error",
      signal,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        application,
        organization,
        username: identifier,
        password,
        signinMethod: "Password",
        type: "code",
        autoSignin: false,
      }),
    });
    if (!login.ok) throw new Error("Casdoor login unavailable");
    const result = (await login.json()) as { status?: unknown; data?: unknown };
    if (result.status !== "ok" || typeof result.data !== "string" || !result.data) return null;
    const token = await fetch(issuer + "/api/login/oauth/access_token", {
      method: "POST",
      redirect: "error",
      signal,
      body: new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        grant_type: "authorization_code",
        code: result.data,
        code_verifier: verifier,
        redirect_uri: redirectUri,
      }),
    });
    if (!token.ok) throw new Error("Casdoor token exchange unavailable");
    const tokens = (await token.json()) as { id_token?: unknown };
    if (typeof tokens.id_token !== "string") return null;
    const { payload } = await jwtVerify(tokens.id_token, key, {
      issuer,
      audience: clientId,
      algorithms: ["RS256"],
      requiredClaims: ["exp", "iat", "sub"],
    });
    if (
      payload.nonce !== nonce ||
      payload.owner !== organization ||
      payload.isForbidden ||
      payload.isDeleted ||
      typeof payload.sub !== "string" ||
      !payload.sub ||
      typeof payload.name !== "string" ||
      !payload.name
    )
      return null;

    // Never join identities by email or username. A recycled name must not inherit another host's links.
    const id = "casdoor_" + sha256Hex(JSON.stringify([issuer, organization, payload.sub]));
    const existing = await db.findUserById(id);
    if (existing) return existing;
    try {
      return await db.createUser({
        id,
        username: payload.name,
        email:
          payload.email_verified === true && typeof payload.email === "string" && payload.email
            ? payload.email
            : id + "@casdoor.invalid",
        displayName:
          typeof payload.displayName === "string" && payload.displayName
            ? payload.displayName
            : payload.name,
        passwordHash: "!casdoor",
        createdAt: new Date().toISOString(),
      });
    } catch (error) {
      if (!isDuplicateKey(error)) throw error;
      return db.findUserById(id);
    }
  };
}
