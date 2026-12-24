// `npm run lint`. Mistakes only: tsc checks types, and nobody needs a robot's opinion on style.
import js from "@eslint/js";
import hooks from "eslint-plugin-react-hooks";
import globals from "globals";
import ts from "typescript-eslint";

export default ts.config(
  { ignores: ["dist/", "node_modules/", "server/node_modules/", "src-tauri/", "public/", ".claude/"] },
  // An "eslint-disable" that no longer hides anything is itself reported.
  { linterOptions: { reportUnusedDisableDirectives: "error" } },
  js.configs.recommended,
  ...ts.configs.recommended,
  {
    files: ["src/**/*.{ts,tsx}"],
    plugins: { "react-hooks": hooks },
    rules: { "react-hooks/rules-of-hooks": "error", "react-hooks/exhaustive-deps": "error" },
  },
  { files: ["server/**/*.js", "scripts/**/*.mjs", "e2e/**/*.ts", "*.config.*"], languageOptions: { globals: globals.node } },
  {
    rules: {
      // A timer that `finish()` clears has to be declared before it is set.
      "prefer-const": ["error", { ignoreReadBeforeAssign: true }],
      // Storage, abort and probe calls that may fail harmlessly.
      "no-empty": ["error", { allowEmptyCatch: true }],
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_", varsIgnorePattern: "^_", caughtErrors: "none", ignoreRestSiblings: true }],
    },
  },
);
