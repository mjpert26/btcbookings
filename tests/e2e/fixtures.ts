import { expect, test as base } from "@playwright/test";

/**
 * Playwright `test` that fails when a page logs a console error or throws an uncaught
 * exception, for example a React hydration mismatch. A spec or describe block that expects a
 * particular error (such as the browser's message for a 404 document) lists it with
 * `test.use({ allowedConsoleErrors: [/pattern/] })`.
 */

// `next dev` reports that the app CSP blocks eval (production builds never use it), and
// browsers request /favicon.ico, which the app does not serve.
const ALWAYS_ALLOWED = [/unsafe-eval/, /\/favicon\.ico\b/];

export const test = base.extend<{ allowedConsoleErrors: RegExp[]; failOnConsoleErrors: void }>({
  allowedConsoleErrors: [[], { option: true }],
  failOnConsoleErrors: [
    async ({ page, allowedConsoleErrors }, use) => {
      const errors: string[] = [];
      page.on("console", (m) => {
        if (m.type() === "error") errors.push(`${m.text()} (${m.location().url || "no url"})`);
      });
      page.on("pageerror", (e) => errors.push(`Uncaught: ${e.message}`));
      await use();
      const allowed = [...ALWAYS_ALLOWED, ...allowedConsoleErrors];
      expect(errors.filter((e) => !allowed.some((re) => re.test(e))), "console errors").toEqual([]);
    },
    { auto: true },
  ],
});

export { expect };
