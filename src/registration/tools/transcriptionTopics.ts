import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { VocabularyDb, formatDateRange, pluralize } from "../../api/VocabularyDb.js";
import { GemmaDb } from "../../api/GemmaDb.js";
import { GemmaModel } from "../../api/GemmaModel.js";
import type { TranscriptionDb } from "../../api/TranscriptionDb.js";
import { RRF_K, TranscriptionVectors, type RankedSimilarity, type TopicHit } from "../../api/TranscriptionVectors.js";
import { UsageStats } from "../../utils/UsageStats.js";
import { getOrComputeWithInflight } from "../../utils/inflightCache.js";
import {
  ANN_READ_CLOSED,
  TOOL_LIMITS,
  optMinStr,
  stringOrArray,
  stripNull,
  resolvePrefilter,
  type InferOutput,
  structuredResponse,
  withOutputSchema,
  formatSearchLine,
  canonicalInputKey,
  createLogger,
} from "../helpers.js";
import { TranscriptionTopicSearchOutput } from "../outputSchemas.js";
import { unknownLabelWarnings } from "./transcriptions.js";
import { transcriptionTopicCache, transcriptionTopicInflight } from "../state.js";

/** Images taken from each of the page and passage rankings. Fixed so that every page is cut from the same list. */
const DEPTH = 250;
/** With `depicts`, images taken from each side before both similarities are computed for all of them. */
const POOL_DEPTH = 500;
/** Above this many results, passages are shortened to keep the response within the host's limit. */
const FULL_PASSAGE_RESULTS = 15;
const SHORT_PASSAGE_CHARS = 300;

type Output = InferOutput<typeof TranscriptionTopicSearchOutput>;
type Hit = TopicHit & { image?: RankedSimilarity };

export function registerTranscriptionTopicTools(
  server: McpServer,
  transcriptionDb: TranscriptionDb | null,
  vectors: TranscriptionVectors | null,
  gemmaDb: GemmaDb | null,
  gemmaModel: GemmaModel | null,
  vocabDb: VocabularyDb | null,
  withLogging: ReturnType<typeof createLogger>,
  stats?: UsageStats,
): void {
  if (!transcriptionDb?.available || !vectors?.available || !gemmaDb?.available || !gemmaModel?.available || !vocabDb?.available) return;

  server.registerTool(
    "semantic_search_transcriptions",
    {
      title: "Semantic Search in Transcriptions (Machine-Read Text in Images)",
      annotations: ANN_READ_CLOSED,
      description:
        "Find printed documents by what their text is about, by embedding similarity. " +
        "Ranks machine-read (OCR) transcriptions of newspapers, pamphlets, title pages, songs, proclamations, programmes, " +
        "book pages and similar, and returns the passage closest to the query. " +
        "Ask in modern English, Dutch or another language: old spelling and other wording in the document are matched by meaning.\n\n" +
        "Best for topics and events ('failed Spanish siege of a town', 'price list of surveying instruments') and for details deep in a long page. " +
        "Weak on personal names, places and exact wording — use search_transcriptions for those.\n\n" +
        "Titles and catalogue descriptions count in the ranking too, so to combine text and picture, first name both in `query` " +
        "('New Year wishes, women sweeping the street'). Add `depicts` to compare with the picture itself, for things the catalogue may not mention. " +
        "Leave it out when only the text matters: it pushes plain text pages down.\n\n" +
        "Always returns the nearest documents, even when none is about the topic, so read the passage before calling a result relevant. " +
        "Similarities only compare results of one query. " +
        "Coverage is partial: only part of the collection's printed documents has been transcribed, one image per work.\n\n" +
        "Nobody has proofread these texts. Blackletter type, small or faint print and tables are often misread. " +
        "Before quoting a passage or resting a claim on it, check it against the image with inspect_artwork_image, " +
        "and tell the user that it is a machine reading. For the full transcription, pass the objectNumber to search_transcriptions.\n\n" +
        "Not for what artworks show or what the catalogue says about them — use multimodal_search or semantic_search.",
      inputSchema: z.object({
        query: z.string().trim().min(1).describe("What the text is about, as a phrase or question (e.g. 'skeleton above a church door')."),
        depicts: optMinStr().describe("Only when the picture matters too: what the same image shows. Results are ranked on text and picture equally."),
        documentType: stringOrArray().describe(
          "Pre-filter by kind of document (OR-combined): newspaper, title page, book page, official notice, song or poem, advertisement, " +
          "event programme, report or pamphlet and others; see search_transcriptions."),
        contains: stringOrArray().describe(
          "Pre-filter by what the image shows (AND-combined): printed text, caption or lettering, handwriting, photograph, illustration, map, diagram, music, table, ornament."),
        creationDate: optMinStr().describe("Pre-filter by date of the work: exact year ('1672') or wildcard ('16*', '167*')."),
        creator: stringOrArray().describe("Pre-filter by maker, including printers and publishers where catalogued."),
        type: stringOrArray().describe("Pre-filter by catalogue object type, often labelled in Dutch only. Prefer documentType."),
        subject: stringOrArray().describe("Pre-filter by catalogued subject."),
        maxResults: z.preprocess(stripNull,
          z.number().int().min(1).max(TOOL_LIMITS.semantic_search_transcriptions.max).default(TOOL_LIMITS.semantic_search_transcriptions.default).optional(),
        ).describe(`Maximum images to return (1–${TOOL_LIMITS.semantic_search_transcriptions.max}, default ${TOOL_LIMITS.semantic_search_transcriptions.default}).`),
        offset: z.preprocess(stripNull, z.number().int().min(0).default(0).optional())
          .describe(`Skip this many images (pagination). The ranking is limited to the nearest few hundred images, or more with depicts.`),
      }).strict(),
      ...withOutputSchema(TranscriptionTopicSearchOutput),
    },
    withLogging("semantic_search_transcriptions", async (args) => {
      const cacheKey = `${vectors.buildId}|${gemmaDb.buildId}|${canonicalInputKey(args)}`;
      return getOrComputeWithInflight(transcriptionTopicCache, transcriptionTopicInflight, cacheKey, async () => {
        const maxResults = args.maxResults ?? TOOL_LIMITS.semantic_search_transcriptions.default;
        const offset = args.offset ?? 0;
        const warnings: string[] = [];

        const respond = (results: Output["results"]) => {
          const data: Output = {
            query: args.query,
            ...(args.depicts && { depicts: args.depicts }),
            searchedImages: vectors.pageCount,
            returnedCount: results.length,
            results,
            ...(warnings.length > 0 && { warnings }),
          };
          const lines = [
            `${results.length} transcriptions closest to "${args.query}"${args.depicts ? `, showing "${args.depicts}"` : ""}, ` +
            `of ${vectors.pageCount.toLocaleString()} searchable by meaning. Machine readings, not proofread.`,
          ];
          for (const r of results) {
            const sims = [
              r.passage && `passage ${r.passage.similarity.toFixed(2)}`,
              r.imageSimilarity !== undefined && `image ${r.imageSimilarity.toFixed(2)}`,
            ].filter(Boolean).join(" · ");
            const notes = [r.documentTypes.join(" / "), r.hasGaps ? "has gaps" : ""].filter(Boolean).join("; ");
            lines.push("", `${formatSearchLine(r, r.rank - 1)}${sims && `  [${sims}]`}`);
            if (notes) lines.push(`   ${notes}`);
            if (r.passage) lines.push(`   • ${r.passage.text}`);
          }
          return structuredResponse(data, lines.join("\n"));
        };

        // ── Filters → image_ids ──
        const documentType = toLabels(args.documentType);
        const contains = toLabels(args.contains);
        warnings.push(
          ...unknownLabelWarnings("documentType", documentType, transcriptionDb.documentTypes),
          ...unknownLabelWarnings("contains", contains, transcriptionDb.containsLabels),
        );
        const catalogue = resolvePrefilter(vocabDb, {
          creationDate: args.creationDate, creator: args.creator, type: args.type, subject: args.subject,
        });
        if (catalogue.warning) warnings.push(catalogue.warning);
        let imageIds: number[] | undefined;
        if (documentType || contains) {
          imageIds = transcriptionDb.find({ documentType, contains }).images.map((i) => i.imageId);
        }
        if (catalogue.candidates) {
          const allowed = new Set(catalogue.candidates);
          const artIds = vectors.artIds(vocabDb);
          imageIds = (imageIds ?? Array.from(artIds.keys())).filter((id) => allowed.has(artIds[id]));
        }
        const noMatch = "No transcribed image matches the filters. Loosen or drop one of them.";
        if (imageIds?.length === 0) {
          warnings.push(noMatch);
          return respond([]);
        }

        // ── Ranking ──
        const tEmbed = performance.now();
        const textQuery = await gemmaModel.embed(args.query);
        const imageQuery = args.depicts ? gemmaDb.quantize(await gemmaModel.embed(args.depicts)) : undefined;
        stats?.recordPhase("semantic_search_transcriptions", "embed", performance.now() - tEmbed);

        const tScan = performance.now();
        const hits: Hit[] = imageQuery
          ? rankTextAndImage(vectors, gemmaDb, vocabDb, textQuery, imageQuery, imageIds)
          : vectors.search(textQuery, DEPTH, imageIds);
        if (hits.length === 0) warnings.push(noMatch);
        else if (offset >= hits.length) warnings.push(`offset ${offset} is past the end of this ranking, which holds ${pluralize(hits.length, "image")}.`);
        const page = hits.slice(offset, offset + maxResults);
        const chars = page.length > FULL_PASSAGE_RESULTS ? SHORT_PASSAGE_CHARS : Infinity;
        const passages = page.map((h) => {
          const best = h.passage ?? vectors.bestPassage(textQuery, h.imageId);
          if (!best) return undefined;
          const text = vectors.passageText(best.passageId).replace(/\s+/g, " ").trim();
          return { text: text.length > chars ? `${text.slice(0, chars)} …` : text, similarity: round(best.similarity) };
        });
        stats?.recordPhase("semantic_search_transcriptions", "scan", performance.now() - tScan);

        const images = page.map((h) => transcriptionDb.getImage(h.imageId));
        const artIds = vocabDb.batchLookupArtIds(images.map((i) => i.objectNumber));
        const metaMap = vocabDb.batchLookupByArtId([...artIds.values()]);
        return respond(page.map((h, i) => {
          const image = images[i];
          const meta = metaMap.get(artIds.get(image.objectNumber) ?? -1);
          const date = meta && formatDateRange(meta.dateEarliest, meta.dateLatest);
          return {
            rank: offset + i + 1,
            objectNumber: image.objectNumber,
            title: meta?.title ?? "(not in this server's catalogue snapshot)",
            creator: meta?.creator ?? "",
            ...(date && { date }),
            url: `https://www.rijksmuseum.nl/en/collection/${image.objectNumber}`,
            documentTypes: image.documentTypes,
            contains: image.contains,
            hasGaps: image.hasGaps,
            ...(passages[i] && { passage: passages[i] }),
            ...(h.image && { imageSimilarity: round(h.image.similarity) }),
          };
        }));
      });
    }),
  );
}

/** Labels as the database stores them: lower case, spaces for underscores. */
const toLabels = (v?: string | string[]): string[] | undefined =>
  v === undefined ? undefined : [v].flat().map((s) => s.toLowerCase().replace(/_/g, " "));

const round = (x: number) => Math.round(x * 1000) / 1000;

/**
 * Rank on text and picture together. The best of each side form one pool, and both
 * rankings are then taken over that whole pool: fusing two short lists instead would
 * put works that match only one side above works that match both fairly well.
 */
function rankTextAndImage(
  vectors: TranscriptionVectors, gemmaDb: GemmaDb, vocabDb: VocabularyDb,
  textQuery: Float32Array, imageQuery: Buffer, imageIds?: number[],
): Hit[] {
  const artIds = vectors.artIds(vocabDb);
  const imagesByArt = new Map<number, number[]>();
  for (const imageId of imageIds ?? artIds.keys()) {
    const artId = artIds[imageId];
    if (!artId) continue;
    const same = imagesByArt.get(artId);
    if (same) same.push(imageId); else imagesByArt.set(artId, [imageId]);
  }
  const pool = new Set(vectors.search(textQuery, POOL_DEPTH, imageIds).map((h) => h.imageId));
  for (const h of gemmaDb.search("images", imageQuery, POOL_DEPTH, [...imagesByArt.keys()])) {
    for (const imageId of imagesByArt.get(h.artId)!) pool.add(imageId);
  }

  const byText = vectors.search(textQuery, pool.size, [...pool]);
  const poolArtIds = [...new Set([...pool].map((id) => artIds[id]).filter(Boolean))];
  const byImage = new Map(gemmaDb.search("images", imageQuery, poolArtIds.length, poolArtIds)
    .map((h, i) => [h.artId, { rank: i + 1, similarity: h.similarity }]));
  return byText
    .map((h, i) => {
      const image = byImage.get(artIds[h.imageId]);
      return { ...h, image, score: 1 / (RRF_K + i + 1) + (image ? 1 / (RRF_K + image.rank) : 0) };
    })
    .sort((a, b) => b.score - a.score);
}
