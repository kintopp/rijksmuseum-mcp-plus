/**
 * semantic_search_transcriptions: ranking over synthetic vectors, and the tool around it.
 * Needs ./dist only: the query model is replaced by a stub, because it can't be downloaded in CI.
 *
 * Failure modes checked:
 *   - a page with several good passages takes several places, or pushes others out
 *   - passage text cut at the wrong offsets (they are UTF-16 units, and the text has astral characters)
 *   - a filter lets other images through, or an image without a transcription into the ranking
 *   - with `depicts`, a work that matches only one side beats one that matches both
 *   - the tool registers on a database without vectors, or search_transcriptions stops working on one with them
 *   - an image whose rights have since closed keeps its vectors when the database is rebuilt
 *   - docs/ out of step with the tool: test-docs-drift.mjs can't see it, as no fixture server registers it
 *
 * Run:  node scripts/tests/test-transcription-vectors.mjs
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import Database from "better-sqlite3";
import { buildFixture } from "./build-fixture-vocab-db.mjs";
import { BUILDER, buildTranscriptionsFixture } from "./build-fixture-transcriptions-db.mjs";

const D = 768, COARSE = 384, SCALE = 127;
let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (e) { failed++; console.log(`  ✗ ${name}\n    ${e.message}`); }
}

/** Unit vector with the given weights on the first axes; each axis stands for a topic. */
const vec = (...weights) => {
  const v = new Float32Array(D);
  weights.forEach((w, i) => { v[i] = w; });
  const n = Math.hypot(...weights);
  return v.map((x) => x / n);
};
const blob = (v) => Buffer.from(Int8Array.from(v, (x) => Math.round(x * SCALE)).buffer);

const vocabPath = buildFixture("fixture-transcription-vectors.db");
const plainPath = buildTranscriptionsFixture("fixture-transcription-vectors-none.db");
const path = buildTranscriptionsFixture("fixture-transcription-vectors-transcriptions.db");

// ── Add vectors, as scripts/embed-transcriptions-modal.py does ──
const db = new Database(path);
// An astral character before the second passage: JavaScript counts it as two units.
const FX6 = "𝔄 société ſavante. Littérateurs et artistes";
db.prepare("UPDATE images SET text = ? WHERE object_number = 'FX-6'").run(FX6);
const idOf = (on) => db.prepare("SELECT image_id FROM images WHERE object_number = ?").pluck().get(on);
const cut = FX6.indexOf("Littérateurs");
const PAGES = [["FX-1", vec(1, 0.2)], ["FX-3", vec(0.8, 0.6)], ["FX-6", vec(0, 0.1, 1)]];
const PASSAGES = [
  ["FX-1", 0, 20, vec(1)], ["FX-1", 20, 40, vec(0.99, 0.1)], ["FX-1", 40, 60, vec(0.98, 0.15)],
  ["FX-3", 0, 12, vec(0.9, 0.4)],
  ["FX-6", 0, cut, vec(0, 1)], ["FX-6", cut, FX6.length, vec(0, 0, 1)],
];
db.exec(`
  CREATE TABLE transcription_passages (passage_id INTEGER PRIMARY KEY, image_id INTEGER NOT NULL, start_offset INTEGER NOT NULL, end_offset INTEGER NOT NULL);
  CREATE TABLE transcription_page_vectors (image_id INTEGER PRIMARY KEY, embedding BLOB NOT NULL);
  CREATE TABLE transcription_passage_vectors (passage_id INTEGER PRIMARY KEY, embedding BLOB NOT NULL);
  CREATE TABLE transcription_coarse_chunks (channel TEXT NOT NULL, chunk_no INTEGER NOT NULL, n INTEGER NOT NULL,
    ids BLOB NOT NULL, prefixes BLOB NOT NULL, inv_norms BLOB NOT NULL, PRIMARY KEY (channel, chunk_no));
`);
const chunk = (channel, rows) => {
  rows.sort((a, b) => a[0] - b[0]);
  const prefixes = rows.map(([, v]) => blob(v).subarray(0, COARSE));
  const norms = prefixes.map((p) => 1 / Math.hypot(...new Int8Array(p.buffer, p.byteOffset, p.length)));
  db.prepare("INSERT INTO transcription_coarse_chunks VALUES (?, 0, ?, ?, ?, ?)").run(
    channel, rows.length, Buffer.from(Int32Array.from(rows.map((r) => r[0])).buffer),
    Buffer.concat(prefixes), Buffer.from(Float32Array.from(norms).buffer));
};
for (const [on, v] of PAGES) db.prepare("INSERT INTO transcription_page_vectors VALUES (?, ?)").run(idOf(on), blob(v));
PASSAGES.forEach(([on, start, end, v], i) => {
  db.prepare("INSERT INTO transcription_passages VALUES (?, ?, ?, ?)").run(i + 1, idOf(on), start, end);
  db.prepare("INSERT INTO transcription_passage_vectors VALUES (?, ?)").run(i + 1, blob(v));
});
chunk("pages", PAGES.map(([on, v]) => [idOf(on), v]));
chunk("passages", PASSAGES.map(([, , , v], i) => [i + 1, v]));
for (const [k, v] of Object.entries({
  int8_scale: SCALE, coarse_dims: COARSE, coarse_bits: 8, page_vector_count: 3, passage_count: 6, vectors_built_at: "test",
})) db.prepare("INSERT INTO version_info VALUES (?, ?)").run(k, String(v));
const objectOf = new Map(db.prepare("SELECT image_id, object_number FROM images").raw().all());
db.close();

process.env.VOCAB_DB_PATH = vocabPath;
const { TranscriptionDb } = await import("../../dist/api/TranscriptionDb.js");
const { TranscriptionVectors } = await import("../../dist/api/TranscriptionVectors.js");
const { VocabularyDb } = await import("../../dist/api/VocabularyDb.js");
const { registerTranscriptionTopicTools } = await import("../../dist/registration/tools/transcriptionTopics.js");
const open = (p) => { process.env.TRANSCRIPTIONS_DB_PATH = p; const t = new TranscriptionDb(); return [t, new TranscriptionVectors(t)]; };
const [transcriptions, vectors] = open(path);
const vocab = new VocabularyDb();

// ── Ranking ──
await test("one place per page, by page and best passage", () => {
  const hits = vectors.search(vec(1), 10);
  assert.deepEqual(hits.map((h) => objectOf.get(h.imageId)), ["FX-1", "FX-3", "FX-6"]);
  assert.deepEqual(hits.map((h) => h.passage.rank), [1, 2, 3]);
  assert.equal(hits[0].passage.passageId, 1);
  assert.ok(Math.abs(hits[1].page.similarity - 0.8) < 0.01);
});
await test("searching before and after the prefixes are loaded gives the same ranking", async () => {
  const [, fresh] = open(path);
  const before = fresh.search(vec(0.3, 1), 10);
  await fresh.loadCoarse(() => Promise.resolve());
  assert.deepEqual(fresh.search(vec(0.3, 1), 10), before);
});
await test("passages are sliced in UTF-16 units", () => {
  const [hit] = vectors.search(vec(0, 0, 1), 1);
  assert.equal(vectors.passageText(hit.passage.passageId), "Littérateurs et artistes");
});
await test("a page outside the passage ranking still gets its best passage", () => {
  assert.equal(vectors.bestPassage(vec(0, 1), idOf6()).passageId, 5);
  function idOf6() { return [...objectOf].find(([, on]) => on === "FX-6")[0]; }
});

// ── Tool, with a stub for the query model and the image vectors ──
const QUERIES = { king: vec(1), letters: vec(0, 0, 1), ship: vec(0, 1) };
const model = { available: true, embed: async (q) => QUERIES[q] };
const artIds = vocab.batchLookupArtIds(["FX-1", "FX-3", "FX-6", "FX-7"]);
// FX-7 has the best picture but no transcription; FX-1 has none at all.
const PICTURES = [["FX-7", 0.9], ["FX-3", 0.5], ["FX-6", 0.2]].map(([on, similarity]) => ({ artId: artIds.get(on), similarity }));
const gemma = {
  available: true, buildId: "g", quantize: (v) => blob(v),
  search: (table, _q, k, ids) => { assert.equal(table, "images"); return PICTURES.filter((p) => ids.includes(p.artId)).slice(0, k); },
};
let tool;
const server = { registerTool: (name, config, handler) => { tool = { name, config, handler }; } };
const register = (t, v) => { tool = undefined; registerTranscriptionTopicTools(server, t, v, gemma, model, vocab, (_n, fn) => fn); };
const call = async (args) => (await tool.handler(tool.config.inputSchema.parse(args))).structuredContent;
const found = (r) => r.results.map((x) => x.objectNumber);

await test("does not register on a database without vectors", () => {
  const [t, v] = open(plainPath);
  assert.equal(v.available, false);
  register(t, v);
  assert.equal(tool, undefined);
});
register(transcriptions, vectors);
await test("returns the passage as printed, with catalogue data and labels", async () => {
  const r = await call({ query: "letters", maxResults: 1 });
  assert.deepEqual(found(r), ["FX-6"]);
  assert.equal(r.results[0].passage.text, "Littérateurs et artistes");
  assert.deepEqual(r.results[0].documentTypes, ["cover"]);
  assert.notEqual(r.results[0].title, "");
  assert.equal(r.searchedImages, 3);
});
await test("offset continues the same ranking", async () => {
  const r = await call({ query: "king", maxResults: 1, offset: 1 });
  assert.deepEqual([found(r), r.results[0].rank], [["FX-3"], 2]);
});
await test("an offset past the end of the ranking says how long it is", async () => {
  const r = await call({ query: "king", offset: 3 });
  assert.equal(r.returnedCount, 0);
  assert.deepEqual(r.warnings, ["offset 3 is past the end of this ranking, which holds 3 images."]);
});
await test("filters on labels and catalogue restrict the ranking", async () => {
  assert.deepEqual(found(await call({ query: "king", documentType: "cover" })), ["FX-6"]);
  assert.deepEqual(found(await call({ query: "letters", creationDate: "164*" })), ["FX-1"]);
});
await test("filters that leave no transcription say so", async () => {
  for (const filter of [{ documentType: "menu" }, { contains: "map" }]) {
    const r = await call({ query: "king", ...filter });
    assert.equal(r.returnedCount, 0);
    assert.match(r.warnings.at(-1), /No transcribed image matches the filters\. Loosen/);
  }
});
await test("an unknown label is reported when another one matches", async () => {
  const r = await call({ query: "king", documentType: ["cover", "pamphlet"] });
  assert.deepEqual(found(r), ["FX-6"]);
  assert.match(r.warnings[0], /'pamphlet'.*report or pamphlet/);
});
await test("depicts ranks a work that matches text and picture above one that matches the text only", async () => {
  const r = await call({ query: "king", depicts: "ship" });
  assert.equal(found(r)[0], "FX-3");
  assert.equal(r.results[0].imageSimilarity, 0.5);
  assert.ok(!found(r).includes("FX-7"), "an image without a transcription is not a result");
  assert.equal(r.results.find((x) => x.objectNumber === "FX-1").imageSimilarity, undefined);
});
await test("structured output conforms to the declared schema", async () => {
  const { z } = await import("zod");
  const { TranscriptionTopicSearchOutput } = await import("../../dist/registration/outputSchemas.js");
  z.strictObject(TranscriptionTopicSearchOutput).parse(await call({ query: "king", depicts: "ship" }));
});
await test("description fits the catalogue gloss and matches docs/", async () => {
  const { description } = tool.config;
  assert.ok([.../^[\s\S]*?\.(?=\s|$)/.exec(description)[0]].length <= 79);
  const docs = (f) => fs.readFileSync(new URL(`../../docs/${f}`, import.meta.url), "utf8");
  const section = /\n### \d+\. `semantic_search_transcriptions`\n([\s\S]*?)(?=\n### |$)/.exec(docs("mcp-server+tool-descriptions.md"))?.[1];
  const squash = (s) => s?.replace(/\s+/g, " ").trim();
  assert.equal(squash(section), squash(description));
  const params = docs("mcp-tool-parameters.md").split("\n## semantic_search_transcriptions\n")[1].split("\n## ")[0];
  assert.deepEqual([...params.matchAll(/^\| `(\w+)`/gm)].map((m) => m[1]).sort(), Object.keys(tool.config.inputSchema.shape).sort());
});
await test("the keyword search still opens a database with vectors", () => {
  assert.equal(transcriptions.find({ query: "haarlem" }).images.length, 1);
});
// Last, because it replaces the database file. test-embed-transcriptions.py covers the embedding script.
await test("a rebuild leaves no vectors behind, and leaves out an image that is no longer open", () => {
  const works = `${path}.works.csv`;
  fs.writeFileSync(works, fs.readFileSync(works, "utf8").replace("FX-3,Proclamation,open", "FX-3,Proclamation,restricted"));
  execFileSync(process.execPath, [BUILDER, "--texts", `${path}.texts.jsonl`, "--labels", `${path}.labels.csv`,
    "--works", works, "--out", path], { stdio: ["ignore", "ignore", "inherit"] });
  const rebuilt = new Database(path, { readonly: true });
  assert.deepEqual(rebuilt.prepare("SELECT object_number FROM images ORDER BY 1").pluck().all(), ["FX-1", "FX-6", "FX-7"]);
  assert.deepEqual(rebuilt.prepare("SELECT name FROM sqlite_master WHERE name GLOB 'transcription_*'").pluck().all(), []);
  rebuilt.close();
  const [t, v] = open(path);
  register(t, v);
  assert.equal(tool, undefined);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
