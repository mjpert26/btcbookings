import { createElement } from "react";
import { jsx } from "react/jsx-runtime";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Table } from "@/components/ui/Table";

describe("Table", () => {
  it("contains its absolutely positioned content in the scroll area", () => {
    // Without a positioned wrapper, visually hidden (sr-only) text in a wide table escapes the
    // horizontal scroll area and widens the whole page on phones.
    const html = renderToStaticMarkup(jsx(Table, { caption: "Users", children: createElement("tbody") }));
    const wrapper = html.match(/^<div class="([^"]*)"/)?.[1] ?? "";
    expect(wrapper.split(" ")).toEqual(expect.arrayContaining(["relative", "overflow-x-auto"]));
  });
});
