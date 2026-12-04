// Localized names for screen readers (P1-116): every node kind, edge kind, change status and
// control-flow branch, and the aria labels of nodes and edges that toReactFlow.ts puts on the
// React Flow nodes and edges. The texts are read when a label is made, after l10n.config().
import * as l10n from '@vscode/l10n';
import type {
  ChangeStatus,
  Confidence,
  EdgeKind,
  FlowBranch,
  Node,
  NodeKind,
} from '../../../src/shared/generated/graph';
import { unresolvedReasonText } from '../l10n/unresolvedReasons';
import { changeOf, hasKind, propsOf } from './documentIndex';

const NODE_KINDS: Readonly<Record<NodeKind, () => string>> = {
  package: () => l10n.t('Package'),
  module: () => l10n.t('Module'),
  class: () => l10n.t('Class'),
  function: () => l10n.t('Function'),
  method: () => l10n.t('Method'),
  attribute: () => l10n.t('Attribute'),
  property: () => l10n.t('Property'),
  parameter: () => l10n.t('Parameter'),
  variable: () => l10n.t('Variable'),
  statement: () => l10n.t('Statement'),
  query: () => l10n.t('Query'),
  subquery: () => l10n.t('Subquery'),
  cte: () => l10n.t('Common table expression'),
  table: () => l10n.t('Table'),
  view: () => l10n.t('View'),
  column: () => l10n.t('Column'),
  model: () => l10n.t('dbt model'),
  source: () => l10n.t('dbt source'),
  seed: () => l10n.t('dbt seed'),
  snapshot: () => l10n.t('dbt snapshot'),
  entry: () => l10n.t('Entry'),
  exit: () => l10n.t('Exit'),
  block: () => l10n.t('Block'),
  condition: () => l10n.t('Condition'),
  loop: () => l10n.t('Loop'),
  try: () => l10n.t('Try block'),
  handler: () => l10n.t('Exception handler'),
  finally: () => l10n.t('Finally block'),
  with: () => l10n.t('With block'),
  match: () => l10n.t('Match'),
  case: () => l10n.t('Case'),
  return: () => l10n.t('Return'),
  raise: () => l10n.t('Raise'),
  break: () => l10n.t('Break'),
  continue: () => l10n.t('Continue'),
  external: () => l10n.t('External package'),
  unresolved: () => l10n.t('Unresolved target'),
};

type EdgeSentence = (names: { source: string; target: string }) => string;

const EDGE_SENTENCES: Readonly<Record<EdgeKind, EdgeSentence>> = {
  calls: (names) => l10n.t('{source} calls {target}', names),
  reads: (names) => l10n.t('{source} reads {target}', names),
  writes: (names) => l10n.t('{source} writes {target}', names),
  mutates: (names) => l10n.t('{source} mutates {target}', names),
  inherits: (names) => l10n.t('{source} inherits from {target}', names),
  overrides: (names) => l10n.t('{source} overrides {target}', names),
  imports: (names) => l10n.t('{source} imports {target}', names),
  depends_on: (names) => l10n.t('{source} depends on {target}', names),
  lineage: (names) => l10n.t('{source} flows into {target}', names),
  joins: (names) => l10n.t('{source} joins {target}', names),
  raises: (names) => l10n.t('{source} raises {target}', names),
  catches: (names) => l10n.t('{source} catches {target}', names),
  flow: (names) => l10n.t('From {source} to {target}', names),
};

/** Edge kinds as names of their relation, for toggles and the legend. */
const EDGE_KINDS: Readonly<Record<EdgeKind, () => string>> = {
  calls: () => l10n.t('Calls'),
  reads: () => l10n.t('Reads'),
  writes: () => l10n.t('Writes'),
  mutates: () => l10n.t('Mutations'),
  inherits: () => l10n.t('Inheritance'),
  overrides: () => l10n.t('Overrides'),
  imports: () => l10n.t('Imports'),
  depends_on: () => l10n.t('Dependencies'),
  lineage: () => l10n.t('Lineage'),
  joins: () => l10n.t('Joins'),
  raises: () => l10n.t('Raises'),
  catches: () => l10n.t('Catches'),
  flow: () => l10n.t('Control flow'),
};

const CHANGES: Readonly<Record<ChangeStatus, () => string>> = {
  added: () => l10n.t('added'),
  modified: () => l10n.t('modified'),
  deleted: () => l10n.t('deleted'),
  unchanged: () => l10n.t('unchanged'),
};

const CONFIDENCES: Readonly<Record<Confidence, () => string>> = {
  certain: () => l10n.t('certain'),
  inferred: () => l10n.t('inferred'),
  unresolved: () => l10n.t('unresolved'),
};

const FLOW_BRANCHES: Readonly<Record<FlowBranch, () => string>> = {
  true: () => l10n.t('true'),
  false: () => l10n.t('false'),
  loopNext: () => l10n.t('next iteration'),
  loopDone: () => l10n.t('loop done'),
  loopElse: () => l10n.t('loop else'),
  case: () => l10n.t('case matches'),
  noMatch: () => l10n.t('no match'),
  exception: () => l10n.t('exception'),
  finallyThen: () => l10n.t('then'),
  back: () => l10n.t('back to the loop'),
};

function lookup<Key extends string>(
  table: Readonly<Record<Key, () => string>>,
  key: string,
): string | undefined {
  return Object.hasOwn(table, key) ? table[key as Key]() : undefined;
}

/** The name of a node kind; the kind itself for one this page does not know. */
export function nodeKindText(kind: string): string {
  return lookup(NODE_KINDS, kind) ?? kind;
}

/** The name of an edge kind's relation, e.g. "get calls _send". */
export function edgeSentence(kind: string, source: string, target: string): string {
  return Object.hasOwn(EDGE_SENTENCES, kind)
    ? EDGE_SENTENCES[kind as EdgeKind]({ source, target })
    : l10n.t('From {source} to {target}', { source, target });
}

/** The name of an edge kind, e.g. "Calls"; the kind itself for one this page does not know. */
export function edgeKindText(kind: string): string {
  return lookup(EDGE_KINDS, kind) ?? kind;
}

export function changeText(change: string): string {
  return lookup(CHANGES, change) ?? change;
}

export function confidenceText(confidence: string): string {
  return lookup(CONFIDENCES, confidence) ?? confidence;
}

export function flowBranchText(branch: string): string {
  return lookup(FLOW_BRANCHES, branch) ?? branch;
}

/** The label of a control-flow edge: its branch, its source fragment, or both. */
export function flowEdgeLabel(branch: string | undefined, text: string | undefined): string {
  if (branch === undefined) {
    return text ?? '';
  }
  return text === undefined
    ? flowBranchText(branch)
    : l10n.t('{branch}: {text}', { branch: flowBranchText(branch), text });
}

/** The kinds of control-flow nodes, whose props are FlowNodeProps. */
export const FLOW_NODE_KINDS = [
  'entry',
  'exit',
  'block',
  'condition',
  'loop',
  'try',
  'handler',
  'finally',
  'with',
  'match',
  'case',
  'return',
  'raise',
  'break',
  'continue',
] as const satisfies readonly NodeKind[];

/**
 * The text a node shows: its label, except for the exits of a control flow, whose labels the engine
 * writes in English ('exit', 'exceptional exit'); they show their localized name.
 */
export function nodeText(node: Node): string {
  if (hasKind(node, 'exit')) {
    return propsOf(node)?.exceptional === true ? l10n.t('Exceptional exit') : l10n.t('Exit');
  }
  return node.label;
}

/**
 * A control-flow node of a compared document: the note on the base lines deleted at its place
 * (FlowNodeProps.removedLines), or undefined.
 */
export function removedLinesText(node: Node): string | undefined {
  if (!hasKind(node, ...FLOW_NODE_KINDS)) {
    return undefined;
  }
  const removed = propsOf(node)?.removedLines;
  if (typeof removed !== 'number' || !Number.isSafeInteger(removed) || removed < 1) {
    return undefined;
  }
  return removed === 1
    ? l10n.t('1 line removed')
    : l10n.t('{count} lines removed', { count: String(removed) });
}

function hiddenText(count: number): string {
  return count === 1
    ? l10n.t('1 hidden node')
    : l10n.t('{count} hidden nodes', { count: String(count) });
}

/** The summary row of a collapsed class card or method. */
export function hiddenMembersText(count: number): string {
  return count === 1
    ? l10n.t('1 hidden member')
    : l10n.t('{count} hidden members', { count: String(count) });
}

export interface NodeLabelExtras {
  /** The number of visible nodes a collapsed group hides. */
  readonly hidden?: number;
  /** The name of the class an inherited row comes from. */
  readonly inheritedFrom?: string;
}

/**
 * The aria label of a node: its kind and name, then the change status, a context card's origin,
 * an unresolved target's reason, a control-flow node's flags and the nodes a collapsed group
 * hides, e.g. "Class RetryingClient, modified, 10 hidden nodes".
 */
export function nodeAriaLabel(node: Node, extras: NodeLabelExtras = {}): string {
  // An exit's localized name says what it is; "Exit exit" would only repeat it.
  const parts = [
    hasKind(node, 'exit')
      ? nodeText(node)
      : l10n.t('{kind} {name}', { kind: nodeKindText(node.kind), name: node.label }),
  ];
  const change = changeOf(node);
  if (change !== undefined && change !== 'unchanged') {
    parts.push(changeText(change));
  }
  if (extras.inheritedFrom !== undefined) {
    parts.push(l10n.t('inherited from {name}', { name: extras.inheritedFrom }));
  }
  if (hasKind(node, 'class') && propsOf(node)?.context === true) {
    parts.push(l10n.t('defined in another file'));
  }
  if (hasKind(node, 'unresolved')) {
    parts.push(unresolvedReasonText(node));
  }
  if (hasKind(node, ...FLOW_NODE_KINDS)) {
    const props = propsOf(node);
    if (props?.unreachable === true) {
      parts.push(l10n.t('unreachable'));
    }
    if (props?.earlyExit === true) {
      parts.push(l10n.t('early exit'));
    }
    const removed = removedLinesText(node);
    if (removed !== undefined) {
      parts.push(removed);
    }
  }
  if (extras.hidden !== undefined) {
    parts.push(hiddenText(extras.hidden));
  }
  return parts.join(', ');
}

export interface EdgeLabelFacts {
  readonly kind: string;
  readonly confidence: string;
  readonly change?: string;
  /** The number of document edges the edge stands for. */
  readonly count: number;
  /** Control flow: the localized branch label, if any. */
  readonly branch?: string;
}

/**
 * The aria label of an edge: the relation between the two names, then the branch, a confidence
 * below certain, the change status and the number of merged edges, e.g. "get calls _send,
 * inferred, added".
 */
export function edgeAriaLabel(source: string, target: string, facts: EdgeLabelFacts): string {
  const parts = [edgeSentence(facts.kind, source, target)];
  if (facts.branch !== undefined && facts.branch !== '') {
    parts.push(facts.branch);
  }
  if (facts.confidence !== 'certain') {
    parts.push(confidenceText(facts.confidence));
  }
  if (facts.change !== undefined && facts.change !== 'unchanged') {
    parts.push(changeText(facts.change));
  }
  if (facts.count > 1) {
    parts.push(l10n.t('{count} edges', { count: String(facts.count) }));
  }
  return parts.join(', ');
}
