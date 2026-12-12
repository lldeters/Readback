// Localized texts of change detection for banners and the Changes tree message (P1-040): why
// there is no diff base. Plain text only. The texts are those of the host's diagnostics
// base-unavailable and git-unavailable in src/views/diagnosticText.ts, so the tree, the banners
// and the diagnostics say the same.
import { baseUnavailableText } from '../views/diagnosticText';
import type { BaseProblem } from './baseResolver';
import { baseUnavailableArgs } from './baseUnavailableArgs';

export { baseUnavailableArgs, shownValue } from './baseUnavailableArgs';

/** Why there is no diff base, in the display language: the text of base-unavailable. */
export function describeBaseProblem(problem: BaseProblem): string {
  return baseUnavailableText(baseUnavailableArgs(problem));
}
