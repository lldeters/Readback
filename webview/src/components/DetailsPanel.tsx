// The details pane beside the canvas (WP23): what the selected node is (or, while nothing is
// selected, the node the view was opened for), with its facts, its diagnostics, its members and
// its edges as buttons that move to the other end, so that a keyboard or screen reader user
// reaches every edge (edges are not focusable on the canvas, P1-115). A function shows its side
// effects with the localized rule texts, the exceptions it may raise and catch, and "may raise
// more" when calls with unknown targets can add to them (WP05). The class views add the class
// details (WP21: the MRO and the state matrix, the matrix first in the state matrix view), and
// every view ends with the legend (P1-108). Under 600 px the pane moves below the canvas.
import * as l10n from '@vscode/l10n';
import { useId } from 'react';
import type {
  Diagnostic,
  ExceptionInfo,
  Node,
  SideEffect,
} from '../../../src/shared/generated/graph';
import {
  changeText,
  edgeAriaLabel,
  externalGroupText,
  flowEdgeLabel,
  nodeKindText,
  nodeText,
} from '../graph/aria';
import { changeNotes } from '../graph/cardContent';
import { classOf, detailClasses, nameOfId } from '../graph/classDetails';
import { changeOf, hasKind, propsOf, type DocumentIndex } from '../graph/documentIndex';
import type { EdgeModel } from '../graph/elk/layoutModel';
import { resolutionTexts } from '../graph/languageServer';
import { diagnosticText } from '../l10n/diagnostics';
import { factConfidenceText, sideEffectCategoryText } from '../l10n/facts';
import { sideEffectRuleText } from '../l10n/sideEffectRules';
import { unresolvedReasonText } from '../l10n/unresolvedReasons';
import type { ShownSnapshot } from '../views/graphView';
import { ChangeMark } from './ChangeMark';
import { KindIcon } from './icons/KindIcon';
import { Legend, legendContent } from './Legend';
import { MroPanel } from './MroPanel';
import { expandText } from './nodes/SummaryNode';
import { StateMatrix } from './StateMatrix';

type UnknownRecord = Readonly<Record<string, unknown>>;

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The side effects of a function, checked: engine output arrives unchecked. */
function sideEffectsOf(node: Node): SideEffect[] | undefined {
  if (!hasKind(node, 'function', 'method')) {
    return undefined;
  }
  const effects: unknown = propsOf(node)?.sideEffects;
  if (!Array.isArray(effects)) {
    return undefined;
  }
  return effects.filter(
    (effect): effect is SideEffect =>
      isRecord(effect) && typeof effect.category === 'string' && typeof effect.rule === 'string',
  );
}

/** The exceptions a function raises or catches, checked. */
function exceptionsOf(node: Node, key: 'raises' | 'catches'): ExceptionInfo[] | undefined {
  if (!hasKind(node, 'function', 'method')) {
    return undefined;
  }
  const list: unknown = propsOf(node)?.[key];
  if (!Array.isArray(list)) {
    return undefined;
  }
  return list.filter(
    (item): item is ExceptionInfo => isRecord(item) && typeof item.type === 'string',
  );
}

/** "RuntimeError", "requests.HTTPError, inferred, through _send". */
function exceptionText(info: ExceptionInfo, index: DocumentIndex): string {
  const parts = [info.type];
  if (info.confidence === 'inferred') {
    parts.push(factConfidenceText('inferred'));
  }
  const via = Array.isArray(info.via)
    ? info.via.filter((id): id is string => typeof id === 'string')
    : [];
  if (via.length > 0) {
    parts.push(
      l10n.t('through {names}', { names: via.map((id) => nameOfId(id, index)).join(', ') }),
    );
  }
  return parts.join(', ');
}

/**
 * A side effect: its category and what the rule finds, in the display language, then what matched
 * and whether it is only inferred, e.g. "Network: Sends a request … (self.session.request,
 * inferred)".
 */
function sideEffectText(effect: SideEffect): string {
  const text = l10n.t('{category}: {rule}', {
    category: sideEffectCategoryText(effect.category),
    rule: sideEffectRuleText(effect.rule, effect.description) ?? effect.rule,
  });
  const facts: string[] = [];
  if (typeof effect.detail === 'string' && effect.detail !== '') {
    facts.push(effect.detail);
  }
  if (effect.confidence === 'inferred') {
    facts.push(factConfidenceText('inferred'));
  }
  return facts.length === 0 ? text : `${text} (${facts.join(', ')})`;
}

/** The diagnostics of the document that belong to the node. */
function diagnosticsOf(nodeId: string, index: DocumentIndex): Diagnostic[] {
  return (index.document.diagnostics as readonly unknown[]).filter(
    (diagnostic): diagnostic is Diagnostic =>
      isRecord(diagnostic) &&
      diagnostic.nodeId === nodeId &&
      typeof diagnostic.code === 'string' &&
      typeof diagnostic.message === 'string',
  );
}

/** The name of a node in an edge's text: its label, an exit's localized name. */
function nameOf(id: string, index: DocumentIndex): string {
  const node = index.node(id);
  return node === undefined ? nameOfId(id, index) : nodeText(node);
}

/**
 * What an edge button says: the edge's aria label, e.g. "get calls _send, inferred" or "get calls
 * _send, inferred, reported only by the language server".
 */
export function edgeButtonText(model: EdgeModel, index: DocumentIndex): string {
  const { edge } = model;
  const branch =
    model.branch === undefined && model.text === undefined
      ? undefined
      : flowEdgeLabel(model.branch, model.text);
  return edgeAriaLabel(nameOf(edge.source, index), nameOf(edge.target, index), {
    kind: edge.kind,
    confidence: edge.confidence,
    ...(edge.change === undefined ? {} : { change: edge.change }),
    count: edge.edges.length,
    ...(branch === undefined ? {} : { branch }),
    ...(model.importFlags === undefined ? {} : { importFlags: model.importFlags }),
    ...(model.cycle === undefined ? {} : { cycle: model.cycle }),
    resolution: resolutionTexts(edge.edges),
  });
}

interface NodeDetailsProps {
  readonly node: Node;
  readonly index: DocumentIndex;
  readonly edges: readonly EdgeModel[];
  /** The drawn members of a class card or the drawn children of a group. */
  readonly members: readonly Node[];
  /** The number of nodes a collapsed group hides. */
  readonly hidden: number | undefined;
  readonly onMoveTo: (nodeId: string) => void;
  readonly onOpen: (nodeId: string, focusEditor: boolean) => void;
  readonly onDiff: (nodeId: string) => void;
  readonly onExpand: (nodeId: string) => void;
}

/**
 * Whether the host can show the node's code (WP17): a node with a range, or an unresolved call,
 * which the host opens at the evidence of the edge into it. External packages have no location,
 * nor do a control flow's exits or a module graph's package directories.
 */
function canOpen(node: Node): boolean {
  return isRecord(node.range) || hasKind(node, 'unresolved');
}

/** A ghost: its range refers to the base version (Range.revision), which the host can compare. */
function isGhost(node: Node): boolean {
  const range: unknown = node.range;
  return isRecord(range) && typeof range.revision === 'string';
}

function NodeDetails({
  node,
  index,
  edges,
  members,
  hidden,
  onMoveTo,
  onOpen,
  onDiff,
  onExpand,
}: NodeDetailsProps) {
  const headingId = useId();
  const change = changeOf(node);
  const notes = changeNotes(node);
  const effects = sideEffectsOf(node);
  const raises = exceptionsOf(node, 'raises');
  const catches = exceptionsOf(node, 'catches');
  const incomplete =
    hasKind(node, 'function', 'method') && propsOf(node)?.sideEffectsComplete === false;
  const signature = hasKind(node, 'function', 'method') ? propsOf(node)?.signature : undefined;
  const diagnostics = diagnosticsOf(node.id, index);
  const outgoing = edges.filter((model) => model.edge.source === node.id);
  const incoming = edges.filter(
    (model) => model.edge.target === node.id && model.edge.source !== node.id,
  );
  const names = hasKind(node, 'external') ? propsOf(node)?.names : undefined;
  const group = hasKind(node, 'external') ? propsOf(node)?.group : undefined;
  const edgeList = (list: readonly EdgeModel[], heading: string, outward: boolean) =>
    list.length === 0 ? null : (
      <>
        <h3 className="details__subheading">{heading}</h3>
        <ul className="details__list">
          {list.map((model) => {
            const other = outward ? model.edge.target : model.edge.source;
            return (
              <li key={model.id}>
                <button
                  type="button"
                  className="details__link"
                  onClick={() => {
                    onMoveTo(other);
                  }}
                >
                  {edgeButtonText(model, index)}
                </button>
              </li>
            );
          })}
        </ul>
      </>
    );
  return (
    <section className="details__section" aria-labelledby={headingId}>
      <h2 className="details__title" id={headingId}>
        <ChangeMark change={change} />
        <KindIcon node={node} className="icon--kind" />
        <span className="details__name">{nodeText(node)}</span>
      </h2>
      <p className="details__kind">
        {[
          nodeKindText(node.kind),
          ...(change === undefined || change === 'unchanged' ? [] : [changeText(change)]),
          ...notes,
          ...(typeof group === 'string' ? [externalGroupText(group)] : []),
        ].join(', ')}
      </p>
      {typeof signature === 'string' && signature !== '' ? (
        <p className="details__code">{signature}</p>
      ) : null}
      {hasKind(node, 'unresolved') ? <p>{unresolvedReasonText(node)}</p> : null}
      {hasKind(node, 'external') ? (
        <p>
          {l10n.t(
            'Outside the workspace: Hearback has no location to show for the standard library or installed packages.',
          )}
        </p>
      ) : null}
      <div className="details__actions">
        {canOpen(node) ? (
          <button
            type="button"
            className="graph-panel__button"
            onClick={() => {
              onOpen(node.id, false);
            }}
          >
            {l10n.t('Show in editor')}
          </button>
        ) : null}
        {isGhost(node) ? (
          <button
            type="button"
            className="graph-panel__button"
            onClick={() => {
              onDiff(node.id);
            }}
          >
            {l10n.t('Compare with Working Tree')}
          </button>
        ) : null}
        {hidden === undefined ? null : (
          <button
            type="button"
            className="graph-panel__button"
            onClick={() => {
              onExpand(node.id);
            }}
          >
            {expandText(node)}
          </button>
        )}
      </div>
      {diagnostics.length === 0 ? null : (
        <ul className="details__list details__diagnostics">
          {diagnostics.map((diagnostic, position) => (
            // Diagnostics of one node never change order within a document.
            <li key={String(position)} className={`details__diagnostic--${diagnostic.severity}`}>
              {diagnosticText(diagnostic)}
            </li>
          ))}
        </ul>
      )}
      {effects === undefined ? null : (
        <>
          <h3 className="details__subheading">{l10n.t('Side effects')}</h3>
          {effects.length === 0 ? (
            <p className="details__empty">{l10n.t('None found.')}</p>
          ) : (
            <ul className="details__list">
              {effects.map((effect, position) => (
                <li key={`${effect.rule}:${String(position)}`}>{sideEffectText(effect)}</li>
              ))}
            </ul>
          )}
        </>
      )}
      {raises === undefined ? null : (
        <>
          <h3 className="details__subheading">{l10n.t('Raises')}</h3>
          {raises.length === 0 ? (
            <p className="details__empty">{l10n.t('None found.')}</p>
          ) : (
            <ul className="details__list">
              {raises.map((info, position) => (
                <li key={`${info.type}:${String(position)}`}>{exceptionText(info, index)}</li>
              ))}
            </ul>
          )}
        </>
      )}
      {catches === undefined || catches.length === 0 ? null : (
        <>
          <h3 className="details__subheading">{l10n.t('Catches')}</h3>
          <ul className="details__list">
            {catches.map((info, position) => (
              <li key={`${info.type}:${String(position)}`}>{exceptionText(info, index)}</li>
            ))}
          </ul>
        </>
      )}
      {incomplete ? (
        <p className="details__note">
          {l10n.t(
            'May raise more: calls whose target is unknown can add exceptions and side effects that the analysis cannot see.',
          )}
        </p>
      ) : null}
      {Array.isArray(names) && names.length > 0 ? (
        <>
          <h3 className="details__subheading">{l10n.t('Names')}</h3>
          <ul className="details__list details__code">
            {names
              .filter((name): name is string => typeof name === 'string')
              .map((name) => (
                <li key={name}>{name}</li>
              ))}
          </ul>
        </>
      ) : null}
      {members.length === 0 ? null : (
        <>
          <h3 className="details__subheading">{l10n.t('Members')}</h3>
          <ul className="details__list">
            {members.map((member) => (
              <li key={member.id}>
                <button
                  type="button"
                  className="details__link"
                  onClick={() => {
                    onMoveTo(member.id);
                  }}
                >
                  {l10n.t('{kind} {name}', {
                    kind: nodeKindText(member.kind),
                    name: nodeText(member),
                  })}
                </button>
              </li>
            ))}
          </ul>
        </>
      )}
      {edgeList(outgoing, l10n.t('Outgoing edges'), true)}
      {edgeList(incoming, l10n.t('Incoming edges'), false)}
    </section>
  );
}

interface ClassDetailsProps {
  readonly index: DocumentIndex;
  /** The class to show: the selection's class, else the one the view was opened for. */
  readonly classId: string | undefined;
  readonly matrixFirst: boolean;
  readonly onSelect: (nodeId: string) => void;
}

/** The MRO and the state matrix of one class, with a picker when the file has several (WP21). */
function ClassDetails({ index, classId, matrixFirst, onSelect }: ClassDetailsProps) {
  const pickerId = useId();
  const classes = detailClasses(index);
  const current =
    classes.find((node) => node.id === classId) ??
    (classId === undefined ? undefined : index.node(classId)) ??
    classes[0];
  if (current === undefined || !hasKind(current, 'class')) {
    return null;
  }
  return (
    <section className="details__section class-details" aria-label={l10n.t('Class details')}>
      {classes.length > 1 ? (
        <div className="class-details__picker">
          <label htmlFor={pickerId}>{l10n.t('Class')}</label>
          <select
            id={pickerId}
            value={current.id}
            onChange={(event) => {
              onSelect(event.target.value);
            }}
          >
            {classes.map((node) => (
              <option key={node.id} value={node.id}>
                {node.label}
              </option>
            ))}
            {classes.some((node) => node.id === current.id) ? null : (
              <option value={current.id}>{current.label}</option>
            )}
          </select>
        </div>
      ) : null}
      {matrixFirst ? (
        <>
          <StateMatrix classNode={current} index={index} />
          <MroPanel classNode={current} index={index} />
        </>
      ) : (
        <>
          <MroPanel classNode={current} index={index} />
          <StateMatrix classNode={current} index={index} />
        </>
      )}
    </section>
  );
}

export interface DetailsPanelProps {
  /** The pane's id, for the toolbar button that opens and closes it (aria-controls). */
  readonly id: string;
  readonly snapshot: ShownSnapshot;
  /** The selected node; undefined shows the node the view was opened for. */
  readonly selected: string | undefined;
  readonly hidden: boolean;
  readonly onSelect: (nodeId: string) => void;
  readonly onMoveTo: (nodeId: string) => void;
  readonly onOpen: (nodeId: string, focusEditor: boolean) => void;
  /** Compares a ghost's base version with the working tree (openDiff). */
  readonly onDiff: (nodeId: string) => void;
  readonly onExpand: (nodeId: string) => void;
}

export function DetailsPanel({
  id,
  snapshot,
  selected,
  hidden,
  onSelect,
  onMoveTo,
  onOpen,
  onDiff,
  onExpand,
}: DetailsPanelProps) {
  const { derived, input } = snapshot;
  const { index } = derived;
  const subjectId = selected !== undefined && index.has(selected) ? selected : derived.anchor;
  const subject = subjectId === undefined ? undefined : index.node(subjectId);
  const classView = derived.view === 'classAnatomy' || derived.view === 'stateMatrix';
  const drawn = new Set(derived.nodes.map((node) => node.id));
  const members =
    subject === undefined ? [] : index.children(subject.id).filter((child) => drawn.has(child.id));
  const classDetails = classView ? (
    <ClassDetails
      index={index}
      classId={classOf(subjectId, index) ?? classOf(derived.anchor, index)}
      matrixFirst={derived.view === 'stateMatrix'}
      onSelect={onSelect}
    />
  ) : null;
  const nodeDetails =
    subject === undefined ? (
      <p className="details__empty">{l10n.t('Select a node to see its details.')}</p>
    ) : (
      <NodeDetails
        node={subject}
        index={index}
        edges={input.edges}
        members={members}
        hidden={derived.collapsed.get(subject.id)}
        onMoveTo={onMoveTo}
        onOpen={onOpen}
        onDiff={onDiff}
        onExpand={onExpand}
      />
    );
  return (
    <aside id={id} className="details-pane" aria-label={l10n.t('Details')} hidden={hidden}>
      {derived.view === 'stateMatrix' ? (
        <>
          {classDetails}
          {nodeDetails}
        </>
      ) : (
        <>
          {nodeDetails}
          {classDetails}
        </>
      )}
      <Legend content={legendContent(derived, input)} />
    </aside>
  );
}
