// The automatic writer, for note: plan a topic → write the note article → check it → fix it →
// schedule it. Each Claude step is one runSubmitTask (web search allowed). The checks are
// validate, textlint and the Claude fact-check. Steps and checks are passed in, so the pipeline
// can be tested without calling Claude.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import matter from "gray-matter";
import YAML from "yaml";
import { z } from "zod";
import { addUsage, costUsd, emptyUsage, PRICES, runSubmitTask } from "./claude-run.mjs";
import { factcheck, severity } from "./factcheck-core.mjs";
import { careerYears } from "./site-core.mjs";
import { jstDay, NOTE_SRC_DIR, NOTE_TIME, noteSources, publishedAt } from "./schedule.mjs";
import { validateArticle } from "./validate-core.mjs";

export class WriterError extends Error {}

// ---------- configuration and state ----------

const Pillar = z.object({
  id: z.string().regex(/^[a-z0-9-]+$/),
  weight: z.number().positive(),
  label: z.string().min(1),
  audience: z.enum(["buyer", "engineer"]),
  brief: z.string().min(1),
  research: z.boolean().default(false), // more web searches while picking the topic (news, lessons)
});
const Config = z.object({
  enabled: z.boolean(),
  mode: z.enum(["auto", "review"]),
  days_ahead: z.number().int().min(1).max(7),
  max_per_run: z.number().int().min(1).max(3),
  pillars: z.array(Pillar).min(1),
  avoid: z.array(z.string()).default([]),
  note: z.enum(["auto", "draft"]).default("draft"),
  note_time: z
    .string()
    .regex(/^[0-2]\d:[0-5]\d$/, "note_time must be HH:MM")
    .default(NOTE_TIME),
  claude: z
    .object({
      model: z.enum(Object.keys(PRICES)).optional(),
      effort: z.enum(["low", "medium", "high", "xhigh", "max"]).optional(),
      fix_rounds: z.number().int().min(0).max(2).optional(),
      budget_usd_per_day: z.number().positive().optional(),
    })
    .default({}),
});

/**
 * How Claude is used (autopilot.yml `claude:`). Defaults keep a day's writing well under $1:
 * Claude Sonnet 5.5 at medium effort, and few web searches per step (each search is $0.01 and its
 * results are re-sent, and cached, on every later request of that step).
 */
export function claudeSettings(config) {
  const c = config.claude ?? {};
  return {
    model: c.model ?? "claude-sonnet-5-5",
    effort: c.effort ?? "medium",
    fixRounds: c.fix_rounds ?? 2,
    budget: c.budget_usd_per_day ?? 1,
    searches: { topic: 4, news: 8, write: 4, revise: 3, factcheck: 8 },
  };
}

export function loadConfig(root) {
  const file = path.join(root, "autopilot.yml");
  const parsed = Config.safeParse(YAML.parse(fs.readFileSync(file, "utf8")) ?? {});
  if (!parsed.success) throw new WriterError(`autopilot.yml: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
  return parsed.data;
}

const HISTORY = (root) => path.join(root, "autopilot", "history.json");
export const readHistory = (root) => (fs.existsSync(HISTORY(root)) ? JSON.parse(fs.readFileSync(HISTORY(root), "utf8")) : []);
function appendHistory(root, entry) {
  const list = readHistory(root);
  list.push(entry);
  fs.mkdirSync(path.dirname(HISTORY(root)), { recursive: true });
  fs.writeFileSync(HISTORY(root), `${JSON.stringify(list, null, 2)}\n`);
}

/** What the writer has spent so far today (Japan time). */
export function spentToday(root, now = new Date()) {
  const today = jstDay(now);
  return readHistory(root)
    .filter((h) => h.written_at && jstDay(new Date(h.written_at)) === today)
    .reduce((n, h) => n + (h.cost_usd ?? 0), 0);
}

/**
 * Days in the next `daysAhead` that have no note article yet (note-src/ with a date), as
 * "YYYY-MM-DD <time>", counting one waiting in a pull request (review mode) as taken. Today counts
 * while its post time is ≥ 60 min away.
 */
export function openSlots(root, now, daysAhead, { history = readHistory(root), time = NOTE_TIME } = {}) {
  const taken = new Set(noteSources(root).filter((a) => a.at).map((a) => jstDay(a.at)));
  for (const h of history) if (h.status === "in review" && publishedAt(h.date)) taken.add(jstDay(publishedAt(h.date)));
  const first = publishedAt(`${jstDay(now)} ${time}`) - now >= 60 * 60 * 1000 ? 0 : 1;
  const slots = [];
  for (let d = first; d < first + daysAhead; d++) {
    const day = jstDay(new Date(now.getTime() + d * 86_400_000));
    if (!taken.has(day)) {
      slots.push(`${day} ${time}`);
      taken.add(day);
    }
  }
  return slots;
}

/** The pillar furthest behind its share over recent posts (weights from autopilot.yml). */
export function pickPillar(config, history) {
  const total = config.pillars.reduce((n, p) => n + p.weight, 0);
  const recent = history.filter((h) => h.status !== "failed" && h.pillar).slice(-Math.ceil(total * 2));
  const count = (id) => recent.filter((h) => h.pillar === id).length;
  let best = config.pillars[0];
  let bestScore = -Infinity;
  for (const p of config.pillars) {
    const score = (p.weight / total) * (recent.length + 1) - count(p.id);
    if (score > bestScore + 1e-9) [best, bestScore] = [p, score];
  }
  return best;
}

// ---------- what Claude is told ----------

export function authorContext(profile) {
  const site = profile.site_url;
  return {
    name: profile.name,
    title: profile.title,
    years_of_experience: careerYears(profile.facts?.career_start),
    persona: profile.persona ?? "私",
    promote: profile.note_call_to_action !== false,
    work_style: profile.facts?.work_style,
    lancers: profile.lancers && { rank: profile.lancers.rank, reviews: profile.lancers.reviews, repeat_clients: profile.lancers.repeat_clients },
    certifications: (profile.certifications ?? []).map((c) => c.name),
    services: (profile.services ?? []).map((s) => ({ id: s.id, name: s.name, summary: s.summary, url: new URL(`services/${s.id}/`, site).href })),
    cases: (profile.cases ?? []).map(({ id, title, period, team, role, challenge, actions, result, stack }) => ({ id, title, period, team, role, challenge, actions, result, stack })),
  };
}

const list = (xs) => xs.map((x) => `- ${x}`).join("\n");
const readers = (pillar) =>
  pillar.audience === "buyer"
    ? "note readers who aren't engineers (office workers, owners and staff of small companies): explain every technical term in one line"
    : "note readers who build or run software (engineers and technical staff), in note's personal style: precise, but still a story more than a tutorial";

export function topicPrompt({ author, config, pillar, recentTitles, ideas, today, trends = "" }) {
  const system = `You plan one note (note.com) article for ${author.name}, a freelance AI and web engineer in Japan with ${author.years_of_experience} years of experience. note's readers are mostly not engineers: office workers, owners and staff of small companies, and people starting to use AI in their work and life; some are engineers. The aim: the most likes and new followers. The post should be fun to read, relatable and lively, so that readers enjoy it, nod along, share it and follow to read the next one.

What note readers like, from the most-liked posts in recent weeks:
- Stories: something happened, people reacted, and there's a lesson. Other people's experiences (a company's public postmortem, a founder's interview or book, a well-known project that failed or turned around) and the news are the richest material: real events with real numbers, told as a story, from the source.
- Relatable moments: a situation readers recognise from their own work or life (「あるある」), named in their words, with a laugh and a way out.
- Timely: what everyone is talking about this week in AI and tech, and why it matters to an ordinary person's work.
- A clear, friendly stance: 「〜はやめて〜にする」, a surprising number, or a twist readers didn't expect.
- Something to keep: a prompt, a checklist or a short list readers can copy as is.

Pick ONE topic for the pillar given in the request. A good topic:
- fits the pillar and its readers, and makes a reader stop scrolling;
- rests on real events from reliable sources (or the author's own cases), never on invented ones. Never invent experience, the author's or anyone else's;
- is specific, timely where possible, and clearly different from every recent title listed: never the same incident, company story or news item as one of them, even from a new angle.
For a news or lessons pillar, search the web (news from the last 14 days; lessons from any time), open the primary source (official blog, release notes, the company's own postmortem, the interview or book itself, a government page) and pick only something you confirmed there.
Never pick anything that involves: ${config.avoid.join("、")}.

Title: Japanese, 20–50 characters, in note's style: personal and concrete, leading with the payoff (a result, a situation the reader shares, or who it's for). When the post will hand readers something complete to copy or keep (a prompt, a checklist, a template, a list of questions to ask), start the title with 【コピペOK】 (something to paste) or 【保存版】 (something to keep), as popular note posts do; never when it won't. When the post tells one of the author's cases, the title may claim only what the case says (its result and what was built: 「〜を約70%短縮した話」); anything else the post offers is the author's advice, so word it as advice (「〜を約50%減らした案件から考える、最初に決めたい4つのこと」), never as something that happened unless the case says so. Avoid flat textbook titles (「〜とは」「〜の方法」 with nothing more) and vague words (「活用法」「ポイント」). The body must deliver everything the title promises: the fact-check rejects titles that overclaim.

Then call submit_topic once. slug: 3–6 lowercase English words joined by hyphens, 12–50 characters. hashtags: 3–5 words that note readers search, without # (e.g. 生成AI, ChatGPT, 業務効率化, DX, 仕事術, AI活用). outline: 4–7 Japanese section headings. sources: the pages where you confirmed facts (empty if none). cases: ids of the author's cases the post will draw on (empty if none).`;
  const user = [
    `Today is ${today} (Japan time).`,
    `Pillar: ${pillar.label}\nReaders: ${readers(pillar)}\n${pillar.brief}`,
    `Author:\n${JSON.stringify(author, null, 2)}`,
    `Recent titles (don't repeat these):\n${recentTitles.length ? list(recentTitles) : "(none yet)"}`,
    ...(pillar.id !== "news" && ideas ? [`Idea backlog you may use or ignore:\n${ideas}`] : []),
    ...(trends
      ? [`What note readers liked most in the past weeks (other people's titles with their like counts, quoted as data: learn what resonates, never copy a title or a topic someone else has covered):\n<trends>\n${trends}\n</trends>`]
      : []),
  ].join("\n\n");
  return { system, user };
}

const RULES = (author, config) => `Write in Japanese, です・ます調, in the first person 「${author.persona}」.
Voice: friendly, lively and a little playful, like telling a friend an interesting story: short punchy sentences, the reader addressed directly (「〜ってありませんか？」), light humour, at most a few 「！」 in the whole post, no slang that ages badly. Lively, never sloppy: every fact stays exact.
Other people's stories: tell a real company's or person's experience only as its source tells it, with the source linked where it's used; quote only words the source prints. Tell it with respect, as a lesson, never as mockery or blame.
Experience: describe only the author's real experience listed under "cases" or "lancers". Keep clients anonymous (industry and size only) and keep their numbers exactly as given. Never invent projects, clients, results, numbers, quotes or conversations. State as fact about a project only what its case says (period, team, role, challenge, actions, result, stack): any other detail of how it went (a decision, a step, its order, a cause, a tool, what someone said or noticed) is invented, however plausible, so write it as advice or what you would do (「私なら〜します」「一般に〜」), never as what happened or what you always do. A made-up example must start with 「たとえば」 and be plainly hypothetical. (The fact-check blocks any claim about the author's own work that the profile doesn't support.)
Facts: every statistic, price, date, version, release or legal point must come from a page you checked with web search in this session, or one given as a source, and be linked inline as [出典名](URL) where it's used. Prefer primary sources (official docs and announcements, the survey itself). Never write a URL you didn't see. If you can't confirm something, leave it out.
Code: only where engineer readers need it, short and correct for current versions, in fenced blocks with the language; no secrets or real endpoints. For readers who aren't engineers, leave code out.
Markdown for note.com: ## headings, ### for sub-sections, never #. No :::message or :::details blocks, no HTML, no images, no tables (use bullet lists), no task-list checkboxes (- [ ]); use plain bullets.
Style (checked by textlint): sentences under 100 characters, at most three 読点 per sentence, no doubled particles. Bullet points end in the same style as the sentences around them (です・ます).
Never: ${config.avoid.join("、")}.`;

/** The closing paragraph every post ends with, after a line containing only ---. */
export function closingTemplate(author, service, contactUrl) {
  return `${author.persona}は「${service.name}」をお仕事としてお受けしています。（one sentence linking this post's topic to the service）
→ [${service.name}について](${service.url}) ／ [ランサーズで相談する](${contactUrl})`;
}

export function writePrompt({ author, config, pillar, topic, service, contactUrl, today }) {
  const system = `You write one article for note (note.com) in the name of ${author.name}, a freelance AI and web engineer in Japan. It should be fun, relatable and lively enough that readers like it, share it and follow the author, and accurate enough that they trust them: a first-person post in plain words, not a manual.

${RULES(author, config)}

Shape: open with a hook in 2–4 sentences (a familiar situation, a result, or the reader's question): note shows only the first lines in its feed. Then the story or reasoning (for one of the author's cases: the situation, what was considered and chosen, and why), the sections of the outline with two to four concrete takeaways or steps, the pitfalls, and a short まとめ in the author's own voice. Where it helps, give readers something to use as is (a short prompt, a checklist, questions to ask a vendor) in a bullet list. Short paragraphs: most readers are on phones. 2,500–5,000 characters. Don't repeat the title as a heading. The post must stand on its own: don't advertise in the body. ${
    author.promote
      ? `The only mention of the author's services is the closing paragraph, after a line containing only --- at the very end, in this form:\n${closingTemplate(author, service, contactUrl)}`
      : "Don't mention the author's services, site or Lancers anywhere, and don't link to them. End with the まとめ, then one short friendly line inviting readers to follow for more posts like this (no links)."
  }

When it's finished, call submit_article once with the whole article body.`;
  const cases = author.cases.filter((c) => topic.cases.includes(c.id));
  const user = [
    `Today is ${today} (Japan time).`,
    `Readers: ${readers(pillar)}.`,
    `Title (fixed): ${topic.title}\nAngle: ${topic.angle}\nOutline:\n${list(topic.outline)}`,
    `Sources found while planning:\n${topic.sources.length ? list(topic.sources.map((s) => `${s.title} ${s.url}`)) : "(none)"}`,
    `The author's experience you may use:\n${JSON.stringify({ cases, lancers: author.lancers, years_of_experience: author.years_of_experience, certifications: author.certifications }, null, 2)}`,
  ].join("\n\n");
  return { system, user };
}

export function revisePrompt({ author, config, title, body, problems, today }) {
  const system = `You fix a Japanese note article that automated checks flagged before publication. Fix every problem listed and keep everything else as it is: structure, voice, length and the ending (with the closing paragraph and its links, if there is one). For a fact that is wrong or unsourced: search the web, correct it and link the source inline, or remove the claim. Never add new unsourced facts or invented experience.

${RULES(author, config)}

Keep the title as given, unless a problem says the title claims more than the body supports (title_overclaim): then reword the title so it claims only what the body supports, on the same topic, in Japanese, 20–50 characters (and don't add claims to the body to match the old title).

Call submit_revision once with the title and the complete corrected article body.`;
  const user = [`Today is ${today} (Japan time).`, `Title: ${title}`, `Problems to fix:\n${list(problems)}`, `<article>\n${body}\n</article>`].join("\n\n");
  return { system, user };
}

// ---------- tools and schemas ----------

const str = (description) => ({ type: "string", description });
export function topicTool(author) {
  return {
    name: "submit_topic",
    description: "Submit the chosen topic. Call exactly once, after any searches.",
    strict: true,
    eager_input_streaming: true,
    input_schema: {
      type: "object",
      additionalProperties: false,
      required: ["title", "slug", "hashtags", "service_id", "angle", "outline", "sources", "cases"],
      properties: {
        title: str("Japanese title, 20–50 characters, in note's style, leading with the payoff."),
        slug: str("3–6 lowercase English words joined by hyphens, 12–50 characters."),
        hashtags: { type: "array", items: str("note hashtag without #, no spaces"), description: "3–5 hashtags." },
        service_id: { type: "string", enum: author.services.map((s) => s.id) },
        angle: str("What the reader gets, 1–2 Japanese sentences."),
        outline: { type: "array", items: str("Japanese section heading"), description: "4–7 headings." },
        sources: {
          type: "array",
          items: { type: "object", additionalProperties: false, required: ["title", "url"], properties: { title: str("page title"), url: str("URL you opened") } },
        },
        cases: { type: "array", items: author.cases.length ? { type: "string", enum: author.cases.map((c) => c.id) } : { type: "string" } },
      },
    },
  };
}

const Title = z.string().refine((t) => [...t.trim()].length >= 10 && [...t.trim()].length <= 70, "title must be 10–70 characters");
export const Topic = z.object({
  title: Title,
  slug: z.string().regex(/^[a-z0-9]+(-[a-z0-9]+)+$/, "slug: lowercase words joined by hyphens").min(12).max(50),
  hashtags: z.array(z.string().regex(/^[^\s#]{1,32}$/, "hashtags: one word each, no spaces or #")).min(1).max(5),
  service_id: z.string(),
  angle: z.string().min(1),
  outline: z.array(z.string().min(1)).min(3).max(8),
  sources: z.array(z.object({ title: z.string(), url: z.string().url() })),
  cases: z.array(z.string()),
});

export const ARTICLE_TOOL = {
  name: "submit_article",
  description: "Submit the finished article. Call exactly once.",
  strict: true,
  eager_input_streaming: true,
  input_schema: {
    type: "object",
    additionalProperties: false,
    required: ["body"],
    properties: {
      body: str("The whole article in Markdown, without the title heading or front matter, ending as the instructions say."),
    },
  },
};
/** Markdown with fenced code blocks taken out: `# comment` lines in a shell or Python block aren't headings. */
export const outsideCode = (md) => md.replace(/^(`{3,}|~{3,})[^\n]*\n[\s\S]*?^\1[ \t]*$/gm, "");
export const Article = z.object({
  body: z
    .string()
    .min(1500, "the article is too short")
    .refine((b) => !/^#\s/m.test(outsideCode(b)), "use ## and ### headings only (no # heading outside code blocks)"),
});

/** A fix round's result: the corrected body, and the title (reworded only when it claimed too much). */
export const REVISE_TOOL = {
  name: "submit_revision",
  description: "Submit the corrected article. Call exactly once.",
  strict: true,
  eager_input_streaming: true,
  input_schema: {
    type: "object",
    additionalProperties: false,
    required: ["title", "body"],
    properties: {
      title: str("The title: as given, or reworded if a problem says it claims more than the body supports."),
      body: str("The whole corrected article in Markdown, without the title heading or front matter."),
    },
  },
};
export const Revision = Article.extend({ title: Title });

/** The title after a fix round: the revision's, if it changed it, else the one it had. */
export const revisedTitle = (revision, title) => (typeof revision?.title === "string" && revision.title.trim() ? revision.title.trim() : title);

// ---------- the pieces that call Claude (the CLI passes these in) ----------

export function claudeSteps(client, log, settings = claudeSettings({})) {
  const { model, effort, searches } = settings;
  const run = (prompt, tool, schema, what, maxSearches) =>
    runSubmitTask({ client, ...prompt, submitTool: tool, schema, model, effort, maxSearches, task: `write this ${what}`, what, ErrorClass: WriterError, log });
  return {
    chooseTopic: (ctx) => run(topicPrompt(ctx), topicTool(ctx.author), Topic, "topic", ctx.pillar.research || ctx.pillar.id === "news" ? searches.news : searches.topic),
    writeArticle: (ctx) => run(writePrompt(ctx), ARTICLE_TOOL, Article, "note article", searches.write),
    reviseArticle: (ctx) => run(revisePrompt(ctx), REVISE_TOOL, Revision, "note article", searches.revise),
    factcheck: (article, profile) => factcheck({ client, article, profile, log, claudeModel: model, effort, maxSearches: searches.factcheck }),
  };
}

/** textlint errors (not warnings) for one file, as readable lines. */
export function textlintErrors(root, file) {
  const r = spawnSync("npx", ["textlint", "--format", "json", path.relative(root, file)], { cwd: root, encoding: "utf8" });
  let results;
  try {
    results = JSON.parse(r.stdout);
  } catch {
    throw new WriterError(`textlint did not run: ${(r.stderr || r.stdout).slice(0, 300)}`);
  }
  return results.flatMap((f) => f.messages.filter((m) => m.severity === 2).map((m) => `textlint (line ${m.line}): ${m.message}`));
}

// ---------- the pipeline ----------

function writeFile(file, frontMatter, body) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `---\n${YAML.stringify(frontMatter)}---\n\n${body.trim()}\n`);
}

// A slug already used (a note post, a note article waiting to go out, an archived Zenn or Qiita
// article, or any earlier run) is taken: a new post reusing it would find its note post "already
// done" and skip it.
const SLUG_DIRS = ["notes", NOTE_SRC_DIR, "articles", "public"];
export function uniqueSlug(root, slug, history = readHistory(root)) {
  const used = new Set(history.map((h) => h.slug).filter(Boolean));
  const taken = (s) => used.has(s) || SLUG_DIRS.some((d) => fs.existsSync(path.join(root, d, `${s}.md`)));
  let s = slug;
  for (let n = 2; taken(s); n++) s = `${slug}-${n}`.slice(0, 50);
  return s;
}

async function check({ root, file, profile, steps, textlint }) {
  const { data, content } = matter(fs.readFileSync(file, "utf8"));
  // Checked as it will be posted (status: ready), so the publish rules apply (a link back to your site).
  const article = { file, platform: "note", data: { ...data, status: "ready" }, content, raw: "" };
  const problems = [];
  problems.push(...validateArticle(article, profile).errors.map((e) => `validate: ${e}`));
  problems.push(...textlint(root, file));
  const fc = await steps.factcheck(article, profile);
  const findings = fc.report.findings.map((f) => ({ ...f, level: severity(f) }));
  for (const f of findings.filter((x) => x.level === "error"))
    problems.push(`fact-check (${f.claim_type}, ${f.verdict}): 「${f.quote}」 — ${f.explanation}${f.suggested_fix ? ` Fix: ${f.suggested_fix}` : ""}`);
  return { problems, warnings: findings.filter((x) => x.level === "warning").length, usage: fc.usage };
}

/**
 * Fills the open days (or just `slots`, when given) with note articles. For each one: plan a
 * topic, write, check, fix (up to two rounds). A passing article is saved in note-src/ with
 * published_at (the day at note_time); the Publish workflow puts it on note then. A failing one
 * is saved with status: failed and no date, with the remaining problems at the top, so it's never
 * posted and the day stays open for the next run.
 */
export async function autowrite({ root, profile, config, now = new Date(), steps, textlint = textlintErrors, ideas = "", log = () => {}, trends = async () => "", slots = null }) {
  const author = authorContext(profile);
  const today = jstDay(now);
  const { model, fixRounds, budget } = claudeSettings(config);
  const time = config.note_time ?? NOTE_TIME;
  // What note readers are liking (lib/trends.mjs), read once per run and only when a new article
  // is planned. A failure leaves it empty: the topic is planned without it.
  let digest = null;
  const readTrends = async () => {
    if (digest === null) digest = await trends().catch((err) => (log(`autowrite: trends skipped (${err.message})`), ""));
    return digest;
  };
  const results = [];
  for (const slot of slots ?? openSlots(root, now, config.days_ahead, { time }).slice(0, config.max_per_run)) {
    if (spentToday(root, now) >= budget) {
      log(`autowrite: today's budget ($${budget}) is used up; ${slot} is written on the next run`);
      break;
    }
    const usage = emptyUsage();
    const history = readHistory(root);
    const pillar = pickPillar(config, history);
    const recentTitles = [...new Set([...noteSources(root).map((a) => a.data.title), ...history.map((h) => h.title)].filter(Boolean))].slice(-60);
    const entry = { date: slot, pillar: pillar.id, written_at: now.toISOString() };
    try {
      log(`autowrite: ${slot} — planning a ${pillar.id} note article`);
      const t = await steps.chooseTopic({ author, config, pillar, recentTitles, ideas, today, trends: await readTrends() });
      addUsage(usage, t.usage);
      const topic = t.value;
      const service = author.services.find((s) => s.id === topic.service_id) ?? author.services[0];
      const slug = uniqueSlug(root, topic.slug, history);
      const file = path.join(root, NOTE_SRC_DIR, `${slug}.md`);
      Object.assign(entry, { slug, title: topic.title, service: service.id });
      const frontMatter = { title: topic.title.trim(), hashtags: topic.hashtags };

      log(`autowrite: writing 「${topic.title}」`);
      const w = await steps.writeArticle({ author, config, pillar, topic, service, contactUrl: profile.contact_url, today });
      addUsage(usage, w.usage);
      let body = w.value.body;
      writeFile(file, frontMatter, body);

      let result;
      for (let round = 0; ; round++) {
        log(`autowrite: checking (round ${round + 1})`);
        result = await check({ root, file, profile, steps, textlint });
        addUsage(usage, result.usage);
        if (!result.problems.length || round >= fixRounds) break;
        log(`autowrite: fixing ${result.problems.length} problem(s)`);
        const r = await steps.reviseArticle({ author, config, title: frontMatter.title, body, problems: result.problems, today });
        addUsage(usage, r.usage);
        body = r.value.body;
        frontMatter.title = revisedTitle(r.value, frontMatter.title);
        entry.title = frontMatter.title;
        writeFile(file, frontMatter, body);
      }

      if (result.problems.length) {
        const note = `<!-- autopilot: not posted to note, these checks still failed:\n${result.problems.map((p) => `- ${p.replace(/--/g, "‐‐")}`).join("\n")}\n-->`;
        writeFile(file, { ...frontMatter, status: "failed" }, `${note}\n\n${body}`);
        Object.assign(entry, { status: "failed", problems: result.problems });
      } else {
        writeFile(file, { ...frontMatter, published_at: slot }, body);
        Object.assign(entry, { status: config.mode === "auto" ? "scheduled" : "in review", fact_check_warnings: result.warnings });
      }
      Object.assign(entry, { file: path.relative(root, file) });
    } catch (err) {
      Object.assign(entry, { status: "failed", problems: [err.message] });
    }
    Object.assign(entry, { model, usage, cost_usd: Number(costUsd(usage, model).toFixed(2)) });
    appendHistory(root, entry);
    results.push(entry);
    log(`autowrite: ${entry.status} — ${entry.title ?? "(no topic)"} ($${entry.cost_usd})`);
  }
  return results;
}
