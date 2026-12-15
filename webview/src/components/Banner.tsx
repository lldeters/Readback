// The banners above the canvas (WP23, spec 5.5): the host's failure banner (engine unavailable or
// crashed with Retry, a timeout, P1-023, P1-024), the indexing progress, the diagnostics about the
// whole document (a syntax error with a button to its position, P1-025; newer syntax with Select
// Interpreter…; Git unavailable with its reason; a cut-off graph; files left out; the function
// shown in place of one that is gone, D-M5-1), the result of the language-server comparison (WP24)
// and the large-graph warning (P1-110). The last graph stays visible below them. Banners are
// status messages; only the failure of an analysis the user waits for is an alert. A diagnostic
// about another file than the shown one names that file, relative to the workspace folder.
import * as l10n from '@vscode/l10n';
import type { Diagnostic, DiagnosticCode, Severity } from '../../../src/shared/generated/graph';
import type { FailureBanner, LanguageServerComparison } from '../../../src/shared/webviewProtocol';
import type { GraphSize } from '../graph/derive';
import { diagnosticText } from '../l10n/diagnostics';
import { diagnosticFile } from '../../../src/shared/text';
import { escapeBidi, relativePath } from '../text';

/**
 * Diagnostics of these codes belong to a node and show in its details pane when they name a node
 * of the document; without one (an import cycle, or a node a result left out) they are banners
 * too. The others concern the whole view.
 */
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
  'symbol-replaced': true,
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
  /**
   * Never folded behind 'Show N more messages': the notice of a function shown in place of one
   * that is gone (D-M5-1), since the panel never switches to another function without it.
   */
  readonly pinned?: boolean;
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

/**
 * The result of the language-server comparison (WP24): what it confirmed, disputed and added, or
 * why there is none. Not an alert: the user asked for it and waits for the graph to change.
 */
export function languageServerBanner(comparison: LanguageServerComparison): BannerModel {
  const key = `languageServer:${comparison.outcome}`;
  switch (comparison.outcome) {
    case 'compared': {
      const summary = l10n.t(
        'Compared with the language server: {confirmed} confirmed, {notReported} not reported, {added} reported only by the language server, {resolved} unresolved calls resolved.',
        {
          confirmed: String(comparison.confirmed),
          notReported: String(comparison.notReported),
          added: String(comparison.added),
          resolved: String(comparison.resolved),
        },
      );
      return comparison.complete
        ? { key, tone: 'info', text: summary, actions: [] }
        : {
            key,
            tone: 'warning',
            text: `${summary} ${l10n.t(
              'The comparison is incomplete: the language server did not answer within 5 seconds, answered nothing where Hearback found certain calls (as a failing language server does), or reported more calls than the graph can show.',
            )}`,
            actions: [],
          };
    }
    case 'unavailable':
      return {
        key,
        tone: 'warning',
        text: l10n.t(
          'No language server reported a call hierarchy here: either no Python language server with call hierarchy support, such as Pylance or basedpyright, is installed and enabled, or it does not know this function.',
        ),
        actions: [],
      };
    case 'baseOnly':
      return {
        key,
        tone: 'info',
        text: l10n.t(
          'Only code of the working tree can be compared with the language server; this function exists only in the base version.',
        ),
        actions: [],
      };
    case 'failed':
      return {
        key,
        tone: 'error',
        text: l10n.t(
          'The comparison with the language server failed. See the Hearback log for details.',
        ),
        actions: [],
      };
    case 'graphChanged':
      return {
        key,
        tone: 'info',
        text: l10n.t(
          'The call graph changed while it was compared with the language server, so nothing was merged. Compare again to see the result.',
        ),
        actions: [],
      };
  }
}

/** Where the diagnostics of a document are shown. */
export interface DiagnosticPlace {
  /** Whether the shown document has the node: its diagnostics show in the details pane. */
  readonly hasNode: (nodeId: string) => boolean;
  /** The workspace folder of the panel target (ViewTarget.root); empty outside every folder. */
  readonly root: string;
  /** The file of the node the view was opened for, whose diagnostics need no file name. */
  readonly shownFile: string | undefined;
}

/** Whether a diagnostic belongs to a banner rather than to a node's details. */
function isDocumentLevel(diagnostic: Diagnostic, place: DiagnosticPlace): boolean {
  if (typeof diagnostic.code !== 'string' || !Object.hasOwn(DOCUMENT_CODES, diagnostic.code)) {
    return false;
  }
  return (
    DOCUMENT_CODES[diagnostic.code] ||
    typeof diagnostic.nodeId !== 'string' ||
    !place.hasNode(diagnostic.nodeId)
  );
}

/**
 * The diagnostics of a document that concern the whole view, or a node it does not have, with
 * their actions.
 */
export function diagnosticBanners(
  diagnostics: readonly unknown[],
  handlers: BannerHandlers,
  place: DiagnosticPlace,
): BannerModel[] {
  const banners: BannerModel[] = [];
  diagnostics.forEach((value, position) => {
    if (typeof value !== 'object' || value === null) {
      return;
    }
    const diagnostic = value as Diagnostic;
    if (!isDocumentLevel(diagnostic, place)) {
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
    const file = diagnosticFile(diagnostic);
    const text = diagnosticText(diagnostic);
    banners.push({
      key: `diagnostic:${String(position)}`,
      ...(diagnostic.code === 'symbol-replaced' ? { pinned: true } : {}),
      tone: Object.hasOwn(TONES, diagnostic.severity) ? TONES[diagnostic.severity] : 'info',
      text:
        file === undefined || file === place.shownFile
          ? text
          : l10n.t('{file}: {message}', {
              file: escapeBidi(relativePath(file, place.root)),
              message: text,
            }),
      actions,
    });
  });
  return banners;
}

/**
 * The large-graph warning (P1-110): how much of the graph is shown, counting member rows in the
 * views with class cards, that the module graph's line budget collapsed packages, or that
 * collapsing could not get below hearback.graph.maxNodes.
 */
export function sizeBanner(size: GraphSize, cards: boolean): BannerModel | undefined {
  if (!size.warning) {
    return undefined;
  }
  const values = {
    shown: String(size.shown),
    total: String(size.total),
    maxNodes: String(size.maxNodes),
    lines: String(size.lines?.limit ?? 0),
  };
  let text: string;
  if (size.shown > size.maxNodes) {
    text = l10n.t(
      'The graph shows {shown} nodes, more than hearback.graph.maxNodes ({maxNodes}), because it has too few groups to collapse.',
      values,
    );
  } else if ((size.lines?.collapsed ?? 0) > 0) {
    text = l10n.t(
      'Showing {shown} of {total} nodes: packages with many imports are collapsed to draw at most {lines} edges (hearback.graph.maxNodes: {maxNodes}). Expand a package to see its modules.',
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

/** What the banner list shows, in order, and how many diagnostics its button would add. */
export interface ShownBanners {
  readonly shown: readonly BannerModel[];
  readonly more: number;
}

/**
 * What the banner list shows: the host's failure, the progress, the comparison and the size
 * warning; then the pinned diagnostics (D-M5-1's notice), which never fold; then the first
 * MAX_DIAGNOSTIC_BANNERS of the other diagnostics, or all of them once the user asked (`all`).
 */
export function shownBanners(
  banners: readonly BannerModel[],
  diagnostics: readonly BannerModel[],
  all: boolean,
): ShownBanners {
  const pinned = diagnostics.filter((banner) => banner.pinned === true);
  const others = diagnostics.filter((banner) => banner.pinned !== true);
  const listed = all ? others : others.slice(0, MAX_DIAGNOSTIC_BANNERS);
  return { shown: [...banners, ...pinned, ...listed], more: others.length - listed.length };
}

export interface BannerListProps extends ShownBanners {
  /**
   * 'Show N more messages': the page then shows every diagnostic of the shown document, and the
   * next document starts with the first MAX_DIAGNOSTIC_BANNERS again.
   */
  readonly onShowMore: () => void;
}

export function BannerList({ shown, more, onShowMore }: BannerListProps) {
  if (shown.length === 0 && more === 0) {
    return null;
  }
  return (
    <div className="banners">
      {shown.map((banner) => (
        <BannerView key={banner.key} banner={banner} />
      ))}
      {more > 0 ? (
        <button type="button" className="banner__more" onClick={onShowMore}>
          {more === 1
            ? l10n.t('Show 1 more message')
            : l10n.t('Show {count} more messages', { count: String(more) })}
        </button>
      ) : null}
    </div>
  );
}
