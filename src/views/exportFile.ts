// Saving and copying the page's exports in the host (WP25, D13, P1-128, ADR 019): exportFile asks
// for a place with the save dialog (default <workspace folder>/<suggested name>) and writes the
// checked bytes with workspace.fs, so that remote workspaces work; copyText ("Copy as Mermaid",
// D14) writes the clipboard. Either way the page gets exportDone. The VS Code calls sit behind
// ExportPorts, so that Vitest can stand in for them; vscodeExportPorts() gives the real ones. One
// save runs at a time, since a second save dialog while one is open answers as cancelled anyway.
// A test (hearback._test.exportTo) can direct the next export of a format to a file without a
// dialog.
import * as vscode from 'vscode';
import { notificationText } from '../shared/text';
import type { ExportDoneMessage, ExportFormat } from '../shared/webviewProtocol';
import { errorMessage, type Logger } from '../util/log';
import {
  EXPORT_EXTENSIONS,
  checkCopyText,
  checkExport,
  exportFileName,
  isExportFormat,
  type ExportRejection,
} from './exportPolicy';

/** The VS Code calls an export needs. */
export interface ExportPorts {
  showSaveDialog(options: vscode.SaveDialogOptions): Thenable<vscode.Uri | undefined>;
  writeFile(uri: vscode.Uri, content: Uint8Array): Thenable<void>;
  writeClipboard(text: string): Thenable<void>;
  /** A notification the user's own export triggered: the file could not be written. */
  showError(message: string): void;
}

/** The real calls: the save dialog, workspace.fs (P1-128) and the clipboard. */
export function vscodeExportPorts(): ExportPorts {
  return {
    showSaveDialog: (options) => vscode.window.showSaveDialog(options),
    writeFile: (uri, content) => vscode.workspace.fs.writeFile(uri, content),
    writeClipboard: (text) => vscode.env.clipboard.writeText(text),
    showError: (message) => {
      void vscode.window.showErrorMessage(message);
    },
  };
}

/** The names of the formats in the save dialog's filter. */
function filterName(format: ExportFormat): string {
  switch (format) {
    case 'svg':
      return vscode.l10n.t('SVG image');
    case 'png':
      return vscode.l10n.t('PNG image');
    case 'mermaid':
      return vscode.l10n.t('Mermaid diagram');
    case 'json':
      return vscode.l10n.t('JSON document');
  }
}

const FORMAT_NAMES: Readonly<Record<ExportFormat, string>> = {
  svg: 'SVG',
  png: 'PNG',
  mermaid: 'Mermaid',
  json: 'JSON',
};

const REJECTIONS: Readonly<Record<ExportRejection, string>> = {
  unknownFormat: 'an unknown format',
  wrongData: 'data of the wrong type',
  tooLarge: 'data above the limit',
  notPng: 'bytes that are not a PNG image',
};

/** What a test export (hearback._test.exportTo) ended with. */
export interface ExportResult {
  readonly outcome: ExportDoneMessage['outcome'];
  /** The bytes written, when saved. */
  readonly bytes?: number;
  /** Why it failed, for the test's message. */
  readonly reason?: string;
}

interface Expected {
  readonly format: ExportFormat;
  readonly uri: vscode.Uri;
  readonly resolve: (result: ExportResult) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

/** Saves the page's exports and copies its Mermaid text; one per panel. */
export class ExportFiles {
  private saving = false;
  private expected: Expected | undefined;

  constructor(
    private readonly ports: ExportPorts,
    private readonly log: Pick<Logger, 'info' | 'warn'>,
  ) {}

  /**
   * Saves an exportFile message's data: checks it, asks where with the save dialog, which starts
   * in `folder` (the shown target's workspace folder) with the checked file name, and writes it.
   * Answers with the exportDone message for the page.
   */
  async save(
    format: unknown,
    suggestedName: string,
    data: unknown,
    folder: vscode.Uri | undefined,
  ): Promise<ExportDoneMessage> {
    const checked = checkExport(format, data);
    const doneFormat: ExportFormat = isExportFormat(format) ? format : 'json';
    if (!checked.ok) {
      this.log.warn(`Export: refused ${REJECTIONS[checked.reason]}.`);
      if (this.expected?.format === doneFormat) {
        this.settle({ outcome: 'failed', reason: REJECTIONS[checked.reason] });
      }
      return { type: 'exportDone', format: doneFormat, outcome: 'failed' };
    }
    const expected = this.expected;
    if (expected?.format === checked.format) {
      this.expected = undefined;
      clearTimeout(expected.timer);
      const outcome = await this.write(expected.uri, checked.bytes, checked.format);
      expected.resolve(
        outcome === 'saved'
          ? { outcome, bytes: checked.bytes.byteLength }
          : { outcome, reason: 'the file could not be written' },
      );
      return { type: 'exportDone', format: checked.format, outcome };
    }
    if (this.saving) {
      this.log.info('Export: another export is waiting for its save dialog; this one is dropped.');
      return { type: 'exportDone', format: checked.format, outcome: 'cancelled' };
    }
    this.saving = true;
    try {
      const fileName = exportFileName(suggestedName, checked.format);
      const uri = await this.ports.showSaveDialog({
        ...(folder === undefined ? {} : { defaultUri: vscode.Uri.joinPath(folder, fileName) }),
        filters: { [filterName(checked.format)]: [EXPORT_EXTENSIONS[checked.format]] },
        saveLabel: vscode.l10n.t('Export'),
        title: vscode.l10n.t('Export as {format}', { format: FORMAT_NAMES[checked.format] }),
      });
      if (uri === undefined) {
        return { type: 'exportDone', format: checked.format, outcome: 'cancelled' };
      }
      return {
        type: 'exportDone',
        format: checked.format,
        outcome: await this.write(uri, checked.bytes, checked.format),
      };
    } catch (error) {
      this.log.warn(`Export: the save dialog failed: ${errorMessage(error)}`);
      return { type: 'exportDone', format: checked.format, outcome: 'failed' };
    } finally {
      this.saving = false;
    }
  }

  private async write(
    uri: vscode.Uri,
    bytes: Uint8Array,
    format: ExportFormat,
  ): Promise<'saved' | 'failed'> {
    try {
      await this.ports.writeFile(uri, bytes);
      const size = String(bytes.byteLength);
      this.log.info(`Export: saved ${FORMAT_NAMES[format]} (${size} bytes) to ${uri.toString()}.`);
      return 'saved';
    } catch (error) {
      const reason = errorMessage(error);
      this.log.warn(`Export: could not write ${uri.toString()}: ${reason}`);
      // The reason names the target, which the save dialog puts in the workspace folder by
      // default: escaped like every notification with a name from the workspace (ADR 017).
      this.ports.showError(
        notificationText(vscode.l10n.t('Hearback could not save the export: {reason}', { reason })),
      );
      return 'failed';
    }
  }

  /** Copies the text of "Copy as Mermaid" to the clipboard. */
  async copy(text: unknown): Promise<ExportDoneMessage> {
    const checked = checkCopyText(text);
    if (!checked.ok) {
      this.log.warn(`Export: refused to copy ${REJECTIONS[checked.reason]}.`);
      return { type: 'exportDone', format: 'mermaid', outcome: 'failed' };
    }
    try {
      await this.ports.writeClipboard(checked.text);
      return { type: 'exportDone', format: 'mermaid', outcome: 'copied' };
    } catch (error) {
      this.log.warn(`Export: could not write the clipboard: ${errorMessage(error)}`);
      return { type: 'exportDone', format: 'mermaid', outcome: 'failed' };
    }
  }

  /**
   * Answers an exportFile or copyText message that the protocol's guard refused (a page that
   * skipped its own checks): nothing is written, the page gets a failed exportDone for the format
   * at once, and a test export that waits for a file of that format fails with it. The guard's
   * warning is in the log already.
   */
  refused(type: 'exportFile' | 'copyText', format: ExportFormat): ExportDoneMessage {
    if (type === 'exportFile' && this.expected?.format === format) {
      this.settle({ outcome: 'failed', reason: 'an invalid message' });
    }
    return { type: 'exportDone', format, outcome: 'failed' };
  }

  /**
   * Test mode (hearback._test.exportTo): the next export of the format is written to `uri`
   * without a save dialog. Resolves with its outcome, or as failed after `timeoutMs` without one;
   * a new expectation ends the one before it as failed.
   */
  expect(format: ExportFormat, uri: vscode.Uri, timeoutMs: number): Promise<ExportResult> {
    this.settle({ outcome: 'failed', reason: 'replaced by another export' });
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.settle({
          outcome: 'failed',
          reason: `no ${FORMAT_NAMES[format]} export within ${String(timeoutMs)} ms`,
        });
      }, timeoutMs);
      this.expected = { format, uri, resolve, timer };
    });
  }

  /**
   * Ends the test's expectation, if there is one, as failed: the panel closed, or no page was there
   * to export.
   */
  abandon(reason: string): void {
    this.settle({ outcome: 'failed', reason });
  }

  /** Ends the test's expectation, if there is one. */
  private settle(result: ExportResult): void {
    const expected = this.expected;
    if (expected === undefined) {
      return;
    }
    this.expected = undefined;
    clearTimeout(expected.timer);
    expected.resolve(result);
  }

  dispose(): void {
    this.abandon('the panel was closed');
  }
}
