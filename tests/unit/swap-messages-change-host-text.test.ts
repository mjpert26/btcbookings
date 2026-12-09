import { describe, expect, it } from "vitest";
import { HARD_BLOCKS, SWAP_ERROR_STATUS, type SoftConflict, type SwapErrorCode } from "@/lib/host-swap";
import {
  conflictLine,
  HARD_BLOCK_TEXT,
  repNoShowNote,
  salesforceOwnerNote,
  SHORT_NOTICE_NOTE,
  swapErrorText,
} from "@/lib/change-host-text";

/** Words of the Change host dialog (spec 2.1, 2.2 and 2.7). */

const ZONE = "America/New_York";

describe("hard blocks and errors", () => {
  it("word every hard block in a full sentence", () => {
    for (const code of HARD_BLOCKS) expect(HARD_BLOCK_TEXT[code], code).toMatch(/^[A-Z].+\.$/);
    expect(HARD_BLOCK_TEXT.host_double_booked).toBe("This person has another BTC Scheduler meeting at this time.");
    expect(HARD_BLOCK_TEXT.host_changed).toBe("The host changed since this dialog opened. Reload the page and try again.");
  });

  it("word every swap error code", () => {
    for (const code of Object.keys(SWAP_ERROR_STATUS) as SwapErrorCode[]) expect(swapErrorText(code), code).toMatch(/^[A-Z].+\.$/);
    expect(swapErrorText("target_no_calendar")).toBe(HARD_BLOCK_TEXT.target_no_calendar);
    expect(swapErrorText("host_unavailable")).toBe("The new host is not free at this time. Check availability again.");
  });

  it("falls back for a code it does not know", () => {
    expect(swapErrorText("something_new")).toBe("The host could not be changed. Try again.");
  });
});

describe("conflict lines", () => {
  const range = { start: "2026-12-10T15:00:00Z", end: "2026-12-10T15:30:00Z" };

  it("show Outlook busy blocks with their kind and times in the viewer's zone", () => {
    expect(conflictLine({ code: "outlook_busy", ...range, showAs: "busy" }, ZONE)).toBe("Busy in Outlook: Thu, Dec 10, 10:00 AM – 10:30 AM EST");
    expect(conflictLine({ code: "outlook_busy", ...range, showAs: "tentative" }, ZONE)).toBe("Tentative in Outlook: Thu, Dec 10, 10:00 AM – 10:30 AM EST");
    expect(conflictLine({ code: "outlook_busy", ...range, showAs: "workingElsewhere" }, "America/Chicago")).toBe(
      "Working elsewhere in Outlook: Thu, Dec 10, 9:00 AM – 9:30 AM CST",
    );
  });

  it("use daylight saving time abbreviations in summer", () => {
    expect(conflictLine({ code: "time_off", start: "2026-07-09T13:00:00Z", end: "2026-07-09T21:00:00Z" }, ZONE)).toBe(
      "Time off: Thu, Jul 9, 9:00 AM – 5:00 PM EDT",
    );
  });

  it("show both days of a range that crosses midnight", () => {
    expect(conflictLine({ code: "out_of_office", start: "2026-12-10T14:00:00Z", end: "2026-12-12T22:00:00Z" }, ZONE)).toBe(
      "Out of office: Thu, Dec 10, 9:00 AM – Sat, Dec 12, 5:00 PM EST",
    );
  });

  it("show unavailable without times, and the other conflicts in words", () => {
    const words: [SoftConflict, string][] = [
      [{ code: "unavailable" }, "Unavailable (time off or out of office)"],
      [{ code: "outlook_not_verified" }, "Could not check Outlook live; the last saved calendar was used"],
      [{ code: "outside_working_hours" }, "Outside working hours"],
    ];
    for (const [c, text] of words) expect(conflictLine(c, ZONE)).toBe(text);
  });
});

describe("notes", () => {
  it("explain the rep no-show exemption for a forced or late change", () => {
    expect(repNoShowNote("Bob New", "late")).toBe("Bob New will not be checked for a rep no-show on this meeting, because it starts in less than 2 hours.");
    expect(repNoShowNote("Bob New", "forced")).toBe("If you assign anyway, Bob New will not be checked for a rep no-show on this meeting.");
  });

  it("name the new Salesforce Lead owner and warn about short notice", () => {
    expect(salesforceOwnerNote("Bob New")).toBe("The Salesforce Lead owner will change to Bob New.");
    expect(SHORT_NOTICE_NOTE).toBe("The meeting starts in less than 15 minutes. The merchant may not see the new invitation in time.");
  });
});
