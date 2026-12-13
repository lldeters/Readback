// What the optional resolution steps say about a call (spec 6.1.3, D05): Jedi's calls (step 3) and
// the language-server comparison (step 4, WP24, ADR 017), localized for aria labels and the details
// pane, and the short labels that flag the comparison's disagreements on the canvas: a call only
// the language server reports, and a call it does not report. The comparison's agreements
// (confirmed, resolved) are not drawn; aria labels and the details pane name them.
import * as l10n from '@vscode/l10n';
import type { Edge, LanguageServerCheck, ResolvedBy } from '../../../src/shared/generated/graph';
import { edgeHasKind, edgePropsOf } from './documentIndex';

const RESOLVED_BY: Readonly<Record<ResolvedBy, () => string>> = {
  jedi: () => l10n.t('found by Jedi'),
  languageServer: () => l10n.t('reported only by the language server'),
};

const LANGUAGE_SERVER_CHECKS: Readonly<Record<LanguageServerCheck, () => string>> = {
  confirmed: () => l10n.t('confirmed by the language server'),
  notReported: () => l10n.t('not reported by the language server'),
  resolved: () => l10n.t('resolved by the language server'),
};

/** The comparison's disagreements, which the canvas flags with a label. */
export type LanguageServerFlag = 'only' | 'notReported';

/** The flags in the order the legend lists them. */
export const LANGUAGE_SERVER_FLAG_ORDER: readonly LanguageServerFlag[] = ['only', 'notReported'];

const FLAG_LABELS: Readonly<Record<LanguageServerFlag, () => string>> = {
  only: () => l10n.t('language server only'),
  notReported: () => l10n.t('not in language server'),
};

const FLAG_DESCRIPTIONS: Readonly<Record<LanguageServerFlag, () => string>> = {
  only: () => l10n.t('A call that only the language server reports'),
  notReported: () => l10n.t('A call that the language server does not report'),
};

function isResolvedBy(value: unknown): value is ResolvedBy {
  return typeof value === 'string' && Object.hasOwn(RESOLVED_BY, value);
}

function isCheck(value: unknown): value is LanguageServerCheck {
  return typeof value === 'string' && Object.hasOwn(LANGUAGE_SERVER_CHECKS, value);
}

interface Resolution {
  readonly resolvedBy?: ResolvedBy;
  readonly check?: LanguageServerCheck;
}

/** What the optional steps say about a document edge (CallEdgeProps), checked. */
function resolutionOf(edge: Edge): Resolution {
  if (!edgeHasKind(edge, 'calls')) {
    return {};
  }
  const props = edgePropsOf(edge);
  const resolvedBy: unknown = props?.resolvedBy;
  const check: unknown = props?.languageServer;
  return {
    ...(isResolvedBy(resolvedBy) ? { resolvedBy } : {}),
    ...(isCheck(check) ? { check } : {}),
  };
}

/**
 * The texts of the optional steps for the document edges a drawn edge stands for, each once:
 * "reported only by the language server", "not reported by the language server", "resolved by
 * the language server", "confirmed by the language server", "found by Jedi".
 */
export function resolutionTexts(edges: readonly Edge[]): string[] {
  const found = edges.map(resolutionOf);
  const texts: string[] = [];
  if (found.some((entry) => entry.resolvedBy === 'languageServer')) {
    texts.push(RESOLVED_BY.languageServer());
  }
  for (const check of ['notReported', 'resolved', 'confirmed'] as const) {
    if (found.some((entry) => entry.check === check)) {
      texts.push(LANGUAGE_SERVER_CHECKS[check]());
    }
  }
  if (found.some((entry) => entry.resolvedBy === 'jedi')) {
    texts.push(RESOLVED_BY.jedi());
  }
  return texts;
}

/** The disagreement a drawn edge is flagged with: a call only the language server reports first. */
export function languageServerFlag(edges: readonly Edge[]): LanguageServerFlag | undefined {
  const found = edges.map(resolutionOf);
  if (found.some((entry) => entry.resolvedBy === 'languageServer')) {
    return 'only';
  }
  return found.some((entry) => entry.check === 'notReported') ? 'notReported' : undefined;
}

/** The short label of a flag on the canvas, e.g. "language server only". */
export function languageServerFlagLabel(flag: LanguageServerFlag): string {
  return FLAG_LABELS[flag]();
}

/** What a flag means, for the legend. */
export function languageServerFlagDescription(flag: LanguageServerFlag): string {
  return FLAG_DESCRIPTIONS[flag]();
}
