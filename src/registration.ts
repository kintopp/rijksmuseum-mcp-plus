import { McpServer, type CacheHint } from "@modelcontextprotocol/server";
import {
  registerAppResource,
  getUiCapability,
  RESOURCE_MIME_TYPE,
} from "@modelcontextprotocol/ext-apps/server";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { RijksmuseumApiClient } from "./api/RijksmuseumApiClient.js";
import { OaiPmhClient } from "./api/OaiPmhClient.js";
import { VocabularyDb } from "./api/VocabularyDb.js";
import { GemmaDb } from "./api/GemmaDb.js";
import { GemmaModel } from "./api/GemmaModel.js";
import { TranscriptionDb } from "./api/TranscriptionDb.js";
import { TranscriptionVectors } from "./api/TranscriptionVectors.js";
import { UsageStats } from "./utils/UsageStats.js";
import {
  similarPages,
  enrichmentReviewPages,
} from "./registration/state.js";
import {
  parsePctRegion,
  parseCropPixelsRegion,
  cropPixelsToIiifPixels,
  type OobWarning,
  oobError,
  checkRegionBounds,
  type DeliveryState,
  computeDeliveryState,
  projectToFullImage,
  regionPixelDims,
} from "./registration/geometry.js";
import {
  VISION_MAX_EDGE,
  VISION_MAX_TOKENS,
  padToPatch,
  visualTokens,
  maxInspectWidth,
} from "./registration/visionSizing.js";
import {
  ARTWORK_VIEWER_RESOURCE_URI,
  stripNullCoerceBool,
  parseDimRange,
  parseSortParam,
  createLogger,
} from "./registration/helpers.js";
import { logInfo } from "./utils/log.js";

// Re-export the pure helpers that scripts/tests/test-pure-functions.mjs imports
// from dist/registration.js (that path must keep working). They live in
// ./registration/helpers.ts (imported above); the output schemas and
// visual-search functions are imported only by the individual tool registrars,
// not by this façade.
export { parseDimRange, parseSortParam, stripNullCoerceBool };


// Re-export the two state symbols that src/index.ts imports from this module.
// The rest of the module-scope state (viewerQueues, IIIF_REGION_RE, caches) lives
// in ./registration/state.ts and is consumed directly by the tool registrars.
export { similarPages, enrichmentReviewPages };

// Geometry helpers are in ./registration/geometry.ts — imported above.
// Re-export all geometry symbols (scripts/tests/test-pure-functions.mjs imports them
// from dist/registration.js and must not be modified):
export {
  parsePctRegion,
  parseCropPixelsRegion,
  cropPixelsToIiifPixels,
  type OobWarning,
  oobError,
  checkRegionBounds,
  type DeliveryState,
  computeDeliveryState,
  projectToFullImage,
  regionPixelDims,
};

// Vision-tier sizing lives in ./registration/visionSizing.ts; re-exported on the
// same path for the pure-function tests.
export {
  VISION_MAX_EDGE,
  VISION_MAX_TOKENS,
  padToPatch,
  visualTokens,
  maxInspectWidth,
};

// ─── Tool family registrars (Phase 4 split) ─────────────────────────────────
// These helpers and all tool blocks were extracted to src/registration/tools/*.ts.
// This file is now a thin dispatcher.

import { registerSearchTools } from "./registration/tools/search.js";
import { registerDetailsTools } from "./registration/tools/details.js";
import { registerBibliographyTools } from "./registration/tools/bibliography.js";
import { registerConservationTools } from "./registration/tools/conservation.js";
import { registerViewerTools } from "./registration/tools/viewer.js";
import { registerSetsTools } from "./registration/tools/sets.js";
import { registerProvenanceTools } from "./registration/tools/provenance.js";
import { registerInscriptionsTools } from "./registration/tools/inscriptions.js";
import { registerTranscriptionsTools } from "./registration/tools/transcriptions.js";
import { registerTranscriptionTopicTools } from "./registration/tools/transcriptionTopics.js";
import { registerStatsTools } from "./registration/tools/stats.js";
import { registerSimilarTools } from "./registration/tools/similar.js";
import { registerSemanticTools } from "./registration/tools/semantic.js";
import { registerMultimodalTools } from "./registration/tools/multimodal.js";

// ─── Tools ──────────────────────────────────────────────────────────

export interface GemmaHandles {
  db: GemmaDb | null;
  model: GemmaModel | null;
}

function registerTools(
  server: McpServer,
  api: RijksmuseumApiClient,
  oai: OaiPmhClient,
  vocabDb: VocabularyDb | null,
  httpPort: number | undefined,
  withLogging: ReturnType<typeof createLogger>,
  stats?: UsageStats,
  gemma?: GemmaHandles,
  transcriptionDb: TranscriptionDb | null = null,
  transcriptionVectors: TranscriptionVectors | null = null
): void {
  const publicBaseUrl = resolvePublicUrl(httpPort);
  const gemmaDb = gemma?.db ?? null;
  const gemmaModel = gemma?.model ?? null;

  registerSearchTools(server, vocabDb, withLogging, stats);
  registerDetailsTools(server, vocabDb, withLogging, stats);
  registerBibliographyTools(server, vocabDb, withLogging, stats);
  registerConservationTools(server, vocabDb, withLogging, stats);
  registerViewerTools(server, api, vocabDb, publicBaseUrl, withLogging, stats);
  registerSetsTools(server, oai, vocabDb, withLogging, stats);
  registerProvenanceTools(server, oai, vocabDb, publicBaseUrl, withLogging, stats);
  registerInscriptionsTools(server, vocabDb, withLogging, stats, transcriptionDb?.available);
  registerTranscriptionsTools(server, transcriptionDb, vocabDb, withLogging);
  registerStatsTools(server, vocabDb, withLogging, stats);
  registerSimilarTools(server, vocabDb, gemmaDb, publicBaseUrl, withLogging, stats);
  registerSemanticTools(server, gemmaDb, gemmaModel, vocabDb, withLogging, stats);
  registerMultimodalTools(server, gemmaDb, gemmaModel, vocabDb, withLogging, stats);
  registerTranscriptionTopicTools(server, transcriptionDb, transcriptionVectors, gemmaDb, gemmaModel, vocabDb, withLogging, stats);
}

// ─── MCP App Resource ────────────────────────────────────────────────

const VIEWER_FALLBACK_HTML = `<!DOCTYPE html>
<html><head><title>Artwork Viewer</title></head>
<body style="display:flex;align-items:center;justify-content:center;height:100vh;font-family:sans-serif;">
<div style="text-align:center;color:#666;">
<h1>Viewer Not Built</h1><p>Run <code>npm run build:ui</code> to build the viewer.</p>
</div></body></html>`;

let viewerHtmlCache: string | null = null;

// Anchored to THIS module's location, not a shared helper's. registration.ts
// compiles to dist/registration.js, so __dirname is dist/ and the bundled
// viewer sits alongside at dist/apps/index.html. (Importing __dirname from
// registration/helpers.ts — one directory deeper — silently resolved to
// dist/dist/apps/index.html and served the "Viewer Not Built" fallback.)
const __dirname = path.dirname(fileURLToPath(import.meta.url));

function loadViewerHtml(): string {
  if (viewerHtmlCache !== null) return viewerHtmlCache;
  const htmlPath = path.join(__dirname, "apps", "index.html");
  try {
    viewerHtmlCache = fs.readFileSync(htmlPath, "utf-8");
  } catch {
    viewerHtmlCache = VIEWER_FALLBACK_HTML;
  }
  return viewerHtmlCache;
}

// Single source of truth for the viewer's UI resource metadata. Declared both
// on the resources/list entry (so hosts can review CSP/permissions at
// connection time) and on the resources/read content item (the authoritative
// copy — content-item _meta.ui takes precedence per the MCP Apps spec). The
// bundle is a self-contained single file (vite-plugin-singlefile), so the only
// external origin is the IIIF image server: tiles load as <img> (img-src →
// resourceDomains) and info.json via fetch (connect-src → connectDomains).
const ARTWORK_VIEWER_UI_META = {
  csp: {
    resourceDomains: ["https://iiif.micr.io"],
    connectDomains: ["https://iiif.micr.io"],
  },
  permissions: {
    clipboardWrite: {},
  },
  prefersBorder: false,
};

// Hint for results that change only on deploy. Every inputSchema is strict, so after a
// schema-breaking deploy a client holding the old tools/list gets hard errors until it expires.
export const DEPLOY_STABLE_CACHE_HINT: CacheHint = { ttlMs: 3_600_000, cacheScope: "public" };

function registerAppViewerResource(server: McpServer): void {
  const resource = registerAppResource(
    server,
    "Rijksmuseum Artwork Viewer",
    ARTWORK_VIEWER_RESOURCE_URI,
    {
      description:
        "Interactive IIIF deep-zoom viewer for Rijksmuseum artworks",
      mimeType: RESOURCE_MIME_TYPE,
      _meta: { ui: ARTWORK_VIEWER_UI_META },
    },
    async () => ({
      contents: [
        {
          uri: ARTWORK_VIEWER_RESOURCE_URI,
          mimeType: RESOURCE_MIME_TYPE,
          text: loadViewerHtml(),
          _meta: { ui: ARTWORK_VIEWER_UI_META },
        },
      ],
    })
  );
  // Never let clients cache the "Viewer Not Built" fallback.
  if (loadViewerHtml() !== VIEWER_FALLBACK_HTML) resource.cacheHint = DEPLOY_STABLE_CACHE_HINT;
}

// ─── Public entry points ─────────────────────────────────────────────

export function resolvePublicUrl(httpPort?: number): string | undefined {
  if (!httpPort) return undefined;
  return process.env.PUBLIC_URL
    || (process.env.RAILWAY_PUBLIC_DOMAIN ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}` : `http://localhost:${httpPort}`);
}

export function registerAll(
  server: McpServer,
  apiClient: RijksmuseumApiClient,
  oaiClient: OaiPmhClient,
  vocabDb: VocabularyDb | null,
  httpPort?: number,
  stats?: UsageStats,
  gemma?: GemmaHandles,
  transcriptionDb: TranscriptionDb | null = null,
  transcriptionVectors: TranscriptionVectors | null = null
): void {
  registerTools(server, apiClient, oaiClient, vocabDb, httpPort, createLogger(stats), stats, gemma, transcriptionDb, transcriptionVectors);
  // The only MCP resource is the artwork viewer UI, registered next.
  registerAppViewerResource(server);

  // Log whether the connected client supports MCP Apps (SHOULD-level capability negotiation)
  server.server.oninitialized = () => {
    const clientCaps = server.server.getClientCapabilities();
    const uiCap = getUiCapability(clientCaps);
    if (uiCap) {
      logInfo(`[mcp] Client supports MCP Apps (mimeTypes: ${uiCap.mimeTypes?.join(', ') ?? 'none'})`);
    }
  };
}
