import { createMemoryStorage } from "@t3tools/selfhosted-client";
import { describe, expect, it } from "vite-plus/test";

import { ConnectionModeStore, scopedSelfHostedAccountId } from "./index.ts";

describe("ConnectionModeStore", () => {
  it("defaults to official when official service is configured and persists mode switches", () => {
    const storage = createMemoryStorage();
    const store = new ConnectionModeStore({
      officialAvailable: true,
      storage,
    });

    expect(store.getSnapshot()).toEqual({
      mode: "official",
      selfHostedServerUrl: "",
    });

    store.update({
      mode: "selfhosted",
      selfHostedServerUrl: " https://t3.example.com/// ",
    });

    expect(store.getSnapshot()).toEqual({
      mode: "selfhosted",
      selfHostedServerUrl: "https://t3.example.com",
    });

    const reloaded = new ConnectionModeStore({
      officialAvailable: true,
      storage,
    });
    expect(reloaded.getSnapshot()).toEqual({
      mode: "selfhosted",
      selfHostedServerUrl: "https://t3.example.com",
    });
  });

  it("falls back to local mode when official Clerk config is absent", () => {
    const storage = createMemoryStorage();
    const store = new ConnectionModeStore({
      officialAvailable: false,
      storage,
    });

    expect(store.getSnapshot().mode).toBe("local");
    store.setMode("official");
    expect(store.getSnapshot().mode).toBe("local");

    store.setMode("selfhosted");
    expect(store.getSnapshot().mode).toBe("selfhosted");
  });

  it("scopes self-hosted account IDs by server origin and user ID", () => {
    expect(scopedSelfHostedAccountId("https://a.example.com", "usr_1")).not.toBe(
      scopedSelfHostedAccountId("https://b.example.com", "usr_1"),
    );
  });
});
