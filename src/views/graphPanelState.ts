// Message handling and recorded state of the graph panel, kept free of 'vscode' so it can be
// unit-tested. src/views/graphPanel.ts applies each outcome: it stores the state, writes the log
// line, lets the panel controller (graphController.ts) send a loaded page what the panel shows,
// and hands the page's requests to it.
import { isExportFormat } from './exportPolicy';
import {
  EMPTY_GRAPH_MESSAGE,
  isWebviewToHostMessage,
  type CspViolation,
  type ExportFormat,
  type GraphPanelState,
  type LayoutReport,
  type SetGraphMessage,
  type WebviewToHostMessage,
} from '../shared/webviewProtocol';

/**
 * Upper bound for recorded CSP violations and errors, so a misbehaving page cannot grow the state
 * without limit. The earliest entries are kept because they usually show the cause; the log
 * receives every entry.
 */
export const MAX_RECORDED_ENTRIES = 50;

/** State while no graph panel exists. */
export const CLOSED_PANEL_STATE: GraphPanelState = Object.freeze({
  open: false,
  ready: false,
  workerReady: false,
  workerRoundTripMs: undefined,
  cspViolations: Object.freeze([]),
  errors: Object.freeze([]),
  layouts: 0,
  lastLayout: undefined,
  shownLayout: undefined,
  viewState: undefined,
  banners: undefined,
});

/** State of a freshly created panel whose page has not reported anything yet. */
export function openedPanelState(): GraphPanelState {
  return { ...CLOSED_PANEL_STATE, open: true };
}

/**
 * State once the panel is hidden: without retainContextWhenHidden VS Code destroys its page, and
 * shows a new one, which reports 'ready' again, when the panel becomes visible.
 */
export function hiddenPanelState(state: GraphPanelState): GraphPanelState {
  return {
    ...state,
    ready: false,
    workerReady: false,
    workerRoundTripMs: undefined,
    viewState: undefined,
    banners: undefined,
  };
}

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface LogLine {
  readonly level: LogLevel;
  readonly message: string;
}

/** The page's requests, which the panel controller carries out (or the export of WP25). */
export type PageRequest = Extract<
  WebviewToHostMessage,
  {
    readonly type:
      | 'openNode'
      | 'requestView'
      | 'navigate'
      | 'retry'
      | 'selectInterpreter'
      | 'openDiagnostic'
      | 'exportFile'
      | 'copyText'
      | 'compareWithLanguageServer'
      | 'openDiff';
  }
>;

export interface MessageOutcome {
  readonly state: GraphPanelState;
  readonly log: LogLine;
  /** The page (re)loaded ('ready'): it needs what the panel shows. */
  readonly loaded?: true;
  /** A request of the page. */
  readonly request?: PageRequest;
  /**
   * An exportFile or copyText message that the guard refused, with the format its exportDone
   * names: the page that waits for that answer gets it, as failed, at once (ADR 019).
   */
  readonly refusedExport?: RefusedExport;
}

/** An export of the page that its message's guard refused (MessageOutcome.refusedExport). */
export interface RefusedExport {
  readonly type: 'exportFile' | 'copyText';
  readonly format: ExportFormat;
}

/**
 * Validates one message from the page (untrusted input) and computes the resulting state.
 * `current` is the last graph the panel sent, whose serial its first layout repeats.
 */
export function handleWebviewMessage(
  state: GraphPanelState,
  message: unknown,
  current: SetGraphMessage = EMPTY_GRAPH_MESSAGE,
): MessageOutcome {
  if (!isWebviewToHostMessage(message)) {
    const refused = refusedExport(message);
    return refused === undefined
      ? {
          state,
          log: {
            level: 'warn',
            message: `Graph view: dropped an invalid message (${describeInvalid(message)}).`,
          },
        }
      : {
          state,
          refusedExport: refused,
          log: {
            level: 'warn',
            message: `Graph view: dropped an invalid message (type "${refused.type}") and answered that the export failed.`,
          },
        };
  }
  switch (message.type) {
    case 'ready':
      // A (re)loaded page starts a new worker and lays out again, so earlier results no longer
      // apply. The layout count goes on, so that a test can wait for the next layout whenever
      // the page reloads.
      return {
        state: {
          ...state,
          ready: true,
          workerReady: false,
          workerRoundTripMs: undefined,
          lastLayout: undefined,
          viewState: undefined,
          banners: undefined,
        },
        loaded: true,
        log: { level: 'debug', message: 'Graph view: page ready.' },
      };
    case 'workerReady':
      return {
        state: { ...state, workerReady: true, workerRoundTripMs: message.roundTripMs },
        log: {
          level: 'info',
          message: `Graph view: layout worker ready (round trip ${formatMilliseconds(message.roundTripMs)} ms).`,
        },
      };
    case 'workerError':
      return {
        state: {
          ...state,
          workerReady: false,
          workerRoundTripMs: undefined,
          errors: append(state.errors, `Layout worker: ${message.message}`),
        },
        log: {
          level: 'error',
          message: `Graph view: layout worker failed: ${oneLine(message.message)}`,
        },
      };
    case 'cspViolation': {
      const violation: CspViolation = {
        directive: message.directive,
        blockedUri: message.blockedUri,
      };
      const blocked = message.blockedUri === '' ? 'a resource' : oneLine(message.blockedUri);
      return {
        state: { ...state, cspViolations: append(state.cspViolations, violation) },
        log: {
          level: 'warn',
          message: `Graph view: the Content Security Policy blocked ${blocked} (${oneLine(message.directive)}).`,
        },
      };
    }
    case 'error':
      return {
        state: { ...state, errors: append(state.errors, message.message) },
        log: { level: 'error', message: `Graph view: ${oneLine(message.message)}` },
      };
    case 'layoutDone': {
      const report: LayoutReport = {
        layoutMs: message.layoutMs,
        cached: message.cached,
        ...(message.firstViewMs === undefined ? {} : { firstViewMs: message.firstViewMs }),
        ...(message.longTasks === undefined ? {} : { longTasks: [...message.longTasks] }),
        ...(message.serial === undefined ? {} : { serial: message.serial }),
      };
      const how = message.cached
        ? 'from the layout cache'
        : `in ${formatMilliseconds(message.layoutMs)} ms`;
      return {
        state: {
          ...state,
          layouts: state.layouts + 1,
          lastLayout: report,
          shownLayout: shownLayout(state.shownLayout, report, current.serial),
        },
        log: { level: 'debug', message: `Graph view: laid out ${how}.` },
      };
    }
    case 'viewState':
      // Sent in test mode only; the integration tests read it (P1-117).
      return {
        state: {
          ...state,
          viewState: {
            filters: { ...message.filters, hiddenEdgeKinds: [...message.filters.hiddenEdgeKinds] },
            viewport: message.viewport === null ? null : { ...message.viewport },
          },
        },
        log: { level: 'debug', message: 'Graph view: view state reported (test mode).' },
      };
    case 'banners':
      // Sent in test mode only; the integration tests read it (P1-025).
      return {
        state: { ...state, banners: [...message.banners] },
        log: { level: 'debug', message: 'Graph view: banners reported (test mode).' },
      };
    case 'openNode':
    case 'requestView':
    case 'navigate':
    case 'retry':
    case 'selectInterpreter':
    case 'openDiagnostic':
    case 'exportFile':
    case 'copyText':
    case 'compareWithLanguageServer':
    case 'openDiff':
      return {
        state,
        request: message,
        log: { level: 'debug', message: `Graph view: the page asks for '${message.type}'.` },
      };
  }
}

/**
 * The export a refused message asked for, if its answer can name the format: exportDone carries
 * only the format, and a copy is always Mermaid. Without a known format the page could not match
 * an answer, so there is none.
 */
function refusedExport(value: unknown): RefusedExport | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return undefined;
  }
  const { type, format } = value as Record<string, unknown>;
  if (type === 'copyText') {
    return { type, format: 'mermaid' };
  }
  return type === 'exportFile' && isExportFormat(format) ? { type, format } : undefined;
}

/**
 * The first layout of the document the host shows: the one recorded for its serial, else this
 * report if it is for that serial. A document without a serial has none.
 */
function shownLayout(
  recorded: LayoutReport | undefined,
  report: LayoutReport,
  serial: number | undefined,
): LayoutReport | undefined {
  if (serial === undefined) {
    return undefined;
  }
  if (recorded?.serial === serial) {
    return recorded;
  }
  return report.serial === serial ? report : undefined;
}

function append<T>(entries: readonly T[], entry: T): readonly T[] {
  return entries.length >= MAX_RECORDED_ENTRIES ? entries : [...entries, entry];
}

// Text from the page goes into the log; line breaks and control characters would let it forge
// additional log lines.
function oneLine(text: string): string {
  return text.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ');
}

function formatMilliseconds(milliseconds: number): string {
  return milliseconds < 10 ? milliseconds.toFixed(1) : String(Math.round(milliseconds));
}

// Describes a rejected message without echoing its (possibly large) content.
function describeInvalid(value: unknown): string {
  if (value === null) {
    return 'null';
  }
  if (Array.isArray(value)) {
    return 'an array';
  }
  if (typeof value !== 'object') {
    return `a ${typeof value}`;
  }
  const type = (value as Record<string, unknown>).type;
  return typeof type === 'string'
    ? `type "${oneLine(type).slice(0, 40)}"`
    : 'an object without a string type';
}
