import { describe, expect, it } from "vitest";
import { bookingNoticeText, type BookingNoticeData } from "@/server/slack/booking-notice-text";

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
