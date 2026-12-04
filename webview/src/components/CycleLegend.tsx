// The legend entry of the module graph's cycle marker (WP22, P1-082): a sample of the marker, the
// double line between two rails and the cycle's mark, beside the name of the kind. The sample uses
// the classes of the edges themselves (ElkEdge), so it looks exactly like them in every theme. The
// legend of the details pane (Legend.tsx, WP23) lists one per kind of cycle the graph shows.
import type { CycleKind } from '../../../src/shared/generated/graph';
import { cycleKindText } from '../graph/aria';
import { classNames } from './ChangeMark';
import { CycleIcon } from './icons/KindIcon';

/** The width of an entry's sample line (theme.css .cycle-legend__sample). */
const SAMPLE_WIDTH = 32;
const SAMPLE_HEIGHT = 12;

/** One entry: the marker of a kind of cycle and its name. */
export function CycleLegendEntry({ kind }: { readonly kind: CycleKind }) {
  const middle = SAMPLE_HEIGHT / 2;
  const line = `M1 ${String(middle)} L${String(SAMPLE_WIDTH - 1)} ${String(middle)}`;
  return (
    <li className="cycle-legend__entry">
      <svg
        className="cycle-legend__sample"
        viewBox={`0 0 ${String(SAMPLE_WIDTH)} ${String(SAMPLE_HEIGHT)}`}
        aria-hidden="true"
        focusable="false"
      >
        <path className={classNames('elk-edge__cycle', `elk-edge__cycle--${kind}`)} d={line} />
        <path className="elk-edge__cycle-gap" d={line} />
        <path className="elk-edge" d={line} />
      </svg>
      <span
        className={classNames(
          'elk-edge__cycle-mark',
          'cycle-legend__mark',
          `elk-edge__cycle-mark--${kind}`,
        )}
        aria-hidden="true"
      >
        <CycleIcon className="icon--cycle" />
      </span>
      <span className="cycle-legend__text">{cycleKindText(kind)}</span>
    </li>
  );
}
