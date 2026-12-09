import { describe, expect, it } from "vitest";
import { renderHostAssigned, renderHostChangedEmail, renderHostRemoved } from "@/server/email/render";
import type { HostRemovedData } from "@/server/email/templates/host-booking-removed";
import { hostAssignedSubject, type HostAssignedData } from "@/server/email/templates/host-booking-assigned";
import { hostChangedSubject, type HostChangedEmailData } from "@/server/email/templates/booking-host-changed";
import en from "../../messages/en.json";
import es from "../../messages/es.json";

/** Emails of a host change (spec 9): the invitee's booking_host_changed in English and Spanish. */

// Thursday 2026-12-10 15:00 UTC = 10:00 AM EST in New York.
const start = new Date("2026-12-10T15:00:00Z");
const end = new Date("2026-12-10T15:30:00Z");

const changed = (over: Partial<HostChangedEmailData> = {}): HostChangedEmailData => ({
  locale: "en",
  inviteeName: "Pat Smith",
  eventName: "Funding consultation",
  start,
  end,
  timezone: "America/New_York",
  hostNames: ["Bob New"],
  partnerName: "Acme ISO",
  locationType: "teams",
  locationDetail: null,
  onlineMeetingUrl: "https://teams.microsoft.com/l/meetup-join/new",
  manageUrl: "https://book.example.com/b/token",
  bookAgainUrl: null,
  logoUrl: "https://book.example.com/brand/btc-logo.png",
  newHostName: "Bob New",
  primaryChanged: true,
  organizerName: "Bob New",
  ...over,
});

function placeholders(text: string): string[] {
  return [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
}

describe("email.hostChanged catalogs", () => {
  it("have the same keys and placeholders in English and Spanish", () => {
    const enTree = (en as { email: { hostChanged: Record<string, string> } }).email.hostChanged;
    const esTree = (es as { email: { hostChanged: Record<string, string> } }).email.hostChanged;
    expect(Object.keys(enTree).sort()).toEqual(["body", "bodyCoHost", "heading", "invitation", "invitationUpdated", "preview", "subject"]);
    expect(Object.keys(esTree).sort()).toEqual(Object.keys(enTree).sort());
    for (const key of Object.keys(enTree)) expect(placeholders(esTree[key]), key).toEqual(placeholders(enTree[key]));
  });
});

describe("booking_host_changed", () => {
  it("tells the invitee about the new host, the unchanged time, the join link and the manage link", async () => {
    const r = await renderHostChangedEmail(changed());
    expect(r.subject).toBe("New host: Funding consultation on Thursday, December 10, 2026");
    expect(r.html).toContain("Your meeting has a new host");
    expect(r.text).toContain("Hello Pat Smith,");
    expect(r.text).toContain("Bob New is now your host. The time of your meeting has not changed.");
    expect(r.text).toContain("You will receive a new calendar invitation from Bob New; the earlier invitation is cancelled.");
    expect(r.text).toContain("Thursday, December 10, 2026, 10:00 AM – 10:30 AM");
    expect(r.html).toContain('href="https://teams.microsoft.com/l/meetup-join/new"');
    expect(r.html).toContain("Join Microsoft Teams meeting");
    expect(r.html).toContain('href="https://book.example.com/b/token"');
    expect(r.text).toContain("Reschedule or cancel");
  });

  it("puts the zone after the time in the preview", () => {
    expect(hostChangedSubject(changed()).preview).toBe("Your meeting on Thursday, December 10, 2026 at 10:00 AM EST has a new host: Bob New.");
  });

  it("says the organizer sends an updated invitation when a co-host changed", async () => {
    const r = await renderHostChangedEmail(changed({ primaryChanged: false, newHostName: "Cy Third", organizerName: "Ann Primary", hostNames: ["Ann Primary", "Cy Third"] }));
    expect(r.text).toContain("Cy Third now joins your meeting as a host. The time of your meeting has not changed.");
    expect(r.text).toContain("Ann Primary will send you an updated calendar invitation.");
    expect(r.text).not.toContain("earlier invitation is cancelled");
  });

  it("renders Spanish", async () => {
    const r = await renderHostChangedEmail(changed({ locale: "es" }));
    expect(r.subject).toBe("Nuevo anfitrión: Funding consultation el jueves, 10 de diciembre de 2026");
    expect(r.html).toContain('lang="es"');
    expect(r.html).toContain("Su reunión tiene un nuevo anfitrión");
    expect(r.text).toContain("Bob New es ahora su anfitrión. El horario de su reunión no ha cambiado.");
    expect(r.text).toContain("Recibirá una nueva invitación de calendario de Bob New; la invitación anterior queda cancelada.");
    expect(r.text).toContain("Reprogramar o cancelar");
  });

  it("points to the host's invitation while the Teams link is not there yet, and leaves out a missing manage link", async () => {
    const r = await renderHostChangedEmail(changed({ onlineMeetingUrl: null, manageUrl: null }));
    expect(r.text).toContain("The calendar invitation from your host includes the Microsoft Teams link.");
    expect(r.text).not.toContain("Reschedule or cancel");
  });

  it("escapes names", async () => {
    const r = await renderHostChangedEmail(changed({ newHostName: "<script>x</script>", organizerName: "<b>o</b>" }));
    expect(r.html).not.toContain("<script>");
    expect(r.html).toContain("&lt;script&gt;");
  });
});

describe("host_booking_assigned", () => {
  const assigned = (over: Partial<HostAssignedData> = {}): HostAssignedData => ({
    hostName: "Bob New",
    actorName: "Ada Admin",
    selfAssigned: false,
    eventName: "Funding consultation",
    start,
    end,
    timezone: "America/Los_Angeles",
    inviteeName: "Pat Smith",
    inviteeEmail: "pat@example.com",
    inviteePhone: "(212) 555-0142",
    inviteeTimezone: "America/Chicago",
    answers: [{ label: "Monthly revenue", value: "90k" }],
    bookingUrl: "https://book.example.com/bookings/1",
    logoUrl: "https://book.example.com/brand/btc-logo.png",
    ...over,
  });

  it("is the new meeting notice, headed with who assigned it, in the host's zone", async () => {
    const r = await renderHostAssigned(assigned());
    expect(r.subject).toBe("Assigned to you: Funding consultation with Pat Smith on Thursday, December 10, 2026");
    expect(hostAssignedSubject(assigned()).preview).toBe("Pat Smith, Thursday, December 10, 2026 at 7:00 AM PST");
    expect(r.html).toContain("A meeting was assigned to you by Ada Admin");
    expect(r.text).toContain("Hi Bob New,");
    expect(r.text).toContain("Thursday, December 10, 2026, 7:00 AM – 7:30 AM (Pacific Standard Time)");
    // The same details as the "New meeting booked" notice.
    for (const detail of ["Pat Smith <pat@example.com>", "(212) 555-0142", "America/Chicago", "Monthly revenue", "90k"]) expect(r.text).toContain(detail);
    expect(r.html).toContain('href="https://book.example.com/bookings/1"');
  });

  it("is worded for a team admin who assigned the meeting to themselves", async () => {
    const r = await renderHostAssigned(assigned({ selfAssigned: true, actorName: "Bob New" }));
    expect(r.html).toContain("You assigned this meeting to yourself");
    expect(r.html).not.toContain("assigned to you by");
  });
});

describe("host_booking_removed", () => {
  const removed = (over: Partial<HostRemovedData> = {}): HostRemovedData => ({
    hostName: "Ann Old",
    eventName: "Funding consultation",
    start,
    end,
    timezone: "America/Chicago",
    newHostName: "Bob New",
    actorName: "Ada Admin",
    dashboardUrl: "https://book.example.com/dashboard",
    logoUrl: "https://book.example.com/brand/btc-logo.png",
    ...over,
  });

  it("names the page, time in the host's zone, new host and who made the change", async () => {
    const r = await renderHostRemoved(removed());
    expect(r.subject).toBe("Removed: Funding consultation on Thursday, December 10, 2026");
    expect(r.html).toContain("You were removed from a meeting");
    expect(r.text).toContain("Hi Ann Old,");
    expect(r.text).toContain("Thursday, December 10, 2026, 9:00 AM – 9:30 AM (Central Standard Time)");
    expect(r.text).toContain("Bob New");
    expect(r.text).toContain("Ada Admin");
    expect(r.html).toContain('href="https://book.example.com/dashboard"');
  });

  it("has no field for merchant details", async () => {
    // HostRemovedData has no invitee fields; extra properties are not rendered.
    const r = await renderHostRemoved(removed({ ...({ inviteeName: "Pat Smith", inviteeEmail: "pat@example.com", answers: [{ label: "x", value: "90k" }] } as object) }));
    for (const secret of ["Pat Smith", "pat@example.com", "90k", "Invitee"]) {
      expect(r.subject + r.html + r.text).not.toContain(secret);
    }
  });

  it("leaves out the new host when there is none", async () => {
    const r = await renderHostRemoved(removed({ newHostName: null }));
    expect(r.text).not.toContain("New host");
  });
});
