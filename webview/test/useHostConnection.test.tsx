import { renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EMPTY_GRAPH_MESSAGE, type HostToWebviewMessage } from '../../src/shared/webviewProtocol';
import { useHostConnection } from '../src/hooks/useHostConnection';
import { FakeHost, postFromHost } from './fakes';

type ListenerCall = readonly [type: string, listener: unknown, ...rest: unknown[]];

/** The listeners of the recorded add- or removeEventListener calls for 'message', in order. */
function messageListeners(calls: readonly ListenerCall[]): unknown[] {
  return calls.filter(([type]) => type === 'message').map(([, listener]) => listener);
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('useHostConnection', () => {
  it('removes its message listener on unmount', () => {
    const add = vi.spyOn(window, 'addEventListener');
    const remove = vi.spyOn(window, 'removeEventListener');
    const host = new FakeHost();
    const received: HostToWebviewMessage[] = [];
    const { unmount } = renderHook(() => {
      useHostConnection(host, (message) => {
        received.push(message);
      });
    });
    const added = messageListeners(add.mock.calls);
    expect(added).toHaveLength(1);
    postFromHost(EMPTY_GRAPH_MESSAGE);
    expect(received).toEqual([EMPTY_GRAPH_MESSAGE]);

    unmount();
    const removed = messageListeners(remove.mock.calls);
    expect(removed).toHaveLength(1);
    expect(removed[0]).toBe(added[0]);
    // A page that is gone must not handle host messages any more.
    postFromHost(EMPTY_GRAPH_MESSAGE);
    expect(received).toHaveLength(1);
  });

  it('passes the time at which a message began to be handled, read before its data', () => {
    const host = new FakeHost();
    const received: [HostToWebviewMessage, number][] = [];
    renderHook(() => {
      useHostConnection(host, (message, receivedAt) => {
        received.push([message, receivedAt]);
      });
    });
    const clock = [40.5, 99];
    vi.spyOn(performance, 'now').mockImplementation(() => clock.shift() ?? 1000);
    const event = new MessageEvent('message', { data: EMPTY_GRAPH_MESSAGE });
    const read: number[] = [];
    Object.defineProperty(event, 'data', {
      get: () => {
        read.push(performance.now());
        return EMPTY_GRAPH_MESSAGE;
      },
    });
    window.dispatchEvent(event);
    expect(received).toEqual([[EMPTY_GRAPH_MESSAGE, 40.5]]);
    // The data was read after the clock: deserializing it counts as receiving.
    expect(read).toEqual([99]);
  });
});
