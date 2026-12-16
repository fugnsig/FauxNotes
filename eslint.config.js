import js from "@eslint/js";
import globals from "globals";

export default [
  // compat.js is deliberately ES5 for browsers without module support.
  { ignores: ["static/js/compat.js"] },
  js.configs.recommended,
  {
    files: ["static/js/**/*.js"],
    languageOptions: { ecmaVersion: 2022, sourceType: "module", globals: globals.browser },
    rules: { "no-control-regex": "off", eqeqeq: "error", "prefer-const": "error", "no-var": "error" },
  },
  {
    files: ["tests/js/**/*.mjs"],
    languageOptions: { ecmaVersion: 2022, sourceType: "module", globals: globals.node },
  },
];
