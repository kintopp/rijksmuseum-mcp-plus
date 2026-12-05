"""
Exact top-k description neighbours for find_similar's Description channel.

The channel is item->item over stored vectors only, so its answers are precomputed at
build time instead of searched at query time. Candidates come from an fp16 matmul on the
GPU (MPS/CUDA, CPU fallback); each row's top `pool` are then rescored in float32 from the
int8 values (dot products of int8[768] stay below 2^24, so float32 holds them exactly).
Ties break on artwork_id ascending.
"""

import numpy as np
import torch


def device() -> torch.device:
    if torch.backends.mps.is_available():
        return torch.device("mps")
    if torch.cuda.is_available():
        return torch.device("cuda")
    return torch.device("cpu")


def neighbours(ids: np.ndarray, vecs: np.ndarray, k: int = 50, pool: int = 128,
               block: int = 2048, rows: np.ndarray | None = None) -> tuple[np.ndarray, np.ndarray]:
    """Return (neighbour artwork_ids int32 [n, k], cosine float32 [n, k]) for `rows` (default all), self excluded."""
    dev = device()
    raw = torch.from_numpy(vecs.astype(np.float32)).to(dev)
    norms = torch.linalg.vector_norm(raw, dim=1)
    unit = (raw / norms[:, None]).to(torch.float16)
    rows = np.arange(len(ids)) if rows is None else rows
    out_ids = np.empty((len(rows), k), dtype=np.int32)
    out_sim = np.empty((len(rows), k), dtype=np.float32)
    for b in range(0, len(rows), block):
        r = torch.from_numpy(rows[b:b + block]).to(dev)
        cand = torch.topk(unit[r] @ unit.T, pool, dim=1).indices
        dots = torch.einsum("bd,bpd->bp", raw[r], raw[cand])
        exact = (dots / (norms[r][:, None] * norms[cand])).cpu().numpy()
        cand = cand.cpu().numpy()
        exact[cand == rows[b:b + block, None]] = -np.inf
        cid = ids[cand]
        by_id = np.argsort(cid, axis=1, kind="stable")
        cid, exact = np.take_along_axis(cid, by_id, 1), np.take_along_axis(exact, by_id, 1)
        order = np.argsort(-exact, axis=1, kind="stable")[:, :k]
        out_ids[b:b + block] = np.take_along_axis(cid, order, 1)
        out_sim[b:b + block] = np.take_along_axis(exact, order, 1)
    return out_ids, out_sim
