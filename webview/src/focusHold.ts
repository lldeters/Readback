// A focus request of the page that survives VS Code's own focus handling (the search field:
// hearback.focusGraphSearch, '/' and Ctrl+F).
//
// hearback.focusGraphSearch reveals the panel with the focus and posts focusSearch at once. The
// reveal focuses the webview (WebviewElement's focus() in the workbench, 1.105 to 1.151 at least):
// it first focuses the webview's host frame (`this.element.contentWindow.focus()`), which in
// Chromium clears the focused element of the page's frame inside it, and a delayer 50 ms later
// sends the host frame a 'focus' message, whose handler (pre/index.html) focuses the page's window
// but no element in it (`activeFrame.contentWindow.focus()`). When focusSearch arrives before the
// reveal's focus, which it can since the two travel separately, the field gets the focus and loses
// it again: the page's focus ends on its body. Ctrl+F in the page runs into the same race, since
// VS Code also runs the command for it.
//
// holdFocus() therefore focuses its target and holds the request for a short time: when the page's
// window regains the focus, or the focus falls back to the body while the window keeps it, and
// nothing else has the focus, it focuses the target again. It lets go as soon as anything else in
// the page takes the focus or the user clicks in the page (the user's choice wins), when the time
// is up, after a few re-applications, or when released (the next request, or the field's
// unmounting).

/** How long a request is held, in milliseconds. */
export const FOCUS_HOLD_MS = 2000;

/** At most this many re-applications per request. */
export const MAX_FOCUS_REAPPLIES = 3;

export interface FocusHoldOptions {
  readonly holdMs?: number;
  readonly maxReapplies?: number;
}

/** Whether the document's focus rests on nothing in particular: its body, its root or nothing. */
function fellBack(document: Document): boolean {
  const active = document.activeElement;
  return active === null || active === document.body || active === document.documentElement;
}

/**
 * Applies `focus`, which moves the focus to `target`, and holds the request (see above). Returns a
 * function that releases it early; releasing twice does nothing.
 */
export function holdFocus(
  target: HTMLElement,
  focus: () => void,
  options: FocusHoldOptions = {},
): () => void {
  focus();
  const document = target.ownerDocument;
  const found = document.defaultView;
  if (found === null) {
    return () => undefined;
  }
  const view: Window = found;
  let reapplies = options.maxReapplies ?? MAX_FOCUS_REAPPLIES;
  let released = false;
  let check: number | undefined;

  const reapply = (): void => {
    check = undefined;
    if (released) {
      return;
    }
    if (!target.isConnected) {
      release();
      return;
    }
    // Only while the page's window has the focus (else the user or VS Code moved it elsewhere, and
    // the window's focus event comes back here), and only onto nothing in particular.
    if (!document.hasFocus() || !fellBack(document)) {
      return;
    }
    reapplies -= 1;
    focus();
    if (reapplies <= 0) {
      release();
    }
  };
  // After the event: the focus changes of the same task (a click's own focus) settle first.
  const later = (): void => {
    check ??= view.setTimeout(reapply, 0);
  };
  // The window's own focus event, not a bubbling one of an element.
  const onWindowFocus = (event: Event): void => {
    if (event.eventPhase === event.AT_TARGET) {
      later();
    }
  };
  const onFocusOut = (event: Event): void => {
    if (event.target === target) {
      later();
    }
  };
  const onFocusIn = (event: Event): void => {
    if (event.target !== target) {
      release();
    }
  };
  // A click in the page, even on nothing focusable, is the user's choice too.
  const onPointerDown = (): void => {
    release();
  };
  const expiry = view.setTimeout(release, options.holdMs ?? FOCUS_HOLD_MS);

  function release(): void {
    if (released) {
      return;
    }
    released = true;
    view.clearTimeout(expiry);
    if (check !== undefined) {
      view.clearTimeout(check);
    }
    view.removeEventListener('focus', onWindowFocus);
    document.removeEventListener('focusout', onFocusOut, true);
    document.removeEventListener('focusin', onFocusIn, true);
    document.removeEventListener('pointerdown', onPointerDown, true);
  }

  view.addEventListener('focus', onWindowFocus);
  document.addEventListener('focusout', onFocusOut, true);
  document.addEventListener('focusin', onFocusIn, true);
  document.addEventListener('pointerdown', onPointerDown, true);
  return release;
}
