const BASE = "http://btc.invalid";

/** Control characters and backslashes. Browsers strip or reinterpret them in URLs. */
const UNSAFE_CHARS = /[\x00-\x1f\x7f\\]/;

/** A same-origin path: one leading slash that is not followed by a slash or a backslash. */
function isLocalPath(value: string): boolean {
  return value.startsWith("/") && !value.startsWith("//") && !value.startsWith("/\\") && !UNSAFE_CHARS.test(value);
}

/**
 * Accepts only same-origin relative paths, to prevent open redirects after sign-in.
 * Control characters and backslashes are rejected outright because browsers strip or
 * reinterpret them (e.g. "/\t/evil.example" becomes "//evil.example").
 *
 * The path is normalized with the URL parser, which resolves dot segments, and the result is
 * checked again: "/.//evil.example" normalizes to "//evil.example", a protocol-relative URL.
 */
export function safeReturnTo(value: string | null | undefined, fallback = "/dashboard"): string {
  if (!value || value.length > 2048) return fallback;
  if (!isLocalPath(value)) return fallback;
  let parsed: URL;
  try {
    parsed = new URL(value, BASE);
  } catch {
    return fallback;
  }
  if (parsed.origin !== BASE) return fallback;
  const result = parsed.pathname + parsed.search + parsed.hash;
  if (!isLocalPath(result)) return fallback;
  // The result must also resolve to this origin on its own, so it can carry no scheme or host.
  try {
    if (new URL(result, BASE).origin !== BASE) return fallback;
  } catch {
    return fallback;
  }
  return result;
}
