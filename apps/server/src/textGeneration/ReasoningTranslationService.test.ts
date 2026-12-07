import { DEFAULT_SERVER_SETTINGS, ProviderDriverKind, TurnItemId } from "@t3tools/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { describe, expect, vi } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ReasoningTranslationService from "./ReasoningTranslationService.ts";
import * as TextGeneration from "./TextGeneration.ts";

function makeTestLayer(
  generateReasoningTranslation: TextGeneration.TextGeneration["Service"]["generateReasoningTranslation"],
) {
  return ReasoningTranslationService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        ServerConfig.ServerConfig.layerTest("/tmp/workspace", "/tmp/base").pipe(
          Layer.provide(NodeServices.layer),
        ),
        Layer.mock(ServerSettings.ServerSettingsService)({
          getSettings: Effect.succeed(DEFAULT_SERVER_SETTINGS),
        }),
        Layer.mock(ProjectStore.ProjectStoreV2)({
          get: () => Effect.succeedNone,
        }),
        Layer.mock(TextGeneration.TextGeneration)({
          generateReasoningTranslation,
        }),
      ),
    ),
  );
}

describe("ReasoningTranslationService", () => {
  it.effect("translates supported Antigravity/Codex reasoning and caches repeated calls", () => {
    const mockGenerate = vi.fn(() => Effect.succeed({ text: "正在检查组件渲染逻辑。" }));
    return Effect.gen(function* () {
      const service = yield* ReasoningTranslationService.ReasoningTranslationService;
      const input = {
        turnItemId: TurnItemId.make("item-1"),
        text: "Inspecting the component rendering logic before making any edits.",
        targetLocale: "zh",
        providerDriver: ProviderDriverKind.make("antigravity"),
      };
      const first = yield* service.translate(input);
      const second = yield* service.translate(input);

      expect(first).toEqual({ translatedText: "正在检查组件渲染逻辑。", cached: false });
      expect(second).toEqual({ translatedText: "正在检查组件渲染逻辑。", cached: true });
      expect(mockGenerate).toHaveBeenCalledTimes(1);
    }).pipe(Effect.provide(makeTestLayer(mockGenerate)));
  });

  it.effect("skips providers outside Antigravity and Codex", () => {
    const mockGenerate = vi.fn(() => Effect.succeed({ text: "should not run" }));
    return Effect.gen(function* () {
      const service = yield* ReasoningTranslationService.ReasoningTranslationService;
      const result = yield* service.translate({
        turnItemId: TurnItemId.make("item-2"),
        text: "Reviewing repository requirements to synchronize remote commits.",
        targetLocale: "zh",
        providerDriver: ProviderDriverKind.make("claudeAgent"),
      });

      expect(result).toEqual({
        translatedText: "Reviewing repository requirements to synchronize remote commits.",
        cached: false,
      });
      expect(mockGenerate).not.toHaveBeenCalled();
    }).pipe(Effect.provide(makeTestLayer(mockGenerate)));
  });

  it.effect("skips text already matching the target language", () => {
    const mockGenerate = vi.fn(() => Effect.succeed({ text: "should not run" }));
    return Effect.gen(function* () {
      const service = yield* ReasoningTranslationService.ReasoningTranslationService;
      const text = "已经检查了组件结构，准备更新标题样式。";
      const result = yield* service.translate({
        turnItemId: TurnItemId.make("item-3"),
        text,
        targetLocale: "zh-CN",
        providerDriver: ProviderDriverKind.make("codex"),
      });

      expect(result).toEqual({ translatedText: text, cached: false });
      expect(mockGenerate).not.toHaveBeenCalled();
    }).pipe(Effect.provide(makeTestLayer(mockGenerate)));
  });
});
