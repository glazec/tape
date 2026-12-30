// Read only. Run from the exact release checkout with the previous release as argv[2].
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { build } from "esbuild";
import { readMigrationFiles } from "drizzle-orm/migrator";

function run(program, ...args) {
  return execFileSync(program, args, { encoding: "utf8", timeout: 45000, stdio: ["ignore", "pipe", "inherit"] }).trim();
}
const git = (...args) => run("git", ...args);
const railway = (...args) => run("railway", ...args);
const base = process.argv[2];
assert(base && /^[a-f0-9]{7,40}$/.test(base), "Pass the preceding production commit SHA");
const head = git("rev-parse", "HEAD");
git("merge-base", "--is-ancestor", base, head);
assert(!git("status", "--porcelain"), "Run verification from a clean release checkout");
const changed = git("diff", "--name-only", base, head).split("\n");
const project = JSON.parse(railway("status", "--json"));
assert.equal(project.name, "tape");
const env = project.environments.edges.find(e => e.node.name === "production").node;
const web = "tape-web", media = "meeting-note-image-worker", mcp = "meeting-note-mcp";
const services = Object.fromEntries(env.serviceInstances.edges.map(({ node }) => [node.serviceName, node]));
const domain = service => "https://" + services[service].domains.serviceDomains[0].domain;
const origin = "https://tape.inevitable.tech";
function checkVersion(service) {
  const release = services[service].latestDeployment;
  assert.equal(release.status, "SUCCESS", service + " is not ready");
  const sha = release.meta.commitHash ?? release.meta.cliMessage?.match(/\b[a-f0-9]{40}\b/)?.[0];
  assert.equal(sha, head, service + " does not identify the target commit");
  console.log(service, sha);
}
async function probe(url, statuses) {
  const response = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(15000) });
  assert(statuses.includes(response.status), url + " returned " + response.status);
  console.log(response.status, url);
  return response;
}
function ssh(service, command) {
  return railway("ssh", "-s", service, "-e", "production", command).replaceAll("\r", "");
}
checkVersion(web);
assert.equal((await (await probe(origin + "/api/health/dashboard", [200])).json()).ok, true);
const publicPages = ["privacy", "terms", "blog", "auth/sign-in"];
for (const page of publicPages) {
  if (changed.some(file => file.startsWith("app/" + page + "/"))) await probe(origin + "/" + page, [200]);
}
if (changed.includes("app/page.tsx")) await probe(origin + "/", [200]);
const protectedPages = ["dashboard", "research", "intel", "usage", "settings/team",
  "people/smoke-test-value", "meetings/00000000-0000-4000-8000-000000000301"];
if (changed.some(file => /^(components|app|lib)\//.test(file))) {
  for (const path of protectedPages) {
    const response = await probe(origin + "/" + path, [200, 302, 303, 307, 308]);
    // Streaming routes can send their headers before the session check resolves.
    if (response.status === 200) {
      assert.match(await response.text(), /NEXT_REDIRECT;replace;\/auth\/sign-in[?;]/);
    } else {
      const destination = new URL(response.headers.get("location"), origin);
      assert.equal(destination.origin + destination.pathname, origin + "/auth/sign-in");
    }
  }
}
if (changed.some(file => file.startsWith("mcp/meeting-note/"))) checkVersion(mcp);
await probe(domain(mcp) + "/mcp", [401, 405]);
await probe(domain(media) + "/health", [200]);

// Compare migration hashes without retrieving a production connection string.
const migrations = readMigrationFiles({ migrationsFolder: "db/migrations" });
const query = 'select hash,created_at from drizzle.__drizzle_migrations order by created_at';
const hashes = ssh(web, `node -e 'require("@neondatabase/serverless").neon(process.env.DATABASE_URL).query("${query}").then(rows=>console.log(JSON.stringify(rows)))'`);
const ledger = JSON.parse(hashes);
assert.deepEqual(ledger.map(r => Number(r.created_at)), migrations.map(m => m.folderMillis), "Migration sequence differs from release");
// Only the two observed historical pairs may differ. Changes to either
// local file or any other stored hash must fail verification.
const historical = new Map([
  ["71cc6383919c36bfaf800843ed9b0827ece9b89edcf8fe2efaa42d2efad2d99f", "f9609ac4593f58f6c34240591197aeda7deb20eba00f5d2e083083de11bac8ab"],
  ["66224f438dbdde924f7f9186e816466d6f85d987743ca67e83fb641eeb87c8d0", "a7b175f567f593c17db14e0f083e2d9cf7e2545d5ba57b42853c85ffbb3899b3"],
]);
for (const [index, migration] of migrations.entries()) {
  if (migration.hash === ledger[index].hash) continue;
  assert.equal(ledger[index].hash, historical.get(migration.hash), "Migration hash mismatch at " + index);
  console.warn("Known historical migration hash mismatch at index", index);
}
console.log(migrations.length, "migration timestamps checked");

// Bundle the two entry points locally so the worker check also covers shared imports.
const expected = [];
process.env.DATABASE_URL = process.env.DATABASE_AUTHENTICATED_URL = "postgresql://ci:ci@127.0.0.1:1/offline";
for (const [app, entry, url] of [
  ["meeting-transcript", "inngest/functions.ts", origin],
  ["meeting-image-worker", "services/image-worker/functions.ts", domain(media)],
]) {
  const bundle = await build({ entryPoints: [entry], bundle: true, platform: "node", format: "esm",
    packages: "external", alias: { "next/headers": "next/headers.js", "next/navigation": "next/navigation.js" },
    metafile: true, outfile: "dist/verify-" + app + ".mjs" });
  if (app === "meeting-image-worker" && changed.some(file => Object.hasOwn(bundle.metafile.inputs, file) ||
    /^(services\/image-worker\/|Dockerfile.image-worker|railway.json|package(-lock)?.json$)/.test(file))) checkVersion(media);
  const { functions } = await import("../dist/verify-" + app + ".mjs");
  for (const fn of functions) {
    for (const config of fn.getConfig({ appPrefix: app, baseUrl: new URL(url) })) {
      expected.push([app, url + "/api/inngest", config.id, config.triggers]);
    }
  }
}
const sql = "select json_build_array(a.name,a.url,f.slug,f.config::json->'triggers') from functions f join apps a on a.id=f.app_id where f.archived_at is null and a.archived_at is null and coalesce(a.error,'')='' and a.name in ('meeting-transcript','meeting-image-worker') order by f.slug";
const live = ssh("Postgres", `psql -XwAtP pager=off -U postgres -d railway -c "${sql}"`);
assert.deepEqual(live.split("\n").map(line => JSON.parse(line)), JSON.parse(JSON.stringify(expected.sort((a, b) => a[2] < b[2] ? -1 : 1))));
console.log(expected.length, "Inngest functions, triggers and callback URLs matched");
