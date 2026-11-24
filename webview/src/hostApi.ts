// The only place that touches the VS Code webview API. Everything else receives a HostApi, which
// tests replace with a fake.
import type { WebviewToHostMessage } from '../../src/shared/webviewProtocol';

/** What the app needs from the extension host. */
export interface HostApi {
  postMessage(message: WebviewToHostMessage): void;
  /**
   * The state the page saved with setState, or undefined. VS Code keeps it while the panel exists,
   * also while it is hidden and its page is destroyed (no retainContextWhenHidden).
   */
  getState(): unknown;
  /** Replaces the saved state; it must survive JSON serialization. */
  setState(state: unknown): void;
}

/** The part of the object acquireVsCodeApi() returns that Hearback uses. */
interface VsCodeApi {
  postMessage(message: unknown): void;
  getState(): unknown;
  setState(state: unknown): unknown;
}

/**
 * Injected by VS Code into every webview with scripts enabled. A second call per page load throws,
 * so it is declared here, in module scope, and not as a global.
 */
declare function acquireVsCodeApi(): VsCodeApi;

let host: HostApi | undefined;

/** Returns the page's VS Code API handle, acquiring it on first use. */
export function getHostApi(): HostApi {
  if (host === undefined) {
    const api = acquireVsCodeApi();
    host = {
      postMessage: (message) => {
        api.postMessage(message);
      },
      getState: () => api.getState(),
      setState: (state) => {
        api.setState(state);
      },
    };
  }
  return host;
}
