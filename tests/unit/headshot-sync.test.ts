import { describe, expect, it } from "vitest";
import { isAllowedRemoteImageHost, REMOTE_IMAGE_SOURCES } from "@/lib/image-hosts";
import { headshotFor, normalizeHeadshotUrl, planHeadshotSync, type AppUserPhoto } from "@/server/salesforce/headshot-plan";

const SUPA = "https://afhsvhhyfhmafzohxzss.supabase.co/storage/v1/object/public/uploads/2026/09/head-800.webp";

describe("normalizeHeadshotUrl", () => {
  it("keeps an https Supabase URL", () => {
    expect(normalizeHeadshotUrl(SUPA)).toBe(SUPA);
    expect(normalizeHeadshotUrl(`  ${SUPA}  `)).toBe(SUPA);
  });

  it("unwraps a Next.js image proxy URL", () => {
    const wrapped = `https://www.bigthinkcapital.com/_next/image?url=${encodeURIComponent(SUPA)}&w=384&q=75`;
    expect(normalizeHeadshotUrl(wrapped)).toBe(SUPA);
  });

  it("rejects a proxy URL without a usable inner url", () => {
    expect(normalizeHeadshotUrl("https://www.bigthinkcapital.com/_next/image?w=384&q=75")).toBeNull();
    expect(normalizeHeadshotUrl("https://www.bigthinkcapital.com/_next/image?url=%2Fimages%2Fme.png&w=384")).toBeNull();
    const httpInner = `https://www.bigthinkcapital.com/_next/image?url=${encodeURIComponent(SUPA.replace("https:", "http:"))}&w=384`;
    expect(normalizeHeadshotUrl(httpInner)).toBeNull();
  });

  it("rejects hosts the CSP img-src does not allow", () => {
    expect(normalizeHeadshotUrl("https://www.bigthinkcapital.com/wp-content/uploads/2024/01/me.jpg")).toBeNull();
    expect(normalizeHeadshotUrl("https://supabase.co/x.png")).toBeNull();
    expect(normalizeHeadshotUrl("https://evil.supabase.co.example.com/x.png")).toBeNull();
    expect(normalizeHeadshotUrl("https://x.supabase.co:8443/x.png")).toBeNull();
    expect(normalizeHeadshotUrl("https://user:pw@x.supabase.co/x.png")).toBeNull();
  });

  it("rejects the Salesforce default avatar", () => {
    expect(normalizeHeadshotUrl("https://bigthink--c.vf.force.com/profilephoto/005/F")).toBeNull();
    expect(normalizeHeadshotUrl("https://bigthink.my.salesforce.com/img/userprofile/lightning_blue_profile_avatar_96.png")).toBeNull();
    // Even on an allowed host.
    expect(normalizeHeadshotUrl("https://x.supabase.co/profilephoto/005/F")).toBeNull();
  });

  it("rejects http, other schemes, junk and non-strings", () => {
    expect(normalizeHeadshotUrl(SUPA.replace("https:", "http:"))).toBeNull();
    expect(normalizeHeadshotUrl("javascript:alert(1)")).toBeNull();
    expect(normalizeHeadshotUrl("data:image/png;base64,AAAA")).toBeNull();
    expect(normalizeHeadshotUrl("not a url")).toBeNull();
    expect(normalizeHeadshotUrl("")).toBeNull();
    expect(normalizeHeadshotUrl(null)).toBeNull();
    expect(normalizeHeadshotUrl(`${SUPA}?${"a".repeat(3000)}`)).toBeNull();
  });

  it("drops the fragment", () => {
    expect(normalizeHeadshotUrl(`${SUPA}#top`)).toBe(SUPA);
  });
});

describe("image host allow-list", () => {
  it("is the source of the CSP img-src entries", () => {
    expect(REMOTE_IMAGE_SOURCES).toContain("https://*.supabase.co");
    expect(isAllowedRemoteImageHost("abc.supabase.co")).toBe(true);
    expect(isAllowedRemoteImageHost("ABC.SUPABASE.CO")).toBe(true);
    expect(isAllowedRemoteImageHost("supabase.co")).toBe(false);
    expect(isAllowedRemoteImageHost("notsupabase.co")).toBe(false);
  });
});

describe("headshotFor", () => {
  it("prefers Headshot_Photo__c and falls back to User_Photo_URL__c", () => {
    const other = SUPA.replace("head-800", "other");
    expect(headshotFor({ email: "a@x.com", headshotPhotoUrl: SUPA, userPhotoUrl: other })).toBe(SUPA);
    expect(headshotFor({ email: "a@x.com", headshotPhotoUrl: "https://www.bigthinkcapital.com/wp-content/a.jpg", userPhotoUrl: other })).toBe(other);
    expect(headshotFor({ email: "a@x.com", headshotPhotoUrl: null, userPhotoUrl: null })).toBeNull();
  });
});

describe("planHeadshotSync", () => {
  const user = (id: string, email: string, photoUrl: string | null, photoSource: AppUserPhoto["photoSource"] = null): AppUserPhoto => ({ id, email, photoUrl, photoSource });
  it("updates, keeps, skips and counts unmatched Salesforce users", () => {
    const next = SUPA.replace("head-800", "new");
    const plan = planHeadshotSync(
      [
        { email: "A@x.com", headshotPhotoUrl: next, userPhotoUrl: null },
        { email: "b@x.com", headshotPhotoUrl: SUPA, userPhotoUrl: null },
        { email: "c@x.com", headshotPhotoUrl: next, userPhotoUrl: null },
        { email: "d@x.com", headshotPhotoUrl: "https://bigthink.my.salesforce.com/profilephoto/005/F", userPhotoUrl: null },
        { email: "nobody@x.com", headshotPhotoUrl: next, userPhotoUrl: null },
      ],
      [user("1", "a@X.com", SUPA, "salesforce"), user("2", "b@x.com", SUPA, "salesforce"), user("3", "c@x.com", SUPA, "manual"), user("4", "d@x.com", SUPA, "salesforce"), user("5", "e@x.com", null)],
    );
    expect(plan.changes).toEqual([{ userId: "1", before: SUPA, after: next }]);
    expect(plan).toMatchObject({ unchanged: 1, skippedManual: 1, skippedNoPhoto: 1, unmatched: 1 });
  });
});
