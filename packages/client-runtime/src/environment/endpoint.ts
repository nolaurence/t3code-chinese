import { extractTunnelPathPrefix } from "@t3tools/shared/advertisedEndpoint";

export * from "@t3tools/shared/advertisedEndpoint";

export const environmentEndpointUrl = (httpBaseUrl: string, pathname: string): string => {
  const url = new URL(httpBaseUrl);
  const tunnelPrefix = extractTunnelPathPrefix(url.pathname);
  const nextPath = pathname.startsWith("/") ? pathname : `/${pathname}`;
  url.pathname = `${tunnelPrefix}${nextPath}`;
  url.search = "";
  url.hash = "";
  return url.toString();
};
