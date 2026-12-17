# Hearback

**Readback correct.**

Hearback helps you understand Python code that an AI agent wrote, before you accept it. It draws
deterministic, interactive pictures of the code from static analysis (the classes and their state,
who calls whom, how a function branches, how modules import each other) and marks what changed
since the last commit or since your branch left the main branch. It is for developers who review
AI-written changes and want to see their structure, not only their diff.

Hearback runs in VS Code and in the editors that use Open VSX (VSCodium, Cursor, Windsurf, Kiro).
Everything happens on your machine: Hearback parses your code and never runs it.

![Hearback in VS Code: the Changes view lists the edited file with its added, modified and deleted members, the editor shows a Visualize CodeLens above every class and method, and the Hearback panel shows the class anatomy with the changes marked](docs/images/changes-view.png)

The name comes from aviation. Pilots read safety-critical clearances back to air traffic control:
the readback. The controller listens and corrects any mistake: the hearback. If the readback is
right, the controller may confirm it with "readback correct". Hearback takes the controller's part
for AI-written code: the AI delivers the code, you read it back through visualizations, and later
versions will check your understanding against static analysis.

## Status

Version 0.1.0 is a **pre-release** with the Python visualizations. SQL and dbt follow in a later
version, then an optional comprehension mode that marks the changes you have not yet understood
and lets you unlock them with short checks.

## The views

Every view opens in one Hearback panel beside your code, without taking the keyboard focus. Its
toolbar switches between the views of the same code, and Back and Forward move through the views
you opened.

- **Class anatomy.** The classes of a file as cards: bases and decorators, methods with their
  signatures, properties and attributes, with badges for `async`, side effects (output, logging,
  files, network, subprocesses, databases, writes through `write()`, environment, global state,
  changed arguments), methods that do not use `self`, attributes first assigned outside
  `__init__`, and complexity. Inheritance is drawn between the cards (bases from other files
  appear as context cards), and calls and attribute accesses within the class hierarchy between
  the member rows. The details pane shows a class's method resolution order.

  ![The class anatomy of an edited RetryingClient class: an added post method and _backoff attribute, modified methods, the deleted _log_retry method as a ghost, side-effect badges, and the details of the selected method](docs/images/class-anatomy.png)

- **State matrix.** For one class: which method or property reads (R) or writes (W) which
  attribute, and the groups of members that share no state. Choose **State matrix** in the
  toolbar's view list while the class anatomy is shown.
- **Call graph.** The callers and callees of a function across the workspace, as many levels deep
  as **Call levels** above the graph says. Calls Hearback cannot resolve end in a placeholder that
  says why, so no call is silently dropped. Solid lines are certain, dashed lines inferred, dotted
  lines unresolved. The graph also shows the exception classes each function raises or catches,
  including those that propagate from its callees.

  ![The call graph of a modified method: its callers, one of them added, and its callees, among them the standard library's logging and time modules, the deleted _log_retry method and a placeholder for a call whose receiver type is unknown, and the TimeoutError and RuntimeError classes that the functions raise and catch](docs/images/call-graph.png)

- **Control flow.** The branches, loops, `try` blocks, `with` blocks, `match` cases, returns and
  raises of one function, with the exceptions that may leave it.

  ![The control flow of a retry loop: the loop, the try block, the exception handler that logs and waits before the next attempt, the return and the final raise, with the modified statements marked](docs/images/control-flow.png)

- **Module graph.** How the modules of a workspace folder import each other, with import cycles
  marked. **Package boxes** in the toolbar draws packages around their modules (up to 100 boxes).

  ![The module graph of a small shop application: an import cycle between the orders and the stock reported above the graph, an added audit module, a deleted discounts module, the modified entry point, orders and prices, external packages, an inferred import of an exporter and a placeholder for an import whose module name is computed at run time](docs/images/module-graph.png)

Large graphs collapse groups (classes, packages) to stay readable; a group that hides changes shows
a dot •, and expanding it shows what it contains.

The views follow your color theme, light, dark and High Contrast alike:

![The class anatomy in a light theme](docs/images/class-anatomy-light.png)

## Changes since a base

Every view compares the code with a base from Git: the last commit (`HEAD`, the default) or the
merge base with the main branch (`hearback.diff.base` set to `mergeBase`).

- Added code is marked **+**, modified code **~** and deleted code **−**. Deleted classes and
  functions stay visible as ghosts; a click opens the base version read-only, and **Compare with
  Working Tree** in the details pane opens the diff.
- A symbol counts as modified only when its code differs, not when it was only reformatted or
  commented. Docstring-only edits and reordered imports or members are marked as modified with a
  note, and renamed functions show the name they had.
- **Filters → Only changes and their neighbors** hides the rest; **Hops** in the toolbar says how
  far the neighbors reach.
- Unsaved edits count: the views follow the editor's text, and they update about half a second
  after you stop typing.

The **Hearback** activity bar container holds the **Changes** view: the repositories of the
workspace with their base, their changed Python files with the markers + ~ −, and, once you expand
a file, its added, modified and deleted classes, functions, methods and properties. A click shows
the class anatomy of a class, method or property, or the control flow of a function; the context
menu offers the other views. **Refresh** in the view title compares again.

Hearback only reads Git: it never runs `git` itself, never fetches and never changes the Git
configuration or the index.

## Getting started

1. Install Hearback (see [Installation](#installation)) and make sure a CPython 3.10 or newer is
   available (see [Requirements](#requirements)).
2. Open a Python file. A **Visualize** CodeLens appears above every class, function and method,
   nested functions included: on a class it shows the class anatomy, on a method or property the
   class anatomy focused on its row, on a function its control flow. Stub files (`.pyi`) get none
   (see [Known limits](#known-limits)).
3. Or run a **Hearback: Show …** command from the Command Palette, or from the **Hearback**
   submenu of the editor's or the Explorer's context menu. For the call graph and the control
   flow, the cursor picks the function; without one, a Quick Pick lists the file's functions and
   methods. The class anatomy shows the file's classes, focused on the one at the cursor, and the
   module graph the file's workspace folder. In the Explorer, a folder (or several selected files)
   gives the module graph of just those parts of the workspace.

The analysis engine starts only when you ask for something that needs it (a view, a file you
expand in the Changes view, **Refresh**, Hearback: Show Engine Status), never when VS Code starts
or a Python file opens. Hearback: Show Engine Status says which Python interpreter it uses.

### Working in the graph

- **Editor sync.** A click on a node, or Enter, shows its code in the editor and keeps the focus in
  the graph; a double-click or Shift+Enter moves the focus to the editor. The other way round, the
  node under the editor's cursor is highlighted. Unresolved calls open at the call site; external
  packages say in the status bar that they have no source to show.
- **Search.** Ctrl+F (Cmd+F on macOS) or `/` focuses the search field; the matches are highlighted.
- **Keyboard.** Tab reaches the graph, the arrow keys move to the nearest node in their direction,
  Home and End to the first and the last, Space selects, Enter opens, Escape leaves the focus mode.
  `+` (or `=`) and `-` zoom in and out around the focused node, and `0` fits the graph into the
  view, in a panel of any size: a short panel lays the zoom buttons out in a row or leaves them
  out; the keys work anyway.
- **Focus mode** shows only the selected node and its neighbors, as many steps away as **Hops** in
  the toolbar says (`hearback.graph.defaultHops` until you choose); Escape shows everything again.
- **Filters** hide private or dunder members, edge kinds and edges below a confidence, or
  everything but the changes.
- **Details** shows the selected node's facts: its signature, side effects, the exceptions it
  raises and catches, and its incoming and outgoing edges. The details pane also holds the legend,
  which explains every symbol, line style and color the graph uses.
- Messages about the analysis (a syntax error, a truncated graph, a missing base) appear as banners
  above the graph, with actions such as Retry or Go to the Error.

### Comparing with a language server

The call graph's **Compare with language server** button asks your Python language server, through
VS Code's call hierarchy, for the same calls. It needs a language server with call hierarchy
support, such as Pylance or basedpyright. A banner reports how many calls the language server
confirmed, did not report, resolved where Hearback could not, or found on its own. The graph labels
disagreements "language server only" and "not in language server", and the details pane names the
result for every call. The comparison is a snapshot: the next edit or save shows Hearback's own
graph again.

### Export

The toolbar's **Export** menu saves the shown graph as the filters leave it:

- **Save as SVG…** and **Save as PNG…**: the picture in the current theme (the state matrix
  exports its table);
- **Save as Mermaid…** (`.mmd`): a Mermaid class diagram or flowchart, with changes as + ~ − in
  the labels and dotted lines for inferred and unresolved edges;
- **Save as JSON…**: the full analysis result, whatever the filters hide;
- **Copy as Mermaid**: the Mermaid text on the clipboard.

The save dialog starts in the graph's workspace folder with a name like `<symbol>-<view>.<ext>`.

## Installation

Hearback 0.1.0 is a pre-release. In VS Code, open the Extensions view, search for **Hearback** and
choose **Install Pre-Release**, or run:

```sh
code --install-extension lldeters.hearback --pre-release
```

- **VSCodium** installs it from [Open VSX](https://open-vsx.org/extension/lldeters/hearback):
  search for **Hearback** in the Extensions view and choose **Install Pre-Release**.
- **Cursor, Windsurf and Kiro** install extensions from Open VSX or a mirror of it, which may lag
  behind a new version. If Hearback is missing there or out of date, download the `.vsix` file from
  the [GitHub releases](https://github.com/lldeters/Readback/releases) and run **Extensions:
  Install from VSIX…** from the Command Palette.
- **Remote development** (SSH, WSL, Dev Containers): Hearback runs where your code is, so install
  it in the remote window from the Extensions view; the remote side needs the Python interpreter.
  Exports are saved in the remote workspace. The `code` command in a remote terminal may not pass
  `--pre-release` on to the server, so prefer the Extensions view there, or install the `.vsix` file
  from the release.

## Requirements

- VS Code 1.105 or newer, or an editor based on VS Code 1.105 or newer, such as VSCodium, Cursor,
  Windsurf or Kiro.
- CPython 3.10 or newer, found on `PATH` (`python3` or `python`; `py -3` on Windows), selected as
  the active environment in the Python extension, or set in `hearback.engine.pythonPath`. Hearback
  runs it in isolated mode with its own bundled packages, so nothing needs to be installed into it.
  Before it runs an environment that the Python extension selected inside the workspace, such as a
  project's `.venv`, Hearback asks once.
- Optional: the Python extension (for its active environment), Git and VS Code's built-in Git
  extension (for the changes), and a Python language server with call hierarchy support (for the
  comparison).

### If the engine does not start

Without a suitable Python, the first view you ask for reports that Hearback needs Python 3.10 or
newer and offers **Select Interpreter…**.

- **Hearback: Show Engine Status** lists every interpreter Hearback considered and why it rejected
  it, for example because it is too old or only an alias that opens the Microsoft Store.
- **Hearback: Select Python Interpreter** picks another one, or lets you enter or browse for one.
- **Hearback: Show Log** has the details; **Hearback: Restart Engine** starts the engine again
  after automatic restarts were paused.
- On macOS, `/usr/bin/python3` from the Command Line Tools may be Python 3.9, which is too old.
  Install a newer Python, for example from python.org or Homebrew, or select one.

## Commands

| Command                                                            | What it does                                                                                                                                                                                                                                    |
| ------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Hearback: Show Class Anatomy (`hearback.showClassAnatomy`)         | Shows the classes of the Python file, focused on the class or method at the cursor.                                                                                                                                                             |
| Hearback: Show Call Graph (`hearback.showCallGraph`)               | Shows the callers and callees of the function at the cursor, or of one you pick.                                                                                                                                                                |
| Hearback: Show Control Flow (`hearback.showControlFlow`)           | Shows the control flow of the function at the cursor, or of one you pick.                                                                                                                                                                       |
| Hearback: Show Module Graph (`hearback.showModuleGraph`)           | Shows the imports between the modules of a workspace folder, focused on the current file, or of the folders and files selected in the Explorer.                                                                                                 |
| Hearback: Refresh Changes (`hearback.refreshChanges`)              | Compares the workspace with the base again and updates the Changes view and the shown graph.                                                                                                                                                    |
| Hearback: Open Graph View (`hearback.openGraphView`)               | Shows the Hearback panel beside the editor; it stays empty until a view is shown.                                                                                                                                                               |
| Hearback: Show Engine Status (`hearback.showEngineStatus`)         | Starts the engine if needed and shows the interpreter and where it came from, the Python, engine and bundled package versions, the sandbox and trust state and every interpreter that was considered.                                           |
| Hearback: Select Python Interpreter (`hearback.selectInterpreter`) | Lists the interpreters Hearback found, lets you enter or browse for another one or return to automatic detection, and saves the choice in your user settings (a value in workspace settings takes precedence; the command offers to ignore it). |
| Hearback: Restart Engine (`hearback.restartEngine`)                | Restarts the engine, also after automatic restarts were paused.                                                                                                                                                                                 |
| Hearback: Show Log (`hearback.showLog`)                            | Opens the "Hearback" output channel.                                                                                                                                                                                                            |

Ctrl+F (Cmd+F on macOS) focuses the graph's search while the Hearback panel has the focus.

## Settings

| Setting                          | Default | Description                                                                                                                                                                                                                                                                                                                                          |
| -------------------------------- | ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `hearback.engine.pythonPath`     | empty   | Python interpreter (3.10 or newer) for the analysis engine. When empty, Hearback uses the Python extension's active environment, then `PATH`. A value from workspace settings, and an environment that the Python extension selected inside the workspace, need a one-time confirmation. Ignored in the workspace settings of untrusted workspaces.  |
| `hearback.engine.timeoutMs`      | `30000` | Timeout in milliseconds for a single engine request (1,000 to 600,000).                                                                                                                                                                                                                                                                              |
| `hearback.engine.useJedi`        | `true`  | Use Jedi to resolve calls such as `obj.method()` on a receiver of unknown type in the call graph; such edges are marked as inferred. Jedi only reads your code and has a time budget of 1.5 seconds per call graph. Turn it off for faster call graphs; these calls then stay unresolved. Ignored in the workspace settings of untrusted workspaces. |
| `hearback.diff.base`             | `HEAD`  | What the change markers and the Changes view compare with, for each Git repository: the last commit (`HEAD`) or the merge base with the main branch (`mergeBase`).                                                                                                                                                                                   |
| `hearback.diff.mainBranch`       | empty   | The main branch that `mergeBase` compares with, for example `main` or `origin/main`. When empty, Hearback detects it: the branch that VS Code recorded for the current branch, then `origin/HEAD`, `origin/main`, `origin/master`, `main` and `master`.                                                                                              |
| `hearback.codeLens.enabled`      | `true`  | Show the **Visualize** CodeLens above every class, function and method of Python files (not of stub files, `.pyi`). Showing the lenses never starts the analysis engine; only a click does.                                                                                                                                                          |
| `hearback.graph.maxNodes`        | `300`   | The largest number of nodes a graph shows, member rows included, before it collapses groups (50 to 5,000). The engine cuts a graph off at ten times this value, at 10,000 nodes at most, and a control flow or a call graph at 3,000 nodes at most.                                                                                                  |
| `hearback.graph.defaultHops`     | `2`     | How many call levels the call graph follows, and how far focus mode and **Only changes and their neighbors** reach, by default (1 to 10).                                                                                                                                                                                                            |
| `hearback.sideEffects.rulesFile` | empty   | A JSON file with your own side-effect rules, relative to the workspace folder or absolute (a regular file of at most 1 MiB). When empty, only the built-in rules apply. Ignored in the workspace settings of untrusted workspaces.                                                                                                                   |

A side-effect rules file adds rules to the built-in ones or turns built-in rules off by id. Name it
`hearback-rules.json` or `<name>.hearback-rules.json` to get validation and completion in the
editor:

```json
{
  "version": 1,
  "rules": [
    {
      "id": "network.internal-client",
      "category": "network",
      "description": "Calls our HTTP client",
      "calls": ["mycompany.http.*"]
    }
  ],
  "disable": ["output.print"]
}
```

A file with any problem is ignored as a whole, with a notice in the graph; the built-in rules still
apply.

## Privacy

- Hearback analyzes your code locally and offline, by parsing it. Nothing leaves your machine.
- The analysis engine never runs your code: it parses it with Python's `ast`, and Jedi reads your
  code without importing it.
- Hearback collects no telemetry and has no accounts or backend.
- LLM features arrive in a later phase. They will send code only after you explicitly agree, with a
  preview of what is sent.

## Restricted Mode

In an untrusted workspace (Restricted Mode), Hearback keeps working with static analysis, but it:

- ignores `hearback.engine.pythonPath`, `hearback.engine.useJedi` and
  `hearback.sideEffects.rulesFile` from workspace settings;
- ignores a rules file from your own settings when its path is relative or lies inside the
  workspace, because the repository controls that file;
- does not consult the Python extension and never runs an interpreter that lies inside the
  workspace;
- shows no changes: Git does not run in an untrusted workspace, and the Changes view explains why.

See [`SECURITY.md`](SECURITY.md) for the security model.

## Known limits

Version 0.1.0 has these known limits.

**Files and editors**

- Only Python files saved on disk are analyzed: untitled documents and notebooks are not. Stub
  files (`.pyi`) are not supported either: they get no CodeLenses and no **Hearback** submenu, and
  a Show command on one says so instead of showing a view. The call graph and the module graph
  read `.py` files only.
- Files larger than 1 MiB are not analyzed and get no CodeLenses.
- The module graph needs a workspace folder. A file outside every folder is analyzed on its own,
  so its call graph sees only that file.
- The workspace analyses read at most 5,000 Python files per folder and skip virtual environments,
  `site-packages`, `node_modules`, `__pycache__`, hidden folders, and folders named `build`,
  `dist`, `env` or `venv` that are not packages.
- A class nested in a function opens the class anatomy of its file, which may show no focus.
- In a remote window, the editor's **Hearback** submenu may be missing, because its menu condition
  expects a local file; the Command Palette and the CodeLenses work there.
- Back and Forward stay enabled at the ends of the history and then do nothing.
- The highlight of the node under the cursor does not move the graph's viewport. Exits of a control
  flow and package boxes of the module graph open nothing in the editor.

**Python versions and syntax**

- The engine parses with the Python it runs on. Code that needs a newer Python (for example the
  f-strings of Python 3.12, PEP 701, on Python 3.10 or 3.11) cannot be analyzed; Hearback says
  which version it needs. On 3.10 and 3.11 it recognizes the common forms of the new f-strings
  only, so some files report a plain syntax error instead. Use a newer interpreter for such code.
- The standard library and Python's own classes follow the Python the engine runs on.
- On Python 3.12 and later, the label of a statement with a nested f-string that reuses its quotes
  can join lines in the control flow.
- Texts copied from the code into the graph are cut at 120 characters.
- A file nested very deeply (for example a chain of 100,000 operators) is analyzed on Python 3.10
  and 3.11, but reported as a syntax error on 3.12 and later, whose parser refuses it.

**Analysis**

- Calls are resolved from local scopes, `self`, `cls` and `super()`, then from imports in the
  workspace, then (with `hearback.engine.useJedi`) by Jedi. Anything else is an unresolved
  placeholder with a reason. Builtin functions are not drawn as call targets, while builtin
  exception classes appear as the targets of raises and catches. Calls into the standard library
  and third-party packages end in one node per package.
- Side effects and exceptions come from the analyzed code itself: what functions of the standard
  library and of packages raise is not modeled, and calls whose target is unknown can add
  exceptions and side effects that the analysis cannot see, which the details pane notes as "May
  raise more".
- Module names start at the workspace folder or at its top-level `src` folder only, so a monorepo
  with several `src` folders needs one workspace folder per project. A workspace folder that is
  itself a package (it has an `__init__.py`) puts its own name and those of the folders above it
  that have one too in front of its module names.
- Jedi reads the other modules from disk, so their unsaved changes do not reach it; it does not see
  a workspace module that shadows a standard library module, and it has 1.5 s per call graph. It
  does not resolve a call through an attribute that holds a function (such as `box.handler()`,
  where `Box.__init__` stores a function in `self.handler`), and it infers the type of a parameter
  without annotation only from the calls in the same module.
- In the module graph, cycles are found among the drawn modules only (a scope can hide one),
  `from __future__` imports draw no edge, and imports with computed names are placeholders.
  `from package import name` draws an edge to the submodule `package.name` when the workspace has
  one, even if `name` is also defined in the package itself.
- Control flows and call graphs are capped at 3,000 nodes, other graphs at ten times
  `hearback.graph.maxNodes` (at most 10,000), and every graph at four times as many edges as its
  node cap; a cut-off graph says so. A function too long to lay out (for example thousands of
  `if`/`elif` branches) shows "This graph is too large to lay out"; lower `hearback.graph.maxNodes`
  to see a smaller part of it.
- A module graph where nothing is left to collapse (many modules without packages, or many densely
  connected packages), or a package you expand, can draw more lines than its budget of about 800,
  lay out slowly or hit the layout timeout. Even within the budget, a flat module graph of about
  200 modules takes about 2 s to lay out.
- In graphs with more than 100 boxes, the order of the boxes within a layer need not follow the
  order of the code. Three or more parallel short edges can overlap their labels.

**Changes**

- A reformat that drops `u` string prefixes or re-indents a docstring counts as a modification.
- Compared views take about twice as long as plain ones. A compared call graph of a large change
  set can pass `hearback.engine.timeoutMs`; raise the setting if it does. Large change sets may say
  "Change information is missing for … files" on the first requests, until Hearback has compared
  the remaining files.
- Calls of the form `obj.method()` that only the base version has stay unresolved.
- A compared control flow marks a statement moved into or out of a block as modified, also where
  the move changes nothing when the code runs, such as a `continue` moved into the `with` block
  that ends a loop body, or code after an `if` that ends in a `return` moved into an `else:` of
  that `if`, and a statement left in place can show as modified when an equal statement was deleted
  from another block. Code wrapped in a new `with`, `if`, loop, `try` or `match` statement, or taken
  out of a removed one, is not marked itself: the added or removed statement shows the change. When
  that statement opens the body of a statement with the same header, such as a `try` at the start of
  a `try` body, the statement around it can show as added or removed instead, and code in the new
  statement's `else` block can show as modified; inside two or more such statements the outermost
  can, and code beside the wrapped code can then show as modified.
- Git settings that Hearback does not detect: with `git.untrackedChanges` set to `hidden`,
  untracked files show no change; above `git.statusLimit` changes can be missing; with
  `diff.renames` set to `copies`, a file copied on the branch shows no change against the merge
  base (the log warns about the repository's own setting only).
- The Changes view lists a file's symbols when you expand it; later edits that keep the file's Git
  status show after **Refresh**. VS Code 1.105 does not open repositories in parent folders of the
  workspace, so the Changes view then asks you to open the repository in Source Control.
- When a class is replaced by a function of the same name, the call graph and the Changes view show
  the deleted methods inside the new function.
- A modified node has no Compare with Working Tree action, and the ghost of a deleted file opens
  alone.
- When the function a view shows is renamed, the view follows it without a word only when Hearback
  pairs the rename with the base. Otherwise it shows the function now at its place with the notice
  "… was not found; showing …, which is now at its place": when the name and the body changed
  together, for a function that is new in the working tree (in an untracked file or one the branch
  added), and in a file without a base (no repository, Git unavailable, Restricted Mode, or a base
  that does not parse).
- The function at a lost function's place is found by line and character, so the first edit after
  a deletion can bring another function there, with the notice; once the view follows a function,
  it keeps that one. A control flow that shows a deleted function's ghost keeps it when you type a
  new function at its place; show the new one to see it.

**Comparison with a language server**

- The comparison is a snapshot that the next edit or save drops.
- Without a Python language server, or with one without call hierarchy support, the banner says
  so; VS Code cannot tell "no language server" from "no answer".
- A language server that fails for a function looks like one that reports no calls; a missing call
  where Hearback has a certain one makes the comparison incomplete rather than marking the call.
- Calls into builtins and out of the workspace folder are not drawn. The comparison has 5 s and asks
  for at most 100 functions per direction.

**Export**

- SVG files name their fonts but do not embed them.
- PNG images are scaled down above 16,384 pixels per side or about 67 million pixels; the status
  says so and suggests SVG.
- Mermaid renderers refuse diagrams longer than 50,000 characters or flowcharts with more than 500
  edges; Hearback saves them anyway and warns. Copy as Mermaid is limited to about one million
  characters, the other text exports to about 33 million, and PNG files to 64 MiB; a larger export
  is refused with a message.
- Mermaid exports leave out a collapsed method's number of hidden functions and the badges of
  member rows, and they show inferred and unresolved edges alike as dotted lines.
- Selections and search highlights are not exported.

## Contributing

[`CONTRIBUTING.md`](CONTRIBUTING.md) explains how to build, test and debug Hearback;
[`docs/architecture.md`](docs/architecture.md) describes the design, and
[`docs/adr/`](docs/adr/README.md) records the decisions behind it.

## License

Hearback is released under the [MIT License](LICENSE). The third-party software it ships and their
licenses are listed in [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md). To report a security
problem, see [`SECURITY.md`](SECURITY.md).
