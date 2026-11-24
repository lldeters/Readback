import { describe, expect, it } from 'vitest';
import {
  extensionUnavailableReason,
  findGitMarker,
  pathUnavailableReason,
  type GitExtensionProbe,
} from './gitAvailability';

const available: GitExtensionProbe = {
  trusted: true,
  extension: { enabled: true },
  gitEnabled: true,
};

describe('extensionUnavailableReason', () => {
  it('reports nothing when the Git extension has a model', () => {
    expect(extensionUnavailableReason(available)).toBeUndefined();
  });

  it('reports Restricted Mode first, where the Git extension does not run', () => {
    expect(extensionUnavailableReason({ ...available, trusted: false })).toBe('untrusted');
    expect(
      extensionUnavailableReason({ trusted: false, extension: undefined, gitEnabled: false }),
    ).toBe('untrusted');
  });

  it('reports a disabled or failed Git extension', () => {
    expect(extensionUnavailableReason({ ...available, extension: undefined })).toBe(
      'extensionDisabled',
    );
    expect(extensionUnavailableReason({ ...available, extension: 'failed' })).toBe(
      'extensionDisabled',
    );
  });

  it('tells git.enabled false from a missing Git executable when enabled is false', () => {
    // GitExtension.enabled is false both when git.enabled is off and when no git was found.
    expect(
      extensionUnavailableReason({
        ...available,
        extension: { enabled: false },
        gitEnabled: false,
      }),
    ).toBe('gitDisabled');
    expect(
      extensionUnavailableReason({ ...available, extension: { enabled: false }, gitEnabled: true }),
    ).toBe('gitMissing');
  });
});

describe('pathUnavailableReason', () => {
  it('reports a repository the Git extension did not open when a .git lies above the path', async () => {
    await expect(
      pathUnavailableReason('/home/me/repo/src/a.py', () => Promise.resolve(true)),
    ).resolves.toBe('notOpened');
    await expect(pathUnavailableReason('/tmp/a.py', () => Promise.resolve(false))).resolves.toBe(
      'noRepository',
    );
  });
});

describe('findGitMarker', () => {
  const markers = (...existing: string[]) => {
    const asked: string[] = [];
    const exists = (candidate: string) => {
      asked.push(candidate);
      return Promise.resolve(existing.includes(candidate));
    };
    return { asked, exists };
  };

  it('finds the nearest .git at or above the path and stops there', async () => {
    const { asked, exists } = markers('/home/me/repo/.git', '/home/me/.git');
    await expect(findGitMarker('/home/me/repo/src/pkg/a.py', exists, 'linux')).resolves.toBe(
      '/home/me/repo',
    );
    expect(asked).toEqual([
      '/home/me/repo/src/pkg/a.py/.git',
      '/home/me/repo/src/pkg/.git',
      '/home/me/repo/src/.git',
      '/home/me/repo/.git',
    ]);
  });

  it('walks up to the file system root and finds nothing', async () => {
    const { asked, exists } = markers();
    await expect(findGitMarker('/a/b', exists, 'linux')).resolves.toBeUndefined();
    expect(asked).toEqual(['/a/b/.git', '/a/.git', '/.git']);
  });

  it('uses Windows paths on win32', async () => {
    const { asked, exists } = markers('C:\\work\\.git');
    await expect(findGitMarker('C:\\work\\app\\main.py', exists, 'win32')).resolves.toBe(
      'C:\\work',
    );
    expect(asked.at(-1)).toBe('C:\\work\\.git');
  });
});
