import { createElement } from "react";
import { jsx } from "react/jsx-runtime";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Card } from "@/components/ui/Card";
import { Badge } from "@/components/ui/Badge";
import { PageHeader } from "@/components/ui/PageHeader";
import { TD, TH, THead, TR } from "@/components/ui/Table";

describe("refreshed components", () => {
  it("Card uses the card radius and shadow tokens", () => {
    expect(renderToStaticMarkup(createElement(Card, null, "x"))).toContain("rounded-card border border-border bg-surface shadow-card");
  });

  it("Table headings are small and uppercase without a fill; rows are roomy with a hover tint", () => {
    const head = renderToStaticMarkup(createElement("table", null, createElement(THead, null, createElement("tr", null, createElement(TH, null, "User")))));
    expect(head).toContain("uppercase");
    expect(head).not.toContain("bg-surface-alt");
    const row = renderToStaticMarkup(createElement("table", null, createElement("tbody", null, createElement(TR, null, createElement(TD, null, "x")))));
    expect(row).toContain("hover:bg-hover-tint");
    expect(row).toContain("py-3.5");
  });

  it("Badge is a pill and keeps its tones", () => {
    const html = renderToStaticMarkup(jsx(Badge, { tone: "warning", children: "Reassign" }));
    expect(html).toContain("rounded-full px-2.5");
    expect(html).toContain("bg-warning/10 text-warning");
  });

  it("PageHeader names its breadcrumb landmark Page breadcrumb (the top bar owns Breadcrumb)", () => {
    const html = renderToStaticMarkup(
      jsx(PageHeader, { title: "Slack", breadcrumbs: [{ href: "/admin/teams", label: "Teams" }] }),
    );
    expect(html).toContain('<nav aria-label="Page breadcrumb"');
    expect(html).toContain('href="/admin/teams"');
    expect(html).toContain("<h1");
  });

  it("PageHeader renders no breadcrumb landmark without crumbs", () => {
    expect(renderToStaticMarkup(jsx(PageHeader, { title: "Users" }))).not.toContain("<nav");
  });
});
