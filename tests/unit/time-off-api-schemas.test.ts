import { describe, expect, it } from "vitest";
import { createTimeOffSchema, listTimeOffSchema, toApiBlock, toApiOverlap } from "@/server/api/services/timeOff";

/** Input schemas and answer shapes of the time off API (spec 5). */

const USER = "4b0f6a0e-8f0e-4c55-9a43-6f3f3f0b8d11";

describe("listTimeOffSchema", () => {
  it("defaults to the first 50 blocks", () => {
    expect(listTimeOffSchema.parse({})).toEqual({ limit: 50, offset: 0 });
  });

  it("takes a user id, a limit of 1 to 200 and an offset of 0 to 10000", () => {
    expect(listTimeOffSchema.parse({ userId: USER, limit: 200, offset: 10000 })).toEqual({ userId: USER, limit: 200, offset: 10000 });
    for (const bad of [{ limit: 0 }, { limit: 201 }, { limit: 1.5 }, { offset: -1 }, { offset: 10001 }, { userId: "someone" }]) {
      expect(listTimeOffSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });
});

describe("createTimeOffSchema", () => {
  const allDay = { userId: USER, allDay: true, startDate: "2026-12-24" };

  it("accepts an all-day block and a time window", () => {
    expect(createTimeOffSchema.parse({ ...allDay, endDate: "2026-12-26", note: "Holiday", idempotencyKey: "holiday-2026" })).toEqual({
      ...allDay,
      endDate: "2026-12-26",
      note: "Holiday",
      idempotencyKey: "holiday-2026",
    });
    const window = { userId: USER, allDay: false, startDate: "2026-12-24", startTime: "09:00", endTime: "12:30", note: null };
    expect(createTimeOffSchema.parse(window)).toEqual(window);
  });

  it("is strict: unknown fields are refused", () => {
    const res = createTimeOffSchema.safeParse({ ...allDay, startsAt: "2026-12-24T00:00:00Z" });
    expect(res.success).toBe(false);
  });

  it("requires the user, allDay and the start date", () => {
    const res = createTimeOffSchema.safeParse({});
    expect(res.success).toBe(false);
    const fields = new Set(res.error!.issues.map((i) => i.path.join(".")));
    expect([...fields].sort()).toEqual(["allDay", "startDate", "userId"]);
  });

  it("takes dates as YYYY-MM-DD and times as 24-hour HH:MM", () => {
    for (const bad of [
      { ...allDay, startDate: "12/24/2026" },
      { ...allDay, startDate: "2026-12-24T00:00:00Z" },
      { ...allDay, endDate: "2026-1-2" },
      { ...allDay, allDay: false, startTime: "9:00", endTime: "12:00" },
      { ...allDay, allDay: false, startTime: "09:00", endTime: "24:00" },
      { ...allDay, allDay: false, startTime: "09:00:00", endTime: "12:00" },
      { ...allDay, allDay: "yes" },
    ]) {
      expect(createTimeOffSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });

  it("limits the note to 200 characters and the idempotency key to 8 to 200", () => {
    expect(createTimeOffSchema.safeParse({ ...allDay, note: "n".repeat(200) }).success).toBe(true);
    expect(createTimeOffSchema.safeParse({ ...allDay, note: "n".repeat(201) }).success).toBe(false);
    expect(createTimeOffSchema.safeParse({ ...allDay, idempotencyKey: "k".repeat(8) }).success).toBe(true);
    expect(createTimeOffSchema.safeParse({ ...allDay, idempotencyKey: "k".repeat(200) }).success).toBe(true);
    expect(createTimeOffSchema.safeParse({ ...allDay, idempotencyKey: "k".repeat(7) }).success).toBe(false);
    expect(createTimeOffSchema.safeParse({ ...allDay, idempotencyKey: "k".repeat(201) }).success).toBe(false);
  });
});

describe("answer shapes", () => {
  const stored = {
    id: "9d7c7a52-3d9f-4b8e-8f87-5a3f0b0b5a01",
    userId: USER,
    userName: "Ana Lopez",
    startsAt: new Date("2026-12-24T05:00:00Z"),
    endsAt: new Date("2026-12-25T05:00:00Z"),
    allDay: true,
    timezone: "America/New_York",
    note: "Holiday",
    createdBy: "0c6f7f0e-1c55-4b8a-9a43-6f3f3f0b8d22",
    createdByName: "Mike Perticone",
    createdAt: new Date("2026-12-08T15:00:00Z"),
  };

  it("gives a block with ISO UTC times, the zone used and exactly the spec's fields", () => {
    expect(toApiBlock(stored, { showNote: true })).toEqual({
      id: stored.id,
      userId: USER,
      userName: "Ana Lopez",
      start: "2026-12-24T05:00:00.000Z",
      end: "2026-12-25T05:00:00.000Z",
      allDay: true,
      timezone: "America/New_York",
      note: "Holiday",
      createdBy: stored.createdBy,
      createdAt: "2026-12-08T15:00:00.000Z",
    });
  });

  it("leaves the note out for callers who may not manage time off", () => {
    expect(toApiBlock(stored, { showNote: false }).note).toBeNull();
  });

  it("gives an overlapping booking as its id, times and invitee name only", () => {
    const overlap = toApiOverlap({
      bookingId: "6a1d3c0e-2f55-4c8a-9a43-6f3f3f0b8d33",
      startAt: new Date("2026-12-24T15:00:00Z"),
      endAt: new Date("2026-12-24T15:30:00Z"),
      inviteeName: "Jordan Merchant",
    });
    expect(overlap).toEqual({
      bookingId: "6a1d3c0e-2f55-4c8a-9a43-6f3f3f0b8d33",
      start: "2026-12-24T15:00:00.000Z",
      end: "2026-12-24T15:30:00.000Z",
      inviteeName: "Jordan Merchant",
    });
  });
});
