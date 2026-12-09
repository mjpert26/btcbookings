import { describe, expect, it } from "vitest";
import { filterArchived, showsArchived } from "@/lib/archive";

describe("showsArchived", () => {
  it("is true only for archived=1", () => {
    expect(showsArchived({ archived: "1" })).toBe(true);
    expect(showsArchived({})).toBe(false);
    expect(showsArchived({ archived: "true" })).toBe(false);
    expect(showsArchived({ archived: ["1", "1"] })).toBe(false);
  });
});

describe("filterArchived", () => {
  const rows = [
    { id: "a", archived_at: null },
    { id: "b", archived_at: new Date("2026-12-01T00:00:00Z") },
    { id: "c", archived_at: null },
  ];

  it("hides archived rows by default and counts them", () => {
    const res = filterArchived(rows, false);
    expect(res.rows.map((r) => r.id)).toEqual(["a", "c"]);
    expect(res.archivedCount).toBe(1);
  });

  it("lists only archived rows when asked", () => {
    const res = filterArchived(rows, true);
    expect(res.rows.map((r) => r.id)).toEqual(["b"]);
    expect(res.archivedCount).toBe(1);
  });
});
