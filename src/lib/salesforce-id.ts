import { z } from "zod";

/**
 * Salesforce record Ids. A 15-character Id is case-sensitive; the 18-character form adds a
 * 3-character checksum of the letter case, so it is safe to compare case-insensitively. The
 * app stores 18-character Ids. Pure functions, safe in client and server code.
 */

/** Key prefixes of the objects the app stores Ids of. */
export const SALESFORCE_ID_PREFIX = { lead: "00Q", user: "005", task: "00T", queue: "00G" } as const;
export type SalesforceIdPrefix = (typeof SALESFORCE_ID_PREFIX)[keyof typeof SALESFORCE_ID_PREFIX];

const ID_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ012345";
const ID_SHAPE = /^[A-Za-z0-9]{15}([A-Za-z0-9]{3})?$/;

/**
 * Converts a 15-character Salesforce id to its 18-character case-insensitive form.
 * 18-character ids are returned with the checksum suffix recomputed from the first 15.
 */
export function toSalesforceId18(id: string): string {
  if (id.length !== 15 && id.length !== 18) throw new Error("invalid Salesforce id length");
  const base = id.slice(0, 15);
  let suffix = "";
  for (let block = 0; block < 3; block++) {
    let flags = 0;
    for (let i = 0; i < 5; i++) {
      const ch = base.charAt(block * 5 + i);
      if (ch >= "A" && ch <= "Z") flags |= 1 << i;
    }
    suffix += ID_CHARS.charAt(flags);
  }
  return base + suffix;
}

/**
 * The 18-character form of `raw` when it is a 15- or 18-character Id with the given prefix and,
 * for 18 characters, a correct checksum (compared without regard to case). Surrounding spaces
 * are ignored. Returns null otherwise.
 */
export function normalizeSalesforceId(raw: unknown, prefix: SalesforceIdPrefix): string | null {
  if (typeof raw !== "string") return null;
  const id = raw.trim();
  if (!ID_SHAPE.test(id) || !id.startsWith(prefix)) return null;
  const id18 = toSalesforceId18(id);
  if (id.length === 18 && id.slice(15).toUpperCase() !== id18.slice(15)) return null;
  return id18;
}

/** True when `value` is an 18-character Id with the given prefix and a correct checksum. */
export function isSalesforceId18(value: unknown, prefix: SalesforceIdPrefix): value is string {
  return typeof value === "string" && value.length === 18 && normalizeSalesforceId(value, prefix) === value;
}

/** Input pattern of a 15- or 18-character Id with the given prefix (for forms and OpenAPI). */
export function salesforceIdPattern(prefix: SalesforceIdPrefix): RegExp {
  return new RegExp(`^${prefix}[A-Za-z0-9]{12}([A-Za-z0-9]{3})?$`);
}

/**
 * A Zod string that accepts a 15- or 18-character Id with the given prefix and outputs the
 * 18-character form. An 18-character value with a wrong checksum is refused.
 */
export function salesforceIdSchema(prefix: SalesforceIdPrefix, message = `Use a Salesforce Id that starts with ${prefix} (15 or 18 characters).`) {
  return z
    .string()
    .trim()
    .regex(salesforceIdPattern(prefix), message)
    .transform((value, ctx) => {
      const id = normalizeSalesforceId(value, prefix);
      if (!id) {
        ctx.addIssue({ code: "custom", message });
        return z.NEVER;
      }
      return id;
    });
}
