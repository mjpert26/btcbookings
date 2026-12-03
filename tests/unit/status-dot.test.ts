import { jsx } from "react/jsx-runtime";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { StatusDot } from "@/components/ui/StatusDot";

describe("StatusDot", () => {
  it("always shows the label as text next to a decorative dot", () => {
    const html = renderToStaticMarkup(jsx(StatusDot, { tone: "warning", children: "Needs reconnect" }));
    expect(html).toContain('<span aria-hidden="true" class="size-2 shrink-0 rounded-full bg-warning"></span>Needs reconnect');
    expect(html).toContain("text-warning");
  });

  it("has a dot colour for every tone", () => {
    for (const tone of ["healthy", "warning", "danger", "neutral"] as const) {
      expect(renderToStaticMarkup(jsx(StatusDot, { tone, children: "x" })), tone).toMatch(/rounded-full bg-[a-z]/);
    }
  });
});
