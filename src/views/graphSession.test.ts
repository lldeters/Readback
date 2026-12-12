import { describe, expect, it } from 'vitest';
import { GraphSession, MAX_HISTORY } from './graphSession';
import type { GraphTarget } from './targets';

function target(symbol: string, view: GraphTarget['view'] = 'classAnatomy'): GraphTarget {
  return { view, root: '/work', file: '/work/m.py', symbol };
}

describe('GraphSession', () => {
  it('starts empty and cannot move', () => {
    const session = new GraphSession('linux');
    expect(session.current).toBeUndefined();
    expect(session.state).toEqual({ index: -1, length: 0 });
    expect(session.back()).toBeUndefined();
    expect(session.forward()).toBeUndefined();
  });

  it('goes back and forward through the opened targets, and stops at either end', () => {
    const session = new GraphSession('linux');
    const [a, b, c] = [target('py:m.a'), target('py:m.b'), target('py:m.c')];
    session.open(a);
    session.open(b);
    session.open(c);
    expect(session.state).toEqual({ index: 2, length: 3 });
    expect(session.forward()).toBeUndefined();
    expect(session.current).toBe(c);
    expect(session.back()).toBe(b);
    expect(session.back()).toBe(a);
    expect(session.back()).toBeUndefined();
    expect(session.current).toBe(a);
    expect(session.forward()).toBe(b);
    expect(session.state).toEqual({ index: 1, length: 3 });
  });

  it('drops the forward entries when a target is opened after going back', () => {
    const session = new GraphSession('linux');
    session.open(target('py:m.a'));
    session.open(target('py:m.b'));
    session.back();
    const d = target('py:m.d');
    session.open(d);
    expect(session.state).toEqual({ index: 1, length: 2 });
    expect(session.forward()).toBeUndefined();
    expect(session.back()?.symbol).toBe('py:m.a');
  });

  it('replaces the current entry by an equal target instead of adding one', () => {
    const session = new GraphSession('linux');
    session.open(target('py:m.a'));
    const again = { ...target('py:m.a'), position: { line: 3, character: 1 } };
    session.open(again);
    expect(session.state).toEqual({ index: 0, length: 1 });
    expect(session.current).toBe(again);
    // Another view of the same symbol is another entry.
    session.open(target('py:m.a', 'callGraph'));
    expect(session.state.length).toBe(2);
    // So are other hops.
    session.open({ ...target('py:m.a', 'callGraph'), hops: 3 });
    expect(session.state.length).toBe(3);
  });

  it('compares folders and files as the file system does', () => {
    const session = new GraphSession('win32');
    session.open({ view: 'moduleGraph', root: 'C:\\Work', file: 'C:\\Work\\M.py' });
    session.open({ view: 'moduleGraph', root: 'c:\\work', file: 'c:\\work\\m.py' });
    expect(session.state.length).toBe(1);
    const posix = new GraphSession('linux');
    posix.open({ view: 'moduleGraph', root: '/Work' });
    posix.open({ view: 'moduleGraph', root: '/work' });
    expect(posix.state.length).toBe(2);
  });

  it('keeps the newest 50 entries', () => {
    const session = new GraphSession('linux');
    for (let index = 0; index < MAX_HISTORY + 5; index++) {
      session.open(target(`py:m.f${String(index)}`));
    }
    expect(session.state).toEqual({ index: MAX_HISTORY - 1, length: MAX_HISTORY });
    let first: GraphTarget | undefined = session.current;
    while (session.back() !== undefined) {
      first = session.current;
    }
    expect(first?.symbol).toBe('py:m.f5');
  });

  it('updates the current entry and forgets everything on clear', () => {
    const session = new GraphSession('linux');
    session.open({ view: 'classAnatomy', root: '/work', file: '/work/m.py' });
    session.update(target('py:m.A'));
    expect(session.current?.symbol).toBe('py:m.A');
    session.clear();
    expect(session.current).toBeUndefined();
    session.update(target('py:m.B'));
    expect(session.state).toEqual({ index: -1, length: 0 });
  });
});
