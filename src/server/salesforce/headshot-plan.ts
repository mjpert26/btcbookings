import { isAllowedRemoteImageHost } from "@/lib/image-hosts";

/**
 * Pure rules of the Salesforce headshot sync (src/server/salesforce/headshots.ts): which
 * Salesforce URL is usable as a photo, and which app.users rows change.
 */

const MAX_URL_LENGTH = 2048;

/** Salesforce's generic avatar (no photo uploaded), on any host. */
function isSalesforceDefaultAvatar(url: URL): boolean {
  const path = url.pathname.toLowerCase();
  return path.includes("/profilephoto/005/") || path.includes("lightning_blue_profile_avatar") || path.endsWith("/profilephoto/005");
}

/**
 * The photo URL to store for a Salesforce URL value, or null when the value is not usable.
 *
 * - A Next.js image proxy URL (`/_next/image?url=<encoded url>&w=..&q=..`, as copied from the
 *   website) is replaced by its inner `url` parameter.
 * - The result must be https, without credentials or a port, on a host the Content-Security-Policy
 *   img-src allows (src/lib/image-hosts.ts), and not the Salesforce default avatar.
 * - The fragment is dropped; the query string is kept.
 */
export function normalizeHeadshotUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const value = raw.trim();
  if (!value || value.length > MAX_URL_LENGTH) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.pathname === "/_next/image") {
    const inner = url.searchParams.get("url");
    if (!inner) return null;
    try {
      url = new URL(inner);
    } catch {
      // A relative inner URL points at the website's own files, which img-src does not allow.
      return null;
    }
  }
  if (url.protocol !== "https:") return null;
  if (url.username || url.password || url.port) return null;
  if (!isAllowedRemoteImageHost(url.hostname)) return null;
  if (isSalesforceDefaultAvatar(url)) return null;
  url.hash = "";
  const out = url.toString();
  return out.length > MAX_URL_LENGTH ? null : out;
}

/** One active Salesforce user as the n8n workflow returns it. */
export type SalesforceHeadshot = { email: string; headshotPhotoUrl: string | null; userPhotoUrl: string | null };

/** The photo of a Salesforce user: Headshot_Photo__c when usable, else User_Photo_URL__c. */
export function headshotFor(u: SalesforceHeadshot): string | null {
  return normalizeHeadshotUrl(u.headshotPhotoUrl) ?? normalizeHeadshotUrl(u.userPhotoUrl);
}

export type PhotoSource = "salesforce" | "manual";

export type AppUserPhoto = { id: string; email: string; photoUrl: string | null; photoSource: PhotoSource | null };

export type HeadshotChange = { userId: string; before: string | null; after: string };

export type HeadshotPlan = {
  changes: HeadshotChange[];
  /** Matched users whose photo already equals the Salesforce value. */
  unchanged: number;
  /** Matched users left alone: a manual photo, or no usable Salesforce value. */
  skippedManual: number;
  skippedNoPhoto: number;
  /** Active Salesforce users without an app user of the same email. */
  unmatched: number;
};

/**
 * Decides the updates. Users are matched by lowercased, trimmed email. When several active
 * Salesforce users share an email, the first with a usable photo wins. A user is never cleared:
 * without a usable Salesforce value the stored photo stays. A photo_source of 'manual' is never
 * overwritten.
 */
export function planHeadshotSync(sfUsers: readonly SalesforceHeadshot[], appUsers: readonly AppUserPhoto[]): HeadshotPlan {
  const sfByEmail = new Map<string, string | null>();
  for (const u of sfUsers) {
    const email = u.email.trim().toLowerCase();
    if (!email) continue;
    if (sfByEmail.get(email)) continue;
    sfByEmail.set(email, headshotFor(u));
  }
  const plan: HeadshotPlan = { changes: [], unchanged: 0, skippedManual: 0, skippedNoPhoto: 0, unmatched: 0 };
  const matched = new Set<string>();
  for (const user of appUsers) {
    const email = user.email.trim().toLowerCase();
    if (!sfByEmail.has(email)) continue;
    matched.add(email);
    const photo = sfByEmail.get(email) ?? null;
    if (!photo) plan.skippedNoPhoto++;
    else if (user.photoSource === "manual") plan.skippedManual++;
    else if (user.photoUrl === photo) plan.unchanged++;
    else plan.changes.push({ userId: user.id, before: user.photoUrl, after: photo });
  }
  for (const email of sfByEmail.keys()) if (!matched.has(email)) plan.unmatched++;
  return plan;
}
