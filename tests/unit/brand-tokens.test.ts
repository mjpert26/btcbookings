import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { brand } from "@/theme/brand";

/** globals.css says its values mirror src/theme/brand.ts; this keeps the two in step. */
const css = readFileSync(path.resolve(import.meta.dirname, "../../src/app/globals.css"), "utf8");
const cssVar = (name: string): string | undefined => css.match(new RegExp(`--${name}:\\s*([^;]+);`))?.[1]?.trim();
const kebab = (s: string) => s.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);

describe("brand tokens", () => {
  it("defines every brand.ts colour in globals.css with the same value", () => {
    for (const [key, value] of Object.entries(brand.colors)) {
      expect(cssVar(`btc-${kebab(key)}`)?.toLowerCase(), key).toBe(value.toLowerCase());
    }
  });

  it("defines the shadows and radii in both files", () => {
    expect(cssVar("btc-shadow-card")).toBe(brand.shadows.card);
    expect(cssVar("btc-shadow-overlay")).toBe(brand.shadows.overlay);
    expect(cssVar("btc-radius")).toBe(brand.radius);
    expect(cssVar("btc-radius-card")).toBe(brand.radiusCard);
  });

  it("exposes the new tokens to Tailwind", () => {
    for (const line of [
      "--color-primary-tint: var(--btc-primary-tint);",
      "--color-hover-tint: var(--btc-hover-tint);",
      "--color-success-strong: var(--btc-success-strong);",
      "--color-warning-strong: var(--btc-warning-strong);",
      "--shadow-card: var(--btc-shadow-card);",
      "--shadow-overlay: var(--btc-shadow-overlay);",
      "--radius-card: var(--btc-radius-card);",
    ]) {
      expect(css).toContain(line);
    }
  });
});
