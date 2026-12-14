// JSON export (P1-114): the full GraphDocument, valid against shared/graph-schema.json in Ajv.
import { Ajv2020 } from 'ajv/dist/2020';
import { describe, expect, it } from 'vitest';
import graphSchema from '../../../shared/graph-schema.json';
import type { GraphDocument } from '../../../src/shared/generated/graph';
import callGraph from '../../../engine/tests/snapshots/test_fixture_retrying_client/call_graph-get-both-2.json';
import classAnatomy from '../../../engine/tests/snapshots/test_fixture_retrying_client/class_anatomy.json';
import controlFlow from '../../../engine/tests/snapshots/test_fixture_retrying_client/control_flow-_request_with_retry.json';
import { toJson } from '../../src/export/json';
import { moduleGraphSnapshot } from '../graph/fixtures';

const ajv = new Ajv2020({ allErrors: true, strict: true, allowUnionTypes: true });
const validate = ajv.compile(graphSchema);

const DOCUMENTS: readonly [string, GraphDocument][] = [
  ['class anatomy', structuredClone(classAnatomy) as GraphDocument],
  ['state matrix', { ...(structuredClone(classAnatomy) as GraphDocument), view: 'stateMatrix' }],
  ['call graph', structuredClone(callGraph) as GraphDocument],
  ['control flow', structuredClone(controlFlow) as GraphDocument],
  ['module graph', moduleGraphSnapshot('shopDeleted')],
];

describe('toJson', () => {
  it.each(DOCUMENTS)(
    'exports the full %s document, valid against the schema',
    (_view, document) => {
      const text = toJson(document);
      expect(text.endsWith('}\n')).toBe(true);
      const parsed: unknown = JSON.parse(text);
      expect(parsed).toEqual(document);
      const valid = validate(parsed);
      expect(validate.errors ?? []).toEqual([]);
      expect(valid).toBe(true);
    },
  );

  it('keeps hostile text as JSON strings', () => {
    const [, base] = DOCUMENTS[2] ?? [];
    if (base === undefined) {
      throw new Error('no document');
    }
    const hostile = `</script><img src=x onerror=alert(1)>${String.fromCharCode(0x2028)}"\\`;
    const document: GraphDocument = {
      ...base,
      nodes: base.nodes.map((node, position) =>
        position === 0 ? { ...node, label: hostile } : node,
      ),
    };
    const parsed = JSON.parse(toJson(document)) as GraphDocument;
    expect(parsed.nodes[0]?.label).toBe(hostile);
    expect(validate(parsed)).toBe(true);
  });
});
