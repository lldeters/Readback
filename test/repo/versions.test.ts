// Versions and protocol constants that live in more than one place must agree, and
// scripts/set-version.mjs sets the version in all of them (WP29, P1-166).
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { MIN_PYTHON, PROTOCOL_VERSION, SCHEMA_VERSION } from '../../src/engine/protocol';
import { asRecord, readJson, readText, repoRoot } from './helpers';

/** The parts of scripts/set-version.mjs the tests use; the script is plain JavaScript. */
interface SetVersion {
  readonly EXIT_OK: number;
  readonly EXIT_FAILED: number;
  readonly EXIT_USAGE: number;
  setPackageVersion(text: string, version: string): string;
  setLockVersion(text: string, version: string): string;
  setEngineVersion(text: string, version: string): string;
  setPyprojectVersion(text: string, version: string): string;
  setExampleVersion(text: string, version: string): string;
  setVersion(root: string, version: string): string[];
  run(argv: readonly string[]): { code: number; out: string[]; err: string[] };
}

// Not a string literal, so TypeScript does not look for declarations of the .mjs file.
const setVersionPath = '../../scripts/set-version.mjs';
const script = (await import(/* @vite-ignore */ setVersionPath)) as SetVersion;

const manifest = asRecord(readJson('package.json'));
const engineInit = readText('engine/hearback_engine/__init__.py');

function pythonConstant(name: string): string {
  const match = new RegExp(`^${name}\\s*=\\s*(.+)$`, 'm').exec(engineInit);
  if (!match?.[1]) {
    throw new Error(`${name} not found in engine/hearback_engine/__init__.py`);
  }
  return match[1].trim();
}

/** The shared examples, relative to the repository. */
const examples = readdirSync(path.join(repoRoot, 'shared', 'examples'))
  .filter((name) => name.endsWith('.json'))
  .sort()
  .map((name) => `shared/examples/${name}`);

describe('version consistency', () => {
  it('is the Phase 1 pre-release 0.1.0 (P1-166)', () => {
    expect(manifest.version).toBe('0.1.0');
  });

  it('package-lock.json carries the extension version in its root entries', () => {
    const lock = asRecord(readJson('package-lock.json'));
    const root = asRecord(asRecord(lock.packages)['']);
    expect([lock.version, root.version]).toEqual([manifest.version, manifest.version]);
  });

  it('the shared examples carry the extension version as engineVersion', () => {
    const found = examples.flatMap((file) =>
      [...readText(file).matchAll(/"engineVersion":\s*"([^"]*)"/g)].map((match) => [
        file,
        match[1],
      ]),
    );
    expect(found.length).toBeGreaterThanOrEqual(4);
    expect(found.filter(([, version]) => version !== manifest.version)).toEqual([]);
  });

  it('engine version equals the extension version', () => {
    expect(pythonConstant('ENGINE_VERSION')).toBe(`"${String(manifest.version)}"`);
  });

  it('engine/pyproject.toml version equals the extension version', () => {
    const match = /^version\s*=\s*"([^"]+)"/m.exec(readText('engine/pyproject.toml'));
    expect(match?.[1]).toBe(manifest.version);
  });

  it('protocol version matches between TypeScript and Python', () => {
    expect(Number(pythonConstant('PROTOCOL_VERSION'))).toBe(PROTOCOL_VERSION);
  });

  it('graph schema version matches between the schema, TypeScript and Python', () => {
    const schema = asRecord(readJson('shared/graph-schema.json'));
    const schemaVersion = asRecord(asRecord(schema.properties).schemaVersion).const;
    expect(Number(pythonConstant('SCHEMA_VERSION'))).toBe(schemaVersion);
    expect(SCHEMA_VERSION).toBe(schemaVersion);
  });

  it('is at contract v2: protocol version 2 and graph schema version 2 (ADR 012)', () => {
    expect([PROTOCOL_VERSION, SCHEMA_VERSION]).toEqual([2, 2]);
    const schema = asRecord(readJson('shared/graph-schema.json'));
    const defs = asRecord(schema.$defs);
    const versions = [
      asRecord(asRecord(schema.properties).schemaVersion).const,
      ...['ChangeSummary', 'IndexResult'].map(
        (name) => asRecord(asRecord(asRecord(defs[name]).properties).schemaVersion).const,
      ),
    ];
    expect(versions).toEqual([2, 2, 2]);
    const example = asRecord(readJson('shared/examples/initialize-result.json'));
    expect([example.protocolVersion, example.schemaVersion]).toEqual([2, 2]);
  });

  it('minimum Python matches', () => {
    expect(pythonConstant('MIN_PYTHON')).toBe(`(${MIN_PYTHON.major}, ${MIN_PYTHON.minor})`);
  });

  it('@types/vscode is pinned to the minimum engines.vscode version', () => {
    const engines = asRecord(manifest.engines);
    const devDependencies = asRecord(manifest.devDependencies);
    expect(`^${String(devDependencies['@types/vscode'])}`).toBe(engines.vscode);
  });
});

describe('scripts/set-version.mjs', () => {
  const temporary: string[] = [];
  afterAll(() => {
    for (const directory of temporary) {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  /** A copy of the files that carry the version, in a temporary folder. */
  function copyOfTheRepository(): string {
    const root = mkdtempSync(path.join(os.tmpdir(), 'hearback-set-version-'));
    temporary.push(root);
    for (const file of [
      'package.json',
      'package-lock.json',
      'engine/hearback_engine/__init__.py',
      'engine/pyproject.toml',
      ...examples,
    ]) {
      mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      copyFileSync(path.join(repoRoot, file), path.join(root, file));
    }
    return root;
  }

  /** The lines of `after` that differ from `before`; both have the same number of lines. */
  function changedLines(before: string, after: string): string[] {
    const old = before.split('\n');
    const now = after.split('\n');
    expect(now).toHaveLength(old.length);
    return now.filter((line, index) => line !== old[index]);
  }

  it('sets one version in every file and changes nothing else', () => {
    const root = copyOfTheRepository();
    const read = (file: string) => readFileSync(path.join(root, file), 'utf8');
    const originals = new Map(
      ['package.json', 'package-lock.json', 'engine/hearback_engine/__init__.py'].map((file) => [
        file,
        read(file),
      ]),
    );
    const pyproject = read('engine/pyproject.toml');
    const exampleTexts = examples.map(read);

    const changed = script.setVersion(root, '12.0.345');
    expect(changed).toEqual([
      'package.json',
      'package-lock.json',
      'engine/hearback_engine/__init__.py',
      'engine/pyproject.toml',
      ...examples.filter((_, index) => (exampleTexts[index] ?? '').includes('"engineVersion"')),
    ]);
    expect(changedLines(originals.get('package.json') ?? '', read('package.json'))).toEqual([
      '  "version": "12.0.345",',
    ]);
    expect(
      changedLines(originals.get('package-lock.json') ?? '', read('package-lock.json')),
    ).toEqual(['  "version": "12.0.345",', '      "version": "12.0.345",']);
    expect(
      changedLines(
        originals.get('engine/hearback_engine/__init__.py') ?? '',
        read('engine/hearback_engine/__init__.py'),
      ),
    ).toEqual(['ENGINE_VERSION = "12.0.345"']);
    expect(changedLines(pyproject, read('engine/pyproject.toml'))).toEqual([
      'version = "12.0.345"',
    ]);
    examples.forEach((file, index) => {
      for (const line of changedLines(exampleTexts[index] ?? '', read(file))) {
        expect(line, file).toMatch(/"engineVersion": "12\.0\.345"/);
      }
    });
    const lock = asRecord(JSON.parse(read('package-lock.json')));
    expect(asRecord(asRecord(lock.packages)['']).version).toBe('12.0.345');

    // A second run finds nothing to change.
    expect(script.setVersion(root, '12.0.345')).toEqual([]);
    expect(script.run(['--root', root, '12.0.345'])).toEqual({
      code: script.EXIT_OK,
      out: ['Every file already carries 12.0.345.'],
      err: [],
    });
  });

  it('refuses versions the marketplaces do not accept, and bad arguments', () => {
    for (const version of ['1.2', '1.2.3-beta.1', 'v1.2.3', '01.2.3', '1.2.3.4', '']) {
      expect(script.run([version]).code, version).toBe(script.EXIT_USAGE);
      expect(() => script.setVersion(repoRoot, version), version).toThrow(/major\.minor\.patch/);
    }
    expect(script.run([]).code).toBe(script.EXIT_USAGE);
    expect(script.run(['1.2.3', '1.2.4']).code).toBe(script.EXIT_USAGE);
    expect(script.run(['--root']).code).toBe(script.EXIT_USAGE);
    expect(script.run(['--force', '1.2.3']).code).toBe(script.EXIT_USAGE);
  });

  it('writes nothing when one file cannot be updated', () => {
    const root = copyOfTheRepository();
    const pyproject = path.join(root, 'engine', 'pyproject.toml');
    writeFileSync(pyproject, readFileSync(pyproject, 'utf8').replace(/^version = .*$/m, ''));
    const packageJson = readFileSync(path.join(root, 'package.json'), 'utf8');
    const result = script.run(['--root', root, '9.9.9']);
    expect(result.code).toBe(script.EXIT_FAILED);
    expect(result.err.join('\n')).toContain('engine/pyproject.toml');
    expect(readFileSync(path.join(root, 'package.json'), 'utf8')).toBe(packageJson);
  });

  it('changes only the version it is meant to change', () => {
    expect(
      script.setPackageVersion(
        '{\n  "name": "x",\n  "version": "0.0.1",\n  "engines": {\n    "version": "7"\n  }\n}\n',
        '1.0.0',
      ),
    ).toBe(
      '{\n  "name": "x",\n  "version": "1.0.0",\n  "engines": {\n    "version": "7"\n  }\n}\n',
    );
    const lock = [
      '{',
      '  "name": "x",',
      '  "version": "0.0.1",',
      '  "lockfileVersion": 3,',
      '  "packages": {',
      '    "": {',
      '      "name": "x",',
      '      "version": "0.0.1",',
      '      "license": "MIT"',
      '    },',
      '    "node_modules/y": {',
      '      "version": "0.0.1"',
      '    }',
      '  }',
      '}',
      '',
    ].join('\n');
    expect(changedLines(lock, script.setLockVersion(lock, '2.0.0'))).toEqual([
      '  "version": "2.0.0",',
      '      "version": "2.0.0",',
    ]);
    const toml = [
      '[build-system]',
      'version = "1"',
      '',
      '[project]',
      'name = "x"',
      'version = "0.0.1"',
      '',
      '[tool.x]',
      'version = "2"',
      '',
    ].join('\n');
    expect(changedLines(toml, script.setPyprojectVersion(toml, '3.0.0'))).toEqual([
      'version = "3.0.0"',
    ]);
    expect(() =>
      script.setPyprojectVersion('[project]\nname = "x"\n[tool.x]\nversion = "2"\n', '3.0.0'),
    ).toThrow(/engine\/pyproject\.toml/);
    expect(script.setEngineVersion('X = 1\nENGINE_VERSION = "0.0.1"\n', '4.0.0')).toBe(
      'X = 1\nENGINE_VERSION = "4.0.0"\n',
    );
    expect(() => script.setEngineVersion('VERSION = "0.0.1"\n', '4.0.0')).toThrow(/__init__\.py/);
    expect(
      script.setExampleVersion('{ "meta": { "engineVersion": "0.0.1", "x": 1 } }', '5.0.0'),
    ).toBe('{ "meta": { "engineVersion": "5.0.0", "x": 1 } }');
  });
});
