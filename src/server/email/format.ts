import { DateTime } from "luxon";
import { LOCALE_TAGS, isLocale } from "@/i18n/locales";
import { translator } from "@/server/email/i18n";

export type FormattedWhen = {
  /** "Tuesday, October 6, 2026" */
  date: string;
  /** "10:00 AM" */
  time: string;
  /** "10:00 AM – 10:30 AM" */
  range: string;
  /** "Eastern Daylight Time" style label for the zone at that instant. */
  zoneName: string;
  /** "EDT" style label for the zone at that instant ("GMT-5" where no abbreviation exists). */
  zoneShort: string;
};

/**
 * The word or words before a clock time in a sentence ({at} in the catalogs), given the time
 * as formatted: "at" in English; in Spanish "a la" for the one o'clock hour ("a la 1:00 p.m.")
 * and "a las" otherwise ("a las 2:00 p.m.").
 */
export function atClock(locale: string, time: string): string {
  return translator(locale, "clock")(/^1(?!\d)/.test(time.trim()) ? "atOne" : "atOther");
}

/** Formats a meeting time in the reader's zone and locale. */
export function formatWhen(start: Date, end: Date, zone: string, locale: string): FormattedWhen {
  const tag = LOCALE_TAGS[isLocale(locale) ? locale : "en"];
  const s = DateTime.fromJSDate(start, { zone }).setLocale(tag);
  const e = DateTime.fromJSDate(end, { zone }).setLocale(tag);
  const time = (d: DateTime) => d.toLocaleString({ hour: "numeric", minute: "2-digit" });
  return {
    date: s.toLocaleString({ weekday: "long", month: "long", day: "numeric", year: "numeric" }),
    time: time(s),
    range: `${time(s)} – ${time(e)}`,
    zoneName: s.offsetNameLong ?? zone,
    zoneShort: s.offsetNameShort ?? zone,
  };
}
