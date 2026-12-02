import { describe, expect, it } from "vitest";
import {
  bookingNoticeText,
  describeLocation,
  formatNoticeTime,
  HOST_DM_REMINDER_OFFSET_MIN,
  hostReminderText,
  slackText,
  type BookingNoticeData,
} from "@/server/slack/booking-notice-text";

const base: BookingNoticeData = {
  eventName: "Funding consultation",
  partnerName: "Acme ISO",
  hostNames: ["Dana Host"],
  timezone: "America/Los_Angeles",
  start: new Date("2026-12-08T18:00:00Z"),
  previousStart: null,
  inviteeName: "Pat Smith",
  company: "Pat's Pizza",
  location: { text: "Join Microsoft Teams meeting", url: "https://teams.microsoft.com/l/meetup-join/abc" },
  cancelledBy: null,
  bookingUrl: "https://book.example.com/bookings/7b0c8a4e-0000-4000-8000-000000000001",
};

describe("slackText", () => {
  it("escapes Slack control characters so values cannot form links or mentions", () => {
    expect(slackText("<!channel> & <@U123> <https://evil.example|click>")).toBe(
      "&lt;!channel&gt; &amp; &lt;@U123&gt; &lt;https://evil.example|click&gt;",
    );
    expect(slackText("A&B")).toBe("A&amp;B");
  });

  it("keeps a value on one line so it cannot pose as another field", () => {
    expect(slackText("Pat\n*Host:* Mallory\r\n\tX")).toBe("Pat *Host:* Mallory X");
    expect(slackText("a\u2028b\u0000c")).toBe("a b c");
  });

  it("trims and shortens long values", () => {
    expect(slackText("  spaced   out  ")).toBe("spaced out");
    const long = slackText("x".repeat(500));
    expect(long.length).toBe(200);
    expect(long.endsWith("…")).toBe(true);
  });
});

describe("formatNoticeTime", () => {
  it("shows the time in the given zone with its abbreviation", () => {
    expect(formatNoticeTime(new Date("2026-12-08T18:00:00Z"), "America/Los_Angeles")).toBe("Tue, Dec 8, 2026, 10:00 AM PST");
    expect(formatNoticeTime(new Date("2026-12-08T18:00:00Z"), "America/New_York")).toBe("Tue, Dec 8, 2026, 1:00 PM EST");
    expect(formatNoticeTime(new Date("2026-07-08T18:00:00Z"), "America/New_York")).toBe("Wed, Jul 8, 2026, 2:00 PM EDT");
  });

  it("falls back to UTC for an unknown zone", () => {
    expect(formatNoticeTime(new Date("2026-12-08T18:00:00Z"), "Not/AZone")).toBe("Tue, Dec 8, 2026, 6:00 PM UTC");
  });
});

describe("describeLocation", () => {
  const b = { location_detail: null, online_meeting_url: null, invitee_phone: null };
  it("links the Teams meeting once Outlook has created it", () => {
    expect(describeLocation({ ...b, location_type: "teams", online_meeting_url: "https://teams.example/join" })).toEqual({
      text: "Join Microsoft Teams meeting",
      url: "https://teams.example/join",
    });
    expect(describeLocation({ ...b, location_type: "teams" })).toEqual({ text: "Microsoft Teams (link in the Outlook invitation)", url: null });
  });

  it("describes phone, in-person and custom locations", () => {
    expect(describeLocation({ ...b, location_type: "phone", invitee_phone: "(212) 555-0142" }).text).toBe("Phone call to (212) 555-0142");
    expect(describeLocation({ ...b, location_type: "phone" }).text).toBe("Phone call");
    expect(describeLocation({ ...b, location_type: "in_person", location_detail: "1 Main St" }).text).toBe("1 Main St");
    expect(describeLocation({ ...b, location_type: "custom" }).text).toBe("See the booking");
  });
});

describe("bookingNoticeText", () => {
  it("formats a new booking like the Calendly channel post", () => {
    expect(bookingNoticeText("created", base)).toBe(
      [
        ":calendar: *New booking: Funding consultation (Acme ISO)*",
        "*Host:* Dana Host",
        "*When:* Tue, Dec 8, 2026, 10:00 AM PST",
        "*Invitee:* Pat Smith (Pat's Pizza)",
        "*Location:* <https://teams.microsoft.com/l/meetup-join/abc|Join Microsoft Teams meeting>",
        "<https://book.example.com/bookings/7b0c8a4e-0000-4000-8000-000000000001|Open booking>",
      ].join("\n"),
    );
  });

  it("shows the previous time for a reschedule and the new host for a reassignment", () => {
    const text = bookingNoticeText("rescheduled", { ...base, previousStart: new Date("2026-12-07T18:00:00Z") });
    expect(text.split("\n")[0]).toBe(":arrows_counterclockwise: *Booking rescheduled: Funding consultation (Acme ISO)*");
    expect(text).toContain("*Was:* Mon, Dec 7, 2026, 10:00 AM PST");
    const moved = bookingNoticeText("reassigned", { ...base, hostNames: ["Riley New"] });
    expect(moved.split("\n")[0]).toBe(":twisted_rightwards_arrows: *Booking reassigned: Funding consultation (Acme ISO)*");
    expect(moved).toContain("*Host:* Riley New");
    expect(moved).not.toContain("*Was:*");
  });

  it("says who cancelled and leaves out the meeting link", () => {
    const text = bookingNoticeText("cancelled", { ...base, cancelledBy: "invitee" });
    expect(text.split("\n")[0]).toBe(":x: *Booking cancelled: Funding consultation (Acme ISO)*");
    expect(text).toContain("*Cancelled by:* the invitee");
    expect(text).not.toContain("*Location:*");
    expect(text).not.toContain("teams.microsoft.com");
  });

  it("omits the partner and company when there are none and lists every collective host", () => {
    const text = bookingNoticeText("created", { ...base, partnerName: null, company: null, hostNames: ["Ann", "Bob"] });
    expect(text.split("\n")[0]).toBe(":calendar: *New booking: Funding consultation*");
    expect(text).toContain("*Hosts:* Ann, Bob");
    expect(text).toContain("*Invitee:* Pat Smith\n");
  });

  it("escapes every person-provided value", () => {
    const text = bookingNoticeText("created", {
      ...base,
      eventName: "Intro <!here>",
      partnerName: "A&B <ISO>",
      hostNames: ["<@U999>"],
      inviteeName: "Eve\n*Host:* Mallory <https://evil.example|click>",
      company: "<!channel>",
      location: { text: "Room <5>", url: null },
    });
    expect(text).not.toMatch(/<!|<@|<https:\/\/evil/);
    expect(text).toContain(":calendar: *New booking: Intro &lt;!here&gt; (A&amp;B &lt;ISO&gt;)*");
    expect(text).toContain("*Host:* &lt;@U999&gt;");
    expect(text).toContain("*Invitee:* Eve *Host:* Mallory &lt;https://evil.example|click&gt; (&lt;!channel&gt;)");
    expect(text).toContain("*Location:* Room &lt;5&gt;");
    // Exactly one line per field: the invitee name did not add a line.
    expect(text.split("\n")).toHaveLength(6);
  });

  it("never links a location URL that is not https or would break the link syntax", () => {
    expect(bookingNoticeText("created", { ...base, location: { text: "Join", url: "javascript:alert(1)" } })).toContain("*Location:* Join\n");
    expect(bookingNoticeText("created", { ...base, location: { text: "Join", url: "https://x.example/a|b" } })).toContain(
      "*Location:* https://x.example/a|b",
    );
  });

  it("contains no manage link, email or phone unless the phone is the meeting location", () => {
    const text = bookingNoticeText("created", base);
    expect(text).not.toMatch(/\/b\/|@/);
  });
});

describe("hostReminderText", () => {
  it("matches the Calendly 5 minute reminder", () => {
    expect(HOST_DM_REMINDER_OFFSET_MIN).toBe(5);
    expect(hostReminderText(base, 5)).toBe(
      [
        ":alarm_clock: *Meeting in 5 minutes: Funding consultation (Acme ISO)*",
        "*When:* Tue, Dec 8, 2026, 10:00 AM PST",
        "*Invitee:* Pat Smith (Pat's Pizza)",
        "*Location:* <https://teams.microsoft.com/l/meetup-join/abc|Join Microsoft Teams meeting>",
        "<https://book.example.com/bookings/7b0c8a4e-0000-4000-8000-000000000001|Open booking>",
      ].join("\n"),
    );
    expect(hostReminderText(base, 1).split("\n")[0]).toBe(":alarm_clock: *Meeting in 1 minute: Funding consultation (Acme ISO)*");
  });
});
