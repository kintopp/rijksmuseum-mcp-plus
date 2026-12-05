// multimodal_search latency on a deployed server vs page-cache pressure: one query repeated
// (result cache), five new queries, and the cgroup file refaults (/debug/memory) each step costs.
// New queries must be unseen by the server's result cache, so they carry a run tag.
// Usage: node scripts/tests/probe-gemma-latency-refault.mjs <base-url>
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
const BASE = process.argv[2] ?? "https://rijksmuseum-mcp-plus-production.up.railway.app";
const cg = async () => (await (await fetch(`${BASE}/debug/memory`)).json()).cgroup;
const c = new Client({ name: "latency-refault-probe", version: "1" });
await c.connect(new StreamableHTTPClientTransport(new URL(`${BASE}/mcp`)));
const call = async (args) => {
  const before = await cg(), t0 = performance.now();
  const r = await c.callTool({ name: "multimodal_search", arguments: { maxResults: 10, ...args } });
  const ms = Math.round(performance.now() - t0), after = await cg();
  const mb = before && after ? Math.round(((after.workingsetRefaultFile - before.workingsetRefaultFile) * 4096) / 1e6) : "?";
  return `${ms}${r.isError ? "!" : ""}ms/${mb}MB`;
};
const same = [];
for (let i = 0; i < 3; i++) same.push(await call({ query: "winter landscape with skaters on a frozen river" }));
console.log("same query x3 (latency/refaulted):", same.join(" "));
const fresh = [];
const TOPICS = ["a cat sleeping by the fire", "ships in a storm at sea", "portrait of a woman with a pearl necklace", "tulips in a vase", "map of Batavia", "a monkey dressed as a painter", "church interior with people", "horse market in winter"];
const tag = Date.now() % 997;
for (const t of TOPICS) fresh.push(await call({ query: `${t} ${tag}` }));
console.log("new queries:", fresh.join(" "));
const m = await cg();
if (m) console.log(`cgroup: current ${Math.round(m.currentBytes / 1e6)} / max ${m.maxBytes ? Math.round(m.maxBytes / 1e6) : "∞"} MB, anon ${Math.round(m.anonBytes / 1e6)}, file ${Math.round(m.fileBytes / 1e6)}`);
await c.close();
