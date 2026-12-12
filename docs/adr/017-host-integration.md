# ADR 017: Host integration: the graph panel, its commands and the test hooks

- Status: Accepted
- Date: 2026-12-12

## Context

The approved Phase 1 plan puts the editor side of the views into this record: one graph panel
that the commands retarget (D09), quiet operation (D10), three small UI additions (D14), the
Changes tree (D17), the test hooks (D19), what 0.1.0 does not support (D20), where the CodeLenses
sit (D23) and how engine texts are localized (D24). WP16 builds the panel controller and the Show
commands; WP17 (editor sync and navigation), WP18 (CodeLens) and WP19 (Changes tree) follow it.

What the host builds on:

- The analysis client ([ADR 012](012-contract-v2-and-analysis-requests.md), D21) keeps one request
  in flight, runs foreground work first, drops a superseded request before it is sent and starts
  every deadline at dispatch. The workspace indexer sends `python/indexFiles` in batches of at most
  250 files or 4 MB.
- The change tracker ([ADR 016](016-change-detection.md)) knows the diff base and the changed files
  of every repository through a read-only subset of the Git extension's API; it is acquired
  lazily.
- The webview contract ([ADR 018](018-elk-layout-and-size-policy.md)): the page sends node ids only,
  keeps the last graph of the same view and target when a newer document does not parse (P1-025),
  and repeats the serial of `setGraph` in `layoutDone`.
- The side-effect rules file in Restricted Mode ([ADR 014](014-side-effect-rules.md), owner decision
  D-M4-7): read per request, so a granted trust changes the next result.

## Decision

### One panel, no restore (D09)

A single webview panel, view type `hearback.graph`. The Show commands, CodeLenses (WP18) and the
Changes tree (WP19) retarget it; the page's view switcher and its back and forward buttons move
within it. There is no `WebviewPanelSerializer`, so `activationEvents` stays
`['onLanguage:python']` (WP18) and a panel does not survive a window reload. `getState` and
`setState` keep the page's view state across hiding and showing (P1-117), and
`retainContextWhenHidden` stays off: a hidden panel loses its page, which reports `ready` again
when it is shown.

The panel opens beside the active editor (in the active group when no editor is open) and never
takes the focus (`preserveFocus`): a Show command leaves the user in the code. Retargeting reveals
it where it is, or beside the active editor when it shares that editor's group, so that it never
hides the code it shows.

### Quiet operation (D10)

Activation registers commands and listeners and creates the log; it starts no engine, resolves no
interpreter and acquires no Git. The engine starts on a user action: a Show command, a CodeLens
click, a tree item, Refresh or Retry. The first view request acquires Git (`ChangeTracker.start()`).
Only user actions start the engine interactively (ADR 011) and may show one notification (P1-018);
re-analysis never does. Background problems go to banners, the log or the tree message.

### The Show commands

Hearback: Show Class Anatomy, Show Call Graph, Show Control Flow and Show Module Graph
(`hearback.show*`, P1-091) and Hearback: Refresh Changes. Hearback: Open Graph View stays.

- **Menus (P1-092).** A submenu `hearback.context` ("Hearback") in `editor/context`
  (`editorLangId == python && resourceScheme == file`) and in `explorer/context`
  (`resourceLangId == python || explorerResourceIsFolder`). It offers every view for a Python file
  and only the module graph for a folder. The Command Palette shows the Show commands when
  `editorLangId == python || activeWebviewPanelId == 'hearback.graph'`, Show Module Graph also when
  `workspaceFolderCount > 0`.
- **Arguments.** The Command Palette passes nothing: the active editor and its cursor count; with
  the graph panel focused, the command switches the panel's view as its switcher does; without
  either, Show Module Graph takes the only workspace folder or asks which one
  (`showWorkspaceFolderPick`), and the other views ask the user to open a Python file. The editor's
  submenu passes the document's Uri, whose editor's cursor counts. The Explorer passes its Uri and
  the selection: a single Python file is the focus of its folder's module graph, folders and
  several files are the module graph's scopes inside the folder of the first, and a file's other
  views have no cursor. A Changes tree item passes a `SymbolReference` (`{file, nodeId}`), which
  the views name as `params.symbol`.
- **Function at the cursor.** The class anatomy takes the cursor as the position and focuses the
  class or method there. The call graph and the control flow take the function at the cursor as
  the host scanner finds it (`definitionAt()`, ADR 013): functions and methods for the call graph,
  also a property's accessor for the control flow, as the engine looks them up. Otherwise a Quick
  Pick lists the file's definitions of those kinds by qualified name only, each name once, cut at
  200 characters: never a signature, because Quick Pick items render `$(icon)` syntax (Python names
  cannot contain `$`). The chosen definition's name position goes to the engine. A file without
  such a definition gets an information message instead of an empty list; an unreadable file, or
  one above the engine's 1 MiB limit, goes to the engine, which says why.
- **Multi-root.** Every target carries its workspace folder: the innermost folder that holds the
  file, compared like the file system compares paths (`pathKey`). History entries and the test
  state are keyed by (root, nodeId). A file outside every folder has the root `''` and is analyzed
  on its own: the class anatomy and the control flow without a workspace, the call graph with its
  own directory as the root and the file as the only file, so its module is named by its stem.
  The module graph needs a folder and says so in an information message.

### The panel controller

`src/views/graphController.ts` (vscode-free; `graphPanel.ts` adapts the panel, the workspace and
the editor) runs the analysis of a target and tells the page what it shows.

- **Runs.** One at a time: a newer target or a re-analysis cancels the run before it, its index
  batches and its request, and only the current run posts. Every request of the panel has one key
  (`{owner: 'panel', view: 'graph'}`), so the client drops a superseded one before it is sent, also
  across files. Requests are foreground work, because the panel asks only while it is visible.
- **Index first.** The call graph and the module graph read the workspace index (ADR 013), so their
  folder's `python/indexFiles` batches run first, with the dirty documents as overlays; the page's
  busy banner shows "Indexing the workspace: {done} of {total} files" from their progress (D21).
- **Bases** (ADR 016). The source gets `params.base` from `ChangeTracker.baseFor()`, and the
  folder's files `WorkspaceFiles.baseRevision`, `bases` and `omittedBases` from `comparison()`; the
  source's own entry leaves the folder's bases when `params.base` carries it. A source that Git
  reports as unchanged gets `base: {revision, text}` with its saved text where no workspace
  compares it (the control flow, a file outside every folder). Git unavailable adds
  `git-unavailable`, a missing base `base-unavailable`, a capped folder `files-capped`, and an
  unreadable base of the only compared file `changes-partial` (the host's own diagnostics,
  ADR 012), next to the client's `rules-file-invalid`, so that the page shows them as banners.
- **Dirty documents above the engine's limit** are withheld where the request has a
  `WorkspaceFiles`; the control flow, and a class anatomy outside every folder, cannot withhold
  them, so the host sends nothing and shows a document of its own with only `file-too-large`.
- **What the page gets.** `setGraph` with the document (a state matrix is the class anatomy's
  document with `view` set to `stateMatrix`), its target (the folder and `document.focus`), the
  comparison (`hearback.diff.base` and `meta.baseRevision`), the graph settings and a serial;
  `setBusy` while a run works; `setBanner` with `failureBanner()` when it fails and `null` when it
  succeeds; `settings` when `hearback.graph.maxNodes` or `defaultHops` change. A page that loads
  (`ready`) gets the shown document, a newer unparsed one, the banner and the busy state again.
- **A file that does not parse (P1-025).** A newer document of the shown history entry without
  nodes and with `syntax-error` or `newer-syntax` goes to the page with the shown target, so the
  page keeps the last graph and shows the error over it; `openDiagnostic` indexes into that
  document, `openNode` into the one the page shows.
- **Re-analysis.** 500 ms after the last edit of a Python file that the view reads (the control
  flow: its own file; the other views: any file of the folder), at once after a save, after a
  setting of the analysis changed, when the workspace becomes trusted, and when Git reports other
  changes; a Git change waits for a run that is under way and then analyzes once more. A hidden
  panel only becomes stale and analyzes again in the foreground once its page is back.
- **History.** At most 50 entries (`graphSession.ts`); Show commands, tree items and view switches
  open an entry after the current one, Back and Forward move through them and do nothing at either
  end. An entry remembers the symbol its last analysis focused (`document.focus`, a control flow's
  function), which later requests name, so the view stays on its symbol while edits move it.
- **The page's requests.** `requestView {view, nodeId?, hops?}` looks the node up in the host's
  copy of the shown document (an id it does not have names nothing, P1-101) and opens that view of
  it: a class, function, method, property or attribute by id with its name as the fallback
  position, a control flow's entry by its function's id, a module by its file, any other node by
  its position; the call graph asks for exactly the hops given, else `hearback.graph.defaultHops`.
  `navigate` moves through the history; `retry` analyzes again as a user action (after Hearback:
  Restart Engine for a crash loop); `selectInterpreter` runs Hearback: Select Python Interpreter,
  then analyzes again. `openNode` reveals a node's name (or its start) in an editor, a ghost's in
  its base revision through `toGitUri`, and nothing for a node without a range; WP17 refines where
  and how. `compareWithLanguageServer` is WP24's, `exportFile` and `copyText` are WP25's.

### Small UI additions (D14, approved with the plan)

- `hearback.focusGraphSearch`, hidden, bound to Ctrl+F (Cmd+F) with the when clause
  `activeWebviewPanelId == 'hearback.graph' && !sideBarFocus && !panelFocus && !auxiliaryBarFocus
&& !inputFocus && !terminalFocus`: extension keybindings outrank the workbench's Find, so the
  guard keeps Find in the Explorer, the panel area, inputs and terminals. `activate()` registers it
  through `src/views/graphPanel.ts`; it gives the panel the focus and the page focuses its search.
- "Copy as Mermaid" in the export menu (WP25, ADR 019).
- The view switcher with Back and Forward in the page's toolbar.

No contributed commands beyond the four Show commands and Refresh Changes.

### The Changes tree (D17)

Repository and file levels come from Git; symbols are computed only when the user expands a file
or presses Refresh; welcome states use the context key `hearback.changes.state`; no activity-bar
badge; ghost symbols are listed; tooltips are plain text. WP19 builds it and adds its details here.

### CodeLens placement (D23)

Lenses on every class, function and method, nested functions included: a module-level or nested
function opens the control flow, a method its class anatomy focused on its row, a class its class
anatomy. WP18 builds them from the host scanner, never from the engine.

### Localizing engine texts by code (D24)

The engine sends codes with English fallbacks (`DiagnosticCode`, `UnresolvedReasonCode`, the
built-in rule ids). The webview and the host each keep `Record<…>` tables of literal strings
(`webview/src/l10n/`, `src/views/diagnosticText.ts`, `src/views/sideEffectRuleText.ts`), because
each l10n exporter needs its own API's literal calls; `test/repo/l10nCodes.test.ts` checks both
against the enums and the German bundle.

### Unsupported in 0.1.0 (D20)

Untitled documents, notebooks and `.pyi` files: only `file` documents are analyzed. A Show command
on another document says so in an information message.

### Test hooks (D19)

Hidden `hearback._test.*` commands are never contributed (`test/repo/manifest.test.ts` checks it,
P1-015) and live in `src/testing/testCommands.ts`. Those that only report are registered in every
mode; those that act exist only in `ExtensionMode.Test`, which VS Code sets for an extension's
tests.

| Command                             | Mode      | What it does                                                                                                                   |
| ----------------------------------- | --------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `hearback._test.graphPanelState`    | always    | What the page reported (`GraphPanelState`) and what the host shows (view, target, busy, banner, history).                      |
| `hearback._test.lastGraph`          | always    | The last `setGraph` the host sent, the unparsed one of P1-025 included.                                                        |
| `hearback._test.engineState`        | always    | The engine's state; starts nothing.                                                                                            |
| `hearback._test.changeTrackerState` | always    | The change tracker's state; `{start}` and `{baseOf, dirty}` act in Test mode only.                                             |
| `hearback._test.showDocument`       | Test only | Shows a `GraphDocument` without the engine and returns its serial, which `layoutDone` repeats (`GraphPanelState.shownLayout`). |
| `hearback._test.webviewAction`      | Test only | Sends a test action to the page: `clickNode`, `setFilters`, `setViewport`.                                                     |
| `hearback._test.resetRestartPolicy` | Test only | Clears the engine's crash history after kill tests.                                                                            |
| `hearback._test.restartEngine`      | Test only | Restarts the engine without a notification.                                                                                    |
| `hearback._test.engineStatus`       | Test only | Pings the engine, starting it, and returns its status.                                                                         |
| `hearback._test.resolveInterpreter` | Test only | Resolves an interpreter without asking.                                                                                        |
| `hearback._test.exportTo`           | Test only | WP25: exports the shown graph to a path.                                                                                       |
| `hearback._test.changesTree`        | always    | WP19: the Changes tree's items.                                                                                                |

The page honors test hooks only with `testMode` in its boot data: the `test` message runs a test
action, and the page reports `viewState` (its filters and the viewport its canvas shows, null
before it showed one) and `banners` (the keys of the banners it shows, a diagnostic's as
`diagnostic:<code>`) after each change.

### Refinements of the approved plan

To be reported to the owner for confirmation:

- **Acting test commands.** Besides the plan's list (webviewAction, exportTo, showDocument,
  resetRestartPolicy, restartEngine), `hearback._test.engineStatus` (which starts the engine) and
  `hearback._test.resolveInterpreter` (which probes interpreters) are registered in Test mode only.
  Before, both and `restartEngine` were registered in every mode.
- **The panel moves beside the code.** Retargeting reveals the panel beside the active editor when
  both share a group, instead of hiding the editor. Moving reloads the page; Chromium then often
  fires ResizeObserver's "loop completed with undelivered notifications", which the page no longer
  reports as an error (nothing failed).
- **Index before the call graph too.** The plan and the notes of milestone 4 name the index batches
  before the module graph; the call graph reads the same summaries (ADR 013), so it gets them too.
- **The module graph's second request.** After a module graph that timed out the controller asks
  once more (ADR 013: the engine keeps its progress). The first request is quiet; a timeout leads to
  the second, which notifies as the user action's request; any other failure of the first gets the
  one notification from the controller. Index batches and the second request carry the user action.
- **No repetition after `changes-partial`.** A comparison cut by the engine's budget is not asked
  for again automatically; the next edit, save, Git change or Retry asks again, and repeated
  requests converge (ADR 016).
- **Git changes do not cancel a run.** They make the panel analyze once more after it; edits,
  saves, settings and trust cancel it.
- **Explorer selections.** A single Python file selected is the focus of its folder's module graph;
  several files or folders are its scopes inside the folder of the first; the folder itself is the
  whole folder.
- **The panel's own target.** A Show command from the Command Palette while the graph panel has
  the focus (no active editor) switches the panel's view, as the view switcher does.
- **Files outside every folder.** The call graph gets the file's directory as the root and the file
  as the only file; the class anatomy and the control flow are sent without a workspace.
- **Host-made documents.** A dirty source above 1 MiB that the request cannot withhold gets a
  document of the host (no nodes, `file-too-large`, `meta.engineVersion` the extension's version);
  an omitted base of the only compared file gets `changes-partial` with `files: 1`.
- **Navigation before WP17.** `openNode` and `openDiagnostic` reveal in the editor that shows the
  file, else the first group without the panel, else beside; external and unresolved nodes do
  nothing until WP17 explains them.
- **A test-mode report of the banners.** P1-025's "sees the banner" needs the page's view of it: the
  page sends `banners` in test mode (a new page-to-host message, closed and size-limited like the
  others), and the host records it in `GraphPanelState.banners`. The CSP is unchanged.
- **Refresh Changes in WP16.** `hearback.refreshChanges` is contributed and registered now
  (`ChangeTracker.refresh()`), unrestricted in the Command Palette; WP19 adds its view title entry.
- **The editor's submenu needs `resourceScheme == file`,** as the plan writes. In a remote window
  the editor's resource may have another scheme; the manual remote check (P1-128) has to confirm
  that the submenu appears there.

## Consequences

- The Show commands, the view switcher, Back and Forward and Retry run the engine; the panel
  re-analyzes on its own only while it is visible, and a reloaded page shows the last state at
  once.
- The integration suite `Show commands` (`test/integration/views.test.ts`) runs every Show command
  through the real engine on the workspace's copy of the fixture, with a Uri and a folder, and sees
  the syntax error of an unsaved edit over the last graph (P1-025).
- Unit tests: `graphController.test.ts` (runs, cancellation, bases, host diagnostics, re-analysis,
  history, the page's requests), `graphSession.test.ts`, `targets.test.ts`, `commands.test.ts`,
  `hostDiagnostics.test.ts`, `graphPanel.test.ts` and `graphPanelState.test.ts`.
- Back and Forward stay enabled at either end of the history; a disabled state would need a host
  message.

## Alternatives considered

- One panel per view kind, or a serializer that restores the panel with a placeholder (D09): more
  panels to place, and the serializer needs an `onWebviewPanel` activation event.
- Requests keyed per file, as the client allows: a request for another file would not supersede the
  one before, and the panel would show results out of order.
- Re-analyzing hidden panels in the background: engine time for a view nobody sees, and the page
  would get the result only on reload anyway.
- Cancelling a run on every Git change: Git reports several changes while it starts, and the first
  result would wait for the last of them.
