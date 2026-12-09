import { describe, expect, it } from "vitest";
import { codePointLength } from "@/lib/code-points";
import { clearReasonSchema, keepNoteSchema } from "@/server/no-shows/rep-actions";
import { markMerchantNoShowSchema } from "@/server/api/services/merchantNoShows";

/** The database checks char_length(), which counts code points, not UTF-16 units. */
const emoji = (n: number) => "😀".repeat(n);

describe("codePointLength", () => {
  it("counts code points", () => {
    expect(codePointLength("abc")).toBe(3);
    expect(codePointLength("😀😀")).toBe(2);
    expect(emoji(2).length).toBe(4);
    expect(codePointLength("")).toBe(0);
  });
});

describe("reason and note schemas that pair with a database char_length check", () => {
  it("clear reason: 2 emoji are too short, 3 are enough", () => {
    expect(clearReasonSchema.safeParse(emoji(2)).success).toBe(false);
    expect(clearReasonSchema.safeParse(emoji(3)).success).toBe(true);
  });

  it("clear reason: 500 code points pass even when they are 1000 UTF-16 units, 501 fail", () => {
    expect(clearReasonSchema.safeParse(emoji(500)).success).toBe(true);
    expect(clearReasonSchema.safeParse(emoji(501)).success).toBe(false);
  });

  it("keep note: 500 code points pass, 501 fail", () => {
    expect(keepNoteSchema.safeParse(emoji(500)).success).toBe(true);
    expect(keepNoteSchema.safeParse(emoji(501)).success).toBe(false);
  });

  it("merchant note: 500 code points pass, 501 fail", () => {
    expect(markMerchantNoShowSchema.safeParse({ note: emoji(500) }).success).toBe(true);
    expect(markMerchantNoShowSchema.safeParse({ note: emoji(501) }).success).toBe(false);
  });
});
