function normalizeRelayOrigin(value: string, allowHttp: boolean): string | null {
  try {
    const url = new URL(value.trim());
    const validProtocol = url.protocol === "https:" || (allowHttp && url.protocol === "http:");
    if (
      !validProtocol ||
      url.username.length > 0 ||
      url.password.length > 0 ||
      url.search.length > 0 ||
      url.hash.length > 0 ||
      !/^\/+$/u.test(url.pathname)
    ) {
      return null;
    }
    return url.origin;
  } catch {
    return null;
  }
}

export function normalizeSecureRelayUrl(value: string): string | null {
  return normalizeRelayOrigin(value, false);
}

export function isSecureRelayUrl(value: string): boolean {
  return normalizeSecureRelayUrl(value) !== null;
}

export function normalizeSelfHostedRelayUrl(value: string): string | null {
  return normalizeRelayOrigin(value, true);
}

export function isSelfHostedRelayUrl(value: string): boolean {
  return normalizeSelfHostedRelayUrl(value) !== null;
}
