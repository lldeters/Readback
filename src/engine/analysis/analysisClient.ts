// The one request layer between the views and the engine (ADR 012). vscode-free: the engine,
// the settings and the notifications come in through small ports that editorAdapters.ts and
// EngineService implement.
//
// Every request goes through the scheduler, so at most one is in flight and its deadline starts
// when it is sent. Params are built at dispatch from the settings current then, so a changed
// setting applies to the next request without a reload. Only user actions start the engine
// interactively and may show one notification; background work never shows a popup.
import { Emitter, type CancellationToken, type Event, type RequestType } from 'vscode-jsonrpc/node';
import type { AnalysisOptions, EngineErrorData } from '../../shared/generated/engineProtocol';
import type { Diagnostic } from '../../shared/generated/graph';
import { errorMessage, safeLogger, type Logger } from '../../util/log';
import { EngineRequestFailure, type RequestOptions } from '../engineConnection';
import { ANALYSIS_SETTINGS, readAnalysisSettings, type AnalysisSettings } from '../settings';
import {
  RequestTooLargeError,
  classifyFailure,
  notifiesUser,
  type AnalysisFailure,
} from './failureState';
import type { AnalysisParams, AnalysisRequestType, AnalysisResult } from './requests';
import {
  RulesFileReader,
  rulesFileDiagnostic,
  type RulesFileProblem,
  type RulesFileResult,
} from './rulesFile';
import { Scheduler, type DropReason, type JobOutcome, type Priority } from './scheduler';

/**
 * The largest params a request carries, as JSON: well below the engine's 64 MiB message limit
 * (MAX_CONTENT_LENGTH in engine/hearback_engine/rpc.py), whose excess stops the engine. The
 * payload budgets (fileSet.ts) keep workspace-wide requests far below it; this is the last guard.
 */
export const MAX_REQUEST_BYTES = 48 * 1024 * 1024;

/** The part of EngineConnection the client uses. */
export interface AnalysisConnection {
  request<P, R>(
    type: RequestType<P, R, EngineErrorData>,
    params: P,
    options: RequestOptions,
  ): Promise<R>;
}

/** The part of EngineService the client uses. */
export interface EngineAccess {
  /** The running engine, started if needed; interactive only for user actions (ADR 011). */
  ensureStarted(options: { readonly interactive: boolean }): Promise<AnalysisConnection>;
  /** hearback.engine.timeoutMs, the single per-request timeout. */
  timeoutMs(): number;
}

export interface SettingsSource {
  /** A hearback.* value (key without the prefix), for the folder when one is given. */
  get(key: string, folder: string | undefined): unknown;
}

export interface FailureNotifier {
  /** One notification for a failed user action, with retry as its Retry action. */
  notify(failure: AnalysisFailure, retry: (() => void) | undefined): void;
}

/** Requests coalesce per key: who asks, for which view, root and file. */
export interface RequestKey {
  /** E.g. panel, tree or index. */
  readonly owner: string;
  /** The view or request kind, e.g. classAnatomy or indexFiles. */
  readonly view: string;
  readonly root?: string;
  readonly file?: string;
}

export function requestKey(key: RequestKey): string {
  return JSON.stringify([key.owner, key.view, key.root ?? '', key.file ?? '']);
}

function ownerOf(key: string): string | undefined {
  const parts: unknown = JSON.parse(key);
  return Array.isArray(parts) && typeof parts[0] === 'string' ? parts[0] : undefined;
}

export interface AnalysisRequest<P extends AnalysisParams, R extends AnalysisResult> {
  readonly type: AnalysisRequestType<P, R>;
  readonly key: RequestKey;
  readonly priority: Priority;
  /**
   * Whether the user triggered it (command, CodeLens, tree click, Retry): the engine may then ask
   * to confirm a workspace interpreter, and a failure shows one notification.
   */
  readonly userAction: boolean;
  /** The workspace folder whose resource settings apply; undefined outside every folder. */
  readonly folder?: string;
  /**
   * Builds the params at dispatch from the settings and documents current then; the client adds
   * options. P is inferred from type alone. TypeScript widens a literal returned here, such as
   * direction: 'outgoing', before it knows P: pass a typed value or write it `as const`.
   */
  readonly params: (settings: AnalysisSettings) => NoInfer<Omit<P, 'options'>>;
  /** The notification's Retry action for a failed user action. */
  readonly retry?: () => void;
}

export type AnalysisOutcome<R> =
  | {
      readonly status: 'ok';
      readonly result: R;
      /** Problems the host found, such as rules-file-invalid; the panel shows them too. */
      readonly hostDiagnostics: readonly Diagnostic[];
    }
  | { readonly status: 'dropped'; readonly reason: DropReason }
  | { readonly status: 'failed'; readonly failure: AnalysisFailure };

export interface AnalysisHandle<R> {
  /** Settles once; never rejects. A dropped request's late result is ignored. */
  readonly outcome: Promise<AnalysisOutcome<R>>;
  cancel(): void;
}

export interface SettingsChange {
  /** The full names of the analysis settings that changed. */
  readonly settings: readonly string[];
}

export interface AnalysisClientPorts {
  readonly engine: EngineAccess;
  readonly settings: SettingsSource;
  readonly notifier: FailureNotifier;
  readonly log: Logger;
  readonly rules?: RulesFileReader;
  /**
   * A rules-file problem in the display language, for the detail of its rules-file-invalid
   * diagnostic (P1-011); without it the detail stays English. The log always gets English.
   */
  readonly rulesProblemText?: (problem: RulesFileProblem) => string;
  /** MAX_REQUEST_BYTES unless a test sets another limit. */
  readonly maxRequestBytes?: number;
}

export interface AnalysisClientState {
  readonly inFlight: string | undefined;
  readonly busy: boolean;
  readonly queued: readonly string[];
}

interface Dispatched<R> {
  readonly result: R;
  readonly hostDiagnostics: readonly Diagnostic[];
}

function throwIfCancelled(token: CancellationToken, method: string): void {
  if (token.isCancellationRequested) {
    throw new EngineRequestFailure('cancelled', `${method} was cancelled before it was sent.`);
  }
}

export class AnalysisClient {
  private readonly scheduler = new Scheduler();
  private readonly rules: RulesFileReader;
  private readonly log: Logger;
  private readonly settingsEmitter = new Emitter<SettingsChange>();
  /** Fires when an analysis setting changed; open views request again. */
  readonly onDidChangeSettings: Event<SettingsChange> = this.settingsEmitter.event;

  constructor(private readonly ports: AnalysisClientPorts) {
    this.rules = ports.rules ?? new RulesFileReader();
    this.log = safeLogger(ports.log);
  }

  /** The analysis settings for a folder (or the window), as the next request would use them. */
  settings(folder: string | undefined): AnalysisSettings {
    return readAnalysisSettings((key) => this.ports.settings.get(key, folder));
  }

  request<P extends AnalysisParams, R extends AnalysisResult>(
    request: AnalysisRequest<P, R>,
  ): AnalysisHandle<R> {
    const key = requestKey(request.key);
    // The timeout of the latest dispatch, for the failure text.
    const sent: { timeoutMs?: number } = {};
    const job = this.scheduler.schedule<Dispatched<R>>({
      key,
      priority: request.priority,
      run: (token) => this.dispatch(request, token, sent),
    });
    return {
      outcome: job.outcome.then((outcome) => this.settle(request, outcome, sent.timeoutMs)),
      cancel: () => {
        job.cancel();
      },
    };
  }

  /** Drops every request of an owner, e.g. of a panel that was closed. */
  cancelOwner(owner: string): void {
    this.scheduler.cancelWhere((key) => ownerOf(key) === owner);
  }

  /**
   * Reports a configuration change (vscode.workspace.onDidChangeConfiguration). The next request
   * reads the settings anyway; the event lets open views request again.
   */
  configurationChanged(affects: (setting: string) => boolean): void {
    const changed = ANALYSIS_SETTINGS.filter((setting) => affects(setting));
    if (changed.length > 0) {
      this.log.info(`Analysis settings changed: ${changed.join(', ')}.`);
      this.settingsEmitter.fire({ settings: changed });
    }
  }

  state(): AnalysisClientState {
    const snapshot = this.scheduler.snapshot();
    return {
      inFlight: snapshot.inFlight?.key,
      busy: snapshot.busy,
      queued: snapshot.queued.map((entry) => entry.key),
    };
  }

  dispose(): void {
    this.scheduler.dispose();
    this.settingsEmitter.dispose();
  }

  private async dispatch<P extends AnalysisParams, R extends AnalysisResult>(
    request: AnalysisRequest<P, R>,
    token: CancellationToken,
    sent: { timeoutMs?: number },
  ): Promise<Dispatched<R>> {
    const method = request.type.method;
    const connection = await this.ports.engine.ensureStarted({ interactive: request.userAction });
    throwIfCancelled(token, method);
    const settings = this.settings(request.folder);
    const rules = await this.rules.read(settings.rulesFile, request.folder);
    throwIfCancelled(token, method);
    const hostDiagnostics: Diagnostic[] = [];
    if (rules.kind === 'invalid') {
      // Only the path and the problem: the contents are never logged.
      this.log.warn(`Side-effect rules not used: ${rules.diagnostic.message}`);
      hostDiagnostics.push(this.rulesDiagnostic(rules));
    }
    const options: AnalysisOptions = {
      useJedi: settings.useJedi,
      maxNodes: settings.maxNodes,
      ...(rules.kind === 'ok' ? { sideEffectRules: rules.source } : {}),
    };
    const params = { ...request.params(settings), options } as P;
    const limit = this.ports.maxRequestBytes ?? MAX_REQUEST_BYTES;
    const bytes = Buffer.byteLength(JSON.stringify(params), 'utf8');
    if (bytes > limit) {
      throw new RequestTooLargeError(method, bytes, limit);
    }
    const timeoutMs = this.ports.engine.timeoutMs();
    sent.timeoutMs = timeoutMs;
    this.log.debug(`${method} sent (${request.key.owner}, ${request.priority}).`);
    // The deadline starts here, at dispatch, not when the request was queued.
    const result = await connection.request(request.type, params, { token, timeoutMs });
    return { result, hostDiagnostics };
  }

  /** The rules-file-invalid diagnostic with its detail in the display language. */
  private rulesDiagnostic(rules: Extract<RulesFileResult, { kind: 'invalid' }>): Diagnostic {
    const text = this.ports.rulesProblemText;
    if (text === undefined) {
      return rules.diagnostic;
    }
    try {
      return rulesFileDiagnostic(rules.path, rules.problem, text(rules.problem));
    } catch (error) {
      this.log.error(`The rules-file problem could not be localized: ${errorMessage(error)}`);
      return rules.diagnostic;
    }
  }

  private settle<P extends AnalysisParams, R extends AnalysisResult>(
    request: AnalysisRequest<P, R>,
    outcome: JobOutcome<Dispatched<R>>,
    timeoutMs: number | undefined,
  ): AnalysisOutcome<R> {
    const method = request.type.method;
    switch (outcome.status) {
      case 'done':
        return { status: 'ok', ...outcome.value };
      case 'dropped':
        this.log.debug(`${method} dropped (${outcome.reason}).`);
        return outcome;
      case 'error': {
        const failure = classifyFailure(outcome.error, timeoutMs);
        if (failure.kind === 'cancelled') {
          this.log.debug(`${method} cancelled: ${failure.message}`);
        } else {
          this.log.warn(`${method} failed (${failure.kind}): ${failure.message}`);
        }
        if (notifiesUser(failure, request.userAction)) {
          try {
            this.ports.notifier.notify(failure, request.retry);
          } catch (error) {
            this.log.error(`Notification failed: ${errorMessage(error)}`);
          }
        }
        return { status: 'failed', failure };
      }
    }
  }
}
