// The method resolution order (WP21, P1-062) on the engine's real output: the fixture's MRO, the
// C3 order of the diamond, an inconsistent MRO (mro-conflict), and bases outside the file.
import { render, screen } from '@testing-library/react';
import * as l10n from '@vscode/l10n';
import { afterEach, describe, expect, it } from 'vitest';
import german from '../../l10n/bundle.l10n.de.json';
import type { GraphDocument } from '../../src/shared/generated/graph';
import { MroPanel } from '../src/components/MroPanel';
import { classAt, withProps } from './anatomy';
import { anatomyCasesDocument, anatomyDocument, id } from './graph/fixtures';

afterEach(() => {
  l10n.config({ contents: {} });
});

function renderMro(document: GraphDocument, classId: string) {
  const { classNode, index } = classAt(document, classId);
  return render(<MroPanel classNode={classNode} index={index} />);
}

/** The entries as "name (note)". */
function entries(): string[] {
  return screen.getAllByRole('listitem').map((item) => {
    const name = item.querySelector('.mro-panel__name')?.textContent ?? '';
    const note = item.querySelector('.mro-panel__note')?.textContent;
    return note === undefined ? name : `${name} (${note})`;
  });
}

function cases(name: string): string {
  return `py:anatomy_cases.${name}`;
}

describe('MroPanel', () => {
  it("lists the fixture's method resolution order", () => {
    renderMro(anatomyDocument(), id('RetryingClient'));
    expect(screen.getByRole('heading', { name: 'Method resolution order' })).toBeDefined();
    expect(entries()).toEqual([
      'RetryingClient (this class)',
      'BaseClient',
      'object (outside the workspace)',
    ]);
    expect(screen.queryByRole('note')).toBeNull();
  });

  it('follows the C3 order of a diamond', () => {
    renderMro(anatomyCasesDocument(), cases('Diamond'));
    expect(entries()).toEqual([
      'Diamond (this class)',
      'Left',
      'Right',
      'Base',
      'object (outside the workspace)',
    ]);
  });

  it('explains an inconsistent order (mro-conflict)', () => {
    renderMro(anatomyCasesDocument(), cases('Broken'));
    expect(entries()).toEqual(['Broken (this class)']);
    expect(screen.getByRole('note').textContent).toBe(
      'The bases of Broken allow no consistent method resolution order. The order above ends where the conflict stops it.',
    );
  });

  it('marks classes of other files and outside the workspace', () => {
    const fetcher = renderMro(anatomyCasesDocument(), cases('Fetcher'));
    expect(entries()).toEqual([
      'Fetcher (this class)',
      'Plugin (defined in another file)',
      'object (outside the workspace)',
    ]);
    fetcher.unmount();
    renderMro(anatomyCasesDocument(), cases('Shape'));
    expect(entries()).toEqual([
      'Shape (this class)',
      'abc.ABC (outside the workspace)',
      'object (outside the workspace)',
    ]);
  });

  it('does not call a class of a cut document outside the workspace', () => {
    const document = anatomyCasesDocument();
    document.meta.truncated = true;
    const fetcher = renderMro(document, cases('Fetcher'));
    expect(entries()).toEqual([
      'Fetcher (this class)',
      'Plugin (defined in another file)',
      'object (outside the workspace)',
    ]);
    fetcher.unmount();
    renderMro(document, cases('Shape'));
    expect(entries()).toEqual([
      'Shape (this class)',
      'abc.ABC (outside the workspace, or left out of the cut-off graph)',
      'object (outside the workspace)',
    ]);
  });

  it('says when the engine gave no order', () => {
    const document = withProps(anatomyDocument(), id('BaseClient'), (props) => {
      props.mro = 'not a list';
    });
    renderMro(document, id('BaseClient'));
    expect(
      screen.getByText('No method resolution order is available for this class.'),
    ).toBeDefined();
  });

  it('speaks German', () => {
    l10n.config({ contents: german });
    renderMro(anatomyCasesDocument(), cases('Broken'));
    expect(screen.getByRole('heading').textContent).toBe(german['Method resolution order']);
    expect(screen.getByRole('note').textContent).toContain(
      german['The order above ends where the conflict stops it.'],
    );
  });
});
