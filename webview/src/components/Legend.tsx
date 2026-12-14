// The legend of the shown graph (WP23, P1-108): the kinds of nodes and edges it draws, the line
// styles of the confidences, the change statuses, the mark of collapsed groups that hide changes,
// the import cycles and the language server's flags among them (WP24), so it never explains what
// the graph does not show. The
// samples use the classes of the graph itself where they can (the cycle marker), so they look like
// it in every theme. Edges of every kind look alike, so the kinds of edges are listed without a
// sample, with a note that the details pane names the kind of each edge.
import * as l10n from '@vscode/l10n';
import { useId } from 'react';
import type {
  ChangeStatus,
  Confidence,
  CycleKind,
  EdgeKind,
  Node,
} from '../../../src/shared/generated/graph';
import {
  changeText,
  confidenceText,
  edgeKindText,
  EDGE_KIND_ORDER,
  NODE_KIND_ORDER,
  nodeKindText,
} from '../graph/aria';
import type { DerivedGraph } from '../graph/derive';
import { changeOf } from '../graph/documentIndex';
import type { BoxModel, LayoutInput } from '../graph/elk/layoutModel';
import {
  LANGUAGE_SERVER_FLAG_ORDER,
  languageServerFlag,
  languageServerFlagDescription,
  languageServerFlagLabel,
  type LanguageServerFlag,
} from '../graph/languageServer';
import { HIDDEN_CHANGES_SYMBOL, changeClass, changeSymbol, slotHiddenChanges } from './ChangeMark';
import { CycleLegendEntry } from './CycleLegend';
import { KindIcon } from './icons/KindIcon';

/** The kinds whose icon says what they are; the others are named only. */
const KINDS_WITH_ICONS: ReadonlySet<string> = new Set([
  'class',
  'method',
  'function',
  'attribute',
  'property',
  'unresolved',
  'external',
  'module',
  'package',
]);

const CONFIDENCE_ORDER: readonly Confidence[] = ['certain', 'inferred', 'unresolved'];
const CHANGE_ORDER: readonly Exclude<ChangeStatus, 'unchanged'>[] = [
  'added',
  'modified',
  'deleted',
];
const CYCLE_ORDER: readonly CycleKind[] = ['hard', 'soft'];

/** What the legend lists: the kinds, styles and markers among the drawn nodes and edges. */
export interface LegendContent {
  /** One node of each kind, in the order of the schema's kinds. */
  readonly nodes: readonly Node[];
  readonly edges: readonly EdgeKind[];
  readonly confidences: readonly Confidence[];
  readonly changes: readonly Exclude<ChangeStatus, 'unchanged'>[];
  /** A collapsed group shows the mark of the changes it hides (HiddenChangesMark). */
  readonly hiddenChanges: boolean;
  readonly cycles: readonly CycleKind[];
  /** The control flow draws exception edges dashed. */
  readonly exceptional: boolean;
  /** The labels of the language-server comparison on the call graph's edges (WP24). */
  readonly languageServer: readonly LanguageServerFlag[];
}

/** Whether a drawn box shows the mark of the changes a collapsed group hides, as the views do. */
function showsHiddenChanges(box: BoxModel): boolean {
  if (box.type === 'summary') {
    return slotHiddenChanges(changeOf(box.node), box.changedInside) !== undefined;
  }
  if (box.type !== 'classCard') {
    return false;
  }
  // A collapsed card shows it in its summary row, a collapsed method row in its change slot.
  return (
    box.changedInside !== undefined ||
    box.sections.some((section) =>
      section.rows.some((row) => {
        // As MemberRow: an inherited row shows no status of its own.
        const change = row.inheritedFrom === undefined ? changeOf(row.node) : undefined;
        return slotHiddenChanges(change, row.changedInside) !== undefined;
      }),
    )
  );
}

/**
 * The legend's entries for a derived graph and its layout input: the edges and boxes it draws,
 * without the nodes it leaves out (LayoutInput.omitted).
 */
export function legendContent(
  derived: DerivedGraph,
  input: Pick<LayoutInput, 'edges' | 'boxes' | 'omitted'>,
): LegendContent {
  const { edges, boxes } = input;
  const omitted = input.omitted ?? new Set<string>();
  const byKind = new Map<string, Node>();
  const changes = new Set<string>();
  for (const node of derived.nodes) {
    if (omitted.has(node.id)) {
      continue;
    }
    if (!byKind.has(node.kind)) {
      byKind.set(node.kind, node);
    }
    const change = changeOf(node);
    if (change !== undefined) {
      changes.add(change);
    }
  }
  const edgeKinds = new Set<string>();
  const confidences = new Set<string>();
  const cycles = new Set<string>();
  const flags = new Set<LanguageServerFlag>();
  let exceptional = false;
  for (const model of edges) {
    edgeKinds.add(model.edge.kind);
    confidences.add(model.edge.confidence);
    if (model.edge.change !== undefined) {
      changes.add(model.edge.change);
    }
    if (model.cycle !== undefined) {
      cycles.add(model.cycle.kind);
    }
    exceptional ||= model.exceptional === true;
    // As toReactFlow(): a branch label takes the place of a flag.
    const flag =
      model.branch === undefined && model.text === undefined
        ? languageServerFlag(model.edge.edges)
        : undefined;
    if (flag !== undefined) {
      flags.add(flag);
    }
  }
  return {
    nodes: NODE_KIND_ORDER.flatMap((kind) => {
      const node = byKind.get(kind);
      return node === undefined ? [] : [node];
    }),
    edges: EDGE_KIND_ORDER.filter((kind) => edgeKinds.has(kind)),
    confidences: CONFIDENCE_ORDER.filter((confidence) => confidences.has(confidence)),
    changes: CHANGE_ORDER.filter((change) => changes.has(change)),
    hiddenChanges: boxes.some((box) => !omitted.has(box.id) && showsHiddenChanges(box)),
    cycles: CYCLE_ORDER.filter((kind) => cycles.has(kind)),
    exceptional,
    languageServer: LANGUAGE_SERVER_FLAG_ORDER.filter((flag) => flags.has(flag)),
  };
}

/** A short line in a line style. */
function LineSample({ className }: { readonly className: string }) {
  return (
    <svg className="legend__sample" viewBox="0 0 32 12" aria-hidden="true" focusable="false">
      <path className={`legend__line ${className}`} d="M1 6 L31 6" />
    </svg>
  );
}

export interface LegendProps {
  readonly content: LegendContent;
}

export function Legend({ content }: LegendProps) {
  const headingId = useId();
  const { nodes, edges, confidences, changes, hiddenChanges, cycles, exceptional, languageServer } =
    content;
  return (
    <section className="legend details__section" aria-labelledby={headingId}>
      <h2 className="details__heading" id={headingId}>
        {l10n.t('Legend')}
      </h2>
      {nodes.length === 0 ? (
        <p className="details__empty">{l10n.t('The graph shows nothing yet.')}</p>
      ) : (
        <ul className="legend__list" aria-label={l10n.t('Kinds of nodes')}>
          {nodes.map((node) => (
            <li key={node.kind} className="legend__entry">
              {KINDS_WITH_ICONS.has(node.kind) ? (
                <KindIcon node={node} className="icon--kind" />
              ) : (
                <span className="legend__no-icon" aria-hidden="true" />
              )}
              <span>{nodeKindText(node.kind)}</span>
            </li>
          ))}
        </ul>
      )}
      {edges.length === 0 ? null : (
        <>
          <ul className="legend__list" aria-label={l10n.t('Kinds of edges')}>
            {edges.map((kind) => (
              <li key={kind} className="legend__entry">
                {edgeKindText(kind)}
              </li>
            ))}
          </ul>
          <p className="legend__note">
            {l10n.t(
              'Edges of every kind are drawn alike; the details pane names the kind of each edge.',
            )}
          </p>
        </>
      )}
      {confidences.length === 0 && !exceptional ? null : (
        <ul className="legend__list" aria-label={l10n.t('Line styles')}>
          {confidences.map((confidence) => (
            <li key={confidence} className="legend__entry">
              <LineSample className={`legend__line--${confidence}`} />
              <span>{confidenceText(confidence)}</span>
            </li>
          ))}
          {exceptional ? (
            <li className="legend__entry">
              <LineSample className="legend__line--inferred" />
              <span>{l10n.t('exception')}</span>
            </li>
          ) : null}
        </ul>
      )}
      {changes.length === 0 && !hiddenChanges ? null : (
        <ul className="legend__list" aria-label={l10n.t('Changes')}>
          {changes.map((change) => (
            <li key={change} className="legend__entry">
              <span className={`legend__change ${changeClass(change)}`} aria-hidden="true">
                {changeSymbol(change)}
              </span>
              <span>{changeText(change)}</span>
            </li>
          ))}
          {hiddenChanges ? (
            <li className="legend__entry">
              <span
                className="legend__change legend__change--inside change--modified"
                aria-hidden="true"
              >
                {HIDDEN_CHANGES_SYMBOL}
              </span>
              <span>{l10n.t('Changes inside a collapsed group')}</span>
            </li>
          ) : null}
        </ul>
      )}
      {cycles.length === 0 ? null : (
        <ul className="legend__list legend__cycles" aria-label={l10n.t('Import cycles')}>
          {cycles.map((kind) => (
            <CycleLegendEntry key={kind} kind={kind} />
          ))}
        </ul>
      )}
      {languageServer.length === 0 ? null : (
        <ul className="legend__list" aria-label={l10n.t('Language server')}>
          {languageServer.map((flag) => (
            <li key={flag} className="legend__entry">
              {/* The label as the canvas shows it; the description says what it means. */}
              <span className="legend__flag" aria-hidden="true">
                {languageServerFlagLabel(flag)}
              </span>
              <span>{languageServerFlagDescription(flag)}</span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
