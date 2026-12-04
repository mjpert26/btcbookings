import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Icon, ICON_NAMES } from "@/components/ui/icons";

// The navigation icons named in src/lib/nav.ts (NavIconName). The sidebar passes item.icon here.
const NAV_ICONS = [
  "dashboard", "bookings", "pages", "availability", "teams", "admin", "users", "timeOff", "homeRouting",
  "leadRouting", "import", "integrations", "salesforceJobs", "sync", "webhooks", "settings", "audit", "errors", "key",
];
const CONTROL_ICONS = ["menu", "close", "search", "copy", "check", "chevronDown", "chevronUpDown", "more", "externalLink", "info", "signOut"];

describe("Icon", () => {
  it("has every navigation and control icon", () => {
    expect([...ICON_NAMES].sort()).toEqual([...NAV_ICONS, ...CONTROL_ICONS].sort());
  });

  it("renders a decorative stroke svg for each name", () => {
    for (const name of ICON_NAMES) {
      const html = renderToStaticMarkup(createElement(Icon, { name }));
      expect(html, name).toMatch(/^<svg aria-hidden="true" focusable="false" viewBox="0 0 24 24" fill="none" stroke="currentColor"/);
      expect(html, name).toMatch(/<(path|circle|rect)\b/);
    }
  });

  it("is 20 px by default", () => {
    expect(renderToStaticMarkup(createElement(Icon, { name: "menu" }))).toContain('class="size-5 shrink-0"');
    expect(renderToStaticMarkup(createElement(Icon, { name: "menu", className: "text-muted" }))).toContain('class="size-5 shrink-0 text-muted"');
  });

  it("takes a class name and a stroke width", () => {
    const html = renderToStaticMarkup(createElement(Icon, { name: "menu", className: "size-6", strokeWidth: 2 }));
    expect(html).toContain('stroke-width="2"');
    expect(html).toContain('class="shrink-0 size-6"');
  });

  // Tailwind orders size-4 before size-5 in the stylesheet, so a default size-5 next to a
  // caller's size-4 would win. A caller's size replaces the default instead.
  it("drops the default size when the class name sets one", () => {
    for (const size of ["size-4", "size-[18px]", "h-4 w-4", "lg:size-6"]) {
      const html = renderToStaticMarkup(createElement(Icon, { name: "search", className: size }));
      expect(html, size).toContain(`class="shrink-0 ${size}"`);
    }
  });
});
