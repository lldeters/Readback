// The canvas on its own (WP23): React Flow's errors about the shown graph reach the page's report,
// while those of the last layout's edges in the moment React Flow takes a new graph do not
// (FilterMenu.test.tsx shows that moment); and a canvas outside the page keeps its own selection.
import { fireEvent, render, waitFor } from '@testing-library/react';
import type { Edge, Node } from '@xyflow/react';
import { describe, expect, it } from 'vitest';
import { GraphCanvas } from '../src/components/GraphCanvas';

const NODES: Node[] = [
  {
    id: 'a',
    position: { x: 0, y: 0 },
    width: 80,
    height: 30,
    measured: { width: 80, height: 30 },
    data: { label: 'a' },
  },
  {
    id: 'b',
    position: { x: 200, y: 0 },
    width: 80,
    height: 30,
    measured: { width: 80, height: 30 },
    data: { label: 'b' },
  },
];

describe('GraphCanvas', () => {
  it('reports an edge of the shown graph whose handle does not exist (error 008)', async () => {
    const errors: string[] = [];
    const edges: Edge[] = [{ id: 'e1', source: 'a', target: 'b', sourceHandle: 'missing' }];
    render(
      <GraphCanvas
        colorMode="dark"
        onFlowError={(message) => errors.push(message)}
        nodes={NODES}
        edges={edges}
      />,
    );
    await waitFor(() => {
      expect(errors.some((message) => message.startsWith('React Flow error 008:'))).toBe(true);
    });
    expect(errors[0]).toMatch(/edge id: e1\.$/);
  });

  it('keeps a selection of its own outside the page', () => {
    const { container } = render(
      <GraphCanvas colorMode="dark" onFlowError={() => undefined} nodes={NODES} edges={[]} />,
    );
    const nodes = [...container.querySelectorAll<HTMLElement>('.react-flow__node')];
    expect(nodes.map((node) => node.tabIndex)).toEqual([0, -1]);
    fireEvent.click(nodes[1] ?? container);
    const after = [...container.querySelectorAll<HTMLElement>('.react-flow__node')];
    expect(after[1]?.classList.contains('selected')).toBe(true);
    expect(after.map((node) => node.tabIndex)).toEqual([-1, 0]);
  });
});
