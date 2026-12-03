import { jsx } from "react/jsx-runtime";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Avatar } from "@/components/ui/Avatar";

describe("Avatar", () => {
  it("shows initials on the selected tint, hidden from screen readers", () => {
    const html = renderToStaticMarkup(jsx(Avatar, { name: "Ana Lopez" }));
    expect(html).toMatch(/^<span aria-hidden="true"/);
    expect(html).toContain("bg-primary-tint text-navy");
    expect(html).toContain("size-9");
    expect(html).toContain(">AL</span>");
  });

  it("has a small size and a muted look", () => {
    const html = renderToStaticMarkup(jsx(Avatar, { name: "Ana Lopez", size: "sm", muted: true }));
    expect(html).toContain("size-8");
    expect(html).toContain("bg-surface-alt text-muted");
    expect(html).not.toContain("bg-primary-tint");
  });

  it("shows the photo with an empty alt instead of initials when there is one", () => {
    const html = renderToStaticMarkup(jsx(Avatar, { name: "Ana Lopez", photoUrl: "https://example.supabase.co/a.png", size: "sm" }));
    expect(html).toContain('alt=""');
    expect(html).toContain('src="https://example.supabase.co/a.png"');
    expect(html).toContain('width="32"');
    expect(html).not.toContain(">AL<");
  });
});
