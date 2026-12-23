import type { Database as DatabaseType, Statement } from "better-sqlite3";

export interface VectorHit {
  id: number;
  similarity: number;
}

export interface TwoStageTables {
  /** Value of the chunk table's `channel` column. */
  channel: string;
  /** Full int8 vectors, one row per `idColumn`. */
  vectorTable: string;
  idColumn: string;
  chunkTable: string;
  chunkIdsColumn: string;
  /** Leading dimensions held in memory, and bits per dimension (8 or 4). */
  dims: number;
  bits: number;
}

/** Coarse candidates rescored exactly; ≥8× the fused channel depth keeps top-50 recall ≈1. */
const COARSE_CANDIDATES = 2000;
/** Candidate sets up to this size skip the coarse scan and are rescored exactly. */
const EXACT_RESCORE_MAX = 20_000;

interface CoarseIndex {
  ids: Int32Array;        // ascending
  prefixes: Uint8Array;   // n × rowBytes: int8 per dim, or int4 two dims per byte (even dim low)
  invNorms: Float32Array; // 1 / ‖prefix‖
}

/**
 * Quantise a unit query vector with the corpus scale. Gemma components peak
 * ~0.4, so sqlite-vec's 'unit' quantiser (×127) would use only ~±50 levels;
 * cosine distance is scale-invariant, so matching the corpus scale is free precision.
 */
export function quantizeInt8(vec: Float32Array, scale: number): Buffer {
  const q = new Int8Array(vec.length);
  for (let i = 0; i < vec.length; i++) {
    q[i] = Math.max(-127, Math.min(127, Math.round(vec[i] * scale)));
  }
  return Buffer.from(q.buffer);
}

/**
 * Cosine search over one set of int8 vectors, as written by scripts/two_stage_vectors.py:
 * an MRL-truncated prefix of every vector is scanned in memory, and the best candidates
 * are rescored against the full vectors in SQLite.
 */
export class TwoStageIndex {
  private coarse: CoarseIndex | null = null;
  private loader: Generator<void, void> | null = null;
  private stmtVectors: Statement;

  constructor(private db: DatabaseType, private tables: TwoStageTables) {
    this.stmtVectors = db.prepare(`
      SELECT ${tables.idColumn} AS id, embedding FROM ${tables.vectorTable}
      WHERE ${tables.idColumn} IN (SELECT value FROM json_each(?))
    `);
  }

  /** Bytes the loaded prefixes take in memory. */
  get byteLength(): number {
    const c = this.coarse;
    return c ? c.prefixes.byteLength + c.ids.byteLength + c.invNorms.byteLength : 0;
  }

  /** Load the prefixes, one chunk per event-loop turn. No-op once loaded. */
  async load(yieldTick: () => Promise<void>): Promise<void> {
    while (!this.coarse) {
      this.loadNextChunk();
      await yieldTick();
    }
  }

  /** Load one chunk. The loader is shared between the async warm-up and a search that arrives before it finishes. */
  private loadNextChunk(): void {
    this.loader ??= this.loadChunks();
    try {
      this.loader.next();
    } catch (err) {
      this.loader = null; // a finished generator would never set `coarse`
      throw err;
    }
  }

  private *loadChunks(): Generator<void, void> {
    const { chunkTable, chunkIdsColumn, channel } = this.tables;
    const d = this.rowBytes();
    const { total, chunks } = this.db.prepare(
      `SELECT COALESCE(SUM(n), 0) AS total, COUNT(*) AS chunks FROM ${chunkTable} WHERE channel = ?`,
    ).get(channel) as { total: number; chunks: number };
    const ids = new Int32Array(total);
    const prefixes = new Uint8Array(total * d);
    const invNorms = new Float32Array(total);
    const stmt = this.db.prepare(
      `SELECT n, ${chunkIdsColumn} AS ids, prefixes, inv_norms FROM ${chunkTable} WHERE channel = ? AND chunk_no = ?`,
    );
    let off = 0;
    for (let c = 0; c < chunks; c++) {
      const row = stmt.get(channel, c) as { n: number; ids: Buffer; prefixes: Buffer; inv_norms: Buffer };
      // Blobs aren't guaranteed 4-byte aligned, so copy bytes rather than view them as int32/float32.
      new Uint8Array(ids.buffer, off * 4, row.n * 4).set(row.ids);
      prefixes.set(row.prefixes, off * d);
      new Uint8Array(invNorms.buffer, off * 4, row.n * 4).set(row.inv_norms);
      off += row.n;
      yield;
    }
    this.coarse = { ids, prefixes, invNorms };
  }

  private rowBytes(): number {
    return this.tables.bits === 4 ? this.tables.dims / 2 : this.tables.dims;
  }

  private ensureCoarse(): CoarseIndex {
    while (!this.coarse) this.loadNextChunk();
    return this.coarse;
  }

  /** Top-k rows by cosine similarity to an int8 query; restricted to `candidates` when given. */
  search(query: Buffer, k: number, candidates?: number[]): VectorHit[] {
    const q = new Int8Array(query.buffer, query.byteOffset, query.length);
    const ids = candidates && candidates.length <= EXACT_RESCORE_MAX
      ? candidates
      : this.coarseCandidates(q, Math.max(COARSE_CANDIDATES, k * 8), candidates);
    return this.rescore(q, ids, k);
  }

  /** Top-c ids by prefix cosine, over all rows or only those in `candidates`. */
  private coarseCandidates(q: Int8Array, c: number, candidates?: number[]): number[] {
    const { ids, prefixes, invNorms } = this.ensureCoarse();
    const heap = new TopK(c);
    let scoreRow: (i: number) => void;
    if (this.tables.bits === 4) {
      // One table entry per (byte position, byte value) holds both nibbles' products,
      // so a row costs one lookup per byte instead of unpacking two dims.
      const b = this.rowBytes();
      const lut = new Int32Array(b * 256);
      for (let j = 0; j < b; j++) {
        for (let v = 0; v < 256; v++) {
          lut[j * 256 + v] = q[2 * j] * ((v << 28) >> 28) + q[2 * j + 1] * ((v << 24) >> 28);
        }
      }
      scoreRow = (i: number): void => {
        let dot = 0;
        for (let j = 0, o = i * b, l = 0; j < b; j++, o++, l += 256) dot += lut[l + prefixes[o]];
        heap.push(dot * invNorms[i], i);
      };
    } else {
      const d = this.tables.dims;
      const p = new Int8Array(prefixes.buffer, prefixes.byteOffset, prefixes.length);
      scoreRow = (i: number): void => {
        let dot = 0;
        for (let j = 0, o = i * d; j < d; j++, o++) dot += p[o] * q[j];
        heap.push(dot * invNorms[i], i);
      };
    }
    if (candidates) {
      // Sorted merge walk: sequential over the prefix buffer, unlike per-id binary search.
      const sorted = Int32Array.from(candidates).sort();
      for (let s = 0, i = 0; s < sorted.length && i < ids.length; s++) {
        while (i < ids.length && ids[i] < sorted[s]) i++;
        if (ids[i] === sorted[s]) scoreRow(i);
      }
    } else {
      for (let i = 0; i < ids.length; i++) scoreRow(i);
    }
    return heap.indices().map(i => ids[i]);
  }

  /** Exact cosine over the full vectors of `ids`, best k first. */
  private rescore(q: Int8Array, ids: number[], k: number): VectorHit[] {
    let qq = 0;
    for (let j = 0; j < q.length; j++) qq += q[j] * q[j];
    const qNorm = Math.sqrt(qq);
    const rows = this.stmtVectors.all(JSON.stringify(ids)) as { id: number; embedding: Buffer }[];
    const hits: VectorHit[] = rows.map(r => {
      const v = new Int8Array(r.embedding.buffer, r.embedding.byteOffset, r.embedding.length);
      let dot = 0, vv = 0;
      for (let j = 0; j < v.length; j++) {
        dot += v[j] * q[j];
        vv += v[j] * v[j];
      }
      return { id: r.id, similarity: dot / (Math.sqrt(vv) * qNorm) };
    });
    hits.sort((a, b) => b.similarity - a.similarity);
    return hits.slice(0, k);
  }
}

/** Fixed-capacity min-heap keeping the c highest scores; most rows fail the root test. */
class TopK {
  private scores: Float32Array;
  private idx: Int32Array;
  private size = 0;

  constructor(private cap: number) {
    this.scores = new Float32Array(cap);
    this.idx = new Int32Array(cap);
  }

  push(score: number, i: number): void {
    if (this.size < this.cap) {
      let p = this.size++;
      while (p > 0) {
        const parent = (p - 1) >> 1;
        if (this.scores[parent] <= score) break;
        this.scores[p] = this.scores[parent]; this.idx[p] = this.idx[parent];
        p = parent;
      }
      this.scores[p] = score; this.idx[p] = i;
    } else if (score > this.scores[0]) {
      let p = 0;
      for (;;) {
        let ch = 2 * p + 1;
        if (ch >= this.cap) break;
        if (ch + 1 < this.cap && this.scores[ch + 1] < this.scores[ch]) ch++;
        if (this.scores[ch] >= score) break;
        this.scores[p] = this.scores[ch]; this.idx[p] = this.idx[ch];
        p = ch;
      }
      this.scores[p] = score; this.idx[p] = i;
    }
  }

  indices(): number[] {
    return Array.from(this.idx.subarray(0, this.size));
  }
}
