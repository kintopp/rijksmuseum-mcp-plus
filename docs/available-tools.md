# rijksmuseum-mcp-plus tools

## Search & Discovery

- **`search_artwork`** — Filter the collection by structured criteria (subject, material, technique, dates, place, person, theme, …). Combinable filters; AND semantics on arrays.
- **`semantic_search`** — Find artworks by meaning, concept, or theme using natural language. Ranked by embedding similarity over each artwork's title, inscriptions, description and curatorial narrative.
- **`multimodal_search`** — Find artworks by what they show. One query runs through three channels in a shared image–text embedding space (EmbeddingGemma 2): catalogue text (title, inscriptions, description, curatorial narrative), the digitised images themselves, and the nearest Iconclass notations. Results are fused by reciprocal rank and record which channels found each work; accepts the same pre-filters as `search_artwork`.
- **`search_persons`** — Find persons (artists, depicted figures, donors) by demographic (gender, born/died) or structural (birth/death place, profession) criteria; each result also carries name variants and external authority IDs (VIAF/ULAN/RKD/Wikidata). Two-step pattern: feed the returned vocab IDs into `search_artwork({creator: <vocabId>})`.
- **`collection_stats`** — Aggregate statistics, counts, and distributions across the collection.
- **`browse_set`** — DB-backed enumeration of artworks within a curated collection set.
- **`search_inscriptions`** — Structured search over artwork inscriptions: collector's marks (Lugt numbers), signatures, and transcribed text, with facets for type/placement/technique. Catalogue-entered data, not OCR.
- **`search_transcriptions`** — Full-text search in the text printed on documents (newspapers, pamphlets, title pages, songs, proclamations), read by machine and not proofread. Facets for document type and for what the image contains. Covers the images transcribed so far.
- **`semantic_search_transcriptions`** — Finds printed documents by what their machine-read text is about, in any query language, and returns the closest passage. `depicts` ranks on the picture as well.

## Artwork Details

- **`get_artwork_details`** — Full metadata for a specific artwork (by object number or Linked Art URI).
- **`get_artwork_bibliography`** — Scholarly references for one artwork (citations, linked publication, pages, ISBN) by object number. First 5 + a total count by default; `full: true` for all (major works can carry 100+).
- **`find_artworks_citing_publication`** — Reverse bibliography: artworks whose references cite a given publication, by its URI or bare id (e.g. a `publicationUri` from `get_artwork_bibliography`).
- **`get_conservation_history`** — Conservation/forensics for one artwork: technical examinations (X-ray, dendrochronology, infrared, paint samples), restoration treatments, a count of signature/inscription marks, and a provenance excerpt.
- **`get_artwork_image`** — High-resolution interactive deep-zoom viewer (with j/k/l navigation between related artworks). Pass `objectNumbers` to open several artworks in one viewer, stepped through with n/p.
- **`inspect_artwork_image`** — Fetch an artwork image (or region) as base64 for direct visual analysis by the LLM. Structured response carries the artwork title/creator; an out-of-bounds region returns a `regionRecovery` hint (requested / clampedTo / validRange).

## Provenance

- **`search_provenance`** — Search ownership and provenance history across the roughly 48K artworks with parsed records. LLM-assisted records also surface a review-page link + count (`enrichmentReview`) to pass on to the user.

## Classification & Curation

- **`list_curated_sets`** — Discover curated sets with member counts, dominant types/centuries, and a category heuristic.

## Change Tracking

- **`get_recent_changes`** — OAI-PMH delta semantics for tracking what changed since a known harvest checkpoint.

## Similarity

- **`find_similar`** — HTML comparison page across 9 independent similarity channels: Visual, Related Variant, Related Object, Lineage, Iconclass, Description, Theme, Depicted Person, Depicted Place + Pooled (feature-gated via `ENABLE_FIND_SIMILAR`; Theme channel further gated by `ENABLE_THEME_SIMILAR`).

## Viewer Navigation

- **`navigate_viewer`** — Zoom/pan the open deep-zoom viewer to a specific region. Out-of-bounds regions return a `regionRecovery` hint plus the session `objectNumber`.

---

## Availability

Most tools are registered conditionally and simply will not appear in `tools/list` when their backing store is missing — `collection_stats`, `search_persons`, `search_provenance`, `search_inscriptions` and `semantic_search` all need the vocabulary or embeddings database (and `semantic_search` additionally needs the embedding model to have loaded). `search_transcriptions` needs the vocabulary and transcription databases; `semantic_search_transcriptions` also needs vectors in the latter, the Gemma database and the embedding model. A tool that is absent rather than erroring usually means a missing database or an unset `HF_HOME`, not a bad request. `find_similar` is separately feature-gated via `ENABLE_FIND_SIMILAR`, and its Theme channel via `ENABLE_THEME_SIMILAR`.

Two further tools — `remount_viewer` and `poll_viewer_commands` — are registered but hidden (`_meta.ui.visibility: ["app"]`). They are called by the viewer iframe itself and are deliberately omitted above.
