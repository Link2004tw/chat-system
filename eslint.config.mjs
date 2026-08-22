// @ts-check
import eslint from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  {
    ignores: ["dist/**", "node_modules/**", "**/*.cjs"],
  },
  eslint.configs.recommended,
  tseslint.configs.recommended,
  {
    files: ["**/*.ts"],
    rules: {
      // The codebase intentionally uses empty catches / catch(_){} for
      // best-effort cleanup (cache invalidation, temp-file removal). The
      // meaningful ones carry comments; don't force churn on all of them.
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", caughtErrors: "none" },
      ],
      // `any` is pervasive in the WS plugin and route handlers (Clerk
      // request augmentation, nano doc casts). Tightening it is a real
      // typing project, not a lint pass — tracked separately.
      "@typescript-eslint/no-explicit-any": "off",
    },
  },
);
