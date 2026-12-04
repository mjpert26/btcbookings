import { jsx } from "react/jsx-runtime";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { DateTimeText } from "@/components/ui/DateTimeText";
import { formatDateTime } from "@/lib/format";

describe("DateTimeText", () => {
  const at = new Date("2026-12-03T19:57:00-05:00");

  it("reads exactly like formatDateTime()", () => {
    const html = renderToStaticMarkup(jsx(DateTimeText, { at, zone: "America/New_York" }));
    expect(html.replace(/<[^>]+>/g, "")).toBe(formatDateTime(at, "America/New_York"));
  });

  it("may wrap between the date and the time, but not inside either, so table columns can narrow", () => {
    const html = renderToStaticMarkup(jsx(DateTimeText, { at, zone: "America/New_York" }));
    expect(html).toBe('<span class="whitespace-nowrap">Thu, Dec 3, 2026,</span> <span class="whitespace-nowrap">7:57 PM EST</span>');
  });
});
