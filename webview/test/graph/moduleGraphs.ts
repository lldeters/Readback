// Dense module graphs in the shape of python/moduleGraph's output (WP09) for the line budget of the
// size policy (D12, owner decision of 2026-12-06, ADR 018): packages as module nodes with
// `packageInit`, their modules as children, three standard-library externals, and one imports edge
// per pair of modules. collapse.test.ts checks the policy on them, and
// webview/test/perf/layout.perf.test.ts lays out what the policy leaves of them.
import type { Edge, GraphDocument, Node } from '../../../src/shared/generated/graph';

export interface DenseModuleGraph {
  /** Top-level packages; 0 puts every module at the top level, without a package. */
  readonly packages: number;
  /** Modules per package, or in all without packages. */
  readonly modules: number;
  /** Workspace modules each module imports, drawn at random (pairs that repeat count once). */
  readonly imports: number;
  /** The seed of the pseudo-random choice, so that every run builds the same graph. */
  readonly seed?: number;
}

const EXTERNALS = ['os', 'json', 'typing'];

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

export function denseModuleGraph(options: DenseModuleGraph): GraphDocument {
  const next = random(options.seed ?? 7);
  const nodes: Node[] = [];
  const modules: string[] = [];
  const packages = Math.max(options.packages, 1);
  for (let pkg = 0; pkg < packages; pkg++) {
    const packageName = `pkg${String(pkg)}`;
    if (options.packages > 0) {
      nodes.push({
        id: `py:${packageName}`,
        kind: 'module',
        label: packageName,
        props: { packageInit: true },
      });
    }
    for (let module = 0; module < options.modules; module++) {
      const name =
        options.packages > 0 ? `${packageName}.mod${String(module)}` : `mod${String(module)}`;
      modules.push(`py:${name}`);
      nodes.push({
        id: `py:${name}`,
        kind: 'module',
        label: name,
        ...(options.packages > 0 ? { parent: `py:${packageName}` } : {}),
      });
    }
  }
  for (const name of EXTERNALS) {
    nodes.push({
      id: `py:${name}`,
      kind: 'external',
      label: name,
      props: { group: 'stdlib', package: name, names: [name] },
    });
  }
  const edges: Edge[] = [];
  const pairs = new Set<string>();
  const imports = (source: string, target: string) => {
    const id = `e:imports:${source}->${target}`;
    if (source !== target && !pairs.has(id)) {
      pairs.add(id);
      edges.push({ id, kind: 'imports', source, target, confidence: 'certain' });
    }
  };
  for (const source of modules) {
    for (let k = 0; k < options.imports; k++) {
      imports(source, modules[Math.floor(next() * modules.length)] ?? source);
    }
    for (const name of EXTERNALS) {
      imports(source, `py:${name}`);
    }
  }
  return {
    schemaVersion: 2,
    view: 'moduleGraph',
    nodes,
    edges,
    diagnostics: [],
    meta: { engineVersion: '0.0.1', durationMs: 0 },
  };
}
