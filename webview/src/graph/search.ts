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
  /** Where the query starts in `text`, in UTF-16 code units, for highlighting. */
  readonly start: number;
  readonly length: number;
}

/** At most this many matches are returned. */
export const MAX_SEARCH_MATCHES = 50;

/** Whether a word starts at `index`: the text's start, after a non-alphanumeric or in camelCase. */
function isWordStart(text: string, index: number): boolean {
  if (index === 0) {
    return true;
  }
  const previous = text.charAt(index - 1);
  const current = text.charAt(index);
  if (!/[\p{L}\p{N}]/u.test(previous)) {
    return true;
  }
  return /\p{Ll}/u.test(previous) && /\p{Lu}/u.test(current);
}

function rankOf(text: string, query: string): { rank: MatchRank; start: number } | undefined {
  if (text === query) {
    return { rank: 'exact', start: 0 };
  }
  const lowerText = text.toLowerCase();
  const lowerQuery = query.toLowerCase();
  // The offsets refer to the lowercased text, which has the same length for identifiers.
  if (lowerText === lowerQuery) {
    return { rank: 'exactIgnoringCase', start: 0 };
  }
  if (lowerText.startsWith(lowerQuery)) {
    return { rank: 'prefix', start: 0 };
  }
  let first: number | undefined;
  for (
    let index = lowerText.indexOf(lowerQuery);
    index !== -1;
    index = lowerText.indexOf(lowerQuery, index + 1)
  ) {
    if (isWordStart(text, index)) {
      return { rank: 'wordStart', start: index };
    }
    first ??= index;
  }
  return first === undefined ? undefined : { rank: 'substring', start: first };
}

function qualifiedName(index: DocumentIndex, node: Node): string {
  const names = index
    .ancestors(node.id)
    .map((id) => index.node(id)?.label ?? id)
    .reverse();
  return [...names, node.label].join('.');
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
        length: needle.length,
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
