import { describe, expect, it } from "vitest";
import { buttonClass, type ButtonVariant } from "@/components/ui/Button";

describe("buttonClass", () => {
  it("gives every variant a border in forced colours, where backgrounds are replaced", () => {
    // Windows High Contrast replaces the fill of primary, ghost, danger and subtle buttons with
    // the page colour; without a border they read as plain text.
    for (const variant of ["primary", "secondary", "ghost", "danger", "subtle"] as ButtonVariant[]) {
      const classes = buttonClass(variant).split(" ");
      expect(classes.includes("border") || classes.includes("forced-colors:border"), variant).toBe(true);
    }
  });
});
