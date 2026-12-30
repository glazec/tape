// Check the reports from the real database jobs, not the intentionally offline coverage run.
import { readdirSync, readFileSync } from "node:fs";
import { relative, join } from "node:path";

const reports = process.argv[2];
const ran = new Set();
const problems = [];
for (const name of readdirSync(reports).filter(n => n.endsWith(".json"))) {
  const { testResults } = JSON.parse(readFileSync(join(reports, name), "utf8"));
  for (const suite of testResults) {
    const file = relative(process.cwd(), suite.name);
    if (suite.assertionResults.some(a => a.status === "passed")) ran.add(file);
    for (const result of suite.assertionResults) {
      if (result.status === "passed") continue;
      // The only optional external call uses a paid model.
      if (file === "tests/intel-database.integration.test.ts" && result.status === "skipped" &&
          result.title === "scores recipients through the live model against the real authorized corpus") continue;
      problems.push(`${file}: ${result.status} ${result.fullName}`);
    }
  }
}
for (const name of readdirSync("tests", { recursive: true })) {
  if (!/\.test\.tsx?$/.test(name)) continue;
  const file = join("tests", name);
  if ((name.includes(".integration.test.") && name !== "video-frame-extraction.integration.test.ts") || /process\.env\.\w+_TEST_DATABASE(?:_URL)?\b/.test(readFileSync(file, "utf8"))) {
    if (!ran.has(file)) problems.push(`No database test results for ${file}`);
  }
}
if (problems.length) throw new Error(problems.join("\n"));
console.log(`Checked database execution reports from ${ran.size} suites`);
