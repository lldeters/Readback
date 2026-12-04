// The keyboard model of the canvas (WP23, P1-115): one box at a time is in the tab order (a roving
// tabindex), the arrow keys move to the nearest box beyond the focused one's edge in their
// direction, Home and End to the first and the last box, Enter opens the selected node in the
// editor (Shift+Enter focuses the editor), Space selects, and Escape leaves the focus mode. React Flow's own keyboard handling is off
// (disableKeyboardA11y): it would select on Enter and unselect and blur on Escape.
import type { Node } from '@xyflow/react';
import { useCallback, type KeyboardEvent } from 'react';

/** A box with its absolute position on the canvas. */
export interface PlacedBox {
  readonly id: string;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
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
    });
  }
  return [...placed.values()];
}

/** How far a box may reach back over the edge it lies beyond (rounding of the laid-out sizes). */
const EDGE_TOLERANCE = 1;

/**
 * The nearest box in the direction of an arrow key. A box counts when it lies wholly beyond the
 * start box's edge in that direction, so that Left and Right never move within a column and Up and
 * Down never within a row; the distance along the direction runs from edge to edge, and the
 * distance across it, between the centers, weighs twice, so that the box straight ahead wins over
 * a closer one off to the side. Without a box beyond the edge the focus stays.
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
  const { dx, dy } = DIRECTIONS[key];
  const centerX = start.x + start.width / 2;
  const centerY = start.y + start.height / 2;
  let best: { readonly id: string; readonly score: number } | undefined;
  for (const box of boxes) {
    if (box.id === from) {
      continue;
    }
    // The gap between the start's edge in the key's direction and the box's facing edge.
    const along =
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
    const offsetX = box.x + box.width / 2 - centerX;
    const offsetY = box.y + box.height / 2 - centerY;
    const across = Math.abs(offsetX * dy - offsetY * dx);
    const score = Math.max(0, along) + 2 * across;
    if (best === undefined || score < best.score) {
      best = { id: box.id, score };
    }
  }
  return best?.id;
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
}

/**
 * The key handler of the canvas. It acts only on keys pressed while a box itself has the focus,
 * not a button or input inside it.
 */
export function useKeyboardModel({
  boxes,
  selectedIn,
  moveTo,
  select,
  open,
  escape,
}: KeyboardModelOptions): (event: KeyboardEvent<HTMLElement>) => void {
  return useCallback(
    (event: KeyboardEvent<HTMLElement>) => {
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
    [boxes, selectedIn, moveTo, select, open, escape],
  );
}
