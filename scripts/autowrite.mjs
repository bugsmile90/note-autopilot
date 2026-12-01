#!/usr/bin/env node
// Writes the next note posts on its own: one for every day, posted at autopilot.yml note_time.
// The Write workflow runs this every morning; settings are in autopilot.yml. The steps are
// autowrite in lib/writer-core.mjs; the Publish workflow puts each post on note at its time.
//   npm run autowrite            fill the open days (needs ANTHROPIC_API_KEY)
import fs from "node:fs";
import path from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import { loadProfile, ROOT } from "./lib/common.mjs";
import { trendDigest } from "./lib/trends.mjs";
import { autowrite, claudeSettings, claudeSteps, loadConfig, openSlots } from "./lib/writer-core.mjs";

const out = (k, v) => process.env.GITHUB_OUTPUT && fs.appendFileSync(process.env.GITHUB_OUTPUT, `${k}=${v}\n`);
const summary = (text) => process.env.GITHUB_STEP_SUMMARY && fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${text}\n`);

const config = loadConfig(ROOT);
out("mode", config.mode);
if (!config.enabled) {
  console.log("autowrite: off (autopilot.yml enabled: false)");
  process.exit(0);
}
if (!openSlots(ROOT, new Date(), config.days_ahead, { time: config.note_time }).length) {
  console.log("autowrite: the next days already have note posts");
  process.exit(0);
}
if (!process.env.ANTHROPIC_API_KEY) {
  console.error("autowrite: ANTHROPIC_API_KEY is not set (add it as a repository secret)");
  process.exit(1);
}

const ideasFile = path.join(ROOT, "ideas.md");
const results = await autowrite({
  root: ROOT,
  profile: loadProfile(),
  config,
  steps: claudeSteps(new Anthropic(), (m) => console.error(m), claudeSettings(config)),
  ideas: fs.existsSync(ideasFile) ? fs.readFileSync(ideasFile, "utf8") : "",
  log: (m) => console.log(m),
  // What's being liked on note right now, for planning the topic and title.
  trends: () => trendDigest({ log: (m) => console.log(m) }),
});
if (!results.length) console.log("autowrite: nothing written (budget used up, or the next days are filled)");

const ok = results.filter((r) => r.status !== "failed");
const lines = ["### Autopilot (note)", ""];
for (const r of results) {
  lines.push(`- **${r.status}** · ${r.date} · ${r.title ?? "(no topic)"} · ${r.pillar} · $${r.cost_usd}${r.file ? ` · \`${r.file}\`` : ""}`);
  for (const p of r.problems ?? []) lines.push(`  - ${p}`);
}
summary(lines.join("\n"));
console.log(lines.join("\n"));
out("changed", String(results.length > 0));
out("written", String(ok.length));
out("titles", JSON.stringify(ok.map((r) => `${r.date} ${r.title}`)));
// Fail the run (GitHub emails you) when a day couldn't be filled.
if (results.some((r) => r.status === "failed")) process.exit(1);
