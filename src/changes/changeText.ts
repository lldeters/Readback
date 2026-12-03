// Localized texts of change detection for banners and the Changes tree message (P1-040): why
// there is no diff base. Plain text only. The texts are those of the host's diagnostics
// base-unavailable and git-unavailable in src/views/diagnosticText.ts, so the tree, the banners
// and the diagnostics say the same.
import type { BaseUnavailableArgs } from '../shared/generated/graph';
import { baseUnavailableText } from '../views/diagnosticText';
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

/** The args of the base-unavailable diagnostic for a problem, with the values as shown. */
export function baseUnavailableArgs(problem: BaseProblem): BaseUnavailableArgs {
  switch (problem.kind) {
    case 'noCommit':
      return { reason: 'noCommit' };
    case 'invalidMainBranch':
      return { reason: 'invalidMainBranch', value: shownValue(problem.value) };
    case 'mainBranchNotFound':
      return { reason: 'mainBranchNotFound', mainBranch: shownValue(problem.mainBranch) };
    case 'noMainBranch':
      return { reason: 'noMainBranch', candidates: problem.candidates.map(shownValue) };
  }
}

/** Why there is no diff base, in the display language: the text of base-unavailable. */
export function describeBaseProblem(problem: BaseProblem): string {
  return baseUnavailableText(baseUnavailableArgs(problem));
}
