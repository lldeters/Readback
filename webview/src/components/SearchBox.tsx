// The graph search (WP23, P1-104): a combobox with a list of matches (the APG combobox pattern with
// aria-activedescendant, so the focus stays in the field). Typing highlights the matching nodes on
// the canvas, the arrow keys move through the list, Enter moves to the active match (or the first)
// and focuses it, Escape closes the list and then clears the search and returns to the canvas.
// '/' and Ctrl+F (Cmd+F) focus the field: the page's own keys and hearback.focusGraphSearch, each
// a request held against VS Code's focus handling (focusHold.ts).
import * as l10n from '@vscode/l10n';
import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import { holdFocus } from '../focusHold';
import { nodeKindText, nodeText } from '../graph/aria';
import { hasKind, type DocumentIndex } from '../graph/documentIndex';
import type { SearchMatch } from '../graph/search';

/** At most this many matches are listed; the canvas highlights all of them. */
export const MAX_LISTED_MATCHES = 20;

export interface SearchBoxProps {
  readonly query: string;
  readonly matches: readonly SearchMatch[];
  /** The shown document, for the kinds of the matches; undefined while there is none. */
  readonly index: DocumentIndex | undefined;
  /** Bumped to move the keyboard focus into the field (focusSearch, '/', Ctrl+F). */
  readonly focusSignal: number;
  readonly onQueryChange: (query: string) => void;
  /** Enter or a click on a match: move to its node. */
  readonly onAccept: (nodeId: string) => void;
  /** Escape in an empty field: leave the search for the canvas. */
  readonly onLeave: () => void;
}

/** The text with the match marked, as text nodes only. */
function MatchText({ match }: { readonly match: SearchMatch }) {
  const { text, start, length } = match;
  return (
    <span className="search__text">
      {text.slice(0, start)}
      <mark className="search__mark">{text.slice(start, start + length)}</mark>
      {text.slice(start + length)}
    </span>
  );
}

export function SearchBox({
  query,
  matches,
  index,
  focusSignal,
  onQueryChange,
  onAccept,
  onLeave,
}: SearchBoxProps) {
  const listId = useId();
  const field = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const listed = matches.slice(0, MAX_LISTED_MATCHES);
  const expanded = open && listed.length > 0;
  const activeIndex = Math.min(active, listed.length - 1);
  const optionId = (position: number): string => `${listId}-${String(position)}`;

  // Each request holds the focus briefly against VS Code's own focus handling of a revealed panel
  // (focusHold.ts); the next request or unmounting releases it.
  useEffect(() => {
    const element = field.current;
    if (focusSignal <= 0 || element === null) {
      return undefined;
    }
    return holdFocus(element, () => {
      element.focus();
      element.select();
    });
  }, [focusSignal]);

  const accept = (position: number): void => {
    const match = listed[position];
    if (match !== undefined) {
      setOpen(false);
      onAccept(match.nodeId);
    }
  };

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    switch (event.key) {
      case 'ArrowDown':
        event.preventDefault();
        setOpen(true);
        setActive(expanded ? (activeIndex + 1) % listed.length : 0);
        return;
      case 'ArrowUp':
        event.preventDefault();
        setOpen(true);
        setActive(expanded ? (activeIndex - 1 + listed.length) % listed.length : listed.length - 1);
        return;
      case 'Enter':
        event.preventDefault();
        accept(expanded ? activeIndex : 0);
        return;
      case 'Escape':
        event.preventDefault();
        // Not to the canvas: the canvas's own Escape leaves the focus mode.
        event.stopPropagation();
        if (expanded) {
          setOpen(false);
        } else {
          onQueryChange('');
          onLeave();
        }
        return;
      default:
        return;
    }
  };

  return (
    <div className="search">
      <input
        ref={field}
        className="search__field"
        type="search"
        role="combobox"
        aria-label={l10n.t('Search the graph')}
        placeholder={l10n.t('Search')}
        aria-expanded={expanded}
        aria-controls={listId}
        aria-autocomplete="list"
        {...(expanded && activeIndex >= 0
          ? { 'aria-activedescendant': optionId(activeIndex) }
          : {})}
        value={query}
        disabled={index === undefined}
        spellCheck={false}
        autoComplete="off"
        onChange={(event) => {
          onQueryChange(event.target.value);
          setActive(0);
          setOpen(event.target.value.trim() !== '');
        }}
        onKeyDown={onKeyDown}
        onBlur={() => {
          setOpen(false);
        }}
      />
      <ul
        id={listId}
        className="search__list"
        role="listbox"
        aria-label={l10n.t('Matches')}
        hidden={!expanded}
      >
        {listed.map((match, position) => {
          const node = index?.node(match.nodeId);
          return (
            <li
              key={match.nodeId}
              id={optionId(position)}
              className="search__option"
              role="option"
              aria-selected={position === activeIndex}
              // Keep the focus in the field while the pointer picks a match.
              onMouseDown={(event) => {
                event.preventDefault();
              }}
              onClick={() => {
                accept(position);
              }}
            >
              {node !== undefined && hasKind(node, 'exit') ? (
                // An exit's label is the engine's English word: the localized name says it all.
                <span className="search__text">{nodeText(node)}</span>
              ) : (
                <>
                  <MatchText match={match} />
                  {node === undefined ? null : (
                    <span className="search__kind">{nodeKindText(node.kind)}</span>
                  )}
                </>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
