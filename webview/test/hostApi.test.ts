import { afterEach, describe, expect, it, vi } from 'vitest';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe('getHostApi', () => {
  it('acquires the VS Code API exactly once and forwards messages', async () => {
    const postMessage = vi.fn();
    const acquireVsCodeApi = vi.fn(() => ({ postMessage, getState: vi.fn(), setState: vi.fn() }));
    vi.stubGlobal('acquireVsCodeApi', acquireVsCodeApi);
    const { getHostApi } = await import('../src/hostApi');

    const first = getHostApi();
    const second = getHostApi();
    first.postMessage({ type: 'ready' });
    second.postMessage({ type: 'workerReady', roundTripMs: 1 });

    expect(acquireVsCodeApi).toHaveBeenCalledTimes(1);
    expect(second).toBe(first);
    expect(postMessage.mock.calls).toEqual([
      [{ type: 'ready' }],
      [{ type: 'workerReady', roundTripMs: 1 }],
    ]);
  });

  it('reads and writes the saved state through the same API', async () => {
    let saved: unknown = { restored: true };
    const api = {
      postMessage: vi.fn(),
      getState: vi.fn(() => saved),
      setState: vi.fn((state: unknown) => {
        saved = state;
        return state;
      }),
    };
    vi.stubGlobal(
      'acquireVsCodeApi',
      vi.fn(() => api),
    );
    const { getHostApi } = await import('../src/hostApi');
    const host = getHostApi();
    expect(host.getState()).toEqual({ restored: true });
    host.setState({ v: 1 });
    expect(api.setState).toHaveBeenCalledExactlyOnceWith({ v: 1 });
    expect(host.getState()).toEqual({ v: 1 });
  });
});
