import js from "@eslint/js";
import tseslint from "typescript-eslint";

// Money must never be a JS `number` (CLAUDE.md rule 1). We forbid `number` on
// money-like names and forbid float helpers in the money package.
const MONEY_NAME = "/^(amount|minor|price|total|tax|fee|value|rate|subtotal|net|gross|vat)$/i";

export default tseslint.config(
  { ignores: ["**/node_modules/**", "**/coverage/**", "**/dist/**", "archive/**"] },
  js.configs.recommended,
  ...tseslint.configs.strictTypeChecked,
  {
    languageOptions: {
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
    rules: {
      "@typescript-eslint/no-explicit-any": "error",
      "@typescript-eslint/restrict-template-expressions": ["error", { allowNumber: true }],
      "no-restricted-syntax": [
        "error",
        {
          selector: `TSPropertySignature[key.name=${MONEY_NAME}] TSNumberKeyword`,
          message: "Money must not be a number; use bigint minor units or Rational.",
        },
        {
          selector: `Identifier[name=${MONEY_NAME}] > TSTypeAnnotation TSNumberKeyword`,
          message: "Money must not be a number; use bigint minor units or Rational.",
        },
      ],
    },
  },
  {
    files: ["packages/money/src/**/*.ts", "packages/fx/src/**/*.ts"],
    rules: {
      "no-restricted-globals": ["error", "parseFloat", "parseInt"],
      "no-restricted-properties": [
        "error",
        { object: "Math", message: "No float math in money." },
        { object: "Number", property: "parseFloat" },
        { object: "Number", property: "parseInt" },
      ],
    },
  },
  { files: ["**/*.js"], ...tseslint.configs.disableTypeChecked },
);
