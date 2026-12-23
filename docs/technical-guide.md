### Technical Guide

The sections below are for developers who want to run the server locally, deploy it, or understand the architecture. Note that currently (October, 2026) Mistral Vibe can't use a locally hosted MCP server.

#### Local Setup (stdio)

For use with Claude Desktop or other MCP clients that communicate over stdio:

```bash
git clone https://github.com/kintopp/rijksmuseum-mcp-plus.git
cd rijksmuseum-mcp-plus
npm install
npm run build
```

Add to your Claude Desktop config (`~/Library/Application Support/Claude/claude_desktop_config.json` on macOS, `%APPDATA%\Claude\claude_desktop_config.json` on Windows).

```json
{
  "mcpServers": {
    "rijksmuseum": {
      "command": "node",
      "args": ["/absolute/path/to/rijksmuseum-mcp-plus/dist/index.js"]
    }
  }
}
```

The vocabulary database is **not** bundled and is **not** fetched by default. The server downloads it on first start only when you set `VOCAB_DB_URL` (see [Configuration](#configuration)) to the gzipped asset published on the [releases page](https://github.com/kintopp/rijksmuseum-mcp-plus/releases). Budget roughly 500 MiB compressed, unpacking to about 2 GiB on disk. Without it the server still starts, but [vocabulary-backed search parameters](search-parameters.md) and every other DB-backed tool are silently absent from `tools/list`. `semantic_search`, `multimodal_search` and the Description channel of `find_similar` also need the Gemma database (`GEMMA_DB_URL`; not yet published); the two search tools download their query model (~310 MB) on first use. For Iconclass taxonomy navigation, use the dedicated [Iconclass MCP server](https://github.com/kintopp/rijksmuseum-iconclass-mcp).

Restart your MCP client after updating the config.

#### HTTP Deployment

For web deployment, remote access, or non-stdio clients:

```bash
npm run serve                    # Starts on port 3000
PORT=8080 npm start              # Custom port
```

HTTP mode activates automatically when `PORT` is set or `--http` is passed.

| Endpoint | Description |
|---|---|
| `POST /mcp` | MCP protocol (stateless Streamable HTTP) |
| `GET /similar/:uuid` | find_similar HTML comparison pages (30-min TTL) |
| `GET /enrichment-review/:uuid` | LLM enrichment review pages (30-min TTL) |
| `GET /health` | Liveness check |
| `GET /ready` | Warm-up readiness flag (`{ ready, status: "warm" \| "warming" }`) — informational; not gated by Railway healthcheck |
| `GET /debug/memory` | RSS/heap snapshot plus per-DB SQLite mmap usage |
| `GET /debug/slow-queries` | Per-input timing stats (p50/p90/max plus phase splits), in-memory — resets on redeploy |

`GET /mcp` (and every other non-POST verb) returns **405** with an `Allow: POST` header. This is deliberate, not a bug: the `2025-11-25` spec permits declining to offer an SSE stream at the endpoint, and the post-`2025-11-25` draft removes the GET stream entirely, making 405 the prescribed behaviour. Clients probing for a listening stream will see it.

The production deployment on [Railway](https://railway.app/) is configured in `.railway/railway.ts`. Railway does not read that file during a deploy, so changes to it take effect only after `railway config apply`. Railway sets `PORT` automatically.

On Railway, point `VOCAB_DB_PATH`, `GEMMA_DB_PATH`, `TRANSCRIPTIONS_DB_PATH` and `HF_HOME` at the persistent volume (e.g. `/data/vocabulary.db`, `/data/gemma.db`, `/data/transcriptions.db`, `/data/hf-cache`); otherwise the databases and the query model land on the container filesystem and download again on every redeploy. A database kept in a private S3-compatible bucket (such as a Railway bucket) can be given as `GEMMA_DB_URL=s3://<bucket>/<key>` together with the `S3_*` credentials below: the server presigns a short-lived link at boot, so no expiring URL is stored in the environment. Set the glibc variable `MALLOC_MMAP_THRESHOLD_=131072` as well. Loading the Gemma coarse index allocates large temporary buffers, and without the setting glibc keeps several hundred megabytes of them in its arena after they are freed.

#### CLI

A headless CLI (`scripts/cli.mjs`, exposed as `npm run cli` or the `rijks-mcp` bin — run `npm link` once to put it on your `PATH`) drives the server's stateless tools as an MCP *client* — so a CLI query returns exactly what an LLM would get, and it doubles as a debug/regression harness. It is JSON-first, aimed at agents and shell pipelines. The four viewer/stateful tools (`get_artwork_image`, `navigate_viewer`, `remount_viewer`, `poll_viewer_commands`) are out of scope.

##### CLI-only installation

If you only want the command line (not an MCP client integration), clone as in [Local Setup](#local-setup-stdio) above — the install is the same, except that `npm run build` is needed only for the stdio transport. Linking gives you `rijks-mcp <verb> …` in place of `npm run cli -- <verb> …`; the verbs and flags are identical.

**Prerequisites (all platforms):** [Node.js 24.x](https://nodejs.org) (`>=24.14.1 <25`). The native dependencies (`better-sqlite3`, `sharp`, `@huggingface/transformers`) ship prebuilt binaries for Windows/macOS/Linux on x64 and arm64, so no compiler is needed except on musl/Alpine.

```bash
npm install          # stdio and HTTP both need this
npm run build        # stdio only — skip for HTTP
npm link             # optional — puts `rijks-mcp` on your PATH
```

**Requirements per transport:**

| Transport | Needs | Notes |
|---|---|---|
| **stdio** (default) | `npm install` + `npm run build` + the vocabulary database (~2 GiB on disk; the Gemma database adds ~2.4 GiB) | Selected when neither `--http` nor `RIJKS_MCP_HTTP` is set — the CLI spawns `node dist/index.js` itself. The DBs download to `data/` on the first run **only if `VOCAB_DB_URL`/`GEMMA_DB_URL` are set** (fully local/offline afterwards); otherwise place the files at `data/` yourself. The Gemma query model (~310 MB) downloads on first `semantic` use. |
| **HTTP** | `npm install` + a reachable `/mcp` server | Selected via `--http <url>` or the `RIJKS_MCP_HTTP` environment variable — talks to a running `npm run serve`/Railway server, warm so calls return instantly. No local build or DBs when targeting an already-running server (the public Railway instance, or your own `npm run serve`, which itself needs the full stdio setup). |

```bash
npm run cli -- search --query "tulip" --max 5 --fields objectNumber,title
npm run cli -- details SK-C-5 --json
npm run cli -- semantic "ships in a storm" --max 10
npm run cli -- inspect SK-C-5 --region pct:40,40,20,20 --out crop.jpg
npm run cli -- tools --json          # capabilities dump (the agent bootstrap)
npm run cli -- search --help         # flags for one command, generated from the live schema
```

- **Commands** are short verbs aliased to tools (`search`, `semantic`, `multimodal`, `persons`, `provenance`, `inscriptions`, `details`, `bibliography`, `citing`, `conservation`, `stats`, `similar`, `browse-set`, `list-sets`, `changes`, `inspect`). The first positional maps to the tool's primary parameter; everything else is a `--flag`. `--max` (`-n`) maps to each command's own result cap. Flag lists, coercion and validation are derived from the live `inputSchema`, so an unknown or missing flag is caught before the call.
- **Output:** list tools emit JSONL on stdout (one object per line, `jq -c`-friendly); single-object tools emit one compact JSON object. `--json` prints the whole payload pretty; `--table` is a terse human view; `--fields a,b,c` projects keys (the main token lever). Counts, pagination hints (`--offset` / `--resumption-token`), warnings, and `note:` lines restating caveats the JSONL drops (capped totals, multi-valued buckets) go to stderr to keep stdout clean. `--show-call` prints the resolved `{tool, arguments}` without executing.
- **Exit codes:** `0` ok · `1` tool/connection error · `2` usage error (unknown command or flag, missing required parameter). Tool errors preserve the server's prose routing hints (on stderr).

Argument handling and the output contract are gated in CI against a fixture DB (`test-cli-usage.mjs`, `test-cli-render.mjs`). The full smoke test, `npm run test:cli`, needs a built `dist/` + the DBs and hits live IIIF, so it is excluded from `npm test`/`test:all`.

See the [CLI guide](cli-guide.md) for the full command reference, output model, and pipeline recipes.

#### Benchmarking

`scripts/bench/mcp-bench.mjs` measures what the server costs and saves in practice. It asks headless Claude Code a fixed set of research questions with the server connected, with the server plus the research skill, and with only web search, then reports tokens, API-price cost, turns, time and whether each answer contained the expected facts. Every run is a real Claude session.

```bash
node scripts/bench/mcp-bench.mjs --skill --runs 3
```

`scripts/bench/footprint.mjs` complements it without running a model: it reports the token size of the tool catalogue, of typical tool responses and of the skill package.

See [Token and Cost Benchmarks](benchmarks.md) for the methodology, flags, question set and latest results.

#### Tools

See [mcp-tool-parameters.md](mcp-tool-parameters.md) for the full parameter reference.

| Tool | Description |
|---|---|
| `search_artwork` | Search the collection using [33 search filters](search-parameters.md) including full-text fields, the structured `textQuery` DSL, object numbers with wildcards, vocabulary labels, creator demographics, dimensions, geo proximity, place hierarchy expansion, curatorial themes, and source-channel taxonomy. Filters combine freely, except that proximity search overrides `depictedPlace`/`productionPlace`. Returns up to 25 results (max 50). Compact mode, facets, offset pagination, and `sortBy`/`sortOrder` (with universal `art_id` tiebreaker) supported. |
| `search_persons` | Search the person and group authority records by name (variant-aware), gender, birth year, birth/death place, or profession. Returns vocab IDs to feed into `search_artwork({creator: …})` for works *by* a person, or `search_artwork({depictedPerson: …})` for works *depicting* them. Each result also carries `nameVariants[]` and `equivalents[]` (external authority crosswalks — VIAF/ULAN/RKD/Wikidata) where present. By default restricts to persons with ≥1 artwork in the collection. |
| `semantic_search` | Find artworks by meaning, concept, or theme using natural language. Returns up to 15 results (max 50) ranked by semantic similarity with reconstructed source text for grounding. Pre-filters: `type`, `material`, `technique`, `creationDate`, `dateMatch`, `creator`, `subject`, `iconclass`, `depictedPerson`, `depictedPlace`, `productionPlace`, `collectionSet`, `aboutActor`, `imageAvailable`. Requires the Gemma database and query model. |
| `collection_stats` | Aggregate statistics, counts, and distributions across any dimension (artwork or provenance). Returns text tables plus a structured payload disclosing denominator/grouping/coverage semantics. 34 dimensions in all. Artwork: type, material, technique, creator, productionRole, depictedPerson, depictedPlace, productionPlace, placeType, century, decade, height, width, theme, sourceType, exhibition, decadeModified, plus creator demographics (profession, birthPlace, deathPlace, gender, creatorBirthDecade, creatorBirthCentury). Provenance: transferType, transferCategory, provenanceDecade, provenanceLocation, party, partyRole, partyPosition, currency, categoryMethod, positionMethod, parseMethod. 48 filters, including the vocabulary set, creator demographics, presence flags (`hasInscription`, `hasNarrative`, `hasDimensions`, `hasExhibitions`, `hasExaminations`, and others), and the provenance tier. Demographic filters such as `gender` work directly here — no `search_persons` round-trip needed. All filters combine freely; event-level filters compose on the same event row, party-level filters on the same party row. |
| `get_artwork_details` | [metadata categories](metadata-categories.md) by object number (e.g. `SK-C-5`) or Linked Art URI. Returns titles, creator, date, description, curatorial narrative, dimensions, materials, production details (with creator life dates, gender, biographical notes, attribution qualifiers, and Wikidata IDs where available), provenance (raw text, with an event count pointing to search_provenance), inscriptions (raw text plus a query-time parse into per-segment marks/transcriptions and a per-object summary), iconographic subjects, related objects and frame/pedestal physical relations (`physicalRelations[]`), entity-level external authority crosswalks (`equivalents[]`), and more. All data served from the local vocabulary database. |
| `get_artwork_bibliography` | Scholarly references for one artwork by object number — citations with the linked publication, pages, and ISBN where known. Returns the first 5 entries plus a `total` count by default; `full: true` returns all (major works can carry 100+). |
| `find_artworks_citing_publication` | Reverse bibliography: artworks whose references cite a given publication, by its URI or bare id (e.g. a `publicationUri` from `get_artwork_bibliography`). Local and resolver-free. First 20 + total by default; `full: true` for all. |
| `get_conservation_history` | Conservation/forensics record for one artwork by object number — technical examinations (X-ray, dendrochronology, infrared, paint samples), restoration/conservation treatments, a count of recorded signature/inscription marks (use `search_inscriptions` for transcriptions), and a short provenance excerpt. |
| `get_artwork_image` | View an artwork in high resolution with an interactive deep-zoom viewer (zoom, pan, rotate, flip) via [MCP Apps](https://github.com/modelcontextprotocol/ext-apps). For LLM image analysis, use `inspect_artwork_image` instead. |
| `inspect_artwork_image` | Retrieve an artwork image or region as base64 for direct visual analysis by the LLM. Regions: `full`, `square`, `pct:x,y,w,h`, or `crop_pixels:x,y,w,h`. Size 200–1988 px (clamped further for tall/square regions so the crop is not downscaled before the model sees it), rotation (0/90/180/270), quality (default or grayscale). Out-of-bounds regions rejected with a structured warning. Auto-navigates the open viewer to the inspected region. |
| `navigate_viewer` | Zoom/pan the artwork viewer to a specific region. Requires a `viewUUID` from a prior `get_artwork_image` call. Single command type: `navigate` (with `relativeTo`/`relativeToSize` for crop-local coordinates from a prior `inspect_artwork_image` call). |
| `search_provenance` | Search ownership and provenance history across the roughly 48K artworks with parsed provenance records. Filter by party, transfer type, date range, location, price/currency, provenance gaps, and cross-references. Two layers: raw events and interpreted ownership periods. Sorting by price, date, event count, or duration. Includes provenance-of-provenance metadata (parse method, LLM enrichment reasoning). |
| `search_inscriptions` | Structured search over inscriptions — collector's marks, signatures, dates, numbers, and transcribed text — parsed at query time from the catalogue's inscription field (no derived index). Filter by `collectorMark` (Lugt number), `transcribedText` (text written *on* the work), `inscriptionType`/`placement`/`technique` facets, or a blunt `text` match; `hasTranscribedText`/`excludeCollectorMarkOnly` strip ownership-stamp boilerplate. Facets combine within a single mark; each result carries `matchedInscriptions` (the gloss-deduped segments that matched). A query needs at least one narrowing filter, and a broad single facet trips a candidate cap (`candidatesCapped`, partial results). |
| `search_transcriptions` | Full-text search in the machine-read text of printed documents (OCR, not proofread). Phrases, word beginnings and spelling alternatives; facets for `documentType` and `contains`, which also work without a query; catalogue filters `creationDate`, `creator`, `type`, `subject`. Returns excerpts in the original spelling, or the full transcription for one `objectNumber`. Requires the transcription database. |
| `semantic_search_transcriptions` | Meaning-based search in the same texts: ranks by the whole page and by its closest passage, and returns the passage. `depicts` adds the picture to the ranking; filters as in `search_transcriptions`. Requires vectors in the transcription database, plus the Gemma database and query model. |
| `find_similar` | Find artworks similar to a given artwork across nine independent signals (Visual, Description, Iconclass, Lineage, Theme, Related Variant, Related Object, Depicted Person, Depicted Place) plus a Pooled column blending all nine. Returns structured per-signal rankings and a Pooled consensus, plus a `pageUrl` to a rendered HTML comparison page. Feature-gated via `ENABLE_FIND_SIMILAR`; the Theme channel is separately gated via `ENABLE_THEME_SIMILAR`. |
| `list_curated_sets` | List the curated collection sets (exhibitions, scholarly groupings, thematic collections) — a couple of hundred in the current harvest. Optional name filter. DB-backed. |
| `browse_set` | Browse artworks in a curated set. DB-backed: returns DB-direct records with object numbers, titles, creators, dates, descriptions, extent text, image/IIIF URLs, and a stable lodUri. Pagination via resumption token. |
| `get_recent_changes` | Track additions and modifications by date range. Full EDM records or lightweight headers (`identifiersOnly`). Pagination via resumption token. |
| `remount_viewer` | App-only: switch the open viewer to a different artwork while preserving the `viewUUID`. Called by the viewer iframe during in-viewer related-artwork navigation; not invoked directly by agents. |
| `poll_viewer_commands` | App-only: poll for pending viewer navigation commands. Used by the artwork viewer; not called directly by agents. |

**Structured output:** all 22 tools return typed structured data (`structuredContent`) alongside the text summary. MCP clients that support `outputSchema` ([spec](https://modelcontextprotocol.io/specification/2025-11-25)) receive machine-readable results for richer UI rendering. Set `STRUCTURED_CONTENT=false` to disable if your client has compatibility issues.

#### Resources

The server declares `tools` and `resources` capabilities only — it registers no MCP prompts, so `prompts/list` is not advertised.

| Resource | Description |
|---|---|
| `ui://rijksmuseum/artwork-viewer.html` | Interactive IIIF deep-zoom viewer for Rijksmuseum artworks ([MCP Apps](https://github.com/modelcontextprotocol/ext-apps)). Bound to the `get_artwork_image` render tool via `_meta.ui.resourceUri`. |

#### Architecture

A request flows: MCP SDK → `registration.ts` dispatcher → a tool callback in `registration/tools/` → the data layer (`VocabularyDb` / `GemmaDb` + `GemmaModel` / `TranscriptionDb` / `RijksmuseumApiClient` / `OaiPmhClient`) → JSON.


```mermaid
flowchart LR
    User["You"] <-->|conversation| AI["AI Assistant"]

    AI <-->|"MCP tool calls
    (agentic loop)"| Server["rijksmuseum-mcp+
    22 tools"]

    Server --> Search["Search & Discovery
    structured filters,
    semantic search,
    text-to-image search,
    collection statistics"]

    Server --> Details["Details & Metadata
    provenance chains,
    bibliography & conservation,
    similarity comparison"]

    Server --> Images["Image Inspection
    deep-zoom viewer,
    region crops for AI vision,
    user-highlighted regions"]

    Search --> VocabDB[("Vocab DB
    834K artworks
    418K vocab terms
    14.8M mappings")]
    Search --> GemmaDB[("Embeddings DB
    text + image vectors
    EmbeddingGemma 2")]
    Details --> VocabDB
    Details --> GemmaDB
    Images --> IIIF["IIIF Image API
    iiif.micr.io"]

    subgraph Harvest ["Periodic harvest (offline)"]
        OAI["OAI-PMH
        data.rijksmuseum.nl/oai"]
        LA["Linked Art
        id.rijksmuseum.nl
        (harvest-time)"]
    end
    OAI -.->|"834K records"| VocabDB
    LA -.->|"vocab + artwork
    enrichment"| VocabDB
    VocabDB -.->|"embedding
    generation"| GemmaDB
```

**Entry and dispatch**

| Path | Role |
|---|---|
| `src/index.ts` | Dual-transport entry (stdio + HTTP). Express routes, `ensureDb` (URL-gated DB download), Origin + IP middleware, background warm-up, graceful shutdown |
| `src/registration.ts` | Thin dispatcher: calls the fourteen `register*Tools()` functions and registers the viewer app resource. Re-exports helper/state symbols used by tests |

**Tool families** — `src/registration/tools/`, 22 tools total

| Path | Tools |
|---|---|
| `viewer.ts` | `get_artwork_image`, `inspect_artwork_image`, `navigate_viewer`, plus app-only `remount_viewer` and `poll_viewer_commands` |
| `search.ts` | `search_artwork`, `search_persons` — also owns hybrid routing and the "≥1 filter" guard |
| `provenance.ts` | `search_provenance`, `get_recent_changes` — the only OAI-PMH consumer |
| `bibliography.ts` | `get_artwork_bibliography`, `find_artworks_citing_publication` |
| `sets.ts` | `list_curated_sets`, `browse_set` (DB-backed) |
| `stats.ts` / `details.ts` / `similar.ts` / `semantic.ts` / `multimodal.ts` / `inscriptions.ts` / `transcriptions.ts` / `transcriptionTopics.ts` / `conservation.ts` | one tool each |

**Registration support** — `src/registration/`

| Path | Role |
|---|---|
| `helpers.ts` | `TOOL_LIMITS`, `MODIFIER_KEYS`, `FACET_DIMENSIONS`, schema helpers, OAI pagination buffers, logging |
| `outputSchemas.ts` | Zod output schemas backing `structuredContent` / `outputSchema` |
| `geometry.ts` | IIIF/viewer region parsing, projection, bounds checks, delivery state |
| `state.ts` | Module-scope `viewerQueues` / `similarPages` / `enrichmentReviewPages` Maps, TTL sweepers, and the `collection_stats` + `semantic_search` caches. Must stay module-scope — HTTP re-registers tools per request |
| `visualSearch.ts` | `find_similar` Visual channel — the only live call to `rijksmuseum.nl` |

**Data layer** — `src/api/`

| Path | Role |
|---|---|
| `VocabularyDb.ts` | Vocabulary search, `VOCAB_FILTERS`, the Getty AAT URI constants, `reconstructSourceText()`, all SQL |
| `VocabularyDb.similarity.ts` | `findSimilarBy*` channel implementations |
| `OaiPmhClient.ts` | OAI-PMH XML/EDM — change tracking for `get_recent_changes` |
| `GemmaDb.ts` | EmbeddingGemma 2 vector search (metadata, image, description, Iconclass): in-memory coarse scan plus exact rescore, optionally restricted to a candidate ID list |
| `RijksmuseumApiClient.ts` | IIIF image info + region fetch, response cache |
| `GemmaModel.ts` | EmbeddingGemma 2 text-tower query encoding (transformers.js, ONNX on CPU) |
| `TranscriptionDb.ts` | Full-text and label search over machine transcriptions (`transcriptions.db`) |
| `TranscriptionVectors.ts` | Meaning-based ranking over the page and passage vectors in `transcriptions.db` |
| `TwoStageIndex.ts` | In-memory coarse scan plus exact rescore, shared by `GemmaDb` and `TranscriptionVectors` |
| `vocab-format.ts` | Label and date-range formatting helpers |

**Domain modules** — `src/`: `provenance.ts` + `provenance-grammar.peggy` / `provenance-peg.ts` / `provenance-interpret.ts` (three-layer provenance parser), `inscriptions.ts` (query-time inscription parser), `similarHtml.ts` and `enrichmentReviewHtml.ts` (HTML page templates), `types.ts` (IIIF + OAI-PMH interfaces), `places.json` / `placetype-labels.json` / `placetypeLabels.ts` (place gazetteer).

**Utilities** — `src/utils/`: `db.ts` (path resolution, FTS5 escaping, the `textQuery` compiler), `transcriptText.ts` (word folding, query syntax and excerpts for transcriptions; shared with the database builder), `responseShape.ts` (`mirrorWarningsToText` — sole owner of warnings→text rendering), `origin.ts` (Origin allowlist), `ResponseCache.ts` (LRU+TTL), `inflightCache.ts`, `lru.ts`, `UsageStats.ts`, `MemoryStats.ts`, `userAgent.ts`.

**Viewer** — `apps/artwork-viewer/` is the Vite source root for the inline MCP Apps IIIF viewer (OpenSeadragon), built to `dist/apps/`.

**Databases** — `data/vocabulary.db` (built from OAI-PMH + Linked Art + Schema.org dumps), `data/gemma.db` (int8[768] EmbeddingGemma 2 vectors), and the optional `data/transcriptions.db` (machine transcriptions with a full-text index). None is in git.

#### Data Sources

At runtime the server makes HTTP requests for IIIF images, OAI-PMH feeds, and — best-effort, for `find_similar`'s Visual channel only — the Rijksmuseum website's visual-search API. Every other path, including all metadata, search, and detail lookups, is served from local databases. No authentication is required.

| API | URL | Purpose |
|---|---|---|
| IIIF Image API | `https://iiif.micr.io/{id}/info.json` | High-resolution image tiles (info.json + region/thumbnail fetch) |
| OAI-PMH | `https://data.rijksmuseum.nl/oai` | EDM metadata records and date-based change tracking for `get_recent_changes`. Curated sets are **not** fetched here — `list_curated_sets` and `browse_set` read the local DB. |
| Visual Search | `https://www.rijksmuseum.nl/api/v1/collection/visualsearch` | Image-embedding nearest-neighbour candidates from the Rijksmuseum's own service. Powers the Visual channel of `find_similar`. |

Iconclass is **not** called by this server. Notation codes can be passed to `search_artwork`'s `iconclass` parameter, but taxonomy navigation lives in the dedicated [Iconclass MCP server](https://github.com/kintopp/rijksmuseum-iconclass-mcp) (~1.3M notations, CC0).

The following APIs are used only during the **offline harvest** (not at runtime):

| API | URL | Purpose |
|---|---|---|
| Search API | `https://data.rijksmuseum.nl/search/collection` | Resolves object numbers to Linked Art URIs during harvest |
| Linked Art resolver | `https://id.rijksmuseum.nl/{id}` | Object metadata and vocabulary terms as JSON-LD (harvest-time enrichment) |
| Schema.org dumps | `https://data.rijksmuseum.nl/dumps/` | Full-collection person, group, place, and concept dumps. Source for in-harvest person enrichment (gender, life dates, biographical notes, Wikidata IDs) and the `vocabulary_external_ids` cross-authority identifier table. |

**Vocabulary database:** A pre-built SQLite database maps roughly 420K controlled vocabulary terms to about 830K artworks via some 15 million mappings, built from OAI-PMH EDM records, Linked Art resolution, and Schema.org full-collection dumps. It is the single source of truth for artwork metadata at runtime, powering `get_artwork_details`, the [vocabulary-backed and full-text filters of `search_artwork`](search-parameters.md), date and dimension ranges, and geo-proximity search. It also powers `search_persons` over roughly 290K person and 12K group authority records (some 700K name variants) with biographical filters, and includes geocoded places sourced from [Getty TGN](https://www.getty.edu/research/tools/vocabularies/tgn/), [Wikidata](https://www.wikidata.org/), [GeoNames](https://www.geonames.org/), and the [World Historical Gazetteer](https://whgazetteer.org/), with coordinates retained only where a Rijksmuseum-supplied authority identifier deterministically resolves them (the earlier inferred and manual tiers were dropped to avoid unsourced placements). Provenance coverage spans roughly 48K artworks with parsed ownership chains (events, parties, transfers, dates, locations, prices), aligned with the AAM/CMOA notation standard.

**Gemma database:** A pre-built SQLite database of [EmbeddingGemma 2](https://huggingface.co/onnx-community/embeddinggemma-2-ONNX) vectors (int8, 768d) in one shared text–image space: composite artwork text (title, inscriptions, description, curatorial narrative; about 830K vectors), artwork images, and Iconclass notations. The metadata vectors power `semantic_search` and, with the image and Iconclass vectors, `multimodal_search`. The Description channel of `find_similar` compares Dutch descriptions alone (about 510K) item to item, so its 50 nearest neighbours per artwork are computed when the database is built and looked up at query time, with no query model. Search first scans an in-memory 384d prefix of every vector, stored at 4 bits per dimension, then rescores the best candidates exactly against the full vectors; a candidate set pre-filtered through the vocabulary database is rescored exactly when small. Queries are encoded at runtime by the model's text tower only. Source text is reconstructed from the vocabulary DB at query time rather than stored alongside the vectors. The Visual channel of `find_similar` is sourced separately from the Rijksmuseum's own image-embedding service.

**Transcription database:** An optional SQLite database of machine transcriptions, built by `scripts/build-transcriptions-db.mjs`. `images` holds one row per image with its text, the model that read it and a flag for missing passages; `image_document_types` (up to two per image, by likelihood) and `image_contains` hold the classifier's labels. The full-text index is contentless: it stores words folded by `src/utils/transcriptText.ts` (long s, diacritics, ligatures, line-end hyphens), while excerpts are cut from the original text at query time. Builder and server share that module, and the server refuses a database built with other folding rules (`version_info.index_version`). Rows are linked to the catalogue by object number, so a new harvest of the vocabulary database does not require a rebuild.

**Transcription vectors:** `scripts/embed-transcriptions-modal.py` adds two sets of EmbeddingGemma 2 vectors to that file, in the same two-stage layout as `gemma.db`: one per image (catalogue composite plus the first 12,000 characters of the transcription) and one per passage of at most 1,000 characters. `semantic_search_transcriptions` fuses the two rankings by reciprocal rank. They are kept out of `gemma.db` because passages are offsets into `images.text`, and so that the metadata vectors behind `semantic_search` and `multimodal_search` stay as they are. Rebuilding the transcription database drops the vectors; the script keeps every vector in a local cache, so adding them back embeds only new or changed texts.

#### Configuration

| Variable | Description | Default |
|---|---|---|
| `PORT` | HTTP server port (presence triggers HTTP mode) | `3000` |
| `ALLOWED_ORIGINS` | CORS origins (comma-separated) | `*` |
| `MCP_ALLOWED_ORIGINS` | Server-side Origin allowlist for `/mcp` (DNS-rebinding mitigation, spec MUST). Comma-separated exact origins or hostname globs (`*.foo.example`); replaces defaults. Set to `*` to disable (logged at startup; the public deployment runs this way). Missing Origin / non-web schemes / localhost are always allowed. | `claude.ai`, `claude.com`, `chatgpt.com`, `openai.com`, `mistral.ai`, each with its subdomains |
| `MCP_ALLOWED_HOSTS` | Comma-separated hostnames `/mcp` answers to, besides localhost and `RAILWAY_PUBLIC_DOMAIN`. A local run accepts only localhost by default; with a non-loopback `MCP_BIND_HOST` and nothing set here the Host check is off (logged at startup). `/health` is never checked. | — |
| `MCP_BIND_HOST` | HTTP listen address. A run counts as hosted when `RAILWAY_PUBLIC_DOMAIN` is set, which `railway run` also does locally. A container or another platform needs `MCP_BIND_HOST=0.0.0.0`, and a custom domain needs `MCP_ALLOWED_HOSTS`. | `127.0.0.1`; all interfaces when hosted |
| `MCP_BLOCKED_IPS` | Comma-separated client IPs denied on `/mcp` with 403 (abusive clients, sleep-defeating pingers). Proxy-aware — matches the whole forwarded chain, not just `req.ip`. Not a security boundary. | *(none)* |
| `MEMORY_RELEASE_IDLE_MINUTES` | After this many minutes without requests (`/health`, `/ready`, `/debug/*` excluded), ask the kernel to drop the container's cached database pages via cgroup v2 `memory.reclaim`. Lowers billed memory after bursts; the next query runs cold. `0` disables; no-op where the cgroup file isn't writable (status in `/debug/memory`). | `60` |
| `PUBLIC_URL` | Base URL for `/similar/:uuid` and `/enrichment-review/:uuid` links in HTTP mode (e.g. `https://example.up.railway.app`) | `http://localhost:$PORT` |
| `VOCAB_DB_PATH` | Path to vocabulary SQLite database | `data/vocabulary.db` |
| `VOCAB_DB_URL` | URL to download vocabulary DB on first start; gzip supported | *(none)* |
| `GEMMA_DB_PATH` | Path to the Gemma SQLite database (`semantic_search` and `multimodal_search` register only when present; `find_similar`'s Description channel is empty without it) | `data/gemma.db` |
| `GEMMA_DB_URL` | URL to download the Gemma DB on first start; gzip supported. An `s3://<bucket>/<key>` URL is presigned at boot with the `S3_*` credentials (as is `VOCAB_DB_URL`) | *(none)* |
| `TRANSCRIPTIONS_DB_PATH` | Path to the transcription SQLite database (`search_transcriptions` registers only when present, `semantic_search_transcriptions` only when it carries vectors) | `data/transcriptions.db` |
| `TRANSCRIPTIONS_DB_URL` | URL to download the transcription DB on first start; gzip and `s3://` supported, as for `GEMMA_DB_URL` | *(none)* |
| `S3_ENDPOINT` | S3-compatible endpoint for `s3://` download URLs (virtual-hosted addressing, e.g. `https://t3.storageapi.dev`) | *(none)* |
| `S3_REGION` | SigV4 signing region for `s3://` download URLs | `auto` |
| `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` | Credentials for `s3://` download URLs; read-only access to the bucket is enough | *(none)* |
| `GEMMA_MODEL_DTYPE` | ONNX dtype of the Gemma query model (`q8` uses about half the memory of `fp32`, at a few times the latency) | `q8` |
| `GEMMA_THREADS` | onnxruntime intra-op threads for the Gemma query model | `2` |
| `HF_HOME` | HuggingFace cache directory (useful for persistent volumes in deployment) | *(system default)* |
| `MALLOC_MMAP_THRESHOLD_` | glibc allocator setting, not read by the server. `131072` returns the Gemma loader's freed buffers to the OS (Linux only) | *(glibc default)* |
| `ENABLE_FIND_SIMILAR` | Set to `"false"` to disable the `find_similar` tool | `true` |
| `ENABLE_THEME_SIMILAR` | Set to `"false"` to disable just the Theme channel inside `find_similar` (other channels keep working) | `true` |
| `STRUCTURED_CONTENT` | Set to `"false"` to disable structured output (workaround for clients with `outputSchema` bugs) | *(enabled)* |
| `MCP_TEXT_JSON_COMPAT` | **Deprecated, slated for removal — do not enable.** Appended a redundant serialized-JSON text block for clients that could not read `structuredContent`. | *(off)* |
| `USAGE_STATS_PATH` | Path to usage stats JSON file | `data/usage-stats.json` |
| `MCP_SKIP_STARTUP_WARM` | Set to `"1"` to skip the eager stdio warm-up so a one-shot starts in ~0.5s instead of ~13s (caches build lazily on first use); set automatically by the CLI's stdio transport | *(eager warm-up)* |
