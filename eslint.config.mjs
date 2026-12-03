import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  // Web code passes the signed-in user, never a bare id, so that an admin signed in as the user
  // ("Sign in as") is recorded on audit entries: withSessionUser() instead of withUser().
  // tests/unit/with-user-actor.test.ts checks this rule.
  {
    files: ["src/app/**/*.{ts,tsx}"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              regex: "(^|/)server/db/client$",
              importNames: ["withUser"],
              message: "Use withSessionUser(user, ...) in web code; withUser() also accepts a bare id, which drops the Sign in as audit stamp.",
            },
          ],
        },
      ],
    },
  },
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
    ".claude/**",
  ]),
]);

export default eslintConfig;
