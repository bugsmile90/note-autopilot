import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import matter from "gray-matter";
import { msUntil, releaseNotes, withBigHashtag } from "../scripts/note-release.mjs";
import { listArticles } from "../scripts/lib/site-core.mjs";
import { imageBase, isLive, noteSources, publishedAt, zennToNote } from "../scripts/lib/schedule.mjs";
import { validateArticle } from "../scripts/lib/validate-core.mjs";

const jst = (s) => new Date(`${s}+09:00`);

function repo(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "schedule-test-"));
  for (const [f, c] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), c);
  }
  return dir;
}
// An archived Zenn article (articles/), as the site and the validator still read them.
const zenn = (title, { published = true, at = null, topics = "[ai, rag]" } = {}) =>
  `---\ntitle: ${title}\nemoji: "🤖"\ntype: tech\ntopics: ${topics}\npublished: ${published}\n${at ? `published_at: "${at}"\n` : ""}---\n\n本文。[相談する](https://x.example/)\n`;
// A note article the writer prepared (note-src/).
const src = (title, { at = "2026-11-10 12:00", status = null, hashtags = "[生成AI, 業務効率化]" } = {}) =>
  `---\ntitle: ${title}\nhashtags: ${hashtags}\n${status ? `status: ${status}\n` : `published_at: "${at}"\n`}---\n\nnote読者向けの本文。\n`;
const profile = { site_url: "https://codemonkey0612.github.io/", platforms: { zenn: "takumiengineer", qiita: "takumi_engineer", github: "codemonkey0612" }, todos: [] };

test("published_at is Japan time, like Zenn reads it", () => {
  assert.equal(publishedAt("2026-11-10 09:00").toISOString(), "2026-11-10T00:00:00.000Z");
  assert.equal(publishedAt(new Date("2026-11-10")).toISOString(), "2026-11-09T15:00:00.000Z", "a bare date means 00:00 JST");
  assert.equal(publishedAt("10 Nov"), null);
  assert.equal(isLive({ published: true, published_at: "2026-11-10 09:00" }, jst("2026-11-10T08:59")), false);
  assert.equal(isLive({ published: true, published_at: "2026-11-10 09:00" }, jst("2026-11-10T09:00")), true);
  assert.equal(isLive({ published: false }, jst("2030-01-01T00:00")), false);
});

test("the site lists a post once it's live, once even when it's on Zenn and Qiita", () => {
  const dir = repo({
    "articles/live-article-01.md": zenn("今日の記事", { at: "2020-01-01 09:00" }),
    "articles/later-article-1.md": zenn("未来の記事", { at: "2999-01-01 09:00" }),
    "public/live-article-01.md": "---\ntitle: 今日の記事\ntags: [ai]\nprivate: false\nignorePublish: false\nid: abc123\n---\n本文\n",
  });
  const list = listArticles(dir, profile);
  assert.deepEqual(list.map((a) => [a.platform, a.title]), [["zenn", "今日の記事"]]);
});

test("a Zenn article's published_at must be a date and time", () => {
  const article = (at) => ({ file: "/x/articles/scheduled-article.md", platform: "zenn", data: matter(zenn("t", { at })).data, content: "本文", raw: "" });
  const p = { ...profile, todos: [] };
  assert.ok(validateArticle(article("2026-11-10 09:00"), p).errors.every((e) => !/published_at/.test(e)));
  assert.ok(validateArticle(article("明日の朝"), p).errors.some((e) => /published_at/.test(e)));
});

test("Zenn images come from the repo named in site_repo, whatever the site's domain", () => {
  const gh = { platforms: { github: "codemonkey0612" } };
  assert.equal(
    imageBase({ ...gh, site_url: "https://shanaiai.com/", site_repo: "codemonkey0612.github.io" }),
    "https://raw.githubusercontent.com/codemonkey0612/codemonkey0612.github.io/main/images/",
  );
  assert.equal(
    imageBase({ ...gh, site_url: "https://codemonkey0612.github.io/" }),
    "https://raw.githubusercontent.com/codemonkey0612/codemonkey0612.github.io/main/images/",
    "without site_repo the github.io host is the repo name",
  );
});

test("note_time: a note article goes out at note_time on its day, never before its own time", () => {
  const dir = repo({ "note-src/noon-article-1.md": src("昼の記事", { at: "2026-11-22 12:00" }), "note-src/morning-legacy.md": src("朝に予定した記事", { at: "2026-11-22 09:00" }) });
  const run = (at, noteTime = "12:00") => releaseNotes({ root: dir, profile, now: jst(at), cover: () => null, noteTime }).map((r) => [r.slug, r.action]);
  assert.deepEqual(run("2026-11-22T11:59"), [], "not yet, even for one dated 09:00");
  assert.deepEqual(run("2026-11-22T12:00"), [["morning-legacy", "created"], ["noon-article-1", "created"]]);
  const early = repo({ "note-src/noon-article-2.md": src("昼の記事", { at: "2026-11-22 12:00" }) });
  assert.deepEqual(releaseNotes({ root: early, profile, now: jst("2026-11-22T10:00"), cover: () => null, noteTime: "08:00" }), [], "a note_time before the article's own time: at the article's time");
});

test("every note post carries a big hashtag: #生成AI for AI topics, otherwise #仕事術, first and within 5", () => {
  assert.deepEqual(withBigHashtag(["rag", "python"], "RAGの記事"), ["生成AI", "rag", "python"]);
  assert.deepEqual(withBigHashtag(["業務効率化", "DX"], "電話と管理表をやめた話"), ["仕事術", "業務効率化", "DX"]);
  assert.deepEqual(withBigHashtag(["業務効率化", "生成AI"], "x"), ["業務効率化", "生成AI"], "already there: unchanged");
  assert.deepEqual(withBigHashtag(["a", "b", "c", "d", "e"], "ChatGPT"), ["生成AI", "a", "b", "c", "d"]);
  assert.deepEqual(withBigHashtag(["#DX", "DX"], "x"), ["仕事術", "DX"]);
});

test("Zenn-style blocks that slip into a note article read well on note", () => {
  const base = "https://raw.githubusercontent.com/codemonkey0612/codemonkey0612.github.io/main/images/";
  assert.equal(zennToNote(":::message\nポイント\n:::\n本文", { base }), "> ポイント\n本文");
  assert.equal(zennToNote("::: details 詳しく\n中身\n:::", { base }), "**詳しく**\n\n中身");
  assert.equal(zennToNote("@[youtube](dQw4w9WgXcQ)\n![図](/images/rag-flow.png)", { base }), `https://www.youtube.com/watch?v=dQw4w9WgXcQ\n![図](${base}rag-flow.png)`);
});

test("the daily run waits for note_time, but never for long", () => {
  assert.equal(msUntil("12:00", jst("2026-11-10T11:50")), 10 * 60 * 1000);
  assert.equal(msUntil("12:00", jst("2026-11-10T12:05")), 0, "late cron: publish right away");
  assert.equal(msUntil("12:00", jst("2026-11-10T11:37")), 23 * 60 * 1000, "GitHub's fallback run waits");
  assert.equal(msUntil("12:00", jst("2026-11-10T06:00")), 0, "more than 5½ h early: don't wait");
});

test("a due note article becomes a note post with a header image; your own note posts and public ones are left alone", () => {
  const dir = repo({
    "note-src/todays-article.md": src("今日の記事"),
    "note-src/own-note-post-1.md": src("自分のnote"),
    "notes/own-note-post-1.md": "---\ntitle: 手書き\nstatus: ready\n---\n手書きのnote\n",
  });
  const covers = [];
  const cover = ({ title, topics }) => (covers.push([title, topics]), "covers/1351631.jpg");
  const now = jst("2026-11-10T12:00");
  const results = releaseNotes({ root: dir, profile, now, cover });
  assert.deepEqual(Object.fromEntries(results.map((r) => [r.slug, r.action])), { "own-note-post-1": "skipped", "todays-article": "created" });
  const post = path.join(dir, "notes/todays-article.md");
  const { data, content } = matter(fs.readFileSync(post, "utf8"));
  assert.deepEqual([data.title, data.status, data.hashtags, data.cover, data.url], ["今日の記事", "ready", ["生成AI", "業務効率化"], "covers/1351631.jpg", null]);
  assert.match(content, /^<!-- written by the autopilot: edit note-src\/todays-article\.md/);
  assert.match(content, /note読者向けの本文/);
  assert.deepEqual(covers, [["今日の記事", ["生成AI", "業務効率化"]]], "one cover, for the new post");

  // Drafted on note (ids written back), then the note article is edited: the post follows, ids kept.
  fs.writeFileSync(post, fs.readFileSync(post, "utf8").replace("url: null", 'note_id: "55"\nnote_key: nabc\nurl: null'));
  const source = path.join(dir, "note-src/todays-article.md");
  fs.writeFileSync(source, fs.readFileSync(source, "utf8").replace("本文。", "本文を直しました。"));
  assert.equal(releaseNotes({ root: dir, profile, now, cover }).find((r) => r.slug === "todays-article").action, "updated");
  const updated = matter(fs.readFileSync(post, "utf8"));
  assert.deepEqual([updated.data.note_id, updated.data.cover], ["55", "covers/1351631.jpg"]);
  assert.match(updated.content, /本文を直しました/);
  assert.equal(covers.length, 1, "the cover isn't chosen again");

  // Once it's public on note, the post is left alone.
  fs.writeFileSync(post, fs.readFileSync(post, "utf8").replace("url: null", "url: https://note.com/shanaiai/n/nabc"));
  fs.writeFileSync(source, fs.readFileSync(source, "utf8").replace("本文を直しました。", "もう一度直しました。"));
  assert.equal(releaseNotes({ root: dir, profile, now, cover }).find((r) => r.slug === "todays-article").action, "unchanged");
  assert.doesNotMatch(fs.readFileSync(post, "utf8"), /もう一度/);
});

test("a note article that failed its checks never goes out", () => {
  const dir = repo({ "note-src/failed-article.md": src("落ちた記事", { status: "failed" }) });
  assert.deepEqual(releaseNotes({ root: dir, profile, now: jst("2030-01-01T12:00"), cover: () => null }), []);
  assert.equal(fs.existsSync(path.join(dir, "notes/failed-article.md")), false);
  assert.deepEqual(noteSources(dir).map((a) => [a.slug, a.failed, a.at]), [["failed-article", true, null]]);
});

test("a post made before 2026-12-01 (marked as copied from articles/ or off-zenn/) is still ours and gets updated", () => {
  const legacy = "---\ntitle: 前の題\nstatus: ready\nhashtags: [生成AI]\nnote_id: \"7\"\nnote_key: nold\nurl: null\n---\n<!-- crossposted from off-zenn/older-article.md: edit that article, not this copy -->\n古い本文\n";
  const dir = repo({ "note-src/older-article.md": src("新しい題"), "notes/older-article.md": legacy });
  const [r] = releaseNotes({ root: dir, profile, now: jst("2026-11-10T12:00"), cover: () => null });
  assert.equal(r.action, "updated");
  const { data, content } = matter(fs.readFileSync(path.join(dir, "notes/older-article.md"), "utf8"));
  assert.deepEqual([data.title, data.note_id, data.note_key], ["新しい題", "7", "nold"]);
  assert.match(content, /^<!-- written by the autopilot/);
});

test("a header image you put at notes/<slug>.jpg (or .png) is used instead of a package image", () => {
  const dir = repo({ "note-src/todays-article.md": src("今日の記事"), "notes/todays-article.jpg": "jpeg" });
  let made = 0;
  releaseNotes({ root: dir, profile, now: jst("2026-11-10T12:00"), cover: () => (made++, "covers/1351631.jpg") });
  assert.equal(matter(fs.readFileSync(path.join(dir, "notes/todays-article.md"), "utf8")).data.cover, "todays-article.jpg");
  assert.equal(made, 0);
});
