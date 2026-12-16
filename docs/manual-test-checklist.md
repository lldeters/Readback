# Manual test checklist

What the automated tests cannot show: Hearback installed from the release's VSIX in real editors,
on Windows and in remote windows, in VS Code's own High Contrast themes and in German. The owner
fills in this checklist for every release in two parts: part 1 on the VSIX of the tag's release
run, before approving the deployment `release` (`docs/releasing.md`, P1-160), and part 2, a short
smoke test of the published extension, after both publishes. Copy it into the release's notes or
an issue, fill it in there, and keep the file in the repository unchanged.

## The release under test

| Field                          | Value |
| ------------------------------ | ----- |
| Version                        |       |
| VSIX file and its SHA-256      |       |
| `sha256sum --check SHA256SUMS` |       |
| Release run (link)             |       |
| Tester and date                |       |
| Python versions used           |       |

## Part 1: before approving the deployment `release`

Everything in this part uses the VSIX of the tag's release run.

### Environments

VS Code, Cursor and VSCodium are required, and so are a Windows row and a remote row (SSH or WSL).
Windsurf and Kiro are best effort: a failure there is recorded and reported, but does not block
the release. Write the editor's version and the operating system, then ✓, ✗ (with a note) or "–"
(not run) for each group of checks below.

| Environment                     | Required    | Editor version and OS | Install | Core | Changes | Export | SEC-2 | Notes |
| ------------------------------- | ----------- | --------------------- | ------- | ---- | ------- | ------ | ----- | ----- |
| VS Code (Linux or macOS)        | yes         |                       |         |      |         |        |       |       |
| VS Code on Windows              | yes         |                       |         |      |         |        |       |       |
| VS Code, remote over SSH or WSL | yes         |                       |         |      |         |        |       |       |
| Cursor                          | yes         |                       |         |      |         |        |       |       |
| VSCodium                        | yes         |                       |         |      |         |        |       |       |
| Windsurf                        | best effort |                       |         |      |         |        |       |       |
| Kiro                            | best effort |                       |         |      |         |        |       |       |

The High Contrast and German checks below need one VS Code row each, not every editor.

Use a small Python project in a Git repository with at least one commit, for example a copy of
[`test/fixtures/workspace`](../test/fixtures/workspace) committed once, then edited: change a
method, add one, delete one.

### Install

- [ ] **Extensions: Install from VSIX…** with the release's VSIX installs Hearback as a
      pre-release, version as above, in every editor of the table.
- [ ] The extension's page in the editor shows the README with its pictures (they load from the
      GitHub repository at the tag, so they appear once the tag is pushed), the CHANGELOG and the
      icon.

### Core

- [ ] Quiet start: opening the folder and a Python file shows the **Visualize** CodeLenses, but no
      notification, and Hearback: Show Log shows no engine start.
- [ ] **Visualize** on a class shows the class anatomy, on a method the class anatomy focused on
      it, on a function its control flow. The panel opens beside the editor and the cursor stays in
      the editor.
- [ ] Hearback: Show Class Anatomy, Show Call Graph, Show Control Flow and Show Module Graph from
      the Command Palette, and from the **Hearback** submenu of the editor's and the Explorer's
      context menus; a folder in the Explorer gives the module graph of that folder.
- [ ] A stub file (`.pyi`, and one named in upper case, `.PYI`) has no **Visualize** CodeLenses
      and no **Hearback** submenu in the editor or the Explorer; Hearback: Show Class Anatomy from
      the Command Palette says that stub files are not supported.
- [ ] A click on a node shows its code; double-click or Shift+Enter moves the focus to the editor;
      moving the cursor highlights the node under it.
- [ ] Ctrl+F (Cmd+F) and `/` focus the search; Tab reaches the graph, the arrow keys move between
      nodes, `+`, `-` and `0` zoom and fit (also in a short panel without the zoom buttons), Escape
      leaves focus mode; filters, legend, details pane and Back/Forward work.
- [ ] **Call levels** in the call graph and **Compare with language server** (with Pylance or
      basedpyright installed: a banner with the counts; without one: the explanation).
- [ ] Typing in the editor updates the shown view within about a second, without saving.
- [ ] Hearback: Show Engine Status names the interpreter and its source, the versions and the
      sandbox; Hearback: Restart Engine and Hearback: Select Python Interpreter work.
- [ ] A Python file with a syntax error shows a banner with **Go to the Error**; a file that needs a
      newer Python (for example a nested f-string of Python 3.12 on Python 3.10) says which version
      it needs.
- [ ] Once, on any row: without a suitable Python (no CPython 3.10 or newer on `PATH` and no Python
      extension, for example on macOS with only the Command Line Tools' Python 3.9), the first
      Show command says that Hearback needs Python 3.10 or newer and offers **Select
      Interpreter…** and **Show Log**; Hearback: Show Engine Status lists every rejected
      candidate with its reason.

### Changes

- [ ] The Hearback activity bar container shows the **Changes** view: the repository with its base,
      the edited file with its marker, and after expanding it the added, modified and deleted
      members; a click shows the view, the context menu offers the others, **Refresh** compares
      again.
- [ ] The views mark the changes + ~ −; a deleted method stays as a ghost that opens the base
      version read-only, and **Compare with Working Tree** opens the diff.
- [ ] `hearback.diff.base` set to `mergeBase` on a feature branch compares with the merge base.

### Export

One export per format from the toolbar's **Export** menu, each opened outside the editor:

- [ ] **Save as SVG…** opens in a browser and looks like the view.
- [ ] **Save as PNG…** opens in an image viewer.
- [ ] **Save as Mermaid…** renders in a Mermaid viewer (for example the Markdown preview of a
      repository host, or `mmdc` if you have it).
- [ ] **Save as JSON…** is the full document (it opens as valid JSON).
- [ ] **Copy as Mermaid** puts the same text on the clipboard.
- [ ] The save dialog starts in the workspace folder with a name like `<symbol>-<view>.<ext>`.

### SEC-2: workspace interpreters (ADR 011)

In a trusted workspace, and in Cursor, which ships with Workspace Trust disabled:

- [ ] With a project `.venv` selected in the Python extension, the first Show command asks once
      with a modal dialog ("The Python extension selected …, which lies inside this workspace.",
      **Allow** and **Don't Allow**) before anything runs.
- [ ] **Don't Allow**: Hearback uses the next interpreter (`PATH`), and Show Engine Status says
      "inside the workspace, declined in this session". A restart of the editor asks again.
- [ ] **Allow**: the engine runs with the `.venv`, and later sessions do not ask again.
- [ ] `hearback.engine.pythonPath` in the workspace settings asks the same way; in the user
      settings it does not.
- [ ] Restricted Mode (an untrusted folder in VS Code): the views work without changes, the Changes
      view explains why, nothing inside the workspace runs, and no dialog appears.

### Windows

On the VS Code on Windows row:

- [ ] The engine starts with `py -3` (or `python`) from `PATH` when no Python extension is
      installed.
- [ ] Paths with a drive letter and spaces, and a file with CRLF line endings, show and navigate
      correctly.
- [ ] The Changes view and the ghosts work with Git for Windows.
- [ ] An export from a workspace whose path has spaces and non-ASCII characters starts the save
      dialog in that folder, and the file is saved there under the suggested name.

### Remote (SSH or WSL)

On the remote row, with the folder opened over Remote - SSH or WSL:

- [ ] `code --install-extension <the VSIX>` in the remote terminal installs Hearback on the remote
      side, and it runs there (Show Engine Status names the remote Python).
- [ ] Revealing the panel works over the remote connection: a Show command and a **Visualize**
      CodeLens open the Hearback panel beside the editor, and a click on a node opens the remote
      file.
- [ ] Note whether the editor's **Hearback** context submenu appears in the remote window (the
      README calls it possibly missing); the Command Palette and the CodeLenses must work either
      way.
- [ ] An export is saved in the remote workspace.

### High Contrast (manual, P1-044, P1-098)

In VS Code's own **Dark High Contrast** and **Light High Contrast** themes, for each of the four
views (class anatomy with the state matrix, call graph, control flow, module graph) with changes in
the shown code. The automated check (`npm run check:a11y`) covers Chromium; this is the look in
VS Code itself.

| Item                                                        | Dark HC | Light HC |
| ----------------------------------------------------------- | ------- | -------- |
| Box frames and the shapes of the control flow               |         |          |
| Edges, their bands for changes and the arrowheads by status |         |          |
| Branch labels of the control flow                           |         |          |
| Module boxes, package boxes, cycle rails and cycle marks    |         |          |
| The + ~ − marks and the dot • on collapsed groups           |         |          |
| Focus outline after Tab, the selection and search matches   |         |          |
| Legend, details pane, banners and toolbar                   |         |          |
| One SVG and one PNG export in the High Contrast colors      |         |          |

### German

With the German Language Pack installed and **Configure Display Language** set to Deutsch (the
`--locale de` flag alone leaves extension strings in English):

- [ ] The command titles, the submenu, the Changes view, its welcome texts and the settings are
      German.
- [ ] The panel's toolbar, legend, details pane, banners and the engine's diagnostics are German.
- [ ] The SEC-2 dialog and the notifications are German.
- [ ] No text is cut off or left in English.

### Result of part 1

- [ ] Every required row passed, or each failure has an issue and a decision.
- [ ] Best-effort rows recorded.
- [ ] The deployment `release` of the release run approved (name and date):
- [ ] The deployment `release-openvsx` approved once the Marketplace job had published (name and
      date):

## Part 2: after the publish

A smoke test of what the registries serve, once both publish jobs and the GitHub release are
done.

- [ ] VS Code's Extensions view finds Hearback in the Visual Studio Marketplace, shows **Install
      Pre-Release**, and installs the version above.
- [ ] VSCodium finds Hearback on Open VSX and installs the version above as a pre-release.
- [ ] Cursor, Windsurf and Kiro: note whether their extension search offers the version yet (they
      use Open VSX or a mirror of it, which may lag behind).
- [ ] In a remote window, Hearback installed from the Extensions view runs on the remote side.
- [ ] `code --install-extension lldeters.hearback --pre-release` in the remote terminal: note
      whether it installs the pre-release on the remote side (the README warns that the flag may
      not be passed on).
- [ ] The Marketplace's and Open VSX's pages show the README with its pictures, the CHANGELOG and
      the icon, and mark the version as a pre-release.
- [ ] A **Visualize** CodeLens of the installed extension opens a view.

### Result of part 2

- [ ] Every item passed, or each failure has an issue and a decision (for example the next patch
      version).
- [ ] Tester and date:
