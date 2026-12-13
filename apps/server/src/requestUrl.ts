import * as Option from "effect/Option";
import { HttpServerRequest } from "effect/http";

const VALID_FORWARDED_PREFIX = /^\/t\/[a-zA-Z0-9_-]+$/u;

/**
 * `HttpServerRequest.toURL` that honors `X-Forwarded-Proto: https` and `X-Forwarded-Host`.
 * Effect 4.1 stopped reading them, while TLS-terminating proxies and tunnels rely on them.
 */
export const requestUrl = (request: HttpServerRequest.HttpServerRequest): Option.Option<URL> => {
  const forwardedProto = request.headers["x-forwarded-proto"];
  const forwardedHost = request.headers["x-forwarded-host"];
  const needsHttps = forwardedProto === "https" && request.protocol !== "https";
  const hasForwardedHost =
    typeof forwardedHost === "string" &&
    forwardedHost.trim().length > 0 &&
    forwardedHost !== request.headers.host;

  const modified =
    needsHttps || hasForwardedHost
      ? request.modify({
          ...(needsHttps ? { protocol: "https" } : {}),
          ...(hasForwardedHost
            ? { headers: { ...request.headers, host: forwardedHost.trim() } }
            : {}),
        })
      : request;
  return HttpServerRequest.toURL(modified);
};

/**
 * Reconstructs the public URL the client signed (including path-prefixed `/t/<tunnelId>` tunnels)
 * for DPoP `htu` verification without altering internal router pathnames.
 */
export const externalRequestUrl = (
  request: HttpServerRequest.HttpServerRequest,
): Option.Option<URL> =>
  Option.map(requestUrl(request), (base) => {
    const rawPrefix = request.headers["x-forwarded-prefix"];
    if (typeof rawPrefix !== "string" || !VALID_FORWARDED_PREFIX.test(rawPrefix)) {
      return base;
    }
    const next = new URL(base.href);
    if (!next.pathname.startsWith(`${rawPrefix}/`) && next.pathname !== rawPrefix) {
      next.pathname = `${rawPrefix}${next.pathname.startsWith("/") ? next.pathname : `/${next.pathname}`}`;
    }
    return next;
  });
