// Search over the nodes of a document (P1-104): ranked matches of the labels, so that the box can
// highlight them and Enter focuses the first. A query with a dot also matches qualified names
// (the labels of the containers and the node joined by dots, e.g. RetryingClient.get).
import type { Node } from '../../../src/shared/generated/graph';
import type { DocumentIndex } from './documentIndex';

/** How well a label matches, best first. */
export const MATCH_RANKS = [
  'exact',
  'exactIgnoringCase',
  'prefix',
  'wordStart',
  'substring',
] as const;

export type MatchRank = (typeof MATCH_RANKS)[number];

export interface SearchMatch {
  readonly nodeId: string;
  /** The text that matched: the label, or the qualified name for a query with a dot. */
  readonly text: string;
  readonly rank: MatchRank;
  /** Where the match starts in `text` and how long it is, in UTF-16 code units, for highlighting. */
  readonly start: number;
  readonly length: number;
}

/** At most this many matches are returned. */
export const MAX_SEARCH_MATCHES = 50;

/** The code point that ends just before `index`, or undefined at the start. */
function codePointBefore(text: string, index: number): string | undefined {
  if (index <= 0) {
    return undefined;
  }
  const last = text.charCodeAt(index - 1);
  const start = last >= 0xdc00 && last <= 0xdfff && index >= 2 ? index - 2 : index - 1;
  const point = text.codePointAt(start);
  return point === undefined ? undefined : String.fromCodePoint(point);
}

/** Whether a word starts at `index`: the text's start, after a non-alphanumeric or in camelCase. */
function isWordStart(text: string, index: number): boolean {
  const previous = codePointBefore(text, index);
  if (previous === undefined) {
    return true;
  }
  const point = text.codePointAt(index);
  const current = point === undefined ? '' : String.fromCodePoint(point);
  if (!/[\p{L}\p{N}]/u.test(previous)) {
    return true;
  }
  return /\p{Ll}/u.test(previous) && /\p{Lu}/u.test(current);
}

/**
 * A text lowercased code point by code point, with the span of the original code point that each
 * of its UTF-16 code units comes from. Lowercasing can change the length (İ becomes i plus a
 * combining dot), so offsets found in the lowercased text are mapped back through the spans.
 */
interface Folded {
  readonly text: string;
  readonly starts: readonly number[];
  readonly ends: readonly number[];
}

function fold(text: string): Folded {
  let lower = '';
  const starts: number[] = [];
  const ends: number[] = [];
  let offset = 0;
  for (const character of text) {
    const folded = character.toLowerCase();
    for (let unit = folded.length; unit > 0; unit--) {
      starts.push(offset);
      ends.push(offset + character.length);
    }
    lower += folded;
    offset += character.length;
  }
  return { text: lower, starts, ends };
}

interface Found {
  readonly rank: MatchRank;
  /** Where the match starts and how long it is, in the original text. */
  readonly start: number;
  readonly length: number;
}

function rankOf(text: string, query: string): Found | undefined {
  if (text === query) {
    return { rank: 'exact', start: 0, length: text.length };
  }
  const lowerText = fold(text);
  const lowerQuery = fold(query).text;
  if (lowerText.text === lowerQuery) {
    return { rank: 'exactIgnoringCase', start: 0, length: text.length };
  }
  /** The match at an offset of the lowercased text, in the original text. */
  const spanAt = (index: number): { start: number; length: number } => {
    const start = lowerText.starts[index] ?? 0;
    const end = lowerText.ends[index + lowerQuery.length - 1] ?? text.length;
    return { start, length: end - start };
  };
  if (lowerText.text.startsWith(lowerQuery)) {
    return { rank: 'prefix', ...spanAt(0) };
  }
  let first: number | undefined;
  for (
    let index = lowerText.text.indexOf(lowerQuery);
    index !== -1;
    index = lowerText.text.indexOf(lowerQuery, index + 1)
  ) {
    const span = spanAt(index);
    if (isWordStart(text, span.start)) {
      return { rank: 'wordStart', ...span };
    }
    first ??= index;
  }
  return first === undefined ? undefined : { rank: 'substring', ...spanAt(first) };
}

/**
 * The containers' labels and the node's label joined with dots. A label that already starts with
 * its container's qualified name (the call graph labels functions with their qualified name,
 * `Service.nested.inner`) replaces it rather than repeating it.
 */
function qualifiedName(index: DocumentIndex, node: Node): string {
  let name = '';
  for (const id of [...index.ancestors(node.id).reverse(), node.id]) {
    const label = index.node(id)?.label ?? id;
    name = name === '' || label.startsWith(`${name}.`) ? label : `${name}.${label}`;
  }
  return name;
}

/**
 * The nodes whose label (or, for a query with a dot, whose qualified name) contains the query,
 * ignoring case: exact matches first, then prefixes, word starts and other substrings; within a
 * rank shorter texts first, then document order. Hidden and collapsed nodes are included, so that
 * focusing a match can reveal it.
 */
export function searchNodes(
  index: DocumentIndex,
  query: string,
  limit = MAX_SEARCH_MATCHES,
): SearchMatch[] {
  const needle = query.trim();
  if (needle === '') {
    return [];
  }
  const qualified = needle.includes('.');
  const matches: (SearchMatch & { readonly order: number })[] = [];
  for (const node of index.nodes) {
    const text = qualified ? qualifiedName(index, node) : node.label;
    const found = rankOf(text, needle);
    if (found !== undefined) {
      matches.push({
        nodeId: node.id,
        text,
        rank: found.rank,
        start: found.start,
        length: found.length,
        order: index.orderOf(node.id),
      });
    }
  }
  matches.sort(
    (a, b) =>
      MATCH_RANKS.indexOf(a.rank) - MATCH_RANKS.indexOf(b.rank) ||
      a.text.length - b.text.length ||
      a.order - b.order,
  );
  return matches.slice(0, Math.max(0, limit)).map(({ order: _order, ...match }) => match);
}
