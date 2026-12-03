import { describe, expect, it } from "vitest";
import { initials } from "@/lib/initials";

describe("initials", () => {
  it.each([
    ["Ana Lopez", "AL"],
    ["Ana María Lopez", "AL"],
    ["mike", "M"],
    ["  Mara   Manager  ", "MM"],
    ["Élodie Durand", "ÉD"],
    ["", "?"],
    ["   ", "?"],
  ])("%s gives %s", (name, expected) => {
    expect(initials(name)).toBe(expected);
  });
});
