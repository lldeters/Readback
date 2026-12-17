# Hearback architecture

This document describes how Hearback is built in Phase 1, the Python visualizations of release
0.1.0: the Phase 0 foundation (engine process, interpreter discovery, sandbox, contracts, webview),
the analyses, the host integration (graph panel, commands, editor sync, CodeLens, Changes view,
language-server comparison) and the export. The product specification defines scope and phases;
the decisions behind this design, with the alternatives that were considered, are recorded in
[`docs/adr/`](adr/README.md), and each section names the records it follows.

Hearback is a VS Code extension with three parts: the extension host (TypeScript), a long-lived
Python analysis engine that only parses code, and a React webview that draws graphs. They talk
through two contracts that live in `shared/`: the graph schema and the engine protocol schema.

## Overview

```text
VS Code, Cursor, Windsurf, Kiro, VSCodium (engines.vscode ^1.105.0)
│
├── Extension host: TypeScript, dist/extension.js                         src/
│   ├── Engine commands: Show Engine Status, Select Python
│   │   Interpreter, Restart Engine, Show Log                             src/engine/
│   ├── EngineService: lazy start, restart with backoff, status           src/engine/engineService.ts
│   ├── Interpreter resolution and Restricted Mode policy                 src/engine/interpreter/
│   ├── EngineConnection ⇄ JSON-RPC 2.0 over stdio ⇄ analysis engine      src/engine/engineConnection.ts
│   ├── AnalysisClient: scheduler, file set, budgets, workspace index     src/engine/analysis/
│   ├── ChangeTracker: diff base and changed files from the Git API       src/changes/
│   ├── Graph panel and its controller: Show commands, Open Graph
│   │   View, history, re-analysis, editor sync, language-server
│   │   comparison, saving exports                                        src/views/
│   ├── CodeLens "Visualize" from the host's definition scanner           src/views/codeLens.ts
│   ├── Hearback sidebar with the Changes view                            src/views/changesTree*.ts
│   ├── Hidden test commands                                              src/testing/
│   ├── Output channel "Hearback" (log levels)
│   └── Later: ledger and strictness (Phase 3), Git and agent hooks
│       (Phase 4), LLM providers (Phase 5)
│
├── Analysis engine: CPython ≥ 3.10, one process per window               engine/
│   ├── run_engine.py: version check, sys.path, sandbox, then the server
│   ├── hearback_engine/: JSON-RPC server and handshake, the analysis
│   │   registry, the parse cache and the bounded file reader;
│   │   python_analysis/ (positions, parsing, newer syntax, symbols,
│   │   modules; facts, metrics, side effects, exceptions, the class
│   │   anatomy, call graph with workspace index and Jedi, control flow,
│   │   module graph and change detection) and, from Phase 2,
│   │   sql_analysis/ (sqlglot, dbt adapter)
│   └── vendor/: sqlglot, jedi, parso (generated, not committed)
│
├── Webview: React 19, @xyflow/react 12, dist/webview/main.js + main.css  webview/src/
│   ├── Views: class anatomy, state matrix, call graph, control flow,
│   │   module graph; toolbar, search, filters, legend, details pane,
│   │   banners, keyboard model                                           views/, components/, hooks/
│   ├── Graph model and size policy                                       graph/
│   ├── Export: SVG, PNG, Mermaid, JSON                                   export/
│   └── Layout worker: ELK in a long-lived blob: URL worker               webview/worker/, layout/
│
└── Contracts                                                             shared/, src/shared/
    ├── graph-schema.json: GraphDocument (JSON Schema 2020-12)
    ├── engine-protocol.schema.json: engine payloads
    ├── side-effect-rules.schema.json: the user's side-effect rules file
    └── webviewProtocol.ts: host ⇄ webview messages
```

## Components

| Component                  | Location                                                                                 | Responsibility                                                                                                                                                                                                                        |
| -------------------------- | ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Entry point                | `src/extension.ts`                                                                       | Creates the log channel, the engine service, the analysis client and the change tracker, and registers the commands, the panel, the Changes view and the CodeLens provider. Starts nothing else; `deactivate()` stops the engine.     |
| Engine commands            | `src/engine/commands.ts`, `selectInterpreter.ts`, `messages.ts`                          | Status report, interpreter picker, restart, log; error notifications with the actions that fix them.                                                                                                                                  |
| EngineService              | `src/engine/engineService.ts`, `restartPolicy.ts`                                        | Owns the window's engine: lazy start, automatic restart with backoff, crash-loop stop, restart on interpreter changes, status snapshot.                                                                                               |
| EngineConnection           | `src/engine/engineConnection.ts`, `stderrLog.ts`                                         | One engine process: spawn, JSON-RPC connection, handshake, requests with timeouts, stderr parsing, orderly shutdown.                                                                                                                  |
| Interpreter resolution     | `src/engine/interpreter/`                                                                | Sources (setting, Python extension, PATH), PATH search, probe, Restricted Mode path rules. The core is free of `vscode` imports so it is unit-testable.                                                                               |
| Analysis client            | `src/engine/analysis/`                                                                   | Schedules the analysis requests (one in flight, foreground first), builds the file set within its budgets, reads the rules file, indexes the workspace.                                                                               |
| Change detection           | `src/changes/`                                                                           | Diff base (HEAD or merge base) and changed Python files of every repository, through a read-only subset of the Git extension's API.                                                                                                   |
| Graph panel                | `src/views/graphPanel.ts`, `graphPanelState.ts`, `webviewHtml.ts`                        | Creates the webview panel, renders the HTML with CSP and boot data, validates and records webview messages.                                                                                                                           |
| Panel controller           | `src/views/graphController.ts`, `graphSession.ts`, `targets.ts`                          | Turns a target into analysis requests, sends results, progress and banners to the page, keeps the history, re-analyzes ([ADR 017](adr/017-host-integration.md)).                                                                      |
| Show commands              | `src/views/commands.ts`, `src/testing/testCommands.ts`                                   | The Show commands and their menus, Refresh Changes, and the hidden test commands (the acting ones in Test mode only).                                                                                                                 |
| Definition scanner         | `src/views/pythonDefinitions.ts`                                                         | Finds the classes, functions and properties of a Python text on the host without the engine, with the engine's ids, for CodeLenses and Quick Picks.                                                                                   |
| Editor sync                | `src/views/navigation.ts`, `editorSync.ts`, `columnChoice.ts`                            | Opens a node's code (ghosts in their base revision), compares a ghost with the working tree, and highlights the node under the editor's cursor; paths compare through `src/shared/pathKey.ts`.                                        |
| CodeLens                   | `src/views/codeLens.ts`                                                                  | The "Visualize" lens on every class, function and method from the definition scanner; a click shows a view through the panel controller.                                                                                              |
| Changes view               | `src/views/changesTreeModel.ts`, `changesTree.ts`                                        | The Hearback sidebar's tree of repositories, changed files and, on expansion, their changed symbols from `diff/compare`; welcome states through a context key.                                                                        |
| Language-server comparison | `src/views/callHierarchyCompare.ts`, `callHierarchyMerge.ts`, `callHierarchyCommands.ts` | Asks VS Code's call hierarchy for the shown call graph's calls and merges the answers into the document (resolution step 4).                                                                                                          |
| Export (host)              | `src/views/exportPolicy.ts`, `exportFile.ts`                                             | Checks an export's format and size again, makes the file name valid, saves it through the save dialog and `workspace.fs`, or copies Mermaid text.                                                                                     |
| Localized engine texts     | `src/views/diagnosticText.ts`, `sideEffectRuleText.ts`, `src/shared/localized.ts`        | The host's tables for diagnostic codes and built-in rule ids, for tree messages and notifications (the page has its own in `webview/src/l10n/`).                                                                                      |
| Webview app                | `webview/src/`                                                                           | React app with the React Flow canvas, theme mapping, CSP and error reporting, and the view state with its cache of finished layouts.                                                                                                  |
| Views and interaction      | `webview/src/views/`, `components/`, `hooks/`, `l10n/`                                   | The views (class anatomy, state matrix, call graph, control flow, module graph), the toolbar, search, filters, legend, details pane and banners, the keyboard model and screen reader names, the localized diagnostic and fact texts. |
| Graph model                | `webview/src/graph/`                                                                     | Indexes and checks the engine's document, applies filters, focus and the size policy, and builds the ELK input and the React Flow graph of each view.                                                                                 |
| Export (page)              | `webview/src/export/`, `components/ExportMenu.tsx`                                       | Builds a display list from the finished layout for SVG and PNG (Canvas 2D), and writes Mermaid and JSON ([ADR 019](adr/019-export-formats.md)).                                                                                       |
| Layout worker              | `webview/worker/layout.worker.ts`, `webview/src/layout/`                                 | Runs the ELK layout off the UI thread in a long-lived worker started from a blob, one layout at a time.                                                                                                                               |
| Engine bootstrap           | `engine/run_engine.py`                                                                   | Stays parseable by old Pythons, checks the version, sets `sys.path`, installs the sandbox, then imports and starts the server.                                                                                                        |
| Engine package             | `engine/hearback_engine/`                                                                | JSON-RPC server, the analysis registry, the parse cache and the bounded file reader. Version constants in `__init__.py`.                                                                                                              |
| Python analysis            | `engine/hearback_engine/python_analysis/`                                                | Positions, parsing, newer syntax, symbols, ids, module resolution; class anatomy, call graph with Jedi (`jedi_support.py`), control flow, module graph (`module_graph.py`), change detection and `diff/compare` (`changes.py`).       |
| Contracts                  | `shared/`, `src/engine/protocol.ts`, `src/shared/`                                       | JSON Schemas (source of truth), generated TypeScript types, protocol constants, the webview message contract, and the text helpers host and webview share.                                                                            |
| Build and check scripts    | `esbuild.mjs`, `scripts/`                                                                | Bundling, schema type generation, vendoring, license gate and notices, the Restricted Mode test launcher, the hermetic Git fixture, the perf graphs, the accessibility check, the version setter, and the README pictures and icon.   |

## Process model

- **Activation.** `activationEvents` is `['onLanguage:python']`: the first Python document
  activates the extension for its Visualize CodeLenses, and since VS Code 1.74 each contributed
  command and the Changes view of the Hearback sidebar activate it implicitly as well. Activation
  only registers commands, listeners, the CodeLens provider and the Changes view and creates the
  log channel. It does not resolve an interpreter, start the engine, acquire Git or activate the
  Python extension (spec sections 2.6 and 8); the lenses come from the host's definition scanner,
  and only a click on one starts the engine. The Changes view acquires Git once it is shown, and
  only expanding a file or Refresh starts the engine ([ADR 017](adr/017-host-integration.md)).
- **One engine per window.** The extension owns one `EngineService`. Settings are read for the
  first workspace folder; in a multi-root workspace one engine serves all folders.
- **Lazy start.** The first request that needs the engine (a Show command, a CodeLens click,
  expanding a file in the Changes view, Refresh, Retry, or Hearback: Show Engine Status, which pings
  it) resolves the interpreter and starts the process. Concurrent callers share that start. Only
  user actions start it interactively, which may ask for a confirmation (ADR 011) and show one
  notification on failure; background work never does. The `engine/initialize` handshake must
  finish within 20 seconds.
- **Request timeouts.** Each request has a deadline of `hearback.engine.timeoutMs` (default
  30,000 ms), which starts when the scheduler sends it (see Analysis requests). At the deadline the
  client sends `$/cancelRequest`. If the engine has still not answered two seconds later, the client
  kills it. A hung engine counts as a crash (see below), so it restarts with backoff. Cancellation
  inside the engine is cooperative (Jedi's calls check it, ADR 015), so the kill is the backstop for
  a single long call.
- **Crashes.** An unexpected exit (or a kill after a hang) restarts the engine after 1 s, doubling
  with every further crash up to 30 s. More than five crashes within three minutes count as a crash
  loop: automatic restarts stop until the user runs Hearback: Restart Engine.
- **Interpreter changes.** Changes to `hearback.engine.pythonPath`, granting Workspace Trust,
  installing or removing the Python extension and a new active environment in the Python extension
  are debounced for one second. A running engine then stops, and the next use starts it with a new
  resolution.
- **Shutdown** (deactivation, restart, interpreter change): `engine/shutdown` request (the client
  waits up to one second for the answer), `engine/exit` notification, end of stdin; the process is
  killed if it is still alive two seconds later. The engine also exits on its own at end of stdin,
  so it cannot outlive a crashed extension host.
- **Logging.** The output channel "Hearback" is a log channel. Its level (Developer: Set Log
  Level…) is sent to the engine in `engine/initialize` and on every change via
  `engine/setLogLevel`.

## Interpreter discovery and Restricted Mode

The resolution order follows spec section 5.2 ([ADR 004](adr/004-interpreter-discovery.md)):

1. **`hearback.engine.pythonPath`.** `~` and `${userHome}` are expanded. `${workspaceFolder}` and
   relative paths are only accepted in trusted workspaces; a bare name such as `python3.12` is
   looked up on PATH. If the setting is set but unusable, resolution stops with an error instead of
   silently falling back to another interpreter.
2. **The Python extension's active environment** (`ms-python.python`, read through
   `@vscode/python-extension`). Used only if the extension is installed, with a 10-second timeout
   for its API and 5 seconds for resolving the environment. There are no `extensionDependencies`,
   so Hearback works without the Python extension. An environment inside the workspace needs a
   one-time confirmation (see below); without it, resolution continues with PATH.
3. **PATH.** Windows: `py -3`, `python`, `python3`; elsewhere: `python3`, `python`. Hearback
   searches PATH itself (absolute directories only) instead of letting `spawn()` do it, because
   on Windows a bare command name is first looked up in the current directory. It skips the
   Microsoft Store redirector and the macOS `/usr/bin/python3` stub when no developer tools are
   installed.

Every candidate is probed with `<python> -I -S -c <probe>` from `<extensionPath>/engine`, without a
shell and with the sanitized environment described below. The probe reports `sys.executable`, the
version, the implementation and the platform. The first CPython 3.10 or newer wins, and the engine
is started with its `sys.executable`, never through `py` or a shim. Probe results are cached per
file version (modification time and size).

**Restricted Mode** (an untrusted workspace):

- `hearback.engine.pythonPath` from workspace and folder settings is ignored. The manifest lists the
  setting in `capabilities.untrustedWorkspaces.restrictedConfigurations`, so VS Code drops workspace
  values and `inspect()` does not report them.
- The Python extension is not consulted (it is disabled in Restricted Mode anyway).
- Any candidate whose path or real path lies inside a workspace folder is rejected before anything
  is spawned, including a user-level setting that points into the workspace. PATH entries inside
  workspace folders are skipped. Paths compare case-insensitively on Windows and macOS.
- The engine still runs with an interpreter from outside the workspace: parsing is safe.
- Granting trust triggers a new resolution.

**Workspace setting confirmation** (approved addition): a `hearback.engine.pythonPath` value from
workspace or folder settings is only used after a one-time confirmation per (workspace, path), even
in trusted workspaces. The answer is stored in `globalState`. A declined value is ignored for the
rest of the session (the user-level value applies) and asked about again in a later session.
Automatic restarts never show the prompt.

**Python extension interpreters inside the workspace**
([ADR 011](adr/011-workspace-interpreter-confirmation.md)): a repository can steer the Python
extension's choice, for example with a committed `.venv` or `python.defaultInterpreterPath`. An
interpreter it reports inside the workspace therefore runs only after a one-time confirmation per
(workspace, path), even in trusted workspaces and before the probe. Inside means that the reported
path or its real path lies in a workspace folder, compared with the folders as opened and with
their real paths, under the same platform rules as in Restricted Mode. The engine runs the probed
`sys.executable`; if that differs from a reported path outside the workspace, it is checked the
same way before the engine starts. The modal warning offers Allow and Don't Allow. Approvals go to
`globalState` in a list of their own (`hearback.approvedPythonExtensionInterpreters`, at most 200
entries), apart from the setting's approvals. Only interactive starts ask: automatic restarts treat
an interpreter without approval as not confirmed, and a decline (or a dismissed dialog) holds for
the session. Either way the resolution continues with PATH, and Hearback: Show Engine Status names
the reason. Interpreters outside the workspace and the user's own setting run without a prompt;
Restricted Mode does not consult the Python extension at all. PATH is not covered: it is the user's
environment, not the repository's, so in a trusted workspace a PATH entry inside the workspace (a
project `.venv` that was active in the shell that started the editor) is used without a prompt, and
only Restricted Mode skips it.

The reasons for both confirmations:

- Cursor ships with Workspace Trust disabled, so every folder counts as trusted and
  `restrictedConfigurations` never removes a malicious repository's setting there.
- A `.venv/bin/python` symlink to a trusted system Python still reads the workspace's `pyvenv.cfg`,
  whose `home` key can point the standard library at attacker files, so attacker code runs at
  startup even under `-I -S`. That is why paths are checked before any spawn, including the probe.
- On Windows, `spawn()` with a bare name searches the current directory before PATH.

Hearback: Select Python Interpreter lists the usable interpreters it found with their versions,
shows rejected ones with the reason under "Not usable" (they cannot be picked), and offers "Enter
interpreter path…", "Browse…" and "Use automatic detection". Its detection never shows the
confirmation prompt: a Python extension interpreter inside the workspace that is not confirmed yet
is not probed and is listed without a version as "Python (inside the workspace)". The picker writes
the choice to the user settings, never to the workspace; picking an interpreter is an explicit
choice that needs no further confirmation. Because workspace and folder values take precedence, it
first asks whether to ignore such a value in this workspace (remembered in `globalState`) or to
open the workspace settings. Failure messages name the settings scope a bad value came from.

## Engine protocol

[ADR 005](adr/005-engine-protocol.md) records the decision; the payloads are defined in
[`shared/engine-protocol.schema.json`](../shared/engine-protocol.schema.json) and the names and
codes in [`src/engine/protocol.ts`](../src/engine/protocol.ts).

**Transport.** JSON-RPC 2.0 over the engine's stdin and stdout with LSP-style framing:
`Content-Length: <n>\r\n\r\n` followed by `<n>` bytes of UTF-8 JSON, without a `Content-Type`
header. The extension uses vscode-jsonrpc 10.0.0 (imported from `vscode-jsonrpc/node`); the engine
has a small implementation on the standard library. The engine processes requests one at a time in
order, and every request gets exactly one response.

**Methods** (protocol version 2, [ADR 012](adr/012-contract-v2-and-analysis-requests.md)):

| Method               | Kind                     | Params                                                                                                        | Result                                                                                                                                                                                    |
| -------------------- | ------------------------ | ------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `engine/initialize`  | request, must come first | `InitializeParams`: `protocolVersion`, `client`, `logLevel`, `workspaceTrusted`, `locale`, `storageDirectory` | `InitializeResult`: `engineVersion`, `protocolVersion`, `schemaVersion`, `python` (version, implementation, executable, platform), `vendored`, `capabilities.methods`, `pid`, `sandboxed` |
| `engine/ping`        | request                  | none                                                                                                          | `{ "pong": true }`                                                                                                                                                                        |
| `engine/shutdown`    | request                  | none                                                                                                          | `null`                                                                                                                                                                                    |
| `engine/exit`        | notification             | none                                                                                                          | none; the process exits                                                                                                                                                                   |
| `engine/setLogLevel` | notification             | `{ "level": "trace" \| "debug" \| "info" \| "warning" \| "error" \| "off" }`                                  | none                                                                                                                                                                                      |
| `$/cancelRequest`    | notification             | `{ "id": <request id> }`                                                                                      | none; the cancelled request answers with -32800                                                                                                                                           |

The client sends its `PROTOCOL_VERSION` in `engine/initialize` and refuses to talk to an engine
that reports another one. `storageDirectory` is a folder in the extension's global storage where
the engine keeps Jedi's cache.

The analysis requests are defined in the schema: `python/classAnatomy`, `python/callGraph`,
`python/controlFlow` and `python/moduleGraph` return a `GraphDocument`, `python/indexFiles` an
`IndexResult` and `diff/compare` a `ChangeSummary`; `capabilities.methods` lists every method the
engine implements, in the order of ADR 012. Each request carries its inputs: the host
sends the file list and the texts of dirty documents (only the size of one above the engine's 1 MiB
limit), and the engine reads every other file itself. Between requests the engine keeps caches
(parsed files, the workspace index, Jedi's answers), the comparisons of changed files and
`diff/compare`'s modules and digests of base texts. The kept comparisons and the files earlier
requests took decide which changed files a compared module or call graph compares anew within its
time budget, so a request after one that ran out of that time compares what it left out, and two
equal requests can differ in their change information ([ADR 016](adr/016-change-detection.md),
which amends ADR 012's "stateless" (D04)).
Analysis problems are diagnostics in the result, never JSON-RPC errors. The SQL requests come with
Phase 2.

**Errors.** Error responses use the standard JSON-RPC codes plus two LSP codes. Their `data` member
is an `EngineErrorData` object with a machine-readable `kind` and an optional `detail`.

| Code   | Meaning                                                                                            |
| ------ | -------------------------------------------------------------------------------------------------- |
| -32700 | Parse error: the message is not valid JSON.                                                        |
| -32600 | Invalid request: valid JSON, but not a JSON-RPC request.                                           |
| -32601 | Method not found.                                                                                  |
| -32602 | Invalid params: the params do not match the schema.                                                |
| -32603 | Internal error: an unexpected exception in the engine (the traceback goes to stderr only).         |
| -32002 | Server not initialized: a request arrived before `engine/initialize` (LSP `ServerNotInitialized`). |
| -32800 | Request cancelled: by `$/cancelRequest` or at the deadline (LSP `RequestCancelled`).               |

**stderr.** Stdout carries only protocol messages. The engine writes its log to stderr, one record
per line in the form `[<level>] <message>`, where the level is `trace`, `debug`, `info`, `warning`
or `error`. Continuation lines, such as the lines of a traceback, start with four spaces and belong
to the record above them. The extension shows other lines (for example interpreter errors before
logging is set up) as raw output and cuts lines longer than 16 KiB.

**Fatal startup errors.** If the engine cannot start, `run_engine.py` writes one machine-readable
line `HEARBACK_ENGINE_FATAL <json>` to stderr, where the JSON is a `FatalStartupError`
(`code`: `python-too-old` or `bootstrap-failed`, plus `version`, `required` and `detail`), and exits
with code 3 (`python-too-old`) or 4 (`bootstrap-failed`). Exit code 0 is a normal exit. The
extension turns these into an error message with the action Select Interpreter….

## Engine sandbox

The engine runs as

```text
<python> -I -S -X utf8 <extensionPath>/engine/run_engine.py
```

with the working directory `<extensionPath>/engine`, no shell, a hidden window on Windows, and an
environment without `PYTHON*`, `VIRTUAL_ENV`, `CONDA_PREFIX` (and the other conda activation
variables) and `__PYVENV_LAUNCHER__`. `PYTHON_MANAGER_AUTOMATIC_INSTALL=0` keeps the Windows Python
install manager from downloading a runtime as a side effect. [ADR 003](adr/003-engine-sandbox.md)
explains each measure:

- `-I` (isolated mode) ignores `PYTHON*` variables and the user site directory and puts neither the
  script directory nor the working directory on `sys.path`; the bootstrap adds `engine/` and
  `engine/vendor/` from its own location.
- `-S` skips the `site` module: no site-packages, no `.pth` files, no `sitecustomize`. Nothing from
  the user's Python environment runs, and results do not depend on what is installed.
- `-X utf8` enables UTF-8 mode, the only UTF-8 switch that works under `-I` before Python 3.15.
- The engine keeps a private duplicate of the original stdout for the protocol and points file
  descriptor 1 at stderr, so a stray `print()` in a library cannot corrupt the framing.
- An audit hook (`sys.addaudithook`) refuses to create processes, open sockets or load native code
  through `ctypes`. Since [ADR 015](adr/015-jedi-and-sandbox-rules.md) it also refuses to unpickle
  anything but the classes of parso's cache; to import anything but a standard library module
  while `sys.path` holds a folder other than the trusted ones (the engine's, its vendored
  packages' and the standard library's); to load an extension module or run code from a file
  outside the trusted folders; and, while Jedi runs, to open a FIFO, a socket or a device, a file
  outside the folders Jedi may read (as spelled or with its links resolved), a withheld file or a
  workspace file above the size limit. Every refusal is logged as a warning, with long paths
  shortened in the middle so that the file name stays (`sandbox.shown()`), except the `ver`
  command that `platform.uname()` tries on Windows when the engine computes it before importing
  Jedi (`sandbox.settle_uname()`): that command is refused as well, but logged at debug level. The
  bootstrap installs it right after the version check and the `sys.path` setup and before it
  imports the server, so the module-level code of the server and of everything it imports already
  runs under it. The server claims stdout first and then asks the sandbox again, which adds no
  second hook and returns the state verified by a probe event; `InitializeResult.sandboxed`
  reports that state.
- `multiprocessing` (and with it `ProcessPoolExecutor`) starts spawn children, the fork server and
  its resource tracker through `_posixsubprocess.fork_exec` instead of `subprocess.Popen`, and only
  Python 3.14 and later raise an audit event there. On POSIX the sandbox therefore wraps that
  function, so that every call raises the `_posixsubprocess.fork_exec` event first, on every
  version.

Spec section 5.2 says the engine "imports no network modules". The approved interpretation: the
engine never opens sockets and never starts processes. The vendored libraries import `socket` or
`subprocess` transitively without using them (sqlglot through `importlib.metadata` and `email`;
jedi and parso through `subprocess`), so the rule is enforced on behavior, not on imports, in three
ways: the audit hook at runtime, a ruff `banned-api` lint for the engine's own code
(`engine/pyproject.toml`: `socket`, `ssl`, `http`, `urllib.request`, `ftplib`, `smtplib`,
`subprocess`, `multiprocessing`, `concurrent.futures.ProcessPoolExecutor`,
`concurrent.futures.process`, `_posixsubprocess`, `ctypes`, `os.system`, `os.popen`,
`os.startfile`) and a test.

The audit hook is defense in depth, not a security boundary: native code can bypass it. The
guarantee that matters is that the engine only parses (with `ast` and sqlglot) and never imports or
executes user code. Jedi (resolution step 3 of the call graph) runs in-process with
`jedi.InterpreterEnvironment()`, which needs no subprocess, and with the configuration of
[ADR 015](adr/015-jedi-and-sandbox-rules.md): a project whose search path is the standard
library and the workspace's source roots (not the folders the analyzed code adds to `sys.path`),
no compiled modules from outside the engine's `sys.path`, no project files, no module imported
instead of parsed, a budget of 1.5 s per request that interrupts a call running past it, and
parso's pickles in `<storageDirectory>/jedi`, a folder only the user may read. `sysconfig` and
`platform.uname()`, which importing Jedi asks for, compute their answers before Jedi's file limits
apply.

## Graph model

[`shared/graph-schema.json`](../shared/graph-schema.json) (JSON Schema 2020-12) is the single
source of truth for analysis results ([ADR 006](adr/006-graph-schema.md)).

- **`GraphDocument`**: `schemaVersion` (currently 2, bumped on every incompatible change), `view`
  (for example `classAnatomy`), `nodes`, `edges`, `diagnostics` and `meta` (engine version,
  duration, base revision, SQL dialect, truncation).
- **Nodes** have a stable `id` (for example `py:shop.orders.OrderService.place_order` or
  `sql:col:raw.orders.amount_cents`), a `kind`, a `label`, an optional `parent`, `range`, `props`,
  `change` (`added`, `modified`, `deleted`, `unchanged`) and `attribution` (`ai`, `human`,
  `unknown`; filled from Phase 4).
- **Edges** have an `id`, a `kind` (`calls`, `reads`, `writes`, `mutates`, `inherits`, …),
  `source` and `target` node ids, a `confidence` and `evidence` (the code ranges that prove them).
- **Positions** are zero-based lines and characters, with `character` counted in UTF-16 code units
  like LSP and VS Code. `Range.file` is the absolute path the extension passed to the engine. The
  engine converts from `ast` (UTF-8 byte offsets) and sqlglot (code points), so click-to-source
  stays correct on lines with non-ASCII characters.
- **Confidence** is `certain` (proven by static analysis), `inferred` (plausible: heuristics,
  f-string SQL, type inference) or `unresolved` (target unknown). The UI draws them as solid, dashed
  and dotted lines.
- **Unresolved placeholders.** A target that cannot be resolved becomes a node of kind `unresolved`
  with a required `reason` (enforced by the schema); edges are never silently dropped.
- **Diagnostics** carry a stable `code` and `args`; the UI localizes by code and falls back to the
  English `message`.
- **Contract v2** ([ADR 012](adr/012-contract-v2-and-analysis-requests.md),
  [ADR 013](adr/013-python-analysis-model.md)): a definition's `range` starts at its first decorator
  and its `selectionRange` covers its name, the navigation target; a `Range.revision` marks a range
  in a base version (ghosts), which never takes part in cursor sync; `GraphDocument.focus` names the
  requested symbol; `changeDetail` explains a change (formatting, docstring, reordered imports or
  members, changed descendants, the old name); `props` are typed per node and edge kind
  (`NodePropsByKind`, `EdgePropsByKind`); `DiagnosticCode` and `UnresolvedReasonCode` are enums. The
  results `ChangeSummary` (`diff/compare`) and `IndexResult` (`python/indexFiles`) live in the same
  schema.

TypeScript types are generated with `npm run schema:generate` (`scripts/gen-schema-types.mjs`,
json-schema-to-typescript) into `src/shared/generated/`; CI fails when they are out of date. The
engine uses hand-written standard-library `TypedDict`s that conformance tests check against the
schema. The examples in `shared/examples/` are validated by both test suites; all but the
handshake's are the engine's results for the fixture `retrying_client.py` and equal its snapshots
(`npm run snapshots:update` writes both, [ADR 012](adr/012-contract-v2-and-analysis-requests.md)).

## Analysis requests

`src/engine/analysis/` is the one request layer between the views and the engine
([ADR 012](adr/012-contract-v2-and-analysis-requests.md), D21). It is free of `vscode`; small
adapters in `editorAdapters.ts` give it the settings, the notifications and the trust state.

- **Scheduler** (`scheduler.ts`). At most one request is in flight, because the engine answers one
  at a time, and a job calls `EngineConnection.request` only when it is dispatched, so every
  deadline starts when the request is sent. Foreground work (a visible panel, a command, a CodeLens
  or tree click) goes first, then a Changes view file the user expanded, then background work
  (hidden or stale panels, Git-triggered refreshes, index batches). Jobs with the same key coalesce:
  a newer one drops a queued one before it is sent and cancels an in-flight one, whose late result
  is ignored. User-facing work cancels background work in flight, which runs again later;
  background work never restarts or kills the engine on its own.
- **Client** (`analysisClient.ts`). A request's prepare step gathers what it needs from the file
  system and Git outside the engine slot, and its params are built at dispatch from the settings
  current then, so a changed setting applies to the next request without a reload. Params above
  48 MiB as JSON are not sent: the engine stops at messages above 64 MiB.
- **File set** (`fileSet.ts`). The `.py` files of a workspace folder, sorted, at most 5,000
  (`files-capped` beyond), without hidden folders, `site-packages`, `node_modules`, `__pycache__`,
  and `build`, `dist`, `env` or `venv` unless they are packages. The texts of dirty documents go
  along as overlays (16 MiB per request); a dirty document above the engine's 1 MiB limit is
  withheld with its size, so the engine reports `file-too-large` instead of reading the older text
  on disk. The bases of changed files go along within 16 MiB (ADR 016).
- **Workspace index** (`workspaceIndexer.ts`). The call graph and the module graph read per-file
  summaries that `python/indexFiles` fills in batches of at most 250 files or 4 MiB, so that each
  request fits `hearback.engine.timeoutMs`, foreground requests interleave, the page shows
  "Indexing the workspace: {done} of {total} files", and Retry resumes from the summaries the
  engine already has.
- **Rules file** (`rulesFile.ts`). `hearback.sideEffects.rulesFile` is read with the bounded
  regular-file reader (stat, open without blocking, check the open file again, read at most 1 MiB
  plus one byte), again only when the file changed, and never logged or echoed. Problems become a
  `rules-file-invalid` diagnostic with a localized reason; in Restricted Mode a relative path or a
  file inside a workspace folder is ignored ([ADR 014](adr/014-side-effect-rules.md)). The Show
  commands read the files whose definitions they list with the same reader.
- **Failures** (`failureState.ts`). A request without a result becomes a failure kind
  (`noInterpreter`, `crashed`, `crashLoop`, `timeout`, `engineError`, `cancelled`) that the page
  shows as a banner with its action (Retry, Restart Engine, Select Interpreter…). A user action's
  failure also shows one notification, worded through `notificationText()`.

## Python analyses

The engine answers the analysis requests with `python_analysis/`
([ADR 013](adr/013-python-analysis-model.md)): it parses with `ast` only (`compile()` with
`PyCF_ONLY_AST`), never imports or runs what it parses, and names symbols by stable ids such as
`py:shop.orders.OrderService.place_order`.

- **`python/classAnatomy`** (`class_anatomy.py`, `facts.py`, `side_effects.py`, `exceptions.py`,
  `metrics.py`, `state_matrix.py`): the classes of a file with their members, bases, decorators and
  MRO, the facts of each method (side effects from the built-in and the user's rules, raised and
  caught exceptions, complexity, `self` use), and the data of the state matrix.
- **`python/callGraph`** (`call_graph.py`, `calls.py`, `workspace_index.py`, `jedi_support.py`):
  callers and callees of a function, 1 to 10 hops in both directions, resolved in the order of
  spec 6.1.3: local scopes, `self`, `cls` and `super()`; workspace imports; Jedi for `obj.method()`
  ([ADR 015](adr/015-jedi-and-sandbox-rules.md)); anything else an `unresolved` placeholder with a
  reason code. Builtins are no call targets, and external code collapses into one node per
  top-level package.
- **`python/controlFlow`** (`control_flow.py`): the control-flow graph of one function, with one
  terminal per return and raise and an exceptional exit where an exception can leave it.
- **`python/moduleGraph`** (`module_graph.py`, `modules.py`): the modules and packages of a
  workspace folder or of scopes in it, their import edges and the import cycles among them.
- **`python/indexFiles`** (`workspace_index.py`): the per-file summaries of a batch.
- **`diff/compare`** (`changes.py`): the outline of a file, or with a base its changed symbols and
  hunks.
- **Positions and syntax** (`positions.py`, `source.py`, `syntax.py`, `fstrings.py`): UTF-16
  ranges; deep sources parse on a thread with a large stack on 3.10 and 3.11; syntax newer than the
  running Python becomes `newer-syntax` with the feature and the version it needs (PEP 701 f-strings
  on 3.10 and 3.11 through a scanner of their own).

Every view also compares when the request carries a base ([ADR 016](adr/016-change-detection.md)):
the engine analyzes the working and the base version, marks nodes `added`, `modified` or `unchanged`
and adds the deleted ones as ghosts whose ranges carry the base revision. A node is modified when
the position-free syntax tree of its own part differs (D06), so reformatting and comments change
nothing; `changeDetail` flags docstring-only edits, reordered imports or members and renames.
Results are capped at ten times `hearback.graph.maxNodes` (at most 10,000 nodes; control flows and
call graphs at most 3,000) and four times as many edges, with `meta.truncated` and a
`graph-truncated` diagnostic. Between requests the engine keeps a parse cache (64 sources), the
workspace summaries, Jedi's answers (5,000), the comparisons of changed files and the modules and
digests of base texts (32). Whatever it keeps of an edited text (its parse, its workspace summary,
Jedi's answers for its calls and a compared view's comparison) is keyed by or checked against the
text's SHA-256, so every edit misses it.

## Change detection

`src/changes/` gives every view and the Changes view a diff base and the changed Python files of
each Git repository ([ADR 016](adr/016-change-detection.md), D07).

- **Git, read only.** `gitAccess.ts` is the only module that touches the built-in Git extension. It
  acquires it lazily (the first view request, or the Changes view once it is shown), without
  `extensionDependencies`, and not at all in Restricted Mode, where VS Code disables it. A typed
  subset of the API allows `show`, `getObjectDetails`, `getMergeBase`, `getConfig`,
  `diffBetween(ref1, ref2)`, the state groups and `toGitUri`; anything else does not compile.
  Hearback never runs `git` and never writes to `.git`: `getBranchBase` would write `.git/config`
  and `diffWith(ref)` rewrites `.git/index`, so neither is used.
- **The base** (`baseResolver.ts`). `hearback.diff.base` is `HEAD` or `mergeBase`; the main branch
  is `hearback.diff.mainBranch`, else the key `branch.<HEAD>.vscode-merge-base` that VS Code's own
  source control history writes (read only), then `origin/HEAD`, `origin/main`, `origin/master`,
  `main` and `master`.
- **Snapshots** (`changeTracker.ts`, `changeSet.ts`). 500 ms after a repository's last change event
  the tracker recomputes its changed `.py` files: against `HEAD` from the state groups (index,
  working tree, untracked, merge conflicts), against the merge base from
  `diffBetween(mergeBase, HEAD)` composed with them, following renames. Listeners hear only
  snapshots that differ. Base texts come from `Repository.show`, cached up to 32 MiB, and a
  comparison reads them in a fixed order within its budget.
- **Unavailable Git** (an untrusted workspace, a disabled Git extension, `git.enabled` off, no Git
  executable, no repository) leaves the views without change markers and adds a `git-unavailable`
  diagnostic; the Changes view explains the reason in its welcome content.

## Host integration

The graph panel and what feeds it follow [ADR 017](adr/017-host-integration.md).

- **One panel** (`graphPanel.ts`, view type `hearback.graph`): the Show commands, the CodeLenses and
  the Changes view retarget it; it opens beside the active editor without taking the focus and has
  no serializer, so it does not survive a window reload.
- **Panel controller** (`graphController.ts`, `graphSession.ts`, `targets.ts`; free of `vscode`).
  It turns a target (view, workspace folder, file, symbol or position, hops, scopes) into requests,
  runs the workspace index first where a view needs it, adds the base from the change tracker,
  posts the result with `setGraph` and keeps a history of 50 entries for Back and Forward. It
  analyzes again 500 ms after an edit of a file the view reads, after a save, a setting change,
  granting trust or a Git change; a hidden panel only becomes stale. The shown symbol is followed
  across edits and renames.
- **Show commands** (`commands.ts`): Hearback: Show Class Anatomy, Show Call Graph, Show Control
  Flow, Show Module Graph and Refresh Changes, in the Command Palette and in a Hearback submenu of
  the editor's and the Explorer's context menus. The cursor or a Quick Pick of the file's
  definitions picks the function; Explorer folders become the module graph's scopes.
- **Editor sync** (`navigation.ts`, `editorSync.ts`, `columnChoice.ts`). The page sends node ids
  only; the host looks them up in the document it sent. A click selects the node's name in the
  editor without taking the focus, a ghost opens its base revision read-only through `toGitUri`,
  an unresolved node opens at its call site, and the details pane's Compare with Working Tree opens
  `vscode.diff`. The node under the editor's cursor is highlighted (at most every 120 ms), never
  moving the viewport.
- **CodeLens** (`codeLens.ts`). A "Visualize" lens on every class, function and method of Python
  files on disk, from the host's definition scanner, so showing lenses never starts the engine;
  `hearback.codeLens.enabled` is read live. Stub files (`.pyi`) get no lenses, no submenu and no
  view: the Show commands say that they are not supported (D20, ADR 017).
- **Changes view** (`changesTreeModel.ts`, `changesTree.ts`). The activity bar container
  `hearback` holds `hearback.changes`: repositories with their base, changed files with + ~ −, and
  a file's changed symbols from `diff/compare` once the user expands it or presses Refresh. Its
  welcome content follows the context key `hearback.changes.state`.
- **Language-server comparison** (`callHierarchy*.ts`). The call graph's button asks VS Code's call
  hierarchy commands for the shown function's calls, level by level up to the hops (at most 100
  items per direction, 5 s), maps the items to the document's nodes and merges confirmed, not
  reported, resolved and added calls into it (resolution step 4); the next re-analysis drops it.
- **Exports** (`exportPolicy.ts`, `exportFile.ts`): the page posts the file's content, and the host
  checks it again, offers the save dialog in the graph's workspace folder and writes with
  `workspace.fs` ([ADR 019](adr/019-export-formats.md)).
- **Test hooks** (`src/testing/testCommands.ts`): hidden `hearback._test.*` commands, never
  contributed; those that act are registered only in `ExtensionMode.Test`.

## Webview

The graph view is one webview panel per window (`hearback.graph`, command Hearback: Open Graph
View), opened beside the active editor without taking the focus; the Show commands retarget it
([ADR 008](adr/008-webview.md), [ADR 017](adr/017-host-integration.md)).

- **Options:** scripts enabled; forms and command URIs disabled; `retainContextWhenHidden` off (the
  page is cheap to rebuild and announces itself with `ready` after every reload);
  `localResourceRoots` is `dist/webview` only, never the workspace.
- **HTML** (`src/views/webviewHtml.ts`): no inline script or style. The page has the CSP `<meta>`,
  a stylesheet link to `main.css`, the boot data as HTML-escaped JSON in the `data-boot` attribute
  of `<meta id="hearback-boot">` (view, locale, l10n bundle, the URIs of the worker script and of
  elkjs, test mode), the root element and one script tag carrying the nonce.
- **Content Security Policy**, exactly:
  `default-src 'none'; script-src 'nonce-<NONCE>'; style-src <cspSource>; connect-src <cspSource>; worker-src blob:; base-uri 'none'; form-action 'none';`
  with a fresh 128-bit nonce for every render. There is no `'unsafe-inline'` or `'unsafe-eval'`:
  React 19 and React Flow work without them, and the CSS is loaded as a file. `base-uri` and
  `form-action` are listed because they do not fall back to `default-src`.
- **Worker:** webviews can only start workers from `blob:` or `data:` URLs. The page fetches the
  unmodified elkjs file `dist/webview/elkjs/elk.bundled.js` and `dist/webview/layout.worker.js`
  (allowed by `connect-src`), joins them into one Blob URL and starts a classic worker from it
  ([ADR 018](adr/018-elk-layout-and-size-policy.md)). The worker starts with the first layout, or
  early when the host reports that it is busy, stays alive between layouts and lays out every graph
  with ELK; the page reports `workerReady` with the round-trip time. The worker never loads
  anything itself (no `import()`, `importScripts()` or `fetch()`): VS Code does not support that,
  and since 1.118 such requests hang (microsoft/vscode#315494).
- **Messages** (`src/shared/webviewProtocol.ts`, version 2 in ADR 018): host to webview
  `setGraph`, `setBusy`, `setBanner`, `highlight`, `focusNode`, `settings`, `focusSearch`,
  `exportDone`, `languageServer` (the result of the call graph's language-server comparison,
  [ADR 017](adr/017-host-integration.md)) and, in test mode only, `test`; webview to host
  `ready`, `workerReady`, `workerError`, `cspViolation`, `error`, `openNode`, `requestView`,
  `navigate`, `retry`, `selectInterpreter`, `openDiagnostic`, `openDiff`, `exportFile`,
  `copyText`, `compareWithLanguageServer`, `layoutDone` and, in test mode only, `viewState` and
  `banners`. Messages are closed: both sides validate them with type guards that reject unknown
  types, unknown keys and oversized values. The page sends node ids only, and it forwards every
  `securitypolicyviolation` event, so the integration test can assert that there are none.
  `setGraph` may carry the host's serial for its document, which the page's `layoutDone` repeats:
  a reloaded page lays the current document out again, and a page may finish the layout of an
  earlier one after the host sent the next, so the host records the first layout of the document
  it shows (`shownLayout`, which the integration tests wait for).
- **Theme:** `theme.css` maps VS Code's `--vscode-*` variables onto the page and onto React Flow's
  `--xy-*` variables, each with a fallback, because VS Code defines a variable only if the theme has
  that color. High contrast themes (`vscode-high-contrast`, `vscode-high-contrast-light`) get
  thicker strokes and contrast borders, `vscode-reduce-motion` turns animations off, and the change
  status is never shown by color alone (symbols and line styles as well).
- **Text only:** identifiers from analyzed code are rendered as text; ESLint rejects
  `dangerouslySetInnerHTML`, `innerHTML` and similar APIs in webview code. Bidirectional control
  characters in them are shown as escapes such as `⟨U+202E⟩` (`src/shared/text.ts`).
- **Size policy** ([ADR 018](adr/018-elk-layout-and-size-policy.md), D12):
  `hearback.graph.maxNodes` counts the visible nodes, member rows included. Above it, groups
  collapse deepest and largest first, and the focused symbol's group stays open; a collapsed group
  that hides changes shows a dot. The module graph is flat by default, with package boxes only up
  to 100 boxes, and keeps a budget of 800 drawn lines by collapsing the packages that bring the
  most. ELK uses its fast variant (thoroughness 1, no greedy switch) above 100 boxes, 150 ports or
  300 edges, and keeps the code order (`considerModelOrder`) only in its default variant.
- **Layout lifecycle:** finished layouts are cached and saved with the view state (up to 512 KB), so
  a panel shown again need not lay out again; the worker starts on a cache miss, or early when the
  host reports that it is busy; a superseded layout finishes and is discarded, and the worker is
  restarted with a warm-up only after a superseded layout has run 750 ms or at the 10 s timeout. The
  page reports each finished layout's `layoutMs` in `layoutDone`. A graph that cannot be laid out
  shows "This graph is too large to lay out" with the `hearback.graph.maxNodes` remedy.
- **Interaction** (`components/`, `hooks/`): the toolbar with the view switcher, Back and Forward,
  focus mode, hops, package boxes, search (Ctrl+F through `hearback.focusGraphSearch`, or `/`),
  filters, legend, details pane and export menu; banners for diagnostics and failures; a keyboard
  model with a roving tab stop, arrow keys, Home, End, Enter, Shift+Enter, Space and Escape, and
  `+`, `=`, `-` and `0` to zoom and fit with or without the zoom buttons, around the focused box,
  which stays in view; and screen reader names for every box.
- **Export** ([ADR 019](adr/019-export-formats.md)): a display list built from the finished layout
  gives SVG (own renderer, inert) and PNG (Canvas 2D, scaled down to at most 16,384 px per side and
  64 Mi px), so the Content Security Policy stays as it is; Mermaid is generated from the same
  layout model and JSON is the document as received.

## Localization

English is the base language and German is complete (spec sections 0 and 8).

- **Manifest strings:** `package.nls.json` and `package.nls.de.json`, referenced as `%key%` in
  `package.json`. Keys use only letters, digits, `_` and `.` (vsce replaces nothing else).
- **Runtime strings:** `vscode.l10n.t('<literal English>')` in host code and
  `l10n.t('<literal English>')` from `@vscode/l10n` in webview code, with placeholders `{0}`, `{1}`
  or `{name}`. The strings must be literals: `npm run l10n:export` extracts them into
  `l10n/bundle.l10n.json`, which is generated and never edited. The German translations live in
  `l10n/bundle.l10n.de.json`.
- **Webview:** the host passes `vscode.l10n.bundle` in the boot data, and the webview configures
  `@vscode/l10n` with it before the first render. It never fetches translations.
- **Checks:** `test/repo/l10n.test.ts` requires the same keys and placeholders in English and
  German; CI re-exports the bundle and fails on a difference.
- VS Code only loads `bundle.l10n.<language>.json` and shows German only with the German language
  pack installed; `--locale de` alone has no effect on extension strings.

## Build, packaging and vendoring

- **Bundles** (`esbuild.mjs`): `src/extension.ts` → `dist/extension.js` (CommonJS, `node22`);
  `webview/src/main.tsx` → `dist/webview/main.js` and `main.css` (IIFE, `chrome138`);
  `webview/worker/layout.worker.ts` → `dist/webview/layout.worker.js` (IIFE, `chrome138`). Node 22
  and Chromium 138 are the oldest runtimes for `engines.vscode` ^1.105.0 (Electron 37), and
  CommonJS is used because Cursor 2.1 to 2.3 could not load ESM extensions. Development builds have
  linked source maps; `--production` minifies and drops them. Every build writes its esbuild
  metafile to `out/meta/<bundle>.json`. `--watch` serves the F5 launch configuration and `--tests`
  also bundles the integration tests into `out/test`.
- **Vendoring** ([ADR 007](adr/007-vendoring.md)): `npm run vendor` runs `scripts/vendor_engine.py`.
  It downloads the hash-pinned pure-Python wheels listed in `engine/requirements-vendor.txt`
  (sqlglot 30.27.0, jedi 0.20.1, parso 0.8.7) into `.cache/vendor-wheels`, unpacks them into
  `engine/vendor/` (not committed), removes `jedi/third_party/typeshed/stubs` and
  `jedi/third_party/django-stubs`, keeps every license file and writes
  `engine/vendor/VENDOR.json`. `npm run vendor:check` verifies the folder. Nothing is installed
  with pip at runtime.
- **Notices and license gate** ([ADR 009](adr/009-license-policy.md)): `npm run notices`
  (`scripts/notices.mjs`) collects every npm package that contributes code to a bundle (from the
  metafiles, including transitive dependencies) and every vendored Python package (from
  `VENDOR.json`). It checks each declared SPDX license against the allowlist and writes
  `THIRD_PARTY_NOTICES.md` with the full license texts. `npm run notices:check` fails when a
  license is not allowed, a license text is missing or the committed file is out of date.
- **Packaging:** `npm run package` runs `vsce package --pre-release --no-dependencies`; the bundles
  contain all JavaScript, so `node_modules` is not shipped. vsce first runs `vscode:prepublish`:
  `scripts/clean.mjs pycache`, `vendor:check`, `build:prod` (which deletes `dist/` first),
  `notices:check`. `.vscodeignore` is an allowlist (the manifest and its translations, the German
  runtime bundle, the bundles, `engine/run_engine.py`, the `.py` and `.json` files of
  `engine/hearback_engine/`, `engine/vendor/`, the side-effect rules schema for `jsonValidation`,
  the activity bar icon, the extension icon, README, CHANGELOG, LICENSE and the notices). vsce
  includes a file as soon as any `!` pattern matches, so exclusions after an allow pattern have no
  effect; the clean steps make sure no source maps or Python bytecode exist when packaging, and CI
  rejects a VSIX that contains them. A pattern that is too narrow drops files silently, so CI also
  unpacks the VSIX, checks that every engine, vendored and bundle file of the tree is in it, runs
  `vendor_engine.py --check` on the packaged vendor folder and starts the packaged engine with the
  extension's own connection code.
- **Bytecode cache:** CPython writes `__pycache__` next to the engine files when the engine first
  runs. If the extension folder is read-only (detected by creating a temporary folder in it, because
  `fs.access()` reports every directory as writable on Windows), the engine runs with
  `-X pycache_prefix=<globalStorage>/pycache/<version>` instead.

## Quality goals

The goals of spec section 8, as Phase 1 measures them:

| Goal                                                        | Target                                                                                       | Checked by                                                                                                                                          |
| ----------------------------------------------------------- | -------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| Engine cold start (spawn to the `engine/initialize` answer) | under 2 s on every system                                                                    | `engine/tests/test_e2e.py` in the `engine` job; `src/engine/realEngine.test.ts`, also without bytecode, from the unpacked VSIX in `package`         |
| Warm analysis of a 1,000-line file                          | median under 300 ms (class anatomy plus `diff/compare`)                                      | `engine/tests/perf/test_analysis_budget.py` in the `engine-perf` job on Python 3.10 and 3.15, a gate on ubuntu-latest (`npm run test:engine:perf`)  |
| Cold engine on a 2,000-file workspace                       | reported                                                                                     | `engine/tests/perf/test_workspace_cold.py` in the `engine-perf` job                                                                                 |
| Layout of the pinned corpora in the worker                  | median at or under 1.3 s                                                                     | `npm run test:perf` in the `perf` job (a gate on ubuntu-latest, a report on windows-latest)                                                         |
| Layout of benchmark documents in VS Code                    | under 2,000 ms, no long task over 200 ms; the first view reported                            | `test/integration/layoutPerf.test.ts` in the `perf-vscode` job: ubuntu-latest, VS Code stable, production bundles                                   |
| Engine coverage                                             | at least 85 % on each Python version, and for `python_analysis/` with 3.10 and 3.15 combined | pytest with coverage (`fail_under` in `engine/pyproject.toml`) in the `engine` job; the combined report of `python_analysis/` in the `coverage` job |
| Quiet start                                                 | no engine, interpreter or Git at activation                                                  | the root hook in `test/integration/activation.test.ts`                                                                                              |

**Warm** means a running engine that has answered at least one request of the same kind, so its
process, its modules and the analysis code are loaded, while the analyzed text itself is new to it:
each measured request changes the file (a unique comment), so the parse cache misses and the file is
parsed and analyzed again; only the base text that `diff/compare` compares with is the same in every
request, so its module and digests are kept, as while a user edits a file. Jedi is not involved (it
is only loaded by a call graph that needs it, and its first use costs about a second). **Cold**
means the engine process has just been started. Layout times are the time ELK spends in the worker
(`layoutMs`); the first view of a page also includes starting the worker, which the VS Code gate
reports separately. All three gates take each corpus, document or budget as the best of up to three
rounds after warm-ups, so that one noisy sample does not fail them: the engine's budget is the
median of 15 runs per round after three warm-up runs, and the VS Code gate shows a small document of
each view first. The VS Code gate measures only the production bundles that the VSIX ships; the Node
gate and the engine's budget gate on Linux and report on Windows. The measurements of the
performance step are in [ADR 020](adr/020-release-and-publishing.md).

## Testing

| Layer           | Tool                                                                     | Location                                                                                                                                               | Command                    |
| --------------- | ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------- |
| Extension host  | Vitest (node); `vscode` aliased to `test/stubs/vscode.ts`                | `src/**/*.test.ts`                                                                                                                                     | `npm run test:unit`        |
| Webview         | Vitest (jsdom) and Testing Library; polyfills in `webview/test/setup.ts` | `webview/**/*.test.{ts,tsx}`                                                                                                                           | `npm run test:unit`        |
| Layout gate     | Vitest (node); real ELK through the worker's request loop                | `webview/test/perf/`: pinned corpora, median in-worker layout time, label placement time (Linux)                                                       | `npm run test:perf`        |
| VS Code layout  | `@vscode/test-cli`, Mocha (TDD), the production bundles                  | `test/integration/layoutPerf.test.ts` (the label `perf`): benchmark documents, layout time, long tasks, first view                                     | `npm run test:perf:vscode` |
| Accessibility   | `scripts/a11y-check.mjs`, playwright-core and Chromium                   | the built webview (`npm run build`) in High Contrast, forced colors and with real Tab presses                                                          | `npm run check:a11y`       |
| Repository      | Vitest (node)                                                            | `test/repo/`: manifest rules, l10n parity, versions, schemas and types, limits, license gate, docs                                                     | `npm run test:unit`        |
| Engine          | pytest with coverage (at least 85 %), ruff, mypy (strict)                | `engine/tests/`                                                                                                                                        | `npm run test:engine`      |
| Engine budget   | pytest (`-m perf`), the real engine process                              | `engine/tests/perf/`: the analysis budget of a 1,000-line file, a cold 2,000-file workspace (report)                                                   | `npm run test:engine:perf` |
| Integration     | `@vscode/test-cli`, `@vscode/test-electron`, Mocha (TDD)                 | `test/integration/` in `test/fixtures/workspace`, `test/changes/` in a temporary Git repository, `test/multiroot/` in a temporary multi-root workspace | `npm run test:integration` |
| Restricted Mode | `scripts/test-untrusted.mjs`                                             | `test/untrusted/`                                                                                                                                      | `npm run test:untrusted`   |

- **Unit tests** keep logic out of modules that import `vscode`, so most code runs under Vitest
  with a small stub; the engine connection is tested against a fake engine
  (`test/fixtures/fakeEngine.cjs`).
- **Integration tests** run inside a downloaded VS Code with `--disable-extensions`. The Python
  extension is therefore absent and the PATH fallback is exercised, as the Phase 0 acceptance
  criteria require. Hidden `hearback._test.*` commands expose engine and panel state to the tests.
  The graph view test lays out a document in the real blob worker and expects no CSP violations;
  the views test (`test/integration/views.test.ts`) does the same for the engine's snapshots of
  every view, compared ones included, and for every view of the panel on the fixture. Further
  suites cover the CodeLenses, navigation and cursor sync, the view state across hiding, the
  language-server comparison, the exports, the lenses of nested functions and the recovery from a
  killed engine (`engineRecovery.test.ts`). `keyboard.test.ts` presses real keys in the graph panel
  through a DevTools endpoint on loopback that only the test launch opens (`devtools.ts`). A
  root-level hook in `activation.test.ts` proves the quiet start before any suite runs.
  The `changes` label opens a temporary Git repository that `scripts/git-fixture.mjs` builds
  hermetically (fixed identity and dates, no user or system configuration); VS Code's Git extension
  reads it with the same environment. Its suites cover the Changes view, both bases, unsaved
  changes and navigation to base versions. It is WP26's scenario repository: a commit on main, a
  feature commit, and working-tree edits that `scenario.test.ts` copies in and takes back to walk
  through every view end to end; `noWrites.test.ts` proves that Hearback writes nothing into the
  repository, and `settings.test.ts` changes Hearback's settings at runtime. The `multiroot` label
  opens a temporary `.code-workspace` file with two repositories and a folder without Git
  (`test/multiroot/`). Without `git` on PATH the `changes` and `multiroot` labels are skipped with
  a warning; on CI they fail instead.
- **Layout gate:** `npm run test:perf` lays out pinned corpora with the shipped ELK options through
  the worker's request loop. On Linux the median in-worker time must stay at or under 1.3 s, and
  1,401 edge labels must be placed within 100 ms when they fan out from one point and within
  500 ms when they leave down one trunk, as a match's do; other systems report
  ([ADR 018](adr/018-elk-layout-and-size-policy.md)). It is not part of `test:unit`; CI runs it in
  the `perf` job, a gate on ubuntu-latest and a report on windows-latest, each corpus the best of up
  to three rounds. Run it locally too after changing the layout options, the builders or the worker.
- **Layout gate in VS Code:** `npm run test:perf:vscode` builds the production bundles and runs the
  label `perf`, which the other labels leave out: `test/integration/layoutPerf.test.ts` shows
  documents in the engine's shape through `hearback._test.showDocument`, each in a new panel, and
  requires `layoutDone`'s `layoutMs` under 2,000 ms and no main-thread long task over 200 ms (the
  page's Long Tasks API) in one of up to three rounds, and reports the first view; a failure lists
  every round. A small document of each view, shown untimed first, warms up the page's code. The
  documents are the three views at 300 nodes, the Node gate's hard cases and the module graph within
  its line budget; a control flow at the engine's cap of 3,000 nodes lays out or shows the too-large
  state (reported), one beyond it shows the state with the `hearback.graph.maxNodes` remedy, which
  the test reads through the DevTools endpoint ([ADR 020](adr/020-release-and-publishing.md)). The
  suite refuses to measure the development bundles that `npm run build` and
  `npm run test:integration` leave in `dist/`.
- **Engine performance:** `npm run test:engine:perf` runs every engine test marked `perf`, which
  `pytest` leaves out by default. The analysis budget runs against the real engine process: after
  three warm-ups, the median of 15 runs of the class anatomy plus `diff/compare` of the committed
  1,000-line `engine/tests/fixtures/python/perf/perf_1000_lines.py` must stay under 300 ms in one
  of up to three rounds, a gate on Linux and a report elsewhere. A cold engine on 2,000 generated
  modules is reported (`gen_module.py` writes both files), and `test_syntax.py` checks that the
  syntax-error marker scan of a large broken file stays linear.
- **Accessibility check:** `npm run check:a11y` serves the built webview with its Content Security
  Policy and a stub host and shows four views in Chromium in five modes: VS Code's Dark and Light
  High Contrast themes, and forced colors over both of them and over a normal dark theme. It checks
  contrast of frames, edges and text, dash patterns, cues besides color, focus outlines with real
  Tab and arrow presses, and no CSP violation. In panels of 320 × 700, 240 × 420, 260 × 400 and
  300 × 400 px no control on the canvas covers another or leaves the canvas, the zoom controls are
  there wherever they fit, and at 240 × 420 px, where the call graph leaves the zoom buttons out,
  '-', '+' and '0' zoom and fit. It runs on the development bundles of `npm run build`. It does not
  replace a manual look at VS Code's own High Contrast themes.
- **Restricted Mode launcher:** `@vscode/test-electron` always passes `--disable-workspace-trust`,
  so every workspace it opens is trusted. `scripts/test-untrusted.mjs` downloads VS Code through
  test-electron but starts it itself with Workspace Trust enabled and a fresh profile. It opens a
  temporary workspace whose settings point `hearback.engine.pythonPath` at a fake
  `.venv/bin/python` that leaves a marker file when executed. The tests check that the setting is
  ignored, that the Python extension is skipped, that the engine runs sandboxed with an outside
  interpreter, and that the marker never appears. WP26's cases open every view, the lenses, the
  Changes view, the rules file, the language-server comparison and the exports there
  (`views.test.ts`), and a last suite proves that Restricted Mode wrote nothing into the workspace
  (`zz_noWrites.test.ts`). It runs on Linux and macOS only.
- **CI** ([`.github/workflows/ci.yml`](../.github/workflows/ci.yml)) runs on every push and pull
  request, apart from pushes to Dependabot's branches, which their pull requests check, and the
  release workflow calls it to test and package a release once
  ([ADR 020](adr/020-release-and-publishing.md), [releasing](releasing.md)):

  | Job         | Runs on                                          | What                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
  | ----------- | ------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
  | lint        | Ubuntu                                           | ESLint, Prettier, type check, schema types, l10n bundle freshness                                                                                                                                                                                                                                                                                                                                                                                                |
  | workflows   | Ubuntu                                           | actionlint 1.7.12 (downloaded with its SHA-256 checked), which also runs shellcheck on the `run:` scripts                                                                                                                                                                                                                                                                                                                                                        |
  | commits     | Ubuntu, pushes to branches and pull requests     | the subjects of the new commits against Conventional Commits (`scripts/check-commits.mjs`)                                                                                                                                                                                                                                                                                                                                                                       |
  | unit        | Ubuntu, Windows, macOS                           | Vitest; coverage report on Ubuntu                                                                                                                                                                                                                                                                                                                                                                                                                                |
  | perf        | Ubuntu, Windows                                  | the layout gate (`npm run test:perf`): a gate on Ubuntu, a report on Windows, each corpus the best of up to three rounds                                                                                                                                                                                                                                                                                                                                         |
  | perf-vscode | Ubuntu, VS Code stable                           | the layout gate in VS Code with the production bundles (`npm run test:perf:vscode`, under `xvfb-run`), each document the best of up to three rounds                                                                                                                                                                                                                                                                                                              |
  | engine      | Ubuntu, Windows, macOS × Python 3.10, 3.15       | vendoring and its check, ruff, ruff format, mypy (on 3.15 also with `--python-version 3.15`), pytest with coverage of at least 85 % per run                                                                                                                                                                                                                                                                                                                      |
  | engine-perf | Ubuntu, Windows × Python 3.10, 3.15              | every test marked `perf`: the analysis budget (a gate on Ubuntu, a report on Windows; the median of 15 runs, up to three rounds), the cold workspace report and the linear marker scan (`pytest -m perf`)                                                                                                                                                                                                                                                        |
  | coverage    | Ubuntu, Python 3.10 and 3.15                     | the engine tests under both versions, combined: at least 85 % for `python_analysis/`                                                                                                                                                                                                                                                                                                                                                                             |
  | integration | Ubuntu, Windows, macOS × VS Code 1.105.1, stable | build and integration tests (Linux under `xvfb-run`)                                                                                                                                                                                                                                                                                                                                                                                                             |
  | untrusted   | Ubuntu, macOS × VS Code 1.105.1, stable          | the Restricted Mode launcher (Linux under `xvfb-run`)                                                                                                                                                                                                                                                                                                                                                                                                            |
  | a11y        | Ubuntu, the runner's Chrome                      | `npm run check:a11y`: High Contrast, forced colors and real Tab presses; screenshots and report uploaded                                                                                                                                                                                                                                                                                                                                                         |
  | package     | Ubuntu                                           | `vsce package` (with the license gate) named after `package.json`; `SHA256SUMS`; fails on tests, fixtures, source maps, bytecode or more than 2,000 files in the VSIX and on any missing engine, vendored, bundle or `media/` file; checks the manifest's identity, engine, extension kind, icon and pre-release flag, elkjs byte for byte and the packaged vendor folder; reports the size against the 12 MB budget; runs the packaged engine; uploads the VSIX |

  The jobs that start VS Code cache its download by system and version (a stable build afresh each
  week), and before the tests `scripts/download-vscode.mjs` downloads a missing build in up to four
  attempts, giving each address 2 s to connect: test-electron looks the version up once, so one
  failed connection on a cold cache would otherwise fail the job.

- **Manual checks:** German strings with the German language pack, VS Code's own High Contrast
  themes, and the editors that test-electron cannot drive (Cursor, Windsurf, Kiro, VSCodium) before
  each release.

## Known limits of the development sandbox

The cloud sandbox used for development runs most of what CI runs, with these differences:

- Integration and Restricted Mode tests download VS Code: `update.code.visualstudio.com` redirects
  to `vscode.download.prss.microsoft.com`. They run in the sandbox under `xvfb-run -a` while its
  network allows both hosts, otherwise in CI or on a local machine. VS Code's IPC socket lives in
  `.vscode-test/user-data/`; in a checkout path longer than about 70 characters it exceeds the
  107-character limit of Unix sockets, and a short `XDG_RUNTIME_DIR` moves it.
- Installing extensions in tests (the German language pack, `ms-python.python`) needs the
  Marketplace CDN hosts `*.gallery.vsassets.io` and `*.gallerycdn.vsassets.io`, which the sandbox
  blocks.
- A Chromium (Chrome for Testing 158, at `/opt/pw-browsers/chromium`) is available through
  playwright-core for `npm run check:a11y` and other browser checks of the built webview; the
  webview's unit tests still run under jsdom. Windows and macOS are covered by CI only, and the
  performance gates measured on the sandbox's four cores are a guide, not the CI result.
