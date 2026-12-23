import Database, { type Database as DatabaseType } from "better-sqlite3";
import { resolveDbPath } from "../utils/db.js";
import { INDEX_VERSION, groupMatch, parseTranscriptQuery, queryMatch, type QueryGroup } from "../utils/transcriptText.js";
import { logError, logInfo } from "../utils/log.js";

export interface TranscriptionFilters {
  query?: string;
  /** "all": every word; "any": at least one. Undefined tries all, then any. */
  match?: "all" | "any";
  objectNumber?: string;
  /** OR-combined. */
  documentType?: string[];
  /** AND-combined. */
  contains?: string[];
}

export interface ImageRef {
  imageId: number;
  objectNumber: string;
}

export interface TranscriptionMatches {
  /** Best match first; catalogue order without a query. */
  images: ImageRef[];
  /** Matches before `narrow` was applied. */
  countBeforeNarrow: number;
  groups: QueryGroup[];
  matchMode?: "all" | "any";
}

export interface TranscribedImage {
  objectNumber: string;
  iiifId: string;
  /** null when the image was classified but not transcribed. */
  text: string | null;
  hasGaps: boolean;
  documentTypes: string[];
  contains: string[];
}

/**
 * Read-only wrapper around transcriptions.db (scripts/build-transcriptions-db.mjs).
 *
 * Images are keyed by object number, never by art_id: art_ids are renumbered by every
 * harvest, so a database keyed on them would have to be swapped with vocabulary.db.
 */
export class TranscriptionDb {
  private db: DatabaseType | null = null;
  private dbPath_: string | null = null;
  readonly documentTypes: string[] = [];
  readonly containsLabels: string[] = [];
  /** All images, with or without a transcription. */
  readonly imageCount: number = 0;
  readonly transcribedCount: number = 0;

  constructor() {
    const dbPath = resolveDbPath("TRANSCRIPTIONS_DB_PATH", "transcriptions.db");
    if (!dbPath) {
      logInfo("Transcription DB not found — search_transcriptions disabled");
      return;
    }
    try {
      const db = new Database(dbPath, { readonly: true });
      const meta = new Map(
        (db.prepare("SELECT key, value FROM version_info").all() as { key: string; value: string }[]).map((r) => [r.key, r.value]),
      );
      const indexVersion = Number(meta.get("index_version"));
      if (indexVersion !== INDEX_VERSION) {
        db.close();
        throw new Error(`index_version ${indexVersion}, this server needs ${INDEX_VERSION}: rebuild the database`);
      }
      this.documentTypes = db.prepare("SELECT DISTINCT document_type FROM image_document_types ORDER BY 1").pluck().all() as string[];
      this.containsLabels = db.prepare("SELECT DISTINCT label FROM image_contains ORDER BY 1").pluck().all() as string[];
      this.imageCount = Number(meta.get("image_count"));
      this.transcribedCount = Number(meta.get("transcribed_count"));
      this.db = db;
      this.dbPath_ = dbPath;
      logInfo(`Transcription DB loaded: ${dbPath} (${this.imageCount} images, ${this.transcribedCount} transcribed)`);
    } catch (err) {
      logError("Failed to open Transcription DB", err);
    }
  }

  get available(): boolean { return this.db !== null; }
  get dbPath(): string | null { return this.dbPath_; }
  get rawDb(): DatabaseType | null { return this.db; }

  /** `narrow` applies filters this database cannot; it runs before the fallback from all to any. */
  find(filters: TranscriptionFilters, narrow = (images: ImageRef[]) => images): TranscriptionMatches {
    const groups = filters.query ? parseTranscriptQuery(filters.query) : [];
    const run = (matchMode?: "all" | "any"): TranscriptionMatches => {
      const matched = this.select(filters, matchMode && queryMatch(groups, matchMode));
      return { images: narrow(matched), countBeforeNarrow: matched.length, groups, ...(matchMode && { matchMode }) };
    };
    if (groups.length === 0) return run();
    if (filters.match) return run(filters.match);
    const all = run("all");
    return all.images.length > 0 || groups.length === 1 ? all : run("any");
  }

  /** Number of transcriptions each query word occurs in, ignoring the filters. */
  countPerWord(groups: QueryGroup[]): { label: string; count: number }[] {
    const stmt = this.db!.prepare("SELECT COUNT(*) FROM transcriptions_fts WHERE transcriptions_fts MATCH ?").pluck();
    return groups.map((g) => ({ label: g.label, count: stmt.get(groupMatch(g)) as number }));
  }

  private select(filters: TranscriptionFilters, match?: string): ImageRef[] {
    const where: string[] = [];
    const params: string[] = [];
    if (match) {
      where.push("transcriptions_fts MATCH ?");
      params.push(match);
    }
    if (filters.objectNumber) {
      where.push("i.object_number = ?");
      params.push(filters.objectNumber);
    }
    if (filters.documentType?.length) {
      where.push("EXISTS (SELECT 1 FROM image_document_types t WHERE t.image_id = i.image_id AND t.document_type IN (SELECT value FROM json_each(?)))");
      params.push(JSON.stringify(filters.documentType));
    }
    for (const label of filters.contains ?? []) {
      where.push("EXISTS (SELECT 1 FROM image_contains c WHERE c.image_id = i.image_id AND c.label = ?)");
      params.push(label);
    }
    // CROSS JOIN fixes the order: full-text matches first, then their rows.
    // Without a query, the covering index keeps the scan off the pages that hold the texts.
    const from = match ? "transcriptions_fts CROSS JOIN images i ON i.image_id = transcriptions_fts.rowid" : "images i INDEXED BY idx_images_object";
    return this.db!.prepare(`
      SELECT i.image_id AS imageId, i.object_number AS objectNumber FROM ${from}
      ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
      ORDER BY ${match ? "bm25(transcriptions_fts), " : ""}i.image_id
    `).all(...params) as ImageRef[];
  }

  getImage(imageId: number): TranscribedImage {
    const row = this.db!.prepare(
      "SELECT object_number, iiif_id, text, has_gaps FROM images WHERE image_id = ?",
    ).get(imageId) as { object_number: string; iiif_id: string; text: string | null; has_gaps: number };
    return {
      objectNumber: row.object_number,
      iiifId: row.iiif_id,
      text: row.text,
      hasGaps: row.has_gaps === 1,
      documentTypes: this.db!.prepare(
        "SELECT document_type FROM image_document_types WHERE image_id = ? ORDER BY rank",
      ).pluck().all(imageId) as string[],
      contains: this.db!.prepare(
        "SELECT label FROM image_contains WHERE image_id = ? ORDER BY label",
      ).pluck().all(imageId) as string[],
    };
  }
}
