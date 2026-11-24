import { describe, expect, it } from 'vitest';
import type { FileBase } from '../../shared/generated/engineProtocol';
import {
  EXCLUDED_DIRECTORIES,
  EXCLUDED_UNLESS_PACKAGE,
  MAX_BASE_BYTES,
  MAX_FILES_PER_ROOT,
  capBases,
  isAnalyzedFile,
  overlaysFor,
  pathKey,
  selectPythonFiles,
  workspaceFiles,
} from './fileSet';

const root = '/ws';

describe('isAnalyzedFile', () => {
  it('keeps the Python files of the folder', () => {
    expect(isAnalyzedFile(root, '/ws/app.py', 'linux')).toBe(true);
    expect(isAnalyzedFile(root, '/ws/shop/orders/service.py', 'linux')).toBe(true);
    // Hidden files themselves are kept; only hidden directories are skipped.
    expect(isAnalyzedFile(root, '/ws/.config.py', 'linux')).toBe(true);
  });

  it('skips environments, dependencies, caches and hidden directories at any depth', () => {
    for (const directory of EXCLUDED_DIRECTORIES) {
      expect(isAnalyzedFile(root, `/ws/${directory}/lib/mod.py`, 'linux'), directory).toBe(false);
      expect(isAnalyzedFile(root, `/ws/src/${directory}/mod.py`, 'linux'), directory).toBe(false);
    }
    expect(isAnalyzedFile(root, '/ws/.git/hooks/x.py', 'linux')).toBe(false);
    expect(isAnalyzedFile(root, '/ws/pkg/.mypy_cache/x.py', 'linux')).toBe(false);
    expect(isAnalyzedFile(root, '/ws/lib/python3.12/site-packages/x.py', 'linux')).toBe(false);
    // Only whole directory names count.
    expect(isAnalyzedFile(root, '/ws/builder/x.py', 'linux')).toBe(true);
    expect(isAnalyzedFile(root, '/ws/environment/x.py', 'linux')).toBe(true);
  });

  it('skips build, dist, env and venv directories that are no package', () => {
    const packages = new Set(['/ws/src/build', '/ws/config/env']);
    for (const directory of EXCLUDED_UNLESS_PACKAGE) {
      expect(isAnalyzedFile(root, `/ws/${directory}/lib/mod.py`, 'linux', packages)).toBe(false);
      expect(isAnalyzedFile(root, `/ws/src/${directory}/mod.py`, 'linux', new Set())).toBe(false);
      // Without knowing the packages, as for the files Git tracks, the names skip nothing.
      expect(isAnalyzedFile(root, `/ws/${directory}/mod.py`, 'linux')).toBe(true);
    }
    expect(isAnalyzedFile(root, '/ws/src/build/util.py', 'linux', packages)).toBe(true);
    expect(isAnalyzedFile(root, '/ws/config/env/prod.py', 'linux', packages)).toBe(true);
    // A package below a skipped directory stays skipped.
    expect(
      isAnalyzedFile(root, '/ws/build/lib/pkg/mod.py', 'linux', new Set(['/ws/build/lib/pkg'])),
    ).toBe(false);
    expect(
      isAnalyzedFile(
        'C:\\ws',
        'C:\\ws\\Src\\Build\\x.py',
        'win32',
        new Set(['c:\\ws\\src\\build']),
      ),
    ).toBe(true);
  });

  it('skips other files and files outside the folder', () => {
    expect(isAnalyzedFile(root, '/ws/stub.pyi', 'linux')).toBe(false);
    expect(isAnalyzedFile(root, '/ws/notebook.ipynb', 'linux')).toBe(false);
    expect(isAnalyzedFile(root, '/other/app.py', 'linux')).toBe(false);
    expect(isAnalyzedFile(root, '/ws', 'linux')).toBe(false);
  });

  it('compares names case-insensitively on Windows and macOS only', () => {
    expect(isAnalyzedFile('C:\\ws', 'C:\\ws\\Build\\x.PY', 'win32', new Set())).toBe(false);
    expect(isAnalyzedFile('C:\\ws', 'C:\\ws\\src\\x.PY', 'win32')).toBe(true);
    expect(isAnalyzedFile('C:\\ws', 'D:\\ws\\src\\x.py', 'win32')).toBe(false);
    expect(isAnalyzedFile(root, '/ws/Node_Modules/x.py', 'darwin')).toBe(false);
    expect(isAnalyzedFile(root, '/ws/Build/x.py', 'linux', new Set())).toBe(true);
    expect(isAnalyzedFile(root, '/ws/x.PY', 'linux')).toBe(false);
  });
});

describe('selectPythonFiles', () => {
  it('filters, deduplicates and sorts', () => {
    const set = selectPythonFiles(
      root,
      ['/ws/b.py', '/ws/.venv/lib/x.py', '/ws/a/z.py', '/ws/b.py', '/ws/readme.md'],
      { platform: 'linux' },
    );
    expect(set).toEqual({ root, files: ['/ws/a/z.py', '/ws/b.py'], total: 2, capped: false });
  });

  it('caps a folder at 5,000 files and says so', () => {
    const many = Array.from(
      { length: MAX_FILES_PER_ROOT + 7 },
      (_, index) => `/ws/pkg/m${String(index).padStart(5, '0')}.py`,
    );
    const set = selectPythonFiles(root, many, { platform: 'linux' });
    expect(set.files).toHaveLength(MAX_FILES_PER_ROOT);
    expect(set).toMatchObject({ total: MAX_FILES_PER_ROOT + 7, capped: true });
    expect(set.files[0]).toBe('/ws/pkg/m00000.py');
    expect(selectPythonFiles(root, many.slice(0, 3), { platform: 'linux', cap: 2 })).toMatchObject({
      files: ['/ws/pkg/m00000.py', '/ws/pkg/m00001.py'],
      capped: true,
    });
  });

  it('keeps the packages named like build output or an environment', () => {
    const set = selectPythonFiles(
      root,
      [
        // pypa/build keeps its package in src/build/.
        '/ws/src/build/__init__.py',
        '/ws/src/build/env.py',
        // setuptools' output, a virtual environment, a conda prefix and a dist folder.
        '/ws/build/lib/build/__init__.py',
        '/ws/venv/lib/python3.12/site-packages/pkg/x.py',
        '/ws/venv/bin/activate_this.py',
        '/ws/env/lib/python3.12/os.py',
        '/ws/dist/x.py',
        // A package called env, deeper down.
        '/ws/config/env/__init__.py',
        '/ws/config/env/prod.py',
      ],
      { platform: 'linux' },
    );
    expect(set.files).toEqual([
      '/ws/config/env/__init__.py',
      '/ws/config/env/prod.py',
      '/ws/src/build/__init__.py',
      '/ws/src/build/env.py',
    ]);
  });

  it('marks a set as capped when the search stopped at its own limit', () => {
    expect(
      selectPythonFiles(root, ['/ws/a.py'], { platform: 'linux', searchLimited: true }),
    ).toEqual({ root, files: ['/ws/a.py'], total: 1, capped: true, searchLimited: true });
  });

  it('treats paths that differ in case as one file on Windows', () => {
    const set = selectPythonFiles('C:\\ws', ['C:\\ws\\a.py', 'c:\\WS\\A.py'], {
      platform: 'win32',
    });
    expect(set.files).toEqual(['C:\\ws\\a.py']);
  });
});

describe('payload limits', () => {
  it('sends overlays for dirty documents among the files, within the budget', () => {
    const files = ['/ws/a.py', '/ws/b.py', '/ws/c.py'];
    const dirty = [
      { file: '/ws/a.py', text: 'x = 1\n' },
      { file: '/ws/c.py', text: 'é'.repeat(6) },
      { file: '/elsewhere/d.py', text: 'not in files' },
    ];
    expect(overlaysFor(files, dirty, { platform: 'linux' })).toEqual({
      overlays: [
        { file: '/ws/a.py', text: 'x = 1\n' },
        { file: '/ws/c.py', text: 'éééééé' },
      ],
      omitted: [],
    });
    // 'é' takes two bytes in UTF-8: twelve bytes do not fit into the six left.
    expect(overlaysFor(files, dirty, { platform: 'linux', budget: 12 })).toEqual({
      overlays: [{ file: '/ws/a.py', text: 'x = 1\n' }],
      omitted: ['/ws/c.py'],
    });
    expect(
      overlaysFor(['C:\\ws\\a.py'], [{ file: 'c:\\ws\\A.py', text: 'y' }], { platform: 'win32' }),
    ).toEqual({ overlays: [{ file: 'C:\\ws\\a.py', text: 'y' }], omitted: [] });
  });

  it('caps bases at 16 MB in total and lists the rest as omitted', () => {
    const base = (file: string, text: string | null): FileBase => ({
      file,
      base: { revision: 'abc', text },
    });
    const big = 'x'.repeat(MAX_BASE_BYTES - 10);
    const bases = [
      base('/ws/big.py', big),
      base('/ws/too-much.py', 'y'.repeat(20)),
      base('/ws/added.py', null),
      base('/ws/small.py', 'z'.repeat(10)),
    ];
    expect(capBases(bases)).toEqual({
      bases: [bases[0], bases[2], bases[3]],
      omitted: ['/ws/too-much.py'],
    });
    expect(capBases(bases, { maxItems: 1 })).toEqual({
      bases: [bases[0]],
      omitted: ['/ws/too-much.py'],
    });
  });

  it('builds WorkspaceFiles with or without a comparison', () => {
    const fileSet = selectPythonFiles(root, ['/ws/a.py', '/ws/b.py'], { platform: 'linux' });
    expect(workspaceFiles(fileSet, [], undefined, 'linux')).toEqual({
      workspace: { root, files: ['/ws/a.py', '/ws/b.py'] },
      omittedOverlays: [],
    });
    const huge = 'q'.repeat(MAX_BASE_BYTES + 1);
    const result = workspaceFiles(
      fileSet,
      [{ file: '/ws/a.py', text: 'new' }],
      {
        baseRevision: 'abc123',
        bases: [
          { file: '/ws/a.py', base: { revision: 'abc123', text: 'old' } },
          { file: '/ws/b.py', base: { revision: 'abc123', text: huge } },
        ],
      },
      'linux',
    );
    expect(result.workspace).toEqual({
      root,
      files: ['/ws/a.py', '/ws/b.py'],
      overlays: [{ file: '/ws/a.py', text: 'new' }],
      baseRevision: 'abc123',
      bases: [{ file: '/ws/a.py', base: { revision: 'abc123', text: 'old' } }],
      omittedBases: ['/ws/b.py'],
    });
    // A comparison without changed files still compares (every file unchanged).
    expect(
      workspaceFiles(fileSet, [], { baseRevision: 'abc123', bases: [] }, 'linux').workspace,
    ).toEqual({ root, files: ['/ws/a.py', '/ws/b.py'], baseRevision: 'abc123' });
  });

  it('keeps the bases the change tracker could not read as omitted, before the capped ones', () => {
    const fileSet = selectPythonFiles(root, ['/ws/a.py', '/ws/b.py'], { platform: 'linux' });
    const huge = 'q'.repeat(MAX_BASE_BYTES + 1);
    const { workspace } = workspaceFiles(
      fileSet,
      [],
      {
        baseRevision: 'abc123',
        bases: [{ file: '/ws/b.py', base: { revision: 'abc123', text: huge } }],
        omittedBases: ['/ws/a.py'],
      },
      'linux',
    );
    expect(workspace.bases).toBeUndefined();
    expect(workspace.omittedBases).toEqual(['/ws/a.py', '/ws/b.py']);
  });
});

describe('pathKey', () => {
  it('folds case where the file system does', () => {
    expect(pathKey('/A/b.py', 'linux')).toBe('/A/b.py');
    expect(pathKey('/A/b.py', 'darwin')).toBe('/a/b.py');
    expect(pathKey('C:\\A\\b.py', 'win32')).toBe('c:\\a\\b.py');
  });

  it('ignores Unicode normalization on macOS only', () => {
    const composed = '/ws/Caf\u00e9/m\u00f6del.py';
    const decomposed = '/ws/Cafe\u0301/mo\u0308del.py';
    expect(composed).not.toBe(decomposed);
    expect(pathKey(decomposed, 'darwin')).toBe(pathKey(composed, 'darwin'));
    // APFS and HFS+ ignore the normalization; ext4 and NTFS keep both names apart.
    expect(pathKey(decomposed, 'linux')).not.toBe(pathKey(composed, 'linux'));
    expect(pathKey(decomposed, 'win32')).not.toBe(pathKey(composed, 'win32'));
    expect(isAnalyzedFile('/ws/Cafe\u0301', '/ws/caf\u00e9/x.py', 'darwin')).toBe(true);
    expect(isAnalyzedFile('/ws/Cafe\u0301', '/ws/Caf\u00e9/x.py', 'linux')).toBe(false);
  });
});
