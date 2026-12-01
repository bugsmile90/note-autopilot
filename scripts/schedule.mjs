#!/usr/bin/env node
// Your note calendar: every note article the writer prepared (note-src/), by date, and where it
// stands. "scheduled" ones go to note at their time (autopilot.yml note_time); "posted" ones are
// on note; "failed" ones didn't pass the checks and never go out.
//   npm run schedule
import fs from "node:fs";
import path from "node:path";
import matter from "gray-matter";
import YAML from "yaml";
import { rel, ROOT } from "./lib/common.mjs";
import { jstDay, NOTE_TIME, noteSources } from "./lib/schedule.mjs";

const settings = fs.existsSync(path.join(ROOT, "autopilot.yml")) ? (YAML.parse(fs.readFileSync(path.join(ROOT, "autopilot.yml"), "utf8")) ?? {}) : {};
const time = /^[0-2]\d:[0-5]\d$/.test(String(settings.note_time ?? "")) ? String(settings.note_time) : NOTE_TIME;
const posted = (slug) => {
  const file = path.join(ROOT, "notes", `${slug}.md`);
  return fs.existsSync(file) && Boolean(matter(fs.readFileSync(file, "utf8")).data.url);
};

const articles = noteSources(ROOT);
if (!articles.length) console.log("No note articles yet: the Write workflow (npm run autowrite) makes them.");
for (const a of articles) {
  const when = a.at ? `${jstDay(a.at)} ${time}` : "(no date)       ";
  const state = a.failed ? "failed   " : posted(a.slug) ? "posted   " : "scheduled";
  console.log(`${when}  ${state}  ${a.data.title ?? a.slug}  (${rel(a.file)})`);
}
