// Test hooks of the page (D19): actions the integration tests drive through the host's hidden
// test commands. The page honors them only when the boot data has testMode.
import type { TestAction } from '../../src/shared/webviewProtocol';
import type { HostApi } from './hostApi';

/** Carries out a test action the way the user would trigger it. */
export function runTestAction(
  action: TestAction,
  shown: { hasNode(nodeId: string): boolean },
  host: Pick<HostApi, 'postMessage'>,
): void {
  // clickNode, the only action so far: like a click, which only exists on a node the page shows.
  if (shown.hasNode(action.nodeId)) {
    host.postMessage({ type: 'openNode', nodeId: action.nodeId, focusEditor: action.focusEditor });
  }
}
