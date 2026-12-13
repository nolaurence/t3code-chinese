import { createFileRoute, redirect } from "@tanstack/react-router";

import { hasActiveCloudRelay } from "../cloud/connectionMode";
import { ApproveAgentSurface } from "../components/auth/ApproveAgentSurface";
import { isHostedStaticApp } from "../hostedPairing";

export const Route = createFileRoute("/approve-agent")({
  beforeLoad: () => {
    if (!isHostedStaticApp() || !hasActiveCloudRelay()) {
      throw redirect({ to: "/", replace: true });
    }
  },
  component: ApproveAgentSurface,
});
