// The vscode side of Git access with a mocked vscode module: how VscodeGitSource classifies what
// vscode.extensions reports (P1-051, GitExtension.enabled false included), when it listens for
// availability changes, and the read-only API it hands out.
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as vscode from 'vscode';
import { VscodeGitSource, watchChangeSettings } from './gitAccess';
import { nullLogger } from '../util/log';

interface FakeExtension {
  isActive: boolean;
  exports: unknown;
  activate: () => Promise<unknown>;
}

interface MockState {
  trusted: boolean;
  gitEnabled: unknown;
  extension: FakeExtension | undefined;
  asked: string[];
  trust: (() => void)[];
  extensions: (() => void)[];
  configuration: ((event: { affectsConfiguration(section: string): boolean }) => void)[];
}

const mock = vi.hoisted((): MockState => ({
  trusted: true,
  gitEnabled: undefined,
  extension: undefined,
  asked: [],
  trust: [],
  extensions: [],
  configuration: [],
}));

vi.mock('vscode', async () => {
  const stub = await vi.importActual<typeof import('../../test/stubs/vscode')>('vscode');
  const listen =
    <T>(listeners: T[]) =>
    (listener: T) => {
      listeners.push(listener);
      return {
        dispose: () => {
          listeners.splice(listeners.indexOf(listener), 1);
        },
      };
    };
  return {
    ...stub,
    workspace: {
      ...stub.workspace,
      get isTrusted() {
        return mock.trusted;
      },
      getConfiguration: (section: string) => ({
        get: (key: string, fallback?: unknown) => {
          mock.asked.push(`${section}.${key}`);
          return section === 'git' && key === 'enabled' && mock.gitEnabled !== undefined
            ? mock.gitEnabled
            : fallback;
        },
      }),
      onDidGrantWorkspaceTrust: listen(mock.trust),
      onDidChangeConfiguration: listen(mock.configuration),
    },
    extensions: {
      getExtension: (id: string) => {
        mock.asked.push(`extension ${id}`);
        return id === 'vscode.git' ? mock.extension : undefined;
      },
      onDidChange: listen(mock.extensions),
    },
  };
});

function gitExtension(enabled: boolean) {
  const enablement = new vscode.EventEmitter<boolean>();
  const api = {
    state: 'initialized',
    onDidChangeState: new vscode.EventEmitter<string>().event,
    repositories: [],
    onDidOpenRepository: new vscode.EventEmitter<unknown>().event,
    onDidCloseRepository: new vscode.EventEmitter<unknown>().event,
    getRepository: vi.fn((_uri: vscode.Uri): null => null),
    toGitUri: vi.fn((uri: vscode.Uri) => uri),
  };
  const exports = {
    enabled,
    onDidChangeEnablement: enablement.event,
    getAPI: vi.fn((_version: number) => api),
  };
  return { exports, enablement, api };
}

function install(exports: unknown, isActive = true): FakeExtension {
  const extension: FakeExtension = {
    isActive,
    exports: isActive ? exports : undefined,
    activate: vi.fn(() => {
      extension.isActive = true;
      extension.exports = exports;
      return Promise.resolve(exports);
    }),
  };
  mock.extension = extension;
  return extension;
}

beforeEach(() => {
  mock.trusted = true;
  mock.gitEnabled = undefined;
  mock.extension = undefined;
  mock.asked = [];
});

afterEach(() => {
  mock.trust.length = 0;
  mock.extensions.length = 0;
  mock.configuration.length = 0;
});

describe('VscodeGitSource.acquire', () => {
  it('reports Restricted Mode without asking for the Git extension', async () => {
    mock.trusted = false;
    install(gitExtension(true).exports);
    await expect(new VscodeGitSource(nullLogger).acquire()).resolves.toEqual({
      kind: 'unavailable',
      reason: 'untrusted',
    });
    expect(mock.asked).not.toContain('extension vscode.git');
  });

  it('reports a disabled Git extension, and one whose activation failed', async () => {
    await expect(new VscodeGitSource(nullLogger).acquire()).resolves.toEqual({
      kind: 'unavailable',
      reason: 'extensionDisabled',
    });
    const extension = install(gitExtension(true).exports, false);
    extension.activate = () => Promise.reject(new Error('activation failed'));
    await expect(new VscodeGitSource(nullLogger).acquire()).resolves.toEqual({
      kind: 'unavailable',
      reason: 'extensionDisabled',
    });
  });

  it('tells git.enabled false from a missing Git when GitExtension.enabled is false', async () => {
    install(gitExtension(false).exports);
    mock.gitEnabled = false;
    await expect(new VscodeGitSource(nullLogger).acquire()).resolves.toEqual({
      kind: 'unavailable',
      reason: 'gitDisabled',
    });
    mock.gitEnabled = true;
    await expect(new VscodeGitSource(nullLogger).acquire()).resolves.toEqual({
      kind: 'unavailable',
      reason: 'gitMissing',
    });
    expect(mock.asked).toContain('git.enabled');
  });

  it('activates the Git extension on first use and hands out API version 1', async () => {
    const { exports, api } = gitExtension(true);
    const extension = install(exports, false);
    const acquisition = await new VscodeGitSource(nullLogger).acquire();
    expect(extension.activate).toHaveBeenCalledTimes(1);
    expect(exports.getAPI).toHaveBeenCalledWith(1);
    if (acquisition.kind !== 'available') {
      throw new Error(`unavailable: ${acquisition.reason}`);
    }
    expect(acquisition.api.state).toBe('initialized');
    expect(acquisition.api.repositoryOf('/repo/a.py')).toBeNull();
    expect(api.getRepository.mock.calls[0]?.[0].fsPath).toBe('/repo/a.py');
  });
});

describe('VscodeGitSource.onDidChangeAvailability', () => {
  it('listens only after the first use, then for trust, extensions, enablement and git.enabled', async () => {
    const { exports, enablement } = gitExtension(false);
    install(exports);
    const source = new VscodeGitSource(nullLogger);
    let fired = 0;
    source.onDidChangeAvailability(() => {
      fired++;
    });
    expect(mock.trust.length + mock.extensions.length + mock.configuration.length).toBe(0);
    await source.acquire();
    await source.acquire();
    for (const listener of [...mock.trust, ...mock.extensions]) {
      listener();
    }
    enablement.fire(true);
    for (const listener of mock.configuration) {
      listener({ affectsConfiguration: (section) => section === 'git.enabled' });
      listener({ affectsConfiguration: (section) => section === 'editor.fontSize' });
    }
    expect(fired).toBe(4);
    source.dispose();
    expect(mock.trust.length + mock.extensions.length + mock.configuration.length).toBe(0);
  });
});

describe('VscodeGitSource.hasGitMarker', () => {
  let directory: string | undefined;

  afterEach(async () => {
    if (directory !== undefined) {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('finds a .git directory above a path without reading it', async () => {
    directory = await realpath(await mkdtemp(path.join(os.tmpdir(), 'hearback-marker-')));
    await mkdir(path.join(directory, 'repo', '.git'), { recursive: true });
    const source = new VscodeGitSource(nullLogger);
    await expect(source.hasGitMarker(path.join(directory, 'repo', 'pkg', 'a.py'))).resolves.toBe(
      true,
    );
  });

  it('tells whether a directory itself holds a .git entry', async () => {
    directory = await realpath(await mkdtemp(path.join(os.tmpdir(), 'hearback-marker-')));
    await mkdir(path.join(directory, 'repo', '.git'), { recursive: true });
    await mkdir(path.join(directory, 'repo', 'pkg'), { recursive: true });
    await writeFile(path.join(directory, 'repo', 'pkg', 'a.py'), '');
    const source = new VscodeGitSource(nullLogger);
    await expect(source.hasGitEntry(path.join(directory, 'repo'))).resolves.toBe(true);
    await expect(source.hasGitEntry(path.join(directory, 'repo', 'pkg'))).resolves.toBe(false);
    await expect(source.hasGitEntry(path.join(directory, 'repo', 'pkg', 'a.py'))).resolves.toBe(
      false,
    );
  });
});

describe('watchChangeSettings', () => {
  it('forwards changes of hearback.diff.* only', () => {
    const target = { configurationChanged: vi.fn() };
    const subscription = watchChangeSettings(target);
    const [listener] = mock.configuration;
    listener?.({ affectsConfiguration: (section) => section === 'hearback.graph.maxNodes' });
    expect(target.configurationChanged).not.toHaveBeenCalled();
    listener?.({ affectsConfiguration: (section) => section === 'hearback.diff.mainBranch' });
    expect(target.configurationChanged).toHaveBeenCalledTimes(1);
    subscription.dispose();
  });
});
