import { checkScene } from "./check-scene.mjs";
import { build } from "esbuild";
import { mkdir, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { execFileSync } from "node:child_process";

const scene = process.argv[2] ?? "gallery";
if (!["gallery", "capture", "sharing", "dashboard", "notes"].includes(scene)) {
  throw new Error("Unknown exploration scene");
}
const { outputFiles } = await build({
  entryPoints: [`tests/exploration/${scene}.tsx`],
  alias: { "@sentry/nextjs": "@sentry/browser", "next/navigation": "./tests/exploration/router.ts" },
  bundle: true,
  minify: true,
  write: false,
  define: { "process.env": "{}", "process.env.NODE_ENV": '"production"' },
});
const dir = `test-results/bombadil/${scene}`;
await mkdir(dir, { recursive: true });
const page = `${dir}/index.html`;
await writeFile(page, `<!doctype html><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; media-src data: blob:; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
<style>svg{width:20px}button{min-height:32px}img{max-width:160px}</style>
<div id="root" data-scene="${scene}"></div><script>${outputFiles[0].text}</script>`);
await checkScene(scene, pathToFileURL(page).href);
execFileSync("bombadil", [
  "browser", "test", "--headless", "--exit-on-violation",
  "--time-limit", process.env.BOMBADIL_DURATION ?? "30s",
  "--output-path", `${dir}/trace`, "--output-path-overwrite",
  pathToFileURL(page).href, "tests/exploration/properties.mjs",
], { stdio: "inherit" });
