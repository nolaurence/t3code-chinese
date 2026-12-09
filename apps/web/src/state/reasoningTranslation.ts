import { useAtomValue } from "@effect/atom-react";
import {
  buildReasoningTranslationKey,
  createReasoningTranslationStore,
  resolveReasoningProviderDriver,
  type ReasoningRunProviderLookup,
  type ReasoningTranslationEntry,
} from "@t3tools/client-runtime/state/reasoning-translation";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  TurnItemId,
  type EnvironmentId,
  type ProjectId,
  type RunId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { isReasoningTranslationSupportedDriver } from "@t3tools/shared/reasoningTranslation";
import { useLocale } from "gt-react";
import { useEffect, useRef, useSyncExternalStore } from "react";

import { useClientSettings } from "../hooks/useSettings";
import { appAtomRegistry } from "../rpc/atomRegistry";
import type { TimelineEntry, WorkLogEntry } from "../session-logic";
import { useThreadShell } from "./entities";
import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "./server";

const reasoningTranslationStore = createReasoningTranslationStore(async (environmentId, input) => {
  const result = await runAtomCommand(
    appAtomRegistry,
    serverEnvironment.translateReasoning,
    { environmentId, input },
    { reportFailure: false },
  );
  if (result._tag === "Success") {
    return result.value;
  }
  throw new Error("Reasoning translation failed.");
});

function resolveReasoningTurnItemId(entry: WorkLogEntry): TurnItemId {
  if (entry.projectedItem?.item.type === "reasoning") {
    return entry.projectedItem.item.id;
  }
  return TurnItemId.make(entry.id);
}

function isReasoningEntryStreaming(entry: WorkLogEntry): boolean {
  if (entry.projectedItem?.item.type === "reasoning") {
    return entry.projectedItem.item.streaming || entry.toolLifecycleStatus === "inProgress";
  }
  return entry.toolLifecycleStatus === "inProgress";
}

function reasoningEntryText(entry: WorkLogEntry): string {
  if (entry.projectedItem?.item.type === "reasoning") {
    return entry.projectedItem.item.text;
  }
  return entry.detail ?? "";
}

const NOOP_SUBSCRIBE = () => () => {};
const EMPTY_ENTRY = () => undefined;

export interface ReasoningDisplayTranslation {
  readonly text: string;
  readonly isTranslating: boolean;
  readonly hasTranslation: boolean;
  readonly showingOriginal: boolean;
  readonly toggleShowOriginal: () => void;
}

export function useReasoningEntryTranslation(
  environmentId: EnvironmentId,
  entry: WorkLogEntry | null,
  sourceTextOverride?: string,
): ReasoningDisplayTranslation {
  const locale = useLocale();
  const enabled = useClientSettings((settings) => settings.translateAssistantReasoning);
  const isReasoning = entry?.itemType === "reasoning";
  const sourceText = isReasoning && entry ? (sourceTextOverride ?? reasoningEntryText(entry)) : "";
  const turnItemId = isReasoning && entry ? resolveReasoningTurnItemId(entry) : null;
  const key =
    enabled && isReasoning && turnItemId && sourceText
      ? buildReasoningTranslationKey(environmentId, turnItemId, locale, sourceText)
      : null;

  const translation: ReasoningTranslationEntry | undefined = useSyncExternalStore(
    key ? (listener) => reasoningTranslationStore.subscribe(key, listener) : NOOP_SUBSCRIBE,
    key ? () => reasoningTranslationStore.getEntry(key) : EMPTY_ENTRY,
    EMPTY_ENTRY,
  );

  const translatedText = translation?.translatedText;
  const hasTranslation =
    enabled &&
    translation?.status === "translated" &&
    typeof translatedText === "string" &&
    translatedText.trim().length > 0 &&
    translatedText.trim() !== sourceText.trim();
  const showingOriginal = Boolean(translation?.showOriginal);
  const displayText =
    hasTranslation && !showingOriginal && translatedText ? translatedText : sourceText;

  return {
    text: displayText,
    isTranslating: enabled && translation?.status === "translating",
    hasTranslation,
    showingOriginal,
    toggleShowOriginal: () => {
      if (key) {
        reasoningTranslationStore.toggleShowOriginal(key);
      }
    },
  };
}

interface ReasoningStreamTrackingState {
  threadKey: string;
  initialized: boolean;
  streamingIds: Set<string>;
  seenIds: Set<string>;
}

/** Watches completed reasoning items in the active thread and dispatches translations without re-rendering the timeline. */
export function ReasoningTranslationObserver({
  environmentId,
  routeThreadKey,
  threadRef,
  timelineEntries,
  runs,
  latestRunId,
  canOperateThread,
}: {
  readonly environmentId: EnvironmentId;
  readonly routeThreadKey: string;
  readonly threadRef: ScopedThreadRef | null;
  readonly timelineEntries: ReadonlyArray<TimelineEntry>;
  readonly runs: ReadonlyArray<ReasoningRunProviderLookup>;
  readonly latestRunId: RunId | null;
  readonly canOperateThread: boolean;
}) {
  const enabled = useClientSettings((settings) => settings.translateAssistantReasoning);
  const locale = useLocale();
  const threadShell = useThreadShell(threadRef);
  const projectId: ProjectId | null = threadShell?.projectId ?? null;
  const providers =
    useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? EMPTY_SERVER_PROVIDERS;
  const trackingRef = useRef<ReasoningStreamTrackingState>({
    threadKey: routeThreadKey,
    initialized: false,
    streamingIds: new Set(),
    seenIds: new Set(),
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- dispatches translation RPC requests to an external store when streamed reasoning items complete
  useEffect(() => {
    const state = trackingRef.current;
    if (state.threadKey !== routeThreadKey) {
      state.threadKey = routeThreadKey;
      state.initialized = false;
      state.streamingIds.clear();
      state.seenIds.clear();
    }

    const reasoningEntries: Array<WorkLogEntry> = [];
    for (const timelineEntry of timelineEntries) {
      if (timelineEntry.kind === "work" && timelineEntry.entry.itemType === "reasoning") {
        reasoningEntries.push(timelineEntry.entry);
      }
    }

    if (!state.initialized) {
      state.initialized = true;
      for (const entry of reasoningEntries) {
        if (isReasoningEntryStreaming(entry)) {
          state.streamingIds.add(entry.id);
        }
        state.seenIds.add(entry.id);
      }
      return;
    }

    for (const entry of reasoningEntries) {
      const streaming = isReasoningEntryStreaming(entry);
      if (streaming) {
        state.streamingIds.add(entry.id);
        state.seenIds.add(entry.id);
        continue;
      }

      const justFinishedStreaming = state.streamingIds.has(entry.id);
      const isFreshCompletedInLatestRun =
        !state.seenIds.has(entry.id) && latestRunId !== null && entry.runId === latestRunId;
      state.streamingIds.delete(entry.id);
      state.seenIds.add(entry.id);

      if (!justFinishedStreaming && !isFreshCompletedInLatestRun) continue;
      if (!enabled || !canOperateThread) continue;

      const text = reasoningEntryText(entry);
      if (!text.trim()) continue;

      const providerDriver = resolveReasoningProviderDriver(entry.runId, runs, providers);
      if (!isReasoningTranslationSupportedDriver(providerDriver)) continue;

      reasoningTranslationStore.requestTranslation({
        environmentId,
        turnItemId: resolveReasoningTurnItemId(entry),
        text,
        targetLocale: locale,
        providerDriver,
        projectId,
      });
    }
  }, [
    canOperateThread,
    enabled,
    environmentId,
    latestRunId,
    locale,
    projectId,
    providers,
    routeThreadKey,
    runs,
    timelineEntries,
  ]);

  return null;
}
