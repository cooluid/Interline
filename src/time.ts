import { currentLocale, t } from "./i18n";

/** How long ago a moment was, as "5 minutes ago"; "just now" within a minute. */
export function relativeTime(at: number) {
  const seconds = Math.round((Date.now() - at) / 1000);
  if (seconds < 60) return t("time.justNow");
  const format = new Intl.RelativeTimeFormat(currentLocale(), {
    numeric: "auto",
  });
  const minutes = Math.round(seconds / 60);
  const hours = Math.round(minutes / 60);
  const days = Math.round(hours / 24);
  if (minutes < 60) return format.format(-minutes, "minute");
  if (hours < 24) return format.format(-hours, "hour");
  if (days < 30) return format.format(-days, "day");
  if (days < 365) return format.format(-Math.round(days / 30), "month");
  return format.format(-Math.round(days / 365), "year");
}

/** A date and time in the interface language, such as "2026年12月3日 14:05". */
export function absoluteTime(at: number) {
  return new Intl.DateTimeFormat(currentLocale(), {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(at);
}
