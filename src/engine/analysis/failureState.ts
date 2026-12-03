// Why an analysis produced no result, and what the panel's banner offers for it.
// vscode-free: the localized texts live in editorAdapters.ts, the banner itself in the webview.
import type { AnalysisFailureKind, FailureBanner } from '../../shared/webviewProtocol';
import { EngineRequestFailure, type EngineStartFailureKind } from '../engineConnection';
import type { EngineFailure } from '../engineService';

// The failure kinds and the banner are part of the webview contract and defined there once, so
// the host cannot send a banner that the page's guard rejects.
export type { AnalysisFailureKind, FailureBanner };

export interface AnalysisFailure {
  readonly kind: AnalysisFailureKind;
  /** English, for the log. */
  readonly message: string;
  /** Why no engine could run, for the localized text (src/engine/messages.ts). */
  readonly engineFailure?: EngineFailure;
  /** Why the running engine gave no result. */
  readonly requestFailure?: EngineRequestFailure;
  /** The timeout that passed, for timeout. */
  readonly timeoutMs?: number;
  /** An engineError: the request was too large to send (RequestTooLargeError). */
  readonly tooLarge?: { readonly bytes: number; readonly limit: number };
}

/**
 * A request whose params, as JSON, exceed the host's limit. It is not sent: a message above the
 * engine's 64 MiB limit would stop the engine as a protocol error.
 */
export class RequestTooLargeError extends Error {
  constructor(
    readonly method: string,
    readonly bytes: number,
    readonly limit: number,
  ) {
    super(
      `${method} was not sent: its params take ${String(bytes)} bytes, more than the limit of ${String(limit)} bytes.`,
    );
    this.name = 'RequestTooLargeError';
  }
}

const START_FAILURE_KINDS: Readonly<Record<EngineStartFailureKind, AnalysisFailureKind>> = {
  // The interpreter cannot run the engine: choosing another one is the fix.
  spawnFailed: 'noInterpreter',
  pythonTooOld: 'noInterpreter',
  exitedDuringStartup: 'crashed',
  startupTimeout: 'crashed',
  // The installation is broken or mismatched; a retry will not help, the log says why.
  bootstrapFailed: 'engineError',
  protocolMismatch: 'engineError',
  initializeFailed: 'engineError',
};

/**
 * The reason inside an EngineUnavailableError (src/engine/engineService.ts), recognized by name so
 * that this module does not load the vscode module.
 */
export function unavailableReason(error: unknown): EngineFailure | undefined {
  if (error instanceof Error && error.name === 'EngineUnavailableError' && 'failure' in error) {
    return (error as { readonly failure: EngineFailure }).failure;
  }
  return undefined;
}

function engineFailureKind(failure: EngineFailure): AnalysisFailureKind {
  switch (failure.kind) {
    case 'noInterpreter':
    case 'settingUnusable':
      return 'noInterpreter';
    case 'crashLoop':
      return 'crashLoop';
    case 'start':
      return START_FAILURE_KINDS[failure.error.kind];
  }
}

function engineFailureMessage(failure: EngineFailure): string {
  switch (failure.kind) {
    case 'noInterpreter':
      return 'No usable Python interpreter was found.';
    case 'settingUnusable':
      return 'The interpreter in hearback.engine.pythonPath cannot be used.';
    case 'crashLoop':
      return 'The engine crashed repeatedly; automatic starts are paused.';
    case 'start':
      return `The engine could not start (${failure.error.kind}): ${failure.error.message}`;
  }
}

/** Classifies whatever an analysis request failed with. */
export function classifyFailure(error: unknown, timeoutMs?: number): AnalysisFailure {
  const engineFailure = unavailableReason(error);
  if (engineFailure) {
    return {
      kind: engineFailureKind(engineFailure),
      message: engineFailureMessage(engineFailure),
      engineFailure,
    };
  }
  if (error instanceof RequestTooLargeError) {
    return {
      kind: 'engineError',
      message: error.message,
      tooLarge: { bytes: error.bytes, limit: error.limit },
    };
  }
  if (error instanceof EngineRequestFailure) {
    switch (error.kind) {
      case 'timeout':
        return {
          kind: 'timeout',
          message: error.message,
          requestFailure: error,
          ...(timeoutMs === undefined ? {} : { timeoutMs }),
        };
      case 'unavailable':
        return { kind: 'crashed', message: error.message, requestFailure: error };
      case 'engineError':
        return { kind: 'engineError', message: error.message, requestFailure: error };
      case 'cancelled':
        return { kind: 'cancelled', message: error.message, requestFailure: error };
    }
  }
  return {
    kind: 'engineError',
    message: error instanceof Error ? error.message : String(error),
  };
}

/**
 * The banner for a failure: what the panel shows. Every failure keeps the previous document
 * visible under the banner (the last graph stays); the webview localizes the banner by kind.
 */
export function failureBanner(failure: AnalysisFailure): FailureBanner {
  return {
    kind: failure.kind,
    retry: failure.kind === 'crashLoop' ? 'restartEngine' : 'rerun',
    selectInterpreter: failure.kind === 'noInterpreter',
  };
}

/**
 * Whether a failure gets a notification: only when a user action triggered the request,
 * and never for a cancellation. Background work reports through banners and the log.
 */
export function notifiesUser(failure: AnalysisFailure, userAction: boolean): boolean {
  return userAction && failure.kind !== 'cancelled';
}
