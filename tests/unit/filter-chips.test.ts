import { jsx } from "react/jsx-runtime";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { FilterChips } from "@/components/ui/FilterChips";

const chips = [
  { value: null, label: "All", count: 12 },
  { value: "agent", label: "Agents", count: 9 },
  { value: "attention", label: "Needs attention" },
];

function render(selected: string | null) {
  return renderToStaticMarkup(
    jsx(FilterChips, { label: "Filter by role", param: "role", chips, selected, basePath: "/admin/users", params: { q: "ana" } }),
  );
}

/** The opening tag of the link whose text starts with `label`. */
function link(html: string, label: string): string {
  const m = html.match(new RegExp(`<a [^>]*>${label}`));
  if (!m) throw new Error(`no link for ${label}`);
  return m[0];
}

describe("FilterChips", () => {
  it("is a labelled group of links", () => {
    expect(render(null)).toMatch(/^<div role="group" aria-label="Filter by role"/);
  });

  it("sets the parameter on each link and keeps the other parameters", () => {
    const html = render(null);
    expect(link(html, "All")).toContain('href="/admin/users?q=ana"');
    expect(link(html, "Agents")).toContain('href="/admin/users?q=ana&amp;role=agent"');
    expect(link(html, "Needs attention")).toContain('href="/admin/users?q=ana&amp;role=attention"');
  });

  it("marks only the selected chip as current", () => {
    const html = render("agent");
    expect(link(html, "Agents")).toContain('aria-current="true"');
    expect(link(html, "All")).not.toContain("aria-current");
    expect(html.match(/aria-current/g)).toHaveLength(1);
    expect(link(render(null), "All")).toContain('aria-current="true"');
  });

  it("names a chip with a count by its label and count", () => {
    const html = render(null);
    expect(link(html, "Agents")).toContain('aria-label="Agents 9"');
    expect(html).toContain(">9</span>");
    expect(link(html, "Needs attention")).not.toContain("aria-label");
  });
});
