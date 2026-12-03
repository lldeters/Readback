import { describe, expect, expectTypeOf, it, vi } from 'vitest';
import {
  isHostToWebviewMessage,
  type AnalysisFailureKind as WebviewFailureKind,
  type FailureBanner as WebviewFailureBanner,
} from '../../shared/webviewProtocol';
import {
  EngineRequestFailure,
  EngineStartFailure,
  type EngineStartFailureKind,
} from '../engineConnection';
import type { ResolutionResult } from '../interpreter/types';
import {
  RequestTooLargeError,
  classifyFailure,
  failureBanner,
  notifiesUser,
  unavailableReason,
  type AnalysisFailure,
  type AnalysisFailureKind,
} from './failureState';

// engineService.ts loads the Python extension's CommonJS facade, which requires the real vscode.
vi.mock('@vscode/python-extension', () => ({
  PythonExtension: { api: () => Promise.reject(new Error('not installed')) },
}));
const { EngineUnavailableError } = await import('../engineService');

const resolution: ResolutionResult = {
  trusted: true,
  blockedBySetting: false,
  attempts: [],
  interpreter: undefined,
};

describe('classifyFailure', () => {
  it('recognizes the service error without importing it', () => {
    const failure = { kind: 'noInterpreter', resolution } as const;
    expect(unavailableReason(new EngineUnavailableError(failure))).toBe(failure);
    expect(unavailableReason(new Error('other'))).toBeUndefined();
    expect(unavailableReason('text')).toBeUndefined();
  });

  it('maps every reason why no engine could run', () => {
    const cases: [ConstructorParameters<typeof EngineUnavailableError>[0], AnalysisFailureKind][] =
      [
        [{ kind: 'noInterpreter', resolution }, 'noInterpreter'],
        [{ kind: 'settingUnusable', resolution }, 'noInterpreter'],
        [
          {
            kind: 'crashLoop',
            lastExit: { code: 1, signal: null, expected: false, hung: false },
          },
          'crashLoop',
        ],
      ];
    for (const [failure, kind] of cases) {
      const classified = classifyFailure(new EngineUnavailableError(failure));
      expect(classified).toMatchObject({ kind, engineFailure: failure });
      expect(classified.message).not.toBe('');
    }
  });

  it('maps every start failure', () => {
    const expected: Record<EngineStartFailureKind, AnalysisFailureKind> = {
      spawnFailed: 'noInterpreter',
      pythonTooOld: 'noInterpreter',
      exitedDuringStartup: 'crashed',
      startupTimeout: 'crashed',
      bootstrapFailed: 'engineError',
      protocolMismatch: 'engineError',
      initializeFailed: 'engineError',
    };
    for (const [kind, analysisKind] of Object.entries(expected)) {
      const error = new EngineStartFailure(kind as EngineStartFailureKind, 'English detail');
      const classified = classifyFailure(
        new EngineUnavailableError({ kind: 'start', error, resolution }),
      );
      expect(classified.kind, kind).toBe(analysisKind);
      expect(classified.message).toContain('English detail');
    }
  });

  it('maps every request failure', () => {
    const timeout = new EngineRequestFailure('timeout', 'timed out');
    expect(classifyFailure(timeout, 30_000)).toEqual({
      kind: 'timeout',
      message: 'timed out',
      requestFailure: timeout,
      timeoutMs: 30_000,
    });
    expect(classifyFailure(timeout)).not.toHaveProperty('timeoutMs');
    const kinds = {
      unavailable: 'crashed',
      engineError: 'engineError',
      cancelled: 'cancelled',
    } as const;
    for (const [kind, analysisKind] of Object.entries(kinds)) {
      const error = new EngineRequestFailure(kind as keyof typeof kinds, 'English');
      expect(classifyFailure(error)).toEqual({
        kind: analysisKind,
        message: 'English',
        requestFailure: error,
      });
    }
  });

  it('reports a request that was too large to send as an engine error', () => {
    const error = new RequestTooLargeError('python/moduleGraph', 60_000_000, 50_331_648);
    expect(classifyFailure(error)).toEqual({
      kind: 'engineError',
      message:
        'python/moduleGraph was not sent: its params take 60000000 bytes, more than the limit of 50331648 bytes.',
      tooLarge: { bytes: 60_000_000, limit: 50_331_648 },
    });
  });

  it('treats anything else as an engine error', () => {
    expect(classifyFailure(new Error('disposed'))).toEqual({
      kind: 'engineError',
      message: 'disposed',
    });
    expect(classifyFailure('odd')).toEqual({ kind: 'engineError', message: 'odd' });
  });
});

describe('failureBanner', () => {
  it('offers Retry, a restart for a crash loop and Select Interpreter… without Python', () => {
    const banner = (kind: AnalysisFailureKind) => failureBanner({ kind, message: '' });
    expect(banner('noInterpreter')).toEqual({
      kind: 'noInterpreter',
      retry: 'rerun',
      selectInterpreter: true,
    });
    expect(banner('crashLoop')).toEqual({
      kind: 'crashLoop',
      retry: 'restartEngine',
      selectInterpreter: false,
    });
    for (const kind of ['crashed', 'timeout', 'engineError', 'cancelled'] as const) {
      expect(banner(kind)).toEqual({ kind, retry: 'rerun', selectInterpreter: false });
    }
  });

  it('uses the types of the webview protocol, not types of its own', () => {
    // Checked by the typecheck: a kind or a banner field that only the host knew would fail here.
    expectTypeOf<AnalysisFailure['kind']>().toEqualTypeOf<WebviewFailureKind>();
    expectTypeOf(failureBanner).returns.toEqualTypeOf<WebviewFailureBanner>();
  });

  it('builds only banners that the page accepts', () => {
    // Complete at compile time: a new kind has to be listed here, and its banner has to pass the
    // page's guard, which would otherwise drop the whole setBanner message.
    const kinds: Readonly<Record<AnalysisFailureKind, true>> = {
      noInterpreter: true,
      crashed: true,
      crashLoop: true,
      timeout: true,
      engineError: true,
      cancelled: true,
    };
    for (const kind of Object.keys(kinds) as AnalysisFailureKind[]) {
      const message = { type: 'setBanner', banner: failureBanner({ kind, message: '' }) };
      expect(isHostToWebviewMessage(message), kind).toBe(true);
    }
  });
});

describe('notifiesUser', () => {
  it('notifies only failed user actions, never cancellations', () => {
    expect(notifiesUser({ kind: 'timeout', message: '' }, true)).toBe(true);
    expect(notifiesUser({ kind: 'timeout', message: '' }, false)).toBe(false);
    expect(notifiesUser({ kind: 'cancelled', message: '' }, true)).toBe(false);
  });
});
