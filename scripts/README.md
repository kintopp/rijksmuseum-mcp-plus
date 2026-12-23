# Scripts

All scripts operate on the databases in `data/`. Python scripts use the `embeddings` conda env unless noted. Node scripts require `npm run build` first.

## CLI

| Script | Lang | Description |
|--------|------|-------------|
| `cli.mjs` | Node | Headless CLI over the server's stateless tools (`npm run cli -- <verb>`, `rijks-mcp` bin). An MCP *client*, not a second search implementation: `--http <url>`/`RIJKS_MCP_HTTP` hits a warm server, else stdio-spawns `dist/index.js`. JSON-first output (JSONL / `--json` / `--table` / `--fields`); counts, paging and `note:` caveats on stderr; exit 0/1/2. The verb roster and help are static (`VERBS` + `VERB_HELP`); flag lists, coercion and pre-call validation derive from the live `inputSchema`. Use `env -u RIJKS_MCP_HTTP …` to exercise unpushed local changes. |

## Harvest & DB Build

The core pipeline that produces the vocabulary database from scratch (vectors: see Embeddings). Iconclass moved to its own service in v0.23.1 — see `legacy/` below.

| Script | Lang | Description |
|--------|------|-------------|
| `harvest-preflight.py` | Python | Pre-flight check for `harvest-vocabulary-db.py`: verifies dumps, env, DB schema, and disk are in place before a multi-hour run. `--skip-dump` / `--db PATH`. |
| `harvest-vocabulary-db.py` | Python | Full vocabulary DB builder. 6 phases: data dump parsing, OAI-PMH harvest (836K records), vocab resolution, Linked Art enrichment, post-processing (FTS5, importance, geocoding import, **offline-dump enrichment** — actor bios, wikidata, place/concept hierarchy, coordinate inheritance). Hours to run. Pass `--skip-enrichment` to bypass the dump-based enrichment step. |
| `compute_importance.py` | Python | Computes the `importance` column on artworks. Called by harvest Phase 3 but also runnable standalone. |
| `harvest-person-names.py` | Python | Targeted-refetch tool for LA-shape (21xxx) person name variants. Canonical population is in `harvest-vocabulary-db.py` (covers both 21xxx LA-shape and 31xxx Schema.org-shape via `INSERT OR IGNORE`); this script is for ad-hoc upstream-correction refetch only. Idempotent — never deletes. |
| `package-harvest-artifacts.sh` | Bash | Bundle post-harvest artifacts (report, log, audit JSON + CSVs) into a single tarball for transfer back from a remote harvest machine. Run from the repo root with the harvest version label, e.g. `scripts/package-harvest-artifacts.sh v0.27`. The DB is excluded by default — pass `--with-db` to include it. Closes #229B (audit transfer hygiene). |

Finished one-off harvest-recovery passes (`finish-v024-phase3`, `materialize-artwork-hmo-ids`, the three `recover_*`, `enrich-orphan-vocab-csv`) have been archived — see [Legacy](#legacy-legacy).

## Enrichment & Backfill

Scripts that add data the harvest doesn't produce on its own. Results are captured in snapshot CSVs (see below).

| Script | Lang | Description |
|--------|------|-------------|
| `enrich-vocab-from-dumps.py` | Python | **LEGACY** (v0.24+). Enrichment (actor bios, wikidata links, place/concept hierarchy, coordinate inheritance) is now folded into `harvest-vocabulary-db.py` Phase 3 (`run_enrichment()`) and runs automatically. This script is retained for ad-hoc re-enrichment against an existing DB without a full re-harvest. See issue #242 part 3. |
| `backfill-dates.py` | Python | Backfills missing `date_earliest`/`date_latest` via Search API + Linked Art resolution. Hits live APIs. |
| `backfill-iiif-ids.py` | Python | Backfills `iiif_id` from OAI-PMH `edm:isShownBy` URLs. No extra HTTP beyond OAI-PMH pages. |
| `reimport-snapshots.py` | Python | Reimports all supplementary data from snapshot CSVs in `data/` after a fresh harvest. COALESCE semantics (fills NULLs only). Supports `--only actors|broader|geo|dates` and `--dry-run`. |
| `backfill-artwork-joins.py` | Python | Resolves `artwork_exhibitions` / `related_objects.related_art_id` / `artwork_parent.parent_art_id` joins via the Linked Art API for DBs where Phase 3's URI-suffix extraction left them unfilled. `--dry-run`, `--threads`. |
| `backfill-vi-iconclass.py` | Python | Backfills VisualItem-sourced Iconclass concepts into `mappings` (field=`subject`) via the Linked Art API (#203). Needs `artwork_hmo_ids` (#253). `--resume`. |
| `backfill-production-role-pairs.py` | Python | Builds the `production_role_pairs` table from Linked Art `produced_by.part[]`, restoring per-part creator↔role association that the `mappings` table loses at harvest — powers same-row `creator` + `productionRole` matching (#357). |
| `apply_curated_label_corrections.py` | Python | Overrides upstream typos in `vocabulary.label_{en,nl}` from `data/backfills/curated-label-corrections.csv`. Refuses rows whose current label ≠ the CSV's expected `old_label`. Idempotent. `--dry-run`. Re-apply after every fresh harvest. |
| `apply_reviewed_altname_candidates.py` | Python | Applies human-reviewed alt-name candidates to `entity_alt_names` with full provenance + the three-tier `tier` vocabulary (#268). Companion to `probe_group_altname_fuzzy_matches.py`. |
| `backfill_group_altnames_from_edm.py` | Python | Backfills `entity_alt_names` for `type='group'`/`'organisation'` by matching EDM actors-dump prefLabels against vocab labels (#306). One-shot ahead of the harvest landing the same logic. `--dry-run`. |
| `cleanup_bogus_tgn_external_ids.py` | Python | Deletes the 16 `vocabulary_external_ids` rows where `authority='tgn'` but the id is provably not a TGN ID (#335). Idempotent. `--dry-run`. |
| `post-harvest-corrections.py` | Python | Stage F: re-applies local-vs-prod drift patches lost in the v0.25 cold rerun (TGN-redirect coords + manual `is_areal` flips) from `data/backfills/` TSVs. Per-row idempotent + `.applied` marker. `--apply`. |
| `backfills/2026-05-01-apply-theme-en-labels.py` | Python | Applies hand-curated English labels to top-100 theme vocab terms (#300). Reads `backfills/theme-en-labels-top-100.tsv`, idempotent (only writes where `label_en IS NULL`). Re-apply after every fresh harvest. |

## Shared modules (`lib/`)

Importable library modules (not standalone scripts) used by the harvest, geocoding, and provenance scripts. Resolved as a PEP 420 namespace package: importers put `scripts/` on `sys.path` and do `from lib import X` / `from lib.X import …`.

| Module | Lang | Description |
|--------|------|-------------|
| `lib/enrichment_methods.py` | Python | Detail-value vocabulary for `vocabulary.coord_method` + `coord_method_detail` (#218). Two-layer granularity: coarse `deterministic`/`inferred`/`manual`/NULL, fine 18 detail values. `DETAIL_TO_TIER` is the single source of truth — write sites call `tier_for(detail)` to derive the coarse tag. |
| `lib/enrichment_tiers.py` | Python | The three canonical tier string constants (`DETERMINISTIC` / `INFERRED` / `MANUAL`) + `assert_tier` / `VALID_TIERS`. The single point of truth the Python and `.mjs` twins both pin to. |
| `lib/altname_methods.py` | Python | `tier_for_row` semantics for person/group alt-name candidates (#268): exact matches stay deterministic; only reviewed fuzzy candidates are elevated to manual. |
| `lib/provenance_enrichment_methods.py` | Python | `METHOD_TO_TIER` for provenance event/party enrichment method literals. |
| `lib/provenance-enrichment-methods.mjs` | Node | JS twin of `provenance_enrichment_methods.py`, imported by the provenance `.mjs` writeback/audit scripts. `test-enrichment-tiers.py` asserts the two stay in sync. |
| `lib/raw-text-hash.mjs` | Node | `rawTextHash()` (sha256 of an event's `raw_text`) + `buildDupOrdinals()` — the content-addressing primitives for the provenance enrichment store (plan 015 / #185). Imported by the migrate/reapply/emit enrichment-store scripts. |
| `lib/placetype_map.py` | Python | `AAT_IS_AREAL` (206 entries) + `WD_IS_AREAL` (632 entries) areal-place classifier dicts. Append-only contract — never modify existing values. v0.25 extension 2026-04-26 added 129 AAT + 565 WD entries (100% TGN coverage, 89.7% Wikidata). |
| `lib/geo_math.py` | Python | Haversine + pairwise-distance helpers (`haversine_km`, `trimmed_pairwise_km`, `max_pairwise_km`) used by the coord-inheritance audit. |
| `lib/harvest_audit.py` | Python | Per-phase harvest audit framework (#222): `run_phase_audit`, `AuditResult`, table/summary formatters. |
| `lib/id-remap.mjs` | Node | `art_id` remap helper for `.mjs` scripts that survive a re-harvest. |

## Geocoding (`geocoding/`)

The place-geocoding subsystem — the multi-phase pipeline plus the apply/promote/backfill scripts and one-shot audit probes that grew up around the strict-authority-only policy. All under `scripts/geocoding/`. `harvest-placetypes.py` and `post_run_diagnostics.py` stay in `scripts/` (one is `harvest-` prefixed, the other is a general post-run report).

| Script | Lang | Description |
|--------|------|-------------|
| `geocoding/geocode_places.py` | Python | Multi-phase geocoding pipeline: GeoNames, Wikidata, Getty TGN, entity reconciliation, WHG fuzzy matching. `--propagate-coords` runs Step 7 (broader_id coord inheritance) by delegating to `harvest-vocabulary-db.py`'s `propagate_place_coordinates`. Produces CSVs in `offline/geo/` (audit trail) and `data/backfills/` (active). |
| `geocoding/batch_geocode.py` | Python | Batch geocode using external IDs already in the DB (Wikidata SPARQL, GeoNames API, Getty TGN, TGN-RDF revalidation). Simpler than `geocode_places.py`; its TGN-RDF parser/fetcher is reused by the `promote_*` scripts. |
| `geocoding/run_clean_regeo.py` | Python | Orchestrator: chains the 8-step clean re-geocode (placetypes → areal overrides → batch → geocode_places → propagate → broader-id audit → diagnostics → CSV export) with per-step retry + resume. |
| `geocoding/run_authority_only_geocode.py` | Python | Orchestrator for the strict authority-only re-geocode (no inferred-tier writes). |
| `geocoding/preflight_regeo.py` | Python | Pre-flight checker for a re-geocode run: required env vars, committed-file presence, DB schema/columns, disk space. `--skip-live-api` for offline checks. |
| `harvest-placetypes.py` *(in `scripts/`)* | Python | Populates `vocabulary.placetype` / `placetype_source` / `is_areal` via TGN + Wikidata SPARQL using `lib/placetype_map.py`. `--reclassify-only` re-applies an updated classifier without re-querying upstream. |
| `post_run_diagnostics.py` *(in `scripts/`)* | Python | Read-only post-geocode gate: emits a markdown report and exits non-zero unless all required targets pass (WHG >500 km rate, areal pollution, NULL/invalid `coord_method`, placetype coverage). The orchestrator's success signal. |
| `_download_v025_assets.sh` *(in `scripts/`)* | Bash | Pre-harvest download of the v0.25 geocoding seed bundle (WOF per-country Parquet ~2 GB + Pleiades places) into `data/seed/`, with sha256 manifests. Resumable (`curl -C -`). |
| `geocoding/apply_areal_overrides.py` + `areal_overrides.tsv` | Python + Data | Applies manual `is_areal=1` overrides from the curated 101-entry TSV to vocab rows whose centroid is meaningless for point queries (continents, oceans, historical polities, region-scale entities). `build_areal_overrides.py` regenerates the TSV from a seed + DB sweep. |
| `geocoding/apply_rijks_authority_coords.py` | Python | Writes coords for places whose Rijks-supplied authority ID (TGN/Wikidata/GeoNames) resolves to a point. |
| `geocoding/apply_tgn_areal_flag.py` | Python | Flags `is_areal=1` for places whose Rijks-supplied TGN ID is a region/polity. |
| `geocoding/apply_curated_coord_corrections.py` | Python | Applies hand-verified coord fixes from `data/backfills/curated-coord-corrections.csv`. |
| `geocoding/apply_curated_vei_additions.py` | Python | Adds curated `vocabulary_external_ids` rows from `data/backfills/curated-vei-additions.csv` (re-apply after every fresh harvest). |
| `geocoding/promote_inferred_via_rijks_tgn.py` / `promote_inferred_via_rijks_wikidata.py` | Python | Promote former `inferred`-tier coords to `deterministic` where a Rijks-supplied TGN / Wikidata ID actually backs the value. |
| `geocoding/promote_null_coord_via_rijks_tgn.py` | Python | Geocode always-NULL-coord places (coord_method IS NULL) that carry a Rijks-supplied TGN ID in vocabulary_external_ids. Writes `deterministic`/`tgn_rdf_direct`. Idempotent (#336). |
| `geocoding/promote_null_detail_via_authority.py` | Python | Recovers coords for NULL-detail rows that turn out to have an authority ID. |
| `geocoding/promote_snapshot_backfill_to_authority.py` | Python | Re-tiers v0.25-snapshot backfilled coords to `deterministic` where authority-traceable. |
| `geocoding/strip_non_authority_coords.py` | Python | The two-tier-policy enforcement step: NULLs every coord whose `coord_method` isn't `deterministic` (drops the entire `inferred` tier + the 8 `manual` centroids). VEI rows are preserved for a future re-geocode. |
| `geocoding/backfill_coord_method_authority.py` / `backfill_place_method_authority.py` | Python | Backfill `coord_method` / `external_id_method` audit-trail columns from existing data. |
| `geocoding/backfill_place_geo_from_v025.py` | Python | Pull `lat/lon/placetype/is_areal/coord_method` from a `vocabulary-v0.25-snapshot.db.gz` (used when Getty TGN is unreachable). |
| `geocoding/backfill_vei_from_la.py` | Python | Backfill `vocabulary_external_ids` from Linked Art payloads. |
| `geocoding/classify_tgn_discrepancies_by_rijks_authority.py` | Python | Triage TGN-RDF-vs-DB coord discrepancies by whether a Rijks authority ID backs the disputed value. |
| `geocoding/lookup_wikidata_coords_for_rijks_authority.py` | Python | Resolve Wikidata P625 for places with a Rijks-supplied Wikidata QID. |
| `geocoding/phase4_pip_validation.py` | Python | WOF point-in-polygon audit (read-only) — requires `duckdb`. Invoked by `geocode_places.py --phase 4-pip`. |
| `geocoding/fetch_country_qid_to_iso2.py` + `country_qid_to_iso2.tsv` | Python + Data | Regenerates / holds the Wikidata-country-QID → ISO-3166-1-alpha-2 lookup used by the geocoders. |
| `geocoding/export_backfill_csv.py` | Python | Exports the 16-column geocoded-places backfill CSV. |
| `geocoding/regeo_parent_fallback.py` | Python | Parent-fallback re-geocode pass (loads `geocode_places.py` as a module). |
| `geocoding/cold_rerun_clear.sql` | Data | The user-gated cold-reset SQL (wipes `lat`/`lon`/`coord_method` before a clean re-geocode). |
| `geocoding/_audit_*.py`, `geocoding/_probe_*.py`, `geocoding/_search_wikidata_for_outliers.py`, `geocoding/_summarize_wikidata_coord_diffs.py`, `geocoding/_list_nicolaaskerk_artworks.py` | Python | One-shot diagnostic probes from the strict-policy session (tier consistency, outlier context, TGN-vs-authority disagreements, Wikidata coord sanity, NULL-detail recoverability, …). The `_` prefix marks them as ephemeral. |

### v0.25 pre-harvest TGN audit (2026-04-26)

One-shot diagnostic probes + apply script that surfaced and fixed 13 obsolete-TGN-ID redirects via `dc:isReplacedBy` chains, and empirically dropped Phase 1c-direct from the v0.25 geocoding bundle. See `offline/drafts/v0.25-schema-decisions.md` § "#258 Phase 1c-direct dropped from v0.25 bundle" for the full lock context.

| Script | Lang | Description |
|--------|------|-------------|
| `geocoding/_tgn_direct_lookup.py` | Python | Probe: queries Getty SPARQL for direct `wgs:lat`/`wgs:long` on TGN entities in the no-coords gap. Returned 0% on the v0.24 131-row population — the empirical evidence that justified dropping Phase 1c-direct. |
| `geocoding/_tgn_obsolete_chain.py` | Python | Classifier: characterises the same 131-row gap as live-no-coords vs obsolete-with-replacement. Follows `dc:isReplacedBy` chains and re-queries replacements for coords. Surfaced the 13-row redirect fix. |
| `geocoding/_tgn_apply_redirect_fix.py` | Python | Apply: writes the 13 redirected coords to `vocabulary` with `coord_method='deterministic'` + `coord_method_detail='tgn_via_replacement'`, inserts the replacement TGN URIs into `vocabulary_external_ids`, exports audit log to `data/backfills/2026-04-26-tgn-redirect-fix.tsv`. Applied 2026-04-26 to local DB; recurring TGN-deprecation check deferred to `harvest-v0.25-deferred-work.md` §6 for v0.26+ cycles. |

## Transcriptions

| Script | Lang | Description |
|--------|------|-------------|
| `build-transcriptions-db.mjs` | Node | Builds `transcriptions.db` for `search_transcriptions` from the pipeline's JSONL and label CSV. Input fields are listed in its header. Needs `dist/`. |
| `embed-transcriptions-modal.py` | Python | Adds page and passage vectors to `transcriptions.db` for `semantic_search_transcriptions`, on a Modal A10G. Run after every build; vectors are cached, so only new or changed texts are embedded. `--dry-run` counts them without a GPU. |

## Embeddings

All runtime vector search (`semantic_search`, `multimodal_search`, find_similar's Description channel) reads `gemma.db` (EmbeddingGemma 2, 768d int8). `embeddings.db` (e5) is retired; its generators are in `legacy/`.

| Script | Lang | Description |
|--------|------|-------------|
| `embed-corpus-embeddinggemma2-modal.py` | Python | Encodes the full corpus with EmbeddingGemma 2 on Modal: images, Dutch descriptions, the metadata composite and Iconclass notations. Writes fp16 sets to `data/egemma2-test/corpus/`. Resumable. |
| `two_stage_vectors.py` | Python | Module: writes the two-stage vector layout that `src/api/TwoStageIndex.ts` reads. Used by `build-gemma-db.py` and `embed-transcriptions-modal.py`. |
| `build-gemma-db.py` | Python | Builds the deployable `gemma.db` from the int8 sets in `data/egemma2-test/corpus/int8/`: two-stage `metadata`/`images`/`descriptions` channels (full vectors + 384d coarse chunks) and the vec0 Iconclass table. Re-resolves art_ids against the vocab DB by object number. `--out`. |
| `build-inscription-embed-text.mjs` | Node | Pre-pass for #383: runs the shipping TS parser (`formatInscriptionsForEmbedding`) over every inscription-bearing artwork and writes boilerplate-stripped text to a sidecar DB the metadata-composite encoder reads. Imports from `dist/`. |
| `desc-embed-bakeoff.py` | Python | Description-model bake-off (Iconclass-agreement proxy + blind LLM-judged pool) that chose Gemma for the Description channel. |

## IIIF Image Corpus

The ~729K-image corpus ingest — downloads from `iiif.micr.io` and packs ~200 per-shard tarballs into the Tigris-backed Railway bucket. Independent of the two SQLite DBs. Nightly runbook: `offline/runbooks/ingest-iiif-tarballs.md`.

| Script | Lang | Description |
|--------|------|-------------|
| `ingest-iiif-tarballs.py` | Python | Per-shard ingest pipeline: download a shard's 1568px JPEGs, pack one `tarballs/shard-NNN.tar`, upload to the bucket. Resume-safe; `--shard-id`/`--shard-range`/`--audit`. Run via `uv run --with requests --with boto3 …`. |
| `_iiif_ingest_state.py` | Python | Importable per-shard state machine (`ShardState`/`ShardStatus`/`classify_action`) used by `ingest-iiif-tarballs.py` and the repair/verify tools. Not a standalone script. |
| `verify-bucket-tar-integrity.py` | Python | Pulls a shard's bucket tarball and re-hashes every member against the sidecar manifest's sha256s. Read-only (does not modify the bucket). |
| `repair-case-collisions.py` | Python | Repairs v0.24 tarballs whose members were corrupted by APFS case-insensitive filename collisions (126 `iiif_id` pairs across 92 tarballs). Rewrites affected tarballs in place. |
| `redownload-missing-local.py` | Python | Re-fetches JPEGs that vanished from the SSD loose-file `downloads/` cache (the bucket stays authoritative), verifying sha256 against the ledger. Bucket + state files untouched. |

## Analysis & Probing

Read-only scripts that inspect data without modifying it.

| Script | Lang | Description |
|--------|------|-------------|
| `probe-harvest.py` | Python | Dry-run harvest probe: samples artworks, resolves live via Linked Art, reports shape anomalies + data drift. No writes. |
| `probe-maker-relations.py` | Python | Probes `produced_by` structures to map Rijksmuseum website maker sub-types to Linked Art patterns. |
| `explore-embedding-clusters.py` | Python | UMAP + HDBSCAN clustering of sampled embeddings. Outputs to `offline/explorations/embedding-clusters/`. |
| `explore-smell-clusters.py` | Python | Smell-focused embedding cluster analysis. Outputs interactive HTML. |
| `generate-cluster-viz.py` | Python | Generates interactive Plotly HTML from pre-computed cluster data. |
| `discover-linked-art-schema.py` | Python | Exhaustive Linked Art field-path analysis. Resolves sample artworks, walks JSON-LD trees, reports coverage/cardinality/anomalies. Run before harvests. |
| `probe-edm-shape.py` | Python | Captures the current OAI-PMH EDM wire shape as a baseline, so the announced Europeana-validation EDM release can be diffed against it. Read-only. Sibling to `probe-harvest.py` (which monitors the Linked Art JSON shape). |
| `probe-dumps.py` | Python | Quick probe of the Schema.org / Linked Art dump archives: samples members, enumerates predicates with counts. Used by the v0.26 dump audit. |

### Inscription field analysis (#383)

| Script | Lang | Description |
|--------|------|-------------|
| `build-inscription-report.py` | Python | Explanatory report characterising `artworks.inscription_text` as a mark-and-annotation log rather than a complete text corpus. → `offline/explorations/inscription-field-analysis.html`. |
| `build-inscription-explorer.mjs` | Node | Parser-centric companion visualization: shows the five query axes the shipping parser unlocks, calling the real `VocabularyDb.searchInscriptions()`. Imports from `dist/`. |
| `diagnose-inscription-parser.mjs` | Node | Diagnostic (R7): runs the shipping parser over the full inscription population and reports vocabulary coverage + the unrecognised long tail, so the bucket maps can be tuned before the facet contract freezes. Imports from `dist/`. |

### LIDO 2020 snapshot (one-off)

Frozen-2020 reference frame extracted from the Rijksmuseum LIDO XML dump, used to cross-validate the provenance parser and recover dropped mappings. Joinable to the vocab DB via `priref`.

| Script | Lang | Description |
|--------|------|-------------|
| `extract-lido-events.py` | Python | Streams the dump and writes per-record event/actor/inscription/classification metadata to `data/lido-events-snapshot.db`. |
| `extract-lido-subjects.py` | Python | Second pass over the same XML: writes a `lido_subjects` table (subjectConcept iconclass URIs/notations + bilingual labels) to recover the #245 subject orphans. |

The one-off cross-walk / dump-quality / gazetteer-suitability probes (`compare-iconclass-sources`, `probe_group_altname_fuzzy_matches`, `probe_wikidata_creator_crosswalk`, `probe_317_html_dumps`, `probe_318_external_stubs`, `build-gov-probe-input`, `probe-gov-overlap`, `probe-globalise-overlap`, the `probe-histogis-*`, the `probe-rce-*`) have been archived — see [Legacy](#legacy-legacy).

## Provenance

### Parsing & Audit

| Script | Lang | Description |
|--------|------|-------------|
| `batch-parse-provenance.mjs` | Node | Batch parse provenance records from vocab DB. Runs Layer 1 (PEG parser) + Layer 2 (interpretation), populates `provenance_events` + `provenance_periods`. Supports `--dry-run`, `--limit`, `--layer1-only`. |
| `audit-provenance-batch.mjs` | Node | Automated parser audit via Anthropic Batches API. Six modes: `silent-errors`, `pattern-mining`, `semantic-catalogue`, `position-enrichment`, `structural-signals`, `type-classification`. Supports `--resume`, `--dry-run`, `--stratify`, `--model`, `--effort`, `--records`. |
| `audit-disambiguate-parties.mjs` | Node | LLM-based party disambiguation: decomposes merged party text (213+ records) into structured sender/receiver/agent names. Outputs audit JSON. |
| `recompute-periods.mjs` | Node | Re-derives `provenance_periods` (Layer 2) from `provenance_events` (Layer 1) via `interpretPeriods()`. Use after event splits/reclassifications make the periods stale. `--all`/`--artwork-ids`/`--dry-run`. |

### Writebacks

Deterministic and LLM-informed write-back scripts that update `provenance_events` and `provenance_parties` tables. All support `--dry-run` and `--db PATH`.

| Script | Lang | Description |
|--------|------|-------------|
| `writeback-type-classifications.mjs` | Node | Writes back LLM type classifications for previously-unknown events. Sets `transfer_type` + `transfer_category` with `category_method = "llm_enrichment"`. |
| `writeback-position-enrichment.mjs` | Node | Writes back LLM position enrichment results: party positions and category updates. |
| `writeback-party-disambiguation.mjs` | Node | Writes back party disambiguation results: splits, renames, and deletes on `provenance_parties`. Syncs `parties` JSON column on events. |
| `writeback-transfer-category.mjs` | Node | Deterministic reclassification of 6,233 transfer/ambiguous events → ownership. |
| `writeback-missing-receivers.mjs` | Node | Extracts missing receiver parties from event text (#116) via deterministic patterns ("to the [Name]"). |
| `writeback-unsold-prices.mjs` | Node | Extracts prices from unsold/bought-in events (#161). Pattern: "bought in at fl. X". |
| `writeback-residual-nulls.mjs` | Node | Deterministic cleanup of remaining null-position party artifacts after LLM enrichment passes. |
| `writeback-event-reclassification.mjs` | Node | Writes back LLM event reclassifications: mark as non-provenance, merge with adjacent event, or merge alternatives with uncertainty flag. |
| `writeback-event-splitting.mjs` | Node | Writes back LLM event splits: replaces original event with multiple sub-events, re-sequences all events/parties for the artwork. |
| `writeback-field-corrections.mjs` | Node | Writes back LLM field corrections: truncated/wrong locations (#149/#119), missing receivers (#116). |
| `backfill-enrichment-reasoning.mjs` | Node | Backfills `enrichment_reasoning` column from all audit JSON files (type classification, position enrichment, party disambiguation). |
| `translate-party-extraction.mjs` | Node | Glue: rewrites `audit-provenance-batch --mode party-extraction` output (`data.extractions[]`) into the `data.corrections[]` shape `writeback-field-corrections.mjs` expects (one row per party). |

### Review & Collection

| Script | Lang | Description |
|--------|------|-------------|
| `generate-position-review.mjs` | Node | Generates HTML review page for position-enrichment LLM results. |
| `generate-disambig-review.mjs` | Node | Generates HTML review page for party-disambiguation LLM results. |
| `generate-structural-review.mjs` | Node | Generates HTML review page for LLM structural corrections (field corrections, event reclassifications, event splits). |
| `review-long-duration-periods.mjs` | Node | Generates HTML review page for long-duration periods (>200 years), classifying as legitimate vs artifact (#178). |
| `collect-round1-results.mjs` | Node | One-time: collects round 1 position-enrichment batch results from Anthropic API. |
| `collect-disambig-results.mjs` | Node | One-time: collects party-disambiguation batch results from Anthropic API. |

### Enrichment store (content-addressed, plan 015 / #185)

Layer 2 of the re-parse survival story: a content-addressed `provenance_enrichments` store keyed on each event's `raw_text` hash (via `lib/raw-text-hash.mjs`), so LLM/manual enrichments re-attach by content rather than by ordinal position after a re-parse changes event segmentation.

| Script | Lang | Description |
|--------|------|-------------|
| `migrate-enrichments-to-store.mjs` | Node | One-time migration of existing DB-resident LLM enrichments + manual CSV corrections + audit-JSON structural ops into the `provenance_enrichments` store. Additive modes `--value`/`--manual`/`--structural`; `--dry-run`. `--structural` consults `provenance-revert-denylist.json` to skip the #397/#408-reverted ops (reports `structural_denied`). |
| `reapply-enrichments-from-store.mjs` | Node | Re-applies value, parties, and structural enrichments from the store onto current provenance tables, content-matching each to the event still carrying the same `raw_text`. Re-apply order mirrors POST-REPARSE-STEPS. |
| `emit-deterministic-parents.mjs` | Node | Read-only parent-text oracle: re-parses `artworks.provenance_text` with a clean deterministic pass and emits `{object_number, sequence, raw_text}` JSONL, so structural ops can be content-addressed on the pre-split parent event. Writes nothing. |

### Post-Reparse

| File | Description |
|------|-------------|
| `POST-REPARSE-STEPS.md` | Step-by-step guide for restoring LLM enrichments + manual corrections after a full re-parse (6 steps, strict order). |
| `verify-audit-files.mjs` | Pre-flight for POST-REPARSE: asserts every expected audit JSON exists, is **not** a dry-run, and carries collected results — guards against the silent stale-dry-run failures of the 2026-04-19 incident. Exit 0/1. |
| `provenance-parse-snapshot.mjs` | Per-record before/after parse-regression harness: snapshots events + parties across the corpus so two runs (e.g. old vs new grammar) diff per artwork into INTENDED (`resegmented`) vs COLLATERAL (`field_drift`) change. `--from-db` reads stored rows instead of re-parsing. |
| `reconstruct-7d-from-baseline.mjs` | Restores the Step-7d party-extraction enrichments (199 events / 361 parties in the v0.40 baseline) that a fresh re-parse can't reproduce — the 7d audit JSON was never persisted, so the baseline DB is the only surviving record. |
| `provenance-change-report.mjs` | Read-only diff: compares `artworks.provenance_text_hash` (current harvest) against `provenance_parse_state` (last parse) or a `--baseline <db>` to classify artworks as unchanged / modified / new / removed and flag re-enrichment candidates. |
| `manual-corrections-2026-03-23.csv` | Manual corrections CSV: hand-verified fixes for parser artifacts (lot numbers parsed as years, missing transfer types, etc.). Applied by `reimport-snapshots.py` or writeback scripts. |

## Profiling & Diagnostics

| Script | Lang | Description |
|--------|------|-------------|
| `tests/profile-cross-filters.mjs` | Node | Profiles multi-filter vocab query performance with timing and `EXPLAIN QUERY PLAN`. |
| `tests/profile-db-space.mjs` | Node | Analyses table/column/index space usage via `dbstat`. |
| `analyse-railway-logs.sh` | Bash | Fetches Railway logs via CLI, passes to `.py` for analysis. |
| `analyse-railway-logs.py` | Python | Produces 7-section markdown report from Railway deployment logs. |
| `generate-session-trace.py` | Python | Generates debug traces from Claude Desktop MCP logs. |

## Operations

| Script | Lang | Description |
|--------|------|-------------|
| `RELEASE.md` | — | Full 3-phase release & deploy runbook (code push → DB upgrade → finalize). |
| `warm-cache.mjs` | Node | Post-deployment cache warming via Streamable HTTP. Uses `warm-cache-prompts.tsv`. |
| `warm-cache-local.mjs` | Node | Local cache warming via stdio transport. Same TSV, no running server needed. |
| `warm-cache-prompts.tsv` | Data | Tool call definitions used by both warm-cache scripts. |
| `insights-tui.mjs` | Node | TUI for reviewing and pruning `offline/INSIGHTS.md` entries. |

## Legacy (`legacy/`)

Scripts retained for reference but no longer part of any release path. Do not run as part of the v0.24+ pipeline.

| Script | Lang | Description |
|--------|------|-------------|
| `legacy/build-iconclass-db.py` | Python | Built the standalone `iconclass.db` from the CC0 Iconclass data dump + artwork counts from vocab DB. Iconclass moved to its own MCP service in v0.23.1 (`kintopp/rijksmuseum-iconclass-mcp`). Counts sidecar refresh now lives in that repo — see RELEASE.md Phase B-bis. |
| `legacy/generate-iconclass-embeddings-modal.py` | Python | Generated Iconclass notation embeddings on Modal. Same Iconclass-MCP split — embedding generation now belongs to that repo. |
| `legacy/test-iconclass-compliance.py` | Python | 40-case compliance suite (data integrity + MCP behaviour) for the standalone `iconclass.db`. Belongs with the Iconclass-MCP split above; kept here for reference only. |
| `legacy/generate-embeddings-outdated.py` | Python | Original non-streaming e5 artwork-embedding generator. |
| `legacy/generate-vocabulary-embeddings-modal.py`, `legacy/generate-description-embeddings-modal.py` | Python | e5 artwork / description embedding generators on Modal for the retired `embeddings.db`. |
| `legacy/generate-embeddings-mps.py` | Python | Local (Apple MPS) e5 artwork-embedding generator. |
| `legacy/delete_phantom_vec0_rowids.mjs` | Node | Cleaned phantom `vec_artworks` rowids left by the vec0 chunk allocator (#261) in `embeddings.db`. |
| `legacy/assemble-embeddings-release.py`, `legacy/slim-embeddings-db.py`, `legacy/trim-embedding-vocab.py` | Python | Assembled, slimmed and vocab-trimmed the retired `embeddings.db` for deploy. |
| `legacy/egemma2-text-compare.py` | Python | Blind comparison of e5 against EmbeddingGemma 2 text retrieval. Needs the retired `embeddings.db`. |
| `legacy/bench-vec0-filtered.mjs`, `legacy/bench-native-prefilter.mjs`, `legacy/bench-filter-limit-scaling.mjs` | Node | vec0 filtered-KNN benchmarks over e5 vectors. Need the retired `embeddings.db`. |
| `legacy/backfill-from-v23.1.mjs` | Node | One-time migration that carried supplementary columns forward from a v0.23.1 vocab DB into the v0.24 re-harvest. Not part of any current release path. |

### One-off harvest recovery

Finished recovery passes for a specific past harvest's gaps — idempotent, but obsolete now that newer harvests fix the underlying cause at source. Their repo-root anchor was bumped one level on archival so they still run from the repo root (`python scripts/legacy/<name>.py`).

| Script | Lang | Description |
|--------|------|-------------|
| `legacy/finish-v024-phase3.py` | Python | Replayed the remaining v0.24 Phase-3 work after the 2026-04-17 crash (temp-table JOINs in place of the O(N×M) correlated UPDATEs). |
| `legacy/materialize-artwork-hmo-ids.py` | Python | One-shot: populated `artwork_hmo_ids` (#253) into a pre-Phase-3-drops DB still carrying `linked_art_uri`. Done automatically on v0.25+ harvests. |
| `legacy/recover_245_dropouts.py` | Python | Re-parsed the four affected v0.26 dump dirs (post-Tier-1 parser + iconclass.db fallback), recovering 271 dropped vocab rows (#245). No network. |
| `legacy/recover_316_alias_places.py` | Python | Recovered label-less alias-stub places carrying an internal `schema:sameAs` to an already-loaded `id.rijksmuseum.nl` row (#316, Tier 2 of #245). |
| `legacy/recover_4_subject_mappings.py` | Python | Re-created the 4 subject `mappings` from the v0.26 orphan CSV whose vocab targets became live (after `extract-lido-subjects.py`). |
| `legacy/enrich-orphan-vocab-csv.py` | Python | Enriched `orphan-vocab-ids-v0.24.csv` with Phase-2 failure status + dump-side label lookup (v0.26 orphan triage). Read + CSV only. |

### One-off investigation probes

Read-only spikes whose findings already informed a now-locked decision (external-gazetteer suitability, dump quality, vocab cross-walks). Kept for reference / re-running the same analysis on a future harvest.

| Script | Lang | Description |
|--------|------|-------------|
| `legacy/compare-iconclass-sources.py` | Python | Compared Iconclass subjects from OAI-PMH vs Linked Art VisualItem over the Top-100 curated set (#203, closed). |
| `legacy/probe_group_altname_fuzzy_matches.py` | Python | Generated 6-tier fuzzy alt-name candidates (EDM prefLabels ↔ vocab labels) for groups/organisations (#268). → TSV. Feeds `apply_reviewed_altname_candidates.py`. |
| `legacy/probe_wikidata_creator_crosswalk.py` | Python | Pilot for #307: Wikidata cross-walk hit-rate on 21xxx creators lacking a direct Wikidata URI. |
| `legacy/probe_317_html_dumps.py` | Python | Quantified how many `rm-dump-*` `.nt` files are actually saved 404-HTML error pages (#317). |
| `legacy/probe_318_external_stubs.py` | Python | Located label-less Linked Art place stubs whose only pointer is an external `schema:sameAs` (#318); measured LIDO 2020 label coverage. |
| `legacy/probe-lido-dump.py` | Python | Exploratory streaming census of the 12 GB LIDO 2020 XML (tag paths, classification/role/event URIs, record count). |
| `legacy/build-gov-probe-input.py` | Python | Built the 200-row stratified probe-input + current-concordances CSVs for the GOV gazetteer investigation. |
| `legacy/probe-gov-overlap.py` | Python | Probed GOV (German historical gazetteer) overlap for the 200-row sample — MiniGOV bulk files + live API. |
| `legacy/probe-globalise-overlap.py` | Python | Pre-Stage-E sizing probe for GLOBALISE/ESTA gazetteer overlap with the v0.25 DB. |
| `legacy/probe-histogis-where-was.py` / `legacy/probe-histogis-coverage.py` / `legacy/probe-histogis-non-nl.py` | Python | HistoGIS (temporal polygon) coverage probes — point-in-polygon, QID-tag, and non-NL Central-European-stratified variants. |
| `legacy/probe-rce-funnel.py` / `legacy/probe-rce-name-search.py` | Python | RCE/Rijksmonument funnel diagnostic + name-search rescue probe for ungeocoded building-shaped Dutch places. |

### One-off provenance correction reverts + cleanup (#397)

Finished one-off passes that undid mis-firing LLM-structural corrections from the 2026-04-19 `event-reclassification` batch, after a full self-audit of each family (shared bug: free-form `reasoning` deliberated "no-split / no-reclassification" while the action bucket did the opposite). The reclassify families (`#87`/`#103`/`#104`) and the `#117` split were systematically wrong; the `#125`/`#99`/`#102` split families were mostly sound (44 of 64 reverted, 20 genuine kept); the party-add / field-edit families (`missing_*` / `#116` / `#119` / `#149`) were ~98% sound — only an 11-item defect tail was removed. Applied to the local DB 2026-06-18; each fixes the offending `provenance_enrichments` store rows so a future re-parse + reapply never re-applies the batch. Idempotent-safe (re-running aborts via their own guards — the work is gone). Backups live in `data/audit/{revert,cleanup}-*-backup-2026-06-18.json`. Run from the repo root (`node scripts/legacy/<name>.mjs [--apply]`).

| Script | Lang | Description |
|--------|------|-------------|
| `legacy/revert-87-phantom-batch.mjs` | Node | Reverted all 60 `#87` `phantom_event` suppressions (59/60 audited false; citation-only re-suppress test passed for zero) to their genuine PEG `transfer_type`, re-inserted one `merge_with_adjacent`-deleted event, deleted all 63 store rows. |
| `legacy/revert-103-104-reclassify.mjs` | Node | Restored 5 events deleted by wrong `#103` (alternative_acquisition) / `#104` (location_as_event) merges + repaired 2 clobbered locations; kept the 1 correct merge (`SK-A-372` seq 7). |
| `legacy/revert-117-bequest-splits.mjs` | Node | Un-split the 18 wrong `#117` (bequest_chain) splits (duplicate-owner / fabricated children) by deleting the 2 children and re-inserting the single PEG parent; kept the 13 legitimate citation-isolation + 2-transfer splits. |
| `legacy/revert-125-99-102-splits.mjs` | Node | Un-split 44 of 64 `#125` (multi_transfer) / `#99` (gap_bridge) / `#102` (catalogue_fragment) splits: 4 fabricated intermediates, 2 forward-dup "1960 transfer" children, 34 Mannheimer "Führermuseum" purpose-reifications, 4 borderline over-splits; kept 20 genuine (incl. `SK-A-4717`'s 6-way parser-merge fix). Children matched by segment text for multi-split artworks (`SK-C-1349`). |
| `legacy/cleanup-partyadd-fieldedit-397.mjs` | Node | Removed the 11-item defect tail from the party-add / field-edit families (otherwise ~98% sound): 10 stray llm-added receiver parties (6 "Führermuseum" + 4 duplicates of a rule-mapped party) + 1 wrong location (`BK-17110-B` Linz→The Hague). Deletes each party from `provenance_parties` + the `events.parties` JSON, strips re-addable `new_party` corrections from the store. |

**Durability guard.** The reverts above only delete store rows; the *source* audit JSONs (`data/audit/audit-event-*-v0.24-2026-04-19.json`) are frozen and still contain every reverted entry, so a `migrate-enrichments-to-store --structural` rebuild would silently resurrect the whole batch. `build-revert-denylist.mjs` captures exactly what the reverts removed (set-difference: source-audit candidates − surviving store entries) into `provenance-revert-denylist.json` (138 entries), which `runStructuralExtractor` consults to skip them. Regenerate **only against a corrected store**.

| Script | Lang | Description |
|--------|------|-------------|
| `build-revert-denylist.mjs` | Node | Generates `provenance-revert-denylist.json` — the `(object_number, sequence, issue_type)` of every structural op the #397/#408 reverts removed. `--dry-run` prints the per-`issue_type` summary. Run against a post-revert store. |
| `provenance-revert-denylist.json` | data | The committed denylist (138 entries) consulted by `runStructuralExtractor` at `--structural` build time. |

## Tests (`tests/`)

Run an individual test or probe with `node scripts/tests/<script>`. This directory is a mixed scratchpad: many files are one-off probes, feasibility checks, or historical diagnostics that would normally have lived in `/tmp`, but live here so project imports and Node's ESM resolver work reliably. A `test-*` filename does **not** imply CI ownership.

The maintained surface is `scripts/tests/tests.manifest.json` plus `scripts/tests/run.mjs`. The manifest classifies each Node `test-*.mjs` file by:

- `class`: `gate` (maintained CI gate), `smoke` (useful but DB/live/manual prerequisites), or `scratch` (expendable probe/history).
- `status`: `promoted`, `manual`, `scratch`, or `deprecated`.
- `requires`: structured prerequisites such as `dist`, `vocabDb`, `gemmaDb`, `network`, `server`, `apiKey`, and `manual`.

Uniform summaries and shared harness cleanup should apply to `gate` tests and newly promoted tests only. Scratch/manual/deprecated scripts are intentionally low-contract.

### npm suites

| Command | Runs |
|---------|------|
| `npm test` | `test-pure-functions.mjs` only (fast). |
| `npm run test:base` | Manifest `category=base` (`gate` class unit/core tests). |
| `npm run test:ci` | Manifest metadata check + manifest `class=gate` (`base` + `ci` categories). This is what GitHub Actions runs after build/typecheck/lint. |
| `npm run test:all` | `test:base` + `test-harvest-run-provenance.py` (Python). |
| `npm run test:track2` | Manifest `category=track2` (`smoke` class; needs DBs/built `dist` as documented per entry). |
| `npm run test:inscriptions` | `test-inscription-details.mjs` + `test-search-inscriptions.mjs` (need a built `dist/` + DB). |
| `npm run test:fixture` | `test-vocabdb-fixture.mjs`. |
| `npm run test:viewer-build` | `test-viewer-build.mjs`. |
| `npm run test:viewer-app` | `test-app-conformance.mjs` (needs `./dist`). |
| `npm run test:cli` | `test-cli.mjs` (needs `dist/` + DBs + live IIIF; excluded from `test:all`). |
| `npm run test:run` | Manifest default: `class=gate`. Use `node scripts/tests/run.mjs --class smoke` or `--class scratch` only when intentionally running those lower-contract scripts. |
| `npm run test:manifest-check` | Verifies every Node `test-*.mjs` has a manifest entry with valid class/status/runtime/requires metadata. |

### Test catalogue

| Script | Assertions | Description |
|--------|-----------|-------------|
| `run-all.mjs` | — | Deprecated wrapper around `run.mjs` (default `class=gate`); kept so old muscle-memory does not bypass the manifest. |
| `test-inspect-navigate.mjs` | 115 | Full inspect/navigate/poll viewer workflow |
| `test-http-viewer-queues.mjs` | 16 | HTTP cross-request viewerQueue persistence (requires server on :3000) |
| `smoke-v019-deprecated.mjs` | 25 | **DEPRECATED.** v0.19 feature smoke tests; predates v0.27 clusters A–F. Kept for reference. |
| `test-pure-functions.mjs` | 87 | Unit tests for exported pure functions |
| `test-fts-edge-cases.mjs` | — | FTS5 query escaping with tricky inputs |
| `test-new-filters.mjs` | 19 | v0.20 filters: creatorGender, creatorBornAfter/Before, expandPlaceHierarchy |
| `test-find-similar.mjs` | ~51 | All find_similar signal modes (Visual, Lineage, Iconclass, Description, Person, Place, Pooled). Requires `ENABLE_FIND_SIMILAR=true`. |
| `bench-find-similar.mjs` | — | Benchmark find_similar across diverse artworks to profile performance across signal profiles. |
| `bench-thread-count.py` | — | Benchmarks harvest-style Linked Art HTTP resolution at 8–16 threads (success rate, latency percentiles, throughput) against a fixed artwork sample. Used to tune harvest concurrency. |
| `bench-thread-count-low.py` | — | Same benchmark at 1–8 threads — checks whether the ~10 req/s server cap holds at lower concurrency. |
| `bench-iiif-download.py` | — | Benchmarks `iiif.micr.io` download throughput at concurrency N=1/4/8/16 over 400 random 1568px JPEGs split into 4 disjoint batches (disjoint avoids edge-cache inflation). Needs the vocab DB; run via `uv run --with requests …`. |
| `iiif-pct-check.py` | — | Probes whether `iiif.micr.io` honours `pct:` region requests by decoding each crop's actual JPEG dimensions — distinguishes correct-crop / silently-returned-full / 400. Resolves a real image via `--id` or `objectNumber`→`iiif_id` from the vocab DB (default `SK-C-5`). Stdlib-only; hits live IIIF; exit 0/1 on a PASS/FAIL verdict. Also measures the server's unadvertised `/max/` size cap. Guards `inspect_artwork_image`'s reliance on `pct:` cropping. |
| `test-attribution-qualifiers.mjs` | ~5 | Verifies `attributionQualifier` extraction from Linked Art `assigned_by[].classified_as`. |
| `test-provenance-parser.mjs` | ~39 | Unit tests for Layer 1 provenance parser functions (splitEvents, classifyTransfer, parseDate, parsePrice, etc.) |
| `test-provenance-peg.mjs` | ~45 | Tests for PEG parser (Layer 1) + interpretation (Layer 2) + temporal bounds. |
| `test-provenance-search.mjs` | ~76 | Integration tests for `search_provenance` tool: party lookup, transfer type filters, date ranges, cross-references, parse audit. |
| `test-query-plans.mjs` | 200+ | EXPLAIN QUERY PLAN validation — asserts the optimizer never uses `idx_mappings_field_vocab` as a covering-scan driver. |
| `test-viewer-build.mjs` | — | Validates bundled viewer HTML is self-contained (no CDN dependencies) and within size budget. |
| `audit-schemas.mjs` | — | Schema audit: checks all outputSchemas for structural risk factors (anyOf/oneOf, $ref/$defs, nesting depth). |
| `validate-vocab-db.mjs` | — | Comprehensive vocab DB structure & integrity validation (13 checks: integrity, tables, FTS5, FK integrity, importance, server compat, etc.) |
| `generate-similarity-review.deprecated.mjs` | — | **DEPRECATED.** Multi-call per-mode review predates v0.27 — `find_similar` no longer accepts `mode` and produces a 9-channel HTML page in one call. Kept for reference; do not run. |
| `survey-persons.mjs` | — | Quick survey of `depictedPerson` vs `aboutActor` coverage. |
| `survey-persons-comprehensive.mjs` | — | Comprehensive 120-name survey across 12 categories. |
| `profile-cross-filters.mjs` | — | Cross-filter performance profiling |
| `profile-db-space.mjs` | — | DB space analysis |
| `test-classify-path.py` | 39 | Python unit tests for `discover-linked-art-schema.py`'s `classify_path()` — covers the context-aware `EVIDENCE_DATA_PARENTS` rule (#275), the multilingual `notation`/`@language`/`@value` scaffolding rule, and regression coverage of the v0.24 extractor paths added 2026-04-26. |

### Hermetic & unit tests (CI core)

Imported from `dist/` or run against in-memory SQLite — no `data/` access. These are the manifest `class=gate` tests used by `npm run test:base`/`test:ci`/`test:all`.

| Script | Description |
|--------|-------------|
| `test-inscription-parser.mjs` | Unit tests for the inscription parser (`src/inscriptions.ts`, #383). Imports from `dist/`. |
| `test-lru-cache.mjs` | Unit tests for `lruGetOrCreate` (#79). |
| `test-origin-validation.mjs` | Unit tests for the `/mcp` Origin allowlist helpers (`src/utils/origin.ts`). |
| `test-text-query-dsl.mjs` | Tests for `compileTextQuery` — the `textQuery` DSL → FTS5 MATCH compiler (#363). |
| `test-usage-stats-perinput.mjs` | Unit test for the #378 slow-query `UsageStats` instrumentation (per-input histograms, LRU-capped map). In-memory. |
| `test-inflight-cache.mjs` | Unit test for `getOrComputeWithInflight` (#378 Step 4) — cache + in-flight de-dup behind `semantic_search`. |
| `test-provenance-enrichment-store.mjs` | Hermetic tests for the content-addressed enrichment store. In-memory SQLite. |
| `test-enrichment-review-html.mjs` | Tests for the enrichment review HTML generator (chain-of-thought leak suppression, etc.). |
| `test-provenance-change-report.mjs` | Fixture-based unit tests for `provenance-change-report.mjs`'s pure diff function. In-memory. |
| `test-response-shape.mjs` | Unit tests for `buildContentBlocks` (`src/utils/responseShape.ts`). |
| `test-warnings-rendering.mjs` | Unit tests for `mirrorWarningsToText` — the single warnings→`content[].text` path. |
| `test-audit-name-collision.mjs` | Unit tests for `buildNameIndex`/`findShapeCollisions` in the schema-audit harness (primitive-array self-collision fix). |
| `test-placetype-labels.mjs` | Unit tests for `placetypeLabels` (`src/placetypeLabels.ts`). |
| `test-oai-deletions.mjs` | Unit test for OAI-PMH deleted-record surfacing (`header @status="deleted"`, #394). |
| `test-vocabdb-fixture.mjs` | Hermetic characterization tests for `VocabularyDb` (plans/003): a tiny synthetic fixture DB locks in core query-builder behaviour. |
| `test-transcription-vectors.mjs` | `semantic_search_transcriptions` on synthetic vectors with a stub query model: ranking, passages, filters, `depicts`, docs. Needs `dist/`. |
| `test-search-transcriptions.mjs` | Word folding, query syntax, `build-transcriptions-db.mjs` and `search_transcriptions` on fixture DBs. Needs `dist/`. |
| `test-cli-usage.mjs` | CLI argument handling on the fixture DB: per-verb `--max` mapping, unknown/missing flags → exit 2, every `--help` example passes `--show-call`. Needs `dist/`. |
| `test-cli-render.mjs` | CLI output contract on the fixture DB: JSONL/`--json`/`--table`/`--fields`/`--stdin`, stderr counts and `note:` lines. Needs `dist/`. Shares `cli-fixture.mjs` with `test-cli.mjs`. |
| `test-harvest-run-provenance.py` | Python unit tests for the harvest run-provenance helpers in `harvest-vocabulary-db.py` (#230). |
| `test-embed-transcriptions.py` | Python test of `embed-transcriptions-modal.py` with a stub for Modal and the model: only images the builder kept get vectors, and one whose rights have closed loses them at the next build. Needs numpy, node and `./dist`. |

### Integration, smoke & query-plan tests

Boot `dist/index.js` over stdio (or assert `EXPLAIN QUERY PLAN` shape). Most need a built `dist/`; the smoke tests need `data/` DBs.

| Script | Description |
|--------|-------------|
| `test-cli.mjs` | Smoke test for the headless CLI (`cli.mjs`, #368): spawns it over cold stdio, asserts output shapes + exit codes. |
| `test-app-conformance.mjs` | MCP Apps metadata/conformance for the artwork-viewer (resource mime / `_meta.ui`, render-tool `resourceUri`, app-only visibility). |
| `test-inscription-details.mjs` | Smoke: `get_artwork_details` surfaces `parsedInscriptions` + `inscriptionSummary` (#383). Needs DB. |
| `test-search-inscriptions.mjs` | Smoke: `search_inscriptions` runtime (#383). Needs `dist/` + DB. |
| `test-title-variants.mjs` | Smoke: `get_artwork_details` surfaces `title_variants[]` (Night Watch's 6 variants). |
| `test-parent-grouping.mjs` | Smoke: `parents` + `childCount` + children preview; `findParentGroupings` input-set restriction. |
| `test-related-objects.mjs` | Smoke: `relatedObjects[]` peer relations (v0.27 cluster E, #296 — the 3 related-variant labels). |
| `test-track2-mcp.mjs` | End-to-end MCP smoke for the Track-2 wirings (title_variants, artwork_parent + `groupBy=parent`, related_objects). |
| `test-creator-vocabid.mjs` | #364 regression: `search_artwork({creator: <vocabId>})` numeric-vocabId match. |
| `test-attribution-same-row.mjs` | Same-row attribution: `creator`+`attributionQualifier` (#349) and `creator`+`productionRole` (#357) evaluate against the SAME production row. |
| `test-stats-provenance-plan.mjs` | Query-plan guard: `collection_stats` `hasProvenance` driver optimisation. |
| `test-stats-unfiltered-provenance-plan.mjs` | Query-plan guard: unfiltered `collection_stats` provenance dims must not wrap WHERE in `artwork_id IN (…)` (#378 REC #2). |
| `test-stats-field-shape-plan.mjs` | Query-plan guard: `collection_stats` vocab dims pick the mappings-field access shape by candidate-set size (`STATS_INDEX_THRESHOLD`, #378 Step 3). |
| `test-collection-stats-tier1.mjs` | plan 018 Tier 1: productionRole/profession/birth+death-place dims+filters, gender, creator birth decade/century. |
| `test-collection-stats-tier2.mjs` | plan 018 Tier 2: parseMethod/unsold/uncertain/gap/crossRef filters, partyRole dim+filter, exhibition filter. |
| `test-collection-stats-tier3.mjs` | plan 018 Tier 3: placeType dim+filter, `has*` boolean filters. |
| `test-runtime-additions.mjs` | plan 021: `unused` person filter, `extentText` opt-in, productionPlace recall. |

### v0.25 Stage A audit probes

Live-LA-API probe scripts used during the 2026-04-26 v0.25 schema-decisions session. Reusable for any per-path validation needed during Stage B implementation or future audit cycles.

| Script | Lang | Description |
|--------|------|-------------|
| `probe-motivated-by.py` | Python | Fetches Linked Art records and dumps `produced_by.part[].assigned_by[].motivated_by[]` payloads (S5 evidence-type characterisation). Pass object numbers as args. |
| `aggregate-probe.py` | Python | Aggregator for `probe-motivated-by.py` output: counts per object type, per AAT classification code, per bare-string variant. |
| `inspect-suspicious-paths.py` | Python | Characterises the audit's suspicious IGNORED paths (notation as multilingual labels, `used_specific_object` as catalogues raisonnés AAT 300026061, `equivalent[]` as authority IDs). Handy for any future audit-output triage. |

