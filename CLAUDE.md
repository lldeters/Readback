# CLAUDE.md

Guidance for AI coding agents working on this repository. Keep it current when commands,
conventions or phases change.

## Project

Hearback is a VS Code and Open VSX extension (Cursor, Windsurf, Kiro, VSCodium) that helps
developers understand AI-written Python and SQL through deterministic static-analysis
visualizations; an optional comprehension mode follows in later phases.

- Extension ID `lldeters.hearback` (package name `hearback`, publisher `lldeters`), display name
  "Hearback – Understand AI-Written Code", command category `Hearback`, settings prefix
  `hearback.`, environment variables `HEARBACK_*`, per-repository work folder `.hearback/`
  ([ADR 010](docs/adr/010-product-name.md)).
  Every other name that the specification spells with readback uses hearback as well, such as the
  SQL comment `-- hearback: dialect=…` and the hook script `.hearback/bin/hearback_hook.py`
  (`hooks/hearback_hook.py` in the repository).
- Three parts: the extension host (TypeScript, `src/`), a sandboxed Python analysis engine
  (`engine/`, CPython 3.10 or newer, JSON-RPC 2.0 over stdio) and a React webview (`webview/`).
  The contracts are the JSON Schemas in `shared/`.
- Current state: Phase 1, the Python visualizations (release 0.1.0, pre-release), following the
  approved plan in [`docs/plans/phase-1-plan.md`](docs/plans/phase-1-plan.md) (work packages WP01
  to WP29). The analyses, the host integration (graph panel, Show commands, editor sync, CodeLens,
  the Changes view, the language-server comparison) and the export are done (WP01 to WP25); the
  end-to-end tests, the CI gates, the documentation and the release preparation (WP26 to WP29)
  finish the phase. Nothing is published: the owner approves and starts the release. Phase 0
  (foundation) is finished. Phase 2 brings SQL and dbt, Phase 3 the comprehension ledger and
  checks, Phase 4 the commit gate and agent hooks, Phase 5 LLM-assisted checks.
- Read [`docs/architecture.md`](docs/architecture.md) for the design and
  [`docs/adr/`](docs/adr/README.md) for the decisions behind it. [`README.md`](README.md) is the
  user-facing page shown on the marketplaces; [`CONTRIBUTING.md`](CONTRIBUTING.md) explains the
  development setup for people.

## Working rules

These come from section 0 of the product specification and apply to every change:

1. Work strictly in phases. Before each phase, present a plan (affected files, decisions, risks,
   open questions) and wait for the owner's approval.
2. At the end of each phase: all tests green, `CHANGELOG.md` updated, a short "how to try it"
   guide, then stop.
3. Check APIs against current documentation instead of memory, especially the VS Code extension
   API, `@vscode/python-extension`, sqlglot (pinned, it changes often), Jedi, elkjs,
   `@xyflow/react`, the agents' hook formats, vsce and ovsx.
4. Record architecture decisions as short ADRs in `docs/adr/`. Never deviate from the
   specification silently; propose a better way with reasons and wait for the owner's OK.
5. Prefer maintained libraries to custom code, and only permissive licenses
   ([ADR 009](docs/adr/009-license-policy.md)).
6. Make small, focused commits following Conventional Commits. Never commit secrets.
7. Ask instead of guessing when the specification is unclear or contradictory.
8. Never publish to a marketplace (Visual Studio Marketplace, Open VSX) on your own, and never write
   to the user's Git or AI agent configuration without the user's confirmation.
9. Answer the owner in German. Write code, comments, UI base strings and documentation in English,
   and keep the German localization complete.

## Commands

Node 24 (`.nvmrc`) and npm. Install with `npm ci`; never add, remove or upgrade dependencies
without approval.

| Command                     | Purpose                                                                                                                                                                                     |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `npm run build`             | Type check, then development bundles in `dist/` (linked source maps) and metafiles in `out/meta/`.                                                                                          |
| `npm run build:prod`        | Deletes `dist/`, then minified bundles without source maps, as packaged.                                                                                                                    |
| `npm run watch`             | Incremental rebuilds; the F5 pre-launch task.                                                                                                                                               |
| `npm run typecheck`         | `tsc -p` for `src`, `webview`, `webview/worker`, `test` and `test/repo`.                                                                                                                    |
| `npm run lint`              | ESLint, then `prettier --check .`.                                                                                                                                                          |
| `npm run format`            | `prettier --write .`.                                                                                                                                                                       |
| `npm test`                  | Unit tests, then integration tests.                                                                                                                                                         |
| `npm run test:unit`         | Vitest projects `extension`, `webview` and `repo`; one project: `npx vitest run --project repo`.                                                                                            |
| `npm run test:coverage`     | Unit tests with V8 coverage in `coverage/`.                                                                                                                                                 |
| `npm run test:perf`         | Vitest project `perf`, not in `test:unit`: the Node layout gates of ADR 018 (pinned corpora and label placement), gating on Linux only. See also `test:engine:perf` and `test:perf:vscode`. |
| `npm run test:integration`  | Bundles the tests into `out/test` and runs them in VS Code (`VSCODE_TEST_VERSION`, default `stable`; CI uses `1.105.1` too).                                                                |
| `npm run test:perf:vscode`  | Production bundles and tests, then the label `perf`: the layout gate in VS Code (`test/integration/layoutPerf.test.ts`), each document the best of up to three rounds.                      |
| `npm run test:untrusted`    | Restricted Mode tests through `scripts/test-untrusted.mjs` (Linux and macOS; `xvfb-run -a` on headless Linux).                                                                              |
| `npm run test:engine`       | `pytest` for the engine through `scripts/python.mjs` (`HEARBACK_PYTHON` selects the interpreter).                                                                                           |
| `npm run test:engine:perf`  | Every engine test marked `perf` (`scripts/python.mjs`): the analysis budget of a 1,000-line file (median of 15 runs under 300 ms, up to three rounds), a cold workspace, the marker scan.   |
| `npm run check:a11y`        | High Contrast, forced-colors and real-Tab check in Chromium after `npm run build` (`HEARBACK_CHROMIUM`; screenshots: `-- --shots <dir>`).                                                   |
| `npm run screenshots`       | README pictures in `docs/images/` from engine results in Chromium, after `npm run build`; `-- --vscode` adds the VS Code picture (needs a screen of 2400×1500, see CONTRIBUTING.md).        |
| `npm run snapshots:update`  | Rewrites the engine's JSON snapshots and the shared examples that are fixture results (`pytest --snapshot-update`), then formats `shared/examples/` with Prettier.                          |
| `npm run vendor`            | Downloads and unpacks the pinned engine dependencies into `engine/vendor/`.                                                                                                                 |
| `npm run vendor:check`      | Verifies `engine/vendor/` against the pins.                                                                                                                                                 |
| `npm run schema:generate`   | Regenerates `src/shared/generated/*.ts` from `shared/*.json`.                                                                                                                               |
| `npm run schema:check`      | Fails if the generated types are out of date.                                                                                                                                               |
| `npm run l10n:export`       | Extracts runtime strings into `l10n/bundle.l10n.json`.                                                                                                                                      |
| `npm run notices`           | License gate, then writes `THIRD_PARTY_NOTICES.md` (run `npm run build:prod` first).                                                                                                        |
| `npm run notices:check`     | License gate, and fails if `THIRD_PARTY_NOTICES.md` is out of date.                                                                                                                         |
| `npm run version:set`       | Sets one version in `package.json`, `package-lock.json`, the engine (`ENGINE_VERSION`, `pyproject.toml`) and the shared examples: `npm run version:set -- 0.2.0`.                           |
| `npm run package`           | `vsce package --pre-release --no-dependencies`, which runs `vscode:prepublish` first.                                                                                                       |
| `npm run release:check`     | Before tagging: the three versions agree, `CHANGELOG.md` has a dated section with links and an empty Unreleased, `package.json` names a PNG icon of at least 128×128 (`docs/releasing.md`). |
| `npm run vscode:prepublish` | Run by vsce before packaging: removes engine bytecode, then `vendor:check`, `build:prod`, `notices:check`.                                                                                  |

Engine tooling, from `engine/` with the development requirements installed in a virtual
environment (`python -m pip install -r requirements-dev.txt`, for example in `engine/.venv`):

```sh
ruff check .
ruff format --check .
mypy
python -m pytest --cov --cov-report=term-missing
```

`python -m pytest --snapshot-update` writes the JSON snapshots in `engine/tests/snapshots/` instead
of comparing with them, and the three shared examples that are fixture results, unformatted;
`npm run snapshots:update` runs it from the repository root and then formats `shared/examples/`
with Prettier. Review the diff before committing it.

`npm run test:integration` runs three labels: `integration` opens `test/fixtures/workspace`,
`changes` opens a temporary Git repository that `scripts/git-fixture.mjs` builds hermetically (fixed
identity and dates, no user configuration) and removes afterwards, and `multiroot` opens a temporary
`.code-workspace` file that it builds the same way, with two repositories and a folder without Git
(`test/multiroot/`). The `integration` and `changes` labels' VS Code listens for the DevTools
protocol on a loopback port that it chooses and writes to `DevToolsActivePort` in its user data
folder (`HEARBACK_DEVTOOLS_ACTIVE_PORT`), through which `test/integration/keyboard.test.ts` presses
real keys in the graph panel and `test/changes` chooses the state matrix in the page's view
switcher (`devtools.ts`). The `changes` repository is WP26's
scenario repository: a commit on main, a feature commit, and working-tree edits waiting outside the
work tree, which `test/changes/scenario.test.ts` copies in and takes back
(`test/changes/fixture.ts`).
Without `git` on PATH the `changes` and `multiroot` labels are skipped with a warning; requested by
name (`npm run test:integration -- --label multiroot`), or on CI (`CI=true`), they fail instead.
On CI the VS Code runners refuse a stray `suite.only` or `test.only` (Mocha's `forbidOnly`), as
Vitest does, and `npm run lint` rejects `.only` in test files. A label or Restricted Mode run
without tests fails (Mocha's `failZero`), unless `--grep` or `--fgrep` chose the tests.
A fourth label, `perf`, runs only when named: `npm run test:perf:vscode` builds the production
bundles and runs the layout gate in VS Code (`test/integration/layoutPerf.test.ts`, which the
`integration` label leaves out) with a DevTools endpoint as well. Its suite refuses the development
bundles that `npm run build` and `npm run test:integration` leave in `dist/`, so run the label
through that script.

`src/engine/realEngine.test.ts` (part of `npm run test:unit`) starts the real engine without
VS Code and skips itself without a Python 3.10 or newer: `HEARBACK_TEST_PYTHON` selects the
interpreter, `HEARBACK_ENGINE_DIR` another engine folder (CI's package job uses the unpacked VSIX)
and `HEARBACK_EXPECT_VENDORED=1` requires jedi, parso and sqlglot in the handshake.

Debugging:

- F5 **Run Extension** starts an Extension Development Host with the watch build; **Run Extension
  (other extensions disabled)** runs without the Python extension, which exercises the PATH
  fallback.
- Hearback: Show Log opens the log. Change its level with Developer: Set Log Level… → Hearback, or
  start with `code --log lldeters.hearback:trace`. The engine receives the level too.
- Hearback: Show Engine Status shows the interpreter, its source, the versions, the sandbox state
  and every candidate that was rejected, with the reason.
- Hidden `hearback._test.*` commands return engine, panel, change and tree state; the integration
  tests use them. The acting ones (`showDocument`, `webviewAction`, `exportTo`, …) exist only in
  `ExtensionMode.Test`, not in an F5 host ([ADR 017](docs/adr/017-host-integration.md)).

## Conventions

- **Commits:** Conventional Commits (`feat:`, `fix:`, `docs:`, `test:`, `build:`, `ci:`,
  `refactor:`, `chore:`), small and focused.
- **Dependencies:** exact versions only (no `^` or `~`), `package-lock.json` committed. A new
  runtime dependency must pass the license gate; regenerate the notices afterwards.
- **TypeScript:** strict. Keep logic in modules that do not import `vscode` so that Vitest can test
  it; keep the editor adapters thin. Tests sit next to the code (`*.test.ts`) or in
  `webview/test/` and `test/repo/`.
- **Localization:** host code uses `vscode.l10n.t('<literal English>')`, webview code uses
  `l10n.t('<literal English>')` from `@vscode/l10n`, with placeholders `{0}`, `{1}` or `{name}`.
  Strings must be literals (no template literals, no variables) so that `npm run l10n:export` can
  extract them. After adding a string, run the export and add the German translation to
  `l10n/bundle.l10n.de.json`. Manifest strings go into `package.nls.json` and
  `package.nls.de.json` as `%key%` with keys made of letters, digits, `_` and `.`.
- **Schema first:** change `shared/graph-schema.json` or `shared/engine-protocol.schema.json` first,
  run `npm run schema:generate`, then update the engine's `TypedDict`s, the conformance tests and
  `shared/examples/`. Incompatible changes bump `schemaVersion` or `PROTOCOL_VERSION` on both sides
  (`test/repo/versions.test.ts` checks them).
- **Versions:** `package.json`, the root entries of `package-lock.json`, `ENGINE_VERSION` in
  `engine/hearback_engine/__init__.py`, `engine/pyproject.toml` and the shared examples'
  `engineVersion` carry the same version. Set it with `npm run version:set -- x.y.z`
  (`test/repo/versions.test.ts` checks them).
- **Vendoring updates:** change the pin and its SHA-256 in `engine/requirements-vendor.txt` (pure
  wheels only), run `npm run vendor`, rerun the engine's fixture snapshot tests, regenerate the
  notices and commit `THIRD_PARTY_NOTICES.md`. Never commit `engine/vendor/`.
- **Engine code:** standard library plus the vendored packages only. Never start processes, open
  sockets or use `ctypes` (ruff's `banned-api` rule and the audit hook enforce it), and never write
  to stdout, which carries the protocol. Log through stderr.
- **Webview:** render identifiers from analyzed code as text only (ESLint rejects
  `dangerouslySetInnerHTML` and `innerHTML`), no inline scripts or styles, and any new resource
  type needs a deliberate CSP change in `src/views/webviewHtml.ts`.
- **Quiet by default:** no engine start on activation and no popups the user did not trigger.
- **Git:** only `src/changes/gitAccess.ts` touches the built-in Git extension, through a read-only
  subset of its API. Hearback never runs git itself (only the test fixtures do) and never writes
  Git configuration.

## Pitfalls

- **TypeScript 6, not 7.** TypeScript 7 has no JavaScript API, which typescript-eslint needs. Keep
  `typescript` at 6.0.3.
- **Import vscode-jsonrpc from `vscode-jsonrpc/node`.** The bare `vscode-jsonrpc` import breaks at
  runtime in version 10.
- **Webview workers only from blob URLs.** Fetch the worker script, create a Blob URL and start a
  classic worker. The worker must never call `import()`, `importScripts()` or `fetch()`: since
  VS Code 1.118 such requests hang (microsoft/vscode#315494).
- **`@vscode/test-electron` always passes `--disable-workspace-trust`.** Integration tests always
  run trusted; Restricted Mode is covered by `npm run test:untrusted` only.
- **`--locale de` needs the German language pack.** Without it extension strings stay English;
  install "German Language Pack for Visual Studio Code" in the development host to check German.
  `test/repo/l10n.test.ts` checks that every string is translated.
- **`@types/vscode` must equal the `engines.vscode` minimum** (1.105.0); vsce refuses newer types,
  and APIs newer than 1.105 must be feature-detected. Likewise `@types/node` stays at 22, the Node
  of the oldest supported extension host (Electron 37 of VS Code 1.105), not the Node 24 of
  `.nvmrc` ([ADR 002](docs/adr/002-toolchain.md)); both change with `engines.vscode`, by hand.
- **CommonJS extension bundle.** Cursor 2.1 to 2.3 cannot load ESM extensions, so `package.json`
  has no `"type": "module"`; ESM tool configurations use `.mjs` or `.mts`.
- **The engine starts with `-I -S`.** Neither the script directory nor site-packages are on
  `sys.path` (the bootstrap adds `engine/` and `engine/vendor/`), and `PYTHONUTF8` is ignored, hence
  `-X utf8`.
- **Audit hooks cannot be removed.** Never call `sandbox.install()` in the pytest process: it would
  refuse every later subprocess. Tests install it in a subprocess, and the bootstrap tests pass
  stand-in modules to `run_engine.start()`.
- **Hidden commands do not activate the extension.** `hearback._test.*` commands are not
  contributed, so tests must activate the extension first (the root-level hook in
  `test/integration/activation.test.ts` does it for the integration suites).
- **Mocha loads the integration test files in no fixed order.** Never rely on one suite running
  before another; use root-level hooks for global setup.
- **vsce includes a file as soon as any `!` pattern in `.vscodeignore` matches it.** Exclusions
  after an allow pattern have no effect; `scripts/clean.mjs` removes source maps and bytecode before
  packaging, and CI rejects a VSIX that contains them.
- **Integration tests in the cloud sandbox** run with `xvfb-run -a` when the network allows
  `update.code.visualstudio.com` and `vscode.download.prss.microsoft.com`; otherwise CI covers
  them.
- **VS Code's IPC socket needs a short path.** It lives in `.vscode-test/user-data/`, and a
  checkout path longer than about 70 characters exceeds the 107-character limit of Unix sockets
  (`listen EINVAL`). On Linux, `XDG_RUNTIME_DIR` set to a short private folder (mode 700) moves it.
- **ELK claims `onmessage`.** In a worker, `new ELK()` from `elk.bundled.js` installs ELK's own
  message dispatcher as `self.onmessage`, which would answer (or crash on) every message.
  `webview/worker/layout.worker.ts` sets it to `null` right after the constructor; keep that line.
- **Engine deadlines start at dispatch.** Call `EngineConnection.request` only from a scheduler
  job's `run` (`src/engine/analysis/scheduler.ts`): the engine answers one request at a time, and
  `hearback.engine.timeoutMs` counts from the moment a request is sent, not from when it was
  queued. Workspace-wide work goes through `python/indexFiles` batches so that each request fits.
- **Git API traps** (`src/changes/gitAccess.ts` exposes a typed read-only subset): `getBranchBase`
  writes `.git/config`; `diffWith(ref)` refreshes stat information and rewrites `.git/index`;
  `diffWithHEAD` compares with the index, not with HEAD; `state.refs` is always empty. VS Code's
  own source control history writes `branch.<name>.vscode-merge-base`; Hearback only reads it with
  `getConfig`.
- **Snapshot updates.** `engine/tests/snapshots/` and `engine/tests/fixtures/` are in
  `.prettierignore` (byte for byte), `shared/examples/` is not: run `npm run snapshots:update`, not
  `pytest --snapshot-update` alone, which leaves the examples on one line so that `npm run lint`
  fails. `retrying_client.py` has two snapshots per view; both are rewritten. The examples carry
  `ENGINE_VERSION`; `npm run version:set` updates them.
- **pytest's `norecursedirs`** in `engine/pyproject.toml` repeats pytest's defaults and adds
  `fixtures` and `snapshots`, so nothing in them is collected or imported. Setting the option
  replaces the defaults; keep them when you add a folder.
- **CRLF is built in the tests.** `.gitattributes` checks every text file out with LF, so CRLF and
  CR sources are made from LF text inside the test (`text.replace("\n", "\r\n")`) and written
  with `newline=""` or as bytes: Python's `write_text` turns `\n` into `\r\n` on Windows.
- **Acting test commands are registered in `ExtensionMode.Test` only.** A new acting
  `hearback._test.*` command joins `ACTING` in `src/testing/testCommands.test.ts`, and the page
  honors test hooks only with `testMode` in its boot data.
- **Limits that live on both sides.** `webview/src/layout/engineCaps.ts` and the caps in
  `src/views/callHierarchyCompare.ts` mirror `engine/hearback_engine/graph.py`;
  `test/repo/limits.test.ts` compares them, so change both sides together.
- **Engine texts are localized by code on both sides.** Diagnostic codes, unresolved reasons and
  built-in side-effect rule ids have `Record<…>` tables in `src/views/` (host) and
  `webview/src/l10n/` (page); `test/repo/l10nCodes.test.ts` checks both against the enums and the
  German bundle.
- **Names from the workspace in notifications.** VS Code renders `[label](command:…)` in an
  extension's notification as a link that runs the command, so every notification text with a file
  name, a setting's value or an engine message goes through `notificationText()`
  (`src/shared/text.ts`); labels of analyzed code go through `escapeBidi()`.
- **A new analysis request** registers in the order of ADR 012 in `src/engine/protocol.ts`,
  `src/engine/analysis/requests.ts`, `engine/hearback_engine/protocol.py`, the engine's analysis
  table, `test_server.py`'s method list, `shared/examples/initialize-result.json` and
  `protocolParams.test.ts`, and joins `test_handlers.py`'s lazy-import test (only Jedi resolution
  may import jedi, parso or sqlglot). Never ask Jedi about base code: it reads the working tree.
- **ELK's model order** (`considerModelOrder`) is set only in `DEFAULT_VARIANT_VIEW_OPTIONS`
  (`webview/src/graph/elk/options.ts`); `options.test.ts` fails if the fast variant keeps it.
- **Timing guards.** Unit tests on shared CI runners are slow; widen a budget instead of dropping a
  guard, and keep real timing gates in `npm run test:perf`.
- **The performance gates measure the machine too.** All three gates take the best of up to three
  rounds after warm-ups (the engine's budget a median of 15 runs per round). In the cloud sandbox
  the single-thread speed varies by up to about 1.7 times without showing in the load average, and
  other agents may be running tests: rerun a failing gate alone before concluding anything, and
  record the load average with the numbers ([ADR 020](docs/adr/020-release-and-publishing.md)).
- **The GitHub repository keeps the working title.** Its URL `https://github.com/lldeters/Readback`
  stays until the owner renames the repository. The slogan "Readback correct." and the aviation
  term readback in the name story do not depend on that rename and stay; everything else says
  Hearback ([ADR 010](docs/adr/010-product-name.md)).
