"""Trim the EmbeddingGemma 2 ONNX query model (onnx-community/embeddinggemma-2-ONNX) to the vocabulary we need.

The model's resident memory is dominated by its 262K-token BPE vocabulary (the transformers.js
tokenizer's vocab + 515K merges, and the token-embedding table), not the transformer. Dropping
tokens never used by our corpus or our users' query languages shrinks both while every kept
token keeps its weights, so the stored corpus vectors stay valid with no re-embedding.

BPE identity: keep every merge whose result is kept, and close the keep-set over those merges'
parts. A dropped merge's result is then in no kept token's merge path, so for any text whose
full-vocab tokenization uses only kept tokens it never fired, and removing it changes no merge
choice. That text tokenizes, and embeds, identically. Other text falls back to smaller kept
tokens; single-character tokens and the 256 byte-fallback tokens are always kept, so nothing
becomes <unk>.

Keep-set = added tokens + single-character tokens + byte-fallback tokens + tokens used by
--corpus SQL queries + tokens of the top wordfreq words per language, then merge closure.
The ONNX graph reads input_ids only through the embedding gather and through equality tests
against the image/audio/video token ids (≥258880); compact ids stay below those.

Usage:
  uv run --with onnx --with numpy --with tokenizers --with wordfreq python scripts/trim-gemma-vocab.py \
    --src ~/.cache/huggingface/onnx-community/embeddinggemma-2-ONNX/<revision> --out data/models/embeddinggemma-2-text-rijksmuseum
"""
import argparse, collections, json, os, shutil, sqlite3, sys

import numpy as np
import onnx
from onnx import numpy_helper
from tokenizers import Tokenizer

ONNX_REL = "onnx/model_quantized.onnx"
EMBED_INITS = ("model_embed_tokens_weight_quant", "model_embed_tokens_weight_scales", "model_embed_tokens_weight_zp")
QUERY_PREFIX = "task: search result | query: "
CORPUS = [
    "data/vocabulary.db::SELECT title_all_text FROM artworks",
    "data/vocabulary.db::SELECT description_text FROM artworks",
    "data/vocabulary.db::SELECT narrative_text FROM artworks",
    "data/vocabulary.db::SELECT inscription_text FROM artworks",
    "data/vocabulary.db::SELECT DISTINCT creator_label FROM artworks",
    "data/vocabulary.db::SELECT label_en FROM vocabulary",
    "data/vocabulary.db::SELECT label_nl FROM vocabulary",
]
LANGS = "en,nl,de,fr,es,it,pl"
LANGS_SECONDARY = "pt,sv,da,nb,fi,cs,hu,ro,tr,id,ru,uk,el,ar,he,hi,ja,zh,ko"


def collect_ids(tok: Tokenizer, texts, counter: collections.Counter, batch=8192):
    buf = []
    for t in texts:
        if t:
            buf.append(t)
        if len(buf) >= batch:
            for enc in tok.encode_batch(buf, add_special_tokens=False):
                counter.update(enc.ids)
            buf.clear()
    for enc in tok.encode_batch(buf, add_special_tokens=False):
        counter.update(enc.ids)


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--src", required=True, help="local snapshot dir with tokenizer.json + onnx/model_quantized.onnx(+_data)")
    ap.add_argument("--out", required=True)
    ap.add_argument("--corpus", action="append", default=None, help='"path/to.db::SELECT text_col FROM …" (repeatable)')
    ap.add_argument("--langs", default=LANGS)
    ap.add_argument("--words-per-lang", type=int, default=30000)
    ap.add_argument("--langs-secondary", default=LANGS_SECONDARY)
    ap.add_argument("--words-secondary", type=int, default=3000)
    args = ap.parse_args()
    corpus_specs = args.corpus or CORPUS

    src = os.path.expanduser(args.src)
    tok = Tokenizer.from_file(f"{src}/tokenizer.json")
    tj = json.load(open(f"{src}/tokenizer.json", encoding="utf-8"))
    model = tj["model"]
    if model["type"] != "BPE" or model.get("ignore_merges"):
        sys.exit(f"expected a BPE tokenizer without ignore_merges, got {model['type']}")
    vocab: dict[str, int] = model["vocab"]
    by_id = {i: p for p, i in vocab.items()}
    V = len(vocab)

    keep = {t["id"] for t in tj["added_tokens"]} | {vocab[model["unk_token"]]}
    keep |= {i for p, i in vocab.items() if len(p.lstrip("▁")) <= 1}
    keep |= {vocab[f"<0x{b:02X}>"] for b in range(256)}
    n_base = len(keep)

    corpus = collections.Counter()
    for spec in corpus_specs:
        dbp, sql = spec.split("::", 1)
        db = sqlite3.connect(f"file:{dbp}?mode=ro", uri=True)
        collect_ids(tok, (r[0] for r in db.execute(sql)), corpus)
        print(f"  corpus {sql[:70]!r}: {len(corpus):,} distinct tokens so far", flush=True)
    collect_ids(tok, [QUERY_PREFIX], corpus)

    words = collections.Counter()
    from wordfreq import top_n_list
    for langs, n in ((args.langs, args.words_per_lang), (args.langs_secondary, args.words_secondary)):
        for lang in filter(None, langs.split(",")):
            ws = top_n_list(lang, n)
            collect_ids(tok, ws + [" " + w for w in ws] + [w.capitalize() for w in ws] + [" " + w.capitalize() for w in ws], words)
        print(f"  wordfreq {langs} × {n:,}: {len(words):,} distinct tokens so far", flush=True)

    keep |= set(corpus) | set(words)
    n_direct = len(keep)

    # Merge closure: a kept token built by merges needs every part those merges consume.
    merges = [tuple(m) if isinstance(m, list) else tuple(m.split(" ", 1)) for m in model["merges"]]
    producers = collections.defaultdict(list)
    for a, b in merges:
        producers[a + b].append((a, b))
    stack = [by_id[i] for i in keep]
    keep_tok = set(stack)
    while stack:
        t = stack.pop()
        for a, b in producers.get(t, ()):
            for part in (a, b):
                if part not in keep_tok:
                    keep_tok.add(part)
                    stack.append(part)
    keep = sorted(vocab[t] for t in keep_tok)
    remap = {o: n for n, o in enumerate(keep)}
    kept_merges = [[a, b] for a, b in merges if a + b in keep_tok and a in keep_tok and b in keep_tok]
    print(f"keep {len(keep):,} of {V:,} tokens (base {n_base:,}, +corpus/words → {n_direct:,}, +closure → {len(keep):,}); "
          f"merges {len(kept_merges):,} of {len(merges):,}")

    model["vocab"] = {by_id[o]: n for n, o in enumerate(keep)}
    model["merges"] = kept_merges
    for t in tj["added_tokens"]:
        t["id"] = remap[t["id"]]
    for v in (tj["post_processor"].get("special_tokens") or {}).values():
        v["ids"] = [remap[i] for i in v["ids"]]

    os.makedirs(f"{args.out}/onnx", exist_ok=True)
    with open(f"{args.out}/tokenizer.json", "w", encoding="utf-8") as f:
        json.dump(tj, f, ensure_ascii=False)

    tc = json.load(open(f"{src}/tokenizer_config.json"))
    if "added_tokens_decoder" in tc:
        tc["added_tokens_decoder"] = {str(remap[int(k)]): v for k, v in tc["added_tokens_decoder"].items() if int(k) in remap}
    json.dump(tc, open(f"{args.out}/tokenizer_config.json", "w"), indent=2, ensure_ascii=False)

    cfg = json.load(open(f"{src}/config.json"))
    text_cfg = cfg.get("text_config", cfg)
    text_cfg["vocab_size"] = len(keep)
    for c in (cfg, text_cfg):
        for k in ("bos_token_id", "eos_token_id", "pad_token_id"):
            if isinstance(c.get(k), int):
                c[k] = remap[c[k]]
    json.dump(cfg, open(f"{args.out}/config.json", "w"), indent=2)

    m = onnx.load(f"{src}/{ONNX_REL}")  # pulls in the external data file
    idx = np.array(keep)
    for name in EMBED_INITS:
        hit = [i for i, t in enumerate(m.graph.initializer) if t.name == name]
        if len(hit) != 1:
            sys.exit(f"initializer {name} not found exactly once")
        arr = numpy_helper.to_array(m.graph.initializer[hit[0]])
        if arr.shape[0] != V:
            sys.exit(f"{name} has {arr.shape[0]} rows, tokenizer has {V}")
        m.graph.initializer[hit[0]].CopyFrom(numpy_helper.from_array(np.ascontiguousarray(arr[idx]), name))
    onnx.save(m, f"{args.out}/{ONNX_REL}", save_as_external_data=True, all_tensors_to_one_file=True,
              location="model_quantized.onnx_data", size_threshold=1024)

    with open(f"{args.out}/trim_manifest.json", "w") as f:
        json.dump({"source": src, "kept": len(keep), "original": V, "merges_kept": len(kept_merges),
                   "corpus": corpus_specs, "langs": args.langs, "words_per_lang": args.words_per_lang,
                   "langs_secondary": args.langs_secondary, "words_secondary": args.words_secondary,
                   "kept_ids": keep}, f)
    mb = lambda p: os.path.getsize(p) / 2**20
    print(f"wrote {args.out}: onnx data {mb(f'{args.out}/onnx/model_quantized.onnx_data'):.0f} MB, "
          f"tokenizer.json {mb(f'{args.out}/tokenizer.json'):.1f} MB")


if __name__ == "__main__":
    main()
