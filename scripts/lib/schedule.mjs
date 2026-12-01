// One note post a day. The writer (scripts/autowrite.mjs) saves each one in note-src/<slug>.md
// with published_at "YYYY-MM-DD hh:mm" (autopilot.yml note_time); at that time the Publish
// workflow turns it into notes/<slug>.md (scripts/note-release.mjs) and puts it on note.
// All times are Japan time (JST, UTC+9).
import fs from "node:fs";
import path from "node:path";
import matter from "gray-matter";

/** When note gets the day's post unless autopilot.yml sets note_time. */
export const NOTE_TIME = "12:00";
const JST_MS = 9 * 60 * 60 * 1000;

/** The writer's note articles, before they go to note (notes/ holds the posts themselves). */
export const NOTE_SRC_DIR = "note-src";

/** "YYYY-MM-DD" of a moment, in Japan time. */
export const jstDay = (date) => new Date(date.getTime() + JST_MS).toISOString().slice(0, 10);

/** A published_at ("YYYY-MM-DD", "YYYY-MM-DD hh:mm" or a YAML date) as a moment; null if unset or invalid. */
export function publishedAt(value) {
  if (value == null || value === "") return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : publishedAt(value.toISOString().slice(0, 10));
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2}))?$/.exec(String(value).trim());
  if (!m) return null;
  const [, y, mo, d, h = "00", mi = "00"] = m;
  const t = Date.UTC(+y, +mo - 1, +d, +h, +mi) - JST_MS;
  return Number.isNaN(t) ? null : new Date(t);
}

/** Is this (archived) Zenn article live at `now`? (published, and its scheduled time has come.) The site uses it. */
export function isLive(data, now = new Date()) {
  if (data.published !== true) return false;
  const at = publishedAt(data.published_at);
  return !at || at <= now;
}

const byDate = (a, b) => (a.at?.getTime() ?? Infinity) - (b.at?.getTime() ?? Infinity) || a.slug.localeCompare(b.slug);

/**
 * The writer's note articles (note-src/), by date. Each has `at` (its published_at as a moment,
 * null for a failed one, which never goes out) and `failed`.
 */
export function noteSources(root) {
  const dir = path.join(root, NOTE_SRC_DIR);
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".md"))
    .map((f) => {
      const file = path.join(dir, f);
      const { data, content } = matter(fs.readFileSync(file, "utf8"));
      const failed = data.status === "failed" || !data.title || !content.trim();
      return { file, slug: path.basename(f, ".md"), data, content, failed, at: failed ? null : publishedAt(data.published_at) };
    })
    .sort(byDate);
}

/** Where /images/… files are on the web (your public GitHub repo), for note posts. */
export function imageBase(profile) {
  const gh = profile.platforms?.github;
  if (!gh || /^\s*TODO/.test(gh)) return null;
  // The repo is named in site_repo; before the custom domain its name was the site's host.
  const repo = profile.site_repo ?? new URL(profile.site_url).host;
  return `https://raw.githubusercontent.com/${gh}/${repo}/main/images/`;
}

const embed = (kind, arg) =>
  kind === "youtube" && !/^https?:/.test(arg) ? `https://www.youtube.com/watch?v=${arg}` : arg;

/**
 * Zenn-style Markdown → plain Markdown for note: embeds become bare URLs, /images/ web URLs,
 * :::message blocks quotes, and :::details blocks are opened up. The writer is told not to use
 * these blocks, but a slip (or an archived Zenn article sent with `npm run note`) still reads well.
 */
export function zennToNote(markdown, { base = null } = {}) {
  const stack = [];
  const out = [];
  const md = markdown
    .replace(/^@\[(\w+)\]\(([^)\s]+)\)\s*$/gm, (_, kind, arg) => embed(kind, arg))
    .replace(/\]\(\/images\//g, base ? `](${base}` : "](/images/");
  for (const line of md.split("\n")) {
    let m;
    if ((m = /^(:{3,})\s*message(?:\s+alert)?\s*$/.exec(line))) {
      stack.push({ fence: m[1], quote: true });
      continue;
    }
    if ((m = /^(:{3,})\s*details\s+(.*)$/.exec(line))) {
      stack.push({ fence: m[1], quote: false });
      out.push(`**${m[2].trim()}**`, "");
      continue;
    }
    if (stack.length && line.trim() === stack.at(-1).fence) {
      stack.pop();
      continue;
    }
    out.push(stack.some((s) => s.quote) ? `> ${line}`.trimEnd() : line);
  }
  return out.join("\n");
}
