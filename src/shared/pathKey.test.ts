import { describe, expect, it } from 'vitest';
import { pathKey, samePath } from './pathKey';

describe('pathKey', () => {
  it('folds case where the file system does', () => {
    expect(pathKey('/A/b.py', 'linux')).toBe('/A/b.py');
    expect(pathKey('/A/b.py', 'darwin')).toBe('/a/b.py');
    expect(pathKey('C:\\A\\b.py', 'win32')).toBe('c:\\a\\b.py');
  });

  it("matches a drive letter in either case on Windows ('C:' and 'c:')", () => {
    // The engine gets VS Code's fsPath (lower-case drive); a user's setting or Git may say 'C:'.
    expect(samePath('C:\\ws\\app.py', 'c:\\ws\\app.py', 'win32')).toBe(true);
    expect(samePath('C:\\ws\\app.py', 'c:\\ws\\App.py', 'win32')).toBe(true);
    expect(samePath('C:\\ws\\app.py', 'D:\\ws\\app.py', 'win32')).toBe(false);
  });

  it('treats both separators alike on Windows only', () => {
    expect(samePath('c:/ws/pkg/app.py', 'C:\\ws\\pkg\\app.py', 'win32')).toBe(true);
    // A backslash is an ordinary character in POSIX names.
    expect(samePath('/ws/a\\b.py', '/ws/a/b.py', 'linux')).toBe(false);
    expect(samePath('/ws/a\\b.py', '/ws/a/b.py', 'darwin')).toBe(false);
  });

  it('matches names that differ in case on macOS, not on Linux', () => {
    expect(samePath('/Users/Me/Retrying_Client.py', '/users/me/retrying_client.py', 'darwin')).toBe(
      true,
    );
    expect(samePath('/home/me/Retrying_Client.py', '/home/me/retrying_client.py', 'linux')).toBe(
      false,
    );
  });

  it('ignores Unicode normalization on macOS only', () => {
    const composed = '/ws/Caf\u00e9/m\u00f6del.py';
    const decomposed = '/ws/Cafe\u0301/mo\u0308del.py';
    expect(composed).not.toBe(decomposed);
    expect(pathKey(decomposed, 'darwin')).toBe(pathKey(composed, 'darwin'));
    // APFS and HFS+ ignore the normalization; ext4 and NTFS keep both names apart.
    expect(pathKey(decomposed, 'linux')).not.toBe(pathKey(composed, 'linux'));
    expect(pathKey(decomposed, 'win32')).not.toBe(pathKey(composed, 'win32'));
  });

  it('keeps the spelling of other platforms', () => {
    expect(pathKey('/Ws/Größe.py', 'linux')).toBe('/Ws/Größe.py');
    expect(pathKey('/Ws/Größe.py', 'freebsd')).toBe('/Ws/Größe.py');
  });
});
