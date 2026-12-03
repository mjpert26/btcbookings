import { describe, expect, it } from "vitest";
import {
  canBeImpersonated,
  impersonationBannerIntro,
  impersonationBannerText,
  impersonationRefusal,
  minutesLeft,
  minutesLeftWarning,
  signedInAsState,
  signedInAsStateChanged,
  wholeMinutes,
} from "@/lib/impersonation";

const admin = { id: "a", role: "admin" as const, impersonator: null };
const target = (over: Partial<{ id: string; role: "user" | "manager" | "admin"; isActive: boolean }> = {}) => ({
  id: "t",
  role: "user" as "user" | "manager" | "admin",
  isActive: true,
  ...over,
});

describe("impersonationRefusal", () => {
  it("allows an admin to sign in as an active agent or manager", () => {
    expect(impersonationRefusal(admin, target())).toBeNull();
    expect(impersonationRefusal(admin, target({ role: "manager" }))).toBeNull();
  });

  it("refuses a nested start, non-admins, unknown users, oneself, admins and deactivated users", () => {
    expect(impersonationRefusal({ ...admin, impersonator: { id: "x" } }, target())).toBe("already_impersonating");
    expect(impersonationRefusal({ ...admin, role: "manager" }, target())).toBe("not_admin");
    expect(impersonationRefusal({ ...admin, role: "user" }, target())).toBe("not_admin");
    expect(impersonationRefusal(admin, null)).toBe("target_not_found");
    expect(impersonationRefusal(admin, target({ id: "a", role: "admin" }))).toBe("self");
    expect(impersonationRefusal(admin, target({ role: "admin" }))).toBe("target_is_admin");
    expect(impersonationRefusal(admin, target({ role: "admin", isActive: false }))).toBe("target_is_admin");
    expect(impersonationRefusal(admin, target({ isActive: false }))).toBe("target_inactive");
    expect(impersonationRefusal(admin, target({ role: "manager", isActive: false }))).toBe("target_inactive");
  });

  it("agrees with canBeImpersonated for every role and state", () => {
    for (const role of ["user", "manager", "admin"] as const) {
      for (const isActive of [true, false]) {
        expect(impersonationRefusal(admin, target({ role, isActive })) === null).toBe(canBeImpersonated({ role, isActive }));
      }
    }
  });
});

describe("minutesLeft", () => {
  const now = new Date("2026-12-03T15:00:00Z");
  it("rounds up to whole minutes and never goes below zero", () => {
    expect(minutesLeft(new Date("2026-12-03T16:00:00Z"), now)).toBe(60);
    expect(minutesLeft(new Date("2026-12-03T15:59:59.500Z"), now)).toBe(60);
    expect(minutesLeft(new Date("2026-12-03T15:00:30Z"), now)).toBe(1);
    expect(minutesLeft(new Date("2026-12-03T15:00:00Z"), now)).toBe(0);
    expect(minutesLeft(new Date("2026-12-03T14:00:00Z"), now)).toBe(0);
  });
});

describe("impersonationBannerIntro", () => {
  it("names the person and their role label, without the minutes", () => {
    expect(impersonationBannerIntro({ name: "Ana Lopez", role: "user" })).toBe("You're signed in as Ana Lopez (Agent). Changes are recorded under your name.");
    expect(impersonationBannerIntro({ name: "Max Manager", role: "manager" })).toBe(
      "You're signed in as Max Manager (Manager). Changes are recorded under your name.",
    );
  });
});

describe("minutesLeftWarning", () => {
  it("announces 5 and 1 minutes left, and nothing otherwise", () => {
    expect(minutesLeftWarning(5)).toBe("5 min left.");
    expect(minutesLeftWarning(1)).toBe("1 min left.");
    for (const minutes of [60, 59, 10, 6, 4, 3, 2, 0]) expect(minutesLeftWarning(minutes)).toBe("");
  });
});

describe("impersonationBannerText", () => {
  it("is the intro followed by the minutes left", () => {
    for (const target of [
      { name: "Ana Lopez", role: "user" as const },
      { name: "Max Manager", role: "manager" as const },
    ]) {
      expect(impersonationBannerText(target, 7)).toBe(`${impersonationBannerIntro(target)} 7 min left.`);
    }
  });

  it("names the person, their role label and the minutes left", () => {
    expect(impersonationBannerText({ name: "Ana Lopez", role: "user" }, 42)).toBe(
      "You're signed in as Ana Lopez (Agent). Changes are recorded under your name. 42 min left.",
    );
    expect(impersonationBannerText({ name: "Max Manager", role: "manager" }, 1)).toBe(
      "You're signed in as Max Manager (Manager). Changes are recorded under your name. 1 min left.",
    );
  });
});

describe("wholeMinutes", () => {
  it("rounds milliseconds up to whole minutes and never goes below zero", () => {
    expect(wholeMinutes(3_600_000)).toBe(60);
    expect(wholeMinutes(599_999)).toBe(10);
    expect(wholeMinutes(1)).toBe(1);
    expect(wholeMinutes(0)).toBe(0);
    expect(wholeMinutes(-5_000)).toBe(0);
  });
});

describe("signedInAsState", () => {
  it("differs between the admin, each person signed in as, each start and each role", () => {
    const expiresAt = new Date("2026-12-03T16:00:00Z");
    const asAna = signedInAsState({ id: "ana", role: "user", impersonator: { expiresAt } });
    expect(signedInAsState({ id: "admin", role: "admin", impersonator: null })).toBe("admin|admin|");
    expect(asAna).toBe("ana|user|2026-12-03T16:00:00.000Z");
    expect(signedInAsState({ id: "ana", role: "user", impersonator: { expiresAt: new Date("2026-12-03T16:05:00Z") } })).not.toBe(asAna);
    expect(signedInAsState({ id: "carla", role: "user", impersonator: { expiresAt } })).not.toBe(asAna);
    expect(signedInAsState({ id: "ana", role: "manager", impersonator: { expiresAt } })).not.toBe(asAna);
    expect(signedInAsState({ id: "admin", role: "manager", impersonator: null })).not.toBe("admin|admin|");
  });
});

describe("signedInAsStateChanged", () => {
  const current = "admin|admin|";

  it("is true for a state that differs from the tab's own", () => {
    expect(signedInAsStateChanged(current, "ana|user|2026-12-03T16:00:00.000Z")).toBe(true);
    expect(signedInAsStateChanged("ana|user|2026-12-03T16:00:00.000Z", "admin|admin|")).toBe(true);
    expect(signedInAsStateChanged("ana|user|2026-12-03T16:00:00.000Z", "ana|user|2026-12-03T16:05:00.000Z")).toBe(true);
    expect(signedInAsStateChanged(current, "admin|manager|")).toBe(true);
    expect(signedInAsStateChanged(current, "admin|admin|")).toBe(false);
  });

  it("is true for null: the session has ended, and the refresh sends the tab to sign-in", () => {
    expect(signedInAsStateChanged(current, null)).toBe(true);
  });

  it("is false for anything else a failed or unexpected check can yield", () => {
    for (const reported of [undefined, "", 0, 1, true, {}, [], ["ana|"], { state: "ana|" }]) {
      expect(signedInAsStateChanged(current, reported)).toBe(false);
    }
  });
});
