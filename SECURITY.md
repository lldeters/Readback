# Security policy

## Supported versions

Hearback is in pre-release (0.x) and has not been published yet. Once it is, security fixes are
made for the latest 0.x pre-release only.

| Version                | Supported |
| ---------------------- | --------- |
| Latest 0.x pre-release | Yes       |
| Older 0.x versions     | No        |

## Reporting a vulnerability

Please report vulnerabilities privately through GitHub's private vulnerability reporting: open the
repository's **Security** tab and choose **Report a vulnerability**
(<https://github.com/lldeters/Readback/security/advisories/new>). Do not open a public issue.

Include the Hearback version, the editor and its version, your operating system, steps to
reproduce or a proof of concept, and the impact you expect. You will receive an acknowledgement,
and the fix and its disclosure will be coordinated with you.

## Security model

- **Local analysis.** Hearback analyzes code on your machine by parsing it. It has no backend, no
  accounts and no telemetry, and the analysis needs no network access.
- **The engine never runs your code.** The Python engine only parses (with `ast`, Jedi and
  sqlglot). It starts in isolated mode (`-I -S -X utf8`) with its own vendored dependencies, so
  nothing from your Python environment runs. Before it loads its server and the analysis
  libraries, it installs an audit hook that blocks process creation (`multiprocessing`
  included), network sockets and `ctypes` inside the engine. It also refuses to import a module
  that is not part of the standard library while Jedi has changed `sys.path`, to load an extension
  module or run code from a file outside its own folders and the standard library, and to unpickle
  anything but parso's parse trees. The hook is defense in depth, not a security boundary: native
  code can bypass it. None of the engine's analyses starts a process or opens a socket.
- **Bounded file reads.** Both sides read files with a bounded reader: only a regular file (links
  followed), opened without blocking where the platform allows it, checked again once it is open,
  and read up to 1 MiB plus one byte. A FIFO, a device such as `/dev/zero` or a link to one is
  refused instead of hanging the editor or the engine. The engine reads your source files this
  way, the extension your side-effect rules file and the files whose definitions it lists. Files
  above 1 MiB are not analyzed, and an unsaved document above that size is withheld from the
  engine, so that it does not read the older text on disk instead.
- **Jedi.** With `hearback.engine.useJedi` on (the default), the call graph asks Jedi for the
  targets of calls such as `obj.method()`; no other view loads it. Jedi runs inside the engine
  with a configuration that never imports or runs workspace code: no site-packages, no compiled
  modules from the workspace, no Jedi project files (`.jedi/`), no modules imported instead of
  parsed, and no folders that your code adds to `sys.path`. While it runs, the audit hook refuses
  to open FIFOs, sockets and devices, files outside the folders Jedi may read (the standard
  library, the engine's vendored packages, its cache folder and the workspace folder's source
  roots), checked as spelled and with links resolved, so a workspace file that links to a file
  elsewhere is not read; files that the editor withholds; and workspace files above the 1 MiB
  limit. The standard library's folders may hold a site-packages folder below them, which the hook
  allows but Jedi's configuration never searches. Jedi keeps the parse trees of the modules it
  read, which contain your source code, as pickles in the extension's global storage
  (`engine/jedi`), a folder that only your user account may read (on Windows, where these mode
  bits do not apply, it keeps the access rights of the extension's storage in your profile). parso
  deletes pickles that were not used for 30 days, and the engine deletes the pickles of its Python
  version after Jedi's first failure in a session. A call that runs past its time budget of
  1.5 s per call graph is interrupted.
- **Interpreter selection.** Hearback runs only the interpreter it found through
  `hearback.engine.pythonPath`, the Python extension or `PATH`, after checking it with a minimal
  probe. Because some editors ship with Workspace Trust disabled, two kinds of interpreter need a
  one-time confirmation per workspace and path, also in trusted workspaces, before Hearback runs
  them at all: a `hearback.engine.pythonPath` from workspace settings, and an interpreter that the
  Python extension selected inside the workspace (a repository can steer that choice, for example
  with a committed `.venv`; [ADR 011](docs/adr/011-workspace-interpreter-confirmation.md)).
  Without the confirmation Hearback skips that interpreter and moves on to the next source;
  automatic restarts never ask. Interpreters outside the workspace, your own user setting and
  interpreters on your `PATH` run without a prompt: `PATH` is your environment, not the
  repository's, so in a trusted workspace this includes a project `.venv` that was active in the
  shell that started the editor. The Python extension itself may still run the interpreters it
  finds, so open untrusted code in Restricted Mode.
- **Restricted Mode.** In an untrusted workspace, Hearback ignores `hearback.engine.pythonPath`,
  `hearback.engine.useJedi` and `hearback.sideEffects.rulesFile` from workspace settings, does not
  consult the Python extension and never starts an interpreter that lies inside the workspace. A
  rules file from your own settings is ignored as well when its path is relative or lies inside
  the workspace, with a notice, because the repository controls that file and could turn off
  built-in rules with it. Hearback does not use Git in Restricted Mode: it does not even acquire
  the Git extension, which VS Code disables there, so the views show no changes and the Changes
  view explains why. Static analysis keeps working.
- **Git, read only.** Hearback never runs `git` itself. It reads through a read-only subset of the
  built-in Git extension's API (file contents at a revision, merge bases, local configuration
  values, the changed files) and never fetches, writes the Git configuration or touches
  `.git/index`.
- **Webview.** The graph view uses a strict Content Security Policy with a nonce, loads no external
  resources, runs no inline scripts, allows no forms or command links and renders identifiers from
  your code as text only. Messages between the page and the extension are validated on both sides
  against closed types and size limits. The page sends node ids only: the extension looks up the
  file and range to open in the document it sent, so a page cannot name a location the engine did
  not report. The hidden test commands that act, and the page's test hooks, exist only when VS Code
  runs the extension's tests.
- **Text from your code.** Names from the analyzed code are shown as plain text. Bidirectional
  control characters in them, which can reorder how a label reads (Trojan Source,
  CVE-2021-42574), are shown as visible escapes such as `⟨U+202E⟩` in the graph, the Changes view,
  the status bar and notifications. A notification that names a file, a setting's value or an
  engine message also breaks every `](` in it, so a file named like a Markdown link cannot add a
  link that runs a command.
- **Exports.** You choose every export file in a save dialog; the extension writes it through
  VS Code's file system API and nothing else. The extension checks the format and the size again
  before writing and makes the suggested file name valid on every platform (forbidden characters,
  controls and bidirectional controls replaced, Windows device names prefixed). SVG files are
  inert: presentation attributes only, no scripts, styles, links, images, `foreignObject` or
  external references, and every text is XML-escaped. Mermaid files use generated ids, write every
  character of a text outside a small safe set as an entity, and contain no `click`, `link`,
  `callback`, directive or style statements. JSON exports are the analysis result as it was shown.
  Copy as Mermaid writes to the clipboard only.
- **Language-server comparison.** The call graph's "Compare with language server" button asks
  VS Code's call hierarchy, which your Python language server (such as Pylance or basedpyright)
  answers. Hearback starts nothing for it; it runs only when you click the button.
- **Later phases.** Git and agent hooks, prediction runs and LLM features will be unavailable in
  untrusted workspaces, and LLM features will send code only after explicit consent.

The comprehension mode planned for later phases (commit gate, limits for AI agents) is a tool for
self-commitment, not a security boundary: bypassing it, for example with `git commit --no-verify`,
is not a vulnerability.
