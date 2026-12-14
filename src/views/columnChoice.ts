// Where a node's code opens (WP17, ADR 017): in the editor that shows it already, otherwise in the
// first editor group without the graph panel, otherwise in a new group beside the panel, so that
// the code and the graph stay side by side. vscode-free; src/views/graphPanel.ts passes the
// visible editors and the groups as VS Code reports them.
import { pathKey } from '../shared/pathKey';

/**
 * A visible text editor: its group's column, its document's URI and file system path. C is the
 * column's type: vscode.ViewColumn on the host, number in tests.
 */
export interface ShownEditor<C extends number = number> {
  /** undefined for editors outside the groups, such as an inline diff's embedded editor. */
  readonly column: C | undefined;
  /** Uri.toString() of the document. */
  readonly uri: string;
  /** Uri.fsPath of the document; for a git: URI the file's own path. */
  readonly file: string;
}

/** What to open: the document's URI (a file, or a base version's git: URI) and the file's path. */
export interface OpenTarget {
  readonly uri: string;
  readonly file: string;
}

export interface ColumnChoiceInput<C extends number = number> {
  readonly editors: readonly ShownEditor<C>[];
  /** The columns of the editor groups, in VS Code's order (tabGroups.all). */
  readonly groups: readonly (C | undefined)[];
  /** The panel's column (WebviewPanel.viewColumn); undefined when it is not open. */
  readonly panelColumn: C | undefined;
  readonly target: OpenTarget;
  readonly platform: string;
}

/** A column to open in, or 'beside': a new group next to the active one. */
export type ColumnChoice<C extends number = number> = C | 'beside';

/**
 * The column to open target in:
 * 1. a visible editor that shows the same document (the same URI);
 * 2. a visible editor that shows the same file in another form (the working file for a base
 *    version, or the other way round), compared by pathKey;
 * 3. the first group that does not hold the panel;
 * 4. beside, when the panel's group is the only one.
 */
export function chooseColumn<C extends number>(input: ColumnChoiceInput<C>): ColumnChoice<C> {
  const { editors, groups, panelColumn, target, platform } = input;
  const placed = editors.filter(
    (editor): editor is ShownEditor<C> & { readonly column: C } =>
      editor.column !== undefined && editor.column !== panelColumn,
  );
  const same = placed.find((editor) => editor.uri === target.uri);
  if (same !== undefined) {
    return same.column;
  }
  const key = pathKey(target.file, platform);
  const sameFile = placed.find((editor) => pathKey(editor.file, platform) === key);
  if (sameFile !== undefined) {
    return sameFile.column;
  }
  const other = groups.find(
    (column): column is C => column !== undefined && column !== panelColumn,
  );
  return other ?? 'beside';
}
