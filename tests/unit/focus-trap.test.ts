import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { trapTab } from "@/components/ui/focus-trap";

// The unit project has no DOM: these fakes stand in for the elements trapTab reads.
type Fake = { name: string; tabIndex: number; getClientRects: () => object[]; focus: () => void };

let active: Fake | null = null;
const focused: string[] = [];

function el(name: string, { tabIndex = 0, visible = true } = {}): Fake {
  const self: Fake = {
    name,
    tabIndex,
    getClientRects: () => (visible ? [{}] : []),
    focus: () => {
      active = self;
      focused.push(name);
    },
  };
  return self;
}

function press(items: Fake[], key: string, shiftKey = false) {
  const e = { key, shiftKey, preventDefault: vi.fn() };
  trapTab(e, { querySelectorAll: () => items } as unknown as HTMLElement);
  return e;
}

beforeEach(() => {
  vi.stubGlobal("document", {
    get activeElement() {
      return active;
    },
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  active = null;
  focused.length = 0;
});

describe("trapTab", () => {
  const a = el("a");
  const b = el("b");
  const c = el("c");

  it("ignores keys other than Tab", () => {
    active = c;
    const e = press([a, b, c], "Enter");
    expect(e.preventDefault).not.toHaveBeenCalled();
    expect(focused).toEqual([]);
  });

  it("wraps Tab from the last element to the first", () => {
    active = c;
    const e = press([a, b, c], "Tab");
    expect(e.preventDefault).toHaveBeenCalled();
    expect(focused).toEqual(["a"]);
  });

  it("wraps Shift+Tab from the first element to the last", () => {
    active = a;
    const e = press([a, b, c], "Tab", true);
    expect(e.preventDefault).toHaveBeenCalled();
    expect(focused).toEqual(["c"]);
  });

  it("leaves Tab between inner elements to the browser", () => {
    active = a;
    const e = press([a, b, c], "Tab");
    expect(e.preventDefault).not.toHaveBeenCalled();
    expect(focused).toEqual([]);
  });

  it("skips hidden elements and tabindex -1, so the last visible one wraps", () => {
    active = b;
    const e = press([a, b, el("hidden", { visible: false }), el("menuitem", { tabIndex: -1 })], "Tab");
    expect(e.preventDefault).toHaveBeenCalled();
    expect(focused).toEqual(["a"]);
  });

  it("moves focus from an element it skips to the first (Tab) or last (Shift+Tab)", () => {
    const item = el("menuitem", { tabIndex: -1 });
    active = item;
    press([a, item, b], "Tab");
    expect(focused).toEqual(["a"]);
    active = item;
    press([a, item, b], "Tab", true);
    expect(focused).toEqual(["a", "b"]);
  });

  it("keeps focus where it is when nothing inside can take it", () => {
    active = null;
    const e = press([el("x", { visible: false })], "Tab");
    expect(e.preventDefault).toHaveBeenCalled();
    expect(focused).toEqual([]);
  });
});
