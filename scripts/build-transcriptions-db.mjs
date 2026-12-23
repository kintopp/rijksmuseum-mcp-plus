#!/usr/bin/env node
/**
 * build-transcriptions-db.mjs — build transcriptions.db, the database behind
 * search_transcriptions, from the transcription pipeline's output.
 *
 *   node scripts/build-transcriptions-db.mjs --texts transcriptions.jsonl \
 *     [--labels labels.csv] [--works works.csv] [--include-restricted] --out data/transcriptions.db
 *
 * --texts   JSONL, one image per line. Needs iiif_id and text. Used when present:
 *           object_number, model, image_width, transcribed_at, text_removed_in_body
 *           (or removed_blocks), and the label fields below. Anything else is ignored.
 * --labels  CSV with iiif_id and any of object_number, kind, document_type,
 *           document_type_2 (second most likely type), contains ("a; b; c"). An image
 *           listed here without a transcription is kept, so it can be found by its labels.
 * --works   CSV with iiif_id, object_number and rights (printed-document-candidates.csv).
 *           Fills in missing object numbers. Images whose rights are not "open", or
 *           that have no rights here, are left out unless --include-restricted is given.
 *
 * Values in --texts win over --labels, and --labels over --works. An image without an
 * object number is an error: it could not be linked to the catalogue.
 *
 * Requires: npm run build (the folding rules come from dist/).
 */
import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { parseArgs } from "node:util";
import { INDEX_VERSION, cleanTranscription, indexText } from "../dist/utils/transcriptText.js";

const { values: opts } = parseArgs({
  options: {
    texts: { type: "string" },
    labels: { type: "string" },
    works: { type: "string" },
    out: { type: "string" },
    "include-restricted": { type: "boolean", default: false },
  },
});
if (!opts.texts || !opts.out) {
  console.error("Usage: build-transcriptions-db.mjs --texts FILE.jsonl [--labels FILE.csv] [--works FILE.csv] [--include-restricted] --out FILE.db");
  process.exit(2);
}

/** RFC 4180 CSV to objects; titles in the inputs contain commas, quotes and line breaks. */
function readCsv(file) {
  const text = fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "");
  const rows = [];
  let row = [], field = "", quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c !== '"') field += c;
      else if (text[i + 1] === '"') { field += '"'; i++; }
      else quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === ",") { row.push(field); field = ""; }
    else if (c === "\n") { row.push(field.replace(/\r$/, "")); rows.push(row); row = []; field = ""; }
    else field += c;
  }
  if (field || row.length) { row.push(field); rows.push(row); }
  const [header, ...body] = rows;
  return body.map((r) => Object.fromEntries(header.map((h, i) => [h, r[i] ?? ""])));
}

/** First row per image. iiif_ids are case-sensitive. */
function byImage(file) {
  const map = new Map();
  for (const r of file ? readCsv(file) : []) if (!map.has(r.iiif_id)) map.set(r.iiif_id, r);
  return map;
}

const label = (s) => String(s).replace(/_/g, " ").trim().toLowerCase();
const labelList = (v) => [...new Set((Array.isArray(v) ? v : String(v ?? "").split(";")).map(label).filter(Boolean))];

const labels = byImage(opts.labels);
const works = byImage(opts.works);

const texts = new Map();
let lineNo = 0;
for await (const line of readline.createInterface({ input: fs.createReadStream(opts.texts), crlfDelay: Infinity })) {
  lineNo++;
  if (!line.trim()) continue;
  const r = JSON.parse(line);
  if (!r.iiif_id || typeof r.text !== "string") throw new Error(`${opts.texts}:${lineNo}: needs iiif_id and text`);
  if (texts.has(r.iiif_id)) throw new Error(`${opts.texts}:${lineNo}: second transcription of ${r.iiif_id}`);
  texts.set(r.iiif_id, r);
}

const images = [];
const missing = [];
let restricted = 0, unknownRights = 0;
for (const iiifId of new Set([...texts.keys(), ...labels.keys()])) {
  const t = texts.get(iiifId);
  const l = labels.get(iiifId);
  const w = works.get(iiifId);
  if (opts.works && w?.rights !== "open" && !opts["include-restricted"]) {
    if (w?.rights) restricted++; else unknownRights++;
    continue;
  }
  const pick = (key) => t?.[key] || l?.[key] || null;
  const objectNumber = pick("object_number") ?? w?.object_number;
  if (!objectNumber) { missing.push(iiifId); continue; }
  images.push({
    objectNumber,
    iiifId,
    kind: pick("kind") && label(pick("kind")),
    model: t?.model ?? null,
    imageWidth: t?.image_width ?? null,
    transcribedAt: t?.transcribed_at ?? null,
    hasGaps: (t?.text_removed_in_body ?? (t?.removed_blocks ?? 0) > 0) ? 1 : 0,
    text: t ? cleanTranscription(t.text) : null,
    documentTypes: [...new Set([pick("document_type"), pick("document_type_2")].filter(Boolean).map(label))],
    contains: labelList(pick("contains")),
  });
}
if (missing.length) {
  console.error(`${missing.length} image(s) have no object number, e.g. ${missing.slice(0, 5).join(", ")}. Pass --labels or --works with an object_number column.`);
  process.exit(1);
}
if (images.length === 0) {
  console.error("Nothing to import.");
  process.exit(1);
}
// image_id order is what a search without words returns, so make it reproducible.
images.sort((a, b) => (a.objectNumber < b.objectNumber ? -1 : a.objectNumber > b.objectNumber ? 1 : a.iiifId < b.iiifId ? -1 : 1));

fs.mkdirSync(path.dirname(path.resolve(opts.out)), { recursive: true });
const tmp = `${opts.out}.building`;
fs.rmSync(tmp, { force: true });
const db = new Database(tmp);
db.pragma("journal_mode = OFF");
db.exec(`
  CREATE TABLE version_info (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE images (
    image_id       INTEGER PRIMARY KEY,
    object_number  TEXT NOT NULL,         -- joins vocabulary.db artworks.object_number
    iiif_id        TEXT NOT NULL UNIQUE,  -- case-sensitive
    kind           TEXT,
    model          TEXT,                  -- transcription model and version
    image_width    INTEGER,               -- width in pixels of the image that was read
    transcribed_at TEXT,
    has_gaps       INTEGER NOT NULL,      -- 1: text the model invented was removed, leaving a gap
    text           TEXT                   -- NULL: classified but not transcribed
  );
  CREATE INDEX idx_images_object ON images(object_number);
  CREATE TABLE image_document_types (
    image_id      INTEGER NOT NULL REFERENCES images(image_id),
    rank          INTEGER NOT NULL,       -- 1: most likely type, 2: second
    document_type TEXT NOT NULL,
    PRIMARY KEY (image_id, rank)
  ) WITHOUT ROWID;
  CREATE TABLE image_contains (
    image_id INTEGER NOT NULL REFERENCES images(image_id),
    label    TEXT NOT NULL,
    PRIMARY KEY (image_id, label)
  ) WITHOUT ROWID;
  -- Contentless: rowid = image_id, words folded by src/utils/transcriptText.ts.
  CREATE VIRTUAL TABLE transcriptions_fts USING fts5(text, content='', tokenize='unicode61');
`);
const insImage = db.prepare("INSERT INTO images VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)");
const insType = db.prepare("INSERT INTO image_document_types VALUES (?, ?, ?)");
const insContains = db.prepare("INSERT INTO image_contains VALUES (?, ?)");
const insFts = db.prepare("INSERT INTO transcriptions_fts(rowid, text) VALUES (?, ?)");
const insInfo = db.prepare("INSERT INTO version_info VALUES (?, ?)");
const transcribed = images.filter((i) => i.text !== null).length;
db.transaction(() => {
  images.forEach((im, n) => {
    const id = n + 1;
    insImage.run(id, im.objectNumber, im.iiifId, im.kind, im.model, im.imageWidth, im.transcribedAt, im.hasGaps, im.text);
    im.documentTypes.forEach((t, r) => insType.run(id, r + 1, t));
    im.contains.forEach((c) => insContains.run(id, c));
    if (im.text) insFts.run(id, indexText(im.text));
  });
  insInfo.run("built_at", new Date().toISOString());
  insInfo.run("index_version", String(INDEX_VERSION));
  insInfo.run("image_count", String(images.length));
  insInfo.run("transcribed_count", String(transcribed));
})();
db.exec("INSERT INTO transcriptions_fts(transcriptions_fts) VALUES ('optimize')");
db.exec("VACUUM");
const check = db.pragma("integrity_check", { simple: true });
db.close();
if (check !== "ok") throw new Error(`integrity_check: ${check}`);
fs.renameSync(tmp, opts.out);

const gaps = images.filter((i) => i.hasGaps).length;
console.log(`${opts.out}: ${images.length} images, ${transcribed} transcribed (${gaps} with gaps), ${(fs.statSync(opts.out).size / 1e6).toFixed(1)} MB`);
if (restricted) console.log(`Left out ${restricted} image(s) whose rights are not open.`);
if (unknownRights) console.log(`Left out ${unknownRights} image(s) without rights in ${opts.works}.`);
