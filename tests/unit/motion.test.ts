import { afterEach, describe, expect, it, vi } from "vitest";
import { EASE_ENTER, PULSE_MS, prefersReducedMotion, pulse } from "@/lib/motion";

// The unit project has no DOM: a fake window supplies matchMedia.
function stubWindow(reduce: boolean) {
  vi.stubGlobal("window", { matchMedia: (q: string) => ({ matches: reduce && q.includes("reduce") }) });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("prefersReducedMotion", () => {
  it("is true without a window, so server renders never animate", () => {
    expect(prefersReducedMotion()).toBe(true);
  });

  it("follows the media query", () => {
    stubWindow(true);
    expect(prefersReducedMotion()).toBe(true);
    stubWindow(false);
    expect(prefersReducedMotion()).toBe(false);
  });
});

describe("pulse", () => {
  it("scales the element up and back within the feedback budget", () => {
    stubWindow(false);
    const animate = vi.fn();
    expect(pulse({ animate } as unknown as HTMLElement)).toBe(true);
    const [frames, options] = animate.mock.calls[0];
    expect(frames).toEqual([{ transform: "scale(1)" }, { transform: "scale(1.06)" }, { transform: "scale(1)" }]);
    expect(options).toEqual({ duration: PULSE_MS, easing: EASE_ENTER });
    expect(PULSE_MS).toBeLessThanOrEqual(200);
  });

  it("does nothing under reduced motion", () => {
    stubWindow(true);
    const animate = vi.fn();
    expect(pulse({ animate } as unknown as HTMLElement)).toBe(false);
    expect(animate).not.toHaveBeenCalled();
  });

  it("does nothing without an element or the Web Animations API", () => {
    stubWindow(false);
    expect(pulse(null)).toBe(false);
    expect(pulse({} as HTMLElement)).toBe(false);
  });
});
