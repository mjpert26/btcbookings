import { describe, expect, it } from "vitest";
import { hrefWith } from "@/lib/query-href";

describe("hrefWith", () => {
  it("returns the path alone without values", () => {
    expect(hrefWith("/admin/users", {})).toBe("/admin/users");
    expect(hrefWith("/admin/users", { q: "", role: null, x: undefined })).toBe("/admin/users");
  });

  it("adds the non-empty values in order, encoded", () => {
    expect(hrefWith("/admin/users", { q: "ana lopez", role: "agent" })).toBe("/admin/users?q=ana+lopez&role=agent");
    expect(hrefWith("/admin/users", { role: "admin", q: "a&b=c" })).toBe("/admin/users?role=admin&q=a%26b%3Dc");
  });
});
