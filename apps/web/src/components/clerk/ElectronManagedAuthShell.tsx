import { passkeys } from "@clerk/electron/passkeys";
import { ClerkProvider } from "@clerk/electron/react";
import type { ReactNode } from "react";

import { clerkAppearance } from "./clerkAppearance";
import { OfficialClerkCloudAuthBridge } from "./OfficialClerkCloudAuthBridge";

/** Load only lazily inside desktop; clerk-js is statically bundled and would otherwise enter every
 * client's startup graph. */
export default function ElectronManagedAuthShell({
  publishableKey,
  children,
}: {
  readonly publishableKey: string;
  readonly children: ReactNode;
}) {
  return (
    <ClerkProvider
      telemetry={{ disabled: true }}
      appearance={clerkAppearance}
      publishableKey={publishableKey}
      passkeys={passkeys}
    >
      <OfficialClerkCloudAuthBridge>{children}</OfficialClerkCloudAuthBridge>
    </ClerkProvider>
  );
}
