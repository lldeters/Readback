// The banners above the canvas (WP23): the host's failure banner with Retry, Restart Engine and
// Select Interpreter… (P1-023 a timeout, P1-024 a crash), the last graph staying below them; a
// syntax error over the earlier nodes with a button to its position (P1-025); newer syntax; Git
// unavailable with its reason; a cut-off graph; the notice for a function shown in place of one
// that is gone (D-M5-1); the indexing progress; the large-graph warning; the result of the
// language-server comparison (WP24) until the next document.
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import * as l10n from '@vscode/l10n';
import { afterEach, describe, expect, it } from 'vitest';
import german from '../../l10n/bundle.l10n.de.json';
import type { Diagnostic, GraphDocument } from '../../src/shared/generated/graph';
import { isWebviewToHostMessage } from '../../src/shared/webviewProtocol';
import { languageServerBanner, sizeBanner } from '../src/components/Banner';
import { renderApp } from './app';
import { DOCUMENT, bootData, graphMessage, postFromHost } from './fakes';
import { moduleGraphSnapshot } from './graph/fixtures';

afterEach(() => {
  l10n.config({ contents: {} });
});

/**
 * The page lays out each document before it reports layoutDone: within waitFor's default second
 * alone, several times that on a loaded machine (parallel test files, CI), so the waits for a
 * layout get up to 4 s, as GraphCanvas.test.tsx and the page tests give theirs.
 */
const LAYOUT_WAIT = { timeout: 4_000 } as const;

/** The texts of the banners, in order. */
function banners(container: HTMLElement): string[] {
  return [...container.querySelectorAll('.banner__text')].map((text) => text.textContent);
}

function banner(container: HTMLElement, text: string): HTMLElement {
  const found = [...container.querySelectorAll<HTMLElement>('.banner')].find(
    (element) => element.querySelector('.banner__text')?.textContent === text,
  );
  if (found === undefined) {
    throw new Error(`No banner says ${text}`);
  }
  return found;
}

/** The engine's answer for a file with a syntax error: no nodes, only the diagnostic. */
function broken(diagnostic: Partial<Diagnostic> = {}): GraphDocument {
  return {
    ...DOCUMENT,
    nodes: [],
    edges: [],
    diagnostics: [
      {
        severity: 'error',
        code: 'syntax-error',
        message: "expected ':'",
        args: { detail: "expected ':'" },
        range: {
          file: '/work/m.py',
          start: { line: 3, character: 7 },
          end: { line: 3, character: 8 },
        },
        ...diagnostic,
      },
    ],
  };
}

/** DOCUMENT with the ranges of a file /work/m.py, which the view then shows. */
const IN_FILE: GraphDocument = {
  ...DOCUMENT,
  nodes: DOCUMENT.nodes.map((node, line) => ({
    ...node,
    range: {
      file: '/work/m.py',
      start: { line, character: 0 },
      end: { line, character: 10 },
    },
  })),
};

async function shown(page: ReturnType<typeof renderApp>, document: GraphDocument = DOCUMENT) {
  const before = page.host.ofType('layoutDone').length;
  act(() => {
    postFromHost(graphMessage(document));
  });
  await waitFor(() => {
    expect(page.host.ofType('layoutDone').length).toBeGreaterThan(before);
  }, LAYOUT_WAIT);
}

function drawnNodes(container: HTMLElement): string[] {
  return [...container.querySelectorAll<HTMLElement>('.react-flow__node')].map(
    (node) => node.dataset.id ?? '',
  );
}

describe('the banners', () => {
  it('shows a timeout over the previous graph and retries on request (P1-023)', async () => {
    const page = renderApp();
    await shown(page);
    act(() => {
      postFromHost({
        type: 'setBanner',
        banner: { kind: 'timeout', retry: 'rerun', selectInterpreter: false },
      });
    });
    const timeout = banner(page.container, 'The Hearback analysis did not finish in time.');
    expect(timeout.getAttribute('role')).toBe('alert');
    // The previous document stays on screen.
    expect(drawnNodes(page.container)).toEqual(['py:m.f', 'py:m.g']);
    fireEvent.click(within(timeout).getByRole('button', { name: 'Retry' }));
    expect(page.host.ofType('retry')).toEqual([{ type: 'retry' }]);
    act(() => {
      postFromHost({ type: 'setBanner', banner: null });
    });
    expect(banners(page.container)).toEqual([]);
  });

  it('offers Retry for a crash and Restart Engine for a crash loop (P1-024)', async () => {
    const page = renderApp();
    await shown(page);
    act(() => {
      postFromHost({
        type: 'setBanner',
        banner: { kind: 'crashed', retry: 'rerun', selectInterpreter: false },
      });
    });
    fireEvent.click(
      within(banner(page.container, 'The Hearback engine stopped during the analysis.')).getByRole(
        'button',
        { name: 'Retry' },
      ),
    );
    act(() => {
      postFromHost({
        type: 'setBanner',
        banner: { kind: 'crashLoop', retry: 'restartEngine', selectInterpreter: false },
      });
    });
    const loop = banner(
      page.container,
      'The Hearback engine crashed repeatedly. Automatic restarts are paused.',
    );
    fireEvent.click(within(loop).getByRole('button', { name: 'Restart Engine' }));
    expect(page.host.ofType('retry')).toHaveLength(2);
    expect(drawnNodes(page.container)).toEqual(['py:m.f', 'py:m.g']);
  });

  it('offers Select Interpreter… when no Python was found', () => {
    const page = renderApp();
    act(() => {
      postFromHost({
        type: 'setBanner',
        banner: { kind: 'noInterpreter', retry: 'rerun', selectInterpreter: true },
      });
    });
    const missing = banner(
      page.container,
      'Hearback needs Python 3.10 or newer, but no suitable interpreter was found.',
    );
    fireEvent.click(within(missing).getByRole('button', { name: 'Select Interpreter…' }));
    expect(page.host.ofType('selectInterpreter')).toEqual([{ type: 'selectInterpreter' }]);
  });

  it('keeps the earlier nodes under a syntax error and goes to it on request (P1-025)', async () => {
    const page = renderApp();
    await shown(page, IN_FILE);
    const layouts = page.host.ofType('layoutDone').length;
    act(() => {
      postFromHost(graphMessage(broken()));
    });
    expect(banners(page.container)).toEqual(["Syntax error: expected ':'"]);
    expect(drawnNodes(page.container)).toEqual(['py:m.f', 'py:m.g']);
    // Nothing was laid out for the broken document.
    expect(page.host.ofType('layoutDone')).toHaveLength(layouts);
    fireEvent.click(screen.getByRole('button', { name: 'Go to the Error' }));
    expect(page.host.ofType('openDiagnostic')).toEqual([{ type: 'openDiagnostic', index: 0 }]);
    expect(isWebviewToHostMessage(page.host.ofType('openDiagnostic')[0])).toBe(true);
    // The fixed file replaces the graph and the banner goes.
    await shown(page, {
      ...IN_FILE,
      nodes: [...IN_FILE.nodes, { id: 'py:m.h', kind: 'function', label: 'h' }],
    });
    expect(banners(page.container)).toEqual([]);
    expect(drawnNodes(page.container)).toEqual(['py:m.f', 'py:m.g', 'py:m.h']);
  });

  it('shows a syntax error of a first document over an empty canvas', () => {
    const page = renderApp();
    act(() => {
      postFromHost(graphMessage(broken({ range: undefined })));
    });
    expect(banners(page.container)).toEqual(["Syntax error: expected ':'"]);
    // Without a position there is nothing to go to.
    expect(screen.queryByRole('button', { name: 'Go to the Error' })).toBeNull();
  });

  it("offers Select Interpreter… for syntax newer than the engine's Python", async () => {
    const page = renderApp();
    await shown(page, IN_FILE);
    act(() => {
      postFromHost(
        graphMessage(
          broken({
            severity: 'warning',
            code: 'newer-syntax',
            message: 'newer',
            args: { feature: 'type-aliases', requiredVersion: '3.12', runningVersion: '3.10' },
          }),
        ),
      );
    });
    const newer = banner(
      page.container,
      'This file uses type aliases (PEP 695), which needs Python 3.12; the engine runs Python 3.10.',
    );
    fireEvent.click(within(newer).getByRole('button', { name: 'Select Interpreter…' }));
    expect(page.host.ofType('selectInterpreter')).toHaveLength(1);
    expect(drawnNodes(page.container)).toEqual(['py:m.f', 'py:m.g']);
  });

  // ADR 016: a base version that needs a newer Python is a problem of the base, not of the file.
  it('says that the base version needs the newer syntax, and still offers Select Interpreter…', async () => {
    const page = renderApp();
    await shown(page, {
      ...IN_FILE,
      diagnostics: [
        {
          severity: 'error',
          code: 'newer-syntax',
          message: 'The base version uses type aliases (PEP 695).',
          args: { feature: 'type-aliases', requiredVersion: '3.12', runningVersion: '3.10.20' },
          range: {
            file: '/work/m.py',
            start: { line: 0, character: 0 },
            end: { line: 0, character: 4 },
            revision: '3f2c1d9e8b7a6f5e4d3c2b1a0f9e8d7c6b5a4f3e',
          },
        },
      ],
    });
    const base = banner(
      page.container,
      'The base version uses type aliases (PEP 695), which needs Python 3.12; the engine runs Python 3.10.20, so its changes cannot be shown.',
    );
    fireEvent.click(within(base).getByRole('button', { name: 'Select Interpreter…' }));
    expect(page.host.ofType('selectInterpreter')).toHaveLength(1);
    expect(drawnNodes(page.container)).toEqual(['py:m.f', 'py:m.g']);
  });

  it('shows why Git is unavailable, a cut-off graph, and more messages on request', async () => {
    const page = renderApp();
    const diagnostics: Diagnostic[] = [
      {
        severity: 'information',
        code: 'git-unavailable',
        message: 'Git is unavailable.',
        args: { reason: 'gitMissing' },
      },
      {
        severity: 'warning',
        code: 'graph-truncated',
        message: 'cut',
        args: { limit: 3000, edges: 12000 },
      },
      {
        severity: 'warning',
        code: 'file-too-large',
        message: 'big',
        file: '/work/pkg/a.py',
        args: { size: 2_000_000, limit: 1_048_576 },
      },
      {
        severity: 'warning',
        code: 'file-too-large',
        message: 'big',
        file: '/elsewhere/b.py',
        args: { size: 3_000_000, limit: 1_048_576 },
      },
      // A node's diagnostic belongs to the details pane, not to a banner.
      {
        severity: 'information',
        code: 'self-unused',
        message: 'f does not use self.',
        nodeId: 'py:m.f',
        args: { method: 'f' },
      },
    ];
    await shown(page, { ...DOCUMENT, diagnostics, meta: { ...DOCUMENT.meta, truncated: true } });
    // Files other than the shown one are named, relative to the workspace folder (/work).
    expect(banners(page.container)).toEqual([
      'Change detection is unavailable: no Git executable was found.',
      'The graph was cut off at 12000 edges, before it reached 3000 nodes.',
      'pkg/a.py: The file has 2,000,000 bytes, more than the limit of 1,048,576 bytes, and was skipped.',
    ]);
    fireEvent.click(screen.getByRole('button', { name: 'Show 1 more message' }));
    expect(banners(page.container)).toHaveLength(4);
    expect(banners(page.container)[3]).toBe(
      '/elsewhere/b.py: The file has 3,000,000 bytes, more than the limit of 1,048,576 bytes, and was skipped.',
    );
    // The next document starts with the first three messages again.
    await shown(page, { ...IN_FILE, diagnostics: [...diagnostics] });
    expect(banners(page.container)).toHaveLength(3);
    expect(screen.getByRole('button', { name: 'Show 1 more message' })).toBeDefined();
  });

  it('shows the import cycles of a module graph, which belong to no node', async () => {
    const page = renderApp();
    await shown(page, moduleGraphSnapshot('workspace'));
    expect(banners(page.container)).toEqual([
      'Import cycle of 3 modules: ring.a → ring.b → ring.c → ring.a',
      'Import cycle of 2 modules through deferred or type-only imports: shop.audit → shop.orders → shop.audit',
    ]);
  });

  it("shows a node's diagnostic as a banner when the document lacks the node", async () => {
    const page = renderApp();
    const duplicate = (nodeId: string): Diagnostic => ({
      severity: 'warning',
      code: 'duplicate-definition',
      message: 'g is defined twice.',
      nodeId,
      args: { name: 'g', count: 2 },
    });
    await shown(page, {
      ...IN_FILE,
      diagnostics: [duplicate('py:m.g'), duplicate('py:m.gone')],
    });
    expect(banners(page.container)).toEqual(['g is defined more than once in the same scope.']);
  });

  it('says which function the view shows in place of one that is gone (D-M5-1), in English and German', async () => {
    const notice: Diagnostic = {
      severity: 'warning',
      code: 'symbol-replaced',
      message: 'English fallback',
      args: { symbol: 'py:m.helper', shown: 'py:m.b' },
    };
    const page = renderApp();
    await shown(page, { ...IN_FILE, diagnostics: [notice] });
    const text = '"m.helper" was not found; showing "m.b", which is now at its place.';
    expect(banners(page.container)).toEqual([text]);
    expect(banner(page.container, text).classList.contains('banner--warning')).toBe(true);
    l10n.config({ contents: german });
    const germanPage = renderApp();
    await shown(germanPage, { ...IN_FILE, diagnostics: [notice] });
    expect(banners(germanPage.container)).toContain(
      '„m.helper“ wurde nicht gefunden; angezeigt wird „m.b“, das jetzt an seiner Stelle steht.',
    );
  });

  it('never folds the notice behind more messages (D-M5-1)', async () => {
    // A folder with three files above the size limit and Jedi failing: four other banners, which
    // the page folds after the third. The notice comes last, as an older host appended it.
    const tooLarge = (file: string): Diagnostic => ({
      severity: 'warning',
      code: 'file-too-large',
      message: 'big',
      file,
      args: { size: 2_000_000, limit: 1_048_576 },
    });
    const diagnostics: Diagnostic[] = [
      tooLarge('/work/big_a.py'),
      tooLarge('/work/big_b.py'),
      tooLarge('/work/big_c.py'),
      {
        severity: 'warning',
        code: 'jedi-unavailable',
        message: 'Jedi failed.',
        args: { detail: 'ImportError' },
      },
      {
        severity: 'warning',
        code: 'symbol-replaced',
        message: 'English fallback',
        args: { symbol: 'py:m.helper', shown: 'py:m.b' },
      },
    ];
    const notice = '"m.helper" was not found; showing "m.b", which is now at its place.';
    const big = (file: string) =>
      `${file}: The file has 2,000,000 bytes, more than the limit of 1,048,576 bytes, and was skipped.`;
    const page = renderApp({ boot: bootData({ testMode: true }) });
    await shown(page, { ...IN_FILE, diagnostics });
    expect(banners(page.container)).toEqual([
      notice,
      big('big_a.py'),
      big('big_b.py'),
      big('big_c.py'),
    ]);
    // The test hook reports what the page shows, and how many messages the button hides.
    await waitFor(() => {
      expect(page.host.ofType('banners').at(-1)?.banners).toEqual([
        'diagnostic:symbol-replaced',
        'diagnostic:file-too-large',
        'diagnostic:file-too-large',
        'diagnostic:file-too-large',
        'more:1',
      ]);
    });
    fireEvent.click(screen.getByRole('button', { name: 'Show 1 more message' }));
    expect(banners(page.container)).toHaveLength(5);
    expect(banners(page.container)[0]).toBe(notice);
    await waitFor(() => {
      expect(page.host.ofType('banners').at(-1)?.banners).toEqual([
        'diagnostic:symbol-replaced',
        'diagnostic:file-too-large',
        'diagnostic:file-too-large',
        'diagnostic:file-too-large',
        'diagnostic:jedi-unavailable',
      ]);
    });
  });

  it("names a syntax error in another module's file", async () => {
    const page = renderApp();
    const [error] = broken().diagnostics;
    if (error === undefined) {
      throw new Error('broken() has no diagnostic');
    }
    const range = {
      file: '/work/pkg/other.py',
      start: { line: 0, character: 4 },
      end: { line: 0, character: 5 },
    };
    // The view shows /work/m.py: its own syntax error needs no file name.
    await shown(page, { ...IN_FILE, diagnostics: [{ ...error, range }, error] });
    expect(banners(page.container)).toEqual([
      "pkg/other.py: Syntax error: expected ':'",
      "Syntax error: expected ':'",
    ]);
  });

  it('shows the indexing progress while the host is busy', () => {
    const page = renderApp();
    act(() => {
      postFromHost({ type: 'setBusy', busy: true, progress: { done: 120, total: 400 } });
    });
    expect(banners(page.container)).toEqual(['Indexing the workspace: 120 of 400 files']);
    expect(screen.getByText('Analyzing…')).toBeDefined();
    act(() => {
      postFromHost({ type: 'setBusy', busy: false });
    });
    expect(banners(page.container)).toEqual([]);
    expect(screen.queryByText('Analyzing…')).toBeNull();
  });

  it('warns about a graph above hearback.graph.maxNodes (P1-110)', async () => {
    const page = renderApp();
    const nodes = Array.from({ length: 60 }, (_, index) => ({
      id: `py:m.f${String(index)}`,
      kind: 'function' as const,
      label: `f${String(index)}`,
    }));
    const before = page.host.ofType('layoutDone').length;
    act(() => {
      postFromHost({
        ...graphMessage({ ...DOCUMENT, nodes, edges: [], focus: 'py:m.f0' }),
        settings: { maxNodes: 50, defaultHops: 2 },
      });
    });
    await waitFor(() => {
      expect(page.host.ofType('layoutDone').length).toBeGreaterThan(before);
    }, LAYOUT_WAIT);
    expect(banners(page.container)).toEqual([
      'The graph shows 60 nodes, more than hearback.graph.maxNodes (50), because it has too few groups to collapse.',
    ]);
  });

  it("says when the module graph's line budget collapsed packages", () => {
    const size = {
      total: 508,
      shown: 8,
      maxNodes: 300,
      warning: true,
      lines: { drawn: 35, limit: 800, collapsed: 2 },
    };
    const english =
      'Showing {shown} of {total} nodes: packages with many imports are collapsed to draw at most {lines} edges (hearback.graph.maxNodes: {maxNodes}). Expand a package to see its modules.';
    expect(sizeBanner(size, false)?.text).toBe(
      'Showing 8 of 508 nodes: packages with many imports are collapsed to draw at most 800 edges (hearback.graph.maxNodes: 300). Expand a package to see its modules.',
    );
    // Within maxNodes, a graph whose budget collapsed nothing has no warning.
    expect(
      sizeBanner(
        { ...size, shown: 103, total: 103, warning: false, lines: { ...size.lines, collapsed: 0 } },
        false,
      ),
    ).toBeUndefined();
    l10n.config({ contents: german });
    expect(sizeBanner(size, false)?.text).toBe(
      german[english]
        .replace('{shown}', '8')
        .replace('{total}', '508')
        .replace('{lines}', '800')
        .replace('{maxNodes}', '300'),
    );
  });

  it('speaks German', async () => {
    l10n.config({ contents: german });
    const page = renderApp();
    await shown(page);
    act(() => {
      postFromHost({
        type: 'setBanner',
        banner: { kind: 'engineError', retry: 'rerun', selectInterpreter: false },
      });
    });
    const failure = banner(
      page.container,
      german['The Hearback analysis failed. See the Hearback log for details.'],
    );
    expect(within(failure).getByRole('button', { name: german.Retry })).toBeDefined();
  });
  it('shows the result of the language-server comparison until the next document (WP24)', async () => {
    const page = renderApp();
    await shown(page);
    const comparison = {
      outcome: 'compared',
      complete: true,
      confirmed: 4,
      notReported: 1,
      resolved: 1,
      added: 2,
    } as const;
    act(() => {
      postFromHost({ type: 'languageServer', comparison });
    });
    const text =
      'Compared with the language server: 4 confirmed, 1 not reported, 2 reported only by the language server, 1 unresolved calls resolved.';
    // A status, not an alert: the user asked for it.
    expect(banner(page.container, text).getAttribute('role')).toBe('status');
    // The next document is not compared: the banner goes.
    await shown(page);
    expect(banners(page.container)).not.toContain(text);
    expect(
      page.host.types().filter((type) => type !== 'layoutDone' && type !== 'workerReady'),
    ).toEqual(['ready']);
  });

  it('words every outcome of the comparison, in English and German', () => {
    const counts = { complete: true, confirmed: 0, notReported: 0, resolved: 0, added: 0 };
    const incomplete = languageServerBanner({ ...counts, outcome: 'compared', complete: false });
    expect(incomplete.key).toBe('languageServer:compared');
    expect(incomplete.tone).toBe('warning');
    expect(incomplete.text).toContain('The comparison is incomplete');
    expect(languageServerBanner({ ...counts, outcome: 'unavailable' })).toMatchObject({
      key: 'languageServer:unavailable',
      tone: 'warning',
      actions: [],
    });
    expect(languageServerBanner({ ...counts, outcome: 'unavailable' }).text).toContain(
      'such as Pylance or basedpyright',
    );
    expect(languageServerBanner({ ...counts, outcome: 'baseOnly' }).text).toContain(
      'exists only in the base version',
    );
    expect(languageServerBanner({ ...counts, outcome: 'failed' })).toMatchObject({
      tone: 'error',
      text: 'The comparison with the language server failed. See the Hearback log for details.',
    });
    // A re-analysis showed a newer call graph before the answer arrived: nothing was merged.
    expect(languageServerBanner({ ...counts, outcome: 'graphChanged' })).toMatchObject({
      key: 'languageServer:graphChanged',
      tone: 'info',
      actions: [],
    });
    expect(languageServerBanner({ ...counts, outcome: 'graphChanged' }).text).toContain(
      'Compare again',
    );
    l10n.config({ contents: german });
    expect(languageServerBanner({ ...counts, outcome: 'failed' }).text).toBe(
      german['The comparison with the language server failed. See the Hearback log for details.'],
    );
    expect(languageServerBanner({ ...counts, outcome: 'compared', added: 3 }).text).toBe(
      german[
        'Compared with the language server: {confirmed} confirmed, {notReported} not reported, {added} reported only by the language server, {resolved} unresolved calls resolved.'
      ]
        .replace('{confirmed}', '0')
        .replace('{notReported}', '0')
        .replace('{added}', '3')
        .replace('{resolved}', '0'),
    );
  });
});
