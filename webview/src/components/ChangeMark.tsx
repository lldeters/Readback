// The change status of a node, row or cell (spec 5.4, P1-043): the symbol + ~ − as text, its name
// for screen readers, and the change--* class that gives the element its color and line style. The
// status never depends on color alone.
import type { ChangeStatus } from '../../../src/shared/generated/graph';
import { changeText, hiddenChangesText } from '../graph/aria';

const SYMBOLS: Readonly<Record<Exclude<ChangeStatus, 'unchanged'>, string>> = {
  added: '+',
  modified: '~',
  deleted: '−',
};

/** The symbol of a change status, or undefined for unchanged and unknown ones. */
export function changeSymbol(change: string | undefined): string | undefined {
  return change !== undefined && Object.hasOwn(SYMBOLS, change)
    ? SYMBOLS[change as keyof typeof SYMBOLS]
    : undefined;
}

/** The class that styles an element by its change status, or '' when it shows none. */
export function changeClass(change: string | undefined): string {
  return changeSymbol(change) === undefined ? '' : `change--${String(change)}`;
}

/** Joins class names, leaving out empty ones. */
export function classNames(...names: readonly (string | false | undefined)[]): string {
  return names.filter((name) => typeof name === 'string' && name !== '').join(' ');
}

export interface ChangeMarkProps {
  readonly change: string | undefined;
  /** Keep the slot when there is no change, so that rows stay aligned. */
  readonly keepSlot?: boolean;
}

/** The symbol in its slot, with the status's name for screen readers. */
export function ChangeMark({ change, keepSlot = false }: ChangeMarkProps) {
  const symbol = changeSymbol(change);
  if (symbol === undefined) {
    return keepSlot ? <span className="change-mark" aria-hidden="true" /> : null;
  }
  return (
    <span className={`change-mark ${changeClass(change)}`}>
      <span aria-hidden="true">{symbol}</span>
      <span className="visually-hidden">{changeText(String(change))}</span>
    </span>
  );
}

/**
 * The symbol of a collapsed group that hides changes: a dot, as VS Code's explorer marks a folder
 * that contains changed files, so that it never reads as the group's own modification (~).
 */
export const HIDDEN_CHANGES_SYMBOL = '•';

/**
 * The number of hidden changes whose mark a collapsed group shows in its change symbol's slot, or
 * undefined: only a group whose own status shows no symbol there shows it.
 */
export function slotHiddenChanges(
  change: string | undefined,
  changedInside: number | undefined,
): number | undefined {
  return changeSymbol(change) === undefined ? changedInside : undefined;
}

/**
 * The mark of a collapsed group that hides changes (P1-046): a dot in the color of a modification,
 * with the number of hidden changes for screen readers and as its tooltip; the legend explains it.
 */
export function HiddenChangesMark({ count }: { readonly count: number }) {
  const text = hiddenChangesText(count);
  return (
    <span className="change-mark change--modified change-mark--inside" title={text}>
      <span aria-hidden="true">{HIDDEN_CHANGES_SYMBOL}</span>
      <span className="visually-hidden">{text}</span>
    </span>
  );
}
