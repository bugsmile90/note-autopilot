#!/usr/bin/env node
// Releases the writer's note articles that are due: note-src/<slug>.md whose published_at (and
// autopilot.yml note_time that day) has come becomes notes/<slug>.md, with a header image and
// hashtags, so the same Publish run puts it on note (scripts/note-draft.mjs).
//   node scripts/note-release.mjs              release everything that's due now
//   node scripts/note-release.mjs --at 12:00   if it's up to 5½ h before 12:00 JST, wait until then
//
// Each post carries a hidden marker line; a note post you wrote yourself (no marker) is never
// overwritten. Editing note-src/<slug>.md updates the post until it's public on note; after
// that, edit notes/<slug>.md itself. Its header image comes from your library
// (notes/covers/covers.yml), unless note-src/<slug>.md sets `cover:` or you put notes/<slug>.jpg or .png.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chooseCover, coverPath, coverUsage, loadCovers } from "./lib/note-covers.mjs";
import matter from "gray-matter";
import YAML from "yaml";
import { loadProfile, rel, ROOT } from "./lib/common.mjs";
import { imageBase, jstDay, NOTE_SRC_DIR, NOTE_TIME, noteSources, publishedAt, zennToNote } from "./lib/schedule.mjs";

// The hidden first line of every post this tool makes. Posts made before 2026-12-01 name the
// Zenn-style article they came from (articles/ or off-zenn/); they're still ours.
const MARK = (slug) => `<!-- written by the autopilot: edit ${NOTE_SRC_DIR}/${slug}.md, not this post -->`;
const isOurs = (content, slug) => content.includes(MARK(slug)) || new RegExp(`<!-- crossposted from (articles|off-zenn)/${slug}\\.md`).test(content);
const write = (file, fm, body) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `---\n${YAML.stringify(fm)}---\n${body.endsWith("\n") ? body : `${body}\n`}`);
};

/**
 * note readers browse a few big hashtags (each has a 人気 list), so every post carries one of
 * them: #生成AI when it's about AI, otherwise #仕事術. First, so it survives note's limit of 5.
 */
export const BIG_HASHTAGS = ["生成AI", "仕事術"];
export function withBigHashtag(tags, text) {
  const list = [...new Set(tags.map((t) => String(t).replace(/^#/, "")).filter(Boolean))];
  if (list.some((t) => BIG_HASHTAGS.includes(t))) return list.slice(0, 5);
  const big = /\bAI\b|生成AI|ChatGPT|Claude|Gemini|LLM|RAG|エージェント|人工知能/i.test(text) ? "生成AI" : "仕事術";
  return [big, ...list].slice(0, 5);
}

function release(a, { root, base, cover }) {
  const out = path.join(root, "notes", `${a.slug}.md`);
  let old = null;
  if (fs.existsSync(out)) {
    old = matter(fs.readFileSync(out, "utf8"));
    if (!isOurs(old.content, a.slug)) return ["skipped", "a note post you wrote with the same name already exists"];
    if (old.data.url) return ["unchanged"]; // already public on note: edit notes/<slug>.md itself
  }
  const title = String(a.data.title);
  const tags = Array.isArray(a.data.hashtags) ? a.data.hashtags : [];
  // Keep what note-draft.mjs wrote back (note_id, note_key, note_hash).
  const fm = { title, status: "ready", hashtags: withBigHashtag(tags, `${title} ${tags.join(" ")} ${a.content}`) };
  for (const k of ["cover", "note_id", "note_key", "note_hash"]) if (old?.data[k] != null) fm[k] = old.data[k];
  fm.url = null;
  // Your own header image (notes/<slug>.png or .jpg, 1280×670) wins, then a `cover:` you set in
  // note-src/<slug>.md (say covers/yume-02.jpg); otherwise the library image that fits best.
  const own = ["png", "jpg", "jpeg"].map((ext) => path.join(root, "notes", `${a.slug}.${ext}`)).find((f) => fs.existsSync(f));
  if (own) fm.cover = path.basename(own);
  else if (typeof a.data.cover === "string" && a.data.cover) fm.cover = a.data.cover;
  else if (!fm.cover && cover) {
    const chosen = cover({ title, topics: tags });
    if (chosen) fm.cover = chosen;
  }
  const body = `${MARK(a.slug)}\n${zennToNote(a.content.replace(/^\n+/, ""), { base })}`;
  if (old && old.data.title === fm.title && old.data.cover === fm.cover && JSON.stringify(old.data.hashtags) === JSON.stringify(fm.hashtags) && old.content.trim() === body.trim()) return ["unchanged"];
  write(out, fm, body);
  return [old ? "updated" : "created"];
}

/**
 * Writes or refreshes notes/<slug>.md for every note article in note-src/ that's due: its
 * published_at has come, and so has `noteTime` (Japan time) on that day. `cover({ title, topics })`
 * returns the header image for a new post, as a path relative to notes/ (or null for none).
 */
export function releaseNotes({ root = ROOT, profile, now = new Date(), cover = null, noteTime = NOTE_TIME }) {
  const base = imageBase(profile);
  const due = (a) => now >= Math.max(a.at.getTime(), publishedAt(`${jstDay(a.at)} ${noteTime}`)?.getTime() ?? 0);
  return noteSources(root)
    .filter((a) => a.at && due(a))
    .map((a) => {
      const [action, reason = ""] = release(a, { root, base, cover });
      return { slug: a.slug, file: rel(path.join(root, "notes", `${a.slug}.md`)), action, reason };
    });
}

/** Longest wait for --at: the Publish workflow's earliest run is about 5 h before the post time. */
export const MAX_WAIT_MS = 5.5 * 60 * 60 * 1000;

/** Milliseconds to wait until hh:mm Japan time today (0 if that's passed or more than 5½ h away). */
export function msUntil(hhmm, now = new Date()) {
  const target = publishedAt(`${jstDay(now)} ${hhmm}`);
  const ms = target - now;
  return ms > 0 && ms <= MAX_WAIT_MS ? ms : 0;
}

if (fileURLToPath(import.meta.url) === path.resolve(process.argv[1] ?? "")) {
  const i = process.argv.indexOf("--at");
  if (i > 0) {
    const wait = msUntil(process.argv[i + 1] ?? NOTE_TIME);
    if (wait) {
      console.log(`note-release: waiting ${Math.round(wait / 1000)} s until ${process.argv[i + 1]} JST`);
      await new Promise((r) => setTimeout(r, wait));
    }
  }
  const autopilot = path.join(ROOT, "autopilot.yml");
  const settings = fs.existsSync(autopilot) ? (YAML.parse(fs.readFileSync(autopilot, "utf8")) ?? {}) : {};
  // The image library in notes/covers/covers.yml (since 2026-12-02 your 60 yume-NN images):
  // least used first, then the best keyword match.
  const covers = loadCovers();
  const used = coverUsage();
  const results = releaseNotes({
    profile: loadProfile(),
    noteTime: /^[0-2]\d:[0-5]\d$/.test(String(settings.note_time ?? "")) ? String(settings.note_time) : NOTE_TIME,
    cover: ({ title, topics }) => {
      const pick = chooseCover(covers, { title, topics, used });
      if (!pick) return null;
      used[coverPath(pick)] = (used[coverPath(pick)] ?? 0) + 1;
      return coverPath(pick);
    },
  });
  for (const r of results) if (r.action !== "unchanged") console.log(`note-release: ${r.action} ${r.file}${r.reason ? ` — ${r.reason}` : ""}`);
  if (!results.some((r) => r.action !== "unchanged")) console.log("note-release: nothing new is due");
}
