/**
 * Length in Unicode code points, the unit Postgres char_length() counts. String.length counts
 * UTF-16 units, so an emoji is 2 there and 1 in the database. Use this for every limit that
 * pairs with a char_length check.
 */
export function codePointLength(s: string): number {
  return Array.from(s).length;
}
