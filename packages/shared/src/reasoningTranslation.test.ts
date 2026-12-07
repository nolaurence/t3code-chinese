import { describe, expect, it } from "vite-plus/test";

import {
  isReasoningTranslationSupportedDriver,
  normalizeTranslationLocale,
  reasoningNeedsTranslation,
  stripCodeAndIdentifiersForLanguageCheck,
  translationTargetLanguageLabel,
} from "./reasoningTranslation.ts";

describe("reasoningTranslation", () => {
  it("supports only Antigravity and Codex drivers for now", () => {
    expect(isReasoningTranslationSupportedDriver("antigravity")).toBe(true);
    expect(isReasoningTranslationSupportedDriver("codex")).toBe(true);
    expect(isReasoningTranslationSupportedDriver("claudeAgent")).toBe(false);
    expect(isReasoningTranslationSupportedDriver("cursor")).toBe(false);
    expect(isReasoningTranslationSupportedDriver(null)).toBe(false);
  });

  it("normalizes locales and resolves human-readable language labels", () => {
    expect(normalizeTranslationLocale("zh_cn")).toBe("zh-CN");
    expect(normalizeTranslationLocale("pt-br")).toBe("pt-BR");
    expect(translationTargetLanguageLabel("zh")).toBe("Simplified Chinese (zh-CN)");
    expect(translationTargetLanguageLabel("zh-TW")).toBe("Traditional Chinese (zh-TW)");
    expect(translationTargetLanguageLabel("ja")).toBe("Japanese (ja)");
  });

  it("strips code blocks, inline code, URLs, and identifiers before language detection", () => {
    const cleaned = stripCodeAndIdentifiersForLanguageCheck(
      "Inspecting `<TooltipProvider>` in apps/web/src/App.tsx with ResizeObserver and https://example.com/a/b\n```ts\nconst fooBar = 1;\n```",
    );
    expect(cleaned).not.toContain("TooltipProvider");
    expect(cleaned).not.toContain("apps/web/src/App.tsx");
    expect(cleaned).not.toContain("ResizeObserver");
    expect(cleaned).not.toContain("fooBar");
  });

  it("detects when English reasoning needs translation into Chinese", () => {
    const english =
      "Reviewing repository requirements to synchronize remote commits and update the home page heading styling.";
    expect(reasoningNeedsTranslation(english, "zh")).toBe(true);
    expect(reasoningNeedsTranslation(english, "zh-CN")).toBe(true);
    expect(reasoningNeedsTranslation(english, "en")).toBe(false);
  });

  it("does not re-translate Chinese reasoning mixed with English code identifiers", () => {
    const chineseWithCode =
      "检查 `apps/web/src/components/chat/TimelineWorkEntryRow.tsx` 中的 `<TooltipProvider>` 和 `ResizeObserver`，确认折叠逻辑是否符合预期。";
    expect(reasoningNeedsTranslation(chineseWithCode, "zh")).toBe(false);
    expect(reasoningNeedsTranslation(chineseWithCode, "en")).toBe(true);
  });

  it("skips very short or code-only reasoning traces", () => {
    expect(reasoningNeedsTranslation("`ResizeObserver`", "zh")).toBe(false);
    expect(reasoningNeedsTranslation("apps/web/src/App.tsx", "zh")).toBe(false);
    expect(reasoningNeedsTranslation("OK", "zh")).toBe(false);
  });
});
