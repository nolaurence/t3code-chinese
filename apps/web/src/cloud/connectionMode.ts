import {
  type ConnectionMode,
  ConnectionModeStore,
  type ManagedEndpointProviderSelection,
  useCloudAuth,
} from "@t3tools/auth-provider";
import { normalizeSelfHostedServerUrl } from "@t3tools/selfhosted-client";

import { hasCloudPublicConfig, resolveCloudPublicConfig, trimNonEmpty } from "./publicConfig";

export const connectionModeStore = new ConnectionModeStore({
  officialAvailable: () => hasCloudPublicConfig(),
  defaultSelfHostedServerUrl:
    trimNonEmpty(import.meta.env.VITE_T3CODE_SELFHOSTED_URL as string | undefined) ?? "",
});

export interface ActiveRelayConfiguration {
  readonly mode: ConnectionMode;
  readonly relayUrl: string | null;
  readonly allowInsecureRelayUrl: boolean;
  readonly endpointProviderKind: ManagedEndpointProviderSelection;
}

export function resolveActiveRelayConfig(): ActiveRelayConfiguration {
  const { mode, selfHostedServerUrl } = connectionModeStore.getSnapshot();
  if (mode === "selfhosted") {
    return {
      mode: "selfhosted",
      relayUrl: normalizeSelfHostedServerUrl(selfHostedServerUrl),
      allowInsecureRelayUrl: true,
      endpointProviderKind: "t3_relay",
    };
  }
  if (mode === "local" && connectionModeStore.hasExplicitModeSelection) {
    return {
      mode: "local",
      relayUrl: null,
      allowInsecureRelayUrl: false,
      endpointProviderKind: "cloudflare_tunnel",
    };
  }
  const publicRelayUrl = resolveCloudPublicConfig().relayUrl;
  if (mode === "official" || publicRelayUrl !== null) {
    return {
      mode: "official",
      relayUrl: publicRelayUrl,
      allowInsecureRelayUrl: false,
      endpointProviderKind: "cloudflare_tunnel",
    };
  }
  return {
    mode: "local",
    relayUrl: null,
    allowInsecureRelayUrl: false,
    endpointProviderKind: "cloudflare_tunnel",
  };
}

export function hasActiveCloudRelay(): boolean {
  return resolveActiveRelayConfig().relayUrl !== null;
}

export function useIsCloudRelayConfigured(): boolean {
  return useCloudAuth().isConfigured;
}
