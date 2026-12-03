import { expect, test } from "./fixtures";
import { ADMIN, APP_BASE, DB_URL, MARA_ID, USER, addSession, go, removeSession, signIn } from "./internal-helpers";

/**
 * Checks the shared helpers in internal-helpers.ts that other specs build on. The session
 * helpers need E2E_INTERNAL_DATABASE_URL.
 */
test.skip(!USER || !ADMIN, "E2E_USER_TOKEN and E2E_ADMIN_TOKEN are required");

test.describe("internal e2e helpers", () => {
  test("APP_BASE has no trailing slash", () => {
    expect(APP_BASE).toMatch(/^https?:\/\/[^/]+(\/.*[^/])?$/);
  });

  test("addSession signs a person in and removeSession signs them out", async ({ page }) => {
    test.skip(!DB_URL, "E2E_INTERNAL_DATABASE_URL is required");
    const token = `e2e-helpers-${test.info().workerIndex}-${test.info().retry}-${Date.now()}`;
    await addSession(token, MARA_ID);
    try {
      await signIn(page, token);
      const signedIn = await page.request.get("/api/auth/state");
      expect(((await signedIn.json()) as { state: string | null }).state).toBe(`${MARA_ID}|manager|`);
      await go(page, "/dashboard");
      await expect(page).toHaveURL(/\/dashboard$/);
    } finally {
      await removeSession(token);
    }
    const signedOut = await page.request.get("/api/auth/state");
    expect(((await signedOut.json()) as { state: string | null }).state).toBeNull();
    await page.goto("/dashboard");
    await expect(page).toHaveURL(/\/login/);
  });
});
