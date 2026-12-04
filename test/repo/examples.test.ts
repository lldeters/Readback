// The shared examples are engine results for the fixture retrying_client.py (WP11, P1-020):
// engine/tests/test_fixture_retrying_client.py writes them with `pytest --snapshot-update`, and
// `npm run snapshots:update` then formats them with Prettier. Each one equals its engine snapshot
// once it is normalized the way the snapshots are (engine/tests/support.py, normalize_snapshot):
// the fixtures folder, which the examples spell /workspace/, the engine version and the duration.
// schema.test.ts validates them; the engine's test_schema_conformance.py does the same with
// jsonschema.
import { readdirSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { readJson, repoRoot } from './helpers';

const SNAPSHOTS = 'engine/tests/snapshots/test_fixture_retrying_client';
/** Each shared example made from a snapshot, and the snapshot's name. */
const GENERATED: [example: string, snapshot: string][] = [
  ['change-summary.json', 'diff_compare-scenario'],
  ['graph-class-anatomy.json', 'class_anatomy'],
  ['graph-control-flow.json', 'control_flow-_request_with_retry'],
];
/** The examples written by hand: the engine's answer to engine/initialize. */
const HAND_WRITTEN = ['initialize-result.json'];
const EXAMPLE_ROOT = '/workspace/';
const SNAPSHOT_ROOT = '<fixtures>/python/';

/** An example as the normalized snapshot it was made from. */
function asSnapshot(value: unknown, key?: string): unknown {
  if (Array.isArray(value)) {
    return value.map((entry) => asSnapshot(entry));
  }
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(
      Object.entries(value).map(([name, entry]) => [name, asSnapshot(entry, name)]),
    );
  }
  if (key === 'durationMs') {
    return 0;
  }
  if (key === 'engineVersion') {
    return '<engine>';
  }
  return typeof value === 'string' ? value.replaceAll(EXAMPLE_ROOT, SNAPSHOT_ROOT) : value;
}

describe('shared examples', () => {
  it('come from the engine snapshots, except the initialize result', () => {
    const files = readdirSync(path.join(repoRoot, 'shared', 'examples'))
      .filter((name) => name.endsWith('.json'))
      .sort();
    expect(files).toEqual([...GENERATED.map(([example]) => example), ...HAND_WRITTEN].sort());
  });

  it.each(GENERATED)('%s equals the snapshot %s', (example, snapshot) => {
    const text = JSON.stringify(readJson(`shared/examples/${example}`));
    // The examples name no machine's paths: the fixtures folder is /workspace/.
    expect(text).not.toContain('<fixtures>');
    expect(text).toContain(`"${EXAMPLE_ROOT}retrying_client.py"`);
    expect(asSnapshot(readJson(`shared/examples/${example}`))).toEqual(
      readJson(`${SNAPSHOTS}/${snapshot}.json`),
    );
  });

  it('show the facts of the specification example', () => {
    const anatomy = readJson('shared/examples/graph-class-anatomy.json') as {
      focus: string;
      nodes: { id: string; range?: { start: unknown; end: unknown } }[];
      edges: { kind: string; source: string; target: string }[];
      diagnostics: { code: string; nodeId?: string }[];
    };
    const client = 'py:retrying_client.RetryingClient';
    expect(anatomy.focus).toBe(`${client}.get`);
    const range = anatomy.nodes.find((node) => node.id === client)?.range;
    expect(range).toEqual({
      file: '/workspace/retrying_client.py',
      start: { line: 5, character: 0 },
      end: { line: 39, character: 36 },
    });
    const dynamic = anatomy.edges.filter((edge) => edge.source === `${client}.call_by_name`);
    expect(dynamic.map((edge) => [edge.kind, edge.target])).toEqual([
      ['calls', `unresolved:${client}.call_by_name/getattr(self, name)()`],
    ]);
    const hints = anatomy.diagnostics.filter((diagnostic) => diagnostic.code === 'self-unused');
    expect(hints.map((diagnostic) => diagnostic.nodeId)).toEqual([`${client}._log_retry`]);
  });
});
