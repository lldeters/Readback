// Documents in the shape of the engine's output for the layout gates (ADR 018, P1-131): the Node
// gate (layout.perf.test.ts) lays them out through the size policy and the real view builders, and
// the VS Code gate (test/integration/layoutPerf.test.ts) shows them in the graph panel through
// hearback._test.showDocument. Each generator is deterministic.
import type { Edge, GraphDocument, Node } from '../../../src/shared/generated/graph';

/** A control flow in the engine's shape, with the flow edges of its props. */
export class FlowDocument {
  readonly nodes: Node[] = [];
  readonly edges: Edge[] = [];

  constructor(private readonly function_: string) {}

  at(path: string): string {
    return `${this.function_}@${path}`;
  }

  node(path: string, kind: Node['kind'], label: string, props?: Node['props']): string {
    this.nodes.push({ id: this.at(path), kind, label, ...(props === undefined ? {} : { props }) });
    return this.at(path);
  }

  flow(source: string, target: string, props: Record<string, unknown> = {}): void {
    this.edges.push({
      id: `e:flow:${source}->${target}`,
      kind: 'flow',
      source,
      target,
      confidence: props.exceptional === true ? 'inferred' : 'certain',
      props,
    });
  }

  document(): GraphDocument {
    return {
      schemaVersion: 2,
      view: 'controlFlow',
      nodes: this.nodes,
      edges: this.edges,
      diagnostics: [],
      meta: { engineVersion: '0.0.1', durationMs: 0 },
    };
  }
}

export const EXCEPTION = { branch: 'exception', exceptional: true, text: 'Exception' } as const;

/**
 * A retry loop as WP08 draws it: a for loop around a try with `branches` if/else branches that
 * call functions, three handlers and a finally block. Every condition and block may raise, so
 * each has an implicit exception edge to every handler and into the finally block.
 */
export function retryFlow(branches: number): GraphDocument {
  const flow = new FlowDocument('py:perf.retry');
  const entry = flow.node('entry', 'entry', 'def retry(items)');
  const loop = flow.node('body/0', 'loop', 'for item in items');
  const tryNode = flow.node('body/0/body/0', 'try', 'try');
  const handlers = [0, 1, 2].map((k) =>
    flow.node(`body/0/body/0/handler${String(k)}`, 'handler', `except E${String(k)}`),
  );
  const finallyNode = flow.node('body/0/body/0/finalbody', 'finally', 'finally');
  const cleanup = flow.node('body/0/body/0/finalbody/0', 'block', 'cleanup()');
  const done = flow.node('body/1', 'return', 'return done()');
  const exit = flow.node('exit', 'exit', 'exit');
  flow.flow(entry, loop);
  flow.flow(loop, tryNode, { branch: 'loopNext' });
  let ends = [tryNode];
  for (let i = 0; i < branches; i++) {
    const path = `body/0/body/0/body/${String(i)}`;
    const condition = flow.node(path, 'condition', `if check${String(i)}(item)`);
    const then = flow.node(`${path}/body/0`, 'block', `act${String(i)}(item)`);
    const orElse = flow.node(`${path}/orelse/0`, 'block', `other${String(i)}(item)`);
    for (const end of ends) {
      flow.flow(end, condition);
    }
    flow.flow(condition, then, { branch: 'true' });
    flow.flow(condition, orElse, { branch: 'false' });
    for (const risky of [condition, then, orElse]) {
      for (const target of [...handlers, finallyNode]) {
        flow.flow(risky, target, EXCEPTION);
      }
    }
    ends = [then, orElse];
  }
  for (const end of ends) {
    flow.flow(end, finallyNode);
  }
  for (const [k, handler] of handlers.entries()) {
    const body = flow.node(`body/0/body/0/handler${String(k)}/0`, 'block', `log${String(k)}()`);
    flow.flow(handler, body);
    flow.flow(body, finallyNode);
  }
  flow.flow(finallyNode, cleanup);
  flow.flow(cleanup, loop, { branch: 'back', back: true });
  flow.flow(loop, done, { branch: 'loopDone' });
  flow.flow(done, exit);
  return flow.document();
}

/**
 * `count` sequential try/except/finally statements: every finally block may re-raise into the
 * exceptional exit (a finallyThen edge), which is a terminal of its own for each of them.
 */
export function tryChainFlow(count: number): GraphDocument {
  const flow = new FlowDocument('py:perf.tries');
  let previous = flow.node('entry', 'entry', 'def tries(x)');
  const exception = flow.node('exception', 'exit', 'exceptional exit');
  for (let i = 0; i < count; i++) {
    const path = `body/${String(i)}`;
    const tryNode = flow.node(path, 'try', 'try');
    const body = flow.node(`${path}/body/0`, 'block', `x = f${String(i)}(x)`);
    const handler = flow.node(`${path}/handler0`, 'handler', 'except KeyError as error');
    const log = flow.node(`${path}/handler0/0`, 'block', 'log(error)');
    const finallyNode = flow.node(`${path}/finalbody`, 'finally', 'finally');
    const after = flow.node(`${path}/finalbody/0`, 'block', 'x += 1');
    flow.flow(previous, tryNode);
    flow.flow(tryNode, body);
    flow.flow(body, handler, EXCEPTION);
    flow.flow(body, finallyNode);
    flow.flow(handler, log);
    flow.flow(log, finallyNode);
    flow.flow(log, finallyNode, EXCEPTION);
    flow.flow(finallyNode, after);
    flow.flow(after, exception, { branch: 'finallyThen', text: 'raise', exceptional: true });
    previous = after;
  }
  const done = flow.node(`body/${String(count)}`, 'return', 'return x');
  flow.flow(previous, done);
  flow.flow(done, flow.node('exit', 'exit', 'exit'));
  return flow.document();
}

export const ONE_STATEMENT = { statements: 1 } as const;

/**
 * An if/elif chain as python/controlFlow returns it for `if x == 0: … elif x == 1: … else: …`
 * followed by `return y`: a chain of `branches` conditions, each with a block beside it, and every
 * block falling through to the one return. The edges from the blocks to the return span the
 * chain's layers, and ELK's model order made 150 branches take 16.6 s (ADR 018).
 */
export function elifChain(branches: number): GraphDocument {
  const flow = new FlowDocument('py:perf.f');
  const entry = flow.node('entry', 'entry', 'def f(x)');
  const blocks: string[] = [];
  let previous = entry;
  let branch: Record<string, unknown> = {};
  for (let i = 0; i < branches; i++) {
    const path = i === 0 ? 'body/0' : `body/0/elif${String(i)}`;
    const condition = flow.node(path, 'condition', `${i === 0 ? 'if' : 'elif'} x == ${String(i)}`);
    flow.flow(previous, condition, branch);
    const then = flow.node(`${path}/body/0`, 'block', `y = ${String(i)}`, ONE_STATEMENT);
    flow.flow(condition, then, { branch: 'true' });
    blocks.push(then);
    previous = condition;
    branch = { branch: 'false' };
  }
  const orElse = flow.node(
    `body/0/elif${String(branches - 1)}/orelse/0`,
    'block',
    'y = -1',
    ONE_STATEMENT,
  );
  flow.flow(previous, orElse, branch);
  blocks.push(orElse);
  const done = flow.node('body/1', 'return', 'return y');
  for (const block of blocks) {
    flow.flow(block, done);
  }
  flow.flow(done, flow.node('exit', 'exit', 'exit'));
  return flow.document();
}

/**
 * A match statement as python/controlFlow returns it for `match x: case 0: … case _: …` followed
 * by `return y`: `cases` literal cases and the wildcard, each with a block, all falling through to
 * the return. ELK's model order made 300 cases take 1.7 s and 600 take 9 s (ADR 018).
 */
export function matchFlow(cases: number): GraphDocument {
  const flow = new FlowDocument('py:perf.f');
  const entry = flow.node('entry', 'entry', 'def f(x)');
  const match = flow.node('body/0', 'match', 'match x');
  flow.flow(entry, match);
  const blocks: string[] = [];
  for (let i = 0; i <= cases; i++) {
    const pattern = i === cases ? '_' : String(i);
    const path = `body/0/case${String(i)}`;
    const node = flow.node(path, 'case', `case ${pattern}`);
    flow.flow(match, node, { branch: 'case', text: pattern });
    const block = flow.node(
      `${path}/0`,
      'block',
      `y = ${i === cases ? '-1' : String(i)}`,
      ONE_STATEMENT,
    );
    flow.flow(node, block);
    blocks.push(block);
  }
  const done = flow.node('body/1', 'return', 'return y');
  for (const block of blocks) {
    flow.flow(block, done);
  }
  flow.flow(done, flow.node('exit', 'exit', 'exit'));
  return flow.document();
}

/** The props python/classAnatomy gives `def m(self): return 0`. */
export function methodProps(selfUnused: boolean): Node['props'] {
  return {
    signature: '(self)',
    parameters: [{ name: 'self', kind: 'positionalOrKeyword' }],
    async: false,
    decorators: [],
    visibility: 'public',
    methodKind: 'instance',
    group: 'public',
    abstract: false,
    metrics: { complexity: 1, nesting: 0, lines: 2, sloc: 2, parameters: 0 },
    sideEffects: [],
    sideEffectsComplete: true,
    raises: [],
    catches: [],
    builtinCalls: [],
    dynamicSelfAccess: false,
    selfUnused,
  };
}

/**
 * A module with a class Base and `count` subclasses of it, each overriding Base.m, as
 * python/classAnatomy returns it: one layer of `count` cards below Base, with an inherits edge from
 * each card and an overrides edge from each of their rows. ELK's model order made 150 subclasses
 * take 1.5 s and 300 take 7.2 s (ADR 018).
 */
export function subclassAnatomy(count: number): GraphDocument {
  const nodes: Node[] = [];
  const edges: Edge[] = [];
  const addClass = (name: string, bases: string[], selfUnused: boolean) => {
    const id = `py:perf.${name}`;
    const mro = [id, ...(bases.length > 0 ? ['py:perf.Base'] : []), 'py:builtins.object'];
    nodes.push(
      {
        id,
        kind: 'class',
        label: name,
        props: {
          bases,
          decorators: [],
          mro,
          components: [],
          matrix: { rows: [`${id}.m`], columns: [], cells: [] },
        },
      },
      { id: `${id}.m`, kind: 'method', label: 'm', parent: id, props: methodProps(selfUnused) },
    );
    return id;
  };
  const base = addClass('Base', [], true);
  for (let i = 0; i < count; i++) {
    const id = addClass(`C${String(i)}`, ['Base'], false);
    edges.push(
      {
        id: `e:inherits:${id}->${base}`,
        kind: 'inherits',
        source: id,
        target: base,
        confidence: 'certain',
      },
      {
        id: `e:overrides:${id}.m->${base}.m`,
        kind: 'overrides',
        source: `${id}.m`,
        target: `${base}.m`,
        confidence: 'certain',
      },
    );
  }
  return {
    schemaVersion: 2,
    view: 'classAnatomy',
    nodes,
    edges,
    diagnostics: [],
    meta: { engineVersion: '0.0.1', durationMs: 0 },
  };
}

/**
 * The callers of one widely used function, as python/callGraph returns them: one layer of
 * `callers` boxes. ELK's model order made such a layer take 31 s for 600 callers (ADR 018).
 */
export function callerStar(callers: number): GraphDocument {
  const focus = 'py:util.log';
  const nodes: Node[] = [{ id: focus, kind: 'function', label: 'log' }];
  const edges: Edge[] = [];
  for (let i = 0; i < callers; i++) {
    const id = `py:mod${String(i % 40)}.caller_${String(i)}`;
    nodes.push({ id, kind: 'function', label: `caller_${String(i)}` });
    edges.push({
      id: `e:calls:${id}->${focus}`,
      kind: 'calls',
      source: id,
      target: focus,
      confidence: 'certain',
    });
  }
  return {
    schemaVersion: 2,
    view: 'callGraph',
    focus,
    nodes,
    edges,
    diagnostics: [],
    meta: { engineVersion: '0.0.1', durationMs: 0 },
  };
}

/** Mulberry32: a small deterministic generator of numbers in [0, 1). */
function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

const pick = (next: () => number, count: number): number => Math.floor(next() * count);

/** A document of `view` with its nodes and edges, as the engine returns it. */
function document(
  view: GraphDocument['view'],
  nodes: Node[],
  edges: Edge[],
  extra: Partial<GraphDocument> = {},
): GraphDocument {
  return {
    schemaVersion: 2,
    view,
    nodes,
    edges,
    diagnostics: [],
    meta: { engineVersion: '0.0.1', durationMs: 0 },
    ...extra,
  };
}

/** Adds edges by kind, source and target, each pair of a kind once, as the engine merges them. */
class Edges {
  readonly list: Edge[] = [];
  private readonly seen = new Set<string>();

  add(kind: Edge['kind'], source: string, target: string, props?: Edge['props']): boolean {
    const id = `e:${kind}:${source}->${target}`;
    if (source === target || this.seen.has(id)) {
      return false;
    }
    this.seen.add(id);
    this.list.push({
      id,
      kind,
      source,
      target,
      confidence: 'certain',
      ...(props === undefined ? {} : { props }),
    });
    return true;
  }
}

const ATTRIBUTES = ['_cache', 'count', 'timeout', 'history', 'state', 'client'];
const METHODS = ['__init__', 'load', 'save', 'validate', 'total', 'sync', 'render', 'archive'];

/**
 * A class anatomy of `classes` service classes with `members` members each (attributes and
 * methods), as python/classAnatomy returns it for a large module: `__init__` writes every
 * attribute, the other methods read and write some and call each other, about half the classes
 * inherit from an earlier one and override its methods. At 30 classes of 9 members the document
 * has 300 nodes, the default hearback.graph.maxNodes, so the size policy closes no card; the
 * state edges stay within a card, as in the pinned corpus classAnatomy300.
 */
export function classAnatomyDocument(classes: number, members: number): GraphDocument {
  const next = random(14);
  const nodes: Node[] = [];
  const edges = new Edges();
  const attributeCount = Math.max(1, Math.round(members / 3));
  const made: { readonly id: string; readonly methods: string[] }[] = [];
  for (let index = 0; index < classes; index++) {
    const id = `py:perf.Service${String(index)}`;
    const base = index > 0 && next() < 0.5 ? made[pick(next, index)] : undefined;
    const attributes = Array.from(
      { length: attributeCount },
      (_, k) => `${id}.${ATTRIBUTES[k % ATTRIBUTES.length] ?? 'value'}${k < 6 ? '' : String(k)}`,
    );
    const methods = Array.from(
      { length: members - attributeCount },
      (_, k) => `${id}.${METHODS[k % METHODS.length] ?? 'run'}${k < 8 ? '' : String(k)}`,
    );
    const access = new Map<string, Map<string, 'R' | 'W' | 'RW'>>();
    const note = (method: string, attribute: string, kind: 'R' | 'W') => {
      const row = access.get(method) ?? new Map<string, 'R' | 'W' | 'RW'>();
      const before = row.get(attribute);
      row.set(attribute, before === undefined || before === kind ? kind : 'RW');
      access.set(method, row);
    };
    const [init, ...others] = methods;
    for (const attribute of attributes) {
      if (init !== undefined && edges.add('writes', init, attribute)) {
        note(init, attribute, 'W');
      }
    }
    for (const method of others) {
      for (let read = 1 + pick(next, 2); read > 0; read--) {
        const attribute = attributes[pick(next, attributes.length)] ?? '';
        if (edges.add('reads', method, attribute)) {
          note(method, attribute, 'R');
        }
      }
      if (next() < 0.4) {
        const attribute = attributes[pick(next, attributes.length)] ?? '';
        if (edges.add('writes', method, attribute)) {
          note(method, attribute, 'W');
        }
      }
      for (let call = pick(next, 3); call > 0; call--) {
        edges.add('calls', method, others[pick(next, others.length)] ?? method);
      }
    }
    if (base !== undefined) {
      edges.add('inherits', id, base.id);
      for (const method of others.slice(0, 1 + pick(next, 2))) {
        const name = method.slice(id.length);
        const overridden = base.methods.find((candidate) => candidate.endsWith(name));
        if (overridden !== undefined) {
          edges.add('overrides', method, overridden);
        }
      }
    }
    nodes.push({
      id,
      kind: 'class',
      label: `Service${String(index)}`,
      props: {
        bases: base === undefined ? [] : [base.id.slice('py:perf.'.length)],
        decorators: [],
        mro: [id, ...(base === undefined ? [] : [base.id]), 'py:builtins.object'],
        components: [],
        matrix: {
          rows: methods,
          columns: attributes,
          cells: methods.flatMap((method) =>
            [...(access.get(method) ?? new Map<string, 'R' | 'W' | 'RW'>())].map(
              ([column, cell]) => ({ row: method, column, access: cell }),
            ),
          ),
        },
      },
    });
    for (const attribute of attributes) {
      nodes.push({
        id: attribute,
        kind: 'attribute',
        label: attribute.slice(id.length + 1),
        parent: id,
        props: { scope: 'instance', outsideInit: false, owner: id },
      });
    }
    for (const method of methods) {
      nodes.push({
        id: method,
        kind: 'method',
        label: method.slice(id.length + 1),
        parent: id,
        props: methodProps(false),
      });
    }
    made.push({ id, methods });
  }
  return document('classAnatomy', nodes, edges.list, { focus: made[0]?.id ?? '' });
}

/**
 * A call graph of `functions` functions in 20 modules, as python/callGraph returns it around a
 * focus: every function calls up to three of the next 40, so the graph has no cycle, as in the
 * pinned corpus callDag300.
 */
export function callDagDocument(functions: number): GraphDocument {
  const next = random(2);
  const ids = Array.from(
    { length: functions },
    (_, index) => `py:perf.mod${String(index % 20)}.function_${String(index)}`,
  );
  const nodes: Node[] = ids.map((id) => ({
    id,
    kind: 'function',
    label: id.slice(id.lastIndexOf('.', id.lastIndexOf('.') - 1) + 1),
  }));
  const edges = new Edges();
  for (let index = 0; index < functions - 1; index++) {
    for (let call = pick(next, 4); call > 0; call--) {
      const target = Math.min(functions - 1, index + 1 + pick(next, 40));
      edges.add('calls', ids[index] ?? '', ids[target] ?? '');
    }
  }
  return document('callGraph', nodes, edges.list, { focus: ids[0] ?? '' });
}

/**
 * The control flow of one long function with about `size` nodes, as python/controlFlow returns
 * it: plain blocks, if/else, loops with back edges, try/except, early returns and raises, every
 * return and raise a terminal of its own, as in the pinned corpus controlFlow300.
 */
export function controlFlowDocument(size: number): GraphDocument {
  const next = random(3);
  const flow = new FlowDocument('py:perf.long');
  const entry = flow.node('entry', 'entry', 'def long(items, limit)');
  const exit = flow.node('exit', 'exit', 'exit');
  const exception = flow.node('exception', 'exit', 'exceptional exit');
  // The open ends of the statement before, with the branch their edge to the next one takes.
  let ends: { readonly id: string; readonly branch?: Record<string, unknown> }[] = [{ id: entry }];
  const join = (target: string) => {
    for (const end of ends) {
      flow.flow(end.id, target, end.branch);
    }
  };
  let statement = 0;
  while (flow.nodes.length < size) {
    const path = `body/${String(statement)}`;
    const shape = pick(next, 6);
    if (shape === 0) {
      const block = flow.node(path, 'block', `total = step${String(statement)}(total)`, {
        statements: 1 + pick(next, 3),
      });
      join(block);
      ends = [{ id: block }];
    } else if (shape === 1) {
      const condition = flow.node(path, 'condition', `if check${String(statement)}(total)`);
      join(condition);
      const then = flow.node(`${path}/body/0`, 'block', `total += ${String(statement)}`);
      const orElse = flow.node(`${path}/orelse/0`, 'block', `total -= ${String(statement)}`);
      flow.flow(condition, then, { branch: 'true' });
      flow.flow(condition, orElse, { branch: 'false' });
      ends = [{ id: then }, { id: orElse }];
    } else if (shape === 2) {
      const loop = flow.node(path, 'loop', `for item in items[${String(statement)}:]`);
      join(loop);
      const body = flow.node(`${path}/body/0`, 'block', 'total = merge(total, item)');
      flow.flow(loop, body, { branch: 'loopNext' });
      flow.flow(body, loop, { branch: 'back', back: true });
      ends = [{ id: loop, branch: { branch: 'loopDone' } }];
    } else if (shape === 3) {
      const tryNode = flow.node(path, 'try', 'try');
      join(tryNode);
      const body = flow.node(`${path}/body/0`, 'block', `total = fetch${String(statement)}(total)`);
      const handler = flow.node(`${path}/handler0`, 'handler', 'except LookupError as error');
      const log = flow.node(`${path}/handler0/0`, 'block', 'log(error)');
      flow.flow(tryNode, body);
      flow.flow(body, handler, EXCEPTION);
      flow.flow(handler, log);
      ends = [{ id: body }, { id: log }];
    } else {
      const condition = flow.node(path, 'condition', `if total > limit + ${String(statement)}`);
      join(condition);
      const leave =
        shape === 4
          ? flow.node(`${path}/body/0`, 'return', 'return total', { earlyExit: true })
          : flow.node(`${path}/body/0`, 'raise', 'raise OverflowError(total)');
      flow.flow(condition, leave, { branch: 'true' });
      if (shape === 4) {
        flow.flow(leave, exit);
      } else {
        flow.flow(leave, exception, { ...EXCEPTION, text: 'OverflowError' });
      }
      ends = [{ id: condition, branch: { branch: 'false' } }];
    }
    statement += 1;
  }
  const done = flow.node(`body/${String(statement)}`, 'return', 'return total');
  join(done);
  flow.flow(done, exit);
  return flow.document();
}

/**
 * `statements` if statements in a row, `if x == i: y += i`, as python/controlFlow returns them,
 * cut as the engine cuts a control flow at its cap of `cap` nodes (graph.node_cap(), owner
 * decision of 2026-12-04): the first nodes in document order, meta.truncated and a graph-truncated
 * diagnostic. At the cap of 3,000 nodes such a chain overflows ELK's stack in a Chromium worker,
 * and the page shows the too-large state (D-M4-2, ADR 018).
 */
export function ifChainFlow(statements: number, cap: number): GraphDocument {
  const flow = new FlowDocument('py:perf.chain');
  const entry = flow.node('entry', 'entry', 'def chain(x)');
  let ends = [entry];
  let branch: Record<string, unknown> = {};
  for (let index = 0; index < statements; index++) {
    const path = `body/${String(index)}`;
    const condition = flow.node(path, 'condition', `if x == ${String(index)}`);
    for (const end of ends) {
      flow.flow(end, condition, end === ends[0] ? branch : {});
    }
    const then = flow.node(`${path}/body/0`, 'block', `y += ${String(index)}`, ONE_STATEMENT);
    flow.flow(condition, then, { branch: 'true' });
    ends = [condition, then];
    branch = { branch: 'false' };
  }
  const done = flow.node(`body/${String(statements)}`, 'return', 'return y');
  for (const end of ends) {
    flow.flow(end, done, end === ends[0] ? branch : {});
  }
  flow.flow(done, flow.node('exit', 'exit', 'exit'));
  const full = flow.document();
  if (full.nodes.length <= cap) {
    return full;
  }
  const kept = new Set(full.nodes.slice(0, cap).map((node) => node.id));
  return {
    ...full,
    nodes: full.nodes.filter((node) => kept.has(node.id)),
    edges: full.edges.filter((edge) => kept.has(edge.source) && kept.has(edge.target)),
    diagnostics: [
      {
        severity: 'information',
        code: 'graph-truncated',
        message: `The graph was cut at ${String(cap)} nodes.`,
        args: { limit: cap },
      },
    ],
    meta: { ...full.meta, truncated: true },
  };
}
