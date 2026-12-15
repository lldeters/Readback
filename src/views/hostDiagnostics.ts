// The diagnostics the host adds to the documents it shows (ADR 012, ADR 017): its own codes
// git-unavailable, base-unavailable, files-capped and symbol-replaced, a changes-partial for a
// source whose base it could not send, and the documents it makes itself where it sends no request.
// Each has an English message for the log and the fallback; the page and
// src/views/diagnosticText.ts localize them by code and args. vscode-free.
import { baseUnavailableArgs } from '../changes/baseUnavailableArgs';
import type { BaseProblem } from '../changes/baseResolver';
import type { FileSet } from '../engine/analysis/fileSet';
import type {
  BaseUnavailableArgs,
  Diagnostic,
  GitUnavailableReason,
  GraphDocument,
  ViewKind,
} from '../shared/generated/graph';
import { symbolName } from '../shared/text';
import { GRAPH_SCHEMA_VERSION } from '../shared/webviewProtocol';

const GIT_REASONS: Readonly<Record<GitUnavailableReason, string>> = {
  untrusted: 'Git does not run in Restricted Mode',
  extensionDisabled: 'the Git extension is disabled',
  gitDisabled: 'Git is turned off (git.enabled)',
  gitMissing: 'no Git executable was found',
  noRepository: 'the file is in no Git repository',
  notOpened: 'its Git repository is not opened',
};

/** Change detection is unavailable for the shown file or folder (spec 5.4, P1-051). */
export function gitUnavailableDiagnostic(reason: GitUnavailableReason): Diagnostic {
  return {
    severity: 'information',
    code: 'git-unavailable',
    message: `Change detection is unavailable: ${GIT_REASONS[reason]}.`,
    args: { reason },
  };
}

/** The English text of base-unavailable, as diagnosticText.ts words it. */
function baseUnavailableMessage(args: BaseUnavailableArgs): string {
  switch (args.reason) {
    case 'noCommit':
      return 'Changes are not shown: the repository has no commits yet.';
    case 'invalidMainBranch':
      return `Changes are not shown: "${args.value ?? ''}" is not a valid branch name (hearback.diff.mainBranch).`;
    case 'mainBranchNotFound':
      return `Changes are not shown: the main branch "${args.mainBranch ?? ''}" was not found or has no history in common with HEAD (hearback.diff.mainBranch).`;
    case 'noMainBranch':
      return `Changes are not shown: none of ${(args.candidates ?? []).join(', ')} has a history in common with HEAD. Set hearback.diff.mainBranch.`;
  }
}

/** The repository gives no diff base, for example no main branch for mergeBase (P1-040). */
export function baseUnavailableDiagnostic(problem: BaseProblem): Diagnostic {
  const args = baseUnavailableArgs(problem);
  return {
    severity: 'warning',
    code: 'base-unavailable',
    message: baseUnavailableMessage(args),
    args,
  };
}

/** The folder has more Python files than the host analyzes (MAX_FILES_PER_ROOT). */
export function filesCappedDiagnostic(fileSet: FileSet, limit: number): Diagnostic {
  return {
    severity: 'warning',
    code: 'files-capped',
    message: `Only the first ${String(limit)} of the ${String(fileSet.total)} Python files in ${fileSet.root} are analyzed.`,
    args: {
      root: fileSet.root,
      limit,
      total: fileSet.total,
      ...(fileSet.searchLimited === true ? { searchLimited: true } : {}),
    },
  };
}

/**
 * The base of the request's only compared file could not be read, or is larger than the engine
 * accepts: the view shows no changes for it (the engine reports the same for omittedBases).
 */
export function sourceChangesPartialDiagnostic(): Diagnostic {
  return {
    severity: 'information',
    code: 'changes-partial',
    message: 'Change information is incomplete: the base of 1 changed files was not available.',
    args: { files: 1 },
  };
}

/**
 * The symbol `symbol` that a view showed is gone, and the view shows `shown`, which is now at the
 * position of its name and which the engine does not confirm as the same symbol renamed (owner
 * decision D-M5-1, ADR 017): the notice instead of the engine's symbol-not-found for it.
 */
export function symbolReplacedDiagnostic(symbol: string, shown: string): Diagnostic {
  return {
    severity: 'warning',
    code: 'symbol-replaced',
    message: `"${symbolName(symbol)}" was not found; showing "${symbolName(shown)}", which is now at its place.`,
    args: { symbol, shown },
  };
}

/** A document the host shows without asking the engine: no nodes, only its diagnostics. */
export function hostDocument(
  view: ViewKind,
  diagnostics: readonly Diagnostic[],
  engineVersion: string,
): GraphDocument {
  return {
    schemaVersion: GRAPH_SCHEMA_VERSION,
    view,
    nodes: [],
    edges: [],
    diagnostics: [...diagnostics],
    meta: { engineVersion, durationMs: 0 },
  };
}

/**
 * Whether a document is the engine's answer for a file it could not parse: no nodes, and a
 * syntax-error or newer-syntax diagnostic. The page keeps the last graph of the same view and
 * target over it (P1-025; isUnparsed() in webview/src/layout/graphLayoutController.ts).
 */
export function isUnparsed(document: GraphDocument): boolean {
  return (
    document.nodes.length === 0 &&
    document.diagnostics.some(
      (diagnostic) => diagnostic.code === 'syntax-error' || diagnostic.code === 'newer-syntax',
    )
  );
}

/** Appends diagnostics that are not there yet (same code and args), in order. */
export function withDiagnostics(
  document: GraphDocument,
  extra: readonly Diagnostic[],
): GraphDocument {
  if (extra.length === 0) {
    return document;
  }
  const seen = new Set(document.diagnostics.map((diagnostic) => diagnosticKey(diagnostic)));
  const added: Diagnostic[] = [];
  for (const diagnostic of extra) {
    const key = diagnosticKey(diagnostic);
    if (!seen.has(key)) {
      seen.add(key);
      added.push(diagnostic);
    }
  }
  return added.length === 0
    ? document
    : { ...document, diagnostics: [...document.diagnostics, ...added] };
}

function diagnosticKey(diagnostic: Diagnostic): string {
  return JSON.stringify([
    diagnostic.code,
    diagnostic.args ?? null,
    diagnostic.file ?? null,
    diagnostic.nodeId ?? null,
  ]);
}
