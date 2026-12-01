import assert from "node:assert/strict";
import { test } from "node:test";
import { noteTrending, notesInPage, trendDigest } from "../scripts/lib/trends.mjs";

const now = new Date("2026-11-18T06:00:00+09:00");
const response = (body, status = 200) => ({
  ok: status === 200,
  status,
  json: async () => body,
  text: async () => body,
});

// A note.com page carries its notes in Next.js flight data: JSON inside JS string literals.
const notePage = (notes) =>
  `<html><script>self.__next_f.push([1,${JSON.stringify(`5:{"items":${JSON.stringify(notes)}}`)}])</script></html>`;
const note = (key, name, likeCount, publishAt, price = 0) => ({ id: 1, key, name, likeCount, publishAt, price, user: { id: 2, urlname: "someone", likeCount: 99999 } });

test("note: each note's own like count, never a neighbour's or its author's", () => {
  const html = notePage([note("n0123456789ab", "一つ目", 120, "2026-11-10T09:00:00+09:00"), note("n0123456789cd", "二つ目", 7, "2026-11-11T09:00:00+09:00")]);
  assert.deepEqual(
    notesInPage(html).map((n) => [n.title, n.likes]),
    [
      ["一つ目", 120],
      ["二つ目", 7],
    ],
  );
});

test("note: free posts of the past 30 days only", async () => {
  const html = notePage([
    note("n0123456789ab", "新しい無料", 300, "2026-11-10T09:00:00+09:00"),
    note("n0123456789cd", "有料", 900, "2026-11-10T09:00:00+09:00", 500),
    note("n0123456789ef", "古い", 2000, "2026-09-01T09:00:00+09:00"),
  ]);
  assert.deepEqual(await noteTrending(async () => response(html), now), [{ likes: 300, title: "新しい無料" }]);
});

test("the digest lists note's most-liked posts, and is empty when note can't be reached", async () => {
  const logs = [];
  const fetchImpl = async () => response(notePage([note("n0123456789ab", "noteの記事", 200, "2026-11-12T09:00:00+09:00")]));
  const digest = await trendDigest({ fetchImpl, now, log: (m) => logs.push(m) });
  assert.match(digest, /^note: .*\n- 200 likes · noteの記事/);
  assert.doesNotMatch(digest, /Zenn|Qiita/);
  const down = [];
  assert.equal(await trendDigest({ fetchImpl: async () => response("", 503), now, log: (m) => down.push(m) }), "", "nothing at all: empty, and the writer goes on");
  assert.match(down.join("\n"), /note skipped \(HTTP 503\)/);
});
