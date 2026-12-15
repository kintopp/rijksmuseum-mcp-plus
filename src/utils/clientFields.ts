import {
  CLIENT_CAPABILITIES_META_KEY,
  CLIENT_INFO_META_KEY,
  PROTOCOL_VERSION_META_KEY,
} from "@modelcontextprotocol/server";

/** The revision that replaced `initialize` with a per-request `_meta` envelope. */
export const ENVELOPE_REVISION = "2026-07-28";

// Client-supplied, so every string is capped: the envelope may run to the request body limit.
const FIELD_MAX = 100;
const LIST_MAX = 20;

const clip = (v: unknown): string | undefined =>
  typeof v === "string" && v ? v.slice(0, FIELD_MAX) : undefined;

const names = (o: unknown): string[] | undefined =>
  o && typeof o === "object" && !Array.isArray(o)
    ? Object.keys(o).filter(Boolean).slice(0, LIST_MAX).map((k) => k.slice(0, FIELD_MAX))
    : undefined;

/** Log fields naming a client: name, version, protocol revision, and the names (not values) of its capabilities. */
export function clientFields(info: unknown, protocol: unknown, capabilities: unknown): Record<string, unknown> {
  const i = info && typeof info === "object" ? (info as Record<string, unknown>) : undefined;
  const client = clip(i?.name);
  const version = clip(i?.version);
  const revision = clip(protocol);
  const caps = names(capabilities);
  const extensions = names(
    capabilities && typeof capabilities === "object" ? (capabilities as Record<string, unknown>).extensions : undefined
  );
  return {
    ...(client && { client }),
    ...(version && { client_version: version }),
    ...(revision && { protocol: revision }),
    ...(caps?.length && { capabilities: caps }),
    ...(extensions?.length && { extensions }),
  };
}

/**
 * A 2026-07-28 request names its client in every envelope; a 2025 one only in
 * `initialize`, which the HTTP entry logs itself.
 */
export function envelopeClientFields(ctx: unknown): Record<string, unknown> {
  const envelope = (ctx as { mcpReq?: { envelope?: Record<string, unknown> } } | undefined)?.mcpReq?.envelope;
  if (!envelope) return {};
  return clientFields(
    envelope[CLIENT_INFO_META_KEY],
    envelope[PROTOCOL_VERSION_META_KEY],
    envelope[CLIENT_CAPABILITIES_META_KEY]
  );
}
