import { createElement, Fragment } from "react";
import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { QuestionsEditor, type EditorQuestion } from "@/app/(app)/event-types/QuestionsEditor";

const QUESTIONS: EditorQuestion[] = [
  { key: "company", type: "text", label: { en: "Company", es: "Empresa" }, required: true, options: [] },
  {
    key: "funding",
    type: "dropdown",
    label: { en: "Funding needed", es: "Financiamiento" },
    required: false,
    options: [{ value: "small", label: { en: "Small", es: "Pequeño" } }],
  },
];

function ids(html: string): string[] {
  return [...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]);
}

describe("QuestionsEditor server rendering", () => {
  it("renders the same ids on every request, so hydration matches", () => {
    const first = renderToString(createElement(QuestionsEditor, { initial: QUESTIONS }));
    const second = renderToString(createElement(QuestionsEditor, { initial: QUESTIONS }));
    expect(ids(first).length).toBeGreaterThan(0);
    expect(second).toBe(first);
  });

  it("keeps ids unique when two editors share a page", () => {
    const html = renderToString(
      createElement(Fragment, null, createElement(QuestionsEditor, { initial: QUESTIONS }), createElement(QuestionsEditor, { initial: QUESTIONS })),
    );
    const all = ids(html);
    expect(new Set(all).size).toBe(all.length);
    // Every label points at an element that exists.
    for (const [, target] of html.matchAll(/\sfor="([^"]+)"/g)) expect(all).toContain(target);
  });
});
