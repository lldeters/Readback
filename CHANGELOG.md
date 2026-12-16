# Changelog

All notable changes to Hearback are documented in this file. The format is based on
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project follows
[Semantic Versioning](https://semver.org/spec/v2.0.0.html). Versions 0.x are published as
pre-releases.

<!-- Before the release, replace "Unreleased" in the heading of 0.1.0 with the release date
(YYYY-MM-DD): npm run release:check requires it (docs/releasing.md). -->

## [0.1.0] - Unreleased

The first pre-release: deterministic, interactive pictures of Python code that show what it does
and what changed. Hearback parses the code and never runs it. See the README for the
[known limits](README.md#known-limits) of this version; for example, code that needs a newer
Python than the engine's, such as the f-strings of Python 3.12 (PEP 701) on Python 3.10 or 3.11,
cannot be analyzed.

### Added

- Four views of Python code in one Hearback panel beside the editor:
  - **Class anatomy**: the classes of a file as cards with their bases, decorators, methods and
    signatures, properties and attributes. Badges mark `async`, side effects (output, logging,
    files, network, subprocesses, databases, writes through `write()`, environment, global state,
    changed arguments), methods that do not use `self`, attributes first assigned outside
    `__init__`, and complexity. Inheritance is drawn between the cards, with context cards for
    bases from other files, and so are calls and attribute accesses within the class hierarchy.
    The **state matrix** shows which method or property reads or writes which attribute, and the
    groups of members that share no state.
  - **Call graph**: the callers and callees of a function across the workspace, a chosen number of
    call levels deep. Calls are resolved from local scopes, `self`, `cls` and `super()`, from
    imports and, optionally, by Jedi; a call that cannot be resolved ends in a placeholder that
    says why. Certain, inferred and unresolved calls have their own line styles. The graph also
    shows the exception classes each function raises or catches, including those that propagate
    from its callees.
  - **Control flow**: the branches, loops, `try`, `with` and `match` blocks, returns and raises of
    one function, with the exceptions that may leave it.
  - **Module graph**: the imports between the modules of a workspace folder, or of the folders and
    files selected in the Explorer, with import cycles marked and optional package boxes.
- Changes since a base in every view: added code is marked +, modified code ~ and deleted code −,
  compared with the last commit or with the merge base of the main branch. Deleted classes and
  functions stay visible as ghosts that open the base version read-only, with Compare with Working
  Tree. Reformatting and comments alone do not count as modifications; docstring-only edits,
  reordered imports or members and renamed functions are marked with a note. Unsaved edits count.
- The Hearback activity bar container with the **Changes** view: the workspace's repositories with
  their base, their changed Python files and, once a file is expanded, its changed classes,
  functions, methods and properties. A click shows a view, the context menu offers the other
  views, and **Hearback: Refresh Changes** compares again. In a multi-root workspace each
  repository lists its own changes and every view compares with the repository of its folder; in a
  folder without Git the views work and a banner says why they show no changes.
- The commands **Hearback: Show Class Anatomy**, **Hearback: Show Call Graph**, **Hearback: Show
  Control Flow** and **Hearback: Show Module Graph**, in the Command Palette and in a Hearback
  submenu of the editor's and the Explorer's context menus. For the call graph and the control
  flow, the cursor picks the function; without one, a Quick Pick lists the file's functions and
  methods. The class anatomy shows the file's classes, focused on the one at the cursor.
- A **Visualize** CodeLens above every class, function and method, nested functions included;
  stub files (`.pyi`) get none.
- Working in the graph: editor sync in both directions (a click or Enter shows the code, and the
  node under the cursor is highlighted), search (Ctrl+F or Cmd+F, and `/`), a keyboard model with
  screen reader labels, focus mode, filters (private and dunder members, edge kinds, confidence,
  only the changes and their neighbors), a legend, a details pane, banners with actions, Back and
  Forward, and a switch between the views of the same code. Large graphs collapse classes and
  packages; a collapsed group that hides changes shows a dot •. In a small panel the controls make
  room for each other: **Compare with language server** shrinks to an icon, and the zoom controls
  move from a column to a row, or out of the way where neither fits.
- Keys for zooming in the graph: `+` (or `=`) zooms in, `-` zooms out and `0` fits the graph into
  the view, in a panel of any size, also where the zoom buttons are left out. The keys keep the
  focused node in view, also in a large graph.
- A view follows the function it shows when you rename it. When the function disappears in another
  way, the view shows the function now at its place with a notice in the panel that names both,
  never without a word; with nothing at its place, it shows the deleted function's ghost or says
  that the function was not found.
- **Compare with language server** in the call graph: asks a Python language server with call
  hierarchy support, such as Pylance or basedpyright, for the same calls and labels where it
  disagrees.
- Export of the shown graph as SVG, PNG, Mermaid (`.mmd`) or JSON, and Copy as Mermaid. A status
  beside the Export button reports whether the file was saved, the text copied or the export failed.
- The analysis engine for CPython 3.10 or newer: one process per window, started on first use and
  restarted automatically after a crash or when it stops responding. It handles one request at a
  time, the view you asked for before background work such as indexing the workspace in batches.
- Interpreter discovery: `hearback.engine.pythonPath`, then the active environment of the Python
  extension, then `python3` or `python` on `PATH` (`py -3` on Windows), each checked for CPython
  3.10 or newer. **Hearback: Select Python Interpreter** saves a choice in the user settings;
  **Hearback: Show Engine Status** shows the interpreter, its source, the versions, the sandbox and
  every rejected candidate with the reason; **Hearback: Restart Engine**, **Hearback: Show Log** and
  **Hearback: Open Graph View** complete the commands. The log also warns when VS Code could not
  deliver an update to the panel's page, for example because the panel moved to another editor
  group; the page that replaces it gets the current state when it loads.
- The settings `hearback.engine.pythonPath`, `hearback.engine.timeoutMs`,
  `hearback.engine.useJedi`, `hearback.diff.base`, `hearback.diff.mainBranch`,
  `hearback.codeLens.enabled`, `hearback.graph.maxNodes`, `hearback.graph.defaultHops` and
  `hearback.sideEffects.rulesFile`.
- Side-effect rules files (`hearback-rules.json`) that add rules or turn built-in ones off, with
  validation and completion in the editor.
- VS Code's themes, High Contrast and forced colors included, and a complete German translation.
- Documentation: a README with the known limits, a security policy, a guide for contributors, the
  architecture and its decision records, and the release process with a manual test checklist.
- Checks in CI: unit tests on Linux, Windows and macOS, the engine on Python 3.10 and 3.15,
  end-to-end tests in VS Code 1.105.1 and the current version (among them a Git scenario
  repository, a multi-root workspace, Restricted Mode and real key presses in the panel), High
  Contrast, forced-colors and keyboard checks in Chrome, performance budgets for the layout and the
  engine, and checks of the workflows, the commit subjects and the packaged VSIX.

### Changed

- Hearback was developed under the working title Readback, a name already taken in the Visual
  Studio Marketplace.
- Hearback activates when a Python file opens, but only to show its CodeLenses: the analysis
  engine starts only when you ask for a view.
- **Hearback: Open Graph View** shows the Hearback panel beside the editor without taking the
  keyboard focus; the panel stays empty until a view is shown.
- The engine answers the Changes view and the views compared with a base faster while you edit: for
  the Changes view it keeps the base version's module and digests between requests, and every view
  does less work per request, with the same results.

### Security

- The engine never runs the analyzed code: it parses it, starts in isolated mode with its own
  bundled packages, and installs an audit hook that blocks process creation, network access and
  `ctypes` before it loads its server. Jedi runs with a configuration that never imports workspace
  code and may read only the standard library, the engine's packages and the workspace's source
  folders.
- Files are read with bounded readers on both sides: regular files only, at most 1 MiB, so that a
  FIFO or a device cannot hang the editor or the engine.
- One-time confirmations per workspace and path, also in trusted workspaces, before Hearback runs
  an interpreter from workspace settings or one that the Python extension selected inside the
  workspace ([ADR 011](docs/adr/011-workspace-interpreter-confirmation.md)).
- Restricted Mode: `hearback.engine.pythonPath`, `hearback.engine.useJedi` and
  `hearback.sideEffects.rulesFile` from workspace settings are ignored, no interpreter inside the
  workspace runs, a rules file inside the workspace or with a relative path is ignored, and Git is
  not used.
- Git is read only, through VS Code's Git extension: Hearback never runs `git`, never fetches and
  never writes the Git configuration or the index.
- The webview has a strict Content Security Policy, loads nothing from outside and validates every
  message; names from the code are shown as text, with bidirectional control characters (Trojan
  Source) shown as visible escapes. Exported SVG and Mermaid files are inert.
- No telemetry, no accounts and no network access for the analysis.
- Releases: CI builds the VSIX once, and the release publishes that same file, checked against its
  SHA-256, first to the Visual Studio Marketplace with Trusted Publishing (no stored token), then
  to Open VSX, each after its own approval and only once a check has found both release
  environments protected. The GitHub pre-release carries the VSIX and its `SHA256SUMS`.

[0.1.0]: https://github.com/lldeters/Readback/releases/tag/v0.1.0
