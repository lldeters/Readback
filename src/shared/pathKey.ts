// The one comparison of file paths (WP17, ADR 017): a Range.file of the engine with an editor's
// Uri.fsPath, a Git change with a workspace file, a tree item with the shown document. Two paths
// name the same file when their keys are equal. Pure: no 'vscode' or Node imports, so the webview
// project compiles it too; callers pass the platform (process.platform on the host).

/**
 * The key of a file path, compared the way the platform's default file system compares names:
 * case-insensitively on Windows and macOS, and on macOS also regardless of Unicode normalization,
 * as APFS and HFS+ do. Git on macOS reports precomposed (NFC) names (core.precomposeUnicode),
 * while a path from the editor keeps the form the file was created in, which may be decomposed
 * (NFD). On Windows both separators name the same directory, and the drive letter's case does not
 * matter ('C:' and 'c:'; VS Code's Uri.fsPath spells it in lower case).
 *
 * A key is for comparing only: never open or show it as a path.
 */
export function pathKey(file: string, platform: string): string {
  switch (platform) {
    case 'darwin':
      return file.normalize('NFC').toLowerCase();
    case 'win32':
      return file.replaceAll('/', '\\').toLowerCase();
    default:
      return file;
  }
}

/** Whether two paths name the same file (pathKey). */
export function samePath(first: string, second: string, platform: string): boolean {
  return pathKey(first, platform) === pathKey(second, platform);
}
