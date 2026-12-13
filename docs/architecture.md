# Hearback architecture

This document describes how Hearback is built at the end of Phase 0 ("foundation"). Its overview,
components and tests also list the Phase 1 modules added so far, and its engine protocol, graph
model and webview sections describe contract v2 and the layout worker; their design is recorded in
[ADR 012](adr/012-contract-v2-and-analysis-requests.md), [ADR 013](adr/013-python-analysis-model.md)
and [ADR 018](adr/018-elk-layout-and-size-policy.md). The product specification defines scope and
phases; the decisions behind this design, with the alternatives that were considered, are recorded
in [`docs/adr/`](adr/README.md).

Hearback is a VS Code extension with three parts: the extension host (TypeScript), a long-lived
Python analysis engine that only parses code, and a React webview that draws graphs. They talk
through two contracts that live in `shared/`: the graph schema and the engine protocol schema.

## Overview

```text
VS Code, Cursor, Windsurf, Kiro, VSCodium (engines.vscode ^1.105.0)
│
├── Extension host: TypeScript, dist/extension.js                         src/
│   ├── Commands: Show Engine Status, Select Python Interpreter,
│   │   Restart Engine, Show Log, Open Graph View                         src/engine/, src/views/
│   ├── EngineService: lazy start, restart with backoff, status           src/engine/engineService.ts
│   ├── Interpreter resolution and Restricted Mode policy                 src/engine/interpreter/
│   ├── EngineConnection ⇄ JSON-RPC 2.0 over stdio ⇄ analysis engine      src/engine/engineConnection.ts
│   ├── AnalysisClient: scheduler, file set, budgets, workspace index     src/engine/analysis/
│   ├── ChangeTracker: diff base and changed files from the Git API       src/changes/
│   ├── Graph panel: HTML, Content Security Policy, messages              src/views/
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
│   └── Layout worker: ELK in a long-lived blob: URL worker               webview/worker/
│
└── Contracts                                                             shared/, src/shared/
    ├── graph-schema.json: GraphDocument (JSON Schema 2020-12)
    ├── engine-protocol.schema.json: engine payloads
    ├── side-effect-rules.schema.json: the user's side-effect rules file
    └── webviewProtocol.ts: host ⇄ webview messages
```

## Components

| Component                 | Location                                                          | Responsibility                                                                                                                                                                                                                        |
| ------------------------- | ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Entry point               | `src/extension.ts`                                                | Creates the "Hearback" log output channel and registers the commands. Starts nothing else; `deactivate()` stops the engine.                                                                                                           |
| Engine commands           | `src/engine/commands.ts`, `selectInterpreter.ts`, `messages.ts`   | Status report, interpreter picker, restart, log; error notifications with the actions that fix them.                                                                                                                                  |
| EngineService             | `src/engine/engineService.ts`, `restartPolicy.ts`                 | Owns the window's engine: lazy start, automatic restart with backoff, crash-loop stop, restart on interpreter changes, status snapshot.                                                                                               |
| EngineConnection          | `src/engine/engineConnection.ts`, `stderrLog.ts`                  | One engine process: spawn, JSON-RPC connection, handshake, requests with timeouts, stderr parsing, orderly shutdown.                                                                                                                  |
| Interpreter resolution    | `src/engine/interpreter/`                                         | Sources (setting, Python extension, PATH), PATH search, probe, Restricted Mode path rules. The core is free of `vscode` imports so it is unit-testable.                                                                               |
| Analysis client           | `src/engine/analysis/`                                            | Schedules the analysis requests (one in flight, foreground first), builds the file set within its budgets, reads the rules file, indexes the workspace.                                                                               |
| Change detection          | `src/changes/`                                                    | Diff base (HEAD or merge base) and changed Python files of every repository, through a read-only subset of the Git extension's API.                                                                                                   |
| Graph panel               | `src/views/graphPanel.ts`, `graphPanelState.ts`, `webviewHtml.ts` | Creates the webview panel, renders the HTML with CSP and boot data, validates and records webview messages.                                                                                                                           |
| Panel controller          | `src/views/graphController.ts`, `graphSession.ts`, `targets.ts`   | Turns a target into analysis requests, sends results, progress and banners to the page, keeps the history, re-analyzes ([ADR 017](adr/017-host-integration.md)).                                                                      |
| Show commands             | `src/views/commands.ts`, `src/testing/testCommands.ts`            | The Show commands and their menus, Refresh Changes, and the hidden test commands (the acting ones in Test mode only).                                                                                                                 |
| Definition scanner        | `src/views/pythonDefinitions.ts`                                  | Finds the classes, functions and properties of a Python text on the host without the engine, with the engine's ids, for CodeLenses and Quick Picks.                                                                                   |
| Webview app               | `webview/src/`                                                    | React app with the React Flow canvas, theme mapping, CSP and error reporting, and the view state with its cache of finished layouts.                                                                                                  |
| Views and interaction     | `webview/src/views/`, `components/`, `hooks/`, `l10n/`            | The views (class anatomy, state matrix, call graph, control flow, module graph), the toolbar, search, filters, legend, details pane and banners, the keyboard model and screen reader names, the localized diagnostic and fact texts. |
| Graph model               | `webview/src/graph/`                                              | Indexes and checks the engine's document, applies filters, focus and the size policy, and builds the ELK input and the React Flow graph of each view.                                                                                 |
| Layout worker             | `webview/worker/layout.worker.ts`, `webview/src/layout/`          | Runs the ELK layout off the UI thread in a long-lived worker started from a blob, one layout at a time.                                                                                                                               |
| Engine bootstrap          | `engine/run_engine.py`                                            | Stays parseable by old Pythons, checks the version, sets `sys.path`, installs the sandbox, then imports and starts the server.                                                                                                        |
| Engine package            | `engine/hearback_engine/`                                         | JSON-RPC server, the analysis registry, the parse cache and the bounded file reader. Version constants in `__init__.py`.                                                                                                              |
| Python analysis           | `engine/hearback_engine/python_analysis/`                         | Positions, parsing, newer syntax, symbols, ids, module resolution; class anatomy, call graph with Jedi (`jedi_support.py`), control flow, module graph (`module_graph.py`), change detection and `diff/compare` (`changes.py`).       |
| Contracts                 | `shared/`, `src/engine/protocol.ts`, `src/shared/`                | JSON Schemas (source of truth), generated TypeScript types, protocol constants, the webview message contract, and the text helpers host and webview share.                                                                            |
| Build and release scripts | `esbuild.mjs`, `scripts/`                                         | Bundling, schema type generation, vendoring, license gate and notices, the Restricted Mode test launcher.                                                                                                                             |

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
- **Lazy start.** The first request that needs the engine (in Phase 0: Hearback: Show Engine
  Status, which pings it) resolves the interpreter and starts the process. Concurrent callers share
  that start. The `engine/initialize` handshake must finish within 20 seconds.
- **Request timeouts.** Each request has a deadline of `hearback.engine.timeoutMs` (default
  30,000 ms). At the deadline the client sends `$/cancelRequest`. If the engine has still not
  answered two seconds later, the client kills it. A hung engine counts as a crash (see below), so
  it restarts with backoff. Cancellation inside the engine is cooperative, so the kill is the
  backstop for a single long call.
- **Crashes.** An unexpected exit (or a kill after a hang) restarts the engine after 1 s, doubling
  with every further crash up to 30 s. More than five crashes within three minutes count as a crash loop: automatic restarts
  stop until the user runs Hearback: Restart Engine.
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
`IndexResult` and `diff/compare` a `ChangeSummary`. Each one arrives with the package that
implements its engine handler; until then the engine answers it with -32601, and
`capabilities.methods` lists the methods it implements. Each request carries its inputs: the host
sends the file list and the texts of dirty documents (only the size of one above the engine's 1 MiB
limit), and the engine reads every other file itself. Between requests the engine keeps caches
(parsed files, the workspace index, Jedi's answers) and the comparisons of changed files. The kept
comparisons and the files earlier requests took decide which changed files a compared module or
call graph compares anew within its time budget, so a request after one that ran out of that time
compares what it left out, and two equal requests can differ in their change information
([ADR 016](adr/016-change-detection.md), which amends ADR 012's "stateless" (D04)).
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

TypeScript types are generated with `npm run schema:generate` (`scripts/gen-schema-types.mjs`,
json-schema-to-typescript) into `src/shared/generated/`; CI fails when they are out of date. The
engine uses hand-written standard-library `TypedDict`s that conformance tests check against the
schema. The examples in `shared/examples/` are validated by both test suites; all but the
handshake's are the engine's results for the fixture `retrying_client.py` and equal its snapshots
(`npm run snapshots:update` writes both, [ADR 012](adr/012-contract-v2-and-analysis-requests.md)).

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
  [ADR 017](adr/017-host-integration.md)) and, in test mode only, `test`; webview to host `ready`, `workerReady`,
  `workerError`, `cspViolation`, `error`, `openNode`, `requestView`, `navigate`, `retry`,
  `selectInterpreter`, `openDiagnostic`, `openDiff`, `exportFile`, `copyText`,
  `compareWithLanguageServer`, `layoutDone` and, in test mode only, `viewState` and `banners`.
  Messages are closed: both sides validate them with type guards that reject unknown types,
  unknown keys and oversized values. The
  page sends node ids only, and it forwards every `securitypolicyviolation` event, so the
  integration test can assert that there are none. `setGraph` may carry the host's serial for its document, which the
  page's `layoutDone` repeats: a reloaded page lays the current document out again, and a page
  may finish the layout of an earlier one after the host sent the next, so the host records the
  first layout of the document it shows (`shownLayout`, which the integration tests wait for).
- **Theme:** `theme.css` maps VS Code's `--vscode-*` variables onto the page and onto React Flow's
  `--xy-*` variables, each with a fallback, because VS Code defines a variable only if the theme has
  that color. High contrast themes (`vscode-high-contrast`, `vscode-high-contrast-light`) get
  thicker strokes and contrast borders, `vscode-reduce-motion` turns animations off, and the change
  status is never shown by color alone (symbols and line styles as well).
- **Text only:** identifiers from analyzed code are rendered as text; ESLint rejects
  `dangerouslySetInnerHTML`, `innerHTML` and similar APIs in webview code.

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
  README, CHANGELOG, LICENSE and the notices). vsce includes a file as soon as any
  `!` pattern matches, so exclusions after an allow pattern have no effect; the clean steps make sure
  no source maps or Python bytecode exist when packaging, and CI rejects a VSIX that contains them.
  A pattern that is too narrow drops files silently, so CI also unpacks the VSIX, checks that every
  engine, vendored and bundle file of the tree is in it, runs `vendor_engine.py --check` on the
  packaged vendor folder and starts the packaged engine with the extension's own connection code.
- **Bytecode cache:** CPython writes `__pycache__` next to the engine files when the engine first
  runs. If the extension folder is read-only (detected by creating a temporary folder in it, because
  `fs.access()` reports every directory as writable on Windows), the engine runs with
  `-X pycache_prefix=<globalStorage>/pycache/<version>` instead.

## Testing

| Layer           | Tool                                                                     | Location                                                                                           | Command                    |
| --------------- | ------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------- | -------------------------- |
| Extension host  | Vitest (node); `vscode` aliased to `test/stubs/vscode.ts`                | `src/**/*.test.ts`                                                                                 | `npm run test:unit`        |
| Webview         | Vitest (jsdom) and Testing Library; polyfills in `webview/test/setup.ts` | `webview/**/*.test.{ts,tsx}`                                                                       | `npm run test:unit`        |
| Layout gate     | Vitest (node); real ELK through the worker's request loop                | `webview/test/perf/`: pinned corpora, median in-worker layout time, label placement time (Linux)   | `npm run test:perf`        |
| Repository      | Vitest (node)                                                            | `test/repo/`: manifest rules, l10n parity, version sync, schemas and generated types, license gate | `npm run test:unit`        |
| Engine          | pytest with coverage (at least 85 %), ruff, mypy (strict)                | `engine/tests/`                                                                                    | `npm run test:engine`      |
| Integration     | `@vscode/test-cli`, `@vscode/test-electron`, Mocha (TDD)                 | `test/integration/` in `test/fixtures/workspace`, `test/changes/` in a temporary Git repository    | `npm run test:integration` |
| Restricted Mode | `scripts/test-untrusted.mjs`                                             | `test/untrusted/`                                                                                  | `npm run test:untrusted`   |

- **Unit tests** keep logic out of modules that import `vscode`, so most code runs under Vitest
  with a small stub; the engine connection is tested against a fake engine
  (`test/fixtures/fakeEngine.cjs`).
- **Integration tests** run inside a downloaded VS Code with `--disable-extensions`. The Python
  extension is therefore absent and the PATH fallback is exercised, as the Phase 0 acceptance
  criteria require. Hidden `hearback._test.*` commands expose engine and panel state to the tests.
  The graph view test lays out a document in the real blob worker and expects no CSP violations;
  the views test (`test/integration/views.test.ts`) does the same for the engine's snapshots of
  every view, compared ones included, and for every view of the panel on the fixture.
  The `changes` label opens a temporary Git repository that `scripts/git-fixture.mjs` builds
  hermetically (fixed identity and dates, no user or system configuration); VS Code's Git extension
  reads it with the same environment. Without `git` on PATH the label is skipped with a warning.
- **Layout gate:** `npm run test:perf` lays out pinned corpora with the shipped ELK options through
  the worker's request loop. On Linux the median in-worker time must stay at or under 1.3 s, and
  1,401 edge labels must be placed within 100 ms when they fan out from one point and within
  500 ms when they leave down one trunk, as a match's do; other systems report
  ([ADR 018](adr/018-elk-layout-and-size-policy.md)). It is not part of `test:unit`,
  and CI does not run it yet: run it locally after changing the layout options or the worker.
- **Restricted Mode launcher:** `@vscode/test-electron` always passes `--disable-workspace-trust`,
  so every workspace it opens is trusted. `scripts/test-untrusted.mjs` downloads VS Code through
  test-electron but starts it itself with Workspace Trust enabled and a fresh profile. It opens a
  temporary workspace whose settings point `hearback.engine.pythonPath` at a fake
  `.venv/bin/python` that leaves a marker file when executed. The tests check that the setting is
  ignored, that the Python extension is skipped, that the engine runs sandboxed with an outside
  interpreter, and that the marker never appears. It runs on Linux and macOS only.
- **CI** ([`.github/workflows/ci.yml`](../.github/workflows/ci.yml)) runs on every push and pull
  request:

  | Job         | Runs on                                          | What                                                                                                                                                                                                                                                 |
  | ----------- | ------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
  | lint        | Ubuntu                                           | ESLint, Prettier, type check, schema types, l10n bundle freshness                                                                                                                                                                                    |
  | unit        | Ubuntu, Windows, macOS                           | Vitest; coverage report on Ubuntu                                                                                                                                                                                                                    |
  | engine      | Ubuntu, Windows, macOS × Python 3.10, 3.15       | vendoring and its check, ruff, ruff format, mypy, pytest with coverage                                                                                                                                                                               |
  | integration | Ubuntu, Windows, macOS × VS Code 1.105.1, stable | build and integration tests (Linux under `xvfb-run`)                                                                                                                                                                                                 |
  | untrusted   | Ubuntu, VS Code stable                           | the Restricted Mode launcher under `xvfb-run`                                                                                                                                                                                                        |
  | package     | Ubuntu                                           | `vsce package` (with the license gate); fails on tests, fixtures, source maps or more than 2,000 files in the VSIX and on missing engine, vendored or bundle files; checks the packaged vendor folder and runs the packaged engine; uploads the VSIX |

- **Manual checks:** German strings with the German language pack, and the editors that
  test-electron cannot drive (Cursor, Windsurf, Kiro, VSCodium) before each release.

## Known limits of the development sandbox

The cloud sandbox used for development cannot run everything CI runs:

- Integration and Restricted Mode tests need to download VS Code: `update.code.visualstudio.com`
  redirects to `vscode.download.prss.microsoft.com`. They run in the sandbox under `xvfb-run -a`
  when its network allows both hosts, otherwise in CI or on a local machine. VS Code's IPC socket
  lives in `.vscode-test/user-data/`; in a checkout path longer than about 70 characters it exceeds
  the 107-character limit of Unix sockets, and a short `XDG_RUNTIME_DIR` moves it.
- Installing extensions in tests (the German language pack, `ms-python.python`) needs the
  Marketplace CDN hosts `*.gallery.vsassets.io` and `*.gallerycdn.vsassets.io`, which the sandbox
  blocks.
- There is no browser in the sandbox, so the webview's unit tests run under jsdom. The blob worker
  and the CSP are verified by the integration test.
