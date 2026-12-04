// What the page shares with the canvas of every view (WP23): the selected node, the node at the
// editor's cursor (highlight), the search matches, requests to move to a node, and what the canvas
// reports back (a click, Enter, Escape, the viewport). The app provides it by context; a view
// rendered on its own (tests) gets a canvas that keeps its selection to itself.
import { createContext, useContext } from 'react';
import type { Viewport } from '../state/viewState';

/** Moves the viewport to a node; `moveFocus` also moves the keyboard focus there. */
export interface FocusRequest {
  readonly nodeId: string;
  /** Bumped for every request, so that asking for the same node again moves there again. */
  readonly sequence: number;
  readonly moveFocus: boolean;
  /**
   * The element that had the keyboard focus when the request was made. The canvas hands the focus
   * on only while it is still there, or nowhere (the element left the page): a user who moved on
   * while the canvas brought the box into view keeps the focus where they put it.
   */
  readonly from: Element | null;
}

/** The request after `last`, from the element that has the keyboard focus now. */
export function nextFocusRequest(
  last: FocusRequest | undefined,
  nodeId: string,
  moveFocus: boolean,
  from: Element | null,
): FocusRequest {
  return { nodeId, sequence: (last?.sequence ?? 0) + 1, moveFocus, from };
}

/** Moves the canvas to a viewport (the test hook setViewport). */
export interface ViewportRequest {
  readonly viewport: Viewport;
  readonly sequence: number;
}

export interface GraphInteraction {
  /** The selected node: a box, or a member that a class card shows as a row. */
  readonly selected: string | undefined;
  /** The node at the editor's cursor (cursor sync, highlight). */
  readonly highlighted: string | undefined;
  /** The nodes the search matches. */
  readonly matches: ReadonlySet<string>;
  readonly focusRequest: FocusRequest | undefined;
  /** A move of the canvas that the page asks for, as panning and zooming would make it. */
  readonly viewportRequest?: ViewportRequest | undefined;
  /** The viewport the page saved for the shown graph, restored instead of fitting the graph. */
  readonly savedViewport: Viewport | undefined;
  /** Whether motion is reduced (VS Code's setting or the system's): moves are not animated. */
  readonly reduceMotion: boolean;
  /** The node the view was opened for: in the tab order while nothing is selected. */
  readonly defaultNode: string | undefined;
  /** Selects a node, or clears the selection. */
  readonly select: (nodeId: string | undefined) => void;
  /**
   * Selects a node and moves the viewport and the keyboard focus to it, expanding the groups that
   * hide it (arrow keys, search, the details pane).
   */
  readonly moveTo: (nodeId: string) => void;
  /**
   * Moves the viewport and the keyboard focus to a drawn box without selecting it, as Tab onto a
   * rendered box does (the canvas's stand-in tab stop).
   */
  readonly focusBox: (boxId: string) => void;
  /** Reveals the node in the editor (openNode); a double-click or Shift+Enter focuses the editor. */
  readonly open: (nodeId: string, focusEditor: boolean) => void;
  /** Escape on the canvas: leaves the focus mode. */
  readonly escape: () => void;
  /** The viewport after the user or the page moved it. */
  readonly viewportChanged: (viewport: Viewport) => void;
  /**
   * Test mode: the viewport the canvas shows, whenever it changes (also one that React Flow set
   * itself, which viewportChanged does not hear of).
   */
  readonly viewportShown?: ((viewport: Viewport) => void) | undefined;
}

export const GraphInteractionContext = createContext<GraphInteraction | undefined>(undefined);

export function useGraphInteraction(): GraphInteraction | undefined {
  return useContext(GraphInteractionContext);
}

/** The class names a node or row shows for the selection, the highlight and the search. */
export function interactionClasses(
  interaction: Pick<GraphInteraction, 'selected' | 'highlighted' | 'matches'> | undefined,
  nodeId: string,
): string {
  if (interaction === undefined) {
    return '';
  }
  return [
    interaction.selected === nodeId ? 'is-selected' : '',
    interaction.highlighted === nodeId ? 'is-highlighted' : '',
    interaction.matches.has(nodeId) ? 'is-search-match' : '',
  ]
    .filter((name) => name !== '')
    .join(' ');
}

/** Whether VS Code (body class) or the system asks for reduced motion. */
export function prefersReducedMotion(view: Window = window): boolean {
  if (view.document.body.classList.contains('vscode-reduce-motion')) {
    return true;
  }
  // jsdom has no matchMedia.
  return typeof view.matchMedia === 'function'
    ? view.matchMedia('(prefers-reduced-motion: reduce)').matches
    : false;
}
