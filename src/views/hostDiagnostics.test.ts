import { Ajv2020 } from 'ajv/dist/2020';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Diagnostic, GraphDocument } from '../shared/generated/graph';
import {
  baseUnavailableDiagnostic,
  filesCappedDiagnostic,
  gitUnavailableDiagnostic,
  hostDocument,
  isUnparsed,
  sourceChangesPartialDiagnostic,
  symbolReplacedDiagnostic,
  withDiagnostics,
} from './hostDiagnostics';

const validateDocument = (() => {
  const schema = JSON.parse(
    readFileSync(path.join(__dirname, '..', '..', 'shared', 'graph-schema.json'), 'utf8'),
  ) as object;
  return new Ajv2020({ allErrors: true, strict: false }).compile(schema);
})();

describe('host diagnostics', () => {
  it('builds schema-valid diagnostics of the host-only codes, with English fallbacks', () => {
    const diagnostics: Diagnostic[] = [
      gitUnavailableDiagnostic('gitMissing'),
      baseUnavailableDiagnostic({ kind: 'noCommit' }),
      baseUnavailableDiagnostic({
        kind: 'invalidMainBranch',
        value: 'bad\u0007name',
        reason: 'characters',
      }),
      baseUnavailableDiagnostic({ kind: 'mainBranchNotFound', mainBranch: 'trunk' }),
      baseUnavailableDiagnostic({ kind: 'noMainBranch', candidates: ['origin/HEAD', 'main'] }),
      filesCappedDiagnostic({ root: '/w', files: [], total: 6000, capped: true }, 5000),
      filesCappedDiagnostic(
        { root: '/w', files: [], total: 10, capped: true, searchLimited: true },
        5000,
      ),
      sourceChangesPartialDiagnostic(),
      symbolReplacedDiagnostic(
        'py:retrying_client.RetryingClient._request_with_retry',
        'py:retrying_client.RetryingClient._send',
      ),
    ];
    const document = hostDocument('classAnatomy', diagnostics, '0.0.1');
    expect(validateDocument(document), JSON.stringify(validateDocument.errors)).toBe(true);
    expect(diagnostics.map((diagnostic) => diagnostic.message)).toEqual([
      'Change detection is unavailable: no Git executable was found.',
      'Changes are not shown: the repository has no commits yet.',
      'Changes are not shown: "bad name" is not a valid branch name (hearback.diff.mainBranch).',
      'Changes are not shown: the main branch "trunk" was not found or has no history in common with HEAD (hearback.diff.mainBranch).',
      'Changes are not shown: none of origin/HEAD, main has a history in common with HEAD. Set hearback.diff.mainBranch.',
      'Only the first 5000 of the 6000 Python files in /w are analyzed.',
      'Only the first 5000 of the 10 Python files in /w are analyzed.',
      'Change information is incomplete: the base of 1 changed files was not available.',
      '"retrying_client.RetryingClient._request_with_retry" was not found; showing "retrying_client.RetryingClient._send", which is now at its place.',
    ]);
    expect(diagnostics[8]?.args).toEqual({
      symbol: 'py:retrying_client.RetryingClient._request_with_retry',
      shown: 'py:retrying_client.RetryingClient._send',
    });
    expect(diagnostics[6]?.args).toEqual({
      root: '/w',
      limit: 5000,
      total: 10,
      searchLimited: true,
    });
    expect(diagnostics[5]?.args).not.toHaveProperty('searchLimited');
  });

  it('makes a document without nodes for the views the host answers itself', () => {
    expect(hostDocument('controlFlow', [], '1.2.3')).toEqual({
      schemaVersion: 2,
      view: 'controlFlow',
      nodes: [],
      edges: [],
      diagnostics: [],
      meta: { engineVersion: '1.2.3', durationMs: 0 },
    });
  });

  it('tells a document the engine could not parse, as the page does', () => {
    const syntax: Diagnostic = {
      severity: 'error',
      code: 'syntax-error',
      message: 'x',
      args: { detail: 'x' },
    };
    const newer: Diagnostic = { ...syntax, code: 'newer-syntax' };
    expect(isUnparsed(hostDocument('classAnatomy', [syntax], '1'))).toBe(true);
    expect(isUnparsed(hostDocument('classAnatomy', [newer], '1'))).toBe(true);
    expect(isUnparsed(hostDocument('classAnatomy', [], '1'))).toBe(false);
    const withNode: GraphDocument = {
      ...hostDocument('classAnatomy', [syntax], '1'),
      nodes: [{ id: 'py:m', kind: 'module', label: 'm' }],
    };
    expect(isUnparsed(withNode)).toBe(false);
  });

  it('appends only the diagnostics a document does not have yet', () => {
    const git = gitUnavailableDiagnostic('untrusted');
    const document = hostDocument('classAnatomy', [git], '1');
    expect(withDiagnostics(document, [])).toBe(document);
    expect(withDiagnostics(document, [gitUnavailableDiagnostic('untrusted')])).toBe(document);
    const capped = filesCappedDiagnostic({ root: '/w', files: [], total: 6, capped: true }, 5);
    expect(withDiagnostics(document, [capped, capped]).diagnostics).toEqual([git, capped]);
    // The document itself is not changed.
    expect(document.diagnostics).toEqual([git]);
  });
});
