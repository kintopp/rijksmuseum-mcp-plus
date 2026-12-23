import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { VocabularyDb, formatDateRange, pluralize } from "../../api/VocabularyDb.js";
import { TranscriptionDb, type TranscribedImage, type TranscriptionFilters } from "../../api/TranscriptionDb.js";
import { transcriptExcerpts } from "../../utils/transcriptText.js";
import {
  ANN_READ_CLOSED,
  TOOL_LIMITS,
  errorResponse,
  optMinStr,
  stringOrArray,
  stripNull,
  resolvePrefilter,
  type InferOutput,
  structuredResponse,
  withOutputSchema,
  formatSearchLine,
  createLogger,
} from "../helpers.js";
import { TranscriptionSearchOutput } from "../outputSchemas.js";

/** Characters of full transcription in one response. It is sent twice (text and structured). */
const FULL_TEXT_BUDGET = 40_000;

/** Labels as the database stores them: lower case, spaces for underscores. */
export const toLabels = (v?: string | string[]): string[] | undefined =>
  v === undefined ? undefined : [v].flat().map((s) => s.toLowerCase().replace(/_/g, " "));

export function unknownLabelWarnings(param: string, given: string[] | undefined, known: string[]): string[] {
  const unknown = (given ?? []).filter((v) => !known.includes(v));
  return unknown.length ? [`${param}: no image is labelled ${unknown.map((v) => `'${v}'`).join(" or ")}. Labels in use: ${known.join(", ")}.`] : [];
}

/** The fields that open each result of both transcription searches, in the order of `images`. */
export function catalogueFields(vocabDb: VocabularyDb, images: TranscribedImage[]) {
  const artIds = vocabDb.batchLookupArtIds(images.map((i) => i.objectNumber));
  const metaMap = vocabDb.batchLookupByArtId([...artIds.values()]);
  return images.map(({ objectNumber, documentTypes, contains }) => {
    const meta = metaMap.get(artIds.get(objectNumber) ?? -1);
    const date = meta && formatDateRange(meta.dateEarliest, meta.dateLatest);
    return {
      objectNumber,
      title: meta?.title ?? "(not in this server's catalogue snapshot)",
      creator: meta?.creator ?? "",
      ...(date && { date }),
      url: `https://www.rijksmuseum.nl/en/collection/${objectNumber}`,
      documentTypes,
      contains,
    };
  });
}

export function registerTranscriptionsTools(
  server: McpServer,
  transcriptionDb: TranscriptionDb | null,
  vocabDb: VocabularyDb | null,
  withLogging: ReturnType<typeof createLogger>,
): void {
  // Transcriptions carry only object numbers; the vocab DB supplies titles, makers and dates.
  if (!transcriptionDb?.available || !vocabDb?.available) return;

  server.registerTool(
    "search_transcriptions",
    {
      title: "Search Transcriptions (Machine-Read Text in Images)",
      annotations: ANN_READ_CLOSED,
      description:
        "Full-text search in the text printed on documents, read by machine (OCR). " +
        "Covers what newspapers, pamphlets, title pages, songs, proclamations, programmes, book pages and similar say, " +
        "in the original language (mostly Dutch) and spelling.\n\n" +
        "Coverage is partial: only part of the collection's printed documents has been transcribed, one image per work, so a book " +
        "is represented by the page or cover in its photograph. No match does not mean that no document mentions the subject.\n\n" +
        "Nobody has proofread these texts. Blackletter type, small or faint print and tables are often misread, " +
        "and hasGaps marks a transcription with a missing passage. Before quoting a passage or resting a claim on it, " +
        "check it against the image with inspect_artwork_image, and tell the user that it is a machine reading.\n\n" +
        "Best for names, places and distinctive words. Matching is by word, not meaning: search in the language of the document, and give " +
        "historical spellings as alternatives ('haarlem|haerlem', 'oorlog|oorlogh', 'courant*'). Case, diacritics and the long s (ſ) are ignored, " +
        "and words broken over two lines are joined. Without `match`, pages with every word are returned; if there are none, " +
        "pages with any of them, and matchMode says which.\n\n" +
        "Also finds images by documentType or by what they contain (a map, a photograph, handwriting), with or without a query. " +
        "Pass objectNumber alone to read the full transcription of one work, or with a query to find passages in it.\n\n" +
        "Not for signatures, collector's marks or text that cataloguers entered — use search_inscriptions. " +
        "Not for titles, descriptions or subjects — use search_artwork.",
      inputSchema: z.object({
        query: optMinStr().describe(
          "Words to find in the transcription. \"two words\" in double quotes is a phrase, stem* matches word beginnings, and a|b matches either spelling."),
        match: z.preprocess(stripNull, z.enum(["all", "any"]).optional())
          .describe("all: every word must occur. any: at least one, pages with more and rarer words first. Omit to try all, then any."),
        documentType: stringOrArray().describe(
          "Kind of document (OR-combined; matches the most likely or second most likely type). Values include: title page, book page, cover, newspaper, " +
          "official notice, song or poem, advertisement, event programme, invitation or card, form or certificate, calendar or timetable, " +
          "list or index, sheet music, letter or envelope, menu, map or plan, report or pamphlet, picture page, manuscript."),
        contains: stringOrArray().describe(
          "What the image shows (AND-combined). Values: printed text, caption or lettering, handwriting, photograph, illustration, map, diagram, music, table, ornament."),
        objectNumber: optMinStr().describe("Only this work. Without a query, returns its full transcription in `text`; with one, up to 10 excerpts."),
        creationDate: optMinStr().describe("Date of the work: exact year ('1672') or wildcard ('16*', '167*')."),
        creator: stringOrArray().describe("Maker of the work, including printers and publishers where catalogued."),
        type: stringOrArray().describe("Object type in the catalogue, often labelled in Dutch only (e.g. 'krant', 'brochure', 'proclamatie'). Prefer documentType for the kind of document."),
        subject: stringOrArray().describe("Catalogued subject of the work."),
        maxResults: z.preprocess(stripNull,
          z.number().int().min(1).max(TOOL_LIMITS.search_transcriptions.max).default(TOOL_LIMITS.search_transcriptions.default).optional(),
        ).describe(`Maximum images to return (1–${TOOL_LIMITS.search_transcriptions.max}, default ${TOOL_LIMITS.search_transcriptions.default}).`),
        offset: z.preprocess(stripNull, z.number().int().min(0).default(0).optional())
          .describe("Skip this many images (pagination)."),
      }).strict(),
      ...withOutputSchema(TranscriptionSearchOutput),
    },
    withLogging("search_transcriptions", async (args) => {
      const filters: TranscriptionFilters = {
        query: args.query,
        match: args.match,
        objectNumber: args.objectNumber,
        documentType: toLabels(args.documentType),
        contains: toLabels(args.contains),
      };
      const catalogueFilters = { creationDate: args.creationDate, creator: args.creator, type: args.type, subject: args.subject };
      if (![filters.query, filters.objectNumber, filters.documentType, filters.contains, ...Object.values(catalogueFilters)].some(Boolean)) {
        return errorResponse("search_transcriptions needs a query or at least one filter (documentType, contains, objectNumber, creationDate, creator, type or subject).");
      }

      const warnings = [
        ...unknownLabelWarnings("documentType", filters.documentType, transcriptionDb.documentTypes),
        ...unknownLabelWarnings("contains", filters.contains, transcriptionDb.containsLabels),
      ];

      const { candidates, warning } = resolvePrefilter(vocabDb, catalogueFilters);
      if (warning) warnings.push(warning);
      const allowed = candidates && new Set(candidates);
      const found = transcriptionDb.find(filters, allowed && ((matched) => {
        const artIds = vocabDb.batchLookupArtIds(matched.map((i) => i.objectNumber));
        return matched.filter((i) => {
          const artId = artIds.get(i.objectNumber);
          return artId !== undefined && allowed.has(artId);
        });
      }));
      if (args.query && found.groups.length === 0) {
        return errorResponse("The query has no letters or digits to search for.");
      }
      const { images, countBeforeNarrow } = found;

      if (images.length === 0 && countBeforeNarrow > 0) {
        warnings.push(`${pluralize(countBeforeNarrow, "image")} matched before the catalogue filters (creationDate, creator, type, subject), which leave none. Loosen one of them; for the kind of document use documentType.`);
      }

      if (images.length > 0 && found.matchMode === "any" && !args.match) {
        const filtered = allowed || filters.objectNumber || filters.documentType || filters.contains;
        warnings.push(`No transcription ${filtered ? "that passes the filters " : ""}has all of these words, so these have at least one of them, best match first.`);
      }
      if (args.objectNumber && countBeforeNarrow === 0 && transcriptionDb.find({ objectNumber: args.objectNumber }).images.length === 0) {
        warnings.push(`${args.objectNumber} is not in the transcription database. Read its image with inspect_artwork_image instead.`);
      } else if (countBeforeNarrow === 0 && found.groups.length > 1) {
        const perWord = transcriptionDb.countPerWord(found.groups);
        const counts = perWord.map((w) => `${w.label}: ${w.count}`).join(", ");
        const active = perWord.some((w) => w.count > 0)
          ? (["objectNumber", "documentType", "contains"] as const).filter((k) => filters[k])
          : [];
        warnings.push(
          `Transcriptions with each word, ignoring filters: ${counts}. ` +
          (active.length ? `The search was limited by ${active.join(", ")}: loosen ${active.length > 1 ? "them" : "that"}, or try ` : "Try ") +
          `other spellings (a|b)${args.match === "all" ? ", a shorter stem (stem*) or match: 'any'" : " or a shorter stem (stem*)"}.`,
        );
      } else if (countBeforeNarrow === 0 && args.objectNumber && !args.query) {
        warnings.push(`${args.objectNumber} is in the transcription database, but the documentType or contains filter excludes it. Drop them to see its labels.`);
      }

      const offset = args.offset ?? 0;
      const page = images.slice(offset, offset + (args.maxResults ?? TOOL_LIMITS.search_transcriptions.default))
        .map((i) => transcriptionDb.getImage(i.imageId));
      const catalogue = catalogueFields(vocabDb, page);

      // 50 images with 3 excerpts each would come close to the host's limit on result size.
      const excerptsPerImage = args.objectNumber ? 10 : page.length > 20 ? 1 : 3;
      let textBudget = FULL_TEXT_BUDGET;
      const results = page.map((image, i) => {
        const fullText = image.text ?? "";
        const text = args.objectNumber && !args.query ? fullText.slice(0, textBudget) : undefined;
        textBudget -= text?.length ?? 0;
        return {
          ...catalogue[i],
          ...(found.groups.length > 0 && { excerpts: transcriptExcerpts(fullText, found.groups, excerptsPerImage) }),
          transcribed: image.text !== null,
          textLength: fullText.length,
          hasGaps: image.hasGaps,
          ...(text !== undefined && { text }),
          ...(text !== undefined && text.length < fullText.length && { textTruncated: true }),
        };
      });

      const data: InferOutput<typeof TranscriptionSearchOutput> = {
        totalResults: images.length,
        ...(found.matchMode && { matchMode: found.matchMode }),
        transcribedImages: transcriptionDb.transcribedCount,
        allImages: transcriptionDb.imageCount,
        results,
        ...(warnings.length > 0 && { warnings }),
      };

      // Labels and catalogue filters also match images that were classified but not transcribed.
      const transcribed = `${transcriptionDb.transcribedCount.toLocaleString()} transcribed so far`;
      const matching = args.query
        ? `matching ${args.query}, of ${transcribed}`
        : `matching the filters, of ${transcriptionDb.imageCount.toLocaleString()} in the transcription database (${transcribed})`;
      const lines = [
        `${pluralize(images.length, "image")} ${matching}. Machine readings, not proofread.`,
      ];
      results.forEach((r, i) => {
        lines.push("", formatSearchLine(r, offset + i));
        const notes = [
          r.documentTypes.join(" / "),
          r.contains.length ? `contains ${r.contains.join(", ")}` : "",
          r.transcribed ? `${r.textLength.toLocaleString()} characters` : "not transcribed",
          r.hasGaps ? "has gaps" : "",
        ];
        lines.push(`   ${notes.filter(Boolean).join("; ")}`);
        for (const e of r.excerpts ?? []) lines.push(`   • ${e}`);
        if (r.text !== undefined) lines.push("", r.text + (r.textTruncated ? "\n[cut off here; use a query with this objectNumber to find later passages]" : ""));
      });
      if (offset + results.length < images.length) lines.push("", `More: offset ${offset + results.length}.`);
      return structuredResponse(data, lines.join("\n"));
    }),
  );
}
