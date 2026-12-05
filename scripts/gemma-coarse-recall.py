#!/usr/bin/env python3
"""
Recall of shorter / lower-bit coarse prefixes against exact int8 cosine, for the
gemma.db metadata and image channels (two-stage layout).

Exact top-K over the full 768d int8 vectors is the reference. A coarse variant scores
every row on an MRL prefix (int8, or re-quantised to int4 with a clipped scale) and keeps
top-C; the server rescores those exactly, so recall@K of the coarse set is the whole story.

Usage:
  ~/miniconda3/envs/embeddings/bin/python scripts/gemma-coarse-recall.py \
    --db data/gemma.db --queries data/egemma2-test/binary/queries.json
"""

import argparse
import json
import sqlite3

import numpy as np

CHUNK = 100_000


def load_vectors(db: sqlite3.Connection, ch: str) -> np.ndarray:
    rows = db.execute(f"SELECT embedding FROM gemma_{ch}_vectors ORDER BY artwork_id").fetchall()
    return np.frombuffer(b"".join(r[0] for r in rows), dtype=np.int8).reshape(len(rows), -1)


def cosine_scores(q: np.ndarray, docs: np.ndarray) -> np.ndarray:
    out = np.empty((q.shape[0], docs.shape[0]), dtype=np.float32)
    qn = q / np.linalg.norm(q, axis=1, keepdims=True)
    for i in range(0, docs.shape[0], CHUNK):
        d = docs[i:i + CHUNK].astype(np.float32)
        out[:, i:i + CHUNK] = (qn @ d.T) / np.linalg.norm(d, axis=1)
    return out


def topk(scores: np.ndarray, k: int) -> np.ndarray:
    return np.argpartition(-scores, k, axis=1)[:, :k]


def int4(prefix: np.ndarray, clip_pct: float) -> np.ndarray:
    s = np.percentile(np.abs(prefix.astype(np.float32)), clip_pct) / 7.0
    return np.clip(np.round(prefix / s), -7, 7).astype(np.int8)


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--db", default="data/gemma.db")
    ap.add_argument("--queries", default="data/egemma2-test/binary/queries.json")
    ap.add_argument("--scale", type=float, default=313.0)
    ap.add_argument("--dims", default="128,192,256,384")
    ap.add_argument("--cs", default="1000,2000,4000")
    args = ap.parse_args()

    qs = json.load(open(args.queries))
    qf = np.asarray([x["vec"] for x in qs], dtype=np.float32)
    qf /= np.linalg.norm(qf, axis=1, keepdims=True)
    q8 = np.clip(np.round(qf * args.scale), -127, 127).astype(np.float32)

    db = sqlite3.connect(f"file:{args.db}?mode=ro", uri=True)
    dims = [int(x) for x in args.dims.split(",")]
    cs = [int(x) for x in args.cs.split(",")]
    results = []
    for ch in ("images", "metadata"):
        vecs = load_vectors(db, ch)
        print(f"\n== {ch}: {vecs.shape[0]:,} rows")
        exact = cosine_scores(q8, vecs)
        ref = {k: [set(r) for r in topk(exact, k)] for k in (50, 250)}
        variants = [(d, "int8", None) for d in dims] + [(d, "int4", p) for d in dims for p in (99.0, 99.9)]
        for d, bits, pct in variants:
            prefix = vecs[:, :d]
            docs = prefix if bits == "int8" else int4(prefix, pct)
            coarse = cosine_scores(q8[:, :d], docs)
            mb = vecs.shape[0] * (d if bits == "int8" else d / 2) / 1e6
            for c in cs:
                cand = [set(r) for r in topk(coarse, c)]
                for k in (50, 250):
                    rec = np.array([len(ref[k][i] & cand[i]) / k for i in range(len(cand))])
                    results.append(dict(channel=ch, dims=d, bits=bits, clip=pct, C=c, K=k, mean=float(rec.mean()), worst=float(rec.min()), mb=mb))
                    label = f"{d}d {bits}{'' if pct is None else f'@p{pct}'}"
                    print(f"  {label:16s} {mb:6.0f} MB  C={c:<5d} R@{k:<3d} mean {rec.mean():.4f} worst {rec.min():.3f}")
    json.dump(results, open("data/egemma2-test/binary/coarse-recall.json", "w"), indent=1)


if __name__ == "__main__":
    main()
