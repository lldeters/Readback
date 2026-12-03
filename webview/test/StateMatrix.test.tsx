// The state matrix (WP21, P1-064 to P1-066) on the engine's real output: the cells of
// RetryingClient, headers with their scope, the independent parts of a class, and the marker of
// methods that do not use self.
import { render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { GraphDocument } from '../../src/shared/generated/graph';
import { StateMatrix } from '../src/components/StateMatrix';
import { classAt, withProps } from './anatomy';
import { anatomyCasesDocument, anatomyDocument, id } from './graph/fixtures';

function renderMatrix(document: GraphDocument, classId: string) {
  const { classNode, index } = classAt(document, classId);
  return render(<StateMatrix classNode={classNode} index={index} />);
}

/** The table as text: the column names, then every row's name and cells. */
function tableOf(table: HTMLElement): string[][] {
  return [...table.querySelectorAll('tr')].map((row) =>
    [...row.children].map((cell) => {
      const name = cell.querySelector(
        '.state-matrix__name, [aria-hidden="true"]:not(.change-mark *)',
      );
      return name?.textContent ?? '';
    }),
  );
}

function cases(name: string): string {
  return `py:anatomy_cases.${name}`;
}

describe('StateMatrix', () => {
  // P1-064
  it('shows the accesses of every method and property to every attribute', () => {
    renderMatrix(anatomyDocument(), id('RetryingClient'));
    const table = screen.getByRole('table', { name: 'Attribute accesses of RetryingClient' });
    expect(tableOf(table)).toEqual([
      ['', 'max_retries', '_timeout', '_cache', 'session'],
      ['__init__', '', 'W', 'W', ''],
      ['timeout', '', 'R', '', ''],
      ['get', '', '', 'RW', ''],
      ['_request_with_retry', 'R', '', '', ''],
      ['_send', '', 'R', '', 'R'],
      ['_log_retry', '', '', '', ''],
      ['call_by_name', '', '', '', ''],
    ]);
  });

  it('gives every header its scope and every cell its meaning in words', () => {
    renderMatrix(anatomyDocument(), id('RetryingClient'));
    const table = screen.getByRole('table');
    const columns = within(table).getAllByRole('columnheader');
    expect(columns.map((header) => header.getAttribute('scope'))).toEqual(Array(4).fill('col'));
    const rows = within(table).getAllByRole('rowheader');
    expect(rows.map((header) => header.getAttribute('scope'))).toEqual(Array(7).fill('row'));
    const get = within(table).getByRole('row', { name: /^get/ });
    expect(within(get).getByText('reads and writes').className).toBe('visually-hidden');
    expect(within(get).getByRole('cell', { name: 'reads and writes' })).toBeDefined();
    // The column of an inherited attribute names the class that defines it.
    expect(columns[3]?.textContent).toBe('sessionfrom BaseClient');
  });

  // P1-066
  it('marks a method that does not use self', () => {
    renderMatrix(anatomyDocument(), id('RetryingClient'));
    const header = screen.getByRole('rowheader', { name: /^_log_retry/ });
    expect(header.querySelector('.badge--selfUnused')?.getAttribute('title')).toBe(
      'Does not use self',
    );
    expect(screen.getByRole('rowheader', { name: /^_send/ }).querySelector('.badge')).toBeNull();
  });

  // P1-065
  it('gives no hint when the members form one group', () => {
    renderMatrix(anatomyDocument(), id('RetryingClient'));
    expect(screen.queryByText(/independent parts/)).toBeNull();
  });

  it('says how many independent parts a class consists of', () => {
    renderMatrix(anatomyCasesDocument(), cases('Halves'));
    const note = screen.getByRole('note');
    expect(within(note).getByText('This class consists of 2 independent parts.')).toBeDefined();
    expect(
      within(note)
        .getAllByRole('listitem')
        .map((item) => item.textContent),
    ).toEqual(['push_left, read_left, left', 'push_right, read_right, right']);
  });

  it('explains the reading of the letters', () => {
    renderMatrix(anatomyDocument(), id('RetryingClient'));
    expect(
      screen.getByText(
        'R reads, W writes (changing an attribute in place counts as writing), RW both.',
      ),
    ).toBeDefined();
  });

  it('shows the change status of a cell as symbol and text', () => {
    const document = withProps(anatomyDocument(), id('RetryingClient'), (props) => {
      const matrix = props.matrix as { cells: { change?: string; row: string }[] };
      for (const cell of matrix.cells) {
        if (cell.row === id('RetryingClient._send')) {
          cell.change = 'added';
        }
      }
    });
    renderMatrix(document, id('RetryingClient'));
    const send = screen.getByRole('row', { name: /^_send/ });
    const changed = send.querySelector('.state-matrix__cell.change--added');
    expect(changed?.querySelector('.change-mark')?.textContent).toBe('+added');
  });

  it('says when there is nothing to show', () => {
    const plugin = renderMatrix(anatomyCasesDocument(), 'py:anatomy_bases.Plugin');
    expect(screen.getByText('No state matrix is available for this class.')).toBeDefined();
    plugin.unmount();

    const document = withProps(anatomyDocument(), id('RetryingClient'), (props) => {
      props.matrix = { rows: [id('RetryingClient.get')], columns: [], cells: [] };
    });
    renderMatrix(document, id('RetryingClient'));
    expect(screen.getByText('This class has no attributes.')).toBeDefined();
    expect(screen.queryByRole('table')).toBeNull();
  });

  it('leaves out cells that do not fit the rows and columns', () => {
    const document = withProps(anatomyDocument(), id('RetryingClient'), (props) => {
      (props.matrix as { cells: unknown[] }).cells.push(
        { row: 'py:elsewhere.f', column: id('RetryingClient._timeout'), access: 'R' },
        { row: id('RetryingClient.get'), column: id('RetryingClient._timeout'), access: 'X' },
      );
    });
    renderMatrix(document, id('RetryingClient'));
    const get = screen.getByRole('row', { name: /^get/ });
    expect([...get.querySelectorAll('.state-matrix__cell')].map((cell) => cell.className)).toEqual([
      'state-matrix__cell',
      'state-matrix__cell',
      'state-matrix__cell state-matrix__cell--RW',
      'state-matrix__cell',
    ]);
  });
});
