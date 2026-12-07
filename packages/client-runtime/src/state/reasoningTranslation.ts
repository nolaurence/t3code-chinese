import {
  type EnvironmentId,
  type ProjectId,
  ProviderDriverKind,
  type ProviderInstanceId,
  type RunId,
  type ServerProvider,
  type TranslateReasoningInput,
  type TranslateReasoningResult,
  type TurnItemId,
} from "@t3tools/contracts";
import {
  isReasoningTranslationSupportedDriver,
  normalizeTranslationLocale,
  reasoningNeedsTranslation,
} from "@t3tools/shared/reasoningTranslation";

export type ReasoningTranslationStatus = "translating" | "translated" | "failed";

export interface ReasoningTranslationEntry {
  readonly status: ReasoningTranslationStatus;
  readonly sourceText: string;
  readonly translatedText?: string | undefined;
  readonly targetLocale: string;
  readonly showOriginal: boolean;
}

export interface ReasoningTranslationRequest {
  readonly environmentId: EnvironmentId;
  readonly turnItemId: TurnItemId;
  readonly text: string;
  readonly targetLocale: string;
  readonly providerDriver: ProviderDriverKind;
  readonly projectId?: ProjectId | null | undefined;
}

export interface ReasoningRunProviderLookup {
  readonly id: RunId;
  readonly providerInstanceId: ProviderInstanceId;
}

export type ReasoningTranslationInvoker = (
  environmentId: EnvironmentId,
  input: TranslateReasoningInput,
) => Promise<TranslateReasoningResult>;

const MAX_STORE_ENTRIES = 500;

function fingerprint(text: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash = Math.imul(hash ^ text.charCodeAt(index), 0x01000193);
  }
  return `${(hash >>> 0).toString(16)}-${text.length}`;
}

export function buildReasoningTranslationKey(
  environmentId: EnvironmentId,
  turnItemId: string,
  targetLocale: string,
  text: string,
): string {
  return `${environmentId}:${turnItemId}:${normalizeTranslationLocale(targetLocale)}:${fingerprint(text)}`;
}

export function resolveReasoningProviderDriver(
  runId: RunId | null | undefined,
  runs: ReadonlyArray<ReasoningRunProviderLookup>,
  providers: ReadonlyArray<Pick<ServerProvider, "instanceId" | "driver">>,
): ProviderDriverKind | null {
  if (!runId) return null;
  const run = runs.find((candidate) => candidate.id === runId);
  if (!run) return null;
  const provider = providers.find((candidate) => candidate.instanceId === run.providerInstanceId);
  if (provider) return provider.driver;
  // Built-in default instances use their driver kind as instanceId before provider snapshots arrive.
  if (isReasoningTranslationSupportedDriver(run.providerInstanceId)) {
    return ProviderDriverKind.make(run.providerInstanceId);
  }
  return null;
}

export interface ReasoningTranslationStore {
  readonly getEntry: (key: string) => ReasoningTranslationEntry | undefined;
  readonly subscribe: (key: string, listener: () => void) => () => void;
  readonly requestTranslation: (request: ReasoningTranslationRequest) => void;
  readonly toggleShowOriginal: (key: string) => void;
}

export function createReasoningTranslationStore(
  invoke: ReasoningTranslationInvoker,
): ReasoningTranslationStore {
  const entries = new Map<string, ReasoningTranslationEntry>();
  const listenersByKey = new Map<string, Set<() => void>>();

  const notify = (key: string) => {
    const listeners = listenersByKey.get(key);
    if (!listeners) return;
    for (const listener of listeners) {
      listener();
    }
  };

  const setEntry = (key: string, value: ReasoningTranslationEntry) => {
    if (entries.has(key)) {
      entries.delete(key);
    } else if (entries.size >= MAX_STORE_ENTRIES) {
      const oldest = entries.keys().next().value;
      if (oldest !== undefined) entries.delete(oldest);
    }
    entries.set(key, value);
    notify(key);
  };

  const requestTranslation = (request: ReasoningTranslationRequest) => {
    const trimmedText = request.text.trim();
    if (!trimmedText) return;
    if (!isReasoningTranslationSupportedDriver(request.providerDriver)) return;
    const normalizedLocale = normalizeTranslationLocale(request.targetLocale);
    if (!reasoningNeedsTranslation(trimmedText, normalizedLocale)) return;

    const key = buildReasoningTranslationKey(
      request.environmentId,
      request.turnItemId,
      normalizedLocale,
      request.text,
    );
    const existing = entries.get(key);
    if (existing !== undefined) return;

    setEntry(key, {
      status: "translating",
      sourceText: request.text,
      targetLocale: normalizedLocale,
      showOriginal: false,
    });

    void invoke(request.environmentId, {
      turnItemId: request.turnItemId,
      text: trimmedText,
      targetLocale: normalizedLocale,
      providerDriver: request.providerDriver,
      ...(request.projectId != null ? { projectId: request.projectId } : {}),
    }).then(
      (result) => {
        const current = entries.get(key);
        if (!current || current.status !== "translating") return;
        const translatedText = result.translatedText.trim();
        setEntry(key, {
          status: "translated",
          sourceText: request.text,
          translatedText: translatedText || request.text,
          targetLocale: normalizedLocale,
          showOriginal: current.showOriginal,
        });
      },
      () => {
        const current = entries.get(key);
        if (!current || current.status !== "translating") return;
        setEntry(key, {
          status: "failed",
          sourceText: request.text,
          targetLocale: normalizedLocale,
          showOriginal: true,
        });
      },
    );
  };

  const toggleShowOriginal = (key: string) => {
    const existing = entries.get(key);
    if (!existing || existing.status !== "translated") return;
    setEntry(key, {
      ...existing,
      showOriginal: !existing.showOriginal,
    });
  };

  return {
    getEntry: (key) => entries.get(key),
    subscribe: (key, listener) => {
      let set = listenersByKey.get(key);
      if (!set) {
        set = new Set();
        listenersByKey.set(key, set);
      }
      set.add(listener);
      return () => {
        set.delete(listener);
        if (set.size === 0) {
          listenersByKey.delete(key);
        }
      };
    },
    requestTranslation,
    toggleShowOriginal,
  };
}
