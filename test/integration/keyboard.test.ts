// The graph panel by keyboard end to end (WP26, P1-115): real key presses, which the window's
// DevTools endpoint delivers to the element that has the focus (devtools.ts), move through the
// page of the real webview in VS Code. Escape closes the search's list and then leaves the search
// for the canvas, Tab reaches a graph node, an arrow key moves to another, Enter opens the node in
// the editor (openNode) while the keyboard stays in the panel, '+' zooms in and '0' fits the graph
// into the view (owner decision of 2026-12-16), and Escape leaves the focus mode.
// webview/test/Keyboard.test.tsx proves the roving tab index in jsdom, which moves no focus on Tab,
// and npm run check:a11y presses Tab in Chromium against a stub host.
import * as assert from 'node:assert';
import * as vscode from 'vscode';
import type { Range } from '../../src/shared/generated/graph';
import type { TestViewport } from '../../src/shared/webviewProtocol';
import { DevTools, KEYS, devtoolsPort, type FocusedElement } from './devtools';
import {
  command,
  cursorAt,
  fixtureUri,
  graphPanelState,
  serialNow,
  shownAfter,
  waitFor,
} from './helpers';

/** How many presses of Tab may pass the toolbar before a node has the focus. */
const MAX_TABS = 20;

/** React Flow's step of Zoom in, and the canvas's highest zoom (GraphCanvas.tsx). */
const ZOOM_STEP = 1.2;
const MAX_ZOOM = 2;

/**
 * How long the search field must keep the focus after hearback.focusGraphSearch before keys are
 * pressed. The command's reveal can focus the webview's frames after the page focused the field
 * (the last step 50 ms later), which takes the focus from the field for a moment until the field's
 * focus hold gives it back (webview/src/focusHold.ts); keys pressed in that moment would be lost.
 */
const SEARCH_STEADY_MS = 400;

/** What the active tab group shows: 'panel' for the graph panel, else a text tab's Uri. */
function activeTab(): string | undefined {
  const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
  if (input instanceof vscode.TabInputWebview) {
    return input.viewType.endsWith('hearback.graph') ? 'panel' : input.viewType;
  }
  return input instanceof vscode.TabInputText ? input.uri.toString() : undefined;
}

function isNode(element: FocusedElement | null | undefined): element is FocusedElement {
  return element?.classes.includes('react-flow__node') === true && element.nodeId !== null;
}

/**
 * The search field, at the end of the window's focus chain and with the page's document focused
 * (with focus emulation, whether or not the window is the active one), so that typed keys reach it.
 */
function isSearch(element: FocusedElement | null | undefined): element is FocusedElement {
  return element?.classes.includes('search__field') === true && element.framed && element.hasFocus;
}

/** What tells two focused elements apart. */
function identity(element: FocusedElement | null | undefined): string {
  return JSON.stringify(
    element && [element.tag, element.classes, element.nodeId, element.label, element.text],
  );
}

suite('Keyboard (P1-115)', function () {
  this.timeout(180_000);
  let devtools: DevTools | undefined;

  function tools(): DevTools {
    assert.ok(devtools, 'connected in suiteSetup');
    return devtools;
  }

  /**
   * The page's focused element once accept() holds for it, and has held for the same element over
   * at least `steadyMs` of polls.
   */
  async function focusedWhen(
    accept: (element: FocusedElement | null | undefined) => boolean,
    description: string,
    steadyMs = 0,
  ): Promise<FocusedElement | null | undefined> {
    let last: FocusedElement | null | undefined;
    let since: { readonly at: number; readonly identity: string } | undefined;
    try {
      return await waitFor(
        async () => {
          last = await tools().focused();
          if (!accept(last)) {
            since = undefined;
            return undefined;
          }
          const now = { at: Date.now(), identity: identity(last) };
          if (since?.identity !== now.identity) {
            since = now;
          }
          return now.at - since.at >= steadyMs ? { element: last } : undefined;
        },
        30_000,
        description,
      ).then(({ element }) => element);
    } catch (error) {
      throw new Error(
        `${String(error)}; focused: ${JSON.stringify(last)}; ` +
          `VS Code's window focused: ${String(vscode.window.state.focused)}`,
        { cause: error },
      );
    }
  }

  /** Presses a key until accept() holds for the focused element; fails after `limit` presses. */
  async function pressUntil(
    key: (typeof KEYS)[keyof typeof KEYS],
    accept: (element: FocusedElement | null | undefined) => boolean,
    description: string,
    shift = false,
  ): Promise<FocusedElement> {
    const seen: string[] = [];
    let element = await tools().focused();
    for (let presses = 0; presses < MAX_TABS; presses++) {
      const before = identity(element);
      await tools().press(key, shift);
      // The page moves the focus within a frame or two, to a box through requestAnimationFrame
      // retries: wait until it left the element it was on, rather than a fixed time.
      element = await movedFrom(before);
      seen.push(JSON.stringify(element && [element.tag, element.classes, element.text]));
      if (element && accept(element)) {
        return element;
      }
    }
    throw new Error(
      `${description}: not after ${String(MAX_TABS)} presses; seen ${seen.join(', ')}`,
    );
  }

  /** The focused element once it is another than `before` (identity()), or after 5 s. */
  async function movedFrom(before: string): Promise<FocusedElement | null | undefined> {
    const until = Date.now() + 5_000;
    let element = await tools().focused();
    while (identity(element) === before && Date.now() < until) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      element = await tools().focused();
    }
    return element;
  }

  suiteSetup(async () => {
    devtools = await DevTools.connect(devtoolsPort());
  });

  suiteTeardown(async () => {
    devtools?.close();
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  });

  test('Escape closes the search list, then leaves the search; Tab reaches a node; Enter opens it; + zooms in and 0 fits; Escape leaves the focus mode', async () => {
    await cursorAt(0, 0);
    const after = await serialNow();
    await command('hearback.showClassAnatomy');
    const { graph } = await shownAfter(
      after,
      (document) => document.view === 'classAnatomy',
      'the class anatomy of retrying_client.py',
    );

    // The pages behave as in the active window, as for a user who presses the command's keys,
    // also where the window is not the active one, such as on the macOS runner (devtools.ts).
    await tools().emulateFocus();

    // The keyboard in the panel's search field.
    await command('hearback.focusGraphSearch');
    await waitFor(
      () => Promise.resolve(activeTab() === 'panel' ? true : undefined),
      30_000,
      'the focus in the graph panel',
    );
    await focusedWhen(isSearch, 'the focus in the search field', SEARCH_STEADY_MS);

    // Escape closes the list of matches, a second one clears the search and leaves it.
    await tools().type('send');
    await focusedWhen(
      (element) => isSearch(element) && element.value === 'send' && element.expanded === 'true',
      'the list of matches of "send"',
    );
    await tools().press(KEYS.Escape);
    await focusedWhen(
      (element) => isSearch(element) && element.value === 'send' && element.expanded === 'false',
      'the list closed by Escape, the query kept',
    );
    await tools().press(KEYS.Escape);
    // It leaves for the canvas: the selected box, else the one the view was opened for, else the
    // first.
    const ids = new Set(graph.document.nodes.map((node) => node.id));
    const left = await focusedWhen(isNode, 'the focus on the canvas after a second Escape');
    assert.ok(left?.nodeId != null && ids.has(left.nodeId), JSON.stringify(left));
    assert.strictEqual(activeTab(), 'panel');

    // Tab from the search field passes the toolbar and reaches a graph node.
    await command('hearback.focusGraphSearch');
    const search = await focusedWhen(
      isSearch,
      'the focus in the search field again',
      SEARCH_STEADY_MS,
    );
    assert.strictEqual(search?.value, '', 'the second Escape cleared the search');
    const first = await pressUntil(KEYS.Tab, isNode, 'Tab reaching a graph node');
    assert.ok(first.nodeId !== null && ids.has(first.nodeId), JSON.stringify(first));

    // An arrow key moves the focus to another node: the first direction in which one lies. Each
    // press gets time to land before the next direction is tried.
    let moved: FocusedElement | null | undefined;
    for (const arrow of [KEYS.ArrowDown, KEYS.ArrowRight, KEYS.ArrowUp, KEYS.ArrowLeft]) {
      await tools().press(arrow);
      moved = await movedFrom(identity(first));
      if (isNode(moved) && moved.nodeId !== first.nodeId) {
        break;
      }
    }
    assert.ok(
      isNode(moved) && moved.nodeId !== first.nodeId && ids.has(moved.nodeId ?? ''),
      JSON.stringify({ first, moved }),
    );

    // Enter opens the focused node in the editor: its name is selected, and the keyboard stays.
    const name = graph.document.nodes.find((node) => node.id === moved.nodeId)?.selectionRange;
    assert.ok(name, `${moved.nodeId} has a name to select`);
    await tools().press(KEYS.Enter);
    await selected(name, `the selection of ${moved.nodeId}'s name after Enter`);
    assert.strictEqual(activeTab(), 'panel');
    const still = await tools().focused();
    assert.strictEqual(still?.nodeId, moved.nodeId, JSON.stringify(still));

    // '+' zooms in by the Zoom in button's step and '0' fits the graph into the view, as the page
    // reports its viewport: fitted from two zooms, the view is the same. The focus stays.
    const start = await viewportWhen(() => true, 'the viewport the page reports');
    await tools().press(KEYS.Plus, true);
    const zoomed = await viewportWhen(
      (viewport) => closeTo(viewport.zoom, Math.min(MAX_ZOOM, start.zoom * ZOOM_STEP)),
      `the zoom after '+' from ${String(start.zoom)}`,
    );
    await tools().press(KEYS.Digit0);
    const fitted = await viewportWhen(
      (viewport) => !sameViewport(viewport, zoomed),
      "the viewport after '0'",
    );
    await tools().press(KEYS.Plus, true);
    await tools().press(KEYS.Plus, true);
    await viewportWhen(
      (viewport) => closeTo(viewport.zoom, Math.min(MAX_ZOOM, fitted.zoom * ZOOM_STEP * ZOOM_STEP)),
      `the zoom after '+' twice from ${String(fitted.zoom)}`,
    );
    await tools().press(KEYS.Digit0);
    await viewportWhen(
      (viewport) => sameViewport(viewport, fitted),
      `the fitted viewport ${JSON.stringify(fitted)} after '0' again`,
    );
    const kept = await tools().focused();
    assert.strictEqual(kept?.nodeId, moved.nodeId, JSON.stringify(kept));

    // The focus mode, from its toolbar button, which the selected node enabled; Escape on a node
    // leaves it.
    const focusMode = 'Focus mode';
    assert.deepStrictEqual(await tools().button(focusMode), { pressed: 'false', disabled: false });
    await pressUntil(
      KEYS.Tab,
      (element) => element?.tag === 'BUTTON' && element.text === focusMode,
      'Shift+Tab reaching the focus mode button',
      true,
    );
    await tools().press(KEYS.Enter);
    await waitFor(
      async () => ((await tools().button(focusMode))?.pressed === 'true' ? true : undefined),
      30_000,
      'the focus mode on',
    );
    await pressUntil(KEYS.Tab, isNode, 'Tab reaching a node in the focus mode');
    await tools().press(KEYS.Escape);
    await waitFor(
      async () => ((await tools().button(focusMode))?.pressed === 'false' ? true : undefined),
      30_000,
      'the focus mode off after Escape',
    );
    const state = await graphPanelState();
    assert.deepStrictEqual(state.cspViolations, []);
    assert.deepStrictEqual(state.errors, []);
  });
});

/** The viewport the page reports (test mode) once accept() holds for it. */
async function viewportWhen(
  accept: (viewport: TestViewport) => boolean,
  description: string,
): Promise<TestViewport> {
  let last: TestViewport | null = null;
  try {
    return await waitFor(
      async () => {
        last = (await graphPanelState()).viewState?.viewport ?? null;
        return last !== null && accept(last) ? last : undefined;
      },
      30_000,
      description,
    );
  } catch (error) {
    throw new Error(`${String(error)}; last viewport: ${JSON.stringify(last)}`, { cause: error });
  }
}

/** Whether two zooms are the same, as far as the page's transform carries them. */
function closeTo(a: number, b: number): boolean {
  return Math.abs(a / b - 1) < 1e-4;
}

function sameViewport(a: TestViewport, b: TestViewport): boolean {
  return Math.abs(a.x - b.x) < 0.5 && Math.abs(a.y - b.y) < 0.5 && closeTo(a.zoom, b.zoom);
}

/** Waits until the fixture's editor selects range. */
async function selected(range: Pick<Range, 'start' | 'end'>, description: string): Promise<void> {
  const uri = fixtureUri().toString();
  await waitFor(
    () => {
      const editor = vscode.window.visibleTextEditors.find(
        (candidate) => candidate.document.uri.toString() === uri,
      );
      const selection = editor?.selection;
      return Promise.resolve(
        selection?.start.line === range.start.line &&
          selection.start.character === range.start.character &&
          selection.end.line === range.end.line &&
          selection.end.character === range.end.character
          ? true
          : undefined,
      );
    },
    30_000,
    description,
  );
}
