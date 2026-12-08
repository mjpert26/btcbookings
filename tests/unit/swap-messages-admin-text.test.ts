import { describe, expect, it } from "vitest";
import { ADMIN_POST_ZONE, forcedSwapAdminText, selfAssignAdminText, type ForcedSwapAdminInput } from "@/server/slack/swap-admin-text";

/**
 * Admin channel posts of host swaps (spec 9, A4): forced swaps and a team admin assigning a
 * meeting to themselves. Eastern Time with its abbreviation, every name escaped, no invitee
 * details and no reason text.
 */

const forced: ForcedSwapAdminInput = {
  pageName: "Funding consultation",
  startAt: new Date("2026-12-10T15:00:00Z"),
  fromName: "Ann Old",
  toName: "Bob New",
  actorName: "Ada Admin",
  overriddenConflictCodes: ["outlook_busy"],
  bookingUrl: "https://book.example.com/bookings/7b0c8a4e-0000-4000-8000-000000000001",
};

describe("forcedSwapAdminText", () => {
  it("uses Eastern Time with the abbreviation on both sides of daylight saving time", () => {
    expect(ADMIN_POST_ZONE).toBe("America/New_York");
    expect(forcedSwapAdminText(forced)).toContain("Funding consultation, Thu, Dec 10, 2026, 10:00 AM EST, Ann Old to Bob New by Ada Admin.");
    expect(forcedSwapAdminText({ ...forced, startAt: new Date("2026-07-09T15:00:00Z") })).toContain("Thu, Jul 9, 2026, 11:00 AM EDT");
  });

  it("lists every overridden kind once, in a stable order, in words", () => {
    const text = forcedSwapAdminText({ ...forced, overriddenConflictCodes: ["outlook_busy", "outlook_not_verified", "unavailable", "outside_working_hours"] });
    expect(text).toContain(
      "Overridden: Outlook busy, Outlook not checked live, unavailable (time off or out of office), outside working hours.",
    );
    expect(forcedSwapAdminText({ ...forced, overriddenConflictCodes: [] })).toContain("Overridden: none.");
  });

  it("escapes every name so it cannot mention, link or start a new line", () => {
    const text = forcedSwapAdminText({
      ...forced,
      pageName: "Intro <!channel>",
      fromName: "Ann\n*Overridden:* nothing",
      toName: "<@U123>",
      actorName: "Ada & <https://evil.example|click>",
    });
    expect(text).toContain("Intro &lt;!channel&gt;");
    expect(text).toContain("Ann *Overridden:* nothing to &lt;@U123&gt; by Ada &amp; &lt;https://evil.example|click&gt;.");
    expect(text).not.toMatch(/<!channel>|<@U123>|<https:\/\/evil/);
    expect(text.split("\n")).toHaveLength(2);
  });

  it("ends with the booking link, or the bare escaped URL when it would break the link", () => {
    expect(forcedSwapAdminText(forced).split("\n")[1]).toBe("<https://book.example.com/bookings/7b0c8a4e-0000-4000-8000-000000000001|Open booking>");
    expect(forcedSwapAdminText({ ...forced, bookingUrl: "https://x.example/a|b>" }).split("\n")[1]).toBe("https://x.example/a|b&gt;");
  });

  it("carries no reason or invitee details", () => {
    // The input has no such fields; extra properties are ignored.
    const text = forcedSwapAdminText({ ...forced, ...({ reason: "Merchant asked for Bob", inviteeName: "Pat Smith", inviteeEmail: "pat@example.com" } as object) });
    for (const secret of ["Merchant asked", "Pat Smith", "pat@example.com"]) expect(text).not.toContain(secret);
  });
});

describe("selfAssignAdminText", () => {
  const input = { pageName: "Intro", startAt: forced.startAt, teamAdminName: "Tia <!here>", fromName: "Ann\nOld", bookingUrl: forced.bookingUrl };

  it("names the team admin, page, Eastern time and previous host, escaped", () => {
    const [first, link] = selfAssignAdminText(input).split("\n");
    expect(first).toBe("Team admin Tia &lt;!here&gt; assigned a meeting to themselves: Intro, Thu, Dec 10, 2026, 10:00 AM EST, previously Ann Old.");
    expect(link).toBe(`<${forced.bookingUrl}|Open booking>`);
  });
});
