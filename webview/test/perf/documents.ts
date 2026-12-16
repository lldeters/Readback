// Documents in the shape of the engine's output for the layout gate (ADR 018, P1-131), which
// layout.perf.test.ts lays out through the size policy and the real view builders. Each generator
// is deterministic.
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
