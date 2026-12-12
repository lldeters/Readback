// The toolbar above the canvas (WP23, D14): back and forward through the panel's history, the view
// switcher, the search, the filters, the focus mode with its number of hops, the module graph's
// package boxes, and the details pane. The host keeps the history and answers the view switcher
// (navigate, requestView); the rest changes the view state, which the page keeps (P1-117).
import * as l10n from '@vscode/l10n';
import { useId, type ReactNode } from 'react';
import type { EdgeKind, ViewKind } from '../../../src/shared/generated/graph';
import {
  MAX_HOPS,
  MIN_HOPS,
  isPanelView,
  type PanelView,
} from '../../../src/shared/webviewProtocol';
import { MAX_NESTED_BOXES } from '../graph/elk/options';
import type { ViewFilters } from '../state/viewState';
import { FilterMenu } from './FilterMenu';
import { Icon } from './icons/Icon';

/** The names of the views the switcher offers; a new panel view fails the typecheck here. */
const PANEL_VIEW_NAMES: Readonly<Record<PanelView, () => string>> = {
  classAnatomy: () => l10n.t('Class anatomy'),
  stateMatrix: () => l10n.t('State matrix'),
  callGraph: () => l10n.t('Call graph'),
  controlFlow: () => l10n.t('Control flow'),
  moduleGraph: () => l10n.t('Module graph'),
};

/** The views in the switcher's order, that of the Show commands. */
const PANEL_VIEWS = Object.keys(PANEL_VIEW_NAMES) as readonly PanelView[];

const HOP_CHOICES: readonly number[] = Array.from(
  { length: MAX_HOPS - MIN_HOPS + 1 },
  (_, offset) => MIN_HOPS + offset,
);

function BackIcon() {
  return (
    <Icon>
      <path d="M10 3.5 5.5 8l4.5 4.5" />
    </Icon>
  );
}

function ForwardIcon() {
  return (
    <Icon>
      <path d="M6 3.5 10.5 8 6 12.5" />
    </Icon>
  );
}

export interface ToolbarProps {
  /** The shown document's view; undefined while there is no graph. */
  readonly view: ViewKind | undefined;
  readonly search: ReactNode;
  readonly filters: ViewFilters;
  readonly edgeKinds: readonly EdgeKind[];
  readonly compared: boolean;
  /** k of the focus mode and the changes filter. */
  readonly hops: number;
  /** Whether the hop control is shown: the focus mode or the changes filter applies. */
  readonly showHops: boolean;
  /** Whether the focus mode is on. */
  readonly focusActive: boolean;
  /** Whether a node is selected that the focus mode could start from. */
  readonly canFocus: boolean;
  /** The module graph's package boxes; undefined in the other views. */
  readonly nested: boolean | undefined;
  /**
   * The number of boxes of the shown module graph: package boxes apply only up to
   * MAX_NESTED_BOXES, so above it the toggle is off and disabled.
   */
  readonly nestedBoxes: number;
  readonly detailsOpen: boolean;
  readonly detailsId: string;
  /** An analysis is running. */
  readonly busy: boolean;
  readonly onNavigate: (direction: 'back' | 'forward') => void;
  readonly onRequestView: (view: PanelView) => void;
  readonly onFilters: (filters: ViewFilters) => void;
  readonly onHops: (hops: number) => void;
  readonly onToggleFocus: () => void;
  readonly onToggleNested: () => void;
  readonly onToggleDetails: () => void;
  /** The export menu (WP25), after the filters. */
  readonly exportMenu?: ReactNode;
}

export function Toolbar({
  view,
  search,
  filters,
  edgeKinds,
  compared,
  hops,
  showHops,
  focusActive,
  canFocus,
  nested,
  nestedBoxes,
  detailsOpen,
  detailsId,
  busy,
  onNavigate,
  onRequestView,
  onFilters,
  onHops,
  onToggleFocus,
  onToggleNested,
  onToggleDetails,
  exportMenu,
}: ToolbarProps) {
  const viewId = useId();
  const hopsId = useId();
  const hasGraph = view !== undefined;
  return (
    <div className="toolbar" role="group" aria-label={l10n.t('Graph toolbar')}>
      <div className="toolbar__group">
        <button
          type="button"
          className="toolbar__button toolbar__button--icon"
          aria-label={l10n.t('Back')}
          title={l10n.t('Back')}
          onClick={() => {
            onNavigate('back');
          }}
        >
          <BackIcon />
        </button>
        <button
          type="button"
          className="toolbar__button toolbar__button--icon"
          aria-label={l10n.t('Forward')}
          title={l10n.t('Forward')}
          onClick={() => {
            onNavigate('forward');
          }}
        >
          <ForwardIcon />
        </button>
        <label className="visually-hidden" htmlFor={viewId}>
          {l10n.t('Visualization')}
        </label>
        <select
          id={viewId}
          className="toolbar__select"
          value={view !== undefined && isPanelView(view) ? view : ''}
          disabled={!hasGraph}
          onChange={(event) => {
            const chosen = event.target.value;
            if (isPanelView(chosen) && chosen !== view) {
              onRequestView(chosen);
            }
          }}
        >
          {view !== undefined && isPanelView(view) ? null : <option value="" />}
          {PANEL_VIEWS.map((choice) => (
            <option key={choice} value={choice}>
              {PANEL_VIEW_NAMES[choice]()}
            </option>
          ))}
        </select>
      </div>
      <div className="toolbar__group toolbar__group--search">{search}</div>
      <div className="toolbar__group">
        <FilterMenu
          filters={filters}
          edgeKinds={edgeKinds}
          compared={compared}
          onChange={onFilters}
        />
        {exportMenu}
        <button
          type="button"
          className="toolbar__button"
          aria-pressed={focusActive}
          disabled={!hasGraph || (!focusActive && !canFocus)}
          title={
            focusActive
              ? l10n.t('Show the whole graph again (Escape)')
              : l10n.t('Show only the selected node and its neighbors')
          }
          onClick={onToggleFocus}
        >
          {l10n.t('Focus mode')}
        </button>
        {showHops ? (
          <span className="toolbar__hops">
            <label htmlFor={hopsId}>{l10n.t('Hops')}</label>
            <select
              id={hopsId}
              className="toolbar__select"
              value={String(hops)}
              onChange={(event) => {
                const chosen = Number(event.target.value);
                if (HOP_CHOICES.includes(chosen)) {
                  onHops(chosen);
                }
              }}
            >
              {HOP_CHOICES.map((choice) => (
                <option key={choice} value={String(choice)}>
                  {String(choice)}
                </option>
              ))}
            </select>
          </span>
        ) : null}
        {nested === undefined ? null : (
          <button
            type="button"
            className="toolbar__button"
            aria-pressed={nested && nestedBoxes <= MAX_NESTED_BOXES}
            disabled={nestedBoxes > MAX_NESTED_BOXES}
            title={
              nestedBoxes > MAX_NESTED_BOXES
                ? l10n.t(
                    'Package boxes are drawn only up to {limit} boxes; this graph has {count}.',
                    { limit: String(MAX_NESTED_BOXES), count: String(nestedBoxes) },
                  )
                : l10n.t('Draw packages as boxes around their modules (up to 100 boxes)')
            }
            onClick={onToggleNested}
          >
            {l10n.t('Package boxes')}
          </button>
        )}
        <button
          type="button"
          className="toolbar__button"
          aria-expanded={detailsOpen}
          aria-controls={detailsId}
          disabled={!hasGraph}
          onClick={onToggleDetails}
        >
          {l10n.t('Details')}
        </button>
      </div>
      {busy ? (
        <span className="toolbar__busy" role="status">
          {l10n.t('Analyzing…')}
        </span>
      ) : null}
    </div>
  );
}
