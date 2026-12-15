// The export menu in the toolbar (WP25, D14) on the page with the real ELK: it saves through the
// host and copies Mermaid to the clipboard, offers no Mermaid for the state matrix, closes with
// Escape, shows the host's answer, and runs the test action of hearback._test.exportTo.
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import * as l10n from '@vscode/l10n';
import { afterEach, describe, expect, it } from 'vitest';
import german from '../../../l10n/bundle.l10n.de.json';
import { isWebviewToHostMessage } from '../../../src/shared/webviewProtocol';
import { renderLaidOut } from '../app';
import { bootData, graphMessage, postFromHost } from '../fakes';
import { anatomyDocument } from '../graph/fixtures';

afterEach(() => {
  l10n.config({ contents: {} });
});

function toolbar(name = 'Graph toolbar'): HTMLElement {
  return screen.getByRole('group', { name });
}

function openMenu(name = 'Export', bar = toolbar()): HTMLElement {
  fireEvent.click(within(bar).getByRole('button', { name }));
  return screen.getByRole('group', { name });
}

describe('the export menu', () => {
  it('saves the document as JSON and copies the graph as Mermaid', async () => {
    const page = await renderLaidOut(anatomyDocument());
    const menu = openMenu();
    expect(
      within(menu)
        .getAllByRole('button')
        .map((button) => button.textContent),
    ).toEqual([
      'Save as SVG…',
      'Save as PNG…',
      'Save as Mermaid…',
      'Save as JSON…',
      'Copy as Mermaid',
    ]);
    fireEvent.click(within(menu).getByRole('button', { name: 'Save as JSON…' }));
    await waitFor(() => {
      expect(page.host.ofType('exportFile')).toHaveLength(1);
    });
    const [file] = page.host.ofType('exportFile');
    expect(file?.format).toBe('json');
    expect(file?.suggestedName).toBe('get-class-anatomy.json');
    // The menu closed and the keyboard focus is back on its button.
    expect(screen.queryByRole('group', { name: 'Export' })).toBeNull();
    expect(document.activeElement?.textContent).toBe('Export');
    fireEvent.click(within(openMenu()).getByRole('button', { name: 'Copy as Mermaid' }));
    await waitFor(() => {
      expect(page.host.ofType('copyText')).toHaveLength(1);
    });
    expect(page.host.ofType('copyText')[0]?.text.startsWith('classDiagram\n')).toBe(true);
    for (const message of [...page.host.ofType('exportFile'), ...page.host.ofType('copyText')]) {
      expect(isWebviewToHostMessage(message)).toBe(true);
    }
  });

  it('shows the host’s answer as a status', async () => {
    await renderLaidOut(anatomyDocument());
    act(() => {
      postFromHost({ type: 'exportDone', format: 'mermaid', outcome: 'copied' });
    });
    const status = within(toolbar()).getByText('Copied the Mermaid diagram to the clipboard.');
    expect(status.closest('[role="status"]')).not.toBeNull();
  });

  it('drops the status of an export when the next document is shown', async () => {
    await renderLaidOut(anatomyDocument());
    act(() => {
      postFromHost({ type: 'exportDone', format: 'png', outcome: 'saved' });
    });
    expect(within(toolbar()).getByText('Saved the PNG export.')).toBeDefined();
    act(() => {
      postFromHost(graphMessage(anatomyDocument()));
    });
    expect(within(toolbar()).queryByText('Saved the PNG export.')).toBeNull();
    // An answer that comes after the document still shows.
    act(() => {
      postFromHost({ type: 'exportDone', format: 'svg', outcome: 'saved' });
    });
    expect(within(toolbar()).getByText('Saved the SVG export.')).toBeDefined();
  });

  it('offers no Mermaid for the state matrix', async () => {
    await renderLaidOut({ ...anatomyDocument(), view: 'stateMatrix' });
    const menu = openMenu();
    for (const name of ['Save as Mermaid…', 'Copy as Mermaid']) {
      const button = within(menu).getByRole('button', { name });
      expect(button).toHaveProperty('disabled', true);
      expect(button.title).toBe('The state matrix has no Mermaid diagram.');
    }
    expect(within(menu).getByRole('button', { name: 'Save as SVG…' })).toHaveProperty(
      'disabled',
      false,
    );
  });

  it('closes with Escape and returns to its button', async () => {
    await renderLaidOut(anatomyDocument());
    const menu = openMenu();
    const json = within(menu).getByRole('button', { name: 'Save as JSON…' });
    json.focus();
    fireEvent.keyDown(json, { key: 'Escape' });
    expect(screen.queryByRole('group', { name: 'Export' })).toBeNull();
    expect(document.activeElement?.textContent).toBe('Export');
  });

  it('exports through the test action in test mode only', async () => {
    const page = await renderLaidOut(anatomyDocument(), { boot: bootData({ testMode: true }) });
    act(() => {
      postFromHost({ type: 'test', action: { kind: 'export', format: 'json' } });
    });
    await waitFor(() => {
      expect(page.host.ofType('exportFile')).toHaveLength(1);
    });
    const plain = await renderLaidOut(anatomyDocument());
    act(() => {
      postFromHost({ type: 'test', action: { kind: 'export', format: 'json' } });
    });
    expect(plain.host.ofType('exportFile')).toHaveLength(0);
  });

  it('is in German with the German bundle', async () => {
    l10n.config({ contents: german });
    await renderLaidOut(anatomyDocument());
    const menu = openMenu(german.Export, toolbar(german['Graph toolbar']));
    expect(
      within(menu)
        .getAllByRole('button')
        .map((button) => button.textContent),
    ).toEqual([
      german['Save as SVG…'],
      german['Save as PNG…'],
      german['Save as Mermaid…'],
      german['Save as JSON…'],
      german['Copy as Mermaid'],
    ]);
  });
});
