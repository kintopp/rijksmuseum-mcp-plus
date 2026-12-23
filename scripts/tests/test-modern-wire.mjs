/**
 * Coverage for the 2026-07-28 ("modern") MCP wire, over HTTP and stdio.
 *
 * The v1 client used by the other tests caps at 2025-11-25, so this is raw
 * fetch / raw stdio on purpose — don't "simplify" it into the v1 SDK client.
 * Modern requests carry MCP-Protocol-Version + Mcp-Method (+ Mcp-Name for
 * tools/call) headers and a params._meta envelope; there is no initialize.
 *
 * Client logging: a modern tool call names its client from the envelope on its
 * own log line; a legacy client is named once, on an `initialize` line. Failure
 * modes: fields missing, the envelope's capability values leaking into the log,
 * or a modern request also emitting an `initialize` line.
 *
 * Run:  node scripts/tests/test-modern-wire.mjs
 * Requires: npm run build (runs against the fixture vocab DB)
 */
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { buildFixture } from "./build-fixture-vocab-db.mjs";
import { buildTranscriptionsFixture } from "./build-fixture-transcriptions-db.mjs";
import { EXPECTED_TOOL_COUNT as TOOL_COUNT } from "./fixture-client.mjs";

const VOCAB_DB_PATH = buildFixture("fixture-modern-wire.db");
const TRANSCRIPTIONS_DB_PATH = buildTranscriptionsFixture("fixture-modern-wire-transcriptions.db");

const PORT = process.env.TEST_PORT ?? "31339";
const MODERN = "2026-07-28";
const LEGACY = "2025-11-25";
let failed = 0, passed = 0;
const check = (cond, msg) => { if (cond) passed++; else failed++; console.log(`  ${cond ? "PASS" : "FAIL"}  ${msg}`); };

const envelope = (version = MODERN) => ({
  "io.modelcontextprotocol/protocolVersion": version,
  "io.modelcontextprotocol/clientInfo": { name: "modern-wire-test", version: "0" },
  "io.modelcontextprotocol/clientCapabilities": { extensions: { "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] } } },
});
const parse = (text) => { try { return JSON.parse(text.replace(/^event:.*\ndata: /m, "")); } catch { return null; } };

// ── HTTP ──────────────────────────────────────────────────────────
const child = spawn("node", ["dist/index.js"], {
  env: { ...process.env, PORT, ENABLE_FIND_SIMILAR: "true", MCP_SKIP_STARTUP_WARM: "1", VOCAB_DB_PATH, TRANSCRIPTIONS_DB_PATH },
  stdio: ["ignore", "ignore", "pipe"],
});
await new Promise((resolve, reject) => {
  const t = setTimeout(() => reject(new Error("HTTP server didn't start")), 30_000);
  child.stderr.on("data", (c) => { if (String(c).includes("listening on http://")) { clearTimeout(t); resolve(); } });
});
let stderr = "";
child.stderr.on("data", (c) => { stderr += c; });
const logLines = () => stderr.split("\n").flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } });
const URL_ = `http://127.0.0.1:${PORT}/mcp`;
async function post(headers, body) {
  const r = await fetch(URL_, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
    body: JSON.stringify(body),
  });
  return { status: r.status, type: r.headers.get("content-type"), body: parse(await r.text()) };
}
const modern = (method, params, extra = {}) =>
  post({ "mcp-protocol-version": MODERN, "mcp-method": method, ...extra },
    { jsonrpc: "2.0", id: 1, method, params: { ...params, _meta: envelope() } });
const call = (name, args) => modern("tools/call", { name, arguments: args }, { "mcp-name": name });

try {
  console.log("HTTP, modern wire");
  const d = await modern("server/discover", { supportedVersions: [MODERN] });
  check(d.status === 200 && d.body?.result?.supportedVersions?.includes(MODERN), "server/discover advertises 2026-07-28");
  check(d.body?.result?._meta?.["io.modelcontextprotocol/serverInfo"]?.name === "rijksmuseum-mcp+", "serverInfo relocated into _meta");
  const caps = d.body?.result?.capabilities;
  check(caps?.tools?.listChanged === false && caps?.resources?.listChanged === false,
    "server/discover advertises listChanged: false (the cache TTL is the only freshness signal)");

  const list = await modern("tools/list", {});
  const names = list.body?.result?.tools?.map((t) => t.name) ?? [];
  check(list.status === 200 && names.length === TOOL_COUNT, `tools/list returns ${TOOL_COUNT} tools (got ${names.length})`);
  check(!JSON.stringify(list.body?.result ?? {}).includes("$ref"), "schemas stay $ref-free");
  const img = list.body?.result?.tools?.find((t) => t.name === "get_artwork_image");
  check(img?._meta?.ui?.resourceUri === "ui://rijksmuseum/artwork-viewer.html", "get_artwork_image keeps its ui.resourceUri");
  const cacheable = (r) => r?.ttlMs > 0 && r?.cacheScope === "public";
  const uncached = (r) => r != null && r.ttlMs === 0 && r.cacheScope === "private";
  // Healthy only when the model-gated tools registered (depends on a local gemma.db).
  const healthy = names.includes("semantic_search");
  const hinted = healthy ? cacheable : uncached;
  check(hinted(d.body?.result) && hinted(list.body?.result),
    `server/discover + tools/list ${healthy ? "carry a public cache hint" : "stay uncached on a degraded boot"}`);

  const s = await call("search_artwork", { creator: "Rembrandt van Rijn", type: "painting", maxResults: 3 });
  check(!s.body?.result?.isError && s.body?.result?.structuredContent?.results?.length > 0, "search_artwork returns structuredContent");

  const det = await call("get_artwork_details", { objectNumber: "FX-1" });
  check(det.body?.result?.structuredContent?.objectNumber === "FX-1", "get_artwork_details over modern wire");

  const bad = await call("get_artwork_details", { objectNumber: "FX-1", bogus: 1 });
  check(bad.body?.result?.isError || bad.body?.error, "strict schemas still reject unknown params");

  const res = await modern("resources/read", { uri: "ui://rijksmuseum/artwork-viewer.html" },
    { "mcp-name": "ui://rijksmuseum/artwork-viewer.html" }); // Mcp-Name carries params.uri here
  const c = res.body?.result?.contents?.[0];
  check(c?.mimeType === "text/html;profile=mcp-app" && c?.text?.length > 100_000, "viewer resource readable over modern wire");
  check(c?._meta?.ui?.csp?.connectDomains?.[0] === "https://iiif.micr.io", "viewer resource keeps CSP meta");
  check(cacheable(res.body?.result), "viewer resources/read carries a public cache hint");
  check(s.body?.result != null && !("ttlMs" in s.body.result), "tools/call result carries no cache fields");

  const fut = await post({ "mcp-protocol-version": "2099-01-01", "mcp-method": "tools/list" },
    { jsonrpc: "2.0", id: 1, method: "tools/list", params: { _meta: envelope("2099-01-01") } });
  check(fut.status === 400 && fut.body?.error?.data?.supported?.includes(MODERN), "unknown revision refused with supported list");

  const o = await fetch(URL_, { method: "POST", headers: { origin: "https://evil.example", "content-type": "application/json", "mcp-protocol-version": MODERN, "mcp-method": "tools/list" }, body: "{}" });
  check(o.status === 403, "Origin allowlist still enforced ahead of the handler");

  const g = await fetch(URL_);
  check(g.status === 405, "GET /mcp still 405");

  // Concurrency: the ChatGPT bridge fires overlapping calls.
  const many = await Promise.all(Array.from({ length: 8 }, () => modern("tools/list", {})));
  check(many.every((r) => r.status === 200), "8 concurrent modern requests all succeed");
  const order = (r) => (r.body?.result?.tools ?? []).map((t) => t.name).join(",");
  check(many.every((r) => order(r) === order(list)), "tools/list order is the same on every request (cacheable list)");

  // A listen stream the client abandons must be torn down, or it stays
  // registered and its keep-alive queues chunks forever (heap leak). The
  // observable symptom is the SDK's per-handler cap of 1024 open streams.
  const listenAndDrop = async (id) => {
    const ac = new AbortController();
    const r = await fetch(URL_, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream",
        "mcp-protocol-version": MODERN, "mcp-method": "subscriptions/listen" },
      body: JSON.stringify({ jsonrpc: "2.0", id, method: "subscriptions/listen",
        params: { notifications: { toolsListChanged: true }, _meta: envelope() } }),
      signal: ac.signal,
    });
    const { value } = await r.body.getReader().read();
    ac.abort();
    return new TextDecoder().decode(value);
  };
  const ACK = "notifications/subscriptions/acknowledged";
  check((await listenAndDrop(1)).includes(ACK), "subscriptions/listen is acknowledged");
  for (let i = 2; i <= 1024; i++) await listenAndDrop(i);
  await new Promise((r) => setTimeout(r, 200));
  const next = await listenAndDrop(1025);
  check(next.includes(ACK) && !next.includes("Subscription limit reached"),
    "a listen stream is still accepted after 1024 dropped ones (disconnects tear streams down)");

  const det1 = logLines().find((l) => l.tool === "get_artwork_details" && l.ok);
  check(det1?.client === "modern-wire-test" && det1?.client_version === "0" && det1?.protocol === MODERN,
    "a modern tool-call log line names the envelope's client, version and protocol");
  check(JSON.stringify(det1?.capabilities) === JSON.stringify(["extensions"])
    && JSON.stringify(det1?.extensions) === JSON.stringify(["io.modelcontextprotocol/ui"]),
    "it logs capability and extension names only, not their values");
  check(!logLines().some((l) => l.message === "initialize"), "modern requests log no initialize line");

  console.log("HTTP, legacy wire");
  const init = await post({}, { jsonrpc: "2.0", id: 1, method: "initialize",
    params: { protocolVersion: LEGACY, capabilities: {}, clientInfo: { name: "t", version: "0" } } });
  check(init.body?.result?.protocolVersion === LEGACY, "legacy initialize negotiates 2025-11-25");
  const ll = await post({ "mcp-protocol-version": LEGACY }, { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
  check(ll.body?.result?.tools?.length === TOOL_COUNT, `legacy tools/list returns ${TOOL_COUNT} tools`);
  check(ll.body?.result != null && !("ttlMs" in ll.body.result) && !("cacheScope" in ll.body.result), "legacy tools/list has no cache fields");
  await new Promise((r) => setTimeout(r, 200));
  const inits = logLines().filter((l) => l.message === "initialize");
  check(inits.length === 1 && inits[0].level === "info" && inits[0].client === "t" && inits[0].client_version === "0"
    && inits[0].protocol === LEGACY, "a legacy initialize logs one line naming its client");
} finally {
  child.kill();
}

// ── stdio ─────────────────────────────────────────────────────────
console.log("stdio, modern wire");
const sp = spawn("node", ["dist/index.js"], {
  env: { ...process.env, ENABLE_FIND_SIMILAR: "true", MCP_SKIP_STARTUP_WARM: "1", VOCAB_DB_PATH, TRANSCRIPTIONS_DB_PATH },
  stdio: ["pipe", "pipe", "ignore"],
});
const pending = new Map();
createInterface({ input: sp.stdout }).on("line", (l) => {
  const m = parse(l); if (m?.id != null && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
});
const req = (msg) => new Promise((r) => { pending.set(msg.id, r); sp.stdin.write(JSON.stringify(msg) + "\n"); });
try {
  const d = await req({ jsonrpc: "2.0", id: 1, method: "server/discover", params: { supportedVersions: [MODERN], _meta: envelope() } });
  check(d.result?.supportedVersions?.includes(MODERN), "stdio server/discover pins 2026-07-28");
  const l = await req({ jsonrpc: "2.0", id: 2, method: "tools/list", params: { _meta: envelope() } });
  check(l.result?.tools?.length === TOOL_COUNT, `stdio modern tools/list returns ${TOOL_COUNT} tools`);
  const c = await req({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "get_artwork_details", arguments: { objectNumber: "FX-1" }, _meta: envelope() } });
  check(c.result?.structuredContent?.objectNumber === "FX-1", "stdio modern tools/call returns structuredContent");
} finally {
  sp.kill();
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
