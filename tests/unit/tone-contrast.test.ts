import type { ReactElement } from "react";
import { jsx } from "react/jsx-runtime";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Badge, type BadgeTone } from "@/components/ui/Badge";
import { InlineStatus, Notice } from "@/components/ui/Toast";
import { brand } from "@/theme/brand";

/**
 * Text on the tinted tones (badges, notices, inline status) must keep WCAG AA contrast, 4.5:1:
 * the text is 12 to 14 px, so it is not large text. Tints such as `bg-success/10` are composited
 * over the surfaces these components sit on: cards (surface) and the page and tinted rows
 * (surface-alt).
 */

type Rgb = [number, number, number];

const colors = brand.colors as Record<string, string>;
const camel = (token: string) => token.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());
const hex = (value: string): Rgb => [1, 3, 5].map((i) => parseInt(value.slice(i, i + 2), 16)) as Rgb;
/** A Tailwind colour token (`success`, `warning-strong`, `white`) as RGB, or null for other words (`xs`, `sm`). */
const tokenRgb = (token: string): Rgb | null => (token === "white" ? [255, 255, 255] : colors[camel(token)] ? hex(colors[camel(token)]) : null);

const channel = (c: number) => {
  const s = c / 255;
  return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
};
const luminance = ([r, g, b]: Rgb) => 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
const contrast = (a: Rgb, b: Rgb) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};
const over = (fg: Rgb, alpha: number, bg: Rgb): Rgb => fg.map((c, i) => c * alpha + bg[i] * (1 - alpha)) as Rgb;

/** The text colour and background (with its opacity) named by the classes of the first element in `html`. */
function toneOf(html: string): { text: Rgb; bg: Rgb; alpha: number } {
  const classes = html.match(/class="([^"]*)"/)?.[1].split(/\s+/) ?? [];
  let text: Rgb | null = null;
  let bg: { rgb: Rgb; alpha: number } | null = null;
  for (const c of classes) {
    const t = c.match(/^text-([a-z-]+)$/);
    if (t && tokenRgb(t[1])) text = tokenRgb(t[1]);
    const b = c.match(/^bg-([a-z-]+)(?:\/(\d+))?$/);
    if (b && tokenRgb(b[1])) bg = { rgb: tokenRgb(b[1])!, alpha: b[2] ? Number(b[2]) / 100 : 1 };
  }
  if (!text || !bg) throw new Error(`no text or background colour in: ${classes.join(" ")}`);
  return { text, bg: bg.rgb, alpha: bg.alpha };
}

const SURFACES: Record<string, Rgb> = { surface: hex(brand.colors.surface), "surface-alt": hex(brand.colors.surfaceAlt) };

function expectReadable(label: string, element: ReactElement) {
  const tone = toneOf(renderToStaticMarkup(element));
  for (const [name, surface] of Object.entries(SURFACES)) {
    const ratio = contrast(tone.text, over(tone.bg, tone.alpha, surface));
    expect(ratio, `${label} on ${name}: ${ratio.toFixed(2)}:1`).toBeGreaterThanOrEqual(4.5);
  }
}

describe("tone contrast", () => {
  it("every Badge tone reads at 4.5:1 or more", () => {
    for (const tone of ["neutral", "primary", "success", "warning", "danger", "navy"] as BadgeTone[]) {
      expectReadable(`Badge ${tone}`, jsx(Badge, { tone, children: "Accepting bookings" }));
    }
  });

  it("every Notice title reads at 4.5:1 or more", () => {
    for (const tone of ["info", "success", "warning", "danger"] as const) {
      expectReadable(`Notice ${tone}`, jsx(Notice, { tone, title: "Bookings cannot be sent to Salesforce yet" }));
    }
  });

  it("inline success and error messages read at 4.5:1 or more", () => {
    for (const status of ["success", "error"] as const) {
      expectReadable(`InlineStatus ${status}`, jsx(InlineStatus, { state: { status, message: "Saved.", ts: 1 } }));
    }
  });
});
