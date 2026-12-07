const SUPPORTED_REASONING_TRANSLATION_DRIVERS = ["antigravity", "codex"] as const;

export type SupportedReasoningTranslationDriver =
  (typeof SUPPORTED_REASONING_TRANSLATION_DRIVERS)[number];

const SUPPORTED_DRIVER_SET: ReadonlySet<string> = new Set(SUPPORTED_REASONING_TRANSLATION_DRIVERS);

export function isReasoningTranslationSupportedDriver(
  driver: string | null | undefined,
): driver is SupportedReasoningTranslationDriver {
  return typeof driver === "string" && SUPPORTED_DRIVER_SET.has(driver);
}

const LOCALE_LANGUAGE_LABELS: Readonly<Record<string, string>> = {
  zh: "Simplified Chinese (zh-CN)",
  "zh-cn": "Simplified Chinese (zh-CN)",
  "zh-hans": "Simplified Chinese (zh-CN)",
  "zh-tw": "Traditional Chinese (zh-TW)",
  "zh-hk": "Traditional Chinese (zh-HK)",
  "zh-hant": "Traditional Chinese (zh-TW)",
  en: "English (en)",
  ja: "Japanese (ja)",
  ko: "Korean (ko)",
  de: "German (de)",
  es: "Spanish (es)",
  fr: "French (fr)",
  pl: "Polish (pl)",
  pt: "Portuguese (pt-BR)",
  "pt-br": "Brazilian Portuguese (pt-BR)",
  ru: "Russian (ru)",
  sv: "Swedish (sv)",
};

export function normalizeTranslationLocale(locale: string): string {
  const trimmed = locale.trim().replaceAll("_", "-");
  if (!trimmed) return "en";
  const parts = trimmed.split("-").filter((part) => part.length > 0);
  const language = parts[0]?.toLowerCase() ?? "en";
  const region = parts[1];
  if (!region) return language;
  if (region.length === 2) return `${language}-${region.toUpperCase()}`;
  if (region.length === 4) {
    return `${language}-${region.charAt(0).toUpperCase()}${region.slice(1).toLowerCase()}`;
  }
  return `${language}-${region}`;
}

function translationLocalePrimaryLanguage(locale: string): string {
  return normalizeTranslationLocale(locale).split("-")[0]?.toLowerCase() ?? "en";
}

export function translationTargetLanguageLabel(locale: string): string {
  const normalized = normalizeTranslationLocale(locale);
  const exact = LOCALE_LANGUAGE_LABELS[normalized.toLowerCase()];
  if (exact) return exact;
  const primary = translationLocalePrimaryLanguage(normalized);
  return LOCALE_LANGUAGE_LABELS[primary] ?? normalized;
}

const FENCED_CODE_BLOCK_RE = /```[\s\S]*?```/g;
const INLINE_CODE_RE = /`[^`\n]+`/g;
const URL_RE = /https?:\/\/\S+/gi;
const MARKDOWN_LINK_URL_RE = /\[([^\]]+)\]\([^)]+\)/g;
const FILE_PATH_RE =
  /(?:^|[\s([{"'])((?:[A-Za-z]:)?(?:\/|\\|\.\.?\/)[^\s)\]}"']+|[A-Za-z0-9_.-]+\/[A-Za-z0-9_./-]+)/g;
const HTML_TAG_RE = /<\/?[A-Za-z][A-Za-z0-9_.:-]*[^>]*>/g;
const IDENTIFIER_TOKEN_RE =
  /\b(?:[a-z]+(?:[A-Z][a-z0-9]*)+|[A-Z][a-z0-9]+(?:[A-Z][a-z0-9]*)+|[a-zA-Z0-9]+_[a-zA-Z0-9_]+|--?[a-zA-Z0-9][a-zA-Z0-9-]*)\b/g;

const LETTER_RE = /\p{L}/gu;
const HAN_RE = /\p{Script=Han}/gu;
const KANA_RE = /[\p{Script=Hiragana}\p{Script=Katakana}]/gu;
const HANGUL_RE = /\p{Script=Hangul}/gu;
const CYRILLIC_RE = /\p{Script=Cyrillic}/gu;
const LATIN_RE = /\p{Script=Latin}/gu;
const NON_ASCII_LATIN_RE = /[\u00C0-\u024F]/gu;

const ENGLISH_STOPWORDS = new Set([
  "the",
  "and",
  "that",
  "this",
  "with",
  "from",
  "need",
  "check",
  "should",
  "would",
  "could",
  "have",
  "will",
  "into",
  "also",
  "then",
  "when",
  "where",
  "which",
  "while",
  "only",
  "just",
  "here",
  "there",
  "their",
  "about",
  "after",
  "before",
  "because",
  "between",
  "without",
  "instead",
  "already",
  "still",
  "using",
  "first",
  "next",
]);

const LATIN_LOCALE_STOPWORDS: Readonly<Record<string, ReadonlySet<string>>> = {
  de: new Set([
    "der",
    "die",
    "das",
    "und",
    "ist",
    "nicht",
    "mit",
    "für",
    "auf",
    "eine",
    "ein",
    "auch",
    "wird",
    "sind",
    "aber",
    "oder",
    "nach",
    "noch",
    "nur",
    "wenn",
  ]),
  es: new Set([
    "que",
    "los",
    "las",
    "para",
    "con",
    "una",
    "por",
    "como",
    "pero",
    "más",
    "este",
    "esta",
    "también",
    "solo",
    "puede",
    "desde",
    "sobre",
    "entre",
    "sin",
  ]),
  fr: new Set([
    "les",
    "des",
    "une",
    "que",
    "pour",
    "dans",
    "avec",
    "sur",
    "pas",
    "plus",
    "mais",
    "comme",
    "sont",
    "cette",
    "aussi",
    "tout",
    "fait",
    "donc",
    "sans",
  ]),
  pl: new Set([
    "nie",
    "jest",
    "się",
    "dla",
    "oraz",
    "tylko",
    "jako",
    "przez",
    "tego",
    "może",
    "które",
    "który",
    "będzie",
    "także",
    "więc",
    "jeśli",
    "tutaj",
    "przed",
  ]),
  pt: new Set([
    "que",
    "para",
    "com",
    "uma",
    "por",
    "mais",
    "como",
    "mas",
    "este",
    "esta",
    "também",
    "pode",
    "entre",
    "sobre",
    "apenas",
    "ainda",
    "sem",
    "isso",
  ]),
  sv: new Set([
    "och",
    "att",
    "det",
    "som",
    "för",
    "med",
    "inte",
    "den",
    "har",
    "till",
    "kan",
    "ska",
    "från",
    "eller",
    "men",
    "bara",
    "också",
    "efter",
    "innan",
  ]),
};

function countMatches(text: string, regex: RegExp): number {
  return text.match(regex)?.length ?? 0;
}

/** Strips code, URLs, tags, and identifiers so language checks weigh natural-language prose. */
export function stripCodeAndIdentifiersForLanguageCheck(text: string): string {
  return text
    .replace(FENCED_CODE_BLOCK_RE, " ")
    .replace(INLINE_CODE_RE, " ")
    .replace(MARKDOWN_LINK_URL_RE, " $1 ")
    .replace(URL_RE, " ")
    .replace(HTML_TAG_RE, " ")
    .replace(FILE_PATH_RE, " ")
    .replace(IDENTIFIER_TOKEN_RE, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const MIN_PROSE_LETTERS = 8;

export function reasoningNeedsTranslation(text: string, targetLocale: string): boolean {
  const cleaned = stripCodeAndIdentifiersForLanguageCheck(text);
  const totalLetters = countMatches(cleaned, LETTER_RE);
  if (totalLetters < MIN_PROSE_LETTERS) return false;

  const targetLang = translationLocalePrimaryLanguage(targetLocale);
  const hanCount = countMatches(cleaned, HAN_RE);
  const kanaCount = countMatches(cleaned, KANA_RE);
  const hangulCount = countMatches(cleaned, HANGUL_RE);
  const cyrillicCount = countMatches(cleaned, CYRILLIC_RE);
  const latinCount = countMatches(cleaned, LATIN_RE);

  const hanRatio = hanCount / totalLetters;
  const kanaRatio = kanaCount / totalLetters;
  const hangulRatio = hangulCount / totalLetters;
  const cyrillicRatio = cyrillicCount / totalLetters;
  const nonLatinRatio = (hanCount + kanaCount + hangulCount + cyrillicCount) / totalLetters;

  if (targetLang === "zh") {
    return hanRatio < 0.25;
  }
  if (targetLang === "ja") {
    return !(kanaRatio >= 0.08 || (kanaCount >= 2 && hanRatio + kanaRatio >= 0.25));
  }
  if (targetLang === "ko") {
    return hangulRatio < 0.2;
  }
  if (targetLang === "ru") {
    return cyrillicRatio < 0.3;
  }
  if (targetLang === "en") {
    if (nonLatinRatio >= 0.15) return true;
    const nonAsciiLatinRatio =
      latinCount > 0 ? countMatches(cleaned, NON_ASCII_LATIN_RE) / latinCount : 0;
    return nonAsciiLatinRatio >= 0.06;
  }

  // Other Latin-script UI locales (de, es, fr, pl, pt, sv, ...):
  if (nonLatinRatio >= 0.15) return true;
  const words = cleaned.toLowerCase().match(/\p{Script=Latin}{2,}/gu) ?? [];
  if (words.length < 4) return false;
  let englishHits = 0;
  let targetHits = 0;
  const targetStopwords = LATIN_LOCALE_STOPWORDS[targetLang];
  for (const word of words) {
    if (ENGLISH_STOPWORDS.has(word)) englishHits += 1;
    if (targetStopwords?.has(word)) targetHits += 1;
  }
  return englishHits >= 2 && englishHits > targetHits * 2;
}
