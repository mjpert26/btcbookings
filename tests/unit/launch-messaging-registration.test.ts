import { describe, expect, it } from "vitest";
import { handleSlackDm } from "@/server/slack/dm-jobs";
import { forcedSwapAdminText, selfAssignAdminText } from "@/server/slack/swap-admin-text";

/**
 * Registration points of messages and the swap service (work package A): new Slack DM templates
 * are parsed and routed to their modules, the swap admin texts exist with their final
 * signatures, and malformed DM payloads are refused.
 */

const BOOKING = "3f1c2b8e-6a51-4f0e-9a43-6e1f6b2f5a10";
const USER = "9d2f7a43-1c55-4c47-8b7e-0f2a1e3d4c5b";

describe("Slack DM templates", () => {
  it("reject a rep_no_show payload without noShowId", async () => {
    const log = () => {};
    await expect(handleSlackDm({ id: "j3", payload: { template: "rep_no_show", bookingId: BOOKING, userId: USER } }, { log })).rejects.toThrow(
      /Invalid slack_dm_send payload/,
    );
  });
});

describe("swap admin channel texts", () => {
  const startAt = new Date("2026-12-10T15:00:00Z");

  it("names page, Eastern time, hosts, actor and overridden kinds, escaped", () => {
    const text = forcedSwapAdminText({
      pageName: "Intro <call>",
      startAt,
      fromName: "Ann & Co",
      toName: "Bob",
      actorName: "Ada Admin",
      overriddenConflictCodes: ["outlook_busy", "unavailable"],
      bookingUrl: "https://book.example.com/bookings/1",
    });
    expect(text).toContain("Host change with Assign anyway: Intro &lt;call&gt;, Thu, Dec 10, 2026, 10:00 AM EST, Ann &amp; Co to Bob by Ada Admin.");
    expect(text).toContain("Overridden: Outlook busy, unavailable (time off or out of office).");
    expect(text).toContain("<https://book.example.com/bookings/1|Open booking>");
  });

  it("reports a team admin assigning a meeting to themselves", () => {
    expect(selfAssignAdminText({ pageName: "Intro", startAt, teamAdminName: "Tia", fromName: "Ann", bookingUrl: "https://book.example.com/bookings/1" })).toMatch(
      /^Team admin Tia assigned a meeting to themselves: Intro, Thu, Dec 10, 2026, 10:00 AM EST, previously Ann\./,
    );
  });
});
