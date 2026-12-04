// The view state of the page across hiding and showing the panel (WP23, P1-117): the filters and
// the viewport go out through the throttled setState and come back through getState in a new page,
// which restores the viewport instead of fitting the graph. Within a page, a new analysis of the
// same target keeps the viewport while a change of the filters fits the new graph. In test mode the
// page reports both to the host (viewState).
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { SAVE_INTERVAL_MS } from '../src/state/viewState';
import { nextLayout, renderLaidOut } from './app';
import { FakeHost, bootData, graphMessage, postFromHost } from './fakes';
import { anatomyDocument } from './graph/fixtures';

/** The canvas's pan and zoom, as React Flow draws them. */
function transform(container: HTMLElement): string {
  return container.querySelector<HTMLElement>('.react-flow__viewport')?.style.transform ?? '';
}

describe('the view state across hiding and showing the panel (P1-117)', () => {
  it('saves the filters and the viewport, throttled, and a new page restores both', async () => {
    const boot = bootData({ testMode: true });
    const first = await renderLaidOut(anatomyDocument(), { boot });
    fireEvent.click(screen.getByRole('button', { name: 'Filters' }));
    await nextLayout(first.host, () => {
      fireEvent.click(
        within(screen.getByRole('group', { name: 'Filters' })).getByRole('checkbox', {
          name: 'Dunder members',
        }),
      );
    });
    act(() => {
      postFromHost({
        type: 'test',
        action: { kind: 'setViewport', viewport: { x: 40, y: -30, zoom: 0.75 } },
      });
    });
    await waitFor(() => {
      expect(transform(first.container)).toBe('translate(40px,-30px) scale(0.75)');
    });
    // The page reports to the host in test mode.
    await waitFor(() => {
      expect(first.host.ofType('viewState').at(-1)).toEqual({
        type: 'viewState',
        filters: {
          showPrivate: true,
          showDunder: false,
          hiddenEdgeKinds: [],
          minConfidence: 'unresolved',
          changedOnly: false,
        },
        viewport: { x: 40, y: -30, zoom: 0.75 },
      });
    });
    // setState runs at most every SAVE_INTERVAL_MS, when the page is idle.
    await waitFor(
      () => {
        const saved = first.host.state as { view?: { viewport?: unknown; filters?: unknown } };
        expect(saved.view?.viewport).toEqual({ x: 40, y: -30, zoom: 0.75 });
      },
      { timeout: 4 * SAVE_INTERVAL_MS },
    );
    expect(first.host.savedStates.length).toBeLessThan(first.host.ofType('viewState').length);
    first.unmount();

    // The panel is shown again: a new page with the state VS Code kept.
    const second = await renderLaidOut(anatomyDocument(), {
      boot,
      host: new FakeHost(first.host.state),
    });
    expect(screen.getByRole('button', { name: 'Filters (1)' })).toBeDefined();
    expect(second.container.querySelector('.class-card__member')).not.toBeNull();
    expect(
      [...second.container.querySelectorAll('.class-card__member')].map(
        (member) => member.textContent,
      ),
    ).not.toContain('__init__');
    await waitFor(() => {
      expect(transform(second.container)).toBe('translate(40px,-30px) scale(0.75)');
    });
    // The layout came from the saved cache, without the worker.
    expect(second.host.ofType('layoutDone').at(-1)?.cached).toBe(true);
    expect(second.host.ofType('viewState').at(-1)?.viewport).toEqual({ x: 40, y: -30, zoom: 0.75 });
  });

  it('restores the viewport in StrictMode too, where React Flow mounts twice', async () => {
    // Development builds (F5, the integration tests) render in StrictMode. In Chromium the pan and
    // zoom instance that took the saved viewport was replaced at once and the viewport lost; jsdom
    // replaces it before the canvas sets the viewport, so the Chromium check and viewState.test.ts
    // (integration) cover that case.
    const boot = bootData({ testMode: true });
    const first = await renderLaidOut(anatomyDocument(), { boot, strict: true });
    act(() => {
      postFromHost({
        type: 'test',
        action: { kind: 'setViewport', viewport: { x: 40, y: -30, zoom: 0.75 } },
      });
    });
    await waitFor(
      () => {
        const saved = first.host.state as { view?: { viewport?: unknown } };
        expect(saved.view?.viewport).toEqual({ x: 40, y: -30, zoom: 0.75 });
      },
      { timeout: 4 * SAVE_INTERVAL_MS },
    );
    first.unmount();

    const second = await renderLaidOut(anatomyDocument(), {
      boot,
      host: new FakeHost(first.host.state),
      strict: true,
    });
    await waitFor(() => {
      expect(transform(second.container)).toBe('translate(40px,-30px) scale(0.75)');
    });
    // The report names the viewport the canvas shows, not the saved copy.
    expect(second.host.ofType('viewState').at(-1)?.viewport).toEqual({ x: 40, y: -30, zoom: 0.75 });
    // A graph the page has no viewport for is fitted, in StrictMode too.
    const other = anatomyDocument();
    other.focus = other.nodes.find((node) => node.kind === 'class')?.id;
    await nextLayout(second.host, () => {
      postFromHost({ ...graphMessage(other), target: { root: '/work', nodeId: 'py:x.other' } });
    });
    await waitFor(() => {
      expect(transform(second.container)).not.toBe('translate(40px,-30px) scale(0.75)');
    });
    expect(transform(second.container)).not.toBe('translate(0px,0px) scale(1)');
  });

  it('keeps the viewport for a new analysis of the same target and fits a filtered graph', async () => {
    const boot = bootData({ testMode: true });
    const page = await renderLaidOut(anatomyDocument(), { boot });
    act(() => {
      postFromHost({
        type: 'test',
        action: { kind: 'setViewport', viewport: { x: 5, y: 6, zoom: 1.5 } },
      });
    });
    await waitFor(() => {
      expect(transform(page.container)).toBe('translate(5px,6px) scale(1.5)');
    });
    // The engine answers again for the same target (an edit elsewhere in the file).
    const again = anatomyDocument();
    again.meta = { ...again.meta, durationMs: again.meta.durationMs + 1 };
    await nextLayout(page.host, () => {
      postFromHost(graphMessage(again));
    });
    expect(transform(page.container)).toBe('translate(5px,6px) scale(1.5)');
    // Other filters: the new graph is fitted into the view.
    fireEvent.click(screen.getByRole('button', { name: 'Filters' }));
    await nextLayout(page.host, () => {
      fireEvent.click(
        within(screen.getByRole('group', { name: 'Filters' })).getByRole('checkbox', {
          name: 'Private members',
        }),
      );
    });
    await waitFor(() => {
      expect(transform(page.container)).not.toBe('translate(5px,6px) scale(1.5)');
    });
  });

  it('reports nothing without test mode, and ignores test actions there', async () => {
    const page = await renderLaidOut(anatomyDocument());
    act(() => {
      postFromHost({
        type: 'test',
        action: { kind: 'setViewport', viewport: { x: 1, y: 2, zoom: 1 } },
      });
    });
    expect(page.host.ofType('viewState')).toEqual([]);
    expect(transform(page.container)).not.toBe('translate(1px,2px) scale(1)');
  });
});
