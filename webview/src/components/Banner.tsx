// The banners above the canvas (WP23, spec 5.5): the host's failure banner (engine unavailable or
// crashed with Retry, a timeout, P1-023, P1-024), the indexing progress, the diagnostics about the
// whole document (a syntax error with a button to its position, P1-025; newer syntax with Select
// Interpreter…; Git unavailable with its reason; a cut-off graph; files left out) and the
// large-graph warning (P1-110). The last graph stays visible below them. Banners are status
// messages; only the failure of an analysis the user waits for is an alert.
import * as l10n from '@vscode/l10n';
import { useState } from 'react';
import type { Diagnostic, DiagnosticCode, Severity } from '../../../src/shared/generated/graph';
import type { FailureBanner } from '../../../src/shared/webviewProtocol';
import type { GraphSize } from '../graph/derive';
import { diagnosticText } from '../l10n/diagnostics';

/** Diagnostics that belong to a node show in the details pane; these concern the whole view. */
const DOCUMENT_CODES: Readonly<Record<DiagnosticCode, boolean>> = {
  'syntax-error': true,
  'newer-syntax': true,
  'base-syntax-error': true,
  'self-unused': false,
  'attribute-outside-init': false,
  'mro-conflict': false,
  'duplicate-definition': false,
  'import-cycle': false,
  'rules-file-invalid': true,
  'graph-truncated': true,
  'file-too-large': true,
  'file-unreadable': true,
  'symbol-not-found': true,
  'jedi-unavailable': true,
  'jedi-budget-exceeded': true,
  'changes-partial': true,
  'git-unavailable': true,
  'base-unavailable': true,
  'files-capped': true,
};

/** At most this many diagnostic banners show at once; a button shows the others. */
export const MAX_DIAGNOSTIC_BANNERS = 3;

export type BannerTone = 'error' | 'warning' | 'info';

export interface BannerAction {
  readonly label: string;
  readonly run: () => void;
}

export interface BannerModel {
  readonly key: string;
  readonly tone: BannerTone;
  readonly text: string;
  readonly actions: readonly BannerAction[];
  /** The failure of an analysis: announced at once (role alert). */
  readonly urgent?: boolean;
}

/** What the banners can ask the host. */
export interface BannerHandlers {
  readonly retry: () => void;
  readonly selectInterpreter: () => void;
  /** Reveals the position of the shown document's diagnostic with this index. */
  readonly openDiagnostic: (index: number) => void;
}

const TONES: Readonly<Record<Severity, BannerTone>> = {
  error: 'error',
  warning: 'warning',
  information: 'info',
  hint: 'info',
};

/** The localized text of the host's failure banner, by kind. */
function failureText(banner: FailureBanner): string {
  switch (banner.kind) {
    case 'noInterpreter':
      return l10n.t(
        'Hearback needs Python {0} or newer, but no suitable interpreter was found.',
        '3.10',
      );
    case 'crashed':
      return l10n.t('The Hearback engine stopped during the analysis.');
    case 'crashLoop':
      return l10n.t('The Hearback engine crashed repeatedly. Automatic restarts are paused.');
    case 'timeout':
      return l10n.t('The Hearback analysis did not finish in time.');
    case 'engineError':
      return l10n.t('The Hearback analysis failed. See the Hearback log for details.');
    case 'cancelled':
      return l10n.t('The Hearback analysis was cancelled.');
  }
}

/** The host's failure banner: its text, Retry or Restart Engine, and Select Interpreter…. */
export function failureBanner(banner: FailureBanner, handlers: BannerHandlers): BannerModel {
  const actions: BannerAction[] = [];
  if (banner.selectInterpreter) {
    actions.push({ label: l10n.t('Select Interpreter…'), run: handlers.selectInterpreter });
  }
  actions.push({
    label: banner.retry === 'restartEngine' ? l10n.t('Restart Engine') : l10n.t('Retry'),
    run: handlers.retry,
  });
  return {
    key: `failure:${banner.kind}`,
    tone: banner.kind === 'cancelled' ? 'info' : 'error',
    text: failureText(banner),
    actions,
    urgent: banner.kind !== 'cancelled',
  };
}

/** The indexing progress (setBusy.progress). */
export function progressBanner(progress: { readonly done: number; readonly total: number }) {
  return {
    key: 'progress',
    tone: 'info',
    text: l10n.t('Indexing the workspace: {done} of {total} files', {
      done: String(progress.done),
      total: String(progress.total),
    }),
    actions: [],
  } satisfies BannerModel;
}

/** The diagnostics of a document that concern the whole view, with their actions. */
export function diagnosticBanners(
  diagnostics: readonly unknown[],
  handlers: BannerHandlers,
): BannerModel[] {
  const banners: BannerModel[] = [];
  diagnostics.forEach((value, position) => {
    if (typeof value !== 'object' || value === null) {
      return;
    }
    const diagnostic = value as Diagnostic;
    if (
      typeof diagnostic.code !== 'string' ||
      !Object.hasOwn(DOCUMENT_CODES, diagnostic.code) ||
      !DOCUMENT_CODES[diagnostic.code]
    ) {
      return;
    }
    const actions: BannerAction[] = [];
    if (diagnostic.code === 'syntax-error' && diagnostic.range !== undefined) {
      actions.push({
        label: l10n.t('Go to the Error'),
        run: () => {
          handlers.openDiagnostic(position);
        },
      });
    }
    if (diagnostic.code === 'newer-syntax') {
      actions.push({ label: l10n.t('Select Interpreter…'), run: handlers.selectInterpreter });
    }
    banners.push({
      key: `diagnostic:${String(position)}`,
      tone: Object.hasOwn(TONES, diagnostic.severity) ? TONES[diagnostic.severity] : 'info',
      text: diagnosticText(diagnostic),
      actions,
    });
  });
  return banners;
}

/**
 * The large-graph warning (P1-110): how much of the graph is shown, counting member rows in the
 * views with class cards, or that collapsing could not get below hearback.graph.maxNodes.
 */
export function sizeBanner(size: GraphSize, cards: boolean): BannerModel | undefined {
  if (!size.warning) {
    return undefined;
  }
  const values = {
    shown: String(size.shown),
    total: String(size.total),
    maxNodes: String(size.maxNodes),
  };
  let text: string;
  if (size.shown > size.maxNodes) {
    text = l10n.t(
      'The graph shows {shown} nodes, more than hearback.graph.maxNodes ({maxNodes}), because it has too few groups to collapse.',
      values,
    );
  } else if (cards) {
    text = l10n.t(
      'Showing {shown} of {total} classes and members: large classes are collapsed (hearback.graph.maxNodes: {maxNodes}). Expand a class to see its members.',
      values,
    );
  } else {
    text = l10n.t(
      'Showing {shown} of {total} nodes: large groups are collapsed (hearback.graph.maxNodes: {maxNodes}). Expand a group to see what it contains.',
      values,
    );
  }
  return { key: 'size', tone: 'info', text, actions: [] };
}

function BannerView({ banner }: { readonly banner: BannerModel }) {
  return (
    <div
      className={`banner banner--${banner.tone}`}
      role={banner.urgent === true ? 'alert' : 'status'}
    >
      <span className="banner__text">{banner.text}</span>
      {banner.actions.length === 0 ? null : (
        <span className="banner__actions">
          {banner.actions.map((action) => (
            <button
              key={action.label}
              type="button"
              className="banner__button"
              onClick={action.run}
            >
              {action.label}
            </button>
          ))}
        </span>
      )}
    </div>
  );
}

export interface BannerListProps {
  /** The host's failure, the progress and the size warning, shown first. */
  readonly banners: readonly BannerModel[];
  /** The document's diagnostic banners: the first MAX_DIAGNOSTIC_BANNERS, then a button. */
  readonly diagnostics: readonly BannerModel[];
}

export function BannerList({ banners, diagnostics }: BannerListProps) {
  const [all, setAll] = useState(false);
  const shown = all ? diagnostics : diagnostics.slice(0, MAX_DIAGNOSTIC_BANNERS);
  const more = diagnostics.length - shown.length;
  if (banners.length === 0 && diagnostics.length === 0) {
    return null;
  }
  return (
    <div className="banners">
      {[...banners, ...shown].map((banner) => (
        <BannerView key={banner.key} banner={banner} />
      ))}
      {more > 0 ? (
        <button
          type="button"
          className="banner__more"
          onClick={() => {
            setAll(true);
          }}
        >
          {more === 1
            ? l10n.t('Show 1 more message')
            : l10n.t('Show {count} more messages', { count: String(more) })}
        </button>
      ) : null}
    </div>
  );
}
