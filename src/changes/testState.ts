// hearback._test.changeTrackerState (not contributed): the change tracker's state for the
// integration tests. The plain state read is available in every mode. Acting on the tracker, that
// is acquiring Git ({ start: true }) or reading a base through git show ({ baseOf, dirty }), is
// honored only in ExtensionMode.Test (D19). vscode-free.
import type { BaseLookup, ChangeTracker, ChangeTrackerState } from './changeTracker';

export interface ChangeTrackerTestOptions {
  /** Acquire Git like a view request does, and wait for it to settle. */
  readonly start?: unknown;
  /** A file whose base to add, as baseFor() gives it. */
  readonly baseOf?: unknown;
  /** With baseOf: whether the file has unsaved changes. */
  readonly dirty?: unknown;
}

export type ChangeTrackerTestState = ChangeTrackerState & { readonly base?: BaseLookup };

export async function changeTrackerTestState(
  tracker: Pick<ChangeTracker, 'ready' | 'state' | 'baseFor'>,
  options: ChangeTrackerTestOptions | undefined,
  testMode: boolean,
): Promise<ChangeTrackerTestState> {
  if (!testMode) {
    return tracker.state();
  }
  if (options?.start === true) {
    await tracker.ready();
  }
  const file = options?.baseOf;
  const base =
    typeof file === 'string'
      ? await tracker.baseFor(file, { dirty: options?.dirty === true })
      : undefined;
  return { ...tracker.state(), ...(base === undefined ? {} : { base }) };
}
