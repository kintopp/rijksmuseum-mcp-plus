# Release & Deploy Sequence

A release combines code changes, DB updates, and a GitHub release tag. The full sequence is below. Allow ~30 min start-to-finish assuming fast network for asset upload.

## Phase 0: Pre-flight (do this even if you have a state memo — commits may have landed since)

1. **Verify commits to ship:**
   ```bash
   git log origin/main..HEAD --oneline
   ```
   Confirm every commit is intentional for this release. Unexpected commits? Cherry-pick or wait.

2. **Verify untracked files:**
   ```bash
   git status --short
   ```
   Every untracked file must be intentionally held back (one-off scripts, drafts, etc.). Confirm ambiguous cases with the user before pushing.

3. **Cross-check release notes against source of truth.** Grep the notes for every numeric claim (counts, sizes, phantom-record counts, row totals) and verify each against the actual artifact — script comments, `collection_stats`, `ls -lh`, `sha256sum`. A typo here becomes a permanent part of the published release.

4. **Dump current Railway env:**
   ```bash
   railway variables --service rijksmuseum-mcp-plus --json
   ```
   Note any dead references (URLs for split-out services, stale paths, etc.). Plan to delete them alongside a DB swap to save a redeploy cycle. Also note the current `*_DB_URL` values so you have a rollback target.

## Phase A: Code (safe, backward-compatible)

1. **Push code to `main`** — Railway auto-deploys. Code must have backward compat guards for any new DB columns so the server works with the old DB until the DB is upgraded.

2. **Wait for the code deploy and confirm healthy.** Deploys typically complete in **60–90s**; the 360s healthcheck timeout is an upper bound, not an expected wait. Poll:
   ```bash
   curl https://rijksmuseum-mcp-plus-production.up.railway.app/health
   curl https://rijksmuseum-mcp-plus-production.up.railway.app/ready
   ```
   `health` returning `{"status":"ok","version":"0.XX.0",...}` proves new code boots against the old DB — i.e. backward-compat guards hold. `/ready: warm` additionally proves the ONNX model loads and the vocab DB's FTS/mappings/artworks pages read cleanly.

   `/ready` does **not** cover the KNN paths — check those explicitly, since a v0.XX-only column ref there fails only at query time:
   ```bash
   RIJKS=https://rijksmuseum-mcp-plus-production.up.railway.app/mcp
   npm run cli -- --http $RIJKS semantic "winter landscape" --max 3                  # pure vec0 KNN
   npm run cli -- --http $RIJKS semantic "winter landscape" --type painting --max 3  # filtered KNN
   ```
   Both must return results. Expect ~8s on the first call and a few seconds on the second (cold page-in, once per process each). A broad filter (`--type print`, ~420K candidates) is the slowest cold filtered path — watch it against the `/mcp` 30s timeout.

## Phase B: DB upgrade (destructive production action — always ask for confirmation)

> **Timing warning: Between swapping the vocab and Gemma DBs, semantic_search, multimodal_search and find_similar's Description channel return silently-wrong results.** gemma.db's art_ids are resolved against one vocab build (`version_info.vocab_db_built_at`) and do not align with a new harvest's rows (≈99% mismatch). Example: after a vocab-only swap, an art_id still holds the vector for "Moonlit River Landscape with Fishermen", but reconstructSourceText pulls the new title for that art_id — e.g. "Griekse klederdracht". Rebuild gemma.db against the new vocab DB (`scripts/build-gemma-db.py`) and do both swaps **back-to-back**. Do not demo, announce, or leave the server idle in this window.

### Shell quoting: `railway ssh` + zsh

**Prerequisite — load the SSH key into the agent first.** A non-interactive shell starts with an empty ssh-agent, so `railway ssh` fails with `Permission denied (publickey)` (+ an `ssh_askpass` error) even though the key is registered (`railway ssh keys list` shows it). Run `ssh-add --apple-load-keychain` (macOS) to populate the agent from the Keychain, then retry. Confirm with `ssh-add -l`.

`railway ssh --service <name> -- <cmd>` runs `<cmd>` inside the container, but zsh expands globs on the **local** shell first. Unmatched globs abort the whole command line with `no matches found` — and with `&&` chaining, the error may come from the second command while the first silently succeeded. Two safe patterns:

```bash
# Safe: literal paths only
railway ssh --service rijksmuseum-mcp-plus -- mv /data/vocabulary.db /data/vocabulary.db.bak

# Safe: wrap remote globs in sh -c with single-quoted payload
railway ssh --service rijksmuseum-mcp-plus -- sh -c 'ls -la /data/vocabulary*'

# To list /data safely without globs:
railway ssh --service rijksmuseum-mcp-plus -- ls -la /data/
```

Never chain `&&` across two `railway ssh` calls if one uses a local glob — verify each step independently instead.

### For each DB that changed

DBs on this server's Railway volume: vocabulary, gemma and, optionally, transcriptions. (Iconclass moved to a separate service in v0.23.1 — see Phase B-bis.) gemma.db is **not** a public release asset (Rijksmuseum clearance pending): it lives in the private Railway bucket and `GEMMA_DB_URL` is a presigned link — see "Gemma only" below.

**Pre-publish backfills (vocabulary.db only).** Run idempotent backfills against the freshly harvested local DB *before* compression so the curated state is baked into the released `.db.gz`:

```bash
# Theme English labels (top-100 by DF) — see #300, scripts/README.md "Enrichment & Backfill"
python3 scripts/backfills/2026-05-01-apply-theme-en-labels.py --apply

# Coord-method authority audit-trail — see scripts/geocoding/backfill_coord_method_authority.py
python3 scripts/geocoding/backfill_coord_method_authority.py --apply

# Curated VEI additions: authority concordances discovered out-of-band that
# the harvest pipeline didn't surface (e.g. Wikidata QIDs found via online
# research after the dump was made). Source: data/backfills/curated-vei-additions.csv.
# MUST run before promote_snapshot_backfill_to_authority.py so the new
# concordances are visible when that script checks VEI for authority backing.
python3 scripts/geocoding/apply_curated_vei_additions.py

# Tier-correction: promote 'v0.25-snapshot-backfill:*' rows whose underlying
# authority is verifiable in vocabulary_external_ids from coord_method='inferred'
# to 'deterministic'. The snapshot prefix on coord_method_detail is preserved as
# an honest provenance breadcrumb. ~2,000 rows in v0.30; idempotent (no-op when
# nothing to promote).
python3 scripts/geocoding/promote_snapshot_backfill_to_authority.py

# Strict 'Rijks-supplied IDs only' coord backfill (3,547 places: 3,130 TGN-RDF + 417
# Wikidata-P625). Reads data/tgn-rdf-rijks-tgn-authoritative.csv and
# data/tgn-rdf-rijks-wikidata-coords.csv. Writes lat/lon + coord_method/_detail
# only — does NOT touch external_id (left as the harvest set it).
python3 scripts/geocoding/apply_rijks_authority_coords.py

# Phase-2-extended: promote 'inferred + reconciliation' rows that have a
# Rijks-supplied Wikidata QID in VEI (but were never in the TGN-RDF
# discrepancies CSV because they have no TGN equivalent). Fetches Wikidata
# P625 with on-disk cache (data/inferred-rijks-wikidata-coords.csv).
# ~430 promotions in v0.30; idempotent; --skip-fetch uses cache only.
python3 scripts/geocoding/promote_inferred_via_rijks_wikidata.py

# Phase-2-extended (TGN edition): the same pattern, but for places with a
# Rijks-supplied TGN ID. Targets 'inferred + reconciliation' rows whose TGN
# concordance is verifiable in the Rijksmuseum dump (filters out
# reconciliation-introduced TGN IDs). Fetches TGN-RDF via parallel sessions
# in batch_geocode.geocode_getty_rdf. Cache: data/inferred-rijks-tgn-coords.csv.
# ~2,770 promotions in v0.30; idempotent; --skip-fetch uses cache only.
python3 scripts/geocoding/promote_inferred_via_rijks_tgn.py

# NULL-coord TGN geocode: ~2,962 place rows with coord_method IS NULL that
# carry a Rijks-supplied TGN ID in vocabulary_external_ids but were never
# geocoded by any previous pass (all prior scripts required a pre-existing
# coord). Cross-checks TGN ID against the Rijks place dump (filters out
# reconciliation-introduced IDs). Writes deterministic/tgn_rdf_direct; MUST
# run before strip_non_authority_coords.py. Cache:
# data/null-coord-rijks-tgn-coords.csv. Idempotent; --skip-fetch uses cache.
python3 scripts/geocoding/promote_null_coord_via_rijks_tgn.py

# Aggressive NULL-detail recovery: for the ~4,549 rows that are
# coord_method='inferred' with NULL coord_method_detail (legacy pre-audit-trail
# coords with no provenance), check whether ANY Rijks-supplied authority in VEI
# (Wikidata, TGN, GeoNames) can provide a coord. If yes, overwrite the existing
# coord with the authority value and tier-promote to 'deterministic'. ~186
# promotions in v0.30; the rest are stripped by the next script.
# Cache: data/null-detail-authority-coords.csv. Reads GEONAMES_USERNAME from .env.
python3 scripts/geocoding/promote_null_detail_via_authority.py

# Areal flag for places where TGN's RDF response confirmed no centroid AND
# the placetype is non-settlement (Branch D of the original revalidate_tgn_rdf
# logic, applied to the no_coords rows that promote_inferred_via_rijks_tgn.py
# skipped silently). 9 rows in v0.30: city squares, capes, lakes, etc.
# Idempotent.
python3 scripts/geocoding/apply_tgn_areal_flag.py

# Curated label corrections: typos / spelling errors that originate in
# Rijksmuseum's source data and survive harvests. Source:
# data/backfills/curated-label-corrections.csv. Currently 1 row in v0.30
# (Boxburghshire -> Roxburghshire). Safety: refuses to overwrite if
# DB's current label doesn't match the recorded old_label.
python3 scripts/apply_curated_label_corrections.py

# Curated coord corrections: rows promoted to a specific authority tier
# (e.g. 'wikidata_p625') whose lat/lon was never updated to match the
# authority. These rows stay in their authority tier; only the coord is
# corrected.
# Source: data/backfills/curated-coord-corrections.csv. Currently 3 rows in v0.30.
python3 scripts/geocoding/apply_curated_coord_corrections.py

# FINAL STEP — two-tier geo policy: strip lat/lon AND coord_method from
# EVERY place whose coord_method is not 'deterministic' (i.e. not traceable
# to a Rijks-supplied authority ID). This wipes the entire 'inferred' tier
# (WHG / Wikidata / Pleiades reconciliations, parent/city fallbacks, country
# centroids) and the small 'manual' centroid tier — too many of those coords
# were confidently wrong (homonym collisions, areal entities reduced to a
# point, POIs on a city centroid). Also clears orphan coord_method_detail
# strings left on NULL-coord rows by backfill_place_geo_from_v025.py
# (~3,499 of them). After this the DB has just two states: 'deterministic'
# (kept) and NULL (unenriched). ~3,042 coord rows stripped vs the pre-strip
# v0.30 build; coverage settles around the deterministic share (~56% of
# places). vocabulary_external_ids rows are preserved so a future authority
# publication re-geocodes these places automatically on the next harvest.
# Idempotent. MUST run last.
#
# NOTE: this makes the upstream 'inferred'-producing steps effectively
# no-ops (their output is wiped here) — the MANUAL_CENTROID slot in
# enrichment_methods.py, backfill_place_geo_from_v025.py, the
# 'inferred'-leaving paths in promote_inferred_via_rijks_{tgn,wikidata}.py,
# etc. They're left in the chain for now; a follow-up should prune the dead
# ones. (apply_curated_place_overrides.py + curated-place-overrides.csv were
# pruned 2026-05-11 — the first such follow-up.)
python3 scripts/geocoding/strip_non_authority_coords.py
```

Each script is idempotent — re-running on an already-backfilled DB updates 0 rows.

**Gemma only — rebuild against the deployed vocab DB, upload to the private bucket.**
```bash
~/miniconda3/envs/embeddings/bin/python scripts/build-gemma-db.py --out data/gemma-<rel>.db
gzip -k data/gemma-<rel>.db
railway bucket credentials --bucket rijksmuseum-private-assets --json > creds.json   # chmod 600; never commit
~/miniconda3/envs/embeddings/bin/python scripts/upload-private-asset.py \
  --creds creds.json --file data/gemma-<rel>.db.gz --key gemma/<rel>/gemma.db.gz --url-out url.txt
```
`url.txt` holds a 7-day presigned link for `GEMMA_DB_URL` (step 6 below, instead of a GitHub release URL).
Skip step 4 for gemma.db. The build script asserts per-table and coarse-chunk counts itself.

**Transcriptions only — build, upload to the private bucket.** Independent of the vocab and Gemma swaps: rows are keyed on object number.
```bash
npm run build
node scripts/build-transcriptions-db.mjs --texts <transcriptions>.jsonl --labels <labels>.csv \
  --works <printed-document-candidates>.csv --out data/transcriptions-<rel>.db
# Vectors for semantic_search_transcriptions (Modal A10G; --dry-run first shows how much is new).
# Needs data/vocabulary.db and data/inscription-embed-text.db. Skip it, and that tool does not register.
# It covers the images the builder kept, so --works above decides the rights for both searches.
~/miniconda3/envs/embeddings/bin/modal run scripts/embed-transcriptions-modal.py --db data/transcriptions-<rel>.db
gzip -k data/transcriptions-<rel>.db
railway bucket credentials --bucket rijksmuseum-private-assets --json > creds.json   # chmod 600; never commit
~/miniconda3/envs/embeddings/bin/python scripts/upload-private-asset.py \
  --creds creds.json --file data/transcriptions-<rel>.db.gz --key transcriptions/<rel>/transcriptions.db.gz --url-out url.txt
```
First time only: set `TRANSCRIPTIONS_DB_PATH=/data/transcriptions.db`; without it the file lands on the container filesystem and downloads again on every deploy.
Then follow steps 5 and 6 below with `<db-file>` = `transcriptions` and `TRANSCRIPTIONS_DB_URL` = `s3://<bucketName>/transcriptions/<rel>/transcriptions.db.gz`, where `<bucketName>` is the value in creds.json. The server signs that URL itself with its `S3_*` variables.
Verify: `tools/list` includes `search_transcriptions`, and `search_transcriptions({contains: "printed text"})` reports the expected `transcribedImages`. With vectors, `tools/list` also includes `semantic_search_transcriptions`.

**Completeness gate (BLOCKS deploy — run before compressing any DB).** A regenerated DB must match
the *shape* of the one it replaces, not just look internally valid:
- **Size sanity.** Compare `ls -lh` of the new DB to the deployed asset. An unexplained delta (the
  v0.70 main-only DB was 383 MB gz vs ~595 historical) is a **STOP** — diff the table inventory, do
  not rationalize it.
- **Table inventory + row counts.** `sqlite_master` table list and per-table `COUNT(*)` must match the
  deployed DB (gemma: `gemma_{metadata,images,descriptions}_vectors` == `version_info.{metadata,image,description}_count`).
- **`version_info` keys.** Must carry every key the deployed DB has (gemma: a missing `description_count`
  means find_similar's Description channel will be empty).
- **Provenance alignment.** `vocab_db_built_at` must equal the deployed `vocabulary.db` `version_info.built_at`
  (else art_ids mismatch).
- **Local smoke.** `GEMMA_DB_PATH=data/gemma-<rel>.db node scripts/tests/test-mcp-smoke.mjs` passes
  (it pins the Description channel non-empty).

```bash
# 3. Compress (locally) and record SHA-256 — only AFTER the completeness gate passes
gzip -k -f data/<db-file>.db
shasum -a 256 data/<db-file>.db.gz

# 4. Create GitHub pre-release with the asset (provides download URL)
# Notes: draft them outside the repo; never keep a RELEASE_NOTES file in the working tree.
gh release create v0.XX --prerelease data/<db-file>.db.gz \
  --title "v0.XX" --notes-file <path-outside-repo>/RELEASE_NOTES_v0.XX.md

# 5. Remove old DB + journal siblings from Railway volume.
#    The .db-wal and .db-shm files MUST be removed alongside the .db — see "WAL/SHM gotcha" below.
railway ssh --service rijksmuseum-mcp-plus "rm -f /data/<db-file>.db /data/<db-file>.db-wal /data/<db-file>.db-shm"

# 5b. (Optional) Delete any dead env vars now — `variable delete` does NOT trigger a deploy,
#     so bundle these here to piggy-back on the step 6 deploy.
railway variable delete <DEAD_VAR> --service rijksmuseum-mcp-plus

# 6. Update the DB URL env var (this triggers the one automatic redeploy + download)
#    Use `railway variables --set` or the MCP set-variables tool.
railway variables --set "<DB_URL_VAR>=https://github.com/kintopp/rijksmuseum-mcp-plus/releases/download/v0.XX/<db-file>.db.gz" \
  --service rijksmuseum-mcp-plus

# 7. Verify (see "Verification queries" below)
```

**Steps 5+6 are both required.** `ensureDb()` checks for a validation table, not DB version. If the old DB exists and passes validation, the download is skipped regardless of the URL. The old DB must be removed first. The running server keeps serving from the unlinked inode (open file descriptors keep the file alive on disk until the process exits) until the new container replaces it — so the `rm` is safe under live traffic.

**Why `rm` and not `mv → .bak`:** Railway's `/data` volume is 4.6 GB. Keeping a `.bak` of vocab (1.9 GB) alongside the new vocab + existing embeddings peaks at ~4.9 GB and overflows. Rollback target is the previous version's GitHub release URL (see Fallback below), not a local `.bak`.

**WAL/SHM gotcha** (v0.40 swap repro, 2026-05-19): A bare `rm /data/vocabulary.db` leaves `vocabulary.db-wal` and `vocabulary.db-shm` behind. When the new container downloads `vocabulary.db.gz` and SQLite opens the result, it finds the orphaned journal, tries to replay its frames against the fresh pages (whose page checksums don't match the journal headers), and bails with `"database disk image is malformed"` — even though the new DB itself is intact (`PRAGMA integrity_check` ⇒ `ok`, SHA-256 matches the published asset). Symptom: `/ready` returns warm (only embeddings warmed) and `/health` shows the new version, **but `tools/list` is missing every vocab-DB-dependent tool** (`collection_stats`, `find_similar`, `search_persons`, `search_provenance`); `db[vocab]: dbSize=0.0MB` in the memory snapshot. Recovery: `rm -f /data/<db-file>.db-wal /data/<db-file>.db-shm`, then `railway redeploy`.

**One DB at a time.** Complete steps 5–7 for one DB, confirm it is healthy, then start the next. Do not remove multiple DBs before verifying the first upgrade succeeded. BUT do not linger — the intermediate-window warning above applies.

**Railway `variable delete` quirks** (learned 2026-04-20):
- Does **not** accept `--skip-deploys` (exits with `unexpected argument '--skip-deploys' found`).
- Does **not** trigger a redeploy. The variable leaves the running container's environment only on the next redeploy from another cause.
- Practical consequence: delete dead vars in step 5b above so the step 6 `set` triggers the one productive deploy.

### Verification queries

Run these after each DB swap's deploy completes:

**First, confirm the vocab DB actually opened** (catches the WAL/SHM gotcha and any other open-time failure):
```bash
curl -sS -X POST https://rijksmuseum-mcp-plus-production.up.railway.app/mcp \
  -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' \
  | grep -oE '"name":"[a-z_]+"' | sort -u | wc -l
```
- Expected: **16** (13 standard + 3 app tools, as of v0.70 — `search_inscriptions` brought it to 16; re-confirm against the previous deploy's count each release, the number grows). Anything *fewer* than the prior deploy means a vocab-DB-dependent tool failed to register — almost always a sign the DB handle didn't open. Check `railway logs --service rijksmuseum-mcp-plus --since 5m | grep -i "malformed\|vocab"` for the cause before doing anything else.

**Vocab DB swap verification:**
```
collection_stats(dimension: "type")
```
- Confirm `Total artworks: <N>` matches the release-notes count exactly (e.g. 833,432 for v0.24; 834,435 for v0.30 and v0.40).
- For v0.24+ specifically: `collection_stats(dimension: "categoryMethod")` returns the enrichment-audit-trail dimension. A pre-v0.24 DB rejects the dimension entirely, so this is a definitive v0.24-or-later check.

**Gemma DB swap verification.** Verify by **ranking + a feature discriminator, NOT an absolute
similarity value** — a full regen re-encodes every vector, so absolute scores drift globally (~0.004 in
v0.70) and the score also depends on the query-encoder version. A stale absolute value caused a false
"old DB still serving" alarm in the v0.70 swap.
1. **Metadata index — ranking.** `semantic_search(query: "moonlit harbor with ships")` → the top hits are moonlit
   harbour/river scenes. Topically unrelated hits (e.g. "Griekse klederdracht") mean the art_ids are mismatched —
   the new DB hasn't landed; re-check `/data/gemma.db` size + timestamp via `railway ssh`.
2. **Main index — change discriminator** (only if the regen changed the source text, e.g. the #383 strip):
   pick a query that exercises the change and confirm prod matches the NEW local DB, not the old. v0.70 strip:
   `semantic_search("verzamelaarsmerk collector mark stamp Lugt verso")` tops at **~0.83** (stripped) vs **~0.91**
   (old, boilerplate baked in).
3. **Description channel** (catches a gemma.db without `gemma_descriptions_vectors`): `find_similar(objectNumber: "SK-C-5")`
   must show **`Description: N`** with N > 0 in its channel summary. `Description: 0` means the desc index didn't load.
- Note: MCP schemas are `.strict()` — do **not** pass `limit`/`topK` args; semantic_search returns 15 by default.

**Health polling during cutover:** expect a ~60–90s window of `/health` timeouts while the new container fetches and decompresses the gz (gemma is ~1.6 GB gz → ~2.4 GB uncompressed). After that window, `/health` + `/ready` should return steadily.

### Fallback if download fails

There is no local `.bak` to restore (see "Why `rm` and not `mv → .bak`" above). The rollback target is the **previous version's GitHub release URL**:

```bash
railway variables --service rijksmuseum-mcp-plus \
  --set "<DB_URL_VAR>=https://github.com/kintopp/rijksmuseum-mcp-plus/releases/download/<previous-tag>/<db-file>.db.gz"
```
The env-var change triggers one redeploy that downloads the previous version. Slower than a `.bak` swap (~5 min download for vocab, ~6 min for gemma) but reliable. Backward-compat guards in the code keep the older DB functional under the newer server.

**Reminder: this is a destructive production action. Always ask the user for confirmation before steps 5 and 6.**

## Phase B-bis: Iconclass counts sidecar push (separate service)

Iconclass moved out in v0.23.1 — `lookup_iconclass` was removed and the standalone server `kintopp/rijksmuseum-iconclass-mcp` (live at `https://rijksmuseum-iconclass-mcp-production.up.railway.app/mcp`) handles all Iconclass queries now. The 3.2 GB main `iconclass.db` is owned by that repo and rarely changes.

What this server still owes after a vocab harvest: a fresh ~1.4 MB `iconclass-counts.db` sidecar so the Iconclass server can report up-to-date Rijksmuseum artwork counts per notation. Run from the **iconclass repo**, not this one:

```bash
cd /Users/bosse0000/Documents/GitHub/rijksmuseum-iconclass-mcp
python scripts/export-collection-counts.py \
  --vocab-db /Users/bosse0000/Documents/GitHub/rijksmuseum-mcp-plus/data/vocabulary.db \
  --output data/rijksmuseum-counts.csv
python scripts/build-counts-db.py --counts-csv data/rijksmuseum-counts.csv

gh release upload counts-latest data/iconclass-counts.db --clobber \
  --repo kintopp/rijksmuseum-iconclass-mcp
```

`counts-latest` is a dedicated rolling release tag whose sole asset is the current sidecar; the Iconclass server's Railway deploy picks it up via `COUNTS_DB_URL`. Sidecar build is near-instant.

`scripts/legacy/build-iconclass-db.py` and `scripts/legacy/generate-iconclass-embeddings-modal.py` in *this* repo are legacy artifacts from before the split — kept for reference, no longer part of any release path.

## Phase C: Finalize release

9. **Promote pre-release to final and mark as Latest:**
   ```bash
   gh release edit v0.XX --prerelease=false --latest
   ```

10. **Move the `latest` rolling tag.** `gh release create` creates the new version tag on GitHub only — it is **not** fetched locally until you ask for it. Trying to move `latest` without a fetch fails with `fatal: Failed to resolve 'v0.XX' as a valid ref`.
    ```bash
    git fetch origin --tags           # required — pulls the remote-only v0.XX tag
    git tag -f latest v0.XX
    git push -f origin latest         # force-push of a tag, authorized per this runbook
    ```

11. **Verify release flags.** Note `isLatest` is **not** a field in `gh release view --json`. Use the REST API:
    ```bash
    gh release view v0.XX --json tagName,isPrerelease
    gh api repos/kintopp/rijksmuseum-mcp-plus/releases/latest --jq '.tag_name'
    # should print v0.XX
    ```

12. **Attach the skill bundles.** Every release carries the current `.skill` and `.zip`, which take their `metadata.version` from `package.json`, so a version bump needs `npm run build:skill` and a commit of the result (`test-skill-bundle.mjs` fails otherwise). The same build stamps the version into the manifests of the two plugin zips in `plugin/`, which is what makes existing plugin installs pick up the release.
    ```bash
    gh release upload v0.XX skill/rijksmuseum-mcp-plus.skill skill/rijksmuseum-mcp-plus.zip
    ```

13. **Update version references:**
    - `package.json` (usually pre-bumped in Phase A push)
    - `MEMORY.md` Project State line → shipped
    - `MEMORY.md` Current Versions → add as current, demote prior
    - `completed-work.md` Version History → append new entry
    - Delete any `v0XX_release_state.md` project memo (its state is now history)

14. **Refresh the local DB to match prod.** After a DB swap, the local `data/<db-file>.db` is still the
    *previous* version, so local dev/tests diverge from production. Replace it with the deployed artifact
    (e.g. `cp data/gemma-<rel>.db data/gemma.db`) so later local runs match what's live.
