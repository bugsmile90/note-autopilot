#!/usr/bin/env node
// A note post you write yourself (notes/<slug>.md, a draft until you set status: ready).
// Usage:
//   npm run new -- <slug> --title "…" [--hashtags 中小企業,AI導入] [--service <id>]
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import YAML from "yaml";
import { loadProfile, PLATFORM_DIRS, rel, ROOT, todosFor } from "./lib/common.mjs";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    title: { type: "string", default: "" },
    hashtags: { type: "string", default: "" },
    service: { type: "string" },
  },
});
// `npm run new -- note <slug>` (the old form) still works.
const [slug] = positionals[0] === "note" ? positionals.slice(1) : positionals;
const platform = "note";
const fail = (m) => {
  console.error(`new: ${m}`);
  process.exit(1);
};
if (!slug) fail('usage: npm run new -- <slug> --title "…"');
if (!/^[a-z0-9_-]+$/i.test(slug)) fail("slug: use letters, digits, - and _ only");

const file = path.join(ROOT, PLATFORM_DIRS[platform], `${slug}.md`);
if (fs.existsSync(file)) fail(`${rel(file)} already exists`);

const list = (s) => s.split(",").map((x) => x.trim()).filter(Boolean);
const profile = loadProfile();
const services = profile.services ?? [];
const service = values.service ? services.find((s) => s.id === values.service) : services[0];
if (values.service && !service) fail(`no service "${values.service}" in profile.yml (have: ${services.map((s) => s.id).join(", ")})`);

// url: filled in by npm run note:draft once the post is public, so the hub site lists it.
const frontMatter = { title: values.title, status: "draft", hashtags: list(values.hashtags), service: service?.id ?? null, url: null };

const body = fs
  .readFileSync(path.join(ROOT, "templates", "note.md"), "utf8")
  .replaceAll("{{PATH}}", rel(file))
  .replaceAll("{{PERSONA}}", profile.persona ?? "私")
  .replaceAll("{{SERVICE_NAME}}", service?.name ?? "TODO")
  .replaceAll("{{SERVICE_URL}}", service?.url ?? "TODO")
  .replaceAll("{{CONTACT_URL}}", profile.contact_url ?? "TODO");

fs.writeFileSync(file, `---\n${YAML.stringify(frontMatter)}---\n\n${body}`);
console.log(`created ${rel(file)} (draft)`);
console.log(`when it's ready: set status: ready, then npm run check -- ${rel(file)}`);
const todos = todosFor(profile, platform);
if (todos.length) console.log(`note: fill these in profile.yml before publishing: ${todos.join(", ")}`);
