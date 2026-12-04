import { createElement } from "react";
import { jsx } from "react/jsx-runtime";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Table } from "@/components/ui/Table";
import { STICKY_CLEARANCE, stickyRevealDelta } from "@/lib/sticky-actions";

describe("stickyRevealDelta", () => {
  // A box from x 0, its sticky last column from x 300.
  const box = 0;
  const sticky = 300;

  it("does not scroll when the control and its focus ring clear the sticky column", () => {
    expect(stickyRevealDelta({ left: 100, right: 300 - STICKY_CLEARANCE }, sticky, box)).toBe(0);
    expect(stickyRevealDelta({ left: 10, right: 60 }, sticky, box)).toBe(0);
  });

  it("scrolls a control under the sticky column until it clears it", () => {
    // Fully covered: x 320 to 400.
    expect(stickyRevealDelta({ left: 320, right: 400 }, sticky, box)).toBe(400 + STICKY_CLEARANCE - 300);
    // A sliver showing: x 290 to 330.
    expect(stickyRevealDelta({ left: 290, right: 330 }, sticky, box)).toBe(330 + STICKY_CLEARANCE - 300);
  });

  it("keeps the start of a control wider than the free space, with its focus ring, in the box", () => {
    // x 100 to 500: clearing the column would push its start out, so it stops with the start 5 px in.
    expect(stickyRevealDelta({ left: 100, right: 500 }, sticky, box)).toBe(95);
    expect(stickyRevealDelta({ left: 3, right: 500 }, sticky, box)).toBe(0);
  });
});

describe("Table with stickyActions", () => {
  it("keeps the positioned scroll box and marks it for the sticky column", () => {
    const html = renderToStaticMarkup(jsx(Table, { caption: "Jobs", stickyActions: true, children: createElement("tbody") }));
    const wrapper = html.match(/^<div class="([^"]*)"/)?.[1] ?? "";
    expect(wrapper.split(" ")).toEqual(expect.arrayContaining(["relative", "overflow-x-auto", "btc-sticky-actions"]));
  });
});
