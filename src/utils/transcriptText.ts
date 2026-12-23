/**
 * Text handling for machine transcriptions, shared by the database builder
 * (scripts/build-transcriptions-db.mjs) and the server. Both must fold words the
 * same way: the full-text index is contentless and holds only folded words, so a
 * change to `transcriptTokens` needs a rebuilt database (bump INDEX_VERSION).
 */

/** Version of the folding rules; written to version_info.index_version by the builder. */
export const INDEX_VERSION = 1;

export interface TranscriptToken {
  /** Folded form: lower case, no diacritics, long s as s, line-end hyphens closed up. */
  norm: string;
  /** Offsets of the original word in the transcription. */
  start: number;
  end: number;
}

const CJK = "\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}";
const WORD = `(?:(?![${CJK}])[\\p{L}\\p{M}\\p{Nd}])+`;
// Chinese and Japanese are written without spaces, so each character is its own token
// and a query for several of them becomes a phrase. In other scripts a word broken over
// two lines is one token, but only where the next line starts in lower case: "VRIJ-\nMAKEN"
// is as often a compound as a break.
const TOKEN_RE = new RegExp(`[${CJK}]|${WORD}(?:[-⸗=¬]\\n(?=\\p{Ll})${WORD})*`, "gu");

/** Letters that NFKD leaves alone. It already maps ſ to s, ĳ to ij and ᵉ to e. */
const LETTERS: Record<string, string> = { "æ": "ae", "œ": "oe", "ß": "ss", "ø": "o", "ł": "l", "đ": "d", "ð": "d", "þ": "th", "ꝛ": "r" };

function foldWord(word: string): string {
  return word
    .replace(/[-⸗=¬]\n/g, "")
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    .replace(/[æœßøłđðþꝛ]/g, (c) => LETTERS[c]);
}

export function transcriptTokens(text: string): TranscriptToken[] {
  const tokens: TranscriptToken[] = [];
  for (const m of text.matchAll(TOKEN_RE)) {
    const norm = foldWord(m[0]);
    if (norm) tokens.push({ norm, start: m.index, end: m.index + m[0].length });
  }
  return tokens;
}

/** What the full-text index stores for a transcription. */
export function indexText(text: string): string {
  return transcriptTokens(text).map((t) => t.norm).join(" ");
}

const ENTITIES: Record<string, string> = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'", "&nbsp;": " " };

/** Turn the OCR model's HTML tables and LaTeX fragments into plain text. */
export function cleanTranscription(raw: string): string {
  return raw
    .replace(/\r\n?/g, "\n")
    .replace(/<\/t[dh]>\s*<t[dh]\b[^>]*>/gi, " | ")
    .replace(/<\/tr>/gi, "\n")
    // Tags that separate words must leave white space behind.
    .replace(/\n?<(?:table|div)\b[^>]*>|<(?:\/div|br)\b[^>]*>\n?/gi, "\n")
    .replace(/<img\b[^>]*>/gi, " ")
    .replace(/<\/?(?:table|thead|tbody|tr|td|th)\b[^>]*>/gi, "")
    .replace(/&(?:amp|lt|gt|quot|#39|nbsp);/g, (e) => ENTITIES[e])
    // Only spans that carry LaTeX, or that the model padded with spaces: "$5 and $10" is money.
    .replace(/\$([^$\n]{0,200})\$/g, (span: string, body: string) =>
      /[\\^_]/.test(body) || /^ .* $/.test(body) ? plainMath(body) : span)
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function plainMath(body: string): string {
  return body
    .replace(/(\d)\s*\\frac/g, "$1 \\frac")
    .replace(/\\frac\s*\{([^{}]*)\}\s*\{([^{}]*)\}/g, "$1/$2")
    .replace(/\\times/g, "×")
    .replace(/\\circ/g, "°")
    .replace(/\\l?dots/g, "…")
    .replace(/\\([a-zA-Z]+)/g, "$1")
    .replace(/[\^_]\s*\{([^{}]*)\}/g, "$1")
    .replace(/[\\^{}]/g, "")
    .trim();
}

// ── Query syntax ─────────────────────────────────────────────────────
//
//   words            every word must occur (or any, with match "any")
//   "two words"      phrase
//   stem*            word start
//   a|b, a OR b      alternatives, e.g. spelling variants

interface QueryTerm {
  tokens: string[];
  prefix: boolean;
}

/** Alternatives, one of which must match. */
export interface QueryGroup {
  label: string;
  terms: QueryTerm[];
}

const MAX_QUERY_TERMS = 32;
const UNIT_RE = /("[^"]*"\*?)|(\|)|([^\s|"]+)/g;

export function parseTranscriptQuery(query: string): QueryGroup[] {
  const groups: QueryGroup[] = [];
  let joinNext = false;
  let count = 0;
  for (const m of query.matchAll(UNIT_RE)) {
    const unit = m[0];
    if (unit === "|" || unit === "OR") {
      joinNext = groups.length > 0;
      continue;
    }
    if (unit === "AND") continue;
    if (unit === "NOT") throw new Error("NOT is not supported: words cannot be excluded. To search for the word itself, write it in lower case.");
    const tokens = transcriptTokens(unit).map((t) => t.norm);
    if (tokens.length === 0) continue;
    const term = { tokens, prefix: unit.endsWith("*") };
    const last = groups[groups.length - 1];
    if (joinNext && last) {
      last.terms.push(term);
      last.label += `|${unit}`;
    } else {
      groups.push({ label: unit, terms: [term] });
    }
    joinNext = false;
    if (++count > MAX_QUERY_TERMS) throw new Error(`The query has more than ${MAX_QUERY_TERMS} words; shorten it.`);
  }
  return groups;
}

/** FTS5 expression for one group. Tokens are letters and digits only, so quoting them is safe. */
export function groupMatch(group: QueryGroup): string {
  return `(${group.terms.map((t) => `"${t.tokens.join(" ")}"${t.prefix ? " *" : ""}`).join(" OR ")})`;
}

export function queryMatch(groups: QueryGroup[], mode: "all" | "any"): string {
  return groups.map(groupMatch).join(mode === "all" ? " AND " : " OR ");
}

// ── Excerpts ─────────────────────────────────────────────────────────

interface Hit {
  group: number;
  start: number;
  end: number;
}

function findHits(tokens: TranscriptToken[], groups: QueryGroup[]): Hit[] {
  const hits: Hit[] = [];
  for (let i = 0; i < tokens.length; i++) {
    groups.forEach((group, g) => {
      for (const { tokens: want, prefix } of group.terms) {
        const last = want.length - 1;
        const matches = want.every((w, k) => {
          const have = tokens[i + k]?.norm;
          return have !== undefined && (prefix && k === last ? have.startsWith(w) : have === w);
        });
        if (matches) {
          hits.push({ group: g, start: tokens[i].start, end: tokens[i + last].end });
          break;
        }
      }
    });
  }
  return hits;
}

/**
 * Up to `max` passages around the matches, in reading order and original spelling,
 * with the matched words between ** **. Passages covering the most query words win.
 */
export function transcriptExcerpts(text: string, groups: QueryGroup[], max = 3, width = 240): string[] {
  const hits = findHits(transcriptTokens(text), groups);
  const windows: { hits: Hit[]; score: number }[] = [];
  for (let i = 0; i < hits.length;) {
    const inWindow = [hits[i]];
    while (++i < hits.length && hits[i].end - inWindow[0].start <= width) inWindow.push(hits[i]);
    windows.push({ hits: inWindow, score: new Set(inWindow.map((h) => h.group)).size * 1000 + inWindow.length });
  }
  return windows
    .sort((a, b) => b.score - a.score)
    .slice(0, max)
    .sort((a, b) => a.hits[0].start - b.hits[0].start)
    .map((w) => renderWindow(text, w.hits, width));
}

function renderWindow(text: string, hits: Hit[], width: number): string {
  const first = hits[0].start;
  const last = Math.max(...hits.map((h) => h.end));
  const pad = Math.max(30, Math.floor((width - (last - first)) / 2));
  let from = Math.max(0, first - pad);
  let to = Math.min(text.length, last + pad);
  // Move inwards to a word boundary, never into a match.
  while (from > 0 && from < first && !/\s/.test(text[from - 1])) from++;
  while (to < text.length && to > last && !/\s/.test(text[to])) to--;

  let out = "";
  let pos = from;
  for (const h of hits) {
    if (h.start < pos) continue; // overlaps the previous match
    out += `${text.slice(pos, h.start)}**${text.slice(h.start, h.end)}**`;
    pos = h.end;
  }
  out += text.slice(pos, to);
  return `${from > 0 ? "… " : ""}${out.replace(/\s+/g, " ").trim()}${to < text.length ? " …" : ""}`;
}
