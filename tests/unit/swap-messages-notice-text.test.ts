import { describe, expect, it } from "vitest";
import { bookingNoticeText, bookingRemovedText, type BookingNoticeData } from "@/server/slack/booking-notice-text";

/** Slack booking notices after a host change (spec 9): "previously <name>". */

const base: BookingNoticeData = {
  eventName: "Funding consultation",
  partnerName: "Acme ISO",
  hostNames: ["Bob New"],
  timezone: "America/New_York",
  start: new Date("2026-12-10T15:00:00Z"),
  previousStart: null,
  inviteeName: "Pat Smith",
  company: null,
  location: { text: "Phone call", url: null },
  cancelledBy: null,
  bookingUrl: "https://book.example.com/bookings/7b0c8a4e-0000-4000-8000-000000000001",
};

describe("reassigned notice", () => {
  it("names the previous host after the host line", () => {
    const lines = bookingNoticeText("reassigned", { ...base, previousHostName: "Ann Old" }).split("\n");
    expect(lines[0]).toBe(":twisted_rightwards_arrows: *Booking reassigned: Funding consultation (Acme ISO)*");
    expect(lines[1]).toBe("*Host:* Bob New");
    expect(lines[2]).toBe("*Previously:* Ann Old");
  });

  it("escapes the previous host's name and keeps it on one line", () => {
    const text = bookingNoticeText("reassigned", { ...base, previousHostName: "Ann <!here>\n*Host:* Mallory" });
    expect(text).toContain("*Previously:* Ann &lt;!here&gt; *Host:* Mallory");
    expect(text).not.toContain("<!here>");
  });

  it("has no previously line without a previous host", () => {
    expect(bookingNoticeText("reassigned", base)).not.toContain("Previously");
    expect(bookingNoticeText("reassigned", { ...base, previousHostName: null })).not.toContain("Previously");
  });

  it("leaves other events unchanged", () => {
    for (const event of ["created", "rescheduled", "cancelled"] as const) {
      expect(bookingNoticeText(event, { ...base, previousHostName: "Ann Old" })).not.toContain("Previously");
    }
  });
});

describe("booking_removed direct message", () => {
  const removed = {
    eventName: "Funding consultation",
    start: new Date("2026-12-10T15:00:00Z"),
    timezone: "America/Chicago",
    newHostName: "Bob New",
  };

  it("says which meeting, when in the recipient's zone, and who the new host is", () => {
    expect(bookingRemovedText(removed)).toBe("You were removed from Funding consultation on Thu, Dec 10, 2026, 9:00 AM CST. New host: Bob New.");
  });

  it("escapes the page and host names", () => {
    const text = bookingRemovedText({ ...removed, eventName: "Intro <!channel>", newHostName: "Bob & <@U1>\nX" });
    expect(text).toBe("You were removed from Intro &lt;!channel&gt; on Thu, Dec 10, 2026, 9:00 AM CST. New host: Bob &amp; &lt;@U1&gt; X.");
  });

  it("leaves out the new host when there is none", () => {
    expect(bookingRemovedText({ ...removed, newHostName: null })).toBe("You were removed from Funding consultation on Thu, Dec 10, 2026, 9:00 AM CST.");
  });

  it("takes no invitee details", () => {
    // The input type has no invitee fields; extra properties are not rendered.
    const text = bookingRemovedText({ ...removed, ...({ inviteeName: "Pat Smith", inviteeEmail: "pat@example.com" } as object) });
    expect(text).not.toContain("Pat");
    expect(text).not.toContain("@example.com");
  });
});
