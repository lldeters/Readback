// The held focus request (focusHold.ts) in jsdom, against the focus sequence of VS Code's reveal
// as Chromium shows it: the webview's host frame takes the focus (the page's focused element
// falls back to its body and its window blurs), then the 'focus' message focuses the page's
// window again without an element. jsdom has one frame, so the window's focus state is a stand-in
// for document.hasFocus() and the window's focus and blur events are dispatched by hand.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FOCUS_HOLD_MS, MAX_FOCUS_REAPPLIES, holdFocus } from '../src/focusHold';

let windowFocused = true;
let field: HTMLInputElement;
let node: HTMLDivElement;
let releases: (() => void)[] = [];

function view(): Window {
  const found = document.defaultView;
  if (found === null) {
    throw new Error('jsdom has a window');
  }
  return found;
}

/** Lets the hold's deferred check run. */
async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 5));
}

/** VS Code focuses the webview's host frame: the page's element loses the focus, its window too. */
function hostFrameTakesFocus(): void {
  windowFocused = false;
  (document.activeElement as HTMLElement | null)?.blur();
  view().dispatchEvent(new FocusEvent('blur'));
}

/** VS Code's 'focus' message focuses the page's window, and no element in it. */
function windowRegainsFocus(): void {
  windowFocused = true;
  view().dispatchEvent(new FocusEvent('focus'));
}

function focusField(): void {
  field.focus();
}

function hold(focus = focusField, options = {}): () => void {
  const release = holdFocus(field, focus, options);
  releases.push(release);
  return release;
}

beforeEach(() => {
  windowFocused = true;
  vi.spyOn(document, 'hasFocus').mockImplementation(() => windowFocused);
  node = document.createElement('div');
  node.tabIndex = 0;
  field = document.createElement('input');
  document.body.append(node, field);
  node.focus();
});

afterEach(() => {
  for (const release of releases) {
    release();
  }
  releases = [];
  node.remove();
  field.remove();
  vi.restoreAllMocks();
});

describe('holdFocus', () => {
  it('focuses the field at once', () => {
    hold();
    expect(document.activeElement).toBe(field);
  });

  it('focuses the field again when the window regains the focus on its body (the reveal after the request)', async () => {
    hold();
    hostFrameTakesFocus();
    await settle();
    // Not while the window lacks the focus.
    expect(document.activeElement).toBe(document.body);
    windowRegainsFocus();
    await settle();
    expect(document.activeElement).toBe(field);
  });

  it('focuses the field again when the focus falls back to the body while the window keeps it', async () => {
    hold();
    field.blur();
    await settle();
    expect(document.activeElement).toBe(field);
  });

  it('lets go once something else in the page takes the focus: the user moved on', async () => {
    hold();
    // Escape leaves the search for the canvas.
    node.focus();
    hostFrameTakesFocus();
    windowRegainsFocus();
    await settle();
    expect(document.activeElement).toBe(document.body);
  });

  it('lets go on a click in the page, also on nothing focusable', async () => {
    hold();
    field.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    // The click's focus falls back to the body.
    field.blur();
    await settle();
    expect(document.activeElement).toBe(document.body);
  });

  it('leaves the focus where a click put it as the window regains the focus', async () => {
    hold();
    hostFrameTakesFocus();
    windowRegainsFocus();
    // The click's own focus, in the same task as the window's focus event.
    node.focus();
    await settle();
    expect(document.activeElement).toBe(node);
  });

  it("leaves the user's typing alone when the window regains the focus while the field keeps it", async () => {
    const focus = vi.fn(() => {
      field.focus();
      field.select();
    });
    hold(focus);
    // The user types; the caret stays after the text.
    field.value = 'send';
    field.setSelectionRange(4, 4);
    // The user switches away and back within the hold: the page's frame keeps its focused element.
    windowFocused = false;
    view().dispatchEvent(new FocusEvent('blur'));
    windowRegainsFocus();
    await settle();
    // Focusing and selecting again would let the next key replace the query.
    expect(focus).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(field);
    expect([field.selectionStart, field.selectionEnd]).toEqual([4, 4]);
  });

  it('never moves the focus while the window lacks it', async () => {
    hold();
    hostFrameTakesFocus();
    await settle();
    view().dispatchEvent(new FocusEvent('blur'));
    await settle();
    expect(document.activeElement).toBe(document.body);
  });

  it('lets go when the hold time is up', async () => {
    hold(focusField, { holdMs: 20 });
    await new Promise((resolve) => setTimeout(resolve, 40));
    hostFrameTakesFocus();
    windowRegainsFocus();
    await settle();
    expect(document.activeElement).toBe(document.body);
  });

  it(`re-applies at most ${String(MAX_FOCUS_REAPPLIES)} times`, async () => {
    const focus = vi.fn(focusField);
    hold(focus);
    for (let round = 0; round <= MAX_FOCUS_REAPPLIES; round++) {
      hostFrameTakesFocus();
      windowRegainsFocus();
      await settle();
    }
    expect(focus).toHaveBeenCalledTimes(1 + MAX_FOCUS_REAPPLIES);
    expect(document.activeElement).toBe(document.body);
  });

  it('lets go when released, and releasing again does nothing', async () => {
    const release = hold();
    release();
    release();
    hostFrameTakesFocus();
    windowRegainsFocus();
    await settle();
    expect(document.activeElement).toBe(document.body);
  });

  it('lets go when the field leaves the page', async () => {
    const focus = vi.fn(focusField);
    hold(focus);
    hostFrameTakesFocus();
    field.remove();
    windowRegainsFocus();
    await settle();
    expect(focus).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(document.body);
  });

  it('holds for two seconds by default', () => {
    expect(FOCUS_HOLD_MS).toBe(2000);
  });
});
