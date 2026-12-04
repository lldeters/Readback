// The filters of the shown graph (WP23, spec 5.5): private and dunder members (P1-105), the edge
// kinds of the document, the lowest confidence shown ("certain only" hides the dashed and dotted
// edges, P1-109), and only the changed nodes with their neighbors within k hops (P1-106), which
// needs a compared document. A button opens the menu; Escape closes it and returns to the button.
import * as l10n from '@vscode/l10n';
import { useId, useState, type KeyboardEvent } from 'react';
import type { Confidence, EdgeKind } from '../../../src/shared/generated/graph';
import { edgeKindText } from '../graph/aria';
import { DEFAULT_FILTERS, type ViewFilters } from '../state/viewState';

/** The lowest confidences the menu offers, from every edge to certain ones only. */
const CONFIDENCE_CHOICES: readonly { readonly value: Confidence; readonly text: () => string }[] = [
  { value: 'unresolved', text: () => l10n.t('All edges') },
  { value: 'inferred', text: () => l10n.t('Certain and inferred edges') },
  { value: 'certain', text: () => l10n.t('Certain edges only') },
];

/** How many filters differ from the defaults (the button shows the number). */
export function activeFilterCount(filters: ViewFilters): number {
  return (
    Number(filters.showPrivate !== DEFAULT_FILTERS.showPrivate) +
    Number(filters.showDunder !== DEFAULT_FILTERS.showDunder) +
    filters.hiddenEdgeKinds.length +
    Number(filters.minConfidence !== DEFAULT_FILTERS.minConfidence) +
    Number(filters.changedOnly !== DEFAULT_FILTERS.changedOnly)
  );
}

export interface FilterMenuProps {
  readonly filters: ViewFilters;
  /** The edge kinds of the document, in the order the menu lists them. */
  readonly edgeKinds: readonly EdgeKind[];
  /** Whether the document was compared with a base: only then can it show only changes. */
  readonly compared: boolean;
  readonly onChange: (filters: ViewFilters) => void;
}

export function FilterMenu({ filters, edgeKinds, compared, onChange }: FilterMenuProps) {
  const [open, setOpen] = useState(false);
  const menuId = useId();
  const buttonId = useId();
  const confidenceName = useId();
  const count = activeFilterCount(filters);
  const change = (next: Partial<ViewFilters>): void => {
    onChange({ ...filters, ...next });
  };
  const close = (event: KeyboardEvent<HTMLElement>): void => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      document.getElementById(buttonId)?.focus();
    }
  };
  return (
    <div className="filter-menu" onKeyDown={close}>
      <button
        id={buttonId}
        type="button"
        className="toolbar__button"
        aria-expanded={open}
        aria-controls={menuId}
        onClick={() => {
          setOpen((shown) => !shown);
        }}
      >
        {count === 0 ? l10n.t('Filters') : l10n.t('Filters ({count})', { count: String(count) })}
      </button>
      <div
        id={menuId}
        className="filter-menu__panel"
        role="group"
        aria-label={l10n.t('Filters')}
        hidden={!open}
      >
        <label className="filter-menu__option">
          <input
            type="checkbox"
            checked={filters.showPrivate}
            onChange={(event) => {
              change({ showPrivate: event.target.checked });
            }}
          />
          {l10n.t('Private members')}
        </label>
        <label className="filter-menu__option">
          <input
            type="checkbox"
            checked={filters.showDunder}
            onChange={(event) => {
              change({ showDunder: event.target.checked });
            }}
          />
          {l10n.t('Dunder members')}
        </label>
        {edgeKinds.length === 0 ? null : (
          <fieldset className="filter-menu__set">
            <legend>{l10n.t('Edge kinds')}</legend>
            {edgeKinds.map((kind) => (
              <label key={kind} className="filter-menu__option">
                <input
                  type="checkbox"
                  checked={!filters.hiddenEdgeKinds.includes(kind)}
                  onChange={(event) => {
                    change({
                      hiddenEdgeKinds: event.target.checked
                        ? filters.hiddenEdgeKinds.filter((other) => other !== kind)
                        : [...filters.hiddenEdgeKinds, kind],
                    });
                  }}
                />
                {edgeKindText(kind)}
              </label>
            ))}
          </fieldset>
        )}
        <fieldset className="filter-menu__set">
          <legend>{l10n.t('Confidence')}</legend>
          {CONFIDENCE_CHOICES.map((choice) => (
            <label key={choice.value} className="filter-menu__option">
              <input
                type="radio"
                name={confidenceName}
                checked={filters.minConfidence === choice.value}
                onChange={() => {
                  change({ minConfidence: choice.value });
                }}
              />
              {choice.text()}
            </label>
          ))}
        </fieldset>
        <label className="filter-menu__option">
          <input
            type="checkbox"
            checked={filters.changedOnly && compared}
            disabled={!compared}
            onChange={(event) => {
              change({ changedOnly: event.target.checked });
            }}
          />
          {l10n.t('Only changes and their neighbors')}
        </label>
        {compared ? null : (
          <p className="filter-menu__note">
            {l10n.t('The graph was not compared with a base, so it has no changes to show.')}
          </p>
        )}
        <button
          type="button"
          className="toolbar__button"
          disabled={count === 0}
          onClick={() => {
            onChange(DEFAULT_FILTERS);
          }}
        >
          {l10n.t('Reset filters')}
        </button>
      </div>
    </div>
  );
}
