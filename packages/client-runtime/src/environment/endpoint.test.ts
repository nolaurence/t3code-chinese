import { describe, expect, it } from "vite-plus/test";

import { deriveWsBaseUrl, environmentEndpointUrl, normalizeHttpBaseUrl } from "./endpoint.ts";

describe("advertised endpoint helpers", () => {
  it("normalizes HTTP and WebSocket base URLs", () => {
    expect(normalizeHttpBaseUrl("https://example.com/path?x=1#hash")).toBe("https://example.com/");
    expect(normalizeHttpBaseUrl("wss://example.com/socket")).toBe("https://example.com/");
    expect(deriveWsBaseUrl("https://example.com/api")).toBe("wss://example.com/");
    expect(deriveWsBaseUrl("http://127.0.0.1:3773")).toBe("ws://127.0.0.1:3773/");
    expect(normalizeHttpBaseUrl("https://relay.example.com/t/tun_abc123/extra")).toBe(
      "https://relay.example.com/t/tun_abc123/",
    );
    expect(deriveWsBaseUrl("https://relay.example.com/t/tun_abc123/")).toBe(
      "wss://relay.example.com/t/tun_abc123/",
    );
    expect(environmentEndpointUrl("https://relay.example.com/t/tun_abc123/", "/oauth/token")).toBe(
      "https://relay.example.com/t/tun_abc123/oauth/token",
    );
  });
});
