// Message handling and recorded state of the graph panel, kept free of 'vscode' so it can be
// unit-tested. src/views/graphPanel.ts applies each outcome: it stores the state, writes the log
// line and posts the reply.
import {
  EMPTY_GRAPH_MESSAGE,
  isWebviewToHostMessage,
  type CspViolation,
  type GraphPanelState,
  type HostToWebviewMessage,
  type LayoutReport,
  type SetGraphMessage,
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
  };
}

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface LogLine {
  readonly level: LogLevel;
  readonly message: string;
}

export interface MessageOutcome {
  readonly state: GraphPanelState;
  readonly log: LogLine;
  /** Message to post back to the page, if any. */
  readonly reply: HostToWebviewMessage | undefined;
}

/**
 * Validates one message from the page (untrusted input) and computes the resulting state.
 * `current` is the graph the panel shows; a (re)loaded page gets it in reply to 'ready'.
 */
export function handleWebviewMessage(
  state: GraphPanelState,
  message: unknown,
  current: SetGraphMessage = EMPTY_GRAPH_MESSAGE,
): MessageOutcome {
  if (!isWebviewToHostMessage(message)) {
    return {
      state,
      reply: undefined,
      log: {
        level: 'warn',
        message: `Graph view: dropped an invalid message (${describeInvalid(message)}).`,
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
        },
        reply: current,
        log: { level: 'debug', message: 'Graph view: page ready.' },
      };
    case 'workerReady':
      return {
        state: { ...state, workerReady: true, workerRoundTripMs: message.roundTripMs },
        reply: undefined,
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
        reply: undefined,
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
        reply: undefined,
        log: {
          level: 'warn',
          message: `Graph view: the Content Security Policy blocked ${blocked} (${oneLine(message.directive)}).`,
        },
      };
    }
    case 'error':
      return {
        state: { ...state, errors: append(state.errors, message.message) },
        reply: undefined,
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
        reply: undefined,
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
        reply: undefined,
        log: { level: 'debug', message: 'Graph view: view state reported (test mode).' },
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
      // Valid requests that the panel controller of the next work packages carries out.
      return {
        state,
        reply: undefined,
        log: { level: 'debug', message: `Graph view: '${message.type}' is not handled yet.` },
      };
  }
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
