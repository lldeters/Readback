// Saving and copying the page's exports (WP25, P1-128): the save dialog with the folder and the
// checked name, workspace.fs for the bytes, the clipboard for Mermaid, the exportDone answers,
// one save at a time, and the test export of hearback._test.exportTo.
import * as vscode from 'vscode';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PNG_SIGNATURE } from './exportPolicy';
import { ExportFiles, vscodeExportPorts, type ExportPorts } from './exportFile';

const PNG = new Uint8Array([...PNG_SIGNATURE, 1, 2, 3]);
const FOLDER = vscode.Uri.file('/work/shop');

interface Recorded {
  readonly dialogs: vscode.SaveDialogOptions[];
  readonly writes: [string, number[]][];
  readonly clipboard: string[];
  readonly errors: string[];
}

function fakePorts(
  answer: () => Promise<vscode.Uri | undefined> = () =>
    Promise.resolve(vscode.Uri.file('/work/shop/out.svg')),
  write: () => Promise<void> = () => Promise.resolve(),
  clipboard: () => Promise<void> = () => Promise.resolve(),
): ExportPorts & Recorded {
  const recorded: Recorded = { dialogs: [], writes: [], clipboard: [], errors: [] };
  return {
    ...recorded,
    showSaveDialog: (options) => {
      recorded.dialogs.push(options);
      return answer();
    },
    writeFile: async (uri, content) => {
      await write();
      recorded.writes.push([uri.fsPath, [...content]]);
    },
    writeClipboard: async (text) => {
      await clipboard();
      recorded.clipboard.push(text);
    },
    showError: (message) => {
      recorded.errors.push(message);
    },
  };
}

function fakeLog() {
  return { info: vi.fn<(message: string) => void>(), warn: vi.fn<(message: string) => void>() };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('ExportFiles.save', () => {
  it('asks where with the folder and the checked name, and writes the bytes', async () => {
    const ports = fakePorts();
    const log = fakeLog();
    const files = new ExportFiles(ports, log);
    const done = await files.save('svg', 'Retrying<Client>-class-anatomy', '<svg/>', FOLDER);
    expect(done).toEqual({ type: 'exportDone', format: 'svg', outcome: 'saved' });
    expect(ports.dialogs).toHaveLength(1);
    const [dialog] = ports.dialogs;
    expect(dialog?.defaultUri?.fsPath).toBe('/work/shop/Retrying_Client_-class-anatomy.svg');
    expect(dialog?.filters).toEqual({ 'SVG image': ['svg'] });
    expect(dialog?.saveLabel).toBe('Export');
    expect(dialog?.title).toBe('Export as SVG');
    expect(ports.writes).toEqual([['/work/shop/out.svg', [...new TextEncoder().encode('<svg/>')]]]);
    expect(log.info).toHaveBeenCalledWith(expect.stringContaining('saved SVG (6 bytes)'));
  });

  it('writes a PNG as received, and starts without a folder where there is none', async () => {
    const ports = fakePorts(() => Promise.resolve(vscode.Uri.file('/tmp/graph.png')));
    const done = await new ExportFiles(ports, fakeLog()).save('png', 'graph.png', PNG, undefined);
    expect(done.outcome).toBe('saved');
    expect(ports.dialogs[0]?.defaultUri).toBeUndefined();
    expect(ports.dialogs[0]?.filters).toEqual({ 'PNG image': ['png'] });
    expect(ports.writes).toEqual([['/tmp/graph.png', [...PNG]]]);
  });

  it('answers cancelled when the dialog is closed', async () => {
    const ports = fakePorts(() => Promise.resolve(undefined));
    const done = await new ExportFiles(ports, fakeLog()).save('json', 'g.json', '{}', FOLDER);
    expect(done).toEqual({ type: 'exportDone', format: 'json', outcome: 'cancelled' });
    expect(ports.writes).toEqual([]);
  });

  it('answers failed and tells the user why when the file cannot be written', async () => {
    const ports = fakePorts(undefined, () =>
      Promise.reject(new Error('EACCES: permission denied')),
    );
    const log = fakeLog();
    const done = await new ExportFiles(ports, log).save('mermaid', 'g', 'flowchart LR\n', FOLDER);
    expect(done).toEqual({ type: 'exportDone', format: 'mermaid', outcome: 'failed' });
    expect(ports.errors).toEqual(['Hearback could not save the export: EACCES: permission denied']);
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('EACCES'));
  });

  it('escapes the target path in the notification of a failed write (ADR 017)', async () => {
    // The save dialog starts in the workspace folder, whose names the user does not control: a
    // folder named like a Markdown command link must not become a link in Hearback's notification.
    const ports = fakePorts(undefined, () =>
      Promise.reject(
        new Error("EACCES: permission denied, open '/work/[Fix it](command:y)/g\u202Esvg.svg'"),
      ),
    );
    const done = await new ExportFiles(ports, fakeLog()).save('svg', 'g.svg', '<svg/>', FOLDER);
    expect(done.outcome).toBe('failed');
    expect(ports.errors).toEqual([
      "Hearback could not save the export: EACCES: permission denied, open '/work/[Fix it]\u200B(command:y)/g⟨U+202E⟩svg.svg'",
    ]);
  });

  it('refuses data the policy rejects without a dialog', async () => {
    const ports = fakePorts();
    const log = fakeLog();
    const files = new ExportFiles(ports, log);
    expect(await files.save('png', 'g.png', new TextEncoder().encode('<svg/>'), FOLDER)).toEqual({
      type: 'exportDone',
      format: 'png',
      outcome: 'failed',
    });
    expect((await files.save('svg', 'g.svg', PNG, FOLDER)).outcome).toBe('failed');
    expect(ports.dialogs).toEqual([]);
    expect(log.warn).toHaveBeenCalledWith('Export: refused bytes that are not a PNG image.');
  });

  it('runs one save dialog at a time', async () => {
    let close: (uri: vscode.Uri | undefined) => void = () => undefined;
    const ports = fakePorts(
      () =>
        new Promise((resolve) => {
          close = resolve;
        }),
    );
    const files = new ExportFiles(ports, fakeLog());
    const first = files.save('svg', 'a.svg', '<svg/>', FOLDER);
    const second = await files.save('json', 'a.json', '{}', FOLDER);
    expect(second.outcome).toBe('cancelled');
    close(vscode.Uri.file('/work/a.svg'));
    expect((await first).outcome).toBe('saved');
    expect(ports.dialogs).toHaveLength(1);
    // The next save asks again.
    const third = files.save('json', 'b.json', '{}', FOLDER);
    close(undefined);
    expect((await third).outcome).toBe('cancelled');
  });
});

describe('ExportFiles.copy', () => {
  it('copies Mermaid to the clipboard', async () => {
    const ports = fakePorts();
    const done = await new ExportFiles(ports, fakeLog()).copy('flowchart LR\n');
    expect(done).toEqual({ type: 'exportDone', format: 'mermaid', outcome: 'copied' });
    expect(ports.clipboard).toEqual(['flowchart LR\n']);
  });

  it('answers failed for too much text or a clipboard error', async () => {
    const ports = fakePorts(undefined, undefined, () => Promise.reject(new Error('busy')));
    const files = new ExportFiles(ports, fakeLog());
    expect((await files.copy('x'.repeat(1024 * 1024 + 1))).outcome).toBe('failed');
    expect((await files.copy('flowchart LR\n')).outcome).toBe('failed');
    expect(ports.clipboard).toEqual([]);
  });
});

/** 'pending' while `promise` has not settled once the current task's microtasks have run. */
async function pendingOrSettled(promise: Promise<unknown>): Promise<unknown> {
  return Promise.race([
    promise,
    new Promise((resolve) => {
      setTimeout(resolve, 0, 'pending');
    }),
  ]);
}

describe('ExportFiles.refused', () => {
  it('answers an export the guard refused as failed, writing nothing', () => {
    const ports = fakePorts();
    const files = new ExportFiles(ports, fakeLog());
    expect(files.refused('exportFile', 'svg')).toEqual({
      type: 'exportDone',
      format: 'svg',
      outcome: 'failed',
    });
    expect(files.refused('copyText', 'mermaid')).toEqual({
      type: 'exportDone',
      format: 'mermaid',
      outcome: 'failed',
    });
    expect(ports.dialogs).toEqual([]);
    expect(ports.writes).toEqual([]);
    expect(ports.clipboard).toEqual([]);
  });

  it("ends a test export of the refused file's format at once", async () => {
    const files = new ExportFiles(fakePorts(), fakeLog());
    const result = files.expect('svg', vscode.Uri.file('/tmp/a.svg'), 10_000);
    // A copy or a file of another format is not the export the test waits for.
    files.refused('copyText', 'mermaid');
    files.refused('exportFile', 'json');
    expect(await pendingOrSettled(result)).toBe('pending');
    files.refused('exportFile', 'svg');
    expect(await result).toEqual({ outcome: 'failed', reason: 'an invalid message' });
  });

  it('leaves a test export of a Mermaid file waiting when a copy is refused', async () => {
    const files = new ExportFiles(fakePorts(), fakeLog());
    const result = files.expect('mermaid', vscode.Uri.file('/tmp/a.mmd'), 10_000);
    files.refused('copyText', 'mermaid');
    expect(await pendingOrSettled(result)).toBe('pending');
    files.refused('exportFile', 'mermaid');
    expect(await result).toEqual({ outcome: 'failed', reason: 'an invalid message' });
  });
});

describe('ExportFiles.expect (hearback._test.exportTo)', () => {
  it('writes the next export of the format to the path without a dialog', async () => {
    const ports = fakePorts();
    const files = new ExportFiles(ports, fakeLog());
    const result = files.expect('png', vscode.Uri.file('/tmp/test.png'), 10_000);
    // Another format still goes through the dialog.
    await files.save('svg', 'a.svg', '<svg/>', FOLDER);
    expect(await files.save('png', 'graph.png', PNG, FOLDER)).toEqual({
      type: 'exportDone',
      format: 'png',
      outcome: 'saved',
    });
    expect(await result).toEqual({ outcome: 'saved', bytes: PNG.byteLength });
    expect(ports.dialogs).toHaveLength(1);
    expect(ports.writes.map(([path]) => path)).toEqual(['/work/shop/out.svg', '/tmp/test.png']);
  });

  it('fails when nothing arrives in time, or the data is refused', async () => {
    vi.useFakeTimers();
    const files = new ExportFiles(fakePorts(), fakeLog());
    const late = files.expect('svg', vscode.Uri.file('/tmp/a.svg'), 5000);
    vi.advanceTimersByTime(5000);
    expect(await late).toEqual({ outcome: 'failed', reason: 'no SVG export within 5000 ms' });
    const refused = files.expect('png', vscode.Uri.file('/tmp/a.png'), 5000);
    await files.save('png', 'a.png', new Uint8Array([1, 2, 3]), FOLDER);
    expect(await refused).toEqual({
      outcome: 'failed',
      reason: 'bytes that are not a PNG image',
    });
  });

  it('ends an expectation that another one replaces, or the panel closing', async () => {
    const files = new ExportFiles(fakePorts(), fakeLog());
    const first = files.expect('svg', vscode.Uri.file('/tmp/a.svg'), 10_000);
    const second = files.expect('json', vscode.Uri.file('/tmp/a.json'), 10_000);
    expect((await first).reason).toBe('replaced by another export');
    files.dispose();
    expect((await second).reason).toBe('the panel was closed');
  });

  it('reports a write that failed', async () => {
    const ports = fakePorts(undefined, () => Promise.reject(new Error('ENOSPC')));
    const files = new ExportFiles(ports, fakeLog());
    const result = files.expect('json', vscode.Uri.file('/tmp/a.json'), 10_000);
    expect((await files.save('json', 'a.json', '{}', FOLDER)).outcome).toBe('failed');
    expect(await result).toEqual({ outcome: 'failed', reason: 'the file could not be written' });
  });
});

describe('vscodeExportPorts', () => {
  it('uses the save dialog, workspace.fs and the clipboard (P1-128)', async () => {
    const calls: string[] = [];
    const uri = vscode.Uri.file('/work/out.svg');
    Object.assign(vscode.window, {
      showSaveDialog: () => {
        calls.push('showSaveDialog');
        return Promise.resolve(uri);
      },
      showErrorMessage: (message: string) => {
        calls.push(`showErrorMessage ${message}`);
        return Promise.resolve(undefined);
      },
    });
    Object.assign(vscode.workspace, {
      fs: {
        writeFile: (target: vscode.Uri, content: Uint8Array) => {
          calls.push(`fs.writeFile ${target.fsPath} ${String(content.byteLength)}`);
          return Promise.resolve();
        },
      },
    });
    Object.assign(vscode.env, {
      clipboard: {
        writeText: (text: string) => {
          calls.push(`clipboard ${text}`);
          return Promise.resolve();
        },
      },
    });
    const ports = vscodeExportPorts();
    expect(await ports.showSaveDialog({})).toBe(uri);
    await ports.writeFile(uri, PNG);
    await ports.writeClipboard('flowchart LR');
    ports.showError('no');
    expect(calls).toEqual([
      'showSaveDialog',
      `fs.writeFile /work/out.svg ${String(PNG.byteLength)}`,
      'clipboard flowchart LR',
      'showErrorMessage no',
    ]);
  });
});
