// The control flow page (WP22) on the engine's own snapshots (test_control_flow): shapes by kind,
// localized branch labels and exit names (P1-074 to P1-080), exception edges dashed, a `with`
// statement as a box before its body without an enclosing frame (P1-077, owner decision of
// 2026-12-04), change markers from a compared document (P1-046) and expanding a collapsed group.
import { fireEvent, screen } from '@testing-library/react';
import * as l10n from '@vscode/l10n';
import { afterEach, describe, expect, it } from 'vitest';
import german from '../../l10n/bundle.l10n.de.json';
import type { ChangeStatus, GraphDocument } from '../../src/shared/generated/graph';
import { flowNode, laidOut, withNode, withProps } from './anatomy';
import { controlFlowSnapshot } from './graph/fixtures';
import { renderControlFlow } from './views';

afterEach(() => {
  l10n.config({ contents: {} });
});

/** The id of a node of a control flow of cfg_cases.py, e.g. at('locked', 'body/0'). */
function at(name: string, path: string): string {
  return `py:cfg_cases.${name}@${path}`;
}

/** The rendered React Flow edge of a document edge. */
function flowEdge(container: HTMLElement, edgeId: string): SVGGElement {
  const element = container.querySelector<SVGGElement>(
    `.react-flow__edge[data-id="${edgeId.replaceAll('"', '\\"')}"]`,
  );
  if (element === null) {
    throw new Error(`${edgeId} is not rendered`);
  }
  return element;
}

/** The branch labels on the page, in the order of the edges. */
function labels(container: HTMLElement): string[] {
  return [...container.querySelectorAll('.elk-edge__label')].map((label) => label.textContent);
}

/** The position React Flow gives a node (its transform). */
function positionOf(container: HTMLElement, nodeId: string): { x: number; y: number } {
  const transform = flowNode(container, nodeId).style.transform;
  const match = /translate\(([-\d.]+)px, ?([-\d.]+)px\)/.exec(transform);
  if (match === null) {
    throw new Error(`${nodeId} has no position: ${transform}`);
  }
  return { x: Number(match[1]), y: Number(match[2]) };
}

describe('ControlFlowView', () => {
  it('draws every node in the shape of its kind', async () => {
    const page = renderControlFlow(await laidOut(controlFlowSnapshot('retry')));
    const shape = (path: string) =>
      [
        ...(flowNode(page.container, at('Gateway._request_with_retry', path)).querySelector(
          '.flow-box',
        )?.classList ?? []),
      ].find((name) => name.startsWith('flow-box--'));
    expect(shape('entry')).toBe('flow-box--terminal');
    expect(shape('body/1')).toBe('flow-box--loop');
    expect(shape('body/1/body/0/handler0')).toBe('flow-box--handler');
    expect(shape('body/1/body/0')).toBe('flow-box--block');
    expect(shape('body/2')).toBe('flow-box--terminal');
    expect(page.flowErrors).toEqual([]);

    const classify = renderControlFlow(await laidOut(controlFlowSnapshot('classify')));
    const decision = flowNode(classify.container, at('classify', 'body/0'));
    expect(decision.querySelector('.flow-box--decision polygon')?.getAttribute('points')).toMatch(
      /^28,0\.5 /,
    );
  });

  // P1-074: if, elif and else with labeled true and false edges, in the display language.
  it('labels the branches in the display language', async () => {
    const english = renderControlFlow(await laidOut(controlFlowSnapshot('classify')));
    expect(labels(english.container)).toEqual(['true', 'false', 'true', 'false']);
    english.unmount();

    l10n.config({ contents: german });
    const page = renderControlFlow(await laidOut(controlFlowSnapshot('release')));
    expect(labels(page.container)).toContain(
      german['{branch}: {text}'].replace('{branch}', german.then).replace('{text}', 'continue'),
    );
    expect(labels(page.container)).toContain(german['back to the loop']);
    expect(labels(page.container)).toContain(german['next iteration']);
  });

  // P1-080: exceptions reach their handler and the exceptional exit, dashed.
  it('draws exception edges dashed and names the exits in the display language', async () => {
    const document = controlFlowSnapshot('guarded');
    const english = renderControlFlow(await laidOut(document));
    const exceptional = [...english.container.querySelectorAll('.elk-edge--exceptional')];
    expect(exceptional.length).toBeGreaterThan(0);
    for (const path of exceptional) {
      expect(path.classList.contains('elk-edge--inferred')).toBe(true);
    }
    const exits = [...english.container.querySelectorAll('.flow-box--exit .flow-box__label')].map(
      (label) => label.textContent,
    );
    expect(exits).toContain('Exceptional exit');
    expect(exits).toContain('Exit');
    expect(flowNode(english.container, at('guarded', 'exception')).getAttribute('aria-label')).toBe(
      'Exceptional exit',
    );
    english.unmount();

    l10n.config({ contents: german });
    const page = renderControlFlow(await laidOut(document));
    const shown = [...page.container.querySelectorAll('.flow-box--exit .flow-box__label')].map(
      (label) => label.textContent,
    );
    expect(shown).toContain(german['Exceptional exit']);
    expect(shown).toContain(german.Exit);
  });

  // P1-077 as the owner adjusted it on 2026-12-04: a box before its body, not a frame around it.
  it('draws a with statement as a box before its body, without an enclosing frame', async () => {
    const document = controlFlowSnapshot('locked');
    const withNode = document.nodes.find((node) => node.kind === 'with');
    // The engine still makes the with statement the parent of its body.
    expect(document.nodes.filter((node) => node.parent === withNode?.id).length).toBeGreaterThan(0);
    const page = renderControlFlow(await laidOut(document));
    const box = flowNode(page.container, at('locked', 'body/0'));
    expect(box.querySelector('.flow-box--block .flow-box__label')?.textContent).toBe('with lock');
    // Nothing is nested: no node has a parent, and the with box is a box of a single line.
    for (const node of page.container.querySelectorAll('.react-flow__node')) {
      expect(node.parentElement?.closest('.react-flow__node')).toBeNull();
    }
    expect(box.style.height).toBe('32px');
    expect(box.querySelectorAll('.flow-box, .graph-box')).toHaveLength(1);
    // The body comes after it.
    const top = positionOf(page.container, at('locked', 'body/0')).y;
    for (const path of ['body/0/body/0', 'body/0/body/0/body/0', 'body/1']) {
      expect(positionOf(page.container, at('locked', path)).y).toBeGreaterThan(top);
    }
    const into = flowEdge(
      page.container,
      `e:flow:${at('locked', 'body/0')}->${at('locked', 'body/0/body/0')}`,
    );
    expect(into.querySelector('.react-flow__edge-path')).not.toBeNull();
  });

  // P1-046: change markers in the control flow.
  it('marks the changed statements and edges of a compared document', async () => {
    const document: GraphDocument = controlFlowSnapshot('classify');
    const changes: Readonly<Record<string, ChangeStatus>> = {
      [at('classify', 'body/0')]: 'modified',
      [at('classify', 'body/0/body/0')]: 'added',
      [at('classify', 'body/1')]: 'unchanged',
    };
    for (const node of document.nodes) {
      const change = changes[node.id];
      if (change !== undefined) {
        node.change = change;
      }
    }
    const ghost = {
      id: at('classify', 'body/0/body/0~deleted'),
      kind: 'block' as const,
      label: 'print(value)',
      change: 'deleted' as const,
    };
    document.nodes.push(ghost);
    document.edges.push({
      id: `e:flow:${at('classify', 'body/0')}->${ghost.id}`,
      kind: 'flow',
      source: at('classify', 'body/0'),
      target: ghost.id,
      confidence: 'certain',
      change: 'deleted',
      props: { branch: 'true' },
    });
    const returnNode = document.nodes.find((node) => node.kind === 'return');
    const compared = withNode(document, returnNode?.id ?? '', (node) => ({
      ...node,
      props: { removedLines: 2 },
    }));
    const intoReturn = compared.edges.find((edge) => edge.target === returnNode?.id);
    if (intoReturn !== undefined) {
      intoReturn.change = 'added';
    }

    const page = renderControlFlow(await laidOut(compared));
    const symbols: [string, ChangeStatus, string][] = [
      [at('classify', 'body/0'), 'modified', '~'],
      [at('classify', 'body/0/body/0'), 'added', '+'],
      [ghost.id, 'deleted', '−'],
    ];
    for (const [nodeId, change, symbol] of symbols) {
      const box = flowNode(page.container, nodeId).querySelector('.flow-box');
      expect(box?.classList.contains(`change--${change}`)).toBe(true);
      const mark = box?.querySelector('.change-mark');
      expect(mark?.querySelector('[aria-hidden="true"]')?.textContent).toBe(symbol);
      expect(mark?.querySelector('.visually-hidden')?.textContent).toBe(change);
    }
    // A decision draws its status on its hexagon.
    expect(
      flowNode(page.container, at('classify', 'body/0')).querySelector(
        '.flow-box--decision.change--modified .flow-box__frame polygon',
      ),
    ).not.toBeNull();
    expect(
      flowNode(page.container, at('classify', 'body/1')).querySelector('.change-mark'),
    ).toBeNull();
    // The base lines deleted at a place, shown and named.
    const removed = flowNode(page.container, returnNode?.id ?? '');
    expect(removed.querySelector('.flow-box__removed')?.textContent).toBe('2 lines removed');
    expect(removed.getAttribute('aria-label')).toContain('2 lines removed');

    for (const [edgeId, change] of [
      [`e:flow:${at('classify', 'body/0')}->${ghost.id}`, 'deleted'],
      [intoReturn?.id ?? '', 'added'],
    ] as const) {
      const edge = flowEdge(page.container, edgeId);
      expect(edge.querySelector('.react-flow__edge-path')?.classList).toContain(
        `change--${change}`,
      );
      expect(edge.querySelector(`.elk-edge__change.change--${change}`)).not.toBeNull();
      expect(edge.querySelector('.react-flow__edge-path')?.getAttribute('marker-end')).toBe(
        `url(#hearback-arrow-${change})`,
      );
    }
  });

  // P1-046: the edge that stands for the implicit exceptions of a try body keeps their status.
  it('marks an added except clause and the exception edge into it', async () => {
    const document: GraphDocument = controlFlowSnapshot('guarded');
    const handler = at('guarded', 'body/1/handler0');
    const raiser = at('guarded', 'body/1/body/0');
    for (const node of document.nodes) {
      if (node.id === handler) {
        node.change = 'added';
      }
    }
    for (const edge of document.edges) {
      if (edge.source === raiser && edge.target === handler) {
        edge.change = 'added';
      }
    }
    const page = renderControlFlow(await laidOut(document));
    expect(flowNode(page.container, handler).querySelector('.flow-box')?.classList).toContain(
      'change--added',
    );
    const merged = flowEdge(page.container, `#exception:${at('guarded', 'body/1')}->${handler}`);
    const path = merged.querySelector('.react-flow__edge-path');
    expect(path?.classList).toContain('change--added');
    expect(path?.getAttribute('marker-end')).toBe('url(#hearback-arrow-added)');
    expect(merged.querySelector('.elk-edge__change.change--added')).not.toBeNull();
    expect(merged.getAttribute('aria-label')).toContain('added');
    // The exceptions into the finally block are unchanged.
    const intoFinally = flowEdge(
      page.container,
      `#exception:${at('guarded', 'body/1')}->${at('guarded', 'body/1/finalbody')}`,
    );
    expect(intoFinally.querySelector('.elk-edge__change')).toBeNull();
  });

  it('marks code that no path reaches', async () => {
    const document = controlFlowSnapshot('classify');
    const block = document.nodes.find((node) => node.kind === 'block');
    const page = renderControlFlow(
      await laidOut(
        withProps(document, block?.id ?? '', (props) => {
          props.unreachable = true;
        }),
      ),
    );
    const box = flowNode(page.container, block?.id ?? '');
    expect(box.querySelector('.flow-box')?.classList).toContain('is-unreachable');
    expect(box.getAttribute('aria-label')).toContain('unreachable');
  });

  it('expands a collapsed group from its summary box', async () => {
    const document = controlFlowSnapshot('locked');
    const group = at('locked', 'body/0');
    const page = renderControlFlow(await laidOut(document, { collapsed: { [group]: true } }));
    expect(flowNode(page.container, group).querySelector('.graph-box.is-summary')).not.toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Show the statements of with lock' }));
    expect(page.changes).toEqual([{ collapsed: { [group]: false } }]);
  });
});
