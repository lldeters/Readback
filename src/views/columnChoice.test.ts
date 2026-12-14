import { describe, expect, it } from 'vitest';
import { chooseColumn, type ColumnChoiceInput, type ShownEditor } from './columnChoice';

const FILE = '/ws/retrying_client.py';
const OTHER = '/ws/sample.py';
const fileUri = (file: string) => `file://${file}`;
const gitUri = (file: string) => `git:${file}?{"ref":"abc"}`;

function editor(column: number | undefined, file: string, uri = fileUri(file)): ShownEditor {
  return { column, uri, file };
}

function input(overrides: Partial<ColumnChoiceInput>): ColumnChoiceInput {
  return {
    editors: [],
    groups: [1, 2],
    panelColumn: 2,
    target: { uri: fileUri(FILE), file: FILE },
    platform: 'linux',
    ...overrides,
  };
}

describe('chooseColumn', () => {
  it('opens in the visible editor that shows the file already', () => {
    expect(
      chooseColumn(
        input({ editors: [editor(1, OTHER), editor(3, FILE)], groups: [1, 2, 3], panelColumn: 2 }),
      ),
    ).toBe(3);
  });

  it('prefers the editor of the same document over one of the same file in another form', () => {
    const target = { uri: gitUri(FILE), file: FILE };
    expect(
      chooseColumn(
        input({
          editors: [editor(1, FILE), editor(3, FILE, gitUri(FILE))],
          groups: [1, 2, 3],
          target,
        }),
      ),
    ).toBe(3);
    // The base version opens where the working file is shown.
    expect(chooseColumn(input({ editors: [editor(1, FILE)], groups: [1, 2], target }))).toBe(1);
  });

  it('otherwise takes the first group without the panel', () => {
    expect(chooseColumn(input({ editors: [editor(3, OTHER)], groups: [2, 3, 1] }))).toBe(3);
    expect(chooseColumn(input({ editors: [], groups: [1, 2], panelColumn: 1 }))).toBe(2);
    // An empty group counts too.
    expect(chooseColumn(input({ editors: [], groups: [1, 2], panelColumn: 2 }))).toBe(1);
  });

  it('opens beside the panel when its group is the only one', () => {
    expect(chooseColumn(input({ editors: [], groups: [1], panelColumn: 1 }))).toBe('beside');
    expect(chooseColumn(input({ editors: [], groups: [], panelColumn: undefined }))).toBe('beside');
  });

  it('skips editors without a column and the panel group', () => {
    expect(
      chooseColumn(
        input({
          editors: [editor(undefined, FILE), editor(2, FILE)],
          groups: [2, 1],
          panelColumn: 2,
        }),
      ),
    ).toBe(1);
  });

  it('matches the file like the file system does (pathKey)', () => {
    const target = { uri: 'file:///c%3A/ws/app.py', file: 'C:\\ws\\app.py' };
    const shown = editor(3, 'c:\\WS\\app.py', 'file:///c%3A/WS/app.py');
    expect(
      chooseColumn(input({ editors: [shown], groups: [1, 2, 3], target, platform: 'win32' })),
    ).toBe(3);
    // On Linux the names differ: the first group without the panel.
    expect(
      chooseColumn(
        input({
          editors: [editor(3, '/WS/App.py')],
          groups: [1, 2, 3],
          target: { uri: fileUri('/ws/app.py'), file: '/ws/app.py' },
        }),
      ),
    ).toBe(1);
    expect(
      chooseColumn(
        input({
          editors: [editor(3, '/WS/App.py')],
          groups: [1, 2, 3],
          target: { uri: fileUri('/ws/app.py'), file: '/ws/app.py' },
          platform: 'darwin',
        }),
      ),
    ).toBe(3);
  });
});
