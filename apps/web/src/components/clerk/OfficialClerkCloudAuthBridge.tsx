import { useAuth, useClerk, useUser } from "@clerk/react";
import { CloudAuthProvider, type CloudAuthState } from "@t3tools/auth-provider";
import { useMessages } from "gt-react";
import { type ReactNode, useState } from "react";
import { createPortal } from "react-dom";

import { ManagedRelayAuthProvider } from "../../cloud/managedAuth";
import { hasCloudPublicConfig, resolveCloudPublicConfig } from "../../cloud/publicConfig";
import { isElectron } from "../../env";
import { resolveClerkSignInProps } from "./authRedirect";
import { retryClerkLoad } from "./clerkLoadFailure";
import { T3_CONNECT_ACCOUNT_PAGES, type T3ConnectAccountPageUrl } from "./T3ConnectAccountPages";

type PortalTargets = Readonly<Record<string, HTMLDivElement | undefined>>;

function isAccountPageUrl(value: string | undefined): value is T3ConnectAccountPageUrl {
  return value === "mobile-clients" || value === "t3-connect" || value === "t3-chat";
}

function useClerkCustomUserProfilePages(): {
  readonly open: ((page?: T3ConnectAccountPageUrl) => void) | null;
  readonly portals: ReactNode;
} {
  const clerk = useClerk();
  const { isSignedIn } = useAuth();
  const m = useMessages();
  const [targets, setTargets] = useState<PortalTargets>({});

  const open = (page: T3ConnectAccountPageUrl = "t3-connect") => {
    const setTarget = (key: string, element: HTMLDivElement | undefined) =>
      setTargets((current) => ({ ...current, [key]: element }));
    clerk.openUserProfile({
      __experimental_startPath: `/${page}`,
      customPages: T3_CONNECT_ACCOUNT_PAGES.map((accountPage) => ({
        label: m(accountPage.label),
        url: accountPage.url,
        mount: (element: HTMLDivElement) => setTarget(`content:${accountPage.url}`, element),
        unmount: () => setTarget(`content:${accountPage.url}`, undefined),
        mountIcon: (element: HTMLDivElement) => setTarget(`icon:${accountPage.url}`, element),
        unmountIcon: () => setTarget(`icon:${accountPage.url}`, undefined),
      })),
    });
  };

  const portals = T3_CONNECT_ACCOUNT_PAGES.flatMap((accountPage) => {
    const content = targets[`content:${accountPage.url}`];
    const icon = targets[`icon:${accountPage.url}`];
    return [
      content ? createPortal(accountPage.content, content, `content:${accountPage.url}`) : null,
      icon ? createPortal(accountPage.icon, icon, `icon:${accountPage.url}`) : null,
    ];
  });

  return { open: isSignedIn ? open : null, portals };
}

export function OfficialClerkCloudAuthBridge({ children }: { readonly children: ReactNode }) {
  const clerk = useClerk();
  const { isLoaded, isSignedIn, userId, getToken } = useAuth({ treatPendingAsSignedOut: false });
  const { user } = useUser();
  const accountPage = useClerkCustomUserProfilePages();
  const publicConfig = resolveCloudPublicConfig();
  const officialAvailable = hasCloudPublicConfig();

  const openSignIn = (options?: { readonly redirectUrl?: string }) => {
    if (clerk.status === "error") {
      retryClerkLoad();
      return;
    }
    clerk.openSignIn(
      resolveClerkSignInProps(options?.redirectUrl ?? window.location.href, isElectron),
    );
  };

  const openUserProfile = (page?: string) => {
    if (accountPage.open) {
      accountPage.open(isAccountPageUrl(page) ? page : "t3-connect");
    }
  };

  const state: CloudAuthState = {
    mode: "official",
    officialAvailable,
    isConfigured: officialAvailable,
    isLoaded: Boolean(isLoaded),
    loadFailed: clerk.status === "error",
    isSignedIn: Boolean(isSignedIn),
    userId: userId ?? null,
    accountId: isSignedIn && userId ? userId : null,
    user:
      isSignedIn && user
        ? {
            id: user.id,
            email: user.primaryEmailAddress?.emailAddress ?? null,
            username: user.username ?? null,
            displayName:
              user.fullName ?? user.username ?? user.primaryEmailAddress?.emailAddress ?? null,
            imageUrl: user.imageUrl ?? null,
          }
        : null,
    relayUrl: officialAvailable ? publicConfig.relayUrl : null,
    allowInsecureRelayUrl: false,
    endpointProviderKind: "cloudflare_tunnel",
    getToken: async (options) =>
      await getToken({
        ...(options?.template ? { template: options.template } : {}),
        ...(options?.skipCache ? { skipCache: options.skipCache } : {}),
      }),
    openSignIn,
    openUserProfile,
    signOut: async () => {
      await clerk.signOut();
    },
  };

  return (
    <ManagedRelayAuthProvider>
      <CloudAuthProvider value={state}>
        {children}
        {accountPage.portals}
      </CloudAuthProvider>
    </ManagedRelayAuthProvider>
  );
}
