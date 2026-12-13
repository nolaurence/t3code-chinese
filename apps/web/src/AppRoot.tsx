import { RouterProvider } from "@tanstack/react-router";

import { ElectronBrowserHost } from "./browser/ElectronBrowserHost";
import {
  AppCloudAuthShell,
  type OfficialManagedAuthShellComponent,
} from "./components/cloud/AppCloudAuthShell";
import { QuitHoldOverlay } from "./components/QuitHoldOverlay";
import { I18nProvider } from "./i18n/I18nProvider";
import { AppAtomRegistryProvider } from "./rpc/atomRegistry";
import type { AppRouter } from "./router";

const defaultClerkPublishableKey = import.meta.env.VITE_CLERK_PUBLISHABLE_KEY as string | undefined;

// Keep webviews outside the router but inside its atom registry so route changes preserve them.
export function AppRoot({
  router,
  clerkPublishableKey = defaultClerkPublishableKey,
  preloadedOfficialAuthShell = null,
}: {
  readonly router: AppRouter;
  readonly clerkPublishableKey?: string | undefined;
  readonly preloadedOfficialAuthShell?: OfficialManagedAuthShellComponent | null;
}) {
  return (
    <I18nProvider>
      <AppAtomRegistryProvider>
        <AppCloudAuthShell
          router={router}
          clerkPublishableKey={clerkPublishableKey}
          preloadedOfficialAuthShell={preloadedOfficialAuthShell}
        >
          <RouterProvider router={router} />
        </AppCloudAuthShell>
        <ElectronBrowserHost />
        <QuitHoldOverlay />
      </AppAtomRegistryProvider>
    </I18nProvider>
  );
}
