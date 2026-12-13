import { ClerkProvider } from "@clerk/react";
import type { ReactNode } from "react";

import { clerkAppearance } from "./clerkAppearance";
import { OfficialClerkCloudAuthBridge } from "./OfficialClerkCloudAuthBridge";

/** Lazy-load Clerk so cloudless local and self-hosted modes never download it. */
export default function BrowserManagedAuthShell({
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
    >
      <OfficialClerkCloudAuthBridge>{children}</OfficialClerkCloudAuthBridge>
    </ClerkProvider>
  );
}
