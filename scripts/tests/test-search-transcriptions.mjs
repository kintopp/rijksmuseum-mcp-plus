/**
 * search_transcriptions: text folding, query syntax, the database builder and the tool,
 * on fixture databases. Needs ./dist.
 *
 * Run:  node scripts/tests/test-search-transcriptions.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import {
  cleanTranscription, indexText, parseTranscriptQuery, queryMatch, transcriptExcerpts,
} from "../../dist/utils/transcriptText.js";
import { connectFixtureClient } from "./fixture-client.mjs";
import { BUILDER } from "./build-fixture-transcriptions-db.mjs";

let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (e) { failed++; console.log(`  ✗ ${name}\n    ${e.message}`); }
}

// ── Folding and cleaning ──
await test("folds long s, diacritics, ligatures and case", () => {
  assert.equal(indexText("Haerlemſe SOCIÉTÉ Æneas œuvre booꝛ ĳs"), "haerlemse societe aeneas oeuvre boor ijs");
});
await test("closes line-end hyphens only before lower case", () => {
  assert.equal(indexText("ge-\nweeſt ver⸗\nder VRIJ-\nMAKEN Graven-hage"), "geweest verder vrij maken graven hage");
});
await test("splits Chinese and Japanese into characters", () => {
  assert.equal(indexText("明治九年 Tokyo"), "明 治 九 年 tokyo");
});
await test("cleans tables, entities and LaTeX, and leaves money alone", () => {
  assert.equal(cleanTranscription("<table><tr><td>a</td><td colspan=\"2\">b</td></tr><tr><td>c</td></tr></table>"), "a | b\nc");
  assert.equal(cleanTranscription("$15\\frac{1}{2}$ $ N^{o} $ 4 &amp; 5 $ a $"), "15 1/2 No 4 & 5 a");
  assert.equal(cleanTranscription("from $5 to $10"), "from $5 to $10");
});

// ── Query syntax ──
const fts = (q, mode = "all") => queryMatch(parseTranscriptQuery(q), mode);
await test("compiles words, phrases, stems and alternatives", () => {
  assert.equal(fts('haarlem|haerlem* "den Koningh"'), '("haarlem" OR "haerlem" *) AND ("den koningh")');
  assert.equal(fts("haarlem OR haerlem courant"), '("haarlem" OR "haerlem") AND ("courant")');
  assert.equal(fts("oorlog courant", "any"), '("oorlog") OR ("courant")');
});
await test("query punctuation cannot reach FTS5", () => {
  assert.equal(fts('NEAR(a:b) {x} -y "'), '("near a b") AND ("x") AND ("y")');
  assert.deepEqual(parseTranscriptQuery('| * "" ()'), []);
});
await test("excerpts quote the original spelling and prefer passages with more words", () => {
  const text = `Koning ${"x ".repeat(300)}de Koningh en de Oorlogh ${"y ".repeat(300)}Koning`;
  const [only] = transcriptExcerpts(text, parseTranscriptQuery("koning* oorlogh"), 1);
  assert.match(only, /^… .*\*\*Koningh\*\* en de \*\*Oorlogh\*\*.* …$/);
});

// ── Builder ──
await test("builder refuses an image without an object number", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "transcriptions-"));
  const texts = path.join(dir, "t.jsonl");
  fs.writeFileSync(texts, JSON.stringify({ iiif_id: "nope", text: "x" }));
  const r = spawnSync(process.execPath, [BUILDER, "--texts", texts, "--out", path.join(dir, "t.db")], { encoding: "utf8" });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /no object number, e\.g\. nope/);
  assert.equal(fs.existsSync(path.join(dir, "t.db")), false);
  fs.rmSync(dir, { recursive: true });
});

// ── Tool ──
const client = await connectFixtureClient("search-transcriptions");
const call = async (args) => {
  const r = await client.callTool({ name: "search_transcriptions", arguments: args });
  return { ...r.structuredContent, isError: r.isError ?? false, summary: r.content[0].text };
};
const found = (r) => r.results.map((x) => x.objectNumber);

await test("finds a word in old spelling and broken over a line, and quotes it as printed", async () => {
  const r = await call({ query: "haerlemse geweest" });
  assert.deepEqual(found(r), ["FX-1"]);
  assert.equal(r.matchMode, "all");
  assert.match(r.results[0].excerpts[0], /\*\*Haerlemſe\*\*/);
  assert.match(r.results[0].excerpts[0], /\*\*ge- weeſt\*\*/);
  assert.equal(r.results[0].title, "The Night Watch Study");
  assert.match(r.summary, /not proofread/);
});
await test("falls back to any word, says so, and does not when match is all", async () => {
  const r = await call({ query: "haarlem courant" });
  assert.deepEqual(found(r).sort(), ["FX-1", "FX-3"]);
  assert.equal(r.matchMode, "any");
  assert.match(r.warnings[0], /No transcription has all/);
  const strict = await call({ query: "haarlem courant", match: "all" });
  assert.equal(strict.totalResults, 0);
  assert.match(strict.warnings[0], /haarlem: 1, courant: 1/);
});
await test("alternatives, stems and CJK phrases", async () => {
  assert.deepEqual(found(await call({ query: "haarlem|haerlem*" })).sort(), ["FX-1", "FX-3"]);
  assert.deepEqual(found(await call({ query: "明治" })), ["FX-6"]);
  assert.equal((await call({ query: "治明" })).totalResults, 0);
});
await test("document type matches the second type; labels accept underscores", async () => {
  const r = await call({ documentType: "report_or_pamphlet" });
  assert.deepEqual(found(r), ["FX-3"]);
  assert.deepEqual(r.results[0].documentTypes, ["official notice", "report or pamphlet"]);
  assert.equal(r.results[0].hasGaps, true);
});
await test("contains is AND-combined and reaches images without a transcription", async () => {
  assert.deepEqual(found(await call({ contains: ["caption or lettering"] })), ["FX-6", "FX-7"]);
  const r = await call({ contains: ["caption or lettering", "map"] });
  assert.deepEqual(found(r), ["FX-7"]);
  assert.equal(r.results[0].transcribed, false);
});
await test("unknown label lists the ones in use", async () => {
  assert.match((await call({ documentType: "krant" })).warnings[0], /'krant'.*newspaper/);
});
await test("catalogue filters narrow the matches", async () => {
  assert.deepEqual(found(await call({ query: "koning*", creationDate: "164*" })), ["FX-1"]);
  assert.deepEqual(found(await call({ contains: "printed text", creator: "Rembrandt van Rijn" })), ["FX-1", "FX-6"]);
});
await test("says when the catalogue filters are what leaves nothing", async () => {
  const r = await call({ query: "courant", creationDate: "18*" });
  assert.equal(r.totalResults, 0);
  assert.match(r.warnings[0], /^1 image matched before the catalogue filters/);
});
await test("objectNumber alone returns the cleaned text, with a query returns excerpts", async () => {
  const full = await call({ objectNumber: "FX-3" });
  assert.match(full.results[0].text, /^PROCLAMATIE\.\nKoning \| 3de\n\nDe Koning/);
  const part = await call({ objectNumber: "FX-3", query: "ingezetenen" });
  assert.equal(part.results[0].text, undefined);
  assert.equal(part.results[0].excerpts.length, 1);
});
await test("a work in copyright is left out, and an absent work is explained", async () => {
  assert.equal((await call({ query: "copyright" })).totalResults, 0);
  assert.match((await call({ objectNumber: "FX-9" })).warnings[0], /not in the transcription database/);
});
await test("needs a query or a filter", async () => {
  assert.equal((await call({ maxResults: 5 })).isError, true);
  assert.equal((await call({ query: "*" })).isError, true);
});
await test("offset pages through the matches", async () => {
  const r = await call({ contains: "printed text", maxResults: 1, offset: 1 });
  assert.deepEqual([r.totalResults, found(r)], [3, ["FX-3"]]);
});
await client.close();

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
