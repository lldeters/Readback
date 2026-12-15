import { Ajv2020 } from 'ajv/dist/2020';
import * as assert from 'node:assert';
import path from 'node:path';
import * as vscode from 'vscode';
import graphSchema from '../../shared/graph-schema.json';
import type { GraphDocument } from '../../src/shared/generated/graph';
import { pathKey } from '../../src/shared/pathKey';
import type {
  GraphPanelState,
  LayoutReport,
  SetGraphMessage,
} from '../../src/shared/webviewProtocol';
import type { GraphControllerState } from '../../src/views/graphController';

export const EXTENSION_ID = 'lldeters.hearback';

export function extension(): vscode.Extension<unknown> {
  const found = vscode.extensions.getExtension(EXTENSION_ID);
  if (!found) {
    throw new Error(`${EXTENSION_ID} is not installed in the test instance`);
  }
  return found;
}

export function packageVersion(): string {
  return String((extension().packageJSON as { version: unknown }).version);
}

export async function command<T>(id: string, ...args: unknown[]): Promise<T> {
  return vscode.commands.executeCommand<T>(id, ...args);
}

/** Polls until `probe` returns a value, or fails after `timeoutMs`. */
export async function waitFor<T>(
  probe: () => Promise<T | undefined>,
  timeoutMs: number,
  description: string,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await probe();
      if (value !== undefined) {
        return value;
      }
    } catch (error) {
      last = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  const reason = last instanceof Error ? `: ${last.message}` : '';
  throw new Error(`Timed out waiting for ${description}${reason}`);
}

/**
 * A file path's key, compared the way the product and the platform's file system compare names
 * (src/shared/pathKey.ts): on Windows regardless of case, separator and the drive letter's case
 * (VS Code's Uri.fsPath spells 'c:', a temporary folder of the fixtures 'C:'), on macOS also
 * regardless of Unicode normalization. For comparing only.
 */
export function pathKeyOf(file: string): string {
  return pathKey(file, process.platform);
}

/** Whether two paths name the same file (pathKeyOf). */
export function samePath(first: string, second: string): boolean {
  return pathKeyOf(first) === pathKeyOf(second);
}

/** Whether file is folder or lies below it, compared by pathKeyOf. */
export function isInside(folder: string, file: string): boolean {
  const relative = path.relative(pathKeyOf(folder), pathKeyOf(file));
  return (
    relative === '' ||
    (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
  );
}

/** What the page reported and what the host shows (hearback._test.graphPanelState). */
export type PanelState = GraphPanelState & GraphControllerState;

/** The state of the graph panel (hearback._test.graphPanelState). */
export async function graphPanelState(): Promise<PanelState> {
  return command<PanelState>('hearback._test.graphPanelState');
}

/** The last setGraph message the host sent to the page (hearback._test.lastGraph). */
export async function lastGraph(): Promise<SetGraphMessage> {
  return command<SetGraphMessage>('hearback._test.lastGraph');
}

/** The panel's state once the page has laid out the document that a test showed. */
export type ShownState = PanelState & { readonly shownLayout: LayoutReport };

/**
 * Shows a document (hearback._test.showDocument, which reveals a hidden panel) and waits for the
 * page's first layout of it, matched by the serial the hook returns. Layouts of earlier documents
 * that a page finishes late, such as those of a page that was reloaded (React's StrictMode
 * announces a development build's page twice, and the host answers both with its document), and
 * further layouts of this document, do not count.
 */
export async function showGraph(document: GraphDocument): Promise<ShownState> {
  const serial = await command<number>('hearback._test.showDocument', document);
  let last: PanelState | undefined;
  try {
    return await waitFor(
      async () => {
        last = await graphPanelState();
        const shown = last.shownLayout;
        return shown?.serial === serial ? { ...last, shownLayout: shown } : undefined;
      },
      30_000,
      `the page's layout of document ${String(serial)}`,
    );
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`${reason}; the panel's last state: ${JSON.stringify(last)}`, {
      cause: error,
    });
  }
}

/** Minimal shapes of the hidden test commands' JSON results. */
export interface Attempt {
  readonly source: string;
  readonly command?: string;
  readonly outcome: { readonly kind: string; readonly reason?: string };
}

export interface Resolution {
  readonly trusted: boolean;
  readonly blockedBySetting: boolean;
  readonly attempts: readonly Attempt[];
  readonly interpreter?: {
    readonly candidate: { readonly source: string; readonly command: string };
    readonly probe: { readonly executable: string; readonly version: readonly number[] };
  };
}

export interface Status {
  readonly state: string;
  readonly trusted: boolean;
  readonly pid?: number;
  readonly pingMs?: number;
  readonly recentCrashes?: number;
  readonly storageDirectory?: string;
  readonly failure?: { readonly kind: string };
  readonly engine?: Record<string, unknown> & {
    readonly engineVersion: string;
    readonly protocolVersion: number;
    readonly sandboxed: boolean;
    readonly vendored: readonly { readonly name: string; readonly version: string }[];
  };
}

const validateDocument = new Ajv2020({
  allErrors: true,
  allowUnionTypes: true,
  strict: false,
}).compile(graphSchema);

/**
 * A file of the integration workspace, by default its copy of the engine's fixture
 * (test/repo/fixtures.test.ts keeps it identical).
 */
export function fixtureUri(name = 'retrying_client.py'): vscode.Uri {
  const folder = vscode.workspace.workspaceFolders?.[0];
  assert.ok(folder, 'the integration tests open a workspace folder');
  return vscode.Uri.joinPath(folder.uri, name);
}

/** A document the host sent and the page laid out, with the panel's state at that moment. */
export interface Shown {
  readonly graph: SetGraphMessage & { readonly document: GraphDocument };
  readonly state: PanelState;
}

/**
 * Waits until the host sent a document newer than `after` that satisfies `check` and the page has
 * laid it out (its serial in shownLayout), and asserts that it is schema-valid and that the page
 * reported no problem.
 */
export async function shownAfter(
  after: number,
  check: (document: GraphDocument) => boolean,
  description: string,
): Promise<Shown> {
  let last: { graph: SetGraphMessage; state: PanelState } | undefined;
  try {
    const shown = await waitFor(
      async () => {
        const graph = await lastGraph();
        const state = await graphPanelState();
        last = { graph, state };
        const { document, serial } = graph;
        return document !== null &&
          (serial ?? 0) > after &&
          check(document) &&
          state.shownLayout?.serial === serial
          ? { graph: { ...graph, document }, state }
          : undefined;
      },
      120_000,
      description,
    );
    assert.ok(
      validateDocument(shown.graph.document),
      JSON.stringify(validateDocument.errors?.slice(0, 5)),
    );
    assert.deepStrictEqual(shown.state.cspViolations, []);
    assert.deepStrictEqual(shown.state.errors, []);
    return shown;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    const summary = last && {
      serial: last.graph.serial,
      view: last.graph.document?.view,
      focus: last.graph.document?.focus,
      diagnostics: last.graph.document?.diagnostics.map((diagnostic) => diagnostic.code),
      state: { ...last.state, viewState: undefined },
    };
    throw new Error(`${reason}; last: ${JSON.stringify(summary)}`, { cause: error });
  }
}

/** The serial of the last document the host sent (0 before the first). */
export async function serialNow(): Promise<number> {
  return (await lastGraph()).serial ?? 0;
}

/** Opens a workspace file (the fixture by default) in the first group with the cursor at a position. */
export async function cursorAt(
  line: number,
  character: number,
  name = 'retrying_client.py',
): Promise<vscode.TextEditor> {
  const editor = await vscode.window.showTextDocument(fixtureUri(name), {
    viewColumn: vscode.ViewColumn.One,
    preview: false,
  });
  const position = new vscode.Position(line, character);
  editor.selection = new vscode.Selection(position, position);
  return editor;
}
