import { useCloudAuth } from "@t3tools/auth-provider";

export function useT3ConnectAuthPrompt() {
  const { openSignIn } = useCloudAuth();
  return { openAuthPrompt: () => openSignIn() };
}
