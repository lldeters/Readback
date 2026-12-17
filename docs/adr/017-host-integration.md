# ADR 017: Host integration: the graph panel, its commands, the Changes view and the test hooks

- Status: Accepted
- Date: 2026-12-12

## Context

The approved Phase 1 plan puts the editor side of the views into this record: one graph panel
that the commands retarget (D09), quiet operation (D10), three small UI additions (D14), the
Changes tree (D17), the test hooks (D19), what 0.1.0 does not support (D20), where the CodeLenses
sit (D23) and how engine texts are localized (D24). WP16 builds the panel controller and the Show
commands; WP17 (editor sync and navigation), WP18 (CodeLens), WP19 (Changes tree) and WP24 (the
call graph's comparison with the language server, resolution step 4 of D05) follow it.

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
click, expanding a file or clicking a symbol in the Changes view, Refresh or Retry. The first view
request, or the Changes view once it is shown, acquires Git (`ChangeTracker.start()`).
Only user actions start the engine interactively (ADR 011) and may show one notification (P1-018);
re-analysis never does. Background problems go to banners, the log or the tree message.

### The Show commands

Hearback: Show Class Anatomy, Show Call Graph, Show Control Flow and Show Module Graph
(`hearback.show*`, P1-091) and Hearback: Refresh Changes. Hearback: Open Graph View stays.

- **Menus (P1-092).** A submenu `hearback.context` ("Hearback") in `editor/context`
  (`editorLangId == python && resourceScheme == file && !(resourceExtname =~ /^\.pyi$/i)`) and in
  `explorer/context`
  (`resourceLangId == python && !(resourceExtname =~ /^\.pyi$/i) || explorerResourceIsFolder`,
  where `&&` binds before `||`), so stub files get none, in any case (D20). It offers every view
  for a Python file and only the module graph for a folder. The Command Palette shows the Show
  commands when `editorLangId == python || activeWebviewPanelId == 'hearback.graph'`, Show Module
  Graph also when `workspaceFolderCount > 0`.
- **Arguments.** The Command Palette passes nothing: the active editor and its cursor count; with
  the graph panel focused, the command switches the panel's view as its switcher does; without
  either, Show Module Graph takes the only workspace folder or asks which one
  (`showWorkspaceFolderPick`), as it also does while the active editor shows no file (an untitled
  document, a `git:` version, the output), and the other views ask the user to open a Python file.
  The editor's submenu passes the document's Uri, whose editor's cursor counts. The Explorer passes
  its Uri and the selection: a single Python file is the focus of its folder's module graph,
  folders and several files are the module graph's scopes inside the folder of the first, and a
  file's other views have no cursor, even when the active editor shows that file. A Changes tree
  item passes a `SymbolReference` (`{file, nodeId}`), which the views name as `params.symbol`.
  Targets resolve asynchronously (a stat, a file read, a Quick Pick); only the Show command the user
  ran last shows its target.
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
  file, compared like the file system compares paths (`pathKey`). History entries are told apart by
  view, folder, file, symbol or position, hops and scopes (`sameTarget()`, paths compared with
  `pathKey`); the test state and `setGraph` report the folder with the node (`{root, nodeId}`),
  by which the page keys its view state. A file outside every folder has the root `''` and is
  analyzed on its own: the class anatomy and the control flow without a workspace, the call graph
  with its own directory as the root and the file as the only file, so its module is named by its
  stem. The module graph needs a folder and says so in an information message.

### The panel controller

`src/views/graphController.ts` (vscode-free; `graphPanel.ts` adapts the panel, the workspace and
the editor) runs the analysis of a target and tells the page what it shows.

- **Runs.** One at a time: a newer target or a re-analysis cancels the run before it, its index
  batches and its request, and only the current run posts. Every request of the panel has one key
  (`{owner: 'panel', view: 'graph'}`), so the client drops a superseded one before it is sent, also
  across files. Requests are foreground work, because the panel asks only while it is visible. A
  re-analysis that replaces a user action's run before it answered stays that user action (its
  interactive engine start, its one notification), and every run clears the stale mark, so a page
  that loads while a Show command's run works does not replace it.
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
  VS Code drops a posted message only when the page it went to is gone (hidden without
  `retainContextWhenHidden`, moved to another group, or replaced while it loaded) or the panel
  was closed, and the page that follows reports `ready`, so the panel resends nothing. The first
  message a page loses is logged as a warning, the others it loses and those of a closed panel at
  debug level (milestone 6 follow-ups, confirmed by the owner on 2026-12-16: checked in VS Code
  1.105.1's webview code after one keyboard run under load ended with a ready page that never got
  its class anatomy, which this path does not explain).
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
  end. An entry remembers the symbol its last analysis focused as its own (`document.focus`, a
  control flow's function), where its name was in the working text, and the id the base has for it
  (`focusBase`: the `renamedFrom` the engine reports, else its own id where the base has it); later
  requests name that symbol (before the one the entry was opened for) with that position as the
  fallback, so the view stays on its symbol while edits move it. When the shown function is deleted
  or renamed, one rule applies in every view (`inPlaceOf()` in `graphController.ts`), decided by the
  owner on 2026-12-15 (D-M5-1, see "The shown function deleted or renamed" below):
  - The call graph and the class anatomy fall back to the position by themselves when the symbol
    is gone, with the old name's `symbol-not-found`. The control flow does not, so when its answer
    has no such function or only the ghost of a base that still has it, the same run asks once
    more at the name's position, quietly (never as a user action; the first answer stands if that
    fails).
  - When the engine confirms that the function found there is the lost one, the panel follows it
    silently: its `renamedFrom` is the lost id, or its base id is the one the entry remembers
    (renamed again, as a rename typed in several steps is, or renamed back, an undo). The old
    name's `symbol-not-found` goes, and the entry takes the function over. The control flow's entry
    carries `renamedFrom` too ([ADR 016](016-change-detection.md)).
  - Any other function there (new, modified, unchanged, of the same own name, or any function in a
    document without change statuses, where nothing can confirm a rename) is shown with the host's
    `symbol-replaced` in place of the old name's `symbol-not-found`, a warning banner such as
    `"m.helper" was not found; showing "m.fetch", which is now at its place.`: the panel never
    switches silently. The entry keeps asking for its own symbol, so the notice stays while the
    view follows the position, and it goes when the function comes back by its id (the deletion
    undone) or a confirmed rename of it appears at the position. An explicit choice ends the
    following: a Show command, a CodeLens, a tree item, the view switcher, Back and Forward leave
    the entry, which adopts the function it showed, so that coming back shows that function
    without the notice. Retry and Select Interpreter analyze the same entry and keep following.
  - Nothing at the position: the engine's answer stays, the control flow's ghost (whose entry then
    asks by the id alone, since a ghost has no working position), the class anatomy's ghost (it
    finds a deleted method of the base by its id and does not look at the position) and the call
    graph's ghost or `symbol-not-found`.
- **The page's requests.** `requestView {view, nodeId?, hops?}` looks the node up in the host's
  copy of the shown document (an id it does not have names nothing, P1-101) and opens that view of
  it: a class, function, method, property or attribute by id with its name as the fallback
  position, a control flow's entry by its function's id, a module by its file, any other node by
  its position; the call graph asks for exactly the hops given, else `hearback.graph.defaultHops`.
  `navigate` moves through the history; `retry` analyzes again as a user action (after Hearback:
  Restart Engine for a crash loop); `selectInterpreter` runs Hearback: Select Python Interpreter,
  then analyzes again. `openNode`, `openDiagnostic` and `openDiff` are WP17's (see Editor sync
  and navigation). `compareWithLanguageServer` is WP24's (see The language-server comparison),
  `exportFile` and `copyText` are WP25's.

### Editor sync and navigation (WP17)

The graph and the code follow each other in both directions (P1-102, P1-103, P1-158), on the host
and without the engine: the page sends node ids only, and the host resolves them in its copy of
the document it sent, so a page can never name a location the engine did not report.

- **One comparison of paths.** `src/shared/pathKey.ts` is the only comparison of a `Range.file`
  with an editor's `Uri.fsPath`, of Git's paths with the workspace's and (WP19) of the tree's
  paths with the shown document's: case-insensitive on Windows and macOS (so 'C:' and 'c:' name
  the same drive), NFC on macOS (Git reports precomposed names), and on Windows `/` and `\` alike.
- **A click reveals the code** (`navigation.ts`). A click or Enter (`openNode` with `focusEditor`
  false) selects the node's name (`selectionRange`, else the start of its range, D22) without
  taking the focus; a double-click or Shift+Enter focuses the editor. The selection is centred
  when it is outside the viewport (`InCenterIfOutsideViewport`). A ghost's range carries its base
  revision: it opens that revision's text read-only through the Git extension's `toGitUri`. An
  unresolved node has no range: it opens at the evidence of the edge into it (the call site, the
  base expression, the import), the working tree's before the base version's, the whole evidence
  selected. An external node has no file Hearback could show: the status bar says so for five
  seconds (the user clicked; never a notification), and the details pane says so in place of
  "Show in editor". A control flow's exit and a module graph's package directory have no location
  and open nothing. `openDiagnostic` goes to the diagnostic's range, or the start of its file.
- **Where it opens** (`columnChoice.ts`). In the visible editor that shows the same document, else
  one that shows the same file in another form (the working file for a base version), else the
  first editor group without the panel, else beside the panel, so the code and the graph stay
  side by side.
- **Comparing a ghost.** The details pane offers "Compare with Working Tree" on a ghost, which
  posts `openDiff {nodeId}` (a page-to-host message added by WP17): the host opens `vscode.diff`
  of the base version with the working file of the ghost's nearest container that the working
  tree has, else of its own file; a ghost of a file the working tree no longer has opens alone.
- **Cursor sync** (`editorSync.ts`). The innermost node whose range holds the cursor (the
  selection's active end) of a file editor is highlighted (`highlight`); a cursor on a decorator
  line highlights its definition (D22). Ranges with a revision never take part. At most one lookup
  every 120 ms, the first at once and the last always. A newly shown document highlights the node
  at the cursor of the active file editor, or of the last one while the panel has the focus. A
  cursor in another file clears the highlight; editors of other schemes (the output, a git: base
  version, untitled documents) never sync. The highlight is visual only: it never moves the
  viewport or the keyboard focus. A reloaded page gets it again, and the test state reports it
  (`hearback._test.graphPanelState`).
- **No echo.** Our own reveal moves the editor's cursor; a selection equal to the revealed range
  within 500 ms is its echo and leaves the highlight alone, so a click on a node never moves the
  highlight to its container or to the function around an unresolved call.

### The language-server comparison (WP24)

Resolution step 4 of D05 (ADR 013) is an explicit action without a setting: the call graph's
button "Compare with language server" sends `compareWithLanguageServer`, and the panel controller
(`GraphController.compareWithLanguageServer()`) compares the call graph it shows with VS Code's call
hierarchy, which a Python language server such as Pylance or basedpyright provides (P1-071). It is a
user action that starts no engine and shows no notification; the page's busy state shows while it
runs, and its result is part of the page.

- **Asking** (`src/views/callHierarchyCompare.ts`, vscode-free, over the adapter
  `src/views/callHierarchyCommands.ts`). `vscode.prepareCallHierarchy` at the name of the call
  graph's function (the `selectionRange` of `document.focus`), then `vscode.provideOutgoingCalls`
  and `vscode.provideIncomingCalls` level by level up to the call graph's hops (the history entry's
  hops, else `hearback.graph.defaultHops`), in both directions, as the engine's request has them.
  Only items inside the call graph's workspace folder (for a file outside every folder: the file)
  are asked for their calls, as the engine does not follow calls into external code; at most 100
  items per direction, with at most 8 calls in flight. Everything within 5 s: VS Code runs the
  providers with `CancellationToken.None`, so Hearback cannot cancel them and ignores late answers.
  VS Code asks only the first provider for the document, returns only its first root, and answers
  `[]` both without a provider and when the provider knows nothing at the position.
- **Mapping** (`src/views/callHierarchyMerge.ts`, vscode-free). An item of the language server is
  the document's node in the same file (pathKey) whose name contains the item's name position, or
  whose range contains it while the item's range contains the node's name (the engine measures a
  definition from its first decorator, a language server may from `def`); the innermost such node
  wins. Ghosts of a compared document and edges that only the base has take no part: the language
  server knows the working tree only.
- **Merging.** A call between two nodes with an engine edge confirms it
  (`CallEdgeProps.languageServer` `confirmed`). Otherwise the call's sites (in the caller's file)
  are matched with the evidence of the caller's engine edges, the smallest evidence first: an edge
  into an unresolved node becomes `resolved`, and the language server's target gets an edge of its
  own; an edge into another node is confirmed when the language server names the same target in a
  form the document does not have (a class around the engine's `__init__`, a stub of the standard
  library for an external node). A call only the language server reports becomes an edge
  `ls:calls:<source>-><target>` with `confidence` `inferred`, `props.resolvedBy` `languageServer`
  and its sites as evidence. An end the document lacks becomes a node `ls:<file>:<line>:<character>`
  (its name position), of the kind its symbol kind maps to (module, class, method, function),
  labeled with the language server's name (shortened to 120 characters, bidi controls escaped), with
  its range and name range and without props or change status. Callees outside the folder that match
  no engine call site, such as builtins (D05: no call targets), and callers outside the folder are
  not drawn. An engine edge whose caller's outgoing calls or whose callee's incoming calls the
  language server answered, and that it did not report, is `notReported`; edges into unresolved
  nodes stay unmarked unless resolved. VS Code answers `[]` also when a provider throws (it logs the
  error and never rejects the calls commands), so an empty answer where the engine has a `certain`
  call is no answer: it judges nothing and makes the comparison incomplete. Each direction counts
  by its own answers: a caller named only in an incoming answer, such as a recursive function in
  its own incoming calls, has not answered its outgoing calls. The merged document keeps the
  engine's cap for call graphs, min(10 × maxNodes, 3,000) nodes (`callGraphNodeCap()`, pinned
  against `graph.py` in `test/repo/limits.test.ts`); calls beyond it are left out.
- **What the page gets.** A new `setGraph` with the merged document for the same target, comparison
  and settings (a new serial), then `languageServer {comparison}`: the outcome (`compared`,
  `unavailable`, `baseOnly` for a function that only the base version has, `failed` when a command
  rejects, `graphChanged` when a re-analysis showed a newer document of the same call graph before
  the answer arrived, so that nothing was merged), whether it is `complete` (every item within the
  hops answered in time and not with an empty answer where the engine has a certain call, nothing
  left out at the cap) and the numbers of confirmed, not reported, resolved and added edges. The
  page shows it as a banner (a status, not an alert) until the next `setGraph`; a reloaded page
  gets both again. A newer unparsed document of P1-025 is sent again after the merged one, so that
  its error stays over the merged graph. Comparing again merges into the engine's document
  (`withoutComparison()`). Re-analysis (an edit, a save, a Git change, a setting) shows the
  engine's document and drops the comparison; only the user repeats it. A comparison that the user
  leaves for another view or history entry before it answers shows nothing.
- **On the page.** The two disagreements are labeled on the canvas in the middle of the edge, as the
  module graph's cycle marks are placed (near the start, where a control flow's branch labels sit,
  the call graph's edges leave a box together): "language server only" and "not in language server";
  the legend explains both labels when the graph shows them. The aria labels and the details pane's
  edge buttons name every result: "reported only by the language server", "not reported by the
  language server", "resolved by the language server", "confirmed by the language server", and
  Jedi's "found by Jedi" (step 3). The texts are `Record<…>` tables over `ResolvedBy` and
  `LanguageServerCheck` in `webview/src/graph/languageServer.ts`, checked by
  `test/repo/l10nCodes.test.ts`; the host shows none of them and has no table.

### Small UI additions (D14, approved with the plan)

- `hearback.focusGraphSearch`, hidden, bound to Ctrl+F (Cmd+F) with the when clause
  `activeWebviewPanelId == 'hearback.graph' && !sideBarFocus && !panelFocus && !auxiliaryBarFocus
&& !inputFocus && !terminalFocus`: extension keybindings outrank the workbench's Find, so the
  guard keeps Find in the Explorer, the panel area, inputs and terminals. `activate()` registers it
  through `src/views/graphPanel.ts`; it gives the panel the focus and the page focuses its search.
- "Copy as Mermaid" in the export menu (WP25, ADR 019).
- The view switcher with Back and Forward in the page's toolbar.

No contributed commands beyond the four Show commands and Refresh Changes.

### The Changes tree (D17, WP19)

Repository and file levels come from Git; symbols are computed only when the user expands a file
or presses Refresh; welcome states use the context key `hearback.changes.state`; no activity-bar
badge; ghost symbols are listed; tooltips are plain text. `src/views/changesTreeModel.ts`
(vscode-free) decides what the tree lists and when the engine runs; `src/views/changesTree.ts`
words the items and adapts the `TreeView`.

- **Where.** The activity bar container `hearback` ("Hearback", `media/hearback-activitybar.svg`,
  24 × 24, allowlisted in `.vscodeignore`) holds the view `hearback.changes` ("Changes").
  Contributing the view activates the extension implicitly (`onView`), so `activationEvents` stays
  `['onLanguage:python']`.
- **Levels.** The top level lists the repositories the change tracker follows that have changed
  Python files, sorted by root, each with its base in the description ("vs HEAD (abc1234)", "vs the
  merge base with main (abc1234)"); below them their changed files, sorted by repository-relative
  path, with the marker and the folder in the description; below a file its added, modified and
  deleted symbols in `diff/compare`'s order (each ghost after its parent's children), named by
  their qualified name inside the module (a module by its dotted name). Unchanged symbols, also
  containers with changed descendants and formatting-only changes, are not listed.
- **Git when shown, the engine on expansion only.** Showing the view, or VS Code asking for its top
  level, acquires Git (`ChangeTracker.start()`), never the engine. A file's symbols come from
  `diff/compare` only once VS Code reports the user's expansion (`onDidExpandElement`) or on
  Refresh. `getChildren` never sends a request: VS Code also asks for the children of an expanded
  file whenever the tree refreshes. It waits up to 1 s for the expansion event and otherwise shows
  a note that says how to show the symbols. The request is keyed by the owner `changes`, the view
  `diffCompare`, the repository and the file. It has the priority `expanded`, the user action for
  an expansion and the first file of a Refresh, the document's text when it has unsaved changes
  (`text: null` for a deleted file), the base of `ChangeTracker.baseFor()` (a renamed file's with
  `base.file`) and the innermost workspace folder as `workspace.root`. An unsaved text above 1 MiB
  gets `file-too-large` without a request, because `diff/compare` cannot withhold its source.
- **Kept until something changes.** A file keeps its symbols until Refresh, or until a new snapshot
  reports another change kind, base path, conflict state or base revision for it; the file then
  gets a new item id, VS Code shows it collapsed, and its next expansion computes the symbols anew.
  Edits of a file whose Git status stays the same show after Refresh.
- **Refresh** (the view title's button, Hearback: Refresh Changes) refreshes the tracker and, once
  it has settled (`ready()`), recomputes the symbols of every expanded file.
- **Notes under a file.** The diagnostics that explain missing change information
  (`syntax-error`, `newer-syntax`, `base-syntax-error`, `file-too-large`, `file-unreadable`,
  `changes-partial`, `git-unavailable`, `base-unavailable`), worded by `diagnosticMessage()`; a
  failed analysis, worded by `describeAnalysisFailure()` (a user action's failure also gets the
  client's one notification, whose Retry computes the file again); "No class, function, method or
  property changed." for a file with formatting or comment changes only.
- **Items.** Labels, descriptions and tooltips are plain strings, with bidirectional controls shown
  as escapes; a string tooltip is plain text in a tree. The description carries the marker + ~ −
  and a detail ("docstring only", "imports reordered only", "members reordered only", "renamed from
  …"); the tooltip names the kind, the status and the detail in sentences; each item has an
  accessibility label. Icons are theme icons in the core `charts.*` colors: `diff-added`,
  `diff-modified`, `diff-removed` and `diff-renamed` for files, `symbol-module`, `symbol-class`,
  `symbol-function`, `symbol-method` and `symbol-property` for symbols; green for added, yellow for
  modified, red for deleted, blue for a renamed file. Context values: `hearback.repository`,
  `hearback.file.<kind>`, `hearback.symbol.<kind>.<change>`, `hearback.note`.
- **A click on a symbol** runs the hidden `hearback.openChangedSymbol` (not contributed, registered
  in every mode) with `{file, nodeId, kind}`, which it checks like any argument: a class, method or
  property opens the class anatomy focused on it, a function its control flow, a module the class
  anatomy of its file, ghosts included (the views look a ghost's id up in the base version). The
  context menu of a symbol (`view/item/context`, when the view is `hearback.changes` and
  `viewItem =~ /^hearback\.symbol\./`) offers the Show commands, which take the symbol as a
  `SymbolReference`: the class anatomy and the module graph on every symbol, the call graph only on
  functions and methods (`/^hearback\.symbol\.(function|method)\./`), the control flow also on
  properties, as the engine looks them up (`DEFINITION_KINDS`).
- **Welcome states.** `hearback.changes.state` is `loading`, `untrusted`, `extensionDisabled`,
  `gitDisabled`, `gitMissing`, `noRepository`, `notOpened`, `baseNotFound`, `noChanges` (each with
  welcome content) or `changes`. When the only repository has no base,
  `hearback.changes.baseProblem` (`noCommit`, `invalidMainBranch`, `mainBranchNotFound`,
  `noMainBranch`) selects its welcome content, with a button that opens the `hearback.diff`
  settings. VS Code shows welcome content only while the tree is empty and its message is empty,
  and the content is static: the base problems of several repositories, which name branches, go
  into `TreeView.message`, one sentence per repository; the base that all repositories share goes
  into `TreeView.description`.
- **Limits the tree does not detect** (`git.untrackedChanges` set to hidden, `git.statusLimit`,
  `diff.renames=copies`, owner decision D-M4-6) are documented in the README (WP28), not shown in
  the tree.

### CodeLens placement (D23) and the quiet start (WP18)

Lenses on every class, function and method, nested functions included: a module-level or nested
function opens the control flow, a method its class anatomy focused on its row, a class its class
anatomy. WP18 builds them from the host scanner, never from the engine.

- **Where.** `src/views/codeLens.ts` registers a provider for Python files on disk,
  `{language: 'python', scheme: 'file'}`, so untitled documents and notebook cells get no lenses
  (D20). Each definition the scanner finds (`scanPythonDefinitions()`, ADR 013) gets one lens
  titled "Visualize" on the first line of its range, which starts at the first decorator (D22);
  a property's getter and setter are one definition with one lens. The hover text names the view
  ("Show the control flow of this function") and no identifier of the analyzed code.
- **What a click shows.** The lens runs the hidden command `hearback.visualize` (not contributed,
  so it appears in no menu and in no Command Palette; registered in every mode) with a plain
  argument `{file, view, localId, position}`, which the command checks like any argument. It hands
  the panel controller a target like the Show commands do: the file's innermost workspace folder
  (or `''`), the view, and the position of the definition's name. A class's or method's name
  position makes the engine focus that card or row (`ClassAnatomyParams.position`), a function's
  name position makes the control flow pick that function, nested ones included. A click is a
  user action: it may start the engine and show the one notification of a failure (P1-018).
- **The setting.** `hearback.codeLens.enabled` (boolean, default true, scope window) is read every
  time VS Code asks for lenses; a change fires `onDidChangeCodeLenses`, so VS Code asks again and
  the lenses go or come back without a reload (P1-121).
- **Activation.** `activationEvents` is exactly `['onLanguage:python']` (P1-016): the first Python
  document activates the extension for its lenses, and the contributed commands and views activate
  it implicitly (VS Code 1.74 and later). Activation, the lenses and cursor sync start no engine,
  resolve no interpreter and acquire no Git (D10).
- **The quiet-start proof.** A root-level `suiteSetup` in `test/integration/activation.test.ts`
  runs before every suite, whatever order Mocha loads the files in: it activates the extension,
  opens `retrying_client.py` in an editor, waits 3 s, collects the lenses with
  `vscode.executeCodeLensProvider` and records `hearback._test.engineState`, which must still be
  `idle` (P1-017, P1-089). The suites that run the Show commands later see it `running`. The same
  hook shows the Hearback container (WP19) before its wait, and after it waits until the Changes
  view and the change tracker agree (the view read before and after the tracker, every repository
  with its base), before it collects the lenses.

### Localizing engine texts by code (D24)

The engine sends codes with English fallbacks (`DiagnosticCode`, `UnresolvedReasonCode`, the
built-in rule ids). The webview and the host each keep `Record<…>` tables of literal strings
(`webview/src/l10n/`, `src/views/diagnosticText.ts`, `src/views/sideEffectRuleText.ts`), because
each l10n exporter needs its own API's literal calls; `test/repo/l10nCodes.test.ts` checks both
against the enums and the German bundle.

### Unsupported in 0.1.0 (D20)

Untitled documents, notebooks and `.pyi` files: only `file` documents are analyzed. A Show command
on another document says so in an information message.

Stub files are filtered out (owner decision of 2026-12-15). VS Code opens a `.pyi` file as Python,
so `language: 'python'` alone would offer it everything a `.py` file gets, while the engine's
workspace analyses read `.py` files only. `isStubFile()` (`targets.ts`, the extension `.pyi` in
any case) decides at every entry point:

- the CodeLens provider gives a stub file no lenses, and `hearback.visualize` with a stub file's
  argument shows the Show commands' message (below) instead of a view;
- the Show commands show the information message "Hearback does not support stub files (.pyi) in
  this version." instead of a view, whether the Command Palette (the active editor), a submenu (a
  Uri), a keybinding or a `SymbolReference` asks, for every view, the module graph included (it
  would have no module to focus); stub files in a wider Explorer selection are left out of the
  module graph's scopes;
- the editor's and the Explorer's Hearback submenu leave stub files out
  (`!(resourceExtname =~ /^\.pyi$/i)`, see "Menus" above). VS Code gives `CLIENT.PYI` the language
  `python` too, while `resourceExtname` keeps the case, so the check ignores case as `isStubFile()`
  does; `test/integration/manifest.test.ts` shows that VS Code 1.105 parses the negated group. The
  Command Palette keeps the Show commands for a stub file's editor, so the message explains why
  nothing opens: the palette's resource keys follow the focused part, and a `.pyi` selected in the
  Explorer would otherwise hide them from the Python file in the editor;
- the Changes tree lists `.py` files only (`isAnalyzedFile()`), so it offers no stub file. Its
  hidden command `hearback.openChangedSymbol` still shows the message for a stub file's argument,
  as `hearback.visualize` does, since anyone can run it.

### Test hooks (D19)

Hidden `hearback._test.*` commands are never contributed (`test/repo/manifest.test.ts` checks it,
P1-015) and live in `src/testing/testCommands.ts`. Those that only report are registered in every
mode; those that act exist only in `ExtensionMode.Test`, which VS Code sets for an extension's
tests.

| Command                                    | Mode      | What it does                                                                                                                                       |
| ------------------------------------------ | --------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `hearback._test.graphPanelState`           | always    | What the page reported (`GraphPanelState`) and what the host shows (view, target, busy, banner, history, highlight, comparison).                   |
| `hearback._test.lastGraph`                 | always    | The last `setGraph` the host sent, the unparsed one of P1-025 included.                                                                            |
| `hearback._test.engineState`               | always    | The engine's state; starts nothing.                                                                                                                |
| `hearback._test.changeTrackerState`        | always    | The change tracker's state; `{start}` and `{baseOf, dirty}` act in Test mode only.                                                                 |
| `hearback._test.showDocument`              | Test only | Shows a `GraphDocument` without the engine and returns its serial, which `layoutDone` repeats (`GraphPanelState.shownLayout`).                     |
| `hearback._test.webviewAction`             | Test only | Sends a test action to the page: `clickNode`, `setFilters`, `setViewport`, `export` (WP25, [ADR 019](019-export-formats.md)).                      |
| `hearback._test.resetRestartPolicy`        | Test only | Clears the engine's crash history after kill tests.                                                                                                |
| `hearback._test.restartEngine`             | Test only | Restarts the engine without a notification.                                                                                                        |
| `hearback._test.engineStatus`              | Test only | Pings the engine, starting it, and returns its status.                                                                                             |
| `hearback._test.resolveInterpreter`        | Test only | Resolves an interpreter without asking.                                                                                                            |
| `hearback._test.exportTo`                  | Test only | WP25: exports the shown graph to a path, without a dialog, and returns the outcome ([ADR 019](019-export-formats.md)).                             |
| `hearback._test.changesTree`               | always    | The Changes view: its state, message, description and items; `{expand: [file]}` (Test mode only) expands files as the user does.                   |
| `hearback._test.compareWithLanguageServer` | Test only | WP24: compares the shown call graph with the language server as the page's button does; returns the result once it is sent to the page, else null. |

The page honors test hooks only with `testMode` in its boot data: the `test` message runs a test
action, and the page reports `viewState` (its filters and the viewport its canvas shows, null
before it showed one) and `banners` (the keys of the banners it shows, a diagnostic's as
`diagnostic:<code>`, then `more:<N>` for the diagnostics that "Show N more messages" hides, which it
does not list) after each change.

### Refinements of the approved plan

Confirmed by the owner on 2026-12-15:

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
- **Navigation before WP17.** `openNode` and `openDiagnostic` revealed in the editor that showed
  the file, else the first group without the panel, else beside; external and unresolved nodes did
  nothing. WP17 replaced this (Editor sync and navigation).
- **A test-mode report of the banners.** P1-025's "sees the banner" needs the page's view of it: the
  page sends `banners` in test mode (a new page-to-host message, closed and size-limited like the
  others), and the host records it in `GraphPanelState.banners`. The CSP is unchanged.
- **Refresh Changes in WP16.** `hearback.refreshChanges` is contributed and registered now
  (`ChangeTracker.refresh()`), unrestricted in the Command Palette; WP19 adds its view title entry.
- **The editor's submenu needs `resourceScheme == file`,** as the plan writes. In a remote window
  the editor's resource may have another scheme; the manual remote check (P1-128) has to confirm
  that the submenu appears there.

### Refinements of the approved plan (WP17)

Confirmed by the owner on 2026-12-15:

- **pathKey from the file system path.** The plan defines the key as `Uri.file(path).toString()`,
  compared case-insensitively on Windows and macOS. `toString()` percent-encodes and does not
  normalize Unicode, so it would disagree with Git's precomposed names on macOS; the key is the
  file system path instead, with the NFC and case folding the change tracker already used, plus
  both separators alike on Windows. It moved from `src/engine/analysis/fileSet.ts` to
  `src/shared/pathKey.ts`, where the webview project compiles it too, so the platform is an
  argument.
- **External nodes explain themselves twice.** The plan says they "explain why there is no
  location" without a message for it: the status bar does after a click (no notification, no new
  protocol message), and the details pane does in place of "Show in editor". A control flow's exit
  and a package directory, which the plan does not name, open nothing, and the pane offers no
  "Show in editor" for them.
- **Unresolved evidence.** An unresolved node opens at the first evidence of the edges into it,
  preferring the working tree's, with the whole evidence range selected (a node's name is
  selected likewise).
- **The details pane's comparison needs a message.** "The details panel offers vscode.diff" had
  no page-to-host message: `openDiff {nodeId}` is new (closed and size-limited like the others;
  no CSP change). The working side is the file of the ghost's nearest container in the working
  tree (a renamed file's new path), else the ghost's own file; a deleted file's ghost opens its
  base version alone. Only ghosts offer it, as the plan says; modified nodes do not.
- **Column choice.** The same document first, then the same file in another form, which the plan
  does not distinguish; editors without a column (embedded editors) do not count.
- **Cursor sync details.** The cursor is the selection's active end. A newly shown document
  highlights the node at the cursor at once, from the active file editor or the last one while the
  panel has the focus; a cursor in a file the graph does not show clears the highlight. The
  highlight never moves the viewport: the plan says "highlights", and moving the canvas with
  every cursor move would also overwrite the viewport the page keeps across hiding (P1-117).
- **Echo suppression** also covers `openDiagnostic`'s reveal and a document shown within the
  500 ms; a base version's reveal never echoes, because git: editors never sync.
- **`focusNode` stays unused in 0.1.0.** The protocol and the page keep the host-to-page message
  that the plan, ADR 018 and the notes of milestone 4 name, but the host never sends it: a Show
  command, a CodeLens or a tree item that names a node re-requests the view, and `setGraph`'s
  target focuses that node; cursor sync only highlights (above). It is there for a later use, such
  as a click that names a node of the document already shown.

### Refinements of the approved plan (WP18)

Confirmed by the owner on 2026-12-15:

- **Properties open the class anatomy.** The plan maps classes, methods and functions; the scanner
  also yields properties (a getter folded with its setter and deleter, as the engine does). A
  property's lens opens the class anatomy focused on its row, like a method's, since the engine
  focuses properties there.
- **No lenses above 1 MiB.** A text larger than the engine accepts (1 MiB in UTF-8, the limit of
  `ENGINE_FILE_LIMIT`) gets no lenses: no view could show its definitions (the engine reports
  `file-too-large`), and the scanner does not run over it while the user types. The Show commands
  already skip the scanner there.
- **A click finds its definition again.** VS Code moves a lens with the edits above it but not the
  arguments of its command, so the command scans the open document's current text again and takes
  the position of the definition with the lens's local id (and the same view); a definition that
  is gone keeps the lens's position, and the engine shows what is there.
- **Hover texts.** The plan gives the lens title only; each lens also has a hover text per kind
  (class, method, property, function) that names no identifier of the analyzed code.
- **`.pyi` files get no lenses.** The plan's selector (`language: 'python'`) covers stub files, as
  the Show commands and the editor's submenu did; the owner decided on 2026-12-15 to filter them
  out (D20 above), so the provider checks the extension.

### Refinements of the approved plan (WP19)

Confirmed by the owner on 2026-12-15:

- **Welcome states.** The plan names untrusted, gitDisabled, gitMissing, noRepository, notOpened and
  baseNotFound. The tree adds `extensionDisabled` (the built-in Git extension is disabled, a reason
  of its own since milestone 2), `loading` (Git is being acquired) and `noChanges` (nothing changed
  since the base), and a second context key, `hearback.changes.baseProblem`, so that the welcome
  content of baseNotFound can say which base problem it is (the schema has four, none called
  baseNotFound).
- **Dynamic text only where welcome content cannot show.** "Dynamic text goes into TreeView.message"
  would hide the welcome content, which VS Code shows only while the message is empty. The message
  therefore carries only the base problems of several repositories; a single repository's problem
  is its static welcome content, and the base is in the description.
- **Git when the view is shown.** D10 acquires Git "only when needed": the tree's repository level
  needs it as soon as the view is shown, so showing the view acquires Git, never the engine.
- **The expansion event decides.** `getChildren` of a file never starts a request (VS Code also
  calls it when the tree refreshes); the user's expansion (`onDidExpandElement`) and Refresh do. A
  file whose expansion event does not come within 1 s shows a note on how to show its symbols.
- **Symbols are kept.** A file keeps its symbols until Refresh or until its Git status or base
  changes; it then gets a new item id and shows collapsed, so that only the next expansion computes
  them. Edits whose Git status stays the same show after Refresh.
- **Item ids.** `<root>|<file>|<nodeId>` can collide, since a path may contain `|`, and VS Code
  rejects a duplicate id: the ids are JSON arrays (`[repository, file, node id]`); a file's id adds
  the generation of its change.
- **A module opens the class anatomy of its file**; the plan names no view for modules. Unchanged
  containers and formatting-only changes are not listed, repositories without changed Python files
  neither.
- **No side effects in the tree.** The notes of milestone 4 asked for `sideEffectRuleText()`, but
  `diff/compare` reports no props; the views show side effects.
- **The context menu's when clause** adds `view == hearback.changes` to the plan's
  `viewItem =~ /^hearback\.symbol\./`, and Refresh Changes gets the `$(refresh)` icon for the view
  title. Since the review of milestone 5, Show Call Graph and Show Control Flow narrow the plan's
  regex to the kinds they can show (functions and methods; the control flow also properties): on a
  module or a class they always ended in an empty view with `symbol-not-found`.
- **The integration label's checkout.** VS Code 1.105 does not open the repository in the parent
  folder of the integration workspace, so the Changes view shows `notOpened` (P1-096). Newer VS Code
  versions (1.150 in this sandbox) open it for the workspace folder, so there the view lists the
  checkout's changed Python files or shows `noChanges`; the root hook's test accepts what the
  tracker reports.

### Refinements of the approved plan (WP24)

Confirmed by the owner on 2026-12-15:

- **A host-to-page message for the result.** "Without a provider, a banner explains why" had no
  message: `setBanner` carries analysis failures only, and no `DiagnosticCode` fits. The new message
  `languageServer {comparison}` (closed: a known outcome, a boolean and four integer counts; no
  text) carries the outcome, and the page words it. A host-only diagnostic code would have changed
  the contract and its mirror in the engine for something that is no fact about the document. The
  CSP is unchanged.
- **No provider and no answer look alike.** VS Code answers `[]` without a provider and when the
  provider knows nothing at the position, so the banner names both causes. A function that only the
  base version has is not asked about (`baseOnly`), and a command that rejects ends the comparison
  as `failed`; both are banners, not notifications.
- **Nodes for what the document lacks.** The plan names edges only; a call into or from a definition
  that the engine's graph does not hold needs an end, so the comparison adds a node `ls:…` for it
  (above). Callees outside the folder are drawn only where they resolve an unresolved call, since
  the host cannot name the external package the engine would collapse them into.
- **What counts as a disagreement.** `notReported` only for edges of items whose calls the language
  server answered within the budget; unresolved edges stay unmarked unless resolved; at an engine
  call site, a class around the engine's `__init__` and a stub for an external node confirm the
  edge. An edge is `resolved` only together with the edge that shows its target, so not beyond the
  node cap.
- **Limits.** 5 s for the whole comparison (the plan's budget), at most 100 items per direction and
  8 calls in flight; a prepare that misses the budget gives a `compared` result that is incomplete
  and judges nothing. The merged document keeps the engine's node cap of call graphs.
- **How disagreements are flagged.** Labels on the canvas for the two disagreements (also drawn by
  the SVG and PNG export, which draws the edge labels); agreements only in aria labels and the
  details pane; legend entries for the labels. Jedi's "found by Jedi" comes with this package, as
  `ResolvedBy` covers steps 3 and 4.
- **A snapshot.** Re-analysis drops the comparison, and nothing repeats it automatically (D10: no
  language server work the user did not ask for).
- **A test command.** `hearback._test.compareWithLanguageServer` (Test mode only) runs the
  controller's method, so the integration test needs no page test action; the page's button is
  covered by `webview/test/CallGraphView.test.tsx`.
- **Files beyond the plan's list.** `src/views/callHierarchyCommands.ts` (the adapter, so that
  `callHierarchyCompare.ts` stays vscode-free) and its test, `callHierarchyCompare.test.ts`, the
  controller, the panel, the protocol and the test command; on the page `App.tsx`, `Banner.tsx`,
  `Legend.tsx`, `DetailsPanel.tsx`, `aria.ts`, `toReactFlow.ts`, `theme.css` and the new
  `webview/src/graph/languageServer.ts`; `test/repo/l10nCodes.test.ts` and `limits.test.ts`.

### Refinements of the review of milestone 5

Confirmed by the owner on 2026-12-15:

- **A user action outlives its re-analysis.** D10 makes re-analysis quiet. An edit, a save or a
  page that loads while a user action's run has not answered yet would cancel that run and leave
  the user without its interactive engine start and its one notification (P1-018); the run that
  replaces it carries the user action instead. Once a run answered, re-analysis is quiet again.
- **A failing language server judges nothing.** VS Code answers `[]` when a call hierarchy provider
  throws in its outgoing or incoming calls, so a crashing or unready language server looked like
  one that reports no calls, and every engine call of the asked items was flagged "not in language
  server" under a banner that said the comparison was complete. An empty answer where the engine
  has a `certain` call now counts as no answer: that item flags nothing, and the banner says the
  comparison is incomplete (its text names this cause). Known limit: a working language server that
  really finds no call where the engine has a certain one is not flagged either, and a provider
  that fails for an item without certain engine calls still looks like an answer of none. Each
  direction is judged by its own answers (review nit of milestone 5): before, a recursive
  function's self-call in its incoming answer counted as an answer of its outgoing calls, so a
  failed outgoing request still flagged its other calls.
- **A comparison that a re-analysis overtakes says so.** It ended without a banner, although the
  user clicked; the outcome `graphChanged` (a new value of the closed `languageServer` message, no
  CSP change) now asks the user to compare again.
- **The last Show command wins.** A Show command with a Uri waits for a stat, one for an unopened
  file for its text, so an earlier command could resolve after a later one and replace its view.
  Only the command the user ran last shows its target.
- **No links in notifications.** VS Code renders `[label](command:…)`, `(https://…)` and
  `(file:…)` in an extension's notification as a link that runs the command with its arguments,
  and Linux and macOS allow these characters in file names. Every notification that carries a name
  from the workspace (a file name, a setting's value, an interpreter's or the engine's message)
  goes through `notificationText()` (`src/shared/text.ts`), which escapes bidi controls and breaks
  each `](` with a zero-width space. Modal dialogs and the status bar render no links.

### The shown function deleted or renamed (D-M5-1)

Decided by the owner on 2026-12-15 (D-M5-1). The plan says only that the view follows its symbol.
An entry that named the old id after a rename showed an empty control flow (or the old name's
ghost) until the next Show command, and the call graph a `symbol-not-found` banner. The fix rounds
of milestone 5 made the entry keep its name's position and let a function found there take the
place silently when it was added, modified, of the same own name or in a file without a base; a
review found that this also switched the view without a word when the shown function was deleted
and the function that moved up was new (an AI-written neighbour), new itself or the same-named
method of the next class. The owner decided: when the function a view shows disappears, the panel
follows silently only what the engine itself reports as renamed (its `renamedFrom` is the lost id,
or it has the entry's remembered base id: a confirmed rename or an undo of one), and shows every
other function it takes at the lost one's position with a visible, localized notice in the panel,
never a popup; with nothing at the position the ghost or `symbol-not-found` stays (History, above).
So the control flow's entry names `renamedFrom` like the call graph's and the class anatomy's
nodes ([ADR 016](016-change-detection.md), "The entry of a renamed function"), the host has a
code for the notice, `symbol-replaced` (its contract details, confirmed by the owner on
2026-12-15, are in [ADR 012](012-contract-v2-and-analysis-requests.md)), and the rules that only
decided a silent takeover (added, modified, the same own name, no change statuses, the base id
inherited from a followed function) are gone, as is the special case that kept the entry's symbol
only while its warning showed: an entry keeps its symbol whenever the position alone decided.

How the host carries it out, confirmed by the owner on 2026-12-15:

- **The remembered base id confirms a rename typed in steps.** Renaming `helper` key by key gives
  `h`, `he`, …, each paired with the base's `helper`; the lost id is then the previous step's, so
  "the node under the entry's remembered base id" is read as a function whose base id (its
  `renamedFrom`, or its own id where the base has it) is the one the entry remembers.
- **Leaving an entry adopts what it showed.** The notice belongs to the following by position, so
  an explicit choice (a Show command, a CodeLens, a tree item, the view switcher, Back, Forward)
  ends it for the entry the user leaves: coming back shows the function it showed, without the
  notice, rather than asking again for the lost one. Back at the first entry and Forward at the
  last move nothing and end nothing; Retry and Select Interpreter keep the entry as it is.
- **The class anatomy keeps a deleted method's ghost.** It finds a method the base has by its id,
  as a ghost in its class's card, and does not look at the position, as before; only when the
  symbol is not found at all (a new method deleted, a rename) does the rule above apply.
- **The notice names dotted names.** `symbol-replaced` carries both ids; host and page show them
  without `py:` and without a `~` suffix, so that two methods of one name in different classes
  read apart (`m.A.__init__`, `m.B.__init__`), and the page shows it as a warning, like the
  `symbol-not-found` it replaces.
- **The followed function stays when an edit above moves it** (the integration review of
  milestone 6). While the view follows a function by position, the entry asks for its own symbol
  at that function's name, not at the lost name's old position; when an edit above it moved the
  function away (nothing, the lost function's ghost or another function at the position), the
  host asks once more, quietly, for the followed function by its id and keeps it in view with the
  notice. Before, any edit above it dropped the view to the ghost or to `symbol-not-found`, or
  showed whatever came under the position.
- **The notice never folds** (the integration review of milestone 6). The page shows at most three
  of a document's diagnostic banners and folds the others behind "Show N more messages"
  ([ADR 018](018-elk-layout-and-size-policy.md)), and a folder with three files above the size
  limit already gives three. The host puts `symbol-replaced` before the engine's diagnostics, and
  the page shows it with the host's banners, outside the three it counts, so that the view never
  switches without a visible word. The test-mode report of the banners lists only those the page
  shows, so that a folded notice cannot pass for a shown one.

Known limits: following the position goes by line and character, so the first edit after the
shown function is lost can bring another function under its position, which shows with the
notice (once the view follows a function, it keeps that one); a rename the engine does not pair
shows the notice although it is the same function: the name and the body changed together, the
function is new in the working tree (an untracked file or one the branch added is compared with
an empty base, so all of its functions are new), or the file has no base (no repository, Git
unavailable or in Restricted Mode, a base that does not parse); and a control flow that shows a
deleted function's ghost asks for it by its id alone, so a function typed at its place later does
not replace it until the user shows it.

### Refinements of the approved plan (WP26)

Confirmed by the owner on 2026-12-15:

- **The Restricted Mode cases have a file of their own.** The plan lists
  `test/untrusted/restricted.test.ts`; it keeps the Phase 0 checks, and WP26's end-to-end cases
  (the views, the lenses, the Changes view, the rules file, the language-server comparison) are in
  `test/untrusted/views.test.ts`. `test/untrusted/index.ts` loads every `*.test.js` of its folder.
- **P1-115 end to end in WP26.** P1-115 is not among WP26's requirements, but Tab and the arrow
  keys can only be proven with real key presses: `test/integration/keyboard.test.ts` presses them
  through a test-only DevTools endpoint of the window (`--remote-debugging-port` on loopback in
  `.vscode-test.mjs`, `test/integration/devtools.ts`; Consequences, Keyboard). The same endpoint
  lets `test/changes/scenario.test.ts` choose the state matrix in the page's view switcher, the one
  way to open it. The product has no test action for either.
- **The engine is killed by its process id.** The plan says that engineRecovery kills the engine
  through `hearback._test`; the test reads the process id from `hearback._test.engineStatus` and
  kills it with `process.kill`, so that the crash is a real one, not a simulated one.

### Refinements of the integration review of milestone 6

Confirmed by the owner on 2026-12-15 (the D-M5-1 refinements of this review are in the block
above):

- **The call graph's controls share one corner.** "Compare with language server" (WP24) sat in
  the canvas's top-right corner and covered most of the Call levels select at a panel width of
  about 310 px, a panel beside the editor and a sidebar, so a pointer could not open the select.
  Both now sit in the top-left corner and wrap below each other in a narrow panel.
  `npm run check:a11y` checks at a panel width of 320 px that no control on the canvas covers
  another or leaves the page ([ADR 018](018-elk-layout-and-size-policy.md), D-M4-9).
- **CI cannot skip the Git labels.** Without git on PATH the 'changes' and 'multiroot' labels are
  skipped with a warning, so that the other labels still run locally; on CI (`CI=true`, which
  GitHub Actions sets) they fail instead, since CI runs `npm run test:integration` without naming
  labels and would otherwise stay green without the end-to-end tests of P1-010, P1-039, P1-046,
  P1-048, P1-050, P1-095 and P1-157.

### Refinements of the milestone 6 follow-ups

Confirmed by the owner on 2026-12-16:

- **Short canvases keep their controls apart.** In a small panel the banners, "Show 1 more message"
  and the details pane leave the canvas short. Below about 360 px the call graph's "Compare with
  language server" wraps below Call levels; at about 220 px wide it covered the zoom controls, and
  at 260 × 400 px it ended 13 px below the canvas, cut off by the details pane. In every view the
  zoom controls' column could reach the panels in the top corners. The canvas now measures its
  panels with their full labels (`compactPanels()` in `GraphCanvas.tsx`): where the button's label
  would wrap inside it, or where the button on a row of its own leaves no room below the panels for
  even a row of zoom controls, it shows an icon of two opposite arrows (its label stays its
  accessible name, a title names it for the pointer). In a tall canvas the panel keeps its two rows.
  The zoom controls keep React Flow's column where it fits, lie in a row where only that fits, and
  are left out where not even a row fits (`zoomLayout()`), so that they never cover a panel or leave
  the canvas. Left out, Zoom in, Zoom out and Fit view also leave the Tab order; the keys of the
  next item zoom and fit without them. Every view leaves them out once the details pane shares a
  short panel with the canvas, until the panel grows: the class anatomy, without banners but with
  three rows of edge toggles in a narrow panel, up to about 280 × 400 px in the High Contrast
  themes; the call graph with three banners up to about 360 px wide and, in a narrow panel, up to
  about 460 px high, 240 × 420 px included (its canvas is 56 px tall at 260 × 400 px); the control
  flow and the module graph at about 260 × 380 px. `npm run check:a11y` checks panels of
  320 × 700, 240 × 420, 260 × 400 and 300 × 400 px: no control covers another or leaves the page
  or the canvas, and the zoom controls are there wherever a row of them fits below the panels and a
  column wherever one fits.
- **Keys for zoom and fit.** Told this scope, the owner decided on 2026-12-16 to add keys, so that
  the keyboard zooms and fits at every panel size; the buttons keep the layout of the item above.
  How the keys work was chosen while implementing that decision (`useKeyboardModel.ts`,
  `GraphCanvas.tsx`). In the canvas, '+' and '=' zoom in, '-' zooms out and '0' fits the graph into
  the view, by the buttons' steps (React Flow's `zoomIn()` and `zoomOut()` by a factor of 1.2,
  `fitView()` with React Flow 12's default padding, which the Fit view button uses too; only a new
  graph is fitted with room kept for the panels in the top corners), whether or not the buttons are
  shown. Told that '0' and the Fit view button fit with React Flow 12's default padding (a `padding`
  of 0.1, which fits the graph into the view divided by 1.1: 1/22 of it, about 4.5 %, on each side;
  `REFIT_OPTIONS` in `GraphCanvas.tsx`) while a new graph opens with `FIT_VIEW_OPTIONS` (56 px at
  the top and on the left, 24 px elsewhere), the owner decided on 2026-12-16 to keep both as they
  are for 0.1.0 and to fit the same way everywhere after 0.1.0. React Flow 13 reads a number as
  pixels and fits with 5 % of the view on each side by default, so since the update to React Flow
  13.1.0 `REFIT_OPTIONS` gives React Flow 12's padding as a percentage, 100/22 %, which fits to the
  pixel as 0.1 did (`GraphCanvas.test.tsx` compares the two). The keys act wherever the focus is in
  the canvas (a node or a control in it, the stand-in tab stop, a button on the canvas such as the
  edge toggles or Compare with language server), but not in a field (Call levels; the search lies
  outside the canvas anyway), not with Ctrl, Cmd or Alt held (VS Code zooms the window with Ctrl+=
  and Ctrl+-, Cmd on macOS), and not while an input method composes text; the keypad's plus, minus
  and 0 report the same keys. With the focus on a node or in one, '+' and '-' zoom around the middle
  of the part of its box in view, which keeps its place, where the buttons zoom around the canvas's
  middle; and above 300 boxes, where the fitted view would leave that box out (a graph that does not
  fit even at the lowest zoom), '0' zooms out as far as the fit does and centers the box instead.
  Above 300 boxes React Flow renders only the boxes in view, and a box that left the view would take
  the keyboard focus off the page with it, where no key reaches the canvas any more (found in the
  final integration review). The buttons name the keys (`aria-keyshortcuts`), the nodes' keyboard
  description says "Plus and Minus zoom in and out, 0 fits the graph into the view", and a zoom step
  announces nothing, as a click on a button does not. The webview's unit tests press each key, with
  and without the buttons, on a node and on an edge toggle, in a graph of 301 boxes, and the cases
  left alone; `npm run check:a11y` presses Tab and then '-', '+' and '0' in a panel of 240 × 420 px,
  where the call graph shows no zoom button; `test/integration/keyboard.test.ts` presses '+' and '0'
  in the panel.
- **A lost page is a warning, once.** What VS Code does not deliver is not resent (see "What the
  page gets"); the first message a page loses is logged as a warning, so that a lost page shows in
  CI logs, the others it loses and those of a panel the user closed at debug level.

## Consequences

- The Show commands, the view switcher, Back and Forward and Retry run the engine; the panel
  re-analyzes on its own only while it is visible, and a reloaded page shows the last state at
  once.
- The integration suite `Show commands` (`test/integration/views.test.ts`) runs every Show command
  through the real engine on the workspace's copy of the fixture, with a Uri, the workspace folder
  and a folder inside it (`test/fixtures/workspace/pkg/`) that scopes the module graph (P1-092),
  sees the syntax error of an unsaved edit over the last graph (P1-025), follows a renamed function
  silently where the workspace has a base and with the `symbol-replaced` notice where it has none
  (VS Code stable opens the checkout's repository; 1.105 does not), shows the function that moves up
  to a deleted one's place with the notice in the control flow and the call graph, and brings the
  deleted function back on revert (D-M5-1); each time it waits until the page reports the notice
  among the banners it shows, or no longer shows it. `test/changes/scenario.test.ts` does both in
  the scenario repository, which has a base in both VS Code versions: the confirmed rename is
  followed silently with `renamedFrom` on the entry, the deleted function's place shows `_send` with
  the notice on the page. `test/changes/unsaved.test.ts` shows that an unsaved edit makes a node
  modified and its revert unchanged again (the host part of P1-050; committing the edit is WP26's
  scenario).
- Unit tests: `graphController.test.ts` (runs, cancellation, bases, host diagnostics, re-analysis,
  history, the shown function deleted or renamed with the engine's answers for each case of
  D-M5-1, the page's requests), `graphSession.test.ts`, `targets.test.ts`, `commands.test.ts`,
  `hostDiagnostics.test.ts`, `graphPanel.test.ts` and `graphPanelState.test.ts`;
  `src/testing/testCommands.test.ts` pins which test commands exist in which mode (P1-015), since
  the integration tests always run in Test mode.
- Back and Forward stay enabled at either end of the history; a disabled state would need a host
  message.
- Navigation (WP17): `test/integration/navigation.test.ts` clicks nodes and moves the cursor in
  both directions (P1-102, P1-103, P1-158), with an unresolved call after 'Größe 😀' on its line
  (`test/fixtures/workspace/non_ascii.py`); `test/changes/navigation.test.ts` opens a ghost's base
  version against the merge base. Unit tests: `navigation.test.ts`, `columnChoice.test.ts`,
  `editorSync.test.ts`, `src/shared/pathKey.test.ts`, and the controller's and panel's tests.
- CodeLens (WP18): the root hook (above) shows the lenses with the engine idle;
  `test/integration/codeLens.test.ts` clicks the lenses of a method, a decorated property, a class
  and a module-level function and checks the panel's view and focused node id (P1-090), and turns
  `hearback.codeLens.enabled` off and on (P1-121); `test/repo/manifest.test.ts` pins the activation
  event (P1-016) and the setting. Unit tests: `codeLens.test.ts` (lens lines and views from the
  scanner, the setting, the command's target and its checks). Since WP26,
  `test/integration/nestedLens.test.ts` clicks the lenses of a function nested in a function and
  of one nested in a method (`test/fixtures/workspace/nested.py`) and checks that each shows its
  own control flow, and the outer function's flow shows the nested one as its header only.

- Changes view (WP19): the root hook shows the Hearback container with the engine idle (P1-017)
  and its welcome content (P1-096); `test/changes/changesTree.test.ts` lists the fixture
  repository's changed files, expands them through `TreeView.reveal`, and clicks a method, a
  function and a ghost function (P1-094, P1-095); `test/repo/manifest.test.ts` pins the container,
  the view, its welcome content and menus (P1-093). Unit tests: `changesTreeModel.test.ts`
  (grouping, ghosts, welcome states, symbols on expansion and Refresh only) and
  `changesTree.test.ts` (P1-096 with the real analysis client, hostile names as plain text for
  P1-100, the context keys). Restricted Mode shows the `untrusted` welcome content (P1-051), which
  `test/untrusted/views.test.ts` checks in VS Code (WP26).
- Language-server comparison (WP24, P1-071): `test/integration/callHierarchy.test.ts` registers a
  call hierarchy provider of its own, compares the call graph of `RetryingClient.get` and checks the
  confirmed, not reported and added edges and the page's banner, and without a provider the
  `unavailable` banner with the graph unchanged. Unit tests: `callHierarchyMerge.test.ts` (stubbed
  answers on the engine's call graph of place_order), `callHierarchyCompare.test.ts` (hops, folder,
  budget, limits, outcomes), `callHierarchyCommands.test.ts`, the controller's and the protocol's
  tests, and on the page `CallGraphView`, `DetailsPanel`, `Legend` and `Banner`. The manual check
  with Pylance and basedpyright stays the owner's.
- End to end (WP26): the 'changes' label's repository is the scenario repository
  (`scripts/git-fixture.mjs`). `test/changes/scenario.test.ts` copies its working-tree edits in,
  runs the Show commands on them, chooses the state matrix in the page's view switcher, the one
  way to open it, through the window's DevTools endpoint (`test/integration/devtools.ts`; the
  'changes' label's VS Code listens on a loopback port too), and checks the change markers
  of every view in the exported SVG, which the page paints from its `change--*` classes (P1-157,
  P1-043, P1-046). It clicks the Changes view's items, ghosts included, down to HEAD's text
  (P1-095), switches a shown view to the merge base (P1-039) and commits an unsaved edit
  (P1-050). `test/changes/noWrites.test.ts` compares the work tree and `.git/config`, `info`,
  `hooks` and `index` around every command, view (the state matrix included), refresh and export
  under HEAD and the merge base (P1-010); `test/changes/settings.test.ts` changes the settings at
  runtime (P1-125); `test/integration/engineRecovery.test.ts` kills the engine by the process id
  that `hearback._test.engineStatus` reports, shows the view again and resets the restart policy
  (P1-024).
- Multi-root (WP26, P1-048): the 'multiroot' label opens a `.code-workspace` file with two
  repositories that commit the same `shared.py` (only one edits it) and a folder without Git
  (`scripts/git-fixture.mjs`). `test/multiroot/workspace.test.ts` checks that each subtree of the
  Changes view lists only its repository's changes and computes their symbols against that
  repository's HEAD, that a click shows them with the target's folder, that the class anatomy, the
  module graph and the call graph of a file stay within its folder and compare it with its own
  repository, and that the views of the folder without Git work and show the `git-unavailable`
  banner (reason `noRepository`). Nothing calls `updateWorkspaceFolders`.
- Restricted Mode (WP26): `scripts/test-untrusted.mjs` copies `nested.py` into its untrusted
  workspace, and `test/untrusted/views.test.ts` checks that the Visualize lenses show, that a
  lens click and the Show commands open all four views through the sandboxed engine with the
  `git-unavailable` banner (reason `untrusted`) and nothing compared (P1-126), that the Changes
  view's state is `untrusted` without items or message (P1-051), that the user's own rules file is
  ignored with a `rules-file-invalid` banner when it is relative or inside the workspace (D-M4-7,
  [ADR 014](014-side-effect-rules.md)), that the language-server comparison runs, and that the
  workspace's interpreter never runs. `test/untrusted/zz_noWrites.test.ts`, which runs last,
  compares the size, modification time and hash of every file and folder of the workspace with a
  snapshot that a root hook takes before the first suite, and finds no `.hearback` folder (P1-010
  in Restricted Mode, since the integration review of milestone 6).
- Keyboard (WP26, P1-115): `.vscode-test.mjs` starts the 'integration' label's VS Code with
  `--remote-debugging-port=0`: its Chromium chooses a loopback port when it starts and writes it,
  with its browser's id, to `DevToolsActivePort` in the user data folder, where
  `test/integration/devtools.ts` reads it and checks that the endpoint is that browser's (since the
  integration review of milestone 6; a port chosen ahead could be taken by another process before
  the window bound it). It speaks the DevTools protocol with the window over Node's `fetch` and
  `WebSocket`: `Input.dispatchKeyEvent`
  delivers real key presses to the element that has the focus, and `Runtime.evaluate` reads which
  element of the page in the webview's frame has it. `test/integration/keyboard.test.ts` checks
  that Escape closes the search's list and then leaves the search for a box of the canvas, that
  Tab from the search reaches a graph node and an arrow key another, that Enter opens the node in
  the editor (its name selected) while the keyboard stays in the panel, that '+' zooms in by the
  Zoom in button's step and '0' fits the graph into the view, the same view from two zooms (as the
  page reports its viewport in test mode), and that Escape leaves the focus mode. No product code
  or test action takes part, so the page cannot tell the presses from a user's.

## Alternatives considered

- One panel per view kind, or a serializer that restores the panel with a placeholder (D09): more
  panels to place, and the serializer needs an `onWebviewPanel` activation event.
- Requests keyed per file, as the client allows: a request for another file would not supersede the
  one before, and the panel would show results out of order.
- Re-analyzing hidden panels in the background: engine time for a view nobody sees, and the page
  would get the result only on reload anyway.
- Cancelling a run on every Git change: Git reports several changes while it starts, and the first
  result would wait for the last of them.
- Computing a file's symbols in `getChildren`: VS Code calls it again for expanded files whenever
  the tree refreshes, so a Git change would start the engine without a user action.
- Base problems in `TreeView.message` for a single repository too: the message would hide the
  welcome content and its settings button.
- A host-only diagnostic code for the comparison's result, in the merged document: a contract
  change with its engine mirror, for an outcome that is no fact about the document.
- A line style for the language server's disagreements instead of labels: a fourth dash pattern
  beside the confidences', which only the legend would explain.
- Repeating the comparison after every re-analysis: language server work nobody asked for, and a
  graph that changes twice for one edit.
