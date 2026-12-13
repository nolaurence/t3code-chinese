import { describe, expect, it } from "vite-plus/test";

import {
  isSecureRelayUrl,
  isSelfHostedRelayUrl,
  normalizeSecureRelayUrl,
  normalizeSelfHostedRelayUrl,
} from "./relayUrl.ts";

describe("normalizeSecureRelayUrl", () => {
  it("normalizes secure relay origins", () => {
    expect(normalizeSecureRelayUrl(" https://relay.example.test/// ")).toBe(
      "https://relay.example.test",
    );
    expect(normalizeSecureRelayUrl("https://relay.example.test:8443/")).toBe(
      "https://relay.example.test:8443",
    );
  });

  it.each([
    "http://relay.example.test",
    "https://user:password@relay.example.test",
    "https://relay.example.test/path",
  ])("rejects unsafe relay URL %s", (value) => {
    expect(normalizeSecureRelayUrl(value)).toBeNull();
    expect(isSecureRelayUrl(value)).toBe(false);
  });
});

describe("normalizeSelfHostedRelayUrl", () => {
  it("accepts both https and http origins for self-hosted deployments", () => {
    expect(normalizeSelfHostedRelayUrl(" https://t3.example.com/// ")).toBe(
      "https://t3.example.com",
    );
    expect(normalizeSelfHostedRelayUrl("http://127.0.0.1:8788/")).toBe("http://127.0.0.1:8788");
    expect(isSelfHostedRelayUrl("http://192.168.1.50:8788")).toBe(true);
  });

  it.each([
    "ws://127.0.0.1:8788",
    "http://user:password@127.0.0.1:8788",
    "https://t3.example.com/subpath",
  ])("rejects invalid self-hosted relay URL %s", (value) => {
    expect(normalizeSelfHostedRelayUrl(value)).toBeNull();
    expect(isSelfHostedRelayUrl(value)).toBe(false);
  });
});
