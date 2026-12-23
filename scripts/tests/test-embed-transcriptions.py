#!/usr/bin/env python3
"""
embed-transcriptions-modal.py on databases made by build-transcriptions-db.mjs, with a stub
for Modal and for the model. Needs numpy, node and ./dist.

Failure modes checked:
  - an image the builder left out over its rights gets a vector, or its text reaches the GPU
  - an image whose rights have since closed keeps a vector after the next build, because the
    vector cache still knows it
  - a rerun embeds texts that are already in the cache

Run:  ~/miniconda3/envs/embeddings/bin/python scripts/tests/test-embed-transcriptions.py
"""
import importlib.util
import json
import sqlite3
import subprocess
import sys
import tempfile
from pathlib import Path
from unittest.mock import MagicMock

import numpy as np

SCRIPTS = Path(__file__).resolve().parents[1]

# The decorators must hand back what they decorate; the rest of Modal is never reached.
modal = MagicMock()
passthrough = lambda *_a, **_k: lambda f: f
modal.App.return_value.cls = modal.App.return_value.local_entrypoint = modal.enter = modal.method = passthrough
sys.modules["modal"] = modal
spec = importlib.util.spec_from_file_location("embed_transcriptions", SCRIPTS / "embed-transcriptions-modal.py")
script = importlib.util.module_from_spec(spec)
spec.loader.exec_module(script)

sent: list[str] = []


def fake_starmap(jobs):
    for _kind, texts in jobs:
        sent.extend(texts)
        vecs = np.stack([np.random.default_rng(len(t)).normal(size=script.DIMS) for t in texts])
        yield (vecs / np.linalg.norm(vecs, axis=1, keepdims=True)).astype(np.float16)


script.Embedder = MagicMock()
script.Embedder.return_value.embed.starmap = fake_starmap

TEXTS = {
    "open": "Courant uit Haarlem. " * 120,
    "closing": "Proclamatie aan de ingezetenen. " * 80,
    "copyright": "Geheim: tekst onder auteursrecht. " * 80,
    "unlisted": "Geheim: tekst zonder bekende rechten. " * 80,
}


def build(tmp: Path, rights: dict[str, str]) -> None:
    (tmp / "t.jsonl").write_text("\n".join(json.dumps({"iiif_id": i, "object_number": i, "text": t}) for i, t in TEXTS.items()))
    (tmp / "w.csv").write_text("iiif_id,object_number,rights\n" + "".join(f"{i},{i},{r}\n" for i, r in rights.items()))
    subprocess.run(["node", SCRIPTS / "build-transcriptions-db.mjs", "--texts", tmp / "t.jsonl", "--works", tmp / "w.csv",
                    "--out", tmp / "t.db"], check=True, stdout=subprocess.DEVNULL)


def embed(tmp: Path) -> None:
    sent.clear()
    script.main(db=str(tmp / "t.db"), vocab=str(tmp / "v.db"), inscriptions=str(tmp / "i.db"), cache=str(tmp / "c.db"))


def assert_covers(tmp: Path, expected: set[str]) -> None:
    db = sqlite3.connect(tmp / "t.db")
    of = lambda sql: {r[0] for r in db.execute(sql)}
    assert of("SELECT object_number FROM images") == expected
    assert of("SELECT object_number FROM transcription_page_vectors LEFT JOIN images USING (image_id)") == expected
    assert of("SELECT object_number FROM transcription_passage_vectors LEFT JOIN transcription_passages USING (passage_id) "
              "LEFT JOIN images USING (image_id)") == expected
    # The prefixes that are searched must name the same rows as the vectors.
    for channel, sql in (("pages", "SELECT image_id FROM transcription_page_vectors"),
                         ("passages", "SELECT passage_id FROM transcription_passage_vectors")):
        chunks = db.execute("SELECT ids FROM transcription_coarse_chunks WHERE channel = ?", (channel,)).fetchall()
        assert {int(i) for (ids,) in chunks for i in np.frombuffer(ids, dtype="<i4")} == of(sql)
    db.close()


with tempfile.TemporaryDirectory() as d:
    tmp = Path(d)
    v = sqlite3.connect(tmp / "v.db")
    v.executescript("""
        CREATE TABLE artworks (art_id INTEGER, object_number TEXT, title TEXT, inscription_text TEXT, description_text TEXT, narrative_text TEXT);
        CREATE TABLE version_info (key TEXT, value TEXT);
    """)
    v.executemany("INSERT INTO artworks VALUES (?, ?, ?, NULL, NULL, NULL)", [(n, i, f"Titel {i}") for n, i in enumerate(TEXTS)])
    v.commit()
    v.close()
    i = sqlite3.connect(tmp / "i.db")
    i.execute("CREATE TABLE inscription_embed_text (art_id INTEGER, embed_text TEXT)")
    i.commit()
    i.close()

    build(tmp, {"open": "open", "closing": "open", "copyright": "in_copyright"})
    embed(tmp)
    assert_covers(tmp, {"open", "closing"})
    assert sent and not any("Geheim" in t for t in sent)
    print("  ✓ only images that are listed as open are embedded")

    build(tmp, {"open": "open", "closing": "in_copyright", "copyright": "in_copyright"})
    embed(tmp)
    assert_covers(tmp, {"open"})
    print("  ✓ an image whose rights have closed loses its vectors at the next build")

    assert sent == []
    print("  ✓ texts in the cache are not embedded again")
