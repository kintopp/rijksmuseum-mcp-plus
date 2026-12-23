/**
 * Build a small transcriptions.db over the works in the fixture vocabulary DB, by
 * running the real builder (scripts/build-transcriptions-db.mjs). Needs ./dist.
 * `filename` must be unique per test: the runner runs tests in parallel.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DIR = path.dirname(fileURLToPath(import.meta.url));
const GENERATED_DIR = path.join(DIR, "fixtures", ".generated");
export const BUILDER = path.join(DIR, "..", "build-transcriptions-db.mjs");

const TEXTS = [
  { iiif_id: "iiif-fx-1", model: "ocr-test", image_width: 1568, text_removed_in_body: false,
    text: "Oprechte Haerlemſe\nSaturdaegſe Courant.\nDe Oorlogh is ge-\nweeſt in ’s Graven-hage, en den Koningh vertrock &amp; quam niet weder." },
  { iiif_id: "iiif-fx-3", model: "ocr-test", image_width: 3000, text_removed_in_body: true,
    text: "PROCLAMATIE.\n<table><tr><td>Koning</td><td colspan=\"2\">$ 3^{de} $</td></tr></table>\nDe Koning der Nederlanden, aan de ingezetenen van Haarlem." },
  { iiif_id: "iiif-fx-6", model: "ocr-test", image_width: 1568, text: "明治九年 SOCIÉTÉ des Littérateurs" },
  { iiif_id: "iiif-fx-9", model: "ocr-test", image_width: 1568, text: "Text of a work in copyright" },
];
const LABELS = [
  "iiif_id,object_number,kind,document_type,document_type_2,contains",
  "iiif-fx-1,FX-1,printed document,newspaper,,printed text; ornament",
  "iiif-fx-3,FX-3,printed_document,official_notice,report_or_pamphlet,printed text; table",
  "iiif-fx-6,FX-6,printed document,cover,,printed text; photograph; caption or lettering",
  "iiif-fx-7,FX-7,picture with text,map or plan,,map; caption or lettering",
  "iiif-fx-9,FX-9,printed document,book page,,printed text",
];
const WORKS = [
  "iiif_id,object_number,title,rights",
  'iiif-fx-1,FX-1,"A title, with ""quotes""\nand a line break",open',
  "iiif-fx-3,FX-3,Proclamation,open",
  "iiif-fx-6,FX-6,Cover,open",
  "iiif-fx-7,FX-7,Map,open",
  "iiif-fx-9,FX-9,In copyright,restricted",
];

export function buildTranscriptionsFixture(filename) {
  fs.mkdirSync(GENERATED_DIR, { recursive: true });
  const out = path.join(GENERATED_DIR, filename);
  const input = (suffix, content) => {
    const file = `${out}.${suffix}`;
    fs.writeFileSync(file, content);
    return file;
  };
  execFileSync(process.execPath, [
    BUILDER,
    "--texts", input("texts.jsonl", TEXTS.map((t) => JSON.stringify(t)).join("\n")),
    "--labels", input("labels.csv", LABELS.join("\n")),
    "--works", input("works.csv", WORKS.join("\n")),
    "--out", out,
  ], { stdio: ["ignore", "ignore", "inherit"] });
  return out;
}
