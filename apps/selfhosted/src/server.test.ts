// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalFetchInEffect:off - end-to-end integration test uses Node HTTP, crypto, and WebSocket.
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";

import { afterEach, describe, expect, it } from "@effect/vitest";
import { DpopProof, ManagedRelay } from "@t3tools/client-runtime/relay";
import { EnvironmentId } from "@t3tools/contracts";
import {
  RelayEnvironmentConnectScope,
  RelayEnvironmentStatusScope,
  RelayWebClientId,
} from "@t3tools/contracts/relay";
import { createMemoryStorage, SelfHostedAuthClient } from "@t3tools/selfhosted-client";
import {
  decodeRelayJwt,
  RELAY_HEALTH_REQUEST_TYP,
  RELAY_HEALTH_RESPONSE_TYP,
  RELAY_LINK_PROOF_TYP,
  RELAY_MINT_REQUEST_TYP,
  RELAY_MINT_RESPONSE_TYP,
  signRelayJwt,
} from "@t3tools/shared/relayJwt";
import * as NodePlatformCrypto from "@effect/platform-node/NodeCrypto";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import { WebSocket, WebSocketServer } from "ws";

import {
  startT3RelayTunnelClient,
  type T3RelayTunnelClientHandle,
} from "../../server/src/cloud/T3RelayTunnelClient.ts";
import { type RunningSelfHostedServer, startSelfHostedServer } from "./server.ts";

function signEd25519JwtSync(input: {
  readonly privateKey: string;
  readonly typ: string;
  readonly payload: Readonly<Record<string, unknown>>;
}): string {
  const headerSegment = Buffer.from(
    JSON.stringify({ alg: "EdDSA", typ: input.typ }),
    "utf8",
  ).toString("base64url");
  const payloadSegment = Buffer.from(JSON.stringify(input.payload), "utf8").toString("base64url");
  const signingInput = `${headerSegment}.${payloadSegment}`;
  const signature = NodeCrypto.sign(null, Buffer.from(signingInput, "utf8"), input.privateKey);
  return `${signingInput}.${signature.toString("base64url")}`;
}

function verifyEd25519JwtSync(input: {
  readonly publicKey: string;
  readonly token: string;
  readonly typ: string;
  readonly issuer: string;
  readonly audience: string;
}): Record<string, unknown> {
  const parts = input.token.split(".");
  if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) {
    throw new Error("Malformed JWT");
  }
  const signingInput = `${parts[0]}.${parts[1]}`;
  const signature = Buffer.from(parts[2], "base64url");
  const valid = NodeCrypto.verify(
    null,
    Buffer.from(signingInput, "utf8"),
    input.publicKey,
    signature,
  );
  if (!valid) {
    throw new Error("Invalid JWT signature");
  }
  const header = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8")) as {
    readonly alg?: string;
    readonly typ?: string;
  };
  if (header.alg !== "EdDSA" || header.typ !== input.typ) {
    throw new Error(`Unexpected JWT header: ${JSON.stringify(header)}`);
  }
  const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")) as Record<
    string,
    unknown
  >;
  if (payload.iss !== input.issuer || payload.aud !== input.audience) {
    throw new Error("Unexpected JWT issuer or audience");
  }
  return payload;
}

const mysqlUrl = process.env.T3_SELFHOSTED_TEST_MYSQL_URL;

describe("apps/selfhosted end-to-end control plane and t3_relay tunnel", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) await fn();
    }
  });

  it.live(
    "completes register/login, environment linking, DPoP connect minting, and HTTP + WS tunneling",
    () =>
      Effect.gen(function* () {
        const relay: RunningSelfHostedServer = yield* Effect.promise(() =>
          startSelfHostedServer({
            host: "127.0.0.1",
            port: 0,
            ...(mysqlUrl ? { mysqlUrl } : { databasePath: ":memory:" }),
            serverName: "E2E Private Hub",
            allowRegistration: true,
          }),
        );
        cleanups.push(() => relay.close());

        const envKeys = NodeCrypto.generateKeyPairSync("ed25519", {
          publicKeyEncoding: { type: "spki", format: "pem" },
          privateKeyEncoding: { type: "pkcs8", format: "pem" },
        });
        const environmentId = EnvironmentId.make("env_selfhosted_e2e_1");
        const descriptor = {
          environmentId,
          label: "Windows Dev Workstation",
          platform: {
            os: "windows" as const,
            arch: "x64" as const,
          },
          serverVersion: "0.1.14-safe",
          orchestrationProtocolVersion: 2,
          capabilities: {
            repositoryIdentity: true,
          },
        };

        let installedCloudMintKey = "";
        let installedCloudUserId = "";

        const hostWss = new WebSocketServer({ noServer: true });
        hostWss.on("connection", (ws, req) => {
          ws.send(
            JSON.stringify({
              event: "welcome",
              path: req.url,
              forwardedPrefix: req.headers["x-forwarded-prefix"] ?? null,
            }),
          );
          ws.on("message", (data, isBinary) => {
            ws.send(
              isBinary
                ? data
                : `echo:${Buffer.isBuffer(data) ? data.toString("utf8") : String(data)}`,
            );
          });
        });

        const hostHttp = NodeHttp.createServer(async (req, res) => {
          const chunks: Array<Buffer> = [];
          for await (const chunk of req) {
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
          }
          const bodyText = Buffer.concat(chunks).toString("utf8");

          if (req.method === "GET" && req.url?.startsWith("/.well-known/t3/environment")) {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                ...descriptor,
                forwardedPrefix: req.headers["x-forwarded-prefix"] ?? null,
              }),
            );
            return;
          }

          if (req.method === "POST" && req.url === "/api/t3-connect/health") {
            const { proof } = JSON.parse(bodyText) as { proof: string };
            const verified = verifyEd25519JwtSync({
              publicKey: installedCloudMintKey,
              token: proof,
              typ: RELAY_HEALTH_REQUEST_TYP,
              issuer: relay.relayIssuer,
              audience: `t3-env:${environmentId}`,
            });
            expect(verified.sub).toBe(installedCloudUserId);
            const nowSec = typeof verified.iat === "number" ? verified.iat : 0;
            const checkedAt = new Date(nowSec * 1_000).toISOString();
            const responseProof = signEd25519JwtSync({
              privateKey: envKeys.privateKey,
              typ: RELAY_HEALTH_RESPONSE_TYP,
              payload: {
                iss: `t3-env:${environmentId}`,
                aud: relay.relayIssuer,
                sub: environmentId,
                jti: NodeCrypto.randomUUID(),
                iat: nowSec,
                exp: nowSec + 300,
                environmentId,
                requestNonce: String(verified.nonce ?? ""),
                status: "online",
                descriptor,
                checkedAt,
              },
            });
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                environmentId,
                status: "online",
                descriptor,
                checkedAt,
                proof: responseProof,
              }),
            );
            return;
          }

          if (req.method === "POST" && req.url === "/api/t3-connect/mint-credential") {
            const { proof } = JSON.parse(bodyText) as { proof: string };
            const verified = verifyEd25519JwtSync({
              publicKey: installedCloudMintKey,
              token: proof,
              typ: RELAY_MINT_REQUEST_TYP,
              issuer: relay.relayIssuer,
              audience: `t3-env:${environmentId}`,
            });
            const nowSec = typeof verified.iat === "number" ? verified.iat : 0;
            const expSec = nowSec + 300;
            const expiresAt = new Date(expSec * 1_000).toISOString();
            const thumbprint = String(verified.clientProofKeyThumbprint ?? "");
            const credential = `boot_${thumbprint}`;
            const responseProof = signEd25519JwtSync({
              privateKey: envKeys.privateKey,
              typ: RELAY_MINT_RESPONSE_TYP,
              payload: {
                iss: `t3-env:${environmentId}`,
                aud: relay.relayIssuer,
                sub: environmentId,
                jti: NodeCrypto.randomUUID(),
                iat: nowSec,
                exp: expSec,
                environmentId,
                clientProofKeyThumbprint: thumbprint,
                requestNonce: String(verified.nonce ?? ""),
                credential,
              },
            });
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                credential,
                expiresAt,
                proof: responseProof,
              }),
            );
            return;
          }

          res.writeHead(404);
          res.end();
        });

        hostHttp.on("upgrade", (req, socket, head) => {
          const url = new URL(req.url ?? "/", "http://127.0.0.1");
          if (url.searchParams.get("wsTicket") !== "valid-ticket") {
            socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
            socket.destroy();
            return;
          }
          hostWss.handleUpgrade(req, socket, head, (ws) => {
            hostWss.emit("connection", ws, req);
          });
        });

        yield* Effect.promise(
          () => new Promise<void>((resolve) => hostHttp.listen(0, "127.0.0.1", () => resolve())),
        );
        const hostPort = (hostHttp.address() as NodeNet.AddressInfo).port;
        cleanups.push(async () => {
          hostWss.close();
          await new Promise<void>((resolve) => hostHttp.close(() => resolve()));
        });

        // 1. Register & manage session through @t3tools/selfhosted-client
        const authClient = new SelfHostedAuthClient({
          initialServerUrl: relay.publicUrl,
          persistentStorage: createMemoryStorage(),
          volatileStorage: createMemoryStorage(),
        });
        const healthCheck = yield* Effect.promise(() => authClient.testConnection());
        expect(healthCheck.ok).toBe(true);
        expect(healthCheck.serverName).toBe("E2E Private Hub");

        const username = mysqlUrl ? "owner_" + NodeCrypto.randomBytes(6).toString("hex") : "owner";
        const registered = yield* Effect.promise(() =>
          authClient.register({
            email: username + "@example.com",
            username,
            password: "super-secret-password",
            deviceLabel: "Windows Desktop",
          }),
        );
        expect(registered.user.username).toBe(username);
        installedCloudUserId = registered.user.id;

        const devices = yield* Effect.promise(() => authClient.listDevices());
        expect(devices).toHaveLength(1);
        expect(devices[0]?.current).toBe(true);

        // 2. Drive @t3tools/client-runtime ManagedRelayClient directly against apps/selfhosted
        let ephemeralDpopKey: DpopProof.DpopProofKey | null = null;
        const relayClientLayer = ManagedRelay.layer({
          relayUrl: relay.publicUrl,
          clientId: RelayWebClientId,
          allowInsecureRelayUrl: true,
        }).pipe(
          Layer.provideMerge(
            DpopProof.layerSigner({
              keyStore: "indexed-db",
              loadOrCreateKey: Effect.promise(async (): Promise<DpopProof.DpopProofKey> => {
                if (!ephemeralDpopKey) {
                  const pair = await globalThis.crypto.subtle.generateKey(
                    { name: "ECDSA", namedCurve: "P-256" },
                    true,
                    ["sign", "verify"],
                  );
                  const exported = await globalThis.crypto.subtle.exportKey("jwk", pair.publicKey);
                  ephemeralDpopKey = {
                    publicJwk: {
                      kty: "EC",
                      crv: "P-256",
                      x: exported.x!,
                      y: exported.y!,
                    },
                    sign: (signingInput) =>
                      Effect.promise(async () => {
                        const sig = await globalThis.crypto.subtle.sign(
                          { name: "ECDSA", hash: "SHA-256" },
                          pair.privateKey,
                          new Uint8Array(signingInput),
                        );
                        return new Uint8Array(sig);
                      }),
                  };
                }
                return ephemeralDpopKey;
              }),
            }).pipe(Layer.provide(NodePlatformCrypto.layer)),
          ),
          Layer.provideMerge(FetchHttpClient.layer),
        );

        const clerkToken = (yield* Effect.promise(() => authClient.getValidAccessToken()))!;

        // 3. Create link challenge & link host environment with providerKind: "t3_relay"
        const challenge = yield* Effect.flatMap(ManagedRelay.ManagedRelayClient, (client) =>
          client.createEnvironmentLinkChallenge({
            clerkToken,
            payload: {
              notificationsEnabled: false,
              liveActivitiesEnabled: false,
              managedTunnelsEnabled: true,
            },
          }),
        ).pipe(Effect.provide(relayClientLayer));

        const challengeClaims = yield* decodeRelayJwt(challenge.challenge);
        const nowMillis = yield* Clock.currentTimeMillis;
        const iat =
          typeof challengeClaims.iat === "number"
            ? challengeClaims.iat
            : Math.floor(nowMillis / 1_000);
        const linkProof = yield* signRelayJwt({
          privateKey: envKeys.privateKey,
          typ: RELAY_LINK_PROOF_TYP,
          payload: {
            iss: `t3-env:${environmentId}`,
            aud: relay.relayIssuer,
            sub: environmentId,
            jti: NodeCrypto.randomUUID(),
            iat,
            exp: iat + 300,
            challenge: challenge.challenge,
            descriptor,
            environmentId,
            environmentPublicKey: envKeys.publicKey.trim(),
            endpoint: {
              providerKind: "t3_relay",
              httpBaseUrl: `http://127.0.0.1:${hostPort}`,
              wsBaseUrl: `ws://127.0.0.1:${hostPort}`,
            },
            origin: {
              localHttpHost: "127.0.0.1",
              localHttpPort: hostPort,
            },
            scopes: ["agent_activity_notifications", "managed_tunnels"],
          },
        }).pipe(Effect.provide(NodePlatformCrypto.layerSignature));

        const linked = yield* Effect.flatMap(ManagedRelay.ManagedRelayClient, (client) =>
          client.linkEnvironment({
            clerkToken,
            payload: {
              proof: linkProof,
              notificationsEnabled: false,
              liveActivitiesEnabled: false,
              managedTunnelsEnabled: true,
            },
          }),
        ).pipe(Effect.provide(relayClientLayer));

        expect(linked.ok).toBe(true);
        expect(linked.endpoint.providerKind).toBe("t3_relay");
        expect(linked.endpointRuntime?.providerKind).toBe("t3_relay");
        installedCloudMintKey = linked.cloudMintPublicKey;

        // Before host tunnel connects, status reports offline ("tunnel_down")
        const offlineStatus = yield* Effect.flatMap(ManagedRelay.ManagedRelayClient, (client) =>
          client.getEnvironmentStatus({
            clerkToken,
            scopes: [RelayEnvironmentStatusScope, RelayEnvironmentConnectScope],
            environmentId,
          }),
        ).pipe(Effect.provide(relayClientLayer));
        expect(offlineStatus.status).toBe("offline");
        expect(offlineStatus.endpointFailure).toBe("tunnel_down");

        // 4. Start host T3RelayTunnelClient and wait for tunnel connection
        let tunnelHandle: T3RelayTunnelClientHandle | null = null;
        yield* Effect.promise(
          () =>
            new Promise<void>((resolve, reject) => {
              const started = startT3RelayTunnelClient({
                config: linked.endpointRuntime!,
                origin: { localHttpHost: "127.0.0.1", localHttpPort: hostPort },
                onConnected: () => resolve(),
                onReadinessChanged: () => {},
                onRecoveryNeeded: () => {},
              });
              if ("error" in started) {
                reject(new Error(started.error));
                return;
              }
              tunnelHandle = started;
              cleanups.push(async () => started.stop());
            }),
        );
        expect(tunnelHandle!.isConnected()).toBe(true);

        // 5. Status is now "online" and connectEnvironment mints a DPoP-bound bootstrap credential!
        const onlineStatus = yield* Effect.flatMap(ManagedRelay.ManagedRelayClient, (client) =>
          client.getEnvironmentStatus({
            clerkToken,
            scopes: [RelayEnvironmentStatusScope, RelayEnvironmentConnectScope],
            environmentId,
          }),
        ).pipe(Effect.provide(relayClientLayer));
        expect(onlineStatus.status).toBe("online");
        expect(onlineStatus.descriptor?.label).toBe("Windows Dev Workstation");

        const connected = yield* Effect.flatMap(ManagedRelay.ManagedRelayClient, (client) =>
          client.connectEnvironment({
            clerkToken,
            scopes: [RelayEnvironmentConnectScope],
            environmentId,
          }),
        ).pipe(Effect.provide(relayClientLayer));
        expect(connected.credential.startsWith("boot_")).toBe(true);

        // 6. Client HTTP request through single-domain /t/<tunnelId> path prefix
        const descriptorRes = yield* Effect.promise(() =>
          fetch(
            `${connected.endpoint.httpBaseUrl.replace(/\/+$/u, "")}/.well-known/t3/environment`,
          ),
        );
        expect(descriptorRes.status).toBe(200);
        const descriptorJson = (yield* Effect.promise(() => descriptorRes.json())) as {
          environmentId: string;
          forwardedPrefix: string;
        };
        expect(descriptorJson.environmentId).toBe(environmentId);
        expect(descriptorJson.forwardedPrefix).toMatch(/^\/t\/tun_/u);

        // 7. Rejected WebSocket upgrade preserves HTTP 401 status
        const baseWsUrl = connected.endpoint.wsBaseUrl.replace(/\/+$/u, "");
        const rejectedStatus = yield* Effect.promise(
          () =>
            new Promise<number>((resolve, reject) => {
              const badWs = new WebSocket(`${baseWsUrl}/ws?wsTicket=bad`);
              badWs.on("unexpected-response", (_req, res) => {
                res.resume();
                resolve(res.statusCode ?? 0);
              });
              badWs.on("open", () => reject(new Error("Expected 401 rejection")));
            }),
        );
        expect(rejectedStatus).toBe(401);

        // 8. Authorized WebSocket upgrade streams bidirectional frames seamlessly
        const messages = yield* Effect.promise(
          () =>
            new Promise<Array<string>>((resolve, reject) => {
              const received: Array<string> = [];
              const goodWs = new WebSocket(`${baseWsUrl}/ws?wsTicket=valid-ticket`);
              goodWs.on("error", reject);
              goodWs.on("message", (raw) => {
                const text = Buffer.isBuffer(raw) ? raw.toString("utf8") : String(raw);
                received.push(text);
                if (received.length === 1) {
                  goodWs.send("ping-over-tunnel");
                } else if (received.length === 2) {
                  goodWs.close(1000, "done");
                  resolve(received);
                }
              });
            }),
        );
        expect(JSON.parse(messages[0]!)).toMatchObject({
          event: "welcome",
          path: "/ws?wsTicket=valid-ticket",
        });
        expect(messages[1]).toBe("echo:ping-over-tunnel");
      }),
  );
});
