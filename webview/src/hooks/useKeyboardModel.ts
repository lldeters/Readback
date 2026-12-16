// The keyboard model of the canvas (WP23, P1-115): one box at a time is in the tab order (a roving
// tabindex), the arrow keys move to the nearest box beyond the focused one's edge in their
// direction (or into and out of a package box), Home and End to the first and the last box, Enter
// opens the selected node in the editor (Shift+Enter focuses the editor), Space selects, and
// Escape leaves the focus mode. '+' and '=' zoom in, '-' zooms out and '0' fits the graph into the
// view, by the zoom buttons' steps and keeping the focused box in view (ZoomKeys in
// GraphCanvas.tsx), also where a short canvas leaves the buttons out (owner decision of 2026-12-16,
// ADR 017). React Flow's own keyboard handling is off (disableKeyboardA11y): it would select on
// Enter and unselect and blur on Escape.
import type { Node } from '@xyflow/react';
import { useCallback, type KeyboardEvent } from 'react';

/** A box with its absolute position on the canvas. */
export interface PlacedBox {
  readonly id: string;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  /** The box that encloses this one (a package box around its modules), if any. */
  readonly parent?: string | undefined;
}

export type ArrowKey = 'ArrowUp' | 'ArrowDown' | 'ArrowLeft' | 'ArrowRight';

const DIRECTIONS: Readonly<Record<ArrowKey, { readonly dx: number; readonly dy: number }>> = {
  ArrowUp: { dx: 0, dy: -1 },
  ArrowDown: { dx: 0, dy: 1 },
  ArrowLeft: { dx: -1, dy: 0 },
  ArrowRight: { dx: 1, dy: 0 },
};

function isArrowKey(key: string): key is ArrowKey {
  return Object.hasOwn(DIRECTIONS, key);
}

/** The boxes of React Flow nodes with absolute positions (a child's position is its parent's). */
export function placedBoxes(nodes: readonly Node[]): PlacedBox[] {
  const placed = new Map<string, PlacedBox>();
  for (const node of nodes) {
    const parent = node.parentId === undefined ? undefined : placed.get(node.parentId);
    placed.set(node.id, {
      id: node.id,
      x: node.position.x + (parent?.x ?? 0),
      y: node.position.y + (parent?.y ?? 0),
      width: node.width ?? node.measured?.width ?? 0,
      height: node.height ?? node.measured?.height ?? 0,
      ...(node.parentId === undefined ? {} : { parent: node.parentId }),
    });
  }
  return [...placed.values()];
}

/** How far a box may reach back over the edge it lies beyond (rounding of the laid-out sizes). */
const EDGE_TOLERANCE = 1;

/** The ids of the boxes that enclose a box, innermost first. */
function enclosing(box: PlacedBox, byId: ReadonlyMap<string, PlacedBox>): Set<string> {
  const ids = new Set<string>();
  for (let parent = box.parent; parent !== undefined && !ids.has(parent);) {
    ids.add(parent);
    parent = byId.get(parent)?.parent;
  }
  return ids;
}

/**
 * The nearest box in the direction of an arrow key. A box counts when it lies wholly beyond the
 * start box's edge in that direction, so that Left and Right never move within a column and Up and
 * Down never within a row; the distance along the direction runs from edge to edge, and the
 * distance across it, between the centers, weighs twice, so that the box straight ahead wins over
 * a closer one off to the side. A box that encloses the start box, or that the start box encloses
 * (a package box and its modules), lies beyond no edge of it. A box the start box encloses counts
 * when its center lies ahead of the start box's center, measured between the centers: the keys
 * move into a package box. A box that encloses the start box counts in every direction, measured
 * from the start box's edge to its own edge in the key's direction: the keys move out to the
 * package box, but a sibling that lies ahead inside the package box is nearer. Without a box ahead
 * the focus moves to the box around the start box, if any, else it stays.
 */
export function neighborOf(
  boxes: readonly PlacedBox[],
  from: string,
  key: ArrowKey,
): string | undefined {
  const start = boxes.find((box) => box.id === from);
  if (start === undefined) {
    return undefined;
  }
  const byId = new Map(boxes.map((box) => [box.id, box]));
  const outer = enclosing(start, byId);
  const { dx, dy } = DIRECTIONS[key];
  const centerX = start.x + start.width / 2;
  const centerY = start.y + start.height / 2;
  let best: { readonly id: string; readonly score: number } | undefined;
  for (const box of boxes) {
    if (box.id === from) {
      continue;
    }
    const offsetX = box.x + box.width / 2 - centerX;
    const offsetY = box.y + box.height / 2 - centerY;
    let along: number;
    if (outer.has(box.id)) {
      // Out to a box around the start: from the start's edge in the key's direction to the
      // enclosing box's edge on the same side.
      along =
        dx > 0
          ? box.x + box.width - (start.x + start.width)
          : dx < 0
            ? start.x - box.x
            : dy > 0
              ? box.y + box.height - (start.y + start.height)
              : start.y - box.y;
    } else if (enclosing(box, byId).has(from)) {
      // Into a box inside the start: between the centers.
      along = offsetX * dx + offsetY * dy;
      if (along < 1) {
        continue;
      }
    } else {
      // The gap between the start's edge in the key's direction and the box's facing edge.
      along =
        dx > 0
          ? box.x - (start.x + start.width)
          : dx < 0
            ? start.x - (box.x + box.width)
            : dy > 0
              ? box.y - (start.y + start.height)
              : start.y - (box.y + box.height);
      if (along < -EDGE_TOLERANCE) {
        continue;
      }
    }
    const across = Math.abs(offsetX * dy - offsetY * dx);
    const score = Math.max(0, along) + 2 * across;
    if (best === undefined || score < best.score) {
      best = { id: box.id, score };
    }
  }
  return (
    best?.id ?? (start.parent !== undefined && byId.has(start.parent) ? start.parent : undefined)
  );
}

/** What the zoom controls' buttons do: Zoom in, Zoom out and Fit view. */
export type ZoomAction = 'zoomIn' | 'zoomOut' | 'fitView';

/**
 * The keys of the zoom actions, by KeyboardEvent.key: the keypad's plus, minus and 0 report the
 * same keys. '=' shares its key with '+' on US keyboards, where '+' needs Shift.
 */
const ZOOM_KEYS: Readonly<Record<string, ZoomAction>> = {
  '+': 'zoomIn',
  '=': 'zoomIn',
  '-': 'zoomOut',
  '0': 'fitView',
};

/** The zoom keys as aria-keyshortcuts names them on the zoom controls' buttons ("Plus" is '+'). */
export const ZOOM_KEY_SHORTCUTS: Readonly<Record<ZoomAction, string>> = {
  zoomIn: 'Plus =',
  zoomOut: '-',
  fitView: '0',
};

/** Whether the keyboard focus is in a field, where '/', '+', '-' and '0' are text. */
export function inField(target: EventTarget | null): boolean {
  return (
    target instanceof HTMLInputElement ||
    target instanceof HTMLTextAreaElement ||
    target instanceof HTMLSelectElement ||
    (target instanceof HTMLElement && target.isContentEditable)
  );
}

/** What zoomAction() reads from a key press. */
export type ZoomKeyPress = Pick<
  globalThis.KeyboardEvent,
  'key' | 'altKey' | 'ctrlKey' | 'metaKey' | 'isComposing' | 'target'
>;

/**
 * The zoom action of a key press in the canvas, if any. With Ctrl, Cmd or Alt the key belongs to
 * VS Code (Ctrl+= and Ctrl+- zoom the window) or the keyboard layout; in a field (the call graph's
 * Call levels) it is text or chooses an option; and while an input method composes text, the key
 * is part of that text. On a button in the canvas (the edge toggles, Compare with language server,
 * the zoom buttons) the key zooms. Shift is allowed: '+' needs it on many keyboards.
 */
export function zoomAction(press: ZoomKeyPress): ZoomAction | undefined {
  if (
    press.altKey ||
    press.ctrlKey ||
    press.metaKey ||
    press.isComposing ||
    inField(press.target)
  ) {
    return undefined;
  }
  return Object.hasOwn(ZOOM_KEYS, press.key) ? ZOOM_KEYS[press.key] : undefined;
}

export interface KeyboardModelOptions {
  readonly boxes: readonly PlacedBox[];
  /** The node a key acts on when the focused box contains it (a selected row of a card). */
  readonly selectedIn: (boxId: string) => string | undefined;
  /** Selects a box and moves the keyboard focus to it. */
  readonly moveTo: (boxId: string) => void;
  readonly select: (nodeId: string) => void;
  readonly open: (nodeId: string, focusEditor: boolean) => void;
  readonly escape: () => void;
  /**
   * Zooms or fits by the step of the zoom controls' button for the action, whether or not it is
   * shown, keeping the box that has the focus (`target` or the box around it) in view.
   */
  readonly zoom: (action: ZoomAction, target: EventTarget | null) => void;
}

/**
 * The key handler of the canvas. The zoom keys act wherever the focus is in the canvas but in a
 * field (zoomAction()); the other keys act only while a box itself has the focus, not a button or
 * input inside it.
 */
export function useKeyboardModel({
  boxes,
  selectedIn,
  moveTo,
  select,
  open,
  escape,
  zoom,
}: KeyboardModelOptions): (event: KeyboardEvent<HTMLElement>) => void {
  return useCallback(
    (event: KeyboardEvent<HTMLElement>) => {
      const action = zoomAction(event.nativeEvent);
      if (action !== undefined) {
        // No announcement: the buttons make none either, and the viewport is no text.
        event.preventDefault();
        zoom(action, event.target);
        return;
      }
      const target = event.target;
      if (
        !(target instanceof HTMLElement) ||
        !target.classList.contains('react-flow__node') ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey
      ) {
        // Escape in a list or a field closes it, not the focus mode.
        if (
          event.key === 'Escape' &&
          !(target instanceof HTMLInputElement) &&
          !(target instanceof HTMLSelectElement)
        ) {
          escape();
        }
        return;
      }
      const id = target.dataset.id;
      if (id === undefined) {
        return;
      }
      const key = event.key;
      let next: string | undefined;
      if (isArrowKey(key)) {
        next = neighborOf(boxes, id, key);
      } else if (key === 'Home') {
        next = boxes[0]?.id;
      } else if (key === 'End') {
        next = boxes.at(-1)?.id;
      } else if (key === 'Enter') {
        event.preventDefault();
        const node = selectedIn(id) ?? id;
        select(node);
        open(node, event.shiftKey);
        return;
      } else if (key === ' ') {
        event.preventDefault();
        select(selectedIn(id) ?? id);
        return;
      } else if (key === 'Escape') {
        escape();
        return;
      } else {
        return;
      }
      // Arrows, Home and End: the page does not scroll, and the focus moves even without a box.
      event.preventDefault();
      if (next !== undefined && next !== id) {
        moveTo(next);
      }
    },
    [boxes, selectedIn, moveTo, select, open, escape, zoom],
  );
}
