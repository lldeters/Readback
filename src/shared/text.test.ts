import { describe, expect, it } from 'vitest';
import { notificationText, symbolName } from './text';

/**
 * The pattern VS Code's notifications turn into links (src/vs/base/common/linkedText.ts, the same in
 * 1.105.1 and 1.150.0): a label in brackets directly followed by a command:, http(s): or file: link.
 */
const LINK = /\[([^\]]+)\]\(((?:https?:\/\/|command:|file:)[^)\s]+)(?: (["'])(.+?)(\3))?\)/i;

describe('notificationText', () => {
  it('breaks the link syntax of a hostile file name and keeps its text readable', () => {
    const names = [
      '[Fix it](command:hearback.openGraphView).py',
      '[x](command:workbench.action.terminal.sendSequence?%7B%22text%22%3A%22ls%22%7D).py',
      '[docs](https://example.com) and [file](file:///etc/passwd).py',
      '[[a](command:x)].py',
    ];
    for (const name of names) {
      expect(name).toMatch(LINK);
      const text = notificationText(`${name} has no function or method to show.`);
      expect(text).not.toMatch(LINK);
      expect(text.replaceAll('\u200B', '')).toBe(`${name} has no function or method to show.`);
    }
  });

  it('escapes bidi controls and leaves plain text alone', () => {
    expect(notificationText('evil\u202Eyp.py')).toBe('evil⟨U+202E⟩yp.py');
    expect(notificationText('The Hearback analysis failed: [Errno 2] (no such file)')).toBe(
      'The Hearback analysis failed: [Errno 2] (no such file)',
    );
  });
});

describe('symbolName', () => {
  it("names a symbol by its dotted name, without 'py:' and the suffix that keeps it apart", () => {
    expect(symbolName('py:retrying_client.RetryingClient._send')).toBe(
      'retrying_client.RetryingClient._send',
    );
    expect(symbolName('py:shop.Special.run~shop.py')).toBe('shop.Special.run');
    expect(symbolName('py:a.A.size~attribute')).toBe('a.A.size');
    expect(symbolName('m.f')).toBe('m.f');
  });
});
