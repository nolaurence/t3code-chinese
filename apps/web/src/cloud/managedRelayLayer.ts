import { DpopProof, ManagedRelay } from "@t3tools/client-runtime/relay";
import { RelayWebClientId } from "@t3tools/contracts/relay";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as Layer from "effect/Layer";
import * as SynchronizedRef from "effect/SynchronizedRef";

import { resolveActiveRelayConfig } from "./connectionMode";
import { loadOrCreateProofKey } from "./dpop";

const layerRelayDpopSigner = DpopProof.layerSigner({
  keyStore: "indexed-db",
  loadOrCreateKey: loadOrCreateProofKey(),
});

const makeDynamicManagedRelayClient = Effect.fn("ManagedRelayLayer.makeDynamic")(function* (
  fallbackRelayUrl: string,
) {
  const signer = yield* ManagedRelay.ManagedRelayDpopSigner;
  const httpClient = yield* HttpClient.HttpClient;
  const clientsRef = yield* SynchronizedRef.make<
    ReadonlyMap<string, ManagedRelay.ManagedRelayClient["Service"]>
  >(new Map());

  const currentConfig = () => {
    const active = resolveActiveRelayConfig();
    const relayUrl =
      active.relayUrl ?? (active.mode === "official" ? fallbackRelayUrl : "http://relay.invalid");
    return {
      relayUrl,
      allowInsecureRelayUrl: active.allowInsecureRelayUrl,
    };
  };

  const resolveClient = Effect.gen(function* () {
    const { relayUrl, allowInsecureRelayUrl } = currentConfig();
    const key = `${allowInsecureRelayUrl ? "selfhosted" : "official"}:${relayUrl}`;
    const existing = (yield* SynchronizedRef.get(clientsRef)).get(key);
    if (existing !== undefined) {
      return existing;
    }
    return yield* SynchronizedRef.modifyEffect(clientsRef, (current) =>
      Effect.gen(function* () {
        const cached = current.get(key);
        if (cached !== undefined) {
          return [cached, current] as const;
        }
        const created = yield* ManagedRelay.make({
          relayUrl,
          clientId: RelayWebClientId,
          allowInsecureRelayUrl,
        }).pipe(
          Effect.provideService(ManagedRelay.ManagedRelayDpopSigner, signer),
          Effect.provideService(HttpClient.HttpClient, httpClient),
        );
        const next = new Map(current);
        next.set(key, created);
        return [created, next] as const;
      }),
    );
  });

  const delegate =
    <Args extends ReadonlyArray<unknown>, A, E>(
      pick: (
        client: ManagedRelay.ManagedRelayClient["Service"],
      ) => (...args: Args) => Effect.Effect<A, E>,
    ) =>
    (...args: Args): Effect.Effect<A, E> =>
      Effect.flatMap(resolveClient, (client) => pick(client)(...args));

  return ManagedRelay.ManagedRelayClient.of({
    get relayUrl() {
      return currentConfig().relayUrl;
    },
    listEnvironments: delegate((client) => client.listEnvironments),
    listDevices: delegate((client) => client.listDevices),
    createEnvironmentLinkChallenge: delegate((client) => client.createEnvironmentLinkChallenge),
    linkEnvironment: delegate((client) => client.linkEnvironment),
    unlinkEnvironment: delegate((client) => client.unlinkEnvironment),
    getT3ChatLink: delegate((client) => client.getT3ChatLink),
    createT3ChatLinkRequest: delegate((client) => client.createT3ChatLinkRequest),
    unlinkT3Chat: delegate((client) => client.unlinkT3Chat),
    getEnvironmentStatus: delegate((client) => client.getEnvironmentStatus),
    connectEnvironment: delegate((client) => client.connectEnvironment),
    registerDevice: delegate((client) => client.registerDevice),
    unregisterDevice: delegate((client) => client.unregisterDevice),
    registerLiveActivity: delegate((client) => client.registerLiveActivity),
    getAgentActivitySnapshot: delegate((client) => client.getAgentActivitySnapshot),
    resetTokenCache: SynchronizedRef.modifyEffect(clientsRef, (current) =>
      Effect.forEach([...current.values()], (client) => client.resetTokenCache, {
        concurrency: "unbounded",
        discard: true,
      }).pipe(Effect.as([undefined, new Map()] as const)),
    ),
  });
});

export const layer = (fallbackRelayUrl: string) =>
  Layer.effect(
    ManagedRelay.ManagedRelayClient,
    makeDynamicManagedRelayClient(fallbackRelayUrl),
  ).pipe(Layer.provideMerge(layerRelayDpopSigner));
