import { describe, expect, it, vi } from 'vitest';
import type { ChangeTracker } from './changeTracker';
import { changeTrackerTestState } from './testState';

function fakeTracker() {
  return {
    ready: vi.fn<ChangeTracker['ready']>(() => Promise.resolve(true)),
    state: vi.fn<ChangeTracker['state']>(() => ({ status: 'idle', repositories: [] })),
    baseFor: vi.fn<ChangeTracker['baseFor']>(() =>
      Promise.resolve({ kind: 'unchanged', revision: 'abc' }),
    ),
  };
}

describe('hearback._test.changeTrackerState', () => {
  it('only reads the state outside ExtensionMode.Test', async () => {
    const tracker = fakeTracker();
    await expect(
      changeTrackerTestState(tracker, { start: true, baseOf: '/repo/a.py', dirty: true }, false),
    ).resolves.toEqual({ status: 'idle', repositories: [] });
    // Neither Git is acquired nor a base read.
    expect(tracker.ready).not.toHaveBeenCalled();
    expect(tracker.baseFor).not.toHaveBeenCalled();
  });

  it('acquires Git and reads a base in ExtensionMode.Test', async () => {
    const tracker = fakeTracker();
    await expect(
      changeTrackerTestState(tracker, { start: true, baseOf: '/repo/a.py', dirty: true }, true),
    ).resolves.toEqual({
      status: 'idle',
      repositories: [],
      base: { kind: 'unchanged', revision: 'abc' },
    });
    expect(tracker.ready).toHaveBeenCalledTimes(1);
    expect(tracker.baseFor).toHaveBeenCalledWith('/repo/a.py', { dirty: true });
  });

  it('ignores options of the wrong type', async () => {
    const tracker = fakeTracker();
    await changeTrackerTestState(tracker, { start: 'yes', baseOf: 42 }, true);
    expect(tracker.ready).not.toHaveBeenCalled();
    expect(tracker.baseFor).not.toHaveBeenCalled();
  });
});
