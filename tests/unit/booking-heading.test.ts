import { describe, expect, it } from "vitest";
import { bookingHeading } from "@/components/public/booking-state";

describe("booking page heading", () => {
  const view = (status: "confirmed" | "cancelled" | "rescheduled", hasEnded: boolean) => ({ status, hasEnded });
  const plain = { isNew: false, updated: false };

  it("says the meeting took place only after it ended, not while it is happening", () => {
    expect(bookingHeading(view("confirmed", false), plain)).toBe("view");
    expect(bookingHeading(view("confirmed", true), plain)).toBe("ended");
  });

  it("keeps the other states", () => {
    expect(bookingHeading(view("cancelled", false), plain)).toBe("cancelled");
    expect(bookingHeading(view("rescheduled", true), plain)).toBe("rescheduled");
    expect(bookingHeading(view("confirmed", false), { isNew: true, updated: false })).toBe("booked");
    expect(bookingHeading(view("confirmed", false), { isNew: false, updated: true })).toBe("updated");
  });
});
