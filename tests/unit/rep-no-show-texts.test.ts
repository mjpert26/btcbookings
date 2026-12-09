import { describe, expect, it } from "vitest";
import { repNoShowAdminPostKey, repNoShowAdminText } from "@/server/no-shows/admin-post";
import { repNoShowDmText } from "@/server/slack/dm-rep-no-show";

/**
 * Slack texts of a notify-mode rep no-show (spec 9): the rep's DM in the rep's zone and the admin
 * channel post in Eastern Time. Person-supplied values are escaped and kept on one line; no
 * invitee contact details ever appear.
 */

const URL_ = "https://book.example.com/bookings/3f1c2b8e-6a51-4f0e-9a43-6e1f6b2f5a10";

describe("repNoShowDmText", () => {
  it("uses the spec 9 wording, the rep's zone and the booking link", () => {
    const text = repNoShowDmText({
      startAt: new Date("2026-12-10T15:00:00Z"),
      timezone: "America/Chicago",
      pageName: "Intro Call",
      inviteeName: "Jane Merchant",
      bookingUrl: URL_,
    });
    expect(text).toBe(
      "Rep no-show recorded for your meeting on Thu, Dec 10, 2026, 9:00 AM CST (Intro Call, Jane Merchant). " +
        "Thirty minutes after the scheduled end the Salesforce Lead still said Meeting Booked and its Status and Status Detail had not changed since the start. " +
        "If the meeting took place, update the Lead and tell your admin.\n" +
        `<${URL_}|Open booking>`,
    );
  });

  it("escapes names and keeps them on one line", () => {
    const text = repNoShowDmText({
      startAt: new Date("2026-12-10T15:00:00Z"),
      timezone: "America/New_York",
      pageName: "Intro <!here>",
      inviteeName: "Jane & Co\nApproved: yes",
      bookingUrl: URL_,
    });
    expect(text).toContain("(Intro &lt;!here&gt;, Jane &amp; Co Approved: yes)");
    expect(text.split("\n")).toHaveLength(2);
  });

  it("names the zone abbreviation across the DST transitions", () => {
    const at = (iso: string) => repNoShowDmText({ startAt: new Date(iso), timezone: "America/New_York", pageName: "P", inviteeName: "I", bookingUrl: URL_ });
    expect(at("2026-11-01T05:30:00Z")).toContain("Sun, Nov 1, 2026, 1:30 AM EDT");
    expect(at("2026-11-01T06:30:00Z")).toContain("Sun, Nov 1, 2026, 1:30 AM EST");
    expect(at("2027-03-14T07:30:00Z")).toContain("Sun, Mar 14, 2027, 3:30 AM EDT");
  });
});

describe("repNoShowAdminText", () => {
  it("names the rep, the page and the Eastern time, without invitee details", () => {
    const text = repNoShowAdminText({ repName: "Rob <Rep>", pageName: "Intro Call", startAt: new Date("2026-12-10T15:00:00Z"), bookingUrl: URL_ });
    expect(text).toBe(`Rep no-show: Rob &lt;Rep&gt;, Intro Call, Thu, Dec 10, 2026, 10:00 AM EST.\n<${URL_}|Open booking>`);
  });

  it("is keyed by the rep no-show", () => {
    expect(repNoShowAdminPostKey("9d2f7a43-1c55-4c47-8b7e-0f2a1e3d4c5b")).toBe("9d2f7a43-1c55-4c47-8b7e-0f2a1e3d4c5b:admin_post");
  });
});
