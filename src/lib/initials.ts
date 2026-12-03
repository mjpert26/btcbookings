/** Initials of the first and last word of a name ("Ana María Lopez" gives "AL"), or "?" for an empty name. */
export function initials(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  if (!words.length) return "?";
  const first = (w: string) => Array.from(w)[0]?.toUpperCase() ?? "";
  return words.length === 1 ? first(words[0]) : first(words[0]) + first(words[words.length - 1]);
}
