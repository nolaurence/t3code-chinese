import { GTProvider, useLocale } from "gt-react";
import { useSyncExternalStore, type ReactNode } from "react";

import { getFormattingLocale, subscribeI18n } from "./runtime";
import { ForkLocaleContext } from "./useForkI18n";

export function useFormattingLocale(): string | undefined {
  return useSyncExternalStore(subscribeI18n, getFormattingLocale);
}

function ForkLocaleBridge({ children }: { readonly children: ReactNode }) {
  const locale = useLocale();
  return <ForkLocaleContext value={locale === "zh" ? "zh-CN" : "en"}>{children}</ForkLocaleContext>;
}

export function I18nProvider({ children }: { readonly children: ReactNode }) {
  return (
    <GTProvider>
      <ForkLocaleBridge>{children}</ForkLocaleBridge>
    </GTProvider>
  );
}
