"""
Two-stage vector layout read by src/api/TwoStageIndex.ts, shared by build-gemma-db.py and
embed-transcriptions-modal.py: a table of full int8 vectors, plus chunks of their leading
dimensions at 4 bits each, which the server holds in memory for the coarse scan.
"""

import sqlite3

import numpy as np

BATCH = 10_000
COARSE_DIMS = 384
COARSE_BITS = 4
COARSE_CLIP_PCT = 99.0
COARSE_CHUNK_ROWS = 32_768


def write_two_stage(db: sqlite3.Connection, channel: str, ids: np.ndarray, vecs: np.ndarray, *,
                    vector_table: str, id_column: str, chunk_table: str, chunk_ids_column: str) -> None:
    """Fill existing tables with int8 `vecs` (n × dims), ordered by id."""
    order = np.argsort(ids, kind="stable")
    ids, vecs = ids[order], vecs[order]
    for i in range(0, len(ids), BATCH):
        db.executemany(
            f"INSERT INTO {vector_table} ({id_column}, embedding) VALUES (?, ?)",
            ((int(a), v.tobytes()) for a, v in zip(ids[i:i + BATCH], vecs[i:i + BATCH])),
        )
    prefix = pack_int4(vecs[:, :COARSE_DIMS])
    inv = (1.0 / np.linalg.norm(unpack_int4(prefix).astype(np.float32), axis=1)).astype("<f4")
    for c, i in enumerate(range(0, len(ids), COARSE_CHUNK_ROWS)):
        j = i + COARSE_CHUNK_ROWS
        db.execute(
            f"INSERT INTO {chunk_table} (channel, chunk_no, n, {chunk_ids_column}, prefixes, inv_norms) VALUES (?, ?, ?, ?, ?, ?)",
            (channel, c, len(ids[i:j]), ids[i:j].astype("<i4").tobytes(), prefix[i:j].tobytes(), inv[i:j].tobytes()),
        )
    db.commit()


def pack_int4(prefix: np.ndarray) -> np.ndarray:
    scale = np.percentile(np.abs(prefix.astype(np.float32)), COARSE_CLIP_PCT) / 7.0
    q = np.clip(np.round(prefix / scale), -7, 7).astype(np.int8)
    return np.ascontiguousarray(((q[:, 0::2] & 0x0F) | (q[:, 1::2] << 4)).astype(np.uint8))


def unpack_int4(packed: np.ndarray) -> np.ndarray:
    lo = (packed.astype(np.int8) << 4) >> 4
    hi = packed.astype(np.int8) >> 4
    out = np.empty((packed.shape[0], packed.shape[1] * 2), dtype=np.int8)
    out[:, 0::2], out[:, 1::2] = lo, hi
    return out
