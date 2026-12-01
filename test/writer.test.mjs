import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import matter from "gray-matter";
import {
  Article,
  authorContext,
  autowrite,
  openSlots,
  pickPillar,
  readHistory,
  spentToday,
  Topic,
  topicPrompt,
  topicTool,
  uniqueSlug,
  writePrompt,
} from "../scripts/lib/writer-core.mjs";

const jst = (s) => new Date(`${s}+09:00`);
const config = {
  enabled: true,
  mode: "auto",
  days_ahead: 2,
  max_per_run: 2,
  note: "auto",
  note_time: "12:00",
  pillars: [
    { id: "sme", weight: 3, label: "中小企業の課題", audience: "buyer", brief: "b" },
    { id: "ai-software", weight: 3, label: "AI・ソフトウェア", audience: "engineer", brief: "b" },
    { id: "news", weight: 2, label: "ニュース", audience: "buyer", brief: "b" },
  ],
  avoid: ["実在しない事例・顧客・数字・引用を作ること"],
};
const profile = {
  name: "匠（たくみ）",
  title: "フリーランスのAI・Webエンジニア",
  persona: "私",
  site_url: "https://codemonkey0612.github.io/",
  contact_url: "https://www.lancers.jp/profile/navi_work/contact_light",
  facts: { career_start: "2015-04" },
  services: [{ id: "ai-chatbot", name: "AIチャットボット・社内文書検索（RAG）", summary: "s" }],
  cases: [{ id: "rag-docs", title: "RAG文書解析", period: "2023", team: "6名", role: "AI", challenge: "c", actions: "a", result: "検索時間を約60%削減", stack: ["Python"] }],
  todos: [],
};
function repo(files = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "writer-test-"));
  for (const [f, c] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), c);
  }
  return dir;
}
const noteSrc = (at, status = null) => `---\ntitle: 既存\nhashtags: [生成AI]\n${status ? `status: ${status}\n` : `published_at: "${at}"\n`}---\n本文\n`;

test("the writer fills open days at least an hour before note_time, and counts ones waiting for review", () => {
  const dir = repo({ "note-src/existing-article.md": noteSrc("2026-11-11 12:00") });
  const slots = (at, history = []) => openSlots(dir, jst(at), 2, { history, time: "12:00" });
  assert.deepEqual(slots("2026-11-10T06:00"), ["2026-11-10 12:00"], "today still counts at 06:00; the 11th is taken");
  assert.deepEqual(slots("2026-11-10T11:30"), ["2026-11-12 12:00"], "too late for today");
  assert.deepEqual(slots("2026-11-10T06:00", [{ status: "in review", date: "2026-11-10 12:00" }]), []);
});

test("a failed note article doesn't take its day; one dated 09:00 (before 2026-12-01) still does", () => {
  const dir = repo({ "note-src/failed-article.md": noteSrc(null, "failed"), "note-src/legacy-article.md": noteSrc("2026-11-11 09:00") });
  assert.deepEqual(openSlots(dir, jst("2026-11-10T06:00"), 2, { history: [], time: "12:00" }), ["2026-11-10 12:00"]);
});

test("pillars rotate by weight", () => {
  const history = [];
  for (let i = 0; i < 16; i++) history.push({ pillar: pickPillar(config, history).id, status: "scheduled" });
  const count = (id) => history.filter((h) => h.pillar === id).length;
  assert.deepEqual([count("sme"), count("ai-software"), count("news")], [6, 6, 4]);
  assert.notEqual(history[0].pillar, history[1].pillar, "no two of the same in a row at the start");
});

const TOPIC = { title: "社内の問い合わせ対応をAIに任せる前に決めること", slug: "rag-before-you-start", hashtags: ["生成AI", "業務効率化"], service_id: "ai-chatbot", angle: "a", outline: ["一", "二", "三", "四"], sources: [], cases: ["rag-docs"] };

test("topics are checked: slug, note hashtags, a known service", () => {
  assert.ok(Topic.safeParse(TOPIC).success);
  for (const bad of [{ slug: "RAG_Start" }, { hashtags: ["#生成AI"] }, { hashtags: ["生成 AI"] }, { hashtags: [] }]) assert.ok(!Topic.safeParse({ ...TOPIC, ...bad }).success, JSON.stringify(bad));
  const tool = topicTool(authorContext(profile));
  assert.deepEqual(tool.input_schema.properties.service_id.enum, ["ai-chatbot"]);
  assert.ok(tool.input_schema.required.includes("hashtags"));
  assert.equal(tool.strict, true);
});

test("the note prompt is for note's readers, never invents experience, and ends with the closing paragraph", () => {
  const author = authorContext(profile);
  const { system, user } = writePrompt({ author, config, pillar: config.pillars[0], topic: TOPIC, service: author.services[0], contactUrl: profile.contact_url, today: "2026-11-10" });
  assert.match(system, /note \(note\.com\)/);
  assert.match(system, /Never invent projects, clients, results, numbers, quotes or conversations/);
  assert.match(system, /\[ランサーズで相談する\]\(https:\/\/www\.lancers\.jp\/profile\/navi_work\/contact_light\)/);
  assert.match(system, /No :::message or :::details blocks/);
  assert.match(user, /aren't engineers/);
  assert.doesNotMatch(system, /Zenn|Qiita/);
});

test("profile.yml note_call_to_action: false leaves the advert out of the prompt", () => {
  const author = authorContext({ ...profile, note_call_to_action: false });
  const { system } = writePrompt({ author, config, pillar: config.pillars[0], topic: TOPIC, service: author.services[0], contactUrl: profile.contact_url, today: "2026-11-10" });
  assert.doesNotMatch(system, /ランサーズで相談する|お仕事としてお受けしています/);
  assert.match(system, /Don't mention the author's services/);
  assert.match(system, /inviting readers to follow/);
});

const BODY = (extra = "") =>
  `${"中小企業の問い合わせ対応について、現場で使える進め方を説明します。".repeat(30)}${extra}\n\n---\n\n私は「AIチャットボット・社内文書検索（RAG）」をお仕事としてお受けしています。\n→ [AIチャットボット・社内文書検索（RAG）について](https://codemonkey0612.github.io/services/ai-chatbot/) ／ [ランサーズで相談する](https://www.lancers.jp/profile/navi_work/contact_light)\n`;
const usage = { input_tokens: 1000, output_tokens: 500, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, web_search_requests: 2 };
const report = (findings = []) => ({ report: { summary: "ok", findings }, usage });
const wrong = { quote: "検索時間を約90%削減", claim_type: "statistic", verdict: "contradicted", source_in_article: false, evidence_url: "", explanation: "プロフィールでは約60%", suggested_fix: "約60%に直す" };

function fakeSteps({ checks }) {
  const calls = [];
  let n = 0;
  return {
    calls,
    steps: {
      chooseTopic: async (ctx) => (calls.push(["topic", ctx.pillar.id]), { value: { ...TOPIC }, usage }),
      writeArticle: async () => (calls.push(["write"]), { value: { body: BODY("約90%") }, usage }),
      reviseArticle: async (ctx) => (calls.push(["revise", ctx.problems]), { value: { title: ctx.title, body: BODY("約60%") }, usage }),
      factcheck: async (article) => (calls.push(["factcheck", article.platform, article.data.status]), checks[Math.min(n++, checks.length - 1)]),
    },
  };
}

test("a # heading is refused, but # comments inside code blocks are fine", () => {
  const filler = "本文".repeat(800);
  const ok = (body) => Article.safeParse({ body: `${filler}\n${body}` }).success;
  assert.ok(ok("## 確認手順\n\n```bash\n# PHPのバージョンを確認\nphp -v\n```\n\n~~~python\n# comment\n~~~\n"));
  assert.ok(!ok("# 見出し\n本文"));
  assert.ok(!ok("```bash\nphp -v\n```\n# 見出し\n"), "a heading after a closed block is still caught");
});

test("the writer plans, writes, fixes what the fact-check finds and schedules the note article for note_time", async () => {
  const dir = repo();
  const { steps, calls } = fakeSteps({ checks: [report([wrong]), report()] });
  const results = await autowrite({ root: dir, profile, config: { ...config, max_per_run: 1 }, now: jst("2026-11-10T06:00"), steps, textlint: () => [] });
  assert.equal(results[0].status, "scheduled");
  assert.deepEqual(calls.map((c) => c[0]), ["topic", "write", "factcheck", "revise", "factcheck"]);
  assert.deepEqual(calls[2].slice(1), ["note", "ready"], "checked as the note post it will be");
  assert.match(calls[3][1].join("\n"), /約60%に直す/, "the fix the fact-check suggested is passed on");
  const { data, content } = matter(fs.readFileSync(path.join(dir, "note-src/rag-before-you-start.md"), "utf8"));
  assert.deepEqual([data.title, data.hashtags, data.published_at, data.status], [TOPIC.title, ["生成AI", "業務効率化"], "2026-11-10 12:00", undefined]);
  assert.match(content, /約60%/);
  assert.equal(fs.existsSync(path.join(dir, "articles")), false, "nothing for Zenn");
  const [h] = readHistory(dir);
  assert.deepEqual([h.pillar, h.slug, h.file], ["sme", "rag-before-you-start", "note-src/rag-before-you-start.md"]);
  assert.equal(h.usage.input_tokens, 5000, "usage from every step is added up");
  // Claude Sonnet 5.5 by default ($2 / $10 per million tokens) plus $0.01 per web search.
  assert.equal(h.model, "claude-sonnet-5-5");
  assert.equal(h.cost_usd, Number(((5000 * 2 + 2500 * 10) / 1e6 + 10 * 0.01).toFixed(2)));
  assert.ok(spentToday(dir, jst("2026-11-10T07:00")) > 0, "its cost counts toward the day's budget");
  assert.deepEqual(openSlots(dir, jst("2026-11-10T06:00"), 1), [], "the day is now taken");
});

test("an article that still fails after two fixes is kept with status: failed and no date, and the day stays open", async () => {
  const dir = repo();
  const { steps, calls } = fakeSteps({ checks: [report([wrong])] });
  const [r] = await autowrite({ root: dir, profile, config: { ...config, max_per_run: 1 }, now: jst("2026-11-10T06:00"), steps, textlint: () => ["textlint (line 3): 一文が長すぎます"] });
  assert.equal(r.status, "failed");
  assert.equal(calls.filter((c) => c[0] === "revise").length, 2);
  const { data, content } = matter(fs.readFileSync(path.join(dir, "note-src/rag-before-you-start.md"), "utf8"));
  assert.deepEqual([data.status, data.published_at], ["failed", undefined]);
  assert.match(content, /^\s*<!-- autopilot: not posted to note/);
  assert.deepEqual(openSlots(dir, jst("2026-11-10T06:00"), 1), ["2026-11-10 12:00"]);
});

test("mode review: the article is dated, and its day counts as taken while the pull request waits", async () => {
  const dir = repo();
  const { steps } = fakeSteps({ checks: [report()] });
  const [r] = await autowrite({ root: dir, profile, config: { ...config, mode: "review", max_per_run: 1 }, now: jst("2026-11-10T06:00"), steps, textlint: () => [] });
  assert.equal(r.status, "in review");
  fs.rmSync(path.join(dir, "note-src"), { recursive: true }); // it lives on the pull request's branch
  assert.deepEqual(openSlots(dir, jst("2026-11-10T06:00"), 1), []);
});

test("the topic step sees what note readers are liking, once per run, and plans without it when it's unavailable", async () => {
  const author = authorContext(profile);
  const ctx = { author, config, pillar: config.pillars[0], recentTitles: [], ideas: "", today: "2026-11-18" };
  const withTrends = topicPrompt({ ...ctx, trends: "note: …\n- 475 likes · ある記事" });
  assert.match(withTrends.user, /<trends>\nnote: …\n- 475 likes · ある記事\n<\/trends>/);
  assert.match(withTrends.user, /never copy a title/);
  assert.doesNotMatch(topicPrompt(ctx).user, /<trends>/);
  assert.match(withTrends.system, /note \(note\.com\) article/);
  assert.match(withTrends.system, /【コピペOK】/);
  assert.match(withTrends.system, /Never invent experience/);

  const dir = repo();
  const { steps } = fakeSteps({ checks: [report()] });
  const seen = [];
  const watching = { ...steps, chooseTopic: async (c) => (seen.push(c.trends), steps.chooseTopic(c)) };
  let fetched = 0;
  await autowrite({ root: dir, profile, config, now: jst("2026-11-10T06:00"), steps: watching, textlint: () => [], trends: async () => (fetched++, "DIGEST") });
  assert.deepEqual([fetched, seen], [1, ["DIGEST", "DIGEST"]], "two articles, one fetch");
  const down = await autowrite({ root: repo(), profile, config: { ...config, max_per_run: 1 }, now: jst("2026-11-10T06:00"), steps, textlint: () => [], trends: async () => Promise.reject(new Error("offline")) });
  assert.equal(down[0].status, "scheduled");
});

test("two articles in one run get different slugs; recent titles include earlier runs", async () => {
  const dir = repo({ "autopilot/history.json": JSON.stringify([{ title: "前の記事の題", slug: "older-one-here", status: "scheduled", pillar: "news" }]) });
  const { steps } = fakeSteps({ checks: [report()] });
  const titles = [];
  const watching = { ...steps, chooseTopic: async (c) => (titles.push(c.recentTitles), steps.chooseTopic(c)) };
  const results = await autowrite({ root: dir, profile, config, now: jst("2026-11-10T06:00"), steps: watching, textlint: () => [] });
  assert.deepEqual(results.map((r) => [r.date, r.slug]), [["2026-11-10 12:00", "rag-before-you-start"], ["2026-11-11 12:00", "rag-before-you-start-2"]]);
  assert.ok(titles[0].includes("前の記事の題"));
  assert.ok(titles[1].includes(TOPIC.title), "the second sees the first");
});

test("the day's budget stops new articles; the rest are written on the next run", async () => {
  const dir = repo({ "autopilot/history.json": JSON.stringify([{ written_at: jst("2026-11-10T04:00").toISOString(), cost_usd: 1.6, status: "scheduled" }]) });
  const { steps, calls } = fakeSteps({ checks: [report()] });
  const results = await autowrite({ root: dir, profile, config: { ...config, claude: { budget_usd_per_day: 1.5 } }, now: jst("2026-11-10T06:00"), steps, textlint: () => [] });
  assert.deepEqual([results, calls], [[], []]);
});

test("a new article never reuses a slug that's taken anywhere", () => {
  const dir = repo({ "notes/old-slug-here.md": "x", "note-src/waiting-slug-x.md": "x", "public/qiita-slug-x.md": "x", "articles/zenn-slug-xx.md": "x" });
  const history = [{ slug: "deleted-draft-x" }];
  assert.equal(uniqueSlug(dir, "old-slug-here", history), "old-slug-here-2");
  assert.equal(uniqueSlug(dir, "waiting-slug-x", history), "waiting-slug-x-2");
  assert.equal(uniqueSlug(dir, "qiita-slug-x", history), "qiita-slug-x-2");
  assert.equal(uniqueSlug(dir, "zenn-slug-xx", history), "zenn-slug-xx-2");
  assert.equal(uniqueSlug(dir, "deleted-draft-x", history), "deleted-draft-x-2", "a slug from an earlier run, even one whose file is gone");
  assert.equal(uniqueSlug(dir, "brand-new-slug", history), "brand-new-slug");
});

test("a title that claims more than the body supports is reworded in the fix round, not left to fail", async () => {
  const dir = repo();
  const overclaim = { quote: TOPIC.title, claim_type: "title_overclaim", verdict: "unsupported", source_in_article: false, evidence_url: "", explanation: "e", suggested_fix: "助言と分かる題にする" };
  const { steps, calls } = fakeSteps({ checks: [report([overclaim]), report()] });
  const retitling = { ...steps, reviseArticle: async (ctx) => (calls.push(["revise", ctx.title]), { value: { title: "社内の問い合わせ対応をAIに任せる前に決めたい3つのこと", body: BODY("約60%") }, usage }) };
  const [r] = await autowrite({ root: dir, profile, config: { ...config, max_per_run: 1 }, now: jst("2026-11-10T06:00"), steps: retitling, textlint: () => [] });
  assert.deepEqual([r.status, r.title], ["scheduled", "社内の問い合わせ対応をAIに任せる前に決めたい3つのこと"]);
  assert.equal(calls.find((c) => c[0] === "revise")[1], TOPIC.title, "the fix step sees the current title");
  const { data } = matter(fs.readFileSync(path.join(dir, "note-src/rag-before-you-start.md"), "utf8"));
  assert.equal(data.title, "社内の問い合わせ対応をAIに任せる前に決めたい3つのこと");
});

test("an error in one day doesn't stop the next", async () => {
  const dir = repo();
  const { steps } = fakeSteps({ checks: [report()] });
  let first = true;
  const flaky = { ...steps, chooseTopic: async (ctx) => (first ? ((first = false), Promise.reject(new Error("rate limited"))) : steps.chooseTopic(ctx)) };
  const results = await autowrite({ root: dir, profile, config, now: jst("2026-11-10T06:00"), steps: flaky, textlint: () => [] });
  assert.deepEqual(results.map((r) => r.status), ["failed", "scheduled"]);
  assert.deepEqual(results[0].problems, ["rate limited"]);
});
