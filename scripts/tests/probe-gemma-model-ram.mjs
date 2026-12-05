// RSS cost of the Gemma query model's two parts: tokenizer alone, then the text-only ORT session.
// Usage: node --expose-gc scripts/tests/probe-gemma-model-ram.mjs [modelIdOrPath]
const MODEL = process.argv[2] ?? "onnx-community/embeddinggemma-2-ONNX";
const REV = process.argv[2] ? undefined : "daa72c51243991dfcaf9f9137d2c573d8f7790c0";
const { AutoConfig, AutoModel, AutoTokenizer, env } = await import("@huggingface/transformers");
if (process.argv[2]?.startsWith("/")) { env.allowRemoteModels = false; env.localModelPath = "/"; }
const rss = () => { global.gc?.(); return Math.round(process.memoryUsage().rss / 1e6); };
const opts = REV ? { revision: REV } : {};
const r0 = rss();
const tok = await AutoTokenizer.from_pretrained(MODEL, opts);
tok("warm up the tokenizer");
const r1 = rss();
const config = await AutoConfig.from_pretrained(MODEL, opts);
config.vision_config = null; config.audio_config = null;
const model = await AutoModel.from_pretrained(MODEL, { ...opts, config, dtype: "q8", session_options: { intraOpNumThreads: 2 } });
const enc = tok(["task: search result | query: winter landscape"], { padding: true });
await model(enc);
const r2 = rss();
console.log(JSON.stringify({ model: MODEL, baselineMB: r0, tokenizerMB: r1 - r0, sessionMB: r2 - r1, totalMB: r2 - r0 }));
