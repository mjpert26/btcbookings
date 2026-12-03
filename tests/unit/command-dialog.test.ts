import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { CommandNavItem } from "@/lib/search";

/**
 * The quick search dialog's markup: names, roles and groups. Keyboard and search behaviour is
 * covered by the internal e2e suite once the dialog is wired into the app shell.
 */

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: () => {} }) }));

const { CommandDialog } = await import("@/components/app/CommandDialog");

const items: CommandNavItem[] = [
  { id: "dashboard", label: "Dashboard", href: "/dashboard", trail: [] },
  { id: "admin.users", label: "Users", href: "/admin/users", trail: ["Admin", "People"] },
];

function render(open: boolean, list: CommandNavItem[] = items): string {
  return renderToStaticMarkup(createElement(CommandDialog, { open, onClose: () => {}, items: list, appBaseUrl: "https://book.example.com" }));
}

/** The element with this id attribute, as markup. */
function byId(html: string, id: string): string {
  const start = html.indexOf(`id="${id}"`);
  expect(start, id).toBeGreaterThan(-1);
  return html.slice(html.lastIndexOf("<", start));
}

describe("CommandDialog", () => {
  it("renders nothing while closed", () => {
    expect(render(false)).toBe("");
  });

  it("is a dialog named Quick search with a labelled combobox", () => {
    const html = render(true);
    const dialog = html.match(/<dialog[^>]*aria-labelledby="([^"]+)"/);
    expect(dialog).not.toBeNull();
    expect(byId(html, dialog![1])).toMatch(/^<h2[^>]*>Quick search<\/h2>/);

    const input = html.match(/<input[^>]*>/)![0];
    expect(input).toContain('role="combobox"');
    expect(input).toContain('aria-autocomplete="list"');
    expect(input).toContain('aria-expanded="true"');
    const inputId = input.match(/ id="([^"]+)"/)![1];
    expect(html).toMatch(new RegExp(`<label[^>]*for="${inputId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"[^>]*>Search pages, people and booking pages</label>`));

    const listboxId = input.match(/aria-controls="([^"]+)"/)![1];
    expect(byId(html, listboxId)).toMatch(/^<div[^>]*role="listbox"[^>]*aria-label="Results"/);
  });

  it("lists the navigation items under Go to, with the first one active", () => {
    const html = render(true);
    const group = html.match(/<div role="group" aria-labelledby="([^"]+)"/);
    expect(group).not.toBeNull();
    expect(byId(html, group![1])).toMatch(/^<div[^>]*>Go to<\/div>/);
    const options = [...html.matchAll(/<div id="([^"]+)" role="option" aria-selected="(true|false)"/g)];
    expect(options.map((o) => o[2])).toEqual(["true", "false"]);
    expect(html).toContain("Dashboard");
    expect(html).toContain("Admin / People");
    const input = html.match(/<input[^>]*>/)![0];
    expect(input).toContain(`aria-activedescendant="${options[0][1]}"`);
    // People and booking pages come from the server once there is text to search.
    expect(html).not.toContain(">People<");
    expect(html).not.toContain(">Booking pages<");
  });

  it("keeps the listbox free of anything but groups and options when nothing matches", () => {
    const html = render(true, []);
    const input = html.match(/<input[^>]*>/)![0];
    expect(input).toContain('aria-expanded="false"');
    expect(input).not.toContain("aria-activedescendant");
    const listboxId = input.match(/aria-controls="([^"]+)"/)![1];
    expect(byId(html, listboxId)).toMatch(/^<div[^>]*role="listbox"[^>]*><\/div>/);
    expect(html).toContain("No results");
  });
});
