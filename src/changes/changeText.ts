// Localized texts of change detection for banners and the Changes tree message (P1-040): why
// there is no diff base. Plain text only. The reasons why Git is unavailable are in
// src/views/diagnosticText.ts (gitUnavailableReasonText), next to the git-unavailable diagnostic.
import * as vscode from 'vscode';
import type { BaseProblem } from './baseResolver';

/** Longest part of a setting's value that a message repeats. */
const MAX_SHOWN_VALUE = 80;

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

function isControl(segment: string): boolean {
  for (let index = 0; index < segment.length; index++) {
    const code = segment.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) {
      return true;
    }
  }
  return false;
}

/**
 * A value from settings as one short line: control characters become spaces, and a long value
 * is cut after MAX_SHOWN_VALUE characters (graphemes, so no emoji or accent is split).
 */
export function shownValue(value: string): string {
  const parts: string[] = [];
  for (const { segment } of graphemes.segment(value)) {
    if (parts.length === MAX_SHOWN_VALUE) {
      return `${parts.join('')}…`;
    }
    parts.push(isControl(segment) ? ' ' : segment);
  }
  return parts.join('');
}

export function describeBaseProblem(problem: BaseProblem): string {
  switch (problem.kind) {
    case 'noCommit':
      return vscode.l10n.t('Changes are not shown: the repository has no commits yet.');
    case 'invalidMainBranch':
      return vscode.l10n.t(
        'Changes are not shown: "{value}" is not a valid branch name (hearback.diff.mainBranch).',
        { value: shownValue(problem.value) },
      );
    case 'mainBranchNotFound':
      return vscode.l10n.t(
        'Changes are not shown: the main branch "{branch}" was not found or has no history in common with HEAD (hearback.diff.mainBranch).',
        { branch: shownValue(problem.mainBranch) },
      );
    case 'noMainBranch':
      return vscode.l10n.t(
        'Changes are not shown: none of {candidates} has a history in common with HEAD. Set hearback.diff.mainBranch.',
        { candidates: problem.candidates.map(shownValue).join(', ') },
      );
  }
}
