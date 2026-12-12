// The export menu of the toolbar (WP25, D13, D14): saves the shown graph as SVG, PNG, Mermaid or
// JSON through the host's save dialog, or copies it as Mermaid to the clipboard. A button opens
// the menu, as the filter menu does; Escape closes it and returns to the button. The last outcome
// stays beside the button as a short status, which screen readers announce.
import * as l10n from '@vscode/l10n';
import { useId, useState, useSyncExternalStore, type KeyboardEvent } from 'react';
import {
  availableActions,
  unavailableText,
  type ExportAction,
  type Exporter,
} from '../export/exporter';
import type { GraphLayoutSnapshot } from '../layout/graphLayoutController';

/** The menu's entries in their order, with their words. */
const ENTRIES: readonly { readonly action: ExportAction; readonly text: () => string }[] = [
  { action: 'svg', text: () => l10n.t('Save as SVG…') },
  { action: 'png', text: () => l10n.t('Save as PNG…') },
  { action: 'mermaid', text: () => l10n.t('Save as Mermaid…') },
  { action: 'json', text: () => l10n.t('Save as JSON…') },
  { action: 'copyMermaid', text: () => l10n.t('Copy as Mermaid') },
];

export interface ExportMenuProps {
  readonly exporter: Exporter;
  /** What the page shows: its layout controller's snapshot. */
  readonly snapshot: GraphLayoutSnapshot;
  /** The selected node; the state matrix shows its class. */
  readonly selected: string | undefined;
}

export function ExportMenu({ exporter, snapshot, selected }: ExportMenuProps) {
  const [open, setOpen] = useState(false);
  const menuId = useId();
  const buttonId = useId();
  const status = useSyncExternalStore(exporter.subscribe, exporter.getStatus);
  const available = availableActions(snapshot);
  const close = (): void => {
    setOpen(false);
    document.getElementById(buttonId)?.focus();
  };
  const onKeyDown = (event: KeyboardEvent<HTMLElement>): void => {
    if (event.key === 'Escape' && open) {
      event.preventDefault();
      event.stopPropagation();
      close();
    }
  };
  return (
    <div className="filter-menu export-menu" onKeyDown={onKeyDown}>
      <button
        id={buttonId}
        type="button"
        className="toolbar__button"
        aria-expanded={open}
        aria-controls={menuId}
        disabled={available.size === 0}
        onClick={() => {
          setOpen((shown) => !shown);
        }}
      >
        {l10n.t('Export')}
      </button>
      <div
        id={menuId}
        className="filter-menu__panel export-menu__panel"
        role="group"
        aria-label={l10n.t('Export')}
        hidden={!open}
      >
        {ENTRIES.map(({ action, text }) => {
          const enabled = available.has(action);
          return (
            <button
              key={action}
              type="button"
              className="toolbar__button"
              disabled={!enabled}
              title={enabled ? undefined : unavailableText(snapshot)}
              onClick={() => {
                close();
                void exporter.run(action, snapshot, selected);
              }}
            >
              {text()}
            </button>
          );
        })}
      </div>
      <span className="export-menu__status" role="status">
        {status.text === '' ? null : <span key={status.sequence}>{status.text}</span>}
      </span>
    </div>
  );
}
