import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  TurnItemId,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  buildReasoningTranslationKey,
  createReasoningTranslationStore,
  resolveReasoningProviderDriver,
} from "./reasoningTranslation.ts";

describe("createReasoningTranslationStore", () => {
  it("translates eligible reasoning once, notifies subscribers, and toggles original", async () => {
    const invoke = vi.fn(async () => ({
      translatedText: "正在检查首页标题布局。",
      cached: false,
    }));
    const store = createReasoningTranslationStore(invoke);
    const environmentId = EnvironmentId.make("env-1");
    const turnItemId = TurnItemId.make("item-1");
    const text = "Inspecting the home page heading layout before editing.";
    const key = buildReasoningTranslationKey(environmentId, turnItemId, "zh", text);
    const listener = vi.fn();
    const unsubscribe = store.subscribe(key, listener);

    store.requestTranslation({
      environmentId,
      turnItemId,
      text,
      targetLocale: "zh",
      providerDriver: ProviderDriverKind.make("antigravity"),
    });
    // Duplicate requests while in-flight are ignored.
    store.requestTranslation({
      environmentId,
      turnItemId,
      text,
      targetLocale: "zh",
      providerDriver: ProviderDriverKind.make("antigravity"),
    });

    expect(store.getEntry(key)?.status).toBe("translating");
    expect(invoke).toHaveBeenCalledTimes(1);

    await vi.waitFor(() => {
      expect(store.getEntry(key)?.status).toBe("translated");
    });

    expect(store.getEntry(key)?.translatedText).toBe("正在检查首页标题布局。");
    expect(store.getEntry(key)?.showOriginal).toBe(false);

    store.toggleShowOriginal(key);
    expect(store.getEntry(key)?.showOriginal).toBe(true);
    expect(listener).toHaveBeenCalledTimes(3);
    unsubscribe();
  });

  it("ignores unsupported providers and already-matching language", () => {
    const invoke = vi.fn(async () => ({ translatedText: "unused", cached: false }));
    const store = createReasoningTranslationStore(invoke);
    const environmentId = EnvironmentId.make("env-1");

    store.requestTranslation({
      environmentId,
      turnItemId: TurnItemId.make("item-2"),
      text: "Inspecting the home page heading layout before editing.",
      targetLocale: "zh",
      providerDriver: ProviderDriverKind.make("claudeAgent"),
    });
    store.requestTranslation({
      environmentId,
      turnItemId: TurnItemId.make("item-3"),
      text: "正在检查首页标题布局，准备开始修改。",
      targetLocale: "zh",
      providerDriver: ProviderDriverKind.make("codex"),
    });

    expect(invoke).not.toHaveBeenCalled();
  });

  it("resolves provider driver from run instanceId via provider snapshots", () => {
    const runId = RunId.make("run-1");
    const driver = resolveReasoningProviderDriver(
      runId,
      [{ id: runId, providerInstanceId: ProviderInstanceId.make("codex-work") }],
      [
        {
          instanceId: ProviderInstanceId.make("codex-work"),
          driver: ProviderDriverKind.make("codex"),
        },
      ],
    );
    expect(driver).toBe("codex");
  });
});
