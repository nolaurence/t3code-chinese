import {
  CloudAuthProvider,
  type ConnectionMode,
  ConnectionModeProvider,
  DEFAULT_LOCAL_CLOUD_AUTH_STATE,
  LocalModeAuthProvider,
  SelfHostedModeAuthProvider,
  useCloudAuth,
  useConnectionMode,
} from "@t3tools/auth-provider";
import { type CloudAccountSource, createCloudAccountService } from "@t3tools/client-runtime/relay";
import { type ComponentType, type ReactNode, useEffect, useRef, useState } from "react";

import { connectionModeStore } from "~/cloud/connectionMode";
import {
  activateManagedRelayAuthentication,
  cleanUpManagedRelayAccount,
  deactivateManagedRelayAuthentication,
} from "~/cloud/managedRelaySession";
import { resolveCloudPublicConfig } from "~/cloud/publicConfig";
import { isElectron } from "~/env";
import type { AppRouter } from "~/router";
import { SelfHostedAccountDialog } from "./SelfHostedAccountDialog";

export type OfficialManagedAuthShellComponent = ComponentType<{
  readonly publishableKey: string;
  readonly children: ReactNode;
}>;

interface NonClerkAccountSnapshot {
  readonly isLoaded: boolean;
  readonly accountId: string | null;
  readonly getToken: () => Promise<string | null>;
}

class NonClerkCloudAccountSource implements CloudAccountSource {
  private snapshot: NonClerkAccountSnapshot = {
    isLoaded: false,
    accountId: null,
    getToken: async () => null,
  };
  private readonly listeners = new Set<Parameters<CloudAccountSource["addListener"]>[0]>();

  update(next: NonClerkAccountSnapshot): void {
    const changed =
      this.snapshot.isLoaded !== next.isLoaded || this.snapshot.accountId !== next.accountId;
    this.snapshot = next;
    if (changed) {
      this.emit();
    }
  }

  readToken(): Promise<string | null> {
    return this.snapshot.getToken();
  }

  addListener(listener: Parameters<CloudAccountSource["addListener"]>[0]): () => void {
    this.listeners.add(listener);
    listener(this.toResources());
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(): void {
    const resources = this.toResources();
    for (const listener of this.listeners) {
      listener(resources);
    }
  }

  private toResources(): {
    readonly client: { readonly id: string };
    readonly user: { readonly id: string } | null | undefined;
  } {
    return {
      client: { id: "non_clerk_auth" },
      user: !this.snapshot.isLoaded
        ? undefined
        : this.snapshot.accountId !== null
          ? { id: this.snapshot.accountId }
          : null,
    };
  }
}

const nonClerkAccountService = createCloudAccountService<NonClerkCloudAccountSource>({
  deactivate: deactivateManagedRelayAuthentication,
  detach: deactivateManagedRelayAuthentication,
  cleanUp: cleanUpManagedRelayAccount,
  activate: ({ source, accountId }) =>
    activateManagedRelayAuthentication(accountId, () => source.readToken()),
});

function NonClerkManagedRelaySync() {
  const { isLoaded, accountId, getToken } = useCloudAuth();
  const [source] = useState(() => new NonClerkCloudAccountSource());

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- attaches the non-Clerk auth source to the managed relay account lifecycle service while mounted
  useEffect(() => nonClerkAccountService.attach(source), [source]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- forwards auth account transitions into the external CloudAccountSource
  useEffect(() => {
    source.update({
      isLoaded,
      accountId,
      getToken: () => getToken(),
    });
  }, [accountId, getToken, isLoaded, source]);

  return null;
}

function ActiveModeAuthShell({
  router,
  clerkPublishableKey,
  preloadedOfficialAuthShell,
  children,
}: {
  readonly router: AppRouter;
  readonly clerkPublishableKey: string | undefined;
  readonly preloadedOfficialAuthShell: OfficialManagedAuthShellComponent | null;
  readonly children: ReactNode;
}) {
  const { mode, selfHostedServerUrl, officialAvailable } = useConnectionMode();
  const [lazyOfficialShell, setLazyOfficialShell] =
    useState<OfficialManagedAuthShellComponent | null>(preloadedOfficialAuthShell);
  const previousModeRef = useRef<ConnectionMode>(mode);

  const canUseOfficialClerk = officialAvailable && Boolean(clerkPublishableKey);
  const OfficialShell = preloadedOfficialAuthShell ?? lazyOfficialShell;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears cached relay tokens and discovered routes whenever the user switches connection modes at runtime
  useEffect(() => {
    if (previousModeRef.current === mode) return;
    previousModeRef.current = mode;
    deactivateManagedRelayAuthentication();
    void cleanUpManagedRelayAccount().catch(() => undefined);
  }, [mode]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads the Clerk auth shell on demand only when official mode is active
  useEffect(() => {
    if (mode !== "official" || !canUseOfficialClerk || OfficialShell !== null) {
      return;
    }
    let cancelled = false;
    const loader = isElectron
      ? import("../clerk/ElectronManagedAuthShell")
      : import("../clerk/BrowserManagedAuthShell");
    void loader.then((module) => {
      if (!cancelled) {
        setLazyOfficialShell(() => module.default);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [OfficialShell, canUseOfficialClerk, mode]);

  const navigateToAccountSettings = () => {
    void router.navigate({
      to: "/settings/connections",
      hash: "account-remote-connection",
    });
  };

  if (mode === "official" && canUseOfficialClerk && clerkPublishableKey) {
    if (OfficialShell) {
      return <OfficialShell publishableKey={clerkPublishableKey}>{children}</OfficialShell>;
    }
    const loadingOfficialState = {
      ...DEFAULT_LOCAL_CLOUD_AUTH_STATE,
      mode: "official" as const,
      officialAvailable: true,
      isConfigured: true,
      isLoaded: false,
      relayUrl: resolveCloudPublicConfig().relayUrl,
    };
    return <CloudAuthProvider value={loadingOfficialState}>{children}</CloudAuthProvider>;
  }

  if (mode === "selfhosted") {
    return (
      <SelfHostedModeAuthProvider
        serverUrl={selfHostedServerUrl}
        officialAvailable={canUseOfficialClerk}
        onConfigureServer={navigateToAccountSettings}
      >
        <NonClerkManagedRelaySync />
        {children}
        <SelfHostedAccountDialog />
      </SelfHostedModeAuthProvider>
    );
  }

  return (
    <LocalModeAuthProvider
      officialAvailable={canUseOfficialClerk}
      onOpenSettings={navigateToAccountSettings}
    >
      <NonClerkManagedRelaySync />
      {children}
    </LocalModeAuthProvider>
  );
}

export function AppCloudAuthShell({
  router,
  clerkPublishableKey,
  preloadedOfficialAuthShell = null,
  children,
}: {
  readonly router: AppRouter;
  readonly clerkPublishableKey?: string | undefined;
  readonly preloadedOfficialAuthShell?: OfficialManagedAuthShellComponent | null;
  readonly children: ReactNode;
}) {
  return (
    <ConnectionModeProvider store={connectionModeStore}>
      <ActiveModeAuthShell
        router={router}
        clerkPublishableKey={clerkPublishableKey}
        preloadedOfficialAuthShell={preloadedOfficialAuthShell}
      >
        {children}
      </ActiveModeAuthShell>
    </ConnectionModeProvider>
  );
}
