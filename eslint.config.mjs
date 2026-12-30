import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

const auxiliaryHeading = {
  selector: [
    "JSXOpeningElement[name.name='AppLabel'] > JSXAttribute[name.name='as'] Literal[value=/^h[1-6]$/]",
    "JSXOpeningElement[name.name=/^h[1-6]$/] > JSXAttribute[name.name='className'] Identifier[name='appLabelClassName']",
    String.raw`JSXOpeningElement[name.name=/^h[1-6]$/] > JSXAttribute[name.name='className'] Literal[value=/text-label|text-\[11px\]/]`,
  ].join(", "),
  message: "Use a foreground Geist heading. Reserve 11px labels for auxiliary information (DESIGN.md, Typography).",
};

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  {
    files: ["app/**/*.tsx", "components/**/*.tsx"],
    ignores: ["app/page.tsx", "app/{auth,blog,privacy,terms}/**", "components/landing/**"],
    rules: { "no-restricted-syntax": ["error", auxiliaryHeading] },
  },
  {
    files: ["components/meeting-followup.tsx", "components/meeting-research.tsx"],
    rules: {
      "no-restricted-syntax": [
        "error",
        auxiliaryHeading,
        {
          selector: "JSXOpeningElement[name.name='h3']",
          message: "Use MeetingFollowupSubheading for section titles (DESIGN.md, AI followup).",
        },
        {
          selector: "JSXOpeningElement[name.name='hr'], JSXAttribute[name.name='className'] Literal[value=/divide-y/]",
          message: "Separate followup sections and rows with whitespace (DESIGN.md, Spacing and surfaces).",
        },
      ],
    },
  },
  {
    files: ["tests/{dashboard,calendar,meeting-list}*.test.{ts,tsx}"],
    rules: {
      "no-restricted-syntax": ["error", {
        selector: "NewExpression[callee.name='Date'][arguments.length=0], CallExpression[callee.object.name='Date'][callee.property.name='now'], CallExpression[callee.name='Date']",
        message: "Use an explicit reference instant for date-sensitive lists and calendar fixtures.",
      }],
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
