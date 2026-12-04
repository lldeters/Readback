import { describe, expect, it } from 'vitest';
import type { FileBase } from '../../shared/generated/engineProtocol';
import {
  ENGINE_FILE_LIMIT,
  EXCLUDED_DIRECTORIES,
  EXCLUDED_UNLESS_PACKAGE,
  MAX_BASE_BYTES,
  MAX_FILES_PER_ROOT,
  capBases,
  fileTooLargeDiagnostic,
  isAnalyzedFile,
  jsonStringBytes,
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
  it('counts a text as JSON.stringify sends it', () => {
    const samples = [
      '',
      'x = 1\n',
      'say("hi")\t\\path\r\n',
      '\u0000\u0001\u001f\u007f\u00e9\u20ac\u2028',
      '\ud83d\ude00 pair, lone \ud83d and \ude00, end \ud83d',
      '\b\f\v',
    ];
    let random = 7;
    for (let round = 0; round < 200; round++) {
      let text = '';
      for (let index = 0; index < 40; index++) {
        random = (random * 1103515245 + 12345) % 2 ** 31;
        // Mostly ASCII and control characters, some BMP and surrogate code units.
        const choice = random % 10;
        text += String.fromCharCode(
          choice < 6 ? random % 0x80 : choice < 8 ? random % 0x800 : 0xd700 + (random % 0x900),
        );
      }
      samples.push(text);
    }
    for (const text of samples) {
      expect(jsonStringBytes(text), JSON.stringify(text)).toBe(
        Buffer.byteLength(JSON.stringify(text), 'utf8'),
      );
    }
  });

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
      withheld: [],
    });
    // As JSON, "x = 1\n" takes 9 bytes and the six 'é' 14: they do not fit into the 3 left.
    expect(overlaysFor(files, dirty, { platform: 'linux', budget: 12 })).toEqual({
      overlays: [{ file: '/ws/a.py', text: 'x = 1\n' }],
      omitted: ['/ws/c.py'],
      withheld: [],
    });
    expect(
      overlaysFor(['C:\\ws\\a.py'], [{ file: 'c:\\ws\\A.py', text: 'y' }], { platform: 'win32' }),
    ).toEqual({ overlays: [{ file: 'C:\\ws\\a.py', text: 'y' }], omitted: [], withheld: [] });
  });

  it('withholds a dirty document above the engine limit without charging it', () => {
    const huge = 'h'.repeat(ENGINE_FILE_LIMIT + 1);
    expect(
      overlaysFor(
        ['/ws/huge.py', '/ws/small.py'],
        [
          { file: '/ws/huge.py', text: huge },
          { file: '/ws/small.py', text: 'ok' },
        ],
        { platform: 'linux', budget: 10 },
      ),
    ).toEqual({
      overlays: [{ file: '/ws/small.py', text: 'ok' }],
      omitted: [],
      withheld: [{ file: '/ws/huge.py', size: ENGINE_FILE_LIMIT + 1 }],
    });
  });

  it('caps bases by their size as JSON and omits those above the engine limit', () => {
    const base = (file: string, text: string | null): FileBase => ({
      file,
      base: { revision: 'abc', text },
    });
    const bases = [
      base('/ws/huge.py', 'x'.repeat(ENGINE_FILE_LIMIT + 1)),
      base('/ws/first.py', 'a'.repeat(60)),
      base('/ws/too-much.py', 'b'.repeat(40)),
      base('/ws/added.py', null),
      base('/ws/small.py', 'c'.repeat(10)),
    ];
    // 62 + 12 bytes fit into 100; the 42 of too-much.py do not.
    expect(capBases(bases, { budget: 100 })).toEqual({
      bases: [bases[1], bases[3], bases[4]],
      omitted: ['/ws/huge.py', '/ws/too-much.py'],
    });
    expect(capBases(bases, { budget: 100, maxItems: 1 })).toEqual({
      bases: [bases[1]],
      omitted: ['/ws/huge.py'],
    });
    expect(MAX_BASE_BYTES).toBe(16 * 1024 * 1024);
  });

  it('builds WorkspaceFiles with or without a comparison', () => {
    const fileSet = selectPythonFiles(root, ['/ws/a.py', '/ws/b.py'], { platform: 'linux' });
    expect(workspaceFiles(fileSet, [], undefined, 'linux')).toEqual({
      workspace: { root, files: ['/ws/a.py', '/ws/b.py'] },
      omittedOverlays: [],
    });
    const huge = 'q'.repeat(ENGINE_FILE_LIMIT + 1);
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

  it('withholds a dirty document above the engine limit and omits its base', () => {
    const fileSet = selectPythonFiles(root, ['/ws/a.py', '/ws/big.py', '/ws/c.py', '/ws/d.py'], {
      platform: 'linux',
    });
    // Two bytes per character in UTF-8: the size counts bytes, not characters.
    const text = 'é'.repeat(ENGINE_FILE_LIMIT / 2 + 2);
    const size = ENGINE_FILE_LIMIT + 4;
    const dirty = [
      { file: '/ws/a.py', text: 'new' },
      { file: '/ws/big.py', text },
    ];
    const result = workspaceFiles(
      fileSet,
      dirty,
      {
        baseRevision: 'abc123',
        bases: [
          { file: '/ws/a.py', base: { revision: 'abc123', text: 'old' } },
          { file: '/ws/big.py', base: { revision: 'abc123', text: 'old' } },
        ],
        omittedBases: ['/ws/c.py'],
      },
      'linux',
    );
    // The document stays a workspace file, without an overlay and without a host diagnostic: the
    // engine reports file-too-large for it, as for a saved file above the limit. Its base would
    // compare a text the engine does not have, so the file gets no change status.
    expect(result).toEqual({
      workspace: {
        root,
        files: ['/ws/a.py', '/ws/big.py', '/ws/c.py', '/ws/d.py'],
        overlays: [{ file: '/ws/a.py', text: 'new' }],
        withheld: [{ file: '/ws/big.py', size }],
        baseRevision: 'abc123',
        bases: [{ file: '/ws/a.py', base: { revision: 'abc123', text: 'old' } }],
        omittedBases: ['/ws/c.py', '/ws/big.py'],
      },
      omittedOverlays: [],
    });
    expect(workspaceFiles(fileSet, dirty, undefined, 'linux').workspace).toEqual({
      root,
      files: ['/ws/a.py', '/ws/big.py', '/ws/c.py', '/ws/d.py'],
      overlays: [{ file: '/ws/a.py', text: 'new' }],
      withheld: [{ file: '/ws/big.py', size }],
    });
  });

  it('omits the base of a withheld document as files spell it', () => {
    const fileSet = selectPythonFiles('C:\\ws', ['C:\\ws\\Big.py', 'C:\\ws\\small.py'], {
      platform: 'win32',
    });
    const size = ENGINE_FILE_LIMIT + 1;
    const { workspace } = workspaceFiles(
      fileSet,
      [{ file: 'c:\\ws\\big.py', text: 'x'.repeat(size) }],
      {
        baseRevision: 'abc123',
        bases: [
          { file: 'C:\\WS\\BIG.PY', base: { revision: 'abc123', text: 'old' } },
          { file: 'C:\\ws\\small.py', base: { revision: 'abc123', text: 'old' } },
        ],
      },
      'win32',
    );
    expect(workspace.withheld).toEqual([{ file: 'C:\\ws\\Big.py', size }]);
    expect(workspace.bases?.map(({ file }) => file)).toEqual(['C:\\ws\\small.py']);
    expect(workspace.omittedBases).toEqual(['C:\\ws\\Big.py']);
  });

  it('describes a document left out of an index batch as the engine would', () => {
    const size = ENGINE_FILE_LIMIT + 3;
    expect(fileTooLargeDiagnostic('/ws/big.py', size)).toEqual({
      severity: 'error',
      code: 'file-too-large',
      message: `The file is too large to analyze: ${String(size)} bytes, the limit is 1048576 bytes.`,
      args: { size, limit: ENGINE_FILE_LIMIT },
      file: '/ws/big.py',
    });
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
