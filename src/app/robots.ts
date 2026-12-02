import type { MetadataRoute } from "next";

/**
 * GET /robots.txt. Booking pages are shared by link and manage links carry tokens, so no
 * part of the app is meant to be crawled or indexed.
 */
export default function robots(): MetadataRoute.Robots {
  return { rules: { userAgent: "*", disallow: "/" } };
}
