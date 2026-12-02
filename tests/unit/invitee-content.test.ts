import { describe, expect, it } from "vitest";
import { buildIcs, mailboxAddress } from "@/server/booking/ics";
import { DEFAULT_EMAIL_FROM } from "@/server/env";
import { formatWhen } from "@/server/email/format";
import { renderInviteeEmail } from "@/server/email/render";
import { hostNoticeSubject } from "@/server/email/templates/host-booking-notice";
import { hostReminderSubject } from "@/server/email/templates/host-booking-reminder";
import { inviteeSubject, type InviteeEmailData, type InviteeKind } from "@/server/email/templates/invitee";
import { buildCreatePayload, buildEventBody, type EventPayloadInput } from "@/server/graph/event-payload";
import { merchantReminderSms } from "@/server/sms/templates";
import { brand } from "@/theme/brand";
import en from "../../messages/en.json";
import es from "../../messages/es.json";

// Tuesday 2026-10-06 14:00 UTC = 10:00 AM EDT in New York.
const start = new Date("2026-10-06T14:00:00Z");
const end = new Date("2026-10-06T14:30:00Z");
const KINDS: InviteeKind[] = ["confirmed", "rescheduled", "cancelled", "reminder"];
/** A production-length manage link: https://book.bigthinkcapital.com/b/ plus a 43-character token. */
const PROD_MANAGE_URL = `https://book.bigthinkcapital.com/b/${"A".repeat(43)}`;

const data = (over: Partial<InviteeEmailData> = {}): InviteeEmailData => ({
  locale: "en",
  inviteeName: "Pat Smith",
  eventName: "Funding consultation",
  start,
  end,
  timezone: "America/New_York",
  hostNames: ["Dana Host"],
  locationType: "teams",
  locationDetail: null,
  onlineMeetingUrl: null,
  manageUrl: "https://book.example.com/b/token",
  bookAgainUrl: "https://book.example.com/dana/intro",
  logoUrl: "https://book.example.com/brand/btc-logo.png",
  ...over,
});

/** Every occurrence of `time` in `text` is directly followed by " <zone>". */
function expectTimesZoned(text: string, time: string, zone: string) {
  const parts = text.split(time);
  for (const after of parts.slice(1)) expect(after.startsWith(` ${zone}`), `"${text}"`).toBe(true);
}

describe("email subjects and previews carry the time zone (EMAIL-02)", () => {
  for (const locale of ["en", "es"] as const) {
    it(`adds the zone after every time in ${locale}`, () => {
      const d = data({ locale });
      const { time } = formatWhen(start, end, d.timezone, locale);
      for (const kind of KINDS) {
        const { subject, preview } = inviteeSubject(kind, d);
        expect(preview).toContain(time);
        expectTimesZoned(subject, time, "EDT");
        expectTimesZoned(preview, time, "EDT");
      }
    });
  }

  it("renders the zoned preview into the email", async () => {
    const r = await renderInviteeEmail("reminder", data());
    expect(r.subject).toBe("Reminder: Funding consultation on Tuesday, October 6, 2026 at 10:00 AM EDT");
    expect(r.html).toContain("Your meeting starts on Tuesday, October 6, 2026 at 10:00 AM EDT.");
    const confirmed = await renderInviteeEmail("confirmed", data({ locale: "es" }));
    expect(confirmed.html).toContain("Su reunión está agendada para el martes, 6 de octubre de 2026 a las 10:00 a.m. EDT.");
  });

  it("says 'a la' for times in the one o'clock hour in Spanish", () => {
    const one = new Date("2026-12-08T18:00:00Z"); // 1:00 PM EST
    const es = data({ locale: "es", start: one, end: new Date(one.getTime() + 1800_000) });
    expect(inviteeSubject("reminder", es).subject).toBe("Recordatorio: Funding consultation el martes, 8 de diciembre de 2026 a la 1:00 p.m. EST");
    for (const kind of KINDS) {
      const { subject, preview } = inviteeSubject(kind, es);
      expect(`${subject} ${preview}`, kind).not.toContain("a las 1:");
    }
    expect(inviteeSubject("confirmed", data({ locale: "es" })).preview).toContain("a las 10:00 a.m. EDT");
    expect(inviteeSubject("reminder", data({ start: one, end: new Date(one.getTime() + 1800_000) })).subject).toBe(
      "Reminder: Funding consultation on Tuesday, December 8, 2026 at 1:00 PM EST",
    );
    const text = merchantReminderSms({ locale: "es", eventName: "Consulta", start: one, timezone: "America/New_York", manageUrl: null });
    expect(text).toContain("Consulta el mar, 8 de dic a la 1:00 p.m. EST.");
    // 12-hour clock: 11 AM and 1 AM differ.
    const elevenAm = merchantReminderSms({ locale: "es", eventName: "Consulta", start: new Date("2026-12-08T16:00:00Z"), timezone: "America/New_York", manageUrl: null });
    expect(elevenAm).toContain("a las 11:00 a.m. EST.");
  });

  it("uses the GMT offset where the zone has no abbreviation", () => {
    const { preview } = inviteeSubject("confirmed", data({ timezone: "America/Bogota" }));
    expect(preview).toBe("Your meeting is scheduled for Tuesday, October 6, 2026 at 9:00 AM GMT-5.");
  });

  it("adds the zone to host email subjects and previews", () => {
    const reminder = hostReminderSubject({
      hostName: "Dana Host",
      hostEmail: "dana@bigthinkcapital.com",
      timezone: "America/Los_Angeles",
      eventName: "Intro",
      partnerName: null,
      start,
      end,
      inviteeName: "Pat",
      inviteeEmail: "pat@example.com",
      inviteePhone: null,
      answers: [],
      meeting: { text: "Phone call", url: null },
      bookingUrl: "https://book.example.com/bookings/1",
      offsetMin: 15,
      leadMin: 15,
      logoUrl: "https://book.example.com/brand/btc-logo.png",
    });
    expect(reminder.subject).toBe("Reminder: Intro with Pat at 7:00 AM PDT");
    expect(reminder.preview).toBe("Starts in 15 minutes: Tuesday, October 6, 2026 at 7:00 AM PDT");
    const notice = hostNoticeSubject({
      kind: "created",
      hostName: "Dana",
      eventName: "Intro",
      start,
      end,
      timezone: "America/Chicago",
      inviteeName: "Pat",
      inviteeEmail: "pat@example.com",
      inviteePhone: null,
      inviteeTimezone: "America/New_York",
      answers: [],
      cancelReason: null,
      dashboardUrl: "https://book.example.com/dashboard",
      logoUrl: "https://book.example.com/brand/btc-logo.png",
    });
    expect(notice.preview).toBe("Pat, Tuesday, October 6, 2026 at 9:00 AM CDT");
  });
});

describe("Outlook event body (I18N-03)", () => {
  const input: EventPayloadInput = {
    bookingId: "00000000-0000-4000-8000-0000000000b1",
    eventTypeName: "Funding consultation",
    startAt: start,
    endAt: end,
    invitee: { name: "Ana Ruiz", email: "ana@example.com", phone: "+13055550100", timezone: "America/New_York" },
    locationType: "teams",
    locationDetail: null,
    coHosts: [],
    answers: [{ label: "Empresa", value: "Panadería & Co" }],
    partnerName: "Acme ISO",
  };

  it("is English by default and names the company, not the product", () => {
    const body = buildEventBody(input);
    expect(body).toContain(`<p>Funding consultation booked through ${brand.name} scheduling.</p>`);
    expect(body).toContain("<strong>Partner</strong></td><td>Acme ISO</td>");
    expect(body).toContain("<strong>Invitee</strong></td><td>Ana Ruiz</td>");
    expect(body).toContain("<strong>Invitee time zone</strong></td><td>America/New_York</td>");
    expect(body).toContain("Need to make a change? Use the reschedule or cancel link in the confirmation email.");
    expect(body).not.toContain("BTC Scheduler");
    expect(buildEventBody({ ...input, locale: "en" })).toBe(body);
    expect(buildEventBody({ ...input, locale: "fr" })).toBe(body);
  });

  it("follows the booking language for Spanish bookings", () => {
    const body = buildEventBody({ ...input, locale: "es" });
    expect(body).toContain(`<p>Funding consultation: reunión agendada a través del servicio de citas de ${brand.name}.</p>`);
    expect(body).toContain("<strong>Socio comercial</strong></td><td>Acme ISO</td>");
    expect(body).toContain("<strong>Invitado</strong></td><td>Ana Ruiz</td>");
    expect(body).toContain("<strong>Correo electrónico</strong></td><td>ana@example.com</td>");
    expect(body).toContain("<strong>Teléfono</strong></td><td>+13055550100</td>");
    expect(body).toContain("<strong>Zona horaria del invitado</strong></td><td>America/New_York</td>");
    expect(body).toContain("<strong>Empresa</strong></td><td>Panadería &amp; Co</td>");
    expect(body).toContain("¿Necesita hacer un cambio?");
    expect(body).not.toMatch(/Invitee|Need to make a change|BTC Scheduler/);
    expect(buildCreatePayload({ ...input, locale: "es" }).body.content).toBe(body);
  });

  it("escapes the event name in the introduction", () => {
    const body = buildEventBody({ ...input, eventTypeName: `<img src=x onerror="alert(1)">` });
    expect(body).not.toContain("<img");
    expect(body).toContain("&lt;img src=x onerror=&quot;alert(1)&quot;&gt; booked through");
  });
});

describe("ICS ORGANIZER (UX-02)", () => {
  const base = { uid: "root@btc-scheduler", sequence: 0, start, end, title: "Intro" };
  const unfolded = (ics: string) => ics.replace(/\r\n[ \t]/g, "");
  const organizerLines = (ics: string) => unfolded(ics).split("\r\n").filter((l) => l.startsWith("ORGANIZER"));

  it("names the host and carries the scheduling address as a mailto value", () => {
    const ics = buildIcs({ ...base, organizerName: "Dana Host", organizerEmail: DEFAULT_EMAIL_FROM });
    expect(organizerLines(ics)).toEqual(['ORGANIZER;CN="Dana Host":MAILTO:scheduling@bigthinkcapital.com']);
  });

  it("accepts a bare sender address and falls back to the brand name", () => {
    const ics = buildIcs({ ...base, organizerEmail: "scheduling@bigthinkcapital.com" });
    expect(organizerLines(ics)).toEqual([`ORGANIZER;CN="${brand.name}":MAILTO:scheduling@bigthinkcapital.com`]);
  });

  it("drops characters a quoted CN cannot hold", () => {
    const ics = buildIcs({ ...base, organizerName: 'Ana "AJ" Pérez', organizerEmail: DEFAULT_EMAIL_FROM });
    expect(organizerLines(ics)).toEqual(['ORGANIZER;CN="Ana AJ Pérez":MAILTO:scheduling@bigthinkcapital.com']);
  });

  it("never writes an ORGANIZER line without an address", () => {
    expect(organizerLines(buildIcs({ ...base, organizerName: "Dana Host" }))).toEqual([]);
    expect(organizerLines(buildIcs({ ...base, organizerName: "Dana Host", organizerEmail: "BTC Scheduling" }))).toEqual([]);
  });

  it("parses the sender address", () => {
    expect(mailboxAddress(DEFAULT_EMAIL_FROM)).toBe("scheduling@bigthinkcapital.com");
    expect(mailboxAddress(" scheduling@bigthinkcapital.com ")).toBe("scheduling@bigthinkcapital.com");
    expect(mailboxAddress("Panel Sender <panel@bigthinkcapital.com>")).toBe("panel@bigthinkcapital.com");
    expect(mailboxAddress("BTC Scheduling")).toBeNull();
    expect(mailboxAddress("<not an address>")).toBeNull();
    expect(mailboxAddress("")).toBeNull();
    expect(mailboxAddress(undefined)).toBeNull();
  });
});

// GSM 03.38 default alphabet and its extension table (extension characters take two septets).
const GSM_BASIC = new Set(
  "@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !\"#¤%&'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà",
);
const GSM_EXTENDED = new Set("^{}\\[~]|€\f");

function smsSegments(text: string): { encoding: "GSM-7" | "UCS-2"; segments: number } {
  const chars = [...text];
  if (chars.every((c) => GSM_BASIC.has(c) || GSM_EXTENDED.has(c))) {
    const septets = chars.reduce((n, c) => n + (GSM_EXTENDED.has(c) ? 2 : 1), 0);
    return { encoding: "GSM-7", segments: septets <= 160 ? 1 : Math.ceil(septets / 153) };
  }
  const units = text.length;
  return { encoding: "UCS-2", segments: units <= 70 ? 1 : Math.ceil(units / 67) };
}

describe("merchant reminder SMS length (SMS-01)", () => {
  // Monday to Friday of one week, in New York and Bogota.
  const weekdays = [2, 3, 4, 5, 6].map((d) => new Date(`2026-11-0${d}T15:00:00Z`));
  const sms = (locale: "en" | "es", over: { eventName?: string; start?: Date; timezone?: string } = {}) =>
    merchantReminderSms({
      locale,
      eventName: over.eventName ?? "Funding consultation",
      start: over.start ?? weekdays[1],
      timezone: over.timezone ?? "America/New_York",
      manageUrl: PROD_MANAGE_URL,
    });

  it("carries the meeting, time, zone, manage link and opt-out only", () => {
    expect(sms("en")).toBe(
      `Reminder from ${brand.name}: Funding consultation on Tue, Nov 3 at 10:00 AM EST. Reschedule or cancel: ${PROD_MANAGE_URL} Reply STOP to opt out.`,
    );
    expect(sms("es")).toBe(
      `Recordatorio de ${brand.name}: Funding consultation el mar, 3 de nov a las 10:00 a.m. EST. Reprogramar o cancelar: ${PROD_MANAGE_URL} Responda STOP para darse de baja.`,
    );
  });

  for (const locale of ["en", "es"] as const) {
    it(`sends ${locale} reminders as GSM-7 in at most two segments`, () => {
      for (const start of weekdays) {
        for (const timezone of ["America/New_York", "America/Bogota"]) {
          expect(smsSegments(sms(locale, { start, timezone }))).toEqual({ encoding: "GSM-7", segments: 2 });
        }
      }
      // A long meeting name still fits.
      expect(smsSegments(sms(locale, { eventName: "Big Think Capital Business Financing Intro Call (Español) - 30 minutes" })).segments).toBe(2);
    });
  }

  it("writes Spanish reminders without the accents GSM-7 lacks, so a Saturday with an accented meeting name fits in two segments", () => {
    const saturday = new Date("2026-11-07T15:00:00Z");
    for (const timezone of ["America/New_York", "America/Bogota"]) {
      const text = sms("es", { eventName: "Asesoría de financiación para pequeñas empresas (Español)", start: saturday, timezone });
      expect(text).toContain(": Asesoria de financiacion para pequeñas empresas (Español) el sab, 7 de nov a las ");
      expect(smsSegments(text)).toEqual({ encoding: "GSM-7", segments: 2 });
    }
    // Every accented Spanish letter, upper and lower case: é, ü and ñ are GSM-7 and stay.
    expect(sms("es", { eventName: "áéíóúüñ ÁÉÍÓÚÜÑ ¿Qué? ¡Sí!" })).toContain(": aéiouüñ AÉIOUÜÑ ¿Qué? ¡Si! el ");
    // "año" is not written "ano".
    const yearEnd = sms("es", { eventName: "Revisión de fin de año" });
    expect(yearEnd).toContain(": Revision de fin de año el ");
    expect(smsSegments(yearEnd).encoding).toBe("GSM-7");
    // English texts are unchanged.
    expect(sms("en", { eventName: "Asesoría" })).toContain(": Asesoría on ");
  });

  it("uses only GSM-7 characters in the fixed SMS copy of every catalog", () => {
    for (const catalog of [en, es]) {
      for (const [key, text] of Object.entries(catalog.sms)) {
        const fixed = text.replace(/\{\w+\}/g, "");
        expect(smsSegments(fixed).encoding, `sms.${key}: ${text}`).toBe("GSM-7");
      }
    }
  });
});

describe("Teams link wording on the page and in the email (FB-07)", () => {
  it("points to the host's calendar invitation in both places", () => {
    expect(en.booking.confirm.teamsPending).toContain("calendar invitation from your host");
    expect(en.email.teamsPending).toContain("calendar invitation from your host");
    expect(es.booking.confirm.teamsPending).toContain("invitación de calendario de su anfitrión");
    expect(es.email.teamsPending).toContain("invitación de calendario de su anfitrión");
    for (const catalog of [en, es]) {
      expect(catalog.booking.confirm.teamsPending).not.toMatch(/confirmation email|correo de confirmación/);
    }
  });

  it("tells the invitee the same thing in an email sent before the link exists", async () => {
    const r = await renderInviteeEmail("confirmed", data({ onlineMeetingUrl: null }));
    expect(r.html).toContain(en.email.teamsPending);
  });
});

describe("catalog parity (I18N-05)", () => {
  const flat = (o: unknown, p = ""): [string, string][] =>
    Object.entries(o as Record<string, unknown>).flatMap(([k, v]) =>
      v && typeof v === "object" ? flat(v, `${p}${k}.`) : [[`${p}${k}`, String(v)] as [string, string]],
    );
  const placeholders = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();

  it("has the same keys and placeholders in en and es, with no empty strings", () => {
    const enMap = new Map(flat(en));
    const esMap = new Map(flat(es));
    expect([...esMap.keys()].sort()).toEqual([...enMap.keys()].sort());
    for (const [key, text] of enMap) {
      expect(text, key).not.toBe("");
      expect(esMap.get(key), key).not.toBe("");
      expect(placeholders(esMap.get(key) ?? ""), key).toEqual(placeholders(text));
    }
  });

  it("no longer carries the keys nothing uses", () => {
    const keys = new Set(flat(en).map(([k]) => k));
    for (const unused of [
      "common.language",
      "common.timezone",
      "common.loading",
      "common.back",
      "common.continue",
      "common.required",
      "common.optional",
      "common.errorGeneric",
      "public.bookWith",
      "booking.calendarLabel",
      "booking.manage.currentTime",
      "booking.manage.cancelledDone",
      "sms.partner",
      "sms.join",
    ]) {
      expect(keys.has(unused), unused).toBe(false);
    }
  });
});
