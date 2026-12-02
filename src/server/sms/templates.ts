import { DateTime } from "luxon";
import { LOCALE_TAGS, isLocale, type Locale } from "@/i18n/locales";
import { brand } from "@/theme/brand";
import { translator } from "@/server/email/i18n";
import { atClock } from "@/server/email/format";
import type { AgentReminderData } from "@/server/email/reminder-rules";

/**
 * SMS bodies. Pure, so they are unit-tested directly. Kept short: one or two SMS segments
 * in the common case. Merchant texts are localized and always end with the opt-out line.
 */

/**
 * Merchant reminder: brand, meeting, date, time, zone, manage link and opt-out. The partner
 * name and the Teams join link are left out to stay within two segments (a join link alone
 * fills more than one); the manage page shows the join link. The fixed copy in every catalog
 * uses only GSM-7 characters. Spanish texts also drop the accents GSM-7 lacks (see
 * withoutAccents), so a Spanish meeting name or date ("sáb") does not switch them to UCS-2.
 */
export type MerchantSmsData = {
  locale: Locale;
  eventName: string;
  start: Date;
  timezone: string;
  manageUrl: string | null;
};

function shortWhen(start: Date, zone: string, locale: string): { date: string; time: string; zone: string } {
  const tag = LOCALE_TAGS[isLocale(locale) ? locale : "en"];
  const s = DateTime.fromJSDate(start, { zone }).setLocale(tag);
  return {
    date: s.toLocaleString({ weekday: "short", month: "short", day: "numeric" }),
    time: s.toLocaleString({ hour: "numeric", minute: "2-digit" }),
    zone: s.offsetNameShort ?? zone,
  };
}

/** The GSM 03.38 default alphabet and its extension table. */
const GSM7 = new Set(
  "@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !\"#¤%&'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà^{}\\[~]|€\f",
);

/**
 * The text with accents and other diacritics removed from the letters that are not in the
 * GSM-7 alphabet (á to a, í to i, ó to o, ú to u). One such letter makes the whole text UCS-2,
 * which fits 70 characters per segment instead of 160, so a two-segment reminder becomes four.
 * Letters GSM-7 has (é, ñ, ü and their capitals) are kept, so "año" stays "año".
 */
export function withoutAccents(text: string): string {
  return [...text.normalize("NFC")]
    .map((c) => (GSM7.has(c) ? c : c.normalize("NFD").replace(/[\u0300-\u036f]/g, "").normalize("NFC")))
    .join("");
}

export function merchantReminderSms(d: MerchantSmsData): string {
  const t = translator(d.locale, "sms");
  const when = shortWhen(d.start, d.timezone, d.locale);
  const text = [
    t("reminder", { brand: brand.name, event: d.eventName, date: when.date, at: atClock(d.locale, when.time), time: when.time, zone: when.zone }),
    d.manageUrl ? t("manage", { url: d.manageUrl }) : null,
    t("optOut"),
  ]
    .filter(Boolean)
    .join(" ");
  return d.locale === "es" ? withoutAccents(text) : text;
}

/** Agent (host) reminder text. English, like the rest of the internal notifications. */
export function agentReminderSms(d: AgentReminderData): string {
  const when = shortWhen(d.start, d.timezone, "en");
  return [
    `Reminder: ${d.eventName} with ${d.inviteeName}${d.partnerName ? ` (${d.partnerName})` : ""} on ${when.date} at ${when.time} ${when.zone}.`,
    d.inviteePhone ? `Phone: ${d.inviteePhone}.` : null,
    d.meeting.url
      ? `Join: ${d.meeting.url}`
      : d.meeting.text && !(d.inviteePhone && d.meeting.text.includes(d.inviteePhone))
        ? `${d.meeting.text}.`
        : null,
    `Details: ${d.bookingUrl}`,
  ]
    .filter(Boolean)
    .join(" ");
}
