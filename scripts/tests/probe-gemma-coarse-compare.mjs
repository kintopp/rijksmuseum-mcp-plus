// Compare two gemma.db builds' two-stage search (e.g. int8 vs int4 coarse) on the 54 benchmark
// query vectors: top-50 / top-250 overlap per channel, plus coarse-scan latency.
// Usage: node scripts/tests/probe-gemma-coarse-compare.mjs <reference.db> <candidate.db>
import fs from "node:fs";
const [REF, CAND] = process.argv.slice(2);
const { GemmaDb } = await import("../../dist/api/GemmaDb.js");
const open = async (p) => { process.env.GEMMA_DB_PATH = p; const g = new GemmaDb(); await g.loadCoarse(() => Promise.resolve()); return g; };
const ref = await open(REF), cand = await open(CAND);
const queries = JSON.parse(fs.readFileSync("data/egemma2-test/binary/queries.json", "utf8"));
for (const ch of ["metadata", "images"]) {
  for (const k of [50, 250]) {
    const ov = [], ms = [];
    for (const { vec } of queries) {
      const q = ref.quantize(Float32Array.from(vec));
      const a = new Set(ref.search(ch, q, k).map((h) => h.artId));
      const t0 = performance.now();
      const b = cand.search(ch, q, k);
      ms.push(performance.now() - t0);
      ov.push(b.filter((h) => a.has(h.artId)).length / k);
    }
    ms.sort((x, y) => x - y);
    console.log(`${ch} top-${k}: mean overlap ${(ov.reduce((x, y) => x + y) / ov.length).toFixed(4)}, worst ${Math.min(...ov).toFixed(3)}; candidate p50 ${ms[ms.length >> 1].toFixed(0)} ms`);
  }
}
