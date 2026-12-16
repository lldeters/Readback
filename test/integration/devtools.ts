// Real key presses in the graph panel for the keyboard test (WP26, P1-115). .vscode-test.mjs
// starts the 'integration' and 'changes' labels' VS Code with --remote-debugging-port=0: Chromium
// chooses a loopback port when it starts and writes it, with its browser's id, to the file
// DevToolsActivePort that HEARBACK_DEVTOOLS_ACTIVE_PORT names. This client speaks the Chrome
// DevTools Protocol with the window over Node's own fetch and WebSocket: Input.dispatchKeyEvent
// goes to the workbench page and reaches the element that has the keyboard focus, as a key press
// of the user does (the page cannot tell it from one, unlike a script's synthetic event, which
// moves no focus), and Runtime.evaluate reads which element of the page has the focus. The
// 'changes' label chooses a view in the page's view switcher with it (chooseView()), the one way
// to open the state matrix, and the 'perf' label reads the page's too-large state (viewError()).
// Hearback's product code has no part in it. Not a test file: esbuild bundles it into the suite
// that imports it.
import * as assert from 'node:assert';
import { readFileSync } from 'node:fs';

/** A target of the DevTools endpoint: the workbench page or a webview's frame. */
interface TargetInfo {
  readonly targetId: string;
  readonly type: string;
  readonly url: string;
}

interface Reply {
  readonly id?: number;
  readonly result?: Record<string, unknown>;
  readonly error?: { readonly message: string };
}

/** What a page's focused element looks like, read in the page. */
export interface FocusedElement {
  readonly tag: string;
  readonly classes: readonly string[];
  /** data-id: a graph node's id. */
  readonly nodeId: string | null;
  readonly label: string | null;
  readonly text: string;
  /** An input's value. */
  readonly value: string | null;
  readonly expanded: string | null;
  readonly pressed: string | null;
  /** Whether the page's document has the focus. */
  readonly hasFocus: boolean;
}

/** A key of Input.dispatchKeyEvent. */
interface Key {
  readonly key: string;
  readonly code: string;
  readonly keyCode: number;
  /** The text a key press types (Enter's '\r'), which also activates a focused button. */
  readonly text?: string;
}

export const KEYS = {
  Tab: { key: 'Tab', code: 'Tab', keyCode: 9 },
  Enter: { key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' },
  Escape: { key: 'Escape', code: 'Escape', keyCode: 27 },
  ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 },
  ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
  ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
  ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
} as const satisfies Record<string, Key>;

/** Shift in Input.dispatchKeyEvent's modifiers. */
const SHIFT = 8;

/**
 * Reads the focused element of the page inside the webview: the frame of VS Code's webview host
 * holds the page in its iframe #active-frame, of the same origin. undefined when this frame holds
 * no Hearback page (its search field).
 */
const READ_FOCUS = `(() => {
  const frame = document.querySelector('iframe#active-frame');
  const inner = frame && frame.contentDocument;
  if (!inner || !inner.querySelector('.search__field')) {
    return undefined;
  }
  const element = inner.activeElement;
  if (!element) {
    return null;
  }
  return {
    tag: element.tagName,
    classes: Array.from(element.classList),
    nodeId: element.getAttribute('data-id'),
    label: element.getAttribute('aria-label'),
    text: (element.textContent || '').trim().slice(0, 200),
    value: 'value' in element ? String(element.value) : null,
    expanded: element.getAttribute('aria-expanded'),
    pressed: element.getAttribute('aria-pressed'),
    hasFocus: inner.hasFocus(),
  };
})()`;

/**
 * Reads the paragraphs of the view error that replaces the page's view (ViewError): null when a
 * Hearback page shows none, undefined when this frame holds no Hearback page.
 */
const READ_VIEW_ERROR = `(() => {
  const frame = document.querySelector('iframe#active-frame');
  const inner = frame && frame.contentDocument;
  if (!inner) {
    return undefined;
  }
  const error = inner.querySelector('.view-error');
  if (!error) {
    return inner.querySelector('.search__field') ? null : undefined;
  }
  return Array.from(error.querySelectorAll('p')).map((paragraph) =>
    (paragraph.textContent || '').trim(),
  );
})()`;

/** Reads a toolbar button of the page by its text: its aria-pressed and whether it is disabled. */
function readButton(text: string): string {
  return `(() => {
  const frame = document.querySelector('iframe#active-frame');
  const inner = frame && frame.contentDocument;
  if (!inner) {
    return undefined;
  }
  const button = Array.from(inner.querySelectorAll('button')).find(
    (candidate) => (candidate.textContent || '').trim() === ${JSON.stringify(text)},
  );
  return button ? { pressed: button.getAttribute('aria-pressed'), disabled: button.disabled } : null;
})()`;
}

/**
 * Chooses a view in the page's view switcher, the select whose options are the panel's views, as
 * a choice of the user does: its value changes and the page's change handler runs, which asks the
 * host for the view (requestView). The select is found by its option, not by its localized label.
 * Returns true once the choice is made (React then puts the select back to the shown view until
 * the host's answer arrives), null when the page has no enabled switcher, and undefined when this
 * frame holds no Hearback page.
 */
function chooseInSwitcher(view: string): string {
  return `(() => {
  const frame = document.querySelector('iframe#active-frame');
  const inner = frame && frame.contentDocument;
  if (!inner || !inner.querySelector('.search__field')) {
    return undefined;
  }
  const view = ${JSON.stringify(view)};
  const select = Array.from(inner.querySelectorAll('select')).find((candidate) =>
    Array.from(candidate.options).some((option) => option.value === view),
  );
  if (!select || select.disabled) {
    return null;
  }
  select.value = view;
  select.dispatchEvent(new inner.defaultView.Event('change', { bubbles: true }));
  return true;
})()`;
}

/**
 * What this window's Chromium wrote to DevToolsActivePort when it started: the port of its
 * DevTools endpoint and the path of its browser target (/devtools/browser/<id>).
 */
function activePort(): { readonly port: number; readonly browser: string } {
  const file = process.env.HEARBACK_DEVTOOLS_ACTIVE_PORT;
  assert.ok(file, 'HEARBACK_DEVTOOLS_ACTIVE_PORT is not set; run this label through vscode-test');
  const [port = '', browser = ''] = readFileSync(file, 'utf8').split(/\r?\n/);
  assert.ok(/^\d+$/.test(port) && browser.startsWith('/devtools/browser/'), `${file}: ${port}`);
  return { port: Number(port), browser };
}

/** The DevTools port of this VS Code window. */
export function devtoolsPort(): number {
  return activePort().port;
}

/** A connection to the window's DevTools endpoint, with the workbench page attached. */
export class DevTools {
  private serial = 0;
  private readonly waiting = new Map<number, (reply: Reply) => void>();

  private constructor(
    private readonly socket: WebSocket,
    private page = '',
  ) {
    socket.addEventListener('message', (event) => {
      const reply = JSON.parse(String(event.data)) as Reply;
      if (reply.id !== undefined) {
        this.waiting.get(reply.id)?.(reply);
        this.waiting.delete(reply.id);
      }
    });
  }

  /** Connects to the browser endpoint on the port and attaches to the workbench page. */
  static async connect(port: number): Promise<DevTools> {
    const response = await fetch(`http://127.0.0.1:${String(port)}/json/version`);
    const version = (await response.json()) as { webSocketDebuggerUrl?: string };
    assert.ok(version.webSocketDebuggerUrl, JSON.stringify(version));
    // The endpoint must be this window's: the browser its Chromium wrote to DevToolsActivePort.
    const active = activePort();
    if (active.port === port) {
      assert.strictEqual(
        new URL(version.webSocketDebuggerUrl).pathname,
        active.browser,
        `The DevTools endpoint on port ${String(port)} belongs to another browser.`,
      );
    }
    const socket = new WebSocket(version.webSocketDebuggerUrl);
    await new Promise<void>((resolve, reject) => {
      socket.addEventListener('open', () => {
        resolve();
      });
      socket.addEventListener('error', () => {
        reject(new Error(`The DevTools endpoint on port ${String(port)} refused the connection.`));
      });
    });
    const devtools = new DevTools(socket);
    const pages = (await devtools.targets()).filter((target) => target.type === 'page');
    const workbench =
      pages.find((target) => target.url.includes('workbench')) ??
      (pages.length === 1 ? pages[0] : undefined);
    assert.ok(workbench, JSON.stringify(pages));
    devtools.page = await devtools.attach(workbench.targetId);
    return devtools;
  }

  close(): void {
    this.socket.close();
  }

  /** Presses a key as the user does: down and up, in the element that has the focus. */
  async press(key: Key, shift = false): Promise<void> {
    const common = {
      key: key.key,
      code: key.code,
      windowsVirtualKeyCode: key.keyCode,
      nativeVirtualKeyCode: key.keyCode,
      modifiers: shift ? SHIFT : 0,
    };
    await this.send(
      'Input.dispatchKeyEvent',
      key.text === undefined
        ? { ...common, type: 'rawKeyDown' }
        : { ...common, type: 'keyDown', text: key.text, unmodifiedText: key.text },
      this.page,
    );
    await this.send('Input.dispatchKeyEvent', { ...common, type: 'keyUp' }, this.page);
  }

  /** Types text into the element that has the focus. */
  async type(text: string): Promise<void> {
    await this.send('Input.insertText', { text }, this.page);
  }

  /** The focused element of the graph panel's page; undefined while no page is found. */
  async focused(): Promise<FocusedElement | null | undefined> {
    return this.inPage<FocusedElement | null>(READ_FOCUS);
  }

  /**
   * The paragraphs of the view error the graph panel's page shows instead of its view; null when
   * it shows none, undefined while no page is found.
   */
  async viewError(): Promise<readonly string[] | null | undefined> {
    return this.inPage<readonly string[] | null>(READ_VIEW_ERROR);
  }

  /** A toolbar button of the page by its text. */
  async button(
    text: string,
  ): Promise<{ pressed: string | null; disabled: boolean } | null | undefined> {
    return this.inPage(readButton(text));
  }

  /**
   * Chooses `view` in the page's view switcher once (chooseInSwitcher()), waiting up to 30 s for a
   * page with an enabled switcher.
   */
  async chooseView(view: string): Promise<void> {
    const deadline = Date.now() + 30_000;
    let last: boolean | null | undefined;
    while (Date.now() < deadline) {
      last = await this.inPage<boolean | null>(chooseInSwitcher(view));
      if (last === true) {
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    assert.fail(
      `No graph panel with an enabled view switcher to choose ${view} in (${String(last)}).`,
    );
  }

  private async inPage<T>(expression: string): Promise<T | undefined> {
    const frames = (await this.targets()).filter(
      (target) => target.type === 'iframe' && target.url.startsWith('vscode-webview://'),
    );
    for (const frame of frames) {
      const session = await this.attach(frame.targetId);
      try {
        const evaluated = await this.send(
          'Runtime.evaluate',
          { expression, returnByValue: true },
          session,
        );
        const result = evaluated.result as { value?: T } | undefined;
        if (result?.value !== undefined) {
          return result.value;
        }
      } finally {
        await this.send('Target.detachFromTarget', { sessionId: session });
      }
    }
    return undefined;
  }

  private async targets(): Promise<TargetInfo[]> {
    const reply = await this.send('Target.getTargets');
    return (reply.targetInfos ?? []) as TargetInfo[];
  }

  private async attach(targetId: string): Promise<string> {
    const reply = await this.send('Target.attachToTarget', { targetId, flatten: true });
    const session = reply.sessionId;
    assert.ok(typeof session === 'string', JSON.stringify(reply));
    return session;
  }

  private async send(
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string,
  ): Promise<Record<string, unknown>> {
    const id = ++this.serial;
    const reply = await new Promise<Reply>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiting.delete(id);
        reject(new Error(`DevTools: ${method} got no answer.`));
      }, 10_000);
      this.waiting.set(id, (answer) => {
        clearTimeout(timer);
        resolve(answer);
      });
      this.socket.send(
        JSON.stringify({ id, method, params, ...(sessionId === undefined ? {} : { sessionId }) }),
      );
    });
    if (reply.error !== undefined) {
      throw new Error(`DevTools: ${method} failed: ${reply.error.message}`);
    }
    return reply.result ?? {};
  }
}
