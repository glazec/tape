import { build } from "esbuild";
import { mkdir, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { execFileSync } from "node:child_process";

const { outputFiles } = await build({
  entryPoints: ["tests/exploration/gallery.tsx"],
  alias: { "@sentry/nextjs": "@sentry/browser", "next/navigation": "./tests/exploration/router.ts" },
  bundle: true,
  minify: true,
  write: false,
  define: { "process.env": "{}", "process.env.NODE_ENV": '"production"' },
});
const dir = "test-results/bombadil";
await mkdir(dir, { recursive: true });
const page = `${dir}/gallery.html`;
await writeFile(page, `<!doctype html><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
<style>svg{width:20px}button{min-height:32px}img{max-width:160px}</style>
<div id="root"></div><script>${outputFiles[0].text}</script>`);
execFileSync("bombadil", [
  "browser", "test", "--headless", "--exit-on-violation",
  "--time-limit", process.env.BOMBADIL_DURATION ?? "30m",
  "--output-path", `${dir}/trace`, "--output-path-overwrite",
  pathToFileURL(page).href, "tests/exploration/properties.mjs",
], { stdio: "inherit" });
