import {
  TextGenerationError,
  type TranslateReasoningInput,
  type TranslateReasoningResult,
} from "@t3tools/contracts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import {
  isReasoningTranslationSupportedDriver,
  normalizeTranslationLocale,
  reasoningNeedsTranslation,
} from "@t3tools/shared/reasoningTranslation";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";

import * as ServerConfig from "../config.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "./TextGeneration.ts";

const MAX_CACHE_ENTRIES = 1_000;
const MAX_CONCURRENT_TRANSLATIONS = 2;

function fingerprintText(text: string): string {
  let hashA = 0x811c9dc5;
  let hashB = 0x9e3779b9;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    hashA = Math.imul(hashA ^ code, 0x01000193);
    hashB = Math.imul(hashB ^ (code + index), 0x85ebca6b);
  }
  return `${(hashA >>> 0).toString(16)}-${(hashB >>> 0).toString(16)}-${text.length}`;
}

export class ReasoningTranslationService extends Context.Service<
  ReasoningTranslationService,
  {
    readonly translate: (
      input: TranslateReasoningInput,
    ) => Effect.Effect<TranslateReasoningResult, TextGenerationError>;
  }
>()("t3/textGeneration/ReasoningTranslationService") {}

const make = Effect.gen(function* () {
  const serverConfig = yield* ServerConfig.ServerConfig;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const textGeneration = yield* TextGeneration.TextGeneration;
  const projectStore = yield* ProjectStore.ProjectStoreV2;
  const concurrencyLimit = yield* Semaphore.make(MAX_CONCURRENT_TRANSLATIONS);
  const cache = new Map<string, string>();
  const inFlight = new Map<string, Deferred.Deferred<string, TextGenerationError>>();

  const readCache = (key: string): string | undefined => {
    const hit = cache.get(key);
    if (hit === undefined) return undefined;
    cache.delete(key);
    cache.set(key, hit);
    return hit;
  };

  const writeCache = (key: string, value: string): void => {
    if (cache.has(key)) {
      cache.delete(key);
    } else if (cache.size >= MAX_CACHE_ENTRIES) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    cache.set(key, value);
  };

  const resolveWorkspaceCwd = Effect.fnUntraced(function* (
    projectId: TranslateReasoningInput["projectId"],
  ) {
    if (projectId == null) return serverConfig.cwd;
    const project = yield* projectStore
      .get(projectId)
      .pipe(Effect.orElseSucceed(() => Option.none()));
    return Option.isSome(project) ? project.value.workspaceRoot : serverConfig.cwd;
  });

  const translate = Effect.fn("ReasoningTranslationService.translate")(function* (
    input: TranslateReasoningInput,
  ) {
    if (!isReasoningTranslationSupportedDriver(input.providerDriver)) {
      return { translatedText: input.text, cached: false };
    }
    const targetLocale = normalizeTranslationLocale(input.targetLocale);
    if (!reasoningNeedsTranslation(input.text, targetLocale)) {
      return { translatedText: input.text, cached: false };
    }

    const cacheKey = `${input.turnItemId}:${targetLocale}:${fingerprintText(input.text)}`;
    const cached = readCache(cacheKey);
    if (cached !== undefined) {
      return { translatedText: cached, cached: true };
    }

    const existing = inFlight.get(cacheKey);
    if (existing !== undefined) {
      const translatedText = yield* Deferred.await(existing);
      return { translatedText, cached: true };
    }

    const deferred = yield* Deferred.make<string, TextGenerationError>();
    inFlight.set(cacheKey, deferred);

    const runTranslation = concurrencyLimit.withPermits(1)(
      Effect.gen(function* () {
        const settings = yield* serverSettings.getSettings.pipe(
          Effect.mapError(
            (cause) =>
              new TextGenerationError({
                operation: "generateReasoningTranslation",
                detail: "Could not read text generation settings.",
                cause,
              }),
          ),
        );
        const resolvedSettings = resolveProjectSettings(settings, input.projectId ?? null).settings;
        const cwd = yield* resolveWorkspaceCwd(input.projectId);
        const generated = yield* textGeneration.generateReasoningTranslation({
          cwd,
          text: input.text,
          targetLocale,
          modelSelection: resolvedSettings.textGenerationModelSelection,
          projectId: input.projectId ?? null,
        });
        return generated.text.trim() || input.text;
      }),
    );

    return yield* Effect.exit(runTranslation).pipe(
      Effect.flatMap((exit) =>
        Effect.gen(function* () {
          inFlight.delete(cacheKey);
          if (Exit.isSuccess(exit)) {
            writeCache(cacheKey, exit.value);
            yield* Deferred.succeed(deferred, exit.value);
            return { translatedText: exit.value, cached: false };
          }
          yield* Deferred.failCause(deferred, exit.cause);
          return yield* Effect.failCause(exit.cause);
        }),
      ),
      Effect.onInterrupt(() =>
        Effect.sync(() => {
          inFlight.delete(cacheKey);
        }).pipe(
          Effect.andThen(
            Deferred.fail(
              deferred,
              new TextGenerationError({
                operation: "generateReasoningTranslation",
                detail: "Reasoning translation was cancelled.",
              }),
            ),
          ),
        ),
      ),
    );
  });

  return ReasoningTranslationService.of({ translate });
});

export const layer = Layer.effect(ReasoningTranslationService, make);
