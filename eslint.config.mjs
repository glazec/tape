import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  {
    files: ["components/meeting-followup.tsx", "components/meeting-research.tsx"],
    rules: {
      "no-restricted-syntax": [
        "error",
        {
          selector: "JSXOpeningElement[name.name=/^(h3|AppLabel)$/]",
          message: "Use MeetingFollowupSubheading for section titles (DESIGN.md, AI followup).",
        },
        {
          selector: "JSXOpeningElement[name.name='hr'], JSXAttribute[name.name='className'] Literal[value=/divide-y/]",
          message: "Separate followup sections and rows with whitespace (DESIGN.md, Spacing and surfaces).",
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
    "**/.build/**",
    "dist/**",
    "next-env.d.ts",
    "node_modules/**",
    "test-results/**",
    "playwright-report/**",
    "coverage/**",
    ".vercel/**",
    ".superpowers/**",
    ".worktrees/**",
    "tmp/**",
  ]),
]);

export default eslintConfig;
