// The engine recovers from a crash (P1-024, WP26). The test reads the engine's process id through
// hearback._test.engineStatus and kills the process, as a crash would end it. The engine service
// notices the unexpected exit, records the crash in its restart policy and starts a new process;
// running the view again shows its graph from the new process. hearback._test.resetRestartPolicy
// then forgets the crash, so that the suites after this one cannot run into a crash loop. The
// crashing fake engine of src/engine/analysis/analysisClient.test.ts covers the requests in flight.
import * as assert from 'node:assert';
import * as vscode from 'vscode';
import {
  command,
  cursorAt,
  fixtureUri,
  graphPanelState,
  serialNow,
  shownAfter,
  waitFor,
  type Status,
} from './helpers';

const GET = 'py:retrying_client.RetryingClient.get';

/** Shows the class anatomy of RetryingClient.get through the Show command. */
async function showGet(description: string): Promise<void> {
  await cursorAt(17, 8);
  const after = await serialNow();
  await command('hearback.showClassAnatomy');
  await shownAfter(
    after,
    (document) => document.view === 'classAnatomy' && document.focus === GET,
    description,
  );
}

suite('Engine recovery (P1-024)', function () {
  this.timeout(120_000);

  suiteTeardown(async () => {
    // Whatever happened here, later suites get an engine without a crash history.
    await command('hearback._test.resetRestartPolicy');
    await vscode.window.showTextDocument(fixtureUri(), { preview: false });
    await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
  });

  test('a killed engine starts again, and the view works with the new process', async () => {
    await showGet('the class anatomy of get before the kill');
    // Start from a clean crash history, in case an earlier suite restarted the engine.
    await command('hearback._test.resetRestartPolicy');
    const before = await command<Status>('hearback._test.engineStatus');
    assert.strictEqual(before.state, 'running', JSON.stringify(before.failure));
    const pid = before.pid;
    assert.ok(pid !== undefined && pid > 0, JSON.stringify(before));

    process.kill(pid, 'SIGKILL');
    // The service sees the exit, records the crash and, about a second later, starts a new
    // process: wait for that state, not for the gap between the two, which a slow poll can miss.
    let last: Status | undefined;
    try {
      await waitFor(
        async () => {
          last = await command<Status>('hearback._test.engineStatus');
          return last.state === 'running' &&
            last.recentCrashes === 1 &&
            last.pid !== undefined &&
            last.pid !== pid
            ? true
            : undefined;
        },
        30_000,
        'a new engine process after the kill, with the crash recorded',
      );
    } catch (error) {
      throw new Error(`${String(error)}; last: ${JSON.stringify(last)}`, { cause: error });
    }

    // The view again: it gets its graph from a new process.
    await showGet('the class anatomy of get after the kill');
    const after = await command<Status>('hearback._test.engineStatus');
    assert.strictEqual(after.state, 'running', JSON.stringify(after.failure));
    assert.notStrictEqual(after.pid, pid);
    assert.strictEqual(after.recentCrashes, 1, JSON.stringify(after));
    const state = await graphPanelState();
    assert.deepStrictEqual(state.cspViolations, []);
    assert.deepStrictEqual(state.errors, []);

    // The restart policy forgets the crash.
    const reset = await command<{ state: string; recentCrashes: number }>(
      'hearback._test.resetRestartPolicy',
    );
    assert.deepStrictEqual(reset, { state: 'running', recentCrashes: 0 });
  });
});
