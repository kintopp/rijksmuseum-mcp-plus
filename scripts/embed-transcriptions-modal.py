#!/usr/bin/env python3
"""
Add the vectors behind semantic_search_transcriptions to transcriptions.db.

    ~/miniconda3/envs/embeddings/bin/modal run scripts/embed-transcriptions-modal.py \
        --db data/transcriptions.db [--vocab data/vocabulary.db] \
        [--inscriptions data/inscription-embed-text.db] [--cache data/transcription-vectors.db] [--dry-run]

Run it after every scripts/build-transcriptions-db.mjs. It embeds with EmbeddingGemma 2 on an
A10G, the same model and revision as gemma.db, and writes two sets of vectors into the database:

  pages     one per image: the catalogue composite that semantic_search embeds, then the
            transcription (first PAGE_CHARS characters)
  passages  one per passage of at most PASSAGE_CHARS characters, with the catalogue title

Every vector is kept in --cache under a hash of its input text, so a rerun embeds only what is
new or changed. --dry-run counts passages and missing vectors without starting a GPU.

Tables added (dropped and rebuilt on a rerun; the others are left alone):
  transcription_passages         passage_id, image_id, start_offset, end_offset: a slice of
                                 images.text in UTF-16 units, as JavaScript's String.slice counts
  transcription_page_vectors     image_id -> int8 768d
  transcription_passage_vectors  passage_id -> int8 768d
  transcription_coarse_chunks    in-memory prefixes, see two_stage_vectors.py
"""

import hashlib
import json
import os
import re
import shutil
import sqlite3
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

import modal

ROOT = Path(__file__).resolve().parent.parent
MODEL_NAME = "google/embeddinggemma-2"
REVISION = "914f7f89142e33e77833254d9c9b90c3cef7303b"
DIMS = 768
PAGE_CHARS = 12_000
PASSAGE_CHARS = 1_000
PASSAGE_OVERLAP = 150
MAX_TOKENS = 8192
# Texts per call. A page is up to 12 times as long as a passage.
CHUNK = {"page": 256, "passage": 2048}
BATCH = {"page": 4, "passage": 32}

app = modal.App("rijksmuseum-transcription-vectors")


def download_model():
    from sentence_transformers import SentenceTransformer
    SentenceTransformer(MODEL_NAME, revision=REVISION, config_kwargs={"audio_config": None})


gpu_image = (
    modal.Image.debian_slim(python_version="3.11")
    .pip_install("transformers==5.19.0", "sentence-transformers==6.1.0", "torch==2.10.0", "torchvision==0.25.0", "pillow", "numpy")
    .run_function(download_model)
    .env({"HF_HUB_OFFLINE": "1"})
)


@app.cls(gpu="A10G", image=gpu_image, cpu=4.0, memory=16384, scaledown_window=60, timeout=3600, max_containers=4)
class Embedder:
    @modal.enter()
    def load(self):
        import torch
        from sentence_transformers import SentenceTransformer
        # bf16, never fp16: the model's activations overflow fp16 into NaNs
        self.model = SentenceTransformer(MODEL_NAME, revision=REVISION, device="cuda",
                                         config_kwargs={"audio_config": None},
                                         model_kwargs={"torch_dtype": torch.bfloat16})
        self.model.max_seq_length = MAX_TOKENS

    @modal.method()
    def embed(self, kind: str, texts: list[str]):
        import numpy as np
        # Passages carry their own "title: … | text: …" prompt; pages take the model's document prompt.
        encode = self.model.encode if kind == "passage" else self.model.encode_document
        vecs = encode(texts, batch_size=BATCH[kind], normalize_embeddings=True, convert_to_numpy=True)
        assert not np.isnan(vecs).any()
        return vecs.astype(np.float16)


# ─── Inputs ─────────────────────────────────────────────────────────────

def plain(text: str) -> str:
    """What the model reads: long s as s, line breaks as spaces."""
    return re.sub(r"\s+", " ", text.replace("ſ", "s")).strip()


def passages(text: str) -> list[tuple[int, int]]:
    """Slices of at most PASSAGE_CHARS characters, cut at white space, overlapping by about PASSAGE_OVERLAP."""
    out, start = [], 0
    while start < len(text):
        end = min(len(text), start + PASSAGE_CHARS)
        if end < len(text):
            earliest = start + PASSAGE_CHARS // 2
            cuts = [m.start() for m in re.finditer(r"\s", text[earliest:end])]
            end = earliest + cuts[-1] if cuts else end
        if text[start:end].strip():
            out.append((start, end))
        if end >= len(text):
            break
        start = end - PASSAGE_OVERLAP
        # Start on a word, unless there is no white space nearby (Chinese, Japanese).
        if m := re.search(r"\s", text[start:end - PASSAGE_OVERLAP // 2]):
            start += m.end()
    return out


def utf16(text: str, offset: int) -> int:
    return len(text[:offset].encode("utf-16-le")) // 2


def catalogue(vocab: str, inscriptions: str, object_numbers: list[str]) -> dict[str, tuple[str, str]]:
    """object_number -> (title, composite), with the fields of semantic_search's metadata vectors."""
    wanted = json.dumps(object_numbers)
    conn = sqlite3.connect(f"file:{vocab}?mode=ro", uri=True)
    rows = conn.execute(
        "SELECT art_id, object_number, title, inscription_text, description_text, narrative_text FROM artworks "
        "WHERE object_number IN (SELECT value FROM json_each(?))", (wanted,)).fetchall()
    conn.close()
    conn = sqlite3.connect(f"file:{inscriptions}?mode=ro", uri=True)
    cleaned = dict(conn.execute("SELECT art_id, embed_text FROM inscription_embed_text "
                                "WHERE art_id IN (SELECT value FROM json_each(?))", (json.dumps([r[0] for r in rows]),)))
    conn.close()
    out = {}
    for art_id, on, title, insc, desc, narr in rows:
        fields = [("Title", title), ("Inscriptions", cleaned.get(art_id, insc)), ("Description", desc), ("Narrative", narr)]
        out[on] = (title or "none", " ".join(f"[{label}] {val}" for label, val in fields if val))
    return out


# ─── Vector cache ───────────────────────────────────────────────────────

def key(kind: str, text: str) -> bytes:
    return hashlib.sha256(f"{MODEL_NAME}@{REVISION}\0{kind}\0{text}".encode()).digest()


def embed_missing(cache: sqlite3.Connection, inputs: list[tuple[str, str]], dry_run: bool) -> None:
    have = {r[0] for r in cache.execute("SELECT key FROM vectors")}
    # Longest first, so that texts of like length share a batch.
    todo = {kind: sorted({t for k, t in inputs if k == kind and key(k, t) not in have}, key=len, reverse=True) for kind in CHUNK}
    print(f"to embed: {len(todo['page']):,} pages, {len(todo['passage']):,} passages "
          f"({sum(map(len, todo['page'] + todo['passage'])) / 1e6:.1f}M characters); the rest is cached")
    if dry_run:
        return
    jobs = [(kind, texts[i:i + CHUNK[kind]]) for kind, texts in todo.items() for i in range(0, len(texts), CHUNK[kind])]
    t0 = time.time()
    for n, ((kind, texts), vecs) in enumerate(zip(jobs, Embedder().embed.starmap(jobs)), 1):
        cache.executemany("INSERT INTO vectors (key, vec) VALUES (?, ?)",
                          ((key(kind, t), v.astype("<f2").tobytes()) for t, v in zip(texts, vecs)))
        cache.commit()
        print(f"  {n}/{len(jobs)} batches in {(time.time() - t0) / 60:.1f} min", flush=True)


# ─── Database ───────────────────────────────────────────────────────────

SCHEMA = """
    DROP TABLE IF EXISTS transcription_passages;
    DROP TABLE IF EXISTS transcription_page_vectors;
    DROP TABLE IF EXISTS transcription_passage_vectors;
    DROP TABLE IF EXISTS transcription_coarse_chunks;
    CREATE TABLE transcription_passages (
        passage_id   INTEGER PRIMARY KEY,
        image_id     INTEGER NOT NULL REFERENCES images(image_id),
        start_offset INTEGER NOT NULL,  -- into images.text, in UTF-16 units
        end_offset   INTEGER NOT NULL
    );
    CREATE INDEX idx_transcription_passages_image ON transcription_passages(image_id);
    CREATE TABLE transcription_page_vectors (image_id INTEGER PRIMARY KEY, embedding BLOB NOT NULL);
    CREATE TABLE transcription_passage_vectors (passage_id INTEGER PRIMARY KEY, embedding BLOB NOT NULL);
    CREATE TABLE transcription_coarse_chunks (
        channel TEXT NOT NULL, chunk_no INTEGER NOT NULL, n INTEGER NOT NULL,
        ids BLOB NOT NULL, prefixes BLOB NOT NULL, inv_norms BLOB NOT NULL,
        PRIMARY KEY (channel, chunk_no)
    );
"""


def write_vectors(path: str, cache: sqlite3.Connection, vocab_built_at: str,
                  pages: list[tuple[int, str]], parts: list[tuple[int, int, int, str]]) -> None:
    """pages: (image_id, input); parts: (image_id, start, end, input), in passage_id order."""
    import numpy as np
    from two_stage_vectors import COARSE_BITS, COARSE_CLIP_PCT, COARSE_DIMS, write_two_stage

    def load(kind: str, texts: list[str]):
        get = lambda t: cache.execute("SELECT vec FROM vectors WHERE key = ?", (key(kind, t),)).fetchone()[0]
        return np.stack([np.frombuffer(get(t), dtype="<f2") for t in texts]).astype(np.float32)

    page_vecs = load("page", [t for _, t in pages])
    passage_vecs = load("passage", [p[3] for p in parts])
    scale = 127.0 / max(np.abs(page_vecs).max(), np.abs(passage_vecs).max())
    int8 = lambda v: np.round(v * scale).astype(np.int8)

    tmp = f"{path}.building"
    shutil.copyfile(path, tmp)
    db = sqlite3.connect(tmp)
    db.executescript("PRAGMA journal_mode = OFF;" + SCHEMA)
    db.executemany("INSERT INTO transcription_passages VALUES (?, ?, ?, ?)",
                   ((n + 1, image_id, start, end) for n, (image_id, start, end, _) in enumerate(parts)))
    for channel, ids, vecs, table, id_column in (
        ("pages", np.array([i for i, _ in pages]), page_vecs, "transcription_page_vectors", "image_id"),
        ("passages", np.arange(1, len(parts) + 1), passage_vecs, "transcription_passage_vectors", "passage_id"),
    ):
        write_two_stage(db, channel, ids, int8(vecs), vector_table=table, id_column=id_column,
                        chunk_table="transcription_coarse_chunks", chunk_ids_column="ids")
    db.executemany("INSERT OR REPLACE INTO version_info (key, value) VALUES (?, ?)", {
        "vector_model": MODEL_NAME,
        "vector_model_revision": REVISION,
        "int8_scale": str(scale),
        "coarse_dims": str(COARSE_DIMS),
        "coarse_bits": str(COARSE_BITS),
        "coarse_clip_pct": str(COARSE_CLIP_PCT),
        "page_vector_count": str(len(pages)),
        "passage_count": str(len(parts)),
        "vectors_vocab_built_at": vocab_built_at,
        "vectors_built_at": datetime.now(timezone.utc).isoformat(),
    }.items())
    db.commit()
    db.execute("VACUUM")
    check = db.execute("PRAGMA integrity_check").fetchone()[0]
    db.close()
    if check != "ok":
        sys.exit(f"integrity_check: {check}")
    os.replace(tmp, path)


@app.local_entrypoint()
def main(db: str = str(ROOT / "data/transcriptions.db"), vocab: str = str(ROOT / "data/vocabulary.db"),
         inscriptions: str = str(ROOT / "data/inscription-embed-text.db"),
         cache: str = str(ROOT / "data/transcription-vectors.db"), dry_run: bool = False):
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    conn = sqlite3.connect(f"file:{db}?mode=ro", uri=True)
    images = conn.execute("SELECT image_id, object_number, text FROM images WHERE text IS NOT NULL ORDER BY image_id").fetchall()
    conn.close()
    images = [(i, on, text) for i, on, text in images if plain(text)]
    works = catalogue(vocab, inscriptions, [on for _, on, _ in images])
    absent = sum(on not in works for _, on, _ in images)

    pages, parts = [], []
    for image_id, on, text in images:
        title, composite = works.get(on, ("none", ""))
        pages.append((image_id, f"{composite} [Text] {plain(text)[:PAGE_CHARS]}".strip()))
        for start, end in passages(text):
            parts.append((image_id, utf16(text, start), utf16(text, end), f"title: {title} | text: {plain(text[start:end])}"))
    print(f"{len(images):,} transcriptions, {len(parts):,} passages ({len(parts) / max(1, len(images)):.1f} each); "
          f"{absent:,} works not in the vocab DB, embedded without catalogue text")

    store = sqlite3.connect(cache)
    store.execute("CREATE TABLE IF NOT EXISTS vectors (key BLOB PRIMARY KEY, vec BLOB NOT NULL) WITHOUT ROWID")
    embed_missing(store, [("page", t) for _, t in pages] + [("passage", p[3]) for p in parts], dry_run)
    if dry_run:
        return
    conn = sqlite3.connect(f"file:{vocab}?mode=ro", uri=True)
    built = conn.execute("SELECT value FROM version_info WHERE key = 'built_at'").fetchone()
    conn.close()
    write_vectors(db, store, built[0] if built else "", pages, parts)
    store.close()
    print(f"{db}: {len(pages):,} page and {len(parts):,} passage vectors, {os.path.getsize(db) / 1e6:.1f} MB")
