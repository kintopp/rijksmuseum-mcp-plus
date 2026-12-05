// Trimmed vs original EmbeddingGemma 2 query model: token sequences (mapped through the trim's
// kept_ids) and query-vector cosine, on the 54 benchmark queries, extra multilingual queries and
// a corpus sample. Usage: node scripts/tests/probe-gemma-trim-parity.mjs <trimmed-dir> [corpusSample=2000]
import fs from "node:fs";
import Database from "better-sqlite3";
const DIR = process.argv[2], N = Number(process.argv[3] ?? 2000);
const ORIG = "onnx-community/embeddinggemma-2-ONNX", REV = "daa72c51243991dfcaf9f9137d2c573d8f7790c0";
const PREFIX = "task: search result | query: ";
const { AutoConfig, AutoModel, AutoTokenizer, env } = await import("@huggingface/transformers");
const kept = JSON.parse(fs.readFileSync(`${DIR}/trim_manifest.json`, "utf8")).kept_ids;
const toNew = new Map(kept.map((o, n) => [o, n]));
async function load(id, opts) {
  const tok = await AutoTokenizer.from_pretrained(id, opts);
  const config = await AutoConfig.from_pretrained(id, opts);
  config.vision_config = null; config.audio_config = null;
  const model = await AutoModel.from_pretrained(id, { ...opts, config, dtype: "q8", session_options: { intraOpNumThreads: 2 } });
  return { tok, model };
}
const orig = await load(ORIG, { revision: REV });
env.allowRemoteModels = false; env.localModelPath = "/";
const trim = await load(DIR, {});
const embed = async ({ tok, model }, text) => (await model(tok([PREFIX + text], { padding: true }))).sentence_embedding.data;
const cos = (a, b) => { let d = 0, x = 0, y = 0; for (let i = 0; i < a.length; i++) { d += a[i] * b[i]; x += a[i] ** 2; y += b[i] ** 2; } return d / Math.sqrt(x * y); };
const ids = (t, s) => Array.from(t.tok(PREFIX + s).input_ids.data, Number);

const bench = JSON.parse(fs.readFileSync("data/egemma2-test/binary/queries.json", "utf8")).map((q) => q.query);
const extra = ["Rembrandt's Nachtwacht", "Stillleben mit Blumen und Insekten", "nature morte aux fruits", "bodegón con frutas",
  "ritratto di una giovane donna", "martwa natura", "porträtt av en kvinna", "натюрморт с цветами", "πορτρέτο γυναίκας",
  "花鳥画", "浮世絵 富士山", "Kiyohara Yukinobu", "VOC-schip bij Batavia", "Tachtigjarige Oorlog beleg", "a dog asleep under a table, 17th c."];
const db = new Database("data/vocabulary.db", { readonly: true });
const corpus = db.prepare(`SELECT title_all_text t FROM artworks WHERE title_all_text IS NOT NULL ORDER BY (art_id * 2654435761) % 1000003 LIMIT ?`).all(N).map((r) => r.t);

let tokDiff = 0;
const diffs = [];
for (const s of [...bench, ...extra, ...corpus]) {
  const a = ids(orig, s).map((i) => toNew.get(i) ?? -1), b = ids(trim, s);
  if (a.length !== b.length || a.some((x, i) => x !== b[i])) { tokDiff++; if (diffs.length < 12) diffs.push(s.slice(0, 60)); }
}
console.log(`token sequences differ: ${tokDiff} of ${bench.length + extra.length + corpus.length}`, diffs);
for (const [name, set] of [["bench", bench], ["extra", extra]]) {
  const cs = [];
  for (const s of set) cs.push(cos(await embed(orig, s), await embed(trim, s)));
  const worst = cs.map((c, i) => [c, set[i]]).sort((x, y) => x[0] - y[0]).slice(0, 4);
  console.log(`${name}: min cos ${Math.min(...cs).toFixed(5)}, mean ${(cs.reduce((x, y) => x + y) / cs.length).toFixed(5)}`, worst.map(([c, s]) => `${c.toFixed(4)} ${s}`));
}
