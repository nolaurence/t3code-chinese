import { GTProvider } from "gt-react";
import { useSyncExternalStore, type ReactNode } from "react";

import { getFormattingLocale, getI18nSnapshot, subscribeI18n } from "./runtime";
import { ForkLocaleContext } from "./useForkI18n";

export function useFormattingLocale(): string | undefined {
  return useSyncExternalStore(subscribeI18n, getFormattingLocale);
}

export function I18nProvider({ children }: { readonly children: ReactNode }) {
  const { locale } = useSyncExternalStore(subscribeI18n, getI18nSnapshot);
  // GT loads each catalog itself; the runtime has it cached before it names the locale here.
  return (
    <GTProvider locale={locale}>
      <ForkLocaleContext value={locale === "zh" ? "zh-CN" : "en"}>{children}</ForkLocaleContext>
    </GTProvider>
  );
}
