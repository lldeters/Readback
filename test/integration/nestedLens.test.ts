// The Visualize lenses of nested functions in VS Code (WP18, WP26, P1-089, P1-090): the lens of a
// function nested in a function and of one nested in a method shows that function's own control
// flow, with the panel's view and focused node id in hearback._test.graphPanelState; the lens of
// the function around it shows the outer one's. test/fixtures/workspace/nested.py holds them
// (test/repo/fixtures.test.ts pins its lines); codeLens.test.ts covers the other kinds.
import * as assert from 'node:assert';
import * as vscode from 'vscode';
import { command, fixtureUri, serialNow, shownAfter } from './helpers';

const VISUALIZE_COMMAND = 'hearback.visualize';
const NESTED = 'nested.py';

/** The Visualize lenses of an open workspace file, by line. */
async function visualizeLenses(uri: vscode.Uri): Promise<Map<number, vscode.Command>> {
  await vscode.workspace.openTextDocument(uri);
  const lenses =
    (await command<vscode.CodeLens[] | undefined>('vscode.executeCodeLensProvider', uri)) ?? [];
  const byLine = new Map<number, vscode.Command>();
  for (const lens of lenses) {
    if (lens.command?.command === VISUALIZE_COMMAND) {
      byLine.set(lens.range.start.line, lens.command);
    }
  }
  return byLine;
}

/** The 0-based lines of the file that start with text after their indentation. */
function linesOf(document: vscode.TextDocument, text: string): number[] {
  const lines: number[] = [];
  for (let line = 0; line < document.lineCount; line++) {
    if (document.lineAt(line).text.trimStart().startsWith(text)) {
      lines.push(line);
    }
  }
  return lines;
}

/** The lines of the definition that starts on line: its header and its indented body. */
function spanOf(document: vscode.TextDocument, line: number): { start: number; end: number } {
  const indent = (text: string) => text.length - text.trimStart().length;
  const own = indent(document.lineAt(line).text);
  let end = line;
  for (let next = line + 1; next < document.lineCount; next++) {
    const text = document.lineAt(next).text;
    if (text.trim() === '') {
      continue;
    }
    if (indent(text) <= own) {
      break;
    }
    end = next;
  }
  return { start: line, end };
}

suite('CodeLens: nested functions', function () {
  this.timeout(180_000);

  suiteTeardown(async () => {
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  });

  test('puts a lens on every definition, nested functions included (P1-089)', async () => {
    const uri = fixtureUri(NESTED);
    const document = await vscode.workspace.openTextDocument(uri);
    await vscode.window.showTextDocument(document, { preview: false });
    const lenses = await visualizeLenses(uri);
    const expected = [...linesOf(document, 'def '), ...linesOf(document, 'class ')].sort(
      (a, b) => a - b,
    );
    // outer, outer.weight, Ranking, Ranking.ranked, Ranking.ranked.weight, Ranking.best.
    assert.strictEqual(expected.length, 6);
    assert.deepStrictEqual(
      [...lenses.keys()].sort((a, b) => a - b),
      expected,
    );
  });

  test("a nested function's lens shows its own control flow, in a function and in a method (P1-090)", async () => {
    const uri = fixtureUri(NESTED);
    const document = await vscode.workspace.openTextDocument(uri);
    await vscode.window.showTextDocument(document, { preview: false });
    const [outerLine, rankedLine] = linesOf(document, 'def weight(');
    const [functionLine] = linesOf(document, 'def outer(');
    assert.ok(outerLine !== undefined && rankedLine !== undefined && functionLine !== undefined);
    // The nested functions' flows, then the outer one's, which shows its nested def as a header.
    const inner = spanOf(document, outerLine);
    for (const [line, focus] of [
      [outerLine, 'py:nested.outer.weight'],
      [rankedLine, 'py:nested.Ranking.ranked.weight'],
      [functionLine, 'py:nested.outer'],
    ] as const) {
      const lens = (await visualizeLenses(uri)).get(line);
      assert.ok(lens, `a Visualize lens on line ${String(line)}`);
      const after = await serialNow();
      const args: readonly unknown[] = lens.arguments ?? [];
      await command(lens.command, ...args);
      // A control flow is focused on its entry, whose id is the function's plus '@entry'.
      const entry = `${focus}@entry`;
      const { graph, state } = await shownAfter(
        after,
        (candidate) => candidate.view === 'controlFlow' && candidate.focus === entry,
        `the control flow of ${focus}`,
      );
      assert.strictEqual(state.view, 'controlFlow');
      assert.strictEqual(state.target?.nodeId, entry);
      // The flow is the function's own: every box lies in it.
      const span = spanOf(document, line);
      const starts = graph.document.nodes.flatMap((node) =>
        node.range === undefined ? [] : [node.range.start.line],
      );
      assert.ok(starts.length > 0);
      assert.ok(
        starts.every((start) => start >= span.start && start <= span.end),
        JSON.stringify({ focus, span, starts }),
      );
      if (line === functionLine) {
        // outer's flow has no box inside the body of the function nested in it.
        assert.ok(
          starts.every((start) => start <= inner.start || start > inner.end),
          JSON.stringify({ inner, starts }),
        );
      }
    }
  });
});
