import * as vscode from 'vscode';
import type { GraphDocument } from '../../src/shared/generated/graph';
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
