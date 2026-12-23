import type { Database as DatabaseType, Statement } from "better-sqlite3";
import { logError, logInfo } from "../utils/log.js";
import type { TranscriptionDb } from "./TranscriptionDb.js";
import { TwoStageIndex, quantizeInt8 } from "./TwoStageIndex.js";
import type { VocabularyDb } from "./VocabularyDb.js";

export interface RankedSimilarity {
  rank: number;
  similarity: number;
}

export interface TopicHit {
  imageId: number;
  /** Catalogue text and transcription together, as one vector. */
  page?: RankedSimilarity;
  /** Best passage of the transcription. */
  passage?: RankedSimilarity & { passageId: number };
}

/** Reciprocal-rank-fusion constant, as in multimodal_search. */
export const RRF_K = 60;
/** Passages searched per image wanted, so that long pages with many hits don't crowd out the rest. */
const PASSAGES_PER_IMAGE = 3;

/**
 * Meaning-based search over the vectors that scripts/embed-transcriptions-modal.py adds to
 * transcriptions.db: one per image (catalogue text plus transcription) and one per passage.
 *
 * They live in that file, not in gemma.db, because passages are offsets into images.text and
 * both are keyed on image_id, which every rebuild of the database assigns afresh.
 */
export class TranscriptionVectors {
  private db: DatabaseType | null = null;
  private pages!: TwoStageIndex;
  private passages!: TwoStageIndex;
  private scale = 127;
  private stmtPassageIds!: Statement;
  private stmtPassage!: Statement;
  private artIdByImage: Int32Array | null = null;
  readonly buildId: string = "none";
  readonly pageCount: number = 0;

  constructor(transcriptionDb: TranscriptionDb | null) {
    const db = transcriptionDb?.rawDb;
    if (!db) return;
    try {
      const meta = new Map(
        (db.prepare("SELECT key, value FROM version_info").all() as { key: string; value: string }[]).map((r) => [r.key, r.value]),
      );
      if (!meta.has("vectors_built_at")) {
        logInfo("Transcription DB has no vectors — semantic_search_transcriptions disabled");
        return;
      }
      const layout = {
        chunkTable: "transcription_coarse_chunks", chunkIdsColumn: "ids",
        dims: Number(meta.get("coarse_dims")), bits: Number(meta.get("coarse_bits")),
      };
      this.pages = new TwoStageIndex(db, { ...layout, channel: "pages", vectorTable: "transcription_page_vectors", idColumn: "image_id" });
      this.passages = new TwoStageIndex(db, { ...layout, channel: "passages", vectorTable: "transcription_passage_vectors", idColumn: "passage_id" });
      this.stmtPassageIds = db.prepare(
        "SELECT passage_id FROM transcription_passages WHERE image_id IN (SELECT value FROM json_each(?))",
      ).pluck();
      this.stmtPassage = db.prepare(`
        SELECT p.image_id AS imageId, i.text, p.start_offset AS start, p.end_offset AS end
        FROM transcription_passages p JOIN images i ON i.image_id = p.image_id WHERE p.passage_id = ?
      `);
      this.scale = Number(meta.get("int8_scale"));
      this.buildId = meta.get("vectors_built_at")!;
      this.pageCount = Number(meta.get("page_vector_count"));
      this.db = db;
      logInfo(`Transcription vectors: ${this.pageCount} images, ${meta.get("passage_count")} passages`);
    } catch (err) {
      logError("Failed to read the transcription vectors", err);
    }
  }

  get available(): boolean { return this.db !== null; }

  /** Load the in-memory prefixes, one chunk per event-loop turn. */
  async loadCoarse(yieldTick: () => Promise<void>): Promise<void> {
    if (!this.db) return;
    await this.pages.load(yieldTick);
    await this.passages.load(yieldTick);
    logInfo(`Transcription coarse index loaded: ${((this.pages.byteLength + this.passages.byteLength) / 1e6).toFixed(1)} MB`);
  }

  /**
   * Images whose text is closest to the query, best first: the page ranking and the
   * best-passage ranking fused by reciprocal rank. `depth` limits each ranking.
   */
  search(query: Float32Array, depth: number, imageIds?: number[]): TopicHit[] {
    if (!this.db || imageIds?.length === 0) return [];
    const q = quantizeInt8(query, this.scale);
    const hits = new Map<number, TopicHit & { score: number }>();
    const entry = (imageId: number) => {
      let h = hits.get(imageId);
      if (!h) hits.set(imageId, h = { imageId, score: 0 });
      return h;
    };
    this.pages.search(q, depth, imageIds).forEach(({ id, similarity }, i) => {
      const h = entry(id);
      h.page = { rank: i + 1, similarity };
      h.score += 1 / (RRF_K + i + 1);
    });
    let rank = 0;
    const passageIds = imageIds && this.passageIds(imageIds);
    for (const { id, similarity } of this.passages.search(q, depth * PASSAGES_PER_IMAGE, passageIds)) {
      const h = entry(this.passage(id).imageId);
      if (h.passage) continue;
      h.passage = { rank: ++rank, similarity, passageId: id };
      h.score += 1 / (RRF_K + rank);
      if (rank === depth) break;
    }
    return [...hits.values()]
      .sort((a, b) => b.score - a.score || a.imageId - b.imageId)
      .map(({ imageId, page, passage }) => ({ imageId, page, passage }));
  }

  /** The image's passage closest to the query, for hits that only the page ranking found. */
  bestPassage(query: Float32Array, imageId: number): { passageId: number; similarity: number } | undefined {
    const [best] = this.passages.search(quantizeInt8(query, this.scale), 1, this.passageIds([imageId]));
    return best && { passageId: best.id, similarity: best.similarity };
  }

  passageText(passageId: number): string {
    const { text, start, end } = this.passage(passageId);
    return text.slice(start, end);
  }

  /** Current art_id per image_id (0: no vector, or not in the catalogue). Resolved once, on first use. */
  artIds(vocabDb: VocabularyDb): Int32Array {
    if (!this.artIdByImage) {
      const rows = this.db!.prepare(
        "SELECT image_id, object_number FROM images WHERE image_id IN (SELECT image_id FROM transcription_page_vectors)",
      ).all() as { image_id: number; object_number: string }[];
      const byObject = vocabDb.batchLookupArtIds(rows.map((r) => r.object_number));
      const ids = new Int32Array(rows.reduce((m, r) => Math.max(m, r.image_id), 0) + 1);
      for (const r of rows) ids[r.image_id] = byObject.get(r.object_number) ?? 0;
      this.artIdByImage = ids;
    }
    return this.artIdByImage;
  }

  private passageIds(imageIds: number[]): number[] {
    return this.stmtPassageIds.all(JSON.stringify(imageIds)) as number[];
  }

  private passage(passageId: number): { imageId: number; text: string; start: number; end: number } {
    return this.stmtPassage.get(passageId) as { imageId: number; text: string; start: number; end: number };
  }
}
