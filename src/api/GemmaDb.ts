import Database, { type Database as DatabaseType, type Statement } from "better-sqlite3";
import { createRequire } from "node:module";
import { resolveDbPath } from "../utils/db.js";
import { logInfo, logWarn, logError } from "../utils/log.js";
import { TwoStageIndex, quantizeInt8 } from "./TwoStageIndex.js";

const require = createRequire(import.meta.url);

export interface GemmaHit {
  artId: number;
  similarity: number;
}

export interface GemmaNotation {
  notation: string;
  label: string;
  similarity: number;
}

export type GemmaVectorTable = "metadata" | "images" | "descriptions";

/** Channels the legacy vec0 layout carries; `descriptions` exists only in two-stage builds. */
const VEC_TABLES: Partial<Record<GemmaVectorTable, string>> = {
  metadata: "vec_gemma_metadata",
  images: "vec_gemma_images",
};

/**
 * Read-only wrapper around gemma.db (scripts/build-gemma-db.py): EmbeddingGemma 2
 * vectors for artwork metadata, images, Dutch descriptions and Iconclass notations, all in one
 * 768d space.
 *
 * Two layouts. Two-stage (version_info coarse_dims): an MRL-truncated prefix of every
 * artwork vector is held in memory and scanned in JS, and the top candidates are
 * rescored against the full vectors by rowid lookup — vec0's KNN cost grows with k,
 * so it can't serve a coarse pass of thousands. Legacy: exact vec0 KNN over the full
 * vectors. Iconclass stays on vec0 in both (small table, small k).
 *
 * The Description channel compares stored vectors only, so newer builds precompute its
 * answers (gemma_description_neighbours); older two-stage builds search a third channel.
 */
export class GemmaDb {
  private db: DatabaseType | null = null;
  private dbPath_: string | null = null;
  private buildId_ = "unknown";
  private scale = 127;
  private coarseDims = 0;
  private knn = new Map<GemmaVectorTable, Statement>();
  private filteredKnn = new Map<GemmaVectorTable, Statement>();
  private stmtNotationKnn: Statement | null = null;
  private stmtStoredVector: Statement | null = null;
  private stmtNeighbours: Statement | null = null;
  private tables: GemmaVectorTable[] = [];
  private twoStage = new Map<GemmaVectorTable, TwoStageIndex>();

  constructor() {
    const dbPath = resolveDbPath("GEMMA_DB_PATH", "gemma.db");
    if (!dbPath) {
      logWarn("Gemma DB not found — multimodal_search disabled");
      return;
    }
    try {
      this.db = new Database(dbPath, { readonly: true });
      this.dbPath_ = dbPath;
      this.db.pragma("mmap_size = 1073741824");
      require("sqlite-vec").load(this.db);

      const meta = Object.fromEntries(
        (this.db.prepare("SELECT key, value FROM version_info").all() as { key: string; value: string }[])
          .map(r => [r.key, r.value]),
      );
      this.buildId_ = meta.built_at ?? "unknown";
      this.scale = parseFloat(meta.int8_scale ?? "127");
      this.coarseDims = parseInt(meta.coarse_dims ?? "0", 10);
      const coarseBits = parseInt(meta.coarse_bits ?? "8", 10);
      // Two-stage scans an in-memory copy and rescores a few thousand rows per query, so
      // mmap only adds file pages to RSS — the coarse chunks would be resident twice.
      if (this.coarseDims) this.db.pragma("mmap_size = 0");

      this.tables = ["metadata", "images"];
      const hasTable = (name: string): boolean =>
        !!this.db!.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
      if (hasTable("gemma_description_neighbours")) {
        this.stmtNeighbours = this.db.prepare(
          "SELECT neighbour_ids, similarities FROM gemma_description_neighbours WHERE artwork_id = ?",
        );
      } else if (this.coarseDims && hasTable("gemma_descriptions_vectors")) {
        this.tables.push("descriptions");
        this.stmtStoredVector = this.db.prepare("SELECT embedding FROM gemma_descriptions_vectors WHERE artwork_id = ?");
      }
      for (const t of this.tables) {
        if (this.coarseDims) {
          this.twoStage.set(t, new TwoStageIndex(this.db, {
            channel: t, vectorTable: `gemma_${t}_vectors`, idColumn: "artwork_id",
            chunkTable: "gemma_coarse_chunks", chunkIdsColumn: "artwork_ids",
            dims: this.coarseDims, bits: coarseBits,
          }));
        } else {
          this.knn.set(t, this.db.prepare(`
            SELECT artwork_id, distance FROM ${VEC_TABLES[t]}
            WHERE embedding MATCH vec_int8(?) AND k = ?
            ORDER BY distance
          `));
          this.filteredKnn.set(t, this.db.prepare(`
            SELECT artwork_id, distance FROM ${VEC_TABLES[t]}
            WHERE embedding MATCH vec_int8(?) AND k = ?
              AND artwork_id IN (SELECT value FROM json_each(?))
            ORDER BY distance
          `));
        }
      }
      this.stmtNotationKnn = this.db.prepare(`
        SELECT n.notation, n.label, v.distance FROM (
          SELECT notation_id, distance FROM vec_gemma_iconclass
          WHERE embedding MATCH vec_int8(?) AND k = ?
        ) v JOIN iconclass_notations n ON n.id = v.notation_id
        ORDER BY v.distance
      `);
      const layout = this.coarseDims ? `two-stage, ${this.coarseDims}d int${coarseBits} coarse` : "vec0";
      const desc = meta.description_count ? ` / ${meta.description_count} description` : "";
      logInfo(`Gemma DB: ${meta.metadata_count} metadata / ${meta.image_count} image${desc} / ${meta.iconclass_count} Iconclass vectors (${meta.dimensions ?? 768}d, ${layout})`);
    } catch (err) {
      logError("Failed to open Gemma DB", err);
      this.db = null;
    }
  }

  get available(): boolean { return this.db !== null && this.stmtNotationKnn !== null; }
  /** find_similar's Description channel; needs no query model. */
  get descriptionsAvailable(): boolean { return this.stmtNeighbours !== null || this.stmtStoredVector !== null; }
  get buildId(): string { return this.buildId_; }
  get dbPath(): string | null { return this.dbPath_; }
  get rawDb(): DatabaseType | null { return this.db; }

  /**
   * Load the in-memory coarse index, one chunk per event-loop turn so a warming
   * server keeps answering. No-op on the legacy layout or once loaded.
   */
  async loadCoarse(yieldTick: () => Promise<void>): Promise<void> {
    if (!this.db || !this.coarseDims) return;
    const t0 = Date.now();
    let bytes = 0;
    for (const index of this.twoStage.values()) {
      await index.load(yieldTick);
      bytes += index.byteLength;
    }
    logInfo(`Gemma coarse index loaded: ${Math.round(bytes / 1e6)} MB in ${Date.now() - t0}ms`);
  }

  /** Quantise a unit query vector with the corpus scale. */
  quantize(vec: Float32Array): Buffer {
    return quantizeInt8(vec, this.scale);
  }

  /** Top-k artworks by cosine similarity; restricted to `candidates` when given. */
  search(table: GemmaVectorTable, query: Buffer, k: number, candidates?: number[]): GemmaHit[] {
    if (!this.db) return [];
    if (candidates && candidates.length === 0) return [];
    const kk = Math.min(k, 4096);
    if (!this.coarseDims) {
      const rows = (candidates
        ? this.filteredKnn.get(table)!.all(query, kk, JSON.stringify(candidates))
        : this.knn.get(table)!.all(query, kk)) as { artwork_id: number; distance: number }[];
      return rows.map(r => ({ artId: r.artwork_id, similarity: 1 - r.distance }));
    }
    return this.twoStage.get(table)!.search(query, kk, candidates).map(h => ({ artId: h.id, similarity: h.similarity }));
  }

  /** Top-k artworks nearest the seed's stored description vector, the seed itself excluded. */
  similarDescriptions(artId: number, k: number): GemmaHit[] {
    if (this.stmtNeighbours) {
      const r = this.stmtNeighbours.get(artId) as { neighbour_ids: Buffer; similarities: Buffer } | undefined;
      if (!r) return [];
      const n = Math.min(k, r.neighbour_ids.length / 4);
      const hits: GemmaHit[] = [];
      for (let i = 0; i < n; i++) {
        hits.push({ artId: r.neighbour_ids.readInt32LE(i * 4), similarity: r.similarities.readFloatLE(i * 4) });
      }
      return hits;
    }
    const row = this.stmtStoredVector?.get(artId) as { embedding: Buffer } | undefined;
    if (!row) return [];
    return this.search("descriptions", row.embedding, k + 1).filter(h => h.artId !== artId).slice(0, k);
  }

  /** Nearest Iconclass notations (only those that tag Rijksmuseum artworks). */
  nearestNotations(query: Buffer, k: number): GemmaNotation[] {
    if (!this.stmtNotationKnn) return [];
    return (this.stmtNotationKnn.all(query, k) as { notation: string; label: string | null; distance: number }[])
      .map(r => ({ notation: r.notation, label: r.label ?? "", similarity: 1 - r.distance }));
  }
}
