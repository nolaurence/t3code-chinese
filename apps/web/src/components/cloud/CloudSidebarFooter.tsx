import { useCloudAuth } from "@t3tools/auth-provider";
import { T } from "gt-react";
import { LogInIcon, ServerIcon, UserIcon } from "lucide-react";
import { lazy, Suspense } from "react";

import { SidebarMenu, SidebarMenuButton, SidebarMenuItem } from "../ui/sidebar";

const OfficialSidebarSignIn = lazy(() =>
  import("../clerk/T3ConnectSidebarSignIn").then((module) => ({
    default: module.T3ConnectSidebarSignIn,
  })),
);
const OfficialSidebarAvatar = lazy(() =>
  import("../clerk/T3ConnectSidebarSignIn").then((module) => ({
    default: module.T3ConnectSidebarAvatar,
  })),
);

export function CloudSidebarFooter() {
  const auth = useCloudAuth();

  if (auth.mode === "official") {
    return (
      <>
        <Suspense fallback={null}>
          <OfficialSidebarSignIn />
        </Suspense>
        <Suspense fallback={null}>
          <OfficialSidebarAvatar />
        </Suspense>
      </>
    );
  }

  if (auth.mode === "local") {
    return null;
  }

  if (!auth.isConfigured) {
    return (
      <SidebarMenu>
        <SidebarMenuItem>
          <SidebarMenuButton onClick={() => auth.openSignIn()}>
            <ServerIcon />
            <span>
              <T>Configure server</T>
            </span>
          </SidebarMenuButton>
        </SidebarMenuItem>
      </SidebarMenu>
    );
  }

  if (!auth.isLoaded) {
    return null;
  }

  if (!auth.isSignedIn) {
    return (
      <SidebarMenu>
        <SidebarMenuItem>
          <SidebarMenuButton onClick={() => auth.openSignIn()}>
            <LogInIcon />
            <span>
              <T>Sign in to server</T>
            </span>
          </SidebarMenuButton>
        </SidebarMenuItem>
      </SidebarMenu>
    );
  }

  const label = auth.user?.displayName ?? auth.user?.username ?? auth.user?.email ?? "T3 Connect";

  return (
    <SidebarMenu>
      <SidebarMenuItem>
        <SidebarMenuButton onClick={() => auth.openUserProfile("account")}>
          <UserIcon />
          <span className="truncate">{label}</span>
        </SidebarMenuButton>
      </SidebarMenuItem>
    </SidebarMenu>
  );
}
