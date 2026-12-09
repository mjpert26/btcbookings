import { jsx, jsxs } from "react/jsx-runtime";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Menu, MenuActionItem, MenuItem, MenuLink, MenuPostItem, MenuSeparator } from "@/components/ui/Menu";
import { ActionForm } from "@/components/ui/Form";
import type { FormAction } from "@/lib/form-state";

// Keyboard and focus behaviour need a browser; the SHELL and USERS e2e tests cover them.
// These tests pin the markup the server renders before hydration.
const action: FormAction = async () => ({ status: "success", message: "Saved" });

function render(label?: string) {
  return renderToStaticMarkup(
    jsxs(Menu, {
      label,
      trigger: "Actions",
      header: jsx("p", { children: "Ana Lopez" }),
      children: [
        jsx(MenuItem, { onSelect: () => {}, children: "Add time off" }, "1"),
        jsx(MenuLink, { href: "/admin/time-off", children: "Time off" }, "2"),
        jsx(MenuLink, { href: "https://book.example.com/ana", newTab: true, children: "View my booking page" }, "3"),
        jsx(MenuSeparator, {}, "4"),
        jsx(MenuActionItem, { action, hidden: { userId: "u1", role: "manager" }, children: "Make manager" }, "5"),
        jsx(MenuPostItem, { action: "/api/auth/logout", tone: "danger", children: "Sign out" }, "6"),
      ],
    }),
  );
}

/** The opening tag of the first element with this attribute text. */
function tagWith(html: string, attr: string): string {
  const m = html.match(new RegExp(`<[a-z]+ [^>]*${attr}[^>]*>`));
  if (!m) throw new Error(`no element with ${attr}`);
  return m[0];
}

describe("Menu", () => {
  it("renders a closed menu button", () => {
    const button = tagWith(render(), 'aria-haspopup="menu"');
    expect(button).toMatch(/^<button type="button"/);
    expect(button).toContain('aria-expanded="false"');
    expect(button).toMatch(/aria-controls="[^"]+-menu"/);
  });

  it("keeps the closed panel mounted but hidden, with the header outside the menu role", () => {
    const html = render();
    expect(html).toMatch(/<div hidden="" class="btc-menu fixed [^"]*shadow-overlay[^"]*"><p>Ana Lopez<\/p><div [^>]*role="menu"/);
  });

  it("names the menu after its trigger, or after the label when given", () => {
    const unlabelled = tagWith(render(), 'role="menu"');
    const buttonId = tagWith(render(), 'aria-haspopup="menu"').match(/id="([^"]+)"/)?.[1];
    expect(unlabelled).toContain(`aria-labelledby="${buttonId}"`);
    const html = render("More actions for Ana Lopez");
    expect(tagWith(html, 'aria-haspopup="menu"')).toContain('aria-label="More actions for Ana Lopez"');
    expect(tagWith(html, 'role="menu"')).toContain('aria-label="More actions for Ana Lopez"');
    expect(tagWith(html, 'role="menu"')).not.toContain("aria-labelledby");
  });

  it("renders every item as a menuitem out of the Tab order", () => {
    const html = render();
    const items = html.match(/<[a-z]+ [^>]*role="menuitem"[^>]*>/g) ?? [];
    expect(items).toHaveLength(5);
    for (const item of items) expect(item).toContain('tabindex="-1"');
    expect(html).toMatch(/<button type="button" role="menuitem"[^>]*>Add time off<\/button>/);
    expect(html).toMatch(/<a [^>]*href="\/admin\/time-off"[^>]*role="menuitem"|<a [^>]*role="menuitem"[^>]*href="\/admin\/time-off"/);
  });

  it("marks a new-tab link for screen readers", () => {
    const link = tagWith(render(), 'target="_blank"');
    expect(link).toContain('rel="noopener"');
    expect(render()).toContain("View my booking page<span class=\"sr-only\"> (opens in a new tab)</span>");
  });

  it("wraps form items in role=none forms", () => {
    const html = render();
    expect(html).toMatch(/<form role="none"[^>]*>(<input [^>]*>)+<button type="submit" role="menuitem"[^>]*>Make manager<\/button>/);
    expect(html).toContain('<input type="hidden" name="userId" value="u1"/>');
    expect(html).toContain('<input type="hidden" name="role" value="manager"/>');
    const signOut = html.match(/<form [^>]*action="\/api\/auth\/logout"[^>]*><button type="submit" role="menuitem"[^>]*>Sign out<\/button><\/form>/)?.[0] ?? "";
    expect(signOut).toContain('role="none"');
    expect(signOut).toContain('method="post"');
    expect(signOut).toContain("text-danger");
  });

  it("renders the separator", () => {
    expect(render()).toContain('<div role="separator"');
  });
});

describe("ActionForm additions", () => {
  it("passes role none to the form", () => {
    const html = renderToStaticMarkup(jsx(ActionForm, { action, role: "none", showStatus: false, children: "x" }));
    expect(html).toMatch(/^<form role="none"/);
  });

  it("renders no role by default", () => {
    const html = renderToStaticMarkup(jsx(ActionForm, { action, children: "x" }));
    expect(html).toMatch(/^<form /);
    expect(html).not.toMatch(/^<form [^>]*role=/);
  });
});
