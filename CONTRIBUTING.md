# Contributing to Hearback

Thank you for helping. This page explains how to build, test and debug Hearback. The design is in
[`docs/architecture.md`](docs/architecture.md), the decisions behind it in
[`docs/adr/`](docs/adr/README.md), and the full list of npm scripts and project conventions in
[`CLAUDE.md`](CLAUDE.md), which also guides AI coding agents.

Hearback is developed in phases, each with a plan the owner approves first
([`docs/plans/`](docs/plans/)). Please open an issue before a larger change, so that it can be
fitted into a phase. Security problems are reported privately, as described in
[`SECURITY.md`](SECURITY.md).

## Setup

You need Node.js 24 (see `.nvmrc`) with npm, CPython 3.10 or newer, and Git.

```sh
npm ci           # exact versions from package-lock.json
npm run vendor   # downloads the pinned engine dependencies into engine/vendor/
npm run build    # type check, then development bundles in dist/
```

Dependencies are pinned to exact versions, and a new one needs the owner's approval and must pass
the license gate ([ADR 009](docs/adr/009-license-policy.md)): permissive licenses only.

## Running the extension

Open the folder in VS Code and press F5 to start **Run Extension**: the pre-launch task builds the
bundles in watch mode (`npm run watch`) and opens an Extension Development Host. **Run Extension
(other extensions disabled)** starts it without the Python extension, which exercises the `PATH`
fallback of the interpreter discovery.

- **Hearback: Show Log** opens the log. Change its level with **Developer: Set Log Level…** →
  Hearback, or start with `code --log lldeters.hearback:trace`; the engine receives the level too.
- **Hearback: Show Engine Status** shows the interpreter and where it came from, the versions, the
  sandbox and trust state and every rejected candidate with the reason.
- The hidden `hearback._test.*` commands report the engine, panel, change and tree state. Those that
  act are registered only when VS Code runs the extension's tests (`ExtensionMode.Test`), not in an
  F5 host.

## Commands

The everyday npm scripts; [`CLAUDE.md`](CLAUDE.md#commands) lists all of them.

| Command                    | Purpose                                                                                  |
| -------------------------- | ---------------------------------------------------------------------------------------- |
| `npm run build`            | Type check, then development bundles with source maps.                                   |
| `npm run watch`            | Incremental rebuilds (the F5 pre-launch task).                                           |
| `npm run lint`             | ESLint, then Prettier's check; `npm run format` fixes the formatting.                    |
| `npm run typecheck`        | TypeScript for the host, the webview, the worker and the tests.                          |
| `npm run test:unit`        | Vitest: host, webview and repository tests.                                              |
| `npm run test:integration` | Integration tests in a downloaded VS Code.                                               |
| `npm run test:untrusted`   | Restricted Mode tests (Linux and macOS).                                                 |
| `npm run test:engine`      | The engine's pytest suite, in the interpreter of `HEARBACK_PYTHON` (see Engine tooling). |
| `npm run test:perf`        | The layout performance gates (a gate on Linux, a report elsewhere).                      |
| `npm run test:perf:vscode` | The layout gate in VS Code, with the production bundles (the label `perf`).              |
| `npm run test:engine:perf` | The engine's tests marked `perf`: analysis budget, cold workspace, marker scan.          |
| `npm run check:a11y`       | High Contrast, forced-colors and keyboard check of the webview in Chromium.              |
| `npm run package`          | Builds the pre-release VSIX with the license gate. Publishing is the owner's step only.  |

## Tests

| Layer           | Where                                                   | Run with                                |
| --------------- | ------------------------------------------------------- | --------------------------------------- |
| Extension host  | `src/**/*.test.ts` (Vitest, `vscode` stubbed)           | `npm run test:unit`                     |
| Webview         | `webview/**/*.test.{ts,tsx}` (Vitest, jsdom)            | `npm run test:unit`                     |
| Repository      | `test/repo/` (manifest, l10n, versions, schemas, docs)  | `npm run test:unit`                     |
| Layout gates    | `webview/test/perf/`                                    | `npm run test:perf`                     |
| VS Code layout  | `test/integration/layoutPerf.test.ts`                   | `npm run test:perf:vscode`              |
| Engine budget   | `engine/tests/perf/` (pytest, marked `perf`)            | `npm run test:engine:perf`              |
| Engine          | `engine/tests/` (pytest, ruff, mypy)                    | `npm run test:engine` or the venv below |
| Integration     | `test/integration/`, `test/changes/`, `test/multiroot/` | `npm run test:integration`              |
| Restricted Mode | `test/untrusted/`                                       | `npm run test:untrusted`                |

Run one Vitest project with `npx vitest run --project repo` (or `extension`, `webview`, `perf`).

`npm run test:integration` bundles the tests into `out/test` and runs one VS Code per label:

- `integration` opens `test/fixtures/workspace`;
- `changes` opens a temporary Git repository that `scripts/git-fixture.mjs` builds hermetically
  (fixed identity and dates, no user configuration) and removes afterwards: the scenario
  repository, with a commit on main, a feature commit and working-tree edits that
  `test/changes/scenario.test.ts` copies in and takes back (`test/changes/fixture.ts`);
- `multiroot` opens a temporary `.code-workspace` file that the same script builds, with two
  repositories and a folder without Git (`test/multiroot/`).

A fourth label, `perf`, runs only when named: `npm run test:perf:vscode` builds the production
bundles and runs the layout gate in VS Code (`test/integration/layoutPerf.test.ts`), which the
`integration` label leaves out. Its suite refuses the development bundles that `npm run build`
leaves in `dist/`. Each gated document passes in the first of up to three rounds within the
limits, after an untimed warm-up, so one noisy sample does not fail it, but the times depend on the
machine and a busy one can still fail it; so can the engine's budget (`npm run test:engine:perf`),
a median of 15 runs in up to three rounds. Rerun a failing gate on an idle machine before
concluding anything.

Without `git` on `PATH` the `changes` and `multiroot` labels are skipped with a warning; requested
by name (`npm run test:integration -- --label multiroot`), or on CI (`CI=true`), they fail instead.
On CI the VS Code runners refuse a stray `suite.only` or `test.only` (Mocha's `forbidOnly`), as
Vitest does, and `npm run lint` rejects `.only` in test files. A label or Restricted Mode run
without tests fails (Mocha's `failZero`), unless `--grep` or `--fgrep` chose the tests.
The `integration` and `changes` labels' VS Code listens for the DevTools protocol on a loopback
port, through which `test/integration/keyboard.test.ts` presses real keys in the graph panel
(`test/integration/devtools.ts`).

`VSCODE_TEST_VERSION` selects the VS Code version (default `stable`; CI also runs `1.105.1`, the
oldest supported one). On headless Linux, run the VS Code tests under `xvfb-run -a`. VS Code's IPC
socket lives in `.vscode-test/user-data/`, and a checkout path longer than about 70 characters
exceeds the 107-character limit of Unix sockets (`listen EINVAL`); on Linux, set `XDG_RUNTIME_DIR`
to a short private folder (mode 700).

`@vscode/test-electron` always passes `--disable-workspace-trust`, so the integration tests run
trusted; `npm run test:untrusted` starts VS Code itself with Workspace Trust enabled.

`src/engine/realEngine.test.ts` (part of `npm run test:unit`) starts the real engine without
VS Code and skips itself without a Python 3.10 or newer: `HEARBACK_TEST_PYTHON` selects the
interpreter, and `HEARBACK_EXPECT_VENDORED=1` requires jedi, parso and sqlglot in the handshake.

`npm run check:a11y` needs `npm run build` first and a Chromium: `HEARBACK_CHROMIUM` names a
Chromium or Chrome executable, else `/opt/pw-browsers/chromium` when it exists, else the one
playwright-core finds itself (`npx playwright-core install chromium` downloads one).
`-- --shots <dir>` keeps the screenshots of every mode and view. It does not replace a manual look
at VS Code's own High Contrast themes.

The README's pictures in `docs/images/` come from `npm run screenshots` (after `npm run build`): it
asks the real engine for each view of a small edited example and photographs the built webview in
Chromium at twice the resolution, so that the pictures stay sharp in the README's column.
`-- --vscode` also redraws `changes-view.png` in a downloaded VS Code with a temporary Git
repository. VS Code sizes its sidebar by the screen, so this needs a screen of at least 2400 by 1500
pixels (the window of 1200 by 750 at twice the resolution), and the script refuses a smaller one;
xvfb-run's default screen is too small, so on headless Linux run
`xvfb-run -a -s "-screen 0 2560x1600x24" npm run screenshots -- --vscode`. The pictures are
reproducible on an idle machine: the same Chromium, fonts and Python, and for `changes-view.png` the
same VS Code version, give the same files; `changes-view.png` also follows VS Code's timing, which
can move its CodeLenses by a pixel. Every result must report exactly the diagnostics the script
expects for it; when Jedi's time budget runs out on a busy machine, the script asks once more and
then refuses to write the picture. Rerun it when a view changes how it looks, review the pictures at
the width of the README column, and commit them; `test/repo/readme.test.ts` requires the README to
show every picture. The extension icon `media/icon.png` is drawn the same way from its source
`scripts/icon.svg` by `node scripts/render-icon.mjs`.

## Engine tooling

The engine (`engine/`) uses only the standard library and its vendored packages. Its development
tools live in a virtual environment, for example `engine/.venv`:

```sh
cd engine
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements-dev.txt   # Windows: .venv\Scripts\python
.venv/bin/ruff check .
.venv/bin/ruff format --check .
.venv/bin/mypy
.venv/bin/python -m pytest --cov --cov-report=term-missing
```

CI runs them on Python 3.10 and 3.15. The engine never starts processes, opens sockets or uses
`ctypes` (ruff's `banned-api` rule and the engine's audit hook enforce it), and it never writes to
stdout, which carries the protocol.

`npm run test:engine` and `npm run snapshots:update` run pytest in the interpreter that
`HEARBACK_PYTHON` names, else in the first Python 3.10 or newer of `py -3`, `python` and `python3`
on Windows, or of `python3` and `python` elsewhere, from `PATH` (`scripts/python.mjs`). That one
usually lacks pytest and the other development tools, so point them at the virtual environment:

```sh
HEARBACK_PYTHON=engine/.venv/bin/python npm run test:engine
# Windows (PowerShell): $env:HEARBACK_PYTHON = 'engine\.venv\Scripts\python.exe'
```

The engine's results for the fixtures are compared with JSON snapshots in
`engine/tests/snapshots/`. After a deliberate change of the engine's output, run
`npm run snapshots:update` from the repository root, with `HEARBACK_PYTHON` set as above: it
rewrites the snapshots and the shared examples in `shared/examples/` and formats the examples with
Prettier. Review the diff before you commit it.

The contracts are schema first: change `shared/graph-schema.json` or
`shared/engine-protocol.schema.json`, run `npm run schema:generate`, then update the engine's
`TypedDict`s, the conformance tests and `shared/examples/`.

## Vendoring

The engine's dependencies (sqlglot, jedi, parso) are pure-Python wheels pinned by version and
SHA-256 in `engine/requirements-vendor.txt` ([ADR 007](docs/adr/007-vendoring.md)).
`npm run vendor` unpacks them into `engine/vendor/`, which is never committed, and
`npm run vendor:check` verifies the folder. To update one, change its pin and hash, run
`npm run vendor`, rerun the engine's snapshot tests, then `npm run build:prod` and
`npm run notices`, and commit `THIRD_PARTY_NOTICES.md`.

Dependabot ([`.github/dependabot.yml`](.github/dependabot.yml)) proposes weekly updates of the npm
packages (exact versions, minor and patch updates grouped), of the engine's development tools in
`engine/requirements-dev.txt` and of the GitHub Actions (their commit pins and version comments).
Packages that must move together, Vitest with its coverage provider and React with its types, have a
group of their own, majors included, which the group of the other minor and patch updates leaves
out. Without that exclusion Dependabot once proposed Vitest and its coverage provider in two pull
requests (lldeters/Readback#2 and #5): its log ranked that group as more specific than the pattern
`@vitest/*`, while exact package names kept their group. Should it split such a pair again, apply
both pull requests together, in one commit, as neither passes CI alone. Dependabot leaves the
vendored packages alone, so they stay the manual update described above, and it ignores TypeScript
7, `@types/vscode` and new major versions of `@types/node`: the types follow the oldest supported
extension host, not `.nvmrc` ([ADR 002](docs/adr/002-toolchain.md), and the pitfalls in
[`CLAUDE.md`](CLAUDE.md#pitfalls)). A new dependency still needs the owner's approval.

## Localization

English is the base language, and the German translation is always complete.

- Host code uses `vscode.l10n.t('<literal English>')`, webview code `l10n.t('<literal English>')`
  from `@vscode/l10n`, with placeholders `{0}`, `{1}` or `{name}`. The strings must be literals so
  that `npm run l10n:export` can extract them into `l10n/bundle.l10n.json`. Add the German text to
  `l10n/bundle.l10n.de.json` in the same commit.
- Manifest strings go into `package.nls.json` and `package.nls.de.json` as `%key%`.
- `test/repo/l10n.test.ts` requires every string in both languages with the same placeholders, and
  CI fails when the exported bundle is out of date.
- To see German in VS Code, install the German Language Pack in the development host and switch
  the display language; `--locale de` alone leaves extension strings in English.

## Commits and pull requests

- Small, focused commits following [Conventional Commits](https://www.conventionalcommits.org/)
  (`feat:`, `fix:`, `docs:`, `test:`, `build:`, `ci:`, `refactor:`, `chore:`).
- Before you push: `npm run lint`, `npm run typecheck`, `npm run test:unit` and the engine's
  checks; CI runs everything else on Linux, Windows and macOS.
- A decision that changes the architecture gets a short record in `docs/adr/`.
- Never commit secrets, `engine/vendor/` or a VSIX.

## Repository layout

```text
src/                 extension host (TypeScript)
  engine/            engine lifecycle, connection, interpreter discovery, analysis client
  changes/           change detection through the built-in Git extension's API
  views/             graph panel and its controller, Show commands, CodeLens, Changes view,
                     editor sync, language-server comparison, export
  shared/            contracts shared with the webview, generated schema types
  testing/           hidden test commands
webview/             React app (src/), layout worker (worker/), component and perf tests (test/)
engine/              Python analysis engine
  run_engine.py      bootstrap started by the extension
  hearback_engine/   engine package (python_analysis/: the Python analyses)
  tests/             engine tests, fixtures and snapshots
  vendor/            vendored dependencies (generated by npm run vendor)
shared/              JSON Schemas for the graph, the engine protocol and the side-effect rules
scripts/             build, schema, vendoring, license, test launcher and check scripts
test/                integration, Git, Restricted Mode and repository tests, fixtures, vscode stub
media/               icons
docs/                architecture, decision records, plans, the release process and the manual
                     test checklist, README pictures (images/)
.github/workflows/   continuous integration and the release workflow
```
